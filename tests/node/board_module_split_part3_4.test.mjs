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

// Structural, re-export, dependency-DAG, and standalone-equivalence contracts for
// splitting sidecars/board/main.mjs (Parts 3/5 & 4/5: Scorecard + Project Audit/Removal).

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
  scorecard_metrics: path.join(LIB_DIR, 'scorecard_metrics.mjs'),
  scorecard_insights: path.join(LIB_DIR, 'scorecard_insights.mjs'),
  scorecard: path.join(LIB_DIR, 'scorecard.mjs'),
  project_audit: path.join(LIB_DIR, 'project_audit.mjs'),
  project_audit_remove: path.join(LIB_DIR, 'project_audit_remove.mjs'),
};

const MOVED_EXPORTS = {
  scorecard_metrics: [
    'isCopyNumberOnlyRow',
    'parseTransitionRecords',
    'parseArchiveRecords',
    'normalizeGateReceiptRow',
    'parseGateReceipts',
    'inferSingleSubsystemPrefix',
    'readHumanEscapes',
    'ESCAPE_SWEEP_COMMAND',
    'escapesWereSwept',
    'readCiFailures',
    'medianP90',
    'DEFAULT_ACTIVITY_WINDOW_MINUTES',
    'DEFAULT_GATE_TIMEOUT_SECONDS',
    'STEP_DEFS',
    'WORK_BUCKETS',
    'computeStepTimes',
    'computeReviewFacts',
  ],
  scorecard_insights: [
    'SCRIPT_CHECKABLE_FINDINGS',
    'scriptCheckableKind',
    'PITFALL_MAX_BULLETS',
    'PITFALL_MAX_BYTES',
    'PITFALL_TARGET_BYTES',
    'describeAreaProvenance',
    'resolveRecordArea',
    'auditPitfallsText',
    'distinctiveWords',
    'findingText',
    'REC_VERDICTS',
    'pitfallSectionHeading',
    'promotePitfallRule',
  ],
  scorecard: ['computeScorecard', 'buildRepoScorecard'],
  project_audit: ['parseWorkerNameWorkstream', 'getProjectDataAuditReadCount', 'auditProjectData'],
  project_audit_remove: ['isProcessAlive', 'detectRunningBoardProcesses', 'removeProjectData'],
};

const MOVED_INTERNALS = [
  'roundTo1',
  'quantileOfSorted',
  'positiveNumberOr',
  'summarizeReviews',
  'NO_REVIEW_FIGURES',
  'humanEscapeClass',
  'normalizeWorkerRole',
  'normalizeTokenCounts',
  'mergeWorkerTokenEntry',
  'mergeDaemonTokensBucket',
  'mergeDaemonTokensForSlug',
  'summarizeUnitTokens',
  'summarizeDaemonTokenBucket',
  'evaluateGateOrderForMergedUnits',
  'normalizeAreaScope',
  'resolveScorecardActionItemKey',
  'noteRowsWithoutTime',
  'snippet',
  'summarizeGate2Churn',
  'makeRec',
  'sortByRec',
  'summarizeRecs',
  'buildActionStateView',
  'evaluateScorecardActionEffects',
  'buildOperatorBrief',
  'readCoordinatorConfigSync',
  'WORKSTREAM_ID_BASE',
  'workstreamSlugTokenRe',
  'auditFileCaches',
  'readAuditCache',
  'emptyProjectDataAudit',
  'stampForAuditStat',
  'resolveTicketsDirForAudit',
  'extractMarkdownTicketNumber',
  'extractWorkLaneFromRow',
  'findOldSharedOperatorStateForAudit',
  'readCachedLedgerForAudit',
  'findUnsettledWorkLaneSlugs',
  'buildAuditSwarmInputs',
  'runProjectDataAudit',
  'projectDataAuditCache',
  'areAuditSwarmInputsEqual',
  'areAuditInputsValid',
  'buildProjectDataAuditSummary',
  'parseEnvironBuffer',
  'BOARD_DIR_REAL',
  'BOARD_MAIN_REAL',
  'buildNormalizedProcessRecord',
  'finalizeProcessTableResult',
  'classifyBoardProcessForRepo',
  'checkProjectRuntimeLiveness',
  'checkBoardAndSwarmsForRemoval',
  'splitBufferLinesPreservingBytes',
  'removeLedgerRowsPreservingBytes',
  'isJsonWsByte',
  'scanJsonObjectEntriesBuf',
  'removeJsonObjectKeysPreservingFormat',
  'formatCopyTimestampUtc',
  'writeCopyNeverOverwrite',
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

function runInlineEsm(script) {
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf-8',
    timeout: 60_000,
    env: process.env,
  });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  return res.stdout;
}

