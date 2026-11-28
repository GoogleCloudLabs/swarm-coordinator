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

// Acceptance tests for #38: quiet "not set up" notice scoped to the page's own project,
// host app data folders excluded unless init has set them up, and deleted paths never
// walked up to parent folders.

import { TEST_HOME } from './_isolate.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BOARD_DIR = path.join(REPO_ROOT, 'sidecars', 'board');
const MAIN_MJS = path.join(BOARD_DIR, 'main.mjs');
const APP_JS = fs.readFileSync(path.join(BOARD_DIR, 'app.js'), 'utf-8');

const board = await import(MAIN_MJS);
const {
  buildFullState,
  closeDataNotice,
  createConversationLookup,
  getDataWarnings,
  getLedgerStore,
  listSwarms,
  parseConversationProject,
  resolveWorkspaceRepoDir,
  runScorecardCli,
} = board;

const COORD_1 = '11111111-1111-4111-8111-111111111111';
const COORD_2 = '22222222-2222-4222-8222-222222222222';
const OUTSIDER = '99999999-9999-4999-8999-999999999999';

function git(cwd, ...args) {
  execFileSync(
    'git',
    ['-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=t@example.test', ...args],
    { stdio: 'pipe' }
  );
}

function makeGitProject(dir, slug, { setUp = false, withCommit = false } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['remote', 'add', 'origin', `https://code.example.test/${slug}.git`], {
    cwd: dir,
  });
  if (withCommit) {
    fs.writeFileSync(path.join(dir, 'README.md'), `# ${slug}\n`);
    git(dir, 'add', 'README.md');
    git(dir, 'commit', '-q', '-m', 'init');
  }
  if (setUp) {
    fs.mkdirSync(path.join(dir, '.agents', 'coordinator', 'runtime'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.agents', 'coordinator', 'coordinator.json'), '{}\n');
  }
  return fs.realpathSync(dir);
}

function writeSwarm(appData, id, msgs, { workers = {} } = {}) {
  const sdir = path.join(appData, 'brain', id, '.system_generated', 'swarm');
  fs.mkdirSync(sdir, { recursive: true });
  const members = {
    coordinator: { conversation_id: id, role: 'coordinator', killed: false, wake_mode: 'working' },
    ...workers,
  };
  fs.writeFileSync(
    path.join(sdir, 'members.json'),
    JSON.stringify({ title: `Wave ${id.slice(0, 4)}`, members })
  );
  const now = new Date().toISOString();
  const lines = msgs.map((m, i) =>
    JSON.stringify({ seq: i + 1, ts: now, agent: 'coordinator', ...m })
  );
  fs.writeFileSync(path.join(sdir, 'board.jsonl'), lines.length ? `${lines.join('\n')}\n` : '');
  return sdir;
}

function writeTranscript(appData, convId, paths) {
  const logs = path.join(appData, 'brain', convId, '.system_generated', 'logs');
  fs.mkdirSync(logs, { recursive: true });
  const steps = paths.map((p, idx) => ({
    type: 'PLANNER_RESPONSE',
    step_index: idx,
    tool_calls: [{ name: 'read_file', args: { Path: p } }],
  }));
  fs.writeFileSync(
    path.join(logs, 'transcript.jsonl'),
    steps.map((s) => JSON.stringify(s)).join('\n') + '\n'
  );
}

async function emptyLookup() {
  const lookup = createConversationLookup({
    fetchMetadata: async () => {
      throw new Error('not found');
    },
  });
  return lookup;
}

function renderPage(dataWarnings, { demo = false, closed = [] } = {}) {
  const fn = /function renderDataWarnings\(data\)\s*\{[\s\S]*?\n\}/.exec(APP_JS);
  const escFn = /function esc\(s\)\s*\{[\s\S]*?\n\}/.exec(APP_JS);
  assert.ok(fn && escFn, 'renderDataWarnings and esc are in app.js');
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
  const ui = { closedNoticeIds: new Set(closed), noticesShown: '' };
  new Function('document', 'ui', 'closeDataNotice', `${escFn[0]}; ${fn[0]}; return renderDataWarnings;`)(
    { getElementById: (id) => boxes[id] || null },
    ui,
    () => {}
  )({ demo, dataWarnings });
  return { problems: boxes['data-warnings-banner'], notices: boxes['data-notices-banner'] };
}

test('AC1, AC2, AC10: un-set-up project shows one closable neutral notice, no red box, escapes HTML, and returns after restart', async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coord-38-notice-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const plain = makeGitProject(path.join(tmp, 'work', 'plain-orders'), 'acme-org/plain-orders', {
    setUp: false,
  });
  const appData = path.join(tmp, 'appdata');
  writeSwarm(appData, COORD_1, [{ text: `[#7] @dev-7 WORKSPACE_PATH: ${plain}` }]);
  const opts = { appDataDirs: [appData], convLookup: await emptyLookup(), noRefresh: true };

  // Page opened in an un-set-up project (both with a swarm and without a swarm).
  const snapWithSwarm = buildFullState({ currentConvId: OUTSIDER, explicitRepoDir: plain }, null, opts);
  assert.equal(snapWithSwarm.activeRepoRoot, plain);
  const notes = snapWithSwarm.dataWarnings;
  assert.equal(notes.length, 1, JSON.stringify(notes));
  const [note] = notes;
  assert.equal(note.kind, 'not_set_up');
  assert.equal(note.level, 'info');
  assert.equal(note.closable, true);
  assert.match(note.id, /^[0-9a-f]{16}$/);
  assert.equal(note.message.includes('\n'), false);
  assert.ok(note.message.length < 140, note.message);
  assert.match(note.message, /not set up/i);
  assert.match(note.message, /coord_cli\.py init/);
  assert.doesNotMatch(note.message, /could not be used|missing/i);

  // Page rendering: neutral notice box with close control, red box hidden, no "Data problem".
  const page = renderPage(notes);
  assert.equal(page.problems.classes.has('hidden'), true);
  assert.doesNotMatch(page.problems.innerHTML, /Data problem/);
  assert.equal(page.notices.classes.has('hidden'), false);
  assert.match(page.notices.innerHTML, /<span class="pill">Notice<\/span>/);
  assert.match(page.notices.innerHTML, new RegExp(`data-close-notice="${note.id}"`));
  assert.match(page.notices.innerHTML, /aria-label="Close this notice"/);

  // Closing removes it in memory for this process and writes nothing to the project.
  assert.deepEqual(closeDataNotice(note.id), { ok: true });
  const afterClose = buildFullState({ currentConvId: OUTSIDER, explicitRepoDir: plain }, null, opts);
  assert.deepEqual(afterClose.dataWarnings, []);
  assert.equal(fs.existsSync(path.join(plain, '.agents')), false);

  // Also works when opened in an un-set-up project that has no swarm yet.
  const noSwarmPlain = makeGitProject(path.join(tmp, 'work', 'brand-new-plain'), 'acme-org/brand-new-plain', {
    setUp: false,
  });
  const noSwarmSnap = buildFullState(
    { currentConvId: OUTSIDER, explicitRepoDir: noSwarmPlain },
    null,
    opts
  );
  assert.equal(noSwarmSnap.dataWarnings.length, 1);
  assert.equal(noSwarmSnap.dataWarnings[0].kind, 'not_set_up');
  assert.equal(noSwarmSnap.dataWarnings[0].level, 'info');

  // After a board restart (fresh process), the notice comes back if still not set up.
  const script = `
    import { buildFullState, createConversationLookup } from ${JSON.stringify(MAIN_MJS)};
    const lookup = createConversationLookup({ fetchMetadata: async () => { throw new Error('none'); } });
    const snap = buildFullState(
      { currentConvId: ${JSON.stringify(OUTSIDER)}, explicitRepoDir: ${JSON.stringify(plain)} },
      null,
      { appDataDirs: [${JSON.stringify(appData)}], convLookup: lookup, noRefresh: true }
    );
    console.log(JSON.stringify(snap.dataWarnings.map((w) => [w.kind, w.level, w.closable])));
  `;
  const restarted = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf-8',
  });
  assert.equal(restarted.status, 0, restarted.stderr);
  assert.deepEqual(JSON.parse(restarted.stdout), [['not_set_up', 'info', true]]);

  // AC10: untrusted HTML in notice text/details is escaped on the page.
  const nasty = '<img src=x onerror=alert(1)>';
  const escPage = renderPage([
    { ...note, message: `Project ${nasty} is not set up.`, details: `Path ${nasty}` },
  ]);
  assert.doesNotMatch(escPage.notices.innerHTML, /<img/);
  assert.match(escPage.notices.innerHTML, /&lt;img src=x onerror=alert\(1\)&gt;/);
});

