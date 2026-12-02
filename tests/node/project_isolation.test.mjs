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

// One board process serves every project on the machine. These tests hold it to one
// rule: a board answer reads and writes the runtime files of one project only, the
// project of the swarm it shows, or else the project of the conversation it was opened
// from. When neither is known it shows an empty state and touches no project at all.
// Every path, host and project name here is made up.

import { parentCheckoutOf, listCoordinatorFiles, changedFiles } from './_isolate.mjs';
import { readBoardUiSource } from './_board_ui_src.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const APP_JS_TEXT = readBoardUiSource();
const board = await import(path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs'));
const {
  buildFullState,
  selectSwarm,
  listSwarms,
  parseConversationProject,
  createConversationLookup,
  LedgerStore,
  loadOperatorState,
  saveOperatorState,
  executeOperatorAction,
  resolveWorkspaceRepoDir,
  writeGhMetaCache,
  refreshPrs,
  refreshBacklog,
  refreshIssues,
  refreshMergedPrs,
  refreshWorktrees,
  resolveWorkspaceRepoDirs,
  dropShadowedLocalBoards,
} = board;

const COORD = 'aaaaaaaa-0000-4000-8000-000000000001';
const WORKER = 'aaaaaaaa-0000-4000-8000-000000000002';
const CLONE_WORKER = 'aaaaaaaa-0000-4000-8000-000000000003';
const OUTSIDER = 'bbbbbbbb-0000-4000-8000-000000000009';
const HELPER = 'bbbbbbbb-0000-4000-8000-00000000000a';

function initProject(dir, slug, { setUp = true } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['remote', 'add', 'origin', `https://code.example.test/${slug}.git`], { cwd: dir });
  if (setUp) {
    fs.mkdirSync(path.join(dir, '.agents', 'coordinator', 'runtime'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.agents', 'coordinator', 'coordinator.json'), '{}');
  }
  return fs.realpathSync(dir);
}

// Two projects on one machine. Project A has a live swarm with a ticket in flight; project
// B has none. A worker of the swarm has its own clone of project A in a third folder.
function machine(t) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coord-two-projects-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const projectA = initProject(path.join(tmp, 'work', 'orders-api'), 'acme-org/orders-api');
  const projectB = initProject(path.join(tmp, 'work', 'billing-web'), 'acme-org/billing-web');
  const cloneOfA = initProject(path.join(tmp, 'clones', 'swarm-dev-7'), 'acme-org/orders-api', { setUp: false });
  const appData = path.join(tmp, 'appdata');
  const sdir = path.join(appData, 'brain', COORD, '.system_generated', 'swarm');
  fs.mkdirSync(sdir, { recursive: true });
  fs.writeFileSync(
    path.join(sdir, 'members.json'),
    JSON.stringify({
      title: 'Orders wave',
      members: {
        coordinator: { conversation_id: COORD, role: 'coordinator', killed: false },
        'dev-7': { conversation_id: WORKER, role: 'dev', killed: false, wake_mode: 'working' },
        'adv-rev-7': { conversation_id: CLONE_WORKER, role: 'adv-rev', killed: false, wake_mode: 'working' },
      },
    })
  );
  const now = new Date().toISOString();
  fs.writeFileSync(
    path.join(sdir, 'board.jsonl'),
    [
      { seq: 1, ts: now, agent: 'coordinator', kind: 'brief', text: `[#7] @dev-7 Work in ${projectA} on ticket #7` },
      { seq: 2, ts: now, agent: 'coordinator', text: '[#7] @dev-7 PLAN_APPROVED' },
      { seq: 3, ts: now, agent: 'dev-7', text: '[#7] @coordinator RED_TESTS_READY' },
    ]
      .map((r) => JSON.stringify(r))
      .join('\n') + '\n'
  );
  const swarms = () => listSwarms('', '', { appDataDirs: [appData], skipEnvRepo: true, cwd: null });
  return { tmp, projectA, projectB, cloneOfA, appData, swarms };
}

function filesUnder(dir) {
  const out = {};
  const walk = (d) => {
    if (!fs.existsSync(d)) return;
    for (const name of fs.readdirSync(d).sort()) {
      const p = path.join(d, name);
      if (fs.statSync(p).isDirectory()) walk(p);
      else out[path.relative(dir, p)] = fs.readFileSync(p).toString('base64');
    }
  };
  walk(dir);
  return out;
}

const agentsOf = (project) => filesUnder(path.join(project, '.agents'));

// What the host answers for one conversation, in the shape the board reads.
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

// A lookup that already holds an answer for each conversation given.
function lookupOf(answers) {
  const lookup = createConversationLookup({
    fetchMetadata: async (id) => {
      if (!(id in answers)) throw new Error('not found');
      return answers[id];
    },
  });
  return lookup;
}

async function primed(answers) {
  const lookup = lookupOf(answers);
  for (const id of Object.keys(answers)) lookup.get(id);
  await lookup.settled();
  return lookup;
}

// ---------------------------------------------------------------------------
// The host's answer for a conversation
// ---------------------------------------------------------------------------

test('the host answer gives the swarm a conversation belongs to and its project folder', (t) => {
  const { projectA } = machine(t);
  const info = parseConversationProject(hostAnswer({ root: COORD, folders: [projectA], names: ['acme-org/orders-api'] }));
  assert.equal(info.known, true);
  assert.equal(info.rootConversationId, COORD);
  assert.equal(info.folderRoot, projectA);
  assert.equal(info.slug, 'acme-org/orders-api');
});

test('a missing, empty or odd host answer means the project is unknown, never a guess', (t) => {
  const { projectA } = machine(t);
  for (const answer of [
    null,
    undefined,
    {},
    'text',
    { response: null },
    { response: { conversationMetadata: {} } },
    { response: { conversationMetadata: { metadata: {} } } },
    { response: { conversationMetadata: { metadata: { workspaces: [], workspaceUris: [] } } } },
    { response: { conversationMetadata: { metadata: { workspaces: [{}], workspaceUris: [''] } } } },
    { response: { conversationMetadata: { metadata: { workspaces: 'x', workspaceUris: 7 } } } },
    hostAnswer({ root: COORD, folders: ['relative/folder'] }),
    hostAnswer({ root: COORD, folders: ['/no/such/folder/anywhere'] }),
  ]) {
    const info = parseConversationProject(answer);
    assert.equal(info.known, false, JSON.stringify(answer));
    assert.equal(info.folderRoot, '');
    assert.ok(info.reason.length > 0);
  }
  // The folder alone is enough: the other fields are optional.
  const onlyUris = {
    response: { conversation_metadata: { metadata: { workspace_uris: [`file://${projectA}`] } } },
  };
  const info = parseConversationProject(onlyUris);
  assert.equal(info.known, true);
  assert.equal(info.folderRoot, projectA);
  assert.equal(info.rootConversationId, '');
  assert.equal(info.slug, '');
});

test('workspaces in different projects make the project unknown; the first is not taken', (t) => {
  const { projectA, projectB } = machine(t);
  const two = parseConversationProject(hostAnswer({ root: COORD, folders: [projectA, projectB] }));
  assert.equal(two.known, false);
  assert.match(two.reason, /more than one project/);
  // Two folders of one project are one project.
  const sub = path.join(projectA, 'src');
  fs.mkdirSync(sub);
  const same = parseConversationProject(hostAnswer({ root: COORD, folders: [projectA, sub] }));
  assert.equal(same.known, true);
  assert.equal(same.folderRoot, projectA);
});

test('the lookup never holds up a refresh, expires, and retries a failed call', async () => {
  let clock = 1_000_000;
  const calls = [];
  let answer = hostAnswer({ root: COORD, folders: [REPO_ROOT] });
  let mode = 'ok';
  const lookup = createConversationLookup({
    now: () => clock,
    timeoutMs: 40,
    fetchMetadata: (id) => {
      calls.push(id);
      if (mode === 'fail') return Promise.reject(new Error('host said no'));
      if (mode === 'slow') return new Promise((res) => setTimeout(() => res(answer), 400));
      return Promise.resolve(answer);
    },
  });
  assert.equal(board.CONV_LOOKUP_OK_TTL_MS, 60_000);
  assert.equal(board.CONV_LOOKUP_EMPTY_TTL_MS, 30_000);
  assert.equal(board.CONV_LOOKUP_TIMEOUT_MS, 2_000);

  // First refresh: nothing known yet, and the call is not waited for.
  assert.equal(lookup.get(OUTSIDER), null);
  assert.equal(lookup.get(OUTSIDER), null, 'a second refresh starts no second call');
  assert.deepEqual(calls, [OUTSIDER]);
  await lookup.settled();
  assert.equal(lookup.get(OUTSIDER).known, true);
  assert.deepEqual(calls, [OUTSIDER]);

  // A good answer is kept for 60 seconds and then asked for again.
  clock += 59_000;
  lookup.get(OUTSIDER);
  assert.equal(calls.length, 1);
  clock += 1_020;
  answer = hostAnswer({ root: '', folders: [path.join(REPO_ROOT, 'tests')] });
  const during = lookup.get(OUTSIDER);
  assert.equal(calls.length, 2);
  assert.equal(during.known, true, 'the last answer is shown while the new call runs');
  await lookup.settled();
  assert.equal(lookup.get(OUTSIDER).rootConversationId, '');

  // A failed call gives "unknown" and is retried after 30 seconds, not sooner.
  mode = 'fail';
  clock += 61_000;
  lookup.get(OUTSIDER);
  await lookup.settled();
  assert.equal(lookup.get(OUTSIDER), null);
  const before = calls.length;
  clock += 29_000;
  lookup.get(OUTSIDER);
  assert.equal(calls.length, before);
  clock += 2_000;
  lookup.get(OUTSIDER);
  assert.equal(calls.length, before + 1);
  await lookup.settled();

  // A call slower than the time limit is given up on: unknown, and retried later.
  mode = 'slow';
  clock += 31_000;
  const started = Date.now();
  assert.equal(lookup.get(OUTSIDER), null);
  await lookup.settled();
  assert.ok(Date.now() - started < 300, 'the lookup gave up at its time limit');
  assert.equal(lookup.get(OUTSIDER), null);

  // An id that is not a conversation id is never sent to the host.
  const sent = calls.length;
  assert.equal(lookup.get('not-an-id; rm -rf'), null);
  assert.equal(lookup.get(''), null);
  assert.equal(calls.length, sent);
});

test('only the small result of a host answer is kept, and an error means unknown', async () => {
  // A worker's answer is large: it embeds its brief and its system prompt.
  const big = hostAnswer({ root: COORD, folders: [REPO_ROOT], names: ['acme-org/orders-api'] });
  big.response.conversationMetadata.metadata.subagentSpec = { typeName: 'worker', prompt: 'x'.repeat(200_000) };
  big.response.conversationMetadata.metadata.staticConfig = { systemPrompt: 'SECRET-BRIEF-TEXT '.repeat(5_000) };
  const errors = {
    [HELPER]: { error: 'rpc error: code = NotFound desc = not_found: trajectory not found' },
    [WORKER]: { response: {}, error: 'something else went wrong' },
  };
  const lookup = createConversationLookup({
    fetchMetadata: async (id) => (id === OUTSIDER ? big : errors[id]),
  });
  for (const id of [OUTSIDER, HELPER, WORKER]) lookup.get(id);
  await lookup.settled();
  const kept = lookup.get(OUTSIDER);
  assert.deepEqual(Object.keys(kept).sort(), ['folderRoot', 'known', 'multiProject', 'outsideProject', 'reason', 'rootConversationId', 'slug']);
  assert.ok(JSON.stringify(lookup.snapshot()).length < 2_000, 'the cache holds no large field');
  assert.doesNotMatch(JSON.stringify(lookup.snapshot()), /SECRET-BRIEF-TEXT|xxxxxxxx/);
  // An error string, with or without a response beside it, is "unknown".
  assert.equal(lookup.get(HELPER), null);
  assert.equal(lookup.get(WORKER), null);
  assert.equal(parseConversationProject(errors[HELPER]).known, false);
  // A chat outside any project: empty lists, never a guess at a folder.
  const outside = parseConversationProject({
    response: { conversationMetadata: { metadata: { workspaces: [], workspaceUris: [], projectId: 'outside-of-project', rootConversationId: OUTSIDER, parentConversationId: '' } } },
  });
  assert.deepEqual([outside.known, outside.outsideProject, outside.folderRoot, outside.slug], [false, true, '', '']);
});

test('one refresh starts at most two host calls', async () => {
  const running = [];
  let peak = 0;
  const release = [];
  const lookup = createConversationLookup({
    fetchMetadata: (id) =>
      new Promise((res) => {
        running.push(id);
        peak = Math.max(peak, running.length - release.length);
        setTimeout(() => {
          release.push(id);
          res(hostAnswer({ root: id, folders: [REPO_ROOT] }));
        }, 15);
      }),
  });
  assert.equal(board.CONV_LOOKUP_MAX_RUNNING, 2);
  const ids = Array.from({ length: 6 }, (_, i) => `ffffffff-0000-4000-8000-00000000000${i}`);
  for (const id of ids) lookup.get(id);
  assert.equal(running.length, 2, 'the other four wait for a later refresh');
  await lookup.settled();
  for (const id of ids) lookup.get(id);
  assert.equal(running.length, 4);
  await lookup.settled();
  assert.equal(peak, 2);
});

// ---------------------------------------------------------------------------
// Which swarm a conversation gets
// ---------------------------------------------------------------------------

test('membership outranks the folder: the coordinator and a worker in a separate clone', (t) => {
  const { projectB, cloneOfA, swarms } = machine(t);
  const list = swarms();
  assert.equal(list.length, 1);
  assert.equal(list[0].isLive, true);
  // The coordinator's chat, with the host reporting another project's folder.
  assert.equal(selectSwarm(list, '', COORD, projectB)?.id, COORD);
  // A worker listed in the swarm's own member list, working in its own clone.
  assert.equal(selectSwarm(list, '', CLONE_WORKER, cloneOfA)?.id, COORD);
  assert.equal(selectSwarm(list, '', WORKER, projectB)?.id, COORD);
});

test('the root conversation id counts only when it names a known swarm', (t) => {
  const { projectA, projectB, cloneOfA, swarms } = machine(t);
  const list = swarms();
  const info = (answer) => parseConversationProject(answer);
  // A conversation the member list does not hold, started by the swarm, in a clone of the
  // swarm's project: the name confirms the clone belongs to that project.
  const inClone = info(hostAnswer({ root: COORD, folders: [cloneOfA], names: ['acme-org/orders-api'] }));
  assert.equal(selectSwarm(list, '', HELPER, '', { convInfo: inClone, lookupActive: true })?.id, COORD);
  // The same, but the name differs: the project is unknown for that conversation.
  const odd = info(hostAnswer({ root: COORD, folders: [cloneOfA], names: ['acme-org/something-else'] }));
  assert.equal(selectSwarm(list, '', HELPER, '', { convInfo: odd, lookupActive: true }), null);
  // A project with no remote has an empty name: then the swarm match alone counts.
  const unnamed = info(hostAnswer({ root: COORD, folders: [cloneOfA], names: [''] }));
  assert.equal(selectSwarm(list, '', HELPER, '', { convInfo: unnamed, lookupActive: true })?.id, COORD);
  // The worker's own folder is deleted when its swarm ends. The stale path does not fail
  // the lookup: the root id and the name still place the conversation.
  const stale = info(hostAnswer({ root: COORD, folders: ['/made-up/worktrees/gone/swarm-dev-8'], names: ['acme-org/orders-api'] }));
  assert.equal(stale.known, false);
  assert.equal(stale.folderRoot, '');
  assert.equal(stale.rootConversationId, COORD);
  assert.equal(stale.slug, 'acme-org/orders-api');
  assert.equal(selectSwarm(list, '', HELPER, '', { convInfo: stale, lookupActive: true })?.id, COORD);
  const staleUnnamed = info(hostAnswer({ root: COORD, folders: ['/made-up/worktrees/gone/swarm-dev-8'], names: [''] }));
  assert.equal(selectSwarm(list, '', HELPER, '', { convInfo: staleUnnamed, lookupActive: true })?.id, COORD);
  // In the swarm's own project folder no name is needed.
  const inProject = info(hostAnswer({ root: COORD, folders: [projectA] }));
  assert.equal(selectSwarm(list, '', HELPER, '', { convInfo: inProject, lookupActive: true })?.id, COORD);
  // A helper of an ordinary chat also has a root id. It names no swarm, so the helper is
  // no member: it gets the strict filter for its own project, which has no swarm.
  const helperOfChat = info(hostAnswer({ root: OUTSIDER, folders: [projectB], names: ['acme-org/billing-web'] }));
  assert.equal(selectSwarm(list, '', HELPER, '', { convInfo: helperOfChat, lookupActive: true }), null);
});

test('a project name or relative path in a message is never read against the folder the board runs in', (t) => {
  const { projectA, projectB, appData, swarms } = machine(t);
  // The newest message names the project the way the code host's tool does: owner/name,
  // not a folder. The board happens to be running inside project B.
  const boardFile = path.join(appData, 'brain', COORD, '.system_generated', 'swarm', 'board.jsonl');
  fs.appendFileSync(
    boardFile,
    [
      { seq: 4, ts: new Date().toISOString(), agent: 'coordinator', text: '[#7] ran `gh pr list --repo acme-org/orders-api` and `coord_cli.py --repo-dir . prs`' },
      { seq: 5, ts: new Date().toISOString(), agent: 'dev-7', text: '[#7] WORKSPACE_PATH: work/orders-api' },
    ]
      .map((r) => JSON.stringify(r))
      .join('\n') + '\n'
  );
  const cwd = process.cwd();
  process.chdir(projectB);
  try {
    const [swarm] = swarms();
    assert.equal(swarm.repoRoot, projectA, 'the folder stated earlier in full still counts');
    const snap = buildFullState({ requestedSwarmId: COORD }, null, { appDataDirs: [appData], noRefresh: true });
    assert.equal(snap.activeRepoRoot, projectA);
    assert.equal(fs.existsSync(path.join(projectB, '.agents', 'coordinator', 'runtime', 'board_ledger.jsonl')), false);
  } finally {
    process.chdir(cwd);
  }
});

test('the plugin folder is never taken as a project because of text in a message or a transcript', (t) => {
  const { projectA, appData, swarms } = machine(t);
  const sdir = path.join(appData, 'brain', COORD, '.system_generated', 'swarm');
  const logs = path.join(appData, 'brain', COORD, '.system_generated', 'logs');
  fs.mkdirSync(logs, { recursive: true });
  const ts = new Date().toISOString();
  const writeBoard = (texts) =>
    fs.writeFileSync(
      path.join(sdir, 'board.jsonl'),
      texts.map((text, i) => JSON.stringify({ seq: i + 1, ts, agent: 'coordinator', text })).join('\n') + '\n'
    );
  const writeTranscript = (file) =>
    fs.writeFileSync(
      path.join(logs, 'transcript.jsonl'),
      JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 0, tool_calls: [{ name: 'read_file', args: { Path: file } }] }) + '\n'
    );
  const pluginBefore = filesUnder(path.join(REPO_ROOT, '.agents'));
  const opts = { appDataDirs: [appData], noRefresh: true };

  // Every message names the plugin's own folder, in full: as the work folder, as a
  // command's project folder and as the place the skill file was read from.
  writeBoard([
    `[#7] @dev-7 WORKSPACE_PATH: ${REPO_ROOT}`,
    `[#7] ran coord_cli.py --repo-dir ${REPO_ROOT} prs`,
    `[#7] read ${path.join(REPO_ROOT, 'skills', 'coordinator', 'SKILL.md')}`,
  ]);
  writeTranscript(path.join(REPO_ROOT, 'skills', 'coordinator', 'SKILL.md'));
  assert.equal(swarms()[0].repoRoot, '', 'text naming the plugin folder proves nothing');
  const snap = buildFullState({ requestedSwarmId: COORD }, null, opts);
  assert.equal(snap.swarm?.id, COORD);
  assert.equal(snap.projectUnknown, true);
  assert.equal(snap.activeRepoRoot, '');
  assert.deepEqual(filesUnder(path.join(REPO_ROOT, '.agents')), pluginBefore);

  // The same kinds of text naming a real project are still believed.
  writeBoard([`[#7] read the skill file at ${path.join(REPO_ROOT, 'skills', 'coordinator', 'SKILL.md')} once more`]);
  writeTranscript(path.join(projectA, 'README.md'));
  assert.equal(swarms()[0].repoRoot, projectA);
  writeBoard([`[#7] @dev-7 WORKSPACE_PATH: ${projectA} and then --repo-dir ${REPO_ROOT}`]);
  assert.equal(swarms()[0].repoRoot, projectA);
  assert.deepEqual(filesUnder(path.join(REPO_ROOT, '.agents')), pluginBefore);
});

