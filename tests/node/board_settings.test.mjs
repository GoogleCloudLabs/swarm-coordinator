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

// Gate 2 red-first behavioral tests for Issue #155:
// Board Settings panel & /api/settings backend (merge, validation, atomic writes,
// .gitignore preservation, reset, uninitialized guard, token/scope auth, Demo Mode, UI sync).

import { TEST_HOME } from './_isolate.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BOARD_DIR = path.join(REPO_ROOT, 'sidecars', 'board');
const MAIN_MJS = path.join(BOARD_DIR, 'main.mjs');
const SETTINGS_MJS = path.join(BOARD_DIR, 'lib', 'settings.mjs');
const SETTINGS_UI_JS = path.join(BOARD_DIR, 'ui', 'settings.js');
const SCRIPTS_DIR = path.join(REPO_ROOT, 'skills', 'coordinator', 'scripts');

const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coord-board-settings-')));
process.on('exit', () => fs.rmSync(work, { recursive: true, force: true }));

function sha256File(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

function makeUuid(n) {
  return `aaaaaaaa-bbbb-4ccc-8ddd-${String(n).padStart(12, '0')}`;
}

function initGitProject(name, { initialized = true, slug = `acme-org/${name}` } = {}) {
  const dir = path.join(work, `${name}-${Math.random().toString(16).slice(2, 8)}`);
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['remote', 'add', 'origin', `https://github.com/${slug}.git`], { cwd: dir });
  if (initialized) {
    fs.mkdirSync(path.join(dir, '.agents', 'coordinator', 'runtime'), { recursive: true });
  }
  return fs.realpathSync(dir);
}

function makeSwarm(id, repoDir, { title = 'Settings Test Wave' } = {}) {
  const sdir = path.join(TEST_HOME, '.gemini', 'host-app', 'brain', id, '.system_generated', 'swarm');
  fs.mkdirSync(sdir, { recursive: true });
  fs.writeFileSync(
    path.join(sdir, 'members.json'),
    JSON.stringify({
      title,
      members: {
        coordinator: { conversation_id: id, role: 'coordinator', killed: false, wake_mode: 'waiting' },
      },
    })
  );
  fs.writeFileSync(
    path.join(sdir, 'board.jsonl'),
    `${JSON.stringify({
      seq: 1,
      ts: '2026-11-10T12:00:00Z',
      agent: 'coordinator',
      kind: 'brief',
      text: `Working in WORKSPACE_PATH: ${repoDir}`,
    })}\n`
  );
}

function loadPythonDefaultConfig() {
  const py = spawnSync(
    'python3',
    [
      '-c',
      'import json, sys; sys.path.insert(0, sys.argv[1]); from coord_lib.config import DEFAULT_CONFIG; print(json.dumps(DEFAULT_CONFIG))',
      SCRIPTS_DIR,
    ],
    { encoding: 'utf-8', timeout: 15_000 }
  );
  assert.equal(py.status, 0, py.stderr || py.stdout);
  return JSON.parse(py.stdout);
}

async function startTestServer(handler) {
  const srv = http.createServer(handler);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => srv.close(resolve)),
  };
}

function withCleanConfigEnv(fn) {
  const prevCfg = process.env.COORDINATOR_CONFIG_PATH;
  const prevLocal = process.env.COORDINATOR_LOCAL_CONFIG_PATH;
  delete process.env.COORDINATOR_CONFIG_PATH;
  delete process.env.COORDINATOR_LOCAL_CONFIG_PATH;
  const restore = () => {
    if (prevCfg === undefined) delete process.env.COORDINATOR_CONFIG_PATH;
    else process.env.COORDINATOR_CONFIG_PATH = prevCfg;
    if (prevLocal === undefined) delete process.env.COORDINATOR_LOCAL_CONFIG_PATH;
    else process.env.COORDINATOR_LOCAL_CONFIG_PATH = prevLocal;
  };
  try {
    const out = fn();
    if (out && typeof out.then === 'function') return out.finally(restore);
    restore();
    return out;
  } catch (err) {
    restore();
    throw err;
  }
}

