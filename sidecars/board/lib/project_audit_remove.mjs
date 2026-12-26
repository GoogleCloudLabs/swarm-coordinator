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

// Safe audited project data removal: backup creation, SHA-256 verification,
// live board/process/swarm checks, and byte-preserving row/key removal.

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ID_RE,
  LEDGER_FILE_NAME,
  OPERATOR_STATE_FILE_NAME,
  findAppDataDirs,
  readJsonLinesSync,
  safeRealpath,
  statOf,
} from './runtime.mjs';
import {
  classifySwarmLiveness,
  listSwarms,
  readLocalRepoMetadataSync,
  resolveMainGitRoot,
  swarmMatchesRepo,
  swarmStatesPathInProject,
} from './discovery.mjs';
import {
  areAuditInputsValid,
  parseWorkerNameIssues,
  parseWorkerNameWorkstream,
  runProjectDataAudit,
} from './project_audit.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
// project_audit_remove.mjs lives under sidecars/board/lib/, one level below sidecars/board/.
const BOARD_DIR_REAL = safeRealpath(resolve(__dirname, '..'));
const BOARD_MAIN_REAL = safeRealpath(join(BOARD_DIR_REAL, 'main.mjs'));

const AUDIT_PY_LOCK_HOLDER = `
import errno, fcntl, os, pathlib, signal, sys, time

status_path = pathlib.Path(sys.argv[1])
timeout_s = max(0.05, float(sys.argv[2]) / 1000.0)
lock_paths = [pathlib.Path(p) for p in sys.argv[3:]]
orig_ppid = os.getppid()

def _stop(_sig, _frame):
    raise SystemExit(0)

signal.signal(signal.SIGTERM, _stop)
signal.signal(signal.SIGINT, _stop)

acquired = []
try:
    for idx, lock_path in enumerate(lock_paths):
        lock_path.parent.mkdir(parents=True, exist_ok=True)
        fh = lock_path.open("a+", encoding="utf-8")
        deadline = time.monotonic() + timeout_s
        locked = False
        try:
            while True:
                try:
                    fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                    locked = True
                    break
                except OSError as exc:
                    if exc.errno in (errno.EACCES, errno.EAGAIN, errno.EWOULDBLOCK):
                        if time.monotonic() >= deadline:
                            tmp_s = status_path.with_suffix(".tmp")
                            tmp_s.write_text(f"BUSY:{idx}\\n", encoding="utf-8")
                            os.replace(tmp_s, status_path)
                            sys.exit(2)
                        time.sleep(0.015)
                    else:
                        raise
        finally:
            if not locked:
                fh.close()
        acquired.append(fh)
    tmp_s = status_path.with_suffix(".tmp")
    tmp_s.write_text("LOCKED\\n", encoding="utf-8")
    os.replace(tmp_s, status_path)
    while os.getppid() == orig_ppid:
        time.sleep(0.1)
finally:
    for fh in reversed(acquired):
        try:
            fcntl.flock(fh.fileno(), fcntl.LOCK_UN)
        finally:
            fh.close()
`;

function sleepSyncMs(ms) {
  if (ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function acquireRuntimeFlockSync(runtimeDir, { lockOpState = false } = {}) {
  const rawTimeout = Number(process.env.COORD_FALLBACK_LOCK_TIMEOUT_MS);
  const lockTimeoutMs =
    Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.min(rawTimeout, 30_000) : 5000;
  const lockPaths = [join(runtimeDir, 'runtime.lock')];
  if (lockOpState) {
    lockPaths.push(join(runtimeDir, `${OPERATOR_STATE_FILE_NAME}.lock`));
  }
  const tempDir = mkdtempSync(join(tmpdir(), 'coord-audit-lock-'));
  const statusPath = join(tempDir, 'status');
  const child = spawn(
    'python3',
    ['-c', AUDIT_PY_LOCK_HOLDER, statusPath, String(lockTimeoutMs), ...lockPaths],
    {
      stdio: ['ignore', 'ignore', 'ignore'],
    }
  );
  let spawnErr = null;
  child.on('error', (err) => {
    spawnErr = err;
  });

  const cleanupTempDir = () => {
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  };

  const stopChildAndWait = () => {
    const pid = child.pid;
    if (pid) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // already exited
      }
      const stopDeadline = Date.now() + 1000;
      while (isProcessAlive(pid) && Date.now() < stopDeadline) {
        sleepSyncMs(2);
      }
      if (isProcessAlive(pid)) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // ignore
        }
        const killDeadline = Date.now() + 500;
        while (isProcessAlive(pid) && Date.now() < killDeadline) {
          sleepSyncMs(2);
        }
      }
    }
    cleanupTempDir();
  };

  if (!child.pid) {
    cleanupTempDir();
    return {
      ok: false,
      file: lockPaths[0],
      error: 'Refusing removal: python3 is unavailable to acquire runtime.lock.',
    };
  }

  const deadline = Date.now() + lockTimeoutMs + 3000;
  while (Date.now() < deadline) {
    if (existsSync(statusPath)) {
      let statusTxt = '';
      try {
        statusTxt = readFileSync(statusPath, 'utf-8').trim();
      } catch {
        statusTxt = '';
      }
      if (statusTxt === 'LOCKED') {
        return {
          ok: true,
          release: stopChildAndWait,
        };
      }
      if (statusTxt.startsWith('BUSY')) {
        const idxStr = statusTxt.includes(':') ? statusTxt.split(':')[1] : '0';
        const lockIdx = Number.isInteger(Number(idxStr)) && Number(idxStr) >= 0 && Number(idxStr) < lockPaths.length
          ? Number(idxStr)
          : 0;
        const busyPath = lockPaths[lockIdx];
        const busyLabel =
          basename(busyPath) === 'runtime.lock' ? 'runtime.lock' : `runtime/${basename(busyPath)}`;
        stopChildAndWait();
        return {
          ok: false,
          file: busyPath,
          error: `Refusing removal: ${busyLabel} is held by another writer.`,
        };
      }
    }
    if (!isProcessAlive(child.pid)) {
      break;
    }
    sleepSyncMs(5);
  }

  stopChildAndWait();
  const reason = spawnErr?.code === 'ENOENT' ? 'python3 is unavailable' : 'timed out or failed';
  return {
    ok: false,
    file: lockPaths[0],
    error: `Refusing removal: ${reason} while acquiring runtime.lock.`,
  };
}

export function isProcessAlive(pid) {
  const n = Number(pid || 0);
  if (!Number.isFinite(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
  } catch (err) {
    if (err && err.code === 'EPERM') return true;
    return false;
  }
  try {
    const statPath = `/proc/${n}/stat`;
    if (existsSync(statPath)) {
      const statTxt = readFileSync(statPath, 'utf-8');
      const rparen = statTxt.lastIndexOf(')');
      if (rparen !== -1 && statTxt.slice(rparen + 1, rparen + 4) === ' Z ') {
        return false;
      }
    }
  } catch {
    // ignore procfs read errors on non-Linux hosts
  }
  return true;
}

function parseEnvironBuffer(buf) {
  const env = {};
  let start = 0;
  for (let i = 0; i <= buf.length; i += 1) {
    if (i === buf.length || buf[i] === 0) {
      if (i > start) {
        const entry = buf.subarray(start, i).toString('utf-8');
        const eq = entry.indexOf('=');
        if (eq > 0) env[entry.slice(0, eq)] = entry.slice(eq + 1);
      }
      start = i + 1;
    }
  }
  return env;
}


function buildNormalizedProcessRecord({
  pid,
  uid = null,
  args = [],
  cmdline = '',
  cwd = '',
  env = null,
  cmdlineError = '',
  cwdError = '',
  envError = '',
}) {
  const normArgs =
    Array.isArray(args) && args.length > 0
      ? args.map((t) => String(t))
      : String(cmdline || '').trim().split(/\s+/).filter(Boolean);
  const normCmd = String(cmdline || '').trim() || normArgs.join(' ').trim();
  return {
    pid,
    uid,
    args: normArgs,
    cmdline: normCmd,
    cwd: String(cwd || ''),
    env: env && typeof env === 'object' ? env : null,
    ...(cmdlineError ? { cmdlineError: String(cmdlineError) } : {}),
    ...(cwdError ? { cwdError: String(cwdError) } : {}),
    ...(envError ? { envError: String(envError) } : {}),
  };
}

function finalizeProcessTableResult(processes, sourceLabel) {
  if (!Array.isArray(processes) || processes.length === 0) {
    return {
      ok: false,
      processes: [],
      error: `Running process list from ${sourceLabel} was empty; cannot verify whether a board sidecar is running. Refusing removal.`,
    };
  }
  if (!processes.some((p) => p && p.pid === process.pid)) {
    return {
      ok: false,
      processes: [],
      error: `Could not verify running processes from ${sourceLabel} (current process is missing); refusing removal.`,
    };
  }
  return { ok: true, processes, error: '' };
}

function probeProcessCwdWithLsof(pid, runExec) {
  let res;
  try {
    res = runExec('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], {
      encoding: 'utf-8',
      timeout: 5000,
    });
  } catch (err) {
    return { cwd: '', cwdError: String(err?.code || err?.message || err) };
  }
  if (!res || res.error || res.status !== 0) {
    const errMsg =
      res?.error?.code ||
      res?.error?.message ||
      String(res?.stderr || '').trim() ||
      `lsof failed (${res?.status ?? 'unknown'})`;
    return { cwd: '', cwdError: String(errMsg) };
  }
  for (const rawLine of String(res.stdout || '').split(/\r?\n/)) {
    if (rawLine.startsWith('n') && rawLine.length > 1) {
      const candidate = rawLine.slice(1);
      if (!isAbsolute(candidate)) {
        return { cwd: '', cwdError: `lsof returned invalid cwd: ${candidate}` };
      }
      try {
        const real = realpathSync(candidate);
        if (!statSync(real).isDirectory()) {
          return { cwd: '', cwdError: `lsof cwd is not a directory: ${candidate}` };
        }
        return { cwd: real, cwdError: '' };
      } catch (err) {
        return {
          cwd: '',
          cwdError: `lsof cwd unreadable (${err?.code || err?.message || err}): ${candidate}`,
        };
      }
    }
  }
  return { cwd: '', cwdError: 'lsof returned no cwd' };
}

