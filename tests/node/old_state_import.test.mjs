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

// Operator state from before 0.5.0 was one file for every project on the machine. Only
// what can be tied to a project is carried over into it, once, and a plain read never
// creates a state file.

import { TEST_DATA_DIR, TEST_HOME } from './_isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const MAIN = path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs');

const SWARM_A = 'aaaaaaaa-1111-4111-8111-111111111111';
const SWARM_B = 'bbbbbbbb-2222-4222-8222-222222222222';
const SWARM_GONE = 'cccccccc-3333-4333-8333-333333333333';
const OLD_FILE = path.join(TEST_DATA_DIR, 'operator_state.json');
const MARKER = path.join(TEST_DATA_DIR, 'operator_state_carried_over.json');

const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coord-old-state-')));
process.on('exit', () => fs.rmSync(work, { recursive: true, force: true }));

function makeProject(name) {
  const repoDir = path.join(work, name);
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, '.agents', 'coordinator', 'runtime'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, '.git', 'config'), `[remote "origin"]\n\turl = https://code.example.test/acme-org/${name}.git\n`);
  fs.writeFileSync(path.join(repoDir, '.agents', 'coordinator', 'coordinator.json'), '{}');
  return repoDir;
}

// A swarm the host folder knows, whose messages name its project folder in full.
function makeSwarm(id, repoDir) {
  const sdir = path.join(TEST_HOME, '.gemini', 'host-app', 'brain', id, '.system_generated', 'swarm');
  fs.mkdirSync(sdir, { recursive: true });
  fs.writeFileSync(
    path.join(sdir, 'members.json'),
    JSON.stringify({ title: 'Wave', members: { coordinator: { conversation_id: id, role: 'coordinator', killed: false } } })
  );
  fs.writeFileSync(
    path.join(sdir, 'board.jsonl'),
    `${JSON.stringify({ seq: 1, ts: new Date().toISOString(), agent: 'coordinator', kind: 'brief', text: `[#7] @dev-7 WORKSPACE_PATH: ${repoDir}` })}\n`
  );
}

const orders = makeProject('orders-api');
const billing = makeProject('billing-web');
const empty = makeProject('docs-site');
makeSwarm(SWARM_A, orders);
makeSwarm(SWARM_B, billing);

const ORDERS_BANNERS = {
  [`${SWARM_A}:loopcap:7:1:0:1`]: true,
  [`${SWARM_A}:err:dev-7:12`]: true,
  'local-orders-api:loopcap:9:0:0:2': true,
};
const BILLING_BANNERS = {
  [`${SWARM_B}:planner:44`]: true,
  'local-billing-web:board:3': true,
};
const NOBODYS_BANNERS = {
  [`${SWARM_GONE}:err:adv-rev-3:5`]: true,
  'no-owner-in-this-key': true,
};
const OLD = {
  pausedIssues: { 7: true, 12: true },
  dismissedEscalations: { ...ORDERS_BANNERS, ...BILLING_BANNERS, ...NOBODYS_BANNERS },
  promotedPitfalls: { 'latency:idle_handoff': true, 'area:checkout::CODE_BUG': true, 'brief:blind_spot:docs/**,*.md': true },
  scorecardActions: {
    'distill_ci_failure::73:3333333:secret-hygiene': { id: 'distill_ci_failure::73:3333333:secret-hygiene', action: 'distill_ci_failure', key: '73:3333333:secret-hygiene' },
  },
};
fs.writeFileSync(OLD_FILE, JSON.stringify(OLD));
const OLD_BYTES = fs.readFileSync(OLD_FILE);

const board = await import(MAIN);
const stateFile = (repoDir) => path.join(repoDir, '.agents', 'coordinator', 'runtime', 'operator_state.json');
const runtimeFiles = (repoDir) => fs.readdirSync(path.join(repoDir, '.agents', 'coordinator', 'runtime')).sort();
const none = { pausedIssues: {}, dismissedEscalations: {}, promotedPitfalls: {}, scorecardActions: {} };

// What a board started afresh reads for a project: a new process with the same folders.
function readInNewProcess(repoDir) {
  const code = `import(${JSON.stringify(MAIN)}).then((b) => { const s = b.loadOperatorState(${JSON.stringify(repoDir)}); console.log(JSON.stringify({ state: s, notes: b.getDataWarnings(${JSON.stringify(repoDir)}) })); });`;
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf-8', env: process.env });
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout.trim().split('\n').pop());
}

