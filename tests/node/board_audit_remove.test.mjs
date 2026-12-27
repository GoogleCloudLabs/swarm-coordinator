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

// Red-first behavioral tests (Gate 2) for Issue #41:
// Board-side removal of audited project data (AC1..AC10, AC12).

import { TEST_DATA_DIR, TEST_HOME } from './_isolate.mjs';
import { readBoardUiSource } from './_board_ui_src.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BOARD_DIR = path.join(REPO_ROOT, 'sidecars', 'board');
const COORD_CLI = path.join(REPO_ROOT, 'skills', 'coordinator', 'scripts', 'coord_cli.py');
const APP_JS = readBoardUiSource(BOARD_DIR);
const board = await import(path.join(BOARD_DIR, 'main.mjs'));

const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coord-board-audit-remove-')));
process.on('exit', () => fs.rmSync(work, { recursive: true, force: true }));

const SWARM_ORDERS = 'aaaaaaaa-1111-4111-8111-111111111111';
const SWARM_BILLING = 'bbbbbbbb-2222-4222-8222-222222222222';
const SWARM_SCOPE_B = 'cccccccc-3333-4333-8333-333333333333';
const SWARM_GONE = 'dddddddd-4444-4444-8444-444444444444';
const CONV_SCOPE_A = '12121212-1212-4121-8121-121212121212';
const OLD_SHARED_FILE = path.join(TEST_DATA_DIR, 'operator_state.json');

const sha256Buf = (buf) => createHash('sha256').update(buf).digest('hex');
const sha256File = (p) => sha256Buf(fs.readFileSync(p));

function makeProject(name, slug = `acme-org/${name}`) {
  const repoDir = path.join(work, `${name}-${Math.random().toString(16).slice(2, 8)}`);
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, '.git', 'config'),
    `[remote "origin"]\n\turl = https://github.com/${slug}.git\n`
  );
  fs.mkdirSync(path.join(repoDir, '.agents', 'coordinator', 'runtime'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, '.agents', 'coordinator', 'coordinator.json'), '{}');
  return repoDir;
}

function makeSwarm(id, repoDir, { title = 'Wave', members = null, msgs = null } = {}) {
  const sdir = path.join(TEST_HOME, '.gemini', 'host-app', 'brain', id, '.system_generated', 'swarm');
  fs.mkdirSync(sdir, { recursive: true });
  fs.writeFileSync(
    path.join(sdir, 'members.json'),
    JSON.stringify({
      title,
      members: members || {
        coordinator: { conversation_id: id, role: 'coordinator', killed: false },
        'dev-1': { conversation_id: '11111111-1111-4111-8111-111111111111', role: 'dev', killed: true },
      },
    })
  );
  const lines =
    msgs !== null
      ? msgs
      : repoDir
      ? [
          {
            seq: 1,
            ts: '2026-11-01T10:00:00Z',
            agent: 'coordinator',
            kind: 'brief',
            text: `Working in WORKSPACE_PATH: ${repoDir}`,
          },
        ]
      : [];
  fs.writeFileSync(
    path.join(sdir, 'board.jsonl'),
    lines.length ? `${lines.map((m) => JSON.stringify(m)).join('\n')}\n` : ''
  );
}

const cleanProcesses = () => ({
  ok: true,
  processes: [
    {
      pid: process.pid,
      uid: typeof process.getuid === 'function' ? process.getuid() : 0,
      args: ['node', '--test'],
      cmdline: 'node --test',
      cwd: process.cwd(),
      env: { HOME: TEST_HOME, ANTIGRAVITY_EXECUTABLE_DATA_DIR: TEST_DATA_DIR },
    },
  ],
});

const fixedClock = (iso = '2026-11-28T02:00:00.000Z') => () => new Date(iso);

function snapshotTree(...dirs) {
  const out = {};
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    out[dir] = ['dir', ''];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, ent.name);
      if (ent.isSymbolicLink()) {
        out[full] = ['symlink', fs.readlinkSync(full)];
      } else if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile()) {
        out[full] = ['file', `${sha256File(full)}:${fs.lstatSync(full).mode}`];
      }
    }
  };
  dirs.forEach(walk);
  return out;
}

async function startTestBoardServer(opts = {}) {
  assert.equal(
    typeof board.createBoardRequestHandler,
    'function',
    'sidecars/board/main.mjs must export createBoardRequestHandler'
  );
  const token = opts.token ?? 'test-sidecar-token-41';
  const handler = board.createBoardRequestHandler({
    token,
    ...opts,
  });
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    baseUrl,
    token,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

// Minimal DOM harness running the real app.js audit notice and modal code against a live HTTP server.
function mountAuditUiHarness({ baseUrl, token, workspaceUri, workspaceUris = [], swarmId = '' }) {
  const sliceBetween = (startMarker, endMarker) => {
    const start = APP_JS.indexOf(startMarker);
    assert.ok(start >= 0, `app.js missing marker: ${startMarker}`);
    const end = APP_JS.indexOf(endMarker, start);
    assert.ok(end > start, `app.js missing end marker: ${endMarker}`);
    return APP_JS.slice(start, end);
  };

  const escSrc = sliceBetween('function esc(s) {', '\nfunction tipAttr(');
  const apiFetchSrc = sliceBetween('const apiFetch = (url, opts = {}) => {', '\nfunction esc(');
  const noticeSrc = sliceBetween('function renderDataWarnings(data) {', '\n// Closes one notice.');
  const closeNoticeSrc = sliceBetween('async function closeDataNotice(id) {', '\n// Audit Cleanup Modal');
  const modalSrc = sliceBetween('// Audit Cleanup Modal', '\n// End Audit Cleanup Modal');

  const makeClassList = (initial = []) => {
    const set = new Set(initial);
    return {
      add: (...cs) => cs.forEach((c) => set.add(c)),
      remove: (...cs) => cs.forEach((c) => set.delete(c)),
      toggle: (c, on) => (on === undefined ? (set.has(c) ? set.delete(c) : set.add(c)) : on ? set.add(c) : set.delete(c)),
      contains: (c) => set.has(c),
    };
  };

  function parseHtmlControls(html) {
    const buttons = [];
    const checkboxes = [];

    const attrVal = (tag, name) => {
      const m = new RegExp(`\\b${name}="([^"]*)"`, 'i').exec(tag);
      return m ? m[1] : null;
    };

    const btnRe = /<button\b([^>]*)>([\s\S]*?)<\/button>/gi;
    let m;
    while ((m = btnRe.exec(html))) {
      const tag = m[1];
      const text = m[2].replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').trim();
      const el = {
        tagName: 'BUTTON',
        rawAttrs: tag,
        textContent: text,
        disabled: /\bdisabled\b/i.test(tag),
        _listeners: {},
        getAttribute: (k) => attrVal(tag, k),
        setAttribute: () => {},
        removeAttribute: () => {},
        addEventListener: (ev, fn) => {
          if (!el._listeners[ev]) el._listeners[ev] = [];
          el._listeners[ev].push(fn);
        },
        click: async () => {
          if (el.disabled) return;
          for (const fn of el._listeners.click || []) await fn({ currentTarget: el, preventDefault() {} });
        },
      };
      buttons.push(el);
    }

    const chkRe = /<input\b([^>]*type="checkbox"[^>]*)>/gi;
    while ((m = chkRe.exec(html))) {
      const tag = m[1];
      const el = {
        tagName: 'INPUT',
        type: 'checkbox',
        rawAttrs: tag,
        checked: /\bchecked\b/i.test(tag),
        disabled: /\bdisabled\b/i.test(tag),
        _listeners: {},
        getAttribute: (k) => attrVal(tag, k),
        addEventListener: (ev, fn) => {
          if (!el._listeners[ev]) el._listeners[ev] = [];
          el._listeners[ev].push(fn);
        },
        toggle: async (nextVal) => {
          el.checked = nextVal === undefined ? !el.checked : Boolean(nextVal);
          for (const fn of el._listeners.change || []) await fn({ currentTarget: el, target: el });
        },
      };
      checkboxes.push(el);
    }

    return { buttons, checkboxes };
  }

  function makeBox(id, initialClasses = ['hidden']) {
    let _html = '';
    let parsed = { buttons: [], checkboxes: [] };
    const box = {
      id,
      classList: makeClassList(initialClasses),
      _listeners: {},
      get innerHTML() {
        return _html;
      },
      set innerHTML(val) {
        _html = String(val || '');
        parsed = parseHtmlControls(_html);
      },
      addEventListener(ev, fn) {
        if (!box._listeners[ev]) box._listeners[ev] = [];
        box._listeners[ev].push(fn);
      },
      querySelectorAll(selector) {
        const all = [...parsed.buttons, ...parsed.checkboxes];
        const eqMatch = /^\[([a-z0-9-]+)="([^"]*)"\]$/i.exec(selector);
        if (eqMatch) {
          return all.filter((el) => el.getAttribute(eqMatch[1]) === eqMatch[2]);
        }
        const attrMatch = /^\[([a-z0-9-]+)\]$/i.exec(selector);
        if (attrMatch) {
          return all.filter((el) => el.getAttribute(attrMatch[1]) !== null);
        }
        if (selector === 'input[type="checkbox"]') {
          return [...parsed.checkboxes];
        }
        return [];
      },
      querySelector(selector) {
        return box.querySelectorAll(selector)[0] || null;
      },
    };
    return box;
  }

  const boxes = {
    'data-warnings-banner': makeBox('data-warnings-banner'),
    'data-notices-banner': makeBox('data-notices-banner'),
    'audit-cleanup-modal-backdrop': makeBox('audit-cleanup-modal-backdrop'),
    'audit-cleanup-modal': makeBox('audit-cleanup-modal'),
  };
  const toasts = [];
  const apiCalls = [];
  let pollCount = 0;
  const ui = {
    demoMode: false,
    selectedSwarmId: swarmId,
    workspaceUri,
    workspaceUris,
    closedNoticeIds: new Set(),
    noticesShown: '',
    lastData: null,
  };

  const ctx = {
    URL,
    URLSearchParams,
    Headers,
    Set,
    Map,
    JSON,
    pageToken: token,
    ui,
    window: {
      location: { search: '' },
      sidecar: null,
    },
    document: {
      getElementById: (id) => boxes[id] || null,
      addEventListener: () => {},
    },
    fetch: async (reqPath, reqOpts = {}) => {
      const absUrl = reqPath.startsWith('http') ? reqPath : `${baseUrl}${reqPath}`;
      const resp = await fetch(absUrl, reqOpts);
      const cloneText = await resp.clone().text();
      let parsedBody = null;
      try {
        parsedBody = JSON.parse(cloneText);
      } catch {
        parsedBody = null;
      }
      apiCalls.push({ path: reqPath, method: reqOpts.method || 'GET', status: resp.status, body: parsedBody });
      return resp;
    },
    showToast: (msg, isErr) => toasts.push({ msg, isErr: Boolean(isErr) }),
    pollAll: async () => {
      pollCount += 1;
      const qs = new URLSearchParams();
      if (ui.selectedSwarmId) qs.set('swarmId', ui.selectedSwarmId);
      if (ui.workspaceUri) qs.set('workspaceUri', ui.workspaceUri);
      if (ui.workspaceUris.length > 1) qs.set('workspaceUris', JSON.stringify(ui.workspaceUris));
      const res = await fetch(`${baseUrl}/api/state?${qs.toString()}`);
      const data = await res.json();
      ui.lastData = data;
      ctx.__app.renderDataWarnings(data);
    },
  };

  vm.runInNewContext(
    `${escSrc}\n${apiFetchSrc}\n${noticeSrc}\n${closeNoticeSrc}\n${modalSrc}\nthis.__app = { ui, renderDataWarnings, closeDataNotice, openAuditCleanupModal, closeAuditCleanupModal };`,
    ctx
  );

  return {
    ui,
    boxes,
    toasts,
    apiCalls,
    getPollCount: () => pollCount,
    pollAndRender: () => ctx.pollAll(),
    renderDataWarnings: (data) => ctx.__app.renderDataWarnings(data),
    closeDataNotice: (id) => ctx.__app.closeDataNotice(id),
    openAuditCleanupModal: () => ctx.__app.openAuditCleanupModal(),
  };
}