test('the stores take a full path only, also when the board runs inside a project', (t) => {
  const { projectB } = machine(t);
  const cwd = process.cwd();
  process.chdir(projectB);
  try {
    assert.equal(board.runtimeStateDir('.'), '');
    assert.equal(board.runtimeStateDir(path.relative(path.dirname(projectB), projectB)), '');
    assert.equal(board.getLedgerStore('.').ledgerPath || '', '');
    assert.equal(new LedgerStore({ repoRoot: '.' }).ledgerPath || '', '');
    assert.notEqual(board.runtimeStateDir(projectB), '');
    // The cache writer takes a full path only as well.
    writeGhMetaCache('.', { issues: { 5: { number: 5, title: 'Add a thing' } }, syncOk: true });
    assert.equal(fs.existsSync(path.join(projectB, '.agents', 'coordinator', 'runtime', 'gh_meta_cache.json')), false);
  } finally {
    process.chdir(cwd);
  }
});

test('with no membership the project filter is strict, and an unknown project gets nothing', (t) => {
  const { projectA, projectB, swarms } = machine(t);
  const list = swarms();
  // A chat in project A that is not part of the swarm still sees its project's swarm.
  assert.equal(selectSwarm(list, '', OUTSIDER, projectA)?.id, COORD);
  // A chat in project B gets no swarm: the live swarm of another project is not offered.
  assert.equal(selectSwarm(list, '', OUTSIDER, projectB), null);
  // A chat whose project is not known gets no swarm either.
  assert.equal(selectSwarm(list, '', OUTSIDER, '', { lookupActive: true }), null);
  // With no conversation at all (the sidebar dashboard), or a chat the host says is
  // outside any project, the one live swarm on the machine is shown.
  assert.equal(selectSwarm(list, '', '', '')?.id, COORD);
  const outside = parseConversationProject(hostAnswer({ root: OUTSIDER, folders: [] }));
  assert.equal(outside.outsideProject, true);
  assert.equal(selectSwarm(list, '', OUTSIDER, '', { convInfo: outside, lookupActive: true })?.id, COORD);
  // With two live swarms there is no automatic choice, and with none there is nothing.
  const second = { ...list[0], id: 'eeeeeeee-0000-4000-8000-000000000005', repoRoot: projectB, repoSlug: 'acme-org/billing-web', members: {} };
  assert.equal(selectSwarm([...list, second], '', '', ''), null);
  assert.equal(selectSwarm([...list, second], '', OUTSIDER, '', { convInfo: outside, lookupActive: true }), null);
  const ended = { ...list[0], isLive: false, isArchived: true };
  assert.equal(selectSwarm([ended], '', '', ''), null);
  assert.equal(selectSwarm([ended], '', OUTSIDER, '', { convInfo: outside, lookupActive: true }), null);
  // A swarm picked by hand is the swarm shown, wherever the page was opened.
  assert.equal(selectSwarm(list, COORD, OUTSIDER, projectB)?.id, COORD);
  // A hand-picked swarm that no longer exists falls back to the normal choice.
  assert.equal(selectSwarm(list, 'cccccccc-0000-4000-8000-00000000dead', OUTSIDER, projectB), null);
});

