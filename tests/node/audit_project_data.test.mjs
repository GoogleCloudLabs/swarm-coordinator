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
// and read-only guarantees.

import { TEST_DATA_DIR, TEST_HOME } from './_isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BOARD = path.join(REPO_ROOT, 'sidecars', 'board');
const APP_JS = fs.readFileSync(path.join(BOARD, 'app.js'), 'utf-8');
const board = await import(path.join(BOARD, 'main.mjs'));

const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coord-audit-node-')));
process.on('exit', () => fs.rmSync(work, { recursive: true, force: true }));

const SWARM_A = 'aaaaaaaa-1111-4111-8111-111111111111';
const SWARM_B = 'bbbbbbbb-2222-4222-8222-222222222222';
const SWARM_GONE = 'dddddddd-4444-4444-8444-444444444444';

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
      text: `[#1] @dev-1 WORKSPACE_PATH: ${repoDir}`,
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
  const hashes = {};
  const entries = [];
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      entries.push(full);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) {
        hashes[full] = createHash('sha256').update(fs.readFileSync(full)).digest('hex');
      }
    }
  };
  dirs.forEach(walk);
  entries.sort();
  return { hashes, entries };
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
    path.join(TEST_DATA_DIR, 'operator_state.json'),
    JSON.stringify({
      pausedIssues: {},
      dismissedEscalations: {},
      promotedPitfalls: { 'latency:idle_handoff': true },
      scorecardActions: {},
    })
  );

  const before = snapshotTree(billing, bare, TEST_DATA_DIR, TEST_HOME);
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
  assert.deepEqual(snapshotTree(billing, bare, TEST_DATA_DIR, TEST_HOME), before);
});

test('board state and page render one quiet line only when clean audit finds items, and escape saved text', () => {
  const cleanRepo = makeProject('clean-proj');
  const dirtyRepo = makeProject('dirty-proj');
  const brokenRepo = makeProject('broken-proj');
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
  fs.writeFileSync(
    path.join(brokenRepo, '.agents', 'coordinator', 'runtime', 'operator_state.json'),
    '{not json'
  );

  const before = snapshotTree(cleanRepo, dirtyRepo, brokenRepo, TEST_DATA_DIR, TEST_HOME);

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
  assert.match(dirtySnap.projectDataAudit.line, /coord_cli\.py audit-project-data/);
  const dirtyRendered = renderAuditBanner(dirtySnap);
  assert.equal(dirtyRendered.notices.classes.has('hidden'), false);
  assert.match(dirtyRendered.notices.innerHTML, /coord_cli\.py audit-project-data/);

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

  // Demo mode and unknown project show no audit line.
  const demoSnap = board.buildFullState({ demo: true }, null, { noRefresh: true });
  assert.equal(demoSnap.projectDataAudit.hasFindings, false);
  assert.equal(renderAuditBanner(demoSnap).notices.classes.has('hidden'), true);

  const unknownSnap = board.buildFullState({ explicitRepoDir: '' }, null, { noRefresh: true });
  assert.equal(unknownSnap.projectDataAudit.hasFindings, false);

  assert.deepEqual(snapshotTree(cleanRepo, dirtyRepo, brokenRepo, TEST_DATA_DIR, TEST_HOME), before);
});

test('board audit cache invalidates when an evidence file or old shared file changes', () => {
  const repo = makeProject('cache-invalidation-proj');
  const rt = path.join(repo, '.agents', 'coordinator', 'runtime');
  writeLedger(repo, [
    {
      key: 'acme-org/cache-invalidation-proj#42',
      repoSlug: 'acme-org/cache-invalidation-proj',
      issue: 42,
      title: 'Waiting for evidence',
      gate: 2,
      merged: false,
      seenOnBoard: true,
      workerMaxSteps: {},
    },
  ]);

  board.invalidateStateSnapshotCache();
  const snap1 = board.buildFullState({ explicitRepoDir: repo }, null, { noRefresh: true });
  assert.equal(snap1.projectDataAudit.hasFindings, true);

  // Adding evidence to transitions.jsonl must invalidate the cached audit answer.
  const trPath = path.join(rt, 'transitions.jsonl');
  fs.writeFileSync(
    trPath,
    `${JSON.stringify({ seq: 1, ts: '2026-11-01T10:00:00Z', issue: 42, event: 'PLAN_APPROVED' })}\n`
  );
  board.invalidateStateSnapshotCache();
  const snap2 = board.buildFullState({ explicitRepoDir: repo }, null, { noRefresh: true });
  assert.equal(snap2.projectDataAudit.hasFindings, false);

  // Adding a matching Scorecard mark in operator_state.json + old shared file also invalidates.
  fs.writeFileSync(
    path.join(rt, 'operator_state.json'),
    JSON.stringify({
      pausedIssues: {},
      dismissedEscalations: {},
      promotedPitfalls: { 'latency:idle_handoff': true },
      scorecardActions: {},
    })
  );
  fs.writeFileSync(
    path.join(TEST_DATA_DIR, 'operator_state.json'),
    JSON.stringify({
      pausedIssues: {},
      dismissedEscalations: {},
      promotedPitfalls: { 'latency:idle_handoff': true },
      scorecardActions: {},
    })
  );
  board.invalidateStateSnapshotCache();
  const snap3 = board.buildFullState({ explicitRepoDir: repo }, null, { noRefresh: true });
  assert.equal(snap3.projectDataAudit.hasFindings, true);
});
