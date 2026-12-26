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

// Gate B behavioral tests for Issue #286:
// External-path non-coordinator swarms must not attach to the host project,
// render Stage 1 cards for that project, or write rows to board_ledger.jsonl.

import { TEST_HOME } from './_isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BOARD_DIR = path.join(REPO_ROOT, 'sidecars', 'board');
const {
  buildFullState,
  createConversationLookup,
  invalidateStateSnapshotCache,
  listSwarms,
  DEFAULT_COORDINATOR_CONFIG,
  SETTINGS_SCHEMA,
} = await import(path.join(BOARD_DIR, 'main.mjs'));
const {
  withHostProjects,
} = await import(path.join(BOARD_DIR, 'lib', 'discovery.mjs'));

let idSeq = 1;
function makeId(prefix = '2860') {
  const n = String(idSeq++).padStart(12, '0');
  return `${prefix}0000-0000-4000-8000-${n}`;
}

function git(cwd, ...args) {
  execFileSync('git', args, { cwd, stdio: 'pipe' });
}

function makeGitProject(dir, slug, { setUp = true, withCommit = false } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test User');
  git(dir, 'remote', 'add', 'origin', `https://github.com/${slug}.git`);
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

function makeInitOnlyProject(dir) {
  fs.mkdirSync(path.join(dir, '.agents', 'coordinator', 'runtime'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.agents', 'coordinator', 'coordinator.json'), '{}\n');
  return fs.realpathSync(dir);
}

function writeSwarm(appData, swarmId, { title = 'Ad-hoc Swarm', workers = {}, msgs = [] } = {}) {
  const sdir = path.join(appData, 'brain', swarmId, '.system_generated', 'swarm');
  fs.mkdirSync(sdir, { recursive: true });
  const members = {
    coordinator: { conversation_id: swarmId, role: 'coordinator', killed: false, wake_mode: 'waiting' },
    ...workers,
  };
  fs.writeFileSync(path.join(sdir, 'members.json'), JSON.stringify({ title, members }));
  const lines = msgs.map((m, idx) =>
    JSON.stringify({
      seq: idx + 1,
      time: m.time || '2026-12-01 10:00:00',
      agent: m.agent || 'coordinator',
      kind: m.kind || 'message',
      text: m.text || '',
    })
  );
  fs.writeFileSync(path.join(sdir, 'board.jsonl'), lines.length ? `${lines.join('\n')}\n` : '');
}

function writeTranscript(appData, convId, toolCalls = []) {
  const logDir = path.join(appData, 'brain', convId, '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const step = {
    step_index: 0,
    type: 'PLANNER_RESPONSE',
    created_at: '2026-12-01T10:00:05Z',
    tool_calls: toolCalls,
  };
  fs.writeFileSync(path.join(logDir, 'transcript.jsonl'), `${JSON.stringify(step)}\n`);
}

function hostAnswer(folder, slug, rootId) {
  return {
    response: {
      conversationMetadata: {
        metadata: {
          rootConversationId: rootId,
          workspaces: [
            {
              workspaceFolderAbsoluteUri: `file://${folder}`,
              repository: slug ? { computedName: slug } : undefined,
            },
          ],
          workspaceUris: [`file://${folder}`],
        },
      },
    },
  };
}

async function primedLookup(map) {
  const lookup = createConversationLookup({
    fetchMetadata: async (id) => {
      if (Object.hasOwn(map, id)) return map[id];
      throw new Error('unknown');
    },
  });
  for (const id of Object.keys(map)) {
    lookup.get(id);
    await lookup.settled();
  }
  return lookup;
}

test('#286 AC1: external working folders in messages (all written forms) and worker transcripts mark swarm workingElsewhere and skip host attachment', async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coord-286-ac1-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const appData = path.join(tmp, 'app-data');
  fs.mkdirSync(path.join(appData, 'brain'), { recursive: true });

  const hostRepo = makeGitProject(path.join(tmp, 'host-app'), 'acme-org/host-app', { withCommit: true });
  const siblingPrefixDir = path.join(tmp, 'host-app-other');
  const extDir = path.join(tmp, 'scratch-task');
  fs.mkdirSync(siblingPrefixDir, { recursive: true });
  fs.mkdirSync(extDir, { recursive: true });

  const writtenForms = [
    `[#701] @dev-701 WORKSPACE_PATH: ${extDir}`,
    `[#701] @dev-701 WORKSPACE_PATH: \`${extDir}\``,
    `[#701] @dev-701 WORKSPACE_PATH: "${extDir}"`,
    `[#701] @dev-701 **WORKSPACE_PATH:** ${extDir}`,
    `[#701] @dev-701 **WORKSPACE_PATH**: ${extDir}`,
    `[#701] @dev-701 **WORKSPACE_PATH:** \`${extDir}\``,
    `[#701] @dev-701 WORKSPACE_PATH: ${extDir}:42`,
    `[#701] @dev-701 --repo-dir ${extDir}`,
    `[#701] @dev-701 --repo-dir "${extDir}"`,
    `[#701] @dev-701 --repo=${extDir}`,
    `[#701] wrote ${path.join(extDir, 'app.py')}`,
    `[#701] @dev-701 WORKSPACE_PATH: ${siblingPrefixDir}`,
  ];

  const lookupMap = {};
  const msgSwarms = [];
  for (const text of writtenForms) {
    const id = makeId('2861');
    const workerId = makeId('2862');
    writeSwarm(appData, id, {
      workers: { 'dev-701': { conversation_id: workerId, role: 'dev', killed: false, wake_mode: 'working' } },
      msgs: [{ text }],
    });
    lookupMap[id] = hostAnswer(hostRepo, 'acme-org/host-app', id);
    msgSwarms.push({ id, text });
  }

  // Worker transcript ONLY (empty board messages), testing Path, TargetFile, and Cwd.
  const transcriptCases = [
    { label: 'Path', toolCall: { name: 'write_file', args: { Path: path.join(extDir, 'main.py') } } },
    { label: 'TargetFile', toolCall: { name: 'edit_file', args: { TargetFile: path.join(extDir, 'lib.py') } } },
    { label: 'Cwd', toolCall: { name: 'run_workflow', args: { Cwd: extDir } } },
  ];
  const trSwarms = [];
  for (const tc of transcriptCases) {
    const id = makeId('2863');
    const workerId = makeId('2864');
    writeSwarm(appData, id, {
      workers: { 'dev-701': { conversation_id: workerId, role: 'dev', killed: false, wake_mode: 'working' } },
      msgs: [],
    });
    writeTranscript(appData, workerId, [tc.toolCall]);
    lookupMap[id] = hostAnswer(hostRepo, 'acme-org/host-app', id);
    trSwarms.push({ id, label: tc.label });
  }

  const lookup = await primedLookup(lookupMap);
  const raw = listSwarms('', '', { appDataDirs: [appData], skipEnvRepo: true, cwd: null });
  const placed = withHostProjects(raw, lookup, [], { appDataDirs: [appData] });

  for (const { id, text } of msgSwarms) {
    const sw = placed.find((s) => s.id === id);
    assert.ok(sw, `swarm missing for ${text}`);
    assert.equal(sw.repoRoot, '', `must not attach host project for message form: ${text}`);
    assert.equal(sw.repoSlug, '', `must not set host repoSlug for message form: ${text}`);
    assert.equal(sw.workingElsewhere, true, `must mark workingElsewhere for message form: ${text}`);
  }

  for (const { id, label } of trSwarms) {
    const sw = placed.find((s) => s.id === id);
    assert.ok(sw, `swarm missing for transcript ${label}`);
    assert.equal(sw.repoRoot, '', `must not attach host project for worker transcript ${label}`);
    assert.equal(sw.workingElsewhere, true, `must mark workingElsewhere for worker transcript ${label}`);
  }
});

test('#286 AC2 & AC3: zero stated working folders or only ignored paths (PLUGIN_ROOT, appData, cache, relative args) still attach to host project at startup', async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coord-286-ac23-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const appData = path.join(tmp, 'app-data');
  fs.mkdirSync(path.join(appData, 'brain'), { recursive: true });
  const hostRepo = makeGitProject(path.join(tmp, 'host-wave'), 'acme-org/host-wave', { withCommit: true });

  // Startup wave: zero paths anywhere, before first transition.
  const startupId = makeId('2865');
  const startupDev = makeId('2866');
  writeSwarm(appData, startupId, {
    title: 'Startup Wave #15',
    workers: { 'dev-15': { conversation_id: startupDev, role: 'dev', killed: false, wake_mode: 'working' } },
    msgs: [{ kind: 'brief', text: '[#15] @dev-15 Start Gate A plan' }],
  });

  // Wave mentioning only skill/plugin files, appData scratch, cache, node_modules, system/local bins, and relative repo flags.
  const ignoredOnlyId = makeId('2867');
  const ignoredDev = makeId('2868');
  const appScratch = path.join(appData, 'brain', ignoredOnlyId, 'scratch', 'plan.md');
  fs.mkdirSync(path.dirname(appScratch), { recursive: true });
  fs.writeFileSync(appScratch, '# plan\n');
  const cachePath = path.join(TEST_HOME, '.cache', 'pip', 'http');
  const nodeModPath = path.join(tmp, 'pkg', 'node_modules', 'foo', 'index.js');
  const localBinPath = path.join(TEST_HOME, '.local', 'bin', 'tool');
  writeSwarm(appData, ignoredOnlyId, {
    title: 'Ignored-Paths Wave #16',
    workers: { 'dev-16': { conversation_id: ignoredDev, role: 'dev', killed: false, wake_mode: 'working' } },
    msgs: [
      {
        kind: 'brief',
        text: `[#16] @dev-16 Read ${path.join(REPO_ROOT, 'skills', 'coordinator', 'SKILL.md')}, ${appScratch}, ${cachePath}, ${nodeModPath}, ${localBinPath}, /google/bin/tool, and run /usr/bin/python3 --repo acme-org/host-wave --repo-dir .`,
      },
    ],
  });
  writeTranscript(appData, ignoredOnlyId, [
    { name: 'read_file', args: { Path: path.join(REPO_ROOT, 'skills', 'coordinator', 'SKILL.md') } },
    { name: 'read_file', args: { Path: appScratch } },
  ]);
  writeTranscript(appData, ignoredDev, [
    { name: 'read_file', args: { Path: path.join(TEST_HOME, '.gemini', 'config', 'skills', 'guide.md') } },
  ]);

  const lookup = await primedLookup({
    [startupId]: hostAnswer(hostRepo, 'acme-org/host-wave', startupId),
    [ignoredOnlyId]: hostAnswer(hostRepo, 'acme-org/host-wave', ignoredOnlyId),
  });
  const raw = listSwarms('', '', { appDataDirs: [appData], skipEnvRepo: true, cwd: null });
  const placed = withHostProjects(raw, lookup, [], { appDataDirs: [appData] });

  for (const id of [startupId, ignoredOnlyId]) {
    const sw = placed.find((s) => s.id === id);
    assert.ok(sw, `expected swarm ${id}`);
    assert.equal(sw.repoRoot, hostRepo, `swarm ${id} must attach to hostRepo`);
    assert.equal(sw.repoSlug, 'acme-org/host-wave');
    assert.ok(!sw.workingElsewhere, `swarm ${id} must not be marked workingElsewhere`);
  }

  // Startup wave renders on the board right at startup before its first transition.
  const snap = buildFullState(
    { currentConvId: startupId, explicitRepoDir: hostRepo },
    null,
    { appDataDirs: [appData], convLookup: lookup, noRefresh: true }
  );
  assert.equal(snap.projectUnknown, false);
  assert.equal(snap.activeRepoRoot, hostRepo);
  assert.equal(snap.swarm?.id, startupId);
  assert.ok(
    snap.tickets.some((tk) => tk.issue === 15),
    'startup Coordinator wave must render Stage 1 card #15 before first transition'
  );
});

test('#286 AC4: any stated path in host project or one of its worktrees attaches even alongside external paths', async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coord-286-ac4-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const appData = path.join(tmp, 'app-data');
  fs.mkdirSync(path.join(appData, 'brain'), { recursive: true });

  const extDir = path.join(tmp, 'scratch-ext');
  fs.mkdirSync(extDir, { recursive: true });

  // Non-git init-only host project: inferRepoRootFromSwarm returns '' even for paths inside it.
  const initHost = makeInitOnlyProject(path.join(tmp, 'init-host'));
  const initSibling = path.join(tmp, 'init-host-other');
  fs.mkdirSync(initSibling, { recursive: true });

  const insideInitId = makeId('2869');
  const insideInitDev = makeId('286a');
  writeSwarm(appData, insideInitId, {
    workers: { 'dev-21': { conversation_id: insideInitDev, role: 'dev', killed: false, wake_mode: 'working' } },
    msgs: [{ text: `[#21] wrote temp output ${path.join(extDir, 'out.txt')}` }],
  });
  writeTranscript(appData, insideInitDev, [
    { name: 'edit_file', args: { Path: path.join(initHost, 'src', 'app.js') } },
  ]);

  const siblingOnlyId = makeId('286b');
  writeSwarm(appData, siblingOnlyId, {
    workers: { 'dev-22': { conversation_id: makeId('286c'), role: 'dev', killed: false, wake_mode: 'working' } },
    msgs: [{ text: `[#22] @dev-22 WORKSPACE_PATH: ${initSibling}` }],
  });

  // Host git project with a sibling linked worktree: uncreated file inside the worktree alongside /tmp.
  // Because WORKSPACE_PATH points to a non-existent file inside siblingWt, scanBoardMsgsForRepoRoot's
  // mustExist check leaves inferred repoRoot === '' while withHostProjects still sees it is inside siblingWt.
  const hostGit = makeGitProject(path.join(tmp, 'work', 'host-git'), 'acme-org/host-git', { withCommit: true });
  const siblingWt = path.join(tmp, 'work', 'wt-23');
  git(hostGit, 'worktree', 'add', '-q', '-b', 'feat/23-wt', siblingWt);
  const siblingWtPrefixDir = `${siblingWt}-other`;
  fs.mkdirSync(siblingWtPrefixDir, { recursive: true });

  const wtSwarmId = makeId('286d');
  const wtDevId = makeId('286e');
  writeSwarm(appData, wtSwarmId, {
    workers: { 'dev-23': { conversation_id: wtDevId, role: 'dev', killed: false, wake_mode: 'working' } },
    msgs: [
      {
        text: `[#23] @dev-23 WORKSPACE_PATH: ${path.join(siblingWt, 'src', 'new-file.mjs')} temp=${path.join(extDir, 'scratch.log')}`,
      },
    ],
  });

  const wtSiblingPrefixId = makeId('286f');
  writeSwarm(appData, wtSiblingPrefixId, {
    workers: { 'dev-24': { conversation_id: makeId('2870'), role: 'dev', killed: false, wake_mode: 'working' } },
    msgs: [{ text: `[#24] @dev-24 WORKSPACE_PATH: ${siblingWtPrefixDir}` }],
  });

  const lookup = await primedLookup({
    [insideInitId]: hostAnswer(initHost, '', insideInitId),
    [siblingOnlyId]: hostAnswer(initHost, '', siblingOnlyId),
    [wtSwarmId]: hostAnswer(hostGit, 'acme-org/host-git', wtSwarmId),
    [wtSiblingPrefixId]: hostAnswer(hostGit, 'acme-org/host-git', wtSiblingPrefixId),
  });

  const raw = listSwarms('', '', { appDataDirs: [appData], skipEnvRepo: true, cwd: null });
  // Verify precondition: wtSwarmId really had empty inferred repoRoot before withHostProjects.
  assert.equal(raw.find((s) => s.id === wtSwarmId)?.repoRoot, '');
  const placed = withHostProjects(raw, lookup, [], { appDataDirs: [appData] });

  const swInsideInit = placed.find((s) => s.id === insideInitId);
  assert.equal(swInsideInit?.repoRoot, initHost, 'path inside init-only host project must attach');
  assert.ok(!swInsideInit?.workingElsewhere);

  const swSibling = placed.find((s) => s.id === siblingOnlyId);
  assert.equal(swSibling?.repoRoot, '', 'sibling-prefix dir must not match init-host');
  assert.equal(swSibling?.workingElsewhere, true);

  const swWt = placed.find((s) => s.id === wtSwarmId);
  assert.equal(swWt?.repoRoot, hostGit, 'on-disk swarm stating path inside host git worktree must attach');
  assert.ok(!swWt?.workingElsewhere);

  const swWtPrefix = placed.find((s) => s.id === wtSiblingPrefixId);
  assert.equal(swWtPrefix?.repoRoot, '', 'sibling-prefix worktree dir must not match siblingWt');
  assert.equal(swWtPrefix?.workingElsewhere, true);
});

