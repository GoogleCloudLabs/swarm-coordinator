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

// Tests for auditProjectData, the board's quiet audit line, escaping, cache invalidation,
// CLI parity, and read-only guarantees.

import { TEST_DATA_DIR, TEST_HOME } from './_isolate.mjs';
import { readBoardUiSource } from './_board_ui_src.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BOARD = path.join(REPO_ROOT, 'sidecars', 'board');
const COORD_CLI = path.join(REPO_ROOT, 'skills', 'coordinator', 'scripts', 'coord_cli.py');
const APP_JS = readBoardUiSource(BOARD);
const board = await import(path.join(BOARD, 'main.mjs'));

const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coord-audit-node-')));
process.on('exit', () => fs.rmSync(work, { recursive: true, force: true }));

const SWARM_A = 'aaaaaaaa-1111-4111-8111-111111111111';
const SWARM_B = 'bbbbbbbb-2222-4222-8222-222222222222';
const SWARM_GONE = 'dddddddd-4444-4444-8444-444444444444';
const OLD_SHARED_FILE = path.join(TEST_DATA_DIR, 'operator_state.json');

function makeProject(name, { init = true } = {}) {
  const repoDir = path.join(work, name);
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, '.git', 'config'),
    `[remote "origin"]\n\turl = https://github.com/acme-org/${name}.git\n`
  );
  if (init) {
    fs.mkdirSync(path.join(repoDir, '.agents', 'coordinator', 'runtime'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, '.agents', 'coordinator', 'coordinator.json'), '{}');
  }
  return repoDir;
}

function makeSwarm(id, repoDir, members = null, msgs = null) {
  const sdir = path.join(TEST_HOME, '.gemini', 'host-app', 'brain', id, '.system_generated', 'swarm');
  fs.mkdirSync(sdir, { recursive: true });
  fs.writeFileSync(
    path.join(sdir, 'members.json'),
    JSON.stringify({
      title: 'Wave',
      members: members || { coordinator: { conversation_id: id, role: 'coordinator', killed: false } },
    })
  );
  const lines = msgs || [
    {
      seq: 1,
      ts: '2026-11-01T10:00:00Z',
      agent: 'coordinator',
      kind: 'brief',
      text: `Working in WORKSPACE_PATH: ${repoDir}`,
    },
  ];
  fs.writeFileSync(path.join(sdir, 'board.jsonl'), `${lines.map((m) => JSON.stringify(m)).join('\n')}\n`);
}

function writeLedger(repoDir, rows) {
  const p = path.join(repoDir, '.agents', 'coordinator', 'runtime', 'board_ledger.jsonl');
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const header = JSON.stringify({ ledgerFormat: 2, rows: rows.length, legacyImportedSlugs: [] });
  fs.writeFileSync(p, `${[header, ...rows.map((r) => JSON.stringify(r))].join('\n')}\n`);
  return p;
}

function snapshotTree(...dirs) {
  const out = {};
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    const stDir = fs.lstatSync(dir, { bigint: true });
    out[dir] = ['dir', '', stDir.mtimeNs.toString()];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      const st = fs.lstatSync(full, { bigint: true });
      if (ent.isSymbolicLink()) {
        out[full] = ['symlink', fs.readlinkSync(full), st.mtimeNs.toString()];
      } else if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile()) {
        const digest = createHash('sha256').update(fs.readFileSync(full)).digest('hex');
        out[full] = ['file', digest, st.mtimeNs.toString()];
      }
    }
  };
  dirs.forEach(walk);
  return out;
}

function renderAuditBanner(state) {
  const fn = /function renderDataWarnings\(data\)\s*\{[\s\S]*?\n\}/.exec(APP_JS);
  const escFn = /function esc\(s\)\s*\{[\s\S]*?\n\}/.exec(APP_JS);
  assert.ok(fn && escFn, 'renderDataWarnings and esc exist in app.js');
  const makeBox = () => {
    const classes = new Set(['hidden']);
    return {
      innerHTML: '',
      classes,
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)),
      },
      querySelectorAll: () => [],
    };
  };
  const boxes = { 'data-warnings-banner': makeBox(), 'data-notices-banner': makeBox() };
  const ui = { closedNoticeIds: new Set(), noticesShown: '' };
  new Function('document', 'ui', 'closeDataNotice', `${escFn[0]}; ${fn[0]}; return renderDataWarnings;`)(
    { getElementById: (id) => boxes[id] || null },
    ui,
    () => {}
  )(state);
  return { problems: boxes['data-warnings-banner'], notices: boxes['data-notices-banner'] };
}

