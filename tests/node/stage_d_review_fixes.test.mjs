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
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const MAIN_MJS = path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs');
const APP_JS = path.join(REPO_ROOT, 'sidecars', 'board', 'app.js');
const COORD_CLI = path.join(REPO_ROOT, 'skills', 'coordinator', 'scripts', 'coord_cli.py');
const SLUG = 'acme-corp/widget-app';
const SWARM = '11111111-2222-3333-4444-555555555555';

function initRepo(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['remote', 'add', 'origin', `https://github.com/${SLUG}.git`], { cwd: dir });
  const coordDir = path.join(dir, '.agents', 'coordinator');
  fs.mkdirSync(path.join(coordDir, 'runtime'), { recursive: true });
  fs.writeFileSync(path.join(coordDir, 'coordinator.json'), '{"version": 1, "gate_command": "true"}');
  return dir;
}

const snapOf = (dir) => ({
  repo: { repoSlug: SLUG, repoRoot: dir, ghCli: 'gh' },
  swarm: { id: SWARM, mode: 'swarm' },
  tickets: [],
  daemons: [],
});
const statePathOf = (dir) =>
  path.join(dir, '.agents', 'coordinator', 'runtime', 'operator_state.json');
const cli = (dir, ...args) =>
  execFileSync('python3', [COORD_CLI, '--repo-dir', dir, ...args], { cwd: dir, encoding: 'utf8' });

function mergedRow(issue, pr, { area = 'area:billing', bounced = false } = {}) {
  return {
    key: `${SLUG}#${issue}`,
    repoSlug: SLUG,
    issue,
    area,
    labels: area ? [area] : [],
    gate: 6,
    merged: true,
    prNumber: pr,
    bounced,
    bounceOrigins: bounced ? ['CODE_BUG'] : [],
    advRoundCount: bounced ? 2 : 1,
    firstPassClean: !bounced,
  };
}
function mergedTransitions(issue, pr, day, { bounced = false } = {}) {
  return [
    bounced
      ? {
          ts: `${day}T09:30:00Z`,
          issue,
          pr,
          event: 'ADV_CHANGES_NEEDED',
          origin: 'CODE_BUG',
          reason: `Ledger total drifted on retry path number ${issue}.`,
        }
      : { ts: `${day}T09:30:00Z`, issue, pr, event: 'ADV_REVIEW_CLEAN' },
    { ts: `${day}T10:00:00Z`, issue, pr, event: 'MERGED' },
  ];
}

