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

/**
 * Runtime paths, plugin version & update checks, data warnings/notices, and operator state.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEMO_DATA_NOTICES,
  DEMO_SETTINGS_LOCAL_LAYER,
  DEMO_SETTINGS_REPO_LAYER,
} from '../demo_fixtures.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
export const PLUGIN_ROOT = resolve(__dirname, '..', '..', '..');
export const HOME = homedir();
export const ID_RE = /^[0-9a-f-]{8,}$/i;

// Registry hooks to avoid circular imports with discovery.mjs and main.mjs.
const stateInvalidators = new Set();
export function registerStateInvalidator(fn) {
  if (typeof fn === 'function') stateInvalidators.add(fn);
}
function notifyStateInvalidated() {
  for (const fn of stateInvalidators) fn();
}

let swarmLister = null;
export function registerSwarmLister(fn) {
  swarmLister = typeof fn === 'function' ? fn : null;
}

// One history store per project, shared by every reader in this process.
export const ledgerStores = new Map();

export function safeRealpath(p) {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

export function statOf(p) {
  try {
    const s = statSync(p);
    return { mtime: s.mtimeMs, size: s.size, mode: s.mode };
  } catch (err) {
    // `missing` is the normal case of a file nothing has written yet. Any other failure
    // (no permission, a broken link) means the file may be there and cannot be used.
    const code = err?.code || '';
    return { mtime: 0, size: -1, mode: 0, missing: code === 'ENOENT' || code === 'ENOTDIR', code };
  }
}

const BARE_LOCAL_DT_RE = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?$/;

export function parseBoardTimeMs(rawTime) {
  const trimmed = String(rawTime || '').trim();
  if (!trimmed) return 0;
  const utcNorm = trimmed.replace(/\s+UTC$/i, 'Z');
  // Bare "YYYY-MM-DD HH:MM:SS" (no Z or explicit offset) is written in host local time
  // by native swarm board.jsonl — parse in local time instead of appending 'Z', which
  // shifts Stage 1 timers by the host UTC offset (e.g. +8h in PST).
  const bareMatch = BARE_LOCAL_DT_RE.exec(utcNorm);
  if (bareMatch) {
    const [, y, mo, d, h, mi, sec, msStr] = bareMatch;
    const ms = msStr ? Number(msStr.padEnd(3, '0')) : 0;
    const dt = new Date(
      Number(y),
      Number(mo) - 1,
      Number(d),
      Number(h),
      Number(mi),
      Number(sec),
      ms
    );
    const t = dt.getTime();
    return Number.isFinite(t) ? t : 0;
  }
  const iso = utcNorm.includes('T') ? utcNorm : utcNorm.replace(' ', 'T');
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

// The version line shown in the page footer and sent in the state answer:
// "Swarm Coordinator <number> (<commit id>)". `coord_cli.py --version` prints the same
// line, built the same way.
const PLUGIN_DISPLAY_NAME = 'Swarm Coordinator';
// Written into a release tarball by scripts/build_tarball.py: the short commit id.
const BUILD_STAMP_FILE = 'BUILD_COMMIT';
// Set by git while it runs a hook. Left in place they would point git at that
// repository instead of the plugin's own folder.
const HOOK_GIT_ENV = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX'];

// Exit code and output of one git command run on the plugin's folder. The code is null
// when git could not be run at all.
function pluginGit(root, args) {
  const env = { ...process.env };
  for (const key of HOOK_GIT_ENV) delete env[key];
  try {
    const res = spawnSync('git', ['-C', root, ...args], {
      encoding: 'utf-8',
      env,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    });
    if (res.error || typeof res.status !== 'number') return { code: null, out: '' };
    return { code: res.status, out: String(res.stdout || '').trim() };
  } catch {
    return { code: null, out: '' };
  }
}

// The commit id stamped into a release tarball, or '' when there is no valid stamp.
function readBuildStamp(root) {
  try {
    const text = readFileSync(join(root, BUILD_STAMP_FILE), 'utf-8').slice(0, 64).trim();
    return /^[0-9a-f]{4,40}$/.test(text) ? text : '';
  } catch {
    return '';
  }
}

/**
 * The plugin's version number and the commit of its own checkout.
 *
 * The number is read from plugin.json. The commit id is the short id of the checkout
 * whose top folder is the plugin folder itself. `modified` is true when tracked files
 * have uncommitted changes, staged or not. In a copy installed from a release tarball
 * the id comes from the BUILD_COMMIT stamp. With neither, the id is left empty.
 */
export function readPluginVersion(rootDir = PLUGIN_ROOT) {
  let root = rootDir;
  try {
    root = realpathSync(rootDir);
  } catch {
    /* keep the path as given */
  }
  let version = '';
  try {
    const manifest = JSON.parse(readFileSync(join(root, 'plugin.json'), 'utf-8'));
    // Only a text value counts, so that "1.0" is never shown as 1.
    const isRecord = manifest && typeof manifest === 'object' && !Array.isArray(manifest);
    if (isRecord && typeof manifest.version === 'string') version = manifest.version.trim();
  } catch {
    version = '';
  }
  let commit = '';
  let modified = false;
  const top = pluginGit(root, ['rev-parse', '--show-toplevel']);
  let topReal = '';
  try {
    topReal = top.code === 0 && top.out ? realpathSync(top.out) : '';
  } catch {
    topReal = '';
  }
  if (topReal && topReal === root) {
    const short = pluginGit(root, ['rev-parse', '--short', 'HEAD']);
    if (short.code === 0 && /^[0-9a-f]{4,40}$/.test(short.out)) {
      commit = short.out;
      // Exit code 1 means tracked files differ from the commit. It prints nothing, so
      // the answer does not depend on how many files changed.
      modified = pluginGit(root, ['diff', '--quiet', 'HEAD', '--']).code === 1;
    }
  }
  // A copy installed from a release tarball is not a git checkout. There the id comes
  // from the stamp the build script wrote. In a git checkout the stamp is never read,
  // even when git fails: git stays the source.
  if (!commit && !existsSync(join(root, '.git'))) commit = readBuildStamp(root);
  let label = `${PLUGIN_DISPLAY_NAME} (version unknown)`;
  if (version) {
    label = `${PLUGIN_DISPLAY_NAME} ${version}`;
    if (commit) label += modified ? ` (${commit} modified)` : ` (${commit})`;
  }
  return { version, commit, modified, label };
}

let pluginVersionMemo = null;

/** The version of this plugin, read once and kept for the life of the board process. */
export function getPluginVersion() {
  if (!pluginVersionMemo) pluginVersionMemo = readPluginVersion();
  return pluginVersionMemo;
}

export const PLUGIN_DISK_CHECK_TTL_MS = 60_000;
const PLUGIN_UPDATED_NOTICE = 'The plugin was updated on disk. Restart the board.';

function samePluginCommit(runningCommit, diskCommit) {
  if (!runningCommit || !diskCommit) return true;
  if (runningCommit === diskCommit) return true;
  if (runningCommit.length >= 7 && diskCommit.length >= 7) {
    return diskCommit.startsWith(runningCommit) || runningCommit.startsWith(diskCommit);
  }
  return false;
}

/**
 * Compares the commit this board process started with against the commit on disk from
 * time to time, so the page can tell the operator when a restart is needed.
 */
export function createPluginUpdateChecker({
  rootDir = PLUGIN_ROOT,
  startInfo = null,
  ttlMs = PLUGIN_DISK_CHECK_TTL_MS,
  readDisk = readPluginVersion,
} = {}) {
  let cachedAt = null;
  let cached = null;
  return function checkPluginUpdate(nowMs = Date.now()) {
    const now = Number.isFinite(nowMs) ? nowMs : Date.now();
    if (cached && cachedAt !== null && now - cachedAt < ttlMs) return cached;
    const running = startInfo || getPluginVersion();
    const runningCommit = String(running?.commit || '');
    const disk = runningCommit ? readDisk(rootDir) : { commit: '' };
    const diskCommit = String(disk?.commit || '');
    const updatedOnDisk = !samePluginCommit(runningCommit, diskCommit);
    cached = {
      updatedOnDisk,
      runningCommit,
      diskCommit: diskCommit || runningCommit,
      message: updatedOnDisk ? PLUGIN_UPDATED_NOTICE : '',
    };
    cachedAt = now;
    return cached;
  };
}

export const defaultPluginUpdateChecker = createPluginUpdateChecker();

// ---------------------------------------------------------------------------
// AppData, Runtime-File Warnings, Board History Location & Operator State
// ---------------------------------------------------------------------------

export function findAppDataDirs() {
  const candidates = [];
  const dataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (dataDir) {
    let d = dataDir;
    for (let i = 0; i < 6 && d !== dirname(d); i++) {
      d = dirname(d);
      candidates.push(d);
    }
  }
  const geminiRoot = join(HOME, '.gemini');
  if (existsSync(geminiRoot)) {
    try {
      for (const entry of readdirSync(geminiRoot)) {
        candidates.push(join(geminiRoot, entry));
      }
    } catch {
      // ignore unreadable directory
    }
  }
  candidates.push(join(HOME, '.gemini', 'antigravity'));

  const homeNorm = resolve(HOME);
  const homeReal = safeRealpath(homeNorm);
  const isHomeOrAncestor = (dir) => {
    const r = resolve(String(dir || ''));
    const real = safeRealpath(r);
    return (
      !r ||
      r === dirname(r) ||
      r === homeNorm ||
      real === homeReal ||
      homeNorm.startsWith(`${r}${sep}`) ||
      homeReal.startsWith(`${real}${sep}`)
    );
  };

  const out = [];
  for (const c of candidates) {
    if (!isHomeOrAncestor(c) && !out.includes(c) && existsSync(join(c, 'brain'))) {
      out.push(c);
    }
  }
  return out;
}