test('AC2, AC6: closing not_set_up never hides an unreadable file red box', (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coord-38-unreadable-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const plain = makeGitProject(path.join(tmp, 'plain'), 'acme-org/plain', { setUp: false });
  const badDir = path.join(tmp, 'bad-blind-spots');
  fs.mkdirSync(badDir); // directory where a file is expected -> unreadable

  const card = runScorecardCli({ repoDir: plain, blindSpotsFile: badDir });
  const kinds = Object.fromEntries(card.dataWarnings.map((w) => [w.kind, w]));
  assert.equal(kinds.not_set_up?.level, 'info');
  assert.equal(kinds.not_set_up?.closable, true);
  assert.equal(kinds.unreadable?.level, 'warning');
  assert.equal(kinds.unreadable?.closable, false);

  // Closing the notice hides only the notice; the red box problem stays.
  assert.deepEqual(closeDataNotice(kinds.not_set_up.id), { ok: true });
  assert.equal(closeDataNotice(kinds.unreadable.id).ok, false);
  const after = getDataWarnings(plain, null, { notSetUp: true });
  assert.deepEqual(after.map((w) => w.kind), ['unreadable']);
  const page = renderPage([kinds.not_set_up, kinds.unreadable], { closed: [kinds.not_set_up.id] });
  assert.equal(page.notices.classes.has('hidden'), true);
  assert.equal(page.problems.classes.has('hidden'), false);
  assert.match(page.problems.innerHTML, /pill-red">Data problem</);
  assert.match(page.problems.innerHTML, /bad-blind-spots/);
});

test('AC3: not_set_up shows only for the page own project, and shows on sidebar with no page project', async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coord-38-scope-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const setUpProject = makeGitProject(path.join(tmp, 'orders-api'), 'acme-org/orders-api', {
    setUp: true,
  });
  const unSetUpProject = makeGitProject(path.join(tmp, 'plain-lib'), 'acme-org/plain-lib', {
    setUp: false,
  });
  const appData = path.join(tmp, 'appdata');
  writeSwarm(appData, COORD_1, [
    { text: `[#12] @dev-12 WORKSPACE_PATH: ${unSetUpProject}` },
    { text: '[#12] @dev-12 PLAN_APPROVED' },
  ]);
  const opts = { appDataDirs: [appData], convLookup: await emptyLookup(), noRefresh: true };

  // Page opened in a set-up project while viewing the other un-set-up swarm: no not_set_up notice,
  // even across multiple refreshes after rows exist in memory for unSetUpProject.
  for (let i = 0; i < 2; i++) {
    const snap = buildFullState(
      { requestedSwarmId: COORD_1, currentConvId: OUTSIDER, explicitRepoDir: setUpProject },
      null,
      opts
    );
    assert.equal(snap.activeRepoRoot, unSetUpProject);
    assert.deepEqual(
      snap.dataWarnings.filter((w) => w.kind === 'not_set_up'),
      []
    );
  }

  // Sidebar / request with no page project viewing the un-set-up swarm: shows the info notice.
  const sidebarSnap = buildFullState({ requestedSwarmId: COORD_1 }, null, opts);
  assert.equal(sidebarSnap.activeRepoRoot, unSetUpProject);
  assert.deepEqual(
    sidebarSnap.dataWarnings.map((w) => [w.kind, w.level]),
    [['not_set_up', 'info']]
  );
});

