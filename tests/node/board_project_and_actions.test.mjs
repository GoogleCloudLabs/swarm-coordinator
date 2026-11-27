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

// Acceptance tests for #5 (coordinator and confirmed-worker project resolution) and
// #6 (no-swarm / missing-ticket action guards and stale paused entries).

import './_isolate.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const MAIN_MJS = path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs');
const APP_JS_PATH = path.join(REPO_ROOT, 'sidecars', 'board', 'app.js');

const board = await import(MAIN_MJS);
const {
  buildFullState,
  createConversationLookup,
  executeOperatorAction,
  LedgerStore,
  listSwarms,
  loadOperatorState,
  resolveWorkspaceRepoDir,
  saveOperatorState,
} = board;

function makeId(prefix, n) {
  return `${prefix}000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

function initProject(dir, slug, { setUp = true, git = true } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  if (git) {
    execFileSync('git', ['init', '-q'], { cwd: dir });
    execFileSync('git', ['remote', 'add', 'origin', `https://code.example.test/${slug}.git`], {
      cwd: dir,
    });
  }
  if (setUp) {
    fs.mkdirSync(path.join(dir, '.agents', 'coordinator', 'runtime'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.agents', 'coordinator', 'coordinator.json'), '{}\n');
  }
  return fs.realpathSync(dir);
}

function createSwarmDir(appData, swarmId, { workers = {}, msgs = [] } = {}) {
  const sdir = path.join(appData, 'brain', swarmId, '.system_generated', 'swarm');
  fs.mkdirSync(sdir, { recursive: true });
  const members = {
    coordinator: { conversation_id: swarmId, role: 'coordinator', killed: false, wake_mode: 'working' },
    ...workers,
  };
  fs.writeFileSync(
    path.join(sdir, 'members.json'),
    JSON.stringify({ title: `Wave ${swarmId.slice(-4)}`, members })
  );
  const now = new Date().toISOString();
  const lines = msgs.map((m, i) =>
    JSON.stringify({ seq: i + 1, ts: now, agent: 'coordinator', ...m })
  );
  fs.writeFileSync(path.join(sdir, 'board.jsonl'), lines.length ? `${lines.join('\n')}\n` : '');
  return sdir;
}

// Snapshot every file (SHA-256), directory, and symlink under dir (gitignored and .git included).
function hashTree(dir) {
  const tree = {};
  const walk = (d) => {
    if (!fs.existsSync(d)) return;
    const entries = fs
      .readdirSync(d, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const p = path.join(d, entry.name);
      const rel = path.relative(dir, p);
      if (entry.isSymbolicLink()) {
        tree[rel] = `link:${fs.readlinkSync(p)}`;
      } else if (entry.isDirectory()) {
        tree[rel] = 'dir';
        walk(p);
      } else if (entry.isFile()) {
        const digest = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
        tree[rel] = `file:${digest}`;
      }
    }
  };
  walk(dir);
  return tree;
}

function hostAnswer({ root = '', folders = [], names = null } = {}) {
  return {
    response: {
      conversationMetadata: {
        metadata: {
          workspaces: folders.map((f, i) => ({
            workspaceFolderAbsoluteUri: `file://${f}`,
            gitRootAbsoluteUri: `file://${f}`,
            repository: { computedName: names ? names[i] : '' },
          })),
          rootConversationId: root,
          workspaceUris: folders.map((f) => `file://${f}`),
        },
      },
    },
  };
}

async function primedLookup(answers) {
  const lookup = createConversationLookup({
    fetchMetadata: async (id) => {
      if (!(id in answers)) throw new Error('host unavailable');
      return answers[id];
    },
  });
  for (const id of Object.keys(answers)) lookup.get(id);
  await lookup.settled();
  return lookup;
}

function makeEnv(t, tag) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `coord-5-6-${tag}-`)));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const projectA = initProject(path.join(tmp, 'work', 'orders-api'), 'acme-org/orders-api');
  const projectB = initProject(path.join(tmp, 'work', 'billing-web'), 'acme-org/billing-web');
  const appData = path.join(tmp, 'appdata');
  fs.mkdirSync(appData, { recursive: true });
  return { tmp, projectA, projectB, appData };
}

function allFilesUnder(dir) {
  const out = [];
  const walk = (d) => {
    if (!d || !fs.existsSync(d)) return;
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (entry.isFile()) out.push(p);
    }
  };
  walk(dir);
  return out;
}

function extractAppFn(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `app.js missing function ${name}`);
  let depth = 0;
  for (let i = source.indexOf('{', start); i < source.length; i++) {
    if (source[i] === '{') depth += 1;
    if (source[i] === '}') depth -= 1;
    if (depth === 0) return source.slice(start, i + 1);
  }
  throw new Error(`unbalanced ${name}`);
}

// ---------------------------------------------------------------------------
// #5: Coordinator and confirmed-worker project resolution (AC1..AC9)
// ---------------------------------------------------------------------------