test('auditProjectData finds foreign items without modifying project, shared data, or home', () => {
  const orders = makeProject('orders-api');
  const billing = makeProject('billing-web');
  const bare = makeProject('bare-repo', { init: false });
  makeSwarm(SWARM_A, orders, {
    coordinator: { conversation_id: SWARM_A, role: 'coordinator', killed: false },
    'dev-nit-orders': { conversation_id: '11111111-1111-4111-8111-111111111111', role: 'dev', killed: true },
  });
  makeSwarm(SWARM_B, billing, {
    coordinator: { conversation_id: SWARM_B, role: 'coordinator', killed: false },
    'dev-nit-billing': { conversation_id: '22222222-2222-4222-8222-222222222222', role: 'dev', killed: true },
  });

  writeLedger(billing, [
    {
      key: 'acme-org/billing-web#77',
      repoSlug: 'acme-org/billing-web',
      issue: 77,
      title: 'Unbacked row',
      gate: 3,
      merged: false,
      seenOnBoard: true,
      workerMaxSteps: {},
    },
    {
      key: 'acme-org/billing-web#9111111',
      repoSlug: 'acme-org/billing-web',
      issue: 9111111,
      title: 'Workstream nit-orders',
      gate: 2,
      merged: false,
      seenOnBoard: true,
      workerMaxSteps: { 'dev-nit-orders': 4 },
    },
    {
      key: 'acme-org/billing-web#9222222',
      repoSlug: 'acme-org/billing-web',
      issue: 9222222,
      title: 'Workstream nit-billing',
      gate: 6,
      merged: true,
      seenOnBoard: true,
      workerMaxSteps: { 'dev-nit-billing': 6 },
    },
  ]);

  fs.writeFileSync(
    path.join(billing, '.agents', 'coordinator', 'runtime', 'operator_state.json'),
    JSON.stringify({
      pausedIssues: {},
      dismissedEscalations: {
        [`${SWARM_B}:board:1`]: true,
        'local-billing-web:board:2': true,
        [`${SWARM_A}:err:dev-3:1`]: true,
        [`${SWARM_GONE}:board:9`]: true,
      },
      promotedPitfalls: { 'latency:idle_handoff': true, constructor: true },
      scorecardActions: {},
    })
  );
  fs.writeFileSync(
    OLD_SHARED_FILE,
    JSON.stringify({
      pausedIssues: {},
      dismissedEscalations: {},
      promotedPitfalls: { 'latency:idle_handoff': true },
      scorecardActions: {},
    })
  );

  try {
    const before = snapshotTree(work, path.dirname(TEST_HOME));
    const res = board.auditProjectData(billing);
    assert.equal(res.ok, true);
    assert.equal(res.hasFindings, true);
    assert.deepEqual(
      res.historyRows.map((r) => [r.issue, r.reasonCode]),
      [
        [77, 'no_evidence'],
        [9111111, 'unknown_work_lane'],
      ]
    );
    assert.deepEqual(
      res.dismissedBanners.map((b) => b.key).sort(),
      [`${SWARM_A}:err:dev-3:1`, `${SWARM_GONE}:board:9`].sort()
    );
    assert.deepEqual(res.scorecardMarks.map((m) => [m.field, m.key]), [
      ['promotedPitfalls', 'latency:idle_handoff'],
    ]);

    const bareRes = board.auditProjectData(bare);
    assert.equal(bareRes.ok, true);
    assert.equal(bareRes.hasFindings, false);
    assert.equal(fs.existsSync(path.join(bare, '.agents')), false);
    assert.deepEqual(snapshotTree(work, path.dirname(TEST_HOME)), before);

    // Parity check: coord_cli.py audit-project-data --json matches auditProjectData, and
    // neither creates operator_state_carried_over.json.
    const cliProc = spawnSync(
      'python3',
      [COORD_CLI, '--repo-dir', billing, 'audit-project-data', '--json'],
      { encoding: 'utf-8', env: process.env }
    );
    assert.equal(cliProc.status, 1, cliProc.stderr);
    const cliPayload = JSON.parse(cliProc.stdout);
    assert.deepEqual(cliPayload.historyRows, res.historyRows);
    assert.deepEqual(cliPayload.dismissedBanners, res.dismissedBanners);
    assert.deepEqual(cliPayload.scorecardMarks, res.scorecardMarks);
    assert.deepEqual(snapshotTree(work, path.dirname(TEST_HOME)), before);

    // Pre-write the carry-over record that buildFullState itself writes via settleOldStateFor
    // so the subsequent buildFullState parity check stays strictly read-only on a fresh snapshot.
    const carriedRecordPath = path.join(TEST_DATA_DIR, 'operator_state_carried_over.json');
    fs.writeFileSync(
      carriedRecordPath,
      JSON.stringify({ projects: { [fs.realpathSync(billing)]: { hadStateFile: true } } })
    );
    const beforeBoard = snapshotTree(work, path.dirname(TEST_HOME));
    const boardSnap = board.buildFullState({ explicitRepoDir: billing }, null, { noRefresh: true });
    assert.equal(boardSnap.projectDataAudit.hasFindings, cliProc.status === 1);
    assert.deepEqual(snapshotTree(work, path.dirname(TEST_HOME)), beforeBoard);
  } finally {
    fs.rmSync(OLD_SHARED_FILE, { force: true });
    fs.rmSync(path.join(TEST_DATA_DIR, 'operator_state_carried_over.json'), { force: true });
  }
});

