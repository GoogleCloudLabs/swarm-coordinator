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

// Two faults found on a project whose only swarm was archived.
//
// 1. A project that was never swept has no escape records. That is not "no escapes": the
//    Scorecard shows no rate until every merged pull request on record was swept once.
// 2. A history row that only a worker's copy number made is dropped when old history is
//    carried over and whenever history is saved, with or without a live swarm.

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
const { renderScorecardHtml } = await import('./_scorecard_page.mjs');
const { computeScorecard, buildRepoScorecard, LedgerStore } = board;

const SLUG = 'acme-org/widget-api';
const T0 = Date.parse('2026-11-03T09:00:00Z');
const SWEEP_COMMAND = 'coord_cli.py escapes --reclassify --all-merged';

function mergedRow(issue, extra = {}) {
  return {
    key: `${SLUG}#${issue}`,
    repoSlug: SLUG,
    issue,
    prNumber: issue + 1000,
    title: `Ticket ${issue}`,
    area: 'area:api',
    devFamily: 'claude',
    gate: 6,
    merged: true,
    advRounds: 1,
    updatedAtMs: T0 + issue * 1000,
    ...extra,
  };
}

function project(t, { merged = 6, escapes = null, marker = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-escape-sweep-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repoDir = path.join(dir, 'widget-api');
  const runtimeDir = path.join(repoDir, '.agents', 'coordinator', 'runtime');
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, '.agents', 'coordinator', 'coordinator.json'), '{}');
  const transitions = Array.from({ length: merged }, (_, i) => ({
    seq: i + 1,
    ts: new Date(T0 + (i + 1) * 60_000).toISOString(),
    issue: i + 1,
    pr: i + 1001,
    event: 'MERGED',
  }));
  fs.writeFileSync(
    path.join(runtimeDir, 'transitions.jsonl'),
    transitions.map((r) => JSON.stringify(r)).join('\n') + (transitions.length ? '\n' : '')
  );
  if (escapes) {
    fs.writeFileSync(
      path.join(runtimeDir, 'human_escapes.jsonl'),
      escapes.map((r) => JSON.stringify(r)).join('\n') + '\n'
    );
  }
  if (marker) fs.writeFileSync(path.join(runtimeDir, 'escape_sweep.json'), JSON.stringify(marker));
  const records = Array.from({ length: merged }, (_, i) => mergedRow(i + 1));
  return { repoDir, runtimeDir, records };
}

function escapeRecord(pr, extra = {}) {
  return {
    ts: '2026-11-03T12:00:00Z',
    repo_slug: SLUG,
    pr,
    issue: pr - 1000,
    human_reviewers: ['reviewer1'],
    reviewer_comments: [{ author: 'reviewer1', path: null, line: null, body: 'Handle the empty list.' }],
    distilled: true,
    classification: 'escape',
    rule: 'changes_requested',
    classifier: 3,
    ...extra,
  };
}

test('a project that was never swept shows no escape rate, and says how to get one', (t) => {
  const { repoDir, records } = project(t);
  const sc = buildRepoScorecard({ repoRoot: repoDir, repoSlug: SLUG, records });
  const counts = sc.kpis.humanEscapes;
  assert.equal(counts.ratePct, null);
  assert.equal(sc.kpis.humanEscapeRatePct, null);
  assert.equal(counts.mergedPrs, 6);
  assert.equal(counts.unclassified, 0);
  assert.ok(counts.rateReason.includes(SWEEP_COMMAND), counts.rateReason);
  assert.match(counts.rateReason, /6 merged pull requests/);
  assert.ok(sc.humanEscapeNote.includes(SWEEP_COMMAND), sc.humanEscapeNote);
  // No group shows a zero either.
  assert.ok(sc.byModelFamily.length > 0);
  for (const row of sc.byModelFamily) assert.equal(row.humanEscapePct, null);
  // The page shows the neutral dash and the reason, and no "0%".
  const html = renderScorecardHtml(sc);
  const card = html.slice(html.indexOf('Human Review Escape Rate</div>'));
  assert.match(card.slice(0, 400), /—/);
  assert.ok(card.slice(0, 900).includes('escapes --reclassify --all-merged'));
  assert.doesNotMatch(card.slice(0, 900), /0 not classified/);
  assert.doesNotMatch(card.slice(0, 900), /0 of 6 merged PRs/);
  // The short form the CLI prints carries the same answer.
  assert.equal(board.summarizeScorecard(sc).kpis.humanEscapes.ratePct, null);
});

