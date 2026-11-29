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

// The board history file, the one place the board and the CLI keep their data, and the
// CLI Scorecard answer.

import { TEST_DATA_DIR, TEST_HOME } from './_isolate.mjs';
import { readBoardUiSource } from './_board_ui_src.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const MAIN = path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs');
const board = await import(MAIN);

const T0 = Date.parse('2026-11-07T10:00:00Z');
const SLUG = 'acme-org/widget-api';

function tmpDir(t, prefix = 'coord-history-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeProject(t, name = 'widget-api') {
  const repoDir = path.join(tmpDir(t), name);
  const runtimeDir = path.join(repoDir, '.agents', 'coordinator', 'runtime');
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, '.git', 'config'),
    `[remote "origin"]\n\turl = https://github.com/acme-org/${name}.git\n`
  );
  fs.writeFileSync(path.join(repoDir, '.agents', 'coordinator', 'coordinator.json'), '{}');
  return { repoDir, runtimeDir, slug: `acme-org/${name}` };
}

// A git checkout that `init` has never set up: no .agents/coordinator folder.
function makePlainFolder(t, name = 'plain-repo') {
  const dir = path.join(tmpDir(t), name);
  fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, '.git', 'config'),
    `[remote "origin"]\n\turl = https://github.com/acme-org/${name}.git\n`
  );
  return dir;
}

function ticket(issue, extra = {}) {
  return {
    issue,
    title: `Ticket ${issue} adds a thing`,
    gate: 2,
    epic: 'area:billing',
    workers: [{ kind: 'dev', name: `dev-${issue}`, model: 'gemini-pro-high', steps: 5 }],
    ...extra,
  };
}

function oldRow(slug, issue, extra = {}) {
  return {
    key: `${slug}#${issue}`,
    repoSlug: slug,
    issue,
    title: `Ticket ${issue} adds a thing`,
    area: 'area:billing',
    gate: 2,
    merged: false,
    prNumber: 0,
    testRounds: 0,
    advRounds: 0,
    bounceCycles: 0,
    bounceOrigins: [],
    humanEscape: false,
    changedFiles: [],
    steps: 1,
    updatedAtMs: T0,
    ...extra,
  };
}

function fileRows(p) {
  const lines = fs.readFileSync(p, 'utf-8').split('\n').filter(Boolean);
  return lines.map((l) => JSON.parse(l));
}

function listFilesDeep(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesDeep(p));
    else out.push(p);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 2.1 The history file
// ---------------------------------------------------------------------------

test('the history file holds one row per ticket however often a ticket changes', (t) => {
  const ledgerPath = path.join(tmpDir(t), 'board_ledger.jsonl');
  const store = new board.LedgerStore({ ledgerPath });
  for (let i = 0; i < 60; i++) {
    store.recordSnapshot({
      repoSlug: SLUG,
      nowMs: T0 + i * 60_000,
      tickets: [
        ticket(1, { gate: 2 + (i % 3) }),
        ticket(2, { gate: 3 + (i % 2) }),
        ticket(3, { gate: 4 }),
      ],
    });
  }
  const rows = fileRows(ledgerPath);
  assert.equal(rows[0].ledgerFormat, 2, 'the first line names the file shape');
  assert.equal(rows.length, 4, 'one header line and one row per ticket');
  assert.deepEqual(rows.slice(1).map((r) => r.issue).sort(), [1, 2, 3]);

  const reloaded = new board.LedgerStore({ ledgerPath });
  const byIssue = new Map(reloaded.getTicketRecords({ repoSlug: SLUG }).map((r) => [r.issue, r]));
  assert.equal(byIssue.get(1).gate, 2 + (59 % 3));
  assert.equal(byIssue.get(2).gate, 3 + (59 % 2));
  assert.deepEqual(reloaded.warnings, []);
});

test('a poll that changes only per-poll fields does not write the file', (t) => {
  const ledgerPath = path.join(tmpDir(t), 'board_ledger.jsonl');
  const store = new board.LedgerStore({ ledgerPath });
  const workers = (steps, killed) => [
    { kind: 'dev', name: 'dev-7', model: 'gemini-pro-high', steps, killed },
  ];
  const first = store.recordSnapshot({
    repoSlug: SLUG,
    nowMs: T0,
    tickets: [ticket(7, { workers: workers(5, false) })],
  });
  assert.equal(first.written, true);
  const before = fs.readFileSync(ledgerPath, 'utf-8');

  // Step counts rise on every poll, and the "all workers stopped" figure follows them.
  for (let i = 1; i <= 10; i++) {
    const res = store.recordSnapshot({
      repoSlug: SLUG,
      nowMs: T0 + i * 3_000,
      tickets: [ticket(7, { workers: workers(5 + i, i % 2 === 0) })],
    });
    assert.equal(res.written, false, `poll ${i} must not write`);
    assert.equal(res.appended, 0);
  }
  assert.equal(fs.readFileSync(ledgerPath, 'utf-8'), before);
  assert.equal(store.getTicketRecords({ repoSlug: SLUG })[0].steps, 15, 'memory is current');

  // The newest counts still reach the file, at most once a minute.
  const later = store.recordSnapshot({
    repoSlug: SLUG,
    nowMs: T0 + 61_000,
    tickets: [ticket(7, { workers: workers(16, false) })],
  });
  assert.equal(later.written, true);
  const reloaded = new board.LedgerStore({ ledgerPath });
  assert.equal(reloaded.getTicketRecords({ repoSlug: SLUG })[0].steps, 16);
});

test('the pull request number and changed files are stored on the row', (t) => {
  const ledgerPath = path.join(tmpDir(t), 'board_ledger.jsonl');
  const store = new board.LedgerStore({ ledgerPath });
  store.recordSnapshot({ repoSlug: SLUG, nowMs: T0, tickets: [ticket(9)] });
  // Nothing else about the ticket changes: only the pull request appears.
  store.recordSnapshot({
    repoSlug: SLUG,
    nowMs: T0 + 5_000,
    tickets: [ticket(9, { pr: { number: 412 }, changedFiles: ['server/billing.py', 'docs/a.md'] })],
  });
  const row = new board.LedgerStore({ ledgerPath }).getTicketRecords({ repoSlug: SLUG })[0];
  assert.equal(row.prNumber, 412);
  assert.deepEqual(row.changedFiles, ['docs/a.md', 'server/billing.py']);
});