test('#286 AC5: workingElsewhere swarm writes zero board_ledger.jsonl rows, makes zero Stage 1 cards across views, and detaches after startup when worker states external path', async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coord-286-ac5-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const appData = path.join(tmp, 'app-data');
  fs.mkdirSync(path.join(appData, 'brain'), { recursive: true });
  const hostRepo = makeGitProject(path.join(tmp, 'host-clean'), 'acme-org/host-clean', { withCommit: true });
  const extDir = path.join(tmp, 'ext-scratch');
  fs.mkdirSync(extDir, { recursive: true });

  const ledgerPath = path.join(hostRepo, '.agents', 'coordinator', 'runtime', 'board_ledger.jsonl');
  const extSwarmId = makeId('286e');
  const extWorkerId = makeId('286f');
  const outsiderConv = makeId('2870');

  writeSwarm(appData, extSwarmId, {
    title: 'Ad-hoc External Tasks',
    workers: {
      'dev-701': { conversation_id: extWorkerId, role: 'dev', killed: false, wake_mode: 'working' },
    },
    msgs: [
      { kind: 'brief', text: `[#701] @dev-701 Run scratch script in WORKSPACE_PATH: ${extDir}` },
      { agent: 'dev-701', text: '[#701] DONE' },
    ],
  });
  writeTranscript(appData, extWorkerId, [
    { name: 'write_file', args: { Path: path.join(extDir, 'task.py') } },
  ]);

  const lookup = await primedLookup({
    [extSwarmId]: hostAnswer(hostRepo, 'acme-org/host-clean', extSwarmId),
    [outsiderConv]: hostAnswer(hostRepo, 'acme-org/host-clean', outsiderConv),
  });
  const opts = { appDataDirs: [appData], convLookup: lookup, noRefresh: true };

  // View 1: Another chat in hostRepo.
  const snapOther = buildFullState({ currentConvId: outsiderConv, explicitRepoDir: hostRepo }, null, opts);
  assert.equal(snapOther.activeRepoRoot, hostRepo);
  assert.equal(snapOther.swarm, null, 'workingElsewhere swarm must not attach to hostRepo');
  assert.deepEqual(snapOther.tickets, []);
  assert.equal(fs.existsSync(ledgerPath), false, 'must not write board_ledger.jsonl from other chat');

  // View 2: External swarm's OWN coordinator chat pinned to hostRepo workspace.
  const snapCoord = buildFullState({ currentConvId: extSwarmId, explicitRepoDir: hostRepo }, null, opts);
  assert.deepEqual(snapCoord.tickets, [], 'must not render Stage 1 cards for host project from coordinator chat');
  assert.equal(fs.existsSync(ledgerPath), false, 'must not write board_ledger.jsonl from coordinator chat');
  const noLookupAfterCoord = withHostProjects(
    listSwarms('', '', { appDataDirs: [appData], skipEnvRepo: true, cwd: null }),
    null,
    [],
    { appDataDirs: [appData] }
  ).find((s) => s.id === extSwarmId);
  assert.equal(noLookupAfterCoord?.repoRoot, '', 'must not retain hostRepo in memory for external swarm');

  // View 3: Explicitly selected via requestedSwarmId.
  const snapRequested = buildFullState(
    { requestedSwarmId: extSwarmId, currentConvId: outsiderConv, explicitRepoDir: hostRepo },
    null,
    opts
  );
  assert.equal(snapRequested.activeRepoRoot, '');
  assert.equal(snapRequested.projectUnknown, true);
  assert.deepEqual(snapRequested.tickets, [], 'workingElsewhere swarm must emit zero Stage 1 cards even when requested');
  assert.equal(fs.existsSync(ledgerPath), false, 'must not write board_ledger.jsonl when explicitly selected');

  // Dynamic transition: starts with 0 stated paths (attached at startup), then worker writes external path to transcript.
  const dynSwarmId = makeId('2871');
  const dynWorkerId = makeId('2872');
  writeSwarm(appData, dynSwarmId, {
    title: 'Late External Swarm',
    workers: {
      'dev-702': { conversation_id: dynWorkerId, role: 'dev', killed: false, wake_mode: 'working' },
    },
    msgs: [],
  });
  const dynLookup = await primedLookup({
    [dynSwarmId]: hostAnswer(hostRepo, 'acme-org/host-clean', dynSwarmId),
  });
  const firstPlaced = withHostProjects(
    listSwarms('', '', { appDataDirs: [appData], skipEnvRepo: true, cwd: null }),
    dynLookup,
    [],
    { appDataDirs: [appData] }
  ).find((s) => s.id === dynSwarmId);
  assert.equal(firstPlaced?.repoRoot, hostRepo, 'at startup with 0 paths, swarm attaches to hostRepo');

  // Now worker writes an external path to its transcript only (members.json and board.jsonl unchanged!).
  writeTranscript(appData, dynWorkerId, [
    { name: 'write_file', args: { Path: path.join(extDir, 'late.py') } },
  ]);
  invalidateStateSnapshotCache();
  const secondPlaced = withHostProjects(
    listSwarms('', '', { appDataDirs: [appData], skipEnvRepo: true, cwd: null }),
    dynLookup,
    [],
    { appDataDirs: [appData] }
  ).find((s) => s.id === dynSwarmId);
  assert.equal(secondPlaced?.repoRoot, '', 'worker transcript external path must detach swarm and invalidate summary cache');
  assert.equal(secondPlaced?.workingElsewhere, true);
  const noLookupAfterDetach = withHostProjects(
    listSwarms('', '', { appDataDirs: [appData], skipEnvRepo: true, cwd: null }),
    null,
    [],
    { appDataDirs: [appData] }
  ).find((s) => s.id === dynSwarmId);
  assert.equal(noLookupAfterDetach?.repoRoot, '', 'host-placed memory must not re-attach detached external swarm');

  const dynSnap = buildFullState(
    { currentConvId: dynSwarmId, explicitRepoDir: hostRepo },
    null,
    { appDataDirs: [appData], convLookup: dynLookup, noRefresh: true }
  );
  assert.deepEqual(dynSnap.tickets, []);
  assert.equal(fs.existsSync(ledgerPath), false);
});