// ---------------------------------------------------------------------------
// What a board answer reads and writes
// ---------------------------------------------------------------------------

test('a project with no swarm gets an empty board, and nothing is saved in either project', async (t) => {
  const { projectA, projectB, appData } = machine(t);
  const opts = { appDataDirs: [appData], noRefresh: true };
  // First the swarm's own board, so project A has history on file.
  const own = buildFullState({ currentConvId: COORD, explicitRepoDir: projectA }, null, opts);
  assert.equal(own.swarm?.id, COORD);
  assert.equal(own.activeRepoRoot, projectA);
  assert.deepEqual(own.tickets.map((x) => x.issue), [7]);
  const ledgerA = path.join(projectA, '.agents', 'coordinator', 'runtime', 'board_ledger.jsonl');
  assert.match(fs.readFileSync(ledgerA, 'utf-8'), /"acme-org\/orders-api#7"/);
  const beforeA = agentsOf(projectA);
  const beforeB = agentsOf(projectB);

  const empty = buildFullState({ currentConvId: OUTSIDER, explicitRepoDir: projectB }, null, opts);
  assert.equal(empty.swarm, null);
  assert.equal(empty.projectUnknown, false);
  assert.equal(empty.activeRepoRoot, projectB);
  assert.deepEqual(empty.tickets, []);
  assert.deepEqual(empty.reviewQueue, []);
  // The other project's swarm is listed for the dropdown, marked as another project's.
  assert.deepEqual(
    empty.swarms.map((s) => [s.id, s.matchesActiveRepo]),
    [[COORD, false]]
  );
  assert.deepEqual(empty.dataWarnings, []);
  assert.deepEqual(agentsOf(projectB), beforeB, 'nothing was written to the second project');
  assert.deepEqual(agentsOf(projectA), beforeA, 'the first project was left as it was');
  assert.equal(fs.existsSync(path.join(projectB, '.agents', 'coordinator', 'runtime', 'board_ledger.jsonl')), false);
});

