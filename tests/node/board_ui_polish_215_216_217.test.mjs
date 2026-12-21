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

import './_isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  parseWorkerNameIssues,
  parseWorkerNameNumbers,
} from '../../sidecars/board/lib/gates.mjs';
import {
  extractBriefBoldTitle,
  isBoilerplateBriefHeading,
  truncateWorkLaneTitle,
} from '../../sidecars/board/lib/workstreams.mjs';
import {
  WORKSTREAM_ID_BASE,
  auditProjectData,
  parseWorkerNameWorkstream,
} from '../../sidecars/board/lib/project_audit.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BOARD_DIR = path.join(REPO_ROOT, 'sidecars', 'board');

function makeClassList(initial = []) {
  const set = new Set(initial);
  return {
    add(...names) {
      for (const n of names) set.add(n);
    },
    remove(...names) {
      for (const n of names) set.delete(n);
    },
    toggle(name, force) {
      if (force === undefined) {
        if (set.has(name)) {
          set.delete(name);
          return false;
        }
        set.add(name);
        return true;
      }
      if (force) set.add(name);
      else set.delete(name);
      return Boolean(force);
    },
    contains(name) {
      return set.has(name);
    },
  };
}

function makeControl({ tag = 'button', attrs = {}, checked = false, disabled = false, text = '' } = {}) {
  const listeners = new Map();
  const el = {
    tagName: tag.toUpperCase(),
    attrs: { ...attrs },
    checked,
    disabled,
    textContent: text,
    style: {},
    classList: makeClassList(),
    getAttribute(name) {
      return Object.hasOwn(this.attrs, name) ? this.attrs[name] : null;
    },
    setAttribute(name, val) {
      this.attrs[name] = String(val);
    },
    addEventListener(type, fn) {
      const list = listeners.get(type) || [];
      list.push(fn);
      listeners.set(type, list);
    },
    async click() {
      if (this.disabled) return;
      for (const fn of listeners.get('click') || []) {
        await fn({ target: this });
      }
    },
    async toggle(nextChecked) {
      this.checked = Boolean(nextChecked);
      for (const fn of listeners.get('change') || []) {
        await fn({ target: this });
      }
    },
  };
  return el;
}

function parseModalControls(html) {
  const controls = [];
  const tagRe = /<(button|input)\b([^>]*)>([^<]*)/gi;
  let m;
  while ((m = tagRe.exec(html)) !== null) {
    const tag = m[1].toLowerCase();
    const attrStr = m[2] || '';
    const innerText = (m[3] || '').trim();
    const attrs = {};
    const attrRe = /([a-zA-Z0-9_-]+)(?:\s*=\s*"([^"]*)")?/g;
    let am;
    while ((am = attrRe.exec(attrStr)) !== null) {
      attrs[am[1]] = am[2] ?? '';
    }
    controls.push(
      makeControl({
        tag,
        attrs,
        checked: Object.hasOwn(attrs, 'checked'),
        disabled: Object.hasOwn(attrs, 'disabled'),
        text: innerText,
      })
    );
  }
  return controls;
}

function makeMiniBox(id) {
  let html = '';
  let controls = [];
  return {
    id,
    dataset: {},
    classList: makeClassList(['hidden']),
    get innerHTML() {
      return html;
    },
    set innerHTML(val) {
      html = String(val ?? '');
      controls = parseModalControls(html);
    },
    querySelectorAll(selector) {
      const match = /^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]$/.exec(selector);
      if (!match) return [];
      const [, attr, expected] = match;
      return controls.filter((c) => {
        const v = c.getAttribute(attr);
        if (v === null) return false;
        return expected === undefined ? true : v === expected;
      });
    },
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    },
  };
}

function makeTempGitRepo(t, slug = 'acme-org/demo-repo') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-polish-215-217-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['remote', 'add', 'origin', `https://github.com/${slug}.git`], { cwd: dir });
  const rt = path.join(dir, '.agents', 'coordinator', 'runtime');
  fs.mkdirSync(rt, { recursive: true });
  return { dir, rt, slug };
}

// ---------------------------------------------------------------------------
// Issue #215: Board UI cleanup modal copy, timestamps, Select all / Clear
// ---------------------------------------------------------------------------