test('the split keeps what names this project and leaves the rest out', () => {
  const split = board.splitOldOperatorState(OLD, { swarmIds: new Set([SWARM_A]), localId: 'local-orders-api' });
  assert.deepEqual(split.carried, { ...none, dismissedEscalations: ORDERS_BANNERS });
  assert.deepEqual(split.leftOut.dismissedEscalations.sort(), Object.keys({ ...BILLING_BANNERS, ...NOBODYS_BANNERS }).sort());
  assert.deepEqual(split.leftOut.promotedPitfalls.sort(), Object.keys(OLD.promotedPitfalls).sort());
  assert.deepEqual(split.leftOut.scorecardActions, Object.keys(OLD.scorecardActions));
  assert.deepEqual(split.leftOut.pausedIssues, ['7', '12']);
  // With nothing to tie a key to, nothing is carried.
  const bare = board.splitOldOperatorState(OLD, {});
  assert.deepEqual(bare.carried, none);
  // A key that only starts like this project's name is another project's.
  const near = board.splitOldOperatorState(
    { dismissedEscalations: { 'local-orders-api-v2:board:1': true, [`${SWARM_A}0:err:x:1`]: true } },
    { swarmIds: new Set([SWARM_A]), localId: 'local-orders-api' }
  );
  assert.deepEqual(near.carried.dismissedEscalations, {});
  // A key is a swarm, a colon and the rest. A bare name with no colon is no banner key.
  const bare2 = board.splitOldOperatorState(
    { dismissedEscalations: { 'local-orders-api': true, [SWARM_A]: true } },
    { swarmIds: new Set([SWARM_A]), localId: 'local-orders-api' }
  );
  assert.deepEqual(bare2.carried.dismissedEscalations, {});
  // No Scorecard mark is carried over, whatever its key looks like. A part of a key such
  // as `services/billing` is a path inside a project, and can equal another project's name.
  const marks = board.splitOldOperatorState(
    { promotedPitfalls: { 'latency:scoped_gate:services/billing': true, 'acme-org/orders-api:area:checkout::CODE_BUG': true }, scorecardActions: { 'acme-org/orders-api:escape:9': {} } },
    { swarmIds: new Set([SWARM_A]), localId: 'local-orders-api' }
  );
  assert.deepEqual(marks.carried.promotedPitfalls, {});
  assert.deepEqual(marks.carried.scorecardActions, {});
  assert.equal(marks.leftOut.promotedPitfalls.length, 2);
});