test('a refresh for a project viewed with no swarm saves nothing in that project', async (t) => {
  const { projectA, projectB, appData } = machine(t);
  const opts = { appDataDirs: [appData], noRefresh: true };
  const prs = async () => [{ number: 41, title: 'Open change' }];
  const cacheOf = (project) => path.join(project, '.agents', 'coordinator', 'runtime', 'gh_meta_cache.json');

  // Project B is only looked at: its open changes are refreshed in memory, not on disk.
  const empty = buildFullState({ currentConvId: OUTSIDER, explicitRepoDir: projectB }, null, opts);
  assert.equal(empty.swarm, null);
  const beforeB = agentsOf(projectB);
  await refreshPrs(projectB, true, prs);
  assert.deepEqual(agentsOf(projectB), beforeB, 'the refresh wrote nothing to the second project');
  assert.equal(fs.existsSync(cacheOf(projectB)), false);

  // Project A has a live swarm, so its own cache file is kept up to date as before.
  const own = buildFullState({ currentConvId: COORD, explicitRepoDir: projectA }, null, opts);
  assert.equal(own.swarm?.id, COORD);
  await refreshPrs(projectA, true, prs);
  assert.match(fs.readFileSync(cacheOf(projectA), 'utf-8'), /Open change/);
  assert.deepEqual(agentsOf(projectB), beforeB);
});

test('the cache writer never creates the coordinator folder in a project that is not set up', (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coord-not-set-up-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const plain = initProject(path.join(tmp, 'plain'), 'acme-org/plain-lib', { setUp: false });
  writeGhMetaCache(plain, { issues: { 5: { number: 5, title: 'Add a thing' } }, syncOk: true });
  assert.equal(fs.existsSync(path.join(plain, '.agents')), false);
  const ready = initProject(path.join(tmp, 'ready'), 'acme-org/ready-lib');
  writeGhMetaCache(ready, { issues: { 5: { number: 5, title: 'Add a thing' } }, syncOk: true });
  assert.equal(fs.existsSync(path.join(ready, '.agents', 'coordinator', 'runtime', 'gh_meta_cache.json')), true);
});

test('a real refresh through the command-line tool saves nothing in a project that is only looked at', async (t) => {
  const { tmp, projectA, projectB, appData } = machine(t);
  const plain = initProject(path.join(tmp, 'work', 'plain-lib'), 'acme-org/plain-lib', { setUp: false });
  // The plain project has a linked worktree of the developer's own. Listing worktrees must
  // not install the push guard there or change the project's git settings.
  const git = (...args) =>
    execFileSync('git', ['-C', plain, '-c', 'user.name=T', '-c', 'user.email=t@example.test', ...args], { stdio: 'pipe' });
  git('commit', '-q', '--allow-empty', '-m', 'first');
  git('worktree', 'add', '-q', '-b', 'feat/1-thing', path.join(tmp, 'work', 'plain-lib-feat'));
  const gitSettings = () => fs.readFileSync(path.join(plain, '.git', 'config'), 'utf-8');
  const hookFolders = () => Object.keys(filesUnder(path.join(plain, '.git'))).filter((f) => f.includes('coord-hooks'));
  const settingsBefore = gitSettings();
  const opts = { appDataDirs: [appData], noRefresh: true };
  // The real tool runs here. The code host's own tool is a stand-in that fails, so the
  // tool takes its error path, which is the path that saves a warning in the cache file.
  const refreshAll = async (root) => {
    await refreshPrs(root, true);
    await refreshBacklog(root, true);
    await refreshIssues(root, true);
    await refreshMergedPrs(root, true);
    await refreshWorktrees(root, true);
  };
  const cacheOf = (project) => path.join(project, '.agents', 'coordinator', 'runtime', 'gh_meta_cache.json');

  // Project B is set up and has no swarm: it is only looked at.
  assert.equal(buildFullState({ currentConvId: OUTSIDER, explicitRepoDir: projectB }, null, opts).swarm, null);
  const beforeB = agentsOf(projectB);
  await refreshAll(projectB);
  assert.deepEqual(agentsOf(projectB), beforeB, 'nothing was saved in the project that is only looked at');

  // A git checkout that was never set up gets no coordinator folder.
  const seen = buildFullState({ currentConvId: OUTSIDER, explicitRepoDir: plain }, null, opts);
  assert.equal(seen.activeRepoRoot, plain);
  await refreshAll(plain);
  assert.equal(fs.existsSync(path.join(plain, '.agents')), false, 'no folder was made in a project that is not set up');
  assert.deepEqual(hookFolders(), [], 'no push guard was installed in the developer\'s own worktree');
  assert.equal(gitSettings(), settingsBefore, 'the git settings were left alone');
  assert.equal(fs.existsSync(path.join(plain, '.git', 'FETCH_HEAD')), false, 'nothing was fetched');

  // Project A has its swarm selected: the same refresh keeps its cache file, as before.
  assert.equal(buildFullState({ currentConvId: COORD, explicitRepoDir: projectA }, null, opts).swarm?.id, COORD);
  assert.equal(fs.existsSync(cacheOf(projectA)), false);
  await refreshPrs(projectA, true);
  assert.equal(fs.existsSync(cacheOf(projectA)), true, 'the tool did run, and saves for a project with its swarm selected');
  assert.deepEqual(agentsOf(projectB), beforeB);
});