test('#286 AC6: no new settings or opt-out switch added for external swarms', () => {
  const keys = [...Object.keys(DEFAULT_COORDINATOR_CONFIG), ...Object.keys(SETTINGS_SCHEMA)];
  for (const k of keys) {
    assert.doesNotMatch(
      k,
      /external|opt.?out|ignore.?swarm|working.?elsewhere/i,
      `unexpected opt-out setting added: ${k}`
    );
  }
});

test('#286 Round 1 B1: relative paths with /tmp/, web URLs with /workspace/, and quoted host folders with spaces stay attached', async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coord-286-b1-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const appData = path.join(tmp, 'app-data');
  fs.mkdirSync(path.join(appData, 'brain'), { recursive: true });
  const hostRepo = makeGitProject(path.join(tmp, 'host-b1'), 'acme-org/host-b1', { withCommit: true });
  const spacedHost = makeInitOnlyProject(path.join(tmp, 'host app'));

  const relId = makeId('28b1');
  const urlId = makeId('28b2');
  const spacedId = makeId('28b3');
  writeSwarm(appData, relId, {
    workers: { 'dev-701': { conversation_id: makeId('28b4'), role: 'dev', killed: false, wake_mode: 'working' } },
    msgs: [{ kind: 'brief', text: '[#701] @dev-701 Look at tests/tmp/example.js' }],
  });
  writeSwarm(appData, urlId, {
    workers: { 'dev-701': { conversation_id: makeId('28b5'), role: 'dev', killed: false, wake_mode: 'working' } },
    msgs: [{ kind: 'brief', text: '[#701] @dev-701 See https://example.com/workspace/docs' }],
  });
  writeSwarm(appData, spacedId, {
    workers: { 'dev-701': { conversation_id: makeId('28b6'), role: 'dev', killed: false, wake_mode: 'working' } },
    msgs: [{ kind: 'brief', text: `[#701] @dev-701 WORKSPACE_PATH: "${spacedHost}"` }],
  });

  const lookup = await primedLookup({
    [relId]: hostAnswer(hostRepo, 'acme-org/host-b1', relId),
    [urlId]: hostAnswer(hostRepo, 'acme-org/host-b1', urlId),
    [spacedId]: hostAnswer(spacedHost, '', spacedId),
  });
  const raw = listSwarms('', '', { appDataDirs: [appData], skipEnvRepo: true, cwd: null });
  const placed = withHostProjects(raw, lookup, [], { appDataDirs: [appData] });

  for (const [id, expectedRoot, label] of [
    [relId, hostRepo, 'relative tests/tmp/example.js'],
    [urlId, hostRepo, 'web URL /workspace/docs'],
    [spacedId, spacedHost, 'quoted spaced host folder'],
  ]) {
    const sw = placed.find((s) => s.id === id);
    assert.equal(sw?.repoRoot, expectedRoot, `${label} must stay attached to host project`);
    assert.ok(!sw?.workingElsewhere, `${label} must not be marked workingElsewhere`);
    const snap = buildFullState(
      { currentConvId: id, explicitRepoDir: expectedRoot },
      null,
      { appDataDirs: [appData], convLookup: lookup, noRefresh: true }
    );
    assert.equal(snap.swarm?.id, id, `${label} must remain selected`);
    assert.ok(snap.tickets.some((tk) => tk.issue === 701), `${label} must keep card #701`);
  }
});