test('board state and page render one quiet line only when clean audit finds items, and escape saved text', () => {
  fs.rmSync(OLD_SHARED_FILE, { force: true });
  const cleanRepo = makeProject('clean-proj');
  const dirtyRepo = makeProject('dirty-proj');
  const brokenRepo = makeProject('broken-proj');
  const uninitRepo = makeProject('uninit-proj', { init: false });
  makeSwarm(SWARM_B, cleanRepo);
  writeLedger(dirtyRepo, [
    {
      key: 'acme-org/dirty-proj#91',
      repoSlug: 'acme-org/dirty-proj',
      issue: 91,
      title: 'Phantom',
      gate: 2,
      merged: false,
      seenOnBoard: true,
      workerMaxSteps: {},
    },
  ]);
  // Give brokenRepo a listable row as well as corrupt operator_state.json so "no line" can
  // only come from the read error.
  writeLedger(brokenRepo, [
    {
      key: 'acme-org/broken-proj#92',
      repoSlug: 'acme-org/broken-proj',
      issue: 92,
      title: 'Listable row behind broken state',
      gate: 2,
      merged: false,
      seenOnBoard: true,
      workerMaxSteps: {},
    },
  ]);
  fs.writeFileSync(
    path.join(brokenRepo, '.agents', 'coordinator', 'runtime', 'operator_state.json'),
    '{not json'
  );

  const before = snapshotTree(work, path.dirname(TEST_HOME));

  const cleanSnap = board.buildFullState(
    { explicitRepoDir: cleanRepo },
    null,
    { noRefresh: true }
  );
  assert.equal(cleanSnap.projectDataAudit.hasFindings, false);
  assert.equal(renderAuditBanner(cleanSnap).notices.classes.has('hidden'), true);

  const dirtySnap = board.buildFullState(
    { explicitRepoDir: dirtyRepo },
    null,
    { noRefresh: true }
  );
  assert.equal(dirtySnap.projectDataAudit.hasFindings, true);
  assert.doesNotMatch(
    dirtySnap.projectDataAudit.line,
    /`/,
    'AC4: audit Notice line must not contain literal raw backticks'
  );
  assert.doesNotMatch(
    dirtySnap.projectDataAudit.line,
    /no local evidence/i,
    'AC4: audit Notice line must avoid internal jargon like "no local evidence"'
  );
  assert.match(
    dirtySnap.projectDataAudit.line,
    /nothing is broken/i,
    'AC4: audit Notice line must reassure the user that nothing is broken'
  );
  assert.match(
    dirtySnap.projectDataAudit.line,
    /backup/i,
    'AC4: audit Notice line must explain that backups are created before anything is removed'
  );
  const dirtyRendered = renderAuditBanner(dirtySnap);
  assert.equal(dirtyRendered.notices.classes.has('hidden'), false);
  assert.equal(dirtyRendered.problems.classes.has('hidden'), true);
  const noticeMatches = dirtyRendered.notices.innerHTML.match(/class="data-notice"/g) || [];
  assert.equal(noticeMatches.length, 1);
  assert.doesNotMatch(
    dirtyRendered.notices.innerHTML,
    /`/,
    'AC4: rendered audit Notice banner must contain zero literal backticks'
  );
  assert.match(dirtyRendered.notices.innerHTML, /backup/i);
  assert.match(dirtyRendered.notices.innerHTML, /data-open-audit-cleanup="1"/);

  // XSS check: HTML characters in projectDataAudit.line must be escaped on the page.
  const injectedRendered = renderAuditBanner({
    demo: false,
    dataWarnings: [],
    projectDataAudit: {
      hasFindings: true,
      line: 'Check <img src=x onerror=alert(1)> via coord_cli.py audit-project-data',
    },
  });
  assert.equal(injectedRendered.notices.innerHTML.includes('<img'), false);
  assert.equal(injectedRendered.notices.innerHTML.includes('&lt;img'), true);

  // Unreadable file must not fail board refresh or show a quiet audit line.
  const brokenSnap = board.buildFullState(
    { explicitRepoDir: brokenRepo },
    null,
    { noRefresh: true }
  );
  assert.equal(brokenSnap.projectDataAudit.hasFindings, false);
  assert.equal(renderAuditBanner(brokenSnap).notices.classes.has('hidden'), true);

  // Uninitialized project with no .agents/coordinator folder stays untouched and shows no line.
  const uninitSnap = board.buildFullState(
    { explicitRepoDir: uninitRepo },
    null,
    { noRefresh: true }
  );
  assert.equal(uninitSnap.projectDataAudit.hasFindings, false);
  assert.equal(fs.existsSync(path.join(uninitRepo, '.agents')), false);

  // Demo mode and unknown project (with COORDINATOR_TARGET_REPO cleared) show no audit line.
  const demoSnap = board.buildFullState({ demo: true }, null, { noRefresh: true });
  assert.equal(demoSnap.projectDataAudit.hasFindings, false);
  const demoRendered = renderAuditBanner(demoSnap);
  assert.doesNotMatch(demoRendered.notices.innerHTML, /audit-project-data/);
  assert.equal(
    (demoRendered.notices.innerHTML.match(/class="data-notice"/g) || []).length,
    demoSnap.dataWarnings.filter((w) => w.level === 'info').length
  );

  const prevTargetRepo = process.env.COORDINATOR_TARGET_REPO;
  delete process.env.COORDINATOR_TARGET_REPO;
  try {
    const unknownSnap = board.buildFullState({ explicitRepoDir: '' }, null, { noRefresh: true });
    assert.equal(unknownSnap.projectUnknown, true);
    assert.equal(unknownSnap.projectDataAudit.hasFindings, false);
    assert.equal(renderAuditBanner(unknownSnap).notices.classes.has('hidden'), true);
  } finally {
    if (prevTargetRepo !== undefined) process.env.COORDINATOR_TARGET_REPO = prevTargetRepo;
  }

  assert.deepEqual(snapshotTree(work, path.dirname(TEST_HOME)), before);
});