test('a refresh tells the command-line tool when a project is only looked at, and a later page view cannot undo a save that was asked for', async (t) => {
  const { projectB, appData } = machine(t);
  const opts = { appDataDirs: [appData], noRefresh: true };
  const view = () => buildFullState({ currentConvId: OUTSIDER, explicitRepoDir: projectB }, null, opts);
  const cache = path.join(projectB, '.agents', 'coordinator', 'runtime', 'gh_meta_cache.json');
  view();
  let seenEnv = null;
  await refreshPrs(projectB, true, async (_cmd, _args, _ms, _cwd, extra) => {
    seenEnv = extra?.env || null;
    return [{ number: 41, title: 'Open change' }];
  });
  assert.equal(seenEnv?.COORD_VIEW_ONLY, '1');
  assert.equal(fs.existsSync(cache), false);

  // The operator presses Refresh for this project. While that refresh is still running,
  // another page view of the same project comes in. The save that was asked for happens.
  const done = await executeOperatorAction(
    { action: 'refresh', conversationId: OUTSIDER, workspaceUri: `file://${projectB}` },
    { ...opts, sendToConversation: async () => true, snap: { ...view(), activeRepoRoot: projectB } }
  );
  assert.equal(done.ok, true);
  let envDuringAction = 'unset';
  const running = refreshPrs(projectB, true, async (_cmd, _args, _ms, _cwd, extra) => {
    envDuringAction = extra?.env?.COORD_VIEW_ONLY || '';
    view();
    return [{ number: 42, title: 'Asked-for change' }];
  });
  await running;
  assert.equal(envDuringAction, '', 'a refresh the operator asked for is not view-only');
  assert.match(fs.readFileSync(cache, 'utf-8'), /Asked-for change/);
});

test('folders in more than one project make the project unknown, whoever reports them', async (t) => {
  const { projectA, projectB, appData } = machine(t);
  assert.deepEqual(resolveWorkspaceRepoDirs([`file://${projectA}`, `file://${projectB}`]), { dir: '', multiProject: true });
  assert.deepEqual(resolveWorkspaceRepoDirs([`file://${projectB}`, `file://${path.join(projectB, '.agents')}`]), { dir: projectB, multiProject: false });
  assert.deepEqual(resolveWorkspaceRepoDirs([]), { dir: '', multiProject: false });
  assert.deepEqual(resolveWorkspaceRepoDirs(JSON.stringify([`file://${projectB}`])), { dir: projectB, multiProject: false });
  assert.deepEqual(resolveWorkspaceRepoDirs('not a list'), { dir: '', multiProject: false });

  // The page reports both folders.
  const opts = { appDataDirs: [appData], noRefresh: true, convLookup: await primed({}) };
  const fromPage = buildFullState({ currentConvId: OUTSIDER, explicitRepoDir: '', explicitMultiProject: true }, null, opts);
  assert.equal(fromPage.swarm, null);
  assert.equal(fromPage.projectUnknown, true);
  assert.equal(fromPage.activeRepoRoot, '');
  assert.match(fromPage.projectUnknownReason, /more than one project/);

  // The page reports only the first folder, and the host knows there are two.
  const lookup = await primed({ [OUTSIDER]: hostAnswer({ root: '', folders: [projectA, projectB], names: ['acme-org/orders-api', 'acme-org/billing-web'] }) });
  assert.equal(lookup.get(OUTSIDER)?.multiProject, true);
  const beforeA = agentsOf(projectA);
  const fromHost = buildFullState({ currentConvId: OUTSIDER, explicitRepoDir: projectA }, null, { ...opts, convLookup: lookup });
  assert.equal(fromHost.swarm, null, 'the first folder is not taken');
  assert.equal(fromHost.projectUnknown, true);
  assert.equal(fromHost.activeRepoRoot, '');
  assert.deepEqual(agentsOf(projectA), beforeA);
  // The page reports two projects while the host's last answer still names one.
  const stale = await primed({ [OUTSIDER]: hostAnswer({ root: '', folders: [projectA], names: ['acme-org/orders-api'] }) });
  assert.equal(stale.get(OUTSIDER)?.known, true);
  const pageWins = buildFullState({ currentConvId: OUTSIDER, explicitRepoDir: '', explicitMultiProject: true }, null, { ...opts, convLookup: stale });
  assert.equal(pageWins.swarm, null);
  assert.equal(pageWins.projectUnknown, true);
  assert.equal(pageWins.activeRepoRoot, '');
  assert.deepEqual(agentsOf(projectA), beforeA);
  // A member of a live swarm still gets its swarm.
  const member = buildFullState({ currentConvId: WORKER, explicitRepoDir: '', explicitMultiProject: true }, null, opts);
  assert.equal(member.swarm?.id, COORD);
  // The page sends every folder it has, and clears them when there are none.
  assert.match(APP_JS_TEXT, /qs\.set\('workspaceUris', JSON\.stringify\(ui\.workspaceUris\)\)/);
  assert.match(APP_JS_TEXT, /ui\.workspaceUris = list;/);
});

test('a worker clone under another project name leaves the project unknown on the board too', async (t) => {
  const { cloneOfA, appData } = machine(t);
  const lookup = await primed({ [HELPER]: hostAnswer({ root: COORD, folders: [cloneOfA], names: ['acme-org/something-else'] }) });
  const before = filesUnder(cloneOfA);
  for (const explicitRepoDir of [cloneOfA, '']) {
    const snap = buildFullState({ currentConvId: HELPER, explicitRepoDir }, null, { appDataDirs: [appData], noRefresh: true, convLookup: lookup });
    assert.equal(snap.swarm, null);
    assert.equal(snap.projectUnknown, true, `page folder ${explicitRepoDir || '(none)'}`);
    assert.equal(snap.activeRepoRoot, '');
  }
  assert.deepEqual(filesUnder(cloneOfA), before);
});

test('membership of an ended swarm does not outrank the folder, and a live swarm is found before an ended one', (t) => {
  const { projectA, projectB } = machine(t);
  const X = 'cccccccc-0000-4000-8000-000000000001';
  const ended = { id: 'dddddddd-0000-4000-8000-000000000001', isLive: false, isArchived: true, repoRoot: projectA, repoSlug: 'acme-org/orders-api', members: { 'dev-1': { conversation_id: X } } };
  const live = { id: 'dddddddd-0000-4000-8000-000000000002', isLive: true, isArchived: false, repoRoot: projectA, repoSlug: 'acme-org/orders-api', members: { 'dev-9': { conversation_id: X } } };
  const otherLive = { ...live, members: {} };
  const opts = { lookupActive: true };
  // A conversation of an ended swarm of project A, now in project B, gets nothing of A.
  assert.equal(selectSwarm([ended, otherLive], '', X, projectB, opts), null);
  assert.equal(selectSwarm([ended], '', X, projectB, opts), null);
  assert.equal(selectSwarm([{ ...ended, repoRoot: '', repoSlug: '' }], '', X, projectB, opts), null);
  // The coordinator of an ended swarm, likewise.
  assert.equal(selectSwarm([ended, otherLive], '', ended.id, projectB, opts), null);
  // In its own project the ended swarm's conversation gets that project's live swarm.
  assert.equal(selectSwarm([ended, otherLive], '', X, projectA, opts)?.id, live.id);
  // A member of both an ended and a live swarm gets the live one, whatever the order.
  assert.equal(selectSwarm([ended, live], '', X, projectB, opts)?.id, live.id);
  assert.equal(selectSwarm([live, ended], '', X, projectB, opts)?.id, live.id);
});