test('#286 Round 1 B2: placement scans beyond 24 transcript steps and beyond 16 member entries in both directions', async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coord-286-b2-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const appData = path.join(tmp, 'app-data');
  fs.mkdirSync(path.join(appData, 'brain'), { recursive: true });
  const hostRepo = makeGitProject(path.join(tmp, 'host-b2'), 'acme-org/host-b2', { withCommit: true });
  const extDir = path.join(tmp, 'ext-b2');
  fs.mkdirSync(extDir, { recursive: true });
  const ledgerPath = path.join(hostRepo, '.agents', 'coordinator', 'runtime', 'board_ledger.jsonl');

  const writeSteps = (convId, steps) => {
    const logDir = path.join(appData, 'brain', convId, '.system_generated', 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(
      path.join(logDir, 'transcript.jsonl'),
      `${steps.map((s, i) => JSON.stringify({ step_index: i, created_at: '2026-12-01T10:00:05Z', ...s })).join('\n')}\n`
    );
  };
  const pathlessTail = (count) =>
    Array.from({ length: count }, (_, idx) => ({
      type: 'PLANNER_RESPONSE',
      content: `Thinking step ${idx}`,
      tool_calls: [{ name: 'read_board', args: {} }],
    }));

  // Direction 1a: 1 external write_file followed by 25 pathless steps.
  const longTrSwarm = makeId('28c1');
  const longTrDev = makeId('28c2');
  writeSwarm(appData, longTrSwarm, {
    workers: { 'dev-701': { conversation_id: longTrDev, role: 'dev', killed: false, wake_mode: 'working' } },
    msgs: [],
  });
  writeSteps(longTrDev, [
    { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'write_file', args: { Path: path.join(extDir, 'old.py') } }] },
    ...pathlessTail(25),
  ]);

  // Direction 1b: Live worker placed after coordinator + 15 killed workers (17th entry).
  const manyWorkersSwarm = makeId('28c3');
  const lateWorkerConv = makeId('28c4');
  const members17 = {};
  for (let i = 1; i <= 15; i++) {
    members17[`dev-${i}`] = { conversation_id: makeId('28c5'), role: 'dev', killed: true };
  }
  members17['dev-701'] = { conversation_id: lateWorkerConv, role: 'dev', killed: false, wake_mode: 'working' };
  writeSwarm(appData, manyWorkersSwarm, { workers: members17, msgs: [] });
  writeTranscript(appData, lateWorkerConv, [
    { name: 'write_file', args: { Path: path.join(extDir, 'late-worker.py') } },
  ]);

  // Direction 2: External brief + late 17th worker with host path followed by 25 pathless steps -> attaches to host!
  const hostLateSwarm = makeId('28c6');
  const hostLateDev = makeId('28c7');
  const membersHost17 = {};
  for (let i = 1; i <= 15; i++) {
    membersHost17[`dev-${i}`] = { conversation_id: makeId('28c8'), role: 'dev', killed: true };
  }
  membersHost17['dev-702'] = { conversation_id: hostLateDev, role: 'dev', killed: false, wake_mode: 'working' };
  const initHost = makeInitOnlyProject(path.join(tmp, 'init-b2'));
  writeSwarm(appData, hostLateSwarm, {
    workers: membersHost17,
    msgs: [{ kind: 'brief', text: `[#702] @dev-702 temp WORKSPACE_PATH: ${extDir}` }],
  });
  writeSteps(hostLateDev, [
    { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { Path: path.join(initHost, 'src', 'app.js') } }] },
    ...pathlessTail(25),
  ]);

  const lookup = await primedLookup({
    [longTrSwarm]: hostAnswer(hostRepo, 'acme-org/host-b2', longTrSwarm),
    [manyWorkersSwarm]: hostAnswer(hostRepo, 'acme-org/host-b2', manyWorkersSwarm),
    [hostLateSwarm]: hostAnswer(initHost, '', hostLateSwarm),
  });
  const placed = withHostProjects(
    listSwarms('', '', { appDataDirs: [appData], skipEnvRepo: true, cwd: null }),
    lookup,
    [],
    { appDataDirs: [appData] }
  );

  for (const [id, label] of [
    [longTrSwarm, 'external write_file >24 steps ago'],
    [manyWorkersSwarm, 'external 17th member after 15 killed workers'],
  ]) {
    const sw = placed.find((s) => s.id === id);
    assert.equal(sw?.repoRoot, '', `${label} must not attach to hostRepo`);
    assert.equal(sw?.workingElsewhere, true, `${label} must mark workingElsewhere`);
    const snap = buildFullState(
      { currentConvId: id, explicitRepoDir: hostRepo },
      null,
      { appDataDirs: [appData], convLookup: lookup, noRefresh: true }
    );
    assert.deepEqual(snap.tickets, [], `${label} must produce zero cards`);
  }
  assert.equal(fs.existsSync(ledgerPath), false, 'neither external swarm may write board_ledger.jsonl');

  const swHostLate = placed.find((s) => s.id === hostLateSwarm);
  assert.equal(swHostLate?.repoRoot, initHost, 'late 17th worker with host path >24 steps ago must attach to host');
  assert.ok(!swHostLate?.workingElsewhere);
});

