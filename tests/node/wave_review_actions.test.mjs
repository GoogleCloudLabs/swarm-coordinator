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

// Issue #182: the interactive Wave Review actions. Comments, approvals and fix requests
// go through `coord_cli.py wave-review` (the commit-pinned review ledger) and then tell
// the Coordinator on the swarm's board. A board with no swarm selected is view-only and
// changes nothing. After a fix round the tab shows the changes since the last review.

import './_isolate.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  addPreviewCommit,
  getJson,
  loadWaveReviewUi,
  makeWaveRepo,
  postJson,
  readJsonl,
  runtimeDirOf,
  startTestServer,
  wsUri,
} from './_wave_review_fixture.mjs';

const { createBoardRequestHandler } = await import('../../sidecars/board/main.mjs');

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

const reviewsFile = (dir) => path.join(runtimeDirOf(dir), 'wave_reviews.jsonl');
const boardFile = (dir) => path.join(runtimeDirOf(dir), 'board.jsonl');
const operatorPosts = (dir) => readJsonl(boardFile(dir)).filter((r) => r.agent === 'operator-ui');

function scoped(dir, body) {
  return { workspaceUri: wsUri(dir), ...body };
}

// ---------------------------------------------------------------------------
// AC9: view-only guard on every write route
// ---------------------------------------------------------------------------

const WRITE_ROUTES = [
  ['/api/wave-review/comment', (sha) => ({ wave: 1, head: sha, body: 'please fix', kind: 'fix', file: 'src/payments/retry.py', line: 4 })],
  ['/api/wave-review/approve', (sha) => ({ wave: 1, head: sha, reviewer: 'Pat' })],
  ['/api/wave-review/request-fixes', (sha) => ({ wave: 1, head: sha, summary: 'fix the banner' })],
];

test('AC9: with no swarm selected the board is view-only and every write route answers 403 without writing', async () => {
  const { dir, headSha } = makeWaveRepo({ name: 'viewonly', localBoard: false });
  await withServer(dir, async (base) => {
    for (const [route, makeBody] of WRITE_ROUTES) {
      const { status, body } = await postJson(base, route, scoped(dir, makeBody(headSha)));
      assert.equal(status, 403, `${route}: ${JSON.stringify(body)}`);
      assert.equal(body.ok, false);
      assert.equal(body.viewOnly, true);
      assert.match(body.error, /view-only/i);
    }
    // The read route still works and says the page is view-only.
    const read = await getJson(base, '/api/wave-review', { workspaceUri: wsUri(dir), head: 'preview/wave-1' });
    assert.equal(read.status, 200, JSON.stringify(read.body));
    assert.equal(read.body.viewOnly, true);
  });
  assert.equal(fs.existsSync(reviewsFile(dir)), false);
});

test('AC9: COORD_VIEW_ONLY=1 and an uninitialized project are view-only too', async () => {
  const live = makeWaveRepo({ name: 'envviewonly' });
  const prev = process.env.COORD_VIEW_ONLY;
  process.env.COORD_VIEW_ONLY = '1';
  try {
    await withServer(live.dir, async (base) => {
      for (const [route, makeBody] of WRITE_ROUTES) {
        const { status, body } = await postJson(base, route, scoped(live.dir, makeBody(live.headSha)));
        assert.equal(status, 403, `${route}: ${JSON.stringify(body)}`);
        assert.equal(body.viewOnly, true);
      }
    });
  } finally {
    if (prev === undefined) delete process.env.COORD_VIEW_ONLY;
    else process.env.COORD_VIEW_ONLY = prev;
  }
  assert.equal(fs.existsSync(reviewsFile(live.dir)), false);
  assert.equal(operatorPosts(live.dir).length, 0);

  const bare = makeWaveRepo({ name: 'uninit', initialized: false });
  await withServer(bare.dir, async (base) => {
    for (const [route, makeBody] of WRITE_ROUTES) {
      const { status, body } = await postJson(base, route, scoped(bare.dir, makeBody(bare.headSha)));
      assert.equal(status, 403, `${route}: ${JSON.stringify(body)}`);
      assert.equal(body.ok, false);
    }
  });
  assert.equal(fs.existsSync(runtimeDirOf(bare.dir)), false);
});

