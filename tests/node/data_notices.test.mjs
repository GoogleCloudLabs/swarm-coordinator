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

// Notices (level "info") on the board: one short line, the rest behind a toggle, a neutral
// style, a close control, and no time limit. Data problems keep their red box, their time
// limit, and cannot be closed. Closing is kept in the board's memory only.

import { TEST_DATA_DIR, TEST_HOME } from './_isolate.mjs';
import { readBoardBackendSource, readBoardUiSource } from './_board_ui_src.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BOARD = path.join(REPO_ROOT, 'sidecars', 'board');
const APP_JS = readBoardUiSource(BOARD);
const INDEX_HTML = fs.readFileSync(path.join(BOARD, 'index.html'), 'utf-8');
const STYLES = fs.readFileSync(path.join(BOARD, 'styles.css'), 'utf-8');
const MAIN_SRC = readBoardBackendSource(BOARD);

const OLD_FILE = path.join(TEST_DATA_DIR, 'operator_state.json');
const RECORD = path.join(TEST_DATA_DIR, 'operator_state_carried_over.json');
const MINUTE = 60 * 1000;
const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coord-notices-')));
process.on('exit', () => fs.rmSync(work, { recursive: true, force: true }));

function makeProject(name) {
  const repoDir = path.join(work, name);
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, '.agents', 'coordinator', 'runtime'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, '.git', 'config'), `[remote "origin"]\n\turl = https://code.example.test/acme-org/${name}.git\n`);
  fs.writeFileSync(path.join(repoDir, '.agents', 'coordinator', 'coordinator.json'), '{}');
  return repoDir;
}

// A swarm the host folder knows, whose first message names its project folder and a time.
function makeSwarm(id, repoDir, firstMessageAt) {
  const sdir = path.join(TEST_HOME, '.gemini', 'host-app', 'brain', id, '.system_generated', 'swarm');
  fs.mkdirSync(sdir, { recursive: true });
  fs.writeFileSync(
    path.join(sdir, 'members.json'),
    JSON.stringify({ title: 'Wave', members: { coordinator: { conversation_id: id, role: 'coordinator', killed: false } } })
  );
  fs.writeFileSync(
    path.join(sdir, 'board.jsonl'),
    `${JSON.stringify({ seq: 1, ts: firstMessageAt, agent: 'coordinator', kind: 'brief', text: `[#7] @dev-7 WORKSPACE_PATH: ${repoDir}` })}\n`
  );
}

const SWARM_OLD = 'aaaaaaaa-1111-4111-8111-111111111111';
const SWARM_OLD_2 = 'bbbbbbbb-2222-4222-8222-222222222222';
const SWARM_NEW = 'cccccccc-3333-4333-8333-333333333333';
const SWARM_ELSEWHERE = 'dddddddd-4444-4444-8444-444444444444';
const OTHERS = {
  dismissedEscalations: { [`${SWARM_ELSEWHERE}:err:dev-3:5`]: true, 'local-other-project:board:3': true },
  promotedPitfalls: { 'latency:idle_handoff': true, 'area:checkout::CODE_BUG': true },
  scorecardActions: {},
};
// The old shared file was last written at noon on 1 June 2026.
const OLD_FILE_TIME = new Date('2026-06-01T12:00:00Z');
function writeOldFile(state) {
  fs.writeFileSync(OLD_FILE, JSON.stringify(state));
  fs.utimesSync(OLD_FILE, OLD_FILE_TIME, OLD_FILE_TIME);
}

const brandNew = makeProject('parts-catalog');
const carried = makeProject('orders-api');
const olderSwarm = makeProject('billing-web');
const newerSwarm = makeProject('docs-site');
const pausedOnly = makeProject('search-index');
const twinA = makeProject('twin-a');
const twinB = makeProject('twin-b');
const broken = makeProject('broken-state');
makeSwarm(SWARM_OLD, carried, '2026-05-01T09:00:00Z');
makeSwarm(SWARM_OLD_2, olderSwarm, '2026-05-01T09:00:00Z');
makeSwarm(SWARM_NEW, newerSwarm, '2026-07-01T09:00:00Z');
writeOldFile({ ...OTHERS, dismissedEscalations: { ...OTHERS.dismissedEscalations, [`${SWARM_OLD}:err:dev-7:12`]: true } });

const board = await import(path.join(BOARD, 'main.mjs'));
const { buildDemoState } = await import(path.join(BOARD, 'demo_fixtures.mjs'));
const stateFile = (repoDir) => path.join(repoDir, '.agents', 'coordinator', 'runtime', 'operator_state.json');
const kinds = (repoDir) => board.getDataWarnings(repoDir).map((n) => n.kind).sort();
const recorded = () => Object.keys(JSON.parse(fs.readFileSync(RECORD, 'utf-8')).projects);

// Every file under a folder with a hash of its bytes.
function snapshot(...dirs) {
  const out = {};
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out[full] = createHash('sha256').update(fs.readFileSync(full)).digest('hex');
    }
  };
  dirs.forEach(walk);
  return out;
}

