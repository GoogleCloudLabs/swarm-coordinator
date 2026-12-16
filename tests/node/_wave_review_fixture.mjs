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

// Shared fixtures for the Wave Review tab tests: a throwaway git project with a
// `preview/wave-1` branch, a small HTTP server around the board request handler, and a
// node:vm harness that loads the board's browser scripts without a real browser.
// Test files import `./_isolate.mjs` first; this helper never touches the home folder.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '..', '..');
export const BOARD_DIR = path.join(REPO_ROOT, 'sidecars', 'board');

const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coord-wave-review-')));
process.on('exit', () => fs.rmSync(work, { recursive: true, force: true }));

function git(dir, ...args) {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf-8' }).trim();
}

function writeFile(dir, rel, text) {
  const p = path.join(dir, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
}

export function runtimeDirOf(dir) {
  return path.join(dir, '.agents', 'coordinator', 'runtime');
}

export function boardTime(date = new Date()) {
  return `${date.toISOString().replace('T', ' ').slice(0, 19)} UTC`;
}

// A project with `main` and `preview/wave-1`. The wave touches a sensitive auth file
// (Must Read), a plain source file (Skim) and a test file (Collapsed) for ticket #501.
export function makeWaveRepo({
  name = 'wave',
  profile = 'agent_optimized',
  initialized = true,
  localBoard = true,
  previewUrl = undefined,
  extraConfig = {},
} = {}) {
  const dir = path.join(work, `${name}-${Math.random().toString(16).slice(2, 8)}`);
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main', dir]);
  git(dir, 'config', 'user.email', 'wave-test@example.test');
  git(dir, 'config', 'user.name', 'Wave Test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  git(dir, 'remote', 'add', 'origin', `https://github.com/acme-org/${name}.git`);
  writeFile(dir, '.gitignore', '.agents/\n');
  writeFile(dir, 'src/payments/retry.py', 'def attempt():\n    return 1\n');
  writeFile(dir, 'src/auth/session.py', 'def token_scope():\n    return "read"\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'Initial import');
  const baseSha = git(dir, 'rev-parse', 'HEAD');

  git(dir, 'checkout', '-q', '-b', 'preview/wave-1');
  writeFile(
    dir,
    'src/payments/retry.py',
    'def attempt():\n    return 2\n\ndef retry_banner():\n    return "<script>alert(1)</script>"\n'
  );
  writeFile(dir, 'src/auth/session.py', 'def token_scope():\n    return "read write"\n');
  writeFile(dir, 'tests/test_retry.py', 'def test_ac1_retries_once():\n    assert True\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'Add payment retry (#501)');
  const headSha = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'checkout', '-q', 'main');

  // An uninitialized project has no `.agents/coordinator` folder at all.
  if (initialized) {
    const coordDir = path.join(dir, '.agents', 'coordinator');
    fs.mkdirSync(coordDir, { recursive: true });
    const cfg = { base_branch: 'main', workflow_profile: profile, ...extraConfig };
    if (previewUrl !== undefined) cfg.wave_preview_url = previewUrl;
    fs.writeFileSync(path.join(coordDir, 'coordinator.json'), `${JSON.stringify(cfg, null, 2)}\n`);
    fs.mkdirSync(runtimeDirOf(dir), { recursive: true });
    if (localBoard) {
      fs.writeFileSync(
        path.join(runtimeDirOf(dir), 'board.jsonl'),
        `${JSON.stringify({ seq: 1, time: boardTime(), agent: 'coordinator', text: '@all wave 1 is up for review' })}\n`
      );
    }
  }
  return { dir: fs.realpathSync(dir), baseSha, headSha };
}

// Add one commit on preview/wave-1 (a fix round) and return its sha.
export function addPreviewCommit(dir, rel, text, message = 'Fix review comment (#501)') {
  git(dir, 'checkout', '-q', 'preview/wave-1');
  writeFile(dir, rel, text);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', message);
  const sha = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'checkout', '-q', 'main');
  return sha;
}

export function appendJsonl(file, row) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(row)}\n`);
}

export function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf-8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));
}

// Move a file's mtime forward so an mtime-keyed cache sees a change even when the
// write lands within the same clock tick.
export function bumpMtime(file, seconds = 5) {
  const st = fs.statSync(file);
  const next = new Date(st.mtimeMs + seconds * 1000);
  fs.utimesSync(file, next, next);
}

export async function startTestServer(handler) {
  const srv = http.createServer(handler);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => srv.close(resolve)),
  };
}

export function wsUri(dir) {
  return `file://${dir}`;
}

// A route that does not exist answers plain text; keep it so the status check fails
// with a readable message instead of a JSON parse error.
async function readBody(res) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return { ok: false, raw: text };
  }
}