test('each project gets only its own banners from the old shared file, and no Scorecard marks', () => {
  const a = board.loadOperatorState(orders);
  const b = board.loadOperatorState(billing);
  assert.deepEqual(a, { ...none, dismissedEscalations: ORDERS_BANNERS });
  assert.deepEqual(b, { ...none, dismissedEscalations: BILLING_BANNERS });
  assert.deepEqual(JSON.parse(fs.readFileSync(stateFile(orders), 'utf-8')), { ...none, dismissedEscalations: ORDERS_BANNERS });
  assert.deepEqual(JSON.parse(fs.readFileSync(stateFile(billing), 'utf-8')), { ...none, dismissedEscalations: BILLING_BANNERS });
  assert.notEqual(fs.readFileSync(stateFile(orders), 'utf-8'), fs.readFileSync(stateFile(billing), 'utf-8'));
  assert.ok(fs.readFileSync(OLD_FILE).equals(OLD_BYTES), 'the old file is left alone');

  // What was left out is said once, for each project, as an info note.
  for (const [repoDir, carried, leftBanners] of [[orders, 3, 4], [billing, 2, 5]]) {
    const notes = board.getDataWarnings(repoDir);
    assert.deepEqual(notes.map((n) => [n.kind, n.level]).sort(), [['old_state_not_carried', 'info'], ['paused_not_carried', 'info']]);
    const note = notes.find((n) => n.kind === 'old_state_not_carried');
    // The line is short; the counts are in the details.
    assert.doesNotMatch(note.message, /\d/);
    assert.match(note.details, new RegExp(`${carried} dismissed banners? (was|were) carried over`));
    assert.match(note.details, new RegExp(`${leftBanners} dismissed banners`));
    assert.match(note.details, /4 Scorecard marks/);
    assert.match(notes.find((n) => n.kind === 'paused_not_carried').message, /#7, #12/);
  }
  // That it was done is on record beside the old file, for each project.
  const done = JSON.parse(fs.readFileSync(MARKER, 'utf-8')).projects;
  assert.deepEqual(Object.keys(done).sort(), [billing, orders].sort());
});

test('a project with nothing of its own in the old file gets no state file from a read', () => {
  const before = runtimeFiles(empty);
  assert.deepEqual(board.loadOperatorState(empty), none);
  assert.deepEqual(board.loadOperatorState(empty), none);
  assert.equal(fs.existsSync(stateFile(empty)), false);
  assert.deepEqual(runtimeFiles(empty), before, 'the read made no file in the project');
  // It never had a swarm, so the banners and marks of other projects are not its concern:
  // no notice about them. The paused tickets are still reported.
  assert.deepEqual(board.getDataWarnings(empty).map((n) => n.kind), ['paused_not_carried']);
  // A board started afresh reads the same and stays quiet: the note was given once.
  const fresh = readInNewProcess(empty);
  assert.deepEqual(fresh.state, none);
  assert.deepEqual(fresh.notes, []);
  assert.equal(fs.existsSync(stateFile(empty)), false);
  // The file appears when the project has something of its own to save.
  const st = board.loadOperatorState(empty);
  st.pausedIssues['3'] = true;
  assert.equal(board.saveOperatorState(empty, st), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(stateFile(empty), 'utf-8')), { ...none, pausedIssues: { 3: true } });
});

test('deleting a project state file does not bring the old data back', () => {
  assert.deepEqual(board.loadOperatorState(orders).dismissedEscalations, ORDERS_BANNERS);
  fs.rmSync(stateFile(orders));
  // In the running board, and in one started afresh.
  assert.deepEqual(board.loadOperatorState(orders), none);
  const fresh = readInNewProcess(orders);
  assert.deepEqual(fresh.state, none);
  assert.deepEqual(fresh.notes, []);
  assert.equal(fs.existsSync(stateFile(orders)), false, 'and the read wrote no file');
  assert.ok(fs.readFileSync(OLD_FILE).equals(OLD_BYTES));
});

test('with the record of the carry-over gone, a project still gets only its own banners', () => {
  board.loadOperatorState(billing);
  fs.rmSync(MARKER, { force: true });
  fs.rmSync(stateFile(billing), { force: true });
  const fresh = readInNewProcess(billing);
  assert.deepEqual(fresh.state, { ...none, dismissedEscalations: BILLING_BANNERS });
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(MARKER, 'utf-8')).projects), [billing]);
});

// ---------------------------------------------------------------------------
// The tests below each write their own old shared file.
// ---------------------------------------------------------------------------

function startOver(oldState) {
  fs.rmSync(MARKER, { force: true });
  fs.writeFileSync(OLD_FILE, JSON.stringify(oldState));
}
const record = () => (fs.existsSync(MARKER) ? JSON.parse(fs.readFileSync(MARKER, 'utf-8')).projects : {});
function makePlain(name) {
  const repoDir = path.join(work, name);
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, '.git', 'config'), `[remote "origin"]\n\turl = https://code.example.test/acme-org/${name}.git\n`);
  return repoDir;
}
const setUp = (repoDir) => fs.mkdirSync(path.join(repoDir, '.agents', 'coordinator', 'runtime'), { recursive: true });

