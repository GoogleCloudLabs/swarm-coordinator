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

// Issue #180: the read-only Wave Review tab. GET /api/wave-review runs
// `coord_cli.py wave-review --json` for the page's project, caches the answer until the
// head commit or the runtime files change, and adds what the tab needs on top (per-file
// diffs and the pinned verification strip). The tab renders every string escaped.

import './_isolate.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  BOARD_DIR,
  addPreviewCommit,
  appendJsonl,
  bumpMtime,
  getJson,
  loadWaveReviewUi,
  makeWaveRepo,
  runtimeDirOf,
  startTestServer,
  wsUri,
} from './_wave_review_fixture.mjs';

const { createBoardRequestHandler } = await import('../../sidecars/board/main.mjs');
const serverMod = await import('../../sidecars/board/lib/server.mjs');

async function withServer(repoDir, fn, extra = {}) {
  const srv = await startTestServer(
    createBoardRequestHandler({ boundRepoRoot: repoDir, stateOpts: { noRefresh: true }, ...extra })
  );
  try {
    return await fn(srv.baseUrl);
  } finally {
    await srv.close();
  }
}

function waveQuery(dir, extra = {}) {
  return { workspaceUri: wsUri(dir), head: 'preview/wave-1', ...extra };
}

// ---------------------------------------------------------------------------
// AC1: GET /api/wave-review
// ---------------------------------------------------------------------------

test('AC1: GET /api/wave-review returns the agent_optimized CLI payload plus per-file diffs', async () => {
  const { dir, headSha } = makeWaveRepo({ name: 'agentopt', profile: 'agent_optimized' });
  await withServer(dir, async (base) => {
    const { status, body } = await getJson(base, '/api/wave-review', waveQuery(dir));
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.ok, true);
    assert.equal(body.payload.ok, true);
    assert.equal(body.payload.head.sha, headSha);
    assert.equal(body.payload.wave, 1);
    assert.equal(body.payload.workflow_profile, 'agent_optimized');
    assert.deepEqual(
      body.payload.by_risk.map((c) => c.tier),
      ['must_read', 'skim', 'collapsed']
    );
    assert.ok(body.payload.by_risk[0].files.includes('src/auth/session.py'));
    assert.ok(Array.isArray(body.payload.virtual_files) && body.payload.virtual_files.length > 0);
    assert.equal(typeof body.payload.virtual_files[0].content, 'string');
    // Diffs the CLI payload does not carry, read by the board from git.
    assert.match(body.diffs['src/payments/retry.py'], /^\+def retry_banner\(\):$/m);
    assert.match(body.diffs['src/auth/session.py'], /^\+    return "read write"$/m);
    assert.equal(body.viewOnly, false);
  });
});

test('AC1: traditional payloads and the workflowProfile / wave / base overrides', async () => {
  const { dir, baseSha } = makeWaveRepo({ name: 'trad', profile: 'traditional' });
  await withServer(dir, async (base) => {
    const trad = await getJson(base, '/api/wave-review', waveQuery(dir));
    assert.equal(trad.status, 200, JSON.stringify(trad.body));
    assert.equal(trad.body.payload.workflow_profile, 'traditional');
    const vf = trad.body.payload.virtual_files;
    assert.ok(vf.length > 0);
    assert.ok(vf.every((v) => typeof v.path === 'string' && Array.isArray(v.sections)));

    const forced = await getJson(
      base,
      '/api/wave-review',
      waveQuery(dir, { workflowProfile: 'agent_optimized', wave: '1', base: 'main' })
    );
    assert.equal(forced.status, 200, JSON.stringify(forced.body));
    assert.equal(forced.body.payload.workflow_profile, 'agent_optimized');
    assert.equal(forced.body.payload.base.sha, baseSha);
    assert.ok(forced.body.payload.virtual_files.every((v) => typeof v.content === 'string'));
  });
});

test('AC1: bad input is refused before the CLI runs', async () => {
  const { dir } = makeWaveRepo({ name: 'badinput' });
  await withServer(dir, async (base) => {
    const dash = await getJson(base, '/api/wave-review', waveQuery(dir, { head: '--output=/tmp/x' }));
    assert.equal(dash.status, 400, JSON.stringify(dash.body));
    assert.equal(dash.body.ok, false);

    const badProfile = await getJson(base, '/api/wave-review', waveQuery(dir, { workflowProfile: 'fancy' }));
    assert.equal(badProfile.status, 400);

    const badWave = await getJson(base, '/api/wave-review', waveQuery(dir, { wave: '0' }));
    assert.equal(badWave.status, 400);

    const missing = await getJson(base, '/api/wave-review', waveQuery(dir, { head: 'preview/wave-9' }));
    assert.equal(missing.status, 422, JSON.stringify(missing.body));
    assert.equal(missing.body.ok, false);
    assert.match(missing.body.error, /preview\/wave-9/);

    const pathOverride = await getJson(base, '/api/wave-review', waveQuery(dir, { repoDir: dir }));
    assert.equal(pathOverride.status, 403);
  });
});

test('AC1: the answer is cached until the head sha, transitions.jsonl or wave_reviews.jsonl changes', async () => {
  const { dir } = makeWaveRepo({ name: 'cache' });
  const rt = runtimeDirOf(dir);
  const transitions = path.join(rt, 'transitions.jsonl');
  const reviews = path.join(rt, 'wave_reviews.jsonl');
  appendJsonl(transitions, { seq: 1, ts: '2026-12-01T10:00:00Z', issue: 501, event: 'DISPATCHED', agent: 'coordinator' });
  appendJsonl(reviews, { seq: 1, ts: '2026-12-01T10:00:00Z', wave: 1, action: 'comment', comment_kind: 'question', body: 'why', head_sha: 'x' });
  await withServer(dir, async (base) => {
    const q = waveQuery(dir);
    const first = await getJson(base, '/api/wave-review', q);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.cached, false);
    const second = await getJson(base, '/api/wave-review', q);
    assert.equal(second.body.cached, true);
    assert.equal(second.body.payload.head.sha, first.body.payload.head.sha);

    // The head moves: a fresh run on the new commit.
    const newSha = addPreviewCommit(dir, 'src/payments/retry.py', 'def attempt():\n    return 3\n');
    const afterCommit = await getJson(base, '/api/wave-review', q);
    assert.equal(afterCommit.body.cached, false);
    assert.equal(afterCommit.body.payload.head.sha, newSha);
    assert.equal((await getJson(base, '/api/wave-review', q)).body.cached, true);

    appendJsonl(transitions, { seq: 2, ts: '2026-12-01T11:00:00Z', issue: 501, event: 'BOUNCE', agent: 'coordinator' });
    bumpMtime(transitions);
    assert.equal((await getJson(base, '/api/wave-review', q)).body.cached, false);
    assert.equal((await getJson(base, '/api/wave-review', q)).body.cached, true);

    appendJsonl(reviews, { seq: 2, ts: '2026-12-01T11:00:00Z', wave: 1, action: 'comment', comment_kind: 'nit', body: 'tidy', head_sha: newSha });
    bumpMtime(reviews);
    assert.equal((await getJson(base, '/api/wave-review', q)).body.cached, false);

    // A different query is a different cache entry.
    const other = await getJson(base, '/api/wave-review', waveQuery(dir, { workflowProfile: 'traditional' }));
    assert.equal(other.body.cached, false);
    assert.equal(other.body.payload.workflow_profile, 'traditional');
  });
});

test('AC1: Demo Mode serves a built-in sample wave without a project', async () => {
  const srv = await startTestServer(createBoardRequestHandler({ stateOpts: { noRefresh: true } }));
  try {
    const { status, body } = await getJson(srv.baseUrl, '/api/wave-review', { demo: '1' });
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.ok, true);
    assert.equal(body.demo, true);
    assert.equal(body.payload.ok, true);
    assert.ok(body.payload.by_risk.length === 3);
    assert.ok(body.strip && typeof body.strip === 'object');
  } finally {
    await srv.close();
  }
});

// ---------------------------------------------------------------------------
// AC2: the pinned verification strip
// ---------------------------------------------------------------------------

test('AC2: strip reports preview URL, verify-wave result and test counts, protected wiring edits and the adv-rev-wave verdict', async () => {
  const { dir, headSha } = makeWaveRepo({
    name: 'strip',
    previewUrl: 'https://preview.example.test/wave-{wave}',
  });
  const rt = runtimeDirOf(dir);
  appendJsonl(path.join(rt, 'wave_receipts.jsonl'), {
    ts: '2026-12-01T12:00:00Z',
    branch: 'preview/wave-1',
    head_oid: headSha,
    passed: true,
    exit_code: 0,
    timed_out: false,
    duration_seconds: 42.5,
    output_tail: '... collected 13 items\n===== 12 passed, 1 skipped in 3.20s =====\n',
  });
  appendJsonl(path.join(rt, 'transitions.jsonl'), {
    seq: 1, ts: '2026-12-01T12:05:00Z', issue: 501, pr: null, event: 'ADV_CHANGES_NEEDED',
    head_oid: headSha, agent: 'adv-rev-wave-1', reason: 'merge seam', origin: 'CODE_BUG',
  });
  appendJsonl(path.join(rt, 'transitions.jsonl'), {
    seq: 2, ts: '2026-12-01T12:30:00Z', issue: 501, pr: null, event: 'ADV_REVIEW_CLEAN',
    head_oid: headSha, agent: 'adv-rev-wave-1', reason: '',
  });
  // A verdict from another wave's reviewer must not leak in.
  appendJsonl(path.join(rt, 'transitions.jsonl'), {
    seq: 3, ts: '2026-12-01T12:40:00Z', issue: 777, pr: null, event: 'ADV_CHANGES_NEEDED',
    head_oid: headSha, agent: 'adv-rev-wave-12', reason: 'other wave', origin: 'CODE_BUG',
  });
  await withServer(dir, async (base) => {
    const { status, body } = await getJson(base, '/api/wave-review', waveQuery(dir));
    assert.equal(status, 200, JSON.stringify(body));
    const strip = body.strip;
    assert.equal(strip.previewUrl, 'https://preview.example.test/wave-1');
    assert.equal(strip.verifyWave.passed, true);
    assert.equal(strip.verifyWave.durationSeconds, 42.5);
    assert.equal(strip.verifyWave.stale, false);
    assert.deepEqual(strip.verifyWave.tests, { passed: 12, failed: 0, skipped: 1 });
    assert.equal(strip.protectedWiringEdits, 0);
    assert.equal(strip.advRevWave.agent, 'adv-rev-wave-1');
    assert.equal(strip.advRevWave.verdict, 'LGTM');
    assert.equal(strip.advRevWave.event, 'ADV_REVIEW_CLEAN');
  });
});

test('AC2: strip counts protected wiring edits and drops unsafe or missing preview URLs', async () => {
  const { dir } = makeWaveRepo({
    name: 'wiring',
    previewUrl: 'javascript:alert(1)',
    extraConfig: { protected_wiring_files: ['src/payments/retry.py'] },
  });
  await withServer(dir, async (base) => {
    const { status, body } = await getJson(base, '/api/wave-review', waveQuery(dir));
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.strip.previewUrl, null);
    assert.equal(body.strip.protectedWiringEdits, 1);
    assert.equal(body.strip.verifyWave, null);
    assert.equal(body.strip.advRevWave, null);
  });
  const plain = makeWaveRepo({ name: 'nourl' });
  await withServer(plain.dir, async (base) => {
    const { body } = await getJson(base, '/api/wave-review', waveQuery(plain.dir));
    assert.equal(body.strip.previewUrl, null);
  });
});