test('#5 AC1, AC5, AC6, AC7, AC8: coordinator chat learns folder in memory for one swarm only', async (t) => {
  const { tmp, projectA, projectB, appData } = makeEnv(t, 'coord');
  const coord1 = makeId('a1', 1);
  const worker1 = makeId('a1', 2);
  const coord2 = makeId('a1', 3);
  const outsider = makeId('a1', 9);

  fs.writeFileSync(path.join(projectB, '.agents', 'coordinator', 'runtime', 'ignored.tmp'), 'keep-me\n');
  const hashesB = hashTree(projectB);

  createSwarmDir(appData, coord1, {
    workers: { 'dev-7': { conversation_id: worker1, role: 'dev', killed: false, wake_mode: 'working' } },
    msgs: [{ text: '[#7] @dev-7 PLAN_APPROVED' }],
  });
  createSwarmDir(appData, coord2, {
    msgs: [{ text: '[#9] @coordinator PLAN_APPROVED' }],
  });

  const opts = { appDataDirs: [appData], convLookup: await primedLookup({}), noRefresh: true };

  await t.test('AC1: coordinator chat in /work/orders-api sets project, saves history, allows actions, and accepts init-only/plugin folders', async () => {
    const snap = buildFullState({ currentConvId: coord1, explicitRepoDir: projectA }, null, opts);
    assert.equal(snap.swarm?.id, coord1, 'AC1: expected coordinator swarm selected');
    assert.equal(snap.projectUnknown, false, 'AC1: coordinator chat must resolve projectUnknown=false');
    assert.equal(snap.activeRepoRoot, projectA, 'AC1: activeRepoRoot must match page folder');
    const ledgerA = path.join(projectA, '.agents', 'coordinator', 'runtime', 'board_ledger.jsonl');
    assert.equal(fs.existsSync(ledgerA), true, 'AC1: history must be saved in projectA');

    const sent = [];
    const pauseRes = await executeOperatorAction(
      { action: 'pause_ticket', issue: 7, conversationId: coord1, workspaceUri: `file://${projectA}` },
      { ...opts, sendToConversation: (id, msg) => sent.push([id, msg]) }
    );
    assert.equal(pauseRes.ok, true, 'AC1: operator action must succeed');
    assert.equal(sent.length, 1, 'AC1: expected message sent to coordinator');
    assert.equal(sent[0][0], coord1, 'AC1: message must target coordinator');
    assert.equal(loadOperatorState(projectA).pausedIssues['7'], true, 'AC1: paused state saved');

    // init-set-up folder without .git is accepted when named by the coordinator's page.
    const initOnly = initProject(path.join(tmp, 'work', 'init-only'), 'acme-org/init-only', {
      git: false,
      setUp: true,
    });
    const initSwarm = makeId('a1', 98);
    createSwarmDir(appData, initSwarm, { msgs: [{ text: '[#11] @coordinator PLAN_APPROVED' }] });
    const initSnap = buildFullState({ currentConvId: initSwarm, explicitRepoDir: initOnly }, null, opts);
    assert.equal(initSnap.projectUnknown, false, 'AC1: init-only folder must be accepted');
    assert.equal(initSnap.activeRepoRoot, initOnly, 'AC1: init-only activeRepoRoot');

    // The plugin's own folder is accepted when page-named (verified without writing into REPO_ROOT).
    const repoHashesBefore = hashTree(REPO_ROOT);
    const pluginSwarm = makeId('a1', 99);
    createSwarmDir(appData, pluginSwarm, { msgs: [{ text: 'coordinator started' }] });
    const pluginLedger = new LedgerStore({ ledgerPath: path.join(tmp, 'plugin-ledger.jsonl') });
    const pluginSnap = buildFullState(
      { currentConvId: pluginSwarm, explicitRepoDir: REPO_ROOT },
      null,
      { ...opts, ledgerStore: pluginLedger }
    );
    assert.equal(pluginSnap.projectUnknown, false, 'AC1: plugin folder must be accepted when page-named');
    assert.equal(
      pluginSnap.activeRepoRoot,
      resolveWorkspaceRepoDir(REPO_ROOT),
      'AC1: plugin folder resolves to main checkout root'
    );
    assert.deepEqual(hashTree(REPO_ROOT), repoHashesBefore, 'AC1: plugin checkout must remain untouched');
  });

  await t.test('AC6: after AC1, another chat viewing the same swarm knows projectA', () => {
    const fromOther = buildFullState({ currentConvId: outsider, requestedSwarmId: coord1 }, null, opts);
    assert.equal(fromOther.swarm?.id, coord1, 'AC6: swarm selected');
    assert.equal(fromOther.projectUnknown, false, 'AC6: project known from another chat');
    assert.equal(fromOther.activeRepoRoot, projectA, 'AC6: activeRepoRoot matches learned folder');

    const fromProjectScope = buildFullState(
      { currentConvId: outsider, explicitRepoDir: projectA },
      null,
      opts
    );
    assert.equal(fromProjectScope.swarm?.id, coord1, 'AC6: project-scoped view selects learned swarm');
    assert.equal(fromProjectScope.activeRepoRoot, projectA, 'AC6: activeRepoRoot matches');
  });

  await t.test('AC8: folder learned for swarm 1 is never used for swarm 2', () => {
    const otherSwarm = buildFullState({ currentConvId: coord2 }, null, opts);
    assert.equal(otherSwarm.swarm?.id, coord2, 'AC8: swarm 2 selected');
    assert.equal(otherSwarm.projectUnknown, true, 'AC8: swarm 2 must still have unknown project');
    assert.equal(otherSwarm.activeRepoRoot, '', 'AC8: swarm 2 must not inherit swarm 1 folder');
  });

  await t.test('AC7: learned folder is in no saved file and is forgotten after restart', () => {
    const needle = new RegExp(projectA.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const scanRoots = [
      tmp,
      process.env.HOME,
      process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR,
      process.env.COORD_SHARED_CACHE_DIR,
    ];
    for (const rootDir of scanRoots) {
      for (const file of allFilesUnder(rootDir)) {
        assert.doesNotMatch(
          fs.readFileSync(file, 'utf-8'),
          needle,
          `AC7: saved file ${file} must not store the learned folder`
        );
      }
    }
    const script = `
      import { buildFullState, createConversationLookup } from ${JSON.stringify(MAIN_MJS)};
      const lookup = createConversationLookup({ fetchMetadata: async () => { throw new Error('none'); } });
      const snap = buildFullState(
        { currentConvId: ${JSON.stringify(outsider)}, requestedSwarmId: ${JSON.stringify(coord1)} },
        null,
        { appDataDirs: [${JSON.stringify(appData)}], convLookup: lookup, noRefresh: true }
      );
      console.log(JSON.stringify({ projectUnknown: snap.projectUnknown, activeRepoRoot: snap.activeRepoRoot }));
    `;
    const restarted = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf-8',
    });
    assert.equal(restarted.status, 0, `AC7: restart check failed: ${restarted.stderr}`);
    assert.deepEqual(
      JSON.parse(restarted.stdout.trim()),
      { projectUnknown: true, activeRepoRoot: '' },
      'AC7: restarted board must forget learned folder'
    );
  });

  await t.test('AC5: nothing written to projectB (including ignored files and directories)', () => {
    assert.deepEqual(hashTree(projectB), hashesB, 'AC5: projectB tree must be unchanged');
  });
});

