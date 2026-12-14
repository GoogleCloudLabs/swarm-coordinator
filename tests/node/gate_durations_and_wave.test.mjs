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

// Issues #170 and #171 on the board: gate budget and wave settings, the gate run-time
// figures on the Scorecard, and the latest wave integration receipt in the board state.

import './_isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BOARD_DIR = path.join(REPO_ROOT, 'sidecars', 'board');
const board = await import(path.join(BOARD_DIR, 'main.mjs'));
const { renderScorecardHtml } = await import('./_scorecard_page.mjs');
const { validateSettingsPayload, SETTINGS_SCHEMA, DEFAULT_COORDINATOR_CONFIG, buildRepoScorecard } =
  board;

const SLUG = 'acme-org/widget-api';

function tmpProject(t, config = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-gate-wave-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repoDir = path.join(dir, 'widget-api');
  const runtimeDir = path.join(repoDir, '.agents', 'coordinator', 'runtime');
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, '.agents', 'coordinator', 'coordinator.json'), JSON.stringify(config));
  return { repoDir, runtimeDir };
}

const writeJsonl = (file, rows) => fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');

function extractFunction(src, name) {
  const re = new RegExp(`function ${name}\\(([^)]*)\\)\\s*\\{[\\s\\S]*?\\n\\}`);
  const m = re.exec(src);
  assert.ok(m, `Expected function ${name} in the board UI source`);
  return { params: m[1], body: m[0] };
}

function panelHtml(html, id) {
  const start = html.indexOf(`id="${id}"`);
  assert.ok(start >= 0, `Expected a panel with id="${id}"`);
  const end = html.indexOf('</section>', start);
  return html.slice(start, end >= 0 ? end : undefined);
}

// ---------------------------------------------------------------------------
// AC1 / AC5: settings
// ---------------------------------------------------------------------------

test('AC1/AC5: defaults and schema carry the gate budget and wave settings', () => {
  assert.equal(DEFAULT_COORDINATOR_CONFIG.gate_budget_seconds, null);
  assert.equal(DEFAULT_COORDINATOR_CONFIG.gate_budget_mode, 'warn');
  assert.equal(DEFAULT_COORDINATOR_CONFIG.wave_gate_command, null);
  for (const key of ['gate_budget_seconds', 'gate_budget_mode', 'wave_gate_command']) {
    assert.equal(SETTINGS_SCHEMA.fields[key]?.section, 'gates', `${key} belongs in the gates section`);
  }
  assert.deepEqual(SETTINGS_SCHEMA.fields.gate_budget_mode.options, ['warn', 'fail']);
  assert.ok(SETTINGS_SCHEMA.fields.delivery_mode.options.includes('wave_preview'));
});

test('AC1: gate_budget_seconds accepts null or a number >= 1 and rejects the rest', () => {
  for (const good of [null, 1, 600, 90.5]) {
    const res = validateSettingsPayload({ gate_budget_seconds: good });
    assert.equal(res.ok, true, `expected ${JSON.stringify(good)} to be accepted`);
    assert.equal(res.normalized.gate_budget_seconds, good);
  }
  for (const bad of [0, -1, 0.5, 'abc', '600', true, Number.NaN]) {
    const res = validateSettingsPayload({ gate_budget_seconds: bad });
    assert.equal(res.ok, false, `expected ${JSON.stringify(bad)} to be rejected`);
    assert.ok(res.errors.gate_budget_seconds);
  }
});

test('AC1: gate_budget_mode accepts warn or fail only', () => {
  assert.equal(validateSettingsPayload({ gate_budget_mode: 'warn' }).normalized.gate_budget_mode, 'warn');
  assert.equal(validateSettingsPayload({ gate_budget_mode: ' FAIL ' }).normalized.gate_budget_mode, 'fail');
  for (const bad of ['strict', '', null, 3]) {
    const res = validateSettingsPayload({ gate_budget_mode: bad });
    assert.equal(res.ok, false, `expected ${JSON.stringify(bad)} to be rejected`);
  }
});

