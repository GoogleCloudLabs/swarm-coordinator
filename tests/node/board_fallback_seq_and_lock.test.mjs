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

// Behavioral tests for #90: local board fallback writer runtime.lock coordination,
// monotonic seq_state.json + archive.jsonl sequence calculation, and policy-toggle routing.

import './_isolate.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const ACTIONS_MJS = path.join(REPO_ROOT, 'sidecars', 'board', 'lib', 'actions.mjs');
const MAIN_MJS = path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs');

const actionsMod = await import(pathToFileURL(ACTIONS_MJS).href);
const { buildFullState, createConversationLookup, executeOperatorAction } = await import(
  pathToFileURL(MAIN_MJS).href
);

function requireFallbackExport() {
  assert.equal(
    typeof actionsMod.appendLocalBoardFallbackSync,
    'function',
    'sidecars/board/lib/actions.mjs must export appendLocalBoardFallbackSync'
  );
  return actionsMod.appendLocalBoardFallbackSync;
}

function initLocalBoardRepo(t, tag, { slug = 'acme-org/widget-api' } = {}) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `coord-90-${tag}-`)));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repoDir = path.join(tmp, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: repoDir });
  execFileSync('git', ['remote', 'add', 'origin', `https://code.example.test/${slug}.git`], {
    cwd: repoDir,
  });
  const coordDir = path.join(repoDir, '.agents', 'coordinator');
  const runtimeDir = path.join(coordDir, 'runtime');
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.writeFileSync(path.join(coordDir, 'coordinator.json'), '{}\n');
  fs.writeFileSync(
    path.join(runtimeDir, 'transitions.jsonl'),
    `${JSON.stringify({ seq: 1, ts: '2026-11-10T00:00:00Z', issue: 77, event: 'PLAN_APPROVED', agent: 'coordinator' })}\n`
  );
  return { tmp, repoDir: fs.realpathSync(repoDir), runtimeDir: fs.realpathSync(runtimeDir) };
}

function readBoardRows(runtimeDir) {
  const p = path.join(runtimeDir, 'board.jsonl');
  if (!fs.existsSync(p)) return [];
  return fs
    .readFileSync(p, 'utf-8')
    .split('\n')
    .filter((ln) => ln.trim())
    .map((ln) => JSON.parse(ln));
}

function readSeqState(runtimeDir) {
  return JSON.parse(fs.readFileSync(path.join(runtimeDir, 'seq_state.json'), 'utf-8'));
}

function assertNoLeftoverSeqTempFiles(runtimeDir) {
  const leftover = fs
    .readdirSync(runtimeDir)
    .filter((name) => name.includes('seq_state.json') && name !== 'seq_state.json');
  assert.deepEqual(leftover, [], `Unexpected leftover seq_state temp files: ${leftover.join(', ')}`);
}

async function emptyLookup() {
  const lookup = createConversationLookup({
    fetchMetadata: async () => {
      throw new Error('host unavailable');
    },
  });
  await lookup.settled();
  return lookup;
}