// Folders where versions before 0.5.0 kept the board history and the operator state: the
// host's data folder for the board, and a folder under the home folder for the CLI. They
// are read once per project and are never created or written. The board's own folders
// come first, whichever process asks, so the board and the CLI find the same old state.
export function legacyDataDirs() {
  const out = [];
  const add = (d) => {
    if (d && !out.includes(d)) out.push(d);
  };
  add(process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR || '');
  const bases = [...findAppDataDirs(), join(HOME, '.gemini', 'antigravity')];
  for (const base of bases) add(join(base, 'sidecar_data', 'swarm-coordinator', 'board', 'data'));
  for (const base of bases) add(join(base, 'sidecar_data', 'swarm-coordinator', 'data'));
  return out;
}

export const LEDGER_FILE_NAME = 'board_ledger.jsonl';
export const OPERATOR_STATE_FILE_NAME = 'operator_state.json';

// The one place the board and the CLI keep the board history and the operator state: the
// project's runtime folder. Returns '' when there is no project to write to. A folder is a
// project once it has a `.agents/coordinator` folder, which `coord_cli.py init` makes. Any
// other folder, the plugin's own included, is never written to.
export function runtimeStateDir(repoRoot) {
  // A full path only: a relative one would be read against the folder the board runs in.
  if (!repoRoot || !isAbsolute(String(repoRoot))) return '';
  const root = resolve(String(repoRoot));
  try {
    if (!statSync(join(root, '.agents', 'coordinator')).isDirectory()) return '';
  } catch {
    return '';
  }
  return join(root, '.agents', 'coordinator', 'runtime');
}

// Said on the board and in the CLI answer when a project has no place to save to.
function notSetUpWarning(repoRoot) {
  return {
    file: String(repoRoot || ''),
    kind: 'not_set_up',
    level: 'info',
    message: 'This project is not set up yet; history and state stay in memory. Run coord_cli.py init.',
    details: `No .agents/coordinator folder was found in ${repoRoot || '(no project)'}. Until you run coord_cli.py init, board history and operator state are kept in memory only and are lost when the board restarts.`,
  };
}

export function ledgerPathForRepo(repoRoot) {
  const dir = runtimeStateDir(repoRoot);
  return dir ? join(dir, LEDGER_FILE_NAME) : '';
}

export function operatorStatePathForRepo(repoRoot) {
  const dir = runtimeStateDir(repoRoot);
  return dir ? join(dir, OPERATOR_STATE_FILE_NAME) : '';
}

// Makes the folder a state file goes in. A runtime folder made here is hidden from git,
// the same way the CLI hides it.
export function ensureStateDir(dir) {
  if (existsSync(dir)) return;
  mkdirSync(dir, { recursive: true });
  if (basename(dir) === 'runtime' && basename(dirname(dir)) === 'coordinator') {
    const gitignorePath = join(dir, '.gitignore');
    if (!existsSync(gitignorePath)) writeFileSync(gitignorePath, '*\n', 'utf-8');
  }
}

// Ensures `.agents/coordinator/.gitignore` lists local-only Coordinator files while preserving
// any custom entries already present.
export function ensureCoordinatorGitignore(repoRoot) {
  const coordDir = join(repoRoot, '.agents', 'coordinator');
  const gitignorePath = join(coordDir, '.gitignore');
  const requiredIgnores = ['coordinator.local.json', 'runtime/', 'nit-backlog.md'];
  let ignoreLines = [];
  if (existsSync(gitignorePath)) {
    ignoreLines = readFileSync(gitignorePath, 'utf-8').split('\n');
  }
  const existingSet = new Set(ignoreLines.map((l) => l.trim()));
  const missing = requiredIgnores.filter((entry) => !existingSet.has(entry));
  if (missing.length > 0) {
    const baseTxt = ignoreLines.join('\n').replace(/\s+$/, '');
    writeFileAtomicSync(gitignorePath, `${baseTxt ? `${baseTxt}\n` : ''}${missing.join('\n')}\n`);
  }
}

// Writes a file so that a reader sees the old content or the new content, never a part:
// the text or Buffer goes to a temporary file in the same folder, which then takes the file's name.
export function writeFileAtomicSync(path, textOrBuf, { mode = null } = {}) {
  // A file that is a link is replaced where the link points, so the link stays.
  let p = path;
  let existingMode = mode;
  try {
    p = realpathSync(path);
    if (existingMode === null) existingMode = statSync(p).mode & 0o777;
  } catch {
    // not there yet
  }
  const tmp = join(
    dirname(p),
    `.${basename(p)}.tmp.${process.pid}.${Math.random().toString(16).slice(2, 8)}`
  );
  const data = Buffer.isBuffer(textOrBuf) ? textOrBuf : Buffer.from(String(textOrBuf), 'utf-8');
  const expectedSha = createHash('sha256').update(data).digest('hex');
  let fd = null;
  try {
    fd = openSync(tmp, 'w');
    let done = 0;
    while (done < data.length) {
      const n = writeSync(fd, data, done, data.length - done);
      if (!(n > 0)) throw new Error(`short write: ${done} of ${data.length} bytes`);
      done += n;
    }
    try {
      fsyncSync(fd);
    } catch {
      // Some file systems cannot do this. The rename below still swaps the file whole.
    }
    closeSync(fd);
    fd = null;
    // A disk that filled up part way must never replace the good file.
    const written = statSync(tmp).size;
    if (written !== data.length) {
      throw new Error(`short write: ${written} of ${data.length} bytes`);
    }
    const actualSha = createHash('sha256').update(readFileSync(tmp)).digest('hex');
    if (actualSha !== expectedSha) {
      throw new Error(`checksum mismatch after flush on temporary file ${tmp}`);
    }
    if (typeof existingMode === 'number' && Number.isFinite(existingMode)) {
      try {
        chmodSync(tmp, existingMode & 0o777);
      } catch {
        // ignore chmod failure on filesystems without POSIX modes
      }
    }
    renameSync(tmp, p);
  } catch (err) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // already closed
      }
    }
    try {
      unlinkSync(tmp);
    } catch {
      // the temporary file may never have been made
    }
    throw err;
  }
}

export const MAX_JSON_LINE_BYTES = 32 * 1024 * 1024;

// Reads a file of one JSON object per line without holding the file in memory, so that
// its size does not matter. Calls onRow(row, lineNumber, meta) for each object. Blank lines are
// skipped. A line that is not a JSON object, or is longer than 32 MiB, counts as bad.
export function readJsonLinesSync(p, onRow, { chunkBytes = 1024 * 1024, withRawLine = false } = {}) {
  const stats = { lines: 0, badLines: 0, bytes: 0 };
  const fd = openSync(p, 'r');
  try {
    const buf = Buffer.allocUnsafe(Math.max(1, Number(chunkBytes) || 1));
    let carry = [];
    let carryBytes = 0;
    let tooLong = false;
    let physicalLineIndex = 0;
    const finishLine = (piece) => {
      const curPhysicalIndex = physicalLineIndex;
      physicalLineIndex += 1;
      let lineBuf = piece;
      if (carry.length > 0) {
        carry.push(piece);
        lineBuf = tooLong ? null : Buffer.concat(carry);
      }
      const wasTooLong = tooLong || (lineBuf !== null && lineBuf.length > MAX_JSON_LINE_BYTES);
      carry = [];
      carryBytes = 0;
      tooLong = false;
      if (wasTooLong) {
        stats.lines += 1;
        stats.badLines += 1;
        return;
      }
      const text = lineBuf.toString('utf-8');
      if (!text.trim()) return;
      stats.lines += 1;
      let row = null;
      try {
        row = JSON.parse(text);
      } catch {
        row = null;
      }
      if (row === null || typeof row !== 'object' || Array.isArray(row)) {
        stats.badLines += 1;
        return;
      }
      if (withRawLine) {
        const lineSha256 = createHash('sha256').update(lineBuf).digest('hex');
        onRow(row, stats.lines, { lineIndex: curPhysicalIndex, lineSha256 });
      } else {
        onRow(row, stats.lines);
      }
    };
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      stats.bytes += n;
      let lineStart = 0;
      for (;;) {
        const nl = buf.indexOf(10, lineStart);
        if (nl < 0 || nl >= n) break;
        finishLine(buf.subarray(lineStart, nl));
        lineStart = nl + 1;
      }
      if (lineStart < n) {
        carryBytes += n - lineStart;
        if (carryBytes > MAX_JSON_LINE_BYTES) {
          tooLong = true;
          carry = [Buffer.alloc(0)];
        } else {
          carry.push(Buffer.from(buf.subarray(lineStart, n)));
        }
      }
    }
    if (carry.length > 0) finishLine(Buffer.alloc(0));
  } finally {
    closeSync(fd);
  }
  return stats;
}

export function formatBytes(n) {
  const v = Number(n) || 0;
  const MIB = 1024 * 1024;
  if (v >= MIB) return `${(v / MIB).toFixed(v % MIB === 0 ? 0 : 1)} MiB`;
  if (v >= 1024) return `${(v / 1024).toFixed(v % 1024 === 0 ? 0 : 1)} KiB`;
  return `${v} bytes`;
}