test('a local board is not listed beside the swarm the host places in the same project', () => {
  const native = { id: 'dddddddd-0000-4000-8000-000000000003', isLocalBoard: false, isLive: true, repoRoot: '/made-up/work/billing-web', repoSlug: 'acme-org/billing-web' };
  const local = { id: 'local-billing-web', isLocalBoard: true, isLive: true, repoRoot: '/made-up/work/billing-web', repoSlug: 'acme-org/billing-web' };
  const elsewhere = { id: 'local-orders-api', isLocalBoard: true, isLive: true, repoRoot: '/made-up/work/orders-api', repoSlug: 'acme-org/orders-api' };
  assert.deepEqual(dropShadowedLocalBoards([native, local, elsewhere]).map((x) => x.id), [native.id, elsewhere.id]);
  assert.deepEqual(dropShadowedLocalBoards([local, elsewhere]).map((x) => x.id), [local.id, elsewhere.id]);
  assert.deepEqual(dropShadowedLocalBoards([{ ...native, isLive: false, isArchived: true }, local]).map((x) => x.id).length, 2);
});

test('the lookup treats any error as unknown, keeps a chat with no project for the short time only, and does not grow without end', async () => {
  let clock = 1_000_000;
  const answers = new Map();
  const lookup = createConversationLookup({ fetchMetadata: async (id) => answers.get(id), now: () => clock, maxEntries: 4 });
  const id = (n) => `eeeeeeee-0000-4000-8000-00000000000${n}`;
  // An error given as an object, not as text.
  answers.set(id(1), { error: { code: 5, message: 'NotFound' }, response: hostAnswer({ root: COORD, folders: [REPO_ROOT] }).response });
  // A top-level chat names itself as its root. With no usable folder that is no answer.
  answers.set(id(2), hostAnswer({ root: id(2), folders: ['/made-up/gone'] }));
  lookup.get(id(1));
  lookup.get(id(2));
  await lookup.settled();
  assert.equal(lookup.get(id(1)), null);
  assert.equal(lookup.get(id(2)), null);
  let calls = 0;
  answers.set(id(2), undefined);
  const counting = createConversationLookup({
    fetchMetadata: async (x) => {
      calls += 1;
      return hostAnswer({ root: x, folders: ['/made-up/gone'] });
    },
    now: () => clock,
  });
  counting.get(id(2));
  await counting.settled();
  clock += 31_000;
  counting.get(id(2));
  await counting.settled();
  assert.equal(calls, 2, 'asked again after the short time, not the long one');
  // Old entries are dropped once there are too many.
  for (let n = 3; n <= 9; n++) {
    answers.set(id(n), hostAnswer({ root: COORD, folders: [REPO_ROOT] }));
    lookup.get(id(n));
    await lookup.settled();
  }
  assert.ok(Object.keys(lookup.snapshot()).length <= 4);
  assert.ok(id(9) in lookup.snapshot());
});

test('switching Cross-Model Review never sets up a project or starts a board in it', async (t) => {
  const { tmp, projectB, appData } = machine(t);
  const plain = initProject(path.join(tmp, 'work', 'plain-lib'), 'acme-org/plain-lib', { setUp: false });
  const opts = { appDataDirs: [appData], noRefresh: true, sendToConversation: async () => true };
  const refused = await executeOperatorAction(
    { action: 'set_cross_family', enabled: false, conversationId: OUTSIDER, workspaceUri: `file://${plain}` },
    opts
  );
  assert.equal(refused.ok, false);
  assert.match(refused.error, /not set up/);
  assert.equal(fs.existsSync(path.join(plain, '.agents')), false);

  const done = await executeOperatorAction(
    { action: 'set_cross_family', enabled: false, conversationId: OUTSIDER, workspaceUri: `file://${projectB}` },
    opts
  );
  assert.equal(done.ok, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(projectB, '.agents', 'coordinator', 'coordinator.local.json'), 'utf-8')).cross_family_review, false);
  assert.equal(fs.existsSync(path.join(projectB, '.agents', 'coordinator', 'runtime', 'board.jsonl')), false, 'no board file appears in a project with no swarm');
});

test('a refused action carries its reason where the page shows it', async (t) => {
  const { appData } = machine(t);
  const res = await executeOperatorAction(
    { action: 'refresh', conversationId: OUTSIDER },
    { appDataDirs: [appData], noRefresh: true, convLookup: await primed({}), sendToConversation: async () => true }
  );
  assert.equal(res.ok, false);
  assert.equal(res.projectUnknown, true);
  assert.match(res.error, /which project/);
  assert.match(APP_JS_TEXT, /out\.error \|\| out\.message \|\|/);
});