test('AC2: Reviewer Brief fix-only interdiffs are served for commits the swarm made after a finding', async () => {
  const { dir } = makeWaveRepo({ name: 'fixdiff' });
  const rt = runtimeDirOf(dir);
  appendJsonl(path.join(rt, 'transitions.jsonl'), {
    seq: 1, ts: '2000-01-01T00:00:00Z', issue: 501, pr: null, event: 'ADV_CHANGES_NEEDED',
    head_oid: '', agent: 'adv-rev-501', reason: 'retry banner leaks markup', origin: 'CODE_BUG', round: 1,
  });
  const fixSha = addPreviewCommit(
    dir,
    'src/payments/retry.py',
    'def attempt():\n    return 2\n\ndef retry_banner():\n    return "retry"\n',
    'Escape retry banner (#501)'
  );
  await withServer(dir, async (base) => {
    const { status, body } = await getJson(base, '/api/wave-review', waveQuery(dir));
    assert.equal(status, 200, JSON.stringify(body));
    const bugs = body.payload.by_risk.flatMap((c) => c.context_card.bugs_already_caught_by_swarm);
    const caught = bugs.find((b) => b.reason === 'retry banner leaks markup');
    assert.ok(caught, JSON.stringify(bugs));
    assert.ok(caught.fix_commits.some((c) => c.sha === fixSha));
    assert.match(body.fixDiffs[fixSha], /^\+    return "retry"$/m);
  });
});

// ---------------------------------------------------------------------------
// AC3: the Wave Review tab
// ---------------------------------------------------------------------------

const SHA1 = '0000000000000000000000000000000000000001';
const SHA2 = '0000000000000000000000000000000000000002';
const SHA3 = '0000000000000000000000000000000000000003';
const EVIL_PATH = 'src/<img src=x onerror=alert(1)>.py';

function card(extra = {}) {
  return {
    what_changed: ['<i>changed</i> 1 file'],
    bugs_already_caught_by_swarm: [],
    human_check_prompts: ['Confirm <iframe src=y> is fine'],
    ...extra,
  };
}

function sampleResponse(profile = 'agent_optimized', overrides = {}) {
  const files = [
    {
      path: EVIL_PATH, old_path: null, status: 'M', added: 2, removed: 1, changed_lines: 3, binary: false,
      tier: 'must_read', risk_score: 40, risk_signals: ['sensitive_path'], risk_reasons: ['<b>auth</b> path'],
      agent_unit: null, tickets: [501], commits: [SHA2], hotspot: false,
    },
    {
      path: 'src/payments/retry.py', old_path: null, status: 'M', added: 3, removed: 0, changed_lines: 3,
      binary: false, tier: 'skim', risk_score: 0, risk_signals: [], risk_reasons: ['plain'],
      agent_unit: null, tickets: [501], commits: [SHA2], hotspot: false,
    },
    {
      path: 'tests/test_retry.py', old_path: null, status: 'A', added: 2, removed: 0, changed_lines: 2,
      binary: false, tier: 'collapsed', risk_score: 0, risk_signals: ['test_file'], risk_reasons: ['test'],
      agent_unit: null, tickets: [501], commits: [SHA2], hotspot: false,
    },
  ];
  const ac = [
    { id: 'AC1', text: 'retries <em>once</em>', tests: [{ file: 'tests/test_retry.py', name: 'test_ac1_retries_once' }], status: 'verified' },
    { id: 'AC2', text: 'gives up after three tries', tests: [], status: 'unmapped' },
  ];
  const virtual =
    profile === 'agent_optimized'
      ? [
          {
            id: 'vf:src', directory: 'src', tier: 'must_read', total_lines: 3,
            content: `=== AGENT_UNIT ${EVIL_PATH} [M] +2/-1 ===\n+<script>alert(2)</script>\n`,
            boundaries: [{ path: EVIL_PATH, start_line: 1, end_line: 2, agent_unit: null, tier: 'must_read', status: 'M', changed_lines: 3 }],
          },
        ]
      : [
          {
            path: EVIL_PATH, tier: 'must_read', changed_lines: 3, split: true,
            sections: [{ symbol: '<svg onload=alert(3)>', kind: 'function', start_line: 1, end_line: 3, changed_lines: 3, hunks: 1, risk_score: 90 }],
          },
        ];
  return {
    ok: true,
    cached: false,
    viewOnly: false,
    reviewSurface: 'coordinator_ui',
    autoMerge: false,
    payload: {
      ok: true,
      schema_version: 1,
      base: { ref: 'main', sha: SHA1 },
      head: { ref: 'preview/wave-1', sha: SHA2 },
      merge_base: SHA1,
      wave: 1,
      workflow_profile: profile,
      summary: { files: 3, added: 7, removed: 1, must_read: 1, skim: 1, collapsed: 1, tickets: [501] },
      files,
      lineage: [{ sha: SHA2, parents: [SHA1], subject: 'Add retry <b>(#501)</b>', tickets: [501], is_merge: false, files: files.map((f) => f.path) }],
      acceptance: { tickets: { 501: ac }, verify_wave: null, gate_receipt: null },
      by_risk: [
        {
          tier: 'must_read', title: 'Must Read', files: [EVIL_PATH],
          context_card: card({
            bugs_already_caught_by_swarm: [
              {
                ticket: 501, event: 'ADV_CHANGES_NEEDED', round: 1, origin: 'CODE_BUG',
                reason: '<script>alert("caught")</script>',
                fix_commits: [{ sha: SHA3, subject: 'Fix <u>it</u>' }],
              },
            ],
          }),
        },
        { tier: 'skim', title: 'Skim', files: ['src/payments/retry.py'], context_card: card() },
        { tier: 'collapsed', title: 'Collapsed', files: ['tests/test_retry.py'], context_card: card() },
      ],
      by_ticket: [
        { ticket: 501, key: '#501', files: files.map((f) => f.path), commits: [SHA2], acceptance_checklist: ac, context_card: card() },
      ],
      virtual_files: virtual,
      review_status: {
        ok: true, wave: 1, state: 'AWAITING_WAVE_REVIEW', reviewer: null, last_reviewed_head_sha: null,
        current_head_sha: SHA2, head_ref: 'preview/wave-1', summary: null, decided_at: null,
        open_blocking_comments: 1,
        comments: [
          { seq: 1, ts: '2026-12-01T10:00:00Z', wave: 1, action: 'comment', head_sha: SHA2, comment_kind: 'fix', file: EVIL_PATH, line: 2, ticket: 501, body: '<img src=y onerror=alert(4)>', blocking: true, deferred_nit: null },
        ],
        decisions: [],
      },
    },
    strip: {
      previewUrl: 'javascript:alert(5)',
      verifyWave: { passed: true, durationSeconds: 42, stale: false, headOid: SHA2, tests: { passed: 12, failed: 0, skipped: 1 } },
      protectedWiringEdits: 0,
      advRevWave: { agent: 'adv-rev-wave-1', verdict: 'LGTM', event: 'ADV_REVIEW_CLEAN', headOid: SHA2, ts: '2026-12-01T12:30:00Z' },
    },
    diffs: {
      [EVIL_PATH]: '@@ -1,2 +1,3 @@\n def token_scope():\n-    return 1\n+    return "<script>alert(6)</script>"\n+    # <b>bold</b>\n',
      'src/payments/retry.py': '@@ -1,2 +1,5 @@\n def attempt():\n+    return 2\n',
      'tests/test_retry.py': '@@ -0,0 +1,2 @@\n+def test_ac1_retries_once():\n+    assert True\n',
    },
    fixDiffs: { [SHA3]: '@@ -1 +1 @@\n-<b>old</b>\n+<b>new</b>\n' },
    sinceLastReview: null,
    ...overrides,
  };
}

function renderHtml(resp, viewState = null) {
  const harness = loadWaveReviewUi();
  harness.sandbox.__resp = resp;
  harness.sandbox.__vs = viewState;
  return harness.run('buildWaveReviewHtml(__resp, __vs || defaultWaveReviewViewState())');
}

function chapterTag(html, tier) {
  const m = html.match(new RegExp(`<section[^>]*data-tier="${tier}"[^>]*>`));
  assert.ok(m, `missing chapter for ${tier}`);
  return m[0];
}

test('AC3: default view is By Risk Tier with Must Read open, Skim compact and Collapsed folded behind the AC checklist', () => {
  const html = renderHtml(sampleResponse('agent_optimized'));
  assert.match(html, /data-wave-mode="risk"[^>]*class="[^"]*\bactive\b|class="[^"]*\bactive\b[^"]*"[^>]*data-wave-mode="risk"/);
  assert.match(html, />By Risk Tier</);
  assert.match(html, />Virtual File</);
  assert.match(html, />By Ticket</);
  assert.doesNotMatch(html, />Risk Hunks</);

  assert.match(chapterTag(html, 'must_read'), /data-expanded="true"/);
  assert.match(chapterTag(html, 'skim'), /data-compact="true"/);
  const collapsed = chapterTag(html, 'collapsed');
  assert.match(collapsed, /data-expanded="false"/);
  const afterCollapsed = html.slice(html.indexOf(collapsed));
  assert.match(afterCollapsed, /data-ac-checklist/);
  assert.match(afterCollapsed, /AC1/);
  assert.match(afterCollapsed, /AC2/);
  assert.match(afterCollapsed, /retries &lt;em&gt;once&lt;\/em&gt;/);
});

test('AC3: traditional repos label the second mode Risk Hunks and render section hunks', () => {
  const resp = sampleResponse('traditional');
  const html = renderHtml(resp);
  assert.match(html, />Risk Hunks</);
  assert.doesNotMatch(html, />Virtual File</);
  const harness = loadWaveReviewUi();
  harness.sandbox.__resp = resp;
  const hunks = harness.run("buildWaveReviewHtml(__resp, { ...defaultWaveReviewViewState(), mode: 'virtual' })");
  assert.match(hunks, /data-risk-hunk/);
  assert.match(hunks, /&lt;svg onload=alert\(3\)&gt;/);
});

test('AC3: Virtual File and By Ticket modes render their chapters', () => {
  const resp = sampleResponse('agent_optimized');
  const harness = loadWaveReviewUi();
  harness.sandbox.__resp = resp;
  const vf = harness.run("buildWaveReviewHtml(__resp, { ...defaultWaveReviewViewState(), mode: 'virtual' })");
  assert.match(vf, /data-virtual-file="vf:src"/);
  assert.match(vf, /&lt;script&gt;alert\(2\)&lt;\/script&gt;/);
  const byTicket = harness.run("buildWaveReviewHtml(__resp, { ...defaultWaveReviewViewState(), mode: 'ticket' })");
  assert.match(byTicket, /data-ticket-chapter="#501"/);
  assert.match(byTicket, /data-ac-checklist/);
});