async function withClockMovedOn(ms, fn) {
  const real = Date.now;
  Date.now = () => real() + ms;
  try {
    return await fn();
  } finally {
    Date.now = real;
  }
}

// Runs renderDataWarnings from app.js against a stand-in page.
function renderPage(dataWarnings, { demo = false, closed = [] } = {}) {
  const fn = /function renderDataWarnings\(data\)\s*\{[\s\S]*?\n\}/.exec(APP_JS);
  const escFn = /function esc\(s\)\s*\{[\s\S]*?\n\}/.exec(APP_JS);
  assert.ok(fn && escFn, 'renderDataWarnings and esc are in app.js');
  const makeBox = () => {
    const classes = new Set(['hidden']);
    return {
      innerHTML: '',
      classes,
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)),
      },
      querySelectorAll: () => [],
    };
  };
  const boxes = { 'data-warnings-banner': makeBox(), 'data-notices-banner': makeBox() };
  const ui = { closedNoticeIds: new Set(closed), noticesShown: '' };
  new Function('document', 'ui', 'closeDataNotice', `${escFn[0]}; ${fn[0]}; return renderDataWarnings;`)(
    { getElementById: (id) => boxes[id] || null },
    ui,
    () => {}
  )({ demo, dataWarnings });
  return { problems: boxes['data-warnings-banner'], notices: boxes['data-notices-banner'] };
}

test('a brand-new project gets no notice about banners or marks, and the hand-over is still recorded', () => {
  assert.deepEqual(board.loadOperatorState(brandNew).dismissedEscalations, {});
  assert.deepEqual(kinds(brandNew), []);
  assert.ok(recorded().includes(brandNew), 'the hand-over is on record');
  assert.equal(fs.existsSync(stateFile(brandNew)), false);
  // A later view raises nothing.
  board.loadOperatorState(brandNew);
  assert.deepEqual(kinds(brandNew), []);
});

test('a project with banners carried over, or with swarm records older than the old file, gets the notice', () => {
  assert.deepEqual(Object.keys(board.loadOperatorState(carried).dismissedEscalations), [`${SWARM_OLD}:err:dev-7:12`]);
  board.loadOperatorState(olderSwarm);
  board.loadOperatorState(newerSwarm);
  assert.deepEqual(kinds(carried), ['old_state_not_carried']);
  assert.deepEqual(kinds(olderSwarm), ['old_state_not_carried'], 'nothing carried, but it had a swarm before the old file was last written');
  assert.deepEqual(kinds(newerSwarm), [], 'its only swarm started after the old file was last written');
  assert.ok([carried, olderSwarm, newerSwarm].every((p) => recorded().includes(p)));
});