test('AC9: explicit repository paths and other projects are refused like the other write routes', async () => {
  const a = makeWaveRepo({ name: 'scope-a' });
  const b = makeWaveRepo({ name: 'scope-b' });
  await withServer(a.dir, async (base) => {
    const withPath = await postJson(
      base,
      '/api/wave-review/comment',
      scoped(a.dir, { wave: 1, head: a.headSha, body: 'x', kind: 'fix', repoDir: b.dir })
    );
    assert.equal(withPath.status, 403);
    const other = await postJson(
      base,
      '/api/wave-review/approve',
      scoped(b.dir, { wave: 1, head: b.headSha, reviewer: 'Pat' })
    );
    assert.equal(other.status, 403);
  });
  assert.equal(fs.existsSync(reviewsFile(a.dir)), false);
  assert.equal(fs.existsSync(reviewsFile(b.dir)), false);
});

// ---------------------------------------------------------------------------
// AC6: comments and deferred nits
// ---------------------------------------------------------------------------

test('AC6: a line comment is written to the ledger pinned to the commit the reviewer saw', async () => {
  const { dir, headSha } = makeWaveRepo({ name: 'comment' });
  await withServer(dir, async (base) => {
    const { status, body } = await postJson(
      base,
      '/api/wave-review/comment',
      scoped(dir, { wave: 1, head: headSha, file: 'src/payments/retry.py', line: 5, ticket: 501, body: 'Escape <this> banner', kind: 'fix' })
    );
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.ok, true);
    assert.equal(body.action, 'comment');
    assert.equal(body.record.head_sha, headSha);
    assert.equal(body.status.state, 'AWAITING_WAVE_REVIEW');
  });
  const rows = readJsonl(reviewsFile(dir));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].action, 'comment');
  assert.equal(rows[0].comment_kind, 'fix');
  assert.equal(rows[0].blocking, true);
  assert.equal(rows[0].file, 'src/payments/retry.py');
  assert.equal(rows[0].line, 5);
  assert.equal(rows[0].ticket, 501);
  assert.equal(rows[0].body, 'Escape <this> banner');
  assert.equal(rows[0].head_sha, headSha);
});

test('AC6: a chapter comment needs no file or line; a question is not blocking', async () => {
  const { dir, headSha } = makeWaveRepo({ name: 'chapter' });
  await withServer(dir, async (base) => {
    const { status, body } = await postJson(
      base,
      '/api/wave-review/comment',
      scoped(dir, { wave: 1, head: headSha, body: 'Why does Must Read hold the auth change?', kind: 'question' })
    );
    assert.equal(status, 200, JSON.stringify(body));
  });
  const [row] = readJsonl(reviewsFile(dir));
  assert.equal(row.comment_kind, 'question');
  assert.equal(row.blocking, false);
  assert.equal(row.file, null);
  assert.equal(row.line, null);
});

test('AC6: Defer to Nit Backlog records a non-blocking nit with --defer-nit', async () => {
  const { dir, headSha } = makeWaveRepo({ name: 'defer' });
  await withServer(dir, async (base) => {
    const { status, body } = await postJson(
      base,
      '/api/wave-review/comment',
      scoped(dir, { wave: 1, head: headSha, file: 'src/payments/retry.py', line: 2, body: 'rename attempt()', kind: 'nit', deferNit: true })
    );
    assert.equal(status, 200, JSON.stringify(body));
  });
  const [row] = readJsonl(reviewsFile(dir));
  assert.equal(row.comment_kind, 'nit');
  assert.equal(row.blocking, false);
  assert.ok(row.deferred_nit && typeof row.deferred_nit === 'object', JSON.stringify(row));
  assert.equal(typeof row.deferred_nit.forwarded, 'boolean');
});

test('AC6: bad comment input answers 400 and writes nothing', async () => {
  const { dir, headSha } = makeWaveRepo({ name: 'badcomment' });
  await withServer(dir, async (base) => {
    const cases = [
      { wave: 1, head: headSha, body: 'x', kind: 'bogus' },
      { wave: 1, head: headSha, body: '   ', kind: 'fix' },
      { wave: 0, head: headSha, body: 'x', kind: 'fix' },
      { wave: 1, head: '--upload-pack=evil', body: 'x', kind: 'fix' },
      { wave: 1, head: headSha, body: 'x', kind: 'fix', deferNit: true },
      { wave: 1, head: headSha, body: 'x', kind: 'fix', line: -3, file: 'src/a.py' },
    ];
    for (const c of cases) {
      const { status, body } = await postJson(base, '/api/wave-review/comment', scoped(dir, c));
      assert.equal(status, 400, `${JSON.stringify(c)} -> ${status} ${JSON.stringify(body)}`);
      assert.equal(body.ok, false);
    }
  });
  assert.equal(readJsonl(reviewsFile(dir)).length, 0);
});