test('#215: auditProjectData exposes lastSeenAtMs and cleanup modal renders plain-English copy, timestamps, Select all/Clear, and empty hint', async (t) => {
  const { dir, rt, slug } = makeTempGitRepo(t, 'acme-org/cleanup-ui');
  const seenMs1 = Date.UTC(2026, 10, 14, 15, 30, 0); // 2026-11-14
  const seenMs2 = Date.UTC(2026, 11, 2, 9, 0, 0); // 2026-12-02
  const longTitle =
    'Refactor long legacy coordinator cleanup pipeline title that exceeds eighty characters in total display width';

  fs.writeFileSync(
    path.join(rt, 'board_ledger.jsonl'),
    [
      JSON.stringify({ ledgerFormat: 2, rows: 3, legacyImportedSlugs: [] }),
      JSON.stringify({
        key: `${slug}#${WORKSTREAM_ID_BASE + 1}`,
        repoSlug: slug,
        issue: WORKSTREAM_ID_BASE + 1,
        workstreamSlug: 'alpha-lane',
        title: longTitle,
        updatedAtMs: seenMs1,
      }),
      JSON.stringify({
        key: `${slug}#${WORKSTREAM_ID_BASE + 2}`,
        repoSlug: slug,
        issue: WORKSTREAM_ID_BASE + 2,
        workstreamSlug: 'beta-lane',
        title: 'Beta cleanup task',
        changedAtMs: seenMs2,
      }),
      JSON.stringify({
        key: 'other-org/other-repo#99',
        repoSlug: 'other-org/other-repo',
        issue: 99,
        title: 'Foreign ticket',
        updatedAtMs: seenMs1,
      }),
    ].join('\n') + '\n'
  );

  const report = auditProjectData(dir, { swarms: [] });
  assert.equal(report.ok, true);
  assert.equal(report.hasFindings, true);

  const foreignRow = report.historyRows.find((r) => r.reasonCode === 'another_project');
  assert.equal(foreignRow?.lastSeenAtMs, seenMs1);
  const alphaRow = report.historyRows.find((r) => r.workstreamSlug === 'alpha-lane');
  assert.equal(alphaRow?.lastSeenAtMs, seenMs1);
  const betaRow = report.historyRows.find((r) => r.workstreamSlug === 'beta-lane');
  assert.equal(betaRow?.lastSeenAtMs, seenMs2);

  // Mount header.js in a sandbox with optional-only report (0 auto rows, 2 workLanes, 2 scorecardMarks).
  const modalBox = makeMiniBox('audit-cleanup-modal');
  const backdropBox = makeMiniBox('audit-cleanup-modal-backdrop');
  const headerSrc = fs.readFileSync(path.join(BOARD_DIR, 'ui', 'header.js'), 'utf-8');
  const sandbox = {
    console,
    Date,
    Set,
    Map,
    Array,
    Number,
    String,
    Boolean,
    JSON,
    URLSearchParams,
    ui: { demoMode: false, selectedSwarmId: '', workspaceUri: '', workspaceUris: [] },
    window: { sidecar: {} },
    document: {
      getElementById(id) {
        if (id === 'audit-cleanup-modal') return modalBox;
        if (id === 'audit-cleanup-modal-backdrop') return backdropBox;
        return null;
      },
      addEventListener() {},
    },
    esc: (s) =>
      String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;'),
    apiFetch: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ...report,
        historyRows: report.historyRows.filter((r) => r.reasonCode === 'unknown_work_lane'),
        dismissedBanners: [],
        scorecardMarks: [
          { field: 'promotedPitfalls', key: 'mark-1', reasonCode: 'in_old_shared_file', reason: 'old' },
          { field: 'scorecardActions', key: 'mark-2', reasonCode: 'in_old_shared_file', reason: 'old' },
        ],
      }),
    }),
    pollAll: async () => {},
  };
  vm.createContext(sandbox);
  vm.runInContext(headerSrc, sandbox);

  await sandbox.openAuditCleanupModal();

  // Plain-English intro & updated headings/subtitles.
  assert.match(modalBox.innerHTML, /local board history/i);
  assert.match(modalBox.innerHTML, /backup/i);
  assert.match(modalBox.innerHTML, /Git branches, commits, and GitHub issues or pull requests are never modified/i);
  assert.match(modalBox.innerHTML, /Unmatched history rows \(0\)/);
  assert.match(modalBox.innerHTML, /Unmatched non-issue work lanes \(2\)/);
  assert.match(modalBox.innerHTML, /Stale dismissed notices \(0\)/);
  assert.match(modalBox.innerHTML, /Legacy shared scorecard marks \(2\)/);
  assert.doesNotMatch(modalBox.innerHTML, /History rows with no evidence/);
  assert.doesNotMatch(modalBox.innerHTML, /Named work lanes not in swarm records/);

  // Last-seen dates rendered concisely in UTC ISO date format.
  assert.match(modalBox.innerHTML, /Last seen 2026-11-14/);
  assert.match(modalBox.innerHTML, /Last seen 2026-12-02/);

  // Long title is truncated cleanly with ellipsis.
  assert.ok(!modalBox.innerHTML.includes(longTitle), 'expected long row title to be truncated in modal');
  assert.match(modalBox.innerHTML, /Refactor long legacy coordinator cleanup pipeline.*…/);

  // Empty selection: button disabled + helper text shown.
  let confirmBtn = modalBox.querySelector('[data-audit-confirm]');
  assert.equal(confirmBtn.disabled, true);
  assert.equal(confirmBtn.textContent, 'Remove 0 items (backup first)');
  assert.match(modalBox.innerHTML, /Select at least one optional item above to enable removal\./);

  // Select all / Clear on workLanes.
  let toggleLanes = modalBox.querySelector('[data-audit-toggle-all="workLanes"]');
  assert.equal(toggleLanes.textContent, 'Select all');
  await toggleLanes.click();

  confirmBtn = modalBox.querySelector('[data-audit-confirm]');
  assert.equal(confirmBtn.disabled, false);
  assert.equal(confirmBtn.textContent, 'Remove 2 items (backup first)');
  assert.doesNotMatch(modalBox.innerHTML, /Select at least one optional item above/);
  toggleLanes = modalBox.querySelector('[data-audit-toggle-all="workLanes"]');
  assert.equal(toggleLanes.textContent, 'Clear');

  // Select all on scorecardMarks -> total becomes 4.
  let toggleMarks = modalBox.querySelector('[data-audit-toggle-all="scorecardMarks"]');
  assert.equal(toggleMarks.textContent, 'Select all');
  await toggleMarks.click();

  confirmBtn = modalBox.querySelector('[data-audit-confirm]');
  assert.equal(confirmBtn.textContent, 'Remove 4 items (backup first)');
  toggleMarks = modalBox.querySelector('[data-audit-toggle-all="scorecardMarks"]');
  assert.equal(toggleMarks.textContent, 'Clear');

  // Clear both groups -> back to 0 items disabled + helper hint.
  await modalBox.querySelector('[data-audit-toggle-all="workLanes"]').click();
  await modalBox.querySelector('[data-audit-toggle-all="scorecardMarks"]').click();
  confirmBtn = modalBox.querySelector('[data-audit-confirm]');
  assert.equal(confirmBtn.disabled, true);
  assert.equal(confirmBtn.textContent, 'Remove 0 items (backup first)');
  assert.match(modalBox.innerHTML, /Select at least one optional item above to enable removal\./);
});