export function detectRunningBoardProcesses({ procRoot = '/proc', processProbe = null, execProbe = null } = {}) {
  if (typeof processProbe === 'function') {
    try {
      const res = processProbe();
      if (!res || res.ok === false || !Array.isArray(res.processes)) {
        return {
          ok: false,
          processes: [],
          error: res?.error || 'Could not inspect running processes.',
        };
      }
      if (res.processes.length === 0) {
        return {
          ok: false,
          processes: [],
          error:
            'Running process list was empty; cannot verify whether a board sidecar is running. Refusing removal.',
        };
      }
      return {
        ok: true,
        processes: res.processes.map((p) => (p && typeof p === 'object' ? buildNormalizedProcessRecord(p) : p)),
        error: '',
      };
    } catch (err) {
      return {
        ok: false,
        processes: [],
        error: `Could not inspect running processes (${err?.message || err}).`,
      };
    }
  }

  const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
  if (existsSync(procRoot)) {
    let entries;
    try {
      entries = readdirSync(procRoot);
    } catch (err) {
      return {
        ok: false,
        processes: [],
        error: `Could not read process list (${err?.code || err?.message || err}): ${procRoot}`,
      };
    }
    const processes = [];
    for (const name of entries) {
      if (!/^\d+$/.test(name)) continue;
      const pid = Number(name);
      const pidDir = join(procRoot, name);
      let st;
      try {
        st = statSync(pidDir);
      } catch (err) {
        if (err?.code === 'ENOENT' || err?.code === 'ESRCH') continue;
        return {
          ok: false,
          processes: [],
          error: `Could not inspect process ${name} (${err?.code || err?.message || err}).`,
        };
      }
      if (myUid !== null && st.uid !== myUid) continue;
      let args = [];
      let cmdline = '';
      let cmdlineError = '';
      try {
        const rawCmd = readFileSync(join(pidDir, 'cmdline'));
        args = rawCmd
          .toString('utf-8')
          .split('\0')
          .filter((s) => s.length > 0);
        cmdline = args.join(' ').trim();
      } catch (err) {
        if (err?.code === 'ENOENT' || err?.code === 'ESRCH') continue;
        cmdlineError = err?.code || err?.message || 'unreadable';
      }
      const isSelf = pid === process.pid;
      let cwd = '';
      let cwdError = '';
      try {
        cwd = readlinkSync(join(pidDir, 'cwd'));
      } catch (err) {
        if (err?.code === 'ENOENT' || err?.code === 'ESRCH') {
          if (!isSelf) continue;
        } else {
          cwdError = err?.code || err?.message || 'unreadable';
        }
      }
      const cwdNorm = cwd.replace(/\\/g, '/');
      const cwdIsBoard =
        Boolean(cwd) &&
        (/[\\/]sidecars[\\/]board$/i.test(cwdNorm) || safeRealpath(cwd) === BOARD_DIR_REAL);
      const maybeBoard =
        isSelf || cmdline.includes('main.mjs') || /sidecars[\\/]board/.test(cmdline) || cwdIsBoard;
      let env = null;
      let envError = '';
      if (maybeBoard) {
        try {
          env = parseEnvironBuffer(readFileSync(join(pidDir, 'environ')));
        } catch (err) {
          if (err?.code === 'ENOENT' || err?.code === 'ESRCH') {
            if (!isSelf) continue;
          } else {
            envError = err?.code || err?.message || 'unreadable';
          }
        }
      }
      processes.push(
        buildNormalizedProcessRecord({
          pid,
          uid: st.uid,
          args,
          cmdline,
          cwd,
          env,
          cmdlineError,
          cwdError,
          envError,
        })
      );
    }
    return finalizeProcessTableResult(processes, procRoot);
  }

  const runExec = typeof execProbe === 'function' ? execProbe : spawnSync;
  let psRes;
  try {
    psRes = runExec('ps', ['-eo', 'pid=,uid=,args='], {
      encoding: 'utf-8',
      timeout: 5000,
    });
  } catch (err) {
    return {
      ok: false,
      processes: [],
      error: `Could not inspect running processes (${err?.message || err}).`,
    };
  }
  if (!psRes || psRes.error || psRes.status !== 0) {
    return {
      ok: false,
      processes: [],
      error: `Could not inspect running processes (${psRes?.error?.message || psRes?.stderr || 'ps failed'}).`,
    };
  }
  const processes = [];
  for (const line of String(psRes.stdout || '').split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    const uid = Number(m[2]);
    if (myUid !== null && uid !== myUid) continue;
    const cmdline = m[3].trim();
    const isSelf = pid === process.pid;
    const maybeBoard =
      !isSelf && (cmdline.includes('main.mjs') || /sidecars[\\/]board/.test(cmdline));
    let cwd = isSelf ? safeRealpath(process.cwd()) : '';
    let cwdError = '';
    if (maybeBoard) {
      const lsofRes = probeProcessCwdWithLsof(pid, runExec);
      cwd = lsofRes.cwd;
      cwdError = lsofRes.cwdError;
    }
    processes.push(
      buildNormalizedProcessRecord({
        pid,
        uid,
        cmdline,
        cwd,
        env: isSelf ? { ...process.env } : null,
        cwdError,
      })
    );
  }
  return finalizeProcessTableResult(processes, 'ps');
}

function classifyBoardProcessForRepo(proc, realRoot, curHome, curDataDir) {
  if (!proc || typeof proc !== 'object') return { relevant: false };
  if (proc.pid === process.pid) return { relevant: false };
  const pidLabel = proc.pid != null ? proc.pid : 'unknown';
  if (proc.cmdlineError) {
    return {
      relevant: true,
      error: `Cannot inspect process ${pidLabel} command line (${proc.cmdlineError}); refusing removal.`,
    };
  }
  const tokens =
    Array.isArray(proc.args) && proc.args.length > 0
      ? proc.args.map((t) => String(t))
      : String(proc.cmdline || '').trim().split(/\s+/).filter(Boolean);
  const cmd = String(proc.cmdline || '').trim() || tokens.join(' ').trim();
  const cwd = String(proc.cwd || '');
  const cwdNorm = cwd.replace(/\\/g, '/');
  const cwdInBoardDir =
    Boolean(cwd) &&
    (/(?:^|\/)sidecars\/board(?:\/|$)/i.test(cwdNorm) || safeRealpath(cwd) === BOARD_DIR_REAL);
  if (!cmd && !cwdInBoardDir) {
    if (proc.cwdError) {
      return {
        relevant: true,
        error: `Cannot inspect process ${pidLabel} working folder (${proc.cwdError}); refusing removal.`,
      };
    }
    return { relevant: false };
  }

  // Only plain one-shot invocations or test runners (matched by exact options/filenames, never path substrings) are skipped.
  if (
    tokens.includes('--audit-project-data') ||
    tokens.includes('--scorecard') ||
    tokens.includes('--selftest')
  ) {
    return { relevant: false };
  }
  const firstBase = basename(tokens[0] || '').toLowerCase();
  const isNodeTest = tokens.includes('--test');
  const isPytestBinary =
    firstBase === 'pytest' || firstBase === 'py.test' || firstBase.startsWith('pytest-');
  const isPyTestModule = tokens.some(
    (t, i) => i > 0 && tokens[i - 1] === '-m' && (t === 'unittest' || t === 'pytest')
  );
  const isTestScriptArg = tokens.some((t, i) => {
    if (i === 0) return false;
    const b = basename(t);
    return /\.test\.m?js$/i.test(b) || /^test_[^/\\]+\.py$/i.test(b);
  });
  if (isNodeTest || isPytestBinary || isPyTestModule || isTestScriptArg) {
    return { relevant: false };
  }

  let hasUnresolvedRelativeMain = false;
  let hasMainMjsToken = false;
  let looksLikeBoardEntry = cwdInBoardDir;
  for (const rawTok of tokens) {
    const tok = String(rawTok || '').trim();
    if (!tok) continue;
    const norm = tok.replace(/\\/g, '/');
    if (basename(norm) !== 'main.mjs') continue;
    hasMainMjsToken = true;
    if (/(?:^|\/)sidecars\/board\/main\.mjs$/i.test(norm)) {
      looksLikeBoardEntry = true;
      continue;
    }
    if (isAbsolute(tok)) {
      if (safeRealpath(tok) === BOARD_MAIN_REAL) looksLikeBoardEntry = true;
      continue;
    }
    if (!cwd || proc.cwdError) {
      hasUnresolvedRelativeMain = true;
      continue;
    }
    const resolvedTok = safeRealpath(resolve(cwd, tok));
    if (
      resolvedTok === BOARD_MAIN_REAL ||
      /(?:^|\/)sidecars\/board\/main\.mjs$/i.test(resolvedTok.replace(/\\/g, '/'))
    ) {
      looksLikeBoardEntry = true;
    }
  }

  if (hasUnresolvedRelativeMain) {
    return {
      relevant: true,
      error: `A process (${pidLabel}) runs relative main.mjs without a readable working folder${proc.cwdError ? ` (${proc.cwdError})` : ''}; cannot verify whether it is a board sidecar. Use "Review & clean up…" on the board notice, or close the board (or close the host app / turn off the plugin if it restarts automatically) and run again.`,
    };
  }
  if (!looksLikeBoardEntry) {
    if (hasMainMjsToken && proc.cwdError) {
      return {
        relevant: true,
        error: `Board sidecar candidate process (${pidLabel}) working folder could not be read (${proc.cwdError}); refusing removal.`,
      };
    }
    return { relevant: false };
  }

  if (!cwd || proc.cwdError) {
    return {
      relevant: true,
      error: `Board sidecar process ${pidLabel} working folder could not be read${proc.cwdError ? ` (${proc.cwdError})` : ''}; use "Review & clean up…" on the board notice, or close the board (or close the host app / turn off the plugin if it restarts automatically) and run again.`,
    };
  }
  if (proc.envError || !proc.env || typeof proc.env !== 'object') {
    return {
      relevant: true,
      error: `Board sidecar process ${pidLabel} environment could not be read (${proc.envError || 'unknown'}); use "Review & clean up…" on the board notice, or close the board (or close the host app / turn off the plugin if it restarts automatically) and run again.`,
    };
  }

  const rawCwdRoot = resolveMainGitRoot(cwd) || safeRealpath(cwd);
  const cwdRoot = rawCwdRoot ? safeRealpath(rawCwdRoot) : '';
  const targetEnv = String(proc.env.COORDINATOR_TARGET_REPO || '').trim();
  const rawTargetRoot = targetEnv ? resolveMainGitRoot(targetEnv) || safeRealpath(targetEnv) : '';
  const targetRoot = rawTargetRoot ? safeRealpath(rawTargetRoot) : '';
  if ((cwdRoot && cwdRoot === realRoot) || (targetRoot && targetRoot === realRoot) || cmd.includes(realRoot)) {
    return {
      relevant: true,
      error: `A board sidecar process (${pidLabel}) is running on this project; use "Review & clean up…" on the board notice, or close the board (or close the host app / turn off the plugin if it restarts automatically) and run again.`,
    };
  }

  const procHome = proc.env.HOME ? safeRealpath(resolve(String(proc.env.HOME))) : '';
  const procData = proc.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR
    ? safeRealpath(resolve(String(proc.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR)))
    : '';
  if (!procHome && !procData) {
    return {
      relevant: true,
      error: `Board sidecar process ${pidLabel} data folder could not be read from its environment; use "Review & clean up…" on the board notice, or close the board (or close the host app / turn off the plugin if it restarts automatically) and run again.`,
    };
  }
  if (curDataDir && procData && curDataDir !== procData) return { relevant: false };
  if (!curDataDir && !procData && curHome && procHome && curHome !== procHome) {
    return { relevant: false };
  }
  if (curDataDir && !procData && curHome && procHome && curHome !== procHome) {
    return { relevant: false };
  }
  if (!curDataDir && procData && curHome && procHome && curHome !== procHome) {
    return { relevant: false };
  }

  return {
    relevant: true,
    error: `A board sidecar process (${pidLabel}) is running for this data folder; use "Review & clean up…" on the board notice, or close the board (or close the host app / turn off the plugin if it restarts automatically) and run again.`,
  };
}