// ---------------------------------------------------------------------------
// AC7: Approve & Merge Wave
// ---------------------------------------------------------------------------

test('AC7: approve records a SHA-bound approval and signals the Coordinator and pr-mgr', async () => {
  const { dir, headSha } = makeWaveRepo({ name: 'approve' });
  await withServer(dir, async (base) => {
    const { status, body } = await postJson(
      base,
      '/api/wave-review/approve',
      scoped(dir, { wave: 1, head: headSha, reviewer: 'Pat Reviewer' })
    );
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.ok, true);
    assert.equal(body.action, 'approve');
    assert.equal(body.status.state, 'APPROVED');
    assert.equal(body.delivered, true);
  });
  const rows = readJsonl(reviewsFile(dir));
  assert.equal(rows.at(-1).action, 'approve');
  assert.equal(rows.at(-1).reviewer, 'Pat Reviewer');
  assert.equal(rows.at(-1).head_sha, headSha);
  const posts = operatorPosts(dir);
  assert.equal(posts.length, 1);
  const text = posts[0].text;
  assert.match(text, /@coordinator/);
  assert.match(text, /pr-mgr/);
  assert.match(text, /WAVE_APPROVED/);
  assert.match(text, /preview\/wave-1/);
  assert.ok(text.includes(headSha.slice(0, 12)), text);
});

test('AC7: approving a commit the preview branch has moved past reads STALE_HEAD', async () => {
  const { dir, headSha } = makeWaveRepo({ name: 'stale' });
  addPreviewCommit(dir, 'src/payments/retry.py', 'def attempt():\n    return 9\n');
  await withServer(dir, async (base) => {
    const { status, body } = await postJson(
      base,
      '/api/wave-review/approve',
      scoped(dir, { wave: 1, head: headSha, reviewer: 'Pat' })
    );
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.status.state, 'STALE_HEAD');
    // A stale approval does not merge anything: nobody is told to merge.
    assert.equal(body.delivered, false);
  });
  assert.equal(operatorPosts(dir).length, 0);
});

test('AC7: bad approve input answers 400 and writes nothing', async () => {
  const { dir, headSha } = makeWaveRepo({ name: 'badapprove' });
  await withServer(dir, async (base) => {
    for (const c of [
      { wave: 1, head: headSha, reviewer: '   ' },
      { wave: 1, head: headSha },
      { wave: 0, head: headSha, reviewer: 'Pat' },
      { wave: 1, head: '--upload-pack=evil', reviewer: 'Pat' },
    ]) {
      const { status, body } = await postJson(base, '/api/wave-review/approve', scoped(dir, c));
      assert.equal(status, 400, `${JSON.stringify(c)} -> ${status} ${JSON.stringify(body)}`);
      assert.equal(body.ok, false);
    }
  });
  assert.equal(readJsonl(reviewsFile(dir)).length, 0);
  assert.equal(operatorPosts(dir).length, 0);
});

test('AC7: Demo Mode approvals are simulated and touch no file', async () => {
  const srv = await startTestServer(createBoardRequestHandler({ stateOpts: { noRefresh: true } }));
  try {
    for (const [route] of WRITE_ROUTES) {
      const { status, body } = await postJson(srv.baseUrl, route, {
        demo: true, wave: 1, head: '0000000000000000000000000000000000000002', body: 'x', kind: 'fix', reviewer: 'Pat', summary: 's',
      });
      assert.equal(status, 200, `${route}: ${JSON.stringify(body)}`);
      assert.equal(body.demo, true);
      assert.equal(body.ok, true);
    }
  } finally {
    await srv.close();
  }
});

// ---------------------------------------------------------------------------
// AC8: Send Fix to Swarm
// ---------------------------------------------------------------------------