test('AC1: a blank draft for the nullable budget field saves as null in the Settings UI', () => {
  const src = fs.readFileSync(path.join(BOARD_DIR, 'ui', 'settings.js'), 'utf-8');
  const { body } = extractFunction(src, 'parseSettingDraftValue');
  const parse = new Function(`${body}; return parseSettingDraftValue;`)();
  const field = { ...SETTINGS_SCHEMA.fields.gate_budget_seconds };
  assert.deepEqual(parse(field, '   '), { ok: true, value: null });
  assert.deepEqual(parse(field, '600'), { ok: true, value: 600 });
  // A required number field still refuses a blank draft.
  const timeoutField = { ...SETTINGS_SCHEMA.fields.gate_timeout_seconds };
  assert.equal(parse(timeoutField, '').ok, false);
});

test('AC5: delivery_mode accepts wave_preview without changing the existing modes', () => {
  for (const mode of ['github_pr', 'local_branch', 'wave_preview']) {
    const res = validateSettingsPayload({ delivery_mode: mode });
    assert.equal(res.ok, true, mode);
    assert.equal(res.normalized.delivery_mode, mode);
  }
  assert.equal(validateSettingsPayload({ delivery_mode: 'ftp_upload' }).ok, false);
});

test('AC5: wave_gate_command accepts null or a command string and rejects other types', () => {
  assert.equal(validateSettingsPayload({ wave_gate_command: null }).normalized.wave_gate_command, null);
  assert.equal(
    validateSettingsPayload({ wave_gate_command: 'npm run e2e' }).normalized.wave_gate_command,
    'npm run e2e'
  );
  for (const bad of [42, ['npm', 'test'], { cmd: 'x' }]) {
    assert.equal(validateSettingsPayload({ wave_gate_command: bad }).ok, false, JSON.stringify(bad));
  }
});

// ---------------------------------------------------------------------------
// AC4: gate run-time figures on the Scorecard
// ---------------------------------------------------------------------------

const receipt = (ts, issue, secs, passed = true) => ({
  ts,
  issue,
  head_oid: String(issue).padStart(40, '0'),
  passed,
  duration_seconds: secs,
});

const SAMPLE_RECEIPTS = [
  receipt('2026-11-03T09:00:00Z', 11, 137),
  receipt('2026-11-03T09:10:00Z', 11, 211),
  receipt('2026-11-03T09:20:00Z', 12, 59),
  receipt('2026-11-03T09:25:00Z', 12, 5003, false),
  receipt('2026-11-03T09:30:00Z', 11, 913),
  receipt('2026-11-03T09:40:00Z', 13, 433),
];

const sampleRecords = () =>
  [11, 12, 13].map((issue) => ({ key: `${SLUG}#${issue}`, repoSlug: SLUG, issue, gate: 4, updatedAtMs: 1 }));

test('AC4: gateDurations summarises passing receipts with per-ticket trend and budget', (t) => {
  const { repoDir, runtimeDir } = tmpProject(t, { gate_budget_seconds: 250 });
  writeJsonl(path.join(runtimeDir, 'gate_receipts.jsonl'), SAMPLE_RECEIPTS);
  const sc = buildRepoScorecard({ repoRoot: repoDir, repoSlug: SLUG, records: sampleRecords() });
  assert.deepEqual(sc.kpis.gateDurations, {
    runs: 5,
    tickets: 3,
    minSeconds: 59,
    medianSeconds: 211,
    maxSeconds: 913,
    budgetSeconds: 250,
    overBudgetRuns: 2,
    byTicket: [
      { issue: 11, runs: 3, medianSeconds: 211 },
      { issue: 12, runs: 1, medianSeconds: 59 },
      { issue: 13, runs: 1, medianSeconds: 433 },
    ],
    trend: { earlyMedianSeconds: 211, recentMedianSeconds: 433, ratio: 2.05 },
  });
});