export function checkProjectRuntimeLiveness(
  realRoot,
  gitSlug,
  {
    swarms = null,
    nowMs = Date.now(),
    allowNonOverlappingLiveSwarm = false,
    auditReport = null,
    removeLanes = [],
  } = {}
) {
  const rtDir = join(realRoot, '.agents', 'coordinator', 'runtime');
  const localMembersPath = join(rtDir, 'members.json');
  const localBoardPath = join(rtDir, 'board.jsonl');
  const gateQueuePath = join(rtDir, 'gate_queue.json');

  let localMemberMap = {};
  let localTitle = '';
  const lmStat = statOf(localMembersPath);
  if (!(lmStat.size < 0 && lmStat.missing)) {
    if (lmStat.size < 0) {
      return {
        ok: false,
        kind: 'unreadable',
        error: `Local board members.json could not be read (${lmStat.code || 'unreadable'}): ${localMembersPath}`,
      };
    }
    try {
      const parsed = JSON.parse(readFileSync(localMembersPath, 'utf-8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('not a JSON object');
      }
      if (parsed.title) localTitle = String(parsed.title);
      if (parsed.members && typeof parsed.members === 'object') localMemberMap = parsed.members;
    } catch (err) {
      return {
        ok: false,
        kind: 'unreadable',
        error: `Local board members.json could not be read (${err?.code || err?.message || err}): ${localMembersPath}`,
      };
    }
  }

  let localBoardMsgs = [];
  const lbStat = statOf(localBoardPath);
  if (!(lbStat.size < 0 && lbStat.missing)) {
    if (lbStat.size < 0) {
      return {
        ok: false,
        kind: 'unreadable',
        error: `Local board.jsonl could not be read (${lbStat.code || 'unreadable'}): ${localBoardPath}`,
      };
    }
    try {
      readJsonLinesSync(localBoardPath, (msg) => localBoardMsgs.push(msg));
    } catch (err) {
      return {
        ok: false,
        kind: 'unreadable',
        error: `Local board.jsonl could not be read (${err?.code || err?.message || err}): ${localBoardPath}`,
      };
    }
  }

  const gqStat = statOf(gateQueuePath);
  if (!(gqStat.size < 0 && gqStat.missing)) {
    if (gqStat.size < 0) {
      return {
        ok: false,
        kind: 'unreadable',
        error: `Gate queue could not be read (${gqStat.code || 'unreadable'}): ${gateQueuePath}`,
      };
    }
    try {
      const gq = JSON.parse(readFileSync(gateQueuePath, 'utf-8'));
      for (const entry of Array.isArray(gq?.entries) ? gq.entries : []) {
        const st = String(entry?.state || '');
        if ((st === 'queued' || st === 'running') && isProcessAlive(entry?.pid)) {
          return {
            ok: false,
            kind: 'active_gate',
            error: `A verify-gate run (pid ${entry.pid}) is active on this project; run the step again when it has ended.`,
          };
        }
      }
    } catch (err) {
      return {
        ok: false,
        kind: 'unreadable',
        error: `Gate queue could not be read (${err?.code || err?.message || err}): ${gateQueuePath}`,
      };
    }
  }

  if (!Array.isArray(swarms)) {
    for (const appData of findAppDataDirs()) {
      let brainIds = [];
      try {
        brainIds = readdirSync(join(appData, 'brain'));
      } catch (err) {
        return {
          ok: false,
          kind: 'unreadable',
          error: `Could not read swarm brain folder (${err?.code || err?.message || err}): ${join(appData, 'brain')}`,
        };
      }
      for (const id of brainIds) {
        if (!ID_RE.test(id)) continue;
        const sdir = join(appData, 'brain', id, '.system_generated', 'swarm');
        const mPath = join(sdir, 'members.json');
        const bPath = join(sdir, 'board.jsonl');
        const ms = statOf(mPath);
        if (!(ms.size < 0 && ms.missing)) {
          if (ms.size < 0) {
            return {
              ok: false,
              kind: 'unreadable',
              error: `Swarm ${id} members.json could not be read (${ms.code || 'unreadable'}); cannot tell if it is live: ${mPath}`,
            };
          }
          try {
            const parsed = JSON.parse(readFileSync(mPath, 'utf-8'));
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
              throw new Error('not a JSON object');
            }
          } catch (err) {
            return {
              ok: false,
              kind: 'unreadable',
              error: `Swarm ${id} members.json could not be read (${err?.code || err?.message || err}); cannot tell if it is live: ${mPath}`,
            };
          }
        }
        const bs = statOf(bPath);
        if (!(bs.size < 0 && bs.missing)) {
          if (bs.size < 0) {
            return {
              ok: false,
              kind: 'unreadable',
              error: `Swarm ${id} board.jsonl could not be read (${bs.code || 'unreadable'}); cannot tell if it belongs to this project: ${bPath}`,
            };
          }
          try {
            readFileSync(bPath, 'utf-8');
          } catch (err) {
            return {
              ok: false,
              kind: 'unreadable',
              error: `Swarm ${id} board.jsonl could not be read (${err?.code || err?.message || err}); cannot tell if it belongs to this project: ${bPath}`,
            };
          }
        }
      }
    }
  }

  const allSwarms = Array.isArray(swarms) ? swarms : listSwarms('', realRoot, { skipEnvRepo: true });
  const liveOwnSwarms = [];
  for (const s of allSwarms) {
    if (!s || s.isLocalBoard) continue;
    if (typeof s.isLive !== 'boolean') {
      return {
        ok: false,
        kind: 'live_swarm',
        error: `Cannot tell whether swarm ${s.id || 'unknown'} is live; run the step again when it has ended.`,
      };
    }
    if (!s.isLive) continue;
    if (!s.repoRoot) {
      if (s.workingElsewhere && !swarmStatesPathInProject(s, realRoot)) {
        continue;
      }
      return {
        ok: false,
        kind: 'live_swarm',
        error: `Live swarm ${s.id} has an unknown project folder; cannot tell if it belongs here. Run the step again when it has ended.`,
      };
    }
    if (swarmMatchesRepo(s, realRoot, gitSlug)) {
      liveOwnSwarms.push(s);
    }
  }

  let localBoardActive = false;
  const localId = `local-${basename(realRoot)}`;
  const localShadowedByNative = allSwarms.some(
    (s) => s && !s.isLocalBoard && swarmMatchesRepo(s, realRoot, gitSlug)
  );
  if (
    !localShadowedByNative &&
    (!(lmStat.size < 0 && lmStat.missing) || !(lbStat.size < 0 && lbStat.missing))
  ) {
    const localLive = classifySwarmLiveness({
      memberMap: localMemberMap,
      boardMsgs: localBoardMsgs,
      appData: findAppDataDirs()[0] || null,
      isLocalBoard: true,
      isShadowed: false,
      repoRoot: realRoot,
      nowMs,
    });
    if (localLive.isLive) {
      localBoardActive = true;
    }
  }

  if (!allowNonOverlappingLiveSwarm) {
    if (liveOwnSwarms.length > 0) {
      const s = liveOwnSwarms[0];
      const label = s.title ? `"${s.title}" (${s.id})` : s.id;
      return {
        ok: false,
        kind: 'live_swarm',
        error: `Live swarm ${label} is running on this project; run the step again when it has ended.`,
      };
    }
    if (localBoardActive) {
      return {
        ok: false,
        kind: 'live_swarm',
        error: `Local board ${localId} is active on this project; run the step again when it has ended.`,
      };
    }
    return { ok: true, kind: '', error: '', liveSwarmNote: '' };
  }

  if (liveOwnSwarms.length === 0 && !localBoardActive) {
    return { ok: true, kind: '', error: '', liveSwarmNote: '' };
  }

  // Board mode: collect active issues, work lanes, and live swarm IDs, and allow cleanup
  // only when zero slated items overlap active work.
  const activeIssues = new Set();
  const activeWorkLanes = new Set();
  const liveSwarmIds = new Set();
  const issueOwners = new Map();
  const laneOwners = new Map();
  const swarmIdOwners = new Map();

  const noteOwner = (map, key, label) => {
    if (!map.has(key)) map.set(key, label);
  };
  const collectHandle = (name, ownerLabel) => {
    const parsedIss = parseWorkerNameIssues(name);
    if (parsedIss) {
      for (const n of parsedIss.issues) {
        activeIssues.add(n);
        noteOwner(issueOwners, n, ownerLabel);
      }
    }
    const parsedWs = parseWorkerNameWorkstream(name);
    if (parsedWs?.slug) {
      const slug = parsedWs.slug.toLowerCase();
      activeWorkLanes.add(slug);
      noteOwner(laneOwners, slug, ownerLabel);
    }
  };
  const collectHashIssues = (text, ownerLabel) => {
    for (const m of String(text || '').matchAll(/#(\d{1,6})\b/g)) {
      const n = Number(m[1]);
      if (Number.isInteger(n) && n > 0) {
        activeIssues.add(n);
        noteOwner(issueOwners, n, ownerLabel);
      }
    }
  };

  const activeLabels = [];
  for (const s of liveOwnSwarms) {
    const label = s.title ? `Live swarm "${s.title}" (${s.id})` : `Live swarm ${s.id}`;
    activeLabels.push(label);
    if (s.id) {
      const sid = String(s.id);
      liveSwarmIds.add(sid);
      noteOwner(swarmIdOwners, sid, label);
    }
    collectHashIssues(s.title, label);
    for (const [mName, mem] of Object.entries(s.members || {})) {
      if (!mem || typeof mem !== 'object') continue;
      if (mem.killed || String(mem.state || '').toLowerCase() === 'killed') continue;
      collectHandle(mName, label);
    }
  }
  if (localBoardActive) {
    const label = `Local board ${localId}`;
    activeLabels.push(label);
    liveSwarmIds.add(localId);
    noteOwner(swarmIdOwners, localId, label);
    collectHashIssues(localTitle, label);
    for (const [mName, mem] of Object.entries(localMemberMap || {})) {
      if (!mem || typeof mem !== 'object') continue;
      if (mem.killed || String(mem.state || '').toLowerCase() === 'killed') continue;
      collectHandle(mName, label);
    }
    for (const msg of localBoardMsgs) {
      if (!msg || typeof msg !== 'object') continue;
      const msgIss = Number(msg.issue || 0);
      if (Number.isInteger(msgIss) && msgIss > 0) {
        activeIssues.add(msgIss);
        noteOwner(issueOwners, msgIss, label);
      }
      if (msg.agent) collectHandle(msg.agent, label);
      if (typeof msg.text === 'string' && msg.text) {
        collectHashIssues(msg.text, label);
        for (const m of msg.text.matchAll(/@([a-z0-9_-]+)/gi)) {
          collectHandle(m[1], label);
        }
      }
    }
  }

  const selectedLanes = new Set(
    (Array.isArray(removeLanes) ? removeLanes : [])
      .map((l) => String(l || '').trim().toLowerCase())
      .filter(Boolean)
  );
  const rows = Array.isArray(auditReport?.historyRows) ? auditReport.historyRows : [];
  const slatedRows = rows.filter(
    (r) =>
      r &&
      (r.reasonCode === 'another_project' ||
        r.reasonCode === 'no_evidence' ||
        (r.reasonCode === 'unknown_work_lane' &&
          selectedLanes.has(String(r.workstreamSlug || '').trim().toLowerCase())))
  );

  for (const row of slatedRows) {
    const iss = Number(row.issue || 0);
    const prNum = Number(row.prNumber || 0);
    const slug = String(row.workstreamSlug || '').trim().toLowerCase();
    if (iss > 0 && activeIssues.has(iss)) {
      const owner = issueOwners.get(iss) || activeLabels[0];
      return {
        ok: false,
        kind: 'live_swarm',
        error: `${owner} is running on this project and overlaps candidate ticket #${iss}; run the step again when it has ended.`,
      };
    }
    if (prNum > 0 && activeIssues.has(prNum)) {
      const owner = issueOwners.get(prNum) || activeLabels[0];
      return {
        ok: false,
        kind: 'live_swarm',
        error: `${owner} is running on this project and overlaps candidate PR #${prNum}; run the step again when it has ended.`,
      };
    }
    if (row.isWorkLane && slug && activeWorkLanes.has(slug)) {
      const owner = laneOwners.get(slug) || activeLabels[0];
      return {
        ok: false,
        kind: 'live_swarm',
        error: `${owner} is running on this project and overlaps work lane "${slug}"; run the step again when it has ended.`,
      };
    }
  }

  for (const slug of selectedLanes) {
    if (activeWorkLanes.has(slug)) {
      const owner = laneOwners.get(slug) || activeLabels[0];
      return {
        ok: false,
        kind: 'live_swarm',
        error: `${owner} is running on this project and overlaps selected work lane "${slug}"; run the step again when it has ended.`,
      };
    }
  }

  const banners = Array.isArray(auditReport?.dismissedBanners) ? auditReport.dismissedBanners : [];
  for (const b of banners) {
    const rawKey = String(b?.key || '');
    const colon = rawKey.indexOf(':');
    const ownerId = String(b?.owner || (colon > 0 ? rawKey.slice(0, colon) : ''));
    if (ownerId && liveSwarmIds.has(ownerId)) {
      const owner = swarmIdOwners.get(ownerId) || activeLabels[0];
      return {
        ok: false,
        kind: 'live_swarm',
        error: `${owner} is running on this project and owns dismissed banner "${rawKey}"; run the step again when it has ended.`,
      };
    }
  }

  return {
    ok: true,
    kind: '',
    error: '',
    liveSwarmNote: `Active on this project (${activeLabels.join('; ')}), but none of the items slated for removal overlap active tickets or work lanes. Cleanup is safe and preserves active-ticket writes.`,
  };
}

function checkBoardAndSwarmsForRemoval(
  realRoot,
  gitSlug,
  {
    swarms = null,
    procRoot = '/proc',
    processProbe = null,
    execProbe = null,
    allowNonOverlappingLiveSwarm = false,
    auditReport = null,
    removeLanes = [],
  } = {}
) {
  const procRes = detectRunningBoardProcesses({ procRoot, processProbe, execProbe });
  if (!procRes.ok) {
    return { ok: false, error: procRes.error };
  }
  const curHome = process.env.HOME ? safeRealpath(resolve(String(process.env.HOME))) : '';
  const curDataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR
    ? safeRealpath(resolve(String(process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR)))
    : '';
  for (const proc of procRes.processes) {
    const verdict = classifyBoardProcessForRepo(proc, realRoot, curHome, curDataDir);
    if (verdict.relevant && verdict.error) {
      return { ok: false, error: verdict.error };
    }
  }

  const liveRes = checkProjectRuntimeLiveness(realRoot, gitSlug, {
    swarms,
    allowNonOverlappingLiveSwarm,
    auditReport,
    removeLanes,
  });
  return liveRes.ok ? { ok: true, error: '' } : { ok: false, error: liveRes.error };
}

function splitBufferLinesPreservingBytes(buf) {
  const hadTrailingNewline = buf.length > 0 && buf[buf.length - 1] === 0x0a;
  const lines = [];
  let start = 0;
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] === 0x0a) {
      lines.push(buf.subarray(start, i));
      start = i + 1;
    }
  }
  if (!hadTrailingNewline && start < buf.length) {
    lines.push(buf.subarray(start));
  }
  return { lines, hadTrailingNewline };
}