test('AC1/AC3/AC4: set_cross_family on local-board after compaction routes via coord_cli.py board --post above archived max and advances seq_state.json', async (t) => {
  const { tmp, repoDir, runtimeDir } = initLocalBoardRepo(t, 'policy-toggle');
  fs.writeFileSync(path.join(runtimeDir, 'board.jsonl'), '');
  fs.writeFileSync(
    path.join(runtimeDir, 'archive.jsonl'),
    [
      JSON.stringify({ seq: 14, agent: 'coordinator', text: '[#10] archived board row', archive_kind: 'board' }),
      JSON.stringify({ seq: 19, agent: 'coordinator', text: '[#11] legacy archived board row' }),
      JSON.stringify({ seq: 88, issue: 10, event: 'MERGED', archive_kind: 'transition' }),
      JSON.stringify({ seq: 95, issue: 11, event: 'DRAFT_PR_OPEN', text: 'legacy transition with text' }),
    ].join('\n') + '\n'
  );
  fs.writeFileSync(path.join(runtimeDir, 'seq_state.json'), JSON.stringify({ board: 12, transitions: 95 }));

  // Intercept python3 on PATH to record argv and delegate to real python3.
  const realPython = execFileSync('which', ['python3'], { encoding: 'utf-8' }).trim();
  const shimDir = path.join(tmp, 'py-log-bin');
  const argvLogPath = path.join(tmp, 'python-argv.jsonl');
  const shimScriptPath = path.join(tmp, 'py-shim.mjs');
  fs.mkdirSync(shimDir, { recursive: true });
  fs.writeFileSync(
    shimScriptPath,
    [
      `import { spawnSync } from 'node:child_process';`,
      `import { appendFileSync } from 'node:fs';`,
      `appendFileSync(${JSON.stringify(argvLogPath)}, JSON.stringify(process.argv.slice(2)) + '\\n');`,
      `const res = spawnSync(${JSON.stringify(realPython)}, process.argv.slice(2), { stdio: 'inherit' });`,
      `process.exit(res.status === null ? 1 : res.status);`,
    ].join('\n')
  );
  fs.writeFileSync(
    path.join(shimDir, 'python3'),
    `#!/bin/sh\nexec "${process.execPath}" "${shimScriptPath}" "$@"\n`,
    { mode: 0o755 }
  );
  const prevPath = process.env.PATH;
  process.env.PATH = `${shimDir}${path.delimiter}${prevPath || ''}`;
  t.after(() => {
    process.env.PATH = prevPath;
  });

  const opts = {
    appDataDirs: [path.join(tmp, 'empty-appdata')],
    convLookup: await emptyLookup(),
    noRefresh: true,
  };
  const snap = buildFullState({ explicitRepoDir: repoDir }, null, opts);
  assert.equal(snap.swarm?.mode, 'local-board');

  const res = await executeOperatorAction(
    {
      action: 'set_cross_family',
      enabled: false,
      swarmId: snap.swarm.id,
      workspaceUri: `file://${repoDir}`,
    },
    opts
  );
  assert.equal(res.ok, true, `Expected set_cross_family to succeed: ${res.error}`);

  const rows = readBoardRows(runtimeDir);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].seq, 20);
  assert.match(rows[0].text, /\[POLICY\]/);
  assert.equal(rows[0].agent, 'operator-ui');
  assert.deepEqual(readSeqState(runtimeDir), { board: 20, transitions: 95 });

  assert.ok(fs.existsSync(argvLogPath), 'Expected python3 shim to record coord_cli.py invocation');
  const calls = fs
    .readFileSync(argvLogPath, 'utf-8')
    .split('\n')
    .filter((ln) => ln.trim())
    .map((ln) => JSON.parse(ln));
  const cliPostCall = calls.find(
    (argv) =>
      argv.some((a) => String(a).endsWith('coord_cli.py')) &&
      argv.includes('board') &&
      argv.includes('--post')
  );
  assert.ok(cliPostCall, `Expected coord_cli.py board --post invocation, saw: ${JSON.stringify(calls)}`);
  const authorIdx = cliPostCall.indexOf('--author');
  assert.equal(cliPostCall[authorIdx + 1], 'operator-ui');
  const msgIdx = cliPostCall.indexOf('--message');
  assert.match(cliPostCall[msgIdx + 1] || '', /\[POLICY\]/);
});