test('after a finished sweep the rate is a number, also when the sweep found nothing', (t) => {
  const marker = { swept_at: '2026-11-04T10:00:00Z', repo_slug: SLUG, merged_prs: 6, classifier: 3 };
  const clean = project(t, { marker });
  const none = buildRepoScorecard({ repoRoot: clean.repoDir, repoSlug: SLUG, records: clean.records });
  assert.equal(none.kpis.humanEscapes.ratePct, 0);
  assert.equal(none.kpis.humanEscapes.rateReason, '');
  assert.equal(none.humanEscapeNote, '');

  const found = project(t, { marker, escapes: [escapeRecord(1002, { found_by: 'sweep' })] });
  const sc = buildRepoScorecard({ repoRoot: found.repoDir, repoSlug: SLUG, records: found.records });
  assert.deepEqual(
    [sc.kpis.humanEscapes.escapes, sc.kpis.humanEscapes.mergedPrs, sc.kpis.humanEscapes.ratePct],
    [1, 6, 17]
  );
});

test('a record the sweep added counts as a sweep for a project swept before 0.5.1', (t) => {
  const { repoDir, records } = project(t, { escapes: [escapeRecord(1003, { found_by: 'sweep' })] });
  const sc = buildRepoScorecard({ repoRoot: repoDir, repoSlug: SLUG, records });
  assert.equal(sc.kpis.humanEscapes.ratePct, 17);
  assert.equal(sc.kpis.humanEscapes.rateReason, '');
});

test('a record from a sweep by this version that did not finish is not a finished sweep', (t) => {
  // The sweep read one pull request, saved its record and then could not read the rest.
  // It wrote no escape_sweep.json, so the rate is still not known.
  const { repoDir, records } = project(t, {
    escapes: [escapeRecord(1003, { classification: 'follow_up', found_by: 'sweep', sweep_classifier: 3 })],
  });
  const sc = buildRepoScorecard({ repoRoot: repoDir, repoSlug: SLUG, records });
  assert.equal(sc.kpis.humanEscapes.ratePct, null);
  assert.ok(sc.kpis.humanEscapes.rateReason.includes(SWEEP_COMMAND));
  // A sweep record of another project does not count for this one.
  assert.equal(board.escapesWereSwept(repoDir, SLUG, [{ pr: 9, repo_slug: 'acme-org/other', found_by: 'sweep' }]), false);
  assert.equal(board.escapesWereSwept(repoDir, SLUG, [{ pr: 9, repo_slug: SLUG, found_by: 'sweep' }]), true);
});