test('the notice is one short line; the counts and the path are in the details', () => {
  const [note] = board.getDataWarnings(carried);
  assert.equal(note.level, 'info');
  assert.equal(note.closable, true);
  assert.match(note.id, /^[0-9a-f]{16}$/);
  assert.equal(note.message.includes('\n'), false);
  assert.ok(note.message.length < 140, note.message);
  assert.doesNotMatch(note.message, /\d/, 'no counts in the line');
  assert.equal(note.message.includes(OLD_FILE), false);
  assert.equal(note.message.includes(path.sep), false, 'no path in the line');
  assert.match(note.details, /1 dismissed banner was carried over/);
  assert.match(note.details, /2 dismissed banners and 2 Scorecard marks/);
  assert.ok(note.details.includes(OLD_FILE));

  const page = renderPage([note]);
  const html = page.notices.innerHTML;
  assert.equal(page.notices.classes.has('hidden'), false);
  const detailsAt = html.indexOf('<details');
  assert.ok(detailsAt > 0);
  assert.doesNotMatch(html.slice(detailsAt, html.indexOf('>', detailsAt)), /\bopen\b/, 'closed until the person opens it');
  assert.ok(html.indexOf(note.message) < detailsAt, 'the line comes first');
  assert.ok(html.indexOf('2 Scorecard marks') > detailsAt, 'the counts are inside the toggle');
  assert.ok(html.indexOf(OLD_FILE) > detailsAt, 'the path is inside the toggle');
  assert.ok(html.indexOf('</details>') > html.indexOf(OLD_FILE));
});