test('the file is replaced by rename and no temporary file is left behind', (t) => {
  const dir = tmpDir(t);
  const ledgerPath = path.join(dir, 'board_ledger.jsonl');
  const store = new board.LedgerStore({ ledgerPath });
  for (let i = 0; i < 5; i++) {
    store.recordSnapshot({ repoSlug: SLUG, nowMs: T0 + i * 1000, tickets: [ticket(1, { gate: 2 + i })] });
  }
  assert.deepEqual(fs.readdirSync(dir), ['board_ledger.jsonl']);
});

test('a write that fails is reported and never thrown', (t) => {
  const dir = tmpDir(t);
  const blocker = path.join(dir, 'not-a-folder');
  fs.writeFileSync(blocker, 'x');
  const store = new board.LedgerStore({ ledgerPath: path.join(blocker, 'board_ledger.jsonl') });
  const res = store.recordSnapshot({ repoSlug: SLUG, nowMs: T0, tickets: [ticket(1)] });
  assert.equal(res.written, false);
  assert.equal(store.warnings.length, 1);
  assert.equal(store.warnings[0].kind, 'write_failed');
  assert.match(store.warnings[0].message, /board_ledger\.jsonl/);
  assert.equal(store.getTicketRecords({ repoSlug: SLUG }).length, 1, 'memory still has the row');
});

test('a file in the old shape is converted once and the old file is kept', (t) => {
  const dir = tmpDir(t);
  const ledgerPath = path.join(dir, 'ledger.jsonl');
  const lines = [];
  for (let i = 0; i < 200; i++) {
    for (const issue of [1, 2, 3]) {
      lines.push(JSON.stringify(oldRow(SLUG, issue, { gate: 1 + ((i + issue) % 5), steps: i, updatedAtMs: T0 + i })));
    }
    if (i === 50) lines.push('{"key": "broken');
  }
  const original = `${lines.join('\n')}\n{"key":"${SLUG}#4","repoSl`;
  fs.writeFileSync(ledgerPath, original);

  const store = new board.LedgerStore({ ledgerPath });
  const rows = store.getTicketRecords({ repoSlug: SLUG });
  assert.equal(rows.length, 3);
  for (const r of rows) {
    assert.equal(r.steps, 199, 'the newest row for each ticket is the one kept');
    assert.equal(r.gate, 1 + ((199 + r.issue) % 5));
  }

  const onDisk = fileRows(ledgerPath);
  assert.equal(onDisk[0].ledgerFormat, 2);
  assert.equal(onDisk.length, 4);
  const backups = fs.readdirSync(dir).filter((n) => n !== 'ledger.jsonl');
  assert.equal(backups.length, 1, `one backup expected, found ${backups}`);
  assert.match(backups[0], /^ledger\.jsonl\.old-shape/);
  assert.equal(fs.readFileSync(path.join(dir, backups[0]), 'utf-8'), original, 'backup is the old file');
  const note = store.warnings.find((w) => w.kind === 'converted');
  assert.ok(note, 'the conversion is reported');
  assert.match(note.details, /602 lines/);
  assert.match(note.details, /3 tickets/);
  assert.match(note.details, /2 lines could not be read/);

  // A second start finds the new shape and does nothing more.
  const again = new board.LedgerStore({ ledgerPath });
  assert.equal(again.getTicketRecords({ repoSlug: SLUG }).length, 3);
  assert.deepEqual(again.warnings, []);
  assert.equal(fs.readdirSync(dir).length, 2);
});

test('a read-only store reads the old shape and changes nothing on disk', (t) => {
  const dir = tmpDir(t);
  const ledgerPath = path.join(dir, 'ledger.jsonl');
  const original = [oldRow(SLUG, 1, { steps: 1 }), oldRow(SLUG, 1, { steps: 2 })]
    .map((r) => JSON.stringify(r))
    .join('\n');
  fs.writeFileSync(ledgerPath, original);
  const store = new board.LedgerStore({ ledgerPath, readOnly: true });
  assert.equal(store.getTicketRecords({ repoSlug: SLUG })[0].steps, 2);
  store.recordSnapshot({ repoSlug: SLUG, nowMs: T0, tickets: [ticket(5)] });
  assert.equal(fs.readFileSync(ledgerPath, 'utf-8'), original);
  assert.deepEqual(fs.readdirSync(dir), ['ledger.jsonl']);
});

test('the file is read line by line, across read-buffer edges and split characters', (t) => {
  const dir = tmpDir(t);
  const p = path.join(dir, 'rows.jsonl');
  const titles = ['Añadir café ☕ al menú', 'Ticket 数据库 migration', 'plain'];
  const body = titles.map((title, i) => JSON.stringify({ key: `k${i}`, title, pad: 'x'.repeat(100 * i) }));
  fs.writeFileSync(p, `${body.join('\n')}\n\n{"key":"partial`);
  for (const chunkBytes of [1, 7, 64, 1 << 20]) {
    const seen = [];
    const stats = board.readJsonLinesSync(p, (row) => seen.push(row), { chunkBytes });
    assert.deepEqual(seen.map((r) => r.title), titles, `chunk size ${chunkBytes}`);
    assert.equal(stats.lines, 4);
    assert.equal(stats.badLines, 1);
  }
});

test('a history file that cannot be read is reported and is not overwritten', (t) => {
  const dir = tmpDir(t);
  const ledgerPath = path.join(dir, 'board_ledger.jsonl');
  fs.mkdirSync(ledgerPath); // a folder where the file should be: every read fails
  const store = new board.LedgerStore({ ledgerPath });
  assert.equal(store.warnings.length, 1);
  assert.equal(store.warnings[0].kind, 'unreadable');
  assert.match(store.warnings[0].message, /board_ledger\.jsonl/);
  const res = store.recordSnapshot({ repoSlug: SLUG, nowMs: T0, tickets: [ticket(1)] });
  assert.equal(res.written, false);
  assert.ok(fs.statSync(ledgerPath).isDirectory(), 'what was there is left alone');
});

