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

// Structural, re-export, dependency-DAG, UI-split, tarball, and standalone-equivalence
// contracts for splitting sidecars/board/main.mjs and sidecars/board/app.js (Part 5/5).

import './_isolate.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BOARD_DIR = path.join(REPO_ROOT, 'sidecars', 'board');
const LIB_DIR = path.join(BOARD_DIR, 'lib');
const MAIN_PATH = path.join(BOARD_DIR, 'main.mjs');

const NEW_LIB_MODULES = {
  workstreams: path.join(LIB_DIR, 'workstreams.mjs'),
  ledger: path.join(LIB_DIR, 'ledger.mjs'),
  state: path.join(LIB_DIR, 'state.mjs'),
  actions: path.join(LIB_DIR, 'actions.mjs'),
  server: path.join(LIB_DIR, 'server.mjs'),
};

const NEW_UI_SCRIPTS = [
  'ui/helpers.js',
  'ui/header.js',
  'ui/pipeline.js',
  'ui/scorecard.js',
  'ui/settings.js',
  'ui/drawer.js',
  'ui/wave_review.js',
];

const MOVED_EXPORTS = {
  workstreams: [
    'workstreamTicketId',
    'extractBriefBoldTitle',
    'relabelWorkstreamRefs',
    'findWorktreeForIssue',
    'parseGateQueue',
    'parseEscalationContent',
    'isBoardMessageOperatorEscalation',
  ],
  ledger: ['LEDGER_FORMAT', 'LedgerStore', 'getLedgerStore'],
  state: ['invalidateStateSnapshotCache', 'validateBoardState', 'buildFullState'],
  actions: ['executeOperatorAction'],
  server: [
    'summarizeScorecard',
    'runScorecardCli',
    'runAuditCli',
    'resolveWorkspaceRepoDirs',
    'resolveWorkspaceRepoDir',
    'buildBoardHtml',
    'buildScorecardAnswer',
    'boardAuditProjectData',
    'boardRemoveProjectData',
    'createBoardApiHandlers',
    'createBoardRequestHandler',
  ],
};

const MOVED_INTERNALS = [
  'LOOP_RULING_TITLE',
  'escapeHtmlText',
  'isTicketWaitingOnHuman',
  'findWorktreeForWorkstream',
  'readSwarmWorktreeDirs',
  'stripSimpleMd',
  'cleanTruncateSentence',
  'LEDGER_VOLATILE_FLUSH_MS',
  'stateSnapshotCache',
  'extractBriefBundleIssues',
  'indexTicketBoardMessages',
  'buildOrGetBoardIndex',
  'computeStalePausedIssues',
  'buildFullStateWithoutVersion',
  'refreshScopedGateAudit',
  'runScorecardCliInner',
  'workspaceOfRequest',
  'hasRawWorkspaceParam',
  'resolveScopedBoardProject',
  'formatBoardLiveSwarmMessage',
  'startSidecarServer',
  'appendLocalBoardDirective',
  'appendLocalBoardFallbackSync',
  'describeMedianMinutes',
  'buildInitialActionBaseline',
  'recordScorecardActionRequest',
  'OperatorDeliveryError',
  'executeOperatorActionInner',
];

function staticImportSpecifiers(source) {
  const out = [];
  const re = /^\s*(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/gm;
  let match;
  while ((match = re.exec(source)) !== null) {
    out.push(match[1]);
  }
  return out;
}

function collectBoardSourceFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectBoardSourceFiles(full));
    } else if (entry.isFile() && (entry.name.endsWith('.mjs') || entry.name.endsWith('.js'))) {
      out.push(full);
    }
  }
  return out.sort();
}

function runInlineEsm(script) {
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf-8',
    timeout: 60_000,
    env: process.env,
  });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  return res.stdout;
}