test('1. Schema and DEFAULT_COORDINATOR_CONFIG match Python DEFAULT_CONFIG (37 keys, 5 groups, Apache headers)', async () => {
  assert.ok(fs.existsSync(SETTINGS_MJS), 'Expected sidecars/board/lib/settings.mjs to exist');
  assert.ok(fs.existsSync(SETTINGS_UI_JS), 'Expected sidecars/board/ui/settings.js to exist');
  for (const p of [SETTINGS_MJS, SETTINGS_UI_JS]) {
    const header = fs.readFileSync(p, 'utf-8').split('\n').slice(0, 20).join('\n');
    assert.ok(
      header.includes('Copyright 2026 Google LLC') &&
        header.includes('Licensed under the Apache License, Version 2.0') &&
        header.includes('http://www.apache.org/licenses/LICENSE-2.0'),
      `${path.relative(REPO_ROOT, p)} must carry the Apache 2.0 header`
    );
  }

  const pyDefaults = loadPythonDefaultConfig();
  const pyKeys = Object.keys(pyDefaults).sort();
  assert.equal(pyKeys.length, 37, `Expected 37 keys in Python DEFAULT_CONFIG, got ${pyKeys.length}`);

  const settingsMod = await import(pathToFileURL(SETTINGS_MJS).href);
  const mainMod = await import(pathToFileURL(MAIN_MJS).href);

  assert.strictEqual(mainMod.DEFAULT_COORDINATOR_CONFIG, settingsMod.DEFAULT_COORDINATOR_CONFIG);
  assert.strictEqual(mainMod.SETTINGS_SCHEMA, settingsMod.SETTINGS_SCHEMA);
  assert.strictEqual(mainMod.getProjectSettings, settingsMod.getProjectSettings);
  assert.strictEqual(mainMod.saveProjectSettings, settingsMod.saveProjectSettings);
  assert.strictEqual(mainMod.resetProjectSettings, settingsMod.resetProjectSettings);
  assert.strictEqual(mainMod.validateSettingsPayload, settingsMod.validateSettingsPayload);

  const jsDefaults = settingsMod.DEFAULT_COORDINATOR_CONFIG;
  assert.deepEqual(Object.keys(jsDefaults).sort(), pyKeys);
  for (const key of pyKeys) {
    assert.deepEqual(jsDefaults[key], pyDefaults[key], `Default mismatch for ${key}`);
  }

  const schemaFields = settingsMod.SETTINGS_SCHEMA.fields || {};
  assert.deepEqual(Object.keys(schemaFields).sort(), pyKeys);
  const sectionIds = new Set((settingsMod.SETTINGS_SCHEMA.sections || []).map((s) => s.id));
  for (const requiredId of ['delivery', 'backlog', 'trust', 'gates', 'advanced']) {
    assert.ok(sectionIds.has(requiredId), `Missing settings section ${requiredId}`);
  }
});

test('2. GET /api/settings merges defaults, coordinator.json, and coordinator.local.json with accurate source badges and layer parity', async () => {
  await withCleanConfigEnv(async () => {
    const repoDir = initGitProject('settings-merge', { initialized: true });
    const repoCfgPath = path.join(repoDir, '.agents', 'coordinator', 'coordinator.json');
    const localCfgPath = path.join(repoDir, '.agents', 'coordinator', 'coordinator.local.json');

    fs.writeFileSync(
      repoCfgPath,
      JSON.stringify(
        {
          base_branch: 'develop',
          settle_seconds: 180,
          default_reviewers: ['alice'],
          bot_logins: ['repo-bot[bot]'],
          scoped_gates: { 'web/': 'npm test', 'api/': 'pytest tests/api' },
          path_gates: { 'docs/**': 'python3 scripts/check_docs.py' },
        },
        null,
        2
      )
    );
    fs.writeFileSync(
      localCfgPath,
      JSON.stringify(
        {
          settle_seconds: 60,
          auto_merge: true,
          bot_logins: ['local-bot[bot]'],
          scoped_gates: { 'api/': 'pytest -q tests/api' },
        },
        null,
        2
      )
    );

    const { createBoardRequestHandler } = await import(pathToFileURL(MAIN_MJS).href);
    const srv = await startTestServer(createBoardRequestHandler({ boundRepoRoot: repoDir }));
    try {
      const resp = await fetch(`${srv.baseUrl}/api/settings`);
      assert.equal(resp.status, 200);
      const body = await resp.json();

      assert.equal(body.ok, true);
      assert.equal(body.demo, false);
      assert.equal(body.initialized, true);
      assert.equal(body.repoRoot, repoDir);
      assert.equal(body.paths.repoConfig, repoCfgPath);
      assert.equal(body.paths.localConfig, localCfgPath);

      const byKey = new Map(body.fields.map((f) => [f.key, f]));
      assert.equal(byKey.get('dry_run').value, false);
      assert.equal(byKey.get('dry_run').source, 'default');
      assert.equal(byKey.get('dry_run').hasLocalOverride, false);

      assert.equal(byKey.get('base_branch').value, 'develop');
      assert.equal(byKey.get('base_branch').source, 'repo');
      assert.equal(byKey.get('base_branch').hasLocalOverride, false);
      assert.deepEqual(byKey.get('default_reviewers').value, ['alice']);
      assert.equal(byKey.get('default_reviewers').source, 'repo');

      assert.equal(byKey.get('settle_seconds').value, 60);
      assert.equal(byKey.get('settle_seconds').source, 'local');
      assert.equal(byKey.get('settle_seconds').hasLocalOverride, true);
      assert.equal(byKey.get('auto_merge').value, true);
      assert.equal(byKey.get('auto_merge').source, 'local');

      // Parity with coord_lib/config.py _merge_config_layer:
      // bot_logins is sorted union across default + repo + local; scoped_gates merges dicts.
      const bots = byKey.get('bot_logins').value;
      assert.ok(bots.includes('github-actions[bot]'));
      assert.ok(bots.includes('repo-bot[bot]'));
      assert.ok(bots.includes('local-bot[bot]'));
      assert.deepEqual([...bots].sort(), bots);
      assert.equal(byKey.get('bot_logins').source, 'local');

      assert.deepEqual(byKey.get('scoped_gates').value, {
        'web/': 'npm test',
        'api/': 'pytest -q tests/api',
      });
      assert.equal(byKey.get('scoped_gates').source, 'local');
      assert.deepEqual(byKey.get('path_gates').value, {
        'docs/**': 'python3 scripts/check_docs.py',
      });
      assert.equal(byKey.get('path_gates').source, 'repo');
    } finally {
      await srv.close();
    }
  });
});