// Runtime files the board could not read, skipped for their size, or could not save. The
// board state and the CLI Scorecard answer both carry them, so a number built from a
// missing file is never shown without saying so.
//
// An entry is a problem (level "warning") or a notice (level "info"). A problem that is not
// raised again is dropped after ten minutes and cannot be closed. A notice is one short
// line, with anything longer in `details`. It has no time limit: it stays until the person
// closes it or the board restarts.
export const dataWarnings = new Map();
const DATA_WARNING_TTL_MS = 10 * 60 * 1000;

export function noteDataWarning(file, kind, message, { level = 'warning', key = file, details = '' } = {}) {
  dataWarnings.set(key, { file, kind, level, message, details, atMs: Date.now() });
}

// Notices the person closed, by id. Kept in memory only: nothing about a close is written
// to any file, and a board that restarts starts with none closed.
const closedNotices = new Set();
const notSetUpNoticeRoots = new Set();
const activeAuditNotices = new Map();

export function registerAuditNotice(id, repoRoot, findingsFingerprint) {
  const cleanId = String(id || '');
  const cleanFp = String(findingsFingerprint || '');
  if (!/^[0-9a-f]{16}$/.test(cleanId) || !repoRoot || !cleanFp) return;
  activeAuditNotices.set(cleanId, {
    id: cleanId,
    repoRoot: String(repoRoot),
    findingsFingerprint: cleanFp,
  });
}

export function getAuditNoticeMeta(id) {
  return activeAuditNotices.get(String(id || '')) || null;
}

export function isAuditNoticeClosed(id) {
  return closedNotices.has(String(id || ''));
}

// The id of an entry: the same for the same kind and file, so it holds from one state
// answer to the next. The file is a path inside one project, so two projects never share
// an id.
function dataWarningId(w) {
  return createHash('sha256')
    .update(`${w?.kind || ''}\u0000${w?.file || ''}`)
    .digest('hex')
    .slice(0, 16);
}

// What the page gets for each entry. Closed notices are left out. Every list of warnings
// that reaches a state answer goes through here.
export function shapeDataWarnings(list) {
  const out = [];
  for (const w of Array.isArray(list) ? list : []) {
    if (!w || typeof w !== 'object') continue;
    const level = w.level || 'warning';
    const id = dataWarningId(w);
    if (level === 'info' && closedNotices.has(id)) continue;
    out.push({
      id,
      file: w.file,
      kind: w.kind,
      level,
      message: w.message,
      ...(w.details ? { details: w.details } : {}),
      closable: level === 'info',
    });
  }
  return out;
}

// Closes one notice for the life of this board process. Only a notice the board holds
// right now can be closed: a data problem's id, or an id nobody has, is refused.
export function closeDataNotice(id) {
  const wanted = String(id || '');
  if (!/^[0-9a-f]{16}$/.test(wanted)) return { ok: false, error: 'No such notice.' };
  if (closedNotices.has(wanted)) return { ok: true };
  if (activeAuditNotices.has(wanted)) {
    closedNotices.add(wanted);
    notifyStateInvalidated();
    return { ok: true };
  }
  const held = [...dataWarnings.values(), ...DEMO_DATA_NOTICES];
  for (const store of ledgerStores.values()) held.push(...store.warnings);
  for (const store of noticeStores) {
    const live = store.deref();
    if (live) held.push(...live.warnings);
    else noticeStores.delete(store);
  }
  for (const root of notSetUpNoticeRoots) {
    if (root && !runtimeStateDir(root)) held.push(notSetUpWarning(root));
  }
  const found = held.find((w) => (w.level || 'warning') === 'info' && dataWarningId(w) === wanted);
  if (!found) return { ok: false, error: 'No such notice.' };
  closedNotices.add(wanted);
  // A state answer kept for a moment must not bring the notice back.
  notifyStateInvalidated();
  return { ok: true };
}

// History stores that raised a notice, held weakly, so that the notice of a store no
// project registered can still be closed.
export const noticeStores = new Set();

export function clearDataWarning(file) {
  dataWarnings.delete(file);
}

const PROJECT_FILE_RE = /[\\/]\.agents[\\/]coordinator[\\/]/;

// Warnings for one project. A warning about a file inside a project shows for that project
// only. A warning about any other file, such as a swarm's message board, always shows.
// Pass the history store in use to add what it has to say.
export function getDataWarnings(
  repoRoot = '',
  store = null,
  { notSetUp = false, allowNotSetUp = true } = {}
) {
  const now = Date.now();
  const root = repoRoot ? `${resolve(String(repoRoot))}${sep}` : '';
  const out = [];
  const seen = new Set();
  const push = (w) => {
    const id = `${w.kind}\u0000${w.file}`;
    if (seen.has(id)) return;
    seen.add(id);
    out.push(...shapeDataWarnings([w]));
  };
  // A project with no place to save to: said when the caller asks for it, and always
  // while this process holds state for it that a restart would lose (unless suppressed
  // because the page's own project is already set up).
  if (allowNotSetUp && repoRoot && !runtimeStateDir(repoRoot)) {
    const resolvedRoot = resolve(String(repoRoot));
    const heldRows = ledgerStores.get(resolvedRoot)?.byKey.size || 0;
    const heldState = operatorStateCache.get(`memory:${repoRoot}`)?.state;
    const heldKeys = heldState
      ? ['pausedIssues', 'dismissedEscalations', 'promotedPitfalls', 'scorecardActions'].reduce(
          (n, name) => n + Object.keys(heldState[name] || {}).length,
          0
        )
      : 0;
    if (notSetUp || heldRows > 0 || heldKeys > 0) {
      notSetUpNoticeRoots.add(resolvedRoot);
      push(notSetUpWarning(repoRoot));
    }
  }
  for (const [key, w] of dataWarnings) {
    // The limit is for problems. A notice stays until it is closed.
    if (w.level !== 'info' && now - w.atMs > DATA_WARNING_TTL_MS) {
      dataWarnings.delete(key);
      continue;
    }
    if (PROJECT_FILE_RE.test(w.file) && (!root || !w.file.startsWith(root))) continue;
    push(w);
  }
  const stores = [];
  if (store) stores.push(store);
  const registered = root ? ledgerStores.get(resolve(String(repoRoot))) : null;
  if (registered && registered !== store) stores.push(registered);
  for (const st of stores) {
    for (const w of st.warnings) push(w);
  }
  out.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  return out;
}

export const OPERATOR_ACTION_DEDUP_MS = 120_000;
export const EFFECT_CHECK_MIN_MERGED_PRS = 5;

export function emptyOperatorState() {
  return {
    pausedIssues: {},
    dismissedEscalations: {},
    promotedPitfalls: {},
    scorecardActions: {},
  };
}

export function normalizeOperatorState(parsed) {
  const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
  const out = {
    ...obj(parsed),
    pausedIssues: obj(parsed?.pausedIssues),
    dismissedEscalations: obj(parsed?.dismissedEscalations),
    promotedPitfalls: obj(parsed?.promotedPitfalls),
    scorecardActions: obj(parsed?.scorecardActions),
  };
  const followups = parsed?.escalationFollowups;
  if (
    followups &&
    typeof followups === 'object' &&
    !Array.isArray(followups) &&
    Object.keys(followups).length > 0
  ) {
    out.escalationFollowups = followups;
  } else {
    delete out.escalationFollowups;
  }
  return out;
}

export function fileStamp(p) {
  const st = statOf(p);
  return st.size < 0 ? 'missing' : `${st.mtime}:${st.size}`;
}

// Operator state from before 0.5.0: the first old file that can be read. It was one file
// for every project on the machine, so it is never copied into a project as it is. See
// splitOldOperatorState for what is carried over.
function readLegacyOperatorState() {
  for (const dir of legacyDataDirs()) {
    const p = join(dir, OPERATOR_STATE_FILE_NAME);
    if (!existsSync(p)) continue;
    try {
      return { from: p, old: normalizeOperatorState(JSON.parse(readFileSync(p, 'utf-8'))) };
    } catch {
      // Try the next old place.
    }
  }
  return null;
}

// What of the old shared operator state belongs to one project.
//   Dismissed banners: a banner key is the swarm it was raised for, a colon and the rest.
//     It is carried over when that swarm is one of this project's (`swarmIds`), or is this
//     project's own local board, which is named after the project folder (`localId`).
//   Scorecard marks (lessons promoted, items acted on): never. Their keys name an area, a
//     cause or a latency item and no project, so a copied mark would show the same item as
//     done in every project that has that area.
//   Paused tickets: never. They are named by number alone, and a pause copied into the
//     wrong project would hold its work.
// Returns the state to carry over and the keys left out, by kind.
export function splitOldOperatorState(old, { swarmIds = new Set(), localId = '' } = {}) {
  const src = normalizeOperatorState(old);
  const carried = emptyOperatorState();
  const leftOut = {
    pausedIssues: Object.keys(src.pausedIssues),
    dismissedEscalations: [],
    promotedPitfalls: Object.keys(src.promotedPitfalls),
    scorecardActions: Object.keys(src.scorecardActions),
  };
  for (const [key, value] of Object.entries(src.dismissedEscalations)) {
    const at = String(key).indexOf(':');
    const owner = at > 0 ? String(key).slice(0, at) : '';
    if (owner && (swarmIds.has(owner) || (localId && owner === localId))) {
      carried.dismissedEscalations[key] = value;
    } else {
      leftOut.dismissedEscalations.push(key);
    }
  }
  return { carried, leftOut };
}