test('two boards writing one history file keep each other\'s newer rows', (t) => {
  const ledgerPath = path.join(tmpDir(t), 'board_ledger.jsonl');
  const a = new board.LedgerStore({ ledgerPath });
  const b = new board.LedgerStore({ ledgerPath });
  a.recordSnapshot({ repoSlug: SLUG, nowMs: T0, tickets: [ticket(1, { gate: 2 })] });
  b.recordSnapshot({ repoSlug: SLUG, nowMs: T0 + 1000, tickets: [ticket(2, { gate: 3 })] });
  a.recordSnapshot({ repoSlug: SLUG, nowMs: T0 + 2000, tickets: [ticket(1, { gate: 4 })] });
  const rows = new board.LedgerStore({ ledgerPath }).getTicketRecords({ repoSlug: SLUG });
  assert.deepEqual(
    rows.map((r) => [r.issue, r.gate]).sort(),
    [
      [1, 4],
      [2, 3],
    ]
  );
});

test('a damaged row in the history file is kept in a backup before the file is rewritten', (t) => {
  const dir = tmpDir(t);
  const ledgerPath = path.join(dir, 'board_ledger.jsonl');
  const good = new board.LedgerStore({ ledgerPath });
  good.recordSnapshot({ repoSlug: SLUG, nowMs: T0, tickets: [ticket(1), ticket(2), ticket(3), ticket(4)] });
  const lines = fs.readFileSync(ledgerPath, 'utf-8').split('\n');
  lines[2] = lines[2].slice(0, 40); // the row for one ticket is cut short
  const damaged = lines.join('\n');
  fs.writeFileSync(ledgerPath, damaged);

  const store = new board.LedgerStore({ ledgerPath });
  assert.equal(store.getTicketRecords({ repoSlug: SLUG }).length, 3);
  const warning = store.warnings.find((w) => w.kind === 'skipped_lines');
  assert.ok(warning);
  const backups = fs.readdirSync(dir).filter((n) => n.includes('.damaged'));
  assert.equal(backups.length, 1);
  assert.match(warning.message, new RegExp(backups[0].replaceAll('.', '\\.')));
  store.recordSnapshot({ repoSlug: SLUG, nowMs: T0 + 1000, tickets: [ticket(5)] });
  assert.equal(fs.readFileSync(path.join(dir, backups[0]), 'utf-8'), damaged, 'the damaged file is kept');
});

test('a damaged history file read many times is backed up once', (t) => {
  const dir = tmpDir(t);
  const ledgerPath = path.join(dir, 'board_ledger.jsonl');
  new board.LedgerStore({ ledgerPath }).recordSnapshot({ repoSlug: SLUG, nowMs: T0, tickets: [ticket(1), ticket(2)] });
  fs.writeFileSync(ledgerPath, fs.readFileSync(ledgerPath, 'utf-8').slice(0, -30));
  // Readers that never save, as the CLI is, and one store that looks again after a touch.
  for (let i = 0; i < 4; i++) new board.LedgerStore({ ledgerPath }).getTicketRecords({ repoSlug: SLUG });
  const store = new board.LedgerStore({ ledgerPath });
  for (let i = 1; i <= 3; i++) {
    const when = new Date(T0 + i * 60_000);
    fs.utimesSync(ledgerPath, when, when);
    store.getTicketRecords({ repoSlug: SLUG });
  }
  const backups = fs.readdirSync(dir).filter((n) => n.includes('.damaged'));
  assert.equal(backups.length, 1, `${backups}`);
});

test('a row newer in memory than in the file is written back at the next save', (t) => {
  const ledgerPath = path.join(tmpDir(t), 'board_ledger.jsonl');
  const a = new board.LedgerStore({ ledgerPath });
  a.recordSnapshot({ repoSlug: SLUG, nowMs: T0, tickets: [ticket(1)] });
  a.recordSnapshot({ repoSlug: SLUG, nowMs: T0 + 2000, tickets: [ticket(1, { pr: { number: 77 } })] });
  // Another board saved in between and its older row for ticket 1 reached the file last.
  const rows = fileRows(ledgerPath);
  rows[1] = { ...rows[1], prNumber: 0, changedAtMs: T0 };
  fs.writeFileSync(ledgerPath, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(ledgerPath, later, later);
  // Nothing about the ticket changes on this poll; the file is still put right.
  const res = a.recordSnapshot({ repoSlug: SLUG, nowMs: T0 + 3000, tickets: [ticket(1, { pr: { number: 77 } })] });
  assert.equal(res.written, true);
  assert.equal(fileRows(ledgerPath)[1].prNumber, 77);
});

test('a conversion that failed is tried again without a restart', (t) => {
  const dir = tmpDir(t);
  const ledgerPath = path.join(dir, 'ledger.jsonl');
  fs.writeFileSync(ledgerPath, `${JSON.stringify(oldRow(SLUG, 1))}\n`);
  fs.mkdirSync(`${ledgerPath}.old-shape.bak`); // the first backup name is taken ...
  const realNow = Date.now;
  let nowValue = realNow();
  t.mock.method(Date, 'now', () => nowValue);
  fs.mkdirSync(`${ledgerPath}.old-shape.${nowValue}.bak`); // ... and so is the second
  const store = new board.LedgerStore({ ledgerPath });
  assert.deepEqual(store.warnings.map((w) => w.kind), ['convert_failed']);
  assert.equal(fileRows(ledgerPath)[0].ledgerFormat, undefined, 'left as it was');
  nowValue += 61_000;
  store.recordSnapshot({ repoSlug: SLUG, nowMs: T0, tickets: [ticket(2)] });
  assert.equal(fileRows(ledgerPath)[0].ledgerFormat, 2);
  assert.deepEqual(store.warnings.map((w) => w.kind), ['converted']);
});

test('a write cut short never replaces the file', (t) => {
  const dir = tmpDir(t);
  const p = path.join(dir, 'state.json');
  fs.writeFileSync(p, 'old and whole\n');
  const script = path.join(dir, 'write.mjs');
  fs.writeFileSync(
    script,
    `const board = await import(${JSON.stringify(MAIN)});
     let threw = false;
     try { board.writeFileAtomicSync(${JSON.stringify(p)}, 'x'.repeat(1024 * 1024)); } catch { threw = true; }
     console.log(JSON.stringify({ threw }));`
  );
  // A file size limit stands in for a full disk: the write stops part way.
  const proc = spawnSync('sh', ['-c', 'ulimit -f 64; exec "$0" "$1"', process.execPath, script], {
    encoding: 'utf-8',
    env: process.env,
  });
  assert.equal(proc.status, 0, proc.stderr);
  assert.deepEqual(JSON.parse(proc.stdout.trim().split('\n').pop()), { threw: true });
  assert.equal(fs.readFileSync(p, 'utf-8'), 'old and whole\n');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['state.json', 'write.mjs']);
});