test('3. POST /api/settings local save preserves .gitignore, writes atomically, refreshes rc.info/state cache, and notifies Coordinator on policy change', async () => {
  await withCleanConfigEnv(async () => {
    const repoDir = initGitProject('settings-local-save', { initialized: true });
    const coordDir = path.join(repoDir, '.agents', 'coordinator');
    const gitignorePath = path.join(coordDir, '.gitignore');
    const repoCfgPath = path.join(coordDir, 'coordinator.json');
    const localCfgPath = path.join(coordDir, 'coordinator.local.json');

    fs.writeFileSync(gitignorePath, 'custom-scratch.log\n');
    fs.writeFileSync(repoCfgPath, `${JSON.stringify({ base_branch: 'main', settle_seconds: 300 }, null, 2)}\n`);
    fs.writeFileSync(localCfgPath, `${JSON.stringify({ owner_login: 'existing-owner' }, null, 2)}\n`);
    const repoShaBefore = sha256File(repoCfgPath);

    const swarmId = makeUuid(101);
    makeSwarm(swarmId, repoDir);
    const sentMessages = [];

    const { createBoardRequestHandler } = await import(pathToFileURL(MAIN_MJS).href);
    const handler = createBoardRequestHandler({
      boundRepoRoot: repoDir,
      token: 'tok-local',
      sendToConversation: async (convId, text) => {
        sentMessages.push({ convId, text });
      },
    });
    const srv = await startTestServer(handler);
    try {
      // Prime state snapshot & file caches before save.
      const stateBefore = await (await fetch(`${srv.baseUrl}/api/state?swarmId=${swarmId}`)).json();
      assert.equal(stateBefore.repo.crossFamilyReview, true);
      assert.equal(stateBefore.repo.settleSeconds, 300);

      const postResp = await fetch(`${srv.baseUrl}/api/settings`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-sidecar-token': 'tok-local',
        },
        body: JSON.stringify({
          target: 'local',
          swarmId,
          updates: {
            settle_seconds: 420,
            auto_merge: true,
            cross_family_review: false,
            ready_labels: ['ready-for-agent', 'p0'],
          },
        }),
      });
      assert.equal(postResp.status, 200);
      const postBody = await postResp.json();
      assert.equal(postBody.ok, true);
      assert.equal(postBody.target, 'local');
      assert.equal(postBody.policyChanged, true);

      // coordinator.json untouched; coordinator.local.json merged with existing owner_login.
      assert.equal(sha256File(repoCfgPath), repoShaBefore);
      const savedLocal = JSON.parse(fs.readFileSync(localCfgPath, 'utf-8'));
      assert.equal(savedLocal.owner_login, 'existing-owner');
      assert.equal(savedLocal.settle_seconds, 420);
      assert.equal(savedLocal.auto_merge, true);
      assert.equal(savedLocal.cross_family_review, false);
      assert.deepEqual(savedLocal.ready_labels, ['ready-for-agent', 'p0']);

      // .gitignore preserves custom entry and ensures coordinator.local.json is ignored.
      const giLines = fs
        .readFileSync(gitignorePath, 'utf-8')
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      assert.ok(giLines.includes('custom-scratch.log'));
      assert.ok(giLines.includes('coordinator.local.json'));

      // fileCache / rc.info / stateSnapshotCache refreshed immediately.
      const stateAfter = await (await fetch(`${srv.baseUrl}/api/state?swarmId=${swarmId}`)).json();
      assert.equal(stateAfter.repo.crossFamilyReview, false);
      assert.equal(stateAfter.repo.settleSeconds, 420);
      assert.equal(stateAfter.repo.autoMerge, true);

      // Active Coordinator notified on policy change.
      assert.ok(sentMessages.length >= 1, 'Expected active Coordinator notification on policy change');
      assert.equal(sentMessages[0].convId, swarmId);
      assert.match(sentMessages[0].text, /Policy|coordinator\.local\.json|cross_family_review|settle_seconds/i);
    } finally {
      await srv.close();
    }
  });
});