// The native swarms whose project is this folder, by id, and the live ones that have no
// known project yet. One of those may turn out to be this project's.
function swarmsForOldState(root) {
  const ids = new Set();
  const unplacedLive = new Set();
  const boardFiles = [];
  try {
    for (const s of swarmLister ? swarmLister() : []) {
      if (!s || s.isLocalBoard) continue;
      if (s.repoRoot) {
        if (s.repoRoot === root) {
          ids.add(s.id);
          if (s.boardPath) boardFiles.push(s.boardPath);
        }
      } else if (s.isLive !== false && !s.isArchived) {
        unplacedLive.add(s.id);
      }
    }
  } catch {
    // With no list of swarms, no banner can be tied to one.
  }
  return { ids, unplacedLive, boardFiles };
}

// When the first record in a file of board messages was made, in milliseconds.
//   null      the file is not there, or is empty: no records
//   NaN       the file is there but no time can be read from it
function firstRecordMs(file) {
  let text;
  try {
    if (!existsSync(file)) return null;
    text = readFileSync(file, 'utf-8');
  } catch {
    return Number.NaN;
  }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      const at = parseBoardTimeMs(row?.ts || row?.at || row?.time || row?.timestamp || '');
      if (at > 0) return at;
    } catch {
      // Try the next line.
    }
  }
  return text.trim() ? Number.NaN : null;
}

// True when this project has swarm records from before the old shared file was last
// written: one of its native swarms, or its own local board, was already there. Only then
// can something the old file holds, and that could not be tied to a project, have been
// this project's. A file that is there but cannot be dated counts as older: the notice is
// then shown, not withheld.
function hasSwarmRecordsOlderThan(root, oldFileMs, boardFiles) {
  if (!(oldFileMs > 0)) return true;
  const runtime = join(root, '.agents', 'coordinator', 'runtime');
  const files = [
    ...boardFiles,
    join(runtime, 'board.jsonl'),
    join(runtime, 'archive.jsonl'),
    join(runtime, 'transitions.jsonl'),
  ];
  for (const file of files) {
    const at = firstRecordMs(file);
    if (at === null) continue;
    if (Number.isNaN(at) || at < oldFileMs) return true;
  }
  return false;
}

// The carry-over happens once for each project. That it was done is kept beside the old
// file, in the board's own data folder, so that it holds when the project has no state
// file of its own and when that file is deleted later. A project is named by its real
// folder, so a link to it is the same project.
export const OLD_STATE_RECORD_FILE_NAME = 'operator_state_carried_over.json';
const oldStateProjectKey = (repoRoot) => safeRealpath(resolve(String(repoRoot)));

function readOldStateRecord(from) {
  try {
    const parsed = JSON.parse(readFileSync(join(dirname(from), OLD_STATE_RECORD_FILE_NAME), 'utf-8'));
    const projects = parsed?.projects;
    return projects && typeof projects === 'object' && !Array.isArray(projects) ? projects : {};
  } catch {
    return {};
  }
}

function recordOldStateCarried(from, repoRoot, counts) {
  try {
    const projects = readOldStateRecord(from);
    projects[oldStateProjectKey(repoRoot)] = { at: new Date().toISOString(), ...counts };
    writeFileAtomicSync(
      join(dirname(from), OLD_STATE_RECORD_FILE_NAME),
      `${JSON.stringify({ projects }, null, 2)}\n`
    );
    return true;
  } catch {
    // Not recorded: the old file is looked at again next time, with the same result.
    return false;
  }
}

// A project that already has a state file gets nothing more from the old file, now or
// after its file is deleted. Its file is left exactly as it is.
function settleOldStateFor(repoRoot) {
  const legacy = readLegacyOperatorState();
  if (!legacy || readOldStateRecord(legacy.from)[oldStateProjectKey(repoRoot)]) return;
  recordOldStateCarried(legacy.from, repoRoot, { hadStateFile: true });
}

// Reads the old shared state for a project whose own file is missing.
//   state     what to use for the project, or null when nothing is carried over
//   waiting   true while a live swarm named in the old file has no known project yet:
//             nothing is saved, recorded or said, and the next read looks again
// With `save` off the caller saves the state itself, together with what it adds.
function carryOverOldOperatorState(repoRoot, p, cacheKey, stamp, { save = true } = {}) {
  const legacy = readLegacyOperatorState();
  if (!legacy) return { state: null, waiting: false };
  const root = oldStateProjectKey(repoRoot);
  if (readOldStateRecord(legacy.from)[root]) return { state: null, waiting: false };
  const { ids, unplacedLive, boardFiles } = swarmsForOldState(root);
  const { carried, leftOut } = splitOldOperatorState(legacy.old, {
    swarmIds: ids,
    localId: `local-${basename(root)}`,
  });
  const carriedBanners = Object.keys(carried.dismissedEscalations).length;
  const hasOwn = carriedBanners > 0;
  const waiting = leftOut.dismissedEscalations.some((key) => {
    const at = String(key).indexOf(':');
    return at > 0 && unplacedLive.has(String(key).slice(0, at));
  });
  if (waiting) return { state: hasOwn ? carried : null, waiting: true };
  const leftBanners = leftOut.dismissedEscalations.length;
  const leftMarks = leftOut.promotedPitfalls.length + leftOut.scorecardActions.length;
  // The project's file is written only when there is something of its own to save.
  if (hasOwn && save) {
    operatorStateCache.set(cacheKey, { state: carried, stamp });
    if (!saveOperatorState(repoRoot, carried)) return { state: carried, waiting: false };
  }
  recordOldStateCarried(legacy.from, repoRoot, {
    carriedBanners,
    leftBanners,
    leftMarks,
    leftPauses: leftOut.pausedIssues.length,
  });
  // Paused tickets are always reported, with their numbers: the person may need to pause
  // them again.
  if (leftOut.pausedIssues.length > 0) {
    noteDataWarning(
      p,
      'paused_not_carried',
      `Paused tickets saved by an older version were not carried over: ${leftOut.pausedIssues
        .map((n) => `#${n}`)
        .join(', ')}. Pause them again here if they should still be held.`,
      {
        level: 'info',
        key: `${p}#paused`,
        details: `The old file does not say which project a paused ticket belongs to. Old file: ${legacy.from}`,
      }
    );
  }
  // Banners and marks that were left out are reported only where they may have been this
  // project's: something of its own was carried over, or it had swarm records before the
  // old file was last written. A project that came later has nothing to do about them.
  let oldFileMs = 0;
  try {
    oldFileMs = statSync(legacy.from).mtimeMs;
  } catch {
    // Not datable: treated as newer than every record.
  }
  if (
    leftBanners + leftMarks > 0 &&
    (carriedBanners > 0 || hasSwarmRecordsOlderThan(root, oldFileMs, boardFiles))
  ) {
    const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
    noteDataWarning(
      p,
      'old_state_not_carried',
      'Some dismissed banners and Scorecard marks saved by an older version were not carried over to this project.',
      {
        level: 'info',
        key: `${p}#old_state`,
        details: `Operator state saved by an older version was one file for every project. ${plural(carriedBanners, 'dismissed banner')} ${carriedBanners === 1 ? 'was' : 'were'} carried over to this project. Left out, because the old file does not tie them to this project: ${plural(leftBanners, 'dismissed banner')} and ${plural(leftMarks, 'Scorecard mark')}. Dismiss a banner again here if it comes back. Old file: ${legacy.from}`,
      }
    );
  }
  return { state: hasOwn ? carried : null, waiting: false };
}

// Showcase Mode keeps its clicks here, apart from any project's saved state.
export const demoOperatorState = emptyOperatorState();
export const demoSettingsState = {
  repo: JSON.parse(JSON.stringify(DEMO_SETTINGS_REPO_LAYER)),
  local: JSON.parse(JSON.stringify(DEMO_SETTINGS_LOCAL_LAYER)),
};
const operatorStateCache = new Map();

export function resetDemoOperatorState() {
  demoOperatorState.pausedIssues = {};
  demoOperatorState.dismissedEscalations = {};
  demoOperatorState.promotedPitfalls = {};
  demoOperatorState.scorecardActions = {};
  delete demoOperatorState.escalationFollowups;
  demoSettingsState.repo = JSON.parse(JSON.stringify(DEMO_SETTINGS_REPO_LAYER));
  demoSettingsState.local = JSON.parse(JSON.stringify(DEMO_SETTINGS_LOCAL_LAYER));
  // The demo's notice is open again as well.
  for (const w of DEMO_DATA_NOTICES) closedNotices.delete(dataWarningId(w));
  notifyStateInvalidated();
}

// The operator state of one project: paused tickets, dismissed banners and Scorecard items
// already acted on. It is read again whenever the file changes, so the CLI and a second
// board see what this one saved. With no project it lives in memory only.
// While the command-line Scorecard runs, the carry-over of old shared state is off: that
// command reads what is there and leaves the one-time carry-over, and its note, to the
// board, where a person sees the note.
let oldStateCarryOverOn = true;
export function getOldStateCarryOverOn() {
  return oldStateCarryOverOn;
}
export function setOldStateCarryOverOn(value) {
  oldStateCarryOverOn = Boolean(value);
}
export function loadOperatorState(repoRoot = '', { carryOver = oldStateCarryOverOn } = {}) {
  const state = loadOperatorStateOf(repoRoot, { carryOver });
  operatorStateOwner.set(state, operatorStateKey(repoRoot));
  return state;
}

// Which project each state object was read for. A state is only ever saved back there.
const operatorStateOwner = new WeakMap();
function operatorStateKey(repoRoot) {
  return operatorStatePathForRepo(repoRoot) || `memory:${repoRoot || ''}`;
}