test('AC2 & AC7: every .mjs and .js under sidecars/board/ is at most 2,500 lines and new modules carry Apache 2.0 headers', () => {
  const allScripts = collectBoardSourceFiles(BOARD_DIR);
  for (const filePath of allScripts) {
    const rel = path.relative(REPO_ROOT, filePath).replace(/\\/g, '/');
    const raw = fs.readFileSync(filePath, 'utf-8');
    const lineCount = raw === '' ? 0 : raw.replace(/\n$/, '').split('\n').length;
    assert.ok(lineCount <= 2500, `${rel} has ${lineCount} lines, exceeding the 2,500-line cap`);
  }
  assert.ok(allScripts.length >= 20, `Expected >= 20 board scripts, found ${allScripts.length}`);

  for (const [name, modPath] of Object.entries(NEW_LIB_MODULES)) {
    assert.ok(fs.existsSync(modPath), `Expected sidecars/board/lib/${name}.mjs to exist`);
    const header = fs.readFileSync(modPath, 'utf-8').split('\n').slice(0, 25).join('\n');
    assert.ok(
      header.includes('Copyright 2026 Google LLC') &&
        header.includes('Licensed under the Apache License, Version 2.0') &&
        header.includes('http://www.apache.org/licenses/LICENSE-2.0'),
      `lib/${name}.mjs is missing the Google LLC Apache 2.0 header`
    );
  }

  for (const relUi of NEW_UI_SCRIPTS) {
    const uiPath = path.join(BOARD_DIR, relUi);
    assert.ok(fs.existsSync(uiPath), `Expected sidecars/board/${relUi} to exist`);
    const header = fs.readFileSync(uiPath, 'utf-8').split('\n').slice(0, 25).join('\n');
    assert.ok(
      header.includes('Copyright 2026 Google LLC') &&
        header.includes('Licensed under the Apache License, Version 2.0') &&
        header.includes('http://www.apache.org/licenses/LICENSE-2.0'),
      `${relUi} is missing the Google LLC Apache 2.0 header`
    );
    const syntax = spawnSync(process.execPath, ['--check', uiPath], {
      encoding: 'utf-8',
      timeout: 60_000,
    });
    assert.equal(syntax.status, 0, `${relUi} failed node --check: ${syntax.stderr}`);
  }
});