test('4. POST /api/settings repo save writes coordinator.json without mutating coordinator.local.json', async () => {
  await withCleanConfigEnv(async () => {
    const repoDir = initGitProject('settings-repo-save', { initialized: true });
    const coordDir = path.join(repoDir, '.agents', 'coordinator');
    const repoCfgPath = path.join(coordDir, 'coordinator.json');
    const localCfgPath = path.join(coordDir, 'coordinator.local.json');

    fs.writeFileSync(repoCfgPath, `${JSON.stringify({ base_branch: 'main' }, null, 2)}\n`);
    fs.writeFileSync(localCfgPath, `${JSON.stringify({ dry_run: true }, null, 2)}\n`);
    const localShaBefore = sha256File(localCfgPath);

    const { createBoardRequestHandler } = await import(pathToFileURL(MAIN_MJS).href);
    const srv = await startTestServer(createBoardRequestHandler({ boundRepoRoot: repoDir }));
    try {
      const resp = await fetch(`${srv.baseUrl}/api/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          target: 'repo',
          updates: {
            base_branch: 'release/v2',
            default_reviewers: ['sramirez', 'mchen'],
            scoped_gates: { 'web/': 'npm run check' },
          },
        }),
      });
      assert.equal(resp.status, 200);
      const body = await resp.json();
      assert.equal(body.ok, true);
      assert.equal(body.target, 'repo');

      assert.equal(sha256File(localCfgPath), localShaBefore);
      const savedRepo = JSON.parse(fs.readFileSync(repoCfgPath, 'utf-8'));
      assert.equal(savedRepo.base_branch, 'release/v2');
      assert.deepEqual(savedRepo.default_reviewers, ['sramirez', 'mchen']);
      assert.deepEqual(savedRepo.scoped_gates, { 'web/': 'npm run check' });

      const byKey = new Map(body.fields.map((f) => [f.key, f]));
      assert.equal(byKey.get('base_branch').source, 'repo');
      assert.equal(byKey.get('dry_run').source, 'local');
    } finally {
      await srv.close();
    }
  });
});

test('5. Reset single local override and reset all local overrides clean coordinator.local.json and restore repo/default fallback', async () => {
  await withCleanConfigEnv(async () => {
    const repoDir = initGitProject('settings-reset', { initialized: true });
    const coordDir = path.join(repoDir, '.agents', 'coordinator');
    const repoCfgPath = path.join(coordDir, 'coordinator.json');
    const localCfgPath = path.join(coordDir, 'coordinator.local.json');

    fs.writeFileSync(repoCfgPath, `${JSON.stringify({ settle_seconds: 180, base_branch: 'trunk' }, null, 2)}\n`);
    fs.writeFileSync(
      localCfgPath,
      `${JSON.stringify({ settle_seconds: 30, base_branch: 'local-tmp', dry_run: true }, null, 2)}\n`
    );

    const { createBoardRequestHandler } = await import(pathToFileURL(MAIN_MJS).href);
    const srv = await startTestServer(createBoardRequestHandler({ boundRepoRoot: repoDir }));
    try {
      // Single key reset -> falls back to repo value (180), leaves other local overrides intact.
      const r1 = await fetch(`${srv.baseUrl}/api/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resetKeys: ['settle_seconds'] }),
      });
      assert.equal(r1.status, 200);
      const b1 = await r1.json();
      const map1 = new Map(b1.fields.map((f) => [f.key, f]));
      assert.equal(map1.get('settle_seconds').value, 180);
      assert.equal(map1.get('settle_seconds').source, 'repo');
      assert.equal(map1.get('settle_seconds').hasLocalOverride, false);
      assert.equal(map1.get('base_branch').source, 'local');
      assert.equal(map1.get('dry_run').source, 'local');

      const localAfterSingle = JSON.parse(fs.readFileSync(localCfgPath, 'utf-8'));
      assert.equal(Object.hasOwn(localAfterSingle, 'settle_seconds'), false);
      assert.equal(localAfterSingle.base_branch, 'local-tmp');

      // Reset all local overrides -> writes clean `{}` and restores repo/default layers.
      const r2 = await fetch(`${srv.baseUrl}/api/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resetAllLocal: true }),
      });
      assert.equal(r2.status, 200);
      const b2 = await r2.json();
      const map2 = new Map(b2.fields.map((f) => [f.key, f]));
      assert.equal(map2.get('base_branch').value, 'trunk');
      assert.equal(map2.get('base_branch').source, 'repo');
      assert.equal(map2.get('dry_run').value, false);
      assert.equal(map2.get('dry_run').source, 'default');
      assert.deepEqual(JSON.parse(fs.readFileSync(localCfgPath, 'utf-8')), {});
    } finally {
      await srv.close();
    }
  });
});

test('6. POST /api/settings returns HTTP 400 with per-field validation errors and leaves config files untouched', async () => {
  await withCleanConfigEnv(async () => {
    const repoDir = initGitProject('settings-validation', { initialized: true });
    const coordDir = path.join(repoDir, '.agents', 'coordinator');
    const repoCfgPath = path.join(coordDir, 'coordinator.json');
    const localCfgPath = path.join(coordDir, 'coordinator.local.json');
    fs.writeFileSync(repoCfgPath, '{}\n');
    fs.writeFileSync(localCfgPath, '{}\n');
    const repoShaBefore = sha256File(repoCfgPath);
    const localShaBefore = sha256File(localCfgPath);

    const { createBoardRequestHandler } = await import(pathToFileURL(MAIN_MJS).href);
    const srv = await startTestServer(createBoardRequestHandler({ boundRepoRoot: repoDir }));
    try {
      const resp = await fetch(`${srv.baseUrl}/api/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          target: 'local',
          updates: {
            auto_merge: 'yes',
            settle_seconds: -10,
            gate_timeout_seconds: 0,
            min_cross_family_quota_pct: 120,
            delivery_mode: 'ftp_upload',
            backlog_source: 'jira',
            ci: 'sometimes',
            max_parallel_gates: -2,
            scoped_gates: ['not-a-map'],
            ready_labels: 'not-an-array',
            tracker_issue_numbers: [-1, 'x'],
            nit_collector_issues: { default: 'invalid' },
            tickets_dir: 'bad\u0000dir',
            worktree_root: '../escape',
          },
        }),
      });
      assert.equal(resp.status, 400);
      const body = await resp.json();
      assert.equal(body.ok, false);
      assert.ok(body.errors && typeof body.errors === 'object', 'Expected per-field errors object');
      for (const badKey of [
        'auto_merge',
        'settle_seconds',
        'gate_timeout_seconds',
        'min_cross_family_quota_pct',
        'delivery_mode',
        'backlog_source',
        'ci',
        'max_parallel_gates',
        'scoped_gates',
        'ready_labels',
        'tracker_issue_numbers',
        'nit_collector_issues',
        'tickets_dir',
        'worktree_root',
      ]) {
        assert.ok(
          typeof body.errors[badKey] === 'string' && body.errors[badKey].length > 0,
          `Expected per-field validation message for ${badKey}`
        );
      }

      assert.equal(sha256File(repoCfgPath), repoShaBefore);
      assert.equal(sha256File(localCfgPath), localShaBefore);
    } finally {
      await srv.close();
    }
  });
});