test('paused tickets that were left out are still reported with their numbers, also for a brand-new project', () => {
  writeOldFile({ pausedIssues: { 7: true, 12: true }, dismissedEscalations: {}, promotedPitfalls: {}, scorecardActions: {} });
  board.loadOperatorState(pausedOnly);
  const notes = board.getDataWarnings(pausedOnly);
  assert.deepEqual(notes.map((n) => n.kind), ['paused_not_carried']);
  assert.match(notes[0].message, /#7, #12/);
  assert.match(notes[0].message, /[Pp]ause them again/);
  assert.equal(notes[0].message.includes(OLD_FILE), false);
  assert.ok(notes[0].details.includes(OLD_FILE));
  assert.equal(notes[0].closable, true);
  assert.equal(fs.existsSync(stateFile(pausedOnly)), false, 'no pause was copied in');
});

test('closing a notice: it is gone, it stays gone, no saved file changes, and another project keeps its own', () => {
  board.loadOperatorState(twinA);
  board.loadOperatorState(twinB);
  const [a] = board.getDataWarnings(twinA);
  const [b] = board.getDataWarnings(twinB);
  assert.equal(a.kind, 'paused_not_carried');
  assert.equal(b.kind, 'paused_not_carried');
  assert.notEqual(a.id, b.id, 'two projects never share an id');

  const before = snapshot(work, TEST_DATA_DIR, TEST_HOME);
  assert.deepEqual(board.closeDataNotice(a.id), { ok: true });
  assert.deepEqual(snapshot(work, TEST_DATA_DIR, TEST_HOME), before, 'closing wrote nothing');

  assert.deepEqual(kinds(twinA), []);
  assert.deepEqual(kinds(twinA), [], 'still closed on the next refresh');
  board.loadOperatorState(twinA);
  assert.deepEqual(kinds(twinA), [], 'a later read of the state does not bring it back');
  assert.deepEqual(kinds(twinB), ['paused_not_carried'], 'the other project still has its notice');
  // Closing it again is harmless; an id nobody has is refused.
  assert.equal(board.closeDataNotice(a.id).ok, true);
  assert.equal(board.closeDataNotice('0123456789abcdef').ok, false);
  assert.equal(board.closeDataNotice('').ok, false);
  assert.equal(board.closeDataNotice(undefined).ok, false);
  assert.match(MAIN_SRC, /'\/api\/notice\/close'/);
});

test('a notice left open has no time limit; a data problem keeps its limit and cannot be closed', async () => {
  fs.writeFileSync(stateFile(broken), '{not json');
  board.loadOperatorState(broken);
  const [problem] = board.getDataWarnings(broken);
  assert.equal(problem.kind, 'unreadable');
  assert.equal(problem.level, 'warning');
  assert.equal(problem.closable, false);
  assert.match(problem.id, /^[0-9a-f]{16}$/);
  assert.equal(board.closeDataNotice(problem.id).ok, false);
  assert.deepEqual(kinds(broken), ['unreadable'], 'the problem is still shown');

  // A history file in the old shape gives a notice from the history store.
  const dir = fs.mkdtempSync(path.join(work, 'ledger-'));
  const ledgerPath = path.join(dir, 'ledger.jsonl');
  fs.writeFileSync(ledgerPath, `${JSON.stringify({ key: 'acme-org/orders-api#7', repoSlug: 'acme-org/orders-api', issue: 7, title: 'Ticket 7', gate: 2, merged: false })}\n`);
  const store = new board.LedgerStore({ ledgerPath });
  assert.deepEqual(store.warnings.map((w) => [w.kind, w.level]), [['converted', 'info']]);

  await withClockMovedOn(9 * MINUTE, () => {
    assert.deepEqual(kinds(broken), ['unreadable'], 'inside ten minutes the problem is held, as in 0.5.4');
  });
  await withClockMovedOn(11 * MINUTE, () => {
    assert.deepEqual(kinds(twinB), ['paused_not_carried'], 'the notice is still there after ten minutes');
    assert.deepEqual(kinds(carried), ['old_state_not_carried']);
    assert.deepEqual(store.warnings.map((w) => w.kind), ['converted'], 'so is the history store notice');
    assert.deepEqual(kinds(broken), [], 'a problem that was not raised again is dropped after ten minutes, as in 0.5.4');
  });
  // Raised again by the next read, as long as the file is still broken.
  board.loadOperatorState(broken);
  assert.deepEqual(kinds(broken), ['unreadable']);
});

test('history store notices are short too, and can be closed', () => {
  const dir = fs.mkdtempSync(path.join(work, 'ledger-'));
  const ledgerPath = path.join(dir, 'ledger.jsonl');
  fs.writeFileSync(ledgerPath, `${JSON.stringify({ key: 'acme-org/orders-api#7', repoSlug: 'acme-org/orders-api', issue: 7, title: 'Ticket 7', gate: 2, merged: false })}\n`);
  const store = new board.LedgerStore({ ledgerPath });
  const [note] = board.getDataWarnings('', store);
  assert.equal(note.kind, 'converted');
  assert.equal(note.closable, true);
  assert.doesNotMatch(note.message, /\d/);
  assert.equal(note.message.includes(dir), false);
  assert.match(note.details, /1 lines? for 1 tickets?/);
  assert.ok(note.details.includes(dir));
  assert.deepEqual(board.closeDataNotice(note.id), { ok: true });
  assert.deepEqual(board.getDataWarnings('', store), []);
  // A list that does not come through getDataWarnings is shaped the same way.
  assert.deepEqual(board.shapeDataWarnings(store.warnings), []);
  const other = board.shapeDataWarnings([{ file: '/x/y', kind: 'k', level: 'warning', message: 'm' }]);
  assert.deepEqual(Object.keys(other[0]).sort(), ['closable', 'file', 'id', 'kind', 'level', 'message']);
});

test('the page: notices in a neutral box with a close control, problems in the red box without one', () => {
  const notice = { id: 'aaaaaaaaaaaaaaaa', file: '/p/a', kind: 'paused_not_carried', level: 'info', message: 'A notice line.', details: 'More.', closable: true };
  const plain = { id: 'bbbbbbbbbbbbbbbb', file: '/p/b', kind: 'converted', level: 'info', message: 'No details here.', closable: true };
  const problem = { id: 'cccccccccccccccc', file: '/p/c', kind: 'unreadable', level: 'warning', message: 'A file could not be read.', closable: false };

  const page = renderPage([notice, plain, problem]);
  // Problems: the 0.5.4 box, red, with no close control and no notice in it.
  assert.equal(page.problems.classes.has('hidden'), false);
  assert.equal(page.problems.classes.has('is-info'), false);
  assert.match(page.problems.innerHTML, /pill-red">Data problem</);
  assert.ok(page.problems.innerHTML.includes('A file could not be read.'));
  assert.doesNotMatch(page.problems.innerHTML, /data-close-notice|<button|A notice line/);
  // Notices: their own box, one row each, a close control on each.
  const html = page.notices.innerHTML;
  assert.equal(page.notices.classes.has('hidden'), false);
  assert.equal((html.match(/data-close-notice="/g) || []).length, 2);
  assert.match(html, /data-close-notice="aaaaaaaaaaaaaaaa"/);
  assert.match(html, /<button type="button"[^>]*aria-label="Close this notice"/);
  assert.equal((html.match(/<details/g) || []).length, 1, 'a toggle only where there are details');
  assert.doesNotMatch(html, /pill-amber|pill-red|is-info|A file could not be read/);
  assert.match(INDEX_HTML, /<div id="data-notices-banner" class="data-notices hidden" role="status"><\/div>/);
  assert.match(INDEX_HTML, /<div id="data-warnings-banner" class="data-warnings hidden" role="alert"><\/div>/);

  // Only notices: the red box is hidden. Only problems: the notices box is hidden.
  assert.equal(renderPage([notice]).problems.classes.has('hidden'), true);
  assert.equal(renderPage([problem]).notices.classes.has('hidden'), true);
  assert.equal(renderPage([]).notices.classes.has('hidden'), true);
  // A notice the page has closed is not drawn again, whatever a late answer says.
  const late = renderPage([notice, plain], { closed: ['aaaaaaaaaaaaaaaa'] });
  assert.doesNotMatch(late.notices.innerHTML, /A notice line/);
  assert.match(late.notices.innerHTML, /No details here/);
  // Demo mode hides problems as before and shows notices.
  const demo = renderPage([notice, problem], { demo: true });
  assert.equal(demo.problems.classes.has('hidden'), true);
  assert.match(demo.notices.innerHTML, /A notice line/);
});

test('every piece of text that reaches the page is escaped', () => {
  const nasty = '<img src=x onerror=alert(1)> "q" \'s\' &amp;';
  const page = renderPage([
    { id: '"><script>x</script>', file: nasty, kind: nasty, level: 'info', message: nasty, details: nasty, closable: true },
    { id: 'p', file: nasty, kind: nasty, level: 'warning', message: nasty, closable: false },
  ]);
  for (const html of [page.notices.innerHTML, page.problems.innerHTML]) {
    assert.doesNotMatch(html, /<img|<script/);
    assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt; &quot;q&quot;/);
  }
  assert.match(page.notices.innerHTML, /data-close-notice="&quot;&gt;&lt;script&gt;x&lt;\/script&gt;"/);
});

test('the style: notices are neutral, problems keep the red of 0.5.4', () => {
  const rule = (selector) => {
    const at = STYLES.indexOf(`\n${selector} {`);
    assert.ok(at >= 0, `${selector} is in styles.css`);
    return STYLES.slice(at + 1, STYLES.indexOf('}', at) + 1);
  };
  for (const selector of ['.data-notices', '.data-notice', '.data-notice-close', '.data-notice-details']) {
    assert.doesNotMatch(rule(selector), /ef4444|239, 68, 68|f59e0b|245, 158, 11|\bred\b|amber|orange/i, selector);
  }
  assert.equal(
    rule('.data-warnings'),
    [
      '.data-warnings {',
      '  margin-top: 8px;',
      '  padding: 8px 12px;',
      '  border-radius: 8px;',
      '  background: color-mix(in srgb, var(--card, #1e293b) 88%, #ef4444 12%);',
      '  border: 1px solid rgba(239, 68, 68, 0.55);',
      '  color: var(--foreground, #f1f5f9);',
      '  font-size: 12px;',
      '}',
    ].join('\n')
  );
});

test('the demo shows one notice; closing it holds through the cached state answer', () => {
  board.resetDemoOperatorState();
  const fixture = buildDemoState();
  assert.equal(fixture.dataWarnings.length, 1);
  const first = board.buildFullState({ demo: true });
  const [note] = first.dataWarnings;
  assert.equal(note.level, 'info');
  assert.equal(note.closable, true);
  assert.ok(note.details);
  assert.equal(board.buildFullState({ demo: true }).dataWarnings.length, 1);
  // The state answer is kept for a moment and served again. A close must not be undone by it.
  assert.deepEqual(board.closeDataNotice(note.id), { ok: true });
  assert.deepEqual(board.buildFullState({ demo: true }).dataWarnings, []);
  assert.deepEqual(board.buildFullState({ demo: true }).dataWarnings, []);
  // Leaving and entering the demo again starts it afresh.
  board.resetDemoOperatorState();
  assert.equal(board.buildFullState({ demo: true }).dataWarnings.length, 1);
  assert.doesNotMatch(JSON.stringify(fixture.dataWarnings), /\/usr\/|\/Users\//);
});
