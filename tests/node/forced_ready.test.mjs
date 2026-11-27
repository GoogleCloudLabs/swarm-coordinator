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

// Forced Ready checks on the Scorecard: counts out of PRs marked Ready, listed
// events with PR/time/reason, separate escape rates with the 5-PR minimum, zero-forced
// display, legacy records without `forced`, and window scoping.

import './_isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BOARD_DIR = path.join(REPO_ROOT, 'sidecars', 'board');
const board = await import(path.join(BOARD_DIR, 'main.mjs'));
const demo = await import(path.join(BOARD_DIR, 'demo_fixtures.mjs'));
const { renderScorecardHtml } = await import('./_scorecard_page.mjs');
const { computeScorecard, runScorecardCli, buildFullState } = board;

const SLUG = 'acme-org/widget-api';
const T0 = Date.parse('2026-11-05T09:00:00Z');

function visibleText(html) {
  return String(html || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function ledgerRow(
  issue,
  { pr = issue + 1000, merged = true, gate = merged ? 6 : 5, updatedAtMs = T0 + issue * 60_000 } = {}
) {
  return {
    key: `${SLUG}#${issue}`,
    repoSlug: SLUG,
    issue,
    prNumber: pr,
    title: `Ticket ${issue}`,
    area: 'area:api',
    gate,
    merged,
    advRounds: 1,
    updatedAtMs,
  };
}

function escapeRow(pr, classification = 'escape', extra = {}) {
  return {
    ts: '2026-11-05T14:00:00Z',
    repo_slug: SLUG,
    pr,
    issue: pr - 1000,
    title: `Ticket ${pr - 1000}`,
    area: 'area:api',
    human_reviewers: ['reviewer1'],
    reviewer_comments: [
      { author: 'reviewer1', path: 'src/api.py', line: 10, body: 'Handle null input.' },
    ],
    distilled: false,
    classification,
    rule: `rule for ${classification}`,
    classifier: 1,
    ...extra,
  };
}

function makeTempProject(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coord-forced-ready-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const gitDir = path.join(dir, '.git');
  const cfgDir = path.join(dir, '.agents', 'coordinator');
  const runtimeDir = path.join(cfgDir, 'runtime');
  fs.mkdirSync(gitDir, { recursive: true });
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.writeFileSync(
    path.join(gitDir, 'config'),
    `[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = https://github.com/${SLUG}.git\n`
  );
  fs.writeFileSync(
    path.join(cfgDir, 'coordinator.json'),
    JSON.stringify({ base_branch: 'main' })
  );
  fs.writeFileSync(
    path.join(runtimeDir, 'escape_sweep.json'),
    JSON.stringify({ swept_at: '2026-11-05T15:00:00Z', repo_slug: SLUG })
  );
  return { dir, runtimeDir };
}

test('AC1: forced Ready counts distinct PRs, handles mixed/repeated bounces, unmerged PRs, and ledger-ordered last20 window', (t) => {
  const { dir, runtimeDir } = makeTempProject(t);
  // 22 tickets total. Give issue #1 the newest updatedAtMs and issues #2 and #3 the oldest
  // updatedAtMs so last20 (ordered by updatedAtMs, not issue number or transition ts) keeps
  // #1 and drops #2 and #3.
  const ledger = Array.from({ length: 22 }, (_, idx) => {
    const issue = idx + 1;
    let updatedAtMs = T0 + issue * 60_000;
    if (issue === 1) updatedAtMs = T0 + 100 * 60_000;
    if (issue === 2) updatedAtMs = T0 + 1 * 60_000;
    if (issue === 3) updatedAtMs = T0 + 2 * 60_000;
    // Issue 20 stays unmerged in Gate 5.
    return ledgerRow(issue, { merged: issue !== 20, gate: issue !== 20 ? 6 : 5, updatedAtMs });
  });
  fs.writeFileSync(
    path.join(runtimeDir, 'board_ledger.jsonl'),
    ledger.map((r) => JSON.stringify(r)).join('\n') + '\n'
  );

  const transitions = [
    // Issue 1 (earliest ts & lowest issue #, but newest updatedAtMs -> INSIDE last20): forced & merged.
    { seq: 1, ts: '2026-11-05T09:05:00Z', issue: 1, pr: 1001, event: 'TAKEOVER', forced: true, reason: 'newest ledger row override' },
    { seq: 2, ts: '2026-11-05T09:10:00Z', issue: 1, pr: 1001, event: 'MERGED' },
    // Issue 2 (oldest updatedAtMs -> OUTSIDE last20): checked & merged.
    { seq: 3, ts: '2026-11-05T09:15:00Z', issue: 2, pr: 1002, event: 'TAKEOVER' },
    { seq: 4, ts: '2026-11-05T09:20:00Z', issue: 2, pr: 1002, event: 'MERGED' },
    // Issue 3 (2nd oldest updatedAtMs -> OUTSIDE last20, even though ts is later): checked then forced, merged.
    { seq: 5, ts: '2026-11-05T10:00:00Z', issue: 3, pr: 1003, event: 'TAKEOVER' },
    { seq: 6, ts: '2026-11-05T10:05:00Z', issue: 3, pr: 1003, event: 'BOUNCE', origin: 'CODE_BUG', reason: 'Fix edge case' },
    { seq: 7, ts: '2026-11-05T10:10:00Z', issue: 3, pr: 1003, event: 'TAKEOVER', forced: true, reason: 're-ready after CI queue jam' },
    { seq: 8, ts: '2026-11-05T10:15:00Z', issue: 3, pr: 1003, event: 'MERGED' },
    // Issue 4 (inside last20): forced first, bounced, then checked on 2nd TAKEOVER -> 1 forced PR, 1 forced event.
    { seq: 9, ts: '2026-11-05T10:20:00Z', issue: 4, pr: 1004, event: 'TAKEOVER', forced: true, reason: 'initial manual override' },
    { seq: 10, ts: '2026-11-05T10:25:00Z', issue: 4, pr: 1004, event: 'BOUNCE', origin: 'SPEC', reason: 'Adjust output key' },
    { seq: 11, ts: '2026-11-05T10:30:00Z', issue: 4, pr: 1004, event: 'TAKEOVER' },
    { seq: 12, ts: '2026-11-05T10:35:00Z', issue: 4, pr: 1004, event: 'MERGED' },
    // Issue 5 (inside last20): forced TWICE (bounce in between) -> 1 forced PR, 2 forced events.
    { seq: 13, ts: '2026-11-05T10:40:00Z', issue: 5, pr: 1005, event: 'TAKEOVER', forced: true, reason: 'first forced takeover on 1005' },
    { seq: 14, ts: '2026-11-05T10:45:00Z', issue: 5, pr: 1005, event: 'BOUNCE', origin: 'CODE_BUG', reason: 'Fix second finding' },
    { seq: 15, ts: '2026-11-05T10:50:00Z', issue: 5, pr: 1005, event: 'TAKEOVER', forced: true, reason: 'second forced takeover on 1005' },
    { seq: 16, ts: '2026-11-05T10:55:00Z', issue: 5, pr: 1005, event: 'MERGED' },
    // Issue 20 (inside last20): forced TAKEOVER on unmerged PR -> counts in Ready, not merged escapes.
    { seq: 17, ts: '2026-11-05T11:00:00Z', issue: 20, pr: 1020, event: 'TAKEOVER', forced: true, reason: 'unmerged ready override' },
    // Issue 21 (inside last20): checked twice, merged.
    { seq: 18, ts: '2026-11-05T11:10:00Z', issue: 21, pr: 1021, event: 'TAKEOVER' },
    { seq: 19, ts: '2026-11-05T11:15:00Z', issue: 21, pr: 1021, event: 'TAKEOVER' },
    { seq: 20, ts: '2026-11-05T11:20:00Z', issue: 21, pr: 1021, event: 'MERGED' },
  ];
  fs.writeFileSync(
    path.join(runtimeDir, 'transitions.jsonl'),
    transitions.map((tr) => JSON.stringify(tr)).join('\n') + '\n'
  );

  const allCard = runScorecardCli({ repoDir: dir, window: 'all', full: true });
  assert.equal(allCard.kpis.trackedTickets, 22);
  assert.deepEqual(allCard.kpis.forcedReady, {
    forcedPrs: 5,
    checkedPrs: 2,
    readyPrs: 7,
    forcedEvents: 6,
    unmatchedCount: 0,
    minMergedPrs: 5,
    forcedEscapes: { escapes: 0, mergedPrs: 4, ratePct: null },
    checkedEscapes: { escapes: 0, mergedPrs: 2, ratePct: null },
    noReadyRecord: { escapes: 0, mergedPrs: 0 },
  });
  assert.deepEqual(
    allCard.forcedReadyEvents.map((e) => e.pr).sort((a, b) => a - b),
    [1001, 1003, 1004, 1005, 1005, 1020]
  );

  const last20Card = runScorecardCli({ repoDir: dir, window: 'last20', full: true });
  assert.equal(last20Card.kpis.trackedTickets, 20);
  assert.deepEqual(last20Card.kpis.forcedReady, {
    forcedPrs: 4,
    checkedPrs: 1,
    readyPrs: 5,
    forcedEvents: 5,
    unmatchedCount: 0,
    minMergedPrs: 5,
    forcedEscapes: { escapes: 0, mergedPrs: 3, ratePct: null },
    checkedEscapes: { escapes: 0, mergedPrs: 1, ratePct: null },
    noReadyRecord: { escapes: 0, mergedPrs: 0 },
  });
  // PR 1001 stays in last20 (newest updatedAtMs), PR 1003 drops out, PR 1005 appears twice.
  assert.deepEqual(
    last20Card.forcedReadyEvents.map((e) => e.pr).sort((a, b) => a - b),
    [1001, 1004, 1005, 1005, 1020]
  );

  const html = renderScorecardHtml(last20Card, { slug: SLUG, expanded: { forcedReady: true } });
  assert.match(visibleText(html), /4 of 5 PRs/);
});

test('AC2: forced event list includes PR, time, and HTML-escaped long reason on the page', () => {
  const longReason =
    'CI runner <img src=x onerror=alert(1)> & "status" hung because ' +
    'extra detail '.repeat(25) +
    'END-OF-REASON-MARKER';
  const transitions = [
    {
      seq: 1,
      ts: '2026-11-06T12:34:56Z',
      issue: 401,
      pr: 1401,
      event: 'TAKEOVER',
      forced: true,
      agent: 'coordinator',
      head_oid: 'abc1234',
      reason: longReason,
    },
    { seq: 2, ts: '2026-11-06T12:40:00Z', issue: 401, pr: 1401, event: 'MERGED' },
  ];
  const sc = computeScorecard([ledgerRow(401, { pr: 1401 })], {
    repoSlug: SLUG,
    transitions,
  });
  assert.ok(Array.isArray(sc.forcedReadyEvents), 'forcedReadyEvents must be an array');
  assert.equal(sc.forcedReadyEvents.length, 1);
  assert.deepEqual(
    {
      pr: sc.forcedReadyEvents[0].pr,
      ts: sc.forcedReadyEvents[0].ts,
      reason: sc.forcedReadyEvents[0].reason,
    },
    { pr: 1401, ts: '2026-11-06T12:34:56Z', reason: longReason }
  );

  const html = renderScorecardHtml(sc, { slug: SLUG, expanded: { forcedReady: true } });
  const text = visibleText(html);
  assert.match(text, /PR #1401/);
  assert.match(text, /2026-11-06T12:34:56Z/);
  assert.ok(!html.includes('<img src=x onerror=alert(1)>'), 'HTML in reason must be escaped');
  assert.ok(
    html.includes('&lt;img src=x onerror=alert(1)&gt; &amp; &quot;status&quot;'),
    'escaped reason text must appear on the page'
  );
  assert.ok(text.includes('END-OF-REASON-MARKER'), 'full long reason must reach the page');
});

test('AC3: forced vs checked escape rates show apart with counts and omit rate below 5 merged PRs', () => {
  const buildScenario = (forcedSpecs, checkedSpecs) => {
    const records = [];
    const transitions = [];
    const escapes = [];
    let seq = 0;
    let issue = 1;
    for (const isEsc of forcedSpecs) {
      const pr = 1000 + issue;
      records.push(ledgerRow(issue, { pr }));
      transitions.push({
        seq: ++seq,
        ts: '2026-11-05T10:00:00Z',
        issue,
        pr,
        event: 'TAKEOVER',
        forced: true,
        reason: `forced ${issue}`,
      });
      transitions.push({ seq: ++seq, ts: '2026-11-05T10:30:00Z', issue, pr, event: 'MERGED' });
      if (isEsc) escapes.push(escapeRow(pr, 'escape'));
      issue += 1;
    }
    for (const isEsc of checkedSpecs) {
      const pr = 1000 + issue;
      records.push(ledgerRow(issue, { pr }));
      transitions.push({ seq: ++seq, ts: '2026-11-05T10:00:00Z', issue, pr, event: 'TAKEOVER' });
      transitions.push({ seq: ++seq, ts: '2026-11-05T10:30:00Z', issue, pr, event: 'MERGED' });
      if (isEsc) escapes.push(escapeRow(pr, 'escape'));
      issue += 1;
    }
    return computeScorecard(records, { repoSlug: SLUG, transitions, humanEscapes: escapes });
  };

  // Both below 5 (4 forced with 2 escapes, 4 checked with 1 escape): rates omitted, counts shown.
  const bothSmall = buildScenario([true, true, false, false], [true, false, false, false]);
  assert.ok(bothSmall.kpis.forcedReady, 'forcedReady KPI must be present');
  assert.deepEqual(bothSmall.kpis.forcedReady.forcedEscapes, {
    escapes: 2,
    mergedPrs: 4,
    ratePct: null,
  });
  assert.deepEqual(bothSmall.kpis.forcedReady.checkedEscapes, {
    escapes: 1,
    mergedPrs: 4,
    ratePct: null,
  });
  const bothSmallText = visibleText(renderScorecardHtml(bothSmall, { slug: SLUG }));
  assert.match(bothSmallText, /2 of 4/);
  assert.match(bothSmallText, /1 of 4/);
  assert.doesNotMatch(bothSmallText, /forced[^.;]*50%/i);
  assert.doesNotMatch(bothSmallText, /checked[^.;]*25%/i);

  // Forced < 5 (3 merged, 1 escape -> null), Checked == 5 (5 merged, 1 escape -> 20%).
  const forcedSmall = buildScenario([true, false, false], [true, false, false, false, false]);
  assert.deepEqual(forcedSmall.kpis.forcedReady.forcedEscapes, {
    escapes: 1,
    mergedPrs: 3,
    ratePct: null,
  });
  assert.deepEqual(forcedSmall.kpis.forcedReady.checkedEscapes, {
    escapes: 1,
    mergedPrs: 5,
    ratePct: 20,
  });
  const forcedSmallText = visibleText(renderScorecardHtml(forcedSmall, { slug: SLUG }));
  assert.match(forcedSmallText, /1 of 3/);
  assert.doesNotMatch(forcedSmallText, /forced[^.;]*33%/i);
  assert.match(forcedSmallText, /checked\s+20%\s*\(1 of 5\)/i);

  // Forced == 5 (5 merged, 3 escapes -> 60%), Checked < 5 (4 merged, 1 escape -> null).
  const checkedSmall = buildScenario(
    [true, true, true, false, false],
    [true, false, false, false]
  );
  assert.deepEqual(checkedSmall.kpis.forcedReady.forcedEscapes, {
    escapes: 3,
    mergedPrs: 5,
    ratePct: 60,
  });
  assert.deepEqual(checkedSmall.kpis.forcedReady.checkedEscapes, {
    escapes: 1,
    mergedPrs: 4,
    ratePct: null,
  });
  const checkedSmallText = visibleText(renderScorecardHtml(checkedSmall, { slug: SLUG }));
  assert.match(checkedSmallText, /forced\s+60%\s*\(3 of 5\)/i);
  assert.match(checkedSmallText, /1 of 4/);
  assert.doesNotMatch(checkedSmallText, /checked[^.;]*25%/i);

  // Both >= 5 (5 forced with 2 escapes -> 40%, 10 checked with 1 escape -> 10%).
  const bothEnough = buildScenario(
    [true, true, false, false, false],
    [true, false, false, false, false, false, false, false, false, false]
  );
  assert.deepEqual(bothEnough.kpis.forcedReady.forcedEscapes, {
    escapes: 2,
    mergedPrs: 5,
    ratePct: 40,
  });
  assert.deepEqual(bothEnough.kpis.forcedReady.checkedEscapes, {
    escapes: 1,
    mergedPrs: 10,
    ratePct: 10,
  });
});

test('AC5: with zero forced events or no transitions at all, Scorecard says none visibly', () => {
  const records = [ledgerRow(1), ledgerRow(2)];
  const transitions = [
    { seq: 1, ts: '2026-11-05T10:00:00Z', issue: 1, pr: 1001, event: 'TAKEOVER' },
    { seq: 2, ts: '2026-11-05T10:10:00Z', issue: 1, pr: 1001, event: 'MERGED' },
    { seq: 3, ts: '2026-11-05T10:20:00Z', issue: 2, pr: 1002, event: 'TAKEOVER' },
    { seq: 4, ts: '2026-11-05T10:30:00Z', issue: 2, pr: 1002, event: 'MERGED' },
  ];
  const sc = computeScorecard(records, { repoSlug: SLUG, transitions });
  assert.ok(sc.kpis.forcedReady, 'forcedReady KPI must be present');
  assert.equal(sc.kpis.forcedReady.forcedPrs, 0);
  assert.equal(sc.kpis.forcedReady.checkedPrs, 2);
  assert.equal(sc.kpis.forcedReady.readyPrs, 2);
  assert.equal(sc.kpis.forcedReady.forcedEvents, 0);
  assert.deepEqual(sc.forcedReadyEvents, []);

  const text = visibleText(
    renderScorecardHtml(sc, { slug: SLUG, expanded: { forcedReady: false } })
  );
  assert.match(text, /Forced Ready:\s*none/i);

  // Old project with ledger rows and no transitions on record at all.
  const noTransitions = computeScorecard(records, { repoSlug: SLUG, transitions: [] });
  assert.ok(noTransitions.kpis.forcedReady, 'forcedReady KPI must be present with no transitions');
  assert.equal(noTransitions.kpis.forcedReady.forcedPrs, 0);
  assert.equal(noTransitions.kpis.forcedReady.readyPrs, 0);
  assert.deepEqual(noTransitions.forcedReadyEvents, []);
  const noTrText = visibleText(
    renderScorecardHtml(noTransitions, { slug: SLUG, expanded: { forcedReady: false } })
  );
  assert.match(noTrText, /Forced Ready:\s*none/i);
});

test('AC6: old records without forced and non-boolean forced values count as checked', () => {
  const records = [1, 2, 3, 4, 5, 6].map((i) => ledgerRow(i));
  const transitions = [
    { seq: 1, ts: '2026-11-05T10:00:00Z', issue: 1, pr: 1001, event: 'TAKEOVER' },
    { seq: 2, ts: '2026-11-05T10:05:00Z', issue: 1, pr: 1001, event: 'MERGED' },
    { seq: 3, ts: '2026-11-05T10:10:00Z', issue: 2, pr: 1002, event: 'TAKEOVER', forced: false },
    { seq: 4, ts: '2026-11-05T10:15:00Z', issue: 2, pr: 1002, event: 'MERGED' },
    { seq: 5, ts: '2026-11-05T10:20:00Z', issue: 3, pr: 1003, event: 'TAKEOVER', forced: 'true' },
    { seq: 6, ts: '2026-11-05T10:25:00Z', issue: 3, pr: 1003, event: 'MERGED' },
    { seq: 7, ts: '2026-11-05T10:30:00Z', issue: 4, pr: 1004, event: 'TAKEOVER', forced: 'yes' },
    { seq: 8, ts: '2026-11-05T10:35:00Z', issue: 4, pr: 1004, event: 'MERGED' },
    { seq: 9, ts: '2026-11-05T10:40:00Z', issue: 5, pr: 1005, event: 'TAKEOVER', forced: null },
    { seq: 10, ts: '2026-11-05T10:45:00Z', issue: 5, pr: 1005, event: 'MERGED' },
    { seq: 11, ts: '2026-11-05T10:50:00Z', issue: 6, pr: 1006, event: 'TAKEOVER', forced: 1 },
    { seq: 12, ts: '2026-11-05T10:55:00Z', issue: 6, pr: 1006, event: 'MERGED' },
  ];
  const sc = computeScorecard(records, {
    repoSlug: SLUG,
    transitions,
    humanEscapes: [escapeRow(1003, 'escape')],
  });
  assert.ok(sc.kpis.forcedReady, 'forcedReady KPI must be present');
  assert.equal(sc.kpis.forcedReady.forcedPrs, 0);
  assert.equal(sc.kpis.forcedReady.checkedPrs, 6);
  assert.equal(sc.kpis.forcedReady.readyPrs, 6);
  assert.deepEqual(sc.forcedReadyEvents, []);
  assert.deepEqual(sc.kpis.forcedReady.checkedEscapes, {
    escapes: 1,
    mergedPrs: 6,
    ratePct: 17,
  });
});

test('Demo Mode Scorecard shows sample forced Ready figures while plain demo state stays unchanged', () => {
  const sc = computeScorecard(demo.DEMO_LEDGER_RECORDS, {
    repoSlug: demo.DEMO_REPO_INFO.repoSlug,
    humanEscapes: demo.DEMO_HUMAN_ESCAPES,
    ciFailures: demo.DEMO_CI_FAILURES,
    ...demo.DEMO_SCORECARD_EXTRAS,
  });
  assert.ok(sc.kpis.forcedReady, 'forcedReady KPI must be present');
  assert.ok(sc.kpis.forcedReady.forcedPrs >= 1, 'demo Scorecard includes a forced Ready sample');
  assert.ok(sc.forcedReadyEvents.length >= 1, 'demo Scorecard lists the forced Ready event');
  assert.ok(
    demo.DEMO_TRANSITIONS.every((tr) => tr.forced !== true),
    'plain demo state transitions stay unchanged'
  );
  const demoState = buildFullState({ demo: true });
  for (const t of demoState.tickets || []) {
    assert.equal('forced' in t, false, 'plain demo board ticket should not carry forced');
  }
});

test('B2: forced TAKEOVER without --pr resolves to its ticket PR and keeps unmatched separate', () => {
  const records = [
    ledgerRow(7, { pr: 1007 }),
    ledgerRow(8, { pr: 1008, merged: false, gate: 5 }),
    ledgerRow(9, { pr: 0, merged: false, gate: 5 }),
  ];
  const transitions = [
    // Ticket 7: forced TAKEOVER with no pr, then checked TAKEOVER with pr 1007, then MERGED pr 1007.
    { seq: 1, ts: '2026-11-05T10:00:00Z', issue: 7, pr: null, event: 'TAKEOVER', forced: true, reason: 'manual override without pr' },
    { seq: 2, ts: '2026-11-05T10:05:00Z', issue: 7, pr: 1007, event: 'TAKEOVER' },
    { seq: 3, ts: '2026-11-05T10:10:00Z', issue: 7, pr: 1007, event: 'MERGED' },
    // Ticket 8: forced TAKEOVER without pr on unmerged ticket whose ledger row carries prNumber 1008.
    { seq: 4, ts: '2026-11-05T10:20:00Z', issue: 8, pr: null, event: 'TAKEOVER', forced: true, reason: 'uses ledger prNumber' },
    // Ticket 9: forced TAKEOVER without pr and no PR anywhere -> counted in unmatchedCount, outside the 3 groups.
    { seq: 5, ts: '2026-11-05T10:30:00Z', issue: 9, pr: null, event: 'TAKEOVER', forced: true, reason: 'unmatched local event' },
  ];
  const sc = computeScorecard(records, {
    repoSlug: SLUG,
    transitions,
    humanEscapes: [escapeRow(1007, 'escape')],
  });
  assert.equal(sc.kpis.forcedReady.forcedPrs, 2);
  assert.equal(sc.kpis.forcedReady.checkedPrs, 0);
  assert.equal(sc.kpis.forcedReady.readyPrs, 2);
  assert.equal(sc.kpis.forcedReady.unmatchedCount, 1);
  assert.deepEqual(sc.kpis.forcedReady.forcedEscapes, { escapes: 1, mergedPrs: 1, ratePct: null });
  assert.deepEqual(sc.kpis.forcedReady.checkedEscapes, { escapes: 0, mergedPrs: 0, ratePct: null });
  assert.deepEqual(sc.kpis.forcedReady.noReadyRecord, { escapes: 0, mergedPrs: 0 });
  assert.deepEqual(
    sc.forcedReadyEvents.map((e) => [e.issue, e.pr]).sort((a, b) => a[0] - b[0]),
    [
      [7, 1007],
      [8, 1008],
      [9, 0],
    ]
  );
  const text = visibleText(renderScorecardHtml(sc, { slug: SLUG }));
  assert.match(text, /1 could not be matched/);
});

test('B3: duplicate TAKEOVER in both archive.jsonl and transitions.jsonl is counted and listed once', (t) => {
  const { dir, runtimeDir } = makeTempProject(t);
  fs.writeFileSync(
    path.join(runtimeDir, 'board_ledger.jsonl'),
    JSON.stringify(ledgerRow(1, { pr: 1001 })) + '\n'
  );
  const dup = {
    seq: 1,
    ts: '2026-11-05T10:00:00Z',
    issue: 1,
    pr: 1001,
    event: 'TAKEOVER',
    forced: true,
    reason: 'archived and live copy',
  };
  const merged = { seq: 2, ts: '2026-11-05T10:15:00Z', issue: 1, pr: 1001, event: 'MERGED' };
  fs.writeFileSync(
    path.join(runtimeDir, 'archive.jsonl'),
    [
      JSON.stringify({ archive_kind: 'transition', archived_at: '2026-11-06T00:00:00Z', ...dup }),
      JSON.stringify({ archive_kind: 'transition', archived_at: '2026-11-06T00:00:00Z', ...merged }),
    ].join('\n') + '\n'
  );
  fs.writeFileSync(
    path.join(runtimeDir, 'transitions.jsonl'),
    [JSON.stringify(dup), JSON.stringify(merged)].join('\n') + '\n'
  );
  const card = runScorecardCli({ repoDir: dir, full: true });
  assert.equal(card.kpis.forcedReady.forcedPrs, 1);
  assert.equal(card.kpis.forcedReady.forcedEvents, 1);
  assert.equal(card.forcedReadyEvents.length, 1);
});

test('B4: forced, checked, and noReadyRecord groups add up to overall escape totals', () => {
  const records = [1, 2, 3, 4, 5, 6, 7].map((i) => ledgerRow(i));
  const transitions = [
    { seq: 1, ts: '2026-11-05T10:00:00Z', issue: 1, pr: 1001, event: 'TAKEOVER', forced: true, reason: 'f1' },
    { seq: 2, ts: '2026-11-05T10:05:00Z', issue: 1, pr: 1001, event: 'MERGED' },
    { seq: 3, ts: '2026-11-05T10:10:00Z', issue: 2, pr: 1002, event: 'TAKEOVER', forced: true, reason: 'f2' },
    { seq: 4, ts: '2026-11-05T10:15:00Z', issue: 2, pr: 1002, event: 'MERGED' },
    { seq: 5, ts: '2026-11-05T10:20:00Z', issue: 3, pr: 1003, event: 'TAKEOVER', forced: true, reason: 'f3' },
    { seq: 6, ts: '2026-11-05T10:25:00Z', issue: 3, pr: 1003, event: 'MERGED' },
    { seq: 7, ts: '2026-11-05T10:30:00Z', issue: 4, pr: 1004, event: 'TAKEOVER' },
    { seq: 8, ts: '2026-11-05T10:35:00Z', issue: 4, pr: 1004, event: 'MERGED' },
    { seq: 9, ts: '2026-11-05T10:40:00Z', issue: 5, pr: 1005, event: 'TAKEOVER' },
    { seq: 10, ts: '2026-11-05T10:45:00Z', issue: 5, pr: 1005, event: 'MERGED' },
    { seq: 11, ts: '2026-11-05T10:50:00Z', issue: 6, pr: 1006, event: 'TAKEOVER' },
    { seq: 12, ts: '2026-11-05T10:55:00Z', issue: 6, pr: 1006, event: 'MERGED' },
    // Issue 7 merged with no TAKEOVER on record.
    { seq: 13, ts: '2026-11-05T11:00:00Z', issue: 7, pr: 1007, event: 'MERGED' },
  ];
  const sc = computeScorecard(records, {
    repoSlug: SLUG,
    transitions,
    humanEscapes: [escapeRow(1001, 'escape'), escapeRow(1004, 'escape'), escapeRow(1007, 'escape')],
  });
  const fr = sc.kpis.forcedReady;
  assert.deepEqual(fr.forcedEscapes, { escapes: 1, mergedPrs: 3, ratePct: null });
  assert.deepEqual(fr.checkedEscapes, { escapes: 1, mergedPrs: 3, ratePct: null });
  assert.deepEqual(fr.noReadyRecord, { escapes: 1, mergedPrs: 1 });
  assert.equal(
    fr.forcedEscapes.mergedPrs + fr.checkedEscapes.mergedPrs + fr.noReadyRecord.mergedPrs,
    sc.kpis.humanEscapes.mergedPrs
  );
  assert.equal(
    fr.forcedEscapes.escapes + fr.checkedEscapes.escapes + fr.noReadyRecord.escapes,
    sc.kpis.humanEscapes.escapes
  );
  const text = visibleText(renderScorecardHtml(sc, { slug: SLUG }));
  assert.match(text, /no Ready record: 1 of 1/);
});

test('B6: TAKEOVER without --pr matches MERGED issue key before row prNumber or unmatched', () => {
  // Probe D: forced TAKEOVER (no pr), MERGED (no pr), ledger row has prNumber 1031, escape on issue 31.
  const probeD = computeScorecard([ledgerRow(31, { pr: 1031 })], {
    repoSlug: SLUG,
    transitions: [
      { seq: 1, ts: '2026-11-05T10:00:00Z', issue: 31, pr: null, event: 'TAKEOVER', forced: true, reason: 'probe D' },
      { seq: 2, ts: '2026-11-05T10:15:00Z', issue: 31, pr: null, event: 'MERGED' },
    ],
    humanEscapes: [escapeRow(0, 'escape', { issue: 31 })],
  });
  assert.equal(probeD.kpis.forcedReady.forcedPrs, 1);
  assert.equal(probeD.kpis.forcedReady.unmatchedCount, 0);
  assert.deepEqual(probeD.kpis.forcedReady.forcedEscapes, { escapes: 1, mergedPrs: 1, ratePct: null });
  assert.deepEqual(probeD.kpis.forcedReady.checkedEscapes, { escapes: 0, mergedPrs: 0, ratePct: null });
  assert.deepEqual(probeD.kpis.forcedReady.noReadyRecord, { escapes: 0, mergedPrs: 0 });
  assert.equal(
    probeD.kpis.forcedReady.forcedEscapes.mergedPrs +
      probeD.kpis.forcedReady.checkedEscapes.mergedPrs +
      probeD.kpis.forcedReady.noReadyRecord.mergedPrs,
    probeD.kpis.humanEscapes.mergedPrs
  );
  assert.equal(
    probeD.kpis.forcedReady.forcedEscapes.escapes +
      probeD.kpis.forcedReady.checkedEscapes.escapes +
      probeD.kpis.forcedReady.noReadyRecord.escapes,
    probeD.kpis.humanEscapes.escapes
  );

  // Probe E: forced TAKEOVER (no pr), MERGED (no pr), ledger row has NO prNumber, escape on issue 32.
  const probeE = computeScorecard([ledgerRow(32, { pr: 0 })], {
    repoSlug: SLUG,
    transitions: [
      { seq: 1, ts: '2026-11-05T10:00:00Z', issue: 32, pr: null, event: 'TAKEOVER', forced: true, reason: 'probe E' },
      { seq: 2, ts: '2026-11-05T10:15:00Z', issue: 32, pr: null, event: 'MERGED' },
    ],
    humanEscapes: [escapeRow(0, 'escape', { issue: 32 })],
  });
  assert.equal(probeE.kpis.forcedReady.forcedPrs, 1);
  assert.equal(probeE.kpis.forcedReady.unmatchedCount, 0);
  assert.deepEqual(probeE.kpis.forcedReady.forcedEscapes, { escapes: 1, mergedPrs: 1, ratePct: null });
  assert.deepEqual(probeE.kpis.forcedReady.noReadyRecord, { escapes: 0, mergedPrs: 0 });
  assert.equal(
    probeE.kpis.forcedReady.forcedEscapes.mergedPrs +
      probeE.kpis.forcedReady.checkedEscapes.mergedPrs +
      probeE.kpis.forcedReady.noReadyRecord.mergedPrs,
    probeE.kpis.humanEscapes.mergedPrs
  );
  assert.equal(
    probeE.kpis.forcedReady.forcedEscapes.escapes +
      probeE.kpis.forcedReady.checkedEscapes.escapes +
      probeE.kpis.forcedReady.noReadyRecord.escapes,
    probeE.kpis.humanEscapes.escapes
  );

  // Ambiguous multi-PR ticket: TAKEOVER without pr stays unmatched when ticket has 2 PRs.
  const multiPr = computeScorecard([ledgerRow(33, { pr: 1034 })], {
    repoSlug: SLUG,
    transitions: [
      { seq: 1, ts: '2026-11-05T10:00:00Z', issue: 33, pr: 1033, event: 'TAKEOVER', forced: true, reason: 'pr 1033' },
      { seq: 2, ts: '2026-11-05T10:10:00Z', issue: 33, pr: 1033, event: 'MERGED' },
      { seq: 3, ts: '2026-11-05T10:20:00Z', issue: 33, pr: 1034, event: 'TAKEOVER' },
      { seq: 4, ts: '2026-11-05T10:30:00Z', issue: 33, pr: 1034, event: 'MERGED' },
      { seq: 5, ts: '2026-11-05T10:40:00Z', issue: 33, pr: null, event: 'TAKEOVER', forced: true, reason: 'ambiguous' },
    ],
  });
  assert.equal(multiPr.kpis.forcedReady.forcedPrs, 1);
  assert.equal(multiPr.kpis.forcedReady.checkedPrs, 1);
  assert.equal(multiPr.kpis.forcedReady.unmatchedCount, 1);
  assert.deepEqual(multiPr.kpis.forcedReady.forcedEscapes, { escapes: 0, mergedPrs: 1, ratePct: null });
  assert.deepEqual(multiPr.kpis.forcedReady.checkedEscapes, { escapes: 0, mergedPrs: 1, ratePct: null });
  assert.deepEqual(multiPr.kpis.forcedReady.noReadyRecord, { escapes: 0, mergedPrs: 0 });
});