// ---------------------------------------------------------------------------
// Issue #216: Boilerplate brief heading filtering & prefixed worker IDs
// ---------------------------------------------------------------------------

test('#216: boilerplate coordination headings are filtered and fallback titles truncate cleanly', () => {
  assert.equal(
    isBoilerplateBriefHeading('Workspace & Mode (delivery_mode: "wave_preview" — DO NOT push or open a GitHub PR!)'),
    true
  );
  assert.equal(isBoilerplateBriefHeading('Execution rules'), true);
  assert.equal(isBoilerplateBriefHeading('Hard rules'), true);
  assert.equal(isBoilerplateBriefHeading('Gate 3 verification'), true);
  assert.equal(isBoilerplateBriefHeading('DO NOT push to origin'), true);
  assert.equal(isBoilerplateBriefHeading('Add retry backoff for webhook delivery'), false);

  // Brief starting with boilerplate headings falls through to real task heading/summary.
  const briefWithBoilerplate = [
    '@dev-nit-cleanup',
    '**Workspace & Mode (delivery_mode: "wave_preview" — DO NOT push or open a GitHub PR!)**',
    '**Execution rules**',
    '- Run local tests before committing.',
    '**Hard rules**',
    '- Never rewrite history.',
    '## Summary: Trim stale audit log retention',
  ].join('\n');
  assert.equal(extractBriefBoldTitle(briefWithBoilerplate), 'Summary: Trim stale audit log retention');

  // Explicit Summary/Task line takes precedence over boilerplate bold text.
  const briefWithSummary = [
    '**Workspace & Mode**',
    '**Gate**',
    'Task: Consolidate retry timeout defaults across HTTP clients',
  ].join('\n');
  assert.equal(
    extractBriefBoldTitle(briefWithSummary),
    'Consolidate retry timeout defaults across HTTP clients'
  );

  // Branch line fallback when only boilerplate headings + Branch line exist.
  const briefWithBranch = [
    '**Workspace & Mode (delivery_mode: "wave_preview" — DO NOT push!)**',
    '**Execution rules**',
    'Branch: feat/clean-audit-copy',
  ].join('\n');
  assert.equal(extractBriefBoldTitle(briefWithBranch), 'feat/clean-audit-copy');

  // Brief with ONLY boilerplate yields empty string (never stores boilerplate as title).
  const onlyBoilerplate = [
    '**Workspace & Mode (delivery_mode: "wave_preview" — DO NOT push or open a GitHub PR!)**',
    '## Hard rules',
    '## Gate 1',
  ].join('\n');
  assert.equal(extractBriefBoldTitle(onlyBoilerplate), '');

  // Clean word-boundary truncation.
  const longText =
    'Implement deterministic schema validation for all incoming webhook payloads and emit structured diagnostics';
  const truncated = truncateWorkLaneTitle(longText, 80);
  assert.ok(truncated.length <= 80, `expected <= 80 chars, got ${truncated.length}`);
  assert.ok(truncated.endsWith('…'));
});