function removeLedgerRowsPreservingBytes(origBuf, targetLines) {
  const targets = Array.isArray(targetLines) ? targetLines : [];
  const { lines, hadTrailingNewline } = splitBufferLinesPreservingBytes(origBuf);
  const dropByIndex = new Map();
  for (const t of targets) {
    const idx = Number(t?.lineIndex);
    const expectedSha = String(t?.lineSha256 || '');
    if (!Number.isInteger(idx) || idx < 0 || !/^[0-9a-f]{64}$/.test(expectedSha)) {
      return {
        ok: false,
        error: 'Refusing removal: audit row identity is missing or invalid for board_ledger.jsonl.',
      };
    }
    if (dropByIndex.has(idx)) {
      return {
        ok: false,
        error: `Refusing removal: duplicate line index (${idx}) in board_ledger.jsonl removal plan.`,
      };
    }
    if (idx >= lines.length) continue;
    const actualSha = createHash('sha256').update(lines[idx]).digest('hex');
    if (actualSha !== expectedSha) {
      return {
        ok: false,
        error: `Refusing removal: board_ledger.jsonl line ${idx + 1} changed since the audit report.`,
      };
    }
    dropByIndex.set(idx, expectedSha);
  }

  const kept = [];
  const keptRawKeys = new Set();
  const droppedIndices = new Set();
  let headerIdx = -1;
  let nonBlankLineNo = 0;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineBuf = lines[idx];
    const trimmed = lineBuf.toString('utf-8').trim();
    if (!trimmed) {
      if (dropByIndex.has(idx)) {
        return {
          ok: false,
          error: `Refusing removal: board_ledger.jsonl line ${idx + 1} is unexpectedly blank.`,
        };
      }
      kept.push(lineBuf);
      continue;
    }
    nonBlankLineNo += 1;
    let parsed = null;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      parsed = null;
    }
    if (nonBlankLineNo === 1 && parsed && typeof parsed === 'object' && !Array.isArray(parsed) && !parsed.key && Number(parsed.ledgerFormat) > 0) {
      if (dropByIndex.has(idx)) {
        return {
          ok: false,
          error: 'Refusing removal: target line matched the ledger header instead of a row.',
        };
      }
      headerIdx = kept.length;
      kept.push(lineBuf);
      continue;
    }
    if (dropByIndex.has(idx)) {
      droppedIndices.add(idx);
      continue;
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const issueNum = Number(parsed.issue || 0);
      const rawKey = parsed.key ? String(parsed.key) : issueNum > 0 ? `#${issueNum}` : '';
      if (rawKey) keptRawKeys.add(rawKey);
    }
    kept.push(lineBuf);
  }

  if (droppedIndices.size !== targets.length || droppedIndices.size === 0) {
    return {
      ok: false,
      error: `Refusing removal: distinct lines to drop (${droppedIndices.size}) does not match listed rows (${targets.length}).`,
    };
  }

  if (headerIdx >= 0) {
    const hdrStr = kept[headerIdx].toString('utf-8');
    const updatedHdr = hdrStr.replace(/("rows"\s*:\s*)\d+/, `$1${keptRawKeys.size}`);
    kept[headerIdx] = Buffer.from(updatedHdr, 'utf-8');
  }

  let outBuf = Buffer.alloc(0);
  if (kept.length > 0) {
    const parts = [];
    for (let i = 0; i < kept.length; i += 1) {
      if (i > 0) parts.push(Buffer.from([0x0a]));
      parts.push(kept[i]);
    }
    if (hadTrailingNewline) parts.push(Buffer.from([0x0a]));
    outBuf = Buffer.concat(parts);
  }
  return {
    ok: true,
    buf: outBuf,
    droppedLines: droppedIndices.size,
  };
}