test('#5 AC2, AC3, AC5: worker chat alone and coordinator multi-project stay projectUnknown without writing', async (t) => {
  const { projectA, projectB, appData } = makeEnv(t, 'reject');
  const coordId = makeId('a2', 1);
  const workerId = makeId('a2', 2);
  const hashesA = hashTree(projectA);
  const hashesB = hashTree(projectB);

  createSwarmDir(appData, coordId, {
    workers: { 'dev-7': { conversation_id: workerId, role: 'dev', killed: false, wake_mode: 'working' } },
    msgs: [{ text: '[#7] @dev-7 PLAN_APPROVED' }],
  });
  const opts = { appDataDirs: [appData], convLookup: await primedLookup({}), noRefresh: true };

  await t.test('AC2: worker chat with no host answer and no prior coordinator view stays projectUnknown', async () => {
    const workerSnap = buildFullState({ currentConvId: workerId, explicitRepoDir: projectA }, null, opts);
    assert.equal(workerSnap.swarm?.id, coordId, 'AC2: worker swarm selected');
    assert.equal(workerSnap.projectUnknown, true, 'AC2: worker chat alone must keep projectUnknown=true');
    assert.equal(workerSnap.activeRepoRoot, '', 'AC2: activeRepoRoot must be empty');

    const sent = [];
    const workerAct = await executeOperatorAction(
      { action: 'pause_ticket', issue: 7, conversationId: workerId, workspaceUri: `file://${projectA}` },
      { ...opts, sendToConversation: (id, msg) => sent.push([id, msg]) }
    );
    assert.equal(workerAct.ok, false, 'AC2: action must be refused');
    assert.equal(workerAct.projectUnknown, true, 'AC2: refusal must carry projectUnknown=true');
    assert.equal(sent.length, 0, 'AC2: nothing sent');
  });

  await t.test('AC3: coordinator chat with folders in two projects stays projectUnknown', async () => {
    const multiSnap = buildFullState(
      { currentConvId: coordId, explicitMultiProject: true },
      null,
      opts
    );
    assert.equal(multiSnap.swarm?.id, coordId, 'AC3: coordinator swarm selected');
    assert.equal(multiSnap.projectUnknown, true, 'AC3: multi-project must stay projectUnknown=true');
    assert.equal(multiSnap.activeRepoRoot, '', 'AC3: activeRepoRoot must be empty');

    const sent = [];
    const multiAct = await executeOperatorAction(
      {
        action: 'pause_ticket',
        issue: 7,
        conversationId: coordId,
        workspaceUris: [`file://${projectA}`, `file://${projectB}`],
      },
      { ...opts, sendToConversation: (id, msg) => sent.push([id, msg]) }
    );
    assert.equal(multiAct.ok, false, 'AC3: multi-project action must be refused');
    assert.equal(multiAct.projectUnknown, true, 'AC3: multi-project refusal flag');
    assert.equal(sent.length, 0, 'AC3: nothing sent');
  });

  await t.test('AC5: nothing written to projectA or projectB', () => {
    assert.deepEqual(hashTree(projectA), hashesA, 'AC5: projectA must be untouched');
    assert.deepEqual(hashTree(projectB), hashesB, 'AC5: projectB must be untouched');
  });
});