test('AC4, AC5: host app data folders (via findAppDataDirs / appDataDirs) are ignored unless init sets them up', async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coord-38-appdata-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1) A host app data folder discovered via ~/.gemini/<host> (with brain/) AND a non-.gemini
  //    appDataDir passed in opts.
  const hostAppData = path.join(TEST_HOME, '.gemini', 'custom-host');
  const otherPluginRepo = makeGitProject(
    path.join(TEST_HOME, '.gemini', 'other-plugin', 'checkout'),
    'acme-org/other-plugin',
    { setUp: false, withCommit: true }
  );
  t.after(() => fs.rmSync(path.join(TEST_HOME, '.gemini'), { recursive: true, force: true }));

  const scratchRepo = makeGitProject(
    path.join(hostAppData, 'brain', COORD_1, 'scratch-repo'),
    'acme-org/scratch-repo',
    { setUp: false, withCommit: true }
  );
  const customAppData = path.join(tmp, 'custom-host-data');
  const customBrainRepo = makeGitProject(
    path.join(customAppData, 'brain', COORD_2, 'custom-scratch'),
    'acme-org/custom-scratch',
    { setUp: false, withCommit: true }
  );
  const realProject = makeGitProject(path.join(tmp, 'work', 'real-proj'), 'acme-org/real-proj', {
    setUp: true,
    withCommit: true,
  });

  // Swarm 1 names scratchRepo in a message, as a general path, and in transcript first,
  // and otherPluginRepo as a general path.
  writeSwarm(hostAppData, COORD_1, [
    { text: `[#5] @dev-5 WORKSPACE_PATH: ${scratchRepo}` },
    { text: `[#5] touched ${path.join(scratchRepo, 'README.md')} and ${path.join(otherPluginRepo, 'README.md')}` },
  ]);
  writeTranscript(hostAppData, COORD_1, [path.join(scratchRepo, 'README.md')]);

  // Swarm 2 lives in customAppData (not named .gemini/.antigravity) and names customBrainRepo.
  writeSwarm(customAppData, COORD_2, [{ text: `[#6] @dev-6 WORKSPACE_PATH: ${customBrainRepo}` }]);
  writeTranscript(customAppData, COORD_2, [path.join(customBrainRepo, 'README.md')]);

  const opts1 = { appDataDirs: [hostAppData], convLookup: await emptyLookup(), noRefresh: true };
  assert.equal(listSwarms('', '', opts1).find((s) => s.id === COORD_1)?.repoRoot, '');
  const snap1 = buildFullState({ requestedSwarmId: COORD_1 }, null, opts1);
  assert.equal(snap1.projectUnknown, true);
  assert.equal(snap1.activeRepoRoot, '');
  assert.deepEqual(snap1.tickets, []);
  assert.deepEqual(snap1.dataWarnings, []);
  assert.deepEqual(getDataWarnings(scratchRepo), []);
  assert.deepEqual(getLedgerStore(scratchRepo).getTicketRecords({ repoSlug: 'acme-org/scratch-repo' }), []);

  // General path only (without WORKSPACE_PATH) for scratchRepo or otherPluginRepo is also ignored.
  writeSwarm(hostAppData, COORD_1, [
    { text: `[#5] read ${path.join(scratchRepo, 'README.md')} and ${path.join(otherPluginRepo, 'README.md')}` },
  ]);
  assert.equal(listSwarms('', '', opts1).find((s) => s.id === COORD_1)?.repoRoot, '');

  // Custom non-.gemini appData dir is also excluded.
  const opts2 = { appDataDirs: [customAppData], convLookup: await emptyLookup(), noRefresh: true };
  const snap2 = buildFullState({ requestedSwarmId: COORD_2 }, null, opts2);
  assert.equal(snap2.projectUnknown, true);
  assert.equal(snap2.activeRepoRoot, '');
  assert.deepEqual(snap2.tickets, []);

  // Page workspaceUri and host conversation answer pointing to scratchRepo are also rejected.
  assert.equal(resolveWorkspaceRepoDir(`file://${scratchRepo}`), '');
  assert.equal(
    parseConversationProject({
      response: {
        conversationMetadata: {
          metadata: {
            workspaces: [{ workspaceFolderAbsoluteUri: `file://${scratchRepo}` }],
            workspaceUris: [`file://${scratchRepo}`],
          },
        },
      },
    }).known,
    false
  );

  // Transcript with scratchRepo FIRST and realProject SECOND skips scratchRepo and resolves realProject.
  writeSwarm(hostAppData, COORD_1, [{ text: '[#5] working on ticket #5' }]);
  writeTranscript(hostAppData, COORD_1, [
    path.join(scratchRepo, 'README.md'),
    path.join(realProject, 'README.md'),
  ]);
  assert.equal(listSwarms('', '', opts1).find((s) => s.id === COORD_1)?.repoRoot, realProject);

  // AC5: once init sets up scratchRepo (.agents/coordinator), it counts across all sources,
  // while otherPluginRepo (still not set up) remains ignored.
  fs.mkdirSync(path.join(scratchRepo, '.agents', 'coordinator', 'runtime'), { recursive: true });
  writeSwarm(hostAppData, COORD_1, [
    { text: `[#5] read ${path.join(scratchRepo, 'README.md')}` },
  ]);
  writeTranscript(hostAppData, COORD_1, [path.join(scratchRepo, 'README.md')]);
  assert.equal(resolveWorkspaceRepoDir(`file://${scratchRepo}`), scratchRepo);
  assert.equal(
    parseConversationProject({
      response: {
        conversationMetadata: {
          metadata: {
            workspaces: [{ workspaceFolderAbsoluteUri: `file://${scratchRepo}` }],
            workspaceUris: [`file://${scratchRepo}`],
          },
        },
      },
    }).folderRoot,
    scratchRepo
  );
  assert.equal(listSwarms('', '', opts1).find((s) => s.id === COORD_1)?.repoRoot, scratchRepo);
  const setUpSnap = buildFullState({ requestedSwarmId: COORD_1 }, null, opts1);
  assert.equal(setUpSnap.projectUnknown, false);
  assert.equal(setUpSnap.activeRepoRoot, scratchRepo);

  // Un-set-up otherPluginRepo in a general path is still ignored.
  writeSwarm(hostAppData, COORD_1, [
    { text: `[#5] read ${path.join(otherPluginRepo, 'README.md')}` },
  ]);
  writeTranscript(hostAppData, COORD_1, [path.join(otherPluginRepo, 'README.md')]);
  // Note: COORD_1 was seen with scratchRepo earlier in this process; test a fresh swarm COORD_2
  // in hostAppData to verify otherPluginRepo itself yields no project.
  const freshId = '33333333-3333-4333-8333-333333333333';
  writeSwarm(hostAppData, freshId, [
    { text: `[#5] read ${path.join(otherPluginRepo, 'README.md')}` },
  ]);
  assert.equal(listSwarms('', '', opts1).find((s) => s.id === freshId)?.repoRoot, '');
});