test('with no rate known, the effect check of a fix shows no escape rate either', () => {
  const records = Array.from({ length: 7 }, (_, i) => mergedRow(i + 1));
  const transitions = records.map((r, i) => ({
    seq: i + 1,
    ts: new Date(T0 + (i + 1) * 60_000).toISOString(),
    issue: r.issue,
    pr: r.prNumber,
    event: 'MERGED',
  }));
  const operatorActions = {
    'distill_escape::escape:1001': {
      id: 'distill_escape::escape:1001',
      action: 'distill_escape',
      key: 'escape:1001',
      state: 'done',
      area: 'area:api',
      baseline: {
        metric: 'area_escape_rate_pct',
        unit: '%',
        area: 'area:api',
        value: 50,
        appliedAt: new Date(T0 + 150_000).toISOString(),
        mergedPrsAtApply: [1001, 1002],
      },
    },
    'distill_escape::escape:1003': {
      id: 'distill_escape::escape:1003',
      action: 'distill_escape',
      key: 'escape:1003',
      state: 'requested',
      area: 'area:api',
      baseline: { metric: 'area_escape_rate_pct', unit: '%', area: 'area:api' },
    },
  };
  const opts = { repoSlug: SLUG, transitions, humanEscapes: [escapeRecord(1001)], operatorActions, effectCheckMinPrs: 3 };
  // Swept: the effect is measured.
  const swept = computeScorecard(records, opts);
  assert.equal(swept.actionEffects[0].status, 'improved');
  assert.equal(typeof swept.actionMeasures['distill_escape::escape:1003'], 'number');
  // Never swept: no figure, and the reason.
  const sc = computeScorecard(records, { ...opts, escapesSwept: false });
  assert.equal(sc.kpis.humanEscapes.ratePct, null);
  const effect = sc.actionEffects[0];
  assert.equal(effect.status, 'waiting');
  assert.equal(effect.afterValue, null);
  assert.ok(effect.summary.includes(SWEEP_COMMAND), effect.summary);
  assert.equal(sc.actionMeasures['distill_escape::escape:1003'], null);
  assert.doesNotMatch(renderScorecardHtml(sc), /Moved: 50% → 0%/);
  // The same in the last-20 window when none of its tickets is merged yet.
  const open = Array.from({ length: 20 }, (_, i) => ({
    key: `${SLUG}#${i + 50}`,
    repoSlug: SLUG,
    issue: i + 50,
    title: `Open ${i + 50}`,
    area: 'area:api',
    gate: 3,
    merged: false,
    updatedAtMs: T0 + 10_000_000 + i,
  }));
  const last20 = computeScorecard([...records, ...open], { ...opts, escapesSwept: false, window: 'last20' });
  assert.equal(last20.actionEffects[0].status, 'waiting');
});

test('records captured at merge time alone do not stand for a sweep', (t) => {
  // One escape was captured when its pull request merged. The five merged before the
  // capture existed were never read, so "1 of 6" would be a guess.
  const { repoDir, records } = project(t, { escapes: [escapeRecord(1006)] });
  const sc = buildRepoScorecard({ repoRoot: repoDir, repoSlug: SLUG, records });
  assert.equal(sc.kpis.humanEscapes.ratePct, null);
  assert.equal(sc.kpis.humanEscapes.escapes, 1);
  assert.ok(sc.kpis.humanEscapes.rateReason.includes(SWEEP_COMMAND));
});

test('a sweep noted for another project, or a note that cannot be read, is not a sweep', (t) => {
  const other = project(t, { marker: { swept_at: '2026-11-04T10:00:00Z', repo_slug: 'acme-org/other' } });
  assert.equal(
    buildRepoScorecard({ repoRoot: other.repoDir, repoSlug: SLUG, records: other.records }).kpis.humanEscapes.ratePct,
    null
  );
  const broken = project(t);
  fs.writeFileSync(path.join(broken.runtimeDir, 'escape_sweep.json'), '{not json');
  assert.equal(
    buildRepoScorecard({ repoRoot: broken.repoDir, repoSlug: SLUG, records: broken.records }).kpis.humanEscapes.ratePct,
    null
  );
  const noTime = project(t, { marker: { repo_slug: SLUG } });
  assert.equal(
    buildRepoScorecard({ repoRoot: noTime.repoDir, repoSlug: SLUG, records: noTime.records }).kpis.humanEscapes.ratePct,
    null
  );
});