test('AC8: request-fixes records the decision and posts the grouped fix comments for the Coordinator', async () => {
  const { dir, headSha } = makeWaveRepo({ name: 'fixes' });
  await withServer(dir, async (base) => {
    for (const c of [
      { file: 'src/payments/retry.py', line: 5, body: 'Escape the retry banner', kind: 'fix' },
      { file: 'src/auth/session.py', line: 2, body: 'Do not widen the token scope', kind: 'fix' },
      { file: 'src/payments/retry.py', line: 1, body: 'nicer name', kind: 'nit' },
    ]) {
      const r = await postJson(base, '/api/wave-review/comment', scoped(dir, { wave: 1, head: headSha, ...c }));
      assert.equal(r.status, 200, JSON.stringify(r.body));
    }
    const { status, body } = await postJson(
      base,
      '/api/wave-review/request-fixes',
      scoped(dir, { wave: 1, head: headSha, reviewer: 'Pat', summary: 'Two blocking fixes' })
    );
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.action, 'request_fixes');
    assert.equal(body.status.state, 'FIXES_REQUESTED');
    assert.equal(body.delivered, true);
    assert.equal(body.fixComments, 2);
  });
  const decision = readJsonl(reviewsFile(dir)).at(-1);
  assert.equal(decision.action, 'request_fixes');
  assert.equal(decision.summary, 'Two blocking fixes');
  const posts = operatorPosts(dir);
  assert.equal(posts.length, 1);
  const text = posts[0].text;
  assert.match(text, /@coordinator/);
  assert.match(text, /WAVE_FIXES_REQUESTED/);
  assert.match(text, /preview\/wave-1/);
  assert.match(text, /verify-wave/);
  assert.match(text, /src\/payments\/retry\.py:5/);
  assert.match(text, /Escape the retry banner/);
  assert.match(text, /src\/auth\/session\.py:2/);
  assert.match(text, /Do not widen the token scope/);
  assert.doesNotMatch(text, /nicer name/);
});

test('AC8: a second fix round only carries the comments made since the last decision', async () => {
  const { dir, headSha } = makeWaveRepo({ name: 'round2' });
  await withServer(dir, async (base) => {
    await postJson(base, '/api/wave-review/comment', scoped(dir, { wave: 1, head: headSha, file: 'src/payments/retry.py', line: 5, body: 'first round item', kind: 'fix' }));
    const r1 = await postJson(base, '/api/wave-review/request-fixes', scoped(dir, { wave: 1, head: headSha, summary: 'round one' }));
    assert.equal(r1.status, 200, JSON.stringify(r1.body));
    const sha2 = addPreviewCommit(dir, 'src/payments/retry.py', 'def attempt():\n    return 2\n');
    await postJson(base, '/api/wave-review/comment', scoped(dir, { wave: 1, head: sha2, file: 'src/payments/retry.py', line: 2, body: 'second round item', kind: 'fix' }));
    const r2 = await postJson(base, '/api/wave-review/request-fixes', scoped(dir, { wave: 1, head: sha2 }));
    assert.equal(r2.status, 200, JSON.stringify(r2.body));
    assert.equal(r2.body.fixComments, 1);
  });
  const posts = operatorPosts(dir);
  assert.equal(posts.length, 2);
  assert.match(posts[1].text, /second round item/);
  assert.doesNotMatch(posts[1].text, /first round item/);
});

test('AC8: request-fixes with no fix comment and no summary answers 400', async () => {
  const { dir, headSha } = makeWaveRepo({ name: 'emptyfix' });
  await withServer(dir, async (base) => {
    const { status, body } = await postJson(base, '/api/wave-review/request-fixes', scoped(dir, { wave: 1, head: headSha }));
    assert.equal(status, 400, JSON.stringify(body));
  });
  assert.equal(readJsonl(reviewsFile(dir)).length, 0);
  assert.equal(operatorPosts(dir).length, 0);
});

// ---------------------------------------------------------------------------
// AC11: Changes Since Your Last Review
// ---------------------------------------------------------------------------

test('AC11: after a fix round lands, GET /api/wave-review returns the interdiff from the last reviewed sha', async () => {
  const { dir, headSha } = makeWaveRepo({ name: 'interdiff' });
  await withServer(dir, async (base) => {
    const q = { workspaceUri: wsUri(dir), head: 'preview/wave-1' };
    const before = await getJson(base, '/api/wave-review', q);
    assert.equal(before.body.sinceLastReview, null);

    await postJson(base, '/api/wave-review/comment', scoped(dir, { wave: 1, head: headSha, file: 'src/payments/retry.py', line: 5, body: 'escape it', kind: 'fix' }));
    await postJson(base, '/api/wave-review/request-fixes', scoped(dir, { wave: 1, head: headSha, summary: 'escape it' }));
    const same = await getJson(base, '/api/wave-review', q);
    assert.equal(same.body.sinceLastReview, null, 'no interdiff while the head is the reviewed commit');

    const fixSha = addPreviewCommit(
      dir,
      'src/payments/retry.py',
      'def attempt():\n    return 2\n\ndef retry_banner():\n    return "retry"\n'
    );
    const after = await getJson(base, '/api/wave-review', q);
    assert.equal(after.status, 200, JSON.stringify(after.body));
    const since = after.body.sinceLastReview;
    assert.ok(since, 'expected sinceLastReview after the fix round');
    assert.equal(since.fromSha, headSha);
    assert.equal(since.toSha, fixSha);
    assert.deepEqual(since.files.map((f) => f.path), ['src/payments/retry.py']);
    assert.match(since.diff, /^-    return "<script>alert\(1\)<\/script>"$/m);
    assert.match(since.diff, /^\+    return "retry"$/m);
  });
});

