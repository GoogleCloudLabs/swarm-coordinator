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

// Behavioral tests for #104 AC4: project_audit_remove.mjs acquires and holds
// POSIX fcntl.flock on runtime.lock across the final verify+rename loop,
// refuses cleanly when held, and fails closed when python3 is unavailable.

import './_isolate.mjs';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const REMOVE_MJS = path.join(REPO_ROOT, 'sidecars', 'board', 'lib', 'project_audit_remove.mjs');
const AUDIT_MJS = path.join(REPO_ROOT, 'sidecars', 'board', 'lib', 'project_audit.mjs');

const { removeProjectData } = await import(pathToFileURL(REMOVE_MJS).href);
const { auditProjectData } = await import(pathToFileURL(AUDIT_MJS).href);

const SWARM_GONE = 'dddddddd-4444-4444-8444-444444444444';

function makeAuditFixture(t, tag) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `coord-104-lock-${tag}-`)));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repoDir = path.join(tmp, 'repo');
  const rt = path.join(repoDir, '.agents', 'coordinator', 'runtime');
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, '.git', 'config'),
    '[remote "origin"]\n\turl = https://github.com/acme-org/billing-web.git\n'
  );
  fs.mkdirSync(rt, { recursive: true });
  fs.writeFileSync(path.join(repoDir, '.agents', 'coordinator', 'coordinator.json'), '{}\n');
  fs.writeFileSync(
    path.join(rt, 'transitions.jsonl'),
    `${JSON.stringify({ seq: 1, ts: '2026-11-01T10:00:00Z', issue: 11, event: 'PLAN_APPROVED' })}\n`
  );
  const ledgerPath = path.join(rt, 'board_ledger.jsonl');
  const opPath = path.join(rt, 'operator_state.json');
  const ledgerBytes = Buffer.from(
    [
      JSON.stringify({ ledgerFormat: 2, rows: 2, legacyImportedSlugs: [] }),
      JSON.stringify({ key: 'acme-org/billing-web#11', repoSlug: 'acme-org/billing-web', issue: 11 }),
      JSON.stringify({ key: 'acme-org/orders-api#101', repoSlug: 'acme-org/orders-api', issue: 101 }),
    ].join('\n') + '\n'
  );
  const opBytes = Buffer.from(
    JSON.stringify({ dismissedEscalations: { [`${SWARM_GONE}:board:9`]: true } }, null, 2) + '\n'
  );
  fs.writeFileSync(ledgerPath, ledgerBytes);
  fs.writeFileSync(opPath, opBytes);
  return { tmp, repoDir: fs.realpathSync(repoDir), rt: fs.realpathSync(rt), ledgerPath, opPath, ledgerBytes, opBytes };
}

const cleanProcesses = () => ({
  ok: true,
  processes: [
    {
      pid: process.pid,
      uid: typeof process.getuid === 'function' ? process.getuid() : 0,
      args: ['node', '--test'],
      cmdline: 'node --test',
      cwd: process.cwd(),
      env: { HOME: process.env.HOME, ANTIGRAVITY_EXECUTABLE_DATA_DIR: process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR },
    },
  ],
});

function probeFlockNonBlocking(lockPath) {
  const probePy = [
    'import errno, fcntl, pathlib, sys',
    'p = pathlib.Path(sys.argv[1])',
    'p.parent.mkdir(parents=True, exist_ok=True)',
    'with p.open("a+", encoding="utf-8") as fh:',
    '    try:',
    '        fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)',
    '    except OSError as exc:',
    '        if exc.errno in (errno.EACCES, errno.EAGAIN, errno.EWOULDBLOCK):',
    '            print("LOCK_HELD")',
    '            sys.exit(0)',
    '        raise',
    '    fcntl.flock(fh.fileno(), fcntl.LOCK_UN)',
    '    print("LOCK_FREE")',
  ].join('\n');
  const res = spawnSync('python3', ['-c', probePy, lockPath], { encoding: 'utf-8', timeout: 5000 });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  return res.stdout.trim();
}

