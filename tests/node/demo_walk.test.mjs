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

// Tests for opt-in stepped demo mode (?demo=1&walk=1 / demoStep=0..5).

import './_isolate.mjs';
import { readBoardUiSource } from './_board_ui_src.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BOARD_DIR = path.join(REPO_ROOT, 'sidecars', 'board');

const { buildDemoState } = await import(path.join(BOARD_DIR, 'demo_fixtures.mjs'));
const board = await import(path.join(BOARD_DIR, 'main.mjs'));
const { buildFullState, invalidateStateSnapshotCache, parseDemoStep, stateCacheKey } = board;

const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coord-demo-walk-')));
process.on('exit', () => fs.rmSync(work, { recursive: true, force: true }));

function withFrozenNow(ms, fn) {
  const realNow = Date.now;
  Date.now = () => ms;
  try {
    return fn();
  } finally {
    Date.now = realNow;
  }
}

function snapshotTree(dir) {
  const hashes = {};
  const walk = (cur) => {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        hashes[path.relative(dir, full)] = createHash('sha256')
          .update(fs.readFileSync(full))
          .digest('hex');
      }
    }
  };
  walk(dir);
  return hashes;
}

test('plain demo state is byte-for-byte unchanged with no step or invalid steps', () => {
  const fixedNow = 1_762_600_000_000;
  const baseline = withFrozenNow(fixedNow, () => JSON.stringify(buildDemoState()));

  for (const invalid of [undefined, null, 'abc', '2', -1, 6, 1.5, [2], NaN, {}]) {
    const actual = withFrozenNow(fixedNow, () => JSON.stringify(buildDemoState({ step: invalid })));
    assert.equal(actual, baseline, `step=${JSON.stringify(invalid)} must return plain demo state`);
  }

  const parsed = JSON.parse(baseline);
  const ticket418 = parsed.tickets.find((t) => t.issue === 418);
  assert.ok(ticket418, 'expected showcase ticket #418 in plain demo');
  assert.equal(ticket418.gate, 1);
});

test('steps 0 to 5 move showcase ticket #418 through Gates 1 to 6', () => {
  const fixedNow = 1_762_600_000_000;
  for (let step = 0; step <= 5; step++) {
    const snap = withFrozenNow(fixedNow, () => buildDemoState({ step }));
    assert.equal(snap.demo, true);
    const ticket418 = snap.tickets.find((t) => t.issue === 418);
    assert.ok(ticket418, `expected #418 at step ${step}`);
    assert.equal(ticket418.gate, step + 1, `step ${step} should place #418 in Gate ${step + 1}`);
    assert.equal(snap.tickets.length, 9, 'all showcase tickets remain present');
    if (step >= 2 && step <= 4) {
      assert.equal(ticket418.pr?.number, 518, `step ${step} should show PR #518`);
    }
    if (step === 4) {
      assert.equal(ticket418.pr?.isDraft, false);
      assert.equal(ticket418.pr?.advLgtmOnHead, true);
    }
    if (step === 5) {
      assert.equal(ticket418.batonBucket, 'merged');
    }
  }
});

test('parseDemoStep accepts whole numbers 0..5 (and string digits only when allowString is set)', () => {
  assert.equal(typeof parseDemoStep, 'function');
  for (let i = 0; i <= 5; i++) {
    assert.equal(parseDemoStep(i), i);
    assert.equal(parseDemoStep(String(i), { allowString: true }), i);
    assert.equal(parseDemoStep(String(i), { allowString: false }), null);
  }
  for (const bad of ['abc', '', '-1', -1, 6, '6', 1.5, '1.5', ['2'], [2], null, undefined, {}]) {
    assert.equal(parseDemoStep(bad, { allowString: true }), null, `should reject ${String(bad)}`);
  }
});

test('step sent without demo mode changes nothing on a real project and touches no project files', () => {
  invalidateStateSnapshotCache();
  const repoDir = path.join(work, 'real-project');
  fs.mkdirSync(path.join(repoDir, '.agents', 'coordinator', 'runtime'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: repoDir });
  execFileSync('git', ['remote', 'add', 'origin', 'https://code.example.test/acme/widgets.git'], {
    cwd: repoDir,
  });
  fs.writeFileSync(path.join(repoDir, '.agents', 'coordinator', 'coordinator.json'), '{}\n');

  const beforeFiles = snapshotTree(repoDir);
  const realSnap = buildFullState({
    explicitRepoDir: repoDir,
    demo: false,
    demoStep: 3,
  });
  const afterFiles = snapshotTree(repoDir);

  assert.equal(realSnap.demo, false);
  assert.equal(realSnap.tickets.some((t) => t.issue === 418), false);
  assert.deepEqual(afterFiles, beforeFiles);
  assert.equal(
    stateCacheKey({ requestedSwarmId: 'sw-1', convProjectRoot: repoDir, demo: false, demoStep: 3 }),
    stateCacheKey({ requestedSwarmId: 'sw-1', convProjectRoot: repoDir, demo: false })
  );
});

test('snapshot cache keeps plain demo and each demo step isolated', () => {
  invalidateStateSnapshotCache();

  const plain1 = buildFullState({ demo: true });
  assert.equal(plain1.tickets.find((t) => t.issue === 418)?.gate, 1);

  const step3 = buildFullState({ demo: true, demoStep: 3 });
  assert.equal(step3.tickets.find((t) => t.issue === 418)?.gate, 4);

  const step4 = buildFullState({ demo: true, demoStep: 4 });
  assert.equal(step4.tickets.find((t) => t.issue === 418)?.gate, 5);

  const plain2 = buildFullState({ demo: true });
  assert.equal(plain2.tickets.find((t) => t.issue === 418)?.gate, 1);

  // Invalid step must reuse plain demo, not stepped state.
  const invalid = buildFullState({ demo: true, demoStep: 'bad' });
  assert.equal(invalid.tickets.find((t) => t.issue === 418)?.gate, 1);

  assert.notEqual(
    stateCacheKey({ demo: true }),
    stateCacheKey({ demo: true, demoStep: 3 })
  );
  assert.notEqual(
    stateCacheKey({ demo: true, demoStep: 3 }),
    stateCacheKey({ demo: true, demoStep: 4 })
  );
});