function makeScorecardRepo(tmpRoot) {
  const repoDir = path.join(tmpRoot, 'widget-api');
  const coordDir = path.join(repoDir, '.agents', 'coordinator');
  const rtDir = path.join(coordDir, 'runtime');
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
  fs.mkdirSync(rtDir, { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, '.git', 'config'),
    '[remote "origin"]\n\turl = https://github.com/acme-org/widget-api.git\n'
  );
  fs.writeFileSync(
    path.join(coordDir, 'coordinator.json'),
    JSON.stringify({ activity_window_minutes: 60, gate_timeout_seconds: 900 })
  );
  fs.writeFileSync(
    path.join(coordDir, 'review-pitfalls.md'),
    '# Review Pitfalls\n\n## [area:board] Board\n\n- **[CODE_BUG]** Keep area tags on bullets.\n'
  );
  fs.writeFileSync(
    path.join(rtDir, 'escape_sweep.json'),
    JSON.stringify({ swept_at: '2026-11-28T12:00:00Z', repo_slug: 'acme-org/widget-api' }) + '\n'
  );
  fs.writeFileSync(
    path.join(rtDir, 'transitions.jsonl'),
    [
      { seq: 1, ts: '2026-11-28T10:00:00Z', issue: 10, event: 'PLAN_APPROVED', agent: 'coordinator' },
      { seq: 2, ts: '2026-11-28T10:05:00Z', issue: 10, event: 'RED_TESTS_READY', agent: 'dev-10' },
      { seq: 3, ts: '2026-11-28T10:08:00Z', issue: 10, event: 'TESTS_APPROVED', agent: 'test-rev-10' },
      { seq: 4, ts: '2026-11-28T10:20:00Z', issue: 10, pr: 110, event: 'DRAFT_PR_OPEN', agent: 'dev-10' },
      { seq: 5, ts: '2026-11-28T10:25:00Z', issue: 10, pr: 110, event: 'ADV_REVIEW_CLEAN', agent: 'adv-rev-10' },
      { seq: 6, ts: '2026-11-28T10:30:00Z', issue: 10, pr: 110, event: 'TAKEOVER', agent: 'pr-mgr' },
      { seq: 7, ts: '2026-11-28T10:40:00Z', issue: 10, pr: 110, event: 'MERGED', agent: 'pr-mgr' },
    ]
      .map((r) => JSON.stringify(r))
      .join('\n') + '\n'
  );
  fs.writeFileSync(
    path.join(rtDir, 'gate_receipts.jsonl'),
    JSON.stringify({
      ts: '2026-11-28T10:19:00Z',
      issue: 10,
      head_oid: 'abc1234',
      passed: true,
      duration_seconds: 12,
      gate_cmd_seconds: 12,
      changed_files: ['sidecars/board/main.mjs'],
    }) + '\n'
  );
  fs.writeFileSync(
    path.join(rtDir, 'human_escapes.jsonl'),
    JSON.stringify({
      repo_slug: 'acme-org/widget-api',
      pr: 110,
      issue: 10,
      ts: '2026-11-28T10:45:00Z',
      classification: 'not_escape',
      distilled: true,
      reviewer_comments: [],
    }) + '\n'
  );
  fs.writeFileSync(
    path.join(rtDir, 'ci_failures.jsonl'),
    JSON.stringify({
      repo_slug: 'acme-org/widget-api',
      pr: 110,
      issue: 10,
      recorded_at: '2026-11-28T10:22:00Z',
      category: 'TRANSIENT_INFRA',
      resolved: true,
    }) + '\n'
  );
  const rows = [
    {
      key: 'acme-org/widget-api#10',
      repoSlug: 'acme-org/widget-api',
      issue: 10,
      prNumber: 110,
      title: 'Split board scorecard module',
      area: 'area:board',
      areas: ['area:board'],
      gate: 6,
      merged: true,
      devFamily: 'Gemini',
      advFamily: 'Claude',
      advRounds: 1,
      testRounds: 0,
      bounceCycles: 0,
      bounceOrigins: [],
      changedFiles: ['sidecars/board/main.mjs'],
      updatedAtMs: Date.parse('2026-11-28T10:40:00Z'),
    },
  ];
  const header = {
    ledgerFormat: 2,
    rows: rows.length,
    legacyImportedSlugs: [],
    daemonTokensBySlug: {
      'acme-org/widget-api': {
        coordinator: {
          'conv-coord-1': {
            name: 'coordinator',
            conversationId: 'conv-coord-1',
            input_tokens: 1200,
            output_tokens: 300,
            cache_read_tokens: 4500,
          },
        },
        prMgr: {
          'conv-pr-1': {
            name: 'pr-mgr',
            conversationId: 'conv-pr-1',
            input_tokens: 400,
            output_tokens: 100,
            cache_read_tokens: 900,
          },
        },
      },
    },
  };
  fs.writeFileSync(
    path.join(rtDir, 'board_ledger.jsonl'),
    [JSON.stringify(header), ...rows.map((r) => JSON.stringify(r))].join('\n') + '\n'
  );
  return { repoDir, rows };
}