test('board audit cache invalidates when transitions, gh_meta_cache, or old shared file changes', () => {
  fs.rmSync(OLD_SHARED_FILE, { force: true });
  const repo = makeProject('cache-invalidation-proj');
  const rt = path.join(repo, '.agents', 'coordinator', 'runtime');
  fs.writeFileSync(
    path.join(rt, 'operator_state.json'),
    JSON.stringify({
      pausedIssues: {},
      dismissedEscalations: {},
      promotedPitfalls: { 'latency:idle_handoff': true },
      scorecardActions: {},
    })
  );
  writeLedger(repo, [
    {
      key: 'acme-org/cache-invalidation-proj#42',
      repoSlug: 'acme-org/cache-invalidation-proj',
      issue: 42,
      title: 'Waiting for transitions',
      gate: 2,
      merged: false,
      seenOnBoard: true,
      workerMaxSteps: {},
    },
  ]);

  try {
    // 1. Initial audit sees #42 with no evidence.
    const snap1 = board.buildFullState({ explicitRepoDir: repo }, null, { noRefresh: true });
    assert.equal(snap1.projectDataAudit.hasFindings, true);

    // 2. Change ONLY transitions.jsonl (add #42) -> cached answer flips to false.
    fs.writeFileSync(
      path.join(rt, 'transitions.jsonl'),
      `${JSON.stringify({ seq: 1, ts: '2026-11-01T10:00:00Z', issue: 42, event: 'PLAN_APPROVED' })}\n`
    );
    const snap2 = board.buildFullState({ explicitRepoDir: repo }, null, { noRefresh: true });
    assert.equal(snap2.projectDataAudit.hasFindings, false);

    // 3. Change ONLY the old shared file (add matching mark) -> cached answer flips to true.
    fs.writeFileSync(
      OLD_SHARED_FILE,
      JSON.stringify({
        pausedIssues: {},
        dismissedEscalations: {},
        promotedPitfalls: { 'latency:idle_handoff': true },
        scorecardActions: {},
      })
    );
    const snap3 = board.buildFullState({ explicitRepoDir: repo }, null, { noRefresh: true });
    assert.equal(snap3.projectDataAudit.hasFindings, true);

    // Clear old shared file so only row #43 drives the next check.
    fs.rmSync(OLD_SHARED_FILE, { force: true });
    const snap4 = board.buildFullState({ explicitRepoDir: repo }, null, { noRefresh: true });
    assert.equal(snap4.projectDataAudit.hasFindings, false);

    // 4. Add un-evidenced row #43, then change ONLY gh_meta_cache.json -> flips true -> false.
    writeLedger(repo, [
      {
        key: 'acme-org/cache-invalidation-proj#42',
        repoSlug: 'acme-org/cache-invalidation-proj',
        issue: 42,
        title: 'Waiting for transitions',
        gate: 2,
        merged: false,
        seenOnBoard: true,
        workerMaxSteps: {},
      },
      {
        key: 'acme-org/cache-invalidation-proj#43',
        repoSlug: 'acme-org/cache-invalidation-proj',
        issue: 43,
        title: 'Waiting for gh_meta_cache',
        gate: 2,
        merged: false,
        seenOnBoard: true,
        workerMaxSteps: {},
      },
    ]);
    const snap5 = board.buildFullState({ explicitRepoDir: repo }, null, { noRefresh: true });
    assert.equal(snap5.projectDataAudit.hasFindings, true);

    fs.writeFileSync(
      path.join(rt, 'gh_meta_cache.json'),
      JSON.stringify({
        issues: { 43: { number: 43, title: 'Cached issue', state: 'OPEN' } },
        open_prs: [],
        merged_prs: {},
      })
    );
    const snap6 = board.buildFullState({ explicitRepoDir: repo }, null, { noRefresh: true });
    assert.equal(snap6.projectDataAudit.hasFindings, false);
  } finally {
    fs.rmSync(OLD_SHARED_FILE, { force: true });
  }
});

