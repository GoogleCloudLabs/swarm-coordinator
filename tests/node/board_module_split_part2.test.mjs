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

// Structural, re-export, dependency-DAG, and runtime-equivalence contracts for
// splitting sidecars/board/main.mjs (Part 2/5: pollers, gates, up_next).

import './_isolate.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BOARD_DIR = path.join(REPO_ROOT, 'sidecars', 'board');
const LIB_DIR = path.join(BOARD_DIR, 'lib');
const MAIN_PATH = path.join(BOARD_DIR, 'main.mjs');

const MODULES = {
  pollers: path.join(LIB_DIR, 'pollers.mjs'),
  gates: path.join(LIB_DIR, 'gates.mjs'),
  up_next: path.join(LIB_DIR, 'up_next.mjs'),
};

const MOVED_EXPORTS = {
  pollers: [
    'RETRY_ERROR_GRACE_MS',
    'classifyGithubSyncMode',
    'buildGithubSyncStatus',
    'readGhMetaCache',
    'writeGhMetaCache',
    'resolveGhRestRepoParts',
    'buildGhRestApiArgs',
    'normalizeRestIssueItem',
    'normalizeRestMergedPrItem',
    'getRepoCache',
    'parseLsAddress',
    'refreshPrs',
    'refreshWorktrees',
    'refreshIssues',
    'refreshBacklog',
    'refreshMergedPrs',
  ],
  gates: [
    'BOUNCE_SIGNAL_RE',
    'ORIGIN_BUCKETS',
    'isRealTicketTitle',
    'inferAreaSlug',
    'fileMatchesAreaSlug',
    'chooseAreaFromLabels',
    'parseWorkerNameIssues',
    'extractMergedPrIssues',
    'extractIssuesFromPr',
    'classifyWorktreeProgress',
    'extractMergedPrNumbers',
    'matchesTicketMergeText',
    'extractTicketPrNumber',
    'extractScopedTicketText',
    'extractBoardSignalHeadline',
    'matchBoardSignalTokens',
    'reconstructTicketSubPhases',
    'inferTicketFromSignals',
  ],
  up_next: [
    'sortHumanReviewQueue',
    'formatReviewDigestMarkdown',
    'shapeHostCapacity',
    'resolveRecommendedWaveLanes',
    'buildUpNextQueue',
  ],
};