test('AC1/AC2/AC3/AC6/AC7: inline Review & clean up button, modal groups, dynamic count, single-click backup+removal, and notice dismissal', async (t) => {
  const billing = makeProject('billing-ui', 'acme-org/billing-web');
  const rt = path.join(billing, '.agents', 'coordinator', 'runtime');
  fs.writeFileSync(
    path.join(rt, 'transitions.jsonl'),
    `${JSON.stringify({ seq: 1, ts: '2026-11-01T10:00:00Z', issue: 11, event: 'PLAN_APPROVED' })}\n`
  );
  const ledgerPath = path.join(rt, 'board_ledger.jsonl');
  const origLedger = [
    JSON.stringify({ ledgerFormat: 2, rows: 5, legacyImportedSlugs: [] }),
    JSON.stringify({ key: 'acme-org/billing-web#11', repoSlug: 'acme-org/billing-web', issue: 11, title: 'Evidenced' }),
    JSON.stringify({ key: 'acme-org/orders-api#11', repoSlug: 'acme-org/orders-api', issue: 11, title: 'CheckByHand11' }),
    JSON.stringify({ key: 'acme-org/orders-api#101', repoSlug: 'acme-org/orders-api', issue: 101, title: 'Foreign101' }),
    JSON.stringify({ key: 'acme-org/billing-web#102', repoSlug: 'acme-org/billing-web', issue: 102, title: 'Unbacked102' }),
    JSON.stringify({
      key: 'acme-org/billing-web#9111111',
      repoSlug: 'acme-org/billing-web',
      issue: 9111111,
      title: 'Workstream nit-alpha',
      workerMaxSteps: { 'dev-nit-alpha': 4 },
    }),
  ].join('\n') + '\n';
  fs.writeFileSync(ledgerPath, origLedger);

  const opPath = path.join(rt, 'operator_state.json');
  const origOp = JSON.stringify(
    {
      pausedIssues: {},
      dismissedEscalations: { [`${SWARM_GONE}:board:9`]: true },
      promotedPitfalls: { 'latency:idle_handoff': true },
      scorecardActions: {},
    },
    null,
    2
  ) + '\n';
  fs.writeFileSync(opPath, origOp);
  fs.writeFileSync(OLD_SHARED_FILE, JSON.stringify({ promotedPitfalls: { 'latency:idle_handoff': true } }));
  t.after(() => fs.rmSync(OLD_SHARED_FILE, { force: true }));

  const srv = await startTestBoardServer({
    boundRepoRoot: billing,
    auditOpts: { processProbe: cleanProcesses, now: fixedClock('2026-11-28T02:00:00.000Z') },
  });
  t.after(() => srv.close());

  const harness = mountAuditUiHarness({
    baseUrl: srv.baseUrl,
    token: srv.token,
    workspaceUri: `file://${billing}`,
  });

  // Clean project & demo mode must hide the audit notice and inline button.
  const cleanRepo = makeProject('clean-ui', 'acme-org/clean-ui');
  const cleanSrv = await startTestBoardServer({
    boundRepoRoot: cleanRepo,
    auditOpts: { processProbe: cleanProcesses },
  });
  t.after(() => cleanSrv.close());
  const cleanRes = await fetch(`${cleanSrv.baseUrl}/api/state?workspaceUri=${encodeURIComponent(`file://${cleanRepo}`)}`);
  const cleanSnap = await cleanRes.json();
  harness.renderDataWarnings(cleanSnap);
  assert.equal(harness.boxes['data-notices-banner'].classList.contains('hidden'), true);
  assert.equal(harness.boxes['data-notices-banner'].querySelector('[data-open-audit-cleanup]'), null);

  const demoSnap = await (await fetch(`${srv.baseUrl}/api/state?demo=1`)).json();
  assert.equal(demoSnap.demo, true);
  harness.renderDataWarnings({
    ...demoSnap,
    projectDataAudit: { hasFindings: true, line: 'Demo audit line should stay hidden' },
  });
  assert.equal(harness.boxes['data-notices-banner'].querySelector('[data-open-audit-cleanup]'), null);
  assert.doesNotMatch(harness.boxes['data-notices-banner'].innerHTML, /Demo audit line should stay hidden/);

  // Dirty project shows inline "Review & clean up…" button on the .data-notice line.
  await harness.pollAndRender();
  const noticeBox = harness.boxes['data-notices-banner'];
  assert.equal(noticeBox.classList.contains('hidden'), false);
  assert.match(noticeBox.innerHTML, /class="data-notice[^"]*"/);
  const reviewBtn = noticeBox.querySelector('[data-open-audit-cleanup]');
  assert.ok(reviewBtn, 'AC1: expected inline Review & clean up… button on audit notice');
  assert.equal(reviewBtn.textContent, 'Review & clean up…');

  // Click inline button -> opens #audit-cleanup-modal with grouped findings.
  await reviewBtn.click();
  const modal = harness.boxes['audit-cleanup-modal'];
  assert.equal(modal.classList.contains('hidden'), false, 'AC1: modal opens on click');
  assert.match(modal.innerHTML, /Foreign101/);
  assert.match(modal.innerHTML, /Unbacked102/);
  assert.match(modal.innerHTML, /CheckByHand11/);
  assert.match(modal.innerHTML, /check by hand/i);
  assert.match(modal.innerHTML, /nit-alpha/);
  assert.match(modal.innerHTML, /latency:idle_handoff/);

  // AC6: nameDiffersWithEvidence has NO checkbox anywhere in the modal (total checkboxes === 2).
  assert.equal(modal.querySelectorAll('input[type="checkbox"]').length, 2, 'AC6: only optional lane and mark checkboxes exist');
  const handSectionMatch = /data-audit-group="nameDiffersWithEvidence"[\s\S]*?(?=data-audit-group=|data-audit-confirm|$)/.exec(
    modal.innerHTML
  );
  assert.ok(handSectionMatch, 'AC6: check-by-hand group rendered');
  assert.match(handSectionMatch[0], /CheckByHand11/);
  assert.doesNotMatch(handSectionMatch[0], /<input\b/i, 'AC6: check-by-hand group has no input controls');

  const laneChk = modal.querySelector('[data-audit-lane="nit-alpha"]');
  const markChk = modal.querySelector('[data-audit-mark="promotedPitfalls:latency:idle_handoff"]');
  assert.ok(laneChk, 'AC7: named work lane checkbox rendered');
  assert.ok(markChk, 'AC7: Scorecard mark checkbox rendered');
  assert.equal(laneChk.checked, false, 'AC7: work lane unchecked by default');
  assert.equal(markChk.checked, false, 'AC7: Scorecard mark unchecked by default');

  // AC2: Dynamic count on confirm button: 2 auto history rows + 1 dismissed banner = 3 items initially.
  let confirmBtn = modal.querySelector('[data-audit-confirm]');
  assert.ok(confirmBtn, 'AC2: single confirm button present');
  assert.equal(confirmBtn.disabled, false);
  assert.match(confirmBtn.textContent, /^Remove 3 items \(backup first\)$/);

  // Toggle optional mark & lane -> count updates dynamically to 4 then 5.
  await markChk.toggle(true);
  confirmBtn = modal.querySelector('[data-audit-confirm]');
  assert.match(confirmBtn.textContent, /^Remove 4 items \(backup first\)$/);

  await laneChk.toggle(true);
  confirmBtn = modal.querySelector('[data-audit-confirm]');
  assert.match(confirmBtn.textContent, /^Remove 5 items \(backup first\)$/);

  // Uncheck lane -> back to 4 (so nit-alpha stays untouched!).
  await laneChk.toggle(false);
  confirmBtn = modal.querySelector('[data-audit-confirm]');
  assert.match(confirmBtn.textContent, /^Remove 4 items \(backup first\)$/);

  // Single click confirmation (no typing step).
  const ledgerShaBefore = sha256File(ledgerPath);
  const opShaBefore = sha256File(opPath);
  await confirmBtn.click();

  // AC3: Timestamped .bak files created beside originals with clock timestamp, hash-verified, shown in modal, never deleted.
  const baks = fs.readdirSync(rt).filter((n) => n.endsWith('.bak')).sort();
  assert.equal(baks.length, 2, 'AC3: one .bak per modified file');
  const ledgerBak = path.join(rt, baks.find((n) => n.startsWith('board_ledger.jsonl.')));
  const opBak = path.join(rt, baks.find((n) => n.startsWith('operator_state.json.')));
  assert.match(path.basename(ledgerBak), /2026-11-28T02-00-00Z/, 'AC3: ledger backup includes timestamp');
  assert.match(path.basename(opBak), /2026-11-28T02-00-00Z/, 'AC3: operator_state backup includes timestamp');
  assert.equal(sha256File(ledgerBak), ledgerShaBefore);
  assert.equal(sha256File(opBak), opShaBefore);
  assert.ok(modal.innerHTML.includes(ledgerBak), 'AC3: modal displays ledger backup path');
  assert.ok(modal.innerHTML.includes(opBak), 'AC3: modal displays operator_state backup path');

  // Verify CheckByHand11 and nit-alpha were kept while Foreign101, Unbacked102, banner, and picked mark were removed.
  const ledgerAfter = fs.readFileSync(ledgerPath, 'utf-8');
  assert.match(ledgerAfter, /CheckByHand11/);
  assert.match(ledgerAfter, /nit-alpha/);
  assert.doesNotMatch(ledgerAfter, /Foreign101/);
  assert.doesNotMatch(ledgerAfter, /Unbacked102/);
  const opAfter = JSON.parse(fs.readFileSync(opPath, 'utf-8'));
  assert.deepEqual(opAfter.dismissedEscalations, {});
  assert.deepEqual(opAfter.promotedPitfalls, {});
  assert.equal(fs.existsSync(ledgerBak), true);
  assert.equal(fs.existsSync(opBak), true);

  // AC1 (full cleanup): Project with only auto-removable items clears the .data-notice and button on refresh.
  const fullProj = makeProject('full-clear', 'acme-org/full-clear');
  const fullRt = path.join(fullProj, '.agents', 'coordinator', 'runtime');
  fs.writeFileSync(
    path.join(fullRt, 'board_ledger.jsonl'),
    [
      JSON.stringify({ ledgerFormat: 2, rows: 1, legacyImportedSlugs: [] }),
      JSON.stringify({ key: 'acme-org/orders-api#303', repoSlug: 'acme-org/orders-api', issue: 303, title: 'Foreign303' }),
    ].join('\n') + '\n'
  );
  const fullSrv = await startTestBoardServer({
    boundRepoRoot: fullProj,
    auditOpts: { processProbe: cleanProcesses, now: fixedClock() },
  });
  t.after(() => fullSrv.close());
  const fullHarness = mountAuditUiHarness({
    baseUrl: fullSrv.baseUrl,
    token: fullSrv.token,
    workspaceUri: `file://${fullProj}`,
  });
  await fullHarness.pollAndRender();
  assert.equal(fullHarness.boxes['data-notices-banner'].classList.contains('hidden'), false);
  await fullHarness.boxes['data-notices-banner'].querySelector('[data-open-audit-cleanup]').click();
  await fullHarness.boxes['audit-cleanup-modal'].querySelector('[data-audit-confirm]').click();
  assert.equal(
    fullHarness.boxes['data-notices-banner'].classList.contains('hidden'),
    true,
    'AC1: audit notice disappears after full cleanup refresh'
  );
  assert.equal(
    fullHarness.boxes['data-notices-banner'].querySelector('[data-open-audit-cleanup]'),
    null,
    'AC1: inline cleanup button gone after full cleanup'
  );
});

test('AC2 & AC7: confirm button disabled when N === 0 and optional items untouched unless picked by name', async (t) => {
  const billing = makeProject('opt-only', 'acme-org/opt-only');
  const rt = path.join(billing, '.agents', 'coordinator', 'runtime');
  const ledgerPath = path.join(rt, 'board_ledger.jsonl');
  fs.writeFileSync(
    ledgerPath,
    [
      JSON.stringify({ ledgerFormat: 2, rows: 2, legacyImportedSlugs: [] }),
      JSON.stringify({
        key: 'acme-org/opt-only#9111111',
        repoSlug: 'acme-org/opt-only',
        issue: 9111111,
        title: 'Workstream nit-one',
        workerMaxSteps: { 'dev-nit-one': 3 },
      }),
      JSON.stringify({
        key: 'acme-org/opt-only#9222222',
        repoSlug: 'acme-org/opt-only',
        issue: 9222222,
        title: 'Workstream nit-two',
        workerMaxSteps: { 'dev-nit-two': 5 },
      }),
    ].join('\n') + '\n'
  );
  const opPath = path.join(rt, 'operator_state.json');
  fs.writeFileSync(
    opPath,
    JSON.stringify({
      pausedIssues: {},
      dismissedEscalations: {},
      promotedPitfalls: { 'mark-a': true, 'mark-b': true },
      scorecardActions: {},
    })
  );
  fs.writeFileSync(OLD_SHARED_FILE, JSON.stringify({ promotedPitfalls: { 'mark-a': true, 'mark-b': true } }));
  t.after(() => fs.rmSync(OLD_SHARED_FILE, { force: true }));

  const srv = await startTestBoardServer({
    boundRepoRoot: billing,
    auditOpts: { processProbe: cleanProcesses, now: fixedClock() },
  });
  t.after(() => srv.close());

  const harness = mountAuditUiHarness({
    baseUrl: srv.baseUrl,
    token: srv.token,
    workspaceUri: `file://${billing}`,
  });

  await harness.pollAndRender();
  await harness.boxes['data-notices-banner'].querySelector('[data-open-audit-cleanup]').click();
  const modal = harness.boxes['audit-cleanup-modal'];

  // N === 0 -> disabled button ("Remove 0 items (backup first)").
  let btn = modal.querySelector('[data-audit-confirm]');
  assert.match(btn.textContent, /^Remove 0 items \(backup first\)$/);
  assert.equal(btn.disabled, true, 'AC2: disabled when N === 0');

  // Pick only nit-two and mark-a -> count updates to 2 and removes ONLY those two.
  await modal.querySelector('[data-audit-lane="nit-two"]').toggle(true);
  btn = modal.querySelector('[data-audit-confirm]');
  assert.match(btn.textContent, /^Remove 1 items? \(backup first\)$/);
  assert.equal(btn.disabled, false);
  await modal.querySelector('[data-audit-mark="promotedPitfalls:mark-a"]').toggle(true);
  btn = modal.querySelector('[data-audit-confirm]');
  assert.match(btn.textContent, /^Remove 2 items \(backup first\)$/);

  await btn.click();
  const ledgerAfter = fs.readFileSync(ledgerPath, 'utf-8');
  assert.match(ledgerAfter, /nit-one/);
  assert.doesNotMatch(ledgerAfter, /nit-two/);
  const opAfter = JSON.parse(fs.readFileSync(opPath, 'utf-8'));
  assert.deepEqual(Object.keys(opAfter.promotedPitfalls), ['mark-b']);
});

test('AC5: confirmation refused with 409, exact error in modal, and zero changes when audit changed after list was shown', async (t) => {
  const billing = makeProject('stale-fp', 'acme-org/stale-fp');
  const rt = path.join(billing, '.agents', 'coordinator', 'runtime');
  const ledgerPath = path.join(rt, 'board_ledger.jsonl');
  fs.writeFileSync(
    ledgerPath,
    [
      JSON.stringify({ ledgerFormat: 2, rows: 1, legacyImportedSlugs: [] }),
      JSON.stringify({ key: 'acme-org/orders-api#101', repoSlug: 'acme-org/orders-api', issue: 101, title: 'Foreign' }),
    ].join('\n') + '\n'
  );

  const srv = await startTestBoardServer({
    boundRepoRoot: billing,
    auditOpts: { processProbe: cleanProcesses, now: fixedClock() },
  });
  t.after(() => srv.close());

  const harness = mountAuditUiHarness({
    baseUrl: srv.baseUrl,
    token: srv.token,
    workspaceUri: `file://${billing}`,
  });

  await harness.pollAndRender();
  await harness.boxes['data-notices-banner'].querySelector('[data-open-audit-cleanup]').click();

  // Mutate evidence on disk before confirming.
  fs.writeFileSync(
    path.join(rt, 'transitions.jsonl'),
    `${JSON.stringify({ seq: 1, ts: '2026-11-01T10:00:00Z', issue: 101, event: 'PLAN_APPROVED' })}\n`
  );
  const snapBefore = snapshotTree(billing);

  const modal = harness.boxes['audit-cleanup-modal'];
  await modal.querySelector('[data-audit-confirm]').click();

  const removeCall = harness.apiCalls.find((c) => c.path === '/api/audit-project-data/remove');
  assert.ok(removeCall, 'AC5: POST remove request sent');
  assert.equal(removeCall.status, 409, 'AC5: stale fingerprint refused with 409');
  assert.equal(removeCall.body?.ok, false);
  const errMsg = removeCall.body?.error || removeCall.body?.errors?.[0]?.message || '';
  assert.match(errMsg, /audit report changed|changed since/i);
  assert.ok(modal.innerHTML.includes(errMsg), 'AC5: modal shows exact refusal message');
  assert.ok(modal.querySelector('[data-audit-refresh]'), 'AC5: modal offers Refresh audit button');
  assert.deepEqual(snapshotTree(billing), snapBefore, 'AC5: zero changes and zero backups on refusal');
});

test('AC8: live swarm on project disables confirmation in modal and refuses POST with try-again message', async (t) => {
  const billing = makeProject('live-swarm', 'acme-org/live-swarm');
  const rt = path.join(billing, '.agents', 'coordinator', 'runtime');
  fs.writeFileSync(
    path.join(rt, 'board_ledger.jsonl'),
    [
      JSON.stringify({ ledgerFormat: 2, rows: 1, legacyImportedSlugs: [] }),
      JSON.stringify({ key: 'acme-org/live-swarm#77', repoSlug: 'acme-org/live-swarm', issue: 77, title: 'Unbacked' }),
    ].join('\n') + '\n'
  );
  makeSwarm(SWARM_BILLING, billing, {
    members: {
      coordinator: { conversation_id: SWARM_BILLING, role: 'coordinator', killed: false },
      'dev-77': { conversation_id: '22222222-2222-4222-8222-222222222222', role: 'dev', killed: false, wake_mode: 'working' },
    },
  });

  const srv = await startTestBoardServer({
    boundRepoRoot: billing,
    auditOpts: { processProbe: cleanProcesses, now: fixedClock() },
  });
  t.after(() => srv.close());

  const harness = mountAuditUiHarness({
    baseUrl: srv.baseUrl,
    token: srv.token,
    workspaceUri: `file://${billing}`,
  });

  await harness.pollAndRender();
  await harness.boxes['data-notices-banner'].querySelector('[data-open-audit-cleanup]').click();
  const modal = harness.boxes['audit-cleanup-modal'];
  assert.match(modal.innerHTML, /try again after the swarm has ended/i);
  assert.equal(modal.querySelector('[data-audit-confirm]').disabled, true, 'AC8: confirm disabled while live swarm active');

  // Direct POST must also refuse with 409 and change nothing.
  const auditRes = await fetch(`${srv.baseUrl}/api/audit-project-data?workspaceUri=${encodeURIComponent(`file://${billing}`)}`);
  const auditData = await auditRes.json();
  assert.equal(auditData.liveSwarmActive, true);
  const snapBefore = snapshotTree(billing);
  const postRes = await fetch(`${srv.baseUrl}/api/audit-project-data/remove`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': srv.token },
    body: JSON.stringify({
      workspaceUri: `file://${billing}`,
      reportFingerprint: auditData.reportFingerprint,
    }),
  });
  assert.equal(postRes.status, 409);
  const postBody = await postRes.json();
  assert.equal(postBody.ok, false);
  assert.match(postBody.error || postBody.errors?.[0]?.message || '', /try again after the swarm has ended/i);
  assert.deepEqual(snapshotTree(billing), snapBefore);
});

test('AC9: strict project-scope, multi-project single-board access for open tab, and HTTP method/token guards', async (t) => {
  const projectA = makeProject('scope-a', 'acme-org/scope-a');
  const projectB = makeProject('scope-b', 'acme-org/scope-b');
  for (const [proj, slug] of [
    [projectA, 'acme-org/scope-a'],
    [projectB, 'acme-org/scope-b'],
  ]) {
    fs.writeFileSync(
      path.join(proj, '.agents', 'coordinator', 'runtime', 'board_ledger.jsonl'),
      [
        JSON.stringify({ ledgerFormat: 2, rows: 1, legacyImportedSlugs: [] }),
        JSON.stringify({ key: `${slug}#88`, repoSlug: slug, issue: 88, title: 'Unbacked' }),
      ].join('\n') + '\n'
    );
  }
  makeSwarm(SWARM_ORDERS, projectA);
  makeSwarm(SWARM_SCOPE_B, projectB);

  // 1. Server bound to projectA rejects projectB, explicit path overrides, multi-project, and foreign swarmId.
  const boundSrv = await startTestBoardServer({
    boundRepoRoot: projectA,
    auditOpts: { processProbe: cleanProcesses, now: fixedClock() },
  });
  t.after(() => boundSrv.close());

  const auditA = await (await fetch(`${boundSrv.baseUrl}/api/audit-project-data?workspaceUri=${encodeURIComponent(`file://${projectA}`)}`)).json();
  const auditBDirect = board.auditProjectData(projectB);
  const snapB = snapshotTree(projectB);

  // Method & token checks
  const getOnPost = await fetch(`${boundSrv.baseUrl}/api/audit-project-data/remove`);
  assert.equal(getOnPost.status, 405);
  const postOnGet = await fetch(`${boundSrv.baseUrl}/api/audit-project-data`, {
    method: 'POST',
    headers: { 'X-Sidecar-Token': boundSrv.token },
  });
  assert.equal(postOnGet.status, 405);
  const noTok = await fetch(`${boundSrv.baseUrl}/api/audit-project-data/remove`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workspaceUri: `file://${projectA}`, reportFingerprint: auditA.reportFingerprint }),
  });
  assert.equal(noTok.status, 401);

  // Cross-project GET attempts rejected
  for (const qs of [
    `workspaceUri=${encodeURIComponent(`file://${projectB}`)}`,
    `workspaceUri=${encodeURIComponent(`file://${projectA}`)}&swarmId=${SWARM_SCOPE_B}`,
    `workspaceUri=${encodeURIComponent(`file://${projectA}`)}&repoDir=${encodeURIComponent(projectB)}`,
    `workspaceUri=${encodeURIComponent(`file://${projectA}`)}&repoRoot=${encodeURIComponent(projectB)}`,
    `workspaceUris=${encodeURIComponent(JSON.stringify([`file://${projectA}`, `file://${projectB}`]))}`,
  ]) {
    const r = await fetch(`${boundSrv.baseUrl}/api/audit-project-data?${qs}`);
    assert.equal(r.status, 403, `GET should reject ${qs}`);
    const j = await r.json();
    assert.equal(j.ok, false);
    assert.equal(j.historyRows?.length || 0, 0);
  }

  // Cross-project POST attempts rejected without touching projectB
  for (const body of [
    { workspaceUri: `file://${projectB}`, reportFingerprint: auditBDirect.reportFingerprint },
    { workspaceUri: `file://${projectA}`, swarmId: SWARM_SCOPE_B, reportFingerprint: auditA.reportFingerprint },
    { workspaceUri: `file://${projectA}`, repoDir: projectB, reportFingerprint: auditBDirect.reportFingerprint },
    { workspaceUri: `file://${projectA}`, ledgerPath: path.join(projectB, '.agents', 'coordinator', 'runtime', 'board_ledger.jsonl'), reportFingerprint: auditA.reportFingerprint },
    { workspaceUris: [`file://${projectA}`, `file://${projectB}`], reportFingerprint: auditA.reportFingerprint },
  ]) {
    const r = await fetch(`${boundSrv.baseUrl}/api/audit-project-data/remove`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': boundSrv.token },
      body: JSON.stringify(body),
    });
    assert.equal(r.status, 403, `POST should reject ${JSON.stringify(body)}`);
  }
  assert.deepEqual(snapshotTree(projectB), snapB);

  // 2. Unbound single board process serving multiple projects:
  //    - allows open tab on projectB via workspaceUri,
  //    - rejects explicit path overrides, multi-project [A, B], foreign swarmId (SWARM_ORDERS on projectB),
  //      and conversation/workspace mismatch via convLookup.
  const convLookup = new Map([
    [
      CONV_SCOPE_A,
      {
        known: true,
        folderRoot: projectA,
        slug: 'acme-org/scope-a',
        multiProject: false,
        outsideProject: false,
      },
    ],
  ]);
  const unboundSrv = await startTestBoardServer({
    stateOpts: { convLookup, noRefresh: true },
    auditOpts: { processProbe: cleanProcesses, now: fixedClock() },
  });
  t.after(() => unboundSrv.close());

  const bGet = await fetch(`${unboundSrv.baseUrl}/api/audit-project-data?workspaceUri=${encodeURIComponent(`file://${projectB}`)}`);
  assert.equal(bGet.status, 200);
  const bAudit = await bGet.json();
  assert.equal(bAudit.ok, true);
  assert.equal(bAudit.historyRows.length, 1);

  for (const qs of [
    `workspaceUris=${encodeURIComponent(JSON.stringify([`file://${projectA}`, `file://${projectB}`]))}`,
    `workspaceUri=${encodeURIComponent(`file://${projectB}`)}&swarmId=${SWARM_ORDERS}`,
    `workspaceUri=${encodeURIComponent(`file://${projectB}`)}&conversationId=${CONV_SCOPE_A}`,
  ]) {
    const r = await fetch(`${unboundSrv.baseUrl}/api/audit-project-data?${qs}`);
    assert.equal(r.status, 403, `Unbound GET must reject ${qs}`);
  }

  for (const body of [
    { workspaceUri: `file://${projectB}`, repoRoot: projectA, reportFingerprint: bAudit.reportFingerprint },
    { workspaceUris: [`file://${projectA}`, `file://${projectB}`], reportFingerprint: bAudit.reportFingerprint },
    { workspaceUri: `file://${projectB}`, swarmId: SWARM_ORDERS, reportFingerprint: bAudit.reportFingerprint },
    { workspaceUri: `file://${projectB}`, conversationId: CONV_SCOPE_A, reportFingerprint: bAudit.reportFingerprint },
  ]) {
    const r = await fetch(`${unboundSrv.baseUrl}/api/audit-project-data/remove`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': unboundSrv.token },
      body: JSON.stringify(body),
    });
    assert.equal(r.status, 403, `Unbound POST must reject ${JSON.stringify(body)}`);
  }
  assert.deepEqual(snapshotTree(projectB), snapB);

  const bRm = await fetch(`${unboundSrv.baseUrl}/api/audit-project-data/remove`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': unboundSrv.token },
    body: JSON.stringify({
      workspaceUri: `file://${projectB}`,
      reportFingerprint: bAudit.reportFingerprint,
    }),
  });
  assert.equal(bRm.status, 200);
  assert.equal(board.auditProjectData(projectB).hasFindings, false);
});