test('board audit skips swarm board reads when no lane rows exist and counts 0 reads after a board post', () => {
  fs.rmSync(OLD_SHARED_FILE, { force: true });
  const repo = makeProject('perf-cache-proj');
  const rt = path.join(repo, '.agents', 'coordinator', 'runtime');
  const PAST_SWARM = 'eeeeeeee-5555-4555-8555-555555555555';
  const LIVE_SWARM = 'ffffffff-6666-4666-8666-666666666666';

  makeSwarm(PAST_SWARM, repo, {
    coordinator: { conversation_id: PAST_SWARM, role: 'coordinator', killed: true },
  });
  makeSwarm(LIVE_SWARM, repo, {
    coordinator: { conversation_id: LIVE_SWARM, role: 'coordinator', killed: false },
  });
  fs.writeFileSync(
    path.join(rt, 'transitions.jsonl'),
    `${JSON.stringify({ seq: 1, ts: '2026-11-01T10:00:00Z', issue: 5, event: 'PLAN_APPROVED' })}\n`
  );
  fs.writeFileSync(
    path.join(rt, 'archive.jsonl'),
    `${JSON.stringify({ archive_kind: 'transition', seq: 2, ts: '2026-11-01T10:01:00Z', issue: 6, event: 'MERGED' })}\n`
  );
  writeLedger(repo, [
    {
      key: 'acme-org/perf-cache-proj#5',
      repoSlug: 'acme-org/perf-cache-proj',
      issue: 5,
      title: 'Evidenced 5',
      gate: 2,
      merged: false,
      seenOnBoard: true,
      workerMaxSteps: {},
    },
    {
      key: 'acme-org/perf-cache-proj#6',
      repoSlug: 'acme-org/perf-cache-proj',
      issue: 6,
      title: 'Evidenced 6',
      gate: 6,
      merged: true,
      seenOnBoard: true,
      workerMaxSteps: {},
    },
  ]);

  const pastBoardPath = path.join(
    TEST_HOME,
    '.gemini',
    'host-app',
    'brain',
    PAST_SWARM,
    '.system_generated',
    'swarm',
    'board.jsonl'
  );
  const liveBoardPath = path.join(
    TEST_HOME,
    '.gemini',
    'host-app',
    'brain',
    LIVE_SWARM,
    '.system_generated',
    'swarm',
    'board.jsonl'
  );

  // Warm the audit cache once.
  const snapWarm = board.buildFullState({ explicitRepoDir: repo }, null, { noRefresh: true });
  assert.equal(snapWarm.projectDataAudit.hasFindings, false);

  const readsBeforePost = board.getProjectDataAuditReadCount();
  // Posting a new message to the live swarm's board.jsonl must trigger 0 audit file reads.
  fs.appendFileSync(
    liveBoardPath,
    `${JSON.stringify({ seq: 2, ts: '2026-11-01T10:05:00Z', agent: 'coordinator', text: 'status ping' })}\n`
  );
  // Even chmod 000 on a past swarm's board.jsonl must not be touched when no lane rows exist.
  if (typeof process.getuid === 'function' && process.getuid() !== 0) {
    fs.chmodSync(pastBoardPath, 0o000);
  }
  try {
    const snapAfterPost = board.buildFullState({ explicitRepoDir: repo }, null, { noRefresh: true });
    assert.equal(snapAfterPost.projectDataAudit.hasFindings, false);
    assert.equal(
      board.getProjectDataAuditReadCount(),
      readsBeforePost,
      'posting a board message must cause zero audit file reads when no unresolved lane rows exist'
    );

    // Changing only transitions.jsonl re-reads only transitions.jsonl (1 read), not archive/ledger.
    fs.appendFileSync(
      path.join(rt, 'transitions.jsonl'),
      `${JSON.stringify({ seq: 3, ts: '2026-11-01T10:06:00Z', issue: 5, event: 'PLAN_APPROVED' })}\n`
    );
    const snapAfterTr = board.buildFullState({ explicitRepoDir: repo }, null, { noRefresh: true });
    assert.equal(snapAfterTr.projectDataAudit.hasFindings, false);
    assert.equal(board.getProjectDataAuditReadCount() - readsBeforePost, 1);
  } finally {
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      fs.chmodSync(pastBoardPath, 0o644);
    }
  }
});