test('AC2: new Part 3 & 4 board lib modules exist, carry Apache 2.0 headers, and stay within 2,500 lines', () => {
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

test('AC3: static import graph across all sidecars/board modules is a strict DAG with zero circular imports', () => {
  for (const modPath of Object.values(MODULES)) {
    assert.ok(fs.existsSync(modPath), `Expected ${path.relative(REPO_ROOT, modPath)} to exist`);
  }

  const allowedDeps = {
    scorecard_metrics: new Set([
      './runtime.mjs', './models.mjs', './discovery.mjs', './gates.mjs', './worker_roles.mjs',
    ]),
    scorecard_insights: new Set(['./runtime.mjs', './gates.mjs', './scorecard_metrics.mjs']),
    scorecard: new Set([
      './runtime.mjs',
      './models.mjs',
      './discovery.mjs',
      './gates.mjs',
      './scorecard_metrics.mjs',
      './scorecard_insights.mjs',
      './risk_band.mjs',
      './gate_durations.mjs',
    ]),
    project_audit: new Set(['./runtime.mjs', './discovery.mjs', './gates.mjs']),
    project_audit_remove: new Set(['./runtime.mjs', './discovery.mjs', './project_audit.mjs']),
  };

  for (const [bucket, allowed] of Object.entries(allowedDeps)) {
    const specs = staticImportSpecifiers(fs.readFileSync(MODULES[bucket], 'utf-8'));
    for (const spec of specs) {
      assert.ok(
        spec.startsWith('node:') || allowed.has(spec),
        `${bucket}.mjs has unexpected dependency ${spec}`
      );
    }
  }

  // scorecard_insights.mjs must reuse area helpers from ./gates.mjs rather than duplicating them.
  const insightsSrc = fs.readFileSync(MODULES.scorecard_insights, 'utf-8');
  assert.ok(
    staticImportSpecifiers(insightsSrc).includes('./gates.mjs'),
    'scorecard_insights.mjs must import area helpers from ./gates.mjs'
  );
  for (const dupSym of [
    'inferAreaSlug',
    'chooseAreaFromLabels',
    'explicitAreaLabels',
    'recordAreaLabels',
    'isExplicitAreaLabel',
    'compareLexicographically',
  ]) {
    const dupRe = new RegExp(
      `^(?:export\\s+)?(?:(?:async\\s+)?function\\*?|const|let|var)\\s+${dupSym}\\b`,
      'm'
    );
    assert.ok(
      !dupRe.test(insightsSrc),
      `scorecard_insights.mjs must reuse ${dupSym} from lib/gates.mjs instead of duplicating it`
    );
  }

  const mainSpecs = staticImportSpecifiers(fs.readFileSync(MAIN_PATH, 'utf-8'));
  for (const expected of [
    './lib/scorecard_metrics.mjs',
    './lib/scorecard_insights.mjs',
    './lib/scorecard.mjs',
    './lib/project_audit.mjs',
    './lib/project_audit_remove.mjs',
  ]) {
    assert.ok(mainSpecs.includes(expected), `main.mjs must import/re-export ${expected}`);
  }

  // Verify the entire sidecars/board module graph (all lib/*.mjs + demo_fixtures + main.mjs) has zero cycles.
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

test('AC1: scorecard_metrics.mjs works standalone without main.mjs and matches main.mjs output', () => {
  assert.ok(fs.existsSync(MODULES.scorecard_metrics), 'Expected lib/scorecard_metrics.mjs to exist');
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'board-split-p34-metrics-')));
  try {
    const { repoDir } = makeScorecardRepo(tmp);
    const buildBody = (modUrl) =>
      [
        `import {`,
        `  computeStepTimes, computeReviewFacts, parseTransitionRecords, parseGateReceipts,`,
        `  readHumanEscapes, escapesWereSwept, readCiFailures, inferSingleSubsystemPrefix,`,
        `  isCopyNumberOnlyRow, medianP90`,
        `} from ${JSON.stringify(modUrl)};`,
        `const transitions = parseTransitionRecords(${JSON.stringify(repoDir)});`,
        `const gateReceipts = parseGateReceipts(${JSON.stringify(repoDir)});`,
        `const humanEscapes = readHumanEscapes(${JSON.stringify(repoDir)}, 'acme-org/widget-api');`,
        `const ciFailures = readCiFailures(${JSON.stringify(repoDir)}, 'acme-org/widget-api');`,
        `const swept = escapesWereSwept(${JSON.stringify(repoDir)}, 'acme-org/widget-api', humanEscapes, { transitions });`,
        `const steps = computeStepTimes({ transitions, gateReceipts });`,
        `const reviews = computeReviewFacts({ transitions });`,
        `const prefix = inferSingleSubsystemPrefix(['sidecars/board/main.mjs', 'sidecars/board/app.js']);`,
        `const copyOnly = isCopyNumberOnlyRow({ issue: 2, workerMaxSteps: { 'dev-1-2': 5 } });`,
        `const stats = medianP90([2, 4, 6]);`,
        `process.stdout.write(JSON.stringify({ transitions, gateReceipts, humanEscapes, ciFailures, swept, steps, reviews, prefix, copyOnly, stats }));`,
      ].join('\n');

    const standaloneOut = JSON.parse(
      runInlineEsm(buildBody(pathToFileURL(MODULES.scorecard_metrics).href))
    );
    const mainOut = JSON.parse(runInlineEsm(buildBody(pathToFileURL(MAIN_PATH).href)));
    assert.deepEqual(standaloneOut, mainOut);
    assert.equal(standaloneOut.swept, true);
    assert.equal(standaloneOut.prefix, 'sidecars/board');
    assert.equal(standaloneOut.copyOnly, true);
    assert.equal(standaloneOut.reviews.tickets[0].gate4.clean, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('AC1: scorecard_insights.mjs works standalone without main.mjs and matches main.mjs output', () => {
  assert.ok(fs.existsSync(MODULES.scorecard_insights), 'Expected lib/scorecard_insights.mjs to exist');
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'board-split-p34-insights-')));
  try {
    const pitfallsPath = path.join(tmp, 'review-pitfalls.md');
    fs.writeFileSync(pitfallsPath, '# Review Pitfalls\n\n## [area:board] Board\n\n- **[CODE_BUG]** Check cache stamp.\n');

    const buildBody = (modUrl) =>
      [
        `import {`,
        `  scriptCheckableKind, auditPitfallsText, describeAreaProvenance, resolveRecordArea,`,
        `  distinctiveWords, findingText, pitfallSectionHeading, promotePitfallRule`,
        `} from ${JSON.stringify(modUrl)};`,
        `const kind = scriptCheckableKind('Unused import in main.mjs');`,
        `const audit = auditPitfallsText('## [area:board] Board\\n- **[CODE_BUG]** Keep tags.\\n');`,
        `const prov = describeAreaProvenance({ area: 'area:board', areaSource: 'changed_files' });`,
        `const resolvedArea = resolveRecordArea({`,
        `  title: 'Board cache',`,
        `  areas: ['area:alpha', 'area:board'],`,
        `  changedFiles: ['sidecars/board/main.mjs'],`,
        `});`,
        `const words = [...distinctiveWords('Round 1: cache stamp drift in ledger')].sort();`,
        `const finding = findingText('Round 1: cache stamp drift in ledger');`,
        `const heading = pitfallSectionHeading('area:board');`,
        `const promo = promotePitfallRule({`,
        `  repoRoot: ${JSON.stringify(tmp)},`,
        `  pitfallsPath: ${JSON.stringify(pitfallsPath)},`,
        `  area: 'area:board',`,
        `  ruleText: 'Always verify cache key before flush',`,
        `  issues: [52],`,
        `});`,
        `process.stdout.write(JSON.stringify({ kind, audit, prov, resolvedArea, words, finding, heading, promo }));`,
      ].join('\n');

    const standaloneOut = JSON.parse(
      runInlineEsm(buildBody(pathToFileURL(MODULES.scorecard_insights).href))
    );
    const mainOut = JSON.parse(runInlineEsm(buildBody(pathToFileURL(MAIN_PATH).href)));
    assert.deepEqual(standaloneOut, mainOut);
    assert.equal(standaloneOut.kind, 'unused_code');
    assert.equal(standaloneOut.resolvedArea, 'area:board');
    assert.equal(standaloneOut.promo.ok, true);
    assert.equal(standaloneOut.promo.passive, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('AC1: scorecard.mjs works standalone and main.mjs buildRepoScorecard keeps LedgerStore behavior (keyless row, old-shape conversion, ledgerStores registration)', () => {
  assert.ok(fs.existsSync(MODULES.scorecard), 'Expected lib/scorecard.mjs to exist');
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'board-split-p34-scorecard-')));
  try {
    const { repoDir, rows } = makeScorecardRepo(tmp);

    // 1. Standalone scorecard.mjs without main.mjs computes full Scorecard with explicit daemonTokens.
    const standaloneScript = [
      `import { computeScorecard, buildRepoScorecard } from ${JSON.stringify(
        pathToFileURL(MODULES.scorecard).href
      )};`,
      `const card = buildRepoScorecard({`,
      `  repoRoot: ${JSON.stringify(repoDir)},`,
      `  repoSlug: 'acme-org/widget-api',`,
      `  records: ${JSON.stringify(rows)},`,
      `  daemonTokens: {`,
      `    coordinator: { 'conv-coord-1': { input_tokens: 1200, output_tokens: 300, cache_read_tokens: 4500 } },`,
      `    prMgr: { 'conv-pr-1': { input_tokens: 400, output_tokens: 100, cache_read_tokens: 900 } },`,
      `  },`,
      `});`,
      `process.stdout.write(JSON.stringify(card));`,
    ].join('\n');
    const standaloneCard = JSON.parse(runInlineEsm(standaloneScript));
    assert.equal(standaloneCard.kpis.trackedTickets, 1);
    assert.equal(standaloneCard.kpis.mergedTickets, 1);
    assert.equal(standaloneCard.kpis.tokens.coordinator.input_tokens, 1200);
    assert.equal(standaloneCard.kpis.tokens.prMgr.input_tokens, 400);
    assert.equal(standaloneCard.pitfallHealth.status, 'healthy');

    // 2. Via main.mjs with default daemonTokens omitted: exercises getLedgerStore(repoRoot)
    //    on a keyless-row ledger (must read daemonTokens, convert old-shape if needed, and register in ledgerStores).
    const keylessRepo = path.join(tmp, 'keyless-repo');
    const keylessRt = path.join(keylessRepo, '.agents', 'coordinator', 'runtime');
    fs.mkdirSync(path.join(keylessRepo, '.git'), { recursive: true });
    fs.mkdirSync(keylessRt, { recursive: true });
    fs.writeFileSync(
      path.join(keylessRepo, '.git', 'config'),
      '[remote "origin"]\n\turl = https://github.com/acme-org/keyless-api.git\n'
    );
    const keylessHeader = {
      ledgerFormat: 2,
      rows: 1,
      legacyImportedSlugs: [],
      daemonTokensBySlug: {
        'acme-org/keyless-api': {
          coordinator: {
            'conv-k1': {
              name: 'coordinator',
              conversationId: 'conv-k1',
              input_tokens: 100,
              output_tokens: 20,
              cache_read_tokens: 50,
            },
          },
        },
      },
    };
    fs.writeFileSync(
      path.join(keylessRt, 'board_ledger.jsonl'),
      [
        JSON.stringify(keylessHeader),
        JSON.stringify({ repoSlug: 'acme-org/keyless-api', issue: 77 }),
      ].join('\n') + '\n'
    );

    const oldShapeRepo = path.join(tmp, 'old-shape-repo');
    const oldShapeRt = path.join(oldShapeRepo, '.agents', 'coordinator', 'runtime');
    fs.mkdirSync(path.join(oldShapeRepo, '.git'), { recursive: true });
    fs.mkdirSync(oldShapeRt, { recursive: true });
    fs.writeFileSync(
      path.join(oldShapeRepo, '.git', 'config'),
      '[remote "origin"]\n\turl = https://github.com/acme-org/old-shape-api.git\n'
    );
    fs.writeFileSync(
      path.join(oldShapeRt, 'board_ledger.jsonl'),
      [
        JSON.stringify({ key: 'acme-org/old-shape-api#1', repoSlug: 'acme-org/old-shape-api', issue: 1, gate: 3 }),
        JSON.stringify({ key: 'acme-org/old-shape-api#1', repoSlug: 'acme-org/old-shape-api', issue: 1, gate: 6, merged: true }),
      ].join('\n') + '\n'
    );

    const mainBehaviorScript = [
      `import assert from 'node:assert/strict';`,
      `import fs from 'node:fs';`,
      `import path from 'node:path';`,
      `import { buildRepoScorecard } from ${JSON.stringify(pathToFileURL(MAIN_PATH).href)};`,
      `import { ledgerStores } from ${JSON.stringify(
        pathToFileURL(path.join(LIB_DIR, 'runtime.mjs')).href
      )};`,
      `const keylessCard = buildRepoScorecard({`,
      `  repoRoot: ${JSON.stringify(keylessRepo)},`,
      `  repoSlug: 'acme-org/keyless-api',`,
      `  records: [],`,
      `});`,
      `assert.equal(keylessCard.kpis.tokens.coordinator?.input_tokens, 100);`,
      `assert.equal(ledgerStores.has(${JSON.stringify(keylessRepo)}), true);`,
      `buildRepoScorecard({`,
      `  repoRoot: ${JSON.stringify(oldShapeRepo)},`,
      `  repoSlug: 'acme-org/old-shape-api',`,
      `  records: [],`,
      `});`,
      `assert.equal(fs.existsSync(path.join(${JSON.stringify(oldShapeRt)}, 'board_ledger.jsonl.old-shape.bak')), true);`,
      `assert.equal(ledgerStores.has(${JSON.stringify(oldShapeRepo)}), true);`,
    ].join('\n');
    runInlineEsm(mainBehaviorScript);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('AC1: project_audit.mjs and project_audit_remove.mjs work standalone and resolve BOARD_DIR_REAL/BOARD_MAIN_REAL accurately', () => {
  assert.ok(fs.existsSync(MODULES.project_audit), 'Expected lib/project_audit.mjs to exist');
  assert.ok(fs.existsSync(MODULES.project_audit_remove), 'Expected lib/project_audit_remove.mjs to exist');

  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'board-split-p34-audit-')));
  try {
    const repoDir = path.join(tmp, 'orders-api');
    const rtDir = path.join(repoDir, '.agents', 'coordinator', 'runtime');
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
    fs.mkdirSync(rtDir, { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, '.git', 'config'),
      '[remote "origin"]\n\turl = https://github.com/acme-org/orders-api.git\n'
    );
    fs.writeFileSync(
      path.join(rtDir, 'transitions.jsonl'),
      JSON.stringify({ seq: 1, ts: '2026-11-28T10:00:00Z', issue: 101, event: 'PLAN_APPROVED' }) + '\n'
    );
    fs.writeFileSync(
      path.join(rtDir, 'board_ledger.jsonl'),
      [
        JSON.stringify({ ledgerFormat: 2, rows: 2, legacyImportedSlugs: [] }),
        JSON.stringify({ key: 'acme-org/orders-api#101', repoSlug: 'acme-org/orders-api', issue: 101 }),
        JSON.stringify({ key: 'acme-org/orders-api#999', repoSlug: 'acme-org/orders-api', issue: 999 }),
      ].join('\n') + '\n'
    );
    fs.writeFileSync(
      path.join(rtDir, 'operator_state.json'),
      JSON.stringify({
        dismissedEscalations: { '11111111-2222-4333-8444-555555555555:board:1': true },
      }, null, 2) + '\n'
    );

    // 1. Standalone auditProjectData matches main.mjs output exactly and caches reads.
    const auditBody = (modUrl) =>
      [
        `import assert from 'node:assert/strict';`,
        `import { auditProjectData, getProjectDataAuditReadCount } from ${JSON.stringify(modUrl)};`,
        `const r1 = auditProjectData(${JSON.stringify(repoDir)}, { swarms: [] });`,
        `const readsAfterFirst = getProjectDataAuditReadCount();`,
        `const r2 = auditProjectData(${JSON.stringify(repoDir)}, { swarms: [] });`,
        `const readsAfterSecond = getProjectDataAuditReadCount();`,
        `assert.equal(readsAfterSecond, readsAfterFirst);`,
        `process.stdout.write(JSON.stringify(r1));`,
      ].join('\n');

    const standaloneReport = JSON.parse(
      runInlineEsm(auditBody(pathToFileURL(MODULES.project_audit).href))
    );
    const mainReport = JSON.parse(runInlineEsm(auditBody(pathToFileURL(MAIN_PATH).href)));
    assert.deepEqual(standaloneReport, mainReport);
    assert.equal(standaloneReport.ok, true);
    assert.equal(standaloneReport.counts.historyRows, 1);
    assert.equal(standaloneReport.counts.dismissedBanners, 1);

    // 2. Standalone project_audit_remove.mjs resolves BOARD_DIR_REAL / BOARD_MAIN_REAL one level above lib/
    //    (detected via symlinks outside sidecars/board/ so only realpath equality can match).
    const linkDir = path.join(tmp, 'symlink-check');
    fs.mkdirSync(linkDir, { recursive: true });
    const symlinkedMain = path.join(linkDir, 'main.mjs');
    fs.symlinkSync(MAIN_PATH, symlinkedMain);
    const boardLink = path.join(tmp, 'boardlink');
    fs.symlinkSync(BOARD_DIR, boardLink);

    const removeScript = [
      `import assert from 'node:assert/strict';`,
      `import { auditProjectData } from ${JSON.stringify(pathToFileURL(MODULES.project_audit).href)};`,
      `import { removeProjectData, detectRunningBoardProcesses, isProcessAlive } from ${JSON.stringify(
        pathToFileURL(MODULES.project_audit_remove).href
      )};`,
      `assert.equal(isProcessAlive(process.pid), true);`,
      `const rep = auditProjectData(${JSON.stringify(repoDir)}, { swarms: [] });`,
      `const blockedMain = removeProjectData(${JSON.stringify(repoDir)}, {`,
      `  reportFingerprint: rep.reportFingerprint,`,
      `  swarms: [],`,
      `  processProbe: () => ({`,
      `    ok: true,`,
      `    processes: [`,
      `      { pid: process.pid, uid: process.getuid(), args: ['node', 'script.mjs'], cmdline: 'node script.mjs', cwd: process.cwd(), env: process.env },`,
      `      {`,
      `        pid: 999951,`,
      `        uid: process.getuid(),`,
      `        args: ['node', ${JSON.stringify(symlinkedMain)}],`,
      `        cmdline: 'node ' + ${JSON.stringify(symlinkedMain)},`,
      `        cwd: ${JSON.stringify(tmp)},`,
      `        env: { HOME: process.env.HOME || '', ANTIGRAVITY_EXECUTABLE_DATA_DIR: process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR || '' },`,
      `      },`,
      `    ],`,
      `  }),`,
      `});`,
      `assert.equal(blockedMain.ok, false);`,
      `assert.match(blockedMain.errors[0].message, /board sidecar/i);`,
      `const blockedDir = removeProjectData(${JSON.stringify(repoDir)}, {`,
      `  reportFingerprint: rep.reportFingerprint,`,
      `  swarms: [],`,
      `  processProbe: () => ({`,
      `    ok: true,`,
      `    processes: [`,
      `      { pid: process.pid, uid: process.getuid(), args: ['node', 'script.mjs'], cmdline: 'node script.mjs', cwd: process.cwd(), env: process.env },`,
      `      {`,
      `        pid: 999952,`,
      `        uid: process.getuid(),`,
      `        args: ['node', 'server.mjs'],`,
      `        cmdline: 'node server.mjs',`,
      `        cwd: ${JSON.stringify(boardLink)},`,
      `        env: { HOME: process.env.HOME || '', ANTIGRAVITY_EXECUTABLE_DATA_DIR: process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR || '' },`,
      `      },`,
      `    ],`,
      `  }),`,
      `});`,
      `assert.equal(blockedDir.ok, false);`,
      `assert.match(blockedDir.errors[0].message, /board sidecar/i);`,
      `const removed = removeProjectData(${JSON.stringify(repoDir)}, {`,
      `  reportFingerprint: rep.reportFingerprint,`,
      `  swarms: [],`,
      `  processProbe: () => ({`,
      `    ok: true,`,
      `    processes: [{ pid: process.pid, uid: process.getuid(), args: ['node', 'script.mjs'], cmdline: 'node script.mjs', cwd: process.cwd(), env: process.env }],`,
      `  }),`,
      `});`,
      `assert.equal(removed.ok, true);`,
      `assert.equal(removed.removed, true);`,
      `assert.equal(removed.copies.length, 2);`,
      `assert.equal(removed.removedItems.historyRows.length, 1);`,
      `assert.equal(removed.removedItems.dismissedBanners.length, 1);`,
      `process.stdout.write(JSON.stringify(removed));`,
    ].join('\n');

    const removedRes = JSON.parse(runInlineEsm(removeScript));
    assert.equal(removedRes.ok, true);
    const ledgerAfter = fs.readFileSync(path.join(rtDir, 'board_ledger.jsonl'), 'utf-8');
    assert.match(ledgerAfter, /orders-api#101/);
    assert.doesNotMatch(ledgerAfter, /orders-api#999/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('AC1 & AC3: main.mjs demo selftest behaves identically after Part 3 & 4 split', () => {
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
  assert.ok(parsed.scorecardKpis && parsed.scorecardKpis.trackedTickets > 0);
});

test('AC5: docs/code-map.md documents Part 3 & 4 lib modules and updated main.mjs sections', () => {
  const codeMap = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'code-map.md'), 'utf-8');
  for (const heading of [
    'sidecars/board/lib/scorecard_metrics.mjs',
    'sidecars/board/lib/scorecard_insights.mjs',
    'sidecars/board/lib/scorecard.mjs',
    'sidecars/board/lib/project_audit.mjs',
    'sidecars/board/lib/project_audit_remove.mjs',
    'sidecars/board/main.mjs',
  ]) {
    assert.ok(
      codeMap.includes(`## \`${heading}\``),
      `docs/code-map.md must document ## \`${heading}\``
    );
  }
  const mainSection = codeMap.slice(codeMap.indexOf('## `sidecars/board/main.mjs`'));
  assert.ok(
    !mainSection.includes('### Scorecard Insights and Pitfalls Budget'),
    'docs/code-map.md main.mjs section must not keep moved Scorecard Insights heading'
  );
  assert.ok(
    !mainSection.includes('### Step Times, Review Facts, and Scorecard Aggregation'),
    'docs/code-map.md main.mjs section must not keep moved Step Times/Scorecard heading'
  );
  assert.ok(
    !mainSection.includes('- Starts at: `isCopyNumberOnlyRow`'),
    'docs/code-map.md main.mjs section must update Starts at away from moved isCopyNumberOnlyRow'
  );
});