function staticImportSpecifiers(source) {
  const out = [];
  const re = /^\s*(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/gm;
  let match;
  while ((match = re.exec(source)) !== null) {
    out.push(match[1]);
  }
  return out;
}

test('AC2: new Part 2 board lib modules exist, carry Apache 2.0 headers, and stay within 2,500 lines', () => {
  for (const [name, modPath] of Object.entries(MODULES)) {
    assert.ok(fs.existsSync(modPath), `Expected ${path.relative(REPO_ROOT, modPath)} to exist`);
    const text = fs.readFileSync(modPath, 'utf-8');
    const lines = text.split('\n');
    assert.ok(
      lines.length <= 2500,
      `${name}.mjs has ${lines.length} lines, exceeding the 2,500-line cap`
    );
    const header = lines.slice(0, 25).join('\n');
    assert.ok(
      header.includes('Copyright 2026 Google LLC') &&
        header.includes('Licensed under the Apache License, Version 2.0') &&
        header.includes('http://www.apache.org/licenses/LICENSE-2.0'),
      `${name}.mjs is missing the Google LLC Apache 2.0 header`
    );
  }
});

test('AC3: static import graph across Part 1 & Part 2 modules is a strict DAG with zero circular imports', () => {
  for (const modPath of Object.values(MODULES)) {
    assert.ok(fs.existsSync(modPath), `Expected ${path.relative(REPO_ROOT, modPath)} to exist`);
  }

  const upNextSpecs = staticImportSpecifiers(fs.readFileSync(MODULES.up_next, 'utf-8'));
  assert.deepEqual(
    upNextSpecs,
    [],
    `up_next.mjs should be a pure leaf module with zero imports, got: ${upNextSpecs}`
  );

  const gatesSpecs = staticImportSpecifiers(fs.readFileSync(MODULES.gates, 'utf-8'));
  for (const spec of gatesSpecs) {
    assert.ok(
      spec.startsWith('node:') || spec === './runtime.mjs',
      `gates.mjs has unexpected dependency ${spec}`
    );
  }

  const pollersAllowed = new Set([
    './runtime.mjs',
    './models.mjs',
    './discovery.mjs',
    './gates.mjs',
    './up_next.mjs',
  ]);
  const pollersSpecs = staticImportSpecifiers(fs.readFileSync(MODULES.pollers, 'utf-8'));
  for (const spec of pollersSpecs) {
    assert.ok(
      spec.startsWith('node:') || pollersAllowed.has(spec),
      `pollers.mjs has unexpected dependency ${spec}`
    );
  }

  const mainSpecs = staticImportSpecifiers(fs.readFileSync(MAIN_PATH, 'utf-8'));
  for (const expected of ['./lib/pollers.mjs', './lib/gates.mjs', './lib/up_next.mjs']) {
    assert.ok(mainSpecs.includes(expected), `main.mjs must import/re-export ${expected}`);
  }

  // Verify the entire sidecars/board module graph has zero cycles.
  const nodeFiles = new Map([
    ['demo_fixtures.mjs', path.join(BOARD_DIR, 'demo_fixtures.mjs')],
    ['lib/models.mjs', path.join(LIB_DIR, 'models.mjs')],
    ['lib/runtime.mjs', path.join(LIB_DIR, 'runtime.mjs')],
    ['lib/discovery.mjs', path.join(LIB_DIR, 'discovery.mjs')],
    ['lib/up_next.mjs', MODULES.up_next],
    ['lib/gates.mjs', MODULES.gates],
    ['lib/pollers.mjs', MODULES.pollers],
    ['main.mjs', MAIN_PATH],
  ]);
  const edges = new Map();
  for (const [key, absPath] of nodeFiles.entries()) {
    const baseDir = path.dirname(absPath);
    const deps = [];
    for (const spec of staticImportSpecifiers(fs.readFileSync(absPath, 'utf-8'))) {
      if (spec.startsWith('node:')) continue;
      const resolvedRel = path.relative(BOARD_DIR, path.resolve(baseDir, spec)).replace(/\\/g, '/');
      deps.push(resolvedRel);
    }
    edges.set(key, deps);
  }
  const state = new Map();
  const dfs = (node) => {
    const cur = state.get(node) || 0;
    if (cur === 1) assert.fail(`Circular dependency detected involving ${node}`);
    if (cur === 2) return;
    state.set(node, 1);
    for (const dep of edges.get(node) || []) dfs(dep);
    state.set(node, 2);
  };
  for (const node of nodeFiles.keys()) dfs(node);

  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf-8'));
  assert.equal(pkg.dependencies, undefined, 'No runtime npm packages may be added');
  assert.equal(pkg.devDependencies, undefined, 'No dev npm packages may be added');

  const sidecarCfg = JSON.parse(fs.readFileSync(path.join(BOARD_DIR, 'sidecar.json'), 'utf-8'));
  assert.equal(sidecarCfg.command, 'node');
  assert.deepEqual(sidecarCfg.args, ['main.mjs']);
});

test('AC4: moved symbols are defined in lib/ modules and re-exported identically from main.mjs', async () => {
  for (const modPath of Object.values(MODULES)) {
    assert.ok(fs.existsSync(modPath), `Expected ${path.relative(REPO_ROOT, modPath)} to exist`);
  }
  const mainMod = await import(pathToFileURL(MAIN_PATH).href);
  const mainSrc = fs.readFileSync(MAIN_PATH, 'utf-8');

  for (const [bucket, symbols] of Object.entries(MOVED_EXPORTS)) {
    const libMod = await import(pathToFileURL(MODULES[bucket]).href);
    for (const sym of symbols) {
      assert.notEqual(
        libMod[sym],
        undefined,
        `Expected ${sym} to be exported from sidecars/board/lib/${bucket}.mjs`
      );
      assert.strictEqual(
        mainMod[sym],
        libMod[sym],
        `main.mjs must re-export ${sym} with strict === identity from lib/${bucket}.mjs`
      );
      const localDefRe = new RegExp(
        `^(?:export\\s+)?(?:(?:async\\s+)?function\\*?|const|let|var|class)\\s+${sym}\\b`,
        'm'
      );
      assert.ok(
        !localDefRe.test(mainSrc),
        `${sym} must be moved out of main.mjs rather than left defined in main.mjs`
      );
    }
  }
});

test('AC1: up_next.mjs works standalone without main.mjs', () => {
  assert.ok(fs.existsSync(MODULES.up_next), 'Expected sidecars/board/lib/up_next.mjs to exist');
  const script = [
    `import assert from 'node:assert/strict';`,
    `import { buildUpNextQueue, sortHumanReviewQueue, shapeHostCapacity } from ${JSON.stringify(
      pathToFileURL(MODULES.up_next).href
    )};`,
    `const cap = shapeHostCapacity({ recommended_wave_lanes: 4, recommended_wave_lanes_source: 'memory' });`,
    `assert.equal(cap.recommendedWaveLanes, 4);`,
    `const queue = buildUpNextQueue({`,
    `  backlog_source: 'github',`,
    `  dispatchable_ready: [{ number: 12, title: 'Standalone ready', labels: ['area:board'], open_blockers: [], mentioned_locked_files: [] }],`,
    `  soft_ready: [],`,
    `  bundle_candidates: [],`,
    `  in_flight_files: {},`,
    `}, [], 'https://code.example.test/acme-org/widget-api', { recommendedWaveLanes: 4 });`,
    `assert.equal(queue.readyCount, 1);`,
    `assert.deepEqual(queue.waveDispatchIds, [12]);`,
    `const digest = sortHumanReviewQueue([{`,
    `  issue: 12, title: 'Ready PR', gate: 5,`,
    `  pr: { number: 88, isDraft: false, isStub: false, ciSettled5m: true, failingCount: 0, overlappingOpenPrs: [], touchesSharedContract: false, nextAction: 'READY_TO_MERGE' },`,
    `}]);`,
    `assert.equal(digest.length, 1);`,
    `assert.equal(digest[0].tier, 'READY_LEAF');`,
  ].join('\n');

  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf-8',
    timeout: 60_000,
    env: process.env,
  });
  assert.equal(res.status, 0, res.stderr);
});