test('#5 AC4, AC5: a board message later naming another folder wins over the learned folder', async (t) => {
  const { tmp, projectA, projectB, appData } = makeEnv(t, 'override');
  const coordId = makeId('a4', 1);
  const workerId = makeId('a4', 2);
  const projectC = initProject(path.join(tmp, 'work', 'other-svc'), 'acme-org/other-svc');
  const hashesC = hashTree(projectC);

  const sdir = createSwarmDir(appData, coordId, {
    workers: { 'dev-7': { conversation_id: workerId, role: 'dev', killed: false, wake_mode: 'working' } },
    msgs: [{ text: '[#7] @dev-7 PLAN_APPROVED' }],
  });
  const opts = { appDataDirs: [appData], convLookup: await primedLookup({}), noRefresh: true };

  const first = buildFullState({ currentConvId: coordId, explicitRepoDir: projectA }, null, opts);
  assert.equal(first.activeRepoRoot, projectA, 'AC4 setup: learned projectA first');
  const hashesA = hashTree(projectA);

  fs.appendFileSync(
    path.join(sdir, 'board.jsonl'),
    `${JSON.stringify({
      seq: 2,
      ts: new Date().toISOString(),
      agent: 'dev-7',
      text: `[#7] @coordinator WORKSPACE_PATH: ${projectB}`,
    })}\n`
  );

  await t.test('AC4: message folder wins in listSwarms and buildFullState', () => {
    const [swarmInfo] = listSwarms(coordId, projectA, { appDataDirs: [appData], skipEnvRepo: true, cwd: null });
    assert.equal(swarmInfo.repoRoot, projectB, 'AC4: listSwarms must see projectB from message');

    const second = buildFullState({ currentConvId: coordId, explicitRepoDir: projectA }, null, opts);
    assert.equal(second.projectUnknown, false, 'AC4: projectUnknown must be false');
    assert.equal(second.activeRepoRoot, projectB, 'AC4: message folder projectB must win over learned projectA');
    assert.equal(
      fs.existsSync(path.join(projectB, '.agents', 'coordinator', 'runtime', 'board_ledger.jsonl')),
      true,
      'AC4: history saved in projectB'
    );
  });

  await t.test('AC5: no further writes to projectA and nothing written to projectC', () => {
    assert.deepEqual(hashTree(projectA), hashesA, 'AC5: projectA unchanged after message switched to projectB');
    assert.deepEqual(hashTree(projectC), hashesC, 'AC5: unrelated projectC untouched');
  });
});

test('#5 AC9: listed worker in swarm project folder counts only when host confirms matching project name', async (t) => {
  const { projectA, projectB, appData } = makeEnv(t, 'worker');
  const swarmId = makeId('c9', 1);
  const workerId = makeId('c9', 2);
  createSwarmDir(appData, swarmId, {
    workers: { 'dev-7': { conversation_id: workerId, role: 'dev', killed: false, wake_mode: 'working' } },
    msgs: [{ text: '[#7] @dev-7 PLAN_APPROVED' }],
  });

  await t.test('AC9: unconfirmed worker stays projectUnknown', async () => {
    for (const [label, answer] of [
      ['no host answer', {}],
      ['empty project name', { [workerId]: hostAnswer({ root: swarmId, folders: [projectA], names: [''] }) }],
      [
        'mismatched project name',
        { [workerId]: hostAnswer({ root: swarmId, folders: [projectA], names: ['acme-org/wrong-repo'] }) },
      ],
      [
        'mismatched folder',
        { [workerId]: hostAnswer({ root: swarmId, folders: [projectB], names: ['acme-org/billing-web'] }) },
      ],
    ]) {
      const snap = buildFullState(
        { currentConvId: workerId, explicitRepoDir: projectA },
        null,
        { appDataDirs: [appData], convLookup: await primedLookup(answer), noRefresh: true }
      );
      assert.equal(snap.projectUnknown, true, `AC9 (${label}): expected projectUnknown=true`);
      assert.equal(snap.activeRepoRoot, '', `AC9 (${label}): expected empty activeRepoRoot`);
    }
  });

  await t.test('AC9: confirmed worker gets the project', async () => {
    const confirmed = buildFullState(
      { currentConvId: workerId, explicitRepoDir: projectA },
      null,
      {
        appDataDirs: [appData],
        convLookup: await primedLookup({
          [workerId]: hostAnswer({ root: swarmId, folders: [projectA], names: ['acme-org/orders-api'] }),
        }),
        noRefresh: true,
      }
    );
    assert.equal(confirmed.swarm?.id, swarmId, 'AC9: swarm selected');
    assert.equal(confirmed.projectUnknown, false, 'AC9: confirmed worker must resolve project');
    assert.equal(confirmed.activeRepoRoot, projectA, 'AC9: activeRepoRoot must match projectA');
  });
});

// ---------------------------------------------------------------------------
// #6: No-swarm & missing-ticket action guards, stale paused entries (AC10..AC19)
// ---------------------------------------------------------------------------

test('#6 AC10, AC11, AC12, AC13, AC14, AC16, AC17, AC19: ticket and no-swarm action guards via action route', async (t) => {
  const { projectA, projectB, appData } = makeEnv(t, 'actions');
  const coordId = makeId('a6', 1);
  const workerId = makeId('a6', 2);
  const outsider = makeId('a6', 9);

  createSwarmDir(appData, coordId, {
    workers: { 'dev-7': { conversation_id: workerId, role: 'dev', killed: false, wake_mode: 'working' } },
    msgs: [
      { text: `[#7] @dev-7 Work in ${projectA}` },
      { text: '[#7] @dev-7 PLAN_APPROVED' },
    ],
  });
  const opts = { appDataDirs: [appData], convLookup: await primedLookup({}), noRefresh: true };
  const sent = [];
  const send = (id, msg) => sent.push([id, msg]);

  // Seed projectA snapshot once so board_ledger.jsonl already exists before measuring hashesA.
  const snapA = buildFullState({ currentConvId: coordId, explicitRepoDir: projectA }, null, opts);
  assert.deepEqual(snapA.tickets.map((x) => x.issue), [7]);
  const hashesA = hashTree(projectA);
  const hashesB = hashTree(projectB);

  await t.test('AC10: pause_ticket for missing ticket is refused in both no-swarm and swarm projects', async () => {
    const noSwarm = await executeOperatorAction(
      { action: 'pause_ticket', issue: 602, conversationId: outsider, workspaceUri: `file://${projectB}` },
      { ...opts, sendToConversation: send }
    );
    assert.doesNotMatch(JSON.stringify(noSwarm), /notified Coordinator/i, 'AC12: no-swarm pause refusal');
    assert.equal(noSwarm.ok, false, 'AC10: no-swarm missing ticket pause must refuse');
    assert.equal(sent.length, 0, 'AC10: no message sent');
    assert.deepEqual(hashTree(projectB), hashesB, 'AC10: projectB unchanged');

    const withSwarm = await executeOperatorAction(
      { action: 'pause_ticket', issue: 999, conversationId: coordId, workspaceUri: `file://${projectA}` },
      { ...opts, sendToConversation: send }
    );
    assert.equal(withSwarm.ok, false, 'AC10: swarm missing ticket pause must refuse');
    assert.match(
      withSwarm.error || withSwarm.message || '',
      /#999.*not on this project's board|not on this project's board/i,
      'AC10: swarm refusal must say ticket is not on this project board'
    );
    assert.equal(sent.length, 0, 'AC10: no message sent');
    assert.deepEqual(hashTree(projectA), hashesA, 'AC10: projectA unchanged');
  });

  await t.test('AC13: coordinator-requiring actions sent with no swarm are refused stating no swarm to tell', async () => {
    for (const body of [
      { action: 'revive' },
      { action: 'directive', text: 'do something' },
      { action: 'dispatch_issue', issue: 7 },
      { action: 'rerun_adversarial', issue: 7 },
      { action: 'promote_pitfall', area: 'area:board', origin: 'CODE_BUG', ruleText: 'check it' },
      { action: 'propose_scoped_gate', prefix: 'docs' },
      { action: 'nudge_worker', workerConvId: workerId, text: 'ping' },
    ]) {
      const res = await executeOperatorAction(
        { ...body, conversationId: outsider, workspaceUri: `file://${projectB}` },
        { ...opts, sendToConversation: send }
      );
      assert.equal(res.ok, false, `AC13: ${body.action} must refuse with no swarm`);
      assert.match(
        res.error || res.message || '',
        /no (?:active )?swarm/i,
        `AC13: ${body.action} refusal must state there is no swarm`
      );
      assert.doesNotMatch(
        JSON.stringify(res),
        /notified Coordinator/i,
        `AC13/AC12: ${body.action} must never claim notified Coordinator`
      );
      assert.equal(sent.length, 0, `AC13: ${body.action} must send nothing`);
      assert.deepEqual(hashTree(projectB), hashesB, `AC13: projectB unchanged after ${body.action}`);
    }
  });

  await t.test('AC14: actions that do not name a ticket and need no coordinator still work with no swarm', async () => {
    const refreshRes = await executeOperatorAction(
      { action: 'refresh', conversationId: outsider, workspaceUri: `file://${projectB}` },
      { ...opts, sendToConversation: send }
    );
    assert.equal(refreshRes.ok, true, 'AC14: refresh must succeed');
    assert.match(refreshRes.message || '', /acme-org\/billing-web/, 'AC14: refresh targets projectB');

    const dismissRes = await executeOperatorAction(
      { action: 'dismiss_escalation', key: 'k1', conversationId: outsider, workspaceUri: `file://${projectB}` },
      { ...opts, sendToConversation: send }
    );
    assert.equal(dismissRes.ok, true, 'AC14: dismiss_escalation must succeed');
    assert.equal(loadOperatorState(projectB).dismissedEscalations.k1, true, 'AC14: dismissal saved in projectB');

    const crossOff = await executeOperatorAction(
      { action: 'set_cross_family', enabled: false, conversationId: outsider, workspaceUri: `file://${projectB}` },
      { ...opts, sendToConversation: send }
    );
    assert.equal(crossOff.ok, true, 'AC14: set_cross_family off must succeed');
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(projectB, '.agents', 'coordinator', 'coordinator.local.json'), 'utf-8'))
        .cross_family_review,
      false,
      'AC14: coordinator.local.json updated to false'
    );
    // Reset sent before AC12 check; AC12 verifies set_cross_family sends no stand-in message.
    sent.length = 0;
  });

  await t.test('AC12: no action in a project with no swarm answers "notified Coordinator" or sends a stand-in chat message', async () => {
    const crossOn = await executeOperatorAction(
      { action: 'set_cross_family', enabled: true, conversationId: outsider, workspaceUri: `file://${projectB}` },
      { ...opts, sendToConversation: send }
    );
    assert.equal(crossOn.ok, true, 'AC12: set_cross_family on succeeds');
    assert.equal(sent.length, 0, 'AC12: set_cross_family must not send stand-in message to asking chat');
    assert.doesNotMatch(JSON.stringify(crossOn), /notified Coordinator/i, 'AC12: set_cross_family');

    const refreshRes = await executeOperatorAction(
      { action: 'refresh', conversationId: outsider, workspaceUri: `file://${projectB}` },
      { ...opts, sendToConversation: send }
    );
    assert.doesNotMatch(JSON.stringify(refreshRes), /notified Coordinator/i, 'AC12: refresh');

    const dismissRes = await executeOperatorAction(
      { action: 'dismiss_escalation', key: 'k2', conversationId: outsider, workspaceUri: `file://${projectB}` },
      { ...opts, sendToConversation: send }
    );
    assert.doesNotMatch(JSON.stringify(dismissRes), /notified Coordinator/i, 'AC12: dismiss_escalation');
    assert.equal(sent.length, 0, 'AC12: no stand-in messages sent');
  });

  await t.test('AC11: pause_ticket for #7 on the board works as today', async () => {
    sent.length = 0;
    const pause7 = await executeOperatorAction(
      { action: 'pause_ticket', issue: 7, conversationId: coordId, workspaceUri: `file://${projectA}` },
      { ...opts, sendToConversation: send }
    );
    assert.equal(pause7.ok, true, 'AC11: pause_ticket on board card must succeed');
    assert.match(pause7.message, /Paused #7 and notified Coordinator\./, 'AC11: expected message');
    assert.equal(sent.length, 1, 'AC11: one message sent');
    assert.equal(sent[0][0], coordId, 'AC11: message delivered to coordinator');
    assert.equal(loadOperatorState(projectA).pausedIssues['7'], true, 'AC11: #7 marked paused');
  });

  await t.test('AC17: any other action for a missing ticket is refused (swarm and no-swarm)', async () => {
    sent.length = 0;
    buildFullState({ currentConvId: coordId, explicitRepoDir: projectA }, null, opts);
    const hashesABefore = hashTree(projectA);
    for (const body of [
      { action: 'resume_ticket', issue: 999 },
      { action: 'rerun_adversarial', issue: 999 },
      { action: 'bounce_to_dev', issue: 999 },
      { action: 'plan_of_3', issue: 999 },
      { action: 'ui_variants', issue: 999 },
      { action: 'break_loop', issue: 999 },
      { action: 'flip_ready', issue: 999, prNumber: 888 },
      { action: 'assess_bot_pr', issue: 999, prNumber: 999 },
      { action: 'assess_bot_pr', issue: 7, prNumber: 9999 },
      { action: 'approve_merge_bot_pr', issue: 999, prNumber: 999 },
      { action: 'approve_merge_bot_pr', issue: 7, prNumber: 9999 },
      { action: 'directive', issue: 999, text: 'hello' },
      { action: 'directive', issue: 25, text: 'hello', escalationKey: 'spoofed:key' },
      { action: 'resume_ticket', pauseKey: 'constructor' },
      { action: 'resume_ticket', pauseKey: 'toString' },
      { action: 'resume_ticket', pauseKey: 'hasOwnProperty' },
      { action: 'resume_ticket', pauseKey: '__proto__' },
      { action: 'resume_ticket', pauseKey: 'missing-key' },
    ]) {
      const res = await executeOperatorAction(
        { ...body, conversationId: coordId, workspaceUri: `file://${projectA}` },
        { ...opts, sendToConversation: send }
      );
      assert.equal(res.ok, false, `AC17: ${body.action} (${JSON.stringify(body)}) must refuse`);
      assert.equal(sent.length, 0, `AC17: ${body.action} must send nothing`);
      assert.deepEqual(hashTree(projectA), hashesABefore, `AC17: projectA unchanged after ${body.action}`);
    }

    const hashesBBefore = hashTree(projectB);
    for (const body of [
      { action: 'resume_ticket', issue: 604 },
      { action: 'resume_ticket', pauseKey: 'constructor' },
      { action: 'resume_ticket', pauseKey: 'toString' },
      { action: 'resume_ticket', pauseKey: '__proto__' },
      { action: 'resume_ticket', pauseKey: 'missing-key' },
    ]) {
      const noSwarmResume = await executeOperatorAction(
        { ...body, conversationId: outsider, workspaceUri: `file://${projectB}` },
        { ...opts, sendToConversation: send }
      );
      assert.equal(noSwarmResume.ok, false, `AC17: no-swarm ${JSON.stringify(body)} must refuse`);
      assert.doesNotMatch(JSON.stringify(noSwarmResume), /notified Coordinator/i, 'AC17/AC12: no-swarm refusal');
      assert.equal(sent.length, 0, 'AC17: no-swarm resume sends nothing');
      assert.deepEqual(hashTree(projectB), hashesBBefore, 'AC17: projectB unchanged');
    }
  });

  await t.test('AC16 & AC19: clearing an existing paused entry with no card removes it from saved state; no swarm never says notified Coordinator', async () => {
    const stateB = loadOperatorState(projectB);
    stateB.pausedIssues['602'] = true;
    stateB.pausedIssues['603'] = true;
    stateB.pausedIssues['lane-a'] = true;
    assert.equal(saveOperatorState(projectB, stateB), true);

    sent.length = 0;
    const clearB = await executeOperatorAction(
      { action: 'resume_ticket', issue: 602, conversationId: outsider, workspaceUri: `file://${projectB}` },
      { ...opts, sendToConversation: send }
    );
    assert.equal(clearB.ok, true, 'AC16/AC19: clearing existing paused #602 in projectB must succeed');
    assert.doesNotMatch(
      JSON.stringify(clearB),
      /notified Coordinator/i,
      'AC19: clearing stale entry with no swarm must never say notified Coordinator'
    );
    assert.equal(sent.length, 0, 'AC19: no message sent when clearing stale entry with no swarm');
    assert.deepEqual(loadOperatorState(projectB).pausedIssues, { 603: true, 'lane-a': true }, 'AC16/AC19: only #602 removed');

    const clearNonNumeric = await executeOperatorAction(
      { action: 'resume_ticket', pauseKey: 'lane-a', conversationId: outsider, workspaceUri: `file://${projectB}` },
      { ...opts, sendToConversation: send }
    );
    assert.equal(clearNonNumeric.ok, true, 'AC16/AC19: clearing non-numeric pauseKey in projectB must succeed');
    assert.doesNotMatch(
      JSON.stringify(clearNonNumeric),
      /notified Coordinator/i,
      'AC19: clearing non-numeric pauseKey with no swarm must never say notified Coordinator'
    );
    assert.equal(sent.length, 0, 'AC19: non-numeric pauseKey clear sends nothing');
    assert.deepEqual(loadOperatorState(projectB).pausedIssues, { 603: true }, 'AC16/AC19: lane-a removed');

    const stateA = loadOperatorState(projectA);
    stateA.pausedIssues['888'] = true;
    assert.equal(saveOperatorState(projectA, stateA), true);
    const clearA = await executeOperatorAction(
      { action: 'resume_ticket', issue: 888, conversationId: coordId, workspaceUri: `file://${projectA}` },
      { ...opts, sendToConversation: send }
    );
    assert.equal(clearA.ok, true, 'AC16: clearing existing paused #888 in projectA must succeed');
    assert.equal(loadOperatorState(projectA).pausedIssues['888'], undefined, 'AC16: #888 removed');
    assert.equal(loadOperatorState(projectA).pausedIssues['7'], true, 'AC16: #7 still paused');
  });
});