test('a pull request number saved by one board is not undone by another', (t) => {
  const ledgerPath = path.join(tmpDir(t), 'board_ledger.jsonl');
  const a = new board.LedgerStore({ ledgerPath });
  const b = new board.LedgerStore({ ledgerPath });
  a.recordSnapshot({ repoSlug: SLUG, nowMs: T0, tickets: [ticket(1)] });
  b.recordSnapshot({ repoSlug: SLUG, nowMs: T0 + 1000, tickets: [ticket(1)] });
  // Board A learns the pull request; nothing else about the ticket changes.
  a.recordSnapshot({
    repoSlug: SLUG,
    nowMs: T0 + 2000,
    tickets: [ticket(1, { pr: { number: 77 }, changedFiles: ['a.py'] })],
  });
  // Board B, which has not seen the pull request yet, saves another ticket.
  b.recordSnapshot({ repoSlug: SLUG, nowMs: T0 + 3000, tickets: [ticket(2)] });
  const row = new board.LedgerStore({ ledgerPath }).getTicketRecords({ repoSlug: SLUG }).find((r) => r.issue === 1);
  assert.equal(row.prNumber, 77);
  assert.deepEqual(row.changedFiles, ['a.py']);
});

test('a history file that is a link stays a link', (t) => {
  const dir = tmpDir(t);
  const real = path.join(dir, 'real.jsonl');
  const link = path.join(dir, 'board_ledger.jsonl');
  fs.writeFileSync(real, '');
  fs.symlinkSync(real, link);
  const store = new board.LedgerStore({ ledgerPath: link });
  store.recordSnapshot({ repoSlug: SLUG, nowMs: T0, tickets: [ticket(1)] });
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.equal(fileRows(real).length, 2);
});

test('a history file that becomes readable again is used without a restart', (t) => {
  const dir = tmpDir(t);
  const ledgerPath = path.join(dir, 'board_ledger.jsonl');
  fs.mkdirSync(ledgerPath);
  const store = new board.LedgerStore({ ledgerPath });
  assert.deepEqual(store.warnings.map((w) => w.kind), ['unreadable']);
  store.recordSnapshot({ repoSlug: SLUG, nowMs: T0, tickets: [ticket(1)] });
  fs.rmdirSync(ledgerPath);
  const res = store.recordSnapshot({ repoSlug: SLUG, nowMs: T0 + 1000, tickets: [ticket(1, { gate: 3 })] });
  assert.equal(res.written, true);
  assert.deepEqual(store.warnings, []);
  assert.equal(new board.LedgerStore({ ledgerPath }).getTicketRecords({ repoSlug: SLUG })[0].gate, 3);
});

test('old history that could not be read is tried again at the next start', (t) => {
  const { repoDir, runtimeDir, slug } = makeProject(t);
  const dir = tmpDir(t);
  const first = path.join(dir, 'first.jsonl');
  const second = path.join(dir, 'second.jsonl');
  fs.mkdirSync(first); // cannot be read
  fs.writeFileSync(path.join(first, 'x'), 'x');
  fs.writeFileSync(second, `${JSON.stringify(oldRow(slug, 2))}\n`);
  const legacyLedgerPaths = [first, second];

  const store = new board.LedgerStore({ repoRoot: repoDir, legacyLedgerPaths });
  assert.deepEqual(store.getTicketRecords({ repoSlug: slug }).map((r) => r.issue), [2]);
  assert.ok(store.warnings.some((w) => w.kind === 'legacy_unreadable' && w.level === 'warning'));
  const header = fileRows(path.join(runtimeDir, 'board_ledger.jsonl'))[0];
  assert.deepEqual(header.legacyImportedSlugs, [], 'not marked as done while a file is unread');

  fs.rmSync(first, { recursive: true });
  fs.writeFileSync(first, `${JSON.stringify(oldRow(slug, 1))}\n`);
  const again = new board.LedgerStore({ repoRoot: repoDir, legacyLedgerPaths });
  assert.deepEqual(again.getTicketRecords({ repoSlug: slug }).map((r) => r.issue).sort(), [1, 2]);
  assert.deepEqual(fileRows(path.join(runtimeDir, 'board_ledger.jsonl'))[0].legacyImportedSlugs, [slug]);
});

test('a runtime file skipped for its size or unreadable raises a warning that clears', (t) => {
  const { repoDir, runtimeDir, slug } = makeProject(t);
  const escapes = path.join(runtimeDir, 'human_escapes.jsonl');
  const row = `${JSON.stringify({ pr: 5, repo_slug: slug, ts: '2026-11-07T10:00:00Z' })}\n`;
  fs.writeFileSync(escapes, row + ' '.repeat(8 * 1024 * 1024));
  assert.deepEqual(board.readHumanEscapes(repoDir, slug), []);
  let warnings = board.getDataWarnings(repoDir);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].kind, 'too_large');
  assert.match(warnings[0].message, /human_escapes\.jsonl/);
  assert.match(warnings[0].message, /8 MiB/);

  fs.writeFileSync(escapes, row);
  assert.equal(board.readHumanEscapes(repoDir, slug).length, 1);
  assert.deepEqual(board.getDataWarnings(repoDir), []);

  fs.rmSync(escapes);
  fs.mkdirSync(escapes);
  fs.writeFileSync(path.join(escapes, 'x'), 'x');
  assert.deepEqual(board.readHumanEscapes(repoDir, slug), []);
  warnings = board.getDataWarnings(repoDir);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].kind, 'unreadable');

  // A file that is there but cannot even be looked at (here: a link to itself).
  fs.rmSync(escapes, { recursive: true });
  fs.symlinkSync(escapes, escapes);
  assert.deepEqual(board.readHumanEscapes(repoDir, slug), []);
  assert.deepEqual(board.getDataWarnings(repoDir).map((w) => w.kind), ['unreadable']);

  // A file that is simply not there is normal and raises nothing.
  fs.rmSync(escapes, { recursive: true });
  assert.deepEqual(board.readHumanEscapes(repoDir, slug), []);
  assert.deepEqual(board.getDataWarnings(repoDir), []);
  // Another project's warnings are not shown here.
  assert.deepEqual(board.getDataWarnings(path.join(repoDir, '..', 'other')), []);
});