test('AC3: every chapter has a Reviewer Brief with what changed, what reviewers caught and what to verify', () => {
  const resp = sampleResponse('agent_optimized');
  const html = renderHtml(resp);
  const briefs = html.match(/data-reviewer-brief/g) || [];
  assert.equal(briefs.length, 3);
  assert.match(html, /What changed/);
  assert.match(html, /Already caught by reviewers/);
  assert.match(html, /What you should verify/);
  assert.match(html, new RegExp(`data-fix-diff-toggle="${SHA3}"`));
  // The fix-only interdiff is hidden until toggled.
  assert.doesNotMatch(html, /&lt;b&gt;new&lt;\/b&gt;/);
  const harness = loadWaveReviewUi();
  harness.sandbox.__resp = resp;
  const open = harness.run(
    `buildWaveReviewHtml(__resp, { ...defaultWaveReviewViewState(), fixDiffOpen: { '${SHA3}': true } })`
  );
  assert.match(open, /&lt;b&gt;new&lt;\/b&gt;/);
});

test('AC3: the pinned verification strip shows preview, verify-wave, wiring and adv-rev-wave', () => {
  const safe = sampleResponse('agent_optimized', {
    strip: {
      previewUrl: 'https://preview.example.test/wave-1',
      verifyWave: { passed: true, durationSeconds: 42, stale: false, headOid: SHA2, tests: { passed: 12, failed: 0, skipped: 1 } },
      protectedWiringEdits: 0,
      advRevWave: { agent: 'adv-rev-wave-1', verdict: 'LGTM', event: 'ADV_REVIEW_CLEAN', headOid: SHA2, ts: '' },
    },
  });
  const html = renderHtml(safe);
  assert.match(html, /data-wave-strip/);
  assert.match(html, /href="https:\/\/preview\.example\.test\/wave-1"/);
  assert.match(html, /12 passed/);
  assert.match(html, /42s/);
  assert.match(html, /0 protected wiring edits/);
  assert.match(html, /adv-rev-wave-1/);
  assert.match(html, /LGTM/);
});

// ---------------------------------------------------------------------------
// AC4: escaping and theme
// ---------------------------------------------------------------------------

test('AC4: diff, path, comment, brief and URL text is escaped (no XSS)', () => {
  for (const profile of ['agent_optimized', 'traditional']) {
    for (const mode of ['risk', 'virtual', 'ticket']) {
      const harness = loadWaveReviewUi();
      harness.sandbox.__resp = sampleResponse(profile, {
        sinceLastReview: {
          fromSha: SHA1, toSha: SHA2,
          files: [{ path: EVIL_PATH, added: 1, removed: 0 }],
          diff: '+<script>alert(7)</script>\n',
        },
      });
      const html = harness.run(
        `buildWaveReviewHtml(__resp, { ...defaultWaveReviewViewState(), mode: '${mode}', fixDiffOpen: { '${SHA3}': true } })`
      );
      const where = `${profile}/${mode}`;
      assert.doesNotMatch(html, /<script/i, where);
      assert.doesNotMatch(html, /<img/i, where);
      assert.doesNotMatch(html, /<iframe/i, where);
      assert.doesNotMatch(html, /<svg/i, where);
      assert.doesNotMatch(html, /<(b|i|u|em)>/i, where);
      assert.doesNotMatch(html, /<[a-z]+[^>]*\son(error|load)=/i, where);
      assert.doesNotMatch(html, /href="javascript:/i, where);
      assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/, where);
    }
  }
  const risk = renderHtml(sampleResponse('agent_optimized'));
  assert.match(risk, /&lt;script&gt;alert\(6\)&lt;\/script&gt;/);
  assert.match(risk, /&lt;img src=y onerror=alert\(4\)&gt;/);
});