test('a done action is kept, the compact card shows its state, and pending items offer no button', async (t) => {
  const { executeOperatorAction, computeScorecard, loadOperatorState } = await import(MAIN_MJS);
  const dir = initRepo(t, 'stage-d-r1-');
  const sent = [];
  const opts = (nowMs) => ({
    snap: snapOf(dir),
    sendToConversation: (_c, m) => sent.push(m),
    nowMs,
    dedupWindowMs: 60_000,
  });
  const t0 = Date.now() - 3_600_000;

  // The compact card finds the record its own button made.
  const compact = await executeOperatorAction({ action: 'compact_pitfalls' }, opts(t0));
  assert.equal(compact.ok, true);
  const bloated = `# Pitfalls\n\n## Legacy\n${Array.from({ length: 36 }, (_, i) => `- Old story ${i}`).join('\n')}\n`;
  const sc = computeScorecard([mergedRow(1, 11)], {
    repoSlug: SLUG,
    pitfallsText: bloated,
    operatorActions: loadOperatorState(dir).scorecardActions,
  });
  const card = sc.operatorBrief.find((c) => c.id === 'pitfalls_bloated');
  assert.equal(card?.actionState?.state, 'requested');

  // A finished action is not written over by a later click, however late.
  const body = { action: 'graduate_pitfall', key: 'area:billing::CODE_BUG::pr:11', area: 'area:billing' };
  assert.equal((await executeOperatorAction(body, opts(t0))).ok, true);
  const id = `graduate_pitfall::${body.key}`;
  cli(dir, 'operator-action', '--id', id, '--state', 'done', '--link', 'PR #77');
  const before = loadOperatorState(dir).scorecardActions[id];
  const again = await executeOperatorAction(body, opts(t0 + 30 * 60_000));
  assert.equal(again.ok, false);
  assert.equal(again.alreadyDone, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(statePathOf(dir), 'utf8')).scorecardActions[id], before);

  // The page: nothing is marked actioned on click, and pending or finished items have no
  // action button.
  const appJs = fs.readFileSync(APP_JS, 'utf8');
  assert.doesNotMatch(appJs, /\.actioned = true/);
  const scMatch = /function renderScorecard\(\)\s*\{[\s\S]*?\n\}/.exec(appJs);
  const linkMatch = /function linkifyRepoRefs\([^)]*\)\s*\{[\s\S]*?\n\}/.exec(appJs);
  const escMatch = /function esc\(s\)\s*\{[\s\S]*?\n\}/.exec(appJs);
  const escFn = new Function(`${escMatch[0]}; return esc;`)();
  const records = [
    mergedRow(11, 101, { bounced: true }),
    mergedRow(12, 102, { bounced: true }),
  ];
  const transitions = [
    ...mergedTransitions(11, 101, '2026-11-20', { bounced: true }),
    ...mergedTransitions(12, 102, '2026-11-21', { bounced: true }),
  ];
  const renderWith = (operatorActions) => {
    const card2 = computeScorecard(records, { repoSlug: SLUG, transitions, operatorActions });
    const root = { innerHTML: '', querySelectorAll: () => [] };
    new Function(
      'document',
      'ui',
      'esc',
      'tipAttr',
      'safeHref',
      'currentWebBaseUrl',
      'renderIssueRefLink',
      'openFileInHost',
      'syncUrlQuery',
      'pollScorecard',
      'copyTextToClipboard',
      'showToast',
      'postOperatorAction',
      'syncTooltipAtPointer',
      `${linkMatch[0]}; ${scMatch[0]}; return renderScorecard;`
    )(
      { getElementById: (x) => (x === 'scorecard-root' ? root : null) },
      {
        activeView: 'scorecard',
        lastScorecard: card2,
        scorecardWindow: 'all',
        scorePanelsExpanded: { latency: true, ciFailures: true, humanEscapes: true, pitfalls: true },
      },
      escFn,
      (a, b) => `data-tip-title="${escFn(a)}" data-tip="${escFn(b)}"`,
      (u) => u || '#',
      () => 'https://github.com/acme-corp/widget-app',
      ({ issue }) => `#${issue}`,
      () => {},
      () => {},
      async () => {},
      async () => true,
      () => {},
      async () => true,
      () => {}
    )();
    return { html: root.innerHTML, card: card2 };
  };
  const plain = renderWith({});
  const cand = plain.card.pitfallCandidates[0];
  assert.ok(cand, 'expected a repeat-pattern candidate');
  assert.match(plain.html, /data-(?:promote|graduate)-pitfall="0"/);
  for (const state of ['requested', 'acknowledged', 'done']) {
    const act = {
      id: `promote_pitfall::${cand.key}`,
      action: 'promote_pitfall',
      key: cand.key,
      state,
      link: state === 'done' ? 'PR #9' : '',
      requestedAt: '2026-11-22T00:00:00Z',
      updatedAt: '2026-11-22T00:00:00Z',
    };
    const { html } = renderWith({ [act.id]: act });
    assert.doesNotMatch(html, /data-(?:promote|graduate)-pitfall=/, `no button while ${state}`);
  }
});

