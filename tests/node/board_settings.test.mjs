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
// .gitignore preservation, reset, uninitialized guard, token/scope auth, concurrency, Demo Mode, UI sync).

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
        'dev-1': { conversation_id: makeUuid(999), role: 'developer', killed: false, wake_mode: 'waiting' },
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

async function flushMicrotasks(rounds = 12) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

// Lightweight DOM + HTML-attribute indexer for exercising split UI scripts in node:vm
// without stubbing querySelector/querySelectorAll to empty results.
function createSettingsDomHarness(ElementProto) {
  const elements = new Map();
  let activeDoc = null;

  function decodeHtmlEntities(str) {
    return String(str || '')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&');
  }

  function parseAttrs(raw) {
    const map = new Map();
    const re = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
    let m;
    while ((m = re.exec(raw)) !== null) {
      const k = m[1];
      const v = m[2] ?? m[3] ?? m[4] ?? '';
      map.set(k, decodeHtmlEntities(v));
    }
    return map;
  }

  function matchesSelector(node, selector) {
    const s = selector.trim();
    if (s.startsWith('#')) return node.id === s.slice(1);
    const attrEq = /^\[([a-zA-Z0-9_.:-]+)(?:=["']?([^"'\]]*)["']?)?\]$/.exec(s);
    if (attrEq) {
      const [, attr, expected] = attrEq;
      if (!node._attrs.has(attr)) return false;
      return expected === undefined ? true : node._attrs.get(attr) === expected;
    }
    const tagAttr = /^([a-z0-9]+)\[([a-zA-Z0-9_.:-]+)(?:=["']?([^"'\]]*)["']?)?\]$/i.exec(s);
    if (tagAttr) {
      const [, tag, attr, expected] = tagAttr;
      if (node.tagName !== tag.toUpperCase()) return false;
      if (!node._attrs.has(attr)) return false;
      return expected === undefined ? true : node._attrs.get(attr) === expected;
    }
    return false;
  }

  function buildVirtualChildren(html) {
    const out = [];
    const VOID_TAGS = new Set(['input', 'br', 'hr', 'img', 'meta', 'link']);
    const tagTokenRe = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;
    const stack = [];
    const entries = [];
    let m;
    while ((m = tagTokenRe.exec(html)) !== null) {
      const isClose = m[1] === '/';
      const tag = m[2].toLowerCase();
      const rawBody = m[3] || '';
      const tokenStart = m.index;
      const tokenEnd = tagTokenRe.lastIndex;
      if (isClose) {
        for (let i = stack.length - 1; i >= 0; i -= 1) {
          if (stack[i].tag === tag) {
            const opened = stack.splice(i, 1)[0];
            opened.closeStart = tokenStart;
            break;
          }
        }
        continue;
      }
      const selfClosing = VOID_TAGS.has(tag) || /\/\s*$/.test(rawBody);
      const attrRaw = selfClosing ? rawBody.replace(/\/\s*$/, '') : rawBody;
      const entry = {
        tag,
        attrRaw,
        openEnd: tokenEnd,
        closeStart: tokenEnd,
      };
      entries.push(entry);
      if (!selfClosing) stack.push(entry);
    }

    for (const entry of entries) {
      const { tag, attrRaw, openEnd, closeStart } = entry;
      const attrs = parseAttrs(attrRaw);
      const hasSettingAttr = [...attrs.keys()].some(
        (k) => k.startsWith('data-setting') || k === 'name' || k === 'id'
      );
      if (!hasSettingAttr) continue;
      const inner = closeStart > openEnd ? html.slice(openEnd, closeStart) : '';
      const node = makeNode(attrs.get('id') || '', tag.toUpperCase(), attrs);
      node._innerHtml = inner;
      node.textContent = decodeHtmlEntities(inner.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
      if (tag === 'input') {
        const t = (attrs.get('type') || 'text').toLowerCase();
        if (t === 'checkbox' || t === 'radio') {
          node.checked = /(?:^|\s)checked(?:\s|=|$)/i.test(attrRaw);
          node.value = attrs.get('value') || 'on';
        } else {
          node.value = attrs.get('value') || '';
        }
      } else if (tag === 'textarea') {
        node.value = decodeHtmlEntities(inner);
      } else if (tag === 'select') {
        const selectedOpt =
          /<option\b[^>]*\bvalue=["']([^"']*)["'][^>]*\bselected\b/i.exec(inner) ||
          /<option\b[^>]*\bselected\b[^>]*\bvalue=["']([^"']*)["']/i.exec(inner) ||
          /<option\b[^>]*\bvalue=["']([^"']*)["']/i.exec(inner);
        node.value = selectedOpt ? decodeHtmlEntities(selectedOpt[1]) : '';
      }
      node.disabled = /(?:^|\s)disabled(?:\s|=|$)/i.test(attrRaw);
      out.push(node);
    }
    return out;
  }

  function makeNode(id, tagName = 'DIV', initialAttrs = null) {
    const classes = new Set();
    const attrs = initialAttrs ? new Map(initialAttrs) : new Map();
    const listeners = new Map();
    let htmlText = '';
    let virtualChildren = [];

    const node = Object.create(ElementProto);
    Object.assign(node, {
      id,
      tagName,
      value: '',
      checked: false,
      disabled: false,
      dataset: {},
      style: {},
      textContent: '',
      _attrs: attrs,
      _listeners: listeners,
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
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      removeAttribute: (k) => attrs.delete(k),
      addEventListener: (ev, cb) => {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(cb);
      },
      removeEventListener: (ev, cb) => {
        const list = listeners.get(ev);
        if (!list) return;
        const idx = list.indexOf(cb);
        if (idx >= 0) list.splice(idx, 1);
      },
      dispatch: async (ev, evObj = {}) => {
        for (const cb of listeners.get(ev) || []) {
          await cb({ currentTarget: node, target: node, preventDefault() {}, stopPropagation() {}, ...evObj });
        }
      },
      focus() {
        if (activeDoc) activeDoc.activeElement = node;
      },
      closest: () => null,
      querySelectorAll(selector) {
        return virtualChildren.filter((c) => matchesSelector(c, selector));
      },
      querySelector(selector) {
        return virtualChildren.find((c) => matchesSelector(c, selector)) || null;
      },
    });
    Object.defineProperty(node, 'innerHTML', {
      get: () => htmlText,
      set: (val) => {
        if (activeDoc && activeDoc.activeElement && virtualChildren.includes(activeDoc.activeElement)) {
          activeDoc.activeElement = activeDoc.body || null;
        }
        htmlText = String(val ?? '');
        virtualChildren = buildVirtualChildren(htmlText);
        for (const child of virtualChildren) {
          if (child.id) elements.set(child.id, child);
        }
      },
      enumerable: true,
    });
    if (id) elements.set(id, node);
    return node;
  }

  return {
    elements,
    makeNode,
    attachDocument: (doc) => {
      activeDoc = doc;
    },
  };
}

test('1. Schema and DEFAULT_COORDINATOR_CONFIG match Python DEFAULT_CONFIG (59 keys, 5 groups, Apache headers)', async () => {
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
  assert.equal(pyKeys.length, 59, `Expected 59 keys in Python DEFAULT_CONFIG, got ${pyKeys.length}`);
  assert.equal(pyDefaults.overlapping_tickets, 'wait');
  assert.equal(pyDefaults.fresh_coordinator_per_wave, true);
  assert.deepEqual(pyDefaults.human_review_labels, ['needs-human-review']);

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
  assert.equal(schemaFields.human_review_labels?.type, 'string_array');
  assert.equal(schemaFields.human_review_labels?.section, 'backlog');
  assert.equal(schemaFields.overlapping_tickets?.type, 'enum');
  assert.deepEqual(schemaFields.overlapping_tickets?.options, ['wait', 'together']);
  assert.equal(schemaFields.fresh_coordinator_per_wave?.type, 'boolean');
  assert.equal(schemaFields.fresh_coordinator_per_wave?.section, 'delivery');
  const sectionIds = new Set((settingsMod.SETTINGS_SCHEMA.sections || []).map((s) => s.id));
  for (const requiredId of ['delivery', 'backlog', 'trust', 'gates', 'advanced']) {
    assert.ok(sectionIds.has(requiredId), `Missing settings section ${requiredId}`);
  }
});

test('2. GET /api/settings merges defaults, coordinator.json, and coordinator.local.json (59 keys, source badges, layer parity, malformed JSON resilience)', async () => {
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
          path_gates: { 'docs/**': 'python3 scripts/check_docs.py', 'web/**': 'npm run lint' },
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
          scoped_gates: {},
          path_gates: { 'web/**': 'npm run lint:strict' },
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
      assert.equal(body.fields.length, 59);

      const byKey = new Map(body.fields.map((f) => [f.key, f]));
      assert.deepEqual(byKey.get('human_review_labels')?.value, ['needs-human-review']);
      assert.equal(byKey.get('human_review_labels')?.source, 'default');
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
      // 1) bot_logins unions across default + repo + local sorted
      const bots = byKey.get('bot_logins').value;
      assert.ok(bots.includes('github-actions[bot]'));
      assert.ok(bots.includes('repo-bot[bot]'));
      assert.ok(bots.includes('local-bot[bot]'));
      assert.deepEqual([...bots].sort(), bots);
      assert.equal(byKey.get('bot_logins').source, 'local');

      // 2) empty dict `{}` in local clears prior repo scoped_gates
      assert.deepEqual(byKey.get('scoped_gates').value, {});
      assert.equal(byKey.get('scoped_gates').source, 'local');

      // 3) non-empty path_gates dict merges over repo dict
      assert.deepEqual(byKey.get('path_gates').value, {
        'docs/**': 'python3 scripts/check_docs.py',
        'web/**': 'npm run lint:strict',
      });
      assert.equal(byKey.get('path_gates').source, 'local');

      // Malformed JSON resilience: corrupt coordinator.local.json must still return HTTP 200
      // with intact coordinator.json layer + warning, and POST must refuse to silently clobber it.
      fs.writeFileSync(localCfgPath, '{ corrupt json !!!');
      const localCorruptSha = sha256File(localCfgPath);
      const corruptGet = await fetch(`${srv.baseUrl}/api/settings`);
      assert.equal(corruptGet.status, 200);
      const corruptBody = await corruptGet.json();
      assert.equal(corruptBody.ok, true);
      const corruptMap = new Map(corruptBody.fields.map((f) => [f.key, f]));
      assert.equal(corruptMap.get('base_branch').value, 'develop');
      assert.equal(corruptMap.get('base_branch').source, 'repo');
      assert.ok(
        Array.isArray(corruptBody.warnings) && corruptBody.warnings.length > 0,
        'Expected parse warning when coordinator.local.json has malformed JSON'
      );

      const corruptPost = await fetch(`${srv.baseUrl}/api/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: 'local', updates: { dry_run: true } }),
      });
      assert.ok(corruptPost.status >= 400 && corruptPost.status < 500);
      assert.equal(sha256File(localCfgPath), localCorruptSha, 'Must not silently clobber corrupt JSON');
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

      assert.equal(sha256File(repoCfgPath), repoShaBefore);
      const savedLocal = JSON.parse(fs.readFileSync(localCfgPath, 'utf-8'));
      assert.equal(savedLocal.owner_login, 'existing-owner');
      assert.equal(savedLocal.settle_seconds, 420);
      assert.equal(savedLocal.auto_merge, true);
      assert.equal(savedLocal.cross_family_review, false);
      assert.deepEqual(savedLocal.ready_labels, ['ready-for-agent', 'p0']);

      const giLines = fs
        .readFileSync(gitignorePath, 'utf-8')
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      assert.ok(giLines.includes('custom-scratch.log'));
      assert.ok(giLines.includes('coordinator.local.json'));

      const stateAfter = await (await fetch(`${srv.baseUrl}/api/state?swarmId=${swarmId}`)).json();
      assert.equal(stateAfter.repo.crossFamilyReview, false);
      assert.equal(stateAfter.repo.settleSeconds, 420);
      assert.equal(stateAfter.repo.autoMerge, true);

      assert.ok(sentMessages.length >= 1, 'Expected active Coordinator notification on policy change');
      assert.equal(sentMessages[0].convId, swarmId);
      assert.match(sentMessages[0].text, /Policy|coordinator\.local\.json|cross_family_review|settle_seconds/i);
    } finally {
      await srv.close();
    }
  });
});

test('4. POST /api/settings repo save writes coordinator.json without mutating coordinator.local.json and parallel local saves serialize cleanly under lock', async () => {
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

      // Concurrent writes to different keys serialize via withProjectStoreLock with zero lost updates or leftover .tmp files.
      const [p1, p2] = await Promise.all([
        fetch(`${srv.baseUrl}/api/settings`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ target: 'local', updates: { settle_seconds: 111 } }),
        }),
        fetch(`${srv.baseUrl}/api/settings`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ target: 'local', updates: { merged_retention_hours: 48 } }),
        }),
      ]);
      assert.equal(p1.status, 200);
      assert.equal(p2.status, 200);

      const finalLocal = JSON.parse(fs.readFileSync(localCfgPath, 'utf-8'));
      assert.equal(finalLocal.dry_run, true);
      assert.equal(finalLocal.settle_seconds, 111);
      assert.equal(finalLocal.merged_retention_hours, 48);

      const tmpEntries = fs.readdirSync(coordDir).filter((f) => f.includes('.tmp.'));
      assert.deepEqual(tmpEntries, [], 'Expected zero leftover temporary files after atomic writes');
    } finally {
      await srv.close();
    }
  });
});

test('5. Reset single local override and reset all local overrides clean coordinator.local.json, restore repo/default fallback, and refresh /api/state', async () => {
  await withCleanConfigEnv(async () => {
    const repoDir = initGitProject('settings-reset', { initialized: true });
    const coordDir = path.join(repoDir, '.agents', 'coordinator');
    const repoCfgPath = path.join(coordDir, 'coordinator.json');
    const localCfgPath = path.join(coordDir, 'coordinator.local.json');

    fs.writeFileSync(
      repoCfgPath,
      `${JSON.stringify({ settle_seconds: 180, base_branch: 'trunk', cross_family_review: true }, null, 2)}\n`
    );
    fs.writeFileSync(
      localCfgPath,
      `${JSON.stringify({ settle_seconds: 30, base_branch: 'local-tmp', cross_family_review: false, dry_run: true }, null, 2)}\n`
    );

    const { createBoardRequestHandler } = await import(pathToFileURL(MAIN_MJS).href);
    const srv = await startTestServer(createBoardRequestHandler({ boundRepoRoot: repoDir }));
    const wsQuery = `workspaceUri=${encodeURIComponent(`file://${repoDir}`)}`;
    try {
      const stateInitial = await (await fetch(`${srv.baseUrl}/api/state?${wsQuery}`)).json();
      assert.equal(stateInitial.repo.settleSeconds, 30);
      assert.equal(stateInitial.repo.crossFamilyReview, false);

      // Single key reset -> falls back to repo value (180), leaves other local overrides intact, refreshes /api/state.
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

      const stateAfterSingle = await (await fetch(`${srv.baseUrl}/api/state?${wsQuery}`)).json();
      assert.equal(stateAfterSingle.repo.settleSeconds, 180);

      const localAfterSingle = JSON.parse(fs.readFileSync(localCfgPath, 'utf-8'));
      assert.equal(Object.hasOwn(localAfterSingle, 'settle_seconds'), false);
      assert.equal(localAfterSingle.base_branch, 'local-tmp');

      // Reset all local overrides -> writes clean `{}` and restores repo/default layers + /api/state.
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
      assert.equal(map2.get('cross_family_review').value, true);
      assert.equal(map2.get('dry_run').value, false);
      assert.equal(map2.get('dry_run').source, 'default');
      assert.deepEqual(JSON.parse(fs.readFileSync(localCfgPath, 'utf-8')), {});

      const stateAfterAll = await (await fetch(`${srv.baseUrl}/api/state?${wsQuery}`)).json();
      assert.equal(stateAfterAll.repo.baseBranch, 'trunk');
      assert.equal(stateAfterAll.repo.crossFamilyReview, true);
      assert.equal(stateAfterAll.repo.dryRun, false);
    } finally {
      await srv.close();
    }
  });
});

test('6. POST /api/settings returns HTTP 400 with per-field validation errors (including unknown keys and bad target) and leaves config files untouched', async () => {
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
            overlapping_tickets: 'parallel',
            backlog_source: 'jira',
            ci: 'sometimes',
            max_parallel_gates: -2,
            scoped_gates: ['not-a-map'],
            ready_labels: 'not-an-array',
            human_review_labels: 'not-an-array',
            tracker_issue_numbers: [-1, 'x'],
            nit_collector_issues: { default: 'invalid' },
            tickets_dir: 'bad\u0000dir',
            worktree_root: '../escape',
            unknown_mystery_key: 123,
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
        'overlapping_tickets',
        'backlog_source',
        'ci',
        'max_parallel_gates',
        'scoped_gates',
        'ready_labels',
        'human_review_labels',
        'tracker_issue_numbers',
        'nit_collector_issues',
        'tickets_dir',
        'worktree_root',
        'unknown_mystery_key',
      ]) {
        assert.ok(
          typeof body.errors[badKey] === 'string' && body.errors[badKey].length > 0,
          `Expected per-field validation message for ${badKey}`
        );
      }

      assert.doesNotMatch(
        body.errors.human_review_labels,
        /unknown configuration key/i,
        'human_review_labels must fail array type validation, not unknown-key check'
      );

      const badTarget = await fetch(`${srv.baseUrl}/api/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: 'global', updates: { dry_run: true } }),
      });
      assert.equal(badTarget.status, 400);
      const badTargetBody = await badTarget.json();
      assert.equal(badTargetBody.ok, false);

      assert.equal(sha256File(repoCfgPath), repoShaBefore);
      assert.equal(sha256File(localCfgPath), localShaBefore);
    } finally {
      await srv.close();
    }
  });
});