test('#6 AC15: dispatch accepts backlog tickets with no card and refuses tickets in neither place', async (t) => {
  const { projectA } = makeEnv(t, 'dispatch');
  const coordId = makeId('d1', 1);
  const snap = buildFullState(
    {},
    {
      swarm: {
        id: coordId,
        isLocalBoard: false,
        title: 'Orders wave',
        members: { coordinator: { conversation_id: coordId, role: 'coordinator' } },
      },
      repo: { repoRoot: projectA, repoSlug: 'acme-org/orders-api' },
      transitions: [{ seq: 1, ts: '2026-11-10T00:00:00Z', issue: 7, event: 'PLAN_APPROVED' }],
      backlog: {
        dispatchable_ready: [
          { number: 310, title: 'In backlog', labels: [], open_blockers: [] },
          { number: 311, title: 'Also in backlog', labels: [], open_blockers: [] },
        ],
        soft_ready: [],
      },
    }
  );
  const hashesA = hashTree(projectA);
  const sent = [];
  const send = (id, msg) => sent.push([id, msg]);

  const okSingle = await executeOperatorAction(
    { action: 'dispatch_issue', swarmId: coordId, issue: 310 },
    { snap, sendToConversation: send }
  );
  assert.equal(okSingle.ok, true, 'AC15: dispatch for backlog #310 must succeed');
  assert.equal(sent.length, 1, 'AC15: one message sent');
  assert.equal(sent[0][0], coordId, 'AC15: dispatch delivered to coordinator');

  const badSingle = await executeOperatorAction(
    { action: 'dispatch_issue', swarmId: coordId, issue: 999 },
    { snap, sendToConversation: send }
  );
  assert.equal(badSingle.ok, false, 'AC15: dispatch for unknown #999 must refuse');
  assert.equal(sent.length, 1, 'AC15: no extra message sent');
  assert.deepEqual(hashTree(projectA), hashesA, 'AC15: projectA unchanged on refused single dispatch');

  const okBundle = await executeOperatorAction(
    { action: 'dispatch_bundle', swarmId: coordId, issues: [310, 311] },
    { snap, sendToConversation: send }
  );
  assert.equal(okBundle.ok, true, 'AC15: dispatch_bundle for backlog [310, 311] must succeed');
  assert.equal(sent.length, 2, 'AC15: bundle message sent');
  assert.equal(sent[1][0], coordId, 'AC15: bundle delivered to coordinator');

  const badBundle = await executeOperatorAction(
    { action: 'dispatch_bundle', swarmId: coordId, issues: [310, 999] },
    { snap, sendToConversation: send }
  );
  assert.equal(badBundle.ok, false, 'AC15: dispatch_bundle with missing #999 must refuse');
  assert.equal(sent.length, 2, 'AC15: no extra message sent');
  assert.deepEqual(hashTree(projectA), hashesA, 'AC15: projectA unchanged on refused bundle dispatch');
});