function loadOperatorStateOf(repoRoot = '', { carryOver = true } = {}) {
  const p = operatorStatePathForRepo(repoRoot);
  const cacheKey = p || `memory:${repoRoot || ''}`;
  const hit = operatorStateCache.get(cacheKey);
  if (!p) {
    if (hit) return hit.state;
    const state = emptyOperatorState();
    operatorStateCache.set(cacheKey, { state, stamp: 'memory' });
    return state;
  }
  const stamp = fileStamp(p);
  if (hit && hit.stamp === stamp) {
    // Still broken: keep saying so for as long as it is.
    if (hit.unreadable) noteDataWarning(p, 'unreadable', hit.unreadable);
    return hit.state;
  }
  let state = emptyOperatorState();
  let unreadable = '';
  // What was changed in memory before the project was set up moves into its file. A
  // project that was only read while it was not set up has nothing to move, and is
  // treated like any other below.
  const memoryKey = `memory:${repoRoot || ''}`;
  const held = operatorStateCache.get(memoryKey);
  const STATE_KINDS = ['pausedIssues', 'dismissedEscalations', 'promotedPitfalls', 'scorecardActions'];
  if (held && !hit) {
    operatorStateCache.delete(memoryKey);
    const heldKeys = STATE_KINDS.reduce((n, name) => n + Object.keys(held.state?.[name] || {}).length, 0);
    if (heldKeys > 0) {
      if (stamp !== 'missing') {
        try {
          state = normalizeOperatorState(JSON.parse(readFileSync(p, 'utf-8')));
        } catch (err) {
          unreadable = `${OPERATOR_STATE_FILE_NAME} could not be read (${err?.code || err?.message || err}), so paused tickets and dismissed banners are not applied: ${p}`;
        }
      } else if (carryOver) {
        // Its own banners from the old shared file come first, then what was held.
        const old = carryOverOldOperatorState(repoRoot, p, cacheKey, stamp, { save: false });
        if (old.state) state = old.state;
      }
      for (const name of STATE_KINDS) {
        state[name] = { ...state[name], ...held.state[name] };
      }
      operatorStateCache.set(cacheKey, { state, stamp, unreadable });
      saveOperatorState(repoRoot, state);
      return state;
    }
  }
  if (stamp === 'missing') {
    clearDataWarning(p);
    if (!carryOver) return state;
    // A plain read never creates the file. Old shared state is looked at once, and only
    // what belongs to this project is carried over.
    const old = carryOverOldOperatorState(repoRoot, p, cacheKey, stamp);
    if (old.waiting) return old.state || state;
    if (old.state) return old.state;
  } else {
    if (carryOver) settleOldStateFor(repoRoot);
    try {
      state = normalizeOperatorState(JSON.parse(readFileSync(p, 'utf-8')));
      clearDataWarning(p);
    } catch (err) {
      unreadable = `${OPERATOR_STATE_FILE_NAME} could not be read (${err?.code || err?.message || err}), so paused tickets and dismissed banners are not applied: ${p}`;
      noteDataWarning(p, 'unreadable', unreadable);
    }
  }
  operatorStateCache.set(cacheKey, { state, stamp, unreadable });
  return state;
}

// Action records the CLI wrote since this copy was read are kept: for each record the
// newer of the two wins, and a record this copy never had is taken from the file. The
// CLI changes nothing else in the file. For the records named in `ownActions` this copy
// is the authority: present here they are kept, absent here they are removed.
function mergeActionRecordsFromDisk(p, st, dropActions = []) {
  let disk = null;
  try {
    disk = existsSync(p) ? JSON.parse(readFileSync(p, 'utf-8')) : null;
  } catch {
    return;
  }
  const theirs = disk?.scorecardActions;
  if (!theirs || typeof theirs !== 'object' || Array.isArray(theirs)) return;
  if (!st.scorecardActions || typeof st.scorecardActions !== 'object') st.scorecardActions = {};
  const dropped = new Set(dropActions);
  const when = (rec) =>
    Number(rec?.updatedAtMs) ||
    Date.parse(String(rec?.updatedAt || rec?.requestedAt || '')) ||
    0;
  for (const [id, rec] of Object.entries(theirs)) {
    if (dropped.has(id) || !rec || typeof rec !== 'object') continue;
    const mine = st.scorecardActions[id];
    if (!mine || when(rec) > when(mine)) st.scorecardActions[id] = rec;
  }
}

export function saveOperatorState(repoRoot, st, { ownActions: dropActions = [] } = {}) {
  const p = operatorStatePathForRepo(repoRoot);
  const cacheKey = p || `memory:${repoRoot || ''}`;
  // State read for one project is never saved into another, whoever asks.
  const owner = st && typeof st === 'object' ? operatorStateOwner.get(st) : undefined;
  const ownerIsHere = owner === undefined || owner === cacheKey || owner === `memory:${repoRoot || ''}`;
  if (!ownerIsHere) {
    noteDataWarning(
      p || String(repoRoot || ''),
      'foreign_state',
      `Operator state that belongs to another project was not saved here. Nothing was changed: ${p || repoRoot}`
    );
    return false;
  }
  if (st && typeof st === 'object') operatorStateOwner.set(st, cacheKey);
  if (!p) {
    operatorStateCache.set(cacheKey, { state: st, stamp: 'memory' });
    return false;
  }
  try {
    ensureStateDir(dirname(p));
    if (!operatorStateCache.get(cacheKey)?.unreadable) {
      mergeActionRecordsFromDisk(p, st, dropActions);
    }
    if (operatorStateCache.get(cacheKey)?.unreadable && existsSync(p)) {
      // What is there could not be read. Keep it beside the new file instead of losing it.
      copyFileSync(p, `${p}.unreadable.bak`);
    }
    writeFileAtomicSync(p, `${JSON.stringify(st, null, 2)}\n`);
    clearDataWarning(p);
    operatorStateCache.set(cacheKey, { state: st, stamp: fileStamp(p) });
    return true;
  } catch (err) {
    noteDataWarning(
      p,
      'write_failed',
      `${OPERATOR_STATE_FILE_NAME} could not be saved (${err?.code || err?.message || err}); this change is lost when the board restarts: ${p}`
    );
    operatorStateCache.set(cacheKey, {
      state: st,
      stamp: fileStamp(p),
      unreadable: operatorStateCache.get(cacheKey)?.unreadable || '',
    });
    return false;
  }
}

export function syncOperatorStateCacheAfterRemoval(repoRoot) {
  const p = operatorStatePathForRepo(repoRoot);
  if (!p) return;
  const hit = operatorStateCache.get(p);
  const stamp = fileStamp(p);
  if (stamp === 'missing') {
    if (hit?.state) {
      hit.state.pausedIssues = {};
      hit.state.dismissedEscalations = {};
      hit.state.promotedPitfalls = {};
      hit.state.scorecardActions = {};
      delete hit.state.dismissedAuditFingerprint;
      delete hit.state.escalationFollowups;
      hit.stamp = 'missing';
      hit.unreadable = '';
    } else {
      operatorStateCache.delete(p);
    }
    return;
  }
  try {
    const fresh = normalizeOperatorState(JSON.parse(readFileSync(p, 'utf-8')));
    if (hit?.state) {
      hit.state.pausedIssues = fresh.pausedIssues;
      hit.state.dismissedEscalations = fresh.dismissedEscalations;
      hit.state.promotedPitfalls = fresh.promotedPitfalls;
      hit.state.scorecardActions = fresh.scorecardActions;
      if (typeof fresh.dismissedAuditFingerprint === 'string' && fresh.dismissedAuditFingerprint) {
        hit.state.dismissedAuditFingerprint = fresh.dismissedAuditFingerprint;
      } else {
        delete hit.state.dismissedAuditFingerprint;
      }
      if (
        fresh.escalationFollowups &&
        typeof fresh.escalationFollowups === 'object' &&
        !Array.isArray(fresh.escalationFollowups) &&
        Object.keys(fresh.escalationFollowups).length > 0
      ) {
        hit.state.escalationFollowups = fresh.escalationFollowups;
      } else {
        delete hit.state.escalationFollowups;
      }
      hit.stamp = stamp;
      hit.unreadable = '';
      operatorStateOwner.set(hit.state, p);
    } else {
      operatorStateOwner.set(fresh, p);
      operatorStateCache.set(p, { state: fresh, stamp, unreadable: '' });
    }
    clearDataWarning(p);
  } catch {
    operatorStateCache.delete(p);
  }
}

const projectStoreLocks = new Map();

export function withProjectStoreLock(repoRoot, fn) {
  const key = repoRoot ? safeRealpath(resolve(String(repoRoot))) : '__none__';
  const prev = projectStoreLocks.get(key) || Promise.resolve();
  const run = prev.then(() => fn());
  const tail = run.catch(() => {});
  projectStoreLocks.set(key, tail);
  tail.finally(() => {
    if (projectStoreLocks.get(key) === tail) {
      projectStoreLocks.delete(key);
    }
  });
  return run;
}