test('AC3/AC4: appendLocalBoardFallbackSync advances monotonically above seq_state.json, board.jsonl, and archived board rows while ignoring transition rows', async (t) => {
  const appendLocalBoardFallbackSync = requireFallbackExport();
  const { runtimeDir, repoDir } = initLocalBoardRepo(t, 'seq-watermark');

  // Case A: seq_state.json.board (27) > archived board (15), with higher transition row (99) ignored.
  fs.writeFileSync(path.join(runtimeDir, 'board.jsonl'), '');
  fs.writeFileSync(
    path.join(runtimeDir, 'archive.jsonl'),
    [
      JSON.stringify({ seq: 15, agent: 'coordinator', text: '[#1] compacted', archive_kind: 'board' }),
      JSON.stringify({ seq: 99, issue: 1, event: 'MERGED', archive_kind: 'transition' }),
    ].join('\n') + '\n'
  );
  fs.writeFileSync(path.join(runtimeDir, 'seq_state.json'), JSON.stringify({ board: 27, transitions: 41 }));

  assert.equal(
    appendLocalBoardFallbackSync(repoDir, { issue: 90, text: '[#90] @coordinator case A', kind: 'directive' }),
    true
  );
  let rows = readBoardRows(runtimeDir);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].seq, 28);
  assert.deepEqual(readSeqState(runtimeDir), { board: 28, transitions: 41 });
  assertNoLeftoverSeqTempFiles(runtimeDir);

  // Case B: stale seq_state.json (5) < archived board (31) and legacy board row (34); higher transition rows (200, 250) ignored.
  fs.writeFileSync(path.join(runtimeDir, 'board.jsonl'), '');
  fs.writeFileSync(
    path.join(runtimeDir, 'archive.jsonl'),
    [
      '{not-valid-json',
      JSON.stringify({ seq: 31, agent: 'coordinator', text: '[#2] typed board', archive_kind: 'board' }),
      JSON.stringify({ seq: 34, agent: 'coordinator', text: '[#3] legacy board' }),
      JSON.stringify({ seq: 200, issue: 2, event: 'MERGED', archive_kind: 'transition' }),
      JSON.stringify({ seq: 250, issue: 3, event: 'REVIEW_CLEAN', text: 'legacy transition' }),
      JSON.stringify({ seq: true, agent: 'coordinator', text: '[#4] bool seq ignored', archive_kind: 'board' }),
    ].join('\n') + '\n'
  );
  fs.writeFileSync(path.join(runtimeDir, 'seq_state.json'), JSON.stringify({ board: 5, transitions: 12 }));

  assert.equal(
    appendLocalBoardFallbackSync(repoDir, { issue: 90, text: '[#90] @coordinator case B', kind: 'directive' }),
    true
  );
  rows = readBoardRows(runtimeDir);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].seq, 35);
  assert.deepEqual(readSeqState(runtimeDir), { board: 35, transitions: 12 });
  assertNoLeftoverSeqTempFiles(runtimeDir);

  // Case C: active board.jsonl holds highest seq (60) > archived board (45) and seq_state.board (40).
  fs.writeFileSync(
    path.join(runtimeDir, 'board.jsonl'),
    `${JSON.stringify({ seq: 60, agent: 'coordinator', text: '[#4] active board row' })}\n`
  );
  fs.writeFileSync(
    path.join(runtimeDir, 'archive.jsonl'),
    `${JSON.stringify({ seq: 45, agent: 'coordinator', text: '[#3] archived board row', archive_kind: 'board' })}\n`
  );
  fs.writeFileSync(path.join(runtimeDir, 'seq_state.json'), JSON.stringify({ board: 40, transitions: 19 }));

  assert.equal(
    appendLocalBoardFallbackSync(repoDir, { issue: 90, text: '[#90] @coordinator case C', kind: 'directive' }),
    true
  );
  rows = readBoardRows(runtimeDir);
  assert.deepEqual(
    rows.map((r) => r.seq),
    [60, 61]
  );
  assert.deepEqual(readSeqState(runtimeDir), { board: 61, transitions: 19 });
  assertNoLeftoverSeqTempFiles(runtimeDir);
});