// ---------------------------------------------------------------------------
// AC10 / AC11: the tab's action buttons, composers and interdiff banner
// ---------------------------------------------------------------------------

const SHA1 = '0000000000000000000000000000000000000001';
const SHA2 = '0000000000000000000000000000000000000002';

function minimalResponse(overrides = {}) {
  const emptyCard = { what_changed: [], bugs_already_caught_by_swarm: [], human_check_prompts: [] };
  return {
    ok: true,
    cached: false,
    viewOnly: false,
    reviewSurface: 'coordinator_ui',
    autoMerge: false,
    payload: {
      ok: true,
      base: { ref: 'main', sha: SHA1 },
      head: { ref: 'preview/wave-1', sha: SHA2 },
      wave: 1,
      workflow_profile: 'traditional',
      summary: { files: 1, added: 1, removed: 0, must_read: 1, skim: 0, collapsed: 0, tickets: [501] },
      files: [
        { path: 'src/auth/session.py', status: 'M', added: 1, removed: 0, changed_lines: 1, binary: false, tier: 'must_read', risk_score: 40, risk_signals: ['sensitive_path'], risk_reasons: [], agent_unit: null, tickets: [501], commits: [], hotspot: false },
      ],
      lineage: [],
      acceptance: { tickets: {}, verify_wave: null, gate_receipt: null },
      by_risk: [
        { tier: 'must_read', title: 'Must Read', files: ['src/auth/session.py'], context_card: emptyCard },
        { tier: 'skim', title: 'Skim', files: [], context_card: emptyCard },
        { tier: 'collapsed', title: 'Collapsed', files: [], context_card: emptyCard },
      ],
      by_ticket: [],
      virtual_files: [],
      review_status: { state: 'AWAITING_WAVE_REVIEW', comments: [], decisions: [], current_head_sha: SHA2 },
    },
    strip: { previewUrl: null, verifyWave: null, protectedWiringEdits: 0, advRevWave: null },
    diffs: { 'src/auth/session.py': '@@ -1,2 +1,2 @@\n def token_scope():\n-    return "read"\n+    return "read write"\n' },
    fixDiffs: {},
    sinceLastReview: null,
    ...overrides,
  };
}

function render(resp, harness = loadWaveReviewUi()) {
  harness.sandbox.__resp = resp;
  return harness.run('buildWaveReviewHtml(__resp, defaultWaveReviewViewState())');
}

test('AC10: the top bar has the three actions, and they are disabled on a view-only board', () => {
  const html = render(minimalResponse());
  for (const [id, label] of [
    ['wave-btn-approve', 'Approve &amp; Merge Wave'],
    ['wave-btn-send-fix', 'Send Fix to Swarm'],
    ['wave-btn-defer-nit', 'Defer to Nit Backlog'],
  ]) {
    const tag = html.match(new RegExp(`<button[^>]*id="${id}"[^>]*>([^<]*)`));
    assert.ok(tag, `missing ${id}`);
    assert.ok(tag[1].includes(label), `${id} label: ${tag[1]}`);
    assert.doesNotMatch(tag[0], /\sdisabled/);
  }
  const ro = render(minimalResponse({ viewOnly: true }));
  for (const id of ['wave-btn-approve', 'wave-btn-send-fix', 'wave-btn-defer-nit']) {
    assert.match(ro, new RegExp(`<button[^>]*id="${id}"[^>]*\\sdisabled`), `${id} must be disabled when view-only`);
  }
  assert.match(ro, /view-only/i);
});

test('AC10: every diff line has a line comment control and every chapter a chapter composer', () => {
  const html = render(minimalResponse());
  assert.match(html, /data-comment-line="src\/auth\/session\.py:2"/);
  assert.match(html, /data-chapter-comment="must_read"/);
});