const FENCE_LINE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const ISSUE_RANGE_TAIL_RE = /^\s*(?:[-\u2013\u2014]|\.\.)\s*[`'"]?#\d/;
const ISSUE_REF_ATOM = "[`'\"]?#\\d{1,6}[`'\"]?\\b(?!\\s*(?:[-\\u2013\\u2014]|\\.\\.)\\s*[`'\"]?#\\d)";
const EXPLICIT_CLOSING_CLAUSE_RE = new RegExp(
  `\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\\s+${ISSUE_REF_ATOM}(?:\\s*(?:,|and|&|\\/|\\+)\\s*(?:(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\\s+)?${ISSUE_REF_ATOM})*`,
  'gi'
);

export function extractSanitizedClosingIssues(text, excludePrNum = 0) {
  const skip = Number(excludePrNum) || 0;
  const out = [];
  const seen = new Set();
  for (const clause of stripMarkdownCode(text).matchAll(EXPLICIT_CLOSING_CLAUSE_RE)) {
    for (const m of clause[0].matchAll(/#(\d{1,6})\b/g)) {
      const n = Number(m[1]);
      if (Number.isInteger(n) && n > 0 && n !== skip && !seen.has(n)) {
        seen.add(n);
        out.push(n);
      }
    }
  }
  return out;
}

function stripInlineCodeSpans(paragraph) {
  let out = '';
  let pos = 0;
  const n = paragraph.length;
  while (pos < n) {
    const tick = paragraph.indexOf('`', pos);
    if (tick < 0) {
      out += paragraph.slice(pos);
      break;
    }
    out += paragraph.slice(pos, tick);
    let endTick = tick;
    while (endTick < n && paragraph[endTick] === '`') endTick += 1;
    const delim = paragraph.slice(tick, endTick);
    let close = paragraph.indexOf(delim, endTick);
    while (
      close >= 0 &&
      ((close > endTick && paragraph[close - 1] === '`') ||
        (close + delim.length < n && paragraph[close + delim.length] === '`'))
    ) {
      close = paragraph.indexOf(delim, close + delim.length);
    }
    if (close < 0) {
      out += delim;
      pos = endTick;
    } else {
      const inner = paragraph.slice(endTick, close).trim();
      out += /^#\d{1,6}$/.test(inner) ? inner : ' ';
      pos = close + delim.length;
    }
  }
  return out;
}

export function stripMarkdownCode(text) {
  const raw = String(text || '');
  if (!raw) return '';
  let fenceChar = '';
  let fenceLen = 0;
  const paragraphs = [[]];
  for (const line of raw.replace(/\r\n/g, '\n').split('\n')) {
    const m = FENCE_LINE_RE.exec(line);
    if (fenceChar) {
      if (
        m &&
        m[1][0] === fenceChar &&
        m[1].length >= fenceLen &&
        !String(m[2] || '').trim()
      ) {
        fenceChar = '';
        fenceLen = 0;
      }
      continue;
    }
    if (m && !(m[1][0] === '`' && String(m[2] || '').includes('`'))) {
      fenceChar = m[1][0];
      fenceLen = m[1].length;
      paragraphs.push([]);
      continue;
    }
    if (!line.trim()) {
      if (paragraphs[paragraphs.length - 1].length > 0) paragraphs.push([]);
      continue;
    }
    paragraphs[paragraphs.length - 1].push(line);
  }
  return paragraphs
    .filter((p) => p.length > 0)
    .map((p) => stripInlineCodeSpans(p.join('\n')))
    .join('\n\n');
}

export function prioritizePrIssues(candidates, pr = {}) {
  const list = Array.isArray(candidates) ? candidates : [];
  if (list.length <= 1 || !pr || typeof pr !== 'object') return list;
  const candSet = new Set(list);
  const preferred = [];
  const prefSeen = new Set();
  const addPref = (n) => {
    if (candSet.has(n) && !prefSeen.has(n)) {
      prefSeen.add(n);
      preferred.push(n);
    }
  };
  const branch = String(pr.head_branch || pr.headRefName || '').trim();
  const mBranch =
    /^(?:refs\/heads\/)?(?:[a-z][a-z0-9._-]*\/|(?:dev|test-rev|adv-(?:re)?rev)-)(\d{1,6})(?:[-/]|$)/i.exec(
      branch
    );
  if (mBranch) addPref(Number(mBranch[1]));
  const cleanTitle = stripMarkdownCode(pr.title || '');
  const titleRefRe = /#(\d{1,6})\b/g;
  let tm;
  while ((tm = titleRefRe.exec(cleanTitle)) !== null) {
    const tail = cleanTitle.slice(tm.index + tm[0].length);
    if (!ISSUE_RANGE_TAIL_RE.test(tail)) addPref(Number(tm[1]));
  }
  if (preferred.length === 0) return list;
  return [...preferred, ...list.filter((n) => !prefSeen.has(n))];
}

// ---------------------------------------------------------------------------
// Path Canonicalization & Stated Working Folder Classification (#286 / #287)
// ---------------------------------------------------------------------------

export const HOST_DATA_NAME_RE = /\/(?:\.gemini|\.antigravity)\b/;
export const IGNORED_GENERAL_NON_HOST_SEG_RE =
  /\/(?:memory|\.local\/bin|\.cache|node_modules)\b|^\/google\/bin\//;
export const IGNORED_SYSTEM_BIN_RE = /^\/(?:usr\/(?:local\/)?s?bin|s?bin|opt\/homebrew\/s?bin)\//;

const QUOTED_OR_TOKEN = `(?:"([^"\\r\\n]+)"|'([^'\\r\\n]+)'|\`([^\`\\r\\n]+)\`|['"\`(\\[]?([^\\s"'\`):,;<>\\]]+))`;
const ABS_PATH_PREFIX =
  '(?:~\\/|\\/(?:usr|home|Users|var|opt|tmp|private|workspace|workspaces|mnt|Volumes)\\/)';
const NON_FILE_URL_RE = /\b(?!file:)[a-z][a-z0-9+.-]*:\/\/[^\s"'`<>)\]]+/gi;
const FILE_URI_RE =
  /(?:"(file:\/\/[^"\r\n]+)"|'(file:\/\/[^'\r\n]+)'|`(file:\/\/[^`\r\n]+)`|\b(file:\/\/[^\s"'`),;<>\]]+))/gi;

export const STATED_WORK_PRIORITY_PATTERNS = [
  new RegExp(`WORKSPACE_PATH\\*{0,2}:\\*{0,2}\\s*${QUOTED_OR_TOKEN}`, 'g'),
  new RegExp(`--repo(?:-dir)?[=\\s]+${QUOTED_OR_TOKEN}`, 'g'),
  /(?:^|[\s"'`(\[=])((?:~\/|\/)[^\s"'`):,;<>\]]+?\/\.coord-worktrees\/[^\s/"'`):,;<>\]]+)/g,
];

export const GENERAL_ABS_PATH_RE = new RegExp(
  `(?:"(${ABS_PATH_PREFIX}[^"\\r\\n]+)"|'(${ABS_PATH_PREFIX}[^'\\r\\n]+)'|\`(${ABS_PATH_PREFIX}[^\`\\r\\n]+)\`|(?:^|[\\s(\\[=])(${ABS_PATH_PREFIX}[^\\s"'\`):,;<>\\]]+))`,
  'g'
);

export function matchCapturedPath(m) {
  if (!m) return '';
  return m[1] || m[2] || m[3] || m[4] || '';
}

export function extractGeneralPathsFromText(rawText) {
  const txt = String(rawText || '');
  if (!txt) return [];
  const out = [];
  // Strip whole non-file URL tokens (including query strings like ?next=/workspace/docs) first.
  const withoutWebUrls = txt.replace(NON_FILE_URL_RE, ' ');
  // Preserve local file:// URIs before general token scanning.
  FILE_URI_RE.lastIndex = 0;
  const withoutFileUris = withoutWebUrls.replace(FILE_URI_RE, (...args) => {
    const uri = args[1] || args[2] || args[3] || args[4] || '';
    if (uri) {
      try {
        const fsPath = fileURLToPath(uri);
        if (fsPath && isAbsolute(fsPath)) out.push(fsPath);
      } catch {
        // ignore malformed file:// URI
      }
    }
    return ' ';
  });
  GENERAL_ABS_PATH_RE.lastIndex = 0;
  let m;
  while ((m = GENERAL_ABS_PATH_RE.exec(withoutFileUris)) !== null) {
    const cand = cleanCandidateFsPath(matchCapturedPath(m));
    if (cand && isAbsolute(cand)) out.push(cand);
  }
  return out;
}

export function extractToolCallPath(tc) {
  const args = tc?.args && typeof tc.args === 'object' ? tc.args : null;
  if (!args) return '';
  const raw = args.Path ?? args.AbsolutePath ?? args.TargetFile ?? args.Cwd ?? '';
  if (typeof raw !== 'string') return '';
  let s = raw.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      s = String(JSON.parse(s));
    } catch {
      s = s.slice(1, -1);
    }
  }
  return s.startsWith('/') ? s : '';
}

export const MAX_TRANSCRIPT_HINTED_PATHS = 4096;

export function accumulateStepHintedPaths(step, targetSet, maxPaths = MAX_TRANSCRIPT_HINTED_PATHS) {
  if (!step || step.type !== 'PLANNER_RESPONSE' || !(targetSet instanceof Set)) return false;
  const tcs = Array.isArray(step.tool_calls) ? step.tool_calls : [];
  let truncated = false;
  for (const tc of tcs) {
    const p = extractToolCallPath(tc);
    if (!p || targetSet.has(p)) continue;
    if (targetSet.size < maxPaths) {
      targetSet.add(p);
    } else {
      truncated = true;
    }
  }
  return truncated;
}

export function realizeExistingPrefix(p) {
  let cur = resolve(String(p || ''));
  const tail = [];
  while (!existsSync(cur) && cur !== dirname(cur)) {
    tail.unshift(basename(cur));
    cur = dirname(cur);
  }
  const realBase = safeRealpath(cur);
  return tail.length > 0 ? join(realBase, ...tail) : realBase;
}

export function cleanCandidateFsPath(rawPath) {
  let s = String(rawPath || '').trim();
  if (!s) return '';
  s = s.replace(/^['"`(\[]+/, '').replace(/['"`)\],;:>]+$/, '');
  while (s.endsWith('.') && !s.endsWith('..') && !s.endsWith('/.git')) {
    s = s.slice(0, -1);
  }
  if (s === '~') return HOME;
  if (s.startsWith('~/')) return join(HOME, s.slice(2));
  if (/^file:\/\//i.test(s)) {
    try {
      return fileURLToPath(s);
    } catch {
      return '';
    }
  }
  return s;
}

export function allAppDataRoots(extraAppDataDirs = null) {
  const homeNorm = resolve(HOME);
  const homeReal = safeRealpath(homeNorm);
  const isHomeOrAncestor = (dir) => {
    const r = resolve(String(dir || ''));
    const real = safeRealpath(r);
    return (
      !r ||
      r === dirname(r) ||
      r === homeNorm ||
      real === homeReal ||
      homeNorm.startsWith(`${r}${sep}`) ||
      homeReal.startsWith(`${real}${sep}`)
    );
  };
  const out = [];
  const add = (dir) => {
    if (!dir || isHomeOrAncestor(dir)) return;
    for (const candidate of [resolve(String(dir)), safeRealpath(resolve(String(dir)))]) {
      if (candidate && !isHomeOrAncestor(candidate) && !out.includes(candidate)) out.push(candidate);
    }
  };
  for (const d of findAppDataDirs()) add(d);
  if (process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR) {
    add(process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR);
  }
  if (Array.isArray(extraAppDataDirs)) {
    for (const d of extraAppDataDirs) add(d);
  }
  return out;
}

export function isPathInsideAny(targetPath, dirs) {
  if (!targetPath || !Array.isArray(dirs) || dirs.length === 0) return false;
  const resolved = resolve(String(targetPath));
  const real = realizeExistingPrefix(resolved);
  for (const base of dirs) {
    if (
      resolved === base ||
      resolved.startsWith(`${base}${sep}`) ||
      real === base ||
      real.startsWith(`${base}${sep}`)
    ) {
      return true;
    }
  }
  return false;
}

export function isAppDataPath(targetPath, extraAppDataDirs = null) {
  return isPathInsideAny(targetPath, allAppDataRoots(extraAppDataDirs));
}

export function isUnderAppWorktrees(targetPath, extraAppDataDirs = null) {
  const dirs = allAppDataRoots(extraAppDataDirs).map((d) => join(d, 'worktrees'));
  return isPathInsideAny(targetPath, dirs);
}

export function extractStatedWorkPathsFromBoardMsgs(boardMsgs = []) {
  const seen = new Set();
  const out = [];
  const push = (raw) => {
    const cand = cleanCandidateFsPath(raw);
    if (!cand || !isAbsolute(cand) || seen.has(cand)) return;
    seen.add(cand);
    out.push(cand);
  };
  for (let i = boardMsgs.length - 1; i >= 0; i--) {
    const txt = String(boardMsgs[i]?.text || '');
    if (!txt) continue;
    for (const re of STATED_WORK_PRIORITY_PATTERNS) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(txt)) !== null) push(matchCapturedPath(m));
    }
    for (const cand of extractGeneralPathsFromText(txt)) {
      if (IGNORED_GENERAL_NON_HOST_SEG_RE.test(cand) || IGNORED_SYSTEM_BIN_RE.test(cand)) {
        continue;
      }
      push(cand);
    }
  }
  return out;
}