test('AC1: gates.mjs works standalone with identical multi-area changed-file resolution to main.mjs', () => {
  assert.ok(fs.existsSync(MODULES.gates), 'Expected sidecars/board/lib/gates.mjs to exist');

  // 1. Standalone gates.mjs without main.mjs must produce the full changed_files result
  const standaloneScript = [
    `import assert from 'node:assert/strict';`,
    `import { inferTicketFromSignals, parseWorkerNameIssues, extractMergedPrIssues, matchBoardSignalTokens } from ${JSON.stringify(
      pathToFileURL(MODULES.gates).href
    )};`,
    `assert.deepEqual(parseWorkerNameIssues('dev-51-1', new Set([51])), { kind: 'dev', issues: [51] });`,
    `assert.deepEqual(extractMergedPrIssues({ number: 99, title: 'Fix (#51)', body: 'Closes #51' }), [51]);`,
    `assert.equal(matchBoardSignalTokens('[#51] @coordinator ADV_REVIEW_CLEAN', 'adv-rev-51').has('ADV_REVIEW_CLEAN'), true);`,
    `const t = inferTicketFromSignals({`,
    `  issue: 51,`,
    `  ghIssue: { number: 51, title: 'Standalone ticket', state: 'OPEN', labels: ['area:board'] },`,
    `  issueTransitions: [{ seq: 1, ts: '2026-11-28T00:00:00Z', issue: 51, event: 'PLAN_APPROVED' }],`,
    `});`,
    `assert.equal(t.gate, 2);`,
    `assert.equal(t.area, 'area:board');`,
    `const standaloneMulti = inferTicketFromSignals({`,
    `  issue: 51,`,
    `  ghIssue: { number: 51, title: 'Multi-area standalone', state: 'OPEN', labels: ['area:alpha', 'area:board'] },`,
    `  worktree: { path: '/tmp/wt', changedFiles: [{ relPath: 'sidecars/board/main.mjs', status: 'M' }] },`,
    `  issueTransitions: [{ seq: 1, ts: '2026-11-28T00:00:00Z', issue: 51, event: 'PLAN_APPROVED' }],`,
    `});`,
    `assert.equal(standaloneMulti.area, 'area:board');`,
    `assert.equal(standaloneMulti.areaSource, 'changed_files');`,
    `assert.deepEqual(standaloneMulti.otherAreaLabels, ['area:alpha']);`,
    `const standaloneFromPrev = inferTicketFromSignals({`,
    `  issue: 52,`,
    `  prevLedgerRecord: { areas: ['area:alpha', 'area:skills'], area: 'area:alpha' },`,
    `  worktree: { path: '/tmp/wt2', changedFiles: [{ relPath: 'skills/coordinator/scripts/coord_cli.py', status: 'M' }] },`,
    `  issueTransitions: [{ seq: 1, ts: '2026-11-28T00:00:00Z', issue: 52, event: 'PLAN_APPROVED' }],`,
    `});`,
    `assert.equal(standaloneFromPrev.area, 'area:skills');`,
    `assert.equal(standaloneFromPrev.areaSource, 'changed_files');`,
    `assert.deepEqual(standaloneFromPrev.otherAreaLabels, ['area:alpha']);`,
  ].join('\n');

  const standaloneRes = spawnSync(process.execPath, ['--input-type=module', '-e', standaloneScript], {
    encoding: 'utf-8',
    timeout: 60_000,
    env: process.env,
  });
  assert.equal(standaloneRes.status, 0, standaloneRes.stderr);

  // 2. Loaded via main.mjs: produces identical multi-area results
  const mainScript = [
    `import assert from 'node:assert/strict';`,
    `import { inferTicketFromSignals } from ${JSON.stringify(pathToFileURL(MAIN_PATH).href)};`,
    `const multi = inferTicketFromSignals({`,
    `  issue: 51,`,
    `  ghIssue: { number: 51, title: 'Multi-area ticket', state: 'OPEN', labels: ['area:alpha', 'area:board'] },`,
    `  worktree: { path: '/tmp/wt', changedFiles: [{ relPath: 'sidecars/board/main.mjs', status: 'M' }] },`,
    `  issueTransitions: [{ seq: 1, ts: '2026-11-28T00:00:00Z', issue: 51, event: 'PLAN_APPROVED' }],`,
    `});`,
    `assert.equal(multi.area, 'area:board');`,
    `assert.equal(multi.areaSource, 'changed_files');`,
    `assert.deepEqual(multi.otherAreaLabels, ['area:alpha']);`,
    `const fromPrev = inferTicketFromSignals({`,
    `  issue: 52,`,
    `  prevLedgerRecord: { areas: ['area:alpha', 'area:skills'], area: 'area:alpha' },`,
    `  worktree: { path: '/tmp/wt2', changedFiles: [{ relPath: 'skills/coordinator/scripts/coord_cli.py', status: 'M' }] },`,
    `  issueTransitions: [{ seq: 1, ts: '2026-11-28T00:00:00Z', issue: 52, event: 'PLAN_APPROVED' }],`,
    `});`,
    `assert.equal(fromPrev.area, 'area:skills');`,
    `assert.equal(fromPrev.areaSource, 'changed_files');`,
    `assert.deepEqual(fromPrev.otherAreaLabels, ['area:alpha']);`,
  ].join('\n');

  const mainRes = spawnSync(process.execPath, ['--input-type=module', '-e', mainScript], {
    encoding: 'utf-8',
    timeout: 60_000,
    env: process.env,
  });
  assert.equal(mainRes.status, 0, mainRes.stderr);
});