test('AC10: the action functions post to the write routes with the wave, the head sha seen and the page scope', async () => {
  const harness = loadWaveReviewUi();
  harness.sandbox.__resp = minimalResponse();
  harness.run("ui.workspaceUri = 'file:///tmp/project-a'; ui.waveReview.data = __resp;");

  await harness.run("submitWaveComment({ file: 'src/auth/session.py', line: 2, body: 'narrow this', kind: 'fix' })");
  await harness.run("deferWaveNit({ file: 'src/auth/session.py', line: 1, body: 'tidy name' })");
  await harness.run("approveWave('Pat')");
  await harness.run("sendWaveFixes('please fix')");

  const posts = harness.calls.filter((c) => c.opts?.method === 'POST');
  const byUrl = Object.fromEntries(posts.map((c) => [c.url, c.body]));
  const comment = posts.filter((c) => c.url === '/api/wave-review/comment');
  assert.equal(comment.length, 2);
  assert.deepEqual(
    { wave: comment[0].body.wave, head: comment[0].body.head, file: comment[0].body.file, line: comment[0].body.line, kind: comment[0].body.kind, body: comment[0].body.body },
    { wave: 1, head: SHA2, file: 'src/auth/session.py', line: 2, kind: 'fix', body: 'narrow this' }
  );
  assert.equal(comment[0].body.workspaceUri, 'file:///tmp/project-a');
  assert.equal(comment[1].body.kind, 'nit');
  assert.equal(comment[1].body.deferNit, true);
  assert.equal(byUrl['/api/wave-review/approve'].head, SHA2);
  assert.equal(byUrl['/api/wave-review/approve'].wave, 1);
  assert.equal(byUrl['/api/wave-review/approve'].reviewer, 'Pat');
  assert.equal(byUrl['/api/wave-review/request-fixes'].head, SHA2);
  assert.equal(byUrl['/api/wave-review/request-fixes'].summary, 'please fix');
});

test('AC11: the tab highlights Changes Since Your Last Review with escaped interdiff content', () => {
  const html = render(
    minimalResponse({
      sinceLastReview: {
        fromSha: SHA1,
        toSha: SHA2,
        files: [{ path: 'src/payments/retry.py', added: 1, removed: 1 }],
        diff: '@@ -4,2 +4,2 @@\n-    return "<script>alert(1)</script>"\n+    return "retry"\n',
      },
    })
  );
  assert.match(html, /data-since-last-review/);
  assert.match(html, /Changes Since Your Last Review/);
  assert.ok(html.includes(SHA1.slice(0, 7)) && html.includes(SHA2.slice(0, 7)));
  assert.match(html, /src\/payments\/retry\.py/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script/i);
  const quiet = render(minimalResponse());
  assert.doesNotMatch(quiet, /data-since-last-review/);
});

// ---------------------------------------------------------------------------
// Round 1 review regressions (B1-B4)
// ---------------------------------------------------------------------------

test('B1: a comment on the new head does not move "your last review" off the last decision', async () => {
  const { dir, headSha } = makeWaveRepo({ name: 'b1anchor' });
  await withServer(dir, async (base) => {
    const q = { workspaceUri: wsUri(dir), head: 'preview/wave-1' };
    await postJson(base, '/api/wave-review/comment', scoped(dir, { wave: 1, head: headSha, file: 'src/payments/retry.py', line: 5, body: 'escape it', kind: 'fix' }));
    const r = await postJson(base, '/api/wave-review/request-fixes', scoped(dir, { wave: 1, head: headSha, summary: 'escape it' }));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const fixSha = addPreviewCommit(dir, 'src/payments/retry.py', 'def attempt():\n    return 2\n');
    const c = await postJson(base, '/api/wave-review/comment', scoped(dir, { wave: 1, head: fixSha, file: 'src/payments/retry.py', line: 2, body: 'looks better', kind: 'question' }));
    assert.equal(c.status, 200, JSON.stringify(c.body));
    const nit = await postJson(base, '/api/wave-review/comment', scoped(dir, { wave: 1, head: fixSha, body: 'later: rename', kind: 'nit', deferNit: true }));
    assert.equal(nit.status, 200, JSON.stringify(nit.body));
    const after = await getJson(base, '/api/wave-review', q);
    assert.ok(after.body.sinceLastReview, 'the interdiff must stay while the reviewer comments on the new head');
    assert.equal(after.body.sinceLastReview.fromSha, headSha);
    assert.equal(after.body.sinceLastReview.toSha, fixSha);
  });
});