test('page startup, syncUrlQuery, pollState, and walk timer obey ?demo=1 vs ?demo=1&walk=1', async () => {
  const appSrc = readBoardUiSource(BOARD_DIR);
  const sliceBetween = (startMarker, endMarker) => {
    const start = appSrc.indexOf(startMarker);
    assert.ok(start >= 0, `missing marker: ${startMarker}`);
    const end = appSrc.indexOf(endMarker, start);
    assert.ok(end > start, `missing end marker: ${endMarker}`);
    return appSrc.slice(start, end);
  };

  const uiBlock = sliceBetween('const initialParams =', 'const apiFetch =');
  const syncFnSrc = sliceBetween('function syncUrlQuery()', '\nfunction linkifyRepoRefs');
  const pollFnSrc = sliceBetween('async function pollState()', '\nasync function pollScorecard');
  const timerBlock = sliceBetween(
    'setInterval(() => {\n  // A redraw would replace',
    '// Smooth 1s local tick'
  );

  const bootPage = (initialUrl) => {
    const u = new URL(initialUrl);
    let currentHref = initialUrl;
    const fetched = [];
    const intervals = [];
    const noop = () => {};
    const ctx = {
      URL,
      URLSearchParams,
      Set,
      window: {
        innerWidth: 1400,
        location: { href: initialUrl, search: u.search },
        history: {
          replaceState: (_s, _t, next) => {
            currentHref = next;
          },
        },
      },
      document: { getElementById: () => ({ className: '', textContent: '' }) },
      apiFetch: async (reqUrl) => {
        fetched.push(reqUrl);
        return { ok: true, json: async () => ({ tickets: [] }) };
      },
      setInterval: (fn, ms) => {
        intervals.push({ fn, ms });
      },
      renderPluginVersion: noop,
      renderHeader: noop,
      renderUpNextBar: noop,
      renderReviewQueueBar: noop,
      renderKanban: noop,
      renderDrawer: noop,
      pollScorecard: async () => {},
    };
    vm.runInNewContext(
      `${uiBlock}\n${syncFnSrc}\n${pollFnSrc}\n${timerBlock}\nthis.__page = { ui, syncUrlQuery, pollState };`,
      ctx
    );
    return { ...ctx.__page, fetched, intervals, getHref: () => new URL(currentHref) };
  };

  // Plain ?demo=1: no walk timer, no demoStep query param, URL does not gain walk=1.
  const plain = bootPage('http://localhost:4321/?demo=1');
  assert.equal(plain.ui.demoMode, true);
  assert.equal(plain.ui.demoWalk, false);
  assert.equal(plain.intervals.length, 1);
  assert.equal(plain.intervals[0].ms, 2500);
  await plain.pollState();
  plain.intervals[0].fn();
  await Promise.resolve();
  assert.equal(plain.ui.demoStep, 0);
  assert.deepEqual(plain.fetched, ['/api/state?demo=1', '/api/state?demo=1']);
  plain.syncUrlQuery();
  assert.equal(plain.getHref().searchParams.get('demo'), '1');
  assert.equal(plain.getHref().searchParams.has('walk'), false);

  // Lone ?walk=1 without demo=1: does not walk, sends no demoStep, drops walk=1 on sync.
  const loneWalk = bootPage('http://localhost:4321/?walk=1');
  assert.equal(loneWalk.ui.demoMode, false);
  assert.equal(loneWalk.ui.demoWalk, false);
  assert.equal(loneWalk.intervals.length, 1);
  await loneWalk.pollState();
  assert.equal(loneWalk.fetched[0], '/api/state?');
  loneWalk.syncUrlQuery();
  assert.equal(loneWalk.getHref().searchParams.has('walk'), false);

  // ?demo=1&walk=1: creates the 1600ms walk timer, steps 0..5..0, sends demoStep, keeps walk=1.
  const walk = bootPage('http://localhost:4321/?demo=1&walk=1');
  assert.equal(walk.ui.demoMode, true);
  assert.equal(walk.ui.demoWalk, true);
  assert.equal(walk.ui.demoStep, 0);
  assert.equal(walk.intervals.length, 2);
  assert.equal(walk.intervals[1].ms, 1600);
  await walk.pollState();
  for (let i = 0; i < 6; i++) {
    walk.intervals[1].fn();
    await Promise.resolve();
  }
  assert.deepEqual(walk.fetched, [
    '/api/state?demo=1&demoStep=0',
    '/api/state?demo=1&demoStep=1',
    '/api/state?demo=1&demoStep=2',
    '/api/state?demo=1&demoStep=3',
    '/api/state?demo=1&demoStep=4',
    '/api/state?demo=1&demoStep=5',
    '/api/state?demo=1&demoStep=0',
  ]);
  walk.syncUrlQuery();
  assert.equal(walk.getHref().searchParams.get('demo'), '1');
  assert.equal(walk.getHref().searchParams.get('walk'), '1');

  // Exiting demo mode clears both demo and walk from the address.
  walk.ui.demoMode = false;
  walk.ui.demoWalk = false;
  walk.syncUrlQuery();
  assert.equal(walk.getHref().searchParams.has('demo'), false);
  assert.equal(walk.getHref().searchParams.has('walk'), false);
});