test('the board state and the page carry the data warnings', (t) => {
  const { repoDir, runtimeDir } = makeProject(t);
  fs.writeFileSync(
    path.join(runtimeDir, 'members.json'),
    JSON.stringify({
      title: 'Local Board',
      members: { 'dev-28': { conversation_id: '11111111-1111-1111-1111-111111111111', role: 'dev' } },
    })
  );
  fs.writeFileSync(
    path.join(runtimeDir, 'transitions.jsonl'),
    `${JSON.stringify({ seq: 1, ts: new Date().toISOString(), issue: 28, pr: 32, event: 'MERGED' })}\n`
  );
  fs.mkdirSync(path.join(runtimeDir, 'gate_receipts.jsonl'));
  fs.writeFileSync(path.join(runtimeDir, 'gate_receipts.jsonl', 'x'), 'x');
  const state = board.buildFullState({ explicitRepoDir: repoDir }, null, { nowMs: Date.now() });
  assert.ok(Array.isArray(state.dataWarnings));
  assert.ok(
    state.dataWarnings.some((w) => /gate_receipts\.jsonl/.test(w.message)),
    JSON.stringify(state.dataWarnings)
  );

  const appJs = readBoardUiSource();
  const indexHtml = fs.readFileSync(path.join(REPO_ROOT, 'sidecars', 'board', 'index.html'), 'utf8');
  assert.match(indexHtml, /id="data-warnings-banner"/);
  assert.match(appJs, /function renderDataWarnings\(/);
  assert.match(appJs, /renderDataWarnings\(data\)/);
  assert.match(appJs, /esc\(w\.message/);
});

// ---------------------------------------------------------------------------
// 2.2 One data location
// ---------------------------------------------------------------------------

test('history and operator state live in the project runtime folder, not the host or home folder', async (t) => {
  const { repoDir, runtimeDir, slug } = makeProject(t);
  fs.writeFileSync(
    path.join(runtimeDir, 'members.json'),
    JSON.stringify({
      title: 'Local Board',
      members: {
        'dev-28': { conversation_id: '11111111-1111-1111-1111-111111111111', role: 'dev', model: 'gemini-pro-high' },
      },
    })
  );
  fs.writeFileSync(
    path.join(runtimeDir, 'transitions.jsonl'),
    `${JSON.stringify({ seq: 1, ts: new Date().toISOString(), issue: 28, pr: 32, event: 'MERGED' })}\n`
  );
  const hostBefore = listFilesDeep(TEST_DATA_DIR);
  const homeBefore = listFilesDeep(TEST_HOME);

  const state = board.buildFullState({ explicitRepoDir: repoDir }, null, { nowMs: Date.now() });
  assert.deepEqual(state.tickets.map((x) => x.issue), [28]);
  const ledgerPath = path.join(runtimeDir, 'board_ledger.jsonl');
  assert.equal(board.ledgerPathForRepo(repoDir), ledgerPath);
  assert.ok(fs.existsSync(ledgerPath), 'history is written in the project runtime folder');
  assert.deepEqual(fileRows(ledgerPath).slice(1).map((r) => r.key), [`${slug}#28`]);

  const res = await board.executeOperatorAction(
    { action: 'pause_ticket', issue: 28 },
    { snap: state, sendToConversation: async () => true }
  );
  assert.equal(res.ok, true);
  const statePath = path.join(runtimeDir, 'operator_state.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(statePath, 'utf-8')).pausedIssues, { 28: true });
  assert.equal(board.loadOperatorState(repoDir).pausedIssues['28'], true);
  const paused = board.buildFullState({ explicitRepoDir: repoDir }, null, { nowMs: Date.now() + 1 });
  assert.equal(paused.tickets[0].paused, true);

  assert.deepEqual(listFilesDeep(TEST_DATA_DIR), hostBefore, 'nothing new in the host data folder');
  assert.deepEqual(listFilesDeep(TEST_HOME), homeBefore, 'nothing new in the home folder');
  assert.deepEqual(
    fs.readdirSync(runtimeDir).filter((n) => n.startsWith('.') && n !== '.gitignore'),
    [],
    'no temporary files left'
  );
});

test('two projects keep separate operator state', (t) => {
  const a = makeProject(t, 'widget-api');
  const b = makeProject(t, 'gadget-api');
  const stA = board.loadOperatorState(a.repoDir);
  stA.pausedIssues['12'] = true;
  board.saveOperatorState(a.repoDir, stA);
  assert.deepEqual(board.loadOperatorState(b.repoDir).pausedIssues, {});
  assert.deepEqual(board.loadOperatorState(a.repoDir).pausedIssues, { 12: true });
  // A change made by another process is seen on the next read.
  const p = path.join(a.runtimeDir, 'operator_state.json');
  const onDisk = JSON.parse(fs.readFileSync(p, 'utf-8'));
  onDisk.pausedIssues['13'] = true;
  fs.writeFileSync(p, JSON.stringify(onDisk));
  fs.utimesSync(p, new Date(), new Date(Date.now() + 5000));
  assert.deepEqual(board.loadOperatorState(a.repoDir).pausedIssues, { 12: true, 13: true });
});

test('operator state that cannot be read or saved is reported', (t) => {
  const { repoDir, runtimeDir } = makeProject(t);
  const p = path.join(runtimeDir, 'operator_state.json');
  fs.writeFileSync(p, '{"pausedIssues": {"4": tr');
  const st = board.loadOperatorState(repoDir);
  assert.deepEqual(st.pausedIssues, {});
  const warnings = board.getDataWarnings(repoDir);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].kind, 'unreadable');
  assert.match(warnings[0].message, /operator_state\.json/);
});

test('operator state that cannot be read is set aside before a save replaces it', (t) => {
  const { repoDir, runtimeDir } = makeProject(t);
  const p = path.join(runtimeDir, 'operator_state.json');
  const broken = '{"pausedIssues": {"4": tr';
  fs.writeFileSync(p, broken);
  const st = board.loadOperatorState(repoDir);
  // Much later the file is still broken: the warning is still shown and a save still
  // keeps the broken file.
  const realNow = Date.now;
  t.mock.method(Date, 'now', () => realNow() + 11 * 60 * 1000);
  board.loadOperatorState(repoDir);
  assert.deepEqual(board.getDataWarnings(repoDir).map((w) => w.kind), ['unreadable']);
  st.pausedIssues['9'] = true;
  assert.equal(board.saveOperatorState(repoDir, st), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(p, 'utf-8')).pausedIssues, { 9: true });
  assert.equal(fs.readFileSync(`${p}.unreadable.bak`, 'utf-8'), broken);
  assert.deepEqual(board.getDataWarnings(repoDir), []);
});