function isJsonWsByte(b) {
  return b === 0x20 || b === 0x09 || b === 0x0d || b === 0x0a;
}

function scanJsonObjectEntriesBuf(buf, startBrace, { requireValidUtf8Keys = false } = {}) {
  const len = buf.length;
  const skipWs = (pos) => {
    while (pos < len && isJsonWsByte(buf[pos])) pos += 1;
    return pos;
  };
  const readStringSpan = (pos) => {
    let i = pos + 1;
    while (i < len) {
      const b = buf[i];
      if (b === 0x5c) {
        i += 2;
        continue;
      }
      if (b === 0x22) {
        return { start: pos, end: i + 1 };
      }
      i += 1;
    }
    throw new Error('Unterminated JSON string');
  };
  const decodeKeyString = (span) => {
    const slice = buf.subarray(span.start, span.end);
    const decoded = slice.toString('utf-8');
    if (requireValidUtf8Keys && !Buffer.from(decoded, 'utf-8').equals(slice)) {
      throw new Error('JSON object key contains non-UTF-8 bytes');
    }
    return JSON.parse(decoded);
  };
  const skipValue = (pos) => {
    pos = skipWs(pos);
    const b = buf[pos];
    if (b === 0x22) return readStringSpan(pos).end;
    if (b === 0x7b || b === 0x5b) {
      let depth = 0;
      let i = pos;
      while (i < len) {
        const c = buf[i];
        if (c === 0x22) {
          i = readStringSpan(i).end;
          continue;
        }
        if (c === 0x7b || c === 0x5b) depth += 1;
        else if (c === 0x7d || c === 0x5d) {
          depth -= 1;
          if (depth === 0) return i + 1;
        }
        i += 1;
      }
      throw new Error('Unterminated JSON container');
    }
    let i = pos;
    while (
      i < len &&
      buf[i] !== 0x2c &&
      buf[i] !== 0x7d &&
      buf[i] !== 0x5d &&
      !isJsonWsByte(buf[i])
    ) {
      i += 1;
    }
    return i;
  };

  let pos = skipWs(startBrace + 1);
  const entries = [];
  if (buf[pos] === 0x7d) {
    return { entries, closeBrace: pos };
  }
  while (pos < len) {
    pos = skipWs(pos);
    if (buf[pos] !== 0x22) throw new Error('Expected JSON object key');
    const keyStart = pos;
    const keySpan = readStringSpan(pos);
    const key = decodeKeyString(keySpan);
    pos = skipWs(keySpan.end);
    if (buf[pos] !== 0x3a) throw new Error('Expected ":" after JSON key');
    const valStart = skipWs(pos + 1);
    const valOpenBrace = buf[valStart] === 0x7b ? valStart : -1;
    const valEnd = skipValue(valStart);
    entries.push({
      idx: entries.length,
      key,
      keyStart,
      valStart,
      valEnd,
      valOpenBrace,
    });
    pos = skipWs(valEnd);
    if (buf[pos] === 0x2c) {
      pos += 1;
      continue;
    }
    if (buf[pos] === 0x7d) {
      return { entries, closeBrace: pos };
    }
    throw new Error('Expected "," or "}" in JSON object');
  }
  throw new Error('Unterminated JSON object');
}

function removeJsonObjectKeysPreservingFormat(origInput, removalsByField) {
  const origBuf = Buffer.isBuffer(origInput) ? origInput : Buffer.from(String(origInput), 'utf-8');
  const parsed = JSON.parse(origBuf.toString('utf-8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Expected JSON object');
  }
  let firstNonWs = 0;
  while (firstNonWs < origBuf.length && isJsonWsByte(origBuf[firstNonWs])) firstNonWs += 1;
  if (firstNonWs >= origBuf.length || origBuf[firstNonWs] !== 0x7b) {
    throw new Error('Expected top-level JSON object');
  }
  const top = scanJsonObjectEntriesBuf(origBuf, firstNonWs, { requireValidUtf8Keys: true });
  const edits = [];
  for (const prop of top.entries) {
    const dropSet = removalsByField.get(prop.key);
    if (!dropSet || dropSet.size === 0 || prop.valOpenBrace < 0) continue;
    const inner = scanJsonObjectEntriesBuf(origBuf, prop.valOpenBrace, {
      requireValidUtf8Keys: true,
    });
    if (inner.entries.length === 0) continue;
    const kept = inner.entries.filter((e) => !dropSet.has(e.key));
    if (kept.length === inner.entries.length) continue;

    let replacement = Buffer.alloc(0);
    if (kept.length > 0) {
      const leading = origBuf.subarray(prop.valOpenBrace + 1, inner.entries[0].keyStart);
      const trailing = origBuf.subarray(
        inner.entries[inner.entries.length - 1].valEnd,
        inner.closeBrace
      );
      const chunks = [leading];
      for (let i = 0; i < kept.length; i += 1) {
        chunks.push(origBuf.subarray(kept[i].keyStart, kept[i].valEnd));
        if (i + 1 < kept.length) {
          const nextOrig = inner.entries[kept[i].idx + 1];
          chunks.push(origBuf.subarray(kept[i].valEnd, nextOrig.keyStart));
        }
      }
      chunks.push(trailing);
      replacement = Buffer.concat(chunks);
    }
    edits.push({ start: prop.valOpenBrace + 1, end: inner.closeBrace, buf: replacement });
  }
  edits.sort((a, b) => a.start - b.start);
  const outParts = [];
  let cursor = 0;
  for (const ed of edits) {
    if (ed.start > cursor) outParts.push(origBuf.subarray(cursor, ed.start));
    if (ed.buf.length > 0) outParts.push(ed.buf);
    cursor = ed.end;
  }
  if (cursor < origBuf.length) outParts.push(origBuf.subarray(cursor));
  const outBuf = Buffer.concat(outParts);
  JSON.parse(outBuf.toString('utf-8'));
  return outBuf;
}

function formatCopyTimestampUtc(dateObj) {
  const dt = dateObj instanceof Date && !Number.isNaN(dateObj.getTime()) ? dateObj : new Date();
  return dt.toISOString().slice(0, 19).replace(/:/g, '-') + 'Z';
}

function writeCopyNeverOverwrite(targetPath, origBuf, origMode, nowFn) {
  let realTarget = targetPath;
  try {
    realTarget = realpathSync(targetPath);
  } catch {
    // use targetPath as given if realpath fails
  }
  const ts = formatCopyTimestampUtc(typeof nowFn === 'function' ? nowFn() : new Date());
  const dir = dirname(realTarget);
  const base = basename(realTarget);
  let attempt = 0;
  for (;;) {
    const suffix = attempt === 0 ? `${ts}.bak` : `${ts}.${attempt}.bak`;
    const copyPath = join(dir, `${base}.${suffix}`);
    let exists = false;
    try {
      lstatSync(copyPath);
      exists = true;
    } catch {
      exists = false;
    }
    if (exists) {
      attempt += 1;
      continue;
    }
    let fd = null;
    try {
      fd = openSync(copyPath, 'wx', typeof origMode === 'number' ? origMode & 0o777 : 0o644);
      let done = 0;
      while (done < origBuf.length) {
        const n = writeSync(fd, origBuf, done, origBuf.length - done);
        if (!(n > 0)) throw new Error(`short copy write: ${done} of ${origBuf.length} bytes`);
        done += n;
      }
      try {
        fsyncSync(fd);
      } catch {
        // ignore fsync unsupported
      }
      closeSync(fd);
      fd = null;
      return copyPath;
    } catch (err) {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // ignore
        }
      }
      if (err?.code === 'EEXIST') {
        attempt += 1;
        continue;
      }
      try {
        unlinkSync(copyPath);
      } catch {
        // ignore
      }
      throw err;
    }
  }
}