test('AC4: ticket order follows the first receipt time, not the file order', (t) => {
  const { repoDir, runtimeDir } = tmpProject(t, {});
  writeJsonl(path.join(runtimeDir, 'gate_receipts.jsonl'), [
    receipt('2026-11-03T12:00:00Z', 31, 71),
    receipt('2026-11-03T08:00:00Z', 32, 29),
  ]);
  const sc = buildRepoScorecard({ repoRoot: repoDir, repoSlug: SLUG, records: sampleRecords() });
  const gd = sc.kpis.gateDurations;
  assert.deepEqual(
    gd.byTicket.map((r) => r.issue),
    [32, 31]
  );
  assert.deepEqual(gd.trend, { earlyMedianSeconds: 29, recentMedianSeconds: 71, ratio: 2.45 });
  assert.equal(gd.budgetSeconds, null);
  assert.equal(gd.overBudgetRuns, null);
});

test('AC4: the last20 window keeps only the 20 most recent tickets', (t) => {
  const { repoDir, runtimeDir } = tmpProject(t, {});
  const rows = [];
  for (let i = 1; i <= 22; i++) {
    const secs = i <= 2 ? 4001 + i : 100 + i;
    rows.push(receipt(`2026-11-03T${String(i).padStart(2, '0')}:00:00Z`, 100 + i, secs));
  }
  writeJsonl(path.join(runtimeDir, 'gate_receipts.jsonl'), rows);
  const all = buildRepoScorecard({ repoRoot: repoDir, repoSlug: SLUG, records: sampleRecords() });
  assert.equal(all.kpis.gateDurations.tickets, 22);
  assert.equal(all.kpis.gateDurations.maxSeconds, 4003);
  const last20 = buildRepoScorecard({
    repoRoot: repoDir,
    repoSlug: SLUG,
    records: sampleRecords(),
    window: 'last20',
  });
  assert.equal(last20.kpis.gateDurations.tickets, 20);
  assert.equal(last20.kpis.gateDurations.minSeconds, 103);
  assert.equal(last20.kpis.gateDurations.maxSeconds, 122);
});

test('AC4: with no passing receipt the figures are no record, never 0', (t) => {
  const { repoDir, runtimeDir } = tmpProject(t, {});
  writeJsonl(path.join(runtimeDir, 'gate_receipts.jsonl'), [receipt('2026-11-03T09:00:00Z', 41, 77, false)]);
  const sc = buildRepoScorecard({ repoRoot: repoDir, repoSlug: SLUG, records: sampleRecords() });
  assert.deepEqual(sc.kpis.gateDurations, {
    runs: 0,
    tickets: 0,
    minSeconds: null,
    medianSeconds: null,
    maxSeconds: null,
    budgetSeconds: null,
    overBudgetRuns: null,
    byTicket: [],
    trend: null,
  });
});

test('AC4: the Scorecard page shows a gate run-time panel scoped to its own figures', (t) => {
  const { repoDir, runtimeDir } = tmpProject(t, { gate_budget_seconds: 250 });
  writeJsonl(path.join(runtimeDir, 'gate_receipts.jsonl'), SAMPLE_RECEIPTS);
  const sc = buildRepoScorecard({ repoRoot: repoDir, repoSlug: SLUG, records: sampleRecords() });
  const panel = panelHtml(renderScorecardHtml(sc), 'score-panel-gate-durations');
  assert.match(panel, /211s/);
  assert.match(panel, /59s/);
  assert.match(panel, /913s/);
  assert.match(panel, /n=5/);
  assert.match(panel, /2 over budget/);
  assert.match(panel, /433s/);

  const empty = tmpProject(t, {});
  const emptySc = buildRepoScorecard({ repoRoot: empty.repoDir, repoSlug: SLUG, records: sampleRecords() });
  const emptyPanel = panelHtml(renderScorecardHtml(emptySc), 'score-panel-gate-durations');
  assert.match(emptyPanel, /no record/);
  assert.doesNotMatch(emptyPanel, /\b0s\b/);
});

// ---------------------------------------------------------------------------
// AC7: latest wave integration receipt in the board state and header
// ---------------------------------------------------------------------------