test('a failed save does not forget that the old operator state was unreadable', (t) => {
  const { repoDir, runtimeDir } = makeProject(t);
  const p = path.join(runtimeDir, 'operator_state.json');
  const broken = '{"pausedIssues": ';
  fs.writeFileSync(p, broken);
  const st = board.loadOperatorState(repoDir);
  fs.mkdirSync(`${p}.unreadable.bak`); // the backup cannot be made, so the save fails
  assert.equal(board.saveOperatorState(repoDir, st), false);
  assert.equal(fs.readFileSync(p, 'utf-8'), broken);
  assert.deepEqual(board.getDataWarnings(repoDir).map((w) => w.kind), ['write_failed']);
  fs.rmdirSync(`${p}.unreadable.bak`);
  assert.equal(board.saveOperatorState(repoDir, st), true);
  assert.equal(fs.readFileSync(`${p}.unreadable.bak`, 'utf-8'), broken);
});

test('state held in memory is kept when the project is set up', (t) => {
  const plain = makePlainFolder(t);
  const slug = 'acme-org/plain-repo';
  const st = board.loadOperatorState(plain);
  st.pausedIssues['5'] = true;
  board.saveOperatorState(plain, st);
  board.getLedgerStore(plain).recordSnapshot({ repoSlug: slug, nowMs: T0, tickets: [ticket(5)] });
  // While there is something to lose, the warning shows without anyone asking for it.
  assert.deepEqual(board.getDataWarnings(plain).map((w) => w.kind), ['not_set_up']);

  fs.mkdirSync(path.join(plain, '.agents', 'coordinator'), { recursive: true });
  assert.deepEqual(board.loadOperatorState(plain).pausedIssues, { 5: true });
  assert.deepEqual(board.getLedgerStore(plain).getTicketRecords({ repoSlug: slug }).map((r) => r.issue), [5]);
  const runtimeDir = path.join(plain, '.agents', 'coordinator', 'runtime');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(runtimeDir, 'operator_state.json'), 'utf-8')).pausedIssues, { 5: true });
  assert.deepEqual(fileRows(path.join(runtimeDir, 'board_ledger.jsonl')).slice(1).map((r) => r.issue), [5]);
  assert.deepEqual(board.getDataWarnings(plain), []);
});

test('old operator state is taken from the board folder before the CLI folder', (t) => {
  const { repoDir } = makeProject(t);
  const prev = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  // Two host folders under the home folder. The one that sorts first holds only what the
  // CLI saved; the board's own folder is in the other.
  const cliHost = path.join(TEST_HOME, '.gemini', 'aaa-host');
  const boardHost = path.join(TEST_HOME, '.gemini', 'zzz-host');
  t.after(() => {
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prev;
    fs.rmSync(path.join(TEST_HOME, '.gemini'), { recursive: true, force: true });
  });
  const cliData = path.join(cliHost, 'sidecar_data', 'swarm-coordinator', 'data');
  const boardData = path.join(boardHost, 'sidecar_data', 'swarm-coordinator', 'board', 'data');
  for (const d of [path.join(cliHost, 'brain'), path.join(boardHost, 'brain'), cliData, boardData]) {
    fs.mkdirSync(d, { recursive: true });
  }
  // Both hold a banner of this project's own local board, so both could be carried over.
  const own = `local-${path.basename(repoDir)}`;
  fs.writeFileSync(
    path.join(cliData, 'operator_state.json'),
    JSON.stringify({ dismissedEscalations: { [`${own}:board:1`]: true } })
  );
  fs.writeFileSync(
    path.join(boardData, 'operator_state.json'),
    JSON.stringify({ dismissedEscalations: { [`${own}:board:2`]: true } })
  );
  const st = board.loadOperatorState(repoDir);
  assert.deepEqual(st.dismissedEscalations, { [`${own}:board:2`]: true });
  assert.equal(fs.existsSync(path.join(boardData, 'operator_state_carried_over.json')), true);
  assert.equal(fs.existsSync(path.join(cliData, 'operator_state_carried_over.json')), false);
});

test('history saved in the old host folder is read once; the old file is left as it is', (t) => {
  const { repoDir, runtimeDir, slug } = makeProject(t);
  const legacy = path.join(TEST_DATA_DIR, 'ledger.jsonl');
  t.after(() => fs.rmSync(legacy, { force: true }));
  const lines = [];
  for (let i = 0; i < 50; i++) {
    lines.push(JSON.stringify(oldRow(slug, 1, { steps: i, updatedAtMs: T0 + i })));
    lines.push(JSON.stringify(oldRow('acme-org/other', 1, { steps: i, updatedAtMs: T0 + i })));
    lines.push(JSON.stringify(oldRow(slug, 2, { steps: i, updatedAtMs: T0 + i })));
  }
  fs.writeFileSync(legacy, `${lines.join('\n')}\n`);
  const legacyBefore = fs.readFileSync(legacy, 'utf-8');
  const legacyStat = fs.statSync(legacy);

  const store = new board.LedgerStore({ repoRoot: repoDir });
  const rows = store.getTicketRecords({ repoSlug: slug });
  assert.deepEqual(rows.map((r) => [r.issue, r.steps]).sort(), [
    [1, 49],
    [2, 49],
  ]);
  const ledgerPath = path.join(runtimeDir, 'board_ledger.jsonl');
  const onDisk = fileRows(ledgerPath);
  assert.deepEqual(onDisk[0].legacyImportedSlugs, [slug]);
  assert.deepEqual(onDisk.slice(1).map((r) => r.repoSlug), [slug, slug], 'only this project is copied');
  assert.equal(fs.readFileSync(legacy, 'utf-8'), legacyBefore);
  assert.equal(fs.statSync(legacy).mtimeMs, legacyStat.mtimeMs);
  assert.ok(store.warnings.some((w) => w.kind === 'imported' && /2 tickets/.test(w.details)));

  // The old file is not read a second time: a row added there later is not picked up.
  fs.appendFileSync(legacy, `${JSON.stringify(oldRow(slug, 3, { updatedAtMs: T0 + 99 }))}\n`);
  const again = new board.LedgerStore({ repoRoot: repoDir });
  assert.deepEqual(again.getTicketRecords({ repoSlug: slug }).map((r) => r.issue).sort(), [1, 2]);
  assert.deepEqual(again.warnings, []);
});

