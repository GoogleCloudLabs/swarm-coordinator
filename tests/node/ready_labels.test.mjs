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

// Issues that carry no ready label (`not_ready` in the backlog answer): the board shows how
// many there are in one place, with the label that makes one ready, and draws no card.

import './_isolate.mjs';
import { readBoardUiSource } from './_board_ui_src.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BOARD = path.join(REPO_ROOT, 'sidecars', 'board');
const APP_JS = readBoardUiSource(BOARD);
const BOARD_JS_SRCS = [
  fs.readFileSync(path.join(BOARD, 'main.mjs'), 'utf-8'),
  ...fs
    .readdirSync(path.join(BOARD, 'lib'))
    .filter((f) => f.endsWith('.mjs'))
    .sort()
    .map((f) => fs.readFileSync(path.join(BOARD, 'lib', f), 'utf-8')),
].join('\n');
const board = await import(path.join(BOARD, 'main.mjs'));
const { buildDemoState } = await import(path.join(BOARD, 'demo_fixtures.mjs'));

const WEB = 'https://code.example.test/acme-org/widget-api';
const NOTE = '2 open issues are not marked ready. An issue becomes ready with the label: ready-for-agent.';
const row = (number, title) => ({ number, title, labels: [], open_blockers: [], linked_open_prs: [] });
const backlog = (extra = {}) => ({
  backlog_source: 'github',
  dispatchable_ready: [{ ...row(21, 'Marked ready'), mentioned_files: [], mentioned_locked_files: [] }],
  soft_ready: [],
  bundle_candidates: [],
  in_flight_files: {},
  active_edit_files: {},
  settled_review_files: {},
  ...extra,
});
const waiting = { ready_labels: ['ready-for-agent'], not_ready: [row(31, 'Plain'), row(32, 'Also plain')], not_ready_note: NOTE };

// Runs renderUpNextBar from app.js against a stand-in page and returns the bar.
function renderBar(upNext, { activeView = 'pipeline' } = {}) {
  const fn = /function renderUpNextBar\(\)\s*\{[\s\S]*?\n\}/.exec(APP_JS);
  const escFn = /function esc\(s\)\s*\{[\s\S]*?\n\}/.exec(APP_JS);
  assert.ok(fn && escFn, 'renderUpNextBar and esc are in app.js');
  const classes = new Set(['hidden']);
  const bar = {
    innerHTML: '',
    classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c) },
    querySelectorAll: () => [],
    querySelector: () => null,
  };
  const run = new Function(
    'document',
    'ui',
    'tipAttr',
    'currentWebBaseUrl',
    'renderUpNextBundles',
    'postOperatorAction',
    `${escFn[0]}; ${fn[0]}; return renderUpNextBar;`
  )(
    { getElementById: (id) => (id === 'up-next-bar' ? bar : null) },
    { activeView, upNextExpanded: false, lastData: { upNext, repo: { webBaseUrl: WEB } } },
    () => '',
    () => WEB,
    () => '',
    () => {}
  );
  run();
  return { html: bar.innerHTML, hidden: classes.has('hidden') };
}

test('the up-next queue carries the count and the line, and no item for a not-ready issue', () => {
  const queue = board.buildUpNextQueue(backlog(waiting), [], WEB);
  assert.deepEqual(queue.notReady, { count: 2, labels: ['ready-for-agent'], note: NOTE });
  assert.equal(queue.readyCount, 1);
  assert.equal(queue.softReadyCount, 0);
  assert.deepEqual(queue.items.map((it) => it.issue), [21]);
  assert.deepEqual(queue.disjointReadyIds, [21]);
  assert.deepEqual(queue.waveDispatchIds, [21]);

  // The setting is off, or nothing waits: a count of zero and no line.
  for (const data of [backlog(), backlog({ ready_labels: ['ready-for-agent'], not_ready: [] })]) {
    assert.deepEqual(board.buildUpNextQueue(data, [], WEB).notReady.count, 0);
    assert.equal(board.buildUpNextQueue(data, [], WEB).notReady.note, '');
  }
  assert.deepEqual(board.buildUpNextQueue(null, [], WEB).notReady, { count: 0, labels: [], note: '' });
  // Odd input is read as nothing.
  const odd = board.buildUpNextQueue(backlog({ not_ready: 'x', ready_labels: 7, not_ready_note: {} }), [], WEB);
  assert.deepEqual(odd.notReady, { count: 0, labels: [], note: '' });
  // A count with no line from the command still gets a line.
  const bare = board.buildUpNextQueue(backlog({ ready_labels: ['go'], not_ready: [row(31, 'Plain')] }), [], WEB);
  assert.equal(bare.notReady.count, 1);
  assert.match(bare.notReady.note, /1 open issue is not marked ready/);
  assert.match(bare.notReady.note, /go/);
});

test('the bar shows the line once, escaped, and is shown for it alone', () => {
  const queue = board.buildUpNextQueue(backlog(waiting), [], WEB);
  const bar = renderBar(queue);
  assert.equal(bar.hidden, false);
  assert.equal(bar.html.split(NOTE).length - 1, 1, 'the line is on the page once');
  assert.doesNotMatch(bar.html, /#31|#32|Also plain/, 'no row or card for a not-ready issue');

  // Nothing ready, nothing locked: the bar is still shown, for the count.
  const only = board.buildUpNextQueue(backlog({ ...waiting, dispatchable_ready: [] }), [], WEB);
  assert.equal(only.readyCount, 0);
  const onlyBar = renderBar(only);
  assert.equal(onlyBar.hidden, false);
  assert.ok(onlyBar.html.includes(NOTE));

  // No count: the bar is hidden when it has nothing else to say, as before.
  const idle = board.buildUpNextQueue(backlog({ dispatchable_ready: [], ready_labels: ['ready-for-agent'], not_ready: [] }), [], WEB);
  assert.equal(renderBar(idle).hidden, true);
  assert.doesNotMatch(renderBar(board.buildUpNextQueue(backlog(), [], WEB)).html, /not marked ready/);

  // Text from the command is escaped.
  const nasty = board.buildUpNextQueue(
    backlog({ ready_labels: ['x'], not_ready: [row(31, 'P')], not_ready_note: '<img src=x onerror=alert(1)> "q"' }),
    [],
    WEB
  );
  const nastyHtml = renderBar(nasty).html;
  assert.doesNotMatch(nastyHtml, /<img/);
  assert.match(nastyHtml, /&lt;img src=x onerror=alert\(1\)&gt; &quot;q&quot;/);
});

test('the board knows the titles of not-ready issues, and the demo shows a count', () => {
  // Both places that fill the issue map from the backlog answer read the new group.
  const lists = BOARD_JS_SRCS.match(/'teammate_lane',\s*'epics_and_trackers',\s*'not_ready',/g) || [];
  assert.equal(lists.length, 2);
  const demo = buildDemoState();
  assert.ok(demo.upNext.notReady.count > 0);
  assert.match(demo.upNext.notReady.note, new RegExp(`^${demo.upNext.notReady.count} open issues? `));
  assert.deepEqual(demo.upNext.notReady.labels, ['ready-for-agent']);
  assert.equal(renderBar(demo.upNext).html.split(demo.upNext.notReady.note).length - 1, 1);
});