test('B1: with no decision yet, the anchor is the last commented commit other than the head', async () => {
  const { dir, headSha } = makeWaveRepo({ name: 'b1nodecision' });
  await withServer(dir, async (base) => {
    await postJson(base, '/api/wave-review/comment', scoped(dir, { wave: 1, head: headSha, body: 'first look', kind: 'question' }));
    const sha2 = addPreviewCommit(dir, 'src/payments/retry.py', 'def attempt():\n    return 5\n');
    await postJson(base, '/api/wave-review/comment', scoped(dir, { wave: 1, head: sha2, body: 'second look', kind: 'question' }));
    const { body } = await getJson(base, '/api/wave-review', { workspaceUri: wsUri(dir), head: 'preview/wave-1' });
    assert.equal(body.sinceLastReview.fromSha, headSha);
    assert.equal(body.sinceLastReview.toSha, sha2);
  });
});

test('B4: a write evicts the cached answer even when the ledger file stamp looks unchanged', async () => {
  const { dir, headSha } = makeWaveRepo({ name: 'b4evict' });
  const reviews = reviewsFile(dir);
  await withServer(dir, async (base) => {
    const q = { workspaceUri: wsUri(dir), head: 'preview/wave-1' };
    await postJson(base, '/api/wave-review/comment', scoped(dir, { wave: 1, head: headSha, body: 'seed', kind: 'question' }));
    const before = fs.readFileSync(reviews);
    const st = fs.statSync(reviews);
    assert.equal((await getJson(base, '/api/wave-review', q)).body.cached, false);
    assert.equal((await getJson(base, '/api/wave-review', q)).body.cached, true);
    const w = await postJson(base, '/api/wave-review/comment', scoped(dir, { wave: 1, head: headSha, body: 'second', kind: 'question' }));
    assert.equal(w.status, 200, JSON.stringify(w.body));
    // Put the file back byte for byte with its old time: only the eviction can tell.
    fs.writeFileSync(reviews, before);
    fs.utimesSync(reviews, st.atime, st.mtime);
    assert.equal((await getJson(base, '/api/wave-review', q)).body.cached, false);
  });
});

test('B4: a same-tick write that changes the ledger size is not served from the cache', async () => {
  const { dir, headSha } = makeWaveRepo({ name: 'b4size' });
  const reviews = reviewsFile(dir);
  await withServer(dir, async (base) => {
    const q = { workspaceUri: wsUri(dir), head: 'preview/wave-1' };
    await postJson(base, '/api/wave-review/comment', scoped(dir, { wave: 1, head: headSha, body: 'seed', kind: 'question' }));
    const st = fs.statSync(reviews);
    assert.equal((await getJson(base, '/api/wave-review', q)).body.cached, false);
    assert.equal((await getJson(base, '/api/wave-review', q)).body.cached, true);
    fs.appendFileSync(reviews, `${JSON.stringify({ seq: 99, wave: 1, action: 'comment', comment_kind: 'question', body: 'by hand', head_sha: headSha })}\n`);
    fs.utimesSync(reviews, st.atime, st.mtime);
    assert.equal((await getJson(base, '/api/wave-review', q)).body.cached, false);
  });
});

function tieredResponse(comments = []) {
  const resp = minimalResponse();
  const emptyCard = { what_changed: [], bugs_already_caught_by_swarm: [], human_check_prompts: [] };
  resp.payload.files.push(
    { path: 'src/payments/retry.py', status: 'M', added: 1, removed: 0, changed_lines: 1, binary: false, tier: 'skim', risk_score: 0, risk_signals: [], risk_reasons: [], agent_unit: null, tickets: [501], commits: [], hotspot: false },
    { path: 'tests/test_retry.py', status: 'A', added: 1, removed: 0, changed_lines: 1, binary: false, tier: 'collapsed', risk_score: 0, risk_signals: ['test_file'], risk_reasons: [], agent_unit: null, tickets: [502], commits: [], hotspot: false }
  );
  resp.payload.files[0].tickets = [501];
  resp.payload.by_risk = [
    { tier: 'must_read', title: 'Must Read', files: ['src/auth/session.py'], context_card: emptyCard },
    { tier: 'skim', title: 'Skim', files: ['src/payments/retry.py'], context_card: emptyCard },
    { tier: 'collapsed', title: 'Collapsed', files: ['tests/test_retry.py'], context_card: emptyCard },
  ];
  resp.payload.by_ticket = [
    { ticket: 501, key: '#501', files: ['src/auth/session.py', 'src/payments/retry.py'], commits: [], acceptance_checklist: [], context_card: emptyCard },
    { ticket: 502, key: '#502', files: ['tests/test_retry.py'], commits: [], acceptance_checklist: [], context_card: emptyCard },
  ];
  resp.diffs['src/payments/retry.py'] = '@@ -1,1 +1,2 @@\n def attempt():\n+    return 2\n';
  resp.diffs['tests/test_retry.py'] = '@@ -0,0 +1,1 @@\n+def test_ac1():\n';
  resp.payload.review_status.comments = comments;
  return resp;
}