test('#6 AC18: stale paused entries are never dropped by saves, returned in state, escaped, and clearable on the page', async (t) => {
  const { projectB, appData } = makeEnv(t, 'stale');
  const outsider = makeId('e1', 9);
  const opts = { appDataDirs: [appData], convLookup: await primedLookup({}), noRefresh: true };

  const statePath = path.join(projectB, '.agents', 'coordinator', 'runtime', 'operator_state.json');
  const initialJson = JSON.stringify({
    pausedIssues: {
      602: true,
      '<script>bad</script>': { reason: '<img src=x onerror=alert(1)>' },
    },
    dismissedEscalations: {},
    promotedPitfalls: {},
    scorecardActions: {},
  });
  fs.writeFileSync(statePath, initialJson);
  const initialBytes = fs.readFileSync(statePath);

  const snap = buildFullState({ currentConvId: outsider, explicitRepoDir: projectB }, null, opts);
  assert.equal(snap.swarm, null, 'AC18: no swarm');
  assert.equal(snap.projectUnknown, false, 'AC18: known project');
  assert.equal(
    Buffer.compare(fs.readFileSync(statePath), initialBytes),
    0,
    'AC18: buildFullState must leave operator_state.json byte-identical'
  );
  assert.ok(Array.isArray(snap.stalePausedIssues), 'AC18: stalePausedIssues must be an array');
  assert.ok(
    snap.stalePausedIssues.some((e) => String(e.key || e.issue) === '602'),
    'AC18: stalePausedIssues must include #602'
  );
  assert.ok(
    snap.stalePausedIssues.some((e) => String(e.key || '') === '<script>bad</script>'),
    'AC18: stalePausedIssues must include crafted key'
  );

  // Saving via executeOperatorAction (dismiss_escalation) and saveOperatorState must preserve both stale entries.
  const saveAct = await executeOperatorAction(
    { action: 'dismiss_escalation', key: 'banner-1', conversationId: outsider, workspaceUri: `file://${projectB}` },
    { ...opts, sendToConversation: async () => true }
  );
  assert.equal(saveAct.ok, true, 'AC18: dismiss_escalation save must succeed');
  const afterAction = JSON.parse(fs.readFileSync(statePath, 'utf-8'));
  assert.equal(afterAction.pausedIssues['602'], true, 'AC18: #602 preserved after executeOperatorAction save');
  assert.deepEqual(
    afterAction.pausedIssues['<script>bad</script>'],
    { reason: '<img src=x onerror=alert(1)>' },
    'AC18: crafted entry preserved after executeOperatorAction save'
  );

  assert.equal(saveOperatorState(projectB, loadOperatorState(projectB)), true);
  const afterRoundTrip = JSON.parse(fs.readFileSync(statePath, 'utf-8'));
  assert.equal(afterRoundTrip.pausedIssues['602'], true, 'AC18: #602 preserved after saveOperatorState');
  assert.deepEqual(
    afterRoundTrip.pausedIssues['<script>bad</script>'],
    { reason: '<img src=x onerror=alert(1)>' },
    'AC18: crafted entry preserved after saveOperatorState'
  );

  // Page side: renderKanban renders the stale entries escaped and clears via resume_ticket.
  const appSrc = fs.readFileSync(APP_JS_PATH, 'utf-8');
  const decodeAttr = (v) =>
    v
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&amp;/g, '&');
  const rootEl = {
    innerHTML: '',
    listeners: new Map(),
    querySelector() {
      return null;
    },
    querySelectorAll(sel) {
      if (sel !== '[data-clear-stale-pause]') return [];
      const matches = [...this.innerHTML.matchAll(/data-clear-stale-pause="([^"]*)"/g)];
      return matches.map((m) => ({
        getAttribute: (attr) => (attr === 'data-clear-stale-pause' ? decodeAttr(m[1]) : null),
        addEventListener: (_ev, fn) => this.listeners.set(decodeAttr(m[1]), fn),
      }));
    },
  };
  const posted = [];
  const ctx = vm.createContext({
    document: { getElementById: (id) => (id === 'kanban-root' ? rootEl : null) },
    ui: { activeView: 'pipeline', lastData: snap, demoMode: false, hideEmptyGates: false, showAllMerged: false },
    syncTooltipAtPointer: () => {},
    getGatesForRepo: () => [],
    renderTicketCard: () => '',
    postOperatorAction: (payload) => posted.push(payload),
  });
  const helperSrc = appSrc.includes('function renderStalePausedHtml(')
    ? `${extractAppFn(appSrc, 'renderStalePausedHtml')}\n`
    : '';
  vm.runInContext(
    `${extractAppFn(appSrc, 'esc')}\n${extractAppFn(appSrc, 'tipAttr')}\n${helperSrc}${extractAppFn(
      appSrc,
      'renderKanban'
    )}\nthis.renderKanban = renderKanban;`,
    ctx
  );
  ctx.renderKanban();

  assert.match(rootEl.innerHTML, /#602/, 'AC18: page shows stale #602');
  assert.match(rootEl.innerHTML, /stale/i, 'AC18: page labels paused entry as stale');
  assert.doesNotMatch(rootEl.innerHTML, /<script>bad<\/script>/i, 'AC18: key HTML must be escaped');
  assert.doesNotMatch(rootEl.innerHTML, /<img\s+src=x/i, 'AC18: reason HTML must be escaped');
  assert.match(rootEl.innerHTML, /&lt;script&gt;bad&lt;\/script&gt;/, 'AC18: escaped key rendered');
  assert.match(rootEl.innerHTML, /&lt;img src=x onerror=alert\(1\)&gt;/, 'AC18: escaped reason rendered');
  const clearFn = rootEl.listeners.get('602');
  assert.equal(typeof clearFn, 'function', 'AC18: expected Clear button listener for stale #602');
  clearFn({ stopPropagation() {} });
  assert.equal(posted.length, 1, 'AC18: Clear button posts one action');
  assert.equal(posted[0].action, 'resume_ticket', 'AC18: Clear button posts resume_ticket');
  assert.equal(Number(posted[0].issue), 602, 'AC18: Clear button targets #602');
});