test('the file init writes stands only for merges that came after it', (t) => {
  // The project in this fixture merged its pull requests from 09:01 to 09:06 on 3 Nov.
  const early = { swept_at: '2026-11-03T08:00:00Z', repo_slug: SLUG, merged_prs: 0, written_by: 'init' };
  const watched = project(t, { marker: early });
  assert.equal(
    buildRepoScorecard({ repoRoot: watched.repoDir, repoSlug: SLUG, records: watched.records }).kpis.humanEscapes.ratePct,
    0
  );
  // Written by init after merges that it could not see, such as history from before
  // 0.5.0 that the board carried over later: not a sweep of those.
  const late = { ...early, swept_at: '2026-11-03T09:03:30Z' };
  const unseen = project(t, { marker: late });
  const sc = buildRepoScorecard({ repoRoot: unseen.repoDir, repoSlug: SLUG, records: unseen.records });
  assert.equal(sc.kpis.humanEscapes.ratePct, null);
  assert.ok(sc.kpis.humanEscapes.rateReason.includes(SWEEP_COMMAND));
  // The same with no transition records at all: the merged history rows decide.
  const rowsOnly = project(t, { marker: { ...early, swept_at: '2026-11-03T09:00:03Z' } });
  fs.writeFileSync(path.join(rowsOnly.runtimeDir, 'transitions.jsonl'), '');
  assert.equal(
    buildRepoScorecard({ repoRoot: rowsOnly.repoDir, repoSlug: SLUG, records: rowsOnly.records }).kpis.humanEscapes.ratePct,
    null
  );
  // A file a finished sweep wrote is not held to this: the sweep read those merges.
  const swept = project(t, { marker: { swept_at: '2026-11-03T09:03:30Z', repo_slug: SLUG, merged_prs: 3 } });
  assert.equal(
    buildRepoScorecard({ repoRoot: swept.repoDir, repoSlug: SLUG, records: swept.records }).kpis.humanEscapes.ratePct,
    0
  );
});

test('a project with no merged pull requests is as before', (t) => {
  const { repoDir } = project(t, { merged: 0 });
  const sc = buildRepoScorecard({ repoRoot: repoDir, repoSlug: SLUG, records: [] });
  assert.equal(sc.kpis.humanEscapes.ratePct, 0);
  assert.equal(sc.kpis.humanEscapes.mergedPrs, 0);
  assert.equal(sc.kpis.humanEscapes.rateReason, '');
  assert.equal(sc.humanEscapeNote, '');
});

test('unclassified records and a missing sweep are both named in the reason', (t) => {
  const { repoDir, records } = project(t, {
    escapes: [escapeRecord(1001, { classification: undefined, rule: undefined, classifier: undefined })],
  });
  const sc = buildRepoScorecard({ repoRoot: repoDir, repoSlug: SLUG, records });
  assert.equal(sc.kpis.humanEscapes.ratePct, null);
  assert.equal(sc.kpis.humanEscapes.unclassified, 1);
  // One command does both jobs, so the reason names that one.
  assert.ok(sc.kpis.humanEscapes.rateReason.includes(SWEEP_COMMAND));
  assert.match(renderScorecardHtml(sc), /1 not classified/);
});

test('computeScorecard takes the sweep as done unless it is told otherwise', () => {
  const records = Array.from({ length: 4 }, (_, i) => mergedRow(i + 1));
  assert.equal(computeScorecard(records, { repoSlug: SLUG }).kpis.humanEscapes.ratePct, 0);
  const notSwept = computeScorecard(records, { repoSlug: SLUG, escapesSwept: false });
  assert.equal(notSwept.kpis.humanEscapes.ratePct, null);
  assert.ok(notSwept.kpis.humanEscapes.rateReason.includes(SWEEP_COMMAND));
  assert.equal(computeScorecard([], { repoSlug: SLUG, escapesSwept: false }).kpis.humanEscapes.ratePct, 0);
});

// ---------------------------------------------------------------------------
// Copy-number rows
// ---------------------------------------------------------------------------

const NOW = Date.parse('2026-11-20T12:00:00Z');

function oldRow(issue, extra) {
  return {
    key: `${SLUG}#${issue}`,
    repoSlug: SLUG,
    issue,
    title: `Issue #${issue}`,
    gate: 4,
    merged: false,
    updatedAtMs: NOW - 3_600_000,
    ...extra,
  };
}

