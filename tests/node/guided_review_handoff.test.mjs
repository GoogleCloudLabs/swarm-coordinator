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

// Behavioral tests for Issue #193: slim Wave Review status card and standalone
// Guided PR Review app handoff (AC5, AC6, AC7, AC8).

import './_isolate.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import {
  BOARD_DIR,
  REPO_ROOT,
  addPreviewCommit,
  appendJsonl,
  bumpMtime,
  getJson,
  loadWaveReviewUi,
  makeWaveRepo,
  postJson,
  readJsonl,
  runtimeDirOf,
  startTestServer,
  wsUri,
} from './_wave_review_fixture.mjs';

const serverMod = await import(pathToFileURL(path.join(BOARD_DIR, 'lib', 'server.mjs')).href);
const waveMod = await import(pathToFileURL(path.join(BOARD_DIR, 'lib', 'wave_review.mjs')).href);

const SHA1 = '0000000000000000000000000000000000000011';
const SHA2 = '0000000000000000000000000000000000000022';

async function withServer(dir, fn, extraOpts = {}) {
  const srv = await startTestServer(
    serverMod.createBoardRequestHandler({
      boundRepoRoot: dir,
      stateOpts: { noRefresh: true },
      sendToConversation: async () => ({ ok: true }),
      ...extraOpts,
    })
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

function scopedBody(dir, extra = {}) {
  return { workspaceUri: wsUri(dir), swarmId: 'local-board', ...extra };
}

function slimResponse(overrides = {}) {
  return {
    ok: true,
    demo: false,
    viewOnly: false,
    viewOnlyReason: '',
    deliveryMode: 'wave_preview',
    reviewSurface: 'coordinator_ui',
    availableHeads: [
      { kind: 'wave', ref: 'preview/wave-3', wave: 3, label: 'preview/wave-3 (Wave 3)', resolvable: true, needsFetch: false },
      { kind: 'pr', ref: 'feat/88-auth', pr: 88, title: 'Harden auth', url: 'https://github.com/acme-org/app/pull/88', label: 'PR #88 · feat/88-auth', resolvable: true, needsFetch: false },
      { kind: 'pr', ref: 'feat/89-remote', pr: 89, title: 'Remote branch', url: 'https://github.com/acme-org/app/pull/89', label: 'PR #89 · feat/89-remote', resolvable: false, needsFetch: true },
    ],
    guidedReview: {
      configuredUrl: 'https://review.example.com',
      openUrl: 'https://review.example.com/review/acme-org/app/pull/88',
      source: 'configured_pr',
      prNumber: 88,
      repoSlug: 'acme-org/app',
      localServeCommand: 'guided-review serve --repo .',
    },
    focusCounts: {
      mustRead: 3,
      skim: 5,
      collapsed: 7,
      total: 15,
      added: 142,
      removed: 31,
      tickets: [501, 502],
    },
    payload: {
      ok: true,
      schema_version: 1,
      base: { ref: 'main', sha: SHA1 },
      head: { ref: 'preview/wave-3', sha: SHA2 },
      merge_base: SHA1,
      wave: 3,
      workflow_profile: 'agent_optimized',
      summary: { files: 15, added: 142, removed: 31, must_read: 3, skim: 5, collapsed: 7, tickets: [501, 502] },
      wave_brief: {
        head_sha: SHA2,
        wave: 3,
        executive_summary: 'Wave 3 narrows session retry scope and cleans up billing hooks.',
      },
      files: [
        { path: 'src/auth/session.py', status: 'M', added: 40, removed: 10, changed_lines: 50, tier: 'must_read', risk_signals: ['sensitive_path'], tickets: [501] },
        { path: 'src/payments/retry.py', status: 'M', added: 20, removed: 5, changed_lines: 25, tier: 'must_read', risk_signals: ['hotspot'], tickets: [501] },
        { path: 'src/billing/hooks.py', status: 'M', added: 15, removed: 4, changed_lines: 19, tier: 'must_read', risk_signals: ['shared_contract'], tickets: [502] },
      ],
      acceptance: {
        tickets: {},
        verify_wave: { passed: true, head_oid: SHA2, branch: 'preview/wave-3', ts: '', exit_code: 0, timed_out: false, duration_seconds: 84, stale: false },
        gate_receipt: null,
      },
      by_risk: [],
      by_ticket: [],
      virtual_files: [],
      review_status: { state: 'AWAITING_WAVE_REVIEW', comments: [], decisions: [], current_head_sha: SHA2 },
    },
    strip: {
      previewUrl: 'https://preview.example.com/wave-3',
      verifyWave: { passed: true, stale: false, timedOut: false, headOid: SHA2, ts: '', durationSeconds: 84, tests: { passed: 193, failed: 0, skipped: 4 } },
      protectedWiringEdits: 2,
      advRevWave: { agent: 'adv-rev-wave-3', verdict: 'LGTM', event: 'ADV_REVIEW_CLEAN', headOid: SHA2, ts: '', reason: '' },
    },
    sinceLastReview: null,
    ...overrides,
  };
}

test('AC5: GET /api/wave-review returns guidedReview PR/local links, focusCounts, drops embedded diffs, preserves cache/strip/sinceLastReview/POST routes', async () => {
  waveMod.clearWaveReviewCache();
  const { dir, headSha } = makeWaveRepo({
    name: 'handoff-api',
    extraConfig: { guided_review_url: 'https://review.example.com///' },
  });
  const rt = runtimeDirOf(dir);
  fs.writeFileSync(
    path.join(rt, 'gh_meta_cache.json'),
    JSON.stringify({
      open_prs: [
        {
          number: 88,
          state: 'OPEN',
          title: 'Wave 1 batch PR',
          headRefName: 'preview/wave-1',
          url: 'https://github.com/acme-org/handoff-api/pull/88',
        },
      ],
    })
  );
  appendJsonl(path.join(rt, 'wave_receipts.jsonl'), {
    branch: 'preview/wave-1',
    head_oid: headSha,
    passed: true,
    exit_code: 0,
    duration_seconds: 41,
    output_tail: '27 passed, 1 skipped in 4.2s\n',
  });

  await withServer(dir, async (base) => {
    // 1. First GET misses cache; repeat GET hits cache (discriminating cache check).
    const first = await getJson(base, '/api/wave-review', waveQuery(dir));
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.cached, false);
    assert.equal(first.body.guidedReview?.configuredUrl, 'https://review.example.com');
    assert.equal(
      first.body.guidedReview?.openUrl,
      'https://review.example.com/review/acme-org/handoff-api/pull/88'
    );
    assert.equal(first.body.guidedReview?.source, 'configured_pr');
    assert.equal(first.body.guidedReview?.prNumber, 88);
    assert.equal(first.body.guidedReview?.repoSlug, 'acme-org/handoff-api');
    assert.deepEqual(first.body.focusCounts, {
      mustRead: 1,
      skim: 1,
      collapsed: 1,
      total: 3,
      added: 7,
      removed: 2,
      tickets: [501],
    });
    // Preserved availableHeads & strip fields.
    assert.ok(
      first.body.availableHeads?.some((h) => h.kind === 'wave' && h.ref === 'preview/wave-1'),
      'availableHeads must keep preview/wave-1'
    );
    assert.equal(first.body.strip?.verifyWave?.passed, true);
    assert.deepEqual(first.body.strip?.verifyWave?.tests, { passed: 27, failed: 0, skipped: 1 });
    // Embedded diff viewer payloads are no longer fetched by GET /api/wave-review.
    assert.equal(first.body.diffs, undefined);
    assert.equal(first.body.fixDiffs, undefined);

    const repeat = await getJson(base, '/api/wave-review', waveQuery(dir));
    assert.equal(repeat.status, 200);
    assert.equal(repeat.body.cached, true, 'repeat GET without disk changes must hit cache');

    // 2. Updating wave_brief.json invalidates the cache immediately.
    const briefPath = path.join(rt, 'wave_brief.json');
    fs.writeFileSync(
      briefPath,
      JSON.stringify({ head_sha: headSha, wave: 1, executive_summary: 'Fresh brief v2' })
    );
    bumpMtime(briefPath, 10);
    const afterBrief = await getJson(base, '/api/wave-review', waveQuery(dir));
    assert.equal(afterBrief.body.cached, false);
    assert.equal(afterBrief.body.payload.wave_brief?.executive_summary, 'Fresh brief v2');

    // 3. Preserved POST /api/wave-review/{comment,request-fixes,approve} routes and sinceLastReview.
    const cRes = await postJson(
      base,
      '/api/wave-review/comment',
      scopedBody(dir, { wave: 1, head: headSha, kind: 'fix', body: 'Tighten retry check' })
    );
    assert.equal(cRes.status, 200, JSON.stringify(cRes.body));
    assert.equal(cRes.body.ok, true);

    const fRes = await postJson(
      base,
      '/api/wave-review/request-fixes',
      scopedBody(dir, { wave: 1, head: headSha, summary: 'Tighten retry check' })
    );
    assert.equal(fRes.status, 200, JSON.stringify(fRes.body));
    assert.equal(fRes.body.ok, true);

    const sha2 = addPreviewCommit(dir, 'src/payments/retry.py', 'def attempt():\n    return 3\n');
    const afterFix = await getJson(base, '/api/wave-review', waveQuery(dir));
    assert.equal(afterFix.status, 200);
    assert.equal(afterFix.body.sinceLastReview?.fromSha, headSha);
    assert.equal(afterFix.body.sinceLastReview?.toSha, sha2);

    const aRes = await postJson(
      base,
      '/api/wave-review/approve',
      scopedBody(dir, { wave: 1, head: sha2, reviewer: 'Pat' })
    );
    assert.equal(aRes.status, 200, JSON.stringify(aRes.body));
    assert.equal(aRes.body.status?.state, 'APPROVED');
    const ledger = readJsonl(path.join(rt, 'wave_reviews.jsonl'));
    assert.equal(ledger.length, 3);

    // 4. Overriding guided_review_url in coordinator.local.json with an unsafe URL falls back to local serve.
    const localCfg = path.join(dir, '.agents', 'coordinator', 'coordinator.local.json');
    fs.writeFileSync(localCfg, JSON.stringify({ guided_review_url: 'javascript:alert(1)' }));
    bumpMtime(localCfg, 10);
    const afterBadUrl = await getJson(base, '/api/wave-review', waveQuery(dir));
    assert.equal(afterBadUrl.body.cached, false);
    assert.equal(afterBadUrl.body.guidedReview?.configuredUrl, null);
    assert.equal(afterBadUrl.body.guidedReview?.source, 'local_serve');
    assert.equal(afterBadUrl.body.guidedReview?.openUrl, 'http://localhost:8080/local/preview/wave-1');
    assert.match(String(afterBadUrl.body.guidedReview?.localServeCommand || ''), /guided-review serve/);
  });

  // Configured guided_review_url with NO matching PR links to <url>/local/<head_ref>.
  const localOnly = makeWaveRepo({
    name: 'handoff-local-only',
    extraConfig: { guided_review_url: 'https://review.example.com' },
  });
  await withServer(localOnly.dir, async (base) => {
    const res = await getJson(base, '/api/wave-review', waveQuery(localOnly.dir));
    assert.equal(res.status, 200);
    assert.equal(res.body.guidedReview?.source, 'configured_local');
    assert.equal(
      res.body.guidedReview?.openUrl,
      'https://review.example.com/local/preview/wave-1'
    );
  });

  // Demo Mode returns slim guidedReview + focusCounts without embedded diffs.
  await withServer(localOnly.dir, async (base) => {
    const demo = await getJson(base, '/api/wave-review', { demo: '1' });
    assert.equal(demo.status, 200);
    assert.equal(demo.body.demo, true);
    assert.ok(demo.body.guidedReview?.openUrl, 'Demo Mode must populate guidedReview.openUrl');
    assert.equal(demo.body.focusCounts?.mustRead, 1);
    assert.equal(demo.body.diffs, undefined);
    assert.equal(demo.body.fixDiffs, undefined);
  });
});

test('AC6: slim Wave Review status card replaces embedded diff viewer, keeps head selector and wave actions, and renders Open Guided Review link', async () => {
  const uiSrc = fs.readFileSync(path.join(BOARD_DIR, 'ui', 'wave_review.js'), 'utf-8');
  assert.doesNotMatch(uiSrc, /\bfunction\s+parseWaveDiff\b/);
  assert.doesNotMatch(uiSrc, /\bfunction\s+renderWaveDiff\b/);
  assert.doesNotMatch(uiSrc, /\bfunction\s+renderWaveFocusCard\b/);
  assert.doesNotMatch(uiSrc, /\bfunction\s+renderWaveSteps\b/);

  const harness = loadWaveReviewUi();
  harness.sandbox.__resp = slimResponse();
  const html = harness.run('buildWaveReviewHtml(__resp)');

  // Slim status card renders Wave status, verify-wave receipt, Focus Code counts, and Open Guided Review CTA.
  assert.match(html, /Wave 3/);
  assert.match(html, /awaiting review/i);
  assert.match(html, /193 passed/);
  assert.match(html, /LGTM/);
  assert.match(html, /2 protected wiring/i);
  assert.match(html, /data-focus-count="must_read"[^>]*>[\s\S]*?3/);
  assert.match(html, /data-focus-count="skim"[^>]*>[\s\S]*?5/);
  assert.match(html, /data-focus-count="collapsed"[^>]*>[\s\S]*?7/);
  assert.match(
    html,
    /<a[^>]*id="wave-open-guided-review"[^>]*href="https:\/\/review\.example\.com\/review\/acme-org\/app\/pull\/88"[^>]*target="_blank"[^>]*rel="noopener noreferrer"[^>]*>[\s\S]*?Open Guided Review/
  );
  assert.match(html, /Wave 3 narrows session retry scope/);

  // Smart Head selector optgroups, disabled remote-only PR option, and custom ref input.
  assert.match(html, /id="wave-head-select"/);
  assert.match(html, /optgroup label="Wave previews"/);
  assert.match(html, /optgroup label="Open pull requests"/);
  assert.match(html, /disabled[^>]*>PR #89[^<]*needs git fetch/);
  assert.match(html, /id="wave-head-input"/);

  // Wave decision controls present and enabled in wave mode; disabled in viewOnly mode.
  for (const id of [
    'wave-reviewer-input',
    'wave-fix-summary',
    'wave-btn-approve',
    'wave-btn-send-fix',
    'wave-btn-defer-nit',
  ]) {
    const tag = html.match(new RegExp(`<(?:button|input)[^>]*id="${id}"[^>]*>`));
    assert.ok(tag, `missing ${id}`);
    assert.doesNotMatch(tag[0], /\sdisabled/);
  }
  harness.sandbox.__roResp = slimResponse({ viewOnly: true, viewOnlyReason: 'COORD_VIEW_ONLY=1' });
  const roHtml = harness.run('buildWaveReviewHtml(__roResp)');
  for (const id of ['wave-btn-approve', 'wave-btn-send-fix', 'wave-btn-defer-nit']) {
    assert.match(roHtml, new RegExp(`<button[^>]*id="${id}"[^>]*\\sdisabled`), `${id} must be disabled in viewOnly`);
  }

  // Head switching (setWaveHead) pins branch and triggers /api/wave-review poll.
  harness.run("ui.workspaceUri = 'file:///tmp/proj-a'; ui.waveReview.data = __resp;");
  harness.run("setWaveHead('feat/88-auth')");
  assert.equal(harness.run('ui.waveReview.headPinned'), true);
  assert.equal(harness.run('ui.waveReview.head'), 'feat/88-auth');
  assert.ok(
    harness.calls.some((c) => c.url.includes('/api/wave-review?') && c.url.includes('head=feat%2F88-auth')),
    'setWaveHead must poll /api/wave-review with the new head'
  );

  // Action helpers post wave, head SHA, and scope to /api/wave-review/*.
  harness.calls.length = 0;
  harness.run('ui.waveReview.data = __resp;');
  await harness.run("approveWave('Pat')");
  await harness.run("sendWaveFixes('tighten scope')");
  await harness.run("deferWaveNit({ body: 'tidy naming' })");
  const posts = Object.fromEntries(
    harness.calls.filter((c) => c.opts?.method === 'POST').map((c) => [c.url, c.body])
  );
  assert.equal(posts['/api/wave-review/approve']?.wave, 3);
  assert.equal(posts['/api/wave-review/approve']?.head, SHA2);
  assert.equal(posts['/api/wave-review/approve']?.reviewer, 'Pat');
  assert.equal(posts['/api/wave-review/request-fixes']?.summary, 'tighten scope');
  assert.equal(posts['/api/wave-review/comment']?.kind, 'nit');
  assert.equal(posts['/api/wave-review/comment']?.deferNit, true);

  // Zero embedded diff viewer controls or 4-step walkthrough markup.
  assert.doesNotMatch(html, /wave-diff-line/);
  assert.doesNotMatch(html, /data-comment-line=/);
  assert.doesNotMatch(html, /data-mark-reviewed=/);
  assert.doesNotMatch(html, /data-step="focus"/);
  assert.doesNotMatch(html, /data-wave-mode="virtual"/);

  // Unconfigured guided_review_url renders local guided-review serve link + command hint.
  harness.sandbox.__localResp = slimResponse({
    guidedReview: {
      configuredUrl: null,
      openUrl: 'http://localhost:8080/local/preview/wave-3',
      source: 'local_serve',
      prNumber: null,
      repoSlug: 'acme-org/app',
      localServeCommand: 'guided-review serve --repo .',
    },
  });
  const localHtml = harness.run('buildWaveReviewHtml(__localResp)');
  assert.match(
    localHtml,
    /id="wave-open-guided-review"[^>]*href="http:\/\/localhost:8080\/local\/preview\/wave-3"/
  );
  assert.match(localHtml, /guided-review serve/);

  // Unsafe javascript: URLs are blocked and XSS payloads are escaped.
  harness.sandbox.__evilResp = slimResponse({
    guidedReview: {
      configuredUrl: null,
      openUrl: 'javascript:alert(1)',
      source: 'local_serve',
      prNumber: null,
      repoSlug: 'acme-org/app',
      localServeCommand: 'guided-review serve --repo .',
    },
    payload: {
      ...slimResponse().payload,
      wave_brief: {
        head_sha: SHA2,
        wave: 3,
        executive_summary: '<script>alert(1)</script> summary',
      },
    },
  });
  const evilHtml = harness.run('buildWaveReviewHtml(__evilResp)');
  assert.doesNotMatch(evilHtml, /javascript:/i);
  assert.doesNotMatch(evilHtml, /<script>/i);
  assert.match(evilHtml, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);

  // wave_review.css uses theme variables only and drops dead diff-viewer rules.
  const css = fs.readFileSync(path.join(BOARD_DIR, 'wave_review.css'), 'utf-8');
  assert.ok(css.includes('Copyright 2026 Google LLC'));
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/);
  assert.doesNotMatch(css, /\.wave-diff-line\b/);
  assert.doesNotMatch(css, /\.wave-focus-card\b/);
  assert.ok(serverMod.buildBoardHtml().includes('.wave-status-card'));
});

test('AC6/AC7: Pipeline, Scorecard, and Settings APIs and view switching stay functional alongside slim Wave Review card', async () => {
  const { dir } = makeWaveRepo({ name: 'ac7-tabs' });
  await withServer(dir, async (base) => {
    const q = { workspaceUri: wsUri(dir) };
    const state = await getJson(base, '/api/state', q);
    assert.equal(state.status, 200);
    assert.ok(Array.isArray(state.body.tickets), 'GET /api/state must keep tickets array');

    const scorecard = await getJson(base, '/api/scorecard', q);
    assert.equal(scorecard.status, 200);
    assert.ok(scorecard.body.kpis, 'GET /api/scorecard must keep kpis');

    const settingsGet = await getJson(base, '/api/settings', q);
    assert.equal(settingsGet.status, 200);
    assert.equal(settingsGet.body.ok, true);
    assert.ok(settingsGet.body.sections?.length >= 5, 'GET /api/settings must return sections');
    assert.ok(Array.isArray(settingsGet.body.fields), 'GET /api/settings must return fields');

    const settingsPost = await postJson(base, '/api/settings', {
      workspaceUri: wsUri(dir),
      target: 'local',
      updates: { settle_seconds: 120 },
    });
    assert.equal(settingsPost.status, 200, JSON.stringify(settingsPost.body));
    assert.equal(settingsPost.body.ok, true);
    const savedSettle = settingsPost.body.fields?.find((f) => f.key === 'settle_seconds');
    assert.equal(savedSettle?.value, 120);
  });

  // Exercise UI view switching across pipeline, scorecard, settings, and wave-review.
  const harness = loadWaveReviewUi({ search: '?view=pipeline' });
  const views = ['pipeline-view', 'scorecard-view', 'settings-view', 'wave-review-view'];
  for (const [viewName, activeId, focusOn] of [
    ['pipeline', 'pipeline-view', false],
    ['scorecard', 'scorecard-view', false],
    ['settings', 'settings-view', false],
    ['wave-review', 'wave-review-view', true],
  ]) {
    harness.run(`ui.activeView = ${JSON.stringify(viewName)}; applyActiveView();`);
    for (const id of views) {
      assert.equal(
        harness.elements.get(id).classList.contains('hidden'),
        id !== activeId,
        `${id} visibility for view=${viewName}`
      );
    }
    assert.equal(
      harness.sandbox.document.body.classList.contains('wave-focus-mode'),
      focusOn,
      `wave-focus-mode for view=${viewName}`
    );
  }

  // Wave Review renders slim status card + PR preview mode without wave decision buttons.
  harness.sandbox.__resp = slimResponse();
  harness.run('ui.waveReview.data = __resp; renderWaveReview();');
  const rootHtml = harness.elements.get('wave-review-root').innerHTML;
  assert.match(rootHtml, /wave-status-card/);
  assert.match(rootHtml, /wave-open-guided-review/);

  harness.sandbox.__prResp = slimResponse({
    deliveryMode: 'github_pr',
    reviewSurface: 'github',
    payload: {
      ...slimResponse().payload,
      wave: null,
      head: { ref: 'feat/88-auth', sha: SHA2 },
      review_status: null,
    },
  });
  const prHtml = harness.run('buildWaveReviewHtml(__prResp)');
  assert.match(prHtml, /PR Preview \(read-only\)/);
  assert.match(prHtml, /id="wave-open-guided-review"/);
  assert.match(prHtml, /Open PR #88 on GitHub/);
  assert.doesNotMatch(prHtml, /id="wave-btn-approve"/);
});

test('AC8: docs/wave-review.md and README.md document the standalone Guided PR Review handoff', () => {
  const waveDoc = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'wave-review.md'), 'utf-8');
  const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf-8');
  for (const token of ['guided_review_url', 'review-bundle.json', 'Open Guided Review', 'guided-review serve']) {
    assert.ok(waveDoc.includes(token), `docs/wave-review.md missing ${token}`);
    assert.ok(readme.includes(token), `README.md missing ${token}`);
  }
});