test('#286 Round 1 B3: warm default 5s listSwarmsCache revalidates host fallback before writing cards or ledger rows', async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coord-286-b3-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const defaultAppData = path.join(TEST_HOME, '.gemini', 'host-app');
  const swarmId = makeId('28d1');
  const workerId = makeId('28d2');
  const swarmBrainDir = path.join(defaultAppData, 'brain', swarmId);
  const workerBrainDir = path.join(defaultAppData, 'brain', workerId);
  t.after(() => {
    fs.rmSync(swarmBrainDir, { recursive: true, force: true });
    fs.rmSync(workerBrainDir, { recursive: true, force: true });
    invalidateStateSnapshotCache();
  });

  const hostRepo = makeGitProject(path.join(tmp, 'host-b3'), 'acme-org/host-b3', { withCommit: true });
  const extDir = path.join(tmp, 'ext-b3');
  fs.mkdirSync(extDir, { recursive: true });
  const ledgerPath = path.join(hostRepo, '.agents', 'coordinator', 'runtime', 'board_ledger.jsonl');

  writeSwarm(defaultAppData, swarmId, {
    title: 'Warm Cache External Swarm',
    workers: { 'dev-701': { conversation_id: workerId, role: 'dev', killed: false, wake_mode: 'working' } },
    msgs: [],
  });
  const lookup = await primedLookup({
    [swarmId]: hostAnswer(hostRepo, 'acme-org/host-b3', swarmId),
  });

  // Prime the default 5-second listSwarmsCache and nativeBrainScanCache with 0 paths (no custom opts).
  invalidateStateSnapshotCache();
  const warmPlaced = withHostProjects(listSwarms(swarmId, hostRepo), lookup).find((s) => s.id === swarmId);
  assert.equal(warmPlaced?.repoRoot, hostRepo, 'precondition: warm default listing attaches at startup');

  // Now write an external path to the worker transcript WITHOUT manually invalidating any cache.
  writeTranscript(defaultAppData, workerId, [
    { name: 'write_file', args: { Path: path.join(extDir, 'late-warm.py') } },
  ]);

  // Call buildFullState with NO custom appDataDirs (hits the warm 5s listSwarmsCache!).
  const snap = buildFullState(
    { currentConvId: swarmId, explicitRepoDir: hostRepo },
    null,
    { convLookup: lookup, noRefresh: true }
  );
  assert.equal(snap.activeRepoRoot, '', 'host fallback must revalidate and detach on warm cache');
  assert.deepEqual(snap.tickets, [], 'warm cache must not emit Stage 1 card #701');
  assert.equal(fs.existsSync(ledgerPath), false, 'warm cache must not write board_ledger.jsonl');
});

