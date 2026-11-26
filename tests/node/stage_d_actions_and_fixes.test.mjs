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

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const MAIN_MJS = path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs');
const APP_JS = path.join(REPO_ROOT, 'sidecars', 'board', 'app.js');
const COORD_CLI = path.join(REPO_ROOT, 'skills', 'coordinator', 'scripts', 'coord_cli.py');

function initTempGitRepo(prefix = 'stage-d-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme-corp/widget-app.git'], {
    cwd: dir,
  });
  const coordDir = path.join(dir, '.agents', 'coordinator');
  fs.mkdirSync(path.join(coordDir, 'runtime'), { recursive: true });
  fs.writeFileSync(
    path.join(coordDir, 'coordinator.json'),
    JSON.stringify({ version: 1, gate_command: 'true' }, null, 2),
    'utf8'
  );
  return dir;
}

test('2.10 & 2.11: Scorecard actions record requested (never done on click), refuse duplicates in window, stay passive on review-pitfalls.md, isolate demo mode, and check post-fix effects', async () => {
  const {
    executeOperatorAction,
    computeScorecard,
    loadOperatorState,
    resetDemoOperatorState,
  } = await import(MAIN_MJS);

  assert.equal(typeof resetDemoOperatorState, 'function', 'Expected resetDemoOperatorState export');
  resetDemoOperatorState();

  const tmpDir = initTempGitRepo('stage-d-210-');
  try {
    const pitfallsPath = path.join(tmpDir, '.agents', 'coordinator', 'review-pitfalls.md');
    const statePath = path.join(
      tmpDir,
      '.agents',
      'coordinator',
      'runtime',
      'operator_state.json'
    );
    const sent = [];
    const snap = {
      repo: { repoSlug: 'acme-corp/widget-app', repoRoot: tmpDir, ghCli: 'gh' },
      swarm: { id: '11111111-2222-3333-4444-555555555555', mode: 'swarm' },
      tickets: [],
      daemons: [],
    };
    const t0 = 1_763_930_000_000;

    // 1. Demo mode must NEVER create or modify real operator_state.json on disk,
    //    and must refuse duplicate demo clicks within the dedup window.
    const demo1 = await executeOperatorAction(
      {
        action: 'promote_pitfall',
        key: 'area:billing::CODE_BUG',
        area: 'area:billing',
        origin: 'CODE_BUG',
        ruleText: 'Compute tax in integer cents.',
        demo: true,
      },
      { snap, sendToConversation: (_c, m) => sent.push(m), nowMs: t0, dedupWindowMs: 60_000 }
    );
    assert.equal(demo1.ok, true);
    assert.equal(demo1.demo, true);
    assert.equal(demo1.state, 'requested');
    assert.equal(fs.existsSync(statePath), false, 'Demo mode must not create operator_state.json');
    assert.equal(fs.existsSync(pitfallsPath), false, 'Demo mode must not create review-pitfalls.md');
    assert.equal(sent.length, 0);

    const demoDup = await executeOperatorAction(
      {
        action: 'promote_pitfall',
        key: 'area:billing::CODE_BUG',
        area: 'area:billing',
        origin: 'CODE_BUG',
        ruleText: 'Compute tax in integer cents.',
        demo: true,
      },
      {
        snap,
        sendToConversation: (_c, m) => sent.push(m),
        nowMs: t0 + 10_000,
        dedupWindowMs: 60_000,
      }
    );
    assert.equal(demoDup.ok, false);
    assert.equal(demoDup.duplicate, true);

    // 2. Live `promote_pitfall` records `state: 'requested'` (NOT `done`), sends Coordinator
    //    directive to run `pitfalls --add` + `operator-action`, and NEVER writes review-pitfalls.md!
    const candKey = 'area:billing::CODE_BUG::pr:101';
    const live1 = await executeOperatorAction(
      {
        action: 'promote_pitfall',
        key: candKey,
        area: 'area:billing',
        origin: 'CODE_BUG',
        ruleText: 'Compute tax in integer cents.',
        issues: [11, 12],
      },
      { snap, sendToConversation: (_c, m) => sent.push(m), nowMs: t0, dedupWindowMs: 60_000 }
    );
    assert.equal(live1.ok, true);
    assert.equal(live1.state, 'requested');
    assert.equal(
      fs.existsSync(pitfallsPath),
      false,
      'Board promote_pitfall must NEVER write review-pitfalls.md directly'
    );
    assert.equal(sent.length, 1);
    assert.match(sent[0], /pitfalls/);
    assert.match(sent[0], /--add/);
    assert.match(sent[0], /operator-action/);

    const savedState = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    const slotId = `promote_pitfall::${candKey}`;
    assert.equal(savedState.scorecardActions[slotId].state, 'requested');
    assert.equal(savedState.promotedPitfalls[candKey], undefined);

    // 3. Duplicate second click within window is refused and sends no second message
    const liveDup = await executeOperatorAction(
      {
        action: 'promote_pitfall',
        key: candKey,
        area: 'area:billing',
        origin: 'CODE_BUG',
        ruleText: 'Compute tax in integer cents.',
        issues: [11, 12],
      },
      {
        snap,
        sendToConversation: (_c, m) => sent.push(m),
        nowMs: t0 + 15_000,
        dedupWindowMs: 60_000,
      }
    );
    assert.equal(liveDup.ok, false);
    assert.equal(liveDup.duplicate, true);
    assert.equal(sent.length, 1, 'Duplicate request must not send another Coordinator message');

    // Demo mode while real operator_state.json exists must leave disk file byte-for-byte untouched
    const rawBeforeDemo = fs.readFileSync(statePath, 'utf8');
    await executeOperatorAction(
      {
        action: 'apply_brief_card',
        cardId: 'blind_spot:docs/**',
        title: 'Extend scoped gate',
        text: 'Run docs contract test',
        demo: true,
      },
      { snap, sendToConversation: (_c, m) => sent.push(m), nowMs: t0 + 20_000 }
    );
    assert.equal(fs.readFileSync(statePath, 'utf8'), rawBeforeDemo);

    // 4. Transition via CLI: requested -> acknowledged -> done, and verify Scorecard + effect check
    const baseRecords = [
      {
        key: 'acme-corp/widget-app#11',
        repoSlug: 'acme-corp/widget-app',
        issue: 11,
        area: 'area:billing',
        labels: ['area:billing'],
        gate: 6,
        merged: true,
        mergedAt: '2026-11-20T10:00:00Z',
        prNumber: 101,
        linkedPr: { number: 101 },
        bounced: true,
        bounceOrigins: ['CODE_BUG'],
        advRoundCount: 2,
        firstPassClean: false,
      },
      {
        key: 'acme-corp/widget-app#12',
        repoSlug: 'acme-corp/widget-app',
        issue: 12,
        area: 'area:billing',
        labels: ['area:billing'],
        gate: 6,
        merged: true,
        mergedAt: '2026-11-20T12:00:00Z',
        prNumber: 102,
        linkedPr: { number: 102 },
        bounced: true,
        bounceOrigins: ['CODE_BUG'],
        advRoundCount: 2,
        firstPassClean: false,
      },
    ];
    const baseTransitions = [
      {
        ts: '2026-11-20T09:30:00Z',
        issue: 11,
        pr: 101,
        event: 'ADV_CHANGES_NEEDED',
        origin: 'CODE_BUG',
        reason: 'Invoice tax rounded float cents before discount.',
      },
      { ts: '2026-11-20T10:00:00Z', issue: 11, pr: 101, event: 'MERGED', area: 'area:billing' },
      {
        ts: '2026-11-20T11:30:00Z',
        issue: 12,
        pr: 102,
        event: 'ADV_CHANGES_NEEDED',
        origin: 'CODE_BUG',
        reason: 'Invoice tax rounded float cents before subtotal.',
      },
      { ts: '2026-11-20T12:00:00Z', issue: 12, pr: 102, event: 'MERGED', area: 'area:billing' },
    ];
    fs.writeFileSync(
      path.join(tmpDir, '.agents', 'coordinator', 'runtime', 'transitions.jsonl'),
      baseTransitions.map((t) => JSON.stringify(t)).join('\n') + '\n',
      'utf8'
    );

    // While `requested`, candidate verdict is NOT `done`
    const scRequested = computeScorecard(baseRecords, {
      repoSlug: 'acme-corp/widget-app',
      transitions: baseTransitions,
      operatorActions: loadOperatorState(tmpDir).scorecardActions,
    });
    const candReq = scRequested.pitfallCandidates.find((c) => c.key === candKey);
    assert.ok(candReq);
    assert.notEqual(candReq.rec.verdict, 'done');
    assert.equal(candReq.actionState.state, 'requested');

    // Coordinator acknowledges via CLI
    execFileSync(
      'python3',
      [COORD_CLI, '--repo-dir', tmpDir, 'operator-action', '--id', slotId, '--state', 'acknowledged'],
      { cwd: tmpDir }
    );
    const scAck = computeScorecard(baseRecords, {
      repoSlug: 'acme-corp/widget-app',
      transitions: baseTransitions,
      operatorActions: loadOperatorState(tmpDir).scorecardActions,
    });
    const candAck = scAck.pitfallCandidates.find((c) => c.key === candKey);
    assert.equal(candAck.actionState.state, 'acknowledged');
    assert.notEqual(candAck.rec.verdict, 'done');

    // Coordinator marks `done` with link + baseline bounce rate 100%
    execFileSync(
      'python3',
      [
        COORD_CLI,
        '--repo-dir',
        tmpDir,
        'operator-action',
        '--id',
        slotId,
        '--state',
        'done',
        '--link',
        '.agents/coordinator/review-pitfalls.md',
        '--metric',
        'area_bounce_rate_pct',
        '--baseline-value',
        '100',
      ],
      { cwd: tmpDir }
    );

    const actionsDone = loadOperatorState(tmpDir).scorecardActions;
    const scWaiting = computeScorecard(baseRecords, {
      repoSlug: 'acme-corp/widget-app',
      transitions: baseTransitions,
      operatorActions: actionsDone,
      effectCheckMinPrs: 3,
    });
    const candDone = scWaiting.pitfallCandidates.find((c) => c.key === candKey);
    assert.equal(candDone.rec.verdict, 'done');
    assert.equal(candDone.actionState.link, '.agents/coordinator/review-pitfalls.md');
    assert.equal(candDone.actionState.effect.status, 'waiting');

    // Add 3 later merged PRs in `area:billing` that ALL pass cleanly (0% bounce < 100% baseline -> improved)
    const laterCleanRecords = [21, 22, 23].map((iss, i) => ({
      key: `acme-corp/widget-app#${iss}`,
      repoSlug: 'acme-corp/widget-app',
      issue: iss,
      area: 'area:billing',
      labels: ['area:billing'],
      gate: 6,
      mergedAt: `2029-01-0${i + 1}T10:00:00Z`,
      linkedPr: { number: 201 + i },
      bounced: false,
      advRoundCount: 1,
      firstPassClean: true,
    }));
    const laterCleanTransitions = [21, 22, 23].flatMap((iss, i) => [
      { ts: `2029-01-0${i + 1}T09:30:00Z`, issue: iss, pr: 201 + i, event: 'ADV_REVIEW_CLEAN' },
      {
        ts: `2029-01-0${i + 1}T10:00:00Z`,
        issue: iss,
        pr: 201 + i,
        event: 'MERGED',
        area: 'area:billing',
      },
    ]);
    const scImproved = computeScorecard([...baseRecords, ...laterCleanRecords], {
      repoSlug: 'acme-corp/widget-app',
      transitions: [...baseTransitions, ...laterCleanTransitions],
      operatorActions: actionsDone,
      effectCheckMinPrs: 3,
    });
    const effImproved = scImproved.actionEffects.find((e) => e.id === slotId);
    assert.ok(effImproved);
    assert.equal(effImproved.status, 'improved');
    assert.equal(effImproved.moved, true);
    assert.equal(effImproved.afterValue, 0);

    // Now test a fix that DID NOT MOVE the measure (3 later merged PRs in area:billing still bounce 100%)
    const laterBouncedRecords = [31, 32, 33].map((iss, i) => ({
      key: `acme-corp/widget-app#${iss}`,
      repoSlug: 'acme-corp/widget-app',
      issue: iss,
      area: 'area:billing',
      labels: ['area:billing'],
      gate: 6,
      mergedAt: `2029-02-0${i + 1}T10:00:00Z`,
      linkedPr: { number: 301 + i },
      bounced: true,
      advRoundCount: 2,
      firstPassClean: false,
    }));
    const laterBouncedTransitions = [31, 32, 33].flatMap((iss, i) => [
      {
        ts: `2029-02-0${i + 1}T09:30:00Z`,
        issue: iss,
        pr: 301 + i,
        event: 'ADV_CHANGES_NEEDED',
        origin: 'CODE_BUG',
        reason: 'Still rounding float cents.',
      },
      {
        ts: `2029-02-0${i + 1}T10:00:00Z`,
        issue: iss,
        pr: 301 + i,
        event: 'MERGED',
        area: 'area:billing',
      },
    ]);
    const scFlat = computeScorecard([...baseRecords, ...laterBouncedRecords], {
      repoSlug: 'acme-corp/widget-app',
      transitions: [...baseTransitions, ...laterBouncedTransitions],
      operatorActions: actionsDone,
      effectCheckMinPrs: 3,
    });
    const effFlat = scFlat.actionEffects.find((e) => e.id === slotId);
    assert.ok(effFlat);
    assert.equal(effFlat.status, 'did_not_move');
    assert.equal(effFlat.moved, false);
    assert.equal(effFlat.afterValue, 100);

    // Also verify `declined` state shows reason and is NOT marked `done`
    execFileSync(
      'python3',
      [
        COORD_CLI,
        '--repo-dir',
        tmpDir,
        'operator-action',
        '--id',
        slotId,
        '--state',
        'declined',
        '--reason',
        'Already enforced byruff lint check.',
      ],
      { cwd: tmpDir }
    );
    const scDeclined = computeScorecard(baseRecords, {
      repoSlug: 'acme-corp/widget-app',
      transitions: baseTransitions,
      operatorActions: loadOperatorState(tmpDir).scorecardActions,
    });
    const candDec = scDeclined.pitfallCandidates.find((c) => c.key === candKey);
    assert.equal(candDec.actionState.state, 'declined');
    assert.match(candDec.actionState.reason, /Already enforced/);
    assert.notEqual(candDec.rec.verdict, 'done');
  } finally {
    resetDemoOperatorState();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('2.12: esc() escapes single quotes, board/ticket fields escape HTML, action buttons disable in flight, and escalation replies stay on screen until request succeeds', async () => {
  const appSource = fs.readFileSync(APP_JS, 'utf8');

  // 1. Verify esc() escapes &, <, >, ", and '
  const escMatch = /function esc\(s\)\s*\{[\s\S]*?\n\}/.exec(appSource);
  assert.ok(escMatch, 'Expected function esc(s) in app.js');
  const escFn = new Function(`${escMatch[0]}; return esc;`)();
  const payload = `<img src=x onerror='alert("xss")'> & 'quote'`;
  const escaped = escFn(payload);
  assert.equal(escaped.includes('<'), false);
  assert.equal(escaped.includes('>'), false);
  assert.equal(escaped.includes('"'), false);
  assert.equal(escaped.includes("'"), false, "esc() must escape single quotes (')");
  assert.match(escaped, /&#39;/);

  // 2. Verify unescaped ticketLabel / cm.line / th.line interpolations are wrapped in esc()
  assert.equal(
    /\$\{ticketLabel\(t\)\}/.test(
      appSource
        .split('\n')
        .filter((l) => !l.includes('tipAttr') && (l.includes('<') || l.includes('placeholder=')))
        .join('\n')
    ),
    false,
    'Every HTML / placeholder interpolation of ticketLabel(t) must be wrapped in esc()'
  );
  assert.equal(
    appSource.includes('${th.line ??'),
    false,
    'Thread line numbers in HTML must be escaped with esc()'
  );
  assert.equal(
    appSource.includes(':${cm.line}'),
    false,
    'Escape comment line numbers in HTML must be escaped with esc()'
  );

  // 3. Verify postOperatorAction disables trigger button while in flight and re-enables on completion/error
  const postMatch = /async function postOperatorAction\([^)]*\)\s*\{[\s\S]*?\n\}/.exec(appSource);
  assert.ok(postMatch, 'Expected postOperatorAction in app.js');
  let resolveFetch;
  const toasts = [];
  const fakeWindow = { sidecar: { conversationId: 'conv-1' } };
  const fakeUi = { demoMode: false, workspaceUri: '', lastData: { swarm: { id: 'sw-1' } } };
  const postFn = new Function(
    'apiFetch',
    'ui',
    'window',
    'showToast',
    'pollAll',
    `${postMatch[0]}; return postOperatorAction;`
  )(
    () =>
      new Promise((res) => {
        resolveFetch = res;
      }),
    fakeUi,
    fakeWindow,
    (msg, isErr) => toasts.push({ msg, isErr }),
    async () => {}
  );

  const attrs = new Map();
  const fakeBtn = {
    disabled: false,
    setAttribute: (k, v) => attrs.set(k, v),
    removeAttribute: (k) => attrs.delete(k),
  };
  const inFlightPromise = postFn({ action: 'revive' }, fakeBtn);
  assert.equal(fakeBtn.disabled, true, 'Button must be disabled immediately while request is in flight');
  assert.equal(attrs.get('aria-busy'), 'true');

  // Re-entrant click while disabled returns false immediately
  const secondClick = await postFn({ action: 'revive' }, fakeBtn);
  assert.equal(secondClick, false);

  resolveFetch({
    ok: false,
    status: 500,
    json: async () => ({ ok: false, error: 'Simulated server failure' }),
  });
  const firstResult = await inFlightPromise;
  assert.equal(firstResult, false);
  assert.equal(fakeBtn.disabled, false, 'Button must re-enable after failed request settles');
  assert.equal(attrs.has('aria-busy'), false);

  // 4. Verify escalation banner does NOT hide before postOperatorAction succeeds, keeping typed reply on failure
  const escBannerStart = appSource.indexOf('// Escalation Banner');
  const escBannerEnd = appSource.indexOf('syncTooltipAtPointer();', escBannerStart);
  assert.ok(escBannerStart > 0 && escBannerEnd > escBannerStart);
  const escBlock = appSource.slice(escBannerStart, escBannerEnd);

  // Run the escalation banner block in a minimal DOM harness
  const listeners = new Map();
  const makeEl = (id) => ({
    id,
    value: '',
    disabled: false,
    innerHTML: '',
    textContent: '',
    classes: new Set(),
    classList: {
      add(c) {
        this.classes.add(c);
      },
      remove(c) {
        this.classes.delete(c);
      },
      toggle(c) {
        if (this.classes.has(c)) {
          this.classes.delete(c);
          return false;
        }
        this.classes.add(c);
        return true;
      },
      contains(c) {
        return this.classes.has(c);
      },
    },
    setAttribute() {},
    removeAttribute() {},
    focus() {},
    querySelectorAll() {
      return [];
    },
    querySelector() {
      return submitBtn;
    },
    addEventListener(ev, cb) {
      listeners.set(`${id}:${ev}`, cb);
    },
  });
  // Bind classList.classes properly
  const fixEl = (el) => {
    el.classList.classes = el.classes;
    return el;
  };
  const escBox = fixEl(makeEl('escalation-container'));
  const replyInput = fixEl(makeEl('esc-reply-input'));
  const replyForm = fixEl(makeEl('esc-reply-form'));
  const dismissBtn = fixEl(makeEl('btn-dismiss-esc'));
  const approveBtn = fixEl(makeEl('btn-approve-rec'));
  const toggleFullBtn = fixEl(makeEl('btn-toggle-esc-full'));
  const submitBtn = fixEl(makeEl('esc-submit-btn'));
  const byId = {
    'escalation-container': escBox,
    'esc-reply-input': replyInput,
    'esc-reply-form': replyForm,
    'btn-dismiss-esc': dismissBtn,
    'btn-approve-rec': approveBtn,
    'btn-toggle-esc-full': toggleFullBtn,
  };
  let nextActionResult = false;
  const actionCalls = [];
  const bannerUi = {
    locallyDismissedKeys: new Set(),
    lastEscalationKey: '',
    expandedEscalationKey: '',
  };
  const renderBanner = new Function(
    'data',
    'document',
    'ui',
    'esc',
    'tipAttr',
    'linkifyRepoRefs',
    'openConversationInHost',
    'postOperatorAction',
    escBlock
  );
  const escPayload = {
    escalation: {
      key: 'sw1:board:9',
      kind: 'decision',
      source: "coord'test",
      summary: 'Pick storage adapter',
      options: [{ id: 'A', label: 'Use SQLite' }],
      recommendation: 'Option A',
      recommendedOptionId: 'A',
    },
  };
  renderBanner(
    escPayload,
    { getElementById: (id) => byId[id] || null },
    bannerUi,
    escFn,
    () => '',
    (s) => escFn(s),
    () => {},
    async (p, btn) => {
      actionCalls.push({ p, btn });
      return nextActionResult;
    }
  );
  assert.equal(escBox.classes.has('hidden'), false);
  assert.equal(escBox.innerHTML.includes("coord'test"), false, 'Single quote in source must be escaped');

  // Type a custom reply and simulate a FAILED request (`nextActionResult = false`)
  replyInput.value = 'Keep PostgreSQL and add retry backoff';
  nextActionResult = false;
  await listeners.get('esc-reply-form:submit')({ preventDefault() {} });
  assert.equal(actionCalls.length, 1);
  assert.equal(
    escBox.classes.has('hidden'),
    false,
    'Escalation banner must remain visible when postOperatorAction fails'
  );
  assert.equal(
    replyInput.value,
    'Keep PostgreSQL and add retry backoff',
    'Typed escalation reply must remain intact when postOperatorAction fails'
  );
  assert.equal(bannerUi.locallyDismissedKeys.has('sw1:board:9'), false);

  // Now simulate a SUCCEEDING request (`nextActionResult = true`) -> banner hides & clears
  nextActionResult = true;
  await listeners.get('esc-reply-form:submit')({ preventDefault() {} });
  assert.equal(actionCalls.length, 2);
  assert.equal(escBox.classes.has('hidden'), true, 'Escalation banner hides once request succeeds');
  assert.equal(bannerUi.locallyDismissedKeys.has('sw1:board:9'), true);
});

test('2.13a: failed refreshPrs, refreshIssues, and refreshMergedPrs do not advance lastSuccessAt or last_good_sync_utc', async () => {
  const {
    refreshPrs,
    refreshIssues,
    refreshMergedPrs,
    getRepoCache,
    readGhMetaCache,
    writeGhMetaCache,
  } = await import(MAIN_MJS);

  const tmpDir = initTempGitRepo('stage-d-sync-');
  try {
    const fixedGoodUtc = '2026-11-20T08:15:00.000Z';
    writeGhMetaCache(tmpDir, {
      issues: { 10: { number: 10, title: 'Real cached issue', state: 'OPEN', labels: [] } },
      syncOk: true,
      lastGoodSyncUtc: fixedGoodUtc,
    });
    const rc = getRepoCache(tmpDir);
    rc.info.data = {
      repoSlug: 'acme-corp/widget-app',
      owner: 'acme-corp',
      name: 'widget-app',
      host: 'github.com',
      ghCli: 'gh',
      deliveryMode: 'github_pr',
    };
    rc.info.updatedAt = Date.now();
    rc.sync.lastSuccessAt = fixedGoodUtc;

    // 0. refreshPrs throwing or returning cached list while syncWarning indicates stale cache
    await refreshPrs(tmpDir, true, async () => {
      throw new Error('gh api failed');
    });
    assert.equal(readGhMetaCache(tmpDir).lastGoodSyncUtc, fixedGoodUtc);
    assert.equal(rc.sync.lastSuccessAt, fixedGoodUtc);

    writeGhMetaCache(tmpDir, {
      syncOk: false,
      lastGoodSyncUtc: fixedGoodUtc,
      syncWarning: 'GitHub API unreachable; serving cached PR state',
    });
    await refreshPrs(tmpDir, true, async () => [{ number: 101, title: 'Cached PR' }]);
    assert.equal(
      readGhMetaCache(tmpDir).lastGoodSyncUtc,
      fixedGoodUtc,
      'Stale cached PR sync must not advance lastGoodSyncUtc'
    );
    assert.equal(rc.sync.lastSuccessAt, fixedGoodUtc);

    // 1. refreshIssues returning a non-array GitHub error object must NOT advance last_good_sync_utc
    await refreshIssues(tmpDir, true, async () => ({ message: 'API rate limit exceeded' }));
    const afterBadIssues = readGhMetaCache(tmpDir);
    assert.equal(
      afterBadIssues.lastGoodSyncUtc,
      fixedGoodUtc,
      'Non-array error response in refreshIssues must not advance lastGoodSyncUtc'
    );
    assert.ok(afterBadIssues.syncWarning, 'Failed refreshIssues must record syncWarning');

    // 2. refreshIssues throwing must NOT advance last_good_sync_utc
    await refreshIssues(tmpDir, true, async () => {
      throw new Error('502 Bad Gateway');
    });
    assert.equal(readGhMetaCache(tmpDir).lastGoodSyncUtc, fixedGoodUtc);

    // 3. refreshMergedPrs returning a non-array error object or throwing must NOT advance last_good_sync_utc
    await refreshMergedPrs(tmpDir, true, async () => ({ message: 'Server Error' }));
    assert.equal(
      readGhMetaCache(tmpDir).lastGoodSyncUtc,
      fixedGoodUtc,
      'Non-array error response in refreshMergedPrs must not advance lastGoodSyncUtc'
    );
    await refreshMergedPrs(tmpDir, true, async () => {
      throw new Error('ETIMEDOUT');
    });
    assert.equal(readGhMetaCache(tmpDir).lastGoodSyncUtc, fixedGoodUtc);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('2.13b: bracketed numbers in PR titles never mark another ticket as merged', async () => {
  const { buildFullState, refreshMergedPrs, getRepoCache, extractIssuesFromPr } =
    await import(MAIN_MJS);

  // Direct unit checks on extractIssuesFromPr:
  // `[#99]`, `[99]`, `(Part of #99)`, `(see #99)`, `(verifying #99)`, and own PR `(#500)` do NOT match
  assert.deepEqual(
    extractIssuesFromPr({ number: 500, title: '[#99] chore: release notes (#500)', head_branch: 'chore/release' }),
    []
  );
  assert.deepEqual(
    extractIssuesFromPr({ number: 500, title: '[99] docs: clarify setup (see #99)', head_branch: 'docs/setup' }),
    []
  );
  assert.deepEqual(
    extractIssuesFromPr({ number: 500, title: 'feat: add retry (Part of #99)', head_branch: 'feat/retry' }),
    []
  );
  // Explicit Closes #10 and clean bundle list (#10, #24) still work on open PRs
  assert.deepEqual(extractIssuesFromPr({ title: 'feat: unify router (#10, #24)' }), [10, 24]);
  assert.deepEqual(
    extractIssuesFromPr({ number: 500, title: 'fix: handle null token (Closes #10)', head_branch: 'fix/null-token' }),
    [10]
  );

  // Full board state + refreshMergedPrs check:
  // Ticket #10 is genuinely closed by merged PR #501 (`feat/10-auth`, `Closes #10`),
  // whose title ALSO mentions `[#99]` and `(Part of #99)`!
  // And merged PR #502 (`chore/notes`) has title `chore: changelog (#99) [#88] [77]`.
  // Ticket #99 and Ticket #88 are open in Gate 1 / Gate 3 and MUST NOT be marked merged (Gate 6)!
  const tmpDir = initTempGitRepo('stage-d-brackets-');
  try {
    const rc = getRepoCache(tmpDir);
    rc.info.data = {
      repoSlug: 'acme-corp/widget-app',
      owner: 'acme-corp',
      name: 'widget-app',
      host: 'github.com',
      ghCli: 'gh',
      deliveryMode: 'github_pr',
    };
    rc.info.updatedAt = Date.now();
    await refreshMergedPrs(tmpDir, true, async () => [
      {
        number: 501,
        merged_at: '2026-11-23T20:00:00Z',
        title: '[#99] feat(auth): session refresh (Part of #99) (#501)',
        body: 'Closes #10\n\nFollow-up work tracked in #99.',
        head: { ref: 'feat/10-auth' },
        user: { login: 'dev-user', type: 'User' },
      },
      {
        number: 502,
        merged_at: '2026-11-23T20:05:00Z',
        title: 'chore: release notes (#99) [#88] [77]',
        body: 'Mentions #99 and #88 for context only.',
        head: { ref: 'chore/release-notes' },
        user: { login: 'dev-user', type: 'User' },
      },
    ]);

    const nowMs = Date.parse('2026-11-23T20:10:00Z');
    const snap = buildFullState(
      {},
      {
        repoRoot: tmpDir,
        swarm: {
          id: 'sw-bracket-test',
          title: 'Bracket Test',
          mode: 'swarm',
          isLive: true,
          members: {},
        },
        repo: {
          repoSlug: 'acme-corp/widget-app',
          webBaseUrl: 'https://github.com/acme-corp/widget-app',
          mergedRetentionHours: 24,
          settleSeconds: 300,
        },
        issues: {
          10: { number: 10, title: 'Session refresh', state: 'CLOSED', labels: ['area:auth'] },
          88: { number: 88, title: 'Open ticket 88', state: 'OPEN', labels: ['area:auth'] },
          99: { number: 99, title: 'Open umbrella ticket 99', state: 'OPEN', labels: ['area:auth'] },
        },
        prs: [],
        mergedPrs: {
          501: {
            number: 501,
            mergedAt: '2026-11-23T20:00:00Z',
            title: '[#99] feat(auth): session refresh (Part of #99) (#501)',
            closingIssues: [10],
            headRefName: 'feat/10-auth',
          },
          502: {
            number: 502,
            mergedAt: '2026-11-23T20:05:00Z',
            title: 'chore: release notes (#99) [#88] [77]',
            headRefName: 'chore/release-notes',
          },
        },
        transitions: [
          { seq: 1, ts: '2026-11-23T19:00:00Z', issue: 10, event: 'PLAN_APPROVED', agent: 'coordinator' },
          { seq: 2, ts: '2026-11-23T19:05:00Z', issue: 88, event: 'PLAN_APPROVED', agent: 'coordinator' },
          { seq: 3, ts: '2026-11-23T19:10:00Z', issue: 99, event: 'RED_TESTS_READY', agent: 'dev-99' },
        ],
        boardMsgs: [
          {
            seq: 1,
            time: '2026-11-23 20:00:05 UTC',
            agent: 'pr-mgr',
            kind: 'post',
            text: '[#10] MERGED PR #501: [#99] feat(auth): session refresh (Part of #99)',
          },
          {
            seq: 2,
            time: '2026-11-23 20:05:05 UTC',
            agent: 'pr-mgr',
            kind: 'post',
            text: 'MERGED PR #502: chore: release notes (#99) [#88]',
          },
        ],
        prsUpdatedAt: nowMs,
      },
      { nowMs }
    );

    assert.equal(
      rc.tombstones[88],
      undefined,
      'refreshMergedPrs must not tombstone #88 from [#88] in PR #502 title'
    );
    assert.equal(
      rc.tombstones[99],
      undefined,
      'refreshMergedPrs must not tombstone #99 from [#99]/(#99)/(Part of #99) in PR titles'
    );
    assert.equal(rc.tombstones[10]?.terminal, true, 'refreshMergedPrs tombstones #10 from Closes #10');

    const t10 = snap.tickets.find((t) => t.issue === 10);
    const t88 = snap.tickets.find((t) => t.issue === 88);
    const t99 = snap.tickets.find((t) => t.issue === 99);
    assert.equal(t10?.gate, 6, 'Ticket #10 closed by PR #501 must be in Gate 6 (Merged)');
    assert.notEqual(
      t88?.gate,
      6,
      'Ticket #88 mentioned as [#88] in PR #502 title must NOT be marked merged'
    );
    assert.notEqual(
      t99?.gate,
      6,
      'Ticket #99 mentioned as [#99], (#99), and (Part of #99) in PR titles must NOT be marked merged'
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