test('AC2/AC3/AC4: directive via appendLocalBoardDirective falls back when coord_cli.py fails and writes above archived max', async (t) => {
  const { tmp, repoDir, runtimeDir } = initLocalBoardRepo(t, 'cli-fail-fallback');
  fs.writeFileSync(path.join(runtimeDir, 'board.jsonl'), '');
  fs.writeFileSync(
    path.join(runtimeDir, 'archive.jsonl'),
    [
      JSON.stringify({ seq: 41, agent: 'coordinator', text: '[#8] archived board', archive_kind: 'board' }),
      JSON.stringify({ seq: 150, issue: 8, event: 'MERGED', archive_kind: 'transition' }),
    ].join('\n') + '\n'
  );
  fs.writeFileSync(path.join(runtimeDir, 'seq_state.json'), JSON.stringify({ board: 39, transitions: 77 }));

  // Python shim that fails coord_cli.py invocations while passing all other python3 calls through.
  const realPython = execFileSync('which', ['python3'], { encoding: 'utf-8' }).trim();
  const shimDir = path.join(tmp, 'shim-bin');
  fs.mkdirSync(shimDir, { recursive: true });
  const pyShim = path.join(shimDir, 'python3');
  fs.writeFileSync(
    pyShim,
    `#!/bin/sh\nfor arg in "$@"; do\n  case "$arg" in\n    *coord_cli.py) exit 1 ;;\n  esac\ndone\nexec "${realPython}" "$@"\n`,
    { mode: 0o755 }
  );

  const script = [
    `import assert from 'node:assert/strict';`,
    `import { executeOperatorAction } from ${JSON.stringify(pathToFileURL(ACTIONS_MJS).href)};`,
    `const res = await executeOperatorAction(`,
    `  { action: 'directive', text: 'Fallback directive test' },`,
    `  { snap: { swarm: { id: 'local-board', mode: 'local-board', isLocalBoard: true }, repo: { repoRoot: ${JSON.stringify(repoDir)} }, tickets: [], workers: [], daemons: [] } }`,
    `);`,
    `assert.equal(res.ok, true);`,
  ].join('\n');

  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf-8',
    timeout: 15_000,
    env: {
      ...process.env,
      PATH: `${shimDir}${path.delimiter}${process.env.PATH || ''}`,
    },
  });
  assert.equal(child.status, 0, child.stderr || child.stdout);

  const rows = readBoardRows(runtimeDir);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].seq, 42);
  assert.match(rows[0].text, /Fallback directive test/);
  assert.deepEqual(readSeqState(runtimeDir), { board: 42, transitions: 77 });
});