export function extractStatedWorkPathsFromTranscript(tr) {
  const candidates =
    Array.isArray(tr?.allHintedPaths) && tr.allHintedPaths.length > 0
      ? tr.allHintedPaths
      : Array.isArray(tr?.hintedPaths) && tr.hintedPaths.length > 0
      ? tr.hintedPaths
      : tr?.hintedPath
      ? [tr.hintedPath]
      : [];
  const out = [];
  for (const raw of candidates) {
    const cand = cleanCandidateFsPath(raw);
    if (
      !cand ||
      !isAbsolute(cand) ||
      IGNORED_GENERAL_NON_HOST_SEG_RE.test(cand) ||
      IGNORED_SYSTEM_BIN_RE.test(cand)
    ) {
      continue;
    }
    if (!out.includes(cand)) out.push(cand);
  }
  return out;
}

export function listProjectWorktreeRoots(projectRoot) {
  if (!projectRoot) return [];
  const resolvedRoot = resolve(String(projectRoot));
  const realRoot = safeRealpath(resolvedRoot);
  const dirs = [];
  const add = (dir) => {
    if (!dir) return;
    for (const cand of [resolve(dir), realizeExistingPrefix(dir)]) {
      if (cand && !dirs.includes(cand)) dirs.push(cand);
    }
  };
  add(resolvedRoot);
  add(realRoot);
  const wtMetaDir = join(realRoot, '.git', 'worktrees');
  if (existsSync(wtMetaDir)) {
    try {
      for (const name of readdirSync(wtMetaDir)) {
        const gitdirFile = join(wtMetaDir, name, 'gitdir');
        if (!existsSync(gitdirFile)) continue;
        try {
          const raw = readFileSync(gitdirFile, 'utf-8').trim();
          if (!raw) continue;
          const gitFile = isAbsolute(raw) ? raw : resolve(join(wtMetaDir, name), raw);
          add(dirname(gitFile));
        } catch {
          // ignore unreadable worktree metadata
        }
      }
    } catch {
      // ignore unreadable .git/worktrees
    }
  }
  return dirs;
}

export function evaluateStatedWorkPathsForProject(
  statedPaths = [],
  projectRoot = '',
  { appDataDirs = null, pluginDirs = null, resolveGitRoot = null } = {}
) {
  if (!projectRoot || !Array.isArray(statedPaths) || statedPaths.length === 0) {
    return { hasStatedWorkPath: false, matchesProject: false, workingElsewhere: false };
  }
  const projectRoots = listProjectWorktreeRoots(projectRoot);
  const hostResolved = resolve(String(projectRoot));
  const hostReal = safeRealpath(hostResolved);
  const pluginList = Array.isArray(pluginDirs) ? pluginDirs : [];
  let externalCount = 0;

  for (const raw of statedPaths) {
    const cand = cleanCandidateFsPath(raw);
    if (!cand || !isAbsolute(cand)) continue;
    if (isPathInsideAny(cand, projectRoots)) {
      return { hasStatedWorkPath: true, matchesProject: true, workingElsewhere: false };
    }
    if (typeof resolveGitRoot === 'function') {
      const gitRoot = resolveGitRoot(cand);
      if (gitRoot && (gitRoot === hostReal || gitRoot === hostResolved)) {
        return { hasStatedWorkPath: true, matchesProject: true, workingElsewhere: false };
      }
    }
    const candReal = realizeExistingPrefix(cand);
    if (
      HOST_DATA_NAME_RE.test(cand) ||
      HOST_DATA_NAME_RE.test(candReal) ||
      isAppDataPath(cand, appDataDirs)
    ) {
      continue;
    }
    if (pluginList.length > 0 && isPathInsideAny(cand, pluginList)) {
      continue;
    }
    if (IGNORED_GENERAL_NON_HOST_SEG_RE.test(cand) || IGNORED_SYSTEM_BIN_RE.test(cand)) {
      continue;
    }
    externalCount += 1;
  }

  return externalCount > 0
    ? { hasStatedWorkPath: true, matchesProject: false, workingElsewhere: true }
    : { hasStatedWorkPath: false, matchesProject: false, workingElsewhere: false };
}

const STREAM_JSONL_CHUNK_BYTES = 256 * 1024;

export function accumulateStepTokenFields(step, target) {
  if (!step || typeof step !== 'object' || Array.isArray(step)) return;
  let saw = false;
  for (const field of ['input_tokens', 'output_tokens', 'cache_read_tokens']) {
    const val = step[field];
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
      target[field] += val;
      saw = true;
    }
  }
  if (saw) target.hasTokenFields = true;
}

export function readPrefixFingerprint(fd, byteLen) {
  const len = Math.min(256, Math.max(0, Number(byteLen) || 0));
  if (len <= 0) return '';
  const buf = Buffer.allocUnsafe(len);
  const n = readSync(fd, buf, 0, len, 0);
  return createHash('sha256').update(buf.subarray(0, n)).digest('hex');
}

export function parseJsonObjectLineBuf(lineBuf) {
  if (!lineBuf || lineBuf.length === 0) return null;
  const text = lineBuf.toString('utf-8').trim();
  if (!text) return null;
  try {
    const obj = JSON.parse(text);
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : null;
  } catch {
    return null;
  }
}

export function scanJsonLinesFromOffsetSync(
  fd,
  startOffset,
  size,
  onCommittedLine,
  onTailLine,
  onSkippedLine = null
) {
  const buf = Buffer.allocUnsafe(STREAM_JSONL_CHUNK_BYTES);
  let pos = startOffset;
  let carry = [];
  let carryBytes = 0;
  let tooLong = false;
  let committedOffset = startOffset;

  while (pos < size) {
    const toRead = Math.min(buf.length, size - pos);
    const n = readSync(fd, buf, 0, toRead, pos);
    if (n <= 0) break;
    let lineStart = 0;
    for (;;) {
      const nl = buf.indexOf(10, lineStart);
      if (nl < 0 || nl >= n) break;
      const piece = buf.subarray(lineStart, nl);
      let lineBuf = piece;
      if (carry.length > 0) {
        carry.push(piece);
        lineBuf = tooLong ? null : Buffer.concat(carry);
      }
      const bad = tooLong || (lineBuf !== null && lineBuf.length > MAX_JSON_LINE_BYTES);
      carry = [];
      carryBytes = 0;
      tooLong = false;
      if (bad) onSkippedLine?.();
      else onCommittedLine(lineBuf);
      committedOffset = pos + nl + 1;
      lineStart = nl + 1;
    }
    if (lineStart < n) {
      carryBytes += n - lineStart;
      if (carryBytes > MAX_JSON_LINE_BYTES) {
        tooLong = true;
        carry = [];
      } else {
        carry.push(Buffer.from(buf.subarray(lineStart, n)));
      }
    }
    pos += n;
  }

  if (tooLong) {
    onSkippedLine?.();
  } else if (carry.length > 0 && typeof onTailLine === 'function') {
    const tailBuf = Buffer.concat(carry);
    if (tailBuf.length <= MAX_JSON_LINE_BYTES) onTailLine(tailBuf);
    else onSkippedLine?.();
  }
  return committedOffset;
}