test('AC3: sidecars/board module DAG is acyclic, index.html loads split UI scripts in order, and buildBoardHtml inlines one valid script', async () => {
  for (const modPath of Object.values(NEW_LIB_MODULES)) {
    assert.ok(fs.existsSync(modPath), `Expected ${path.relative(REPO_ROOT, modPath)} to exist`);
  }
  for (const relUi of NEW_UI_SCRIPTS) {
    const uiPath = path.join(BOARD_DIR, relUi);
    assert.ok(fs.existsSync(uiPath), `Expected sidecars/board/${relUi} to exist`);
  }

  const allowedDeps = {
    workstreams: new Set([
      './runtime.mjs',
      './discovery.mjs',
      './gates.mjs',
      './project_audit.mjs',
      './project_audit_remove.mjs',
      './worker_roles.mjs',
    ]),
    ledger: new Set([
      './runtime.mjs',
      './models.mjs',
      './discovery.mjs',
      './gates.mjs',
      './scorecard_metrics.mjs',
      './scorecard.mjs',
      './workstreams.mjs',
    ]),
    state: new Set([
      '../demo_fixtures.mjs',
      './runtime.mjs',
      './models.mjs',
      './discovery.mjs',
      './pollers.mjs',
      './gates.mjs',
      './up_next.mjs',
      './scorecard_metrics.mjs',
      './scorecard_insights.mjs',
      './scorecard.mjs',
      './project_audit.mjs',
      './workstreams.mjs',
      './ledger.mjs',
      './risk_band.mjs',
      './wave_receipts.mjs',
      './card_activity.mjs',
      './worker_roles.mjs',
    ]),
    actions: new Set([
      './runtime.mjs',
      './discovery.mjs',
      './pollers.mjs',
      './scorecard_metrics.mjs',
      './scorecard_insights.mjs',
      './workstreams.mjs',
      './state.mjs',
    ]),
    server: new Set([
      '../demo_fixtures.mjs',
      './runtime.mjs',
      './discovery.mjs',
      './pollers.mjs',
      './scorecard_metrics.mjs',
      './scorecard.mjs',
      './project_audit.mjs',
      './project_audit_remove.mjs',
      './workstreams.mjs',
      './ledger.mjs',
      './state.mjs',
      './actions.mjs',
      './settings.mjs',
      './wave_review.mjs',
    ]),
  };

  for (const [bucket, allowed] of Object.entries(allowedDeps)) {
    const specs = staticImportSpecifiers(fs.readFileSync(NEW_LIB_MODULES[bucket], 'utf-8'));
    for (const spec of specs) {
      assert.ok(
        spec.startsWith('node:') || spec === 'sidecar_sdk' || allowed.has(spec),
        `${bucket}.mjs has unexpected dependency ${spec}`
      );
    }
  }

  const mainSpecs = staticImportSpecifiers(fs.readFileSync(MAIN_PATH, 'utf-8'));
  for (const expected of [
    './lib/workstreams.mjs',
    './lib/ledger.mjs',
    './lib/state.mjs',
    './lib/actions.mjs',
    './lib/server.mjs',
  ]) {
    assert.ok(mainSpecs.includes(expected), `main.mjs must import/re-export ${expected}`);
  }

  const nodeFiles = new Map([
    ['demo_fixtures.mjs', path.join(BOARD_DIR, 'demo_fixtures.mjs')],
    ['main.mjs', MAIN_PATH],
  ]);
  for (const fname of fs.readdirSync(LIB_DIR).filter((f) => f.endsWith('.mjs')).sort()) {
    nodeFiles.set(`lib/${fname}`, path.join(LIB_DIR, fname));
  }
  const edges = new Map();
  for (const [key, absPath] of nodeFiles.entries()) {
    const baseDir = path.dirname(absPath);
    const deps = [];
    for (const spec of staticImportSpecifiers(fs.readFileSync(absPath, 'utf-8'))) {
      if (spec.startsWith('node:') || spec === 'sidecar_sdk') continue;
      deps.push(path.relative(BOARD_DIR, path.resolve(baseDir, spec)).replace(/\\/g, '/'));
    }
    edges.set(key, deps);
  }
  const visitState = new Map();
  const dfs = (node) => {
    const cur = visitState.get(node) || 0;
    if (cur === 1) assert.fail(`Circular dependency detected involving ${node}`);
    if (cur === 2) return;
    visitState.set(node, 1);
    for (const dep of edges.get(node) || []) dfs(dep);
    visitState.set(node, 2);
  };
  for (const node of nodeFiles.keys()) dfs(node);

  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf-8'));
  assert.equal(pkg.dependencies, undefined, 'No runtime npm packages may be added');
  assert.equal(pkg.devDependencies, undefined, 'No dev npm packages may be added');

  const sidecarCfg = JSON.parse(fs.readFileSync(path.join(BOARD_DIR, 'sidecar.json'), 'utf-8'));
  assert.equal(sidecarCfg.command, 'node');
  assert.deepEqual(sidecarCfg.args, ['main.mjs']);

  const indexHtml = fs.readFileSync(path.join(BOARD_DIR, 'index.html'), 'utf-8');
  const scriptSrcs = [...indexHtml.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi)].map(
    (m) => m[1]
  );
  assert.deepEqual(scriptSrcs, ['/preload.js', ...NEW_UI_SCRIPTS.map((s) => `/${s}`), '/app.js']);

  const { buildBoardHtml } = await import(pathToFileURL(NEW_LIB_MODULES.server).href);
  const inlined = buildBoardHtml();
  for (const s of NEW_UI_SCRIPTS) {
    assert.ok(!inlined.includes(`src="/${s}"`), `buildBoardHtml must inline /${s}`);
  }
  assert.ok(!inlined.includes('src="/app.js"'), 'buildBoardHtml must inline /app.js');
  const inlineBlocks = [...inlined.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)];
  assert.equal(inlineBlocks.length, 1, 'Expected one combined inline script block');
  assert.doesNotThrow(() => new vm.Script(inlineBlocks[0][1]), 'Combined inline UI JS must compile');

  const serverSrc = fs.readFileSync(NEW_LIB_MODULES.server, 'utf-8');
  const startServerIdx = serverSrc.indexOf('async function startSidecarServer(');
  assert.ok(startServerIdx >= 0, 'Expected startSidecarServer in lib/server.mjs');
  const startServerSrc = serverSrc.slice(startServerIdx);
  assert.ok(
    startServerSrc.includes('/app.js') &&
      (startServerSrc.includes('/ui/') || startServerSrc.includes('BOARD_UI_SCRIPTS')),
    'startSidecarServer must register routes for split /ui/*.js scripts alongside /app.js'
  );

  const checkSh = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'check.sh'), 'utf-8');
  assert.match(checkSh, /sidecars\/board\/ui\/\*\.js/, 'scripts/check.sh must node --check ui/*.js');
});