test('B5 repro 1: swarm members.json update while listSwarms cache is warm does not poison audit cache after TTL', () => {
  fs.rmSync(OLD_SHARED_FILE, { force: true });
  board.invalidateStateSnapshotCache();
  const repo = makeProject('b5-repro1-proj');
  const rt = path.join(repo, '.agents', 'coordinator', 'runtime');
  const SWARM_R1 = '12121212-1111-4111-8111-111111111111';
  makeSwarm(SWARM_R1, repo, {
    coordinator: { conversation_id: SWARM_R1, role: 'coordinator', killed: false },
  });
  fs.writeFileSync(
    path.join(rt, 'transitions.jsonl'),
    `${JSON.stringify({ seq: 1, ts: '2026-11-01T10:00:00Z', issue: 5, event: 'PLAN_APPROVED', agent: 'dev-trans-lane' })}\n`
  );
  writeLedger(repo, [
    {
      key: 'acme-org/b5-repro1-proj#9111111',
      repoSlug: 'acme-org/b5-repro1-proj',
      issue: 9111111,
      title: 'Workstream trans-lane',
      gate: 2,
      merged: false,
      seenOnBoard: true,
      workerMaxSteps: { 'dev-trans-lane': 4 },
    },
    {
      key: 'acme-org/b5-repro1-proj#9222222',
      repoSlug: 'acme-org/b5-repro1-proj',
      issue: 9222222,
      title: 'Workstream late-lane',
      gate: 2,
      merged: false,
      seenOnBoard: true,
      workerMaxSteps: { 'dev-late-lane': 4 },
    },
  ]);

  const realNow = Date.now;
  let fakeNow = realNow();
  Date.now = () => fakeNow;
  try {
    const snap1 = board.buildFullState({ explicitRepoDir: repo }, null, { noRefresh: true });
    assert.equal(snap1.projectDataAudit.hasFindings, true);
    assert.equal(snap1.projectDataAudit.hasFindings, board.auditProjectData(repo).hasFindings);

    // Add dev-late-lane to disk members.json while listSwarms 5s cache is still warm.
    const membersPath = path.join(
      TEST_HOME,
      '.gemini',
      'host-app',
      'brain',
      SWARM_R1,
      '.system_generated',
      'swarm',
      'members.json'
    );
    fs.writeFileSync(
      membersPath,
      JSON.stringify({
        title: 'Wave',
        members: {
          coordinator: { conversation_id: SWARM_R1, role: 'coordinator', killed: false },
          'dev-late-lane': { conversation_id: '23232323-2222-4222-8222-222222222222', role: 'dev', killed: true },
        },
      })
    );

    // Refresh within 5s TTL: cached swarms object is still stale, so board stays consistent
    // and must NOT cache stale members against the new members.json mtime.
    fakeNow += 1000;
    const snapWarm = board.buildFullState({ explicitRepoDir: repo }, null, { noRefresh: true });
    assert.equal(snapWarm.projectDataAudit.hasFindings, true);

    // Advance past the 5s listSwarms TTL without invalidating caches manually: board must flip.
    fakeNow += 6500;
    const snapAfterTtl = board.buildFullState({ explicitRepoDir: repo }, null, { noRefresh: true });
    const freshAudit = board.auditProjectData(repo);
    assert.equal(freshAudit.hasFindings, false);
    assert.equal(snapAfterTtl.projectDataAudit.hasFindings, freshAudit.hasFindings);
  } finally {
    Date.now = realNow;
    board.invalidateStateSnapshotCache();
  }
});

test('B5 repro 2: lane in another project swarm still watches own swarm board.jsonl', () => {
  fs.rmSync(OLD_SHARED_FILE, { force: true });
  board.invalidateStateSnapshotCache();
  const otherRepo = makeProject('b5-other-proj');
  const ownRepo = makeProject('b5-own-proj');
  const OTHER_SWARM = '34343434-3333-4333-8333-333333333333';
  const OWN_SWARM = '45454545-4444-4444-8444-444444444444';

  makeSwarm(OTHER_SWARM, otherRepo, {
    coordinator: { conversation_id: OTHER_SWARM, role: 'coordinator', killed: false },
    'dev-shared-lane': { conversation_id: '56565656-5555-4555-8555-555555555555', role: 'dev', killed: true },
  });
  makeSwarm(OWN_SWARM, ownRepo, {
    coordinator: { conversation_id: OWN_SWARM, role: 'coordinator', killed: false },
  });
  writeLedger(ownRepo, [
    {
      key: 'acme-org/b5-own-proj#9333333',
      repoSlug: 'acme-org/b5-own-proj',
      issue: 9333333,
      title: 'Workstream shared-lane',
      gate: 2,
      merged: false,
      seenOnBoard: true,
      workerMaxSteps: { 'dev-shared-lane': 3 },
    },
  ]);

  // Initial refresh: shared-lane is only in otherRepo's swarm, so ownRepo must list it.
  const snap1 = board.buildFullState({ explicitRepoDir: ownRepo }, null, { noRefresh: true });
  assert.equal(snap1.projectDataAudit.hasFindings, true);
  assert.equal(snap1.projectDataAudit.hasFindings, board.auditProjectData(ownRepo).hasFindings);

  // Now ownRepo's swarm board.jsonl posts a message naming shared-lane (cache must invalidate).
  const ownBoardPath = path.join(
    TEST_HOME,
    '.gemini',
    'host-app',
    'brain',
    OWN_SWARM,
    '.system_generated',
    'swarm',
    'board.jsonl'
  );
  fs.appendFileSync(
    ownBoardPath,
    `${JSON.stringify({ seq: 2, ts: '2026-11-01T10:05:00Z', agent: 'coordinator', text: 'Workstream shared-lane kicked off' })}\n`
  );

  const snap2 = board.buildFullState({ explicitRepoDir: ownRepo }, null, { noRefresh: true });
  const freshAudit = board.auditProjectData(ownRepo);
  assert.equal(freshAudit.hasFindings, false);
  assert.equal(snap2.projectDataAudit.hasFindings, freshAudit.hasFindings);
});