test('every Node test file loads the isolation module before anything else of its own', () => {
  const files = [
    ...fs.readdirSync(path.join(REPO_ROOT, 'tests', 'node')).filter((n) => n.endsWith('.test.mjs')).map((n) => path.join(REPO_ROOT, 'tests', 'node', n)),
    path.join(REPO_ROOT, 'tests', 'test_board_sidecar.mjs'),
  ];
  assert.ok(files.length >= 15);
  for (const file of files) {
    const imports = fs.readFileSync(file, 'utf-8').split('\n').filter((line) => /^import\s/.test(line));
    assert.match(imports[0] || '', /_isolate\.mjs';$/, `${path.basename(file)} must import _isolate.mjs first`);
  }
});

test('with no swarm and no known project the board is empty and touches no project', async (t) => {
  const { projectA, projectB, appData } = machine(t);
  const beforeA = agentsOf(projectA);
  const beforeB = agentsOf(projectB);
  const pluginAgents = path.join(REPO_ROOT, '.agents');
  const pluginBefore = filesUnder(pluginAgents);
  const lookup = await primed({});
  const snap = buildFullState({ currentConvId: OUTSIDER }, null, {
    appDataDirs: [appData],
    convLookup: lookup,
    noRefresh: true,
  });
  assert.equal(snap.swarm, null);
  assert.equal(snap.projectUnknown, true);
  assert.match(snap.projectUnknownReason, /which project/);
  assert.equal(snap.activeRepoRoot, '');
  assert.equal(snap.repo.repoRoot, '');
  assert.equal(snap.repo.repoSlug, '');
  assert.deepEqual(snap.tickets, []);
  assert.deepEqual(snap.upNext?.items || [], []);
  assert.deepEqual(agentsOf(projectA), beforeA);
  assert.deepEqual(agentsOf(projectB), beforeB);
  assert.deepEqual(filesUnder(pluginAgents), pluginBefore, 'the plugin folder is not a fallback');
  // The Scorecard of an unknown project is empty and reads nothing.
  const card = board.buildScorecardAnswer({ snap, window: 'all' });
  assert.equal(card.projectUnknown, true);
  assert.equal(card.kpis.trackedTickets, 0);
});

test('a conversation the host knows gets its own project before the folder arrives', async (t) => {
  const { projectA, projectB, appData } = machine(t);
  const lookup = await primed({
    [OUTSIDER]: hostAnswer({ root: OUTSIDER, folders: [projectB], names: ['acme-org/billing-web'] }),
    [HELPER]: hostAnswer({ root: OUTSIDER, folders: [projectA], names: ['acme-org/orders-api'] }),
  });
  const opts = { appDataDirs: [appData], convLookup: lookup, noRefresh: true };
  // Two chats in different projects, neither with a folder from the page yet.
  const inB = buildFullState({ currentConvId: OUTSIDER }, null, opts);
  const inA = buildFullState({ currentConvId: HELPER }, null, opts);
  assert.equal(inB.swarm, null);
  assert.equal(inB.activeRepoRoot, projectB);
  assert.equal(inA.swarm?.id, COORD);
  assert.equal(inA.activeRepoRoot, projectA);
  assert.notEqual(board.stateCacheKey({ currentConvId: OUTSIDER, convProjectRoot: projectB }), board.stateCacheKey({ currentConvId: HELPER, convProjectRoot: projectA }));
  assert.notEqual(board.stateCacheKey({ currentConvId: OUTSIDER }), board.stateCacheKey({ currentConvId: HELPER }));
});

test('a swarm picked by hand reads and writes only its own project', async (t) => {
  const { projectA, projectB, appData } = machine(t);
  const beforeB = agentsOf(projectB);
  const opts = { appDataDirs: [appData], noRefresh: true };
  // The address holds the chosen swarm; the page is opened from project B.
  const snap = buildFullState({ requestedSwarmId: COORD, currentConvId: OUTSIDER, explicitRepoDir: projectB }, null, opts);
  assert.equal(snap.swarm?.id, COORD);
  assert.equal(snap.selection, 'requested');
  assert.equal(snap.activeRepoRoot, projectA, 'the swarm brings its own project');
  assert.equal(snap.repo.repoSlug, 'acme-org/orders-api');
  assert.equal(snap.conversationRepoRoot, projectB);
  assert.deepEqual(agentsOf(projectB), beforeB);
  assert.match(
    fs.readFileSync(path.join(projectA, '.agents', 'coordinator', 'runtime', 'board_ledger.jsonl'), 'utf-8'),
    /"acme-org\/orders-api#7"/
  );
  // An action sent from that page lands in the swarm's project as well.
  const sent = [];
  const res = await executeOperatorAction(
    { action: 'pause_ticket', issue: 7, swarmId: COORD, conversationId: OUTSIDER, workspaceUri: `file://${projectB}` },
    { snap, sendToConversation: (id, msg) => sent.push([id, msg]) }
  );
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(agentsOf(projectB), beforeB);
  assert.ok(loadOperatorState(projectA).pausedIssues['7'] || loadOperatorState(projectA).pausedIssues[7]);

  // When the chosen swarm is gone, the page is told, and gets the normal answer for its
  // own project.
  const gone = buildFullState(
    { requestedSwarmId: 'cccccccc-0000-4000-8000-00000000dead', currentConvId: OUTSIDER, explicitRepoDir: projectB },
    null,
    opts
  );
  assert.equal(gone.requestedSwarmMissing, true);
  assert.equal(gone.swarm, null);
  assert.equal(gone.activeRepoRoot, projectB);
});

test('a swarm whose project cannot be told is shown, and no project file is touched', async (t) => {
  const { projectA, projectB, appData } = machine(t);
  // A brand-new swarm: no message or transcript names a folder yet.
  const fresh = 'dddddddd-0000-4000-8000-000000000004';
  const sdir = path.join(appData, 'brain', fresh, '.system_generated', 'swarm');
  fs.mkdirSync(sdir, { recursive: true });
  fs.writeFileSync(
    path.join(sdir, 'members.json'),
    JSON.stringify({ title: 'New wave', members: { coordinator: { conversation_id: fresh, role: 'coordinator', killed: false, wake_mode: 'working' } } })
  );
  fs.writeFileSync(path.join(sdir, 'board.jsonl'), `${JSON.stringify({ seq: 1, ts: new Date().toISOString(), agent: 'coordinator', text: '[#3] @coordinator PLAN_APPROVED' })}\n`);
  const beforeA = agentsOf(projectA);
  const beforeB = agentsOf(projectB);
  const unknown = buildFullState({ currentConvId: fresh }, null, { appDataDirs: [appData], convLookup: await primed({}), noRefresh: true });
  assert.equal(unknown.swarm?.id, fresh);
  assert.equal(unknown.projectUnknown, true);
  assert.equal(unknown.activeRepoRoot, '');
  assert.deepEqual(agentsOf(projectA), beforeA);
  assert.deepEqual(agentsOf(projectB), beforeB);
  // Once the host names the coordinator's folder, the swarm has its project.
  const lookup = await primed({ [fresh]: hostAnswer({ root: fresh, folders: [projectB], names: ['acme-org/billing-web'] }) });
  const known = buildFullState({ currentConvId: fresh }, null, { appDataDirs: [appData], convLookup: lookup, noRefresh: true });
  assert.equal(known.swarm?.id, fresh);
  assert.equal(known.projectUnknown, false);
  assert.equal(known.activeRepoRoot, projectB);
  assert.deepEqual(agentsOf(projectA), beforeA);
});

// ---------------------------------------------------------------------------
// The stores hold the rule themselves
// ---------------------------------------------------------------------------

test('the history store refuses rows of another project', (t) => {
  const { projectA, projectB } = machine(t);
  const ledgerB = path.join(projectB, '.agents', 'coordinator', 'runtime', 'board_ledger.jsonl');
  const store = new LedgerStore({ repoRoot: projectB });
  const tickets = [{ issue: 7, title: 'Another project ticket', gate: 2, workers: [] }];
  // Rows under another project's name.
  const bySlug = store.recordSnapshot({ repoSlug: 'acme-org/orders-api', tickets, nowMs: Date.now() });
  assert.deepEqual([bySlug.appended, bySlug.written, bySlug.refused], [0, false, 'foreign_project']);
  // Rows under this project's name that come from a swarm of another project.
  const bySource = store.recordSnapshot({
    repoSlug: 'acme-org/billing-web',
    tickets,
    nowMs: Date.now(),
    sourceRepoRoot: projectA,
  });
  assert.deepEqual([bySource.appended, bySource.written, bySource.refused], [0, false, 'foreign_project']);
  assert.equal(fs.existsSync(ledgerB), false, 'nothing was saved');
  assert.equal(store.getTicketRecords({ repoSlug: 'acme-org/billing-web' }).length, 0);
  assert.equal(store.getTicketRecords({ repoSlug: 'acme-org/orders-api' }).length, 0);
  assert.ok(store.warnings.some((w) => w.kind === 'foreign_rows'), JSON.stringify(store.warnings));
  // Its own rows are saved as before.
  const own = store.recordSnapshot({ repoSlug: 'acme-org/billing-web', tickets, nowMs: Date.now(), sourceRepoRoot: projectB });
  assert.equal(own.appended, 1);
  assert.match(fs.readFileSync(ledgerB, 'utf-8'), /"acme-org\/billing-web#7"/);
  // Rows another store held are not taken over when they are another project's.
  const other = new LedgerStore({ repoRoot: projectA });
  other.recordSnapshot({ repoSlug: 'acme-org/orders-api', tickets, nowMs: Date.now(), sourceRepoRoot: projectA });
  assert.equal(store.adoptRows(other), 0);
  assert.doesNotMatch(fs.readFileSync(ledgerB, 'utf-8'), /orders-api/);
});

test('operator state loaded for one project cannot be saved into another', (t) => {
  const { projectA, projectB } = machine(t);
  const stateA = loadOperatorState(projectA);
  stateA.pausedIssues['7'] = { pausedAt: 'now' };
  const fileB = path.join(projectB, '.agents', 'coordinator', 'runtime', 'operator_state.json');
  assert.equal(saveOperatorState(projectB, stateA), false);
  assert.equal(fs.existsSync(fileB), false);
  assert.ok(
    board.getDataWarnings(projectB).some((w) => w.kind === 'foreign_state'),
    JSON.stringify(board.getDataWarnings(projectB))
  );
  // Into its own project it saves.
  assert.equal(saveOperatorState(projectA, stateA), true);
  assert.equal(saveOperatorState(projectB, loadOperatorState(projectB)), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(fileB, 'utf-8')).pausedIssues, {});
});

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