test('local-board mode is not "no swarm": pause on an active card works via route without snap override', async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coord-local-mode-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const projectLocal = initProject(path.join(tmp, 'local-proj'), 'acme-org/local-proj');
  const runtimeDir = path.join(projectLocal, '.agents', 'coordinator', 'runtime');
  fs.writeFileSync(
    path.join(runtimeDir, 'transitions.jsonl'),
    `${JSON.stringify({ seq: 1, ts: '2026-11-10T00:00:00Z', issue: 77, event: 'PLAN_APPROVED', agent: 'coordinator' })}\n`
  );
  fs.writeFileSync(
    path.join(runtimeDir, 'board.jsonl'),
    `${JSON.stringify({ seq: 1, time: '2026-11-10 00:00:00 UTC', agent: 'coordinator', issue: 77, text: '[#77] @dev-77 PLAN_APPROVED' })}\n`
  );

  const opts = { appDataDirs: [path.join(tmp, 'empty-appdata')], convLookup: await primedLookup({}), noRefresh: true };
  const snap = buildFullState({ explicitRepoDir: projectLocal }, null, opts);
  assert.equal(snap.swarm?.mode, 'local-board', 'local-board: expected local-board mode');
  assert.deepEqual(snap.tickets.map((x) => x.issue), [77], 'local-board: expected card #77');

  const res = await executeOperatorAction(
    { action: 'pause_ticket', issue: 77, swarmId: snap.swarm.id, workspaceUri: `file://${projectLocal}` },
    { ...opts, sendToConversation: async () => true }
  );
  assert.equal(res.ok, true, 'local-board: pause_ticket on active #77 must succeed');
  assert.match(res.message, /Paused #77 and notified Coordinator\./, 'local-board: expected pause message');
  assert.equal(loadOperatorState(projectLocal).pausedIssues['77'], true, 'local-board: #77 saved paused');
  const boardText = fs.readFileSync(path.join(runtimeDir, 'board.jsonl'), 'utf-8');
  assert.match(
    boardText,
    /Hold\/pause any further gate dispatches or transitions on #77/,
    'local-board: pause directive appended to local board.jsonl'
  );
});