test('AC4: Wave Review styles use the sidecar theme variables and no fixed colors', () => {
  // #188: the Wave Review rules live in their own stylesheet, wave_review.css.
  const css = fs.readFileSync(path.join(BOARD_DIR, 'wave_review.css'), 'utf-8');
  const rules = [...css.matchAll(/([^{}]*\.wave-[^{}]*)\{([^{}]*)\}/g)];
  assert.ok(rules.length >= 8, `expected Wave Review rules in wave_review.css, found ${rules.length}`);
  const bodies = rules.map((m) => m[2]).join('\n');
  for (const v of ['--background', '--foreground', '--card', '--primary']) {
    assert.ok(bodies.includes(`var(${v}`), `Wave Review styles must use var(${v})`);
  }
  for (const [, selector, body] of rules) {
    assert.doesNotMatch(body, /#[0-9a-f]{3,8}\b/i, `${selector.trim()} uses a fixed hex color`);
    assert.doesNotMatch(body, /\brgba?\(\s*\d/i, `${selector.trim()} uses a fixed rgb color`);
  }
});

// ---------------------------------------------------------------------------
// Wiring: the tab, its script and the view switch
// ---------------------------------------------------------------------------

test('Wiring: index.html, BOARD_UI_SCRIPTS and the view switch know the Wave Review tab', () => {
  const html = fs.readFileSync(path.join(BOARD_DIR, 'index.html'), 'utf-8');
  assert.match(html, /id="tab-wave-review"[^>]*role="tab"|role="tab"[^>]*id="tab-wave-review"/s);
  assert.match(html, />Wave Review</);
  assert.match(html, /id="wave-review-view"/);
  assert.match(html, /id="wave-review-root"/);
  const tags = [...html.matchAll(/<script src="([^"]+)"><\/script>/g)].map((m) => m[1]);
  assert.ok(tags.includes('/ui/wave_review.js'));
  assert.ok(tags.indexOf('/ui/wave_review.js') < tags.indexOf('/app.js'));

  const scripts = serverMod.BOARD_UI_SCRIPTS;
  assert.ok(scripts.includes('ui/wave_review.js'));
  assert.ok(scripts.indexOf('ui/wave_review.js') < scripts.indexOf('app.js'));
  assert.ok(serverMod.buildBoardHtml().includes('function buildWaveReviewHtml'));

  const appSrc = fs.readFileSync(path.join(BOARD_DIR, 'app.js'), 'utf-8');
  assert.match(appSrc, /tab-wave-review/);
  assert.match(appSrc, /pollWaveReview/);

  for (const rel of ['lib/wave_review.mjs', 'ui/wave_review.js']) {
    const text = fs.readFileSync(path.join(BOARD_DIR, rel), 'utf-8');
    assert.ok(text.startsWith('// Copyright 2026 Google LLC'), `${rel} needs the license header`);
    assert.ok(text.split('\n').length <= 2500, `${rel} is over 2,500 lines`);
  }
});

test('Wiring: ?view=wave-review opens the tab and applyActiveView shows only its view', () => {
  const harness = loadWaveReviewUi({ search: '?view=wave-review' });
  assert.equal(harness.run('ui.activeView'), 'wave-review');
  harness.run('applyActiveView()');
  assert.equal(harness.elements.get('wave-review-view').classList.contains('hidden'), false);
  assert.equal(harness.elements.get('pipeline-view').classList.contains('hidden'), true);
  assert.equal(harness.elements.get('scorecard-view').classList.contains('hidden'), true);
  assert.equal(harness.elements.get('settings-view').classList.contains('hidden'), true);
  assert.ok(harness.calls.some((c) => c.url.startsWith('/api/wave-review?')), 'opening the tab polls /api/wave-review');
});

// ---------------------------------------------------------------------------
// #185 / #186 / #188: Wave Review V2 (guided walkthrough, Focus Mode, dynamic head)
// ---------------------------------------------------------------------------

const tick = () => new Promise((resolve) => setTimeout(resolve, 15));

function fakeStore(init = {}) {
  const m = new Map(Object.entries(init));
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
  };
}

// A tab root that records its listeners, so a test can fire the real change handler.
function captureRoot(harness) {
  const listeners = {};
  const root = {
    innerHTML: '',
    addEventListener: (type, fn) => {
      (listeners[type] ||= []).push(fn);
    },
    contains: () => false,
  };
  harness.elements.set('wave-review-root', root);
  const fire = (type, target, extra = {}) => {
    const event = { target, prevented: false, preventDefault() {
      event.prevented = true;
    }, ...extra };
    for (const fn of listeners[type] || []) fn(event);
    return event;
  };
  return { root, listeners, fire };
}

function headParams(harness) {
  return harness.calls
    .filter((c) => c.url.startsWith('/api/wave-review?'))
    .map((c) => new URL(c.url, 'http://board.test').searchParams.get('head'));
}

function cssBodies(css, selector) {
  const out = [];
  const plain = css.replace(/\/\*[\s\S]*?\*\//g, '');
  for (const m of plain.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = m[1].split(',').map((s) => s.trim().replace(/\s+/g, ' '));
    if (selectors.includes(selector)) out.push(m[2]);
  }
  return out.join('\n');
}

function readWaveCss() {
  return fs.readFileSync(path.join(BOARD_DIR, 'wave_review.css'), 'utf-8');
}

function slice(html, startMarker, endMarker) {
  const start = html.indexOf(startMarker);
  assert.ok(start >= 0, `missing ${startMarker}`);
  const end = endMarker ? html.indexOf(endMarker, start + startMarker.length) : -1;
  return html.slice(start, end > start ? end : undefined);
}

function focusBar(html) {
  return slice(html, 'data-wave-focus-bar', '</section>');
}

function execBrief(html) {
  return slice(html, 'data-wave-exec-brief', '</section>');
}

function stepTag(html, step) {
  const m = html.match(new RegExp(`<details[^>]*data-step="${step}"[^>]*>`));
  assert.ok(m, `missing step ${step}`);
  return m[0];
}

function stepBody(html, step) {
  const order = ['try', 'focus', 'chapters', 'tests'];
  const next = order[order.indexOf(step) + 1];
  return slice(html, `data-step="${step}"`, next ? `data-step="${next}"` : null);
}

function defaultV2State() {
  return { mode: 'risk', fixDiffOpen: {}, expanded: {}, openFiles: {}, composer: null, sinceOpen: true };
}

const BREAKDOWN = {
  core_logic: { files: 1, added: 3, removed: 0, changed_lines: 3, pct: 37.5 },
  ui_components: { files: 0, added: 0, removed: 0, changed_lines: 0, pct: 0 },
  styling_assets: { files: 0, added: 0, removed: 0, changed_lines: 0, pct: 0 },
  tests_fixtures: { files: 1, added: 5, removed: 0, changed_lines: 5, pct: 62.5 },
};

// The sample wave with the #187 fields: per-file category / summary / why_flagged,
// line_breakdown and (optionally) wave_brief.
function v2Response({ brief = true, ...overrides } = {}) {
  const resp = sampleResponse('agent_optimized', overrides);
  const p = resp.payload;
  p.files[0].category = 'core_logic';
  p.files[0].summary = 'Narrows the <b>token</b> scope.';
  p.files[0].why_flagged = 'Touches <i>auth</i> session code.';
  p.files[1].category = 'core_logic';
  p.files[1].summary = null;
  p.files[1].why_flagged = null;
  p.files[2].category = 'tests_fixtures';
  p.files[2].summary = null;
  p.files[2].why_flagged = null;
  p.line_breakdown = BREAKDOWN;
  p.wave_brief = brief
    ? {
        head_sha: SHA2,
        wave: 1,
        executive_summary: 'Retries a declined card <em>once</em>.',
        human_judgment_callouts: [
          'ADV_CHANGES_NEEDED was raised on #501; confirm the fix holds.',
          'WEAK_TESTS: the retry test only checks the happy path.',
          'Decide whether <b>three</b> tries is the right limit.',
        ],
        preview_walkthrough: ['Open the checkout page', 'Decline a card <script>x</script> and watch it retry'],
        file_summaries: {},
      }
    : null;
  return resp;
}

// #185 ---------------------------------------------------------------------

test('#185 AC1: with no pinned head the tab follows the latest waveGate.branch, else preview/wave-1', async () => {
  const harness = loadWaveReviewUi();
  assert.equal(harness.run('resolveWaveHead()'), 'preview/wave-1');
  harness.run("ui.lastData = { waveGate: { status: 'passed', branch: 'preview/wave-2', headOid: 'x' } };");
  assert.equal(harness.run('resolveWaveHead()'), 'preview/wave-2');
  await harness.run('pollWaveReview({ force: true })');
  assert.deepEqual(headParams(harness), ['preview/wave-2']);
  harness.run('ui.lastData = { waveGate: null };');
  assert.equal(harness.run('resolveWaveHead()'), 'preview/wave-1');
  harness.run("ui.lastData = { waveGate: { status: 'failed', branch: '' } };");
  assert.equal(harness.run('resolveWaveHead()'), 'preview/wave-1');
});

test('#185 AC1: a new wave receipt re-polls the open tab at once on the new branch', async () => {
  const harness = loadWaveReviewUi({ search: '?view=wave-review' });
  await harness.run('pollWaveReview({ force: true })');
  assert.deepEqual(headParams(harness), ['preview/wave-1']);
  harness.run("ui.lastData = { waveGate: { status: 'passed', branch: 'preview/wave-3' } };");
  // Well inside the 15s refresh window: only the branch change triggers this poll.
  harness.run('maybeRefreshWaveReview()');
  await tick();
  assert.deepEqual(headParams(harness), ['preview/wave-1', 'preview/wave-3']);
  harness.run('maybeRefreshWaveReview()');
  await tick();
  assert.equal(headParams(harness).length, 2, 'no extra poll while the branch is unchanged');
});

test('#185 AC1/AC3: ?waveHead= pins the branch over waveGate.branch', async () => {
  const harness = loadWaveReviewUi({ search: '?waveHead=preview/wave-7' });
  harness.run("ui.lastData = { waveGate: { status: 'passed', branch: 'preview/wave-2' } };");
  assert.equal(harness.run('resolveWaveHead()'), 'preview/wave-7');
  await harness.run('pollWaveReview({ force: true })');
  assert.deepEqual(headParams(harness), ['preview/wave-7']);
});

test('#185 AC3: typing a branch into #wave-head-input pins it across background polls and reloads', async () => {
  const harness = loadWaveReviewUi({ search: '?view=wave-review' });
  const { fire } = captureRoot(harness);
  harness.run("ui.lastData = { waveGate: { status: 'passed', branch: 'preview/wave-2' } };");
  harness.sandbox.__resp = v2Response();
  harness.run('ui.waveReview.data = __resp; renderWaveReview()');
  assert.ok(harness.run('ui.waveReview.data'), 'a wave is on screen before the reviewer switches');
  fire('change', { id: 'wave-head-input', value: '  preview/wave-5 ', getAttribute: () => null, dataset: {} });
  assert.equal(harness.run('ui.waveReview.data'), null, 'the old wave is dropped while the new one loads');
  await tick();
  assert.deepEqual(headParams(harness), ['preview/wave-5']);
  // A newer receipt does not override the reviewer's choice.
  harness.run("ui.lastData = { waveGate: { status: 'passed', branch: 'preview/wave-9' } };");
  assert.equal(harness.run('resolveWaveHead()'), 'preview/wave-5');
  harness.run('ui.waveReview.lastPollMs = 0; maybeRefreshWaveReview()');
  await tick();
  assert.deepEqual(headParams(harness), ['preview/wave-5', 'preview/wave-5']);
});

test('#185 AC2: the branch input stays on screen when the wave cannot be loaded', async () => {
  const err = renderHtml({ ok: false, error: 'No branch <b>preview/wave-9</b> in this repository.' });
  assert.match(err, /id="wave-head-input"/);
  assert.match(err, /No branch &lt;b&gt;preview\/wave-9&lt;\/b&gt; in this repository\./);
  assert.ok(err.indexOf('id="wave-head-input"') < err.indexOf('No branch'), 'the error sits beneath the controls');
  assert.doesNotMatch(err, /<b>/);
  const loading = renderHtml(null);
  assert.match(loading, /id="wave-head-input"/);

  const harness = loadWaveReviewUi({ search: '?view=wave-review' });
  const { root } = captureRoot(harness);
  harness.run("ui.lastData = { waveGate: { status: 'passed', branch: 'preview/wave-4' } };");
  harness.run("ui.waveReview.data = null; ui.waveReview.error = 'wave-review refused the request.'; renderWaveReview();");
  assert.match(root.innerHTML, /id="wave-head-input"[^>]*value="preview\/wave-4"/);
  assert.match(root.innerHTML, /wave-review refused the request\./);

  // The real 422 path: a loaded wave, then GET /api/wave-review refuses the branch.
  const refusing = loadWaveReviewUi({
    search: '?view=wave-review',
    fetchImpl: async () => ({
      ok: false,
      status: 422,
      json: async () => ({ ok: false, error: 'No branch <i>preview/wave-4</i> in this repository.' }),
    }),
  });
  const cap = captureRoot(refusing);
  refusing.sandbox.__resp = v2Response();
  refusing.run("ui.lastData = { waveGate: { status: 'passed', branch: 'preview/wave-4' } }; ui.waveReview.data = __resp;");
  await refusing.run('pollWaveReview({ force: true })');
  assert.deepEqual(headParams(refusing), ['preview/wave-4']);
  assert.equal(refusing.run('ui.waveReview.data'), null);
  assert.match(cap.root.innerHTML, /id="wave-head-input"[^>]*value="preview\/wave-4"/);
  assert.match(cap.root.innerHTML, /No branch &lt;i&gt;preview\/wave-4&lt;\/i&gt; in this repository\./);
  assert.ok(
    cap.root.innerHTML.indexOf('id="wave-head-input"') < cap.root.innerHTML.indexOf('No branch'),
    'the 422 error sits beneath the controls'
  );
  assert.doesNotMatch(cap.root.innerHTML, /data-wave-exec-brief/, 'the stale wave is not shown under the error');
});

// #186 ---------------------------------------------------------------------

test('#186 AC1/AC3: Reviewer Brief columns contain long text instead of overlapping', () => {
  const css = readWaveCss();
  const col = cssBodies(css, '.wave-brief-col');
  assert.match(col, /min-width:\s*0/);
  assert.match(col, /overflow-wrap:\s*anywhere/);
  assert.match(col, /word-break:\s*break-word/);
  assert.match(cssBodies(css, '.wave-brief'), /minmax\(\s*min\(\s*220px,\s*100%\s*\),\s*1fr\s*\)/);
  assert.match(cssBodies(css, '.wave-brief li'), /overflow-wrap:\s*anywhere/);
  assert.match(cssBodies(css, '.wave-fix-commit'), /overflow-wrap:\s*anywhere/);
  const fixDiff = cssBodies(css, '.wave-fix-commit .wave-diff');
  assert.match(fixDiff, /overflow-x:\s*auto/);
  assert.match(fixDiff, /max-width:\s*100%/);
});

test('#186/#188: wave_review.css is linked, served as text/css and inlined into the page', async () => {
  const html = fs.readFileSync(path.join(BOARD_DIR, 'index.html'), 'utf-8');
  assert.match(html, /<link rel="stylesheet" href="\/wave_review\.css" \/>/);
  const styles = fs.readFileSync(path.join(BOARD_DIR, 'styles.css'), 'utf-8');
  assert.doesNotMatch(styles, /\.wave-brief\b/, 'the Wave Review rules moved out of styles.css');
  const css = readWaveCss();
  assert.ok(css.startsWith('/*') && css.includes('Copyright 2026 Google LLC'), 'wave_review.css needs the license header');
  const page = serverMod.buildBoardHtml();
  assert.doesNotMatch(page, /href="\/wave_review\.css"/);
  assert.ok(page.includes('.wave-brief-col'), 'buildBoardHtml inlines wave_review.css');
  const { dir } = makeWaveRepo({ name: 'cssroute' });
  await withServer(dir, async (base) => {
    const res = await fetch(`${base}/wave_review.css`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /text\/css/);
    assert.match(await res.text(), /\.wave-focus-bar/);
  });
});

// #188 AC1: Focus Mode -------------------------------------------------------

test('#188 AC1: the Wave Review tab puts the page in Focus Mode and other tabs leave it', () => {
  const harness = loadWaveReviewUi({ search: '?view=wave-review' });
  harness.run('applyActiveView()');
  assert.equal(harness.sandbox.document.body.classList.contains('wave-focus-mode'), true);
  harness.run("ui.activeView = 'pipeline'; applyActiveView()");
  assert.equal(harness.sandbox.document.body.classList.contains('wave-focus-mode'), false);

  const css = readWaveCss();
  for (const id of ['#telemetry-strip', '#global-directive-form', '#archived-swarm-banner']) {
    assert.match(cssBodies(css, `body.wave-focus-mode ${id}`), /display:\s*none/, `${id} hides in Focus Mode`);
  }
  assert.match(cssBodies(css, '.wave-focus-bar'), /position:\s*sticky/);
});

test('#188 AC1: the slim focus bar holds head, verify-wave, wiring, progress and the three actions', () => {
  const html = renderHtml(v2Response());
  const bar = focusBar(html);
  assert.match(bar, /id="wave-head-input"/);
  assert.match(bar, /Wave 1/);
  assert.match(bar, /verify-wave passed/);
  assert.match(bar, /0 protected wiring edits/);
  assert.match(bar, /data-focus-progress[^>]*>[^<]*0 \/ 1 Focus Reviewed/);
  assert.match(bar, /id="wave-btn-approve"[^>]*>Approve &amp; Merge Wave/);
  assert.match(bar, /id="wave-btn-send-fix"[^>]*>Send Fix to Swarm/);
  assert.match(bar, /id="wave-btn-defer-nit"[^>]*>Defer to Nit Backlog/);
});

// #188 AC2: Executive Wave Brief --------------------------------------------

test('#188 AC2: the Executive Wave Brief shows the summary, plain-English callouts and no raw ledger tokens', () => {
  const card = execBrief(renderHtml(v2Response()));
  assert.match(card, /Retries a declined card &lt;em&gt;once&lt;\/em&gt;\./);
  assert.match(card, /confirm the fix holds/);
  assert.match(card, /the retry test only checks the happy path/);
  assert.match(card, /Decide whether &lt;b&gt;three&lt;\/b&gt; tries/);
  assert.doesNotMatch(card, /ADV_CHANGES_NEEDED|WEAK_TESTS|CODE_BUG/);
  assert.equal((card.match(/data-judgment-callout\b/g) || []).length, 3);
});

test('#188 AC2: without wave_brief.json the brief falls back to plain English and still renders cleanly', () => {
  const html = renderHtml(v2Response({ brief: false }));
  const card = execBrief(html);
  assert.match(card, /3 files/);
  assert.match(card, /\+7\/-1/);
  assert.match(card, /Confirm &lt;iframe src=y&gt; is fine/, 'callouts fall back to the Must Read prompts');
  assert.doesNotMatch(card, /ADV_CHANGES_NEEDED|WEAK_TESTS|CODE_BUG/);
  assert.doesNotMatch(html, /undefined|>null</);
  // An older payload with none of the #187 fields renders too.
  const legacy = renderHtml(sampleResponse('agent_optimized'));
  assert.match(legacy, /data-wave-exec-brief/);
  assert.doesNotMatch(legacy, /undefined|NaN|>null</);
});

test('#188 AC2: the stacked line-breakdown bar has four labelled segments with lines and percentages', () => {
  const card = execBrief(renderHtml(v2Response()));
  assert.match(card, /data-line-breakdown/);
  const segs = [...card.matchAll(/data-breakdown-segment="([a-z_]+)"[^>]*style="width:\s*([\d.]+)%/g)].map((m) => [m[1], Number(m[2])]);
  assert.deepEqual(segs, [
    ['tests_fixtures', 62.5],
    ['styling_assets', 0],
    ['ui_components', 0],
    ['core_logic', 37.5],
  ]);
  for (const label of ['Tests &amp; Fixtures', 'Styling / CSS', 'UI Components', 'Core Logic &amp; Server']) {
    assert.ok(card.includes(label), `missing ${label}`);
  }
  assert.match(card, /5 lines/);
  assert.match(card, /62\.5%/);
  assert.match(card, /3 lines/);

  const evil = v2Response();
  evil.payload.line_breakdown = { ...BREAKDOWN, core_logic: { ...BREAKDOWN.core_logic, pct: '50%;background:url(x)' } };
  const evilCard = execBrief(renderHtml(evil));
  assert.doesNotMatch(evilCard, /url\(/);
  assert.match(evilCard, /data-breakdown-segment="core_logic"[^>]*style="width:\s*0%/);
});

// #188 AC3: four steps --------------------------------------------------------

test('#188 AC3: four collapsible steps with a sticky outline; Steps 1-2 open, Steps 3-4 folded', () => {
  const html = renderHtml(v2Response());
  assert.match(html, /<nav[^>]*class="[^"]*wave-outline/);
  for (const step of ['try', 'focus', 'chapters', 'tests']) {
    assert.match(html, new RegExp(`data-step-nav="${step}"`));
  }
  assert.match(stepTag(html, 'try'), /\sopen/);
  assert.match(stepTag(html, 'focus'), /\sopen/);
  assert.doesNotMatch(stepTag(html, 'chapters'), /\sopen/);
  assert.doesNotMatch(stepTag(html, 'tests'), /\sopen/);
  assert.ok(html.indexOf('data-step="try"') < html.indexOf('data-step="focus"'));
  assert.ok(html.indexOf('data-step="focus"') < html.indexOf('data-step="chapters"'));
  assert.ok(html.indexOf('data-step="chapters"') < html.indexOf('data-step="tests"'));
  const opened = renderHtml(v2Response(), { ...defaultV2State(), steps: { chapters: true, try: false } });
  assert.match(stepTag(opened, 'chapters'), /\sopen/);
  assert.doesNotMatch(stepTag(opened, 'try'), /\sopen/);
  assert.match(cssBodies(readWaveCss(), '.wave-outline'), /position:\s*sticky/);
});

test('#188 AC3 Step 1: Try the Solution shows the live preview and the walkthrough checklist', () => {
  const resp = v2Response({
    strip: {
      previewUrl: 'https://preview.example.test/wave-1',
      verifyWave: null,
      protectedWiringEdits: 0,
      advRevWave: null,
    },
  });
  const step = stepBody(renderHtml(resp), 'try');
  assert.match(step, /href="https:\/\/preview\.example\.test\/wave-1"/);
  assert.match(step, /Open the checkout page/);
  assert.match(step, /Decline a card &lt;script&gt;x&lt;\/script&gt; and watch it retry/);
  assert.equal((step.match(/data-walkthrough-item/g) || []).length, 2);
  const none = stepBody(renderHtml(v2Response({ brief: false })), 'try');
  assert.match(none, /No live preview configured/);
});

test('#188 AC3 Step 2: Focus Code lists only high-risk files as collapsed one-line cards', () => {
  const html = renderHtml(v2Response());
  const step = stepBody(html, 'focus');
  const cards = step.match(/data-focus-file="[^"]*"/g) || [];
  assert.equal(cards.length, 1, 'only the Must Read file is a focus card');
  assert.ok(!step.includes('data-focus-file="src/payments/retry.py"'));
  const details = step.match(/<details[^>]*data-wave-file="[^"]*"[^>]*>/);
  assert.ok(details, 'the focus card folds its diff in a <details>');
  assert.doesNotMatch(details[0], /\sopen/, 'focus cards start collapsed');
  const card = slice(step, 'data-focus-file', '</article>');
  const summary = slice(card, '<summary', '</summary>');
  assert.match(summary, /src\/&lt;img src=x onerror=alert\(1\)&gt;\.py/);
  assert.match(summary, /\+2\/-1/);
  assert.match(summary, /Narrows the &lt;b&gt;token&lt;\/b&gt; scope\./);
  assert.match(summary, /Touches &lt;i&gt;auth&lt;\/i&gt; session code\./);
  assert.match(step, /<input[^>]*type="checkbox"[^>]*data-mark-reviewed=/);
  assert.match(step, /Mark Reviewed/);
  // The Must Read Reviewer Brief and chapter comment live in Step 2.
  assert.match(step, /data-tier="must_read"/);
  assert.match(step, /data-chapter-comment="must_read"/);
});

test('#188 AC3 Step 2: a focus card opens for its composer, and Mark Reviewed dims and closes it', () => {
  const resp = v2Response();
  const composing = renderHtml(resp, {
    ...defaultV2State(),
    mode: 'ticket',
    steps: { chapters: true },
    composer: { file: EVIL_PATH, line: 2, kind: 'fix', surface: 'focus' },
  });
  const step = stepBody(composing, 'focus');
  assert.match(step, /<details[^>]*data-wave-file="[^"]*"[^>]*\sopen/);
  assert.equal((composing.match(/class="wave-composer"/g) || []).length, 1, 'one composer, even with By Ticket open');

  const reviewed = renderHtml(resp, { ...defaultV2State(), reviewed: { [EVIL_PATH]: true }, focusOpen: { [EVIL_PATH]: true } });
  const done = stepBody(reviewed, 'focus');
  assert.match(done, /data-focus-file="[^"]*"[^>]*data-reviewed="true"|data-reviewed="true"[^>]*data-focus-file=/);
  assert.doesNotMatch(done, /<details[^>]*data-wave-file="[^"]*"[^>]*\sopen/, 'a reviewed card collapses');
  assert.match(done, /<input[^>]*data-mark-reviewed=[^>]*\schecked/);
  assert.match(focusBar(reviewed), /1 \/ 1 Focus Reviewed/);
});

test('#188 AC3 Step 2: a composer opened in Step 3 renders only there', () => {
  const html = renderHtml(v2Response(), {
    ...defaultV2State(),
    mode: 'ticket',
    steps: { chapters: true },
    composer: { file: EVIL_PATH, line: 2, kind: 'fix', surface: 'chapters' },
  });
  assert.equal((html.match(/class="wave-composer"/g) || []).length, 1);
  assert.ok(stepBody(html, 'chapters').includes('data-composer'));
});

test('#188 AC3 Step 3: Virtual File / Risk Hunks and By Ticket views live in the folded deep-dive step', () => {
  const html = renderHtml(v2Response());
  const step = stepBody(html, 'chapters');
  assert.match(step, /data-wave-mode="risk"/);
  assert.match(step, />Virtual File</);
  assert.match(step, />By Ticket</);
  assert.match(step, /data-tier="skim"/);
  assert.match(step, /data-tier="collapsed"/);
  assert.match(step, /data-reviewer-brief/);
  const trad = stepBody(renderHtml(sampleResponse('traditional')), 'chapters');
  assert.match(trad, />Risk Hunks</);
});

test('#188 AC3 Step 4: Tests & Automated Proof shows the AC checklist and verify-wave proof, test diffs behind a toggle', () => {
  const resp = v2Response();
  const step = stepBody(renderHtml(resp), 'tests');
  assert.match(step, /data-ac-checklist/);
  assert.match(step, /AC1/);
  assert.match(step, /AC2/);
  assert.match(step, /verify-wave passed/);
  assert.match(step, /12 passed/);
  assert.match(step, /data-test-diffs-toggle[^>]*>Expand test diffs/);
  assert.doesNotMatch(step, /assert True/);
  const open = stepBody(renderHtml(resp, { ...defaultV2State(), testDiffsOpen: true }), 'tests');
  assert.match(open, /assert True/);
  assert.match(open, /data-test-diffs-toggle[^>]*>Hide test diffs/);
});

// #188 AC4: persistence and safety ------------------------------------------

test('#188 AC4: Mark Reviewed persists per (workspaceUri, headSha) and resets when the head moves', async () => {
  const store = fakeStore();
  const boot = (resp, ws = 'file:///tmp/proj-a') => {
    const harness = loadWaveReviewUi({ search: '?view=wave-review' });
    harness.sandbox.window.localStorage = store;
    const cap = captureRoot(harness);
    harness.sandbox.__resp = resp;
    harness.run(`ui.workspaceUri = ${JSON.stringify(ws)}; ui.waveReview.data = __resp; renderWaveReview();`);
    return { harness, ...cap };
  };

  const a = boot(v2Response());
  assert.match(a.root.innerHTML, /0 \/ 1 Focus Reviewed/);
  a.fire('change', {
    id: '',
    checked: true,
    dataset: { markReviewed: encodeURI(EVIL_PATH) },
    getAttribute: (n) => (n === 'data-mark-reviewed' ? encodeURI(EVIL_PATH) : null),
  });
  assert.match(a.root.innerHTML, /1 \/ 1 Focus Reviewed/);
  assert.match(a.root.innerHTML, /data-reviewed="true"/);
  const saved = JSON.parse(store.getItem('waveReviewMarks'));
  assert.deepEqual(saved['file:///tmp/proj-a'], { headSha: SHA2, files: [EVIL_PATH] });

  // A reload of the same wave head keeps the mark.
  const b = boot(v2Response());
  assert.match(b.root.innerHTML, /1 \/ 1 Focus Reviewed/);

  // Another project keeps its own marks.
  const other = boot(v2Response(), 'file:///tmp/proj-b');
  assert.match(other.root.innerHTML, /0 \/ 1 Focus Reviewed/);

  // A new head commit starts the review over.
  const moved = v2Response();
  moved.payload.head = { ref: 'preview/wave-1', sha: SHA3 };
  const c = boot(moved);
  assert.match(c.root.innerHTML, /0 \/ 1 Focus Reviewed/);
  c.harness.run(`setWaveFileReviewed(${JSON.stringify(EVIL_PATH)}, true)`);
  assert.deepEqual(JSON.parse(store.getItem('waveReviewMarks'))['file:///tmp/proj-a'], { headSha: SHA3, files: [EVIL_PATH] });
  c.harness.run(`setWaveFileReviewed(${JSON.stringify(EVIL_PATH)}, false)`);
  assert.deepEqual(JSON.parse(store.getItem('waveReviewMarks'))['file:///tmp/proj-a'], { headSha: SHA3, files: [] });
});

test('#188 AC4: V2 keeps the interdiff banner, the #182 actions and escapes everything', () => {
  for (const brief of [true, false]) {
    for (const mode of ['risk', 'virtual', 'ticket']) {
      const resp = v2Response({
        brief,
        sinceLastReview: { fromSha: SHA1, toSha: SHA2, files: [{ path: EVIL_PATH, added: 1, removed: 0 }], diff: '+<script>alert(7)</script>\n' },
      });
      const html = renderHtml(resp, {
        ...defaultV2State(),
        mode,
        steps: { chapters: true, tests: true },
        testDiffsOpen: true,
        fixDiffOpen: { [SHA3]: true },
        focusOpen: { [EVIL_PATH]: true },
      });
      const where = `brief=${brief}/${mode}`;
      assert.match(html, /data-since-last-review/, where);
      assert.match(html, /data-comment-line=/, where);
      assert.doesNotMatch(html, /<script/i, where);
      assert.doesNotMatch(html, /<img/i, where);
      assert.doesNotMatch(html, /<iframe/i, where);
      assert.doesNotMatch(html, /<(b|i|u|em)>/i, where);
      assert.doesNotMatch(html, /href="javascript:/i, where);
    }
  }
});

test('#188 AC5: Demo Mode serves the #187 fields and renders the guided walkthrough', async () => {
  const srv = await startTestServer(createBoardRequestHandler({ stateOpts: { noRefresh: true } }));
  try {
    const { status, body } = await getJson(srv.baseUrl, '/api/wave-review', { demo: '1' });
    assert.equal(status, 200, JSON.stringify(body));
    const p = body.payload;
    assert.deepEqual(Object.keys(p.line_breakdown).sort(), ['core_logic', 'styling_assets', 'tests_fixtures', 'ui_components']);
    for (const row of Object.values(p.line_breakdown)) {
      assert.equal(typeof row.changed_lines, 'number');
      assert.equal(typeof row.pct, 'number');
    }
    assert.ok(p.wave_brief && p.wave_brief.executive_summary.length > 0);
    assert.ok(p.wave_brief.human_judgment_callouts.length >= 3 && p.wave_brief.human_judgment_callouts.length <= 5);
    assert.ok(p.wave_brief.preview_walkthrough.length > 0);
    for (const f of p.files) {
      assert.ok(['core_logic', 'ui_components', 'styling_assets', 'tests_fixtures'].includes(f.category), f.path);
      assert.equal(typeof f.summary, 'string', f.path);
    }
    assert.ok(p.files.some((f) => f.tier === 'must_read' && typeof f.why_flagged === 'string' && f.why_flagged));
    const html = renderHtml(body);
    assert.match(html, /data-wave-focus-bar/);
    assert.match(html, /data-line-breakdown/);
    assert.doesNotMatch(execBrief(html), /ADV_CHANGES_NEEDED|WEAK_TESTS|CODE_BUG/);
  } finally {
    await srv.close();
  }
});

// ---------------------------------------------------------------------------
// Round 1 review regressions (B1-B5)
// ---------------------------------------------------------------------------

// A host fetch whose answers the test hands out by hand, in any order.
function manualFetch() {
  const pending = [];
  const fetchImpl = (url) =>
    new Promise((resolve) => {
      pending.push({ url: String(url), resolve });
    });
  const answer = (idx, status, body) =>
    pending[idx].resolve({ ok: status >= 200 && status < 300, status, json: async () => body });
  return { pending, fetchImpl, answer };
}

test('B1: an older poll answering last never overwrites the newer answer (same branch)', async () => {
  const net = manualFetch();
  const harness = loadWaveReviewUi({ search: '?view=wave-review', fetchImpl: net.fetchImpl });
  captureRoot(harness);
  const fresh = v2Response();
  const slow = harness.run('pollWaveReview({ force: true })');
  const fast = harness.run('pollWaveReview({ force: true })');
  await tick();
  assert.equal(net.pending.length, 2);
  net.answer(1, 200, fresh);
  await fast;
  assert.equal(harness.run('ui.waveReview.data.payload.head.sha'), SHA2);
  assert.equal(harness.run('ui.waveReview.loading'), false);
  net.answer(0, 422, { ok: false, error: 'STALE_422' });
  await slow;
  assert.equal(harness.run('ui.waveReview.data.payload.head.sha'), SHA2, 'the stale 422 is dropped');
  assert.equal(harness.run('ui.waveReview.error'), '');
});

test('B1: a stale answer for the old branch neither writes nor clears loading for the new one', async () => {
  const net = manualFetch();
  const harness = loadWaveReviewUi({ search: '?view=wave-review', fetchImpl: net.fetchImpl });
  const { fire } = captureRoot(harness);
  harness.run('renderWaveReview()');
  const first = harness.run('pollWaveReview({ force: true })');
  await tick();
  fire('change', { id: 'wave-head-input', value: 'preview/wave-2', getAttribute: () => null, dataset: {} });
  await tick();
  assert.deepEqual(headParams(harness), ['preview/wave-1', 'preview/wave-2']);
  net.answer(0, 200, v2Response());
  await first;
  assert.equal(harness.run('ui.waveReview.data'), null, 'wave-1 data does not land on the wave-2 tab');
  assert.equal(harness.run('ui.waveReview.loading'), true, 'the wave-2 poll is still in flight');
  const moved = v2Response();
  moved.payload.head = { ref: 'preview/wave-2', sha: SHA3 };
  net.answer(1, 200, moved);
  await tick();
  assert.equal(harness.run('ui.waveReview.data.payload.head.sha'), SHA3);
  assert.equal(harness.run('ui.waveReview.loading'), false);
});

test('B2: plain-English rewriting touches only ledger words, never constants or paths', () => {
  const resp = v2Response();
  resp.payload.wave_brief.human_judgment_callouts = [
    'Check AGENT_UNIT header parsing in docs/MIGRATION_GUIDE.md',
    'Verify COORD_VIEW_ONLY=1 and HTTP_PROXY are unset.',
    'src/auth/session.py touches CODE_BUG territory',
  ];
  resp.payload.files[0].why_flagged = 'src/auth/session.py reads SESSION_SCOPE_DEFAULT.';
  resp.payload.review_status.state = 'APPROVED';
  resp.payload.by_risk[0].context_card.bugs_already_caught_by_swarm[0].event = 'BOUNCE';
  resp.payload.by_risk[0].context_card.bugs_already_caught_by_swarm[0].origin = 'SPEC';
  const html = renderHtml(resp);
  const card = execBrief(html);
  assert.ok(card.includes('Check AGENT_UNIT header parsing in docs/MIGRATION_GUIDE.md'));
  assert.ok(card.includes('Verify COORD_VIEW_ONLY=1 and HTTP_PROXY are unset.'));
  assert.ok(card.includes('src/auth/session.py touches code bug territory'));
  assert.ok(html.includes('Why flagged: src/auth/session.py reads SESSION_SCOPE_DEFAULT.'));
  assert.match(focusBar(html), /<span class="pill">approved<\/span>/);
  assert.match(stepBody(html, 'focus'), /bounced · spec gap/);
  assert.doesNotMatch(html, /\bAPPROVED\b|>BOUNCE|· SPEC\b/);
});

test('B3: the Step 1 preview button keeps the primary button colors', () => {
  const resp = v2Response({
    strip: { previewUrl: 'https://preview.example.test/wave-1', verifyWave: null, protectedWiringEdits: 0, advRevWave: null },
  });
  const link = stepBody(renderHtml(resp), 'try').match(/<a [^>]*href="https:\/\/preview\.example\.test\/wave-1"[^>]*>/);
  assert.ok(link);
  const cls = link[0].match(/class="([^"]*)"/)[1].split(/\s+/);
  assert.ok(cls.includes('btn') && cls.includes('btn-primary'), cls.join(' '));
  // No Wave Review rule that applies to this link sets a text color over .btn-primary.
  const css = readWaveCss();
  for (const c of cls) {
    assert.doesNotMatch(cssBodies(css, `.${c}`), /(^|[^-])color:/, `.${c} must not set color`);
  }
});

test('B4: Enter in #wave-head-input loads the branch once, and retries a branch that failed', async () => {
  const net = manualFetch();
  const harness = loadWaveReviewUi({ search: '?view=wave-review', fetchImpl: net.fetchImpl });
  const { fire } = captureRoot(harness);
  harness.run('renderWaveReview()');
  const target = { id: 'wave-head-input', value: 'preview/wave-6', getAttribute: () => null, dataset: {} };
  const ev = fire('keydown', target, { key: 'Enter' });
  assert.equal(ev.prevented, true);
  await tick();
  assert.deepEqual(headParams(harness), ['preview/wave-6']);
  fire('change', target);
  await tick();
  assert.deepEqual(headParams(harness), ['preview/wave-6'], 'the blur change after Enter does not fetch again');
  fire('keydown', { ...target, value: 'preview/wave-7' }, { key: 'a' });
  await tick();
  assert.equal(headParams(harness).length, 1, 'other keys do nothing');
  net.answer(0, 422, { ok: false, error: 'No branch preview/wave-6.' });
  await tick();
  assert.equal(harness.run('ui.waveReview.error'), 'No branch preview/wave-6.');
  fire('keydown', target, { key: 'Enter' });
  await tick();
  assert.deepEqual(headParams(harness), ['preview/wave-6', 'preview/wave-6'], 'Enter retries the failed branch');
});

test('B5: commenting on a reviewed focus card keeps it open with the composer', () => {
  const html = renderHtml(v2Response(), {
    ...defaultV2State(),
    reviewed: { [EVIL_PATH]: true },
    composer: { file: EVIL_PATH, line: 2, kind: 'fix', surface: 'focus' },
  });
  const step = stepBody(html, 'focus');
  assert.match(step, /<details[^>]*data-wave-file="[^"]*"[^>]*\sopen/);
  assert.equal((step.match(/class="wave-composer"/g) || []).length, 1);
});

// ---------------------------------------------------------------------------
// #189: the Head selector (availableHeads) and the read-only PR preview bar
// ---------------------------------------------------------------------------

function gitIn(dir, ...args) {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf-8' }).trim();
}

function writeGhMeta(dir, meta) {
  fs.writeFileSync(path.join(runtimeDirOf(dir), 'gh_meta_cache.json'), `${JSON.stringify(meta, null, 2)}\n`);
}

const PR_URL = (n) => `https://github.com/acme-org/heads/pull/${n}`;

// A project with wave previews 1, 2, 3 and 10 (wave-3 only on origin, wave-2 both local and
// on origin) and open PR branches that are local, origin-only or not fetched at all, plus
// cache rows that must be left out. Multi-digit numbers catch a string sort.
function makeHeadsRepo(extraConfig = {}) {
  const repo = makeWaveRepo({ name: 'heads', extraConfig });
  const { dir, baseSha, headSha } = repo;
  gitIn(dir, 'branch', 'preview/wave-2', 'preview/wave-1');
  gitIn(dir, 'update-ref', 'refs/remotes/origin/preview/wave-2', headSha);
  gitIn(dir, 'update-ref', 'refs/remotes/origin/preview/wave-3', headSha);
  gitIn(dir, 'branch', 'preview/wave-10', 'preview/wave-1');
  gitIn(dir, 'branch', 'feat/102-big-number', 'main');
  gitIn(dir, 'branch', 'feat/42-auth-fix', 'main');
  gitIn(dir, 'branch', 'feat/39-evil-url', 'main');
  gitIn(dir, 'branch', 'feat/45-raw-only', 'main');
  gitIn(dir, 'update-ref', 'refs/remotes/origin/feat/41-origin-only', baseSha);
  writeGhMeta(dir, {
    open_prs: [
      { number: 102, title: 'Three digits', headRefName: 'feat/102-big-number', url: PR_URL(102), state: 'OPEN' },
      { number: 40, title: 'Remote only', headRefName: 'feat/40-remote-only', url: PR_URL(40), state: 'OPEN' },
      { number: 42, title: 'Fix the auth check', headRefName: 'feat/42-auth-fix', url: PR_URL(42), state: 'OPEN' },
      { number: 39, title: '<script>alert(1)</script> fix', headRefName: 'feat/39-evil-url', url: 'javascript:alert(1)', state: 'OPEN' },
      { number: 41, title: 'Origin only', head_ref_name: 'feat/41-origin-only', url: PR_URL(41) },
      { number: 43, title: 'Closed already', headRefName: 'feat/43-closed', url: PR_URL(43), state: 'CLOSED' },
      { number: 44, title: 'Wave batch PR', headRefName: 'preview/wave-2', url: PR_URL(44), state: 'OPEN' },
      { number: 38, title: 'Dash ref', headRefName: '-rf', url: PR_URL(38), state: 'OPEN' },
    ],
    open_prs_raw: [
      { number: 45, title: 'Only in the raw list', headRefName: 'feat/45-raw-only', url: PR_URL(45), state: 'OPEN' },
      { number: 42, title: 'Fix the auth check', headRefName: 'feat/42-auth-fix', url: PR_URL(42), state: 'OPEN' },
    ],
  });
  return repo;
}

test('#189 AC1: availableHeads lists preview/wave-* (newest first) then open PR branches (newest first)', async () => {
  const { dir } = makeHeadsRepo({ delivery_mode: 'github_pr', review_surface: 'github' });
  await withServer(dir, async (base) => {
    const { status, body } = await getJson(base, '/api/wave-review', waveQuery(dir));
    assert.equal(status, 200, JSON.stringify(body));
    const heads = body.availableHeads;
    assert.ok(Array.isArray(heads), JSON.stringify(body.availableHeads));
    assert.deepEqual(
      heads.map((h) => h.ref),
      ['preview/wave-10', 'preview/wave-3', 'preview/wave-2', 'preview/wave-1', 'feat/102-big-number', 'feat/45-raw-only', 'feat/42-auth-fix', 'feat/41-origin-only', 'feat/40-remote-only', 'feat/39-evil-url']
    );
    const wave2 = heads.find((h) => h.ref === 'preview/wave-2');
    assert.equal(wave2.kind, 'wave');
    assert.equal(wave2.wave, 2);
    assert.equal(wave2.label, 'preview/wave-2 (Wave 2)');
    assert.equal(wave2.resolvable, true);
    assert.equal(heads.filter((h) => h.ref === 'preview/wave-2').length, 1, 'a wave branch both local and on origin, and a PR whose head is that branch, is listed once');
    const wave3 = heads.find((h) => h.ref === 'preview/wave-3');
    assert.equal(wave3.resolvable, true, 'an origin-only wave branch is still readable');
    const pr42 = heads.find((h) => h.ref === 'feat/42-auth-fix');
    assert.equal(pr42.kind, 'pr');
    assert.equal(pr42.pr, 42);
    assert.equal(pr42.title, 'Fix the auth check');
    assert.equal(pr42.url, PR_URL(42));
    assert.equal(pr42.label, 'PR #42 · feat/42-auth-fix');
    assert.equal(heads.filter((h) => h.pr === 42).length, 1, 'a PR in both cache lists is listed once');
    assert.ok(!heads.some((h) => h.pr === 43 || h.pr === 38), 'closed PRs and bad refs are left out');
    assert.equal(body.deliveryMode, 'github_pr');
    assert.equal(body.reviewSurface, 'github');
  });
});

test('#189 AC1: local and origin PR branches are resolvable; remote-only ones need a fetch; unsafe URLs are dropped', async () => {
  const { dir } = makeHeadsRepo();
  await withServer(dir, async (base) => {
    const { body } = await getJson(base, '/api/wave-review', waveQuery(dir));
    const byPr = new Map((body.availableHeads || []).filter((h) => h.kind === 'pr').map((h) => [h.pr, h]));
    assert.deepEqual([...byPr.keys()].sort((a, b) => a - b), [39, 40, 41, 42, 45, 102], JSON.stringify(body.availableHeads));
    assert.equal(byPr.get(42).resolvable, true);
    assert.equal(byPr.get(42).needsFetch, false);
    assert.equal(byPr.get(41).resolvable, true, 'origin/<ref> counts as resolvable');
    assert.equal(byPr.get(41).needsFetch, false);
    assert.equal(byPr.get(40).resolvable, false);
    assert.equal(byPr.get(40).needsFetch, true);
    assert.equal(byPr.get(39).url, null, 'a javascript: PR url is never passed on');
    assert.equal(byPr.get(39).title, '<script>alert(1)</script> fix', 'the title is data; the tab escapes it');
  });
});

test('#189 AC1: a head that cannot be resolved (422) still carries availableHeads, deliveryMode and reviewSurface', async () => {
  const { dir } = makeHeadsRepo({ delivery_mode: 'wave_preview', review_surface: 'coordinator_ui' });
  await withServer(dir, async (base) => {
    const { status, body } = await getJson(base, '/api/wave-review', waveQuery(dir, { head: 'preview/wave-9' }));
    assert.equal(status, 422, JSON.stringify(body));
    assert.equal(body.ok, false);
    assert.equal(body.availableHeads?.[0]?.ref, 'preview/wave-10');
    assert.ok(body.availableHeads.some((h) => h.ref === 'feat/40-remote-only' && h.needsFetch === true));
    assert.equal(body.deliveryMode, 'wave_preview');
    assert.equal(body.reviewSurface, 'coordinator_ui');
  });
});

test('#189 AC1: availableHeads is fresh on a cached answer and defaults the mode to github_pr / github', async () => {
  const { dir, headSha } = makeWaveRepo({ name: 'headsfresh' });
  await withServer(dir, async (base) => {
    const first = await getJson(base, '/api/wave-review', waveQuery(dir));
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.deepEqual((first.body.availableHeads || []).map((h) => h.ref), ['preview/wave-1']);
    assert.equal(first.body.deliveryMode, 'github_pr');
    assert.equal(first.body.reviewSurface, 'github');
    gitIn(dir, 'update-ref', 'refs/heads/preview/wave-2', headSha);
    const second = await getJson(base, '/api/wave-review', waveQuery(dir));
    assert.equal(second.body.cached, true);
    assert.deepEqual(second.body.availableHeads.map((h) => h.ref), ['preview/wave-2', 'preview/wave-1']);
  });
});

const HEADS = [
  { kind: 'wave', ref: 'preview/wave-3', wave: 3, label: 'preview/wave-3 (Wave 3)', resolvable: true, needsFetch: false },
  { kind: 'wave', ref: 'preview/wave-2', wave: 2, label: 'preview/wave-2 (Wave 2)', resolvable: true, needsFetch: false },
  { kind: 'pr', ref: 'feat/42-auth-fix', pr: 42, title: 'Fix the auth check', url: PR_URL(42), label: 'PR #42 · feat/42-auth-fix', resolvable: true, needsFetch: false },
  { kind: 'pr', ref: 'feat/40-remote-only', pr: 40, title: 'Remote only', url: PR_URL(40), label: 'PR #40 · feat/40-remote-only', resolvable: false, needsFetch: true },
];
const PR_HEADS = [
  { kind: 'pr', ref: 'feat/43-not-fetched', pr: 43, title: 'Not fetched', url: PR_URL(43), label: 'PR #43 · feat/43-not-fetched', resolvable: false, needsFetch: true },
  { kind: 'pr', ref: 'feat/42-auth-fix', pr: 42, title: 'Fix the auth check', url: PR_URL(42), label: 'PR #42 · feat/42-auth-fix', resolvable: true, needsFetch: false },
  { kind: 'pr', ref: 'feat/41-older', pr: 41, title: 'Older', url: PR_URL(41), label: 'PR #41 · feat/41-older', resolvable: true, needsFetch: false },
];

// A host fetch that answers every wave-review GET with `make(head)`.
function headsFetch(make) {
  return async (url) => {
    const head = new URL(String(url), 'http://board.test').searchParams.get('head');
    const { status, body } = make(head);
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
}

// A tab whose every GET answers 422 for preview/wave-1 (and 200 elsewhere) carrying
// `heads` and the mode, after one forced poll has settled.
async function polledHarness(heads, deliveryMode, reviewSurface, search = '?view=wave-review') {
  const extra = { availableHeads: heads, deliveryMode, reviewSurface };
  const harness = loadWaveReviewUi({
    search,
    fetchImpl: headsFetch((head) =>
      head === 'preview/wave-1'
        ? { status: 422, body: { ok: false, error: 'No branch preview/wave-1.', ...extra } }
        : { status: 200, body: waveAt(head, extra) }
    ),
  });
  captureRoot(harness);
  await harness.run('pollWaveReview({ force: true })');
  await tick();
  return harness;
}

function waveAt(ref, extra = {}) {
  const resp = v2Response(extra);
  resp.payload.head = { ref, sha: SHA2 };
  return resp;
}

test('#189 AC2: wave_preview mode defaults to the newest preview/wave-* branch, honoring waveGate and pins', async () => {
  const harness = loadWaveReviewUi({
    search: '?view=wave-review',
    fetchImpl: headsFetch((head) => ({ status: 200, body: waveAt(head, { availableHeads: HEADS, deliveryMode: 'wave_preview', reviewSurface: 'coordinator_ui' }) })),
  });
  captureRoot(harness);
  await harness.run('pollWaveReview({ force: true })');
  await tick();
  assert.deepEqual(headParams(harness), ['preview/wave-1', 'preview/wave-3'], 'the first answer moves the tab to the newest wave');
  assert.equal(harness.run('resolveWaveHead()'), 'preview/wave-3');
  harness.run('ui.waveReview.lastPollMs = 0; maybeRefreshWaveReview()');
  await tick();
  assert.deepEqual(headParams(harness), ['preview/wave-1', 'preview/wave-3', 'preview/wave-3'], 'no ping-pong once settled');
  harness.run("ui.lastData = { waveGate: { status: 'passed', branch: 'preview/wave-2' } };");
  assert.equal(harness.run('resolveWaveHead()'), 'preview/wave-2', 'the latest verify-wave receipt still wins');

  const pinned = await polledHarness(HEADS, 'wave_preview', 'coordinator_ui', '?view=wave-review&waveHead=feat/42-auth-fix');
  assert.deepEqual(headParams(pinned), ['feat/42-auth-fix'], 'a pinned branch is never replaced by the default');
  assert.equal(pinned.run('resolveWaveHead()'), 'feat/42-auth-fix');
});

test('#189 AC2: github_pr mode with no wave branch defaults to the newest resolvable PR (even after a 422)', async () => {
  const harness = loadWaveReviewUi({
    search: '?view=wave-review',
    fetchImpl: headsFetch((head) =>
      head === 'preview/wave-1'
        ? { status: 422, body: { ok: false, error: 'No branch preview/wave-1.', availableHeads: PR_HEADS, deliveryMode: 'github_pr', reviewSurface: 'github' } }
        : { status: 200, body: waveAt(head, { availableHeads: PR_HEADS, deliveryMode: 'github_pr', reviewSurface: 'github' }) }
    ),
  });
  captureRoot(harness);
  await harness.run('pollWaveReview({ force: true })');
  await tick();
  assert.deepEqual(headParams(harness), ['preview/wave-1', 'feat/42-auth-fix'], 'skips the PR that needs a fetch');
  assert.equal(harness.run('ui.waveReview.headPinned'), false);
  assert.equal(harness.run('ui.waveReview.data.payload.head.ref'), 'feat/42-auth-fix');

  // wave_preview mode never jumps to a PR on its own.
  const wave = await polledHarness(PR_HEADS, 'wave_preview', 'coordinator_ui');
  assert.deepEqual(headParams(wave), ['preview/wave-1']);
  assert.equal(wave.run('resolveWaveHead()'), 'preview/wave-1');
  // github_pr mode still prefers a wave branch when one exists.
  const mixed = await polledHarness(HEADS, 'github_pr', 'github');
  assert.deepEqual(headParams(mixed), ['preview/wave-1', 'preview/wave-3']);
  assert.equal(mixed.run('resolveWaveHead()'), 'preview/wave-3');
});

test('#189 AC2: the Head dropdown lists availableHeads next to #wave-head-input, also on the error screen', async () => {
  const harness = loadWaveReviewUi({
    search: '?view=wave-review',
    fetchImpl: headsFetch(() => ({ status: 422, body: { ok: false, error: 'No branch here.', availableHeads: HEADS, deliveryMode: 'wave_preview', reviewSurface: 'coordinator_ui' } })),
  });
  const { root } = captureRoot(harness);
  await harness.run('pollWaveReview({ force: true })');
  await tick();
  const html = root.innerHTML;
  assert.match(html, /id="wave-head-input"/, 'the free-text branch box stays');
  const select = headSelect(html);
  const values = [...select.matchAll(/<option[^>]*value="([^"]*)"/g)].map((m) => m[1]).filter(Boolean);
  assert.deepEqual(values, ['preview/wave-3', 'preview/wave-2', 'feat/42-auth-fix', 'feat/40-remote-only']);
  assert.match(select, /preview\/wave-3 \(Wave 3\)/);
  assert.match(select, /PR #42 · feat\/42-auth-fix/);
  assert.match(select, /<option[^>]*value="preview\/wave-3"[^>]*selected/, 'the default target is selected');
  const remote = select.match(/<option[^>]*value="feat\/40-remote-only"[^>]*>[^<]*/)[0];
  assert.match(remote, /disabled/);
  assert.match(remote, /needs git fetch/);
  assert.match(html, /git fetch origin/);
  assert.match(html, /No branch here\./);
});

test('#189 AC2: picking a dropdown option pins it and re-fetches the guided review; a typed custom branch still works', async () => {
  const harness = loadWaveReviewUi({
    search: '?view=wave-review',
    fetchImpl: headsFetch((head) => ({ status: 200, body: waveAt(head, { availableHeads: HEADS, deliveryMode: 'wave_preview', reviewSurface: 'coordinator_ui' }) })),
  });
  const { root, fire } = captureRoot(harness);
  harness.sandbox.__resp = waveAt('preview/wave-3', { availableHeads: HEADS, deliveryMode: 'wave_preview', reviewSurface: 'coordinator_ui' });
  harness.run("ui.waveReview.head = 'preview/wave-3'; ui.waveReview.data = __resp; renderWaveReview()");
  fire('change', { id: 'wave-head-select', value: 'feat/42-auth-fix', getAttribute: () => null, dataset: {} });
  assert.equal(harness.run('ui.waveReview.data'), null, 'the old target is dropped while the new one loads');
  assert.equal(harness.run('ui.waveReview.headPinned'), true);
  await tick();
  assert.deepEqual(headParams(harness), ['feat/42-auth-fix']);
  assert.equal(harness.run('ui.waveReview.data.payload.head.ref'), 'feat/42-auth-fix');
  assert.match(root.innerHTML, /<option[^>]*value="feat\/42-auth-fix"[^>]*selected/);

  fire('change', { id: 'wave-head-input', value: 'hotfix/custom-thing', getAttribute: () => null, dataset: {} });
  await tick();
  assert.deepEqual(headParams(harness), ['feat/42-auth-fix', 'hotfix/custom-thing']);
  const select = headSelect(root.innerHTML);
  assert.match(select, /Custom: hotfix\/custom-thing/, 'a typed branch shows as a custom choice');
  assert.match(root.innerHTML, /id="wave-head-input"[^>]*value="hotfix\/custom-thing"/);
});

function headSelect(html) {
  const m = html.match(/<select[^>]*id="wave-head-select"[^>]*>[\s\S]*?<\/select>/);
  assert.ok(m, 'missing <select id="wave-head-select">');
  return m[0];
}

function prPreviewResponse(extra = {}) {
  return waveAt('feat/42-auth-fix', { availableHeads: HEADS, deliveryMode: 'github_pr', reviewSurface: 'github', ...extra });
}

test('#189 AC3: a PR branch on a github review surface is a read-only PR preview with an Open PR link', async () => {
  const html = renderHtml(prPreviewResponse());
  const bar = focusBar(html);
  assert.match(bar, /PR Preview \(read-only\)/);
  const link = bar.match(/<a [^>]*>Open PR #42 on GitHub<\/a>/);
  assert.ok(link, bar);
  assert.match(link[0], /href="https:\/\/github\.com\/acme-org\/heads\/pull\/42"/);
  assert.match(link[0], /target="_blank"/);
  assert.match(link[0], /rel="noopener noreferrer"/);
  assert.doesNotMatch(html, /id="wave-btn-approve"/, 'no Approve & Merge Wave on a PR preview');
  assert.doesNotMatch(html, /id="wave-btn-send-fix"/, 'no Send Fix to Swarm on a PR preview');
  assert.doesNotMatch(html, /id="wave-btn-defer-nit"/, 'no Defer to Nit Backlog on a PR preview');
  assert.match(html, /data-step="try"/, 'the guided walkthrough stays');
  assert.match(html, /data-step="focus"/);
  assert.match(html, /class="wave-line-comment"[^>]*disabled/, 'line comments are off on a read-only preview');

  // local_branch delivery with a github review surface reads the same way.
  assert.match(focusBar(renderHtml(prPreviewResponse({ deliveryMode: 'local_branch' }))), /PR Preview \(read-only\)/);
  // github_pr delivery even with the coordinator_ui surface.
  assert.match(focusBar(renderHtml(prPreviewResponse({ reviewSurface: 'coordinator_ui' }))), /PR Preview \(read-only\)/);

  // The action functions refuse too, so nothing is written to the wave ledger.
  const harness = loadWaveReviewUi();
  harness.sandbox.__resp = prPreviewResponse();
  harness.run('ui.waveReview.data = __resp;');
  assert.equal(await harness.run("approveWave('Joe')"), false);
  assert.equal(await harness.run("sendWaveFixes('fix it')"), false);
  assert.equal(await harness.run("submitWaveComment({ body: 'note', kind: 'fix' })"), false);
  assert.equal(harness.calls.filter((c) => c.opts?.method === 'POST').length, 0);
});

test('#189 AC3: wave branches and coordinator_ui wave repos keep the wave actions and no PR badge', () => {
  const wave = focusBar(renderHtml(waveAt('preview/wave-3', { availableHeads: HEADS, deliveryMode: 'github_pr', reviewSurface: 'github' })));
  assert.match(wave, /id="wave-btn-approve"/);
  assert.match(wave, /id="wave-btn-send-fix"/);
  assert.doesNotMatch(wave, /PR Preview/);
  const ui = focusBar(renderHtml(waveAt('feat/42-auth-fix', { availableHeads: HEADS, deliveryMode: 'wave_preview', reviewSurface: 'coordinator_ui' })));
  assert.match(ui, /id="wave-btn-approve"/);
  assert.doesNotMatch(ui, /PR Preview/);
});

test('#189 AC4: PR titles, refs and URLs are escaped in the dropdown and link; javascript: is blocked', () => {
  const evilRef = 'feat/"><script>alert(2)</script>';
  const evil = [
    { kind: 'pr', ref: 'feat/39-evil', pr: 39, title: '<svg/onload=alert(39)>', url: 'javascript:alert(1)', label: 'PR #39 · feat/39-evil', resolvable: true, needsFetch: false },
    { kind: 'pr', ref: evilRef, pr: 38, title: 'quote "break" <u>38</u>', url: 'https://github.com/acme-org/heads/pull/38?a="><b>', label: 'PR #38 · <b>bold</b>', resolvable: true, needsFetch: false },
  ];
  const extra = { availableHeads: evil, deliveryMode: 'github_pr', reviewSurface: 'github' };

  // PR #39: its javascript: URL never reaches the page and no link is offered.
  const html = renderHtml(waveAt('feat/39-evil', extra));
  assert.doesNotMatch(html, /javascript:/i);
  assert.doesNotMatch(html, /<svg\/onload/);
  assert.doesNotMatch(html, /<script>alert\(2\)/);
  assert.doesNotMatch(html, /<b>bold<\/b>/);
  assert.doesNotMatch(html, /<u>38<\/u>/);
  assert.match(focusBar(html), /PR Preview \(read-only\)/);
  assert.doesNotMatch(focusBar(html), /Open PR #39 on GitHub/, 'no link for an unsafe URL');
  const select = headSelect(html);
  assert.ok(select.includes('&lt;svg/onload=alert(39)&gt;'), `PR #39 title escaped in the dropdown: ${select}`);
  assert.ok(select.includes('value="feat/&quot;&gt;&lt;script&gt;alert(2)&lt;/script&gt;"'), `PR #38 ref escaped in the option value: ${select}`);
  assert.ok(select.includes('PR #38 · &lt;b&gt;bold&lt;/b&gt;'), `PR #38 label escaped: ${select}`);
  assert.ok(select.includes('quote &quot;break&quot; &lt;u&gt;38&lt;/u&gt;'), `PR #38 title escaped: ${select}`);

  // PR #38: an http(s) URL with markup in it is linked, attribute-escaped.
  const html38 = renderHtml(waveAt(evilRef, extra));
  const link = focusBar(html38).match(/<a [^>]*>Open PR #38 on GitHub<\/a>/);
  assert.ok(link, focusBar(html38));
  assert.ok(link[0].includes('href="https://github.com/acme-org/heads/pull/38?a=&quot;&gt;&lt;b&gt;"'), link[0]);
  assert.doesNotMatch(html38, /"><b>/);
  assert.doesNotMatch(html38, /<script>alert\(2\)/);
});