test('an action for a folder that is no project is refused and writes nowhere', async (t) => {
  const { projectA, projectB, appData } = machine(t);
  const notAProject = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-not-a-project-'));
  t.after(() => fs.rmSync(notAProject, { recursive: true, force: true }));
  assert.equal(resolveWorkspaceRepoDir(`file://${notAProject}`), '');
  const beforeA = agentsOf(projectA);
  const beforeB = agentsOf(projectB);
  const pluginBefore = filesUnder(path.join(REPO_ROOT, '.agents'));
  const sent = [];
  const res = await executeOperatorAction(
    {
      action: 'distill_ci_failure',
      id: '73:3333333:secret-hygiene',
      pr: 73,
      issue: 13,
      area: 'area:auth',
      category: 'LOCAL_CI_GAP',
      signature: 'secret-scan:gitleaks',
      workspaceUri: `file://${notAProject}`,
      conversationId: OUTSIDER,
    },
    { sendToConversation: (id, msg) => sent.push([id, msg]), appDataDirs: [appData], noRefresh: true, convLookup: await primed({}) }
  );
  assert.equal(res.ok, false);
  assert.equal(res.projectUnknown, true);
  assert.match(res.message, /which project/);
  assert.deepEqual(sent, [], 'nothing was sent either');
  assert.deepEqual(fs.readdirSync(notAProject), []);
  assert.deepEqual(agentsOf(projectA), beforeA);
  assert.deepEqual(agentsOf(projectB), beforeB);
  assert.deepEqual(filesUnder(path.join(REPO_ROOT, '.agents')), pluginBefore);
});

test('a folder that init has set up is a project even with no git folder', async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coord-set-up-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(resolveWorkspaceRepoDir(`file://${dir}`), '');
  fs.mkdirSync(path.join(dir, '.agents', 'coordinator'), { recursive: true });
  assert.equal(resolveWorkspaceRepoDir(`file://${dir}`), dir);
  assert.equal(resolveWorkspaceRepoDir(dir), dir);
});

// ---------------------------------------------------------------------------
// The page
// ---------------------------------------------------------------------------

const APP_JS = APP_JS_TEXT;

function functionSource(name) {
  const start = APP_JS.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `app.js has no function ${name}`);
  let depth = 0;
  for (let i = APP_JS.indexOf('{', start); i < APP_JS.length; i++) {
    if (APP_JS[i] === '{') depth += 1;
    if (APP_JS[i] === '}') depth -= 1;
    if (depth === 0) return APP_JS.slice(start, i + 1);
  }
  throw new Error(`unbalanced ${name}`);
}

function swarmSelect(swarms, activeId, { showAll = false } = {}) {
  const ctx = vm.createContext({
    ui: { showAllSwarms: showAll },
    esc: (s) => String(s),
    formatSwarmOptionLabel: (s, o = {}) => `${s.title}${o.showRepo ? ` [${s.repoSlug}]` : ''}`,
  });
  vm.runInContext(`${functionSource('buildSwarmSelectHtml')}; this.out = buildSwarmSelectHtml;`, ctx);
  return ctx.out(swarms, activeId, false);
}

test('a test file run from a linked worktree notices a write to the main checkout', (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coord-linked-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const main = path.join(tmp, 'main');
  const side = path.join(main, '.local', 'worktrees', 'side');
  fs.mkdirSync(path.join(main, '.git', 'worktrees', 'side'), { recursive: true });
  fs.mkdirSync(side, { recursive: true });
  fs.writeFileSync(path.join(side, '.git'), `gitdir: ${path.join(main, '.git', 'worktrees', 'side')}\n`);
  assert.equal(parentCheckoutOf(side), main);
  assert.equal(parentCheckoutOf(main), '', 'a plain checkout has no main checkout');
  assert.equal(parentCheckoutOf(path.join(tmp, 'nowhere')), '');

  const state = path.join(main, '.agents', 'coordinator', 'runtime', 'operator_state.json');
  assert.deepEqual(listCoordinatorFiles(main), {});
  fs.mkdirSync(path.dirname(state), { recursive: true });
  fs.writeFileSync(state, '{}');
  fs.utimesSync(state, 1_700_000_000, 1_700_000_000);
  const before = listCoordinatorFiles(main);
  assert.deepEqual(Object.keys(before), ['runtime/operator_state.json']);
  assert.deepEqual(changedFiles(before, listCoordinatorFiles(main)), []);
  fs.writeFileSync(state, '{"scorecardActions":{}}');
  fs.writeFileSync(path.join(path.dirname(state), 'gh_meta_cache.json'), '{}');
  assert.deepEqual(changedFiles(before, listCoordinatorFiles(main)), [
    'added: runtime/gh_meta_cache.json',
    'changed: runtime/operator_state.json',
  ]);
  fs.rmSync(state);
  assert.deepEqual(changedFiles(before, listCoordinatorFiles(main)), [
    'added: runtime/gh_meta_cache.json',
    'removed: runtime/operator_state.json',
  ]);
});

test('the dropdown never offers another project swarm as the choice for this project', () => {
  const other = { id: 's-other', title: 'Orders wave', repoSlug: 'acme-org/orders-api', matchesActiveRepo: false, isLive: true, isArchived: false };
  const closed = swarmSelect([other], '');
  const options = [...closed.matchAll(/<option value="([^"]*)"[^>]*>([^<]*)<\/option>/g)].map((m) => [m[1], m[2]]);
  assert.equal(options[0][0], '');
  assert.equal(options[0][1], 'No active swarm for this project');
  assert.equal(options[1][0], '__show_all_swarms__');
  assert.match(options[1][1], /other repos \(1\)/);
  assert.equal(options.length, 2, 'the other project swarm is not in the short list');
  // Opened up, the empty choice stays first, so the list does not pick a swarm by itself.
  const open = swarmSelect([other], '', { showAll: true });
  assert.match(open, /^<option value="">No active swarm for this project<\/option>/);
  assert.match(open, /value="s-other"/);
  // With nothing at all on the machine.
  assert.match(swarmSelect([], ''), /No active swarm/);
  // A project with its own live swarm is as before.
  const mine = { id: 's-mine', title: 'Billing wave', repoSlug: 'acme-org/billing-web', matchesActiveRepo: true, isLive: true, isArchived: false };
  const own = swarmSelect([mine, other], 's-mine');
  assert.match(own, /^<option value="s-mine">/);
  assert.doesNotMatch(own, /No active swarm for this project/);
  assert.doesNotMatch(own, /__live_repo__/);
  // A project with only archived swarms offers a selectable Live repository option both when
  // Live repository is active and when an archived swarm is selected (short and expanded lists).
  const archivedMine = { id: 's-arch', title: 'Archived wave', repoSlug: 'acme-org/billing-web', matchesActiveRepo: true, isLive: false, isArchived: true };
  const liveRepoOpts = swarmSelect([archivedMine], '__live_repo__');
  assert.match(liveRepoOpts, /<option value="__live_repo__">Live repository \(no active swarm\)<\/option>/);
  assert.match(liveRepoOpts, /value="s-arch"/);
  const archivedSelectedClosed = swarmSelect([archivedMine], 's-arch');
  assert.match(archivedSelectedClosed, /<option value="__live_repo__">Live repository \(no active swarm\)<\/option>/);
  assert.match(archivedSelectedClosed, /value="s-arch"/);
  const archivedSelectedOpen = swarmSelect([archivedMine], 's-arch', { showAll: true });
  assert.match(archivedSelectedOpen, /<option value="__live_repo__">Live repository \(no active swarm\)<\/option>/);
  assert.match(archivedSelectedOpen, /value="s-arch"/);
});

test('the page handles no swarm, an unknown project and a swarm that is gone', () => {
  // Revive is off when there is no swarm to revive.
  assert.match(APP_JS, /getElementById\('btn-revive'\)\.disabled = [^;]*!data\.swarm/);
  // The empty state says the project is unknown instead of offering to start a swarm.
  assert.match(APP_JS, /data\.projectUnknown/);
  assert.match(APP_JS, /does not know which project/);
  // A hand-picked swarm that no longer exists is dropped from the address.
  assert.match(APP_JS, /data\.requestedSwarmMissing/);
  // Hiding the long list goes back to this project's empty choice.
  const handler = APP_JS.slice(APP_JS.indexOf("val === '__hide_all_swarms__'"), APP_JS.indexOf('ui.userPinnedSwarm = Boolean(val)'));
  assert.match(handler, /ui\.selectedSwarmId = ''/);
});