test('7. Uninitialized projects return read-only state on GET and non-mutating HTTP 400 on POST (updates and resets)', async () => {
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
      assert.ok(Array.isArray(getBody.fields) && getBody.fields.length === 59);

      for (const payload of [
        { target: 'local', updates: { dry_run: true } },
        { resetKeys: ['dry_run'] },
        { resetAllLocal: true },
      ]) {
        const postResp = await fetch(`${srv.baseUrl}/api/settings`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        assert.equal(postResp.status, 400);
        const postBody = await postResp.json();
        assert.equal(postBody.ok, false);
        assert.equal(postBody.initialized, false);
        assert.match(postBody.error || '', /coord_cli\.py init/i);
      }
      assert.equal(fs.existsSync(coordDir), false, 'Must not create .agents/coordinator/ on uninitialized POST');
    } finally {
      await srv.close();
    }
  });
});

test('8. Token authentication, project scoping, sidecar routes, and docs/code-map.md wiring', async () => {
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

    // Verify startSidecarServer + BOARD_UI_SCRIPTS + test/code-map wiring.
    const serverMod = await import(pathToFileURL(path.join(BOARD_DIR, 'lib', 'server.mjs')).href);
    assert.ok(
      Array.isArray(serverMod.BOARD_UI_SCRIPTS) && serverMod.BOARD_UI_SCRIPTS.includes('ui/settings.js'),
      'BOARD_UI_SCRIPTS must include ui/settings.js'
    );
    const serverSrc = fs.readFileSync(path.join(BOARD_DIR, 'lib', 'server.mjs'), 'utf-8');
    const startIdx = serverSrc.indexOf('async function startSidecarServer(');
    assert.ok(startIdx >= 0);
    const startSrc = serverSrc.slice(startIdx);
    assert.match(startSrc, /app\.api\(\s*['"]\/api\/settings['"]\s*,[\s\S]*['"]GET['"]/);
    assert.match(startSrc, /app\.api\(\s*['"]\/api\/settings['"]\s*,[\s\S]*['"]POST['"]/);

    const uiSrcHelper = fs.readFileSync(path.join(REPO_ROOT, 'tests', 'node', '_board_ui_src.mjs'), 'utf-8');
    assert.match(uiSrcHelper, /['"]ui\/settings\.js['"]/);
    const part5Test = fs.readFileSync(
      path.join(REPO_ROOT, 'tests', 'node', 'board_module_split_part5.test.mjs'),
      'utf-8'
    );
    assert.match(part5Test, /['"]ui\/settings\.js['"]/);
    assert.match(part5Test, /['"]\.\/settings\.mjs['"]/);

    const codeMap = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'code-map.md'), 'utf-8');
    assert.ok(codeMap.includes('## `sidecars/board/lib/settings.mjs`'));
    assert.ok(codeMap.includes('## `sidecars/board/ui/settings.js`'));
  });
});

test('9. Demo Mode serves synthetic settings (zero disk reads from repo files) and simulates save and reset with zero disk writes', async () => {
  await withCleanConfigEnv(async () => {
    const repoDir = initGitProject('settings-demo-unused', { initialized: true });
    const repoCfgPath = path.join(repoDir, '.agents', 'coordinator', 'coordinator.json');
    const localCfgPath = path.join(repoDir, '.agents', 'coordinator', 'coordinator.local.json');
    fs.writeFileSync(
      repoCfgPath,
      JSON.stringify({ base_branch: 'sentinel-should-never-appear', settle_seconds: 9876 })
    );
    fs.writeFileSync(localCfgPath, JSON.stringify({ owner_login: 'sentinel-local-user' }));
    const repoShaBefore = sha256File(repoCfgPath);
    const localShaBefore = sha256File(localCfgPath);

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

      const byKeyInit = new Map(getBody.fields.map((f) => [f.key, f]));
      assert.notEqual(byKeyInit.get('base_branch').value, 'sentinel-should-never-appear');
      assert.notEqual(byKeyInit.get('settle_seconds').value, 9876);
      assert.notEqual(byKeyInit.get('owner_login').value, 'sentinel-local-user');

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

      // Demo Mode single-key reset and resetAllLocal work in memory only.
      const resetOne = await fetch(`${srv.baseUrl}/api/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ demo: true, resetKeys: ['settle_seconds'] }),
      });
      assert.equal(resetOne.status, 200);
      const afterResetOne = await (await fetch(`${srv.baseUrl}/api/settings?demo=1`)).json();
      const mapAfterResetOne = new Map(afterResetOne.fields.map((f) => [f.key, f]));
      assert.notEqual(mapAfterResetOne.get('settle_seconds').value, 120);
      assert.equal(mapAfterResetOne.get('settle_seconds').hasLocalOverride, false);

      const resetAll = await fetch(`${srv.baseUrl}/api/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ demo: true, resetAllLocal: true }),
      });
      assert.equal(resetAll.status, 200);
      const afterResetAll = await (await fetch(`${srv.baseUrl}/api/settings?demo=1`)).json();
      assert.equal(afterResetAll.fields.some((f) => f.hasLocalOverride), false);

      assert.equal(sha256File(repoCfgPath), repoShaBefore);
      assert.equal(sha256File(localCfgPath), localShaBefore);
    } finally {
      settingsMod.resetDemoSettingsState?.();
      await srv.close();
    }
  });
});

test('10. UI HTML & ui/settings.js render 5 sections, per-field source badges, Local/Repo toggle, Reset controls, draft preservation, inline 400 errors, uninitialized notice, and bidirectional Cross-Model sync', async () => {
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
  let liveSettingsPayload = settingsMod.getProjectSettings(repoDir);
  const uninitDir = initGitProject('settings-ui-uninit', { initialized: false });
  const uninitSettingsPayload = settingsMod.getProjectSettings(uninitDir);

  const helpersSrc = fs.readFileSync(path.join(BOARD_DIR, 'ui', 'helpers.js'), 'utf-8');
  const headerSrc = fs.readFileSync(path.join(BOARD_DIR, 'ui', 'header.js'), 'utf-8');
  const settingsUiSrc = fs.readFileSync(SETTINGS_UI_JS, 'utf-8');
  const appSrc = fs.readFileSync(path.join(BOARD_DIR, 'app.js'), 'utf-8');

  class MockElement {}
  const { elements, makeNode, attachDocument } = createSettingsDomHarness(MockElement);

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
    makeNode(id);
  }
  elements.get('scorecard-view').classList.add('hidden');
  elements.get('settings-view').classList.add('hidden');

  const windowListeners = new Map();
  let mockCrossFamily = true;
  let forceNextSaveError = false;

  const mockFetch = async (url, opts = {}) => {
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
      return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(liveSettingsPayload)) };
    }
    if (url.startsWith('/api/settings') && opts.method === 'POST') {
      const parsed = JSON.parse(opts.body || '{}');
      if (forceNextSaveError) {
        forceNextSaveError = false;
        return {
          ok: false,
          status: 400,
          json: async () => ({
            ok: false,
            error: 'Validation failed',
            errors: { settle_seconds: 'Must be a non-negative integer' },
          }),
        };
      }
      if (parsed.updates && Object.hasOwn(parsed.updates, 'cross_family_review')) {
        mockCrossFamily = Boolean(parsed.updates.cross_family_review);
      }
      const nextPayload = JSON.parse(JSON.stringify(liveSettingsPayload));
      const cfField = nextPayload.fields.find((f) => f.key === 'cross_family_review');
      if (cfField) cfField.value = mockCrossFamily;
      liveSettingsPayload = nextPayload;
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
    Element: MockElement,
    window: {
      location: { href: 'http://127.0.0.1:8080/', search: '' },
      innerWidth: 1280,
      history: { replaceState() {} },
      addEventListener: (ev, cb) => {
        if (!windowListeners.has(ev)) windowListeners.set(ev, []);
        windowListeners.get(ev).push(cb);
      },
      removeEventListener: (ev, cb) => {
        const list = windowListeners.get(ev);
        if (!list) return;
        const idx = list.indexOf(cb);
        if (idx >= 0) list.splice(idx, 1);
      },
    },
    document: {
      documentElement: makeNode('html', 'HTML'),
      body: makeNode('body', 'BODY'),
      activeElement: null,
      getElementById: (id) => elements.get(id) || null,
      querySelector: () => null,
      querySelectorAll: () => [],
      elementFromPoint: () => null,
      addEventListener() {},
      removeEventListener() {},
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
  sandbox.document.activeElement = sandbox.document.body;
  attachDocument(sandbox.document);
  vm.createContext(sandbox);
  vm.runInContext(`${helpersSrc}\n${headerSrc}\n${settingsUiSrc}\n${appSrc}`, sandbox);
  const uiState = vm.runInContext('ui', sandbox);

  // Switch to Settings tab cleanly without fixed sleep timers.
  await elements.get('tab-settings').dispatch('click');
  await flushMicrotasks();
  assert.equal(uiState.activeView, 'settings');
  assert.equal(elements.get('settings-view').classList.contains('hidden'), false);
  assert.equal(elements.get('pipeline-view').classList.contains('hidden'), true);
  assert.equal(elements.get('scorecard-view').classList.contains('hidden'), true);

  const settingsRoot = elements.get('settings-root');
  const settingsHtml = settingsRoot.innerHTML;
  for (const title of [
    'Merge &amp; Delivery Policy',
    'Backlog &amp; Labels',
    'Approvers &amp; Trust',
    'Gates &amp; Paths',
    'Advanced &amp; Environment',
  ]) {
    assert.ok(settingsHtml.includes(title), `Settings UI missing section "${title}"`);
  }

  // Exact per-field source badges (no tautological regexes).
  assert.equal(settingsRoot.querySelector('[data-setting-badge="dry_run"]')?.getAttribute('data-setting-source'), 'default');
  assert.equal(settingsRoot.querySelector('[data-setting-badge="base_branch"]')?.getAttribute('data-setting-source'), 'repo');
  assert.equal(settingsRoot.querySelector('[data-setting-badge="settle_seconds"]')?.getAttribute('data-setting-source'), 'local');
  assert.ok(settingsRoot.querySelector('[data-setting-target="local"]'), 'Missing Local save target control');
  assert.ok(settingsRoot.querySelector('[data-setting-target="repo"]'), 'Missing Repo save target control');
  assert.ok(settingsRoot.querySelector('[data-setting-reset="settle_seconds"]'), 'Missing per-field Reset button');
  assert.ok(settingsRoot.querySelector('[data-settings-reset-all="1"]'), 'Missing Reset all local overrides button');

  // Draft preservation across background pollState() / pollAll().
  const settleInput = settingsRoot.querySelector('[data-setting-input="settle_seconds"]');
  assert.ok(settleInput, 'Missing settle_seconds input control');
  settleInput.value = '777';
  await settleInput.dispatch('input', { target: settleInput });
  await sandbox.pollAll();
  await flushMicrotasks();
  const settleAfterPoll = settingsRoot.querySelector('[data-setting-input="settle_seconds"]');
  assert.equal(settleAfterPoll.value, '777', 'Unsaved draft must be preserved across background polling');

  // Inline HTTP 400 validation errors rendered against the offending field.
  forceNextSaveError = true;
  const saveBtn = settingsRoot.querySelector('[data-settings-save="1"]');
  assert.ok(saveBtn, 'Missing Settings Save button');
  await saveBtn.dispatch('click');
  await flushMicrotasks();
  const settleErr = settingsRoot.querySelector('[data-setting-error="settle_seconds"]');
  assert.match(settleErr?.textContent || '', /non-negative integer/i);

  // Bidirectional sync (Direction 1): top-bar Cross-Model toggle -> Settings cross_family_review.
  assert.equal(elements.get('btn-cross-model-toggle').dataset.crossModelState, 'on');
  await elements.get('btn-cross-model-toggle').dispatch('click');
  await flushMicrotasks();
  assert.equal(elements.get('btn-cross-model-toggle').dataset.crossModelState, 'off');
  assert.equal(
    uiState.lastSettings.fields.find((f) => f.key === 'cross_family_review').value,
    false
  );

  // Bidirectional sync (Direction 2): saving cross_family_review in Settings -> top-bar Cross-Model toggle.
  const cfInput = settingsRoot.querySelector('[data-setting-input="cross_family_review"]');
  assert.ok(cfInput, 'Missing cross_family_review input control');
  cfInput.checked = true;
  await cfInput.dispatch('change', { target: cfInput });
  await settingsRoot.querySelector('[data-settings-save="1"]').dispatch('click');
  await flushMicrotasks();
  assert.equal(elements.get('btn-cross-model-toggle').dataset.crossModelState, 'on');

  // Uninitialized project renders read-only notice with coord_cli.py init instructions and disables Save.
  uiState.lastSettings = uninitSettingsPayload;
  sandbox.renderSettings();
  const uninitHtml = settingsRoot.innerHTML;
  assert.match(uninitHtml, /coord_cli\.py init/i);
  assert.match(uninitHtml, /read-only/i);
  assert.equal(settingsRoot.querySelector('[data-settings-save="1"]')?.disabled, true);
});

test('11. Background polls and Cross-Model sync patch Settings in place without detaching or blurring the focused control', async () => {
  const settingsMod = await import(pathToFileURL(SETTINGS_MJS).href);
  const repoDir = initGitProject('settings-ui-focus', { initialized: true });
  fs.writeFileSync(
    path.join(repoDir, '.agents', 'coordinator', 'coordinator.json'),
    JSON.stringify({ base_branch: 'main', settle_seconds: 240 })
  );
  let liveSettingsPayload = settingsMod.getProjectSettings(repoDir);
  let mockCrossFamily = true;

  const helpersSrc = fs.readFileSync(path.join(BOARD_DIR, 'ui', 'helpers.js'), 'utf-8');
  const headerSrc = fs.readFileSync(path.join(BOARD_DIR, 'ui', 'header.js'), 'utf-8');
  const settingsUiSrc = fs.readFileSync(SETTINGS_UI_JS, 'utf-8');
  const appSrc = fs.readFileSync(path.join(BOARD_DIR, 'app.js'), 'utf-8');

  class MockElement {}
  const { elements, makeNode, attachDocument } = createSettingsDomHarness(MockElement);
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
    makeNode(id);
  }
  elements.get('scorecard-view').classList.add('hidden');
  elements.get('settings-view').classList.add('hidden');

  const sandbox = {
    Element: MockElement,
    window: {
      location: { href: 'http://127.0.0.1:8080/', search: '' },
      innerWidth: 1280,
      history: { replaceState() {} },
      addEventListener() {},
      removeEventListener() {},
    },
    document: {
      documentElement: makeNode('html', 'HTML'),
      body: makeNode('body', 'BODY'),
      activeElement: null,
      getElementById: (id) => elements.get(id) || null,
      querySelector: () => null,
      querySelectorAll: () => [],
      elementFromPoint: () => null,
      addEventListener() {},
      removeEventListener() {},
    },
    fetch: async (url, opts = {}) => {
      if (url.startsWith('/api/state')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            demo: false,
            repo: {
              repoSlug: 'acme-org/settings-ui-focus',
              webBaseUrl: 'https://github.com/acme-org/settings-ui-focus',
              crossFamilyReview: mockCrossFamily,
              minCrossFamilyQuotaPct: 15,
              settleSeconds: 240,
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
        return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(liveSettingsPayload)) };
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
    },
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
  sandbox.document.activeElement = sandbox.document.body;
  attachDocument(sandbox.document);
  vm.createContext(sandbox);
  vm.runInContext(`${helpersSrc}\n${headerSrc}\n${settingsUiSrc}\n${appSrc}`, sandbox);

  await elements.get('tab-settings').dispatch('click');
  await flushMicrotasks();

  const settingsRoot = elements.get('settings-root');
  const gateInput = settingsRoot.querySelector('[data-setting-input="gate_command"]');
  assert.ok(gateInput, 'Missing gate_command input');

  // Focus text input and type partial text, then simulate 2.5s poll tick.
  gateInput.focus();
  gateInput.value = 'pytest -q';
  await gateInput.dispatch('input', { target: gateInput });
  assert.equal(sandbox.document.activeElement, gateInput);

  // Update an unrelated non-dirty field in the backend payload before polling.
  const settleField = liveSettingsPayload.fields.find((f) => f.key === 'settle_seconds');
  settleField.value = 180;
  settleField.source = 'local';
  settleField.hasLocalOverride = true;

  await sandbox.pollAll();
  await flushMicrotasks();

  assert.equal(
    settingsRoot.querySelector('[data-setting-input="gate_command"]'),
    gateInput,
    'Focused gate_command node must remain attached across background polls'
  );
  assert.equal(
    sandbox.document.activeElement,
    gateInput,
    'Focused gate_command node must remain document.activeElement across background polls'
  );
  assert.equal(gateInput.value, 'pytest -q');
  assert.equal(
    settingsRoot.querySelector('[data-setting-input="settle_seconds"]')?.value,
    '180',
    'Unfocused non-dirty fields must still update in place during background polls'
  );
  assert.equal(
    settingsRoot.querySelector('[data-setting-badge="settle_seconds"]')?.getAttribute('data-setting-source'),
    'local'
  );

  // Focus an unmodified textarea (dirtyKeys does not contain scoped_gates) and run poll + Cross-Model sync.
  const scopedTextarea = settingsRoot.querySelector('[data-setting-input="scoped_gates"]');
  assert.ok(scopedTextarea, 'Missing scoped_gates textarea');
  scopedTextarea.focus();
  assert.equal(sandbox.document.activeElement, scopedTextarea);

  mockCrossFamily = false;
  const cfField = liveSettingsPayload.fields.find((f) => f.key === 'cross_family_review');
  if (cfField) cfField.value = false;
  await sandbox.pollAll();
  await flushMicrotasks();

  assert.equal(
    settingsRoot.querySelector('[data-setting-input="scoped_gates"]'),
    scopedTextarea,
    'Focused unmodified textarea must remain attached across background polls and Cross-Model sync'
  );
  assert.equal(
    sandbox.document.activeElement,
    scopedTextarea,
    'Focused unmodified textarea must keep focus across background polls and Cross-Model sync'
  );
  assert.equal(settingsRoot.querySelector('[data-setting-input="cross_family_review"]')?.checked, false);

  // Focus a <select> control and simulate another poll tick updating an unrelated field.
  const deliverySelect = settingsRoot.querySelector('[data-setting-input="delivery_mode"]');
  assert.ok(deliverySelect, 'Missing delivery_mode select');
  deliverySelect.focus();
  assert.equal(sandbox.document.activeElement, deliverySelect);

  settleField.value = 300;
  await sandbox.pollAll();
  await flushMicrotasks();

  assert.equal(
    settingsRoot.querySelector('[data-setting-input="delivery_mode"]'),
    deliverySelect,
    'Focused select must remain attached across background polls'
  );
  assert.equal(
    sandbox.document.activeElement,
    deliverySelect,
    'Focused select must remain document.activeElement across background polls'
  );
  assert.equal(settingsRoot.querySelector('[data-setting-input="settle_seconds"]')?.value, '300');
});

test('12. Project divergence refusal: live swarm on project B + workspaceUri on project A refuses GET/POST, blocks cross-project policy notify, and UI shows non-spammy read-only notice', async () => {
  await withCleanConfigEnv(async () => {
    const projectA = initGitProject('settings-diverge-a', { initialized: true });
    const projectB = initGitProject('settings-diverge-b', { initialized: true });
    fs.writeFileSync(
      path.join(projectA, '.agents', 'coordinator', 'coordinator.json'),
      `${JSON.stringify({ cross_family_review: true, base_branch: 'main' }, null, 2)}\n`
    );
    fs.writeFileSync(
      path.join(projectB, '.agents', 'coordinator', 'coordinator.json'),
      `${JSON.stringify({ cross_family_review: false, base_branch: 'main' }, null, 2)}\n`
    );

    const convB = makeUuid(301);
    makeSwarm(convB, projectB, { title: 'Project B Live Swarm' });
    const sentMessages = [];

    const { createBoardRequestHandler, createConversationLookup } = await import(
      pathToFileURL(MAIN_MJS).href
    );
    const { getProjectSettings, saveProjectSettings } = await import(pathToFileURL(SETTINGS_MJS).href);

    const lookup = createConversationLookup({
      fetchMetadata: async (id) => {
        if (id === convB) {
          return {
            response: {
              conversationMetadata: {
                metadata: {
                  workspaces: [{ workspaceFolderAbsoluteUri: `file://${projectA}` }],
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
        token: 'diverge-tok',
        stateOpts: { convLookup: lookup },
        sendToConversation: async (convId, text) => {
          sentMessages.push({ convId, text });
        },
      })
    );

    try {
      const wsQuery = `workspaceUri=${encodeURIComponent(`file://${projectA}`)}&conversationId=${encodeURIComponent(convB)}`;
      const stateResp = await fetch(`${srv.baseUrl}/api/state?${wsQuery}`);
      assert.equal(stateResp.status, 200);
      const stateBody = await stateResp.json();
      assert.equal(stateBody.activeRepoRoot, projectB);
      assert.equal(stateBody.swarm?.id, convB);

      // GET without swarmId and GET with swarmId must both refuse rather than returning A's values under B.
      for (const extra of ['', `&swarmId=${encodeURIComponent(convB)}`]) {
        const getResp = await fetch(`${srv.baseUrl}/api/settings?${wsQuery}${extra}`);
        assert.equal(getResp.status, 403);
        const getBody = await getResp.json();
        assert.equal(getBody.ok, false);
        assert.equal(getBody.scopeConflict, true);
      }

      // POST with and without swarmId must both refuse and send zero messages to convB.
      for (const extraBody of [{}, { swarmId: convB }]) {
        const postResp = await fetch(`${srv.baseUrl}/api/settings`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-sidecar-token': 'diverge-tok' },
          body: JSON.stringify({
            workspaceUri: `file://${projectA}`,
            conversationId: convB,
            ...extraBody,
            target: 'local',
            updates: { cross_family_review: false },
          }),
        });
        assert.equal(postResp.status, 403);
        const postBody = await postResp.json();
        assert.equal(postBody.ok, false);
        assert.equal(postBody.scopeConflict, true);
      }
      assert.equal(
        fs.existsSync(path.join(projectA, '.agents', 'coordinator', 'coordinator.local.json')),
        false
      );
      assert.equal(sentMessages.length, 0);

      // Direct backend save on projectA with conversationId belonging to projectB must NOT notify projectB.
      const directRes = await saveProjectSettings(projectA, {
        target: 'local',
        updates: { cross_family_review: false },
        conversationId: convB,
        sendToConversation: async (convId, text) => {
          sentMessages.push({ convId, text });
        },
      });
      assert.equal(directRes.ok, true);
      assert.equal(
        sentMessages.length,
        0,
        'Must never route projectA policy notification to projectB Coordinator'
      );
    } finally {
      await srv.close();
    }

    // Frontend harness: consistent swarmId in GET /api/settings, read-only refusal panel, no toast spam,
    // and syncSettingsCrossFamilyFromState skips cross-project state payloads.
    const helpersSrc = fs.readFileSync(path.join(BOARD_DIR, 'ui', 'helpers.js'), 'utf-8');
    const headerSrc = fs.readFileSync(path.join(BOARD_DIR, 'ui', 'header.js'), 'utf-8');
    const settingsUiSrc = fs.readFileSync(SETTINGS_UI_JS, 'utf-8');
    const appSrc = fs.readFileSync(path.join(BOARD_DIR, 'app.js'), 'utf-8');

    class MockElement {}
    const { elements, makeNode, attachDocument } = createSettingsDomHarness(MockElement);
    for (const id of [
      'toast', 'floating-tooltip', 'live-dot', 'repo-badge', 'gh-sync-pill', 'swarm-select',
      'tab-pipeline', 'tab-scorecard', 'tab-settings', 'header-subtitle', 'btn-demo-toggle',
      'hide-empty-wrap', 'hide-empty-gates', 'btn-cross-model-toggle', 'btn-drain-ready',
      'btn-rereview-bounced', 'btn-revive', 'btn-sync-board', 'btn-refresh', 'telemetry-strip',
      'global-directive-form', 'global-directive-input', 'escalation-container',
      'archived-swarm-banner', 'plugin-update-banner', 'data-warnings-banner', 'data-notices-banner',
      'pipeline-view', 'up-next-bar', 'review-queue-bar', 'kanban-root', 'scorecard-view',
      'scorecard-root', 'settings-view', 'settings-root', 'drawer-backdrop', 'peek-drawer',
      'drawer-header', 'drawer-controls', 'drawer-live-body', 'audit-cleanup-modal-backdrop',
      'audit-cleanup-modal', 'plugin-version',
    ]) {
      makeNode(id);
    }
    elements.get('scorecard-view').classList.add('hidden');
    elements.get('settings-view').classList.add('hidden');

    const settingsGetUrls = [];
    const toasts = [];
    const projectASettings = getProjectSettings(projectA);
    // Reset projectASettings's local override effect by verifying against opposite value below.
    const cfInitial = projectASettings.fields.find((f) => f.key === 'cross_family_review')?.value;

    const sandbox = {
      Element: MockElement,
      window: {
        location: { href: `http://127.0.0.1:8080/?workspaceUri=${encodeURIComponent(`file://${projectA}`)}`, search: `?workspaceUri=${encodeURIComponent(`file://${projectA}`)}` },
        innerWidth: 1280,
        history: { replaceState() {} },
        addEventListener() {},
        removeEventListener() {},
        sidecar: { conversationId: convB },
      },
      document: {
        documentElement: makeNode('html', 'HTML'),
        body: makeNode('body', 'BODY'),
        activeElement: null,
        getElementById: (id) => elements.get(id) || null,
        querySelector: () => null,
        querySelectorAll: () => [],
        elementFromPoint: () => null,
        addEventListener() {},
        removeEventListener() {},
      },
      fetch: async (url) => {
        if (url.startsWith('/api/state')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              demo: false,
              activeRepoRoot: projectB,
              repo: {
                repoSlug: 'acme-org/settings-diverge-b',
                webBaseUrl: 'https://github.com/acme-org/settings-diverge-b',
                crossFamilyReview: false,
                minCrossFamilyQuotaPct: 15,
                settleSeconds: 300,
              },
              swarms: [{ id: convB, title: 'Project B Live Swarm', repoRoot: projectB, isLive: true }],
              swarm: { id: convB, mode: 'swarm', workingCount: 1, waitingCount: 0, reapedCount: 0 },
              quotaPools: [],
              daemons: [],
              tickets: [],
              reviewQueue: [],
              upNext: { items: [] },
            }),
          };
        }
        if (url.startsWith('/api/settings')) {
          settingsGetUrls.push(url);
          return {
            ok: false,
            status: 403,
            json: async () => ({
              ok: false,
              scopeConflict: true,
              error: 'Refusing request: the board active swarm belongs to a different project than the requested workspace.',
            }),
          };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      },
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
    sandbox.document.activeElement = sandbox.document.body;
    attachDocument(sandbox.document);
    vm.createContext(sandbox);
    vm.runInContext(`${helpersSrc}\n${headerSrc}\n${settingsUiSrc}\n${appSrc}`, sandbox);
    sandbox.showToast = (msg, isErr) => {
      toasts.push({ msg, isErr: Boolean(isErr) });
    };

    await sandbox.pollAll();
    await elements.get('tab-settings').dispatch('click');
    await flushMicrotasks();
    await sandbox.pollAll();
    await flushMicrotasks();

    assert.ok(settingsGetUrls.length >= 2);
    for (const u of settingsGetUrls) {
      const qs = new URLSearchParams(u.split('?')[1] || '');
      assert.equal(qs.get('swarmId'), convB, 'pollSettings must send active swarmId matching settingsRequestScope');
    }
    assert.match(elements.get('settings-root').innerHTML, /Settings Unavailable for Active Scope/);
    assert.match(elements.get('settings-root').innerHTML, /different project/);
    assert.equal(toasts.filter((t) => t.isErr).length, 0, '403 scope refusal must not spam error toasts');

    // Cross-project guard in syncSettingsCrossFamilyFromState: if lastSettings holds projectA
    // and state reports projectB with the opposite crossFamilyReview, projectA's field must not change.
    const uiObj = vm.runInContext('ui', sandbox);
    uiObj.lastSettings = projectASettings;
    sandbox.syncSettingsCrossFamilyFromState({
      activeRepoRoot: projectB,
      repo: { crossFamilyReview: !cfInitial },
    });
    const cfAfterMismatch = uiObj.lastSettings.fields.find((f) => f.key === 'cross_family_review');
    assert.equal(cfAfterMismatch?.value, cfInitial);
  });
});

test('13. Strict POST payload validation, no-op POST zero-write, and env config layer parity', async () => {
  await withCleanConfigEnv(async () => {
    const repoDir = initGitProject('settings-strict-validation', { initialized: true });
    const coordDir = path.join(repoDir, '.agents', 'coordinator');
    const repoCfgPath = path.join(coordDir, 'coordinator.json');
    const localCfgPath = path.join(coordDir, 'coordinator.local.json');
    const gitignorePath = path.join(coordDir, '.gitignore');

    const { createBoardRequestHandler } = await import(pathToFileURL(MAIN_MJS).href);
    const { getProjectSettings, resolveConfigLayerPaths } = await import(pathToFileURL(SETTINGS_MJS).href);
    const srv = await startTestServer(createBoardRequestHandler({ boundRepoRoot: repoDir }));

    try {
      // No-op empty POST on initialized repo must succeed 200 without creating localCfgPath or .gitignore.
      const noopResp = await fetch(`${srv.baseUrl}/api/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(noopResp.status, 200);
      const noopBody = await noopResp.json();
      assert.equal(noopBody.ok, true);
      assert.deepEqual(noopBody.changedKeys, []);
      assert.equal(fs.existsSync(localCfgPath), false, 'No-op POST must not create coordinator.local.json');
      assert.equal(fs.existsSync(gitignorePath), false, 'No-op POST must not create .gitignore');

      // Seed a local override so we can verify resetAllLocal: "false" fails 400 without wiping it.
      const seedResp = await fetch(`${srv.baseUrl}/api/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: 'local', updates: { dry_run: true } }),
      });
      assert.equal(seedResp.status, 200);

      for (const [label, rawBody] of [
        ['resetAllLocal string "false"', JSON.stringify({ resetAllLocal: 'false' })],
        ['array target', JSON.stringify({ target: ['repo'], updates: { dry_run: false } })],
        ['non-string target', JSON.stringify({ target: 42, updates: { dry_run: false } })],
        ['non-array resetKeys', JSON.stringify({ resetKeys: 'dry_run' })],
        ['__proto__ key', '{"updates":{"__proto__":1}}'],
      ]) {
        const resp = await fetch(`${srv.baseUrl}/api/settings`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: rawBody,
        });
        assert.equal(resp.status, 400, `Expected HTTP 400 for ${label}`);
        const body = await resp.json();
        assert.equal(body.ok, false);
      }

      // dry_run override must still be intact.
      const localData = JSON.parse(fs.readFileSync(localCfgPath, 'utf-8'));
      assert.equal(localData.dry_run, true);
    } finally {
      await srv.close();
    }

    // COORDINATOR_CONFIG_PATH parity with Python coord_lib/config.py:
    // 1) Nonexistent COORDINATOR_CONFIG_PATH falls back to <repo>/.agents/coordinator/coordinator.json.
    fs.writeFileSync(repoCfgPath, `${JSON.stringify({ base_branch: 'fallback-branch' }, null, 2)}\n`);
    process.env.COORDINATOR_CONFIG_PATH = path.join(work, 'does-not-exist.json');
    assert.equal(resolveConfigLayerPaths(repoDir).repoConfig, repoCfgPath);
    const fallbackSettings = getProjectSettings(repoDir);
    const fallbackBranch = fallbackSettings.fields.find((f) => f.key === 'base_branch');
    assert.equal(fallbackBranch?.value, 'fallback-branch');
    assert.equal(fallbackBranch?.source, 'repo');

    // 2) Same file for COORDINATOR_CONFIG_PATH and COORDINATOR_LOCAL_CONFIG_PATH skips duplicate local layer.
    process.env.COORDINATOR_CONFIG_PATH = repoCfgPath;
    process.env.COORDINATOR_LOCAL_CONFIG_PATH = repoCfgPath;
    const dedupSettings = getProjectSettings(repoDir);
    const dedupBranch = dedupSettings.fields.find((f) => f.key === 'base_branch');
    assert.equal(dedupBranch?.value, 'fallback-branch');
    assert.equal(dedupBranch?.source, 'repo');
    assert.equal(dedupBranch?.hasLocalOverride, false);
  });
});