test('board audit cache invalidates when any single readable input changes', () => {
  fs.rmSync(OLD_SHARED_FILE, { force: true });
  const carriedPath = path.join(TEST_DATA_DIR, 'operator_state_carried_over.json');
  fs.rmSync(carriedPath, { force: true });
  board.invalidateStateSnapshotCache();

  const repo = makeProject('all-inputs-proj');
  const rt = path.join(repo, '.agents', 'coordinator', 'runtime');
  const assertBoardMatchesFresh = (msg) => {
    const snap = board.buildFullState({ explicitRepoDir: repo }, null, { noRefresh: true });
    const fresh = board.auditProjectData(repo);
    assert.equal(snap.projectDataAudit.hasFindings, fresh.hasFindings, msg);
    if (fresh.hasFindings) {
      assert.deepEqual(snap.projectDataAudit.counts, fresh.counts, msg);
    }
    return fresh.hasFindings;
  };

  try {
    // 1. board_ledger.jsonl: missing -> #10 (true) -> removed (false) -> #11 (true)
    assert.equal(assertBoardMatchesFresh('initial empty'), false);
    writeLedger(repo, [
      {
        key: 'acme-org/all-inputs-proj#10',
        repoSlug: 'acme-org/all-inputs-proj',
        issue: 10,
        title: 'Row 10',
        gate: 2,
        merged: false,
        seenOnBoard: true,
        workerMaxSteps: {},
      },
    ]);
    assert.equal(assertBoardMatchesFresh('ledger added #10'), true);

    // 2. archive.jsonl: settle #10
    fs.writeFileSync(
      path.join(rt, 'archive.jsonl'),
      `${JSON.stringify({ archive_kind: 'transition', seq: 1, ts: '2026-11-01T10:00:00Z', issue: 10, event: 'MERGED' })}\n`
    );
    assert.equal(assertBoardMatchesFresh('archive settled #10'), false);

    // 3. operator_state.json + oldSharedFile + operator_state_carried_over.json
    fs.writeFileSync(
      path.join(rt, 'operator_state.json'),
      JSON.stringify({
        pausedIssues: {},
        dismissedEscalations: {},
        promotedPitfalls: { 'latency:idle_handoff': true },
        scorecardActions: {},
      })
    );
    assert.equal(assertBoardMatchesFresh('opState alone without old shared'), false);

    fs.writeFileSync(
      OLD_SHARED_FILE,
      JSON.stringify({
        pausedIssues: {},
        dismissedEscalations: {},
        promotedPitfalls: { 'latency:idle_handoff': true },
        scorecardActions: {},
      })
    );
    assert.equal(assertBoardMatchesFresh('oldShared added matching mark'), true);

    fs.writeFileSync(
      OLD_SHARED_FILE,
      JSON.stringify({
        pausedIssues: {},
        dismissedEscalations: {},
        promotedPitfalls: {},
        scorecardActions: {},
      })
    );
    assert.equal(assertBoardMatchesFresh('oldShared cleared mark'), false);
    fs.rmSync(OLD_SHARED_FILE, { force: true });
    fs.rmSync(carriedPath, { force: true });

    // 4. human_escapes.jsonl: add #11 in ledger, settle via human_escapes.jsonl
    writeLedger(repo, [
      {
        key: 'acme-org/all-inputs-proj#11',
        repoSlug: 'acme-org/all-inputs-proj',
        issue: 11,
        title: 'Row 11',
        gate: 2,
        merged: false,
        seenOnBoard: true,
        workerMaxSteps: {},
      },
    ]);
    assert.equal(assertBoardMatchesFresh('ledger added #11'), true);
    fs.writeFileSync(
      path.join(rt, 'human_escapes.jsonl'),
      `${JSON.stringify({ seq: 1, ts: '2026-11-01T10:00:00Z', repo_slug: 'acme-org/all-inputs-proj', issue: 11 })}\n`
    );
    assert.equal(assertBoardMatchesFresh('human_escapes settled #11'), false);

    // 5. tickets/*.md (default dir): add #12, settle via default tickets dir .md, then delete .md
    writeLedger(repo, [
      {
        key: 'acme-org/all-inputs-proj#12',
        repoSlug: 'acme-org/all-inputs-proj',
        issue: 12,
        title: 'Row 12',
        gate: 2,
        merged: false,
        seenOnBoard: true,
        workerMaxSteps: {},
      },
    ]);
    assert.equal(assertBoardMatchesFresh('ledger added #12'), true);
    const defaultTicketsDir = path.join(repo, '.agents', 'coordinator', 'tickets');
    fs.mkdirSync(defaultTicketsDir, { recursive: true });
    const ticket12 = path.join(defaultTicketsDir, '12-row.md');
    fs.writeFileSync(ticket12, '# 12: Row 12\n');
    assert.equal(assertBoardMatchesFresh('tickets/*.md created #12'), false);
    fs.writeFileSync(ticket12, '# 999: Re-numbered\n');
    assert.equal(assertBoardMatchesFresh('tickets/*.md edited #12 -> #999'), true);
    fs.rmSync(ticket12, { force: true });
    assert.equal(assertBoardMatchesFresh('tickets/*.md deleted'), true);

    // 6. coordinator.json & coordinator.local.json tickets_dir override
    const altTickets = path.join(repo, 'docs', 'alt-tickets');
    fs.mkdirSync(altTickets, { recursive: true });
    fs.writeFileSync(path.join(altTickets, '12-alt.md'), '# 12: Alt\n');
    fs.writeFileSync(
      path.join(repo, '.agents', 'coordinator', 'coordinator.json'),
      JSON.stringify({ tickets_dir: 'docs/alt-tickets' })
    );
    assert.equal(assertBoardMatchesFresh('coordinator.json tickets_dir'), false);

    const localTickets = path.join(repo, 'docs', 'local-tickets');
    fs.mkdirSync(localTickets, { recursive: true });
    fs.writeFileSync(
      path.join(repo, '.agents', 'coordinator', 'coordinator.local.json'),
      JSON.stringify({ tickets_dir: 'docs/local-tickets' })
    );
    assert.equal(assertBoardMatchesFresh('coordinator.local.json overrides tickets_dir'), true);

    // 7. .git/config change: ledger holds acme-org/all-inputs-proj#12 (settled by #12? Wait: move #12 to localTickets first, then rename remote in .git/config)
    fs.writeFileSync(path.join(localTickets, '12-local.md'), '# 12: Local\n');
    assert.equal(assertBoardMatchesFresh('localTickets settled #12'), false);
    fs.writeFileSync(
      path.join(repo, '.git', 'config'),
      '[remote "origin"]\n\turl = https://github.com/acme-org/renamed-proj.git\n'
    );
    assert.equal(assertBoardMatchesFresh('.git/config renamed remote -> name_differs_with_evidence'), true);
    fs.writeFileSync(
      path.join(repo, '.git', 'config'),
      '[remote "origin"]\n\turl = https://github.com/acme-org/all-inputs-proj.git\n'
    );
    assert.equal(assertBoardMatchesFresh('.git/config restored remote'), false);

    // 8. runtime/members.json & runtime/board.jsonl (for named work lanes)
    writeLedger(repo, [
      {
        key: 'acme-org/all-inputs-proj#9111111',
        repoSlug: 'acme-org/all-inputs-proj',
        issue: 9111111,
        title: 'Workstream local-mem-lane',
        gate: 2,
        merged: false,
        seenOnBoard: true,
        workerMaxSteps: { 'dev-local-mem-lane': 2 },
      },
      {
        key: 'acme-org/all-inputs-proj#9222222',
        repoSlug: 'acme-org/all-inputs-proj',
        issue: 9222222,
        title: 'Workstream local-brd-lane',
        gate: 2,
        merged: false,
        seenOnBoard: true,
        workerMaxSteps: { 'dev-local-brd-lane': 2 },
      },
    ]);
    assert.equal(assertBoardMatchesFresh('two unsettled local lanes'), true);
    fs.writeFileSync(
      path.join(rt, 'members.json'),
      JSON.stringify({ members: { 'dev-local-mem-lane': { role: 'dev' } } })
    );
    assert.equal(assertBoardMatchesFresh('runtime/members.json settled one lane'), true);
    fs.writeFileSync(
      path.join(rt, 'board.jsonl'),
      `${JSON.stringify({ seq: 1, ts: '2026-11-01T10:00:00Z', agent: 'dev-local-brd-lane', text: 'hi' })}\n`
    );
    assert.equal(assertBoardMatchesFresh('runtime/board.jsonl settled second lane'), false);

    // 9. Native swarm list change affects dismissedBanners (unknown_swarm -> own swarm)
    writeLedger(repo, []);
    const LATE_SWARM = '78787878-7777-4777-8777-777777777777';
    fs.writeFileSync(
      path.join(rt, 'operator_state.json'),
      JSON.stringify({
        pausedIssues: {},
        dismissedEscalations: { [`${LATE_SWARM}:board:1`]: true },
        promotedPitfalls: {},
        scorecardActions: {},
      })
    );
    assert.equal(assertBoardMatchesFresh('dismissed banner for unknown swarm'), true);
    makeSwarm(LATE_SWARM, repo);
    board.invalidateStateSnapshotCache();
    assert.equal(assertBoardMatchesFresh('swarm added for this repo -> banner now own'), false);
  } finally {
    fs.rmSync(OLD_SHARED_FILE, { force: true });
    fs.rmSync(carriedPath, { force: true });
    board.invalidateStateSnapshotCache();
  }
});