export async function getJson(baseUrl, route, params = {}) {
  const qs = new URLSearchParams(params);
  const res = await fetch(`${baseUrl}${route}?${qs.toString()}`);
  return { status: res.status, body: await readBody(res) };
}

export async function postJson(baseUrl, route, body = {}) {
  const res = await fetch(`${baseUrl}${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await readBody(res) };
}

function fakeClassList() {
  const names = new Set();
  return {
    toggle(name, force) {
      const on = force === undefined ? !names.has(name) : Boolean(force);
      if (on) names.add(name);
      else names.delete(name);
      return on;
    },
    add: (...n) => n.forEach((x) => names.add(x)),
    remove: (...n) => n.forEach((x) => names.delete(x)),
    contains: (name) => names.has(name),
  };
}

function fakeElement() {
  const el = {
    innerHTML: '',
    textContent: '',
    value: '',
    className: '',
    style: {},
    dataset: {},
    children: [],
    classList: fakeClassList(),
    setAttribute() {},
    getAttribute: () => null,
    removeAttribute() {},
    addEventListener() {},
    removeEventListener() {},
    appendChild() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    closest: () => null,
    focus() {},
  };
  return el;
}

// Load ui/helpers.js and ui/wave_review.js into a vm sandbox. `fetchImpl(url, opts)` stands
// in for the host fetch (helpers' apiFetch prefers window.sidecar.fetch).
export function loadWaveReviewUi({ fetchImpl = null, search = '' } = {}) {
  const elements = new Map();
  const document = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, fakeElement());
      return elements.get(id);
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    createElement: () => fakeElement(),
    documentElement: fakeElement(),
    body: fakeElement(),
  };
  const calls = [];
  const sidecarFetch = async (url, opts = {}) => {
    calls.push({ url: String(url), opts, body: opts.body ? JSON.parse(opts.body) : null });
    if (fetchImpl) return fetchImpl(url, opts);
    return { ok: true, status: 200, json: async () => ({ ok: true, message: 'ok' }) };
  };
  const window = {
    location: { search, href: `http://127.0.0.1/${search}`, pathname: '/' },
    innerWidth: 1280,
    addEventListener() {},
    history: { replaceState() {} },
    sidecar: { fetch: sidecarFetch },
  };
  const sandbox = {
    window,
    document,
    console,
    URL,
    URLSearchParams,
    Headers,
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval() {},
    navigator: { clipboard: { writeText: async () => {} } },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  };
  vm.createContext(sandbox);
  const helpersSrc = fs.readFileSync(path.join(BOARD_DIR, 'ui', 'helpers.js'), 'utf-8');
  const wavePath = path.join(BOARD_DIR, 'ui', 'wave_review.js');
  assert.ok(fs.existsSync(wavePath), 'sidecars/board/ui/wave_review.js must exist');
  const waveSrc = fs.readFileSync(wavePath, 'utf-8');
  // Stubs for page functions defined in later scripts that helpers may call.
  const stubs = [
    'function renderUpNextBar() {}',
    'function renderReviewQueueBar() {}',
    'function renderKanban() {}',
    'async function pollScorecard() {}',
    'async function pollAll() {}',
  ].join('\n');
  vm.runInContext(`${helpersSrc}\n${stubs}\n${waveSrc}`, sandbox);
  return {
    sandbox,
    calls,
    elements,
    run: (code) => vm.runInContext(code, sandbox),
  };
}