test('AC2: appendLocalBoardFallbackSync honors concurrent Python fcntl.flock, serializes concurrent writers, and times out without hanging', async (t) => {
  const appendLocalBoardFallbackSync = requireFallbackExport();
  const { repoDir, runtimeDir } = initLocalBoardRepo(t, 'python-flock');
  fs.writeFileSync(path.join(runtimeDir, 'board.jsonl'), '');
  fs.writeFileSync(path.join(runtimeDir, 'seq_state.json'), JSON.stringify({ board: 49, transitions: 7 }));

  // 1. Hold runtime.lock in Python for 400ms, write seq 50 before unlocking, then verify Node writes seq 51.
  const lockerPy = [
    'import fcntl, json, pathlib, sys, time',
    'rt = pathlib.Path(sys.argv[1])',
    'lock_fh = (rt / "runtime.lock").open("a+", encoding="utf-8")',
    'fcntl.flock(lock_fh.fileno(), fcntl.LOCK_EX)',
    'print("LOCKED", flush=True)',
    'time.sleep(0.4)',
    'row = {"seq": 50, "time": "2026-11-10 00:00:01 UTC", "agent": "coordinator", "kind": "post", "channel": "main", "issue": None, "mentions": [], "text": "python locked write"}',
    'with (rt / "board.jsonl").open("a", encoding="utf-8") as fh:',
    '    fh.write(json.dumps(row) + "\\n")',
    '    fh.flush()',
    '(rt / "seq_state.json").write_text(json.dumps({"board": 50, "transitions": 7}) + "\\n", encoding="utf-8")',
    'fcntl.flock(lock_fh.fileno(), fcntl.LOCK_UN)',
    'lock_fh.close()',
  ].join('\n');

  const holder = spawn('python3', ['-c', lockerPy, runtimeDir], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => {
    try {
      holder.kill('SIGKILL');
    } catch {
      // already exited
    }
  });
  await new Promise((resolveReady, rejectReady) => {
    let buf = '';
    const timer = setTimeout(() => rejectReady(new Error('Python flock helper did not lock in time')), 5000);
    holder.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf-8');
      if (buf.includes('LOCKED\n')) {
        clearTimeout(timer);
        resolveReady();
      }
    });
    holder.on('exit', (code) => {
      clearTimeout(timer);
      if (!buf.includes('LOCKED\n')) rejectReady(new Error(`Python flock helper exited early (${code})`));
    });
  });

  const ok = appendLocalBoardFallbackSync(repoDir, {
    issue: 90,
    text: '[#90] @coordinator after python flock',
    kind: 'directive',
  });
  assert.equal(ok, true);
  await new Promise((resolveExit) => holder.on('exit', resolveExit));

  let rows = readBoardRows(runtimeDir);
  assert.deepEqual(
    rows.map((r) => r.seq),
    [50, 51]
  );
  assert.deepEqual(readSeqState(runtimeDir), { board: 51, transitions: 7 });

  // 2. Bounded non-hanging timeout when runtime.lock stays locked past COORD_FALLBACK_LOCK_TIMEOUT_MS.
  const longLockerPy = [
    'import fcntl, pathlib, sys, time',
    'rt = pathlib.Path(sys.argv[1])',
    'lock_fh = (rt / "runtime.lock").open("a+", encoding="utf-8")',
    'fcntl.flock(lock_fh.fileno(), fcntl.LOCK_EX)',
    'print("LOCKED", flush=True)',
    'time.sleep(3.0)',
  ].join('\n');
  const longHolder = spawn('python3', ['-c', longLockerPy, runtimeDir], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => {
    try {
      longHolder.kill('SIGKILL');
    } catch {
      // already exited
    }
  });
  await new Promise((resolveReady, rejectReady) => {
    let buf = '';
    const timer = setTimeout(() => rejectReady(new Error('Long flock helper did not lock')), 5000);
    longHolder.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf-8');
      if (buf.includes('LOCKED\n')) {
        clearTimeout(timer);
        resolveReady();
      }
    });
  });

  const prevTimeout = process.env.COORD_FALLBACK_LOCK_TIMEOUT_MS;
  process.env.COORD_FALLBACK_LOCK_TIMEOUT_MS = '250';
  const started = Date.now();
  let timedOutOk;
  try {
    timedOutOk = appendLocalBoardFallbackSync(repoDir, {
      issue: 90,
      text: '[#90] @coordinator should time out cleanly',
      kind: 'directive',
    });
  } finally {
    if (prevTimeout === undefined) delete process.env.COORD_FALLBACK_LOCK_TIMEOUT_MS;
    else process.env.COORD_FALLBACK_LOCK_TIMEOUT_MS = prevTimeout;
    try {
      longHolder.kill('SIGKILL');
    } catch {
      // ignore
    }
  }
  const elapsed = Date.now() - started;
  assert.equal(timedOutOk, false);
  assert.ok(elapsed < 2000, `Expected bounded timeout (<2000ms), took ${elapsed}ms`);
  assert.equal(readBoardRows(runtimeDir).length, 2);
  assert.deepEqual(readSeqState(runtimeDir), { board: 51, transitions: 7 });

  // 3. Concurrent writers with real python3 on PATH serialize cleanly with zero gaps or duplicate seqs.
  const concurrentWorkerScript = [
    `import assert from 'node:assert/strict';`,
    `import { appendLocalBoardFallbackSync } from ${JSON.stringify(pathToFileURL(ACTIONS_MJS).href)};`,
    `const idx = process.argv[1];`,
    `for (let i = 0; i < 4; i += 1) {`,
    `  const ok = appendLocalBoardFallbackSync(${JSON.stringify(repoDir)}, { issue: 90, text: \`[#90] @coordinator py-worker-\${idx}-\${i}\`, kind: 'directive' });`,
    `  assert.equal(ok, true);`,
    `}`,
  ].join('\n');
  const runPyWorker = (idx) =>
    new Promise((resolveRun, rejectRun) => {
      const child = spawn(
        process.execPath,
        ['--input-type=module', '-e', concurrentWorkerScript, String(idx)],
        { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] }
      );
      let stderr = '';
      child.stderr.on('data', (d) => {
        stderr += d.toString('utf-8');
      });
      child.on('exit', (code) => {
        if (code === 0) resolveRun();
        else rejectRun(new Error(`Concurrent Python-flock worker ${idx} failed (${code}): ${stderr}`));
      });
    });

  await Promise.all([runPyWorker(1), runPyWorker(2), runPyWorker(3)]);
  rows = readBoardRows(runtimeDir);
  assert.deepEqual(
    rows.map((r) => r.seq),
    [50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63]
  );
  assert.deepEqual(readSeqState(runtimeDir), { board: 63, transitions: 7 });
  assertNoLeftoverSeqTempFiles(runtimeDir);
});