test('AC10: byte-for-byte preservation of kept lines, malformed UTF-8, indentation, trailing newline, and daemonTokensBySlug', async (t) => {
  const billing = makeProject('byte-exact', 'acme-org/byte-exact');
  const rt = path.join(billing, '.agents', 'coordinator', 'runtime');
  fs.writeFileSync(
    path.join(rt, 'transitions.jsonl'),
    `${JSON.stringify({ seq: 1, ts: '2026-11-01T10:00:00Z', issue: 11, event: 'PLAN_APPROVED' })}\n`
  );
  const daemonTokens = {
    coordinator: {
      coord1: {
        name: 'coordinator',
        conversationId: 'coord1',
        input_tokens: 1200,
        output_tokens: 300,
        cache_read_tokens: 500,
      },
    },
    prMgr: {},
  };
  const daemonTokensBySlug = { 'acme-org/byte-exact': daemonTokens };
  const headerBuf = Buffer.from(
    `${JSON.stringify({ ledgerFormat: 2, rows: 3, legacyImportedSlugs: [], daemonTokensBySlug })}\n`
  );
  const keepBuf = Buffer.from('{"zKeep":"yes","issue":11,"repoSlug":"acme-org/byte-exact","key":"acme-org/byte-exact#11"}\n');
  const badBufNoNl = Buffer.concat([Buffer.from('{bad-'), Buffer.from([0xff, 0xfe])]);
  const badBuf = Buffer.concat([badBufNoNl, Buffer.from('\n')]);
  const dropBuf = Buffer.from('{"key":"acme-org/orders-api#101","repoSlug":"acme-org/orders-api","issue":101}'); // no trailing newline
  const ledgerPath = path.join(rt, 'board_ledger.jsonl');
  fs.writeFileSync(ledgerPath, Buffer.concat([headerBuf, keepBuf, badBuf, dropBuf]));

  const opPath = path.join(rt, 'operator_state.json');
  const origOp = [
    '{',
    '    "customTop": { "b": 2, "a": 1 },',
    '    "dismissedEscalations": {',
    `        "${SWARM_GONE}:board:9": true`,
    '    }',
    '}',
  ].join('\n'); // no trailing newline
  fs.writeFileSync(opPath, origOp);

  const srv = await startTestBoardServer({
    boundRepoRoot: billing,
    auditOpts: { processProbe: cleanProcesses, now: fixedClock() },
  });
  t.after(() => srv.close());

  const audit = await (await fetch(`${srv.baseUrl}/api/audit-project-data?workspaceUri=${encodeURIComponent(`file://${billing}`)}`)).json();
  const rmRes = await fetch(`${srv.baseUrl}/api/audit-project-data/remove`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': srv.token },
    body: JSON.stringify({ workspaceUri: `file://${billing}`, reportFingerprint: audit.reportFingerprint }),
  });
  assert.equal(rmRes.status, 200);

  const expectedHeader = Buffer.from(
    `${JSON.stringify({ ledgerFormat: 2, rows: 1, legacyImportedSlugs: [], daemonTokensBySlug })}\n`
  );
  // Kept file preserves the original absence of a trailing newline when the last line is removed.
  assert.equal(Buffer.compare(fs.readFileSync(ledgerPath), Buffer.concat([expectedHeader, keepBuf, badBufNoNl])), 0);
  assert.equal(
    fs.readFileSync(opPath, 'utf-8'),
    '{\n    "customTop": { "b": 2, "a": 1 },\n    "dismissedEscalations": {}\n}'
  );
  assert.deepEqual(board.getLedgerStore(billing).getDaemonTokens({ repoSlug: 'acme-org/byte-exact' }), daemonTokens);
});

test('AC4 & AC12: store synchronization and concurrency between board save and removal (no lost save, no resurrected row)', async (t) => {
  // Part 1 (AC4): After board removal, subsequent LedgerStore.recordSnapshot + saveOperatorState
  // never bring back removed rows or banners, and an in-memory-only volatile row (written: false)
  // saved right before removal is flushed/preserved.
  const proj1 = makeProject('sync-proj', 'acme-org/sync-proj');
  const rt1 = path.join(proj1, '.agents', 'coordinator', 'runtime');
  fs.writeFileSync(
    path.join(rt1, 'transitions.jsonl'),
    `${JSON.stringify({ seq: 1, ts: '2026-11-01T10:00:00Z', issue: 11, event: 'PLAN_APPROVED' })}\n` +
      `${JSON.stringify({ seq: 2, ts: '2026-11-01T10:01:00Z', issue: 12, event: 'PLAN_APPROVED' })}\n`
  );
  const ledger1 = path.join(rt1, 'board_ledger.jsonl');
  fs.writeFileSync(
    ledger1,
    [
      JSON.stringify({ ledgerFormat: 2, rows: 2, legacyImportedSlugs: [] }),
      JSON.stringify({
        key: 'acme-org/sync-proj#11',
        repoSlug: 'acme-org/sync-proj',
        issue: 11,
        title: 'Evidenced #11',
        gate: 3,
        steps: 5,
        seenOnBoard: true,
        updatedAtMs: 1000,
        changedAtMs: 1000,
      }),
      JSON.stringify({
        key: 'acme-org/orders-api#101',
        repoSlug: 'acme-org/orders-api',
        issue: 101,
        title: 'Foreign #101',
        gate: 2,
        seenOnBoard: true,
        updatedAtMs: 1000,
        changedAtMs: 1000,
      }),
    ].join('\n') + '\n'
  );
  const op1 = path.join(rt1, 'operator_state.json');
  fs.writeFileSync(
    op1,
    JSON.stringify({ pausedIssues: { '11': true }, dismissedEscalations: { [`${SWARM_GONE}:board:9`]: true } }, null, 2) + '\n'
  );

  // Warm in-memory LedgerStore and operatorState cache BEFORE removal (so memory holds #101 and gone banner!).
  const store1 = board.getLedgerStore(proj1);
  assert.equal(store1.byKey.has('acme-org/orders-api#101'), true);
  assert.equal(board.loadOperatorState(proj1).dismissedEscalations[`${SWARM_GONE}:board:9`], true);

  const t0 = Date.now();
  // First save settles the signature on disk and sets _lastFlushAtMs = t0.
  store1.recordSnapshot({
    repoSlug: 'acme-org/sync-proj',
    nowMs: t0,
    tickets: [{ issue: 11, title: 'Evidenced #11', gate: 3, workers: [{ name: 'dev-11', kind: 'dev', steps: 42 }] }],
  });
  // Second save is volatile-only (written: false, within 60s window): sits in memory only ahead of removal.
  const volRes = store1.recordSnapshot({
    repoSlug: 'acme-org/sync-proj',
    nowMs: t0 + 1000,
    tickets: [{ issue: 11, title: 'Evidenced #11', gate: 3, workers: [{ name: 'dev-11', kind: 'dev', steps: 43 }] }],
  });
  assert.equal(volRes.written, false, 'AC4: volatile step update stays in memory ahead of audit/removal');
  assert.doesNotMatch(fs.readFileSync(ledger1, 'utf-8'), /"steps":43/, 'AC4: steps=43 not yet on disk before board audit/remove');

  const srv1 = await startTestBoardServer({
    boundRepoRoot: proj1,
    auditOpts: { processProbe: cleanProcesses, now: fixedClock() },
  });
  t.after(() => srv1.close());

  const audit1 = await (await fetch(`${srv1.baseUrl}/api/audit-project-data?workspaceUri=${encodeURIComponent(`file://${proj1}`)}`)).json();
  const rm1 = await fetch(`${srv1.baseUrl}/api/audit-project-data/remove`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': srv1.token },
    body: JSON.stringify({ workspaceUri: `file://${proj1}`, reportFingerprint: audit1.reportFingerprint }),
  });
  assert.equal(rm1.status, 200);

  // In-memory store and disk must agree: #101 gone, volatile #11 update (steps: 43) preserved on both.
  assert.equal(store1.byKey.has('acme-org/orders-api#101'), false, 'AC4: in-memory LedgerStore dropped removed row');
  assert.equal(store1.byKey.get('acme-org/sync-proj#11')?.steps, 43, 'AC4: volatile row saved ahead of removal preserved in memory');
  assert.match(fs.readFileSync(ledger1, 'utf-8'), /"steps":43/, 'AC4: volatile row saved ahead of removal preserved on disk');

  // Later board save of #12 must NOT resurrect #101 or the removed banner.
  store1.recordSnapshot({
    repoSlug: 'acme-org/sync-proj',
    nowMs: t0 + 2000,
    tickets: [{ issue: 12, title: 'New #12', gate: 2, workers: [{ name: 'dev-12', kind: 'dev', steps: 7 }] }],
  });
  const opStateLater = board.loadOperatorState(proj1);
  opStateLater.pausedIssues['12'] = true;
  board.saveOperatorState(proj1, opStateLater);

  const diskLedger1 = fs.readFileSync(ledger1, 'utf-8');
  assert.doesNotMatch(diskLedger1, /orders-api#101/, 'AC4: later save did not resurrect removed row');
  assert.match(diskLedger1, /sync-proj#11/);
  assert.match(diskLedger1, /sync-proj#12/);
  const diskOp1 = JSON.parse(fs.readFileSync(op1, 'utf-8'));
  assert.equal(diskOp1.dismissedEscalations[`${SWARM_GONE}:board:9`], undefined, 'AC4: removed banner stayed gone');
  assert.equal(diskOp1.pausedIssues['12'], true);

  // Part 2 (AC12): Concurrency test running a board save (POST /api/action) and a removal
  // (POST /api/audit-project-data/remove) at the exact same moment via Promise.all, plus
  // a mid-flight synchronous save test hook verifying no saved row is lost and none returns.
  const proj2 = makeProject('conc-proj', 'acme-org/conc-proj');
  const rt2 = path.join(proj2, '.agents', 'coordinator', 'runtime');
  fs.writeFileSync(
    path.join(rt2, 'transitions.jsonl'),
    `${JSON.stringify({ seq: 1, ts: '2026-11-01T10:00:00Z', issue: 21, event: 'PLAN_APPROVED' })}\n`
  );
  fs.writeFileSync(
    path.join(rt2, 'board_ledger.jsonl'),
    [
      JSON.stringify({ ledgerFormat: 2, rows: 2, legacyImportedSlugs: [] }),
      JSON.stringify({ key: 'acme-org/conc-proj#21', repoSlug: 'acme-org/conc-proj', issue: 21, title: 'Keep #21', seenOnBoard: true }),
      JSON.stringify({ key: 'acme-org/orders-api#201', repoSlug: 'acme-org/orders-api', issue: 201, title: 'Foreign #201' }),
    ].join('\n') + '\n'
  );
  const op2 = path.join(rt2, 'operator_state.json');
  fs.writeFileSync(
    op2,
    JSON.stringify({ pausedIssues: {}, dismissedEscalations: { [`${SWARM_GONE}:board:9`]: true } }, null, 2) + '\n'
  );
  const concSwarmId = 'eeeeeeee-5555-4555-8555-555555555555';
  makeSwarm(concSwarmId, proj2, {
    members: { coordinator: { conversation_id: concSwarmId, role: 'coordinator', killed: true } },
  });

  // 2a: Concurrent Promise.all of operator-state save + audit removal
  const srv2 = await startTestBoardServer({
    boundRepoRoot: proj2,
    auditOpts: { processProbe: cleanProcesses, now: fixedClock() },
    stateOpts: { noRefresh: true },
  });
  t.after(() => srv2.close());

  const audit2 = await (await fetch(`${srv2.baseUrl}/api/audit-project-data?workspaceUri=${encodeURIComponent(`file://${proj2}`)}`)).json();
  const [saveResp, rmResp] = await Promise.all([
    fetch(`${srv2.baseUrl}/api/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': srv2.token },
      body: JSON.stringify({
        action: 'dismiss_escalation',
        key: `${concSwarmId}:board:1`,
        workspaceUri: `file://${proj2}`,
      }),
    }),
    fetch(`${srv2.baseUrl}/api/audit-project-data/remove`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': srv2.token },
      body: JSON.stringify({
        workspaceUri: `file://${proj2}`,
        reportFingerprint: audit2.reportFingerprint,
      }),
    }),
  ]);
  const saveJson = await saveResp.json();
  const rmJson = await rmResp.json();
  assert.equal(saveJson.ok, true, 'AC12: concurrent save succeeded');

  if (rmJson.ok) {
    // Removal ran first -> save ran second: saved key must exist, removed items must not return.
    const finalOp = JSON.parse(fs.readFileSync(op2, 'utf-8'));
    assert.equal(finalOp.dismissedEscalations[`${concSwarmId}:board:1`], true);
    assert.equal(finalOp.dismissedEscalations[`${SWARM_GONE}:board:9`], undefined);
    assert.doesNotMatch(fs.readFileSync(path.join(rt2, 'board_ledger.jsonl'), 'utf-8'), /orders-api#201/);
  } else {
    // Save ran first -> removal saw changed file and refused cleanly (409) without losing the save; retry removes #201 and keeps save.
    assert.equal(rmResp.status, 409);
    const savedOp = JSON.parse(fs.readFileSync(op2, 'utf-8'));
    assert.equal(savedOp.dismissedEscalations[`${concSwarmId}:board:1`], true);
    const retryAudit = await (await fetch(`${srv2.baseUrl}/api/audit-project-data?workspaceUri=${encodeURIComponent(`file://${proj2}`)}`)).json();
    const retryRm = await fetch(`${srv2.baseUrl}/api/audit-project-data/remove`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': srv2.token },
      body: JSON.stringify({ workspaceUri: `file://${proj2}`, reportFingerprint: retryAudit.reportFingerprint }),
    });
    assert.equal(retryRm.status, 200);
    const finalOp = JSON.parse(fs.readFileSync(op2, 'utf-8'));
    assert.equal(finalOp.dismissedEscalations[`${concSwarmId}:board:1`], true);
    assert.equal(finalOp.dismissedEscalations[`${SWARM_GONE}:board:9`], undefined);
  }

  // 2b: Mid-flight synchronous LedgerStore save during removal write window refuses and preserves new row.
  const proj3 = makeProject('conc-hook', 'acme-org/conc-hook');
  const rt3 = path.join(proj3, '.agents', 'coordinator', 'runtime');
  fs.writeFileSync(
    path.join(rt3, 'transitions.jsonl'),
    `${JSON.stringify({ seq: 1, ts: '2026-11-01T10:00:00Z', issue: 31, event: 'PLAN_APPROVED' })}\n` +
      `${JSON.stringify({ seq: 2, ts: '2026-11-01T10:01:00Z', issue: 32, event: 'PLAN_APPROVED' })}\n`
  );
  fs.writeFileSync(
    path.join(rt3, 'board_ledger.jsonl'),
    [
      JSON.stringify({ ledgerFormat: 2, rows: 2, legacyImportedSlugs: [] }),
      JSON.stringify({ key: 'acme-org/conc-hook#31', repoSlug: 'acme-org/conc-hook', issue: 31, title: 'Keep #31', seenOnBoard: true }),
      JSON.stringify({ key: 'acme-org/orders-api#301', repoSlug: 'acme-org/orders-api', issue: 301, title: 'Foreign #301' }),
    ].join('\n') + '\n'
  );
  let injectedSave = false;
  const srv3 = await startTestBoardServer({
    boundRepoRoot: proj3,
    auditOpts: {
      processProbe: cleanProcesses,
      now: fixedClock(),
      ioHooks: {
        beforeRename() {
          if (injectedSave) return;
          injectedSave = true;
          board.getLedgerStore(proj3).recordSnapshot({
            repoSlug: 'acme-org/conc-hook',
            nowMs: Date.now(),
            tickets: [{ issue: 32, title: 'Midflight #32', gate: 2, workers: [{ name: 'dev-32', kind: 'dev', steps: 3 }] }],
          });
        },
      },
    },
  });
  t.after(() => srv3.close());

  const audit3 = await (await fetch(`${srv3.baseUrl}/api/audit-project-data?workspaceUri=${encodeURIComponent(`file://${proj3}`)}`)).json();
  const midRm = await fetch(`${srv3.baseUrl}/api/audit-project-data/remove`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': srv3.token },
    body: JSON.stringify({ workspaceUri: `file://${proj3}`, reportFingerprint: audit3.reportFingerprint }),
  });
  assert.equal(midRm.status, 409, 'AC12: mid-flight LedgerStore save aborts rename');
  assert.match(fs.readFileSync(path.join(rt3, 'board_ledger.jsonl'), 'utf-8'), /conc-hook#32/, 'AC12: mid-flight saved row preserved');
});

test('Gate 4 B1: reloadFromDiskAfterRemoval preserves _canWrite=false on newer ledgerFormat and unreadable read failure', async (t) => {
  const proj = makeProject('newer-fmt', 'acme-org/newer-fmt');
  const rt = path.join(proj, '.agents', 'coordinator', 'runtime');
  const ledgerPath = path.join(rt, 'board_ledger.jsonl');
  fs.writeFileSync(
    path.join(rt, 'transitions.jsonl'),
    `${JSON.stringify({ seq: 1, ts: '2026-11-01T10:00:00Z', issue: 11, event: 'PLAN_APPROVED' })}\n`
  );
  fs.writeFileSync(
    ledgerPath,
    [
      JSON.stringify({ ledgerFormat: 99, rows: 2, legacyImportedSlugs: [], futureField: 'keep-me' }),
      JSON.stringify({ key: 'acme-org/newer-fmt#11', repoSlug: 'acme-org/newer-fmt', issue: 11, title: 'Keep #11', seenOnBoard: true }),
      JSON.stringify({ key: 'acme-org/orders-api#101', repoSlug: 'acme-org/orders-api', issue: 101, title: 'Foreign #101' }),
    ].join('\n') + '\n'
  );

  const store = board.getLedgerStore(proj);
  assert.equal(store._canWrite, false, 'pre-removal: format-99 ledger must start read-only');
  assert.ok(store.warnings.some((w) => w.kind === 'newer_format'), 'pre-removal: newer_format warning present');

  const srv = await startTestBoardServer({
    boundRepoRoot: proj,
    auditOpts: { processProbe: cleanProcesses, now: fixedClock() },
  });
  t.after(() => srv.close());

  const auditJson = await (await fetch(`${srv.baseUrl}/api/audit-project-data?workspaceUri=${encodeURIComponent(`file://${proj}`)}`)).json();
  assert.equal(auditJson.historyRows.length, 1);

  const rmResp = await fetch(`${srv.baseUrl}/api/audit-project-data/remove`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': srv.token },
    body: JSON.stringify({ workspaceUri: `file://${proj}`, reportFingerprint: auditJson.reportFingerprint }),
  });
  assert.equal(rmResp.status, 200, 'removal succeeds on format-99 ledger while preserving header');

  const afterBytes = fs.readFileSync(ledgerPath);
  const afterText = afterBytes.toString('utf-8');
  const afterHeader = JSON.parse(afterText.trim().split('\n')[0]);
  assert.equal(afterHeader.ledgerFormat, 99, 'header ledgerFormat remains 99');
  assert.equal(afterHeader.rows, 1, 'header rows updated to 1');
  assert.equal(afterHeader.futureField, 'keep-me', 'unknown header field preserved');
  assert.doesNotMatch(afterText, /orders-api#101/, 'foreign row removed');
  assert.equal(store._canWrite, false, 'post-removal: format-99 ledger must stay read-only');
  assert.ok(store.warnings.some((w) => w.kind === 'newer_format'), 'post-removal: newer_format warning retained');

  const saveRes = store.recordSnapshot({
    repoSlug: 'acme-org/newer-fmt',
    nowMs: Date.now(),
    tickets: [{ issue: 11, title: 'Keep #11', gate: 3, workers: [{ name: 'dev-11', kind: 'dev', steps: 4 }] }],
  });
  assert.equal(saveRes.written, false, 'later recordSnapshot refuses to write over format-99 ledger');
  assert.deepEqual(fs.readFileSync(ledgerPath), afterBytes, 'ledger bytes untouched after later save attempt');

  // Unreadable reload path must also drop _canWrite to false and record an unreadable warning.
  if (typeof process.getuid === 'function' && process.getuid() !== 0) {
    const projUnreadable = makeProject('unreadable-reload', 'acme-org/unreadable-reload');
    const rtUnreadable = path.join(projUnreadable, '.agents', 'coordinator', 'runtime');
    const unreadablePath = path.join(rtUnreadable, 'board_ledger.jsonl');
    fs.writeFileSync(
      unreadablePath,
      [
        JSON.stringify({ ledgerFormat: 2, rows: 1, legacyImportedSlugs: [] }),
        JSON.stringify({ key: 'acme-org/unreadable-reload#1', repoSlug: 'acme-org/unreadable-reload', issue: 1, title: 'Row 1' }),
      ].join('\n') + '\n'
    );
    const unreadableStore = board.getLedgerStore(projUnreadable);
    assert.equal(unreadableStore._canWrite, true);
    fs.chmodSync(unreadablePath, 0o000);
    try {
      const reloaded = unreadableStore.reloadFromDiskAfterRemoval();
      assert.equal(reloaded, false, 'unreadable reload returns false');
      assert.equal(unreadableStore._canWrite, false, 'unreadable reload sets _canWrite=false');
      assert.ok(unreadableStore.warnings.some((w) => w.kind === 'unreadable'), 'unreadable warning recorded');
      const blockedSave = unreadableStore.recordSnapshot({
        repoSlug: 'acme-org/unreadable-reload',
        nowMs: Date.now(),
        tickets: [{ issue: 2, title: 'Row 2', gate: 1, workers: [{ name: 'dev-2', kind: 'dev', steps: 1 }] }],
      });
      assert.equal(blockedSave.written, false, 'later save refused when reload failed');
    } finally {
      fs.chmodSync(unreadablePath, 0o644);
    }
  }
});

test('Ticket #143 AC1-AC3: stale/shadowed local board unblocks cleanup, while live swarm, active verify-gate PID, and active local workers block with specific reasons', async (t) => {
  const { checkProjectRuntimeLiveness } = await import(path.join(BOARD_DIR, 'lib', 'project_audit_remove.mjs'));
  // AC1: Archived native swarm + stale local board.jsonl (old messages, zero live workers) -> unblocked!
  const staleProj = makeProject('stale-local', 'acme-org/stale-local');
  const staleRt = path.join(staleProj, '.agents', 'coordinator', 'runtime');
  fs.writeFileSync(
    path.join(staleRt, 'board_ledger.jsonl'),
    [
      JSON.stringify({ ledgerFormat: 2, rows: 1, legacyImportedSlugs: [] }),
      JSON.stringify({ key: 'acme-org/stale-local#71', repoSlug: 'acme-org/stale-local', issue: 71, title: 'Old #71' }),
    ].join('\n') + '\n'
  );
  fs.writeFileSync(
    path.join(staleRt, 'board.jsonl'),
    `${JSON.stringify({ seq: 1, ts: '2026-10-01T10:00:00Z', agent: 'coordinator', text: 'Old wave message without retirement' })}\n`
  );
  fs.writeFileSync(
    path.join(staleRt, 'members.json'),
    JSON.stringify({
      title: 'Old Local Wave',
      members: {
        coordinator: { conversation_id: 'local', role: 'coordinator', killed: false },
        'dev-71': { conversation_id: '71717171-1111-4111-8111-111111111171', role: 'dev', killed: true },
      },
    })
  );
  const archivedNativeId = '99991111-1111-4111-8111-111111111111';
  const staleSwarmDir = path.join(TEST_HOME, '.gemini', 'host-app', 'brain', archivedNativeId);
  makeSwarm(archivedNativeId, staleProj, {
    title: 'Archived Native Wave',
    members: {
      coordinator: { conversation_id: archivedNativeId, role: 'coordinator', killed: false },
      'dev-1': { conversation_id: '11111111-1111-4111-8111-111111111119', role: 'dev', killed: true },
    },
  });
  t.after(() => fs.rmSync(staleSwarmDir, { recursive: true, force: true }));

  const staleLiveCheck = checkProjectRuntimeLiveness(staleProj, 'acme-org/stale-local');
  assert.equal(staleLiveCheck.ok, true, `AC1: expected ok:true for stale/shadowed local board, got ${JSON.stringify(staleLiveCheck)}`);

  const staleSrv = await startTestBoardServer({
    boundRepoRoot: staleProj,
    auditOpts: { processProbe: cleanProcesses, now: fixedClock() },
  });
  t.after(() => staleSrv.close());
  const staleHarness = mountAuditUiHarness({
    baseUrl: staleSrv.baseUrl,
    token: staleSrv.token,
    workspaceUri: `file://${staleProj}`,
  });
  await staleHarness.pollAndRender();
  await staleHarness.boxes['data-notices-banner'].querySelector('[data-open-audit-cleanup]').click();
  const staleModal = staleHarness.boxes['audit-cleanup-modal'];
  const staleConfirmBtn = staleModal.querySelector('[data-audit-confirm]');
  assert.equal(staleConfirmBtn.disabled, false, 'AC1: Remove button must be enabled when only stale/shadowed local board exists');
  await staleConfirmBtn.click();
  assert.match(staleModal.innerHTML, /Removed 1 item/, 'AC1: cleanup completes normally');

  // AC2a: Live native swarm blocks and surfaces swarm title/id in modal and POST 409.
  const liveProj = makeProject('live-reason', 'acme-org/live-reason');
  const liveRt = path.join(liveProj, '.agents', 'coordinator', 'runtime');
  fs.writeFileSync(
    path.join(liveRt, 'board_ledger.jsonl'),
    [
      JSON.stringify({ ledgerFormat: 2, rows: 1, legacyImportedSlugs: [] }),
      JSON.stringify({ key: 'acme-org/live-reason#72', repoSlug: 'acme-org/live-reason', issue: 72, title: 'Unbacked #72' }),
    ].join('\n') + '\n'
  );
  const liveNativeId = '99992222-2222-4222-8222-222222222222';
  const liveSwarmDir = path.join(TEST_HOME, '.gemini', 'host-app', 'brain', liveNativeId);
  makeSwarm(liveNativeId, liveProj, {
    title: 'Active Billing Wave',
    members: {
      coordinator: { conversation_id: liveNativeId, role: 'coordinator', killed: false },
      'dev-72': { conversation_id: '72727272-2222-4222-8222-222222222272', role: 'dev', killed: false, wake_mode: 'working' },
    },
  });
  t.after(() => fs.rmSync(liveSwarmDir, { recursive: true, force: true }));

  const liveSrv = await startTestBoardServer({
    boundRepoRoot: liveProj,
    auditOpts: { processProbe: cleanProcesses, now: fixedClock() },
  });
  t.after(() => liveSrv.close());
  const liveHarness = mountAuditUiHarness({
    baseUrl: liveSrv.baseUrl,
    token: liveSrv.token,
    workspaceUri: `file://${liveProj}`,
  });
  await liveHarness.pollAndRender();
  await liveHarness.boxes['data-notices-banner'].querySelector('[data-open-audit-cleanup]').click();
  const liveModal = liveHarness.boxes['audit-cleanup-modal'];
  assert.equal(liveModal.querySelector('[data-audit-confirm]').disabled, true);
  assert.match(liveModal.innerHTML, /Active Billing Wave|99992222-2222-4222-8222-222222222222/);
  const liveAuditJson = await (
    await fetch(`${liveSrv.baseUrl}/api/audit-project-data?workspaceUri=${encodeURIComponent(`file://${liveProj}`)}`)
  ).json();
  const livePostRes = await fetch(`${liveSrv.baseUrl}/api/audit-project-data/remove`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': liveSrv.token },
    body: JSON.stringify({
      workspaceUri: `file://${liveProj}`,
      reportFingerprint: liveAuditJson.reportFingerprint,
    }),
  });
  assert.equal(livePostRes.status, 409);
  const livePostBody = await livePostRes.json();
  assert.match(livePostBody.error || '', /Active Billing Wave|99992222-2222-4222-8222-222222222222/);

  // AC1/AC5 shadowed case: archived native swarm shadows even a local members.json with non-killed worker -> ok: true.
  const shadowedProj = makeProject('shadowed-proj', 'acme-org/shadowed-proj');
  const shadowedRt = path.join(shadowedProj, '.agents', 'coordinator', 'runtime');
  fs.writeFileSync(
    path.join(shadowedRt, 'members.json'),
    JSON.stringify({
      title: 'Shadowed Local',
      members: {
        coordinator: { conversation_id: 'local', role: 'coordinator', killed: false },
        'dev-75': { conversation_id: '75757575-5555-4555-8555-555555555575', role: 'dev', killed: false },
      },
    })
  );
  const shadowedArchId = '99995555-5555-4555-8555-555555555555';
  const shadowedSwarmDir = path.join(TEST_HOME, '.gemini', 'host-app', 'brain', shadowedArchId);
  makeSwarm(shadowedArchId, shadowedProj, {
    title: 'Archived Native Shadowing Wave',
    members: {
      coordinator: { conversation_id: shadowedArchId, role: 'coordinator', killed: false },
      'dev-1': { conversation_id: '11111111-1111-4111-8111-111111111175', role: 'dev', killed: true },
    },
  });
  t.after(() => fs.rmSync(shadowedSwarmDir, { recursive: true, force: true }));
  const shadowedCheck = checkProjectRuntimeLiveness(shadowedProj, 'acme-org/shadowed-proj');
  assert.equal(shadowedCheck.ok, true, `AC1/AC5: local board shadowed by archived native swarm must not block: ${JSON.stringify(shadowedCheck)}`);

  // AC2b: Active verify-gate PID in gate_queue.json blocks and surfaces PID in modal and POST 409.
  const gateProj = makeProject('active-gate', 'acme-org/active-gate');
  const gateRt = path.join(gateProj, '.agents', 'coordinator', 'runtime');
  fs.writeFileSync(
    path.join(gateRt, 'board_ledger.jsonl'),
    [
      JSON.stringify({ ledgerFormat: 2, rows: 1, legacyImportedSlugs: [] }),
      JSON.stringify({ key: 'acme-org/active-gate#73', repoSlug: 'acme-org/active-gate', issue: 73, title: 'Unbacked #73' }),
    ].join('\n') + '\n'
  );
  fs.writeFileSync(
    path.join(gateRt, 'gate_queue.json'),
    JSON.stringify({ entries: [{ issue: 73, state: 'running', pid: process.pid }] })
  );
  const gateSrv = await startTestBoardServer({
    boundRepoRoot: gateProj,
    auditOpts: { processProbe: cleanProcesses, now: fixedClock() },
  });
  t.after(() => gateSrv.close());
  const gateAudit = await (
    await fetch(`${gateSrv.baseUrl}/api/audit-project-data?workspaceUri=${encodeURIComponent(`file://${gateProj}`)}`)
  ).json();
  assert.equal(gateAudit.liveSwarmActive, true);
  assert.match(gateAudit.liveSwarmError, new RegExp(`verify-gate.*${process.pid}|${process.pid}.*verify-gate`, 'i'));

  // AC3: Non-shadowed local board with live non-coordinator workers blocks and names the local board.
  const localLiveProj = makeProject('widget-worker', 'acme-org/widget-worker');
  const localLiveBase = path.basename(localLiveProj);
  const localLiveRt = path.join(localLiveProj, '.agents', 'coordinator', 'runtime');
  fs.writeFileSync(
    path.join(localLiveRt, 'board_ledger.jsonl'),
    [
      JSON.stringify({ ledgerFormat: 2, rows: 1, legacyImportedSlugs: [] }),
      JSON.stringify({ key: 'acme-org/widget-worker#74', repoSlug: 'acme-org/widget-worker', issue: 74, title: 'Unbacked #74' }),
    ].join('\n') + '\n'
  );
  fs.writeFileSync(
    path.join(localLiveRt, 'members.json'),
    JSON.stringify({
      title: 'Local Active Wave',
      members: {
        coordinator: { conversation_id: 'local', role: 'coordinator', killed: false },
        'dev-74': { conversation_id: '74747474-4444-4444-8444-444444444474', role: 'dev', killed: false },
      },
    })
  );
  const localLiveCheck = checkProjectRuntimeLiveness(localLiveProj, 'acme-org/widget-worker');
  assert.equal(localLiveCheck.ok, false);
  assert.equal(localLiveCheck.kind, 'live_swarm');
  assert.match(localLiveCheck.error, /local board/i);
  assert.match(localLiveCheck.error, new RegExp(`local-${localLiveBase}`));

  const localLiveSrv = await startTestBoardServer({
    boundRepoRoot: localLiveProj,
    auditOpts: { processProbe: cleanProcesses, now: fixedClock() },
  });
  t.after(() => localLiveSrv.close());
  const localAudit = await (
    await fetch(`${localLiveSrv.baseUrl}/api/audit-project-data?workspaceUri=${encodeURIComponent(`file://${localLiveProj}`)}`)
  ).json();
  assert.equal(localAudit.liveSwarmActive, true);
  assert.match(localAudit.liveSwarmError, /local board/i);
  assert.match(localAudit.liveSwarmError, new RegExp(`local-${localLiveBase}`));
  const localPostRes = await fetch(`${localLiveSrv.baseUrl}/api/audit-project-data/remove`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': localLiveSrv.token },
    body: JSON.stringify({
      workspaceUri: `file://${localLiveProj}`,
      reportFingerprint: localAudit.reportFingerprint,
    }),
  });
  assert.equal(localPostRes.status, 409);
  const localPostBody = await localPostRes.json();
  assert.match(localPostBody.error || '', /local board/i);

  // AC3 recency: Non-shadowed local board with zero live workers but fresh recent message (no retirement post) still blocks.
  const recentLocalProj = makeProject('recent-board', 'acme-org/recent-board');
  const recentLocalBase = path.basename(recentLocalProj);
  const recentLocalRt = path.join(recentLocalProj, '.agents', 'coordinator', 'runtime');
  fs.writeFileSync(
    path.join(recentLocalRt, 'board.jsonl'),
    `${JSON.stringify({ seq: 1, ts: new Date().toISOString(), agent: 'coordinator', text: 'Fresh local wave' })}\n`
  );
  const recentLocalCheck = checkProjectRuntimeLiveness(recentLocalProj, 'acme-org/recent-board');
  assert.equal(recentLocalCheck.ok, false, 'Non-shadowed local board with recent message must still block cleanup');
  assert.equal(recentLocalCheck.kind, 'live_swarm');
  assert.match(recentLocalCheck.error, new RegExp(`local-${recentLocalBase}`));
});

test('Ticket #146 AC1 & AC2: audit Notice close button, findingsFingerprint/noticeId stability, persistence across restarts, and repo isolation', async (t) => {
  const { emptyOperatorState, syncOperatorStateCacheAfterRemoval } = await import(
    path.join(BOARD_DIR, 'lib', 'runtime.mjs')
  );
  const repoA = makeProject('dismiss-a', 'acme-org/dismiss-a');
  const repoB = makeProject('dismiss-b', 'acme-org/dismiss-b');
  const rtA = path.join(repoA, '.agents', 'coordinator', 'runtime');
  const rtB = path.join(repoB, '.agents', 'coordinator', 'runtime');

  for (const [rt, slug] of [
    [rtA, 'acme-org/dismiss-a'],
    [rtB, 'acme-org/dismiss-b'],
  ]) {
    fs.writeFileSync(
      path.join(rt, 'transitions.jsonl'),
      `${JSON.stringify({ seq: 1, ts: '2026-11-01T10:00:00Z', issue: 11, event: 'PLAN_APPROVED' })}\n`
    );
    fs.writeFileSync(
      path.join(rt, 'board_ledger.jsonl'),
      [
        JSON.stringify({ ledgerFormat: 2, rows: 2, legacyImportedSlugs: [] }),
        JSON.stringify({ key: `${slug}#11`, repoSlug: slug, issue: 11, title: 'Active #11', gate: 2, steps: 5 }),
        JSON.stringify({ key: 'acme-org/orders-api#101', repoSlug: 'acme-org/orders-api', issue: 101, title: 'Foreign #101' }),
      ].join('\n') + '\n'
    );
  }

  // emptyOperatorState() keys must stay untouched (no dismissedAuditFingerprint default key).
  assert.deepEqual(Object.keys(emptyOperatorState()).sort(), [
    'dismissedEscalations',
    'pausedIssues',
    'promotedPitfalls',
    'scorecardActions',
  ]);

  const srv = await startTestBoardServer({
    stateOpts: { noRefresh: true },
    auditOpts: { processProbe: cleanProcesses, now: fixedClock() },
  });
  t.after(() => srv.close());

  const harnessA = mountAuditUiHarness({
    baseUrl: srv.baseUrl,
    token: srv.token,
    workspaceUri: `file://${repoA}`,
  });
  await harnessA.pollAndRender();

  const auditA = harnessA.ui.lastData?.projectDataAudit;
  assert.equal(auditA?.hasFindings, true);
  assert.equal(auditA?.dismissed, false);
  assert.match(auditA?.findingsFingerprint || '', /^[0-9a-f]{64}$/);
  assert.match(auditA?.noticeId || '', /^[0-9a-f]{16}$/);

  const realA = fs.realpathSync(repoA);
  const rawAuditA = board.auditProjectData(repoA);
  const expectedFpA = createHash('sha256')
    .update(
      JSON.stringify({
        version: 1,
        repoRoot: realA,
        historyRows: rawAuditA.historyRows,
        nameDiffersWithEvidence: rawAuditA.nameDiffersWithEvidence,
        dismissedBanners: rawAuditA.dismissedBanners,
        scorecardMarks: rawAuditA.scorecardMarks,
        skippedLines: rawAuditA.skippedLines,
      })
    )
    .digest('hex');
  const expectedNoticeIdA = createHash('sha256')
    .update(`project_data_audit\u0000${realA}\u0000${expectedFpA}`)
    .digest('hex')
    .slice(0, 16);
  assert.equal(auditA.findingsFingerprint, expectedFpA);
  assert.equal(auditA.noticeId, expectedNoticeIdA);

  // Close button sits beside Review & clean up… inside [data-audit-notice].
  const boxA = harnessA.boxes['data-notices-banner'];
  assert.equal(boxA.classList.contains('hidden'), false);
  const reviewIdx = boxA.innerHTML.indexOf('data-open-audit-cleanup');
  const closeIdx = boxA.innerHTML.indexOf(`data-close-notice="${expectedNoticeIdA}"`);
  assert.ok(reviewIdx > 0 && closeIdx > reviewIdx, 'AC1: close button rendered beside Review & clean up…');
  const closeBtn = boxA.querySelector(`[data-close-notice="${expectedNoticeIdA}"]`);
  assert.ok(closeBtn, 'AC1: [data-close-notice] button present');

  // Click × -> hides immediately, posts /api/notice/close, persists dismissedAuditFingerprint.
  const clickPromise = closeBtn.click();
  assert.equal(boxA.classList.contains('hidden'), true, 'AC1: banner hides immediately on click');
  await clickPromise;
  const closeCall = harnessA.apiCalls.find((c) => c.path === '/api/notice/close');
  assert.ok(closeCall && closeCall.method === 'POST' && closeCall.status === 200 && closeCall.body?.ok === true, 'AC1: POST /api/notice/close succeeded');

  const opA = JSON.parse(fs.readFileSync(path.join(rtA, 'operator_state.json'), 'utf-8'));
  assert.equal(opA.dismissedAuditFingerprint, expectedFpA);

  // Refresh & simulated board restart in a fresh subprocess keep it hidden.
  await harnessA.pollAndRender();
  assert.equal(harnessA.ui.lastData.projectDataAudit.hasFindings, true);
  assert.equal(harnessA.ui.lastData.projectDataAudit.dismissed, true);
  assert.equal(boxA.classList.contains('hidden'), true);

  const restartScript = `
    import assert from 'node:assert/strict';
    import { buildFullState } from ${JSON.stringify(path.join(BOARD_DIR, 'main.mjs'))};
    const snap = buildFullState({ explicitRepoDir: ${JSON.stringify(repoA)} }, null, { noRefresh: true });
    assert.equal(snap.projectDataAudit.hasFindings, true);
    assert.equal(snap.projectDataAudit.dismissed, true);
    assert.equal(snap.projectDataAudit.findingsFingerprint, ${JSON.stringify(expectedFpA)});
    assert.equal(snap.projectDataAudit.noticeId, ${JSON.stringify(expectedNoticeIdA)});
  `;
  const restartRes = spawnSync(process.execPath, ['--input-type=module', '-e', restartScript], {
    encoding: 'utf-8',
    env: process.env,
  });
  assert.equal(restartRes.status, 0, restartRes.stderr || restartRes.stdout);

  // AC2: Active evidenced ticket transitions + ledger writes do NOT alter findingsFingerprint or reopen banner.
  fs.appendFileSync(
    path.join(rtA, 'transitions.jsonl'),
    `${JSON.stringify({ seq: 2, ts: '2026-11-01T10:05:00Z', issue: 12, event: 'PLAN_APPROVED' })}\n`
  );
  fs.writeFileSync(
    path.join(rtA, 'board_ledger.jsonl'),
    [
      JSON.stringify({ ledgerFormat: 2, rows: 3, legacyImportedSlugs: [] }),
      JSON.stringify({ key: 'acme-org/dismiss-a#11', repoSlug: 'acme-org/dismiss-a', issue: 11, title: 'Active #11', gate: 3, steps: 42 }),
      JSON.stringify({ key: 'acme-org/dismiss-a#12', repoSlug: 'acme-org/dismiss-a', issue: 12, title: 'Active #12', gate: 2, steps: 9 }),
      JSON.stringify({ key: 'acme-org/orders-api#101', repoSlug: 'acme-org/orders-api', issue: 101, title: 'Foreign #101' }),
    ].join('\n') + '\n'
  );
  await harnessA.pollAndRender();
  assert.equal(harnessA.ui.lastData.projectDataAudit.findingsFingerprint, expectedFpA);
  assert.equal(harnessA.ui.lastData.projectDataAudit.noticeId, expectedNoticeIdA);
  assert.equal(harnessA.ui.lastData.projectDataAudit.dismissed, true);
  assert.equal(boxA.classList.contains('hidden'), true);

  // AC2: Repo B's audit notice remains open and distinct.
  const harnessB = mountAuditUiHarness({
    baseUrl: srv.baseUrl,
    token: srv.token,
    workspaceUri: `file://${repoB}`,
  });
  await harnessB.pollAndRender();
  assert.equal(harnessB.ui.lastData.projectDataAudit.hasFindings, true);
  assert.equal(harnessB.ui.lastData.projectDataAudit.dismissed, false);
  assert.notEqual(harnessB.ui.lastData.projectDataAudit.noticeId, expectedNoticeIdA);
  assert.equal(harnessB.boxes['data-notices-banner'].classList.contains('hidden'), false);
  assert.equal(fs.existsSync(path.join(rtB, 'operator_state.json')), false, 'AC2: Repo B operator_state.json untouched');

  // AC2: Adding a new finding to Repo A changes findingsFingerprint & noticeId and reopens the banner.
  fs.appendFileSync(
    path.join(rtA, 'board_ledger.jsonl'),
    `${JSON.stringify({ key: 'acme-org/orders-api#105', repoSlug: 'acme-org/orders-api', issue: 105, title: 'New Foreign #105' })}\n`
  );
  await harnessA.pollAndRender();
  const newAuditA = harnessA.ui.lastData.projectDataAudit;
  assert.notEqual(newAuditA.findingsFingerprint, expectedFpA);
  assert.notEqual(newAuditA.noticeId, expectedNoticeIdA);
  assert.equal(newAuditA.dismissed, false);
  assert.equal(boxA.classList.contains('hidden'), false);
  assert.ok(
    boxA.querySelector(`[data-close-notice="${newAuditA.noticeId}"]`),
    'AC2: reopened audit banner carries the new noticeId on [data-close-notice]'
  );

  // AC2: syncOperatorStateCacheAfterRemoval keeps dismissedAuditFingerprint in sync.
  board.loadOperatorState(repoA);
  assert.equal(board.loadOperatorState(repoA).dismissedAuditFingerprint, expectedFpA);
  const opOnDisk = JSON.parse(fs.readFileSync(path.join(rtA, 'operator_state.json'), 'utf-8'));
  opOnDisk.dismissedAuditFingerprint = '0'.repeat(64);
  fs.writeFileSync(path.join(rtA, 'operator_state.json'), JSON.stringify(opOnDisk, null, 2));
  syncOperatorStateCacheAfterRemoval(repoA);
  assert.equal(board.loadOperatorState(repoA).dismissedAuditFingerprint, '0'.repeat(64));
});

test('Ticket #146 AC3 & AC4: safe cleanup during non-overlapping live swarm/local board vs overlap, gate PID, unknown, and unreadable refusals', async (t) => {
  const { checkProjectRuntimeLiveness } = await import(path.join(BOARD_DIR, 'lib', 'project_audit_remove.mjs'));

  // AC3 Part 1: Non-overlapping live native swarm allows GET + modal + POST cleanup with liveSwarmNote.
  const safeProj = makeProject('safe-live-swarm', 'acme-org/safe-live-swarm');
  const safeRt = path.join(safeProj, '.agents', 'coordinator', 'runtime');
  fs.writeFileSync(
    path.join(safeRt, 'transitions.jsonl'),
    `${JSON.stringify({ seq: 1, ts: '2026-11-01T10:00:00Z', issue: 55, event: 'PLAN_APPROVED' })}\n`
  );
  fs.writeFileSync(
    path.join(safeRt, 'board_ledger.jsonl'),
    [
      JSON.stringify({ ledgerFormat: 2, rows: 2, legacyImportedSlugs: [] }),
      JSON.stringify({ key: 'acme-org/safe-live-swarm#55', repoSlug: 'acme-org/safe-live-swarm', issue: 55, title: 'Active #55' }),
      JSON.stringify({ key: 'acme-org/orders-api#101', repoSlug: 'acme-org/orders-api', issue: 101, title: 'Stale Foreign #101' }),
    ].join('\n') + '\n'
  );
  fs.writeFileSync(
    path.join(safeRt, 'operator_state.json'),
    JSON.stringify({ pausedIssues: {}, dismissedEscalations: { [`${SWARM_GONE}:board:9`]: true }, promotedPitfalls: {}, scorecardActions: {} })
  );
  const safeSwarmId = '77771111-1111-4111-8111-111111111111';
  const safeSwarmDir = path.join(TEST_HOME, '.gemini', 'host-app', 'brain', safeSwarmId);
  makeSwarm(safeSwarmId, safeProj, {
    title: 'Wave #55',
    members: {
      coordinator: { conversation_id: safeSwarmId, role: 'coordinator', killed: false },
      'dev-55': { conversation_id: '55555555-5555-4555-8555-555555555555', role: 'dev', killed: false, wake_mode: 'working' },
      'dev-101': { conversation_id: '10101010-1010-4010-8010-101010101010', role: 'dev', killed: true },
    },
  });
  t.after(() => fs.rmSync(safeSwarmDir, { recursive: true, force: true }));

  const safeSrv = await startTestBoardServer({
    boundRepoRoot: safeProj,
    auditOpts: { processProbe: cleanProcesses, now: fixedClock() },
  });
  t.after(() => safeSrv.close());

  const safeGet = await (
    await fetch(`${safeSrv.baseUrl}/api/audit-project-data?workspaceUri=${encodeURIComponent(`file://${safeProj}`)}`)
  ).json();
  assert.equal(safeGet.ok, true);
  assert.equal(safeGet.liveSwarmActive, false);
  assert.equal(safeGet.liveSwarmError, '');
  assert.match(safeGet.liveSwarmNote || '', /Wave #55|77771111-1111-4111-8111-111111111111/);

  const safeHarness = mountAuditUiHarness({
    baseUrl: safeSrv.baseUrl,
    token: safeSrv.token,
    workspaceUri: `file://${safeProj}`,
  });
  await safeHarness.pollAndRender();
  await safeHarness.boxes['data-notices-banner'].querySelector('[data-open-audit-cleanup]').click();
  const safeModal = safeHarness.boxes['audit-cleanup-modal'];
  const liveNotePos = safeModal.innerHTML.indexOf('data-audit-live-note');
  const listPos = safeModal.innerHTML.indexOf('data-audit-group="historyRows"');
  assert.ok(liveNotePos > 0 && listPos > liveNotePos, 'AC3: liveSwarmNote rendered above item list');
  assert.doesNotMatch(safeModal.innerHTML, /data-audit-live-warning/);
  const safeConfirmBtn = safeModal.querySelector('[data-audit-confirm]');
  assert.equal(safeConfirmBtn.disabled, false, 'AC3: Remove button enabled when zero overlap');
  await safeConfirmBtn.click();
  assert.match(safeModal.innerHTML, /Removed 2 items/);
  const safeLedgerAfter = fs.readFileSync(path.join(safeRt, 'board_ledger.jsonl'), 'utf-8');
  assert.doesNotMatch(safeLedgerAfter, /orders-api#101/);
  assert.match(safeLedgerAfter, /safe-live-swarm#55/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(safeRt, 'operator_state.json'), 'utf-8')).dismissedEscalations, {});

  // AC3 Part 2: Non-overlapping active non-shadowed local board allows cleanup.
  const safeLocalProj = makeProject('safe-local-board', 'acme-org/safe-local-board');
  const safeLocalRt = path.join(safeLocalProj, '.agents', 'coordinator', 'runtime');
  fs.writeFileSync(
    path.join(safeLocalRt, 'board_ledger.jsonl'),
    [
      JSON.stringify({ ledgerFormat: 2, rows: 1, legacyImportedSlugs: [] }),
      JSON.stringify({ key: 'acme-org/orders-api#103', repoSlug: 'acme-org/orders-api', issue: 103, title: 'Foreign #103' }),
    ].join('\n') + '\n'
  );
  fs.writeFileSync(
    path.join(safeLocalRt, 'members.json'),
    JSON.stringify({
      title: 'Local Active',
      members: {
        coordinator: { conversation_id: 'local', role: 'coordinator', killed: false },
        'dev-66': { conversation_id: '66666666-6666-4666-8666-666666666666', role: 'dev', killed: false },
      },
    })
  );
  fs.writeFileSync(
    path.join(safeLocalRt, 'board.jsonl'),
    `${JSON.stringify({ seq: 1, ts: new Date().toISOString(), agent: 'coordinator', text: 'Working on #67' })}\n`
  );
  const safeLocalSrv = await startTestBoardServer({
    boundRepoRoot: safeLocalProj,
    auditOpts: { processProbe: cleanProcesses, now: fixedClock() },
  });
  t.after(() => safeLocalSrv.close());
  const localGet = await (
    await fetch(`${safeLocalSrv.baseUrl}/api/audit-project-data?workspaceUri=${encodeURIComponent(`file://${safeLocalProj}`)}`)
  ).json();
  assert.equal(localGet.liveSwarmActive, false);
  assert.equal(localGet.liveSwarmError, '');
  assert.match(localGet.liveSwarmNote || '', /local-/);
  const localPost = await fetch(`${safeLocalSrv.baseUrl}/api/audit-project-data/remove`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': safeLocalSrv.token },
    body: JSON.stringify({
      workspaceUri: `file://${safeLocalProj}`,
      reportFingerprint: localGet.reportFingerprint,
      expectedFindingsFingerprint: localGet.findingsFingerprint,
    }),
  });
  assert.equal(localPost.status, 200);
  const localPostBody = await localPost.json();
  assert.equal(localPostBody.removed, true);
  assert.doesNotMatch(fs.readFileSync(path.join(safeLocalRt, 'board_ledger.jsonl'), 'utf-8'), /orders-api#103/);

  // AC4 Refusals:
  // 4a-foreign: Live non-killed dev-101 overlaps slated foreign `another_project` row acme-org/orders-api#101.
  const foreignOverlapProj = makeProject('overlap-foreign', 'acme-org/overlap-foreign');
  const foreignOverlapRt = path.join(foreignOverlapProj, '.agents', 'coordinator', 'runtime');
  fs.writeFileSync(
    path.join(foreignOverlapRt, 'board_ledger.jsonl'),
    [
      JSON.stringify({ ledgerFormat: 2, rows: 1, legacyImportedSlugs: [] }),
      JSON.stringify({ key: 'acme-org/orders-api#101', repoSlug: 'acme-org/orders-api', issue: 101, title: 'Foreign #101' }),
    ].join('\n') + '\n'
  );
  const foreignSwarmId = '77770000-0000-4000-8000-000000000001';
  const foreignSwarmDir = path.join(TEST_HOME, '.gemini', 'host-app', 'brain', foreignSwarmId);
  makeSwarm(foreignSwarmId, foreignOverlapProj, {
    title: 'Foreign Overlap Wave',
    members: {
      coordinator: { conversation_id: foreignSwarmId, role: 'coordinator', killed: false },
      'dev-101': { conversation_id: '10101010-1010-4010-8010-101010101011', role: 'dev', killed: false },
    },
  });
  t.after(() => fs.rmSync(foreignSwarmDir, { recursive: true, force: true }));
  const foreignSrv = await startTestBoardServer({
    boundRepoRoot: foreignOverlapProj,
    auditOpts: { processProbe: cleanProcesses, now: fixedClock() },
  });
  t.after(() => foreignSrv.close());
  const foreignSnapBefore = snapshotTree(foreignOverlapProj);
  const foreignGet = await (
    await fetch(`${foreignSrv.baseUrl}/api/audit-project-data?workspaceUri=${encodeURIComponent(`file://${foreignOverlapProj}`)}`)
  ).json();
  assert.equal(foreignGet.liveSwarmActive, true);
  assert.match(foreignGet.liveSwarmError, /#101|Foreign Overlap Wave|77770000/);
  const foreignPost = await fetch(`${foreignSrv.baseUrl}/api/audit-project-data/remove`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': foreignSrv.token },
    body: JSON.stringify({
      workspaceUri: `file://${foreignOverlapProj}`,
      reportFingerprint: foreignGet.reportFingerprint,
      expectedFindingsFingerprint: foreignGet.findingsFingerprint,
    }),
  });
  assert.equal(foreignPost.status, 409);
  assert.deepEqual(snapshotTree(foreignOverlapProj), foreignSnapBefore);

  // 4a: #N reference in live native swarm title overlaps slated #102.
  const titleProj = makeProject('overlap-title', 'acme-org/overlap-title');
  const titleRt = path.join(titleProj, '.agents', 'coordinator', 'runtime');
  fs.writeFileSync(
    path.join(titleRt, 'board_ledger.jsonl'),
    [
      JSON.stringify({ ledgerFormat: 2, rows: 1, legacyImportedSlugs: [] }),
      JSON.stringify({ key: 'acme-org/overlap-title#102', repoSlug: 'acme-org/overlap-title', issue: 102, title: 'Unbacked #102' }),
    ].join('\n') + '\n'
  );
  const titleSwarmId = '77772222-2222-4222-8222-222222222222';
  const titleSwarmDir = path.join(TEST_HOME, '.gemini', 'host-app', 'brain', titleSwarmId);
  makeSwarm(titleSwarmId, titleProj, {
    title: 'Hotfix #102',
    members: {
      coordinator: { conversation_id: titleSwarmId, role: 'coordinator', killed: false },
      'dev-99': { conversation_id: '99999999-9999-4999-8999-999999999999', role: 'dev', killed: false },
    },
  });
  t.after(() => fs.rmSync(titleSwarmDir, { recursive: true, force: true }));
  const titleSrv = await startTestBoardServer({
    boundRepoRoot: titleProj,
    auditOpts: { processProbe: cleanProcesses, now: fixedClock() },
  });
  t.after(() => titleSrv.close());
  const titleSnapBefore = snapshotTree(titleProj);
  const titleGet = await (
    await fetch(`${titleSrv.baseUrl}/api/audit-project-data?workspaceUri=${encodeURIComponent(`file://${titleProj}`)}`)
  ).json();
  assert.equal(titleGet.liveSwarmActive, true);
  assert.match(titleGet.liveSwarmError, /#102|Hotfix #102|77772222/);
  const titlePost = await fetch(`${titleSrv.baseUrl}/api/audit-project-data/remove`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': titleSrv.token },
    body: JSON.stringify({
      workspaceUri: `file://${titleProj}`,
      reportFingerprint: titleGet.reportFingerprint,
      expectedFindingsFingerprint: titleGet.findingsFingerprint,
    }),
  });
  assert.equal(titlePost.status, 409);
  assert.deepEqual(snapshotTree(titleProj), titleSnapBefore);

  // 4b: Active local board message referencing #104 overlaps slated #104.
  const msgProj = makeProject('overlap-local-msg', 'acme-org/overlap-local-msg');
  const msgRt = path.join(msgProj, '.agents', 'coordinator', 'runtime');
  fs.writeFileSync(
    path.join(msgRt, 'board_ledger.jsonl'),
    [
      JSON.stringify({ ledgerFormat: 2, rows: 1, legacyImportedSlugs: [] }),
      JSON.stringify({ key: 'acme-org/overlap-local-msg#104', repoSlug: 'acme-org/overlap-local-msg', issue: 104, title: 'Unbacked #104' }),
    ].join('\n') + '\n'
  );
  fs.writeFileSync(
    path.join(msgRt, 'board.jsonl'),
    `${JSON.stringify({ seq: 1, ts: new Date().toISOString(), agent: 'coordinator', text: '[#104] Starting work' })}\n`
  );
  const msgSrv = await startTestBoardServer({
    boundRepoRoot: msgProj,
    auditOpts: { processProbe: cleanProcesses, now: fixedClock() },
  });
  t.after(() => msgSrv.close());
  const msgSnapBefore = snapshotTree(msgProj);
  const msgGet = await (
    await fetch(`${msgSrv.baseUrl}/api/audit-project-data?workspaceUri=${encodeURIComponent(`file://${msgProj}`)}`)
  ).json();
  assert.equal(msgGet.liveSwarmActive, true);
  assert.match(msgGet.liveSwarmError, /#104|local-/);
  const msgPost = await fetch(`${msgSrv.baseUrl}/api/audit-project-data/remove`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': msgSrv.token },
    body: JSON.stringify({ workspaceUri: `file://${msgProj}`, reportFingerprint: msgGet.reportFingerprint }),
  });
  assert.equal(msgPost.status, 409);
  const msgPostBody = await msgPost.json();
  assert.match(msgPostBody.error || '', /#104|local-/);
  assert.deepEqual(snapshotTree(msgProj), msgSnapBefore);

  // 4c: Selected removeLanes overlapping active work lane (vs unchosen removeLanes: [] positive control),
  // and dismissed banner overlapping live swarm ID.
  const laneSwarms = [
    {
      id: safeSwarmId,
      isLocalBoard: false,
      isLive: true,
      repoRoot: safeProj,
      repoSlug: 'acme-org/safe-live-swarm',
      title: 'Lane Wave',
      members: {
        coordinator: { role: 'coordinator', killed: false },
        'dev-nit-alpha': { role: 'dev', killed: false },
      },
    },
  ];
  const laneAuditReport = {
    historyRows: [
      { key: 'acme-org/safe-live-swarm#9111111', issue: 9111111, isWorkLane: true, workstreamSlug: 'nit-alpha', reasonCode: 'unknown_work_lane' },
    ],
    dismissedBanners: [],
  };
  const laneControlCheck = checkProjectRuntimeLiveness(safeProj, 'acme-org/safe-live-swarm', {
    allowNonOverlappingLiveSwarm: true,
    swarms: laneSwarms,
    auditReport: laneAuditReport,
    removeLanes: [],
  });
  assert.equal(laneControlCheck.ok, true, 'unchosen unknown_work_lane must not block when removeLanes is empty');

  const laneOverlapCheck = checkProjectRuntimeLiveness(safeProj, 'acme-org/safe-live-swarm', {
    allowNonOverlappingLiveSwarm: true,
    swarms: laneSwarms,
    auditReport: laneAuditReport,
    removeLanes: ['nit-alpha'],
  });
  assert.equal(laneOverlapCheck.ok, false);
  assert.equal(laneOverlapCheck.kind, 'live_swarm');
  assert.match(laneOverlapCheck.error, new RegExp(`nit-alpha|Lane Wave|${safeSwarmId}`));

  const bannerOverlapCheck = checkProjectRuntimeLiveness(safeProj, 'acme-org/safe-live-swarm', {
    allowNonOverlappingLiveSwarm: true,
    swarms: [
      {
        id: safeSwarmId,
        isLocalBoard: false,
        isLive: true,
        repoRoot: safeProj,
        repoSlug: 'acme-org/safe-live-swarm',
        title: 'Banner Wave',
        members: {
          coordinator: { role: 'coordinator', killed: false },
          'dev-55': { role: 'dev', killed: false },
        },
      },
    ],
    auditReport: {
      historyRows: [],
      dismissedBanners: [{ key: `${safeSwarmId}:board:1`, owner: safeSwarmId }],
    },
  });
  assert.equal(bannerOverlapCheck.ok, false);
  assert.equal(bannerOverlapCheck.kind, 'live_swarm');

  // 4d: Active verify-gate PID blocks even alongside a non-overlapping live swarm when its issue does not overlap slated rows.
  const gateProj = makeProject('gate-nonoverlap', 'acme-org/gate-nonoverlap');
  const gateRt = path.join(gateProj, '.agents', 'coordinator', 'runtime');
  fs.writeFileSync(
    path.join(gateRt, 'board_ledger.jsonl'),
    [
      JSON.stringify({ ledgerFormat: 2, rows: 1, legacyImportedSlugs: [] }),
      JSON.stringify({ key: 'acme-org/orders-api#101', repoSlug: 'acme-org/orders-api', issue: 101, title: 'Foreign #101' }),
    ].join('\n') + '\n'
  );
  const gateLiveSwarmId = '77775555-5555-4555-8555-555555555555';
  const gateLiveSwarmDir = path.join(TEST_HOME, '.gemini', 'host-app', 'brain', gateLiveSwarmId);
  makeSwarm(gateLiveSwarmId, gateProj, {
    title: 'Non-overlapping Gate Wave #88',
    members: {
      coordinator: { conversation_id: gateLiveSwarmId, role: 'coordinator', killed: false },
      'dev-88': { conversation_id: '88888888-8888-4888-8888-888888888888', role: 'dev', killed: false },
    },
  });
  t.after(() => fs.rmSync(gateLiveSwarmDir, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(gateRt, 'gate_queue.json'),
    JSON.stringify({ entries: [{ issue: 55, state: 'running', pid: process.pid }] })
  );
  const gateSrv = await startTestBoardServer({
    boundRepoRoot: gateProj,
    auditOpts: { processProbe: cleanProcesses, now: fixedClock() },
  });
  t.after(() => gateSrv.close());
  const gateSnapBefore = snapshotTree(gateProj);
  const gateGet = await (
    await fetch(`${gateSrv.baseUrl}/api/audit-project-data?workspaceUri=${encodeURIComponent(`file://${gateProj}`)}`)
  ).json();
  assert.equal(gateGet.liveSwarmActive, true);
  assert.match(gateGet.liveSwarmError, new RegExp(String(process.pid)));
  const gatePost = await fetch(`${gateSrv.baseUrl}/api/audit-project-data/remove`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': gateSrv.token },
    body: JSON.stringify({ workspaceUri: `file://${gateProj}`, reportFingerprint: gateGet.reportFingerprint }),
  });
  assert.equal(gatePost.status, 409);
  assert.deepEqual(snapshotTree(gateProj), gateSnapBefore);

  // 4e: Unknown liveness or unknown repoRoot on live native swarm refuses.
  const unkLiveness = checkProjectRuntimeLiveness(safeProj, 'acme-org/safe-live-swarm', {
    allowNonOverlappingLiveSwarm: true,
    swarms: [{ id: '77773333-3333-4333-8333-333333333333', isLocalBoard: false }],
    auditReport: { historyRows: [], dismissedBanners: [] },
  });
  assert.equal(unkLiveness.ok, false);
  const unkRoot = checkProjectRuntimeLiveness(safeProj, 'acme-org/safe-live-swarm', {
    allowNonOverlappingLiveSwarm: true,
    swarms: [{ id: '77774444-4444-4444-8444-444444444444', isLocalBoard: false, isLive: true, repoRoot: '' }],
    auditReport: { historyRows: [], dismissedBanners: [] },
  });
  assert.equal(unkRoot.ok, false);

  // 4f: Unreadable gate_queue.json refuses with liveSwarmActive: true on GET and 409 on POST (even alongside a non-overlapping live swarm).
  fs.writeFileSync(path.join(gateRt, 'gate_queue.json'), '{not-json');
  const badGateSnapBefore = snapshotTree(gateProj);
  const badGateGet = await (
    await fetch(`${gateSrv.baseUrl}/api/audit-project-data?workspaceUri=${encodeURIComponent(`file://${gateProj}`)}`)
  ).json();
  assert.equal(badGateGet.liveSwarmActive, true);
  const badGatePost = await fetch(`${gateSrv.baseUrl}/api/audit-project-data/remove`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': gateSrv.token },
    body: JSON.stringify({ workspaceUri: `file://${gateProj}`, reportFingerprint: badGateGet.reportFingerprint }),
  });
  assert.equal(badGatePost.status, 409);
  assert.deepEqual(snapshotTree(gateProj), badGateSnapBefore);
});

test('Ticket #146 AC5: expectedFindingsFingerprint preserves concurrent active-ticket writes while rejecting evidence gain and beforeRename byte changes', async (t) => {
  const proj = makeProject('concurrent-live', 'acme-org/concurrent-live');
  const rt = path.join(proj, '.agents', 'coordinator', 'runtime');
  fs.writeFileSync(
    path.join(rt, 'transitions.jsonl'),
    `${JSON.stringify({ seq: 1, ts: '2026-11-01T10:00:00Z', issue: 11, event: 'PLAN_APPROVED' })}\n` +
      `${JSON.stringify({ seq: 2, ts: '2026-11-01T10:01:00Z', issue: 12, event: 'PLAN_APPROVED' })}\n`
  );
  const ledgerPath = path.join(rt, 'board_ledger.jsonl');
  fs.writeFileSync(
    ledgerPath,
    [
      JSON.stringify({ ledgerFormat: 2, rows: 2, legacyImportedSlugs: [] }),
      JSON.stringify({ key: 'acme-org/concurrent-live#11', repoSlug: 'acme-org/concurrent-live', issue: 11, title: 'Active #11', gate: 2, steps: 5 }),
      JSON.stringify({ key: 'acme-org/orders-api#101', repoSlug: 'acme-org/orders-api', issue: 101, title: 'Foreign #101' }),
    ].join('\n') + '\n'
  );
  const swarmId = '88881111-1111-4111-8111-111111111111';
  const swarmDir = path.join(TEST_HOME, '.gemini', 'host-app', 'brain', swarmId);
  makeSwarm(swarmId, proj, {
    title: 'Active #11 Wave',
    members: {
      coordinator: { conversation_id: swarmId, role: 'coordinator', killed: false },
      'dev-11': { conversation_id: '11112222-3333-4444-8555-666677778888', role: 'dev', killed: false },
    },
  });
  t.after(() => fs.rmSync(swarmDir, { recursive: true, force: true }));

  const srv = await startTestBoardServer({
    boundRepoRoot: proj,
    auditOpts: { processProbe: cleanProcesses, now: fixedClock() },
  });
  t.after(() => srv.close());

  const harness = mountAuditUiHarness({
    baseUrl: srv.baseUrl,
    token: srv.token,
    workspaceUri: `file://${proj}`,
  });
  await harness.pollAndRender();
  await harness.boxes['data-notices-banner'].querySelector('[data-open-audit-cleanup]').click();

  // While modal is open, active-ticket ledger writes (#11 steps=88, new evidenced #12) & swarm logs arrive.
  fs.writeFileSync(
    ledgerPath,
    [
      JSON.stringify({ ledgerFormat: 2, rows: 3, legacyImportedSlugs: [] }),
      JSON.stringify({ key: 'acme-org/concurrent-live#11', repoSlug: 'acme-org/concurrent-live', issue: 11, title: 'Active #11', gate: 3, steps: 88 }),
      JSON.stringify({ key: 'acme-org/orders-api#101', repoSlug: 'acme-org/orders-api', issue: 101, title: 'Foreign #101' }),
      JSON.stringify({ key: 'acme-org/concurrent-live#12', repoSlug: 'acme-org/concurrent-live', issue: 12, title: 'Active #12', gate: 2, steps: 4 }),
    ].join('\n') + '\n'
  );
  fs.appendFileSync(
    path.join(swarmDir, '.system_generated', 'swarm', 'board.jsonl'),
    `${JSON.stringify({ seq: 2, ts: '2026-11-01T10:02:00Z', agent: 'dev-11', text: '[#11] Progressing' })}\n`
  );

  // Confirm succeeds via matching findingsFingerprint and preserves newer active-ticket writes on disk!
  await harness.boxes['audit-cleanup-modal'].querySelector('[data-audit-confirm]').click();
  const modal = harness.boxes['audit-cleanup-modal'];
  assert.match(modal.innerHTML, /Removed 1 item/);
  const afterLedger = fs.readFileSync(ledgerPath, 'utf-8');
  assert.doesNotMatch(afterLedger, /orders-api#101/);
  assert.match(afterLedger, /"steps":88/);
  assert.match(afterLedger, /concurrent-live#12/);

  // Negative 1: stale row gaining evidence while modal is open still rejects with 409.
  const projEv = makeProject('conc-gain-ev', 'acme-org/conc-gain-ev');
  const rtEv = path.join(projEv, '.agents', 'coordinator', 'runtime');
  fs.writeFileSync(
    path.join(rtEv, 'board_ledger.jsonl'),
    [
      JSON.stringify({ ledgerFormat: 2, rows: 1, legacyImportedSlugs: [] }),
      JSON.stringify({ key: 'acme-org/conc-gain-ev#202', repoSlug: 'acme-org/conc-gain-ev', issue: 202, title: 'Unbacked #202' }),
    ].join('\n') + '\n'
  );
  const srvEv = await startTestBoardServer({
    boundRepoRoot: projEv,
    auditOpts: { processProbe: cleanProcesses, now: fixedClock() },
  });
  t.after(() => srvEv.close());
  const getEv = await (
    await fetch(`${srvEv.baseUrl}/api/audit-project-data?workspaceUri=${encodeURIComponent(`file://${projEv}`)}`)
  ).json();
  fs.writeFileSync(
    path.join(rtEv, 'transitions.jsonl'),
    `${JSON.stringify({ seq: 1, ts: '2026-11-01T10:00:00Z', issue: 202, event: 'PLAN_APPROVED' })}\n`
  );
  const snapEvBefore = snapshotTree(projEv);
  const postEv = await fetch(`${srvEv.baseUrl}/api/audit-project-data/remove`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': srvEv.token },
    body: JSON.stringify({
      workspaceUri: `file://${projEv}`,
      reportFingerprint: getEv.reportFingerprint,
      expectedFindingsFingerprint: getEv.findingsFingerprint,
    }),
  });
  assert.equal(postEv.status, 409);
  assert.deepEqual(snapshotTree(projEv), snapEvBefore);

  // Negative 2: target bytes changed right before atomic rename (beforeRename) still rejects with 409.
  const projHook = makeProject('conc-before-rename', 'acme-org/conc-before-rename');
  const rtHook = path.join(projHook, '.agents', 'coordinator', 'runtime');
  const hookLedgerPath = path.join(rtHook, 'board_ledger.jsonl');
  fs.writeFileSync(
    path.join(rtHook, 'transitions.jsonl'),
    `${JSON.stringify({ seq: 1, ts: '2026-11-01T10:00:00Z', issue: 11, event: 'PLAN_APPROVED' })}\n`
  );
  fs.writeFileSync(
    hookLedgerPath,
    [
      JSON.stringify({ ledgerFormat: 2, rows: 2, legacyImportedSlugs: [] }),
      JSON.stringify({ key: 'acme-org/conc-before-rename#11', repoSlug: 'acme-org/conc-before-rename', issue: 11, title: 'Active #11', steps: 1 }),
      JSON.stringify({ key: 'acme-org/orders-api#301', repoSlug: 'acme-org/orders-api', issue: 301, title: 'Foreign #301' }),
    ].join('\n') + '\n'
  );
  let mutated = false;
  const srvHook = await startTestBoardServer({
    boundRepoRoot: projHook,
    auditOpts: {
      processProbe: cleanProcesses,
      now: fixedClock(),
      ioHooks: {
        beforeRename() {
          if (mutated) return;
          mutated = true;
          fs.writeFileSync(
            hookLedgerPath,
            [
              JSON.stringify({ ledgerFormat: 2, rows: 2, legacyImportedSlugs: [] }),
              JSON.stringify({ key: 'acme-org/conc-before-rename#11', repoSlug: 'acme-org/conc-before-rename', issue: 11, title: 'Active #11', steps: 99 }),
              JSON.stringify({ key: 'acme-org/orders-api#301', repoSlug: 'acme-org/orders-api', issue: 301, title: 'Foreign #301' }),
            ].join('\n') + '\n'
          );
        },
      },
    },
  });
  t.after(() => srvHook.close());
  const getHook = await (
    await fetch(`${srvHook.baseUrl}/api/audit-project-data?workspaceUri=${encodeURIComponent(`file://${projHook}`)}`)
  ).json();
  const postHook = await fetch(`${srvHook.baseUrl}/api/audit-project-data/remove`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': srvHook.token },
    body: JSON.stringify({
      workspaceUri: `file://${projHook}`,
      reportFingerprint: getHook.reportFingerprint,
      expectedFindingsFingerprint: getHook.findingsFingerprint,
    }),
  });
  assert.equal(postHook.status, 409);
  assert.match(fs.readFileSync(hookLedgerPath, 'utf-8'), /"steps":99/);
});

test('Ticket #146 AC6 & AC7: board lock ordering (runtime.lock -> operator_state.json.lock) vs CLI non-deadlock and strict CLI/default blocking', async (t) => {
  // AC6 Part 1: Board removal editing operator_state.json acquires runtime.lock then operator_state.json.lock.
  const proj = makeProject('lock-order', 'acme-org/lock-order');
  const rt = path.join(proj, '.agents', 'coordinator', 'runtime');
  fs.writeFileSync(
    path.join(rt, 'operator_state.json'),
    JSON.stringify({ pausedIssues: {}, dismissedEscalations: { [`${SWARM_GONE}:board:9`]: true }, promotedPitfalls: {}, scorecardActions: {} }, null, 2)
  );
  const opLockPath = path.join(rt, 'operator_state.json.lock');
  const rtLockPath = path.join(rt, 'runtime.lock');

  const LOCK_CHECK_PY = `
import errno, fcntl, json, sys
out = {}
for p in sys.argv[1:]:
    with open(p, "a+", encoding="utf-8") as fh:
        try:
            fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            fcntl.flock(fh.fileno(), fcntl.LOCK_UN)
            out[p] = False
        except OSError as e:
            out[p] = e.errno in (errno.EACCES, errno.EAGAIN, errno.EWOULDBLOCK)
print(json.dumps(out))
`;
  let locksObservedDuringRename = null;
  const checkLocksNonBlocking = (paths) => {
    const res = spawnSync('python3', ['-B', '-c', LOCK_CHECK_PY, ...paths], {
      encoding: 'utf-8',
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
    });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout);
  };
  const SELF_PROC_EXPR =
    "{ pid: process.pid, uid: typeof process.getuid === 'function' ? process.getuid() : 0, " +
    "args: ['node', '--test'], cmdline: 'node --test', cwd: process.cwd(), " +
    "env: { HOME: process.env.HOME || '', ANTIGRAVITY_EXECUTABLE_DATA_DIR: process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR || '' } }";
  const UNCERTAIN_CWD_PROC_EXPR =
    "{ pid: 4194305, uid: typeof process.getuid === 'function' ? process.getuid() : 0, " +
    "args: [], cmdline: '', cwd: '', cwdError: 'EACCES', env: null }";
  const buildCliSeamOpts = ({ extraProcsExpr = '', extraOptsExpr = '', probeMarkerPath = '' } = {}) =>
    `{ processProbe: () => { ${probeMarkerPath ? `fs.writeFileSync(${JSON.stringify(probeMarkerPath)}, '1'); ` : ''}return { ok: true, processes: [${SELF_PROC_EXPR}${extraProcsExpr ? `, ${extraProcsExpr}` : ''}] }; }${extraOptsExpr ? `, ${extraOptsExpr}` : ''} }`;
  const runCoordAuditCli = (cliArgs, seamJsOpts) => {
    const py = `
import importlib.util, json, pathlib, subprocess, sys
from unittest import mock
cli_path, seam_js, argv = pathlib.Path(sys.argv[1]), sys.argv[2], json.loads(sys.argv[3])
orig_run = subprocess.run
intercepted = [0]
def _wrapped(cmd, *args, **kwargs):
    if isinstance(cmd, list) and len(cmd) >= 3 and str(cmd[1]).endswith("main.mjs") and "--audit-project-data" in cmd:
        intercepted[0] += 1
        js = (
            "import { spawnSync } from 'node:child_process'; import fs from 'node:fs';"
            f"import {{ runAuditCli }} from {json.dumps(pathlib.Path(cmd[1]).as_uri())};"
            f"process.exit(await runAuditCli({json.dumps(cmd[2:])}, {seam_js}));"
        )
        return orig_run([cmd[0], "--input-type=module", "-e", js], *args, **kwargs)
    if isinstance(cmd, list) and any("main.mjs" in str(a) or "--audit-project-data" in str(a) for a in cmd):
        raise AssertionError(f"unexpected unpatched audit command: {cmd!r}")
    return orig_run(cmd, *args, **kwargs)
spec = importlib.util.spec_from_file_location("coord_cli_under_test", cli_path)
mod = importlib.util.module_from_spec(spec)
sys.modules["coord_cli_under_test"] = mod
spec.loader.exec_module(mod)
with mock.patch.object(subprocess, "run", side_effect=_wrapped):
    rc = mod.main(argv)
if intercepted[0] != 1:
    raise AssertionError(f"expected 1 intercepted audit call, got {intercepted[0]}")
raise SystemExit(rc)
`;
    return spawnSync('python3', ['-B', '-c', py, COORD_CLI, seamJsOpts, JSON.stringify(cliArgs)], {
      encoding: 'utf-8',
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
    });
  };

  const lockSrv = await startTestBoardServer({
    boundRepoRoot: proj,
    auditOpts: {
      processProbe: cleanProcesses,
      now: fixedClock(),
      ioHooks: {
        beforeRename() {
          locksObservedDuringRename = checkLocksNonBlocking([rtLockPath, opLockPath]);
        },
      },
    },
  });
  t.after(() => lockSrv.close());

  // Hold operator_state.json.lock externally -> board removal must serialize/wait and refuse cleanly on timeout.
  const holdReadyPath = path.join(work, `hold-ready-${Math.random().toString(16).slice(2, 8)}`);
  const holderPy = `
import fcntl, pathlib, signal, sys, time
p = pathlib.Path(sys.argv[1])
r = pathlib.Path(sys.argv[2])
def _stop(_s, _f): raise SystemExit(0)
signal.signal(signal.SIGTERM, _stop)
with p.open("a+", encoding="utf-8") as fh:
    fcntl.flock(fh.fileno(), fcntl.LOCK_EX)
    r.write_text("HELD\\n", encoding="utf-8")
    while True:
        time.sleep(0.05)
`;
  const holder = spawn('python3', ['-c', holderPy, opLockPath, holdReadyPath], { stdio: 'ignore' });
  t.after(() => {
    try { holder.kill('SIGTERM'); } catch {}
    fs.rmSync(holdReadyPath, { force: true });
  });
  for (let i = 0; i < 100 && !fs.existsSync(holdReadyPath); i += 1) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  assert.equal(fs.existsSync(holdReadyPath), true, 'lock holder ready');

  const prevLockTimeout = process.env.COORD_FALLBACK_LOCK_TIMEOUT_MS;
  process.env.COORD_FALLBACK_LOCK_TIMEOUT_MS = '200';
  t.after(() => {
    if (prevLockTimeout === undefined) delete process.env.COORD_FALLBACK_LOCK_TIMEOUT_MS;
    else process.env.COORD_FALLBACK_LOCK_TIMEOUT_MS = prevLockTimeout;
  });

  const opStateFilePath = path.join(rt, 'operator_state.json');
  const opBytesBeforeLockTests = fs.readFileSync(opStateFilePath);

  const auditLock = await (
    await fetch(`${lockSrv.baseUrl}/api/audit-project-data?workspaceUri=${encodeURIComponent(`file://${proj}`)}`)
  ).json();
  const blockedByOpLock = await fetch(`${lockSrv.baseUrl}/api/audit-project-data/remove`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': lockSrv.token },
    body: JSON.stringify({ workspaceUri: `file://${proj}`, reportFingerprint: auditLock.reportFingerprint }),
  });
  assert.equal(blockedByOpLock.status, 409);
  const blockedBody = await blockedByOpLock.json();
  assert.match(blockedBody.error || '', /operator_state\.json\.lock/);
  assert.equal(Buffer.compare(fs.readFileSync(opStateFilePath), opBytesBeforeLockTests), 0, 'AC6: operator_state.json bytes unchanged on lock refusal');

  // Hold BOTH runtime.lock and operator_state.json.lock -> board removal must fail on runtime.lock first (proving runtime.lock -> operator_state.json.lock order).
  const rtHoldReadyPath = path.join(work, `hold-rt-ready-${Math.random().toString(16).slice(2, 8)}`);
  const rtHolder = spawn('python3', ['-c', holderPy, rtLockPath, rtHoldReadyPath], { stdio: 'ignore' });
  t.after(() => {
    try { rtHolder.kill('SIGTERM'); } catch {}
    fs.rmSync(rtHoldReadyPath, { force: true });
  });
  for (let i = 0; i < 100 && !fs.existsSync(rtHoldReadyPath); i += 1) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  assert.equal(fs.existsSync(rtHoldReadyPath), true, 'runtime.lock holder ready');

  const blockedByRtFirst = await fetch(`${lockSrv.baseUrl}/api/audit-project-data/remove`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': lockSrv.token },
    body: JSON.stringify({ workspaceUri: `file://${proj}`, reportFingerprint: auditLock.reportFingerprint }),
  });
  assert.equal(blockedByRtFirst.status, 409);
  const rtFirstBody = await blockedByRtFirst.json();
  assert.match(rtFirstBody.error || '', /runtime\.lock/);
  assert.doesNotMatch(rtFirstBody.error || '', /operator_state\.json\.lock/);
  assert.equal(Buffer.compare(fs.readFileSync(opStateFilePath), opBytesBeforeLockTests), 0, 'AC6: operator_state.json bytes unchanged when runtime.lock blocks first');

  rtHolder.kill('SIGTERM');
  await new Promise((resolve) => rtHolder.once('exit', resolve));
  holder.kill('SIGTERM');
  await new Promise((resolve) => holder.once('exit', resolve));

  // Now board removal acquires both runtime.lock and operator_state.json.lock, and unlocks both after.
  const okRm = await fetch(`${lockSrv.baseUrl}/api/audit-project-data/remove`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': lockSrv.token },
    body: JSON.stringify({ workspaceUri: `file://${proj}`, reportFingerprint: auditLock.reportFingerprint }),
  });
  assert.equal(okRm.status, 200);
  assert.deepEqual(locksObservedDuringRename, { [rtLockPath]: true, [opLockPath]: true });
  assert.deepEqual(checkLocksNonBlocking([rtLockPath, opLockPath]), { [rtLockPath]: false, [opLockPath]: false });

  // AC6 Part 2 (#279): CLI audit-project-data --remove isolated via runAuditCli processProbe seam.
  // Case 1 (AC1): synthetic unreadable cwd (EACCES) with empty cmdline refuses removal, leaves data intact, and releases locks.
  const uncertainProj = makeProject('cli-uncertain-cwd', 'acme-org/cli-uncertain-cwd');
  const uncertainRt = path.join(uncertainProj, '.agents', 'coordinator', 'runtime');
  const uncertainOpLock = path.join(uncertainRt, 'operator_state.json.lock');
  fs.writeFileSync(
    path.join(uncertainRt, 'operator_state.json'),
    JSON.stringify({ pausedIssues: {}, dismissedEscalations: { [`${SWARM_GONE}:board:9`]: true }, promotedPitfalls: {}, scorecardActions: {} }, null, 2)
  );
  fs.writeFileSync(uncertainOpLock, '');
  const uncertainAudit = board.auditProjectData(uncertainProj);
  const uncertainSnap = snapshotTree(uncertainProj);
  const cliUncertainRm = runCoordAuditCli(
    ['--repo-dir', uncertainProj, 'audit-project-data', '--remove', '--report-fingerprint', uncertainAudit.reportFingerprint, '--json'],
    buildCliSeamOpts({ extraProcsExpr: UNCERTAIN_CWD_PROC_EXPR })
  );
  assert.equal(cliUncertainRm.status, 2, cliUncertainRm.stderr || cliUncertainRm.stdout);
  const cliUncertainJson = JSON.parse(cliUncertainRm.stdout);
  assert.equal(cliUncertainJson.ok, false);
  assert.equal(cliUncertainJson.removed, false);
  assert.deepEqual(cliUncertainJson.copies, []);
  assert.match(cliUncertainJson.errors?.[0]?.message || '', /Cannot inspect process 4194305 working folder \(EACCES\); refusing removal\./);
  assert.deepEqual(snapshotTree(uncertainProj), uncertainSnap);
  const uncertainRtLock = path.join(uncertainRt, 'runtime.lock');
  assert.equal(fs.existsSync(uncertainRtLock), false);
  assert.deepEqual(checkLocksNonBlocking([uncertainRtLock, uncertainOpLock]), { [uncertainRtLock]: false, [uncertainOpLock]: false });

  // Case 2 (AC2): clean synthetic process list + operator_state.json.lock does NOT deadlock; both locks held during rename and released after exit.
  const cliProj = makeProject('cli-no-deadlock', 'acme-org/cli-no-deadlock');
  const cliRt = path.join(cliProj, '.agents', 'coordinator', 'runtime');
  const cliRtLock = path.join(cliRt, 'runtime.lock');
  const cliOpLock = path.join(cliRt, 'operator_state.json.lock');
  fs.writeFileSync(
    path.join(cliRt, 'operator_state.json'),
    JSON.stringify({ pausedIssues: {}, dismissedEscalations: { [`${SWARM_GONE}:board:9`]: true }, promotedPitfalls: {}, scorecardActions: {} }, null, 2)
  );
  fs.writeFileSync(cliOpLock, '');
  const cliAudit = board.auditProjectData(cliProj);
  const cliLockProbeOut = path.join(work, `cli-locks-${Math.random().toString(16).slice(2, 8)}.json`);
  t.after(() => fs.rmSync(cliLockProbeOut, { force: true }));
  const cliRm = runCoordAuditCli(
    ['--repo-dir', cliProj, 'audit-project-data', '--remove', '--report-fingerprint', cliAudit.reportFingerprint, '--json'],
    buildCliSeamOpts({
      extraOptsExpr:
        `ioHooks: { beforeRename() { const r = spawnSync('python3', ['-B', '-c', ${JSON.stringify(LOCK_CHECK_PY)}, ${JSON.stringify(cliRtLock)}, ${JSON.stringify(cliOpLock)}], { encoding: 'utf-8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } }); if (r.status !== 0) throw new Error(r.stderr); fs.writeFileSync(${JSON.stringify(cliLockProbeOut)}, r.stdout); } }`,
    })
  );
  assert.equal(cliRm.status, 0, cliRm.stderr || cliRm.stdout);
  const cliRmJson = JSON.parse(cliRm.stdout);
  assert.equal(cliRmJson.ok, true);
  assert.equal(cliRmJson.removed, true);
  assert.equal(cliRmJson.copies?.length, 1);
  assert.equal(fs.existsSync(cliRmJson.copies[0].copy), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(cliRt, 'operator_state.json'), 'utf-8')).dismissedEscalations, {});
  assert.deepEqual(JSON.parse(fs.readFileSync(cliLockProbeOut, 'utf-8')), { [cliRtLock]: true, [cliOpLock]: true });
  assert.deepEqual(checkLocksNonBlocking([cliRtLock, cliOpLock]), { [cliRtLock]: false, [cliOpLock]: false });

  // AC7 (Case 3): Default removeProjectData and CLI --remove still block when a non-overlapping live swarm exists.
  const liveCliProj = makeProject('cli-live-block', 'acme-org/cli-live-block');
  const liveCliRt = path.join(liveCliProj, '.agents', 'coordinator', 'runtime');
  const liveCliRtLock = path.join(liveCliRt, 'runtime.lock');
  const liveCliOpLock = path.join(liveCliRt, 'operator_state.json.lock');
  fs.writeFileSync(
    path.join(liveCliRt, 'board_ledger.jsonl'),
    [
      JSON.stringify({ ledgerFormat: 2, rows: 1, legacyImportedSlugs: [] }),
      JSON.stringify({ key: 'acme-org/orders-api#101', repoSlug: 'acme-org/orders-api', issue: 101, title: 'Foreign #101' }),
    ].join('\n') + '\n'
  );
  fs.writeFileSync(liveCliOpLock, '');
  const liveCliSwarmId = '88882222-2222-4222-8222-222222222222';
  const liveCliSwarmDir = path.join(TEST_HOME, '.gemini', 'host-app', 'brain', liveCliSwarmId);
  makeSwarm(liveCliSwarmId, liveCliProj, {
    title: 'Wave #55',
    members: {
      coordinator: { conversation_id: liveCliSwarmId, role: 'coordinator', killed: false },
      'dev-55': { conversation_id: '55551111-1111-4111-8111-111111111111', role: 'dev', killed: false },
    },
  });
  t.after(() => fs.rmSync(liveCliSwarmDir, { recursive: true, force: true }));

  const liveCliAudit = board.auditProjectData(liveCliProj);
  const defaultCallRes = board.removeProjectData(liveCliProj, {
    reportFingerprint: liveCliAudit.reportFingerprint,
    processProbe: cleanProcesses,
  });
  assert.equal(defaultCallRes.ok, false);
  assert.match(defaultCallRes.errors?.[0]?.message || '', /live swarm/i);

  const liveCliSnap = snapshotTree(liveCliProj);
  const liveProbeMarker = path.join(work, `live-probe-${Math.random().toString(16).slice(2, 8)}.flag`);
  t.after(() => fs.rmSync(liveProbeMarker, { force: true }));
  const cliLiveRm = runCoordAuditCli(
    ['--repo-dir', liveCliProj, 'audit-project-data', '--remove', '--report-fingerprint', liveCliAudit.reportFingerprint, '--json'],
    buildCliSeamOpts({ probeMarkerPath: liveProbeMarker })
  );
  assert.equal(cliLiveRm.status, 2, cliLiveRm.stderr || cliLiveRm.stdout);
  assert.equal(fs.existsSync(liveProbeMarker), true);
  const cliLiveJson = JSON.parse(cliLiveRm.stdout);
  assert.equal(cliLiveJson.ok, false);
  assert.equal(cliLiveJson.removed, false);
  assert.deepEqual(cliLiveJson.copies, []);
  assert.match(cliLiveJson.errors?.[0]?.message || '', /live swarm/i);
  assert.deepEqual(snapshotTree(liveCliProj), liveCliSnap);
  assert.equal(fs.existsSync(liveCliRtLock), false);
  assert.deepEqual(checkLocksNonBlocking([liveCliRtLock, liveCliOpLock]), { [liveCliRtLock]: false, [liveCliOpLock]: false });
});

test('Ticket #287 AC7..AC10: boardAuditProjectData and boardRemoveProjectData apply withHostProjects for other-project, own-project, workingElsewhere, and unknown-project live swarms', async (t) => {
  const { checkProjectRuntimeLiveness } = await import(
    path.join(BOARD_DIR, 'lib', 'project_audit_remove.mjs')
  );

  const hostAnswer = (folder, slug, rootId) => ({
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
  });

  const primedLookup = async (map) => {
    const lookup = board.createConversationLookup({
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
  };

  const projA = makeProject('host-place-a', 'acme-org/host-place-a');
  const projB = makeProject('host-place-b', 'acme-org/host-place-b');
  const extDir = path.join(work, `ext-287-${Math.random().toString(16).slice(2, 8)}`);
  fs.mkdirSync(extDir, { recursive: true });
  const rtA = path.join(projA, '.agents', 'coordinator', 'runtime');
  const ledgerA = path.join(rtA, 'board_ledger.jsonl');

  const seedLedger = (foreignRows) => {
    fs.writeFileSync(
      path.join(rtA, 'transitions.jsonl'),
      `${JSON.stringify({ seq: 1, ts: '2026-12-01T10:00:00Z', issue: 42, event: 'PLAN_APPROVED' })}\n`
    );
    const rows = [
      JSON.stringify({ ledgerFormat: 2, rows: 1 + foreignRows.length, legacyImportedSlugs: [] }),
      JSON.stringify({ key: 'acme-org/host-place-a#42', repoSlug: 'acme-org/host-place-a', issue: 42, title: 'Own #42', gate: 2, steps: 4 }),
      ...foreignRows.map((r) => JSON.stringify(r)),
    ];
    fs.writeFileSync(ledgerA, `${rows.join('\n')}\n`);
    board.invalidateStateSnapshotCache();
  };

  // AC7 & AC8: Live swarm with empty inferred repoRoot host-placed to OTHER project (projB) does NOT block cleanup on projA.
  await t.test('AC7 & AC8: live swarm host-placed to another project does not block audit or removal', async (st) => {
    seedLedger([{ key: 'acme-org/orders-api#901', repoSlug: 'acme-org/orders-api', issue: 901, title: 'Foreign #901' }]);
    const swarmB = '91911111-1111-4111-8111-111111111111';
    const swarmBDir = path.join(TEST_HOME, '.gemini', 'host-app', 'brain', swarmB);
    makeSwarm(swarmB, '', {
      title: 'Other Project Startup Wave',
      members: {
        coordinator: { conversation_id: swarmB, role: 'coordinator', killed: false },
        'dev-19': { conversation_id: '91911112-1111-4111-8111-111111111111', role: 'dev', killed: false },
      },
      msgs: [{ seq: 1, ts: '2026-12-01T10:00:00Z', agent: 'coordinator', kind: 'brief', text: '[#19] @dev-19 Start Gate A' }],
    });
    st.after(() => {
      fs.rmSync(swarmBDir, { recursive: true, force: true });
      board.invalidateStateSnapshotCache();
    });

    const convLookup = await primedLookup({
      [swarmB]: hostAnswer(projB, 'acme-org/host-place-b', swarmB),
    });
    // Exercise production fallback to setConversationLookup / getActiveConversationLookup()
    // when stateOpts.convLookup is omitted.
    board.setConversationLookup(convLookup);
    st.after(() => board.setConversationLookup(null));
    const srv = await startTestBoardServer({
      boundRepoRoot: projA,
      stateOpts: { noRefresh: true },
      auditOpts: { processProbe: cleanProcesses, now: fixedClock() },
    });
    st.after(() => srv.close());

    const getRes = await fetch(
      `${srv.baseUrl}/api/audit-project-data?workspaceUri=${encodeURIComponent(`file://${projA}`)}`
    );
    assert.equal(getRes.status, 200);
    const getBody = await getRes.json();
    assert.equal(getBody.ok, true);
    assert.equal(getBody.liveSwarmActive, false, `unexpected liveSwarmError: ${getBody.liveSwarmError}`);
    assert.equal(getBody.liveSwarmError, '');
    assert.equal(getBody.counts.historyRows, 1);

    const rmRes = await fetch(`${srv.baseUrl}/api/audit-project-data/remove`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': srv.token },
      body: JSON.stringify({
        workspaceUri: `file://${projA}`,
        reportFingerprint: getBody.reportFingerprint,
      }),
    });
    assert.equal(rmRes.status, 200);
    const rmBody = await rmRes.json();
    assert.equal(rmBody.ok, true);
    assert.equal(rmBody.removed, true);
    const remaining = fs.readFileSync(ledgerA, 'utf-8');
    assert.doesNotMatch(remaining, /orders-api#901/);
    assert.match(remaining, /host-place-a#42/);
  });

  // AC7 & AC9: Live swarm with empty inferred repoRoot host-placed to THIS project (projA) uses normal live/non-overlapping checks.
  await t.test('AC7 & AC9: live swarm host-placed to this project uses non-overlapping ticket checks instead of unknown-project refusal', async (st) => {
    seedLedger([{ key: 'acme-org/orders-api#902', repoSlug: 'acme-org/orders-api', issue: 902, title: 'Foreign #902' }]);
    const swarmA = '92921111-1111-4111-8111-111111111111';
    const swarmADir = path.join(TEST_HOME, '.gemini', 'host-app', 'brain', swarmA);
    makeSwarm(swarmA, '', {
      title: 'Own Project Startup Wave',
      members: {
        coordinator: { conversation_id: swarmA, role: 'coordinator', killed: false },
        'dev-77': { conversation_id: '92921112-1111-4111-8111-111111111111', role: 'dev', killed: false },
      },
      msgs: [{ seq: 1, ts: '2026-12-01T10:00:00Z', agent: 'coordinator', kind: 'brief', text: '[#77] @dev-77 Start Gate A' }],
    });
    st.after(() => {
      fs.rmSync(swarmADir, { recursive: true, force: true });
      board.invalidateStateSnapshotCache();
    });

    const convLookup = await primedLookup({
      [swarmA]: hostAnswer(projA, 'acme-org/host-place-a', swarmA),
    });
    const srv = await startTestBoardServer({
      boundRepoRoot: projA,
      stateOpts: { convLookup, noRefresh: true },
      auditOpts: { processProbe: cleanProcesses, now: fixedClock() },
    });
    st.after(() => srv.close());

    // Passing swarmId of the host-placed live swarm must not fail scope check with 403.
    const getNonOverlap = await fetch(
      `${srv.baseUrl}/api/audit-project-data?workspaceUri=${encodeURIComponent(`file://${projA}`)}&swarmId=${encodeURIComponent(swarmA)}`
    );
    assert.equal(getNonOverlap.status, 200);
    const bodyNonOverlap = await getNonOverlap.json();
    assert.equal(bodyNonOverlap.ok, true);
    assert.equal(bodyNonOverlap.liveSwarmActive, false, `unexpected liveSwarmError: ${bodyNonOverlap.liveSwarmError}`);
    assert.doesNotMatch(bodyNonOverlap.liveSwarmError || '', /unknown project folder/i);

    const rmNonOverlap = await fetch(`${srv.baseUrl}/api/audit-project-data/remove`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': srv.token },
      body: JSON.stringify({
        workspaceUri: `file://${projA}`,
        swarmId: swarmA,
        reportFingerprint: bodyNonOverlap.reportFingerprint,
      }),
    });
    assert.equal(rmNonOverlap.status, 200);
    const rmNonOverlapBody = await rmNonOverlap.json();
    assert.equal(rmNonOverlapBody.ok, true);
    assert.equal(rmNonOverlapBody.removed, true);
    assert.doesNotMatch(fs.readFileSync(ledgerA, 'utf-8'), /orders-api#902/);

    // Now seed an overlapping un-evidenced row for #77 (active on dev-77): must block on overlap, NOT unknown project.
    seedLedger([{ key: 'acme-org/host-place-a#77', repoSlug: 'acme-org/host-place-a', issue: 77, title: 'Active #77' }]);
    const snapBeforeOverlap = snapshotTree(projA);
    const getOverlap = await fetch(
      `${srv.baseUrl}/api/audit-project-data?workspaceUri=${encodeURIComponent(`file://${projA}`)}&swarmId=${encodeURIComponent(swarmA)}`
    );
    assert.equal(getOverlap.status, 200);
    const bodyOverlap = await getOverlap.json();
    assert.equal(bodyOverlap.liveSwarmActive, true);
    assert.doesNotMatch(bodyOverlap.liveSwarmError, /unknown project folder/i);
    assert.match(bodyOverlap.liveSwarmError, /#77/);

    const rmOverlap = await fetch(`${srv.baseUrl}/api/audit-project-data/remove`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': srv.token },
      body: JSON.stringify({
        workspaceUri: `file://${projA}`,
        swarmId: swarmA,
        reportFingerprint: bodyOverlap.reportFingerprint,
      }),
    });
    assert.equal(rmOverlap.status, 409);
    assert.deepEqual(snapshotTree(projA), snapBeforeOverlap);
  });

  // AC10a: Live swarm marked workingElsewhere still has no known project folder and MUST block cleanup fail-closed.
  await t.test('AC10a: live swarm marked workingElsewhere still blocks cleanup fail-closed and keeps history row', async (st) => {
    seedLedger([{ key: 'acme-org/orders-api#903', repoSlug: 'acme-org/orders-api', issue: 903, title: 'Foreign #903' }]);
    const swarmExt = '93931111-1111-4111-8111-111111111111';
    const swarmExtDir = path.join(TEST_HOME, '.gemini', 'host-app', 'brain', swarmExt);
    makeSwarm(swarmExt, '', {
      title: 'External Scratch Swarm',
      members: {
        coordinator: { conversation_id: swarmExt, role: 'coordinator', killed: false },
        'dev-701': { conversation_id: '93931112-1111-4111-8111-111111111111', role: 'dev', killed: false },
      },
      msgs: [{ seq: 1, ts: '2026-12-01T10:00:00Z', agent: 'coordinator', kind: 'brief', text: `[#701] @dev-701 WORKSPACE_PATH: ${extDir}` }],
    });
    st.after(() => {
      fs.rmSync(swarmExtDir, { recursive: true, force: true });
      board.invalidateStateSnapshotCache();
    });

    const convLookup = await primedLookup({
      [swarmExt]: hostAnswer(projA, 'acme-org/host-place-a', swarmExt),
    });
    const srv = await startTestBoardServer({
      boundRepoRoot: projA,
      stateOpts: { convLookup, noRefresh: true },
      auditOpts: { processProbe: cleanProcesses, now: fixedClock() },
    });
    st.after(() => srv.close());

    const snapBefore = snapshotTree(projA);
    const getRes = await fetch(
      `${srv.baseUrl}/api/audit-project-data?workspaceUri=${encodeURIComponent(`file://${projA}`)}`
    );
    assert.equal(getRes.status, 200);
    const getBody = await getRes.json();
    assert.equal(getBody.ok, true);
    assert.equal(getBody.liveSwarmActive, true, 'workingElsewhere live swarm must block cleanup fail-closed');
    assert.match(getBody.liveSwarmError, /unknown project folder/i);

    const rmRes = await fetch(`${srv.baseUrl}/api/audit-project-data/remove`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': srv.token },
      body: JSON.stringify({
        workspaceUri: `file://${projA}`,
        reportFingerprint: getBody.reportFingerprint,
      }),
    });
    assert.equal(rmRes.status, 409);
    const rmBody = await rmRes.json();
    assert.equal(rmBody.ok, false);
    assert.equal(rmBody.removed, false);
    assert.match(rmBody.error || '', /unknown project folder/i);
    assert.match(fs.readFileSync(ledgerA, 'utf-8'), /orders-api#903/);
    assert.deepEqual(snapshotTree(projA), snapBefore);

    // Direct checkProjectRuntimeLiveness contract: workingElsewhere still fails closed when repoRoot is empty.
    const directRes = checkProjectRuntimeLiveness(projA, 'acme-org/host-place-a', {
      allowNonOverlappingLiveSwarm: true,
      swarms: [
        {
          id: swarmExt,
          isLocalBoard: false,
          isLive: true,
          repoRoot: '',
          workingElsewhere: true,
        },
      ],
      auditReport: { historyRows: [], dismissedBanners: [] },
    });
    assert.equal(directRes.ok, false);
    assert.equal(directRes.kind, 'live_swarm');
    assert.match(directRes.error, /unknown project folder/i);
  });

  // AC10b: Live swarm with NO known project folder after host placement STILL blocks cleanup fail-closed.
  await t.test('AC10b: live swarm with no known folder after host placement still blocks cleanup fail-closed', async (st) => {
    seedLedger([{ key: 'acme-org/orders-api#904', repoSlug: 'acme-org/orders-api', issue: 904, title: 'Foreign #904' }]);
    const swarmUnk = '94941111-1111-4111-8111-111111111111';
    const swarmUnkDir = path.join(TEST_HOME, '.gemini', 'host-app', 'brain', swarmUnk);
    makeSwarm(swarmUnk, '', {
      title: 'Truly Unknown Swarm',
      members: {
        coordinator: { conversation_id: swarmUnk, role: 'coordinator', killed: false },
        'dev-88': { conversation_id: '94941112-1111-4111-8111-111111111111', role: 'dev', killed: false },
      },
      msgs: [{ seq: 1, ts: '2026-12-01T10:00:00Z', agent: 'coordinator', kind: 'brief', text: '[#88] @dev-88 Start' }],
    });
    st.after(() => {
      fs.rmSync(swarmUnkDir, { recursive: true, force: true });
      board.invalidateStateSnapshotCache();
    });

    const convLookup = await primedLookup({});
    const srv = await startTestBoardServer({
      boundRepoRoot: projA,
      stateOpts: { convLookup, noRefresh: true },
      auditOpts: { processProbe: cleanProcesses, now: fixedClock() },
    });
    st.after(() => srv.close());

    const snapBefore = snapshotTree(projA);
    const getRes = await fetch(
      `${srv.baseUrl}/api/audit-project-data?workspaceUri=${encodeURIComponent(`file://${projA}`)}`
    );
    assert.equal(getRes.status, 200);
    const getBody = await getRes.json();
    assert.equal(getBody.liveSwarmActive, true);
    assert.match(getBody.liveSwarmError, /unknown project folder/i);

    const rmRes = await fetch(`${srv.baseUrl}/api/audit-project-data/remove`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': srv.token },
      body: JSON.stringify({
        workspaceUri: `file://${projA}`,
        reportFingerprint: getBody.reportFingerprint,
      }),
    });
    assert.equal(rmRes.status, 409);
    const rmBody = await rmRes.json();
    assert.equal(rmBody.ok, false);
    assert.equal(rmBody.removed, false);
    assert.match(rmBody.error || '', /unknown project folder/i);
    assert.deepEqual(snapshotTree(projA), snapBefore);
  });

  // Round 1 B1 & B2 cleanup regressions: relative /tmp/ text, web URL /workspace/, quoted spaced host folder,
  // and late 17th worker with host path >24 steps ago must all block removal (409) and preserve overlapping #701.
  await t.test('Round 1 B1 & B2: relative /tmp/, URL /workspace/, quoted spaced host folder, and late 17th worker protect overlapping #701 from removal', async (st) => {
    const checkOverlapProtected = async (targetProj, slug, swarmId, members, msgs, workerSteps = null) => {
      const rt = path.join(targetProj, '.agents', 'coordinator', 'runtime');
      const ledger = path.join(rt, 'board_ledger.jsonl');
      fs.writeFileSync(
        ledger,
        [
          JSON.stringify({ ledgerFormat: 2, rows: 1, legacyImportedSlugs: [] }),
          JSON.stringify({ key: `${slug}#701`, repoSlug: slug, issue: 701, title: 'Active #701' }),
        ].join('\n') + '\n'
      );
      const swarmDir = path.join(TEST_HOME, '.gemini', 'host-app', 'brain', swarmId);
      makeSwarm(swarmId, '', { title: 'Protected Overlap Wave', members, msgs });
      const extraDirs = [swarmDir];
      if (workerSteps) {
        const logDir = path.join(TEST_HOME, '.gemini', 'host-app', 'brain', workerSteps.convId, '.system_generated', 'logs');
        fs.mkdirSync(logDir, { recursive: true });
        fs.writeFileSync(
          path.join(logDir, 'transcript.jsonl'),
          `${workerSteps.steps.map((s, i) => JSON.stringify({ step_index: i, created_at: '2026-12-01T10:00:05Z', ...s })).join('\n')}\n`
        );
        extraDirs.push(path.join(TEST_HOME, '.gemini', 'host-app', 'brain', workerSteps.convId));
      }
      const cleanupDirs = () => {
        for (const d of extraDirs) fs.rmSync(d, { recursive: true, force: true });
        board.invalidateStateSnapshotCache();
      };
      try {
        board.invalidateStateSnapshotCache();
        const convLookup = await primedLookup({ [swarmId]: hostAnswer(targetProj, slug, swarmId) });
        const srv = await startTestBoardServer({
          boundRepoRoot: targetProj,
          stateOpts: { convLookup, noRefresh: true },
          auditOpts: { processProbe: cleanProcesses, now: fixedClock() },
        });
        try {
          const snapBefore = snapshotTree(targetProj);
          const getRes = await fetch(
            `${srv.baseUrl}/api/audit-project-data?workspaceUri=${encodeURIComponent(`file://${targetProj}`)}`
          );
          assert.equal(getRes.status, 200);
          const getBody = await getRes.json();
          assert.equal(getBody.liveSwarmActive, true, `overlap #701 must block audit for ${swarmId}`);
          assert.match(getBody.liveSwarmError, /#701/);

          const rmRes = await fetch(`${srv.baseUrl}/api/audit-project-data/remove`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': srv.token },
            body: JSON.stringify({
              workspaceUri: `file://${targetProj}`,
              reportFingerprint: getBody.reportFingerprint,
            }),
          });
          assert.equal(rmRes.status, 409, `overlap #701 must return 409 for ${swarmId}`);
          assert.deepEqual(snapshotTree(targetProj), snapBefore);
        } finally {
          await srv.close();
        }
      } finally {
        cleanupDirs();
      }
    };

    // B1a: relative tests/tmp/example.js
    await checkOverlapProtected(
      projA,
      'acme-org/host-place-a',
      '95951111-1111-4111-8111-111111111111',
      {
        coordinator: { conversation_id: '95951111-1111-4111-8111-111111111111', role: 'coordinator', killed: false },
        'dev-701': { conversation_id: '95951112-1111-4111-8111-111111111111', role: 'dev', killed: false },
      },
      [{ seq: 1, ts: '2026-12-01T10:00:00Z', agent: 'coordinator', kind: 'brief', text: '[#701] @dev-701 Look at tests/tmp/example.js' }]
    );

    // B1b: web URL https://example.com/workspace/docs
    await checkOverlapProtected(
      projA,
      'acme-org/host-place-a',
      '95952111-1111-4111-8111-111111111111',
      {
        coordinator: { conversation_id: '95952111-1111-4111-8111-111111111111', role: 'coordinator', killed: false },
        'dev-701': { conversation_id: '95952112-1111-4111-8111-111111111111', role: 'dev', killed: false },
      },
      [{ seq: 1, ts: '2026-12-01T10:00:00Z', agent: 'coordinator', kind: 'brief', text: '[#701] @dev-701 See https://example.com/workspace/docs' }]
    );

    // B1c: quoted host folder containing a space ("host app")
    const spacedProj = makeProject('host app', 'acme-org/host-app');
    await checkOverlapProtected(
      spacedProj,
      'acme-org/host-app',
      '95953111-1111-4111-8111-111111111111',
      {
        coordinator: { conversation_id: '95953111-1111-4111-8111-111111111111', role: 'coordinator', killed: false },
        'dev-701': { conversation_id: '95953112-1111-4111-8111-111111111111', role: 'dev', killed: false },
      },
      [{ seq: 1, ts: '2026-12-01T10:00:00Z', agent: 'coordinator', kind: 'brief', text: `[#701] @dev-701 WORKSPACE_PATH: "${spacedProj}"` }]
    );

    // B2: external brief + late 17th worker (after 15 killed workers) whose host path is >24 steps ago.
    const lateMembers = {
      coordinator: { conversation_id: '95954111-1111-4111-8111-111111111111', role: 'coordinator', killed: false },
    };
    for (let i = 1; i <= 15; i++) {
      const hex = String(i).padStart(4, '0');
      lateMembers[`dev-${i}`] = { conversation_id: `95954200-${hex}-4111-8111-111111111111`, role: 'dev', killed: true };
    }
    const lateConv = '95954999-1111-4111-8111-111111111111';
    lateMembers['dev-701'] = { conversation_id: lateConv, role: 'dev', killed: false };
    await checkOverlapProtected(
      projA,
      'acme-org/host-place-a',
      '95954111-1111-4111-8111-111111111111',
      lateMembers,
      [{ seq: 1, ts: '2026-12-01T10:00:00Z', agent: 'coordinator', kind: 'brief', text: `[#701] @dev-701 temp WORKSPACE_PATH: ${extDir}` }],
      {
        convId: lateConv,
        steps: [
          { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { Path: path.join(projA, 'src', 'index.mjs') } }] },
          ...Array.from({ length: 25 }, () => ({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_board', args: {} }] })),
        ],
      }
    );

    // Round 2 B1a: URL query string ?next=/workspace/docs must not drop overlap protection.
    await checkOverlapProtected(
      projA,
      'acme-org/host-place-a',
      '95955111-1111-4111-8111-111111111111',
      {
        coordinator: { conversation_id: '95955111-1111-4111-8111-111111111111', role: 'coordinator', killed: false },
        'dev-701': { conversation_id: '95955112-1111-4111-8111-111111111111', role: 'dev', killed: false },
      },
      [{ seq: 1, ts: '2026-12-01T10:00:00Z', agent: 'coordinator', kind: 'brief', text: '[#701] @dev-701 See https://example.org/?next=/workspace/docs' }]
    );

    // Round 2 B1b: local file:// URI of host project alongside external temp= must protect overlapping #701.
    await checkOverlapProtected(
      projA,
      'acme-org/host-place-a',
      '95956111-1111-4111-8111-111111111111',
      {
        coordinator: { conversation_id: '95956111-1111-4111-8111-111111111111', role: 'coordinator', killed: false },
        'dev-701': { conversation_id: '95956112-1111-4111-8111-111111111111', role: 'dev', killed: false },
      },
      [{ seq: 1, ts: '2026-12-01T10:00:00Z', agent: 'coordinator', kind: 'brief', text: `[#701] @dev-701 Working at file://${projA} temp=${extDir}` }]
    );

    // Round 2 B5: old read in projB + 25 pathless steps + recent write in projA must place swarm in projA and return 409.
    const r2b5Conv = '95958112-1111-4111-8111-111111111111';
    await checkOverlapProtected(
      projA,
      'acme-org/host-place-a',
      '95958111-1111-4111-8111-111111111111',
      {
        coordinator: { conversation_id: '95958111-1111-4111-8111-111111111111', role: 'coordinator', killed: false },
        'dev-701': { conversation_id: r2b5Conv, role: 'dev', killed: false },
      },
      [],
      {
        convId: r2b5Conv,
        steps: [
          { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file', args: { Path: path.join(projB, 'README.md') } }] },
          ...Array.from({ length: 25 }, () => ({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_board', args: {} }] })),
          { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'write_file', args: { Path: path.join(projA, 'src', 'recent.mjs') } }] },
        ],
      }
    );

    // Round 3 B1: plain checkout A before file:// URI for checkout B must select A and return 409 on cleanup in A.
    await checkOverlapProtected(
      projA,
      'acme-org/host-place-a',
      '95959111-1111-4111-8111-111111111111',
      {
        coordinator: { conversation_id: '95959111-1111-4111-8111-111111111111', role: 'coordinator', killed: false },
        'dev-701': { conversation_id: '95959112-1111-4111-8111-111111111111', role: 'dev', killed: false },
      },
      [{ seq: 1, ts: '2026-12-01T10:00:00Z', agent: 'coordinator', kind: 'brief', text: `[#701] @dev-701 Working in ${projA} see file://${projB}/notes.txt` }]
    );

    // Round 3 B2: web URL query containing a .coord-worktrees checkout for projB must not move wave out of projA (409 in A).
    const coordWtB = path.join(work, '.coord-worktrees', `wt-b-${Math.random().toString(16).slice(2, 8)}`);
    fs.mkdirSync(path.join(coordWtB, '.git'), { recursive: true });
    fs.writeFileSync(
      path.join(coordWtB, '.git', 'config'),
      '[remote "origin"]\n\turl = https://github.com/acme-org/host-place-b.git\n'
    );
    await checkOverlapProtected(
      projA,
      'acme-org/host-place-a',
      '9595a111-1111-4111-8111-111111111111',
      {
        coordinator: { conversation_id: '9595a111-1111-4111-8111-111111111111', role: 'coordinator', killed: false },
        'dev-701': { conversation_id: '9595a112-1111-4111-8111-111111111111', role: 'dev', killed: false },
      },
      [{ seq: 1, ts: '2026-12-01T10:00:00Z', agent: 'coordinator', kind: 'brief', text: `[#701] @dev-701 See https://example.org/?next=${coordWtB}` }]
    );
  });
});