function liveProject(t) {
  const { repoDir, runtimeDir } = tmpProject(t, {});
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, '.git', 'config'),
    '[remote "origin"]\n\turl = https://github.com/acme-org/widget-api.git\n'
  );
  fs.writeFileSync(
    path.join(runtimeDir, 'members.json'),
    JSON.stringify({
      title: 'Local Board',
      members: { 'dev-7': { conversation_id: '11111111-1111-1111-1111-111111111111', role: 'dev' } },
    })
  );
  return { repoDir, runtimeDir };
}

const stateOf = (repoDir) => board.buildFullState({ explicitRepoDir: repoDir }, null, { nowMs: Date.now() });

test('AC7: board state carries the latest wave receipt by file order and skips a torn line', (t) => {
  const { repoDir, runtimeDir } = liveProject(t);
  const file = path.join(runtimeDir, 'wave_receipts.jsonl');
  fs.writeFileSync(
    file,
    [
      JSON.stringify({
        ts: '2026-11-03T10:00:00Z',
        branch: 'preview/wave-1',
        head_oid: '0000000000000000000000000000000000000001',
        passed: true,
        exit_code: 0,
        duration_seconds: 12.5,
        timed_out: false,
      }),
      'not json at all',
      JSON.stringify({
        ts: '2026-11-03T09:00:00Z',
        branch: 'preview/wave-2',
        head_oid: '0000000000000000000000000000000000000002',
        passed: false,
        exit_code: 1,
        duration_seconds: 42.5,
        timed_out: false,
      }),
      '{"ts": "2026-11-03T11:00',
    ].join('\n')
  );
  const state = stateOf(repoDir);
  assert.deepEqual(state.waveGate, {
    status: 'failed',
    passed: false,
    branch: 'preview/wave-2',
    headOid: '0000000000000000000000000000000000000002',
    ts: '2026-11-03T09:00:00Z',
    exitCode: 1,
    durationSeconds: 42.5,
    timedOut: false,
    receiptCount: 2,
  });
});

test('AC7: no wave receipts file, or none readable, gives null', (t) => {
  const { repoDir, runtimeDir } = liveProject(t);
  assert.equal(stateOf(repoDir).waveGate, null);
  fs.writeFileSync(path.join(runtimeDir, 'wave_receipts.jsonl'), 'garbage\n{"ts": "2026\n');
  board.invalidateStateSnapshotCache?.();
  assert.equal(stateOf(repoDir).waveGate, null);
});

test('AC7: the board state carries waveGate when no swarm is active too', (t) => {
  const { repoDir, runtimeDir } = tmpProject(t, {});
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, '.git', 'config'),
    '[remote "origin"]\n\turl = https://github.com/acme-org/widget-api.git\n'
  );
  writeJsonl(path.join(runtimeDir, 'wave_receipts.jsonl'), [
    {
      ts: '2026-11-03T12:00:00Z',
      branch: 'preview/wave-9',
      head_oid: '0000000000000000000000000000000000000009',
      passed: true,
      exit_code: 0,
      duration_seconds: 7.5,
      timed_out: false,
    },
  ]);
  const emptyAppData = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-no-swarm-'));
  t.after(() => fs.rmSync(emptyAppData, { recursive: true, force: true }));
  const state = board.buildFullState({ explicitRepoDir: repoDir }, null, {
    appDataDirs: [emptyAppData],
    noRefresh: true,
  });
  assert.equal(state.swarm, null);
  assert.equal(state.waveGate?.status, 'passed');
  assert.equal(state.waveGate?.branch, 'preview/wave-9');
  assert.equal(state.waveGate?.receiptCount, 1);
});

// A small DOM stand-in: every id resolves to a plain element record, so the page's own
// renderHeader() can run unchanged and the test reads back what it wrote.
function makeEl(id, initialClasses = []) {
  const classes = new Set(initialClasses);
  const attrs = {};
  return {
    id,
    textContent: '',
    innerHTML: '',
    value: '',
    title: '',
    checked: false,
    disabled: false,
    dataset: {},
    style: {},
    children: [],
    options: [],
    attrs,
    classList: {
      add: (...c) => c.forEach((x) => classes.add(x)),
      remove: (...c) => c.forEach((x) => classes.delete(x)),
      contains: (c) => classes.has(c),
      toggle: (c, on) => {
        const v = on === undefined ? !classes.has(c) : Boolean(on);
        if (v) classes.add(c);
        else classes.delete(c);
        return v;
      },
    },
    setAttribute: (k, v) => {
      attrs[k] = String(v);
    },
    getAttribute: (k) => (k in attrs ? attrs[k] : null),
    removeAttribute: (k) => {
      delete attrs[k];
    },
    hasAttribute: (k) => k in attrs,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
    appendChild: (c) => c,
    replaceChildren() {},
    focus() {},
    blur() {},
    closest: () => null,
    contains: () => false,
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }),
  };
}