test('operator state saved in the old host folder: paused tickets and keys that name no project are not carried over', (t) => {
  const { repoDir, runtimeDir } = makeProject(t);
  const legacy = path.join(TEST_DATA_DIR, 'operator_state.json');
  const marker = path.join(TEST_DATA_DIR, 'operator_state_carried_over.json');
  t.after(() => {
    fs.rmSync(legacy, { force: true });
    fs.rmSync(marker, { force: true });
  });
  const old = { pausedIssues: { 7: true, 12: true }, dismissedEscalations: { k: true }, promotedPitfalls: { p: true } };
  fs.writeFileSync(legacy, JSON.stringify(old));
  // The old file was one for all projects. A pause is named by number alone, and these two
  // keys name no swarm and no project, so none of it can be tied to this project. Nothing
  // is carried over, no state file is made, and the board says what it left out.
  const nothing = { pausedIssues: {}, dismissedEscalations: {}, promotedPitfalls: {}, scorecardActions: {} };
  assert.deepEqual(board.loadOperatorState(repoDir), nothing);
  assert.equal(fs.existsSync(path.join(runtimeDir, 'operator_state.json')), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(legacy, 'utf-8')), old, 'the old file is left alone');
  const notes = board.getDataWarnings(repoDir);
  // The project never had a swarm, so only the paused tickets are reported.
  assert.deepEqual(notes.map((n) => n.kind).sort(), ['paused_not_carried']);
  assert.match(notes.find((n) => n.kind === 'paused_not_carried').message, /#7, #12/);

  // After the first read the old file is not looked at again for this project.
  fs.writeFileSync(legacy, JSON.stringify({ dismissedEscalations: { [`local-${path.basename(repoDir)}:board:1`]: true } }));
  const st = board.loadOperatorState(repoDir);
  st.pausedIssues['4'] = true;
  board.saveOperatorState(repoDir, st);
  assert.deepEqual(board.loadOperatorState(repoDir), { ...nothing, pausedIssues: { 4: true } });
});

test('a folder that is not a set-up project is never written to', (t) => {
  const plain = makePlainFolder(t);
  const legacy = path.join(TEST_DATA_DIR, 'operator_state.json');
  t.after(() => fs.rmSync(legacy, { force: true }));
  const marker = path.join(TEST_DATA_DIR, 'operator_state_carried_over.json');
  fs.rmSync(marker, { force: true });
  // A banner that would be this folder's own, were it a set-up project.
  fs.writeFileSync(legacy, JSON.stringify({ dismissedEscalations: { [`local-${path.basename(plain)}:board:1`]: true } }));
  const before = listFilesDeep(plain);

  assert.equal(board.runtimeStateDir(plain), '');
  assert.deepEqual(board.loadOperatorState(plain).dismissedEscalations, {}, 'old state is not copied in');
  assert.equal(fs.existsSync(marker), false, 'and nothing is recorded for it');
  const ledger = path.join(tmpDir(t), 'ledger.jsonl');
  fs.writeFileSync(ledger, JSON.stringify(oldRow('acme-org/plain-repo', 1)));
  const withFile = runScorecardProcess(['--repo-dir', plain, '--ledger-file', ledger]);
  assert.equal(withFile.status, 0, withFile.stderr);
  assert.equal(JSON.parse(withFile.stdout).kpis.trackedTickets, 1);
  const noFile = spawnSync('sh', ['-c', 'cd "$0" && "$1" "$2" --scorecard | cat', plain, process.execPath, MAIN], {
    encoding: 'utf-8',
    env: process.env,
  });
  const card = JSON.parse(noFile.stdout);
  assert.equal(card.kpis.trackedTickets, 0);
  assert.deepEqual(card.dataWarnings.map((w) => w.kind), ['not_set_up']);
  assert.match(card.dataWarnings[0].message, /init/);
  assert.deepEqual(listFilesDeep(plain), before);
});

test('with no project to write to, nothing is written anywhere', (t) => {
  const dir = tmpDir(t);
  const missing = path.join(dir, 'no-such-project');
  assert.equal(board.ledgerPathForRepo(''), '');
  assert.equal(board.ledgerPathForRepo(missing), '');
  const store = new board.LedgerStore({ repoRoot: missing });
  const res = store.recordSnapshot({ repoSlug: SLUG, nowMs: T0, tickets: [ticket(1)] });
  assert.equal(res.written, false);
  assert.equal(store.getTicketRecords({ repoSlug: SLUG }).length, 1);
  const st = board.loadOperatorState(missing);
  st.pausedIssues['1'] = true;
  board.saveOperatorState(missing, st);
  assert.deepEqual(fs.readdirSync(dir), []);
});

// ---------------------------------------------------------------------------
// 2.3 CLI Scorecard
// ---------------------------------------------------------------------------

function bigLedgerRows(slug, count) {
  const origins = ['CODE_BUG', 'WEAK_TESTS', 'SPEC_GAP'];
  const rows = [];
  for (let i = 1; i <= count; i++) {
    rows.push(
      oldRow(slug, i, {
        area: `area:zone${i % 25}`,
        gate: 6,
        merged: true,
        prNumber: 1000 + i,
        testRounds: i % 3,
        advRounds: 1 + (i % 4),
        bounceCycles: i % 2,
        bounceOrigins: [origins[i % 3]],
        humanEscape: i % 7 === 0,
        // Rows of one zone change one shared file, so they group into repeat-pattern cards.
        changedFiles: [`server/zone${i % 25}/core.py`, `server/zone${i % 25}/file${i}.py`],
        devModel: 'gemini-pro-high',
        advModel: 'claude-sonnet-high',
        devFamily: 'Gemini',
        advFamily: 'Claude',
        steps: 100 + i,
        updatedAtMs: T0 + i,
      })
    );
  }
  return rows;
}

// The answer goes through a real pipe, as it does when the CLI or a shell reads it. A
// process that exits before a pipe has drained loses everything past the first 64 KiB.
function runScorecardProcess(args) {
  return spawnSync('sh', ['-c', '"$0" "$@" | cat', process.execPath, MAIN, '--scorecard', ...args], {
    encoding: 'utf-8',
    maxBuffer: 64 * 1024 * 1024,
    env: process.env,
  });
}

