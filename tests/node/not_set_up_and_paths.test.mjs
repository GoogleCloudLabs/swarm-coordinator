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
import { readBoardUiSource } from './_board_ui_src.mjs';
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
const APP_JS = readBoardUiSource(BOARD_DIR);

const board = await import(MAIN_MJS);
const {
  buildFullState,
  closeDataNotice,
  createConversationLookup,
  getDataWarnings,
  getLedgerStore,
  invalidateStateSnapshotCache,
  listSwarms,
  loadOperatorState,
  parseConversationProject,
  resolveWorkspaceRepoDir,
  saveOperatorState,
} = board;

let nextSeq = 1;
function uniqueId() {
  const n = nextSeq++;
  return `a0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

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
    JSON.stringify({ title: `Wave ${id.slice(-4)}`, members })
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
  return createConversationLookup({
    fetchMetadata: async () => {
      throw new Error('not found');
    },
  });
}

function withEnvDataDir(t, dataDir) {
  const prev = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = dataDir;
  invalidateStateSnapshotCache();
  t.after(() => {
    if (prev === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prev;
    invalidateStateSnapshotCache();
  });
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
  const swarmId = uniqueId();
  const outsider = uniqueId();
  const appData = path.join(tmp, 'appdata');
  writeSwarm(appData, swarmId, [{ text: `[#7] @dev-7 WORKSPACE_PATH: ${plain}` }]);
  const opts = { appDataDirs: [appData], convLookup: await emptyLookup(), noRefresh: true };

  // Page opened in an un-set-up project with a swarm.
  const snapWithSwarm = buildFullState({ currentConvId: outsider, explicitRepoDir: plain }, null, opts);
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

  // Page rendering: neutral notice box shows the one-line text, close control, no "could not be used",
  // and red box stays hidden with no "Data problem" heading.
  const page = renderPage(notes);
  assert.equal(page.problems.classes.has('hidden'), true);
  assert.doesNotMatch(page.problems.innerHTML, /Data problem/);
  assert.equal(page.notices.classes.has('hidden'), false);
  assert.match(page.notices.innerHTML, /<span class="pill">Notice<\/span>/);
  assert.ok(page.notices.innerHTML.includes(note.message));
  assert.doesNotMatch(page.notices.innerHTML, /could not be used|missing/i);
  assert.match(page.notices.innerHTML, new RegExp(`data-close-notice="${note.id}"`));
  assert.match(page.notices.innerHTML, /aria-label="Close this notice"/);

  // Closing removes it in memory for this process and writes nothing to the project.
  assert.deepEqual(closeDataNotice(note.id), { ok: true });
  const afterClose = buildFullState({ currentConvId: outsider, explicitRepoDir: plain }, null, opts);
  assert.deepEqual(afterClose.dataWarnings, []);
  assert.equal(fs.existsSync(path.join(plain, '.agents')), false);

  // Also works when opened in an un-set-up project that has no swarm yet.
  const noSwarmPlain = makeGitProject(
    path.join(tmp, 'work', 'brand-new-plain'),
    'acme-org/brand-new-plain',
    { setUp: false }
  );
  const noSwarmSnap = buildFullState(
    { currentConvId: outsider, explicitRepoDir: noSwarmPlain },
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
      { currentConvId: ${JSON.stringify(outsider)}, explicitRepoDir: ${JSON.stringify(plain)} },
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
  assert.match(escPage.notices.innerHTML, /Project &lt;img src=x onerror=alert\(1\)&gt; is not set up\./);
});

test('AC2, AC6, Decision: closing not_set_up never hides an unreadable file red box, and write_failed keeps red box', async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coord-38-redbox-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const plain = makeGitProject(path.join(tmp, 'plain'), 'acme-org/plain', { setUp: false });
  const appData = path.join(tmp, 'appdata');
  const swarmId = uniqueId();
  writeSwarm(appData, swarmId, [{ text: `[#7] @dev-7 WORKSPACE_PATH: ${plain}` }]);
  // Make the swarm transcript a directory so readCached hits EISDIR (unreadable existing entry)
  // while the project itself is known (plain) and has no .agents/coordinator (not_set_up).
  const transcriptPath = path.join(appData, 'brain', swarmId, '.system_generated', 'logs', 'transcript.jsonl');
  fs.mkdirSync(transcriptPath, { recursive: true });
  fs.writeFileSync(path.join(transcriptPath, 'entry'), 'x');

  // Run in an isolated child process so the 10-minute in-memory unreadable warning cannot leak
  // into subsequent tests in this file.
  const script = `
    import assert from 'node:assert/strict';
    import { buildFullState, closeDataNotice, createConversationLookup } from ${JSON.stringify(MAIN_MJS)};
    const lookup = createConversationLookup({ fetchMetadata: async () => { throw new Error('none'); } });
    const opts = { appDataDirs: [${JSON.stringify(appData)}], convLookup: lookup, noRefresh: true };
    const before = buildFullState({ requestedSwarmId: ${JSON.stringify(swarmId)}, explicitRepoDir: ${JSON.stringify(plain)} }, null, opts);
    assert.equal(before.projectUnknown, false);
    assert.equal(before.activeRepoRoot, ${JSON.stringify(plain)});
    const byKind = Object.fromEntries(before.dataWarnings.map((w) => [w.kind, w]));
    assert.equal(byKind.not_set_up?.level, 'info');
    assert.equal(byKind.not_set_up?.closable, true);
    assert.equal(byKind.unreadable?.level, 'warning');
    assert.equal(byKind.unreadable?.closable, false);
    assert.deepEqual(closeDataNotice(byKind.not_set_up.id), { ok: true });
    assert.equal(closeDataNotice(byKind.unreadable.id).ok, false);
    const after = buildFullState({ requestedSwarmId: ${JSON.stringify(swarmId)}, explicitRepoDir: ${JSON.stringify(plain)} }, null, opts);
    console.log(JSON.stringify(after.dataWarnings));
  `;
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf-8',
  });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const afterWarnings = JSON.parse(res.stdout);
  assert.deepEqual(
    afterWarnings.map((w) => [w.kind, w.level, w.closable]),
    [['unreadable', 'warning', false]]
  );
  const page = renderPage(afterWarnings);
  assert.equal(page.notices.classes.has('hidden'), true);
  assert.equal(page.problems.classes.has('hidden'), false);
  assert.match(page.problems.innerHTML, /pill-red">Data problem</);
  assert.match(page.problems.innerHTML, /transcript\.jsonl/);

  // Decision: write_failed (a file that cannot be written) also keeps level 'warning',
  // closable false, cannot be closed, and renders in the red box.
  const setUpProj = makeGitProject(path.join(tmp, 'writable-fail'), 'acme-org/writable-fail', {
    setUp: true,
  });
  const opPath = path.join(setUpProj, '.agents', 'coordinator', 'runtime', 'operator_state.json');
  fs.writeFileSync(opPath, '{broken');
  const st = loadOperatorState(setUpProj);
  fs.mkdirSync(`${opPath}.unreadable.bak`); // blocks backup before atomic save -> write_failed
  assert.equal(saveOperatorState(setUpProj, st), false);
  const wfList = getDataWarnings(setUpProj).filter((w) => w.kind === 'write_failed');
  assert.equal(wfList.length, 1);
  assert.equal(wfList[0].level, 'warning');
  assert.equal(wfList[0].closable, false);
  assert.equal(closeDataNotice(wfList[0].id).ok, false);
  const wfPage = renderPage(wfList);
  assert.equal(wfPage.problems.classes.has('hidden'), false);
  assert.match(wfPage.problems.innerHTML, /pill-red">Data problem</);
  assert.match(wfPage.problems.innerHTML, /operator_state\.json/);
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
  const swarmId = uniqueId();
  const outsider = uniqueId();
  writeSwarm(appData, swarmId, [
    { text: `[#12] @dev-12 WORKSPACE_PATH: ${unSetUpProject}` },
    { text: '[#12] @dev-12 PLAN_APPROVED' },
  ]);
  const opts = { appDataDirs: [appData], convLookup: await emptyLookup(), noRefresh: true };

  // Page opened in a set-up project while viewing the other un-set-up swarm: no not_set_up notice,
  // even across multiple refreshes after rows exist in memory for unSetUpProject.
  for (let i = 0; i < 2; i++) {
    const snap = buildFullState(
      { requestedSwarmId: swarmId, currentConvId: outsider, explicitRepoDir: setUpProject },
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
  const sidebarSnap = buildFullState({ requestedSwarmId: swarmId }, null, opts);
  assert.equal(sidebarSnap.activeRepoRoot, unSetUpProject);
  assert.deepEqual(
    sidebarSnap.dataWarnings.map((w) => [w.kind, w.level, w.closable]),
    [['not_set_up', 'info', true]]
  );
});

test('AC4, AC5, Cond 1: host app data folders discovered via ANTIGRAVITY_EXECUTABLE_DATA_DIR and ~/.gemini are ignored unless init sets them up', async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coord-38-appdata-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // Host data dir OUTSIDE ~/.gemini, discovered automatically by findAppDataDirs() via
  // ANTIGRAVITY_EXECUTABLE_DATA_DIR (ancestor containing brain/). No opts.appDataDirs passed!
  const envAppData = path.join(tmp, 'host-exec-root');
  const execDataDir = path.join(envAppData, 'sidecar_data', 'swarm-coordinator', 'data');
  fs.mkdirSync(execDataDir, { recursive: true });
  fs.mkdirSync(path.join(envAppData, 'brain'), { recursive: true });
  withEnvDataDir(t, execDataDir);

  const brainScratch = makeGitProject(
    path.join(envAppData, 'brain', 'conv-scratch', 'scratch-repo'),
    'acme-org/scratch-repo',
    { setUp: false, withCommit: true }
  );
  const realProject = makeGitProject(path.join(tmp, 'work', 'real-proj'), 'acme-org/real-proj', {
    setUp: true,
    withCommit: true,
  });

  // Also test the host's usual ~/.gemini/<host>/brain/<id>/ layout (discovered via ~/.gemini)
  // and an ignored-segment checkout under ~/.gemini/other-plugin/checkout (Cond 1).
  const geminiHostData = path.join(TEST_HOME, '.gemini', 'custom-host');
  fs.mkdirSync(path.join(geminiHostData, 'brain'), { recursive: true });
  const geminiBrainScratch = makeGitProject(
    path.join(geminiHostData, 'brain', 'conv-gemini', 'gemini-scratch'),
    'acme-org/gemini-scratch',
    { setUp: false, withCommit: true }
  );
  const otherPluginRepo = makeGitProject(
    path.join(TEST_HOME, '.gemini', 'other-plugin', 'checkout'),
    'acme-org/other-plugin',
    { setUp: false, withCommit: true }
  );
  t.after(() => fs.rmSync(path.join(TEST_HOME, '.gemini'), { recursive: true, force: true }));

  const lookup = await emptyLookup();
  const findSwarm = (id) => {
    invalidateStateSnapshotCache();
    return listSwarms('', '').find((s) => s.id === id);
  };

  // --- Before init: test each source ONE AT A TIME for brainScratch (no opts.appDataDirs) ---
  // 1) WORKSPACE_PATH message alone
  const sWs = uniqueId();
  writeSwarm(envAppData, sWs, [{ text: `[#5] @dev-5 WORKSPACE_PATH: ${brainScratch}` }]);
  assert.equal(findSwarm(sWs)?.repoRoot, '');
  const snapWs = buildFullState({ requestedSwarmId: sWs }, null, { convLookup: lookup, noRefresh: true });
  assert.equal(snapWs.projectUnknown, true);
  assert.equal(snapWs.activeRepoRoot, '');
  assert.equal(snapWs.repo.repoRoot, '');
  assert.equal(snapWs.repo.repoSlug, '');
  assert.equal(snapWs.repo.webBaseUrl, '');
  assert.deepEqual(snapWs.dataWarnings, []);
  assert.deepEqual(getDataWarnings(brainScratch), []);
  assert.deepEqual(
    getLedgerStore(brainScratch).getTicketRecords({ repoSlug: 'acme-org/scratch-repo' }),
    []
  );
  // Opening a page targeting brainScratch directly also yields projectUnknown and holds nothing
  // in the state cache or memory.
  const scratchPage = buildFullState(
    { currentConvId: uniqueId(), explicitRepoDir: brainScratch },
    null,
    { convLookup: lookup, noRefresh: true }
  );
  assert.equal(scratchPage.projectUnknown, true);
  assert.equal(scratchPage.activeRepoRoot, '');
  assert.deepEqual(scratchPage.dataWarnings, []);
  assert.deepEqual(getDataWarnings(brainScratch), []);

  // AC4 memory check: rewrite sWs so it names no folder -> still unknown, nothing remembered.
  writeSwarm(envAppData, sWs, [{ text: '[#5] working' }]);
  const snapCleared = buildFullState({ requestedSwarmId: sWs }, null, { convLookup: lookup, noRefresh: true });
  assert.equal(snapCleared.projectUnknown, true);
  assert.equal(snapCleared.activeRepoRoot, '');

  // 2) General path in message alone
  const sGen = uniqueId();
  writeSwarm(envAppData, sGen, [{ text: `[#5] read ${path.join(brainScratch, 'README.md')}` }]);
  assert.equal(findSwarm(sGen)?.repoRoot, '');

  // 3) Transcript tool call alone (empty board.jsonl)
  const sTr = uniqueId();
  writeSwarm(envAppData, sTr, []);
  writeTranscript(envAppData, sTr, [path.join(brainScratch, 'README.md')]);
  assert.equal(findSwarm(sTr)?.repoRoot, '');

  // Transcript with brainScratch FIRST and realProject SECOND skips brainScratch and resolves realProject.
  const sTrFallback = uniqueId();
  writeSwarm(envAppData, sTrFallback, []);
  writeTranscript(envAppData, sTrFallback, [
    path.join(brainScratch, 'README.md'),
    path.join(realProject, 'README.md'),
  ]);
  assert.equal(findSwarm(sTrFallback)?.repoRoot, realProject);

  // 4) Page address (workspaceUri)
  assert.equal(resolveWorkspaceRepoDir(`file://${brainScratch}`), '');

  // 5) Host answer (parseConversationProject)
  assert.equal(
    parseConversationProject({
      response: {
        conversationMetadata: {
          metadata: {
            workspaces: [{ workspaceFolderAbsoluteUri: `file://${brainScratch}` }],
            workspaceUris: [`file://${brainScratch}`],
          },
        },
      },
    }).known,
    false
  );

  // --- Usual ~/.gemini/<host>/brain/<id>/ layout: WORKSPACE_PATH and page address rejected ---
  const sGemBrainWs = uniqueId();
  writeSwarm(geminiHostData, sGemBrainWs, [
    { text: `[#5] @dev-5 WORKSPACE_PATH: ${geminiBrainScratch}` },
  ]);
  assert.equal(findSwarm(sGemBrainWs)?.repoRoot, '');
  assert.equal(resolveWorkspaceRepoDir(`file://${geminiBrainScratch}`), '');

  // --- Cond 1: ~/.gemini/other-plugin/checkout before init, one source at a time ---
  const sPlugWs = uniqueId();
  writeSwarm(geminiHostData, sPlugWs, [{ text: `[#5] @dev-5 WORKSPACE_PATH: ${otherPluginRepo}` }]);
  assert.equal(findSwarm(sPlugWs)?.repoRoot, '');

  const sPlugGen = uniqueId();
  writeSwarm(geminiHostData, sPlugGen, [{ text: `[#5] read ${path.join(otherPluginRepo, 'README.md')}` }]);
  assert.equal(findSwarm(sPlugGen)?.repoRoot, '');

  const sPlugTr = uniqueId();
  writeSwarm(geminiHostData, sPlugTr, []);
  writeTranscript(geminiHostData, sPlugTr, [path.join(otherPluginRepo, 'README.md')]);
  assert.equal(findSwarm(sPlugTr)?.repoRoot, '');

  // --- AC5: After init sets up brainScratch, EACH source accepts it alone ---
  fs.mkdirSync(path.join(brainScratch, '.agents', 'coordinator', 'runtime'), { recursive: true });

  const sWsAfter = uniqueId();
  writeSwarm(envAppData, sWsAfter, [{ text: `[#5] @dev-5 WORKSPACE_PATH: ${brainScratch}` }]);
  assert.equal(findSwarm(sWsAfter)?.repoRoot, brainScratch);

  const sGenAfter = uniqueId();
  writeSwarm(envAppData, sGenAfter, [{ text: `[#5] read ${path.join(brainScratch, 'README.md')}` }]);
  assert.equal(findSwarm(sGenAfter)?.repoRoot, brainScratch);

  const sTrAfter = uniqueId();
  writeSwarm(envAppData, sTrAfter, []);
  writeTranscript(envAppData, sTrAfter, [path.join(brainScratch, 'README.md')]);
  assert.equal(findSwarm(sTrAfter)?.repoRoot, brainScratch);

  assert.equal(resolveWorkspaceRepoDir(`file://${brainScratch}`), brainScratch);
  assert.equal(
    parseConversationProject({
      response: {
        conversationMetadata: {
          metadata: {
            workspaces: [{ workspaceFolderAbsoluteUri: `file://${brainScratch}` }],
            workspaceUris: [`file://${brainScratch}`],
          },
        },
      },
    }).folderRoot,
    brainScratch
  );

  // Cond 1 after init: otherPluginRepo is now accepted by each source once init sets it up.
  fs.mkdirSync(path.join(otherPluginRepo, '.agents', 'coordinator', 'runtime'), { recursive: true });

  const sPlugWsAfter = uniqueId();
  writeSwarm(geminiHostData, sPlugWsAfter, [{ text: `[#5] @dev-5 WORKSPACE_PATH: ${otherPluginRepo}` }]);
  assert.equal(findSwarm(sPlugWsAfter)?.repoRoot, otherPluginRepo);

  const sPlugGenAfter = uniqueId();
  writeSwarm(geminiHostData, sPlugGenAfter, [
    { text: `[#5] read ${path.join(otherPluginRepo, 'README.md')}` },
  ]);
  assert.equal(findSwarm(sPlugGenAfter)?.repoRoot, otherPluginRepo);

  const sPlugTrAfter = uniqueId();
  writeSwarm(geminiHostData, sPlugTrAfter, []);
  writeTranscript(geminiHostData, sPlugTrAfter, [path.join(otherPluginRepo, 'README.md')]);
  assert.equal(findSwarm(sPlugTrAfter)?.repoRoot, otherPluginRepo);
});

test('AC8: deleted paths, gone origin/gitdir targets, and dangling symlinks never walk up; swarm keeps its project across restarts and in memory', async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coord-38-deleted-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // Board-discovered app data dir outside ~/.gemini (also made a set-up git repo so any walk-up
  // from a worktree/clone under it would falsely resolve to envAppData!).
  const envAppData = makeGitProject(path.join(tmp, 'env-appdata'), 'acme-org/env-appdata', {
    setUp: true,
    withCommit: true,
  });
  const execDataDir = path.join(envAppData, 'sidecar_data', 'swarm-coordinator', 'data');
  fs.mkdirSync(execDataDir, { recursive: true });
  fs.mkdirSync(path.join(envAppData, 'brain'), { recursive: true });
  withEnvDataDir(t, execDataDir);

  const parentRepo = makeGitProject(path.join(tmp, 'brain-parent'), 'acme-org/brain-parent', {
    setUp: true,
    withCommit: true,
  });
  const realRepo = makeGitProject(path.join(tmp, 'work', 'real-repo'), 'acme-org/real-repo', {
    setUp: true,
    withCommit: true,
  });

  // 1) Deleted path inside parentRepo.
  const gonePath = path.join(parentRepo, 'deleted-wt', 'nested');
  // 2) Dangling symlink inside parentRepo.
  const brokenLink = path.join(parentRepo, 'dangling-link');
  fs.symlinkSync(path.join(tmp, 'does-not-exist'), brokenLink);
  // 3) Existing clone under envAppData/worktrees whose local origin target is gone.
  const goneOrigin = path.join(tmp, 'gone-origin');
  const cloneGoneOrigin = makeGitProject(
    path.join(envAppData, 'worktrees', uniqueId(), 'clone-gone-origin'),
    'acme-org/real-repo',
    { setUp: false }
  );
  git(cloneGoneOrigin, 'remote', 'set-url', 'origin', goneOrigin);
  // Accepted neighbour: standalone checkout OUTSIDE any data folder whose local origin is gone.
  const outsideClone = makeGitProject(path.join(tmp, 'work', 'outside-clone'), 'acme-org/outside', {
    setUp: false,
  });
  git(outsideClone, 'remote', 'set-url', 'origin', goneOrigin);
  assert.equal(resolveWorkspaceRepoDir(outsideClone), outsideClone);

  // 4) Existing linked worktree inside parentRepo whose gitdir target is gone.
  const brokenWt = path.join(parentRepo, 'broken-wt');
  fs.mkdirSync(brokenWt, { recursive: true });
  fs.writeFileSync(
    path.join(brokenWt, '.git'),
    `gitdir: ${path.join(tmp, 'missing-main', '.git', 'worktrees', 'broken')}\n`
  );

  for (const badPath of [gonePath, brokenLink, cloneGoneOrigin, brokenWt]) {
    const testSwarm = uniqueId();
    writeSwarm(envAppData, testSwarm, [{ text: `[#8] @dev-8 WORKSPACE_PATH: ${badPath}` }]);
    invalidateStateSnapshotCache();
    assert.equal(
      listSwarms('', '').find((s) => s.id === testSwarm)?.repoRoot,
      '',
      `must not walk up or resolve bad WORKSPACE_PATH: ${badPath}`
    );
    const repoDirSwarm = uniqueId();
    writeSwarm(envAppData, repoDirSwarm, [
      { text: `[#8] ran coord_cli.py --repo-dir ${badPath} prs` },
    ]);
    invalidateStateSnapshotCache();
    assert.equal(
      listSwarms('', '').find((s) => s.id === repoDirSwarm)?.repoRoot,
      '',
      `must not walk up or resolve bad --repo-dir: ${badPath}`
    );
    assert.equal(resolveWorkspaceRepoDir(badPath), '', `workspaceUri must reject: ${badPath}`);
  }
  const goneCoordWt = path.join(parentRepo, '.coord-worktrees', 'gone-wt');
  const coordWtSwarm = uniqueId();
  writeSwarm(envAppData, coordWtSwarm, [{ text: `[#8] @dev-8 working in ${goneCoordWt}` }]);
  invalidateStateSnapshotCache();
  assert.equal(
    listSwarms('', '').find((s) => s.id === coordWtSwarm)?.repoRoot,
    '',
    'must not walk up from missing .coord-worktrees work folder'
  );

  // Check 9: a file path in ordinary text of a message or in a transcript still names its
  // project when the file is not on disk, while the same path under appData names nothing.
  const uncreatedInReal = path.join(realRepo, 'src', 'on-branch-only.ts');
  const sOrdMsg = uniqueId();
  writeSwarm(envAppData, sOrdMsg, [{ text: `[#9] updated ${uncreatedInReal}` }]);
  invalidateStateSnapshotCache();
  assert.equal(listSwarms('', '').find((s) => s.id === sOrdMsg)?.repoRoot, realRepo);

  const sOrdTr = uniqueId();
  writeSwarm(envAppData, sOrdTr, []);
  writeTranscript(envAppData, sOrdTr, [path.join(realRepo, 'docs', 'uncreated.md')]);
  invalidateStateSnapshotCache();
  assert.equal(listSwarms('', '').find((s) => s.id === sOrdTr)?.repoRoot, realRepo);

  const brainScratchUninit = makeGitProject(
    path.join(envAppData, 'brain', 'conv-uncreated', 'scratch-uninit'),
    'acme-org/scratch-uninit',
    { setUp: false }
  );
  const uncreatedInAppData = path.join(brainScratchUninit, 'src', 'on-branch-only.ts');
  const sAppOrdMsg = uniqueId();
  writeSwarm(envAppData, sAppOrdMsg, [{ text: `[#9] updated ${uncreatedInAppData}` }]);
  invalidateStateSnapshotCache();
  assert.equal(listSwarms('', '').find((s) => s.id === sAppOrdMsg)?.repoRoot, '');

  const sAppOrdTr = uniqueId();
  writeSwarm(envAppData, sAppOrdTr, []);
  writeTranscript(envAppData, sAppOrdTr, [uncreatedInAppData]);
  invalidateStateSnapshotCache();
  assert.equal(listSwarms('', '').find((s) => s.id === sAppOrdTr)?.repoRoot, '');

  // Exact fault + backward scan rule (in-process AND in a fresh board process):
  // Earlier message: realRepo. Newest message: a linked worktree inside parentRepo that existed,
  // was resolved once, then was deleted.
  const lookup = await emptyLookup();
  const opts = { convLookup: lookup, noRefresh: true };
  const swarmBack = uniqueId();
  const newestWt = path.join(parentRepo, 'newest-wt');
  git(realRepo, 'worktree', 'add', '-q', '-b', 'feat/newest-8', newestWt);
  writeSwarm(envAppData, swarmBack, [
    { text: `[#8] @dev-8 WORKSPACE_PATH: ${realRepo}` },
    { text: `[#8] @dev-8 WORKSPACE_PATH: ${newestWt}` },
  ]);
  invalidateStateSnapshotCache();
  assert.equal(listSwarms('', '').find((s) => s.id === swarmBack)?.repoRoot, realRepo);
  fs.rmSync(newestWt, { recursive: true, force: true });

  invalidateStateSnapshotCache();
  assert.equal(listSwarms('', '').find((s) => s.id === swarmBack)?.repoRoot, realRepo);
  assert.equal(
    buildFullState({ requestedSwarmId: swarmBack }, null, opts).activeRepoRoot,
    realRepo
  );

  // Fresh board process (no in-memory map) still keeps realRepo via backward scan.
  const script = `
    import { buildFullState, createConversationLookup, listSwarms } from ${JSON.stringify(MAIN_MJS)};
    const lookup = createConversationLookup({ fetchMetadata: async () => { throw new Error('none'); } });
    const listRoot = listSwarms('', '').find((s) => s.id === ${JSON.stringify(swarmBack)})?.repoRoot || '';
    const snapRoot = buildFullState({ requestedSwarmId: ${JSON.stringify(swarmBack)} }, null, { convLookup: lookup, noRefresh: true }).activeRepoRoot;
    console.log(JSON.stringify({ listRoot, snapRoot }));
  `;
  const fresh = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf-8',
    env: { ...process.env, ANTIGRAVITY_EXECUTABLE_DATA_DIR: execDataDir },
  });
  assert.equal(fresh.status, 0, fresh.stderr);
  assert.deepEqual(JSON.parse(fresh.stdout), { listRoot: realRepo, snapRoot: realRepo });

  // In-memory retention when NO earlier message names an existing folder anymore.
  const swarmMem = uniqueId();
  const ephemeralWt = path.join(tmp, 'wt-ephemeral');
  git(realRepo, 'worktree', 'add', '-q', '-b', 'feat/temp-8', ephemeralWt);
  writeSwarm(envAppData, swarmMem, [{ text: `[#8] @dev-8 WORKSPACE_PATH: ${ephemeralWt}` }]);
  invalidateStateSnapshotCache();
  assert.equal(
    buildFullState({ requestedSwarmId: swarmMem }, null, opts).activeRepoRoot,
    realRepo
  );

  // Delete ephemeralWt and post a newer message naming another deleted path under parentRepo.
  fs.rmSync(ephemeralWt, { recursive: true, force: true });
  writeSwarm(envAppData, swarmMem, [
    { text: `[#8] @dev-8 WORKSPACE_PATH: ${ephemeralWt}` },
    { text: `[#8] @dev-8 WORKSPACE_PATH: ${gonePath}` },
  ]);
  assert.equal(
    buildFullState({ requestedSwarmId: swarmMem }, null, opts).activeRepoRoot,
    realRepo,
    'swarm keeps its project in memory when all stated folders vanish'
  );

  // Another swarm does NOT inherit swarmMem's remembered project.
  const otherSwarm = uniqueId();
  writeSwarm(envAppData, otherSwarm, [{ text: `[#1] @dev-1 WORKSPACE_PATH: ${gonePath}` }]);
  const otherSnap = buildFullState({ requestedSwarmId: otherSwarm }, null, opts);
  assert.equal(otherSnap.projectUnknown, true);
  assert.equal(otherSnap.activeRepoRoot, '');

  // If the remembered project folder itself is later deleted, it is not kept.
  fs.rmSync(realRepo, { recursive: true, force: true });
  const afterRepoGone = buildFullState({ requestedSwarmId: swarmMem }, null, opts);
  assert.equal(afterRepoGone.projectUnknown, true);
  assert.equal(afterRepoGone.activeRepoRoot, '');
});