function loadHeaderPage() {
  const elements = new Map();
  // The page ships the pill hidden, as index.html does.
  elements.set('wave-gate-pill', makeEl('wave-gate-pill', ['hidden']));
  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, makeEl(id));
    return elements.get(id);
  };
  const sandbox = {
    window: {
      location: { href: 'http://127.0.0.1/', search: '' },
      innerWidth: 1280,
      history: { replaceState() {} },
      addEventListener() {},
      removeEventListener() {},
    },
    document: {
      documentElement: makeEl('html'),
      body: makeEl('body'),
      getElementById: getEl,
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: (tag) => makeEl(tag),
      addEventListener() {},
      removeEventListener() {},
      elementFromPoint: () => null,
    },
    URLSearchParams,
    URL,
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval() {},
    console,
    fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
  };
  vm.createContext(sandbox);
  const helpersSrc = fs.readFileSync(path.join(BOARD_DIR, 'ui', 'helpers.js'), 'utf-8');
  const headerSrc = fs.readFileSync(path.join(BOARD_DIR, 'ui', 'header.js'), 'utf-8');
  vm.runInContext(`${helpersSrc}\n${headerSrc}`, sandbox);
  const render = (waveGate) => {
    sandbox.__data = {
      demo: false,
      repo: { repoSlug: SLUG, webBaseUrl: `https://github.com/${SLUG}` },
      swarms: [],
      swarm: { id: '', mode: 'live-repo', workingCount: 0, waitingCount: 0, reapedCount: 0 },
      quotaPools: [],
      daemons: [],
      tickets: [],
      reviewQueue: [],
      upNext: { items: [] },
      waveGate,
    };
    vm.runInContext('renderHeader(__data)', sandbox);
  };
  return { pill: elements.get('wave-gate-pill'), render };
}

test('AC7: renderHeader shows the latest wave result in the header pill and hides it without one', () => {
  const html = fs.readFileSync(path.join(BOARD_DIR, 'index.html'), 'utf-8');
  assert.match(html, /<[^>]*id="wave-gate-pill"[^>]*class="[^"]*\bhidden\b|<[^>]*class="[^"]*\bhidden\b[^"]*"[^>]*id="wave-gate-pill"/);
  const { pill, render } = loadHeaderPage();

  render({
    status: 'failed',
    passed: false,
    branch: 'preview/wave-2',
    headOid: '0000000000000000000000000000000000000002',
    ts: '2026-11-03T09:00:00Z',
    exitCode: 1,
    durationSeconds: 42.5,
    timedOut: false,
    receiptCount: 2,
  });
  assert.equal(pill.classList.contains('hidden'), false);
  assert.equal(pill.dataset.status, 'failed');
  assert.match(pill.textContent, /failed/i);
  assert.match(pill.textContent, /preview\/wave-2/);
  assert.match(pill.textContent, /0000000/);
  assert.doesNotMatch(pill.textContent, /00000000/);

  render({
    status: 'passed',
    passed: true,
    branch: 'preview/wave-3',
    headOid: 'abc1234def0',
    ts: '2026-11-03T10:00:00Z',
    exitCode: 0,
    durationSeconds: 3,
    timedOut: false,
    receiptCount: 3,
  });
  assert.equal(pill.classList.contains('hidden'), false);
  assert.equal(pill.dataset.status, 'passed');
  assert.match(pill.textContent, /passed/i);
  assert.match(pill.textContent, /preview\/wave-3/);

  render(null);
  assert.equal(pill.classList.contains('hidden'), true);
});