test('AC3 (#104): when python3 is absent from PATH, actions.mjs fails closed without runtime.lock.excl and reports post undelivered', async (t) => {
  const { tmp, repoDir, runtimeDir } = initLocalBoardRepo(t, 'no-python3-fail-closed');
  fs.writeFileSync(path.join(runtimeDir, 'board.jsonl'), '');
  fs.writeFileSync(
    path.join(runtimeDir, 'archive.jsonl'),
    [
      JSON.stringify({ seq: 22, agent: 'coordinator', text: '[#5] archived board', archive_kind: 'board' }),
      JSON.stringify({ seq: 90, issue: 5, event: 'MERGED', archive_kind: 'transition' }),
    ].join('\n') + '\n'
  );
  const initialSeqState = { board: 20, transitions: 15 };
  fs.writeFileSync(path.join(runtimeDir, 'seq_state.json'), JSON.stringify(initialSeqState));

  // Hold runtime.lock in Python using real python3 before switching to a PATH without python3.
  const holderPy = [
    'import fcntl, pathlib, sys',
    'rt = pathlib.Path(sys.argv[1])',
    'with (rt / "runtime.lock").open("a+", encoding="utf-8") as fh:',
    '    fcntl.flock(fh.fileno(), fcntl.LOCK_EX)',
    '    print("LOCKED", flush=True)',
    '    sys.stdin.read()',
  ].join('\n');
  const holder = spawn('python3', ['-c', holderPy, runtimeDir], { stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => {
    try {
      holder.kill('SIGKILL');
    } catch {
      // ignore
    }
  });
  await new Promise((resolveReady, rejectReady) => {
    let buf = '';
    const timer = setTimeout(() => rejectReady(new Error('Python flock helper did not lock in time')), 5000);
    holder.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf-8');
      if (buf.includes('LOCKED\n')) {
        clearTimeout(timer);
        resolveReady();
      }
    });
    holder.on('exit', (code) => {
      clearTimeout(timer);
      if (!buf.includes('LOCKED\n')) rejectReady(new Error(`Holder exited early (${code})`));
    });
  });

  // Build an isolated PATH with no python3 binary.
  const noPyBin = path.join(tmp, 'no-py-bin');
  fs.mkdirSync(noPyBin, { recursive: true });
  fs.symlinkSync(process.execPath, path.join(noPyBin, path.basename(process.execPath)));
  const isolatedEnv = {
    ...process.env,
    PATH: noPyBin,
  };

  try {
    // 1. appendLocalBoardFallbackSync & appendLocalBoardDirective fail closed without writing or creating runtime.lock.excl.
    const directScript = [
      `import assert from 'node:assert/strict';`,
      `import { appendLocalBoardDirective, appendLocalBoardFallbackSync } from ${JSON.stringify(pathToFileURL(ACTIONS_MJS).href)};`,
      `assert.equal(appendLocalBoardFallbackSync(${JSON.stringify(repoDir)}, { issue: 90, text: '[#90] @coordinator blocked', kind: 'directive' }), false);`,
      `assert.equal(await appendLocalBoardDirective(${JSON.stringify(repoDir)}, { issue: 90, text: 'blocked directive', kind: 'directive' }), false);`,
    ].join('\n');
    const directRes = spawnSync(process.execPath, ['--input-type=module', '-e', directScript], {
      encoding: 'utf-8',
      timeout: 15_000,
      env: isolatedEnv,
    });
    assert.equal(directRes.status, 0, directRes.stderr || directRes.stdout);

    // 2. executeOperatorAction directive & nudge_worker report the pending post as undelivered (ok: false).
    const actionScript = [
      `import assert from 'node:assert/strict';`,
      `import { executeOperatorAction } from ${JSON.stringify(pathToFileURL(ACTIONS_MJS).href)};`,
      `const snap = {`,
      `  swarm: { id: 'local-board', mode: 'local-board', isLocalBoard: true },`,
      `  repo: { repoRoot: ${JSON.stringify(repoDir)} },`,
      `  tickets: [{ issue: 90, activeWorker: { name: 'dev-90' } }],`,
      `  workers: [],`,
      `  daemons: [],`,
      `};`,
      `const dirRes = await executeOperatorAction({ action: 'directive', text: 'Must fail closed' }, { snap });`,
      `assert.equal(dirRes.ok, false);`,
      `assert.match(dirRes.error || dirRes.message || '', /could not be written|undelivered|failed/i);`,
      `const nudgeRes = await executeOperatorAction({ action: 'nudge_worker', issue: 90, worker: 'dev-90', postToBoard: true }, { snap });`,
      `assert.equal(nudgeRes.ok, false);`,
      `assert.match(nudgeRes.error || nudgeRes.message || '', /failed to post|could not/i);`,
    ].join('\n');
    const actionRes = spawnSync(process.execPath, ['--input-type=module', '-e', actionScript], {
      encoding: 'utf-8',
      timeout: 15_000,
      env: isolatedEnv,
    });
    assert.equal(actionRes.status, 0, actionRes.stderr || actionRes.stdout);

    assert.equal(fs.existsSync(path.join(runtimeDir, 'runtime.lock.excl')), false);
    assert.deepEqual(readBoardRows(runtimeDir), []);
    assert.deepEqual(readSeqState(runtimeDir), initialSeqState);

    // 3. Source check: sidecars/board/lib/ has zero references to runtime.lock.excl or acquireNodeFallbackLockSync.
    const libDir = path.join(REPO_ROOT, 'sidecars', 'board', 'lib');
    for (const fname of fs.readdirSync(libDir).filter((f) => f.endsWith('.mjs'))) {
      const src = fs.readFileSync(path.join(libDir, fname), 'utf-8');
      assert.equal(src.includes('runtime.lock.excl'), false, `${fname} must not reference runtime.lock.excl`);
      assert.equal(
        src.includes('acquireNodeFallbackLockSync'),
        false,
        `${fname} must not retain acquireNodeFallbackLockSync`
      );
    }
  } finally {
    holder.stdin.end();
    await new Promise((resolveExit) => holder.on('exit', resolveExit));
  }
});