const BG_TASK_RUNNING_RE =
  /^(?:(?:Created At|Completed At):[^\n]*\n)*Tool is running as a background task(?:\s+with\s+task\s+id:\s*([A-Za-z0-9._/-]+))?/i;
const CLI_BOARD_POST_RE = /\bcoord_cli\.py\b[^\n]*\bboard\b[^\n]*--post\b/i;
const BG_DONE_VERB_RE = /\b(?:finished|completed|exited|done|failed)\b/i;
const BG_GENERIC_DONE_RE =
  /Task id\s+"[^"]+"\s+finished|Background\s+(?:task|command)\b[^\n]*\b(?:finished|completed|exited|done|failed)\b/i;

export function unquote(v) {
  if (typeof v !== 'string') return v == null ? '' : String(v);
  const s = v.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      return String(JSON.parse(s));
    } catch {
      return s.slice(1, -1);
    }
  }
  return s;
}

export function cleanTranscriptError(raw) {
  return String(raw || '')
    .replace(/^(?:Created At:[^\n]*\n|Completed At:[^\n]*\n)+/gi, '')
    .replace(/^Encountered error in (?:step|tool) execution:\s*/i, '')
    .trim();
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function hasPendingBgTaskBeforeSwarmWait(safeSteps) {
  const pendingTasks = [];
  let toolQueue = [];

  for (let i = 0; i < safeSteps.length; i++) {
    const st = safeSteps[i];
    if (!st || typeof st !== 'object') continue;
    if (st.type === 'PLANNER_RESPONSE') {
      if (toolQueue.some((t) => t.isBoardPost)) pendingTasks.length = 0;
      toolQueue = [];
      const tcs = Array.isArray(st.tool_calls) ? st.tool_calls : [];
      for (const tc of tcs) {
        const name = String(tc?.name || '');
        const args = tc?.args && typeof tc.args === 'object' ? tc.args : {};
        const isDaemon =
          name === 'run_command' && (args.IsDaemon === true || args.IsDaemon === 'true');
        const isNonDaemonRunCmd = name === 'run_command' && !isDaemon;
        const isBoardPost =
          name === 'post_message' ||
          (isNonDaemonRunCmd && CLI_BOARD_POST_RE.test(unquote(args.CommandLine || '')));
        const isKillTask =
          name === 'manage_task' && unquote(args.Action || '').toLowerCase() === 'kill';
        const killTaskId = isKillTask ? unquote(args.TaskId || '') : '';
        toolQueue.push({ isNonDaemonRunCmd, isBoardPost, isKillTask, killTaskId });
      }
      continue;
    }

    if (st.type === 'SYSTEM_MESSAGE') {
      const msgText = String(st.content || st.text || '');
      for (let j = pendingTasks.length - 1; j >= 0; j--) {
        const pt = pendingTasks[j];
        let done = false;
        if (pt.taskId) {
          const idRe = new RegExp(
            `(?<![A-Za-z0-9._/-])${escapeRegExp(pt.taskId)}(?![A-Za-z0-9._/-])`
          );
          done = idRe.test(msgText) && BG_DONE_VERB_RE.test(msgText);
        } else {
          done = BG_GENERIC_DONE_RE.test(msgText);
        }
        if (done) pendingTasks.splice(j, 1);
      }
      continue;
    }

    if (st.type === 'USER_INPUT' || st.type === 'EPHEMERAL_MESSAGE' || st.type === 'ERROR_MESSAGE') {
      continue;
    }

    const meta = toolQueue.shift() || null;
    if (!meta) continue;
    if (meta.isBoardPost && st.status !== 'ERROR') {
      pendingTasks.length = 0;
      continue;
    }
    if (meta.isKillTask && st.status !== 'ERROR') {
      for (let j = pendingTasks.length - 1; j >= 0; j--) {
        if (!meta.killTaskId || pendingTasks[j].taskId === meta.killTaskId) {
          pendingTasks.splice(j, 1);
        }
      }
      continue;
    }
    if (meta.isNonDaemonRunCmd && st.status === 'RUNNING') {
      const text = String(st.content || st.text || '');
      const bgMatch = BG_TASK_RUNNING_RE.exec(text);
      pendingTasks.push({ taskId: bgMatch?.[1] || '', stepIdx: i });
    }
  }

  if (toolQueue.some((t) => t.isBoardPost)) pendingTasks.length = 0;
  return pendingTasks.length > 0;
}

export const QUOTA_ERR_RE =
  /RESOURCE_EXHAUSTED|UNAVAILABLE|No capacity available|quota|\b(?:429|503)\b|exhausted your capacity|rate.?limit|overloaded/i;
const QUOTA_429_RE = /\b429\b/;
const QUOTA_503_RE = /\b503\b/;
const QUOTA_429_TEXT_RE = /RESOURCE_EXHAUSTED|exhausted your capacity|rate.?limit/i;
const QUOTA_503_TEXT_RE = /UNAVAILABLE|No capacity available|overloaded/i;
export const MAX_QUOTA_STEPS = 50;
export const MAX_QUOTA_SEEN = 2048;
export const API_RETRY_ATTEMPT_RE = /API error \(attempt (\d+)\)/i;

export function oneLine(s, maxLen = 110) {
  const raw = String(s || '');
  if (
    !raw.includes('`') &&
    !raw.includes('**') &&
    !raw.includes('\n') &&
    !raw.includes('\r') &&
    !raw.includes('\t') &&
    !raw.includes('  ')
  ) {
    const trimmed = raw.trim();
    return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen - 1).trimEnd()}…` : trimmed;
  }
  const out = raw
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  return out.length > maxLen ? `${out.slice(0, maxLen - 1).trimEnd()}…` : out;
}

export const BOARD_TOOL_LABELS = {
  swarm_wait: 'Waiting on swarm board',
  read_board: 'Reading swarm board',
  post_message: 'Posting to swarm board',
};

export function describeToolCall(tc) {
  const name = tc?.name || '';
  if (!name) return '';
  if (BOARD_TOOL_LABELS[name]) return BOARD_TOOL_LABELS[name];
  const args = tc.args && typeof tc.args === 'object' ? tc.args : {};
  const summary = unquote(args.toolSummary) || unquote(args.toolAction);
  if (summary) return oneLine(summary, 96);
  const p = unquote(args.Path || args.AbsolutePath || args.TargetFile);
  if (p) {
    const verb = { read_file: 'Read', write_file: 'Write', edit_file: 'Edit' }[name];
    if (verb) return `${verb} ${basename(p)}`;
  }
  if (name === 'run_command' && args.CommandLine) {
    return oneLine(`$ ${unquote(args.CommandLine)}`, 96);
  }
  if (name === 'swarm' && args.action) {
    return oneLine(`swarm ${unquote(args.action)} ${unquote(args.name || '')}`, 80);
  }
  return name;
}

export function thinkingHeading(thinking) {
  if (typeof thinking !== 'string' || !thinking) return '';
  const hs = [...thinking.matchAll(/(?:^|\n)\s*\*\*([^*\n]{3,96})\*\*\s*(?=\n|$)/g)];
  if (hs.length) return oneLine(hs[hs.length - 1][1], 96);
  return oneLine(thinking, 96);
}

function classifyQuotaError(text) {
  if (!text || !QUOTA_ERR_RE.test(text)) return '';
  if (QUOTA_429_RE.test(text)) return '429';
  if (QUOTA_503_RE.test(text)) return '503';
  return QUOTA_429_TEXT_RE.test(text) ? '429' : QUOTA_503_TEXT_RE.test(text) ? '503' : 'other';
}

export function accumulateStepQuota(step, lineNum, target, committedSeen = null) {
  if (!step || typeof step !== 'object' || step.type !== 'ERROR_MESSAGE') return;
  const raw = step.error || step.content;
  if (!raw) return;
  const text = cleanTranscriptError(raw);
  const cls = classifyQuotaError(text);
  if (!cls) return;
  const key = typeof step.step_index === 'number' && Number.isFinite(step.step_index) ? String(step.step_index) : `line:${lineNum}`;
  if ((committedSeen && Object.hasOwn(committedSeen, key)) || Object.hasOwn(target.seenQuotaSteps, key)) return;
  if (target.seenQuotaCount < MAX_QUOTA_SEEN) {
    target.seenQuotaSteps[key] = cls;
    target.seenQuotaCount += 1;
  } else target.quotaTruncated = true;
  target.quotaByClass[cls] += 1;
  target.quotaSteps.push({
    step: key,
    class: cls,
    ts: typeof step.created_at === 'string' ? step.created_at : '',
    retryAttempt: Number(API_RETRY_ATTEMPT_RE.exec(text)?.[1] || 0),
  });
  if (target.quotaSteps.length > MAX_QUOTA_STEPS) target.quotaSteps.shift();
}