test('the Scorecard process writes its whole answer before it exits', (t) => {
  const { repoDir } = makeProject(t);
  const ledger = path.join(tmpDir(t), 'ledger.jsonl');
  fs.writeFileSync(ledger, bigLedgerRows('acme-org/widget-api', 400).map((r) => JSON.stringify(r)).join('\n'));
  const proc = runScorecardProcess(['--repo-dir', repoDir, '--ledger-file', ledger, '--full']);
  assert.equal(proc.status, 0, proc.stderr);
  assert.ok(proc.stdout.length > 65536, `answer was ${proc.stdout.length} bytes`);
  const card = JSON.parse(proc.stdout);
  assert.equal(card.ok, true);
  assert.equal(card.detail, 'full');
  assert.equal(card.kpis.trackedTickets, 400);
  assert.equal(card.pitfallCandidates.length, 50);
});

test('a reader that stops early does not make the Scorecard process fail loudly', (t) => {
  const { repoDir } = makeProject(t);
  const ledger = path.join(tmpDir(t), 'ledger.jsonl');
  fs.writeFileSync(ledger, bigLedgerRows('acme-org/widget-api', 400).map((r) => JSON.stringify(r)).join('\n'));
  const proc = spawnSync(
    'sh',
    ['-c', '"$0" "$@" | head -c 100', process.execPath, MAIN, '--scorecard', '--repo-dir', repoDir, '--ledger-file', ledger, '--full'],
    { encoding: 'utf-8', env: process.env }
  );
  assert.equal(proc.stdout.length, 100);
  assert.equal(proc.stderr, '');
});

test('the default Scorecard answer is a summary and --full gives every item', (t) => {
  const { repoDir } = makeProject(t);
  const ledger = path.join(tmpDir(t), 'ledger.jsonl');
  fs.writeFileSync(ledger, bigLedgerRows('acme-org/widget-api', 400).map((r) => JSON.stringify(r)).join('\n'));
  const base = { repoDir, ledgerFile: ledger };
  const full = board.runScorecardCli({ ...base, full: true });
  const summary = board.runScorecardCli(base);
  assert.equal(summary.detail, 'summary');
  assert.deepEqual(summary.kpis, full.kpis, 'the headline numbers are the same');
  assert.deepEqual(summary.operatorBrief, full.operatorBrief, 'the action brief is kept whole');
  assert.equal(full.byArea.length, 25);
  assert.deepEqual(summary.byArea, full.byArea.slice(0, 10));
  assert.equal(summary.omitted.byArea, 15);
  assert.match(summary.omittedNote, /--full/);
  assert.equal(full.omitted, undefined);
  assert.ok(JSON.stringify(summary).length < JSON.stringify(full).length);
});

test('the summary never drops an item that asks for action', () => {
  const item = (n, verdict) => ({ pr: n, rec: { verdict, why: 'because' } });
  const done = Array.from({ length: 10 }, (_, i) => item(i + 1, 'done'));
  const card = {
    kpis: { trackedTickets: 3 },
    operatorBrief: Array.from({ length: 9 }, (_, i) => ({ rank: i + 1 })),
    humanEscapes: [...done.slice(0, 8), item(90, 'do'), item(91, 'analyze'), ...done.slice(8)],
    ciFailures: [item(1, 'blocked'), item(2, 'do'), item(3, 'do'), item(4, 'do'), item(5, 'watch')],
    byArea: Array.from({ length: 12 }, (_, i) => ({ area: `area:z${i}` })),
    latencyResolved: [item(1, 'dont')],
  };
  const out = board.summarizeScorecard(card);
  assert.equal(out.detail, 'summary');
  assert.deepEqual(out.humanEscapes.map((x) => x.pr), [90, 91, 1], 'action items first, then the newest');
  assert.deepEqual(out.ciFailures.map((x) => x.pr), [1, 2, 3, 4], 'every action item is kept, over the limit');
  assert.equal(out.byArea.length, 10);
  assert.deepEqual(out.omitted, { humanEscapes: 9, ciFailures: 1, byArea: 2 });
  assert.equal(out.operatorBrief.length, 9, 'the action brief is never cut');
  assert.deepEqual(out.kpis, card.kpis);
  assert.equal(card.humanEscapes.length, 12, 'the full card is not changed');
  const small = board.summarizeScorecard({ kpis: {}, humanEscapes: [item(1, 'done')] });
  assert.equal(small.omitted, undefined);
  assert.equal(small.omittedNote, undefined);
});

test('the board and the CLI read the same history and operator state', (t) => {
  const { repoDir, runtimeDir, slug } = makeProject(t);
  const store = board.getLedgerStore(repoDir);
  assert.equal(store, board.getLedgerStore(repoDir), 'one store per project');
  store.recordSnapshot({
    repoSlug: slug,
    nowMs: T0,
    tickets: [
      ticket(1, { gate: 6, bounceOrigins: ['CODE_BUG'], loopGuard: { advTotalRounds: 2 } }),
      ticket(2, { gate: 6 }),
      ticket(3, { gate: 4 }),
    ],
  });
  const st = board.loadOperatorState(repoDir);
  st.promotedPitfalls['latency:idle_handoff'] = true;
  board.saveOperatorState(repoDir, st);

  const inProcess = board.buildRepoScorecard({
    repoRoot: repoDir,
    repoSlug: slug,
    records: store.getTicketRecords({ repoSlug: slug }),
    promotedKeys: Object.keys(board.loadOperatorState(repoDir).promotedPitfalls),
  });
  const proc = runScorecardProcess(['--repo-dir', repoDir, '--full']);
  assert.equal(proc.status, 0, proc.stderr);
  const card = JSON.parse(proc.stdout);
  assert.equal(card.kpis.trackedTickets, 3);
  assert.deepEqual(card.kpis, inProcess.kpis);
  assert.deepEqual(card.byArea, JSON.parse(JSON.stringify(inProcess.byArea)));
  assert.deepEqual(card.dataWarnings, []);
  assert.deepEqual(
    fs.readdirSync(runtimeDir).sort(),
    ['board_ledger.jsonl', 'operator_state.json'],
    'the CLI wrote nothing of its own'
  );
});

test('the Scorecard answer names runtime files that could not be read', (t) => {
  const { repoDir, runtimeDir } = makeProject(t);
  fs.mkdirSync(path.join(runtimeDir, 'board_ledger.jsonl'));
  const card = board.runScorecardCli({ repoDir });
  assert.equal(card.ok, true);
  assert.equal(card.dataWarnings.length, 1);
  assert.match(card.dataWarnings[0].message, /board_ledger\.jsonl/);
});