test('AC9, Cond 1/2: linked worktrees, worker/gate clones under ~/.gemini and custom appData (including clone -> linked worktree -> main), and plugin folder', async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coord-38-clones-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const mainRepo = makeGitProject(path.join(tmp, 'work', 'main-repo'), 'acme-org/main-repo', {
    setUp: true,
    withCommit: true,
  });
  const linkedWt = path.join(tmp, 'work', 'linked-wt');
  git(mainRepo, 'worktree', 'add', '-q', '-b', 'feat/linked', linkedWt);

  // 1) Non-.gemini host data dir discovered via ANTIGRAVITY_EXECUTABLE_DATA_DIR.
  const customData = path.join(tmp, 'host-appdata');
  const execDataDir = path.join(customData, 'sidecar_data', 'swarm-coordinator', 'data');
  fs.mkdirSync(execDataDir, { recursive: true });
  fs.mkdirSync(path.join(customData, 'brain'), { recursive: true });
  withEnvDataDir(t, execDataDir);

  const directClone = path.join(customData, 'worktrees', uniqueId(), 'swarm-dev-1');
  execFileSync('git', ['clone', '-q', mainRepo, directClone]);
  const chainedClone = path.join(customData, 'worktrees', uniqueId(), 'gate-dev-38');
  execFileSync('git', ['clone', '-q', linkedWt, chainedClone]);

  // 2) ~/.gemini/<host>/worktrees/<id>/ clone (board-discovered).
  const geminiData = path.join(TEST_HOME, '.gemini', 'host-app');
  fs.mkdirSync(path.join(geminiData, 'brain'), { recursive: true });
  t.after(() => fs.rmSync(path.join(TEST_HOME, '.gemini'), { recursive: true, force: true }));
  const geminiClone = path.join(geminiData, 'worktrees', uniqueId(), 'swarm-dev-2');
  execFileSync('git', ['clone', '-q', mainRepo, geminiClone]);

  const lookup = await emptyLookup();
  const findRoot = (id) => {
    invalidateStateSnapshotCache();
    return listSwarms('', '').find((s) => s.id === id)?.repoRoot || '';
  };

  // Linked worktree -> mainRepo.
  const sWt = uniqueId();
  writeSwarm(customData, sWt, [{ text: `[#9] @dev-9 WORKSPACE_PATH: ${linkedWt}` }]);
  assert.equal(findRoot(sWt), mainRepo);

  // Worker clone under custom appData -> mainRepo.
  const sDirect = uniqueId();
  writeSwarm(customData, sDirect, [{ text: `[#9] @dev-9 WORKSPACE_PATH: ${directClone}` }]);
  assert.equal(findRoot(sDirect), mainRepo);

  // Chained plain clone under custom appData -> linked worktree -> mainRepo.
  const sChain = uniqueId();
  writeSwarm(customData, sChain, [{ text: `[#9] @dev-9 WORKSPACE_PATH: ${chainedClone}` }]);
  assert.equal(findRoot(sChain), mainRepo);
  const sChainTr = uniqueId();
  writeSwarm(customData, sChainTr, []);
  writeTranscript(customData, sChainTr, [path.join(chainedClone, 'README.md')]);
  assert.equal(findRoot(sChainTr), mainRepo);

  // Worker clone under ~/.gemini/<host>/worktrees/<id>/ named as general path and in transcript -> mainRepo.
  const sGemGen = uniqueId();
  writeSwarm(geminiData, sGemGen, [{ text: `[#9] edited ${path.join(geminiClone, 'README.md')}` }]);
  assert.equal(findRoot(sGemGen), mainRepo);
  const sGemTr = uniqueId();
  writeSwarm(geminiData, sGemTr, []);
  writeTranscript(geminiData, sGemTr, [path.join(geminiClone, 'README.md')]);
  assert.equal(findRoot(sGemTr), mainRepo);

  // Plugin's own folder in a message or transcript is still never taken as a project.
  const pluginSwarm = uniqueId();
  writeSwarm(customData, pluginSwarm, [{ text: `[#9] @dev-9 WORKSPACE_PATH: ${REPO_ROOT}` }]);
  writeTranscript(customData, pluginSwarm, [path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs')]);
  const pluginSnap = buildFullState(
    { requestedSwarmId: pluginSwarm },
    null,
    { convLookup: lookup, noRefresh: true }
  );
  assert.equal(pluginSnap.projectUnknown, true);
  assert.equal(pluginSnap.activeRepoRoot, '');
});

test('Review B1: quoted, backticked, bolded, and line-suffixed missing stated work folders never walk up', (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coord-38-b1-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const envAppData = path.join(tmp, 'app-data');
  const execDataDir = path.join(envAppData, 'sidecar_data', 'swarm-coordinator', 'data');
  fs.mkdirSync(execDataDir, { recursive: true });
  fs.mkdirSync(path.join(envAppData, 'brain'), { recursive: true });
  withEnvDataDir(t, execDataDir);

  const parentRepo = makeGitProject(path.join(tmp, 'parent-repo'), 'acme-org/parent-repo', {
    setUp: true,
    withCommit: true,
  });
  const realRepo = makeGitProject(path.join(tmp, 'real-repo'), 'acme-org/real-repo', {
    setUp: true,
    withCommit: true,
  });
  const realWt = path.join(parentRepo, 'real-wt');
  git(realRepo, 'worktree', 'add', '-q', '-b', 'feat/b1-live', realWt);

  const goneSub = path.join(parentRepo, 'gone-wt', 'sub');
  const missingForms = [
    `[#8] @dev-8 WORKSPACE_PATH: ${goneSub}`,
    `[#8] @dev-8 WORKSPACE_PATH: \`${goneSub}\``,
    `[#8] @dev-8 WORKSPACE_PATH: "${goneSub}"`,
    `[#8] @dev-8 **WORKSPACE_PATH:** ${goneSub}`,
    `[#8] @dev-8 **WORKSPACE_PATH**: ${goneSub}`,
    `[#8] @dev-8 **WORKSPACE_PATH:** \`${goneSub}\``,
    `[#8] @dev-8 WORKSPACE_PATH: ${goneSub}:12`,
    `[#8] @dev-8 --repo-dir ${goneSub}`,
    `[#8] @dev-8 --repo-dir "${goneSub}"`,
    `[#8] @dev-8 --repo="${goneSub}"`,
    `[#8] @dev-8 --repo \`${goneSub}\``,
  ];
  for (const text of missingForms) {
    const id = uniqueId();
    writeSwarm(envAppData, id, [{ text }]);
    invalidateStateSnapshotCache();
    assert.equal(
      listSwarms('', '').find((s) => s.id === id)?.repoRoot,
      '',
      `must reject missing stated work folder form: ${text}`
    );
  }

  for (const text of [
    `[#8] @dev-8 **WORKSPACE_PATH:** \`${realWt}\``,
    `[#8] @dev-8 WORKSPACE_PATH: ${realWt}:12`,
    `[#8] @dev-8 --repo-dir "${realWt}"`,
  ]) {
    const id = uniqueId();
    writeSwarm(envAppData, id, [{ text }]);
    invalidateStateSnapshotCache();
    assert.equal(
      listSwarms('', '').find((s) => s.id === id)?.repoRoot,
      realRepo,
      `existing stated work folder form still resolves: ${text}`
    );
  }
});

test('Review B2: files under an existing .coord-worktrees folder follow Check 9 while deleted worktrees name nothing', (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coord-38-b2-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const envAppData = path.join(tmp, 'app-data');
  const execDataDir = path.join(envAppData, 'sidecar_data', 'swarm-coordinator', 'data');
  fs.mkdirSync(execDataDir, { recursive: true });
  fs.mkdirSync(path.join(envAppData, 'brain'), { recursive: true });
  withEnvDataDir(t, execDataDir);

  const realRepo = makeGitProject(path.join(tmp, 'real-repo'), 'acme-org/real-repo', {
    setUp: true,
    withCommit: true,
  });
  const otherRepo = makeGitProject(path.join(tmp, 'other-repo'), 'acme-org/other-repo', {
    setUp: true,
    withCommit: true,
  });
  const coordWt = path.join(otherRepo, '.coord-worktrees', 'issue-7');
  git(realRepo, 'worktree', 'add', '-q', '-b', 'feat/b2-wt', coordWt);

  const uncreatedFileInWt = path.join(coordWt, 'src', 'new-file.ts');
  const sOneMsg = uniqueId();
  writeSwarm(envAppData, sOneMsg, [{ text: `[#9] will add ${uncreatedFileInWt}` }]);
  invalidateStateSnapshotCache();
  assert.equal(listSwarms('', '').find((s) => s.id === sOneMsg)?.repoRoot, realRepo);

  const sWithOlder = uniqueId();
  writeSwarm(envAppData, sWithOlder, [
    { text: `[#9] read ${path.join(otherRepo, 'README.md')}` },
    { text: `[#9] will add ${uncreatedFileInWt}` },
  ]);
  invalidateStateSnapshotCache();
  assert.equal(listSwarms('', '').find((s) => s.id === sWithOlder)?.repoRoot, realRepo);

  const deletedCoordWt = path.join(otherRepo, '.coord-worktrees', 'deleted-wt');
  const sDeleted = uniqueId();
  writeSwarm(envAppData, sDeleted, [{ text: `[#8] working in ${deletedCoordWt}` }]);
  invalidateStateSnapshotCache();
  assert.equal(listSwarms('', '').find((s) => s.id === sDeleted)?.repoRoot, '');
});

test('Review B3: non-host ignored segments filter ordinary message text only, never stated folders or transcripts', (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coord-38-b3-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const envAppData = path.join(tmp, 'app-data');
  const execDataDir = path.join(envAppData, 'sidecar_data', 'swarm-coordinator', 'data');
  fs.mkdirSync(execDataDir, { recursive: true });
  fs.mkdirSync(path.join(envAppData, 'brain'), { recursive: true });
  withEnvDataDir(t, execDataDir);

  const realRepo = makeGitProject(path.join(tmp, 'real-repo'), 'acme-org/real-repo', {
    setUp: true,
    withCommit: true,
  });
  const memGameRepo = makeGitProject(path.join(tmp, 'work', 'memory-game'), 'acme-org/memory-game', {
    setUp: false,
    withCommit: true,
  });
  const memSubRepo = makeGitProject(
    path.join(tmp, 'work', 'memory', 'notes-app'),
    'acme-org/notes-app',
    { setUp: false, withCommit: true }
  );
  const cacheRepo = makeGitProject(path.join(TEST_HOME, '.cache', 'cached-proj'), 'acme-org/cached', {
    setUp: false,
    withCommit: true,
  });
  t.after(() => fs.rmSync(path.join(TEST_HOME, '.cache'), { recursive: true, force: true }));
  const webappRepo = makeGitProject(path.join(tmp, 'work', 'webapp'), 'acme-org/webapp', {
    setUp: false,
    withCommit: true,
  });

  for (const repo of [memGameRepo, memSubRepo, cacheRepo]) {
    const sWs = uniqueId();
    writeSwarm(envAppData, sWs, [{ text: `[#4] @dev-4 WORKSPACE_PATH: ${repo}` }]);
    invalidateStateSnapshotCache();
    assert.equal(listSwarms('', '').find((s) => s.id === sWs)?.repoRoot, repo);

    const sRd = uniqueId();
    writeSwarm(envAppData, sRd, [{ text: `[#4] coord_cli.py --repo-dir ${repo} prs` }]);
    invalidateStateSnapshotCache();
    assert.equal(listSwarms('', '').find((s) => s.id === sRd)?.repoRoot, repo);

    const sTr = uniqueId();
    writeSwarm(envAppData, sTr, []);
    writeTranscript(envAppData, sTr, [path.join(repo, 'README.md')]);
    invalidateStateSnapshotCache();
    assert.equal(listSwarms('', '').find((s) => s.id === sTr)?.repoRoot, repo);
  }

  const depPath = path.join(webappRepo, 'node_modules', 'dep', 'index.js');
  fs.mkdirSync(path.dirname(depPath), { recursive: true });
  fs.writeFileSync(depPath, 'export default 1;\n');

  const sTrNodeMod = uniqueId();
  writeSwarm(envAppData, sTrNodeMod, []);
  writeTranscript(envAppData, sTrNodeMod, [depPath]);
  invalidateStateSnapshotCache();
  assert.equal(listSwarms('', '').find((s) => s.id === sTrNodeMod)?.repoRoot, webappRepo);

  const sTrOrder = uniqueId();
  writeSwarm(envAppData, sTrOrder, []);
  writeTranscript(envAppData, sTrOrder, [depPath, path.join(realRepo, 'README.md')]);
  invalidateStateSnapshotCache();
  assert.equal(listSwarms('', '').find((s) => s.id === sTrOrder)?.repoRoot, webappRepo);

  // Ordinary message text STILL skips node_modules and memory as on main.
  const sOrdNodeMod = uniqueId();
  writeSwarm(envAppData, sOrdNodeMod, [{ text: `[#4] inspected ${depPath}` }]);
  invalidateStateSnapshotCache();
  assert.equal(listSwarms('', '').find((s) => s.id === sOrdNodeMod)?.repoRoot, '');
});

test('Review B4: a brain folder in HOME never turns HOME into a host app data folder', async (t) => {
  const homeBrain = path.join(TEST_HOME, 'brain');
  const homeGemini = path.join(TEST_HOME, '.gemini', 'host-app');
  const execDataDir = path.join(homeGemini, 'sidecar_data', 'swarm-coordinator', 'board', 'data');
  const codeDir = path.join(TEST_HOME, 'code');
  fs.mkdirSync(homeBrain, { recursive: true });
  fs.mkdirSync(path.join(homeGemini, 'brain'), { recursive: true });
  fs.mkdirSync(execDataDir, { recursive: true });
  t.after(() => {
    fs.rmSync(homeBrain, { recursive: true, force: true });
    fs.rmSync(path.join(TEST_HOME, '.gemini'), { recursive: true, force: true });
    fs.rmSync(codeDir, { recursive: true, force: true });
  });
  withEnvDataDir(t, execDataDir);

  const plainUnderHome = makeGitProject(path.join(codeDir, 'plain-lib'), 'acme-org/plain-lib', {
    setUp: false,
    withCommit: true,
  });
  const insideGemini = makeGitProject(
    path.join(homeGemini, 'brain', 'conv-b4', 'scratch'),
    'acme-org/scratch',
    { setUp: false, withCommit: true }
  );

  const sOk = uniqueId();
  writeSwarm(homeGemini, sOk, [{ text: `[#4] @dev-4 WORKSPACE_PATH: ${plainUnderHome}` }]);
  const sBad = uniqueId();
  writeSwarm(homeGemini, sBad, [{ text: `[#4] @dev-4 WORKSPACE_PATH: ${insideGemini}` }]);
  invalidateStateSnapshotCache();

  assert.equal(listSwarms('', '').find((s) => s.id === sOk)?.repoRoot, plainUnderHome);
  assert.equal(listSwarms('', '').find((s) => s.id === sBad)?.repoRoot, '');
  assert.equal(resolveWorkspaceRepoDir(plainUnderHome), plainUnderHome);
  assert.equal(resolveWorkspaceRepoDir(insideGemini), '');

  const lookup = await emptyLookup();
  const snap = buildFullState(
    { explicitRepoDir: plainUnderHome },
    null,
    { convLookup: lookup, noRefresh: true }
  );
  assert.equal(snap.projectUnknown, false);
  assert.equal(snap.activeRepoRoot, plainUnderHome);
  assert.equal(snap.dataWarnings.some((w) => w.kind === 'not_set_up' && w.level === 'info'), true);
});

test('Review B5: COORDINATOR_TARGET_REPO rejects an un-set-up host app data folder everywhere', async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coord-38-b5-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const envAppData = path.join(tmp, 'app-data');
  const execDataDir = path.join(envAppData, 'sidecar_data', 'swarm-coordinator', 'data');
  fs.mkdirSync(execDataDir, { recursive: true });
  fs.mkdirSync(path.join(envAppData, 'brain'), { recursive: true });
  withEnvDataDir(t, execDataDir);

  const appDataRepo = makeGitProject(
    path.join(envAppData, 'brain', 'conv-b5', 'uninit-repo'),
    'acme-org/uninit-repo',
    { setUp: false, withCommit: true }
  );
  const emptySwarm = uniqueId();
  writeSwarm(envAppData, emptySwarm, []);

  const prevTarget = process.env.COORDINATOR_TARGET_REPO;
  process.env.COORDINATOR_TARGET_REPO = appDataRepo;
  t.after(() => {
    if (prevTarget === undefined) delete process.env.COORDINATOR_TARGET_REPO;
    else process.env.COORDINATOR_TARGET_REPO = prevTarget;
    invalidateStateSnapshotCache();
  });

  invalidateStateSnapshotCache();
  assert.equal(listSwarms('', '').find((s) => s.id === emptySwarm)?.repoRoot, '');

  const lookup = await emptyLookup();
  const snap = buildFullState(
    { requestedSwarmId: emptySwarm },
    null,
    { convLookup: lookup, noRefresh: true }
  );
  assert.equal(snap.projectUnknown, true);
  assert.equal(snap.activeRepoRoot, '');
  assert.deepEqual(snap.dataWarnings, []);
});

