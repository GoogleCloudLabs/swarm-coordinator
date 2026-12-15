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
  const css = fs.readFileSync(path.join(BOARD_DIR, 'styles.css'), 'utf-8');
  const rules = [...css.matchAll(/([^{}]*\.wave-[^{}]*)\{([^{}]*)\}/g)];
  assert.ok(rules.length >= 8, `expected Wave Review rules in styles.css, found ${rules.length}`);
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