function renderWith(resp, vsCode) {
  const harness = loadWaveReviewUi();
  harness.sandbox.__resp = resp;
  return harness.run(`buildWaveReviewHtml(__resp, { ...defaultWaveReviewViewState(), ${vsCode} })`);
}

test('B2: opening a line composer inside a compact file keeps that file open (Skim, Collapsed, By Ticket)', () => {
  const resp = tieredResponse();
  const skim = renderWith(resp, "composer: { file: 'src/payments/retry.py', line: 2, kind: 'fix' }");
  assert.match(skim, /<details[^>]*data-wave-file="src\/payments\/retry\.py"[^>]*\sopen/);
  assert.match(skim, /data-composer/);
  const collapsed = renderWith(resp, "expanded: { 'tier:collapsed': true }, composer: { file: 'tests/test_retry.py', line: 1, kind: 'fix' }");
  assert.match(collapsed, /<details[^>]*data-wave-file="tests\/test_retry\.py"[^>]*\sopen/);
  const byTicket = renderWith(resp, "mode: 'ticket', composer: { file: 'tests/test_retry.py', line: 1, kind: 'fix' }");
  assert.match(byTicket, /<details[^>]*data-wave-file="tests\/test_retry\.py"[^>]*\sopen/);
  // A file the reviewer opened by hand stays open across a refresh; others stay shut.
  const remembered = renderWith(resp, "openFiles: { 'src/payments/retry.py': true }");
  assert.match(remembered, /<details[^>]*data-wave-file="src\/payments\/retry\.py"[^>]*\sopen/);
  const closed = renderWith(resp, '');
  assert.doesNotMatch(closed, /<details[^>]*data-wave-file="src\/payments\/retry\.py"[^>]*\sopen/);
});

test('B3: a chapter comment shows only in its chapter and a whole-wave comment shows once', () => {
  const comments = [
    { seq: 1, action: 'comment', comment_kind: 'fix', file: null, line: null, ticket: null, body: '[Must Read] check auth scope', head_sha: SHA2 },
    { seq: 2, action: 'comment', comment_kind: 'question', file: null, line: null, ticket: null, body: 'overall: why one PR?', head_sha: SHA2 },
    { seq: 3, action: 'comment', comment_kind: 'fix', file: null, line: null, ticket: 502, body: '[#502] add the missing AC2 test', head_sha: SHA2 },
  ];
  const resp = tieredResponse(comments);
  const count = (html, text) => html.split(text).length - 1;
  const risk = renderWith(resp, '');
  assert.equal(count(risk, 'check auth scope'), 1);
  assert.equal(count(risk, 'overall: why one PR?'), 1);
  const mustRead = risk.slice(risk.indexOf('data-tier="must_read"'), risk.indexOf('data-tier="skim"'));
  assert.ok(mustRead.includes('check auth scope'));
  const byTicket = renderWith(resp, "mode: 'ticket'");
  assert.equal(count(byTicket, 'add the missing AC2 test'), 1);
  const t502 = byTicket.slice(byTicket.indexOf('data-ticket-chapter="#502"'));
  assert.ok(t502.includes('add the missing AC2 test'));
  assert.equal(count(byTicket, 'overall: why one PR?'), 1);
});

test('B3: a ticket chapter comment carries the ticket number', async () => {
  const harness = loadWaveReviewUi();
  harness.sandbox.__resp = tieredResponse();
  harness.run("ui.waveReview.data = __resp; ui.waveReview.view = { ...defaultWaveReviewViewState(), mode: 'ticket', composer: { chapter: '#502', kind: 'fix', ticket: 502 } };");
  harness.elements.set('wave-composer-text', { value: 'add the AC2 test' });
  harness.elements.set('wave-composer-kind', { value: 'fix' });
  const draft = harness.run('waveComposerDraft()');
  assert.equal(draft.ticket, 502);
  assert.equal(draft.body, '[#502] add the AC2 test');
});