test('#286 Round 1 B4: host placement clears inferred flag so subsequent external detach + lookup loss does not reattach', async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coord-286-b4-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const appData = path.join(tmp, 'app-data');
  fs.mkdirSync(path.join(appData, 'brain'), { recursive: true });
  const projA = makeGitProject(path.join(tmp, 'proj-a'), 'acme-org/proj-a', { withCommit: true });
  const projB = makeGitProject(path.join(tmp, 'proj-b'), 'acme-org/proj-b', { withCommit: true });
  const extDir = path.join(tmp, 'ext-b4');
  fs.mkdirSync(extDir, { recursive: true });
  const ledgerB = path.join(projB, '.agents', 'coordinator', 'runtime', 'board_ledger.jsonl');

  const swarmId = makeId('28e1');
  const workerId = makeId('28e2');
  writeSwarm(appData, swarmId, {
    workers: { 'dev-701': { conversation_id: workerId, role: 'dev', killed: false, wake_mode: 'working' } },
    msgs: [],
  });

  // 1. Infer projA from worker transcript.
  writeTranscript(appData, workerId, [{ name: 'read_file', args: { Path: path.join(projA, 'README.md') } }]);
  const lookupB = await primedLookup({ [swarmId]: hostAnswer(projB, 'acme-org/proj-b', swarmId) });
  const step1 = withHostProjects(
    listSwarms('', '', { appDataDirs: [appData], skipEnvRepo: true, cwd: null }),
    lookupB,
    [],
    { appDataDirs: [appData] }
  ).find((s) => s.id === swarmId);
  assert.equal(step1?.repoRoot, projA);

  // 2. Replace transcript with an empty step and host-place the swarm in projB.
  writeTranscript(appData, workerId, []);
  const step2 = withHostProjects(
    listSwarms('', '', { appDataDirs: [appData], skipEnvRepo: true, cwd: null }),
    lookupB,
    [],
    { appDataDirs: [appData] }
  ).find((s) => s.id === swarmId);
  assert.equal(step2?.repoRoot, projB);

  // 3. Rewrite transcript with only an external path -> host lookup marks workingElsewhere.
  writeTranscript(appData, workerId, [{ name: 'write_file', args: { Path: path.join(extDir, 'out.py') } }]);
  const step3 = withHostProjects(
    listSwarms('', '', { appDataDirs: [appData], skipEnvRepo: true, cwd: null }),
    lookupB,
    [],
    { appDataDirs: [appData] }
  ).find((s) => s.id === swarmId);
  assert.equal(step3?.repoRoot, '');
  assert.equal(step3?.workingElsewhere, true);

  // 4. Lookup becomes unavailable -> must NOT reattach to projB or write ticket #701 there.
  const emptyLookup = await primedLookup({});
  const step4 = withHostProjects(
    listSwarms('', '', { appDataDirs: [appData], skipEnvRepo: true, cwd: null }),
    emptyLookup,
    [],
    { appDataDirs: [appData] }
  ).find((s) => s.id === swarmId);
  assert.equal(step4?.repoRoot, '', 'lookup loss after root change + external detach must not reattach to projB');

  const snap4 = buildFullState(
    { requestedSwarmId: swarmId },
    null,
    { appDataDirs: [appData], convLookup: emptyLookup, noRefresh: true }
  );
  assert.equal(snap4.activeRepoRoot, '');
  assert.equal(fs.existsSync(ledgerB), false, 'must not write synthetic #701 row into projB ledger');
});