export function removeProjectData(
  repoDir = '',
  {
    reportFingerprint = '',
    expectedFindingsFingerprint = '',
    removeMarks = [],
    removeLanes = [],
    swarms = null,
    procRoot = '/proc',
    processProbe = null,
    execProbe = null,
    ioHooks = null,
    now = () => new Date(),
    allowNonOverlappingLiveSwarm = false,
    acquireOperatorStateLock = false,
  } = {}
) {
  const expectedFp = String(reportFingerprint || '').trim().toLowerCase();
  const expectedFindingsFp = String(expectedFindingsFingerprint || '').trim().toLowerCase();
  if (expectedFindingsFp && !/^[0-9a-f]{64}$/.test(expectedFindingsFp)) {
    return {
      ok: false,
      removed: false,
      reportFingerprint: expectedFp,
      newReportFingerprint: '',
      repo: { repoRoot: String(repoDir || ''), repoSlug: '', localBoardId: '' },
      copies: [],
      removedItems: { historyRows: [], dismissedBanners: [], scorecardMarks: [], workLanes: [] },
      keptForManualCheck: [],
      untouched: { workLanes: [], scorecardMarks: [] },
      errors: [
        {
          file: '',
          message: 'Refusing removal: expectedFindingsFingerprint must be a 64-character hex SHA-256.',
        },
      ],
    };
  }
  if (!/^[0-9a-f]{64}$/.test(expectedFp)) {
    return {
      ok: false,
      removed: false,
      reportFingerprint: '',
      newReportFingerprint: '',
      repo: { repoRoot: String(repoDir || ''), repoSlug: '', localBoardId: '' },
      copies: [],
      removedItems: { historyRows: [], dismissedBanners: [], scorecardMarks: [], workLanes: [] },
      keptForManualCheck: [],
      untouched: { workLanes: [], scorecardMarks: [] },
      errors: [
        {
          file: '',
          message:
            'Refusing removal: pass --report-fingerprint <sha256> from a read-only audit-project-data run.',
        },
      ],
    };
  }

  const rawInput = String(repoDir || '').trim() || process.cwd();
  const resolvedInput = resolve(rawInput);
  if (!existsSync(resolvedInput) || !statSync(resolvedInput).isDirectory()) {
    return {
      ok: false,
      removed: false,
      reportFingerprint: expectedFp,
      newReportFingerprint: '',
      repo: { repoRoot: resolvedInput, repoSlug: '', localBoardId: '' },
      copies: [],
      removedItems: { historyRows: [], dismissedBanners: [], scorecardMarks: [], workLanes: [] },
      keptForManualCheck: [],
      untouched: { workLanes: [], scorecardMarks: [] },
      errors: [{ file: resolvedInput, message: `Target folder does not exist or is not a directory: ${resolvedInput}` }],
    };
  }

  const realRoot = safeRealpath(resolveMainGitRoot(resolvedInput) || resolvedInput);
  const gitSlug = readLocalRepoMetadataSync(realRoot).repoSlug || '';

  // Step 1: Check for any running board sidecar, active gate queue, or overlapping/blocking swarm.
  const preAudit = allowNonOverlappingLiveSwarm ? runProjectDataAudit(realRoot, { swarms }) : null;
  const boardCheck = checkBoardAndSwarmsForRemoval(realRoot, gitSlug, {
    swarms,
    procRoot,
    processProbe,
    execProbe,
    allowNonOverlappingLiveSwarm,
    auditReport: preAudit?.report?.ok ? preAudit.report : null,
    removeLanes,
  });
  if (!boardCheck.ok) {
    return {
      ok: false,
      removed: false,
      reportFingerprint: expectedFp,
      newReportFingerprint: '',
      repo: { repoRoot: realRoot, repoSlug: gitSlug, localBoardId: `local-${basename(realRoot)}` },
      copies: [],
      removedItems: { historyRows: [], dismissedBanners: [], scorecardMarks: [], workLanes: [] },
      keptForManualCheck: [],
      untouched: { workLanes: [], scorecardMarks: [] },
      errors: [{ file: realRoot, message: boardCheck.error }],
    };
  }

  // Step 2: Re-run the audit and verify the report fingerprint (or findingsFingerprint in board mode) matches.
  const { report, inputs, rowTargets } = runProjectDataAudit(realRoot, { swarms });
  if (!report.ok) {
    return {
      ok: false,
      removed: false,
      reportFingerprint: expectedFp,
      newReportFingerprint: '',
      repo: report.repo,
      copies: [],
      removedItems: { historyRows: [], dismissedBanners: [], scorecardMarks: [], workLanes: [] },
      keptForManualCheck: [],
      untouched: { workLanes: [], scorecardMarks: [] },
      errors: report.errors,
    };
  }
  const matchesReportFp = String(report.reportFingerprint || '').toLowerCase() === expectedFp;
  const matchesFindingsFp =
    Boolean(allowNonOverlappingLiveSwarm && expectedFindingsFp) &&
    String(report.findingsFingerprint || '').toLowerCase() === expectedFindingsFp;
  if (!matchesReportFp && !matchesFindingsFp) {
    return {
      ok: false,
      removed: false,
      reportFingerprint: expectedFp,
      newReportFingerprint: report.reportFingerprint,
      repo: report.repo,
      copies: [],
      removedItems: { historyRows: [], dismissedBanners: [], scorecardMarks: [], workLanes: [] },
      keptForManualCheck: report.nameDiffersWithEvidence,
      untouched: { workLanes: [], scorecardMarks: report.scorecardMarks },
      errors: [
        {
          file: realRoot,
          message:
            'Refusing removal: files or audit report changed since the report fingerprint was computed; run audit-project-data again.',
        },
      ],
    };
  }

  // Validate requested --remove-mark and --remove-lane names against the audit report.
  const marksSelected = [];
  const seenMarkKeys = new Set();
  for (const rawMark of Array.isArray(removeMarks) ? removeMarks : []) {
    const req = String(rawMark || '').trim();
    if (!req) {
      return {
        ok: false,
        removed: false,
        reportFingerprint: expectedFp,
        newReportFingerprint: '',
        repo: report.repo,
        copies: [],
        removedItems: { historyRows: [], dismissedBanners: [], scorecardMarks: [], workLanes: [] },
        keptForManualCheck: report.nameDiffersWithEvidence,
        untouched: { workLanes: [], scorecardMarks: report.scorecardMarks },
        errors: [{ file: '', message: 'Refusing removal: --remove-mark cannot be empty.' }],
      };
    }
    let matched = null;
    if (req.startsWith('promotedPitfalls:') || req.startsWith('scorecardActions:')) {
      const colon = req.indexOf(':');
      const field = req.slice(0, colon);
      const key = req.slice(colon + 1);
      matched = report.scorecardMarks.find((m) => m.field === field && m.key === key) || null;
      if (!matched) {
        return {
          ok: false,
          removed: false,
          reportFingerprint: expectedFp,
          newReportFingerprint: '',
          repo: report.repo,
          copies: [],
          removedItems: { historyRows: [], dismissedBanners: [], scorecardMarks: [], workLanes: [] },
          keptForManualCheck: report.nameDiffersWithEvidence,
          untouched: { workLanes: [], scorecardMarks: report.scorecardMarks },
          errors: [
            {
              file: '',
              message: `Refusing removal: Scorecard mark "${req}" is not in the audit list.`,
            },
          ],
        };
      }
    } else {
      const matches = report.scorecardMarks.filter((m) => m.key === req);
      if (matches.length === 0) {
        return {
          ok: false,
          removed: false,
          reportFingerprint: expectedFp,
          newReportFingerprint: '',
          repo: report.repo,
          copies: [],
          removedItems: { historyRows: [], dismissedBanners: [], scorecardMarks: [], workLanes: [] },
          keptForManualCheck: report.nameDiffersWithEvidence,
          untouched: { workLanes: [], scorecardMarks: report.scorecardMarks },
          errors: [
            {
              file: '',
              message: `Refusing removal: Scorecard mark "${req}" is not in the audit list.`,
            },
          ],
        };
      }
      if (matches.length > 1) {
        return {
          ok: false,
          removed: false,
          reportFingerprint: expectedFp,
          newReportFingerprint: '',
          repo: report.repo,
          copies: [],
          removedItems: { historyRows: [], dismissedBanners: [], scorecardMarks: [], workLanes: [] },
          keptForManualCheck: report.nameDiffersWithEvidence,
          untouched: { workLanes: [], scorecardMarks: report.scorecardMarks },
          errors: [
            {
              file: '',
              message: `Refusing removal: Scorecard mark "${req}" matches both promotedPitfalls and scorecardActions; prefix with promotedPitfalls: or scorecardActions:.`,
            },
          ],
        };
      }
      matched = matches[0];
    }
    const id = `${matched.field}\u0000${matched.key}`;
    if (!seenMarkKeys.has(id)) {
      seenMarkKeys.add(id);
      marksSelected.push(matched);
    }
  }

  const removableLanes = report.historyRows.filter((r) => r.reasonCode === 'unknown_work_lane');
  const lanesSelected = [];
  const seenLanes = new Set();
  for (const rawLane of Array.isArray(removeLanes) ? removeLanes : []) {
    const slug = String(rawLane || '').trim().toLowerCase();
    if (!slug) {
      return {
        ok: false,
        removed: false,
        reportFingerprint: expectedFp,
        newReportFingerprint: '',
        repo: report.repo,
        copies: [],
        removedItems: { historyRows: [], dismissedBanners: [], scorecardMarks: [], workLanes: [] },
        keptForManualCheck: report.nameDiffersWithEvidence,
        untouched: { workLanes: removableLanes, scorecardMarks: report.scorecardMarks },
        errors: [{ file: '', message: 'Refusing removal: --remove-lane cannot be empty.' }],
      };
    }
    const inHand = report.nameDiffersWithEvidence.some(
      (r) => r.isWorkLane && r.workstreamSlug === slug
    );
    const matches = removableLanes.filter((r) => r.workstreamSlug === slug);
    if (inHand || matches.length === 0) {
      return {
        ok: false,
        removed: false,
        reportFingerprint: expectedFp,
        newReportFingerprint: '',
        repo: report.repo,
        copies: [],
        removedItems: { historyRows: [], dismissedBanners: [], scorecardMarks: [], workLanes: [] },
        keptForManualCheck: report.nameDiffersWithEvidence,
        untouched: { workLanes: removableLanes, scorecardMarks: report.scorecardMarks },
        errors: [
          {
            file: '',
            message: inHand
              ? `Refusing removal: work lane "${slug}" is in the check-by-hand group and is never removed.`
              : `Refusing removal: work lane "${slug}" is not an unknown work lane on the audit list.`,
          },
        ],
      };
    }
    if (!seenLanes.has(slug)) {
      seenLanes.add(slug);
      lanesSelected.push(...matches);
    }
  }

  const autoRows = report.historyRows.filter(
    (r) => r.reasonCode === 'another_project' || r.reasonCode === 'no_evidence'
  );
  const bannersToRemove = [...report.dismissedBanners];
  const untouchedLanes = removableLanes.filter((r) => !seenLanes.has(r.workstreamSlug));
  const untouchedMarks = report.scorecardMarks.filter(
    (m) => !seenMarkKeys.has(`${m.field}\u0000${m.key}`)
  );

  if (
    autoRows.length === 0 &&
    lanesSelected.length === 0 &&
    bannersToRemove.length === 0 &&
    marksSelected.length === 0
  ) {
    return {
      ok: true,
      removed: false,
      reportFingerprint: expectedFp,
      newReportFingerprint: report.reportFingerprint,
      repo: report.repo,
      copies: [],
      removedItems: { historyRows: [], dismissedBanners: [], scorecardMarks: [], workLanes: [] },
      keptForManualCheck: report.nameDiffersWithEvidence,
      untouched: { workLanes: untouchedLanes, scorecardMarks: untouchedMarks },
      errors: [],
    };
  }

  const rtDir = join(realRoot, '.agents', 'coordinator', 'runtime');
  const realRtDir = safeRealpath(rtDir);
  const ledgerPath = join(rtDir, LEDGER_FILE_NAME);
  const opStatePath = join(rtDir, OPERATOR_STATE_FILE_NAME);

  const assertTargetInsideRuntimeDir = (targetPath) => {
    const label = basename(targetPath);
    let lst;
    try {
      lst = lstatSync(targetPath);
    } catch (err) {
      return {
        ok: false,
        message: `${label} could not be read (${err?.code || err?.message || err}): ${targetPath}`,
      };
    }
    if (lst.isSymbolicLink()) {
      return {
        ok: false,
        message: `Refusing removal: ${label} is a symlink (${targetPath}); resolve it by hand before removing.`,
      };
    }
    let realTarget;
    try {
      realTarget = realpathSync(targetPath);
    } catch (err) {
      return {
        ok: false,
        message: `${label} could not be resolved (${err?.code || err?.message || err}): ${targetPath}`,
      };
    }
    if (dirname(realTarget) !== realRtDir) {
      return {
        ok: false,
        message: `Refusing removal: ${label} resolves outside the project runtime folder (${targetPath} -> ${realTarget}).`,
      };
    }
    return { ok: true, realTarget, mode: statSync(realTarget).mode & 0o777 };
  };

  const buildPartialRemovedItems = (itemList = []) => {
    const ledgerDone = itemList.some((p) => p.renamed && p.targetPath === ledgerPath);
    const opDone = itemList.some((p) => p.renamed && p.targetPath === opStatePath);
    return {
      historyRows: ledgerDone ? autoRows : [],
      dismissedBanners: opDone ? bannersToRemove : [],
      scorecardMarks: opDone ? marksSelected : [],
      workLanes: ledgerDone ? lanesSelected : [],
    };
  };

  const plans = [];
  if (typeof ioHooks?.beforePlan === 'function') {
    ioHooks.beforePlan({ ledgerPath, opStatePath });
  }
  if (autoRows.length > 0 || lanesSelected.length > 0) {
    const targetChk = assertTargetInsideRuntimeDir(ledgerPath);
    if (!targetChk.ok) {
      return {
        ok: false,
        removed: false,
        reportFingerprint: expectedFp,
        newReportFingerprint: '',
        repo: report.repo,
        copies: [],
        removedItems: { historyRows: [], dismissedBanners: [], scorecardMarks: [], workLanes: [] },
        keptForManualCheck: report.nameDiffersWithEvidence,
        untouched: { workLanes: untouchedLanes, scorecardMarks: untouchedMarks },
        errors: [{ file: ledgerPath, message: targetChk.message }],
      };
    }
    let origBuf;
    const origMode = targetChk.mode;
    try {
      origBuf = readFileSync(ledgerPath);
    } catch (err) {
      return {
        ok: false,
        removed: false,
        reportFingerprint: expectedFp,
        newReportFingerprint: '',
        repo: report.repo,
        copies: [],
        removedItems: { historyRows: [], dismissedBanners: [], scorecardMarks: [], workLanes: [] },
        keptForManualCheck: report.nameDiffersWithEvidence,
        untouched: { workLanes: untouchedLanes, scorecardMarks: untouchedMarks },
        errors: [
          {
            file: ledgerPath,
            message: `${LEDGER_FILE_NAME} could not be read (${err?.code || err?.message || err}): ${ledgerPath}`,
          },
        ],
      };
    }
    const selectedLedgerItems = [...autoRows, ...lanesSelected];
    const targetLines = [];
    for (const item of selectedLedgerItems) {
      const meta = rowTargets?.get(item);
      if (!meta) {
        return {
          ok: false,
          removed: false,
          reportFingerprint: expectedFp,
          newReportFingerprint: '',
          repo: report.repo,
          copies: [],
          removedItems: { historyRows: [], dismissedBanners: [], scorecardMarks: [], workLanes: [] },
          keptForManualCheck: report.nameDiffersWithEvidence,
          untouched: { workLanes: untouchedLanes, scorecardMarks: untouchedMarks },
          errors: [
            {
              file: ledgerPath,
              message: `Refusing removal: missing raw row identity for ${item.key} in ${LEDGER_FILE_NAME}.`,
            },
          ],
        };
      }
      targetLines.push(meta);
    }
    const ledgerRes = removeLedgerRowsPreservingBytes(origBuf, targetLines);
    if (!ledgerRes.ok) {
      return {
        ok: false,
        removed: false,
        reportFingerprint: expectedFp,
        newReportFingerprint: '',
        repo: report.repo,
        copies: [],
        removedItems: { historyRows: [], dismissedBanners: [], scorecardMarks: [], workLanes: [] },
        keptForManualCheck: report.nameDiffersWithEvidence,
        untouched: { workLanes: untouchedLanes, scorecardMarks: untouchedMarks },
        errors: [
          {
            file: ledgerPath,
            message: ledgerRes.error,
          },
        ],
      };
    }
    plans.push({
      targetPath: ledgerPath,
      origBuf,
      origSha256: createHash('sha256').update(origBuf).digest('hex'),
      origMode,
      newBuf: ledgerRes.buf,
    });
  }

  if (bannersToRemove.length > 0 || marksSelected.length > 0) {
    const targetChk = assertTargetInsideRuntimeDir(opStatePath);
    if (!targetChk.ok) {
      return {
        ok: false,
        removed: false,
        reportFingerprint: expectedFp,
        newReportFingerprint: '',
        repo: report.repo,
        copies: [],
        removedItems: { historyRows: [], dismissedBanners: [], scorecardMarks: [], workLanes: [] },
        keptForManualCheck: report.nameDiffersWithEvidence,
        untouched: { workLanes: untouchedLanes, scorecardMarks: untouchedMarks },
        errors: [{ file: opStatePath, message: targetChk.message }],
      };
    }
    let origBuf;
    const origMode = targetChk.mode;
    try {
      origBuf = readFileSync(opStatePath);
    } catch (err) {
      return {
        ok: false,
        removed: false,
        reportFingerprint: expectedFp,
        newReportFingerprint: '',
        repo: report.repo,
        copies: [],
        removedItems: { historyRows: [], dismissedBanners: [], scorecardMarks: [], workLanes: [] },
        keptForManualCheck: report.nameDiffersWithEvidence,
        untouched: { workLanes: untouchedLanes, scorecardMarks: untouchedMarks },
        errors: [
          {
            file: opStatePath,
            message: `${OPERATOR_STATE_FILE_NAME} could not be read (${err?.code || err?.message || err}): ${opStatePath}`,
          },
        ],
      };
    }
    const removalsByField = new Map();
    if (bannersToRemove.length > 0) {
      removalsByField.set(
        'dismissedEscalations',
        new Set(bannersToRemove.map((b) => b.key))
      );
    }
    for (const m of marksSelected) {
      let s = removalsByField.get(m.field);
      if (!s) {
        s = new Set();
        removalsByField.set(m.field, s);
      }
      s.add(m.key);
    }
    let newBuf;
    try {
      newBuf = removeJsonObjectKeysPreservingFormat(origBuf, removalsByField);
    } catch (err) {
      return {
        ok: false,
        removed: false,
        reportFingerprint: expectedFp,
        newReportFingerprint: '',
        repo: report.repo,
        copies: [],
        removedItems: { historyRows: [], dismissedBanners: [], scorecardMarks: [], workLanes: [] },
        keptForManualCheck: report.nameDiffersWithEvidence,
        untouched: { workLanes: untouchedLanes, scorecardMarks: untouchedMarks },
        errors: [
          {
            file: opStatePath,
            message: `${OPERATOR_STATE_FILE_NAME} could not be updated (${err?.message || err}): ${opStatePath}`,
          },
        ],
      };
    }
    plans.push({
      targetPath: opStatePath,
      origBuf,
      origSha256: createHash('sha256').update(origBuf).digest('hex'),
      origMode,
      newBuf,
    });
  }

  if (typeof ioHooks?.afterAudit === 'function') {
    ioHooks.afterAudit();
  }

  // Re-verify board/swarm liveness, input stamps, and original file hashes before making any copy.
  const verifyInputsUnchanged = (checkPlans, alreadyRenamed = []) => {
    const curSwarms = Array.isArray(swarms) ? swarms : listSwarms('', realRoot, { skipEnvRepo: true });
    const reCheckBoard = checkBoardAndSwarmsForRemoval(realRoot, gitSlug, {
      swarms: curSwarms,
      procRoot,
      processProbe,
      execProbe,
      allowNonOverlappingLiveSwarm,
      auditReport: report,
      removeLanes,
    });
    if (!reCheckBoard.ok) return { ok: false, file: realRoot, message: reCheckBoard.error };
    const skipPaths = alreadyRenamed.length > 0 ? new Set(alreadyRenamed.map((p) => p.targetPath)) : null;
    if (!areAuditInputsValid(inputs, curSwarms, { skipPaths })) {
      if (allowNonOverlappingLiveSwarm && expectedFindingsFp && alreadyRenamed.length === 0) {
        const reAudit = runProjectDataAudit(realRoot, { swarms: curSwarms });
        if (
          !reAudit.report.ok ||
          String(reAudit.report.findingsFingerprint || '').toLowerCase() !== expectedFindingsFp
        ) {
          return {
            ok: false,
            file: realRoot,
            message: 'Audit findings changed between check and write; refusing removal.',
          };
        }
        const reLive = checkProjectRuntimeLiveness(realRoot, gitSlug, {
          swarms: curSwarms,
          allowNonOverlappingLiveSwarm: true,
          auditReport: reAudit.report,
          removeLanes,
        });
        if (!reLive.ok) return { ok: false, file: realRoot, message: reLive.error };
      } else if (!(allowNonOverlappingLiveSwarm && expectedFindingsFp && alreadyRenamed.length > 0)) {
        return {
          ok: false,
          file: realRoot,
          message: 'Project or swarm files changed between check and write; refusing removal.',
        };
      }
    }
    for (const p of checkPlans) {
      const targetChk = assertTargetInsideRuntimeDir(p.targetPath);
      if (!targetChk.ok) {
        return { ok: false, file: p.targetPath, message: targetChk.message };
      }
      let curSha = '';
      try {
        curSha = createHash('sha256').update(readFileSync(p.targetPath)).digest('hex');
      } catch (err) {
        return {
          ok: false,
          file: p.targetPath,
          message: `Target file could not be re-read before write (${err?.code || err?.message || err}): ${p.targetPath}`,
        };
      }
      if (curSha !== p.origSha256) {
        return {
          ok: false,
          file: p.targetPath,
          message: `Target file changed between check and write: ${p.targetPath}`,
        };
      }
    }
    return { ok: true };
  };

  const preCopyCheck = verifyInputsUnchanged(plans);
  if (!preCopyCheck.ok) {
    return {
      ok: false,
      removed: false,
      reportFingerprint: expectedFp,
      newReportFingerprint: '',
      repo: report.repo,
      copies: [],
      removedItems: { historyRows: [], dismissedBanners: [], scorecardMarks: [], workLanes: [] },
      keptForManualCheck: report.nameDiffersWithEvidence,
      untouched: { workLanes: untouchedLanes, scorecardMarks: untouchedMarks },
      errors: [{ file: preCopyCheck.file, message: preCopyCheck.message }],
    };
  }

  // Step 3 & 4: Copy each file to be changed beside the original with the time in its name,
  // and check each copy by hash before making the next copy or writing anything.
  const copies = [];
  for (const plan of plans) {
    let copyRec;
    try {
      const copyPath = writeCopyNeverOverwrite(plan.targetPath, plan.origBuf, plan.origMode, now);
      copyRec = { original: plan.targetPath, copy: copyPath, sha256: plan.origSha256 };
      copies.push(copyRec);
      if (typeof ioHooks?.afterCopy === 'function') {
        ioHooks.afterCopy(copyRec);
      }
    } catch (err) {
      return {
        ok: false,
        removed: false,
        reportFingerprint: expectedFp,
        newReportFingerprint: '',
        repo: report.repo,
        copies,
        removedItems: { historyRows: [], dismissedBanners: [], scorecardMarks: [], workLanes: [] },
        keptForManualCheck: report.nameDiffersWithEvidence,
        untouched: { workLanes: untouchedLanes, scorecardMarks: untouchedMarks },
        errors: [
          {
            file: plan.targetPath,
            message: `Could not create copy for ${plan.targetPath}: ${err?.code || err?.message || err}`,
          },
        ],
      };
    }
    let actualSha = '';
    try {
      actualSha = createHash('sha256').update(readFileSync(copyRec.copy)).digest('hex');
    } catch (err) {
      return {
        ok: false,
        removed: false,
        reportFingerprint: expectedFp,
        newReportFingerprint: '',
        repo: report.repo,
        copies,
        removedItems: { historyRows: [], dismissedBanners: [], scorecardMarks: [], workLanes: [] },
        keptForManualCheck: report.nameDiffersWithEvidence,
        untouched: { workLanes: untouchedLanes, scorecardMarks: untouchedMarks },
        errors: [
          {
            file: copyRec.copy,
            message: `Copy hash check failed for ${copyRec.copy} (${err?.code || err?.message || err}).`,
          },
        ],
      };
    }
    if (actualSha !== copyRec.sha256) {
      return {
        ok: false,
        removed: false,
        reportFingerprint: expectedFp,
        newReportFingerprint: '',
        repo: report.repo,
        copies,
        removedItems: { historyRows: [], dismissedBanners: [], scorecardMarks: [], workLanes: [] },
        keptForManualCheck: report.nameDiffersWithEvidence,
        untouched: { workLanes: untouchedLanes, scorecardMarks: untouchedMarks },
        errors: [
          {
            file: copyRec.copy,
            message: `Copy hash check failed for ${copyRec.copy}: checksum does not match original.`,
          },
        ],
      };
    }
  }

  // Step 5: Write temp files, flush, check size+hash, re-verify originals, then rename.
  const prepared = [];
  try {
    for (const plan of plans) {
      const realTarget = realpathSync(plan.targetPath);
      const tmpPath = join(
        dirname(realTarget),
        `.${basename(realTarget)}.tmp.${process.pid}.${Math.random().toString(16).slice(2, 8)}`
      );
      let fd = null;
      try {
        fd = openSync(tmpPath, 'wx', plan.origMode & 0o777);
        let done = 0;
        while (done < plan.newBuf.length) {
          const n = writeSync(fd, plan.newBuf, done, plan.newBuf.length - done);
          if (!(n > 0)) throw new Error(`short write: ${done} of ${plan.newBuf.length} bytes`);
          done += n;
        }
        try {
          fsyncSync(fd);
        } catch {
          // ignore fsync unsupported
        }
        closeSync(fd);
        fd = null;
        const writtenSize = statSync(tmpPath).size;
        if (writtenSize !== plan.newBuf.length) {
          throw new Error(`short write: ${writtenSize} of ${plan.newBuf.length} bytes`);
        }
        const expectedNewSha = createHash('sha256').update(plan.newBuf).digest('hex');
        const actualNewSha = createHash('sha256').update(readFileSync(tmpPath)).digest('hex');
        if (actualNewSha !== expectedNewSha) {
          throw new Error('checksum mismatch on temporary write file');
        }
        try {
          chmodSync(tmpPath, plan.origMode & 0o777);
        } catch {
          // ignore
        }
        prepared.push({ ...plan, realTargetPath: realTarget, tmpPath, renamed: false });
      } catch (err) {
        if (fd !== null) {
          try {
            closeSync(fd);
          } catch {
            // ignore
          }
        }
        try {
          unlinkSync(tmpPath);
        } catch {
          // ignore
        }
        return {
          ok: false,
          removed: false,
          reportFingerprint: expectedFp,
          newReportFingerprint: '',
          repo: report.repo,
          copies,
          removedItems: { historyRows: [], dismissedBanners: [], scorecardMarks: [], workLanes: [] },
          keptForManualCheck: report.nameDiffersWithEvidence,
          untouched: { workLanes: untouchedLanes, scorecardMarks: untouchedMarks },
          errors: [
            {
              file: plan.targetPath,
              message: `Failed writing ${plan.targetPath}: ${err?.code || err?.message || err}`,
            },
          ],
        };
      }
    }

    const runtimeDir = join(realRoot, '.agents', 'coordinator', 'runtime');
    const editsOpState = plans.some((p) => p.targetPath === opStatePath);
    const lockGuard = acquireRuntimeFlockSync(runtimeDir, {
      lockOpState: Boolean(acquireOperatorStateLock && editsOpState),
    });
    if (!lockGuard.ok) {
      return {
        ok: false,
        removed: false,
        reportFingerprint: expectedFp,
        newReportFingerprint: '',
        repo: report.repo,
        copies,
        removedItems: { historyRows: [], dismissedBanners: [], scorecardMarks: [], workLanes: [] },
        keptForManualCheck: report.nameDiffersWithEvidence,
        untouched: { workLanes: untouchedLanes, scorecardMarks: untouchedMarks },
        errors: [{ file: lockGuard.file || join(runtimeDir, 'runtime.lock'), message: lockGuard.error }],
      };
    }

    try {
      for (let idx = 0; idx < prepared.length; idx += 1) {
        const item = prepared[idx];
        try {
          if (typeof ioHooks?.beforeRename === 'function') {
            ioHooks.beforeRename(item.targetPath);
          }
          const remaining = prepared.slice(idx);
          const alreadyRenamed = prepared.slice(0, idx);
          const midCheck = verifyInputsUnchanged(remaining, alreadyRenamed);
          if (!midCheck.ok) {
            return {
              ok: false,
              removed: prepared.some((p) => p.renamed),
              reportFingerprint: expectedFp,
              newReportFingerprint: '',
              repo: report.repo,
              copies,
              removedItems: buildPartialRemovedItems(prepared),
              unchangedFiles: prepared.filter((p) => !p.renamed).map((p) => p.targetPath),
              keptForManualCheck: report.nameDiffersWithEvidence,
              untouched: { workLanes: untouchedLanes, scorecardMarks: untouchedMarks },
              errors: [{ file: midCheck.file, message: midCheck.message }],
            };
          }
          renameSync(item.tmpPath, item.realTargetPath);
          item.renamed = true;
        } catch (err) {
          return {
            ok: false,
            removed: prepared.some((p) => p.renamed),
            reportFingerprint: expectedFp,
            newReportFingerprint: '',
            repo: report.repo,
            copies,
            removedItems: buildPartialRemovedItems(prepared),
            unchangedFiles: prepared.filter((p) => !p.renamed).map((p) => p.targetPath),
            keptForManualCheck: report.nameDiffersWithEvidence,
            untouched: { workLanes: untouchedLanes, scorecardMarks: untouchedMarks },
            errors: [
              {
                file: item.targetPath,
                message: `Failed updating ${item.targetPath}: ${err?.code || err?.message || err}`,
              },
            ],
          };
        }
      }
    } finally {
      lockGuard.release();
    }
  } finally {
    for (const item of prepared) {
      if (!item.renamed) {
        try {
          unlinkSync(item.tmpPath);
        } catch {
          // ignore
        }
      }
    }
  }

  const afterAudit = runProjectDataAudit(realRoot, { swarms });
  return {
    ok: true,
    removed: true,
    reportFingerprint: expectedFp,
    newReportFingerprint: afterAudit.report?.reportFingerprint || '',
    repo: report.repo,
    copies,
    removedItems: {
      historyRows: autoRows,
      dismissedBanners: bannersToRemove,
      scorecardMarks: marksSelected,
      workLanes: lanesSelected,
    },
    keptForManualCheck: report.nameDiffersWithEvidence,
    untouched: { workLanes: untouchedLanes, scorecardMarks: untouchedMarks },
    errors: [],
  };
}