test('a project read before it was set up is treated like any other once it is set up', () => {
  startOver({ dismissedEscalations: { 'local-late-setup:board:1': true, 'local-late-held:board:9': true, 'local-elsewhere:board:2': true } });
  const late = makePlain('late-setup');
  const lateEmpty = makePlain('late-empty');
  const lateHeld = makePlain('late-held');
  // Read while not set up: nothing is carried, and nothing is written anywhere.
  for (const dir of [late, lateEmpty]) assert.deepEqual(board.loadOperatorState(dir), none);
  const held = board.loadOperatorState(lateHeld);
  held.pausedIssues['5'] = true;
  board.saveOperatorState(lateHeld, held);
  assert.deepEqual(record(), {});
  for (const dir of [late, lateEmpty, lateHeld]) setUp(dir);

  // Its own banner is carried over, as for a project that was set up all along.
  assert.deepEqual(board.loadOperatorState(late), { ...none, dismissedEscalations: { 'local-late-setup:board:1': true } });
  assert.deepEqual(JSON.parse(fs.readFileSync(stateFile(late), 'utf-8')).dismissedEscalations, { 'local-late-setup:board:1': true });
  // With nothing of its own, and nothing changed while it was not set up, no file is made.
  assert.deepEqual(board.loadOperatorState(lateEmpty), none);
  assert.equal(fs.existsSync(stateFile(lateEmpty)), false, 'a plain read made no state file');
  // A change made while it was not set up is kept, together with its own old banner.
  assert.deepEqual(board.loadOperatorState(lateHeld), {
    ...none,
    pausedIssues: { 5: true },
    dismissedEscalations: { 'local-late-held:board:9': true },
  });
  assert.deepEqual(JSON.parse(fs.readFileSync(stateFile(lateHeld), 'utf-8')).pausedIssues, { 5: true });
  assert.deepEqual(Object.keys(record()).sort(), [late, lateEmpty, lateHeld].sort());
});

test('the command-line Scorecard does not use up the one-time carry-over or its note', () => {
  startOver({ pausedIssues: { 8: true }, dismissedEscalations: { 'local-cli-first:board:1': true, 'local-elsewhere:board:2': true } });
  const repoDir = makeProject('cli-first');
  const res = spawnSync(process.execPath, [MAIN, '--scorecard', '--repo-dir', repoDir], { encoding: 'utf-8', env: process.env });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(JSON.parse(res.stdout).ok, true);
  assert.equal(fs.existsSync(stateFile(repoDir)), false, 'the command wrote no state file');
  assert.deepEqual(record(), {}, 'and did not record the carry-over as done');
  // The board does it afterwards, and gives the notes.
  assert.deepEqual(board.loadOperatorState(repoDir).dismissedEscalations, { 'local-cli-first:board:1': true });
  assert.deepEqual(board.getDataWarnings(repoDir).map((n) => n.kind).sort(), ['old_state_not_carried', 'paused_not_carried']);
  assert.deepEqual(Object.keys(record()), [repoDir]);
});