test('#286 Round 2 B1: URL query params (?next=/workspace/docs) are ignored and file:// host URIs still attach', async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coord-286-r2b1-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const appData = path.join(tmp, 'app-data');
  fs.mkdirSync(path.join(appData, 'brain'), { recursive: true });
  const hostRepo = makeGitProject(path.join(tmp, 'host-r2b1'), 'acme-org/host-r2b1', { withCommit: true });
  const extDir = path.join(tmp, 'ext-r2b1');
  fs.mkdirSync(extDir, { recursive: true });

  const queryUrlId = makeId('28f1');
  const fileUriId = makeId('28f2');
  writeSwarm(appData, queryUrlId, {
    workers: { 'dev-701': { conversation_id: makeId('28f3'), role: 'dev', killed: false, wake_mode: 'working' } },
    msgs: [{ kind: 'brief', text: '[#701] @dev-701 See https://example.org/?next=/workspace/docs' }],
  });
  writeSwarm(appData, fileUriId, {
    workers: { 'dev-701': { conversation_id: makeId('28f4'), role: 'dev', killed: false, wake_mode: 'working' } },
    msgs: [{ kind: 'brief', text: `[#701] @dev-701 Working at file://${hostRepo} temp=${extDir}` }],
  });

  const lookup = await primedLookup({
    [queryUrlId]: hostAnswer(hostRepo, 'acme-org/host-r2b1', queryUrlId),
    [fileUriId]: hostAnswer(hostRepo, 'acme-org/host-r2b1', fileUriId),
  });
  const placed = withHostProjects(
    listSwarms('', '', { appDataDirs: [appData], skipEnvRepo: true, cwd: null }),
    lookup,
    [],
    { appDataDirs: [appData] }
  );

  for (const [id, label] of [
    [queryUrlId, 'URL with query param ?next=/workspace/docs'],
    [fileUriId, 'local file:// host URI alongside external temp'],
  ]) {
    const sw = placed.find((s) => s.id === id);
    assert.equal(sw?.repoRoot, hostRepo, `${label} must attach to hostRepo`);
    assert.ok(!sw?.workingElsewhere, `${label} must not be marked workingElsewhere`);
  }
});

test('#286 Round 2 B2: >256 distinct external transcript reads before host write beyond 128 KiB tail still match host, and truncated evidence never marks workingElsewhere', async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coord-286-r2b2-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const appData = path.join(tmp, 'app-data');
  fs.mkdirSync(path.join(appData, 'brain'), { recursive: true });
  const initHost = makeInitOnlyProject(path.join(tmp, 'init-r2b2'));
  const extDir = path.join(tmp, 'ext-r2b2');
  fs.mkdirSync(extDir, { recursive: true });

  const swarmId = makeId('28f5');
  const devId = makeId('28f6');
  writeSwarm(appData, swarmId, {
    workers: { 'dev-701': { conversation_id: devId, role: 'dev', killed: false, wake_mode: 'working' } },
    msgs: [{ kind: 'brief', text: `[#701] @dev-701 temp WORKSPACE_PATH: ${extDir}` }],
  });
  const logDir = path.join(appData, 'brain', devId, '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const steps = [];
  for (let i = 0; i < 270; i++) {
    steps.push({
      step_index: i,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-01T10:00:05Z',
      tool_calls: [{ name: 'read_file', args: { Path: path.join(extDir, `f-${i}.txt`) } }],
    });
  }
  steps.push({
    step_index: 270,
    type: 'PLANNER_RESPONSE',
    created_at: '2026-12-01T10:00:06Z',
    tool_calls: [{ name: 'write_file', args: { Path: path.join(initHost, 'src', 'app.js') } }],
  });
  const pad = 'x'.repeat(1050);
  for (let i = 0; i < 140; i++) {
    steps.push({
      step_index: 271 + i,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-01T10:00:07Z',
      content: pad,
      tool_calls: [{ name: 'read_board', args: {} }],
    });
  }
  fs.writeFileSync(path.join(logDir, 'transcript.jsonl'), `${steps.map((s) => JSON.stringify(s)).join('\n')}\n`);

  const lookup = await primedLookup({ [swarmId]: hostAnswer(initHost, '', swarmId) });
  const placed = withHostProjects(
    listSwarms('', '', { appDataDirs: [appData], skipEnvRepo: true, cwd: null }),
    lookup,
    [],
    { appDataDirs: [appData] }
  ).find((s) => s.id === swarmId);
  assert.equal(placed?.repoRoot, initHost, 'host write after 270 distinct external reads beyond 128 KiB tail must still attach');
  assert.ok(!placed?.workingElsewhere);

  // Oversized skipped transcript line marks evidence incomplete so partial scan never sets workingElsewhere.
  const truncId = makeId('28f7');
  const truncDev = makeId('28f8');
  writeSwarm(appData, truncId, {
    workers: { 'dev-701': { conversation_id: truncDev, role: 'dev', killed: false, wake_mode: 'working' } },
    msgs: [{ kind: 'brief', text: `[#701] @dev-701 temp WORKSPACE_PATH: ${extDir}` }],
  });
  const truncLogDir = path.join(appData, 'brain', truncDev, '.system_generated', 'logs');
  fs.mkdirSync(truncLogDir, { recursive: true });
  const hugeLine = JSON.stringify({
    step_index: 0,
    type: 'PLANNER_RESPONSE',
    content: 'a'.repeat(5 * 1024 * 1024),
    tool_calls: [{ name: 'write_file', args: { Path: path.join(initHost, 'src', 'hidden.js') } }],
  });
  fs.writeFileSync(path.join(truncLogDir, 'transcript.jsonl'), `${hugeLine}\n`);
  const truncLookup = await primedLookup({ [truncId]: hostAnswer(initHost, '', truncId) });
  const placedTrunc = withHostProjects(
    listSwarms('', '', { appDataDirs: [appData], skipEnvRepo: true, cwd: null }),
    truncLookup,
    [],
    { appDataDirs: [appData] }
  ).find((s) => s.id === truncId);
  assert.equal(placedTrunc?.repoRoot, initHost, 'incomplete transcript scan must fail safe and never mark workingElsewhere');
  assert.ok(!placedTrunc?.workingElsewhere);
});