test('7. Uninitialized projects return read-only state on GET and non-mutating HTTP 400 on POST', async () => {
  await withCleanConfigEnv(async () => {
    const repoDir = initGitProject('settings-uninit', { initialized: false });
    const coordDir = path.join(repoDir, '.agents', 'coordinator');
    assert.equal(fs.existsSync(coordDir), false);

    const { createBoardRequestHandler } = await import(pathToFileURL(MAIN_MJS).href);
    const srv = await startTestServer(createBoardRequestHandler({ boundRepoRoot: repoDir }));
    try {
      const getResp = await fetch(`${srv.baseUrl}/api/settings`);
      assert.equal(getResp.status, 200);
      const getBody = await getResp.json();
      assert.equal(getBody.ok, true);
      assert.equal(getBody.initialized, false);
      assert.ok(Array.isArray(getBody.fields) && getBody.fields.length === 37);

      const postResp = await fetch(`${srv.baseUrl}/api/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: 'local', updates: { dry_run: true } }),
      });
      assert.equal(postResp.status, 400);
      const postBody = await postResp.json();
      assert.equal(postBody.ok, false);
      assert.equal(postBody.initialized, false);
      assert.match(postBody.error || '', /coord_cli\.py init/i);
      assert.equal(fs.existsSync(coordDir), false, 'Must not create .agents/coordinator/ on uninitialized POST');
    } finally {
      await srv.close();
    }
  });
});

test('8. Token authentication and workspace/conversation project scoping guard /api/settings', async () => {
  await withCleanConfigEnv(async () => {
    const projectA = initGitProject('settings-scope-a', { initialized: true });
    const projectB = initGitProject('settings-scope-b', { initialized: true });
    fs.writeFileSync(path.join(projectA, '.agents', 'coordinator', 'coordinator.json'), '{}\n');
    fs.writeFileSync(path.join(projectB, '.agents', 'coordinator', 'coordinator.json'), '{}\n');
    const bShaBefore = sha256File(path.join(projectB, '.agents', 'coordinator', 'coordinator.json'));

    const convB = makeUuid(202);
    const { createBoardRequestHandler, createConversationLookup } = await import(
      pathToFileURL(MAIN_MJS).href
    );
    const lookup = createConversationLookup({
      fetchMetadata: async (id) => {
        if (id === convB) {
          return {
            response: {
              conversationMetadata: {
                metadata: {
                  workspaces: [{ workspaceFolderAbsoluteUri: `file://${projectB}` }],
                },
              },
            },
          };
        }
        throw new Error('unknown');
      },
    });
    lookup.get(convB);
    await lookup.settled();

    const srv = await startTestServer(
      createBoardRequestHandler({
        token: 'guard-secret',
        boundRepoRoot: projectA,
        stateOpts: { convLookup: lookup },
      })
    );
    try {
      const noTok = await fetch(`${srv.baseUrl}/api/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: 'local', updates: { dry_run: true } }),
      });
      assert.equal(noTok.status, 401);

      const badTok = await fetch(`${srv.baseUrl}/api/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-sidecar-token': 'wrong' },
        body: JSON.stringify({ target: 'local', updates: { dry_run: true } }),
      });
      assert.equal(badTok.status, 401);

      const pathOverride = await fetch(`${srv.baseUrl}/api/settings?repoRoot=${encodeURIComponent(projectB)}`);
      assert.equal(pathOverride.status, 403);

      const crossWorkspaceGet = await fetch(
        `${srv.baseUrl}/api/settings?workspaceUri=${encodeURIComponent(`file://${projectB}`)}`
      );
      assert.equal(crossWorkspaceGet.status, 403);

      const crossWorkspacePost = await fetch(`${srv.baseUrl}/api/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-sidecar-token': 'guard-secret' },
        body: JSON.stringify({
          workspaceUri: `file://${projectB}`,
          target: 'repo',
          updates: { base_branch: 'hijacked' },
        }),
      });
      assert.equal(crossWorkspacePost.status, 403);

      const crossConvPost = await fetch(`${srv.baseUrl}/api/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-sidecar-token': 'guard-secret' },
        body: JSON.stringify({
          conversationId: convB,
          target: 'repo',
          updates: { base_branch: 'hijacked' },
        }),
      });
      assert.equal(crossConvPost.status, 403);
      assert.equal(sha256File(path.join(projectB, '.agents', 'coordinator', 'coordinator.json')), bShaBefore);
    } finally {
      await srv.close();
    }
  });
});

test('9. Demo Mode serves synthetic settings and simulates save/reset with zero disk writes', async () => {
  await withCleanConfigEnv(async () => {
    const repoDir = initGitProject('settings-demo-unused', { initialized: true });
    const repoCfgPath = path.join(repoDir, '.agents', 'coordinator', 'coordinator.json');
    fs.writeFileSync(repoCfgPath, '{}\n');
    const repoShaBefore = sha256File(repoCfgPath);

    const { createBoardRequestHandler } = await import(pathToFileURL(MAIN_MJS).href);
    const settingsMod = await import(pathToFileURL(SETTINGS_MJS).href);
    settingsMod.resetDemoSettingsState?.();

    const srv = await startTestServer(createBoardRequestHandler({ boundRepoRoot: repoDir }));
    try {
      const getResp = await fetch(`${srv.baseUrl}/api/settings?demo=1`);
      assert.equal(getResp.status, 200);
      const getBody = await getResp.json();
      assert.equal(getBody.ok, true);
      assert.equal(getBody.demo, true);
      assert.equal(getBody.initialized, true);
      assert.equal(getBody.repo?.repoSlug, 'acme-cloud/payment-router');
      const sources = new Set(getBody.fields.map((f) => f.source));
      assert.ok(sources.has('default') && sources.has('repo') && sources.has('local'));

      const badDemoPost = await fetch(`${srv.baseUrl}/api/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ demo: true, target: 'local', updates: { settle_seconds: -5 } }),
      });
      assert.equal(badDemoPost.status, 400);

      const postResp = await fetch(`${srv.baseUrl}/api/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          demo: true,
          target: 'local',
          updates: { settle_seconds: 120, cross_family_review: false },
        }),
      });
      assert.equal(postResp.status, 200);
      const postBody = await postResp.json();
      assert.equal(postBody.ok, true);
      assert.equal(postBody.demo, true);

      const afterGet = await (await fetch(`${srv.baseUrl}/api/settings?demo=1`)).json();
      const byKey = new Map(afterGet.fields.map((f) => [f.key, f]));
      assert.equal(byKey.get('settle_seconds').value, 120);
      assert.equal(byKey.get('settle_seconds').source, 'local');
      assert.equal(byKey.get('cross_family_review').value, false);

      assert.equal(sha256File(repoCfgPath), repoShaBefore);
      assert.equal(fs.existsSync(path.join(repoDir, '.agents', 'coordinator', 'coordinator.local.json')), false);
    } finally {
      settingsMod.resetDemoSettingsState?.();
      await srv.close();
    }
  });
});

test('10. UI HTML & ui/settings.js render 5 sections, source badges, Local/Repo toggle, Reset controls, uninitialized read-only view, and bidirectional Cross-Model sync', async () => {
  const indexHtml = fs.readFileSync(path.join(BOARD_DIR, 'index.html'), 'utf-8');
  assert.match(indexHtml, /id=["']tab-settings["']/);
  assert.match(indexHtml, /id=["']settings-view["']/);
  assert.match(indexHtml, /id=["']settings-root["']/);
  assert.match(indexHtml, /src=["']\/ui\/settings\.js["']/);

  const { buildBoardHtml } = await import(pathToFileURL(MAIN_MJS).href);
  const compiledHtml = buildBoardHtml();
  const inlineScripts = [...compiledHtml.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)];
  assert.equal(inlineScripts.length, 1);
  assert.doesNotThrow(() => new vm.Script(inlineScripts[0][1]));

  const settingsMod = await import(pathToFileURL(SETTINGS_MJS).href);
  const repoDir = initGitProject('settings-ui-dom', { initialized: true });
  fs.writeFileSync(
    path.join(repoDir, '.agents', 'coordinator', 'coordinator.json'),
    JSON.stringify({ base_branch: 'main', settle_seconds: 240 })
  );
  fs.writeFileSync(
    path.join(repoDir, '.agents', 'coordinator', 'coordinator.local.json'),
    JSON.stringify({ settle_seconds: 90, cross_family_review: true })
  );
  const liveSettingsPayload = settingsMod.getProjectSettings(repoDir);
  const uninitDir = initGitProject('settings-ui-uninit', { initialized: false });
  const uninitSettingsPayload = settingsMod.getProjectSettings(uninitDir);

  const helpersSrc = fs.readFileSync(path.join(BOARD_DIR, 'ui', 'helpers.js'), 'utf-8');
  const headerSrc = fs.readFileSync(path.join(BOARD_DIR, 'ui', 'header.js'), 'utf-8');
  const settingsUiSrc = fs.readFileSync(SETTINGS_UI_JS, 'utf-8');
  const appSrc = fs.readFileSync(path.join(BOARD_DIR, 'app.js'), 'utf-8');

  const elements = new Map();
  const makeEl = (id) => {
    const classes = new Set();
    const attrs = new Map();
    const listeners = new Map();
    const el = {
      id,
      innerHTML: '',
      textContent: '',
      value: '',
      checked: false,
      disabled: false,
      dataset: {},
      style: {},
      classList: {
        add: (...cs) => cs.forEach((c) => classes.add(c)),
        remove: (...cs) => cs.forEach((c) => classes.delete(c)),
        toggle: (c, force) => {
          if (force === true) classes.add(c);
          else if (force === false) classes.delete(c);
          else if (classes.has(c)) classes.delete(c);
          else classes.add(c);
          return classes.has(c);
        },
        contains: (c) => classes.has(c),
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => attrs.get(k) ?? null,
      removeAttribute: (k) => attrs.delete(k),
      addEventListener: (ev, cb) => {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(cb);
      },
      dispatch: async (ev, evObj = {}) => {
        for (const cb of listeners.get(ev) || []) {
          await cb({ currentTarget: el, target: el, preventDefault() {}, ...evObj });
        }
      },
      querySelector: () => null,
      querySelectorAll: () => [],
      closest: () => null,
    };
    elements.set(id, el);
    return el;
  };

  for (const id of [
    'toast',
    'floating-tooltip',
    'live-dot',
    'repo-badge',
    'gh-sync-pill',
    'swarm-select',
    'tab-pipeline',
    'tab-scorecard',
    'tab-settings',
    'header-subtitle',
    'btn-demo-toggle',
    'hide-empty-wrap',
    'hide-empty-gates',
    'btn-cross-model-toggle',
    'btn-drain-ready',
    'btn-rereview-bounced',
    'btn-revive',
    'btn-sync-board',
    'btn-refresh',
    'telemetry-strip',
    'global-directive-form',
    'global-directive-input',
    'escalation-container',
    'archived-swarm-banner',
    'plugin-update-banner',
    'data-warnings-banner',
    'data-notices-banner',
    'pipeline-view',
    'up-next-bar',
    'review-queue-bar',
    'kanban-root',
    'scorecard-view',
    'scorecard-root',
    'settings-view',
    'settings-root',
    'drawer-backdrop',
    'peek-drawer',
    'drawer-header',
    'drawer-controls',
    'drawer-live-body',
    'audit-cleanup-modal-backdrop',
    'audit-cleanup-modal',
    'plugin-version',
  ]) {
    makeEl(id);
  }
  elements.get('scorecard-view').classList.add('hidden');
  elements.get('settings-view').classList.add('hidden');

  const fetchCalls = [];
  let mockCrossFamily = true;
  const mockFetch = async (url, opts = {}) => {
    fetchCalls.push({ url, opts });
    if (url.startsWith('/api/state')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          demo: false,
          repo: {
            repoSlug: 'acme-org/settings-ui-dom',
            webBaseUrl: 'https://github.com/acme-org/settings-ui-dom',
            crossFamilyReview: mockCrossFamily,
            minCrossFamilyQuotaPct: 15,
            settleSeconds: 90,
          },
          swarms: [],
          swarm: { id: '', mode: 'live-repo', workingCount: 0, waitingCount: 0, reapedCount: 0 },
          quotaPools: [],
          daemons: [],
          tickets: [],
          reviewQueue: [],
          upNext: { items: [] },
        }),
      };
    }
    if (url.startsWith('/api/settings') && (!opts.method || opts.method === 'GET')) {
      return { ok: true, status: 200, json: async () => liveSettingsPayload };
    }
    if (url.startsWith('/api/settings') && opts.method === 'POST') {
      const parsed = JSON.parse(opts.body || '{}');
      if (parsed.updates && Object.hasOwn(parsed.updates, 'cross_family_review')) {
        mockCrossFamily = Boolean(parsed.updates.cross_family_review);
      }
      const nextPayload = JSON.parse(JSON.stringify(liveSettingsPayload));
      const cfField = nextPayload.fields.find((f) => f.key === 'cross_family_review');
      if (cfField) cfField.value = mockCrossFamily;
      return { ok: true, status: 200, json: async () => ({ ...nextPayload, ok: true }) };
    }
    if (url.startsWith('/api/action') && opts.method === 'POST') {
      const parsed = JSON.parse(opts.body || '{}');
      if (parsed.action === 'set_cross_family') {
        mockCrossFamily = Boolean(parsed.enabled);
        const cfField = liveSettingsPayload.fields.find((f) => f.key === 'cross_family_review');
        if (cfField) cfField.value = mockCrossFamily;
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, enabled: mockCrossFamily, message: 'Updated' }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };

  const sandbox = {
    window: {
      location: { href: 'http://127.0.0.1:8080/', search: '' },
      innerWidth: 1280,
      history: { replaceState() {} },
    },
    document: {
      documentElement: makeEl('html'),
      getElementById: (id) => elements.get(id) || null,
      querySelectorAll: () => [],
      elementFromPoint: () => null,
      addEventListener() {},
    },
    fetch: mockFetch,
    Headers,
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval() {},
    console,
    renderUpNextBar: () => {},
    renderReviewQueueBar: () => {},
    renderKanban: () => {},
    renderScorecard: () => {},
    openDrawer: () => {},
    closeDrawer: () => {},
    renderDrawer: () => {},
    renderPluginVersion: () => {},
  };
  vm.createContext(sandbox);
  vm.runInContext(`${helpersSrc}\n${headerSrc}\n${settingsUiSrc}\n${appSrc}`, sandbox);

  // Switch to Settings tab.
  await elements.get('tab-settings').dispatch('click');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sandbox.ui.activeView, 'settings');
  assert.equal(elements.get('settings-view').classList.contains('hidden'), false);
  assert.equal(elements.get('pipeline-view').classList.contains('hidden'), true);
  assert.equal(elements.get('scorecard-view').classList.contains('hidden'), true);

  const settingsHtml = elements.get('settings-root').innerHTML;
  for (const title of [
    'Merge &amp; Delivery Policy',
    'Backlog &amp; Labels',
    'Approvers &amp; Trust',
    'Gates &amp; Paths',
    'Advanced &amp; Environment',
  ]) {
    assert.ok(settingsHtml.includes(title), `Settings UI missing section "${title}"`);
  }
  assert.match(settingsHtml, /default/i);
  assert.match(settingsHtml, /repo/i);
  assert.match(settingsHtml, /local/i);
  assert.match(settingsHtml, /Local override/i);
  assert.match(settingsHtml, /Repo config/i);
  assert.match(settingsHtml, /Reset/i);

  // Bidirectional sync: top-bar Cross-Model toggle -> Settings & /api/settings refresh.
  assert.equal(elements.get('btn-cross-model-toggle').dataset.crossModelState, 'on');
  await elements.get('btn-cross-model-toggle').dispatch('click');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(elements.get('btn-cross-model-toggle').dataset.crossModelState, 'off');
  assert.equal(
    sandbox.ui.lastSettings.fields.find((f) => f.key === 'cross_family_review').value,
    false
  );

  // Uninitialized project renders read-only notice with coord_cli.py init instructions.
  sandbox.ui.lastSettings = uninitSettingsPayload;
  sandbox.renderSettings();
  const uninitHtml = elements.get('settings-root').innerHTML;
  assert.match(uninitHtml, /coord_cli\.py init/i);
  assert.match(uninitHtml, /read-only/i);
});