test('the carry-over waits while a live swarm named in the old file has no known project yet', () => {
  const SWARM_COLD = 'dddddddd-4444-4444-8444-444444444444';
  const repoDir = makeProject('cold-proj');
  // A live swarm whose messages name no folder yet.
  const sdir = path.join(TEST_HOME, '.gemini', 'host-app', 'brain', SWARM_COLD, '.system_generated', 'swarm');
  fs.mkdirSync(sdir, { recursive: true });
  fs.writeFileSync(
    path.join(sdir, 'members.json'),
    JSON.stringify({ title: 'Cold', members: { coordinator: { conversation_id: SWARM_COLD, role: 'coordinator', killed: false }, 'dev-3': { conversation_id: 'dddddddd-4444-4444-8444-444444444445', role: 'dev', killed: false, wake_mode: 'working' } } })
  );
  const msg = (seq, text) => `${JSON.stringify({ seq, ts: new Date().toISOString(), agent: seq === 1 ? 'coordinator' : 'dev-3', kind: seq === 1 ? 'brief' : undefined, text })}\n`;
  fs.writeFileSync(path.join(sdir, 'board.jsonl'), msg(1, '[#3] @dev-3 PLAN_APPROVED'));
  board.invalidateStateSnapshotCache();
  startOver({ dismissedEscalations: { [`${SWARM_COLD}:err:dev-3:4`]: true, 'local-cold-proj:board:1': true, 'local-elsewhere:board:2': true } });

  // The swarm's banner may be this project's. Nothing is decided, saved or said yet; the
  // banner that is plainly this project's already applies.
  assert.deepEqual(board.loadOperatorState(repoDir).dismissedEscalations, { 'local-cold-proj:board:1': true });
  assert.equal(fs.existsSync(stateFile(repoDir)), false);
  assert.deepEqual(record(), {});
  assert.deepEqual(board.getDataWarnings(repoDir), []);

  // A message now names the swarm's project. The carry-over is done in full.
  fs.appendFileSync(path.join(sdir, 'board.jsonl'), msg(2, `[#3] working in WORKSPACE_PATH: ${repoDir}`));
  board.invalidateStateSnapshotCache();
  assert.deepEqual(board.loadOperatorState(repoDir).dismissedEscalations, {
    [`${SWARM_COLD}:err:dev-3:4`]: true,
    'local-cold-proj:board:1': true,
  });
  assert.equal(fs.existsSync(stateFile(repoDir)), true);
  assert.deepEqual(Object.keys(record()), [repoDir]);
  assert.match(board.getDataWarnings(repoDir).find((n) => n.kind === 'old_state_not_carried').details, /1 dismissed banner and/);
});

test('a project reached through a link is the same project as its real folder', () => {
  startOver({ dismissedEscalations: { 'local-linked-real:board:1': true, 'local-current:board:2': true } });
  const real = makeProject('linked-real');
  const link = path.join(work, 'current');
  fs.symlinkSync(real, link);
  // The local board is named after the real folder, so that banner is this project's.
  assert.deepEqual(board.loadOperatorState(link).dismissedEscalations, { 'local-linked-real:board:1': true });
  assert.deepEqual(Object.keys(record()), [real]);
  // Deleting the file and reading through the real path brings nothing back.
  fs.rmSync(stateFile(real));
  assert.deepEqual(board.loadOperatorState(real), none);
  assert.deepEqual(readInNewProcess(link).state, none);
});

test('a project that already has a state file is left as it is and recorded as done', () => {
  startOver({ dismissedEscalations: { 'local-had-copy:board:1': true, 'local-elsewhere:board:2': true }, promotedPitfalls: { 'latency:idle_handoff': true } });
  const repoDir = makeProject('had-copy');
  // What 0.5.0 to 0.5.3 left there: the whole old file.
  const fullCopy = `${JSON.stringify({ pausedIssues: {}, dismissedEscalations: { 'local-had-copy:board:1': true, 'local-elsewhere:board:2': true }, promotedPitfalls: { 'latency:idle_handoff': true }, scorecardActions: {} }, null, 2)}\n`;
  fs.writeFileSync(stateFile(repoDir), fullCopy);
  assert.equal(Object.keys(board.loadOperatorState(repoDir).dismissedEscalations).length, 2);
  assert.equal(fs.readFileSync(stateFile(repoDir), 'utf-8'), fullCopy, 'the file is not changed by this release');
  assert.deepEqual(Object.keys(record()), [repoDir]);
  // If the owner deletes it later, the old data does not come back.
  fs.rmSync(stateFile(repoDir));
  assert.deepEqual(board.loadOperatorState(repoDir), none);
  assert.deepEqual(readInNewProcess(repoDir).state, none);
  assert.equal(fs.existsSync(stateFile(repoDir)), false);
});