test('Review B6: enclosing un-set-up git checkout above appData/.gemini is rejected unless init sets it up, while worker clones still resolve', (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coord-38-b6-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const outerHome = makeGitProject(TEST_HOME, 'acme-org/dotfiles', {
    setUp: false,
    withCommit: true,
  });
  t.after(() => {
    fs.rmSync(path.join(TEST_HOME, '.git'), { recursive: true, force: true });
    fs.rmSync(path.join(TEST_HOME, 'README.md'), { force: true });
    fs.rmSync(path.join(TEST_HOME, '.agents'), { recursive: true, force: true });
    fs.rmSync(path.join(TEST_HOME, '.gemini'), { recursive: true, force: true });
  });

  const appData = path.join(outerHome, '.gemini', 'host-app');
  const execDataDir = path.join(appData, 'sidecar_data', 'swarm-coordinator', 'board', 'data');
  const convDataDir = path.join(appData, 'brain', 'conv-b6');
  fs.mkdirSync(execDataDir, { recursive: true });
  fs.mkdirSync(path.join(convDataDir, 'scratch'), { recursive: true });
  withEnvDataDir(t, execDataDir);

  const repoA = makeGitProject(path.join(tmp, 'repo-a'), 'acme-org/repo-a', {
    setUp: true,
    withCommit: true,
  });

  const notesPath = path.join(convDataDir, 'scratch', 'notes.md');
  const skillPath = path.join(outerHome, '.gemini', 'config', 'plugins', 'some-plugin', 'skills', 'SKILL.md');
  const deletedWorkerFile = path.join(appData, 'worktrees', uniqueId(), 'swarm-dev-9', 'src', 'x.js');

  const checkSwarm = (msgs, trPaths, expected, msg) => {
    const id = uniqueId();
    writeSwarm(appData, id, msgs);
    if (trPaths) writeTranscript(appData, id, trPaths);
    invalidateStateSnapshotCache();
    assert.equal(listSwarms('', '').find((s) => s.id === id)?.repoRoot, expected, msg);
  };

  checkSwarm([{ text: `[#4] wrote ${notesPath}` }], null, '', 'ordinary text under D');
  checkSwarm([{ text: `[#4] read ${skillPath}` }], null, '', 'ordinary text under ~/.gemini');
  checkSwarm([{ text: `[#4] edited ${deletedWorkerFile}` }], null, '', 'deleted worker folder under appData');
  checkSwarm(
    [{ text: `[#4] read ${path.join(repoA, 'README.md')}` }, { text: `[#4] wrote ${notesPath}` }],
    null,
    repoA,
    'older message naming A wins over D'
  );
  checkSwarm([{ text: `[#4] @dev-4 WORKSPACE_PATH: ${convDataDir}` }], null, '', 'WORKSPACE_PATH: D');
  checkSwarm([], [notesPath], '', 'transcript path under D');
  checkSwarm([], [notesPath, path.join(repoA, 'README.md')], repoA, 'transcript D then A');

  assert.equal(resolveWorkspaceRepoDir(convDataDir), '');
  assert.equal(
    parseConversationProject({
      response: {
        conversationMetadata: {
          metadata: {
            workspaces: [{ workspaceFolderAbsoluteUri: `file://${convDataDir}` }],
            workspaceUris: [`file://${convDataDir}`],
          },
        },
      },
    }).folderRoot,
    ''
  );

  // Worker linked worktree and plain clone under appData pointing to repoA still resolve to repoA.
  const wtToA = path.join(appData, 'worktrees', uniqueId(), 'worker-wt');
  git(repoA, 'worktree', 'add', '-q', '-b', 'feat/b6-wt', wtToA);
  const cloneToA = path.join(appData, 'worktrees', uniqueId(), 'worker-clone');
  execFileSync('git', ['clone', '-q', repoA, cloneToA]);
  checkSwarm([{ text: `[#9] edited ${path.join(wtToA, 'README.md')}` }], null, repoA, 'worker worktree to A');
  checkSwarm([{ text: `[#9] @dev-9 WORKSPACE_PATH: ${cloneToA}` }], null, repoA, 'worker clone to A');

  // Once outer checkout is set up by init, paths under D resolve to outerHome.
  fs.mkdirSync(path.join(outerHome, '.agents', 'coordinator', 'runtime'), { recursive: true });
  checkSwarm([{ text: `[#5] wrote ${notesPath}` }], null, outerHome, 'ordinary text under D after init');
  checkSwarm([{ text: `[#5] @dev-5 WORKSPACE_PATH: ${convDataDir}` }], null, outerHome, 'WORKSPACE_PATH D after init');
  checkSwarm([], [notesPath], outerHome, 'transcript D after init');
  assert.equal(resolveWorkspaceRepoDir(convDataDir), outerHome);
});