test('B3 (#104): appendLocalBoardFallbackSync finishes a pending compaction_journal.json before appending and fails closed if journal is corrupt', (t) => {
  const appendLocalBoardFallbackSync = requireFallbackExport();
  const { repoDir, runtimeDir } = initLocalBoardRepo(t, 'pending-journal');

  // Seed active logs for expired issue 7 and active issue 8, plus a pending compaction_journal.json for issue 7.
  fs.writeFileSync(
    path.join(runtimeDir, 'transitions.jsonl'),
    [
      JSON.stringify({ seq: 1, ts: '2026-11-01T10:00:00Z', issue: 7, event: 'PLAN_APPROVED' }),
      JSON.stringify({ seq: 2, ts: '2026-11-01T10:05:00Z', issue: 7, event: 'MERGED', pr: 70 }),
      JSON.stringify({ seq: 3, ts: '2026-11-02T16:00:00Z', issue: 8, event: 'PLAN_APPROVED' }),
    ].join('\n') + '\n'
  );
  fs.writeFileSync(
    path.join(runtimeDir, 'board.jsonl'),
    [
      JSON.stringify({ seq: 1, issue: 7, text: '[#7] pre-merge' }),
      JSON.stringify({ seq: 2, issue: 8, text: '[#8] active' }),
    ].join('\n') + '\n'
  );
  const journal = {
    version: 1,
    expired_issues: [7],
    archived_rows: [
      { archive_kind: 'transition', archived_at: '2026-11-03T12:00:00Z', seq: 1, ts: '2026-11-01T10:00:00Z', issue: 7, event: 'PLAN_APPROVED' },
      { archive_kind: 'transition', archived_at: '2026-11-03T12:00:00Z', seq: 2, ts: '2026-11-01T10:05:00Z', issue: 7, event: 'MERGED', pr: 70 },
      { archive_kind: 'board', archived_at: '2026-11-03T12:00:00Z', seq: 1, issue: 7, text: '[#7] pre-merge' },
    ],
    target_seq: { board: 2, transitions: 3 },
    tombstones: {},
  };
  fs.writeFileSync(path.join(runtimeDir, 'compaction_journal.json'), JSON.stringify(journal) + '\n');

  // Node fallback post mentioning issue 7 finishes the journal FIRST, then appends seq 3 so it is NOT lost.
  const ok = appendLocalBoardFallbackSync(repoDir, {
    issue: 7,
    text: '[#7] @coordinator post-merge note on #7',
    kind: 'directive',
  });
  assert.equal(ok, true);
  assert.equal(fs.existsSync(path.join(runtimeDir, 'compaction_journal.json')), false);

  const boardRows = readBoardRows(runtimeDir);
  assert.deepEqual(
    boardRows.map((r) => [r.seq, r.issue]),
    [
      [2, 8],
      [3, 7],
    ]
  );
  const trRows = fs
    .readFileSync(path.join(runtimeDir, 'transitions.jsonl'), 'utf-8')
    .trim()
    .split('\n')
    .map((ln) => JSON.parse(ln));
  assert.deepEqual(
    trRows.map((r) => [r.seq, r.issue]),
    [[3, 8]]
  );
  assert.deepEqual(readSeqState(runtimeDir), { board: 3, transitions: 3 });

  // Subsequent Python board --post preserves the Node post (does not delete it).
  const cliPath = path.join(REPO_ROOT, 'skills', 'coordinator', 'scripts', 'coord_cli.py');
  const pyPost = spawnSync(
    'python3',
    [
      cliPath,
      '--repo-dir',
      repoDir,
      'board',
      '--post',
      '--author',
      'py',
      '--issue',
      '8',
      '--message',
      'next python post',
      '--json',
    ],
    { encoding: 'utf-8', timeout: 10_000 }
  );
  assert.equal(pyPost.status, 0, pyPost.stderr);
  assert.equal(JSON.parse(pyPost.stdout).seq, 4);
  assert.deepEqual(
    readBoardRows(runtimeDir).map((r) => [r.seq, r.issue]),
    [
      [2, 8],
      [3, 7],
      [4, 8],
    ]
  );

  // Corrupt compaction_journal.json causes fail-closed refusal (returns false, leaves board untouched).
  fs.writeFileSync(path.join(runtimeDir, 'compaction_journal.json'), '{not-valid-json');
  const corruptOk = appendLocalBoardFallbackSync(repoDir, {
    issue: 8,
    text: '[#8] @coordinator blocked by corrupt journal',
    kind: 'directive',
  });
  assert.equal(corruptOk, false);
  assert.equal(readBoardRows(runtimeDir).length, 3);
});