test('AC8: deleted paths, gone origin/gitdir targets, and dangling symlinks never walk up; swarm keeps its project', async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coord-38-deleted-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const parentRepo = makeGitProject(path.join(tmp, 'brain-parent'), 'acme-org/brain-parent', {
    setUp: true,
    withCommit: true,
  });
  const realRepo = makeGitProject(path.join(tmp, 'work', 'real-repo'), 'acme-org/real-repo', {
    setUp: true,
    withCommit: true,
  });
  const appData = path.join(tmp, 'appdata');

  // 1) Deleted path inside parentRepo.
  const gonePath = path.join(parentRepo, 'deleted-wt', 'nested');
  // 2) Dangling symlink inside parentRepo.
  const brokenLink = path.join(parentRepo, 'dangling-link');
  fs.symlinkSync(path.join(tmp, 'does-not-exist'), brokenLink);
  // 3) Existing clone under appData/worktrees whose local origin target is gone.
  const goneOrigin = path.join(tmp, 'gone-origin');
  const cloneGoneOrigin = makeGitProject(
    path.join(appData, 'worktrees', COORD_1, 'clone-gone-origin'),
    'acme-org/real-repo',
    { setUp: false }
  );
  git(cloneGoneOrigin, 'remote', 'set-url', 'origin', goneOrigin);
  // 4) Existing linked worktree inside parentRepo whose gitdir target is gone.
  const brokenWt = path.join(parentRepo, 'broken-wt');
  fs.mkdirSync(brokenWt, { recursive: true });
  fs.writeFileSync(
    path.join(brokenWt, '.git'),
    `gitdir: ${path.join(tmp, 'missing-main', '.git', 'worktrees', 'broken')}\n`
  );

  for (const badPath of [gonePath, brokenLink, cloneGoneOrigin, brokenWt]) {
    const testSwarm = '44444444-4444-4444-8444-444444444444';
    writeSwarm(appData, testSwarm, [{ text: `[#8] @dev-8 WORKSPACE_PATH: ${badPath}` }]);
    assert.equal(
      listSwarms('', '', { appDataDirs: [appData], skipEnvRepo: true, cwd: null }).find(
        (s) => s.id === testSwarm
      )?.repoRoot,
      '',
      `must not walk up or resolve bad path: ${badPath}`
    );
    assert.equal(resolveWorkspaceRepoDir(badPath), '', `workspaceUri must reject: ${badPath}`);
  }

  // Backward scan rule (survives fresh board / restart): newest message path deleted -> keeps earlier.
  writeSwarm(appData, COORD_1, [
    { text: `[#8] @dev-8 WORKSPACE_PATH: ${realRepo}` },
    { text: `[#9] @dev-9 WORKSPACE_PATH: ${gonePath}` },
  ]);
  const opts = { appDataDirs: [appData], convLookup: await emptyLookup(), noRefresh: true };
  const backwardSnap = buildFullState({ requestedSwarmId: COORD_1 }, null, opts);
  assert.equal(backwardSnap.activeRepoRoot, realRepo);

  // In-memory retention when NO earlier message names an existing folder anymore.
  const ephemeralWt = path.join(tmp, 'wt-ephemeral');
  git(realRepo, 'worktree', 'add', '-q', '-b', 'feat/temp-8', ephemeralWt);
  writeSwarm(appData, COORD_2, [{ text: `[#8] @dev-8 WORKSPACE_PATH: ${ephemeralWt}` }]);
  const firstSeen = buildFullState({ requestedSwarmId: COORD_2 }, null, opts);
  assert.equal(firstSeen.activeRepoRoot, realRepo);

  // Delete ephemeralWt and post a newer message naming another deleted path under parentRepo.
  fs.rmSync(ephemeralWt, { recursive: true, force: true });
  writeSwarm(appData, COORD_2, [
    { text: `[#8] @dev-8 WORKSPACE_PATH: ${ephemeralWt}` },
    { text: `[#8] @dev-8 WORKSPACE_PATH: ${gonePath}` },
  ]);
  const kept = buildFullState({ requestedSwarmId: COORD_2 }, null, opts);
  assert.equal(kept.activeRepoRoot, realRepo, 'swarm keeps its project in memory when all stated folders vanish');

  // Another swarm does NOT inherit COORD_2's remembered project.
  const otherSwarm = '55555555-5555-4555-8555-555555555555';
  writeSwarm(appData, otherSwarm, [{ text: `[#1] @dev-1 WORKSPACE_PATH: ${gonePath}` }]);
  const otherSnap = buildFullState({ requestedSwarmId: otherSwarm }, null, opts);
  assert.equal(otherSnap.projectUnknown, true);
  assert.equal(otherSnap.activeRepoRoot, '');

  // If the remembered project folder itself is later deleted, it is not kept.
  fs.rmSync(realRepo, { recursive: true, force: true });
  const afterRepoGone = buildFullState({ requestedSwarmId: COORD_2 }, null, opts);
  assert.equal(afterRepoGone.projectUnknown, true);
  assert.equal(afterRepoGone.activeRepoRoot, '');
});