test('#286 Round 2 B3: warm cache revalidation re-reads fresh members.json when a newly added worker holds the external path', async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coord-286-r2b3-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const defaultAppData = path.join(TEST_HOME, '.gemini', 'host-app');
  const swarmId = makeId('28f9');
  const initialWorkerId = makeId('28fa');
  const addedWorkerId = makeId('28fb');
  t.after(() => {
    for (const id of [swarmId, initialWorkerId, addedWorkerId]) {
      fs.rmSync(path.join(defaultAppData, 'brain', id), { recursive: true, force: true });
    }
    invalidateStateSnapshotCache();
  });

  const hostRepo = makeGitProject(path.join(tmp, 'host-r2b3'), 'acme-org/host-r2b3', { withCommit: true });
  const extDir = path.join(tmp, 'ext-r2b3');
  fs.mkdirSync(extDir, { recursive: true });
  const ledgerPath = path.join(hostRepo, '.agents', 'coordinator', 'runtime', 'board_ledger.jsonl');

  // Step 1: Prime warm 5s default caches with one pathless worker.
  writeSwarm(defaultAppData, swarmId, {
    title: 'Warm Roster External Swarm',
    workers: { 'helper-1': { conversation_id: initialWorkerId, role: 'helper', killed: false, wake_mode: 'waiting' } },
    msgs: [],
  });
  const lookup = await primedLookup({ [swarmId]: hostAnswer(hostRepo, 'acme-org/host-r2b3', swarmId) });
  invalidateStateSnapshotCache();
  const warmPlaced = withHostProjects(listSwarms(swarmId, hostRepo), lookup).find((s) => s.id === swarmId);
  assert.equal(warmPlaced?.repoRoot, hostRepo, 'precondition: warm listing attaches at startup');

  // Step 2: Add dev-701 to members.json, post ticket-only brief (no path), write external path only in dev-701 transcript.
  writeSwarm(defaultAppData, swarmId, {
    title: 'Warm Roster External Swarm',
    workers: {
      'helper-1': { conversation_id: initialWorkerId, role: 'helper', killed: false, wake_mode: 'waiting' },
      'dev-701': { conversation_id: addedWorkerId, role: 'dev', killed: false, wake_mode: 'working' },
    },
    msgs: [{ kind: 'brief', text: '[#701] @dev-701 Run scratch job' }],
  });
  writeTranscript(defaultAppData, addedWorkerId, [
    { name: 'write_file', args: { Path: path.join(extDir, 'job.py') } },
  ]);

  // Step 3: Warm buildFullState WITHOUT manual invalidation must detect newly added worker and detach.
  const snap = buildFullState(
    { currentConvId: swarmId, explicitRepoDir: hostRepo },
    null,
    { convLookup: lookup, noRefresh: true }
  );
  assert.equal(snap.activeRepoRoot, '', 'warm build must re-read members.json and detach');
  assert.deepEqual(snap.tickets, [], 'warm build must not emit Stage 1 card #701');
  assert.equal(fs.existsSync(ledgerPath), false, 'warm build must not write board_ledger.jsonl');
});

test('#286 Round 2 B4: COORDINATOR_TARGET_REPO does not override a host-placed startup wave', async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coord-286-r2b4-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const appData = path.join(tmp, 'app-data');
  fs.mkdirSync(path.join(appData, 'brain'), { recursive: true });
  const projA = makeGitProject(path.join(tmp, 'proj-a-b4'), 'acme-org/proj-a-b4', { withCommit: true });
  const projB = makeGitProject(path.join(tmp, 'proj-b-b4'), 'acme-org/proj-b-b4', { withCommit: true });
  const ledgerB = path.join(projB, '.agents', 'coordinator', 'runtime', 'board_ledger.jsonl');

  const swarmId = makeId('28fc');
  writeSwarm(appData, swarmId, {
    title: 'Pathless Wave in A',
    workers: { 'dev-701': { conversation_id: makeId('28fd'), role: 'dev', killed: false, wake_mode: 'working' } },
    msgs: [{ kind: 'brief', text: '[#701] @dev-701 Start Gate A' }],
  });
  const lookup = await primedLookup({ [swarmId]: hostAnswer(projA, 'acme-org/proj-a-b4', swarmId) });

  const prevEnv = process.env.COORDINATOR_TARGET_REPO;
  process.env.COORDINATOR_TARGET_REPO = projB;
  t.after(() => {
    if (prevEnv === undefined) delete process.env.COORDINATOR_TARGET_REPO;
    else process.env.COORDINATOR_TARGET_REPO = prevEnv;
  });

  const snap = buildFullState(
    { currentConvId: swarmId, explicitRepoDir: projA },
    null,
    { appDataDirs: [appData], convLookup: lookup, noRefresh: true }
  );
  assert.equal(snap.activeRepoRoot, projA, 'host-placed startup wave must stay in projA despite COORDINATOR_TARGET_REPO=projB');
  assert.equal(fs.existsSync(ledgerB), false, 'must not write ticket #701 into COORDINATOR_TARGET_REPO projB');
});

test('#286 Round 2 B5: recent checkout in transcript tail outranks older checkout history for inference', async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coord-286-r2b5-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const appData = path.join(tmp, 'app-data');
  fs.mkdirSync(path.join(appData, 'brain'), { recursive: true });
  const projA = makeGitProject(path.join(tmp, 'proj-a-b5'), 'acme-org/proj-a-b5', { withCommit: true });
  const projB = makeGitProject(path.join(tmp, 'proj-b-b5'), 'acme-org/proj-b-b5', { withCommit: true });

  const swarmId = makeId('28fe');
  const devId = makeId('28ff');
  writeSwarm(appData, swarmId, {
    workers: { 'dev-701': { conversation_id: devId, role: 'dev', killed: false, wake_mode: 'working' } },
    msgs: [],
  });
  const logDir = path.join(appData, 'brain', devId, '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const steps = [
    {
      step_index: 0,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-01T10:00:01Z',
      tool_calls: [{ name: 'read_file', args: { Path: path.join(projA, 'README.md') } }],
    },
    ...Array.from({ length: 25 }, (_, i) => ({
      step_index: i + 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-01T10:00:02Z',
      tool_calls: [{ name: 'read_board', args: {} }],
    })),
    {
      step_index: 26,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-01T10:00:03Z',
      tool_calls: [{ name: 'write_file', args: { Path: path.join(projB, 'src', 'app.js') } }],
    },
  ];
  fs.writeFileSync(path.join(logDir, 'transcript.jsonl'), `${steps.map((s) => JSON.stringify(s)).join('\n')}\n`);

  const raw = listSwarms('', '', { appDataDirs: [appData], skipEnvRepo: true, cwd: null }).find((s) => s.id === swarmId);
  assert.equal(raw?.repoRoot, projB, 'recent write in projB must outrank old read in projA beyond 24 steps');
});