test('#216: single-letter arm-prefixed numeric worker IDs resolve to issue numbers and do not become work lanes', (t) => {
  assert.deepEqual(parseWorkerNameNumbers('dev-e-34'), { kind: 'dev', numbers: [34] });
  assert.deepEqual(parseWorkerNameNumbers('dev-a-12-13'), { kind: 'dev', numbers: [12, 13] });
  assert.deepEqual(parseWorkerNameNumbers('test-rev-e-34'), { kind: 'test-rev', numbers: [34] });
  assert.deepEqual(parseWorkerNameNumbers('adv-rev-b-42-r2'), { kind: 'adv-rev', numbers: [42] });
  assert.deepEqual(parseWorkerNameNumbers('dev-e-34-1a2b3c4d'), { kind: 'dev', numbers: [34] });

  assert.deepEqual(parseWorkerNameIssues('dev-e-34'), { kind: 'dev', issues: [34] });
  assert.deepEqual(parseWorkerNameIssues('dev-a-12-13', new Set([12, 13])), {
    kind: 'dev',
    issues: [12, 13],
  });

  // Prefixed numeric IDs must NOT be parsed as named workstreams.
  assert.equal(parseWorkerNameWorkstream('dev-e-34'), null);
  assert.equal(parseWorkerNameWorkstream('test-rev-e-34'), null);
  assert.equal(parseWorkerNameWorkstream('adv-rev-b-42-r2'), null);

  // Genuine named workstreams continue to work unchanged.
  assert.deepEqual(parseWorkerNameWorkstream('dev-nit-analyst'), {
    kind: 'dev',
    slug: 'nit-analyst',
  });
  assert.deepEqual(parseWorkerNameWorkstream('dev-e-cleanup'), {
    kind: 'dev',
    slug: 'e-cleanup',
  });

  // Audit flags a legacy orphaned `e-34` work-lane ledger row when #34 is a real issue,
  // even if board.jsonl mentions `@dev-e-34`.
  const { dir, rt, slug } = makeTempGitRepo(t, 'acme-org/prefixed-worker');
  fs.writeFileSync(
    path.join(rt, 'transitions.jsonl'),
    JSON.stringify({ seq: 1, issue: 34, event: 'PLAN_APPROVED', agent: 'dev-e-34' }) + '\n'
  );
  fs.writeFileSync(
    path.join(rt, 'board.jsonl'),
    JSON.stringify({ seq: 1, agent: 'coordinator', text: '@dev-e-34 Implement #34' }) + '\n'
  );
  fs.writeFileSync(
    path.join(rt, 'board_ledger.jsonl'),
    [
      JSON.stringify({ ledgerFormat: 2, rows: 1, legacyImportedSlugs: [] }),
      JSON.stringify({
        key: `${slug}#${WORKSTREAM_ID_BASE + 34}`,
        repoSlug: slug,
        issue: WORKSTREAM_ID_BASE + 34,
        workstreamSlug: 'e-34',
        title: 'Legacy synthetic lane',
      }),
    ].join('\n') + '\n'
  );

  const report = auditProjectData(dir, { swarms: [] });
  assert.equal(report.ok, true);
  assert.equal(report.historyRows.length, 1);
  assert.equal(report.historyRows[0].reasonCode, 'unknown_work_lane');
  assert.equal(report.historyRows[0].workstreamSlug, 'e-34');
  assert.match(report.historyRows[0].reason, /issue #34/);
});

// ---------------------------------------------------------------------------
// Issue #217: Persisted preference to hide/show Demo Mode toolbar switch
// ---------------------------------------------------------------------------

function mountDemoToggleUiSandbox({ search = '', storageData = {} } = {}) {
  const store = new Map(Object.entries(storageData));
  const localStorage = {
    getItem(k) {
      return store.has(k) ? store.get(k) : null;
    },
    setItem(k, v) {
      store.set(k, String(v));
    },
    removeItem(k) {
      store.delete(k);
    },
  };

  const demoBtn = makeControl({ tag: 'button', attrs: { id: 'btn-demo-toggle' }, text: '🎭 Demo Mode' });
  const toastEl = makeControl({ tag: 'div', attrs: { id: 'toast' } });
  const settingsRoot = makeMiniBox('settings-root');
  let replacedUrl = `http://127.0.0.1:4321/${search}`;
  let pollAllCalls = 0;
  let drawerClosed = 0;
  const toasts = [];

  const helpersSrc = fs.readFileSync(path.join(BOARD_DIR, 'ui', 'helpers.js'), 'utf-8');
  const settingsSrc = fs.readFileSync(path.join(BOARD_DIR, 'ui', 'settings.js'), 'utf-8');

  const sandbox = {
    console,
    Date,
    Set,
    Map,
    Array,
    Number,
    String,
    Boolean,
    JSON,
    URL,
    URLSearchParams,
    Headers,
    setTimeout: () => 0,
    clearTimeout: () => {},
    localStorage,
    window: {
      location: { search, href: replacedUrl },
      innerWidth: 1280,
      addEventListener: () => {},
      history: {
        replaceState(_state, _title, nextUrl) {
          replacedUrl = String(nextUrl);
        },
      },
      sidecar: {},
    },
    document: {
      activeElement: null,
      documentElement: { addEventListener: () => {} },
      getElementById(id) {
        if (id === 'btn-demo-toggle') return demoBtn;
        if (id === 'settings-root') return settingsRoot;
        if (id === 'toast') return toastEl;
        return null;
      },
      querySelectorAll: () => [],
      addEventListener: () => {},
    },
    closeDrawer() {
      drawerClosed += 1;
    },
    pollAll: async () => {
      pollAllCalls += 1;
    },
    showToast(msg) {
      toasts.push(String(msg));
    },
    syncTooltipAtPointer() {},
    renderKanban() {},
    renderUpNextBar() {},
    renderReviewQueueBar() {},
    pollScorecard: async () => {},
    pollSettings: async () => {},
  };

  vm.createContext(sandbox);
  vm.runInContext(helpersSrc, sandbox);
  vm.runInContext(settingsSrc, sandbox);
  vm.runInContext('this.ui = ui;', sandbox);

  return {
    sandbox,
    demoBtn,
    settingsRoot,
    store,
    getReplacedUrl: () => replacedUrl,
    getPollAllCalls: () => pollAllCalls,
    getDrawerClosed: () => drawerClosed,
    toasts,
  };
}

test('#217: Settings toggle hides/shows #btn-demo-toggle, persists across reloads, exits active Demo Mode, and preserves ?demo=1', async () => {
  // 1. Default state: shown.
  const first = mountDemoToggleUiSandbox();
  first.sandbox.syncDemoButtonState();
  assert.equal(first.sandbox.ui.showDemoToggle, true);
  assert.equal(first.demoBtn.classList.contains('hidden'), false);

  // Render Settings and toggle off while Demo Mode is active.
  first.sandbox.ui.activeView = 'settings';
  first.sandbox.ui.demoMode = true;
  first.sandbox.ui.demoWalk = true;
  first.sandbox.ui.demoStep = 3;
  first.sandbox.ui.lastSettings = {
    ok: true,
    initialized: true,
    demo: true,
    repoRoot: '/tmp/example',
    paths: { repoConfig: 'coordinator.json', localConfig: 'coordinator.local.json' },
    sections: [],
    fields: [],
    warnings: [],
  };
  first.sandbox.renderSettings();

  const prefChk = first.settingsRoot.querySelector('[data-ui-pref="showDemoToggle"]');
  assert.ok(prefChk, 'expected Show Demo Mode switch checkbox in Settings');
  assert.equal(prefChk.checked, true);

  await prefChk.toggle(false);

  assert.equal(first.sandbox.ui.showDemoToggle, false);
  assert.equal(first.demoBtn.classList.contains('hidden'), true);
  assert.equal(first.store.get('swarm-coordinator.board.showDemoToggle'), 'false');
  assert.equal(first.sandbox.ui.demoMode, false, 'turning switch off exits active Demo Mode');
  assert.equal(first.sandbox.ui.demoWalk, false);
  assert.equal(first.sandbox.ui.demoStep, 0);
  assert.equal(first.getPollAllCalls(), 1);
  assert.equal(first.getDrawerClosed(), 1);
  assert.doesNotMatch(first.getReplacedUrl(), /[?&]demo=1/);

  // 2. Reload with persisted preference='false' -> stays hidden on startup.
  const reloaded = mountDemoToggleUiSandbox({
    storageData: { 'swarm-coordinator.board.showDemoToggle': 'false' },
  });
  reloaded.sandbox.syncDemoButtonState();
  assert.equal(reloaded.sandbox.ui.showDemoToggle, false);
  assert.equal(reloaded.demoBtn.classList.contains('hidden'), true);

  // 3. Explicit ?demo=1 URL still activates Demo Mode even while toolbar button is hidden.
  const directDemo = mountDemoToggleUiSandbox({
    search: '?demo=1',
    storageData: { 'swarm-coordinator.board.showDemoToggle': 'false' },
  });
  directDemo.sandbox.syncDemoButtonState();
  assert.equal(directDemo.sandbox.ui.demoMode, true);
  assert.equal(directDemo.sandbox.ui.showDemoToggle, false);
  assert.equal(directDemo.demoBtn.classList.contains('hidden'), true);

  // 4. Re-enabling from Settings shows #btn-demo-toggle again and persists 'true'.
  directDemo.sandbox.ui.activeView = 'settings';
  directDemo.sandbox.ui.lastSettings = { ok: false, projectUnknown: true, error: 'Project unknown' };
  directDemo.sandbox.renderSettings();
  const reenableChk = directDemo.settingsRoot.querySelector('[data-ui-pref="showDemoToggle"]');
  assert.ok(reenableChk, 'expected Board Interface toggle even when project settings are unavailable');
  assert.equal(reenableChk.checked, false);

  await reenableChk.toggle(true);
  assert.equal(directDemo.sandbox.ui.showDemoToggle, true);
  assert.equal(directDemo.demoBtn.classList.contains('hidden'), false);
  assert.equal(directDemo.store.get('swarm-coordinator.board.showDemoToggle'), 'true');
});
