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
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BOARD_DIR = path.join(REPO_ROOT, 'sidecars', 'board');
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
    closeDataNotice: () => {},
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
    `${escSrc}\n${apiFetchSrc}\n${noticeSrc}\n${modalSrc}\nthis.__app = { ui, renderDataWarnings, openAuditCleanupModal, closeAuditCleanupModal };`,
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
      'dev-1': { conversation_id: '22222222-2222-4222-8222-222222222222', role: 'dev', killed: false, wake_mode: 'working' },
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