test('the effect check waits for evidence and never calls a fix unmoved without it', async (t) => {
  const { computeScorecard } = await import(MAIN_MJS);
  const done = (over) => ({
    state: 'done',
    link: 'PR #1',
    requestedAt: '2026-11-22T00:00:00Z',
    completedAt: '2026-11-22T00:00:00Z',
    updatedAt: '2026-11-22T00:00:00Z',
    ...over,
  });
  const later = [31, 32, 33].map((n, i) => ({
    row: mergedRow(n, 300 + n, { area: 'area:search' }),
    trs: mergedTransitions(n, 300 + n, `2029-01-0${i + 1}`),
  }));
  const records = [mergedRow(11, 101, { bounced: true }), ...later.map((x) => x.row)];
  const transitions = [
    ...mergedTransitions(11, 101, '2026-11-20', { bounced: true }),
    ...later.flatMap((x) => x.trs),
  ];
  const gateReceipts = [
    { ts: '2026-11-20T09:00:00Z', issue: 11, passed: true, gate_cmd_seconds: 600, changed_files: ['docs/a.md'] },
  ];
  const actions = {
    // A scoped gate for docs/: three later pull requests, none of them under docs/.
    'propose_scoped_gate::latency:scoped_gate:docs': done({
      id: 'propose_scoped_gate::latency:scoped_gate:docs',
      action: 'propose_scoped_gate',
      key: 'latency:scoped_gate:docs',
      baseline: {
        metric: 'verify_gate_median_minutes',
        unit: 'm',
        prefix: 'docs',
        value: 10,
        appliedAt: '2026-11-22T00:00:00Z',
        mergedPrsAtApply: [101],
      },
    }),
    // A measure that was already zero cannot go lower.
    'distill_escape::escape:101': done({
      id: 'distill_escape::escape:101',
      action: 'distill_escape',
      key: 'escape:101',
      area: 'area:search',
      baseline: {
        metric: 'area_escape_rate_pct',
        unit: '%',
        area: 'area:search',
        value: 0,
        appliedAt: '2026-11-22T00:00:00Z',
        mergedPrsAtApply: [101],
      },
    }),
    // An analysis request is not a fix.
    'analyze_item::area:search::SPEC': done({
      id: 'analyze_item::area:search::SPEC',
      action: 'analyze_item',
      key: 'area:search::SPEC',
    }),
    // A fix with no measure on record when it was applied is listed, and says so.
    'graduate_pitfall::area:new::CODE_BUG': done({
      id: 'graduate_pitfall::area:new::CODE_BUG',
      action: 'graduate_pitfall',
      key: 'area:new::CODE_BUG',
      area: 'area:new',
      baseline: {
        metric: 'area_bounce_rate_pct',
        unit: '%',
        area: 'area:new',
        appliedAt: '2026-11-22T00:00:00Z',
        mergedPrsAtApply: [101],
      },
    }),
  };
  const sc = computeScorecard(records, {
    repoSlug: SLUG,
    transitions,
    gateReceipts,
    operatorActions: actions,
    effectCheckMinPrs: 3,
  });
  const byId = Object.fromEntries(sc.actionEffects.map((e) => [e.id, e]));
  assert.equal(byId['propose_scoped_gate::latency:scoped_gate:docs'].status, 'waiting');
  assert.equal(byId['distill_escape::escape:101'].status, 'held_at_zero');
  assert.equal(byId['analyze_item::area:search::SPEC'], undefined);
  assert.equal(byId['graduate_pitfall::area:new::CODE_BUG'].status, 'no_baseline');
  assert.ok(!sc.actionEffects.some((e) => e.status === 'did_not_move'));
});

test('marking a fix done stores the measure and every merged pull request on record', async (t) => {
  const { executeOperatorAction, loadOperatorState } = await import(MAIN_MJS);
  const dir = initRepo(t, 'stage-d-r2-');
  const runtime = path.join(dir, '.agents', 'coordinator', 'runtime');
  // History rows as the board writes them: `prNumber`, no area label on one of them.
  const rows = [
    mergedRow(11, 101, { bounced: true }),
    mergedRow(12, 102, { bounced: true }),
    mergedRow(40, 140, { area: 'unscoped' }),
  ];
  fs.writeFileSync(
    path.join(runtime, 'board_ledger.jsonl'),
    `${JSON.stringify({ ledgerFormat: 2, rows: 3, legacyImportedSlugs: [] })}\n${rows.map((r) => JSON.stringify(r)).join('\n')}\n`
  );
  fs.writeFileSync(
    path.join(runtime, 'transitions.jsonl'),
    [
      ...mergedTransitions(11, 101, '2026-11-20', { bounced: true }),
      ...mergedTransitions(12, 102, '2026-11-21', { bounced: true }),
    ]
      .map((x) => JSON.stringify(x))
      .join('\n') + '\n'
  );
  const body = { action: 'graduate_pitfall', key: 'area:billing::CODE_BUG::pr:101', area: 'area:billing' };
  const res = await executeOperatorAction(body, { snap: snapOf(dir), sendToConversation: () => {} });
  assert.equal(res.ok, true);
  cli(dir, 'operator-action', '--id', res.id, '--state', 'done', '--link', 'PR #77');
  const rec = loadOperatorState(dir).scorecardActions[res.id];
  assert.equal(rec.state, 'done');
  assert.deepEqual(rec.baseline.mergedPrsAtApply, [101, 102, 140]);
  assert.equal(rec.baseline.value, 100, 'the bounce rate of the area is stored when the fix is applied');
});