test('AC9: linked worktrees, worker/gate clones under appData (including clone -> linked worktree -> main), and plugin folder', async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coord-38-clones-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const mainRepo = makeGitProject(path.join(tmp, 'work', 'main-repo'), 'acme-org/main-repo', {
    setUp: true,
    withCommit: true,
  });
  const linkedWt = path.join(tmp, 'work', 'linked-wt');
  git(mainRepo, 'worktree', 'add', '-q', '-b', 'feat/linked', linkedWt);

  // Host app data dir (not named .gemini/.antigravity) with brain/ and worktrees/.
  const appData = path.join(tmp, 'host-appdata');
  fs.mkdirSync(path.join(appData, 'brain'), { recursive: true });
  const directClone = path.join(appData, 'worktrees', COORD_1, 'swarm-dev-1');
  execFileSync('git', ['clone', '-q', mainRepo, directClone]);
  const chainedClone = path.join(appData, 'worktrees', COORD_1, 'gate-dev-38');
  execFileSync('git', ['clone', '-q', linkedWt, chainedClone]);

  const opts = { appDataDirs: [appData], convLookup: await emptyLookup(), noRefresh: true };

  // Linked worktree -> mainRepo.
  writeSwarm(appData, COORD_1, [{ text: `[#9] @dev-9 WORKSPACE_PATH: ${linkedWt}` }]);
  assert.equal(listSwarms('', '', opts).find((s) => s.id === COORD_1)?.repoRoot, mainRepo);

  // Worker clone under appData -> mainRepo.
  writeSwarm(appData, COORD_1, [{ text: `[#9] @dev-9 WORKSPACE_PATH: ${directClone}` }]);
  assert.equal(listSwarms('', '', opts).find((s) => s.id === COORD_1)?.repoRoot, mainRepo);

  // Chained plain clone under appData -> linked worktree -> mainRepo.
  writeSwarm(appData, COORD_1, [{ text: `[#9] @dev-9 WORKSPACE_PATH: ${chainedClone}` }]);
  writeTranscript(appData, COORD_1, [path.join(chainedClone, 'README.md')]);
  assert.equal(listSwarms('', '', opts).find((s) => s.id === COORD_1)?.repoRoot, mainRepo);

  // Plugin's own folder in a message or transcript is still never taken as a project.
  const pluginSwarm = '66666666-6666-4666-8666-666666666666';
  writeSwarm(appData, pluginSwarm, [{ text: `[#9] @dev-9 WORKSPACE_PATH: ${REPO_ROOT}` }]);
  writeTranscript(appData, pluginSwarm, [path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs')]);
  const pluginSnap = buildFullState({ requestedSwarmId: pluginSwarm }, null, opts);
  assert.equal(pluginSnap.projectUnknown, true);
  assert.equal(pluginSnap.activeRepoRoot, '');
});