test('AC4: moved symbols are defined in lib/ modules and re-exported with === identity from main.mjs', async () => {
  for (const modPath of Object.values(NEW_LIB_MODULES)) {
    assert.ok(fs.existsSync(modPath), `Expected ${path.relative(REPO_ROOT, modPath)} to exist`);
  }
  const mainMod = await import(pathToFileURL(MAIN_PATH).href);
  const mainSrc = fs.readFileSync(MAIN_PATH, 'utf-8');

  for (const [bucket, symbols] of Object.entries(MOVED_EXPORTS)) {
    const libMod = await import(pathToFileURL(NEW_LIB_MODULES[bucket]).href);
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

  for (const sym of MOVED_INTERNALS) {
    const localDefRe = new RegExp(
      `^(?:export\\s+)?(?:(?:async\\s+)?function\\*?|const|let|var|class)\\s+${sym}\\b`,
      'm'
    );
    assert.ok(
      !localDefRe.test(mainSrc),
      `Moved internal ${sym} must not remain locally defined in main.mjs`
    );
  }
});

test('AC1: new Part 5 backend modules work standalone without main.mjs and match main.mjs behavior', async () => {
  for (const modPath of Object.values(NEW_LIB_MODULES)) {
    assert.ok(fs.existsSync(modPath), `Expected ${path.relative(REPO_ROOT, modPath)} to exist`);
  }

  // 1. workstreams.mjs standalone parity
  const wsBody = (modUrl) =>
    [
      `import { workstreamTicketId, relabelWorkstreamRefs, parseEscalationContent } from ${JSON.stringify(modUrl)};`,
      `const id = workstreamTicketId('track-a');`,
      `const relabeled = relabelWorkstreamRefs('Working on #' + id);`,
      `const esc = parseEscalationContent('[NEEDS_DECISION] #7 — Choose path\\nSummary: Pick one\\nOptions:\\n- A) Keep\\n- B) Split\\nRecommendation: Option A');`,
      `process.stdout.write(JSON.stringify({ id, relabeled, esc }));`,
    ].join('\n');
  const wsStandalone = JSON.parse(runInlineEsm(wsBody(pathToFileURL(NEW_LIB_MODULES.workstreams).href)));
  const wsMain = JSON.parse(runInlineEsm(wsBody(pathToFileURL(MAIN_PATH).href)));
  assert.deepEqual(wsStandalone, wsMain);
  assert.equal(wsStandalone.esc.issue, 7);
  assert.equal(wsStandalone.esc.options.length, 2);
  assert.equal(wsStandalone.esc.recommendedOptionId, 'A');

  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'board-split-p5-standalone-')));
  let srv = null;
  try {
    // 2. ledger.mjs standalone persistence + scorecard hook registration
    const repoDir = path.join(tmp, 'widget-api');
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, '.agents', 'coordinator', 'runtime'), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, '.git', 'config'),
      '[remote "origin"]\n\turl = https://github.com/acme-org/widget-api.git\n'
    );
    const ledgerScript = [
      `import assert from 'node:assert/strict';`,
      `import { getLedgerStore, LedgerStore } from ${JSON.stringify(pathToFileURL(NEW_LIB_MODULES.ledger).href)};`,
      `import { buildRepoScorecard } from ${JSON.stringify(pathToFileURL(path.join(LIB_DIR, 'scorecard.mjs')).href)};`,
      `const store = getLedgerStore(${JSON.stringify(repoDir)});`,
      `assert.equal(store instanceof LedgerStore, true);`,
      `const recRes = store.recordSnapshot({`,
      `  repoSlug: 'acme-org/widget-api',`,
      `  nowMs: 1764000000000,`,
      `  tickets: [{ issue: 54, title: 'Split board', gate: 3, workers: [] }],`,
      `  daemonTokens: {`,
      `    coordinator: {`,
      `      'conv-c1': {`,
      `        name: 'coordinator',`,
      `        conversationId: 'conv-c1',`,
      `        input_tokens: 1200,`,
      `        output_tokens: 300,`,
      `        cache_read_tokens: 0,`,
      `      },`,
      `    },`,
      `  },`,
      `});`,
      `assert.equal(recRes.appended, 1);`,
      `assert.equal(recRes.written, true);`,
      `const card = buildRepoScorecard({`,
      `  repoRoot: ${JSON.stringify(repoDir)},`,
      `  repoSlug: 'acme-org/widget-api',`,
      `  records: store.getTicketRecords({ repoSlug: 'acme-org/widget-api' }),`,
      `});`,
      `process.stdout.write(JSON.stringify({`,
      `  tracked: card.kpis.trackedTickets,`,
      `  coordInput: card.kpis.tokens.coordinator?.input_tokens ?? null,`,
      `  count: store.getTicketRecords({ repoSlug: 'acme-org/widget-api' }).length,`,
      `}));`,
    ].join('\n');
    const ledgerOut = JSON.parse(runInlineEsm(ledgerScript));
    assert.deepEqual(ledgerOut, { tracked: 1, coordInput: 1200, count: 1 });

    // 3. state.mjs standalone demo parity
    const stateBody = (modUrl) =>
      [
        `import { buildFullState, validateBoardState } from ${JSON.stringify(modUrl)};`,
        `const snap = buildFullState({ demo: true });`,
        `const validation = validateBoardState(snap);`,
        `process.stdout.write(JSON.stringify({ demo: snap.demo, tickets: snap.tickets.length, validation }));`,
      ].join('\n');
    const stateStandalone = JSON.parse(runInlineEsm(stateBody(pathToFileURL(NEW_LIB_MODULES.state).href)));
    const stateMain = JSON.parse(runInlineEsm(stateBody(pathToFileURL(MAIN_PATH).href)));
    assert.equal(stateStandalone.demo, true);
    assert.equal(stateStandalone.tickets, stateMain.tickets);
    assert.deepEqual(stateStandalone.validation, stateMain.validation);

    // 4. actions.mjs standalone directive delivery
    const actionScript = [
      `import { executeOperatorAction } from ${JSON.stringify(pathToFileURL(NEW_LIB_MODULES.actions).href)};`,
      `const sent = [];`,
      `const res = await executeOperatorAction(`,
      `  { action: 'directive', text: 'Run checks', conversationId: '11111111-2222-4333-8444-555555555555' },`,
      `  {`,
      `    snap: { swarm: { id: '11111111-2222-4333-8444-555555555555', mode: 'swarm' }, repo: { repoRoot: ${JSON.stringify(repoDir)} }, tickets: [], workers: [], daemons: [] },`,
      `    sendToConversation: async (cid, msg) => sent.push({ cid, msg }),`,
      `  }`,
      `);`,
      `process.stdout.write(JSON.stringify({ res, sent }));`,
    ].join('\n');
    const actionOut = JSON.parse(runInlineEsm(actionScript));
    assert.equal(actionOut.res.ok, true);
    assert.equal(actionOut.sent.length, 1);

    // 5. server.mjs standalone HTTP handler resolves BOARD_DIR one level above lib/ and serves split UI scripts & static assets
    const { createBoardRequestHandler } = await import(pathToFileURL(NEW_LIB_MODULES.server).href);
    const handler = createBoardRequestHandler({ boundRepoRoot: repoDir });
    srv = http.createServer(handler);
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const { port } = srv.address();
    for (const rel of [
      '/',
      '/styles.css',
      '/demo_fixtures.mjs',
      ...NEW_UI_SCRIPTS.map((s) => `/${s}`),
      '/app.js',
    ]) {
      const resp = await fetch(`http://127.0.0.1:${port}${rel}`);
      assert.equal(resp.status, 200, `Expected HTTP 200 for ${rel}`);
      const body = await resp.text();
      assert.ok(body.length > 50, `Expected non-empty body for ${rel}`);
      if (rel.endsWith('.js') || rel.endsWith('.mjs')) {
        assert.match(resp.headers.get('content-type') || '', /javascript/);
      } else if (rel.endsWith('.css')) {
        assert.match(resp.headers.get('content-type') || '', /text\/css/);
      }
    }
    const missingResp = await fetch(`http://127.0.0.1:${port}/ui/missing.js`);
    assert.equal(missingResp.status, 404, 'Expected HTTP 404 for unknown /ui/ path');
  } finally {
    if (srv) await new Promise((resolve) => srv.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('AC8: release tarball packages lib/ and ui/ and runs main.mjs --selftest --demo cleanly', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'board-split-p5-tarball-')));
  try {
    const distDir = path.join(tmp, 'dist');
    const unpackDir = path.join(tmp, 'unpacked');
    fs.mkdirSync(unpackDir, { recursive: true });
    const buildRes = spawnSync(
      'python3',
      [path.join(REPO_ROOT, 'scripts', 'build_tarball.py'), '--repo', REPO_ROOT, '--ref', 'HEAD', '--out', distDir],
      { encoding: 'utf-8', timeout: 60_000 }
    );
    assert.equal(buildRes.status, 0, buildRes.stderr || buildRes.stdout);
    const tarballs = fs.readdirSync(distDir).filter((f) => f.endsWith('.tar.gz'));
    assert.equal(tarballs.length, 1, `Expected 1 tarball in ${distDir}`);

    const untar = spawnSync('tar', ['-xzf', path.join(distDir, tarballs[0]), '-C', unpackDir], {
      encoding: 'utf-8',
      timeout: 60_000,
    });
    assert.equal(untar.status, 0, untar.stderr);

    const unpackedRoot = path.join(unpackDir, 'swarm-coordinator');
    assert.ok(
      fs.existsSync(path.join(unpackedRoot, 'sidecars', 'board', 'lib', 'server.mjs')),
      'Tarball must include sidecars/board/lib/server.mjs'
    );
    assert.ok(
      fs.existsSync(path.join(unpackedRoot, 'sidecars', 'board', 'ui', 'helpers.js')),
      'Tarball must include sidecars/board/ui/helpers.js'
    );

    const selftest = spawnSync(
      process.execPath,
      [path.join(unpackedRoot, 'sidecars', 'board', 'main.mjs'), '--selftest', '--demo'],
      { encoding: 'utf-8', timeout: 60_000, cwd: unpackedRoot }
    );
    assert.equal(selftest.status, 0, selftest.stderr);
    const parsed = JSON.parse(selftest.stdout);
    assert.equal(parsed.demo, true);
    assert.ok(parsed.ticketCount > 0);
    assert.ok(parsed.scorecardKpis && parsed.scorecardKpis.trackedTickets > 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('AC5 & AC9: docs/code-map.md and docs/TDD.md document all new sidecars/board files', () => {
  const codeMap = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'code-map.md'), 'utf-8');
  for (const heading of [
    'sidecars/board/lib/workstreams.mjs',
    'sidecars/board/lib/ledger.mjs',
    'sidecars/board/lib/state.mjs',
    'sidecars/board/lib/actions.mjs',
    'sidecars/board/lib/server.mjs',
    'sidecars/board/ui/helpers.js',
    'sidecars/board/ui/header.js',
    'sidecars/board/ui/pipeline.js',
    'sidecars/board/ui/scorecard.js',
    'sidecars/board/ui/drawer.js',
    'sidecars/board/app.js',
    'sidecars/board/main.mjs',
  ]) {
    assert.ok(
      codeMap.includes(`## \`${heading}\``),
      `docs/code-map.md must document ## \`${heading}\``
    );
  }
  const mainHeadingIdx = codeMap.indexOf('## `sidecars/board/main.mjs`');
  const nextSectionIdx = mainHeadingIdx >= 0 ? codeMap.indexOf('\n## ', mainHeadingIdx + 1) : -1;
  const mainSection =
    mainHeadingIdx >= 0
      ? codeMap.slice(mainHeadingIdx, nextSectionIdx >= 0 ? nextSectionIdx : undefined)
      : '';
  assert.ok(
    !mainSection.includes('### Board State Assembly and Validation'),
    'docs/code-map.md main.mjs section must not keep moved Board State Assembly heading'
  );
  assert.ok(
    !mainSection.includes('### Scorecard Command Output and HTTP Sidecar Server'),
    'docs/code-map.md main.mjs section must not keep moved Server heading'
  );
  assert.ok(
    !mainSection.includes('- Starts at: `getLedgerStore`'),
    'docs/code-map.md main.mjs section must update Starts at away from moved getLedgerStore'
  );

  const tdd = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'TDD.md'), 'utf-8');
  for (const rel of [
    'sidecars/board/lib/workstreams.mjs',
    'sidecars/board/lib/ledger.mjs',
    'sidecars/board/lib/state.mjs',
    'sidecars/board/lib/actions.mjs',
    'sidecars/board/lib/server.mjs',
    'sidecars/board/ui/helpers.js',
    'sidecars/board/ui/header.js',
    'sidecars/board/ui/pipeline.js',
    'sidecars/board/ui/scorecard.js',
    'sidecars/board/ui/drawer.js',
  ]) {
    assert.ok(tdd.includes(rel), `docs/TDD.md must list ${rel}`);
  }
});
