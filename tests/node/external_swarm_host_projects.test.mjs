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
        text: `[#16] @dev-16 Read ${path.join(REPO_ROOT, 'skills', 'coordinator', 'SKILL.md')}, ${appScratch}, ${cachePath}, ${nodeModPath}, ${localBinPath}, /google/bin/releases/tool/bin, and run /usr/bin/python3 --repo acme-org/host-wave --repo-dir .`,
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