test('nothing is saved as sent when the message could not be delivered, and a CLI write is kept', async (t) => {
  const { executeOperatorAction, loadOperatorState, saveOperatorState } = await import(MAIN_MJS);
  const dir = initRepo(t, 'stage-d-r3-');
  const failing = {
    snap: snapOf(dir),
    sendToConversation: async () => {
      throw new Error('conversation is gone');
    },
  };
  const reply = await executeOperatorAction(
    { action: 'directive', text: 'Use option A', escalationKey: 'sw1:board:9' },
    failing
  );
  assert.equal(reply.ok, false);
  assert.match(reply.error, /conversation is gone/);
  assert.equal(loadOperatorState(dir).dismissedEscalations['sw1:board:9'], undefined);

  const body = { action: 'graduate_pitfall', key: 'area:billing::CODE_BUG', area: 'area:billing' };
  const lost = await executeOperatorAction(body, failing);
  assert.equal(lost.ok, false);
  const id = `graduate_pitfall::${body.key}`;
  assert.equal(loadOperatorState(dir).scorecardActions[id], undefined);
  // A retry straight away is not a duplicate.
  const retry = await executeOperatorAction(body, { snap: snapOf(dir), sendToConversation: () => {} });
  assert.equal(retry.ok, true);

  // The board holds a copy read before the CLI wrote. Its save keeps the CLI's record.
  const stale = JSON.parse(JSON.stringify(loadOperatorState(dir)));
  cli(dir, 'operator-action', '--id', id, '--state', 'acknowledged');
  stale.pausedIssues['7'] = true;
  saveOperatorState(dir, stale);
  const onDisk = JSON.parse(fs.readFileSync(statePathOf(dir), 'utf8'));
  assert.equal(onDisk.pausedIssues['7'], true);
  assert.equal(onDisk.scorecardActions[id].state, 'acknowledged');
});

test('an action in flight cannot be sent twice from a redrawn button, and the page is not redrawn under it', async () => {
  const appJs = fs.readFileSync(APP_JS, 'utf8');
  const postMatch = /async function postOperatorAction\([^)]*\)\s*\{[\s\S]*?\n\}/.exec(appJs);
  let release;
  let fetches = 0;
  const ui = { demoMode: false, workspaceUri: '', lastData: { swarm: { id: 'sw' } } };
  const post = new Function(
    'apiFetch',
    'ui',
    'window',
    'showToast',
    'pollAll',
    `${postMatch[0]}; return postOperatorAction;`
  )(
    () => {
      fetches += 1;
      return new Promise((res) => {
        release = res;
      });
    },
    ui,
    { sidecar: {} },
    () => {},
    async () => {}
  );
  const mkBtn = () => ({ disabled: false, setAttribute() {}, removeAttribute() {} });
  const first = post({ action: 'pause_ticket', issue: 7 }, mkBtn());
  assert.ok(ui.inFlightActions?.size === 1, 'the action is tracked while in flight');
  // The same action from a fresh button, as after a redraw.
  assert.equal(await post({ action: 'pause_ticket', issue: 7 }, mkBtn()), false);
  assert.equal(fetches, 1);
  release({ ok: true, status: 200, json: async () => ({ ok: true }) });
  assert.equal(await first, true);
  assert.equal(ui.inFlightActions.size, 0);
  // The timers leave the page alone while an action is in flight.
  const timers = [...appJs.matchAll(/setInterval\(\(\) => \{([\s\S]*?)\n\}, \d+\);/g)].map((m) => m[1]);
  assert.ok(timers.length >= 2);
  for (const bodyText of timers) assert.match(bodyText, /inFlightActions/);
});

test('closing issues survive the cache, and a closing clause names every ticket of a bundle', async (t) => {
  const { extractMergedPrIssues, normalizeRestMergedPrItem, readGhMetaCache, writeGhMetaCache } =
    await import(MAIN_MJS);
  const dir = initRepo(t, 'stage-d-r6-');
  const norm = normalizeRestMergedPrItem({
    number: 501,
    merged_at: '2026-11-23T20:00:00Z',
    title: 'fix: handle null token',
    body: 'Closes #10, #24',
    head: { ref: 'fix/null-token' },
    user: { login: 'dependabot[bot]', type: 'Bot' },
  });
  assert.deepEqual(norm.closingIssues, [10, 24]);
  writeGhMetaCache(dir, { mergedPrs: { 501: norm }, syncOk: true });
  writeGhMetaCache(dir, { syncWarning: null });
  const back = readGhMetaCache(dir).mergedPrs[501];
  assert.deepEqual(back.closingIssues, [10, 24]);
  assert.equal(back.isBotPr, true);

  assert.deepEqual(extractMergedPrIssues({ number: 9, body: 'Fixes `#10` and resolves #11.' }), [10, 11]);
  assert.deepEqual(
    extractMergedPrIssues({
      number: 9,
      title: 'feat: router (#10, #24)',
      body: 'Closes #10',
      headRefName: 'feat/10-24-router',
    }),
    [10, 24]
  );
  // A number in other brackets is still not a closing issue.
  assert.deepEqual(extractMergedPrIssues({ number: 9, title: '[#99] notes (see #98)', body: 'Closes #10' }), [10]);
});