// A project whose swarm is over: its transition records are in the archive.
function archivedProject(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-copy-rows-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repoDir = path.join(dir, 'widget-api');
  const runtimeDir = path.join(repoDir, '.agents', 'coordinator', 'runtime');
  fs.mkdirSync(runtimeDir, { recursive: true });
  const archived = [
    { seq: 1, ts: '2026-11-20T09:00:00Z', issue: 129, event: 'PLAN_APPROVED', archive_kind: 'transition' },
    { seq: 2, ts: '2026-11-20T09:10:00Z', issue: 301, event: 'PLAN_APPROVED', archive_kind: 'transition' },
  ];
  fs.writeFileSync(path.join(runtimeDir, 'archive.jsonl'), archived.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const rows = [
    // Made by the copy numbers of adv-rev-129-1 and adv-rev-129-2.
    oldRow(1, { workerMaxSteps: { 'adv-rev-129-1': 14 } }),
    oldRow(2, { workerMaxSteps: { 'adv-rev-129-2': 9 } }),
    // Rows with a record of their own, or that the rule cannot judge.
    oldRow(129, { workerMaxSteps: { 'adv-rev-129-1': 14, 'dev-129': 40 } }),
    oldRow(301, { workerMaxSteps: { 'dev-300-301': 20 } }),
    oldRow(403, { workerMaxSteps: { 'adv-rev-402-403': 11 }, gate: 6, merged: true }),
    oldRow(24, { workerMaxSteps: { 'dev-10-24': 30 }, prNumber: 150 }),
    oldRow(50, { workerMaxSteps: {} }),
  ];
  return { dir, repoDir, runtimeDir, rows, ledgerPath: path.join(runtimeDir, 'board_ledger.jsonl') };
}

function issuesInFile(ledgerPath) {
  return fs
    .readFileSync(ledgerPath, 'utf-8')
    .split('\n')
    .filter(Boolean)
    .map((ln) => JSON.parse(ln))
    .filter((r) => r.key)
    .map((r) => r.issue)
    .sort((a, b) => a - b);
}

test('carrying old history over drops copy-number rows when the only swarm is archived', (t) => {
  const { dir, repoDir, rows, ledgerPath } = archivedProject(t);
  const legacy = path.join(dir, 'old-ledger.jsonl');
  fs.writeFileSync(legacy, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const store = new LedgerStore({ repoRoot: repoDir, legacyLedgerPaths: [legacy] });
  const kept = store.getTicketRecords({ repoSlug: SLUG }).map((r) => r.issue).sort((a, b) => a - b);
  assert.deepEqual(kept, [24, 50, 129, 301, 403]);
  assert.deepEqual(issuesInFile(ledgerPath), [24, 50, 129, 301, 403]);
  const header = JSON.parse(fs.readFileSync(ledgerPath, 'utf-8').split('\n')[0]);
  assert.equal(header.rows, 5);
  // The notice counts what was saved, not what was read.
  const note = store.warnings.find((w) => w.kind === 'imported');
  assert.match(note.message, /^Read 5 tickets/);
  // The old file is left as it was.
  assert.equal(fs.readFileSync(legacy, 'utf-8').split('\n').filter(Boolean).length, 7);
});

test('a save drops copy-number rows that an earlier version left in the file', (t) => {
  const { repoDir, rows, ledgerPath } = archivedProject(t);
  fs.writeFileSync(
    ledgerPath,
    [JSON.stringify({ ledgerFormat: 2, rows: rows.length, legacyImportedSlugs: [SLUG] }), ...rows.map((r) => JSON.stringify(r))].join('\n') + '\n'
  );
  const store = new LedgerStore({ repoRoot: repoDir });
  // Reading alone changes nothing in the file.
  store.getTicketRecords({ repoSlug: SLUG });
  assert.deepEqual(issuesInFile(ledgerPath), [1, 2, 24, 50, 129, 301, 403]);
  // Any save does: here a snapshot of one unrelated ticket.
  store.recordSnapshot({
    repoSlug: SLUG,
    nowMs: NOW,
    tickets: [{ issue: 77, title: 'Another ticket', gate: 2, workers: [] }],
  });
  assert.deepEqual(issuesInFile(ledgerPath), [24, 50, 77, 129, 301, 403]);
  assert.deepEqual(
    store.getTicketRecords({ repoSlug: SLUG }).map((r) => r.issue).sort((a, b) => a - b),
    [24, 50, 77, 129, 301, 403]
  );
});

test('a ticket that was on the board is kept after a restart and when rows are taken over', (t) => {
  const { repoDir, ledgerPath } = archivedProject(t);
  const bundle = [
    { issue: 305, title: 'Second of a bundle', gate: 2, workers: [{ name: 'dev-304-305', kind: 'dev', steps: 3 }] },
  ];
  new LedgerStore({ repoRoot: repoDir }).recordSnapshot({ repoSlug: SLUG, nowMs: NOW, tickets: bundle });
  assert.deepEqual(issuesInFile(ledgerPath), [305]);
  // A new board process knows nothing but the file.
  const restarted = new LedgerStore({ repoRoot: repoDir });
  restarted.recordSnapshot({
    repoSlug: SLUG,
    nowMs: NOW + 120_000,
    tickets: [{ issue: 306, title: 'Later ticket', gate: 2, workers: [] }],
  });
  assert.deepEqual(issuesInFile(ledgerPath), [305, 306]);
  // Rows held in memory before the project was set up are taken over with what is known.
  const memory = new LedgerStore({ ledgerPath: '' });
  memory.recordSnapshot({
    repoSlug: SLUG,
    nowMs: NOW,
    tickets: [{ issue: 307, title: 'Bundle again', gate: 2, workers: [{ name: 'dev-304-307', kind: 'dev', steps: 2 }] }],
  });
  const onDisk = new LedgerStore({ repoRoot: repoDir });
  onDisk.adoptRows(memory);
  assert.deepEqual(issuesInFile(ledgerPath), [305, 306, 307]);
});

test('a transition file that cannot be read stops the drop on a save', (t) => {
  const { repoDir, runtimeDir, rows, ledgerPath } = archivedProject(t);
  fs.writeFileSync(
    path.join(runtimeDir, 'transitions.jsonl'),
    JSON.stringify({ seq: 9, ts: '2026-11-20T10:00:00Z', issue: 50, event: 'PLAN_APPROVED' }) + '\n'
  );
  // The archive is there but is over the read limit, so what it holds is not known.
  const big = path.join(runtimeDir, 'archive.jsonl');
  const line = JSON.stringify({ seq: 1, ts: '2026-11-20T09:00:00Z', issue: 301, event: 'PLAN_APPROVED', archive_kind: 'transition', pad: 'x'.repeat(4000) }) + '\n';
  fs.writeFileSync(big, line.repeat(2200));
  assert.ok(fs.statSync(big).size > 8 * 1024 * 1024);
  fs.writeFileSync(
    ledgerPath,
    [JSON.stringify({ ledgerFormat: 2, rows: rows.length, legacyImportedSlugs: [SLUG] }), ...rows.map((r) => JSON.stringify(r))].join('\n') + '\n'
  );
  const store = new LedgerStore({ repoRoot: repoDir });
  store.recordSnapshot({
    repoSlug: SLUG,
    nowMs: NOW,
    tickets: [{ issue: 77, title: 'Another ticket', gate: 2, workers: [] }],
  });
  assert.deepEqual(issuesInFile(ledgerPath), [1, 2, 24, 50, 77, 129, 301, 403]);
});

test('a row the board vouches for is marked in the file, and another board keeps the mark', (t) => {
  const { repoDir, ledgerPath } = archivedProject(t);
  // Left by 0.5.0: the second ticket of a bundle, with no mark and no record of its own.
  const row = oldRow(305, { workerMaxSteps: { 'dev-304-305': 10 }, changedAtMs: NOW - 5000 });
  fs.writeFileSync(
    ledgerPath,
    [JSON.stringify({ ledgerFormat: 2, rows: 1, legacyImportedSlugs: [SLUG] }), JSON.stringify(row)].join('\n') + '\n'
  );
  const other = new LedgerStore({ repoRoot: repoDir });
  other.getTicketRecords({ repoSlug: SLUG });
  const store = new LedgerStore({ repoRoot: repoDir });
  store.getTicketRecords({ repoSlug: SLUG });
  // Nothing to drop, but the mark is saved all the same.
  assert.equal(store.dropCopyNumberRows((n) => n === 305, SLUG), 0);
  const saved = fs.readFileSync(ledgerPath, 'utf-8').split('\n').filter(Boolean).map((ln) => JSON.parse(ln)).find((r) => r.issue === 305);
  assert.equal(saved.seenOnBoard, true);
  // A second board that loaded the row before the mark takes the marked row over.
  other.recordSnapshot({
    repoSlug: SLUG,
    nowMs: NOW + 120_000,
    tickets: [{ issue: 400, title: 'Next wave', gate: 2, workers: [] }],
  });
  assert.deepEqual(issuesInFile(ledgerPath), [305, 400]);
});

test('a ticket on the board now is never dropped as a copy-number row', (t) => {
  const { repoDir, ledgerPath } = archivedProject(t);
  const store = new LedgerStore({ repoRoot: repoDir });
  // Ticket 305 is the second ticket of the bundle dev-304-305 and has no record of its
  // own yet. It is on the board, so its row is kept through this save and later ones.
  const bundle = [
    { issue: 305, title: 'Second of a bundle', gate: 2, workers: [{ name: 'dev-304-305', kind: 'dev', steps: 3 }] },
  ];
  store.recordSnapshot({ repoSlug: SLUG, nowMs: NOW, tickets: bundle });
  assert.deepEqual(issuesInFile(ledgerPath), [305]);
  store.recordSnapshot({
    repoSlug: SLUG,
    nowMs: NOW + 120_000,
    tickets: [{ issue: 306, title: 'Later ticket', gate: 2, workers: [] }],
  });
  assert.deepEqual(issuesInFile(ledgerPath), [305, 306]);
});

test('with no transition record to judge by, a save drops nothing', (t) => {
  const { repoDir, runtimeDir, rows, ledgerPath } = archivedProject(t);
  fs.rmSync(path.join(runtimeDir, 'archive.jsonl'));
  fs.writeFileSync(
    ledgerPath,
    [JSON.stringify({ ledgerFormat: 2, rows: rows.length, legacyImportedSlugs: [SLUG] }), ...rows.map((r) => JSON.stringify(r))].join('\n') + '\n'
  );
  const store = new LedgerStore({ repoRoot: repoDir });
  store.recordSnapshot({
    repoSlug: SLUG,
    nowMs: NOW,
    tickets: [{ issue: 77, title: 'Another ticket', gate: 2, workers: [] }],
  });
  assert.deepEqual(issuesInFile(ledgerPath), [1, 2, 24, 50, 77, 129, 301, 403]);
});

test('showing an archived swarm drops the rows too', async (t) => {
  const { rows, ledgerPath } = archivedProject(t);
  fs.writeFileSync(
    ledgerPath,
    [JSON.stringify({ ledgerFormat: 2, rows: rows.length, legacyImportedSlugs: [SLUG] }), ...rows.map((r) => JSON.stringify(r))].join('\n') + '\n'
  );
  // A store with no project folder has no records of its own to judge by: the board
  // gives the evidence when it builds its view.
  const store = new LedgerStore({ ledgerPath });
  const member = (n) => ({
    conversation_id: `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`,
    role: 'adv-rev',
    model: 'claude-sonnet-high',
    killed: true,
    wake_mode: 'waiting',
  });
  board.buildFullState(
    {},
    {
      nowMs: NOW,
      swarm: {
        id: 'swarm-archived-0001',
        isLocalBoard: false,
        isArchived: true,
        title: 'Archived',
        members: { 'adv-rev-129-1': member(1), 'adv-rev-129-2': member(2) },
      },
      repo: { repoSlug: SLUG, webBaseUrl: 'https://github.com/acme-org/widget-api', mergedRetentionHours: 24, settleSeconds: 300 },
      transitions: [
        { seq: 1, ts: '2026-11-20T09:00:00Z', issue: 129, event: 'PLAN_APPROVED', agent: 'coordinator' },
        { seq: 2, ts: '2026-11-20T09:10:00Z', issue: 301, event: 'PLAN_APPROVED', agent: 'coordinator' },
      ],
      boardMsgs: [],
      issues: { 129: { number: 129, title: 'Retry transient errors', state: 'OPEN', labels: [] } },
      prs: [],
      prsUpdatedAt: NOW,
    },
    { nowMs: NOW, ledgerStore: store }
  );
  assert.deepEqual(issuesInFile(ledgerPath), [24, 50, 129, 301, 403]);
});