test('AC1: pollers.mjs works standalone without main.mjs and resolves BUNDLED_COORD_CLI accurately', async () => {
  assert.ok(fs.existsSync(MODULES.pollers), 'Expected sidecars/board/lib/pollers.mjs to exist');
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'board-split-p2-pollers-')));
  try {
    const repoDir = path.join(tmp, 'repo');
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, '.agents', 'coordinator', 'runtime'), { recursive: true });

    const script = [
      `import assert from 'node:assert/strict';`,
      `import fs from 'node:fs';`,
      `import { getRepoCache, refreshMergedPrs, readGhMetaCache, parseLsAddress, BUNDLED_COORD_CLI } from ${JSON.stringify(
        pathToFileURL(MODULES.pollers).href
      )};`,
      `assert.ok(fs.existsSync(BUNDLED_COORD_CLI), 'BUNDLED_COORD_CLI must exist');`,
      `assert.deepEqual(parseLsAddress('127.0.0.1:6123'), { protocol: 'http:', hostname: '127.0.0.1', port: 6123 });`,
      `const rc = getRepoCache(${JSON.stringify(repoDir)});`,
      `rc.info.data.owner = 'acme-org';`,
      `rc.info.data.name = 'widget-api';`,
      `rc.info.data.ghCli = 'gh';`,
      `await refreshMergedPrs(${JSON.stringify(repoDir)}, true, async () => ([{`,
      `  number: 77,`,
      `  title: 'Ship widget',`,
      `  body: 'Closes #19',`,
      `  merged_at: '2026-11-28T12:00:00Z',`,
      `  user: { login: 'alice', type: 'User' },`,
      `  head: { ref: 'feat/19-widget' },`,
      `}]));`,
      `assert.equal(rc.mergedPrs.map[77].number, 77);`,
      `assert.equal(rc.tombstones[19].merged_pr, 77);`,
      `const onDisk = readGhMetaCache(${JSON.stringify(repoDir)});`,
      `assert.equal(onDisk.tombstones[19].merged_pr, 77);`,
    ].join('\n');

    const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf-8',
      timeout: 60_000,
      env: process.env,
    });
    assert.equal(res.status, 0, res.stderr);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('AC1 & AC3: main.mjs demo selftest and buildFullState behave identically after Part 2 split', async () => {
  for (const modPath of Object.values(MODULES)) {
    assert.ok(fs.existsSync(modPath), `Expected ${path.relative(REPO_ROOT, modPath)} to exist`);
  }
  const res = spawnSync(process.execPath, [MAIN_PATH, '--selftest', '--demo'], {
    encoding: 'utf-8',
    timeout: 60_000,
    env: process.env,
  });
  assert.equal(res.status, 0, res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.demo, true);
  assert.ok(parsed.ticketCount > 0);
  assert.ok(Array.isArray(parsed.quotaPools) && parsed.quotaPools.length > 0);

  const mainMod = await import(pathToFileURL(MAIN_PATH).href);
  const snap = mainMod.buildFullState({ demo: true });
  assert.equal(snap.demo, true);
  assert.ok(snap.upNext && Array.isArray(snap.upNext.items));
});

test('AC5: docs/code-map.md documents Part 2 lib modules and remaining main.mjs sections', () => {
  const codeMap = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'code-map.md'), 'utf-8');
  for (const rel of [
    'sidecars/board/lib/pollers.mjs',
    'sidecars/board/lib/gates.mjs',
    'sidecars/board/lib/up_next.mjs',
    'sidecars/board/main.mjs',
  ]) {
    assert.ok(codeMap.includes(`## \`${rel}\``), `docs/code-map.md must document ${rel}`);
  }
});
