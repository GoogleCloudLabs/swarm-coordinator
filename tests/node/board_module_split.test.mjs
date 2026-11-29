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
// splitting sidecars/board/main.mjs (Part 1/5: runtime, models, discovery).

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
  runtime: path.join(LIB_DIR, 'runtime.mjs'),
  models: path.join(LIB_DIR, 'models.mjs'),
  discovery: path.join(LIB_DIR, 'discovery.mjs'),
};

const MOVED_EXPORTS = {
  runtime: [
    'readPluginVersion',
    'getPluginVersion',
    'PLUGIN_DISK_CHECK_TTL_MS',
    'createPluginUpdateChecker',
    'findAppDataDirs',
    'LEDGER_FILE_NAME',
    'runtimeStateDir',
    'ledgerPathForRepo',
    'operatorStatePathForRepo',
    'writeFileAtomicSync',
    'readJsonLinesSync',
    'shapeDataWarnings',
    'closeDataNotice',
    'getDataWarnings',
    'OPERATOR_ACTION_DEDUP_MS',
    'EFFECT_CHECK_MIN_MERGED_PRS',
    'splitOldOperatorState',
    'resetDemoOperatorState',
    'loadOperatorState',
    'saveOperatorState',
    'parseBoardTimeMs',
  ],
  models: [
    'classifyModelFamily',
    'resolveModelFamily',
    'coarseModelFamily',
    'parseQuotaWindowHours',
    'classifyQuotaWindowKind',
    'quotaWindowLabel',
    'normalizeQuotaSummary',
    'effectiveQuota',
    'groupQuotaPools',
    'computeCrossFamilyStatus',
  ],
  discovery: [
    'parseGitRemoteUrl',
    'summarizeTranscriptSteps',
    'readTranscriptTokenUsage',
    'classifySwarmLiveness',
    'CONV_LOOKUP_OK_TTL_MS',
    'CONV_LOOKUP_EMPTY_TTL_MS',
    'CONV_LOOKUP_TIMEOUT_MS',
    'CONV_LOOKUP_MAX_RUNNING',
    'CONV_LOOKUP_MAX_ENTRIES',
    'parseConversationProject',
    'createConversationLookup',
    'setConversationLookup',
    'listSwarms',
    'selectSwarm',
    'dropShadowedLocalBoards',
    'PROJECT_MULTI_MESSAGE',
    'PROJECT_CLONE_NAME_MESSAGE',
    'PROJECT_UNKNOWN_MESSAGE',
    'parseDemoStep',
    'stateCacheKey',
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

test('AC2: new board lib modules exist, carry Apache 2.0 headers, and stay within 2,500 lines', () => {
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

test('AC3: static import graph is a strict DAG with zero circular imports and zero added packages', () => {
  for (const modPath of Object.values(MODULES)) {
    assert.ok(fs.existsSync(modPath), `Expected ${path.relative(REPO_ROOT, modPath)} to exist`);
  }
  const modelsSpecs = staticImportSpecifiers(fs.readFileSync(MODULES.models, 'utf-8'));
  assert.deepEqual(modelsSpecs, [], `models.mjs should be a pure leaf module, got: ${modelsSpecs}`);

  const runtimeSpecs = staticImportSpecifiers(fs.readFileSync(MODULES.runtime, 'utf-8'));
  for (const spec of runtimeSpecs) {
    assert.ok(
      spec.startsWith('node:') || spec === '../demo_fixtures.mjs',
      `runtime.mjs has unexpected dependency ${spec}`
    );
  }

  const discoverySpecs = staticImportSpecifiers(fs.readFileSync(MODULES.discovery, 'utf-8'));
  for (const spec of discoverySpecs) {
    assert.ok(
      spec.startsWith('node:') || spec === './runtime.mjs',
      `discovery.mjs has unexpected dependency ${spec}`
    );
  }

  const mainSpecs = staticImportSpecifiers(fs.readFileSync(MAIN_PATH, 'utf-8'));
  for (const expected of ['./lib/runtime.mjs', './lib/models.mjs', './lib/discovery.mjs']) {
    assert.ok(mainSpecs.includes(expected), `main.mjs must import/re-export ${expected}`);
  }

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

test('AC1: runtime.mjs works standalone before discovery/main and resolves PLUGIN_ROOT accurately', () => {
  assert.ok(fs.existsSync(MODULES.runtime), 'Expected sidecars/board/lib/runtime.mjs to exist');
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'board-split-standalone-')));
  try {
    const homeDir = path.join(tmp, 'home');
    const dataDir = path.join(tmp, 'data');
    const repoDir = path.join(tmp, 'repo');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, '.agents', 'coordinator', 'runtime'), { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, 'operator_state.json'),
      JSON.stringify({ pausedIssues: { 9: true }, dismissedEscalations: {} })
    );

    const script = [
      `import { readPluginVersion, resetDemoOperatorState, closeDataNotice, loadOperatorState } from ${JSON.stringify(
        pathToFileURL(MODULES.runtime).href
      )};`,
      `const ver = readPluginVersion();`,
      `resetDemoOperatorState();`,
      `const closeRes = closeDataNotice('0000000000000000');`,
      `const state = loadOperatorState(${JSON.stringify(repoDir)});`,
      `console.log(JSON.stringify({ ver, closeRes, state }));`,
    ].join('\n');

    const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf-8',
      timeout: 60_000,
      env: {
        ...process.env,
        HOME: homeDir,
        USERPROFILE: homeDir,
        ANTIGRAVITY_EXECUTABLE_DATA_DIR: dataDir,
      },
    });
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout.trim());
    const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'plugin.json'), 'utf-8'));
    assert.equal(out.ver.version, manifest.version);
    assert.equal(out.closeRes.ok, false);
    assert.deepEqual(out.state.pausedIssues, {});
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('AC1: hook-based cache invalidation clears discovery caches when main.mjs is loaded', () => {
  for (const modPath of Object.values(MODULES)) {
    assert.ok(fs.existsSync(modPath), `Expected ${path.relative(REPO_ROOT, modPath)} to exist`);
  }
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'board-split-hooks-')));
  try {
    const homeDir = path.join(tmp, 'home');
    const dataDir = path.join(tmp, 'data');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    const script = [
      `import assert from 'node:assert/strict';`,
      `import * as m from ${JSON.stringify(pathToFileURL(MAIN_PATH).href)};`,
      `const a = m.listSwarms();`,
      `const b = m.listSwarms();`,
      `assert.strictEqual(a, b);`,
      `m.resetDemoOperatorState();`,
      `const c = m.listSwarms();`,
      `assert.notStrictEqual(c, b);`,
      `const demoNotice = m.buildFullState({ demo: true }).dataWarnings.find((w) => (w.level || 'warning') === 'info');`,
      `assert.ok(demoNotice && demoNotice.id);`,
      `const d = m.listSwarms();`,
      `assert.deepEqual(m.closeDataNotice(demoNotice.id), { ok: true });`,
      `assert.notStrictEqual(m.listSwarms(), d);`,
    ].join('\n');

    const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf-8',
      timeout: 60_000,
      env: {
        ...process.env,
        HOME: homeDir,
        USERPROFILE: homeDir,
        ANTIGRAVITY_EXECUTABLE_DATA_DIR: dataDir,
      },
    });
    assert.equal(res.status, 0, res.stderr);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('AC1 & AC3: main.mjs demo selftest and buildFullState behave identically after split', async () => {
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
  const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'plugin.json'), 'utf-8'));
  assert.equal(snap.plugin.version, manifest.version);
});

test('AC5 & AC6: docs/code-map.md and scripts/check.sh cover sidecars/board/lib/*.mjs', () => {
  const codeMap = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'code-map.md'), 'utf-8');
  for (const rel of [
    'sidecars/board/lib/runtime.mjs',
    'sidecars/board/lib/models.mjs',
    'sidecars/board/lib/discovery.mjs',
    'sidecars/board/main.mjs',
  ]) {
    assert.ok(codeMap.includes(`## \`${rel}\``), `docs/code-map.md must document ${rel}`);
  }

  const checkSh = fs
    .readFileSync(path.join(REPO_ROOT, 'scripts', 'check.sh'), 'utf-8')
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');
  assert.match(
    checkSh,
    /(?:node --check[^\n]*sidecars\/board\/lib\/\*\.mjs|for\s+[A-Za-z_][A-Za-z0-9_]*\s+in\s+[^\n]*sidecars\/board\/lib\/\*\.mjs[^\n]*(?:;\s*do|\n\s*do)[\s\S]*?node --check)/,
    'scripts/check.sh must syntax-check sidecars/board/lib/*.mjs with node --check'
  );
});