test('AC4: removeProjectData refuses cleanly when runtime.lock is held by another writer', async (t) => {
  const { repoDir, rt, ledgerPath, opPath, ledgerBytes, opBytes } = makeAuditFixture(t, 'held');
  const rep = auditProjectData(repoDir);

  const holderPy = [
    'import fcntl, pathlib, sys',
    'lock_path = pathlib.Path(sys.argv[1]) / "runtime.lock"',
    'lock_path.parent.mkdir(parents=True, exist_ok=True)',
    'with lock_path.open("a+", encoding="utf-8") as fh:',
    '    fcntl.flock(fh.fileno(), fcntl.LOCK_EX)',
    '    print("LOCKED", flush=True)',
    '    sys.stdin.read()',
  ].join('\n');

  const holder = spawn('python3', ['-c', holderPy, rt], { stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => {
    try {
      holder.kill('SIGKILL');
    } catch {
      // ignore
    }
  });

  await new Promise((resolveReady, rejectReady) => {
    let buf = '';
    const timer = setTimeout(() => rejectReady(new Error('Python lock holder timed out')), 5000);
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

  const prevTimeout = process.env.COORD_FALLBACK_LOCK_TIMEOUT_MS;
  process.env.COORD_FALLBACK_LOCK_TIMEOUT_MS = '250';
  let res;
  try {
    res = removeProjectData(repoDir, {
      reportFingerprint: rep.reportFingerprint,
      processProbe: cleanProcesses,
      now: () => new Date('2026-11-28T01:00:00.000Z'),
    });
  } finally {
    if (prevTimeout === undefined) delete process.env.COORD_FALLBACK_LOCK_TIMEOUT_MS;
    else process.env.COORD_FALLBACK_LOCK_TIMEOUT_MS = prevTimeout;
    holder.stdin.end();
    await new Promise((resolveExit) => holder.on('exit', resolveExit));
  }

  assert.equal(res.ok, false);
  assert.equal(res.removed, false);
  assert.ok(res.errors.length > 0);
  assert.match(res.errors[0].message, /runtime\.lock|lock/i);
  assert.equal(fs.readFileSync(ledgerPath).equals(ledgerBytes), true);
  assert.equal(fs.readFileSync(opPath).equals(opBytes), true);
  const strayTmp = fs.readdirSync(rt).filter((n) => n.includes('.tmp.'));
  assert.deepEqual(strayTmp, []);
});

test('AC4: removeProjectData holds OS fcntl.flock on runtime.lock across rename loop and releases it afterwards', (t) => {
  const { repoDir, rt, ledgerPath, opPath } = makeAuditFixture(t, 'hold-during-rename');
  const lockPath = path.join(rt, 'runtime.lock');
  const rep = auditProjectData(repoDir);

  const lockStatesDuringRename = [];
  const res = removeProjectData(repoDir, {
    reportFingerprint: rep.reportFingerprint,
    processProbe: cleanProcesses,
    now: () => new Date('2026-11-28T01:00:00.000Z'),
    ioHooks: {
      beforeRename(targetPath) {
        lockStatesDuringRename.push({
          target: path.basename(targetPath),
          lockState: probeFlockNonBlocking(lockPath),
        });
      },
    },
  });

  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.equal(res.removed, true);
  assert.equal(lockStatesDuringRename.length, 2);
  for (const item of lockStatesDuringRename) {
    assert.equal(
      item.lockState,
      'LOCK_HELD',
      `Expected runtime.lock to be held by OS flock during rename of ${item.target}`
    );
  }
  assert.equal(probeFlockNonBlocking(lockPath), 'LOCK_FREE');
  assert.doesNotMatch(fs.readFileSync(ledgerPath, 'utf-8'), /orders-api#101/);
  assert.deepEqual(JSON.parse(fs.readFileSync(opPath, 'utf-8')).dismissedEscalations, {});

  // Also verify lock is released cleanly if beforeRename throws midway.
  const f2 = makeAuditFixture(t, 'release-on-err');
  const lockPath2 = path.join(f2.rt, 'runtime.lock');
  const rep2 = auditProjectData(f2.repoDir);
  let sawHeldOnErr = false;
  const errRes = removeProjectData(f2.repoDir, {
    reportFingerprint: rep2.reportFingerprint,
    processProbe: cleanProcesses,
    now: () => new Date('2026-11-28T01:00:00.000Z'),
    ioHooks: {
      beforeRename(targetPath) {
        if (targetPath === f2.opPath) {
          sawHeldOnErr = probeFlockNonBlocking(lockPath2) === 'LOCK_HELD';
          throw new Error('simulated rename failure');
        }
      },
    },
  });
  assert.equal(errRes.ok, false);
  assert.equal(sawHeldOnErr, true);
  assert.equal(probeFlockNonBlocking(lockPath2), 'LOCK_FREE');
});

test('AC4: removeProjectData fails closed when python3 is absent from PATH', (t) => {
  const { tmp, repoDir, ledgerPath, opPath, ledgerBytes, opBytes } = makeAuditFixture(t, 'no-python');
  const rep = auditProjectData(repoDir);

  const noPyBin = path.join(tmp, 'no-py-bin');
  fs.mkdirSync(noPyBin, { recursive: true });
  fs.symlinkSync(process.execPath, path.join(noPyBin, path.basename(process.execPath)));

  const script = [
    `import { removeProjectData } from ${JSON.stringify(pathToFileURL(REMOVE_MJS).href)};`,
    `const res = removeProjectData(${JSON.stringify(repoDir)}, {`,
    `  reportFingerprint: ${JSON.stringify(rep.reportFingerprint)},`,
    `  processProbe: () => ({ ok: true, processes: [{ pid: process.pid, uid: 0, args: ['node', '--test'], cmdline: 'node --test', cwd: process.cwd(), env: { HOME: process.env.HOME, ANTIGRAVITY_EXECUTABLE_DATA_DIR: process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR } }] }),`,
    `  now: () => new Date('2026-11-28T01:00:00.000Z'),`,
    `});`,
    `process.stdout.write(JSON.stringify(res));`,
  ].join('\n');

  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf-8',
    timeout: 15_000,
    env: { ...process.env, PATH: noPyBin },
  });
  assert.equal(child.status, 0, child.stderr || child.stdout);
  const res = JSON.parse(child.stdout);
  assert.equal(res.ok, false);
  assert.equal(res.removed, false);
  assert.ok(res.errors.length > 0);
  assert.match(res.errors[0].message, /python3|runtime\.lock|lock/i);
  assert.equal(fs.readFileSync(ledgerPath).equals(ledgerBytes), true);
  assert.equal(fs.readFileSync(opPath).equals(opBytes), true);
});