test('B1: replying to an escalation banner whose parsed number has no card delivers the reply and dismisses the banner', async (t) => {
  const { projectA, appData } = makeEnv(t, 'b1-esc');
  const coordId = makeId('b1', 1);
  const workerId = makeId('b1', 2);

  createSwarmDir(appData, coordId, {
    workers: { 'dev-7': { conversation_id: workerId, role: 'dev', killed: false, wake_mode: 'working' } },
    msgs: [
      { text: `[#7] @dev-7 Work in ${projectA}` },
      { text: '[#7] @dev-7 PLAN_APPROVED' },
      { text: '@operator [NEEDS_DECISION] PR #25 has a merge conflict with main. Rebase now, or wait?' },
    ],
  });

  const opts = { appDataDirs: [appData], convLookup: await primedLookup({}), noRefresh: true };
  const snap = buildFullState({ currentConvId: coordId, explicitRepoDir: projectA }, null, opts);
  assert.deepEqual(snap.tickets.map((x) => x.issue), [7]);
  assert.ok(snap.escalation?.key, 'B1: expected escalation banner');
  assert.equal(snap.escalation.issue, 25, 'B1: escalation parsed PR #25 as issue');

  const sent = [];
  const reply = await executeOperatorAction(
    {
      action: 'directive',
      issue: 25,
      text: 'Rebase now.',
      escalationKey: snap.escalation.key,
      conversationId: coordId,
      workspaceUri: `file://${projectA}`,
    },
    { ...opts, sendToConversation: (id, msg) => sent.push([id, msg]) }
  );
  assert.equal(reply.ok, true, 'B1: escalation reply must succeed even when #25 has no card');
  assert.equal(sent.length, 1, 'B1: escalation reply must be delivered');
  assert.equal(sent[0][0], coordId, 'B1: delivered to coordinator');
  assert.equal(sent[0][1], '[Operator UI] Rebase now.', 'B1: drops non-card #25 prefix');
  assert.equal(
    loadOperatorState(projectA).dismissedEscalations[snap.escalation.key],
    true,
    'B1: banner dismissed after reply'
  );
});
