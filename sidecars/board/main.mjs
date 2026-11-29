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
 * Swarm Coordinator — Portable SidecarApp Backend (Pipeline + Scorecard + Demo Mode)
 *
 * Zero-LLM-cost live telemetry, continuous-improvement scorecard, and operator control plane:
 * - Reads native swarm state (<appData>/brain/<swarmId>/.system_generated/swarm/{members.json, board.jsonl})
 *   and falls back seamlessly to local board files (<repo>/.agents/coordinator/runtime/board.jsonl)
 * - Reads 128 KiB tails of worker transcript.jsonl files (cached by mtime:size)
 * - Dynamically discovers each swarm's git repository, web URL, CLI, and quota pools
 * - Keeps one board history row per ticket in <repo>/.agents/coordinator/runtime/board_ledger.jsonl
 * - Serves Showcase Mode (?demo=1) from demo_fixtures.mjs for zero-setup demos
 */

import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  DEMO_CI_FAILURES,
  DEMO_DATA_NOTICES,
  DEMO_HUMAN_ESCAPES,
  DEMO_LEDGER_RECORDS,
  DEMO_REPO_INFO,
  DEMO_SCORECARD_EXTRAS,
  buildDemoState,
} from './demo_fixtures.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PLUGIN_ROOT = resolve(__dirname, '..', '..');

// The one format for the coordinator's loop ruling comment. SKILL.md section 5 defines it
// and the review parser reads it as the approval for the named commit.
const LOOP_RULING_TITLE = '### Adversarial Review — LOOP_RESOLVED (`<head_sha[:7]>`) — LGTM';
const HOME = homedir();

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

const defaultPluginUpdateChecker = createPluginUpdateChecker();

function escapeHtmlText(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const BUNDLED_COORD_CLI = join(PLUGIN_ROOT, 'skills', 'coordinator', 'scripts', 'coord_cli.py');
const BEST_OF_PLAN_WORKFLOW = join(
  PLUGIN_ROOT,
  'skills',
  'coordinator',
  'scripts',
  'best_of_plan_workflow.py'
);
const UI_VARIANTS_WORKFLOW = join(
  PLUGIN_ROOT,
  'skills',
  'coordinator',
  'scripts',
  'ui_variants_workflow.py'
);

const ID_RE = /^[0-9a-f-]{8,}$/i;
const TAG_ISSUE_RE = /\[#(\d+)\]/g;
const PR_OPEN_RE = /\bDRAFT_PR_(?:OPEN|READY)\s+#?(\d+)/i;
const TAKEOVER_RE = /\bTAKEOVER\s+PR\s+#?(\d+)/i;
const MERGED_LIST_HEAD_RE = /\bMERGED:?\s+(?=[Pp][Rr]s?\s+#?\d+\b)/g;
const MERGED_LIST_ITEM_RE =
  /\s*(?:,\s*(?:(?:and|&)\s+)?|(?:and|&)\s+)?(?:[Pp][Rr]s?\s+#?|#)(\d+)(?:\s*\([^)]*\))?/y;
const QUOTA_ERR_RE =
  /RESOURCE_EXHAUSTED|UNAVAILABLE|No capacity available|quota|\b(?:429|503)\b|exhausted your capacity|rate.?limit|overloaded/i;
const ORIGIN_TAG_RE = /\bORIGIN\s*:\s*(SPEC|PLAN|WEAK_TESTS|CODE_BUG|INFRA)\b/gi;
const AC_TOKEN_RE = /\bAC(\d{1,2})\b/g;

export const BOUNCE_SIGNAL_RE = /(?<![-\w])BOUNCE(?:_FIX_NEEDED|\s+PR\b)/i;
export const ORIGIN_BUCKETS = ['SPEC', 'PLAN', 'WEAK_TESTS', 'CODE_BUG', 'INFRA'];

const ORIGIN_LABELS = {
  SPEC: 'Spec Ambiguity',
  PLAN: 'Plan / Scope Drift',
  WEAK_TESTS: 'Weak or Missing Tests',
  CODE_BUG: 'Implementation Bug',
  INFRA: 'CI / Tooling / Infra',
};

const GATE_LABELS = {
  1: '1. Scope & Plan',
  2: '2. Red Tests & Audit',
  3: '3. Build & Local CI',
  4: '4. Adversarial & Bounce',
  5: '5. Bot Settle & Merge',
};

const HUMAN_WAIT_ACTIONS = new Set([
  'WAITING_HUMAN_REVIEW',
  'DRY_RUN_HOLD',
  'DRY_RUN_NO_REVIEWER_PING',
  'READY_FOR_MANUAL_MERGE',
]);
const LEGACY_GATE5_ACTIVE_CAP_MS = 390_000;

function isTicketWaitingOnHuman(t) {
  if (!t) return false;
  if (Boolean(t.paused)) return true;
  if (t.batonBucket === 'human_wait' || Boolean(t.localPrePrReady)) return true;
  if (Number(t.gate || 1) === 5) {
    const action = String(t.subPhase || t.pr?.nextAction || '').trim();
    if (HUMAN_WAIT_ACTIONS.has(action)) return true;
    if (
      t.pr &&
      t.pr.ciSettled5m &&
      (t.pr.pendingCount || 0) === 0 &&
      (t.pr.failingCount || 0) === 0 &&
      !(t.pr.unresolvedBotCount > 0) &&
      action !== 'READY_TO_MERGE'
    ) {
      return true;
    }
  }
  return false;
}

const TRANSCRIPT_TAIL_BYTES = 131072; // 128 KiB tail per worker transcript
const STALL_MS = 10 * 60 * 1000;
// The agent runtime retries a failed model call on its own, and logs each failed attempt
// as an error step while it waits to try again. For this long, a trailing error on a member
// the runtime still reports as working is treated as a retry in flight, not a halt.
export const RETRY_ERROR_GRACE_MS = 180_000;
const API_RETRY_ATTEMPT_RE = /API error \(attempt (\d+)\)/i;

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
function legacyDataDirs() {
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
const OPERATOR_STATE_FILE_NAME = 'operator_state.json';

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
function ensureStateDir(dir) {
  if (existsSync(dir)) return;
  mkdirSync(dir, { recursive: true });
  if (basename(dir) === 'runtime' && basename(dirname(dir)) === 'coordinator') {
    const gitignorePath = join(dir, '.gitignore');
    if (!existsSync(gitignorePath)) writeFileSync(gitignorePath, '*\n', 'utf-8');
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

const MAX_JSON_LINE_BYTES = 32 * 1024 * 1024;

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

function formatBytes(n) {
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
const dataWarnings = new Map();
const DATA_WARNING_TTL_MS = 10 * 60 * 1000;

function noteDataWarning(file, kind, message, { level = 'warning', key = file, details = '' } = {}) {
  dataWarnings.set(key, { file, kind, level, message, details, atMs: Date.now() });
}

// Notices the person closed, by id. Kept in memory only: nothing about a close is written
// to any file, and a board that restarts starts with none closed.
const closedNotices = new Set();
const notSetUpNoticeRoots = new Set();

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
  invalidateStateSnapshotCache();
  return { ok: true };
}

// History stores that raised a notice, held weakly, so that the notice of a store no
// project registered can still be closed.
const noticeStores = new Set();

function clearDataWarning(file) {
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

function emptyOperatorState() {
  return {
    pausedIssues: {},
    dismissedEscalations: {},
    promotedPitfalls: {},
    scorecardActions: {},
  };
}

function normalizeOperatorState(parsed) {
  const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
  return {
    ...obj(parsed),
    pausedIssues: obj(parsed?.pausedIssues),
    dismissedEscalations: obj(parsed?.dismissedEscalations),
    promotedPitfalls: obj(parsed?.promotedPitfalls),
    scorecardActions: obj(parsed?.scorecardActions),
  };
}

function fileStamp(p) {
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
    for (const s of withHostProjects(listSwarms(), activeConversationLookup)) {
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
const OLD_STATE_RECORD_FILE_NAME = 'operator_state_carried_over.json';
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
const demoOperatorState = emptyOperatorState();
const operatorStateCache = new Map();

export function resetDemoOperatorState() {
  demoOperatorState.pausedIssues = {};
  demoOperatorState.dismissedEscalations = {};
  demoOperatorState.promotedPitfalls = {};
  demoOperatorState.scorecardActions = {};
  // The demo's notice is open again as well.
  for (const w of DEMO_DATA_NOTICES) closedNotices.delete(dataWarningId(w));
  invalidateStateSnapshotCache();
}

// The operator state of one project: paused tickets, dismissed banners and Scorecard items
// already acted on. It is read again whenever the file changes, so the CLI and a second
// board see what this one saved. With no project it lives in memory only.
// While the command-line Scorecard runs, the carry-over of old shared state is off: that
// command reads what is there and leaves the one-time carry-over, and its note, to the
// board, where a person sees the note.
let oldStateCarryOverOn = true;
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

function syncOperatorStateCacheAfterRemoval(repoRoot) {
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

function withProjectStoreLock(repoRoot, fn) {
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

// ---------------------------------------------------------------------------
// Dynamic Model Family & Quota Pool Grouping
// ---------------------------------------------------------------------------

function slugifyModelLabel(label) {
  return String(label || 'model')
    .toLowerCase()
    .replace(/\([^)]*\)/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

// A model setting that names no model: the worker inherits its model, or the host picks
// one. Nothing can be said about the family that ran, so it is shown as unknown.
const UNSET_MODEL_RE = /^(?:auto|automatic|inherit|inherited|default|unknown|none)$/i;
function isUnsetModelName(rawModelOrLabel) {
  const raw = String(rawModelOrLabel || '').trim();
  if (!raw) return true;
  if (UNSET_MODEL_RE.test(raw)) return true;
  // A catalog label for such a setting, for example "Host Default (auto)".
  return /\((?:auto|automatic|inherit|inherited|default)\)\s*$/i.test(raw) || /^host default\b/i.test(raw);
}

function catalogModelFor(raw, catalogModels) {
  if (!Array.isArray(catalogModels) || catalogModels.length === 0) return null;
  const lower = String(raw || '').trim().toLowerCase();
  return (
    catalogModels.find((m) => {
      const slug = String(m?.slug || m?.catalog_id || '').trim().toLowerCase();
      const label = String(m?.label || '').trim().toLowerCase();
      return (slug && slug === lower) || (label && label === lower);
    }) || null
  );
}

// The family of a model name. The vendor is tested first: a name that holds a vendor and
// a tier word ("gpt-9-pro") belongs to its vendor. Only a name with no vendor word is
// placed by a model or tier word ("opus", "flash", "pro").
export function classifyModelFamily(rawModelOrLabel) {
  const raw = String(rawModelOrLabel || '').trim();
  if (!raw) {
    return { idPrefix: 'other', family: 'Other', vendor: 'other', tier: 'standard' };
  }
  // Word boundaries matter: a bare /mini/ also matches "gemini".
  const tier = /\b(?:lite|haiku|mini|nano)\b/i.test(raw)
    ? 'lite'
    : /flash/i.test(raw)
    ? 'flash'
    : /opus|pro|ultra|sonnet|high|thinking/i.test(raw)
    ? 'frontier'
    : 'standard';

  const claude = { idPrefix: 'claude', family: 'Claude', vendor: 'anthropic', tier };
  const geminiFlash = { idPrefix: 'gemini-flash', family: 'Gemini Flash', vendor: 'google', tier };
  const geminiPro = { idPrefix: 'gemini-pro', family: 'Gemini Pro', vendor: 'google', tier };
  const openai = { idPrefix: 'openai', family: 'OpenAI', vendor: 'openai', tier };
  if (/claude|anthropic/i.test(raw)) return claude;
  if (/gemini|google/i.test(raw)) return /flash/i.test(raw) ? geminiFlash : geminiPro;
  if (/gpt|openai|\bo[134]\b/i.test(raw)) return openai;
  if (/opus|sonnet|haiku/i.test(raw)) return claude;
  if (/flash/i.test(raw)) return geminiFlash;
  if (/\bpro\b|ultra/i.test(raw)) return geminiPro;
  const cleaned = raw.replace(/\([^)]*\)/g, '').trim().split(/\s+/).slice(0, 2).join(' ') || 'Custom';
  return {
    idPrefix: slugifyModelLabel(cleaned) || 'custom',
    family: cleaned,
    vendor: 'other',
    tier,
  };
}

// The family a model name or label belongs to, looked up in the model catalog first.
// "Unknown" for an inherited or automatic setting, whatever the catalog lists it under.
export function resolveModelFamily(rawModelOrLabel, catalogModels = null) {
  const raw = String(rawModelOrLabel || '').trim();
  if (isUnsetModelName(raw)) return 'Unknown';
  const hit = catalogModelFor(raw, catalogModels);
  if (hit) {
    if (isUnsetModelName(hit.slug || hit.catalog_id)) return 'Unknown';
    return classifyModelFamily(hit.family || hit.label || raw).family;
  }
  return classifyModelFamily(raw).family;
}

const COARSE_FAMILY_BY_VENDOR = { anthropic: 'Claude', google: 'Gemini', openai: 'OpenAI' };

// The vendor-level family (Claude, Gemini, OpenAI) used to tell whether a reviewer is of
// another family than the developer. A name of no known vendor is returned as it is.
export function coarseModelFamily(rawFamOrModel, catalogModels = null) {
  const raw = String(rawFamOrModel || '').trim();
  if (isUnsetModelName(raw)) return 'Unknown';
  const hit = catalogModelFor(raw, catalogModels);
  if (hit) {
    if (isUnsetModelName(hit.slug || hit.catalog_id)) return 'Unknown';
    return coarseModelFamily(hit.family || hit.label || raw);
  }
  return COARSE_FAMILY_BY_VENDOR[classifyModelFamily(raw).vendor] || raw;
}

// True for a family of a known vendor, as against "Unknown" or a raw model name that no
// rule and no catalog entry could place.
function isKnownModelFamily(family) {
  return !isUnsetModelName(family) && classifyModelFamily(family).vendor !== 'other';
}

// The family to show for a saved history row: its stored family, re-read through the
// catalog (an older row may hold a raw model name, or the name of an automatic setting),
// else the family of its stored model.
function familyOfSavedRow(storedFamily, storedModel, catalogModels = null) {
  const candidates = [
    resolveModelFamily(storedFamily, catalogModels),
    resolveModelFamily(storedModel, catalogModels),
  ];
  return candidates.find(isKnownModelFamily) || candidates.find((f) => f !== 'Unknown') || 'Unknown';
}

// ---------------------------------------------------------------------------
// Quota windows (weekly + five-hour), shared pools, and cross-family reserve state
// ---------------------------------------------------------------------------

const QUOTA_FIVE_HOUR_MAX_HOURS = 6;
const QUOTA_WEEKLY_MIN_HOURS = 120;
const QUOTA_UNIT_HOURS = { w: 168, d: 24, h: 1, m: 1 / 60, s: 1 / 3600 };

export function parseQuotaWindowHours(raw) {
  const text = String(raw || '').trim().toLowerCase();
  if (!text) return null;
  const m = /^p?t?(\d+(?:\.\d+)?)\s*(w|d|h|m|s)[a-z]*$/.exec(text);
  if (m) return Number(m[1]) * QUOTA_UNIT_HOURS[m[2]];
  if (/\bweek/.test(text)) return 168;
  if (/\bfive[\s_-]*hour|\b5[\s_-]*h(?:ou)?r?s?\b/.test(text)) return 5;
  if (/\b(?:daily|day)\b/.test(text)) return 24;
  return null;
}

// Returns '5h', '7d', another horizon such as '20h', or '' when nothing is known.
// A declared window wins. Without one the reset horizon decides: more than six hours
// away is treated as the weekly window and anything sooner as the five-hour window.
export function classifyQuotaWindowKind(windowRaw, displayName, resetTime, nowMs = Date.now()) {
  let hours = parseQuotaWindowHours(windowRaw);
  if (hours === null) hours = parseQuotaWindowHours(displayName);
  if (hours !== null) {
    if (hours <= QUOTA_FIVE_HOUR_MAX_HOURS) return '5h';
    if (hours >= QUOTA_WEEKLY_MIN_HOURS) return '7d';
    return `${Number(hours.toFixed(2))}h`;
  }
  const resetMs = resetTime ? Date.parse(resetTime) : NaN;
  if (!Number.isFinite(resetMs)) return '';
  return resetMs - nowMs > QUOTA_FIVE_HOUR_MAX_HOURS * 3600 * 1000 ? '7d' : '5h';
}

export function quotaWindowLabel(kind) {
  if (kind === '7d') return 'Weekly';
  return kind || 'quota';
}

// Flattens RetrieveUserQuotaSummary into pools with one entry per quota window.
export function normalizeQuotaSummary(resp, nowMs = Date.now()) {
  const inner =
    resp && typeof resp === 'object' && resp.response && typeof resp.response === 'object'
      ? resp.response
      : resp && typeof resp === 'object'
      ? resp
      : {};
  let rawGroups = Array.isArray(inner.groups) ? inner.groups : [];
  if (rawGroups.length === 0 && Array.isArray(inner.buckets)) {
    rawGroups = [{ displayName: '', buckets: inner.buckets }];
  }
  const pools = [];
  for (const group of rawGroups) {
    if (!group || typeof group !== 'object') continue;
    const windows = [];
    for (const bucket of Array.isArray(group.buckets) ? group.buckets : []) {
      if (!bucket || typeof bucket !== 'object' || bucket.disabled) continue;
      if (typeof bucket.remainingFraction !== 'number') continue;
      const resetTime = bucket.resetTime || null;
      const kind = classifyQuotaWindowKind(bucket.window, bucket.displayName, resetTime, nowMs);
      windows.push({
        bucketId: String(bucket.bucketId || ''),
        kind,
        label: quotaWindowLabel(kind),
        pct: Math.round(bucket.remainingFraction * 100),
        resetTime,
      });
    }
    if (windows.length === 0) continue;
    const mMembers = /models within this group:\s*(.+)$/i.exec(String(group.description || ''));
    const members = mMembers
      ? mMembers[1]
          .split(', ')
          .map((part) => part.trim())
          .filter(Boolean)
      : [];
    pools.push({ displayName: String(group.displayName || '').trim(), members, windows });
  }
  return pools;
}

// Collapses quota windows to the tightest one while keeping weekly and five-hour values.
export function effectiveQuota(windows = []) {
  const out = {
    pct: null,
    resetTime: null,
    windowKind: '',
    weeklyPct: null,
    weeklyResetTime: null,
    fiveHourPct: null,
    fiveHourResetTime: null,
  };
  const known = windows.filter((w) => typeof w?.pct === 'number');
  if (known.length === 0) return out;
  const resetMs = (w) => {
    const ms = w.resetTime ? Date.parse(w.resetTime) : NaN;
    return Number.isFinite(ms) ? ms : 0;
  };
  // On a tie the window that resets later is the one that holds work back longer.
  const binding = [...known].sort((a, b) => a.pct - b.pct || resetMs(b) - resetMs(a))[0];
  out.pct = binding.pct;
  out.resetTime = binding.resetTime || null;
  out.windowKind = binding.kind || '';
  for (const [prefix, kind] of [
    ['weekly', '7d'],
    ['fiveHour', '5h'],
  ]) {
    const matches = known.filter((w) => w.kind === kind).sort((a, b) => a.pct - b.pct);
    if (matches.length > 0) {
      out[`${prefix}Pct`] = matches[0].pct;
      out[`${prefix}ResetTime`] = matches[0].resetTime || null;
    }
  }
  return out;
}

function shortFamilyName(coarse) {
  return coarse === 'OpenAI' ? 'GPT' : coarse;
}

function defaultPoolHint(family) {
  if (family === 'Claude') {
    return 'Anthropic model pool used for vertical ticket slices and cross-family adversarial reviews of non-Claude PRs (>=15% reserved for reviews).';
  }
  if (family === 'Gemini Pro') {
    return 'Google Pro model pool used for vertical ticket slices, Gate 1 Plan-of-3, and cross-family adversarial reviews of non-Gemini PRs.';
  }
  if (family === 'Gemini Flash') {
    return 'High-throughput Flash pool powering standing daemons (@pr-mgr, @monitor) and Fast-Track docs/config tasks.';
  }
  return `${family} model quota pool discovered from the host language server.`;
}

export function groupQuotaPools(
  clientModelConfigs = [],
  catalogModels = null,
  quotaSummary = null,
  nowMs = Date.now()
) {
  const configs = Array.isArray(clientModelConfigs) ? clientModelConfigs : [];
  const summaryPools = normalizeQuotaSummary(quotaSummary, nowMs);
  const buckets = new Map();
  const models = [];
  const seenSlugs = new Set();

  // Map placeholder enums (e.g. MODEL_PLACEHOLDER_M*) to real enabled catalog IDs when available
  const catalogByEnum = new Map();
  if (catalogModels && typeof catalogModels === 'object') {
    for (const [catId, details] of Object.entries(catalogModels)) {
      if (!catId || !details || typeof details !== 'object' || details.disabled) continue;
      const enumName = String(details.model || '').trim();
      if (!enumName) continue;
      if (!catalogByEnum.has(enumName)) catalogByEnum.set(enumName, []);
      catalogByEnum.get(enumName).push(catId);
    }
  }

  const findSummaryPool = (label, resetTime) => {
    const wanted = label.toLowerCase();
    if (wanted) {
      const byLabel = summaryPools.findIndex((sp) =>
        sp.members.some((member) => member.toLowerCase() === wanted)
      );
      if (byLabel >= 0) return byLabel;
    }
    if (resetTime) {
      return summaryPools.findIndex((sp) => sp.windows.some((w) => w.resetTime === resetTime));
    }
    return -1;
  };

  for (const cfg of configs) {
    const label = String(cfg?.label || '').trim();
    const rawSlug =
      cfg?.modelOrAlias?.model ||
      cfg?.modelOrAlias?.alias ||
      cfg?.model ||
      slugifyModelLabel(label);
    if (!label && !rawSlug) continue;

    const info = classifyModelFamily(label || rawSlug);
    const remFrac =
      typeof cfg?.quotaInfo?.remainingFraction === 'number'
        ? cfg.quotaInfo.remainingFraction
        : null;
    const ownPct = remFrac !== null ? Math.round(remFrac * 100) : null;
    const ownResetTime = cfg?.quotaInfo?.resetTime || null;

    // 1. The quota summary names the shared pool and every window it has.
    // 2. Otherwise models with the same reset time and the same partly used fraction are
    //    one shared allowance. Untouched pools (100%) are not merged across families,
    //    because two separate fresh pools can look identical.
    // 3. Otherwise fall back to one pool per family and reset time.
    const summaryIdx = findSummaryPool(label, ownResetTime);
    let groupKey;
    if (summaryIdx >= 0) {
      groupKey = `summary::${summaryIdx}`;
    } else if (ownResetTime && remFrac !== null && remFrac < 1) {
      groupKey = `shared::${ownResetTime}::${remFrac}`;
    } else {
      groupKey = `${info.idPrefix}::${ownResetTime || 'shared'}`;
    }
    if (!buckets.has(groupKey)) {
      const kind = classifyQuotaWindowKind('', '', ownResetTime, nowMs);
      buckets.set(groupKey, {
        summary: summaryIdx >= 0 ? summaryPools[summaryIdx] : null,
        idPrefix: info.idPrefix,
        fineFamilies: [],
        coarseFamilies: [],
        labels: [],
        windows:
          summaryIdx >= 0
            ? summaryPools[summaryIdx].windows
            : [
                {
                  bucketId: '',
                  kind,
                  label: quotaWindowLabel(kind),
                  pct: ownPct,
                  resetTime: ownResetTime,
                },
              ],
      });
    }
    const b = buckets.get(groupKey);
    if (label) b.labels.push(label);
    if (!b.fineFamilies.includes(info.family)) b.fineFamilies.push(info.family);
    const coarse = coarseModelFamily(info.family);
    if (!b.coarseFamilies.includes(coarse)) b.coarseFamilies.push(coarse);
    if (!b.summary && ownPct !== null) {
      const w = b.windows[0];
      w.pct = w.pct === null ? ownPct : Math.min(w.pct, ownPct);
    }

    const quotaFields = () => effectiveQuota(b.windows);
    const mappedCatalogIds = catalogByEnum.get(rawSlug);
    if (mappedCatalogIds && mappedCatalogIds.length > 0) {
      for (const catId of mappedCatalogIds) {
        if (seenSlugs.has(catId)) continue;
        seenSlugs.add(catId);
        const catInfo = classifyModelFamily(`${catId} ${label}`);
        models.push({
          slug: catId,
          label: mappedCatalogIds.length > 1 ? `${label || catId} (${catId})` : label || catId,
          family: catInfo.family,
          tier: catInfo.tier,
          quotaFields,
          groupKey,
        });
      }
    } else if (rawSlug && !seenSlugs.has(rawSlug)) {
      seenSlugs.add(rawSlug);
      models.push({
        slug: rawSlug,
        label: label || rawSlug,
        family: info.family,
        tier: info.tier,
        quotaFields,
        groupKey,
      });
    }
  }

  const drafts = [];
  for (const [groupKey, b] of buckets.entries()) {
    const multiCoarse = b.coarseFamilies.length > 1;
    const multiFine = b.fineFamilies.length > 1;
    const family = multiCoarse
      ? b.coarseFamilies.map(shortFamilyName).join(' + ')
      : multiFine
      ? b.coarseFamilies[0]
      : b.fineFamilies[0];
    const summaryName = b.summary?.displayName || '';
    const baseTitle = summaryName || `${family} Pool`;
    const baseId = summaryName
      ? slugifyModelLabel(summaryName) || b.idPrefix
      : multiCoarse
      ? b.coarseFamilies.map((f) => slugifyModelLabel(f)).join('-')
      : multiFine
      ? slugifyModelLabel(b.coarseFamilies[0])
      : b.idPrefix;
    drafts.push({ groupKey, b, family, baseTitle, baseId, shared: multiCoarse || multiFine });
  }

  // Count pools per title so several pools of one family get numbered titles
  const titleCounts = new Map();
  for (const d of drafts) titleCounts.set(d.baseTitle, (titleCounts.get(d.baseTitle) || 0) + 1);
  const titleIndex = new Map();
  const poolIdByKey = new Map();
  const pools = [];
  for (const d of drafts) {
    const total = titleCounts.get(d.baseTitle) || 1;
    const idx = (titleIndex.get(d.baseTitle) || 0) + 1;
    titleIndex.set(d.baseTitle, idx);
    const id = total > 1 ? `${d.baseId}-${idx}` : d.baseId;
    const title = total > 1 ? `${d.baseTitle} #${idx}` : d.baseTitle;
    poolIdByKey.set(d.groupKey, id);
    const eff = effectiveQuota(d.b.windows);
    pools.push({
      id,
      title,
      family: d.family,
      families: [...d.b.coarseFamilies],
      memberFamilies: [...d.b.fineFamilies],
      members: [...d.b.labels],
      shared: d.shared,
      source: d.b.summary ? 'quota_summary' : 'model_config',
      ...eff,
      windowLabel: quotaWindowLabel(eff.windowKind),
      windows: d.b.windows.filter((w) => typeof w.pct === 'number').map((w) => ({ ...w })),
      modelCount: d.b.labels.length,
      hint: d.shared
        ? `Shared quota pool: ${d.b.fineFamilies.join(', ')} models all draw on this one allowance, so using any of them lowers it for the rest.`
        : defaultPoolHint(d.family),
    });
  }

  const finalModels = models.map(({ quotaFields, groupKey, ...rest }) => ({
    ...rest,
    ...quotaFields(),
    poolId: poolIdByKey.get(groupKey) || null,
  }));

  for (const fallback of [
    { slug: 'auto', label: 'Host Default (auto)', family: 'Gemini Pro', tier: 'frontier' },
    { slug: 'pro', label: 'Frontier Pro Alias (pro)', family: 'Gemini Pro', tier: 'frontier' },
    { slug: 'flash', label: 'Fast Tier Alias (flash)', family: 'Gemini Flash', tier: 'flash' },
  ]) {
    if (!seenSlugs.has(fallback.slug)) {
      finalModels.push({ ...fallback, pct: null });
    }
  }

  return { pools, models: finalModels };
}

// Reports whether cross-family review is on, off, or on but held back by low quota.
// "reserve" means the policy is ON, at least one vendor family is under the floor, and
// fewer than two families are above it, so reviews fall back to the developer's family.
export function computeCrossFamilyStatus({
  crossFamilyReview = true,
  minCrossFamilyQuotaPct = 15,
  models = [],
  pools = [],
} = {}) {
  const floor = Number.isFinite(Number(minCrossFamilyQuotaPct))
    ? Number(minCrossFamilyQuotaPct)
    : 15;
  const vendors = new Set(['Claude', 'Gemini', 'OpenAI']);
  const familyPct = {};
  const familyReset = {};
  const note = (family, pct, resetTime) => {
    if (!vendors.has(family)) return;
    if (typeof pct !== 'number') {
      if (!(family in familyPct)) familyPct[family] = null;
      return;
    }
    if (familyPct[family] === null || familyPct[family] === undefined || pct > familyPct[family]) {
      familyPct[family] = pct;
      familyReset[family] = resetTime || null;
    }
  };
  const modelList = Array.isArray(models) ? models : [];
  const reviewTier = modelList.filter((m) => !/^(?:flash|lite)$/.test(String(m?.tier || '')));
  for (const m of reviewTier.length > 0 ? reviewTier : modelList) {
    note(coarseModelFamily(m?.family || m?.label || m?.slug), m?.pct, m?.resetTime);
  }
  if (Object.values(familyPct).every((v) => v === null)) {
    for (const p of Array.isArray(pools) ? pools : []) {
      const fams =
        Array.isArray(p?.families) && p.families.length > 0
          ? p.families
          : [coarseModelFamily(p?.family || p?.title)];
      for (const fam of fams) note(fam, p?.pct, p?.resetTime);
    }
  }
  const names = Object.keys(familyPct).sort();
  const healthyFamilies = names.filter((f) => familyPct[f] === null || familyPct[f] >= floor);
  const familiesBelowFloor = names.filter((f) => familyPct[f] !== null && familyPct[f] < floor);
  let state = 'on';
  if (!crossFamilyReview) state = 'off';
  else if (familiesBelowFloor.length > 0 && healthyFamilies.length < 2) state = 'reserve';
  const resets = familiesBelowFloor
    .map((f) => familyReset[f])
    .filter(Boolean)
    .sort();
  return {
    state,
    minCrossFamilyQuotaPct: floor,
    familyPct,
    healthyFamilies,
    familiesBelowFloor,
    nextResetTime: resets[0] || null,
  };
}

// 'live': GitHub syncs are clean. 'rest_fallback': data is fresh, fetched over REST while
// GraphQL is paused. 'cached_stale': a sync failed and the board is serving cached state.
export function classifyGithubSyncMode({ stale = false, warning = '', error = '' } = {}) {
  const warn = String(warning || '').trim();
  if (error) return 'cached_stale';
  if (!warn) return stale ? 'cached_stale' : 'live';
  const segments = warn
    .split(';')
    .map((seg) => seg.trim())
    .filter(Boolean);
  const isRestFallback = (seg) =>
    /live via REST|using REST fallback|via REST fallback|GraphQL paused|GraphQL budget low|GraphQL rate limit (?:reached|cooldown)/i.test(
      seg
    );
  return segments.every(isRestFallback) ? 'rest_fallback' : 'cached_stale';
}

export function buildGithubSyncStatus({ lastSuccessAt = '', stale = false, warning = '', error = '' } = {}) {
  const mode = classifyGithubSyncMode({ stale, warning, error });
  return {
    lastSuccessAt: lastSuccessAt || '',
    mode,
    stale: mode === 'cached_stale',
    warning: warning || '',
  };
}

// ---------------------------------------------------------------------------
// Git Repository & Config Auto-Discovery (Zero Hardcoded Repo Constants)
// ---------------------------------------------------------------------------

function safeRealpath(p) {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

function realizeExistingPrefix(p) {
  let cur = resolve(String(p || ''));
  const tail = [];
  while (!existsSync(cur) && cur !== dirname(cur)) {
    tail.unshift(basename(cur));
    cur = dirname(cur);
  }
  const realBase = safeRealpath(cur);
  return tail.length > 0 ? join(realBase, ...tail) : realBase;
}

function cleanCandidateFsPath(rawPath) {
  let s = String(rawPath || '').trim();
  if (!s) return '';
  s = s.replace(/^['"`(\[]+/, '').replace(/['"`)\],;:>]+$/, '');
  while (s.endsWith('.') && !s.endsWith('..') && !s.endsWith('/.git')) {
    s = s.slice(0, -1);
  }
  if (s === '~') return HOME;
  if (s.startsWith('~/')) return join(HOME, s.slice(2));
  return s;
}

const gitRootCache = new Map();
const GIT_ROOT_CACHE_TTL_MS = 5000;

function allAppDataRoots(extraAppDataDirs = null) {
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

function isPathInsideAny(targetPath, dirs) {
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

function isAppDataPath(targetPath, extraAppDataDirs = null) {
  return isPathInsideAny(targetPath, allAppDataRoots(extraAppDataDirs));
}

function isUnderAppWorktrees(targetPath, extraAppDataDirs = null) {
  const dirs = allAppDataRoots(extraAppDataDirs).map((d) => join(d, 'worktrees'));
  return isPathInsideAny(targetPath, dirs);
}

function resolveMainGitRoot(startPath, opts = {}) {
  const cleaned = cleanCandidateFsPath(startPath);
  if (!cleaned) return null;
  // Only a full path names a folder. Text such as `--repo owner/name` or `--repo-dir .`
  // in a message would otherwise be read against the folder the board runs in, and the
  // board would take its own folder for the swarm's project.
  if (!isAbsolute(cleaned)) return null;
  const resolvedStart = resolve(cleaned);
  const mustExist = Boolean(opts?.mustExist);
  // A stated work folder that no longer exists (or a dangling symlink) names no project
  // and must never walk up to one of its parent folders.
  if (mustExist && !existsSync(resolvedStart)) return null;
  const nowTs = Date.now();
  const cached = gitRootCache.get(cleaned);
  if (
    cached &&
    nowTs - cached.ts < GIT_ROOT_CACHE_TTL_MS &&
    !mustExist &&
    !opts?.appDataDirs &&
    (!cached.root || existsSync(cached.root))
  ) {
    return cached.root;
  }
  let cur = resolvedStart;
  let foundRoot = null;
  for (let depth = 0; depth < 12; depth++) {
    const dotGit = join(cur, '.git');
    if (existsSync(dotGit)) {
      try {
        const st = statSync(dotGit);
        if (st.isDirectory()) {
          const resolvedDir = safeRealpath(cur);
          // Standalone `swarm` `workspace: "branch"` clones under the host app's worktrees
          // folder have their own .git directory whose origin URL points to the local parent repo.
          if (
            /\/(?:\.gemini|\.antigravity)\/.*\/worktrees\//.test(resolvedDir) ||
            isUnderAppWorktrees(resolvedDir, opts?.appDataDirs)
          ) {
            const cfgPath = join(dotGit, 'config');
            if (existsSync(cfgPath)) {
              const cfgTxt = readFileSync(cfgPath, 'utf-8');
              const originMatch = /\[remote\s+"origin"\][\s\S]*?^\s*url\s*=\s*(.+)$/m.exec(cfgTxt);
              const originTarget = originMatch ? cleanCandidateFsPath(originMatch[1]) : '';
              const localOriginTarget =
                originTarget.startsWith('file://')
                  ? folderOfUri(originTarget)
                  : originTarget.startsWith('/')
                  ? originTarget
                  : '';
              if (localOriginTarget) {
                if (existsSync(localOriginTarget)) {
                  const parentRoot = resolveMainGitRoot(localOriginTarget, opts);
                  if (parentRoot) {
                    foundRoot = parentRoot;
                    break;
                  }
                }
                // Local origin target is gone or invalid: this clone names no project.
                foundRoot = null;
                break;
              }
            }
          }
          foundRoot = resolvedDir;
          break;
        }
        if (st.isFile()) {
          const content = readFileSync(dotGit, 'utf-8').trim();
          const m = /^gitdir:\s*(.+)$/i.exec(content);
          if (m) {
            const gitDir = isAbsolute(m[1]) ? m[1] : resolve(cur, m[1]);
            // Worktree gitdir points to <mainRepo>/.git/worktrees/<name>
            const worktreesMarker = `${join('.git', 'worktrees')}`;
            const idx = gitDir.indexOf(worktreesMarker);
            if (idx > 0) {
              const mainCandidate = gitDir.slice(0, idx - 1);
              foundRoot = existsSync(mainCandidate) ? safeRealpath(mainCandidate) : null;
              break;
            }
          }
          foundRoot = safeRealpath(cur);
          break;
        }
      } catch {
        foundRoot = safeRealpath(cur);
        break;
      }
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  if (!mustExist && !opts?.appDataDirs) {
    gitRootCache.set(cleaned, { ts: nowTs, root: foundRoot });
  }
  return foundRoot;
}

export function parseGitRemoteUrl(rawUrl, fallbackName = 'repository') {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) {
    return {
      host: 'github.com',
      owner: 'local',
      name: fallbackName,
      repoSlug: `local/${fallbackName}`,
      ghRepoArg: `local/${fallbackName}`,
      webBaseUrl: `https://github.com/local/${fallbackName}`,
    };
  }
  let host = 'github.com';
  let pathPart = '';

  // Same reading as parse_git_remote_url in coord_cli.py; tests/fixtures/remote_urls.json
  // holds the cases both must agree on. A URL may carry a user name, a token and a port,
  // none of which belong in the host. The SCP form is `[user@]host:path`.
  const urlMatch = /^[a-z][a-z0-9+.-]*:\/\/(?:[^/@\s]*@)?([^/:\s]+)(?::\d+)?(\/.*)?$/i.exec(trimmed);
  const scpMatch = /^(?:[^@/\s]+@)?([A-Za-z0-9.-]+):(.+)$/.exec(trimmed);
  if (urlMatch) {
    host = urlMatch[1].toLowerCase();
    pathPart = urlMatch[2] || '';
  } else if (scpMatch) {
    host = scpMatch[1];
    pathPart = scpMatch[2];
  } else {
    pathPart = trimmed;
  }
  // The code host's API does not answer on a "www." name.
  host = host.replace(/^www\./i, '');

  pathPart = pathPart.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
  const segs = pathPart.split('/').filter(Boolean);
  const name = segs.pop() || fallbackName;
  const owner = segs.pop() || 'local';
  const repoSlug = `${owner}/${name}`;
  const ghRepoArg = host === 'github.com' ? repoSlug : `${host}/${repoSlug}`;
  return {
    host,
    owner,
    name,
    repoSlug,
    ghRepoArg,
    webBaseUrl: `https://${host}/${repoSlug}`,
  };
}

// Settings and names for a project folder. With no folder the answer names no project:
// default settings, and an empty name, folder and web address. The plugin's own folder is
// never used in its place.
function readLocalRepoMetadataSync(repoRoot) {
  if (repoRoot) return readRepoMetadataOf(repoRoot);
  const base = readRepoMetadataOf(NO_PROJECT_DIR);
  return {
    ...base,
    repoRoot: '',
    repoSlug: '',
    owner: '',
    name: '',
    ghRepoArg: '',
    webBaseUrl: '',
    projectUnknown: true,
  };
}

const NO_PROJECT_DIR = join(tmpdir(), `swarm-coordinator-no-project-${process.pid}`);

function readRepoMetadataOf(root) {
  const fallbackName = basename(root);
  let originUrl = '';
  try {
    const gitCfgPath = join(root, '.git', 'config');
    if (existsSync(gitCfgPath)) {
      const cfgTxt = readFileSync(gitCfgPath, 'utf-8');
      const originBlock = /\[remote\s+"origin"\]([\s\S]*?)(?=\n\[|$)/.exec(cfgTxt);
      if (originBlock) {
        const urlMatch = /^\s*url\s*=\s*(.+)$/m.exec(originBlock[1]);
        if (urlMatch) originUrl = urlMatch[1].trim();
      }
    }
  } catch {
    // ignore
  }

  const remote = parseGitRemoteUrl(originUrl, fallbackName);
  let userCfg = { bot_logins: ['dependabot[bot]', 'renovate[bot]'] };
  const mergeConfigLayer = (base, layer) => {
    if (!layer || typeof layer !== 'object') return base;
    const next = { ...base, ...layer };
    if (Array.isArray(layer.bot_logins)) {
      const union = new Set([
        ...(Array.isArray(base.bot_logins) ? base.bot_logins.map((x) => String(x)) : []),
        ...layer.bot_logins.map((x) => String(x)),
      ]);
      next.bot_logins = [...union].sort();
    } else if (Array.isArray(base.bot_logins)) {
      next.bot_logins = [...base.bot_logins];
    }
    return next;
  };
  try {
    const cPath =
      (process.env.COORDINATOR_CONFIG_PATH || '').trim() ||
      join(root, '.agents', 'coordinator', 'coordinator.json');
    if (existsSync(cPath)) {
      const parsed = JSON.parse(readFileSync(cPath, 'utf-8'));
      userCfg = mergeConfigLayer(userCfg, parsed);
    }
  } catch {
    userCfg = { bot_logins: ['dependabot[bot]', 'renovate[bot]'] };
  }
  try {
    const localPath =
      (process.env.COORDINATOR_LOCAL_CONFIG_PATH || '').trim() ||
      join(root, '.agents', 'coordinator', 'coordinator.local.json');
    if (existsSync(localPath)) {
      const localCfg = JSON.parse(readFileSync(localPath, 'utf-8'));
      userCfg = mergeConfigLayer(userCfg, localCfg);
    }
  } catch {
    // ignore invalid local override
  }

  const ghCli =
    (process.env.COORDINATOR_GH_CLI || '').trim() ||
    String(userCfg.gh_cli || '').trim() ||
    'gh';
  const baseBranch = String(userCfg.base_branch || 'main').trim() || 'main';
  const rawSettle = userCfg.settle_seconds;
  const settleSeconds =
    rawSettle !== undefined && rawSettle !== null && Number.isFinite(Number(rawSettle))
      ? Math.max(0, Math.trunc(Number(rawSettle)))
      : 300;
  const dryRun = Boolean(userCfg.dry_run);
  const autoMerge = userCfg.auto_merge !== undefined ? Boolean(userCfg.auto_merge) : true;
  const crossFamilyReview =
    userCfg.cross_family_review !== undefined ? Boolean(userCfg.cross_family_review) : true;
  const minCrossFamilyQuotaPct =
    userCfg.min_cross_family_quota_pct !== undefined &&
    userCfg.min_cross_family_quota_pct !== null &&
    Number.isFinite(Number(userCfg.min_cross_family_quota_pct))
      ? Math.max(0, Math.trunc(Number(userCfg.min_cross_family_quota_pct)))
      : 15;
  const mergedRetentionHours =
    userCfg.merged_retention_hours !== undefined &&
    userCfg.merged_retention_hours !== null &&
    Number.isFinite(Number(userCfg.merged_retention_hours))
      ? Number(userCfg.merged_retention_hours)
      : 24;
  const deliveryMode = String(userCfg.delivery_mode || 'github_pr').trim() || 'github_pr';
  let backlogSource = String(userCfg.backlog_source || 'auto').trim().toLowerCase();
  if (!['github', 'local', 'command'].includes(backlogSource)) {
    if (userCfg.backlog_command) {
      backlogSource = 'command';
    } else {
      backlogSource = 'github';
      try {
        const rawTicketsDir =
          String(userCfg.tickets_dir || '.agents/coordinator/tickets').trim() ||
          '.agents/coordinator/tickets';
        const expandedTicketsDir = rawTicketsDir.startsWith('~/')
          ? join(HOME, rawTicketsDir.slice(2))
          : rawTicketsDir === '~'
          ? HOME
          : rawTicketsDir;
        const tDir = resolve(root, expandedTicketsDir);
        if (existsSync(tDir)) {
          const mdFiles = readdirSync(tDir).filter(
            (f) => f.endsWith('.md') && f.toLowerCase() !== 'readme.md'
          );
          if (mdFiles.length > 0 || remote.owner === 'local') {
            backlogSource = 'local';
          }
        } else if (remote.owner === 'local') {
          backlogSource = 'local';
        }
      } catch {
        backlogSource = remote.owner === 'local' ? 'local' : 'github';
      }
    }
  }
  const nitCollectorIssues =
    userCfg.nit_collector_issues && typeof userCfg.nit_collector_issues === 'object'
      ? userCfg.nit_collector_issues
      : {};
  const trackerIssueNumbers = Array.isArray(userCfg.tracker_issue_numbers)
    ? userCfg.tracker_issue_numbers
    : [];

  const botLogins = Array.isArray(userCfg.bot_logins)
    ? userCfg.bot_logins.map((x) => String(x))
    : ['dependabot[bot]', 'renovate[bot]'];

  return {
    repoRoot: root,
    ...remote,
    ghCli,
    baseBranch,
    settleSeconds,
    dryRun,
    autoMerge,
    crossFamilyReview,
    minCrossFamilyQuotaPct,
    mergedRetentionHours,
    backlogSource,
    deliveryMode,
    botLogins,
    nitCollectorIssues,
    trackerIssueNumbers,
  };
}

// ---------------------------------------------------------------------------
// Cached File & Transcript Readers
// ---------------------------------------------------------------------------

function statOf(p) {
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

const fileCache = new Map();
function readCached(p, maxBytes = 8 * 1024 * 1024) {
  const s = statOf(p);
  if (s.size < 0) {
    if (s.missing) {
      // Not there: normal for a file nothing has written yet.
      clearDataWarning(p);
    } else {
      noteDataWarning(
        p,
        'unreadable',
        `${basename(p)} could not be read (${s.code || 'unknown error'}), so what it holds is missing from the board: ${p}`
      );
    }
    return { text: null, mtime: s.mtime, size: s.size };
  }
  if (s.size > maxBytes) {
    noteDataWarning(
      p,
      'too_large',
      `${basename(p)} is ${formatBytes(s.size)}, over the ${formatBytes(maxBytes)} read limit, so it is not being read and what it holds is missing from the board: ${p}`
    );
    return { text: null, ...s };
  }
  const key = `${s.mtime}:${s.size}`;
  const hit = fileCache.get(p);
  if (hit && hit.key === key) return { text: hit.text, ...s };
  try {
    const text = readFileSync(p, 'utf-8');
    fileCache.set(p, { key, text });
    clearDataWarning(p);
    return { text, ...s };
  } catch (err) {
    noteDataWarning(
      p,
      'unreadable',
      `${basename(p)} could not be read (${err?.code || err?.message || err}), so what it holds is missing from the board: ${p}`
    );
    return { text: null, ...s };
  }
}

function readTailText(p, maxBytes = TRANSCRIPT_TAIL_BYTES) {
  const s = statOf(p);
  if (s.size <= 0) return { text: '', truncated: false, ...s };
  if (s.size <= maxBytes) {
    const r = readCached(p, maxBytes + 1024);
    return { text: r.text || '', truncated: false, ...s };
  }
  let fd;
  try {
    fd = openSync(p, 'r');
    const buf = Buffer.allocUnsafe(maxBytes);
    const offset = s.size - maxBytes;
    const bytesRead = readSync(fd, buf, 0, maxBytes, offset);
    let str = buf.subarray(0, bytesRead).toString('utf-8');
    const firstNl = str.indexOf('\n');
    if (firstNl >= 0) str = str.slice(firstNl + 1);
    return { text: str, truncated: true, ...s };
  } catch {
    return { text: '', truncated: false, ...s };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function unquote(v) {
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

function oneLine(s, maxLen = 110) {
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

const BOARD_TOOL_LABELS = {
  swarm_wait: 'Waiting on swarm board',
  read_board: 'Reading swarm board',
  post_message: 'Posting to swarm board',
};

function describeToolCall(tc) {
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

function thinkingHeading(thinking) {
  if (typeof thinking !== 'string' || !thinking) return '';
  const hs = [...thinking.matchAll(/(?:^|\n)\s*\*\*([^*\n]{3,96})\*\*\s*(?=\n|$)/g)];
  if (hs.length) return oneLine(hs[hs.length - 1][1], 96);
  return oneLine(thinking, 96);
}

function cleanTranscriptError(raw) {
  return String(raw || '')
    .replace(/^(?:Created At:[^\n]*\n|Completed At:[^\n]*\n)+/gi, '')
    .replace(/^Encountered error in (?:step|tool) execution:\s*/i, '')
    .trim();
}

export function summarizeTranscriptSteps(steps = [], mtime = 0) {
  const safeSteps = Array.isArray(steps) ? steps : [];
  let totalSteps = safeSteps.length;
  for (let i = safeSteps.length - 1; i >= 0; i--) {
    if (typeof safeSteps[i].step_index === 'number') {
      totalSteps = Math.max(totalSteps, safeSteps[i].step_index + 1);
      break;
    }
  }

  let runState = 'waiting';
  let parkedInSwarmWait = false;
  let lastActivity = '';
  let lastPlannerContent = '';
  let lastPlannerStepIdx = -1;
  let lastErrorStepIdx = -1;
  let askedQuestion = false;
  let quotaError = false;
  let errorReason = '';
  let errorAtMs = 0;
  let retryAttempt = 0;
  let hintedPath = '';
  const hintedPaths = [];
  const recentTail = [];

  for (let i = Math.max(0, safeSteps.length - 24); i < safeSteps.length; i++) {
    const st = safeSteps[i];
    const idx = typeof st.step_index === 'number' ? st.step_index : i;
    const tcs = Array.isArray(st.tool_calls) ? st.tool_calls : [];
    if (st.type === 'PLANNER_RESPONSE') {
      if (tcs.length > 0) {
        for (const tc of tcs) {
          const args = tc.args && typeof tc.args === 'object' ? tc.args : {};
          const candidatePath = unquote(args.Path || args.AbsolutePath || args.Cwd || '');
          if (candidatePath.startsWith('/')) {
            if (!hintedPath) hintedPath = candidatePath;
            if (!hintedPaths.includes(candidatePath)) hintedPaths.push(candidatePath);
          }
          const label = describeToolCall(tc);
          recentTail.push({
            step: idx,
            tool: tc.name || 'tool',
            text: label || tc.name,
            time: st.created_at || '',
          });
        }
      } else if (st.content) {
        recentTail.push({
          step: idx,
          tool: 'reply',
          text: oneLine(st.content, 140),
          time: st.created_at || '',
        });
      } else if (st.thinking) {
        recentTail.push({
          step: idx,
          tool: 'thinking',
          text: thinkingHeading(st.thinking),
          time: st.created_at || '',
        });
      }
    } else if (st.type === 'ERROR_MESSAGE' && (st.error || st.content)) {
      const cleaned = cleanTranscriptError(st.error || st.content);
      if (cleaned) {
        recentTail.push({
          step: idx,
          tool: 'api-error',
          text: oneLine(cleaned, 140),
          time: st.created_at || '',
        });
      }
    } else if (st.status === 'ERROR' && (st.content || st.error)) {
      const cleaned = cleanTranscriptError(st.content || st.error);
      if (cleaned) {
        recentTail.push({
          step: idx,
          tool: 'error',
          text: oneLine(cleaned, 140),
          time: st.created_at || '',
        });
      }
    }
  }

  if (safeSteps.length > 0) {
    let lastPlannerIdx = -1;
    for (let i = safeSteps.length - 1; i >= 0; i--) {
      if (safeSteps[i].type === 'PLANNER_RESPONSE') {
        lastPlannerIdx = i;
        break;
      }
    }

    if (lastPlannerIdx >= 0) {
      const prStep = safeSteps[lastPlannerIdx];
      lastPlannerStepIdx =
        typeof prStep.step_index === 'number' ? prStep.step_index : lastPlannerIdx;
    }

    const tailSlice = lastPlannerIdx >= 0 ? safeSteps.slice(lastPlannerIdx + 1) : safeSteps;
    let lastErrMsgIdx = -1;
    let lastWakeInputIdx = -1;
    for (let i = 0; i < tailSlice.length; i++) {
      const x = tailSlice[i];
      if (x.type === 'ERROR_MESSAGE' && (x.error || x.content)) {
        lastErrMsgIdx = i;
      } else if (x.type === 'USER_INPUT' || x.type === 'SYSTEM_MESSAGE') {
        lastWakeInputIdx = i;
      }
    }

    // A tool result after the error means the turn carried on: the retry succeeded.
    const resumedAfterErr =
      lastErrMsgIdx >= 0 &&
      tailSlice
        .slice(lastErrMsgIdx + 1)
        .some(
          (x) =>
            x.type !== 'ERROR_MESSAGE' &&
            x.type !== 'EPHEMERAL_MESSAGE' &&
            x.type !== 'USER_INPUT' &&
            x.type !== 'SYSTEM_MESSAGE' &&
            (x.status === 'DONE' || x.status === 'RUNNING')
        );

    if (lastErrMsgIdx >= 0 && lastErrMsgIdx > lastWakeInputIdx && !resumedAfterErr) {
      let lastToolError = '';
      for (let i = Math.max(0, lastWakeInputIdx + 1); i < lastErrMsgIdx; i++) {
        const x = tailSlice[i];
        if (x.status === 'ERROR' && x.type !== 'ERROR_MESSAGE' && (x.content || x.error)) {
          lastToolError = cleanTranscriptError(x.content || x.error);
        }
      }
      const errStep = tailSlice[lastErrMsgIdx];
      lastErrorStepIdx =
        typeof errStep.step_index === 'number'
          ? errStep.step_index
          : (lastPlannerIdx >= 0 ? lastPlannerIdx + 1 : 0) + lastErrMsgIdx;
      const apiErr = cleanTranscriptError(errStep.error || errStep.content);
      errorReason = lastToolError ? `${apiErr} (after tool error: ${lastToolError})` : apiErr;
      // When the error happened and which automatic retry attempt it was. buildFullState
      // combines these with the live member state to tell a retry in flight from a halt.
      retryAttempt = Number(API_RETRY_ATTEMPT_RE.exec(apiErr)?.[1] || 0);
      const errTs = Date.parse(String(errStep.created_at || ''));
      errorAtMs = Number.isFinite(errTs) && errTs > 0 ? errTs : Number(mtime) || 0;
      runState = 'error';
      parkedInSwarmWait = false;
      lastActivity = `⚠ ${oneLine(errorReason, 130)}`;
      quotaError = QUOTA_ERR_RE.test(errorReason);
    } else if (lastWakeInputIdx >= 0) {
      runState = 'working';
      parkedInSwarmWait = false;
      lastActivity = 'Thinking…';
    } else if (lastPlannerIdx >= 0) {
      const pr = safeSteps[lastPlannerIdx];
      const tcs = Array.isArray(pr.tool_calls) ? pr.tool_calls : [];
      lastPlannerContent = typeof pr.content === 'string' ? pr.content.trim() : '';
      if (tcs.some((tc) => tc.name === 'ask_question')) {
        askedQuestion = true;
      }
      if (tcs.length === 0) {
        runState = 'waiting';
        lastActivity = oneLine(lastPlannerContent || thinkingHeading(pr.thinking), 100);
      } else {
        const hasSwarmWait = tcs.some((tc) => tc.name === 'swarm_wait');
        const toolSteps = tailSlice.filter(
          (x) =>
            x.type !== 'ERROR_MESSAGE' &&
            x.type !== 'USER_INPUT' &&
            x.type !== 'SYSTEM_MESSAGE' &&
            x.type !== 'EPHEMERAL_MESSAGE'
        );
        const allDone =
          toolSteps.length >= tcs.length &&
          toolSteps.every((x) => x.status === 'DONE' || x.status === 'ERROR');
        if (hasSwarmWait && toolSteps.some((x) => x.status === 'DONE')) {
          runState = 'waiting';
          parkedInSwarmWait = true;
          lastActivity = 'Waiting on swarm board';
        } else {
          runState = 'working';
          const nonBoard = tcs.find((tc) => !BOARD_TOOL_LABELS[tc.name]) || tcs[tcs.length - 1];
          lastActivity = describeToolCall(nonBoard) || thinkingHeading(pr.thinking);
          let lastToolError = '';
          for (const x of toolSteps) {
            if (x.status === 'ERROR' && (x.content || x.error)) {
              lastToolError = cleanTranscriptError(x.content || x.error);
            }
          }
          if (lastToolError) {
            errorReason = lastToolError;
            if (QUOTA_ERR_RE.test(lastToolError)) quotaError = true;
            if (allDone) {
              lastActivity = `⚠ Tool error: ${oneLine(lastToolError, 120)}`;
            }
          }
        }
      }
    }
  }

  return {
    totalSteps,
    mtime,
    runState,
    parkedInSwarmWait,
    lastActivity: lastActivity || (runState === 'working' ? 'Thinking…' : 'Idle'),
    lastPlannerContent,
    lastPlannerStepIdx,
    lastErrorStepIdx,
    askedQuestion,
    quotaError,
    errorReason,
    errorAtMs,
    retryAttempt,
    hintedPath,
    hintedPaths,
    tail: recentTail.slice(-8),
  };
}

const transcriptCache = new Map();
const killedTranscriptCache = new Map();
const transcriptTokenCache = new Map();
const TRANSCRIPT_TOKEN_CHUNK_BYTES = 256 * 1024;

function accumulateStepTokenFields(step, target) {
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

function readPrefixFingerprint(fd, byteLen) {
  const len = Math.min(256, Math.max(0, Number(byteLen) || 0));
  if (len <= 0) return '';
  const buf = Buffer.allocUnsafe(len);
  const n = readSync(fd, buf, 0, len, 0);
  return createHash('sha256').update(buf.subarray(0, n)).digest('hex');
}

export function readTranscriptTokenUsage(p) {
  if (!p) return null;
  let st;
  try {
    st = statSync(p);
  } catch {
    transcriptTokenCache.delete(p);
    return null;
  }
  const size = Number(st.size || 0);
  const mtimeMs = Number(st.mtimeMs || 0);
  const ino = typeof st.ino === 'number' && Number.isFinite(st.ino) ? st.ino : 0;
  const dev = typeof st.dev === 'number' && Number.isFinite(st.dev) ? st.dev : 0;
  if (size <= 0) {
    transcriptTokenCache.delete(p);
    return null;
  }

  let entry = transcriptTokenCache.get(p);
  const inodeChanged = Boolean(entry && ino > 0 && (entry.ino !== ino || entry.dev !== dev));
  const shrunk = Boolean(entry && size < entry.offset);
  if (entry && !inodeChanged && !shrunk && entry.offset === size && entry.mtimeMs === mtimeMs) {
    return entry.lastResult;
  }

  let fd;
  try {
    fd = openSync(p, 'r');
    let contentReplaced = false;
    if (entry && !inodeChanged && !shrunk && entry.offset > 0 && entry.prefixLen > 0) {
      const currentHash = readPrefixFingerprint(fd, entry.prefixLen);
      if (currentHash !== entry.prefixHash) {
        contentReplaced = true;
      }
    }
    if (!entry || inodeChanged || shrunk || contentReplaced) {
      entry = {
        ino,
        dev,
        prefixLen: 0,
        prefixHash: '',
        offset: 0,
        mtimeMs: 0,
        size: 0,
        hasTokenFields: false,
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        lastResult: null,
      };
    }

    if (size > entry.offset) {
      const buf = Buffer.allocUnsafe(TRANSCRIPT_TOKEN_CHUNK_BYTES);
      let pos = entry.offset;
      let carry = [];
      let carryBytes = 0;
      let tooLong = false;
      let committedOffset = entry.offset;

      const parseLineBuf = (lineBuf, target) => {
        if (!lineBuf || lineBuf.length === 0) return;
        const text = lineBuf.toString('utf-8').trim();
        if (!text) return;
        try {
          accumulateStepTokenFields(JSON.parse(text), target);
        } catch {
          // Ignore malformed JSON line
        }
      };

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
          if (!bad) parseLineBuf(lineBuf, entry);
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

      entry.offset = committedOffset;
      if (entry.offset > entry.prefixLen && entry.prefixLen < 256) {
        const nextPrefixLen = Math.min(256, entry.offset);
        entry.prefixHash = readPrefixFingerprint(fd, nextPrefixLen);
        entry.prefixLen = nextPrefixLen;
      }

      // Evaluate any trailing bytes after the last newline without advancing committed offset,
      // so a partial line mid-write is retried cleanly and a final line without '\n' is never lost.
      const tailTotals = {
        hasTokenFields: false,
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
      };
      if (carry.length > 0 && !tooLong) {
        parseLineBuf(Buffer.concat(carry), tailTotals);
      }

      const hasTokenFields = entry.hasTokenFields || tailTotals.hasTokenFields;
      if (!hasTokenFields) {
        entry.lastResult = null;
      } else {
        const input_tokens = entry.input_tokens + tailTotals.input_tokens;
        const output_tokens = entry.output_tokens + tailTotals.output_tokens;
        const cache_read_tokens = entry.cache_read_tokens + tailTotals.cache_read_tokens;
        entry.lastResult = {
          input_tokens,
          output_tokens,
          cache_read_tokens,
          uncached_tokens: input_tokens + output_tokens,
        };
      }
    }

    entry.mtimeMs = mtimeMs;
    entry.size = size;
    transcriptTokenCache.set(p, entry);
    return entry.lastResult;
  } catch {
    return entry?.lastResult ?? null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function summarizeTranscript(appData, conv, opts = {}) {
  if (!appData || !conv || !ID_RE.test(conv)) return null;
  const isKilled = Boolean(opts?.killed);
  const killedKey = `${appData}::${conv}`;
  const p = join(appData, 'brain', conv, '.system_generated', 'logs', 'transcript.jsonl');
  if (isKilled && killedTranscriptCache.has(killedKey)) {
    const cachedKilled = killedTranscriptCache.get(killedKey);
    if (!cachedKilled) return null;
    const tokenUsage = readTranscriptTokenUsage(p);
    if (tokenUsage && cachedKilled.tokenUsage !== tokenUsage) {
      const updated = { ...cachedKilled, tokenUsage };
      killedTranscriptCache.set(killedKey, updated);
      return updated;
    }
    return cachedKilled;
  }
  const s = statOf(p);
  if (s.size < 0) {
    if (isKilled) killedTranscriptCache.set(killedKey, null);
    return null;
  }
  const tokenUsage = readTranscriptTokenUsage(p);
  const key = `${s.mtime}:${s.size}`;
  const hit = transcriptCache.get(p);
  if (hit && hit.key === key) {
    const data = tokenUsage ? { ...hit.data, tokenUsage } : hit.data;
    if (isKilled) killedTranscriptCache.set(killedKey, data);
    return data;
  }

  const { text } = readTailText(p);
  const steps = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      steps.push(JSON.parse(line));
    } catch {
      // ignore partial line
    }
  }

  const baseData = summarizeTranscriptSteps(steps, s.mtime);
  transcriptCache.set(p, { key, data: baseData });
  const data = tokenUsage ? { ...baseData, tokenUsage } : baseData;
  if (isKilled) killedTranscriptCache.set(killedKey, data);
  return data;
}

// ---------------------------------------------------------------------------
// Swarm & Local Fallback Board Discovery
// ---------------------------------------------------------------------------

const boardParsedCache = new Map();
function parseBoardJsonlFile(boardPath) {
  const r = readCached(boardPath);
  const raw = r.text || '';
  if (!raw) return [];
  const key = `${r.mtime}:${r.size}`;
  const hit = boardParsedCache.get(boardPath);
  if (hit && hit.key === key && hit.raw === raw) return hit.msgs;
  const msgs = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const m = JSON.parse(line);
      if (m && typeof m.seq === 'number') msgs.push(m);
    } catch {
      // skip malformed line
    }
  }
  boardParsedCache.set(boardPath, { key, raw, msgs });
  return msgs;
}

const RETIREMENT_POST_RE =
  /^\s*\[(?:done|retired|complete|completed|closed)\]\b|\b(?:session|swarm|wave)\s+retired\b|\ball\s+waves?\s+complete(?:d)?\s+and\s+retired\b|\bwork\s+moved\s+to\s+new\b/i;

export function classifySwarmLiveness({
  memberMap = {},
  boardMsgs = [],
  appData = null,
  isLocalBoard = false,
  repoRoot = '',
} = {}) {
  let liveWorkerCount = 0;
  let liveNonMonitorCount = 0;
  let killedWorkerCount = 0;
  const liveTaskWorkerConvs = [];

  for (const [name, m] of Object.entries(memberMap || {})) {
    if (!m || typeof m !== 'object') continue;
    const lowerName = String(name || '').trim().toLowerCase();
    const lowerRole = String(m.role || '').trim().toLowerCase();
    if (lowerName === 'coordinator' || lowerRole === 'coordinator') continue;
    const isMonitor = lowerName === 'monitor' || lowerRole === 'monitor';
    if (m.killed || String(m.state || '').toLowerCase() === 'killed') {
      killedWorkerCount++;
    } else {
      liveWorkerCount++;
      if (!isMonitor) {
        liveNonMonitorCount++;
        if (m.conversation_id) liveTaskWorkerConvs.push(String(m.conversation_id));
      }
    }
  }

  let latestRetirement = null;
  let latestWorkerActivitySeq = -1;
  let latestWorkerActivityMs = 0;
  for (const msg of boardMsgs || []) {
    if (!msg || typeof msg.seq !== 'number') continue;
    const author = String(msg.agent || '').trim().toLowerCase();
    const kind = String(msg.kind || '').trim().toLowerCase();
    const text = String(msg.text || '');
    const tMs = parseBoardTimeMs(msg.time || msg.ts) || 0;
    if (author === 'coordinator') {
      if (kind === 'brief') {
        if (msg.seq >= latestWorkerActivitySeq) latestWorkerActivitySeq = msg.seq;
        if (tMs > latestWorkerActivityMs) latestWorkerActivityMs = tMs;
      } else if (RETIREMENT_POST_RE.test(text)) {
        latestRetirement = { seq: msg.seq, timeMs: tMs, text: oneLine(text, 160) };
      }
    } else if (author) {
      if (msg.seq >= latestWorkerActivitySeq) latestWorkerActivitySeq = msg.seq;
      if (tMs > latestWorkerActivityMs) latestWorkerActivityMs = tMs;
    }
  }

  let hasPostRetireWorkerTurn = false;
  if (
    latestRetirement &&
    appData &&
    liveTaskWorkerConvs.length > 0 &&
    latestRetirement.timeMs > 0
  ) {
    for (const conv of liveTaskWorkerConvs) {
      if (!ID_RE.test(conv)) continue;
      const tStat = statOf(join(appData, 'brain', conv, '.system_generated', 'logs', 'transcript.jsonl'));
      if (tStat.mtime > latestRetirement.timeMs + 10_000) {
        hasPostRetireWorkerTurn = true;
        break;
      }
    }
  }

  const retiredAfterLastWorker =
    latestRetirement !== null &&
    latestRetirement.seq > latestWorkerActivitySeq &&
    !hasPostRetireWorkerTurn;
  const onlyMonitorLeftAfterReap =
    liveWorkerCount > 0 && liveNonMonitorCount === 0 && killedWorkerCount > 0;

  let isLive = false;
  if (isLocalBoard) {
    isLive = !retiredAfterLastWorker;
  } else {
    isLive = liveWorkerCount >= 1 && !retiredAfterLastWorker && !onlyMonitorLeftAfterReap;
  }

  let retiredReason = '';
  if (!isLive) {
    if (latestRetirement?.text) retiredReason = latestRetirement.text;
    else if (liveWorkerCount === 0 && killedWorkerCount > 0) {
      retiredReason = `All ${killedWorkerCount} workers completed and reaped`;
    } else if (onlyMonitorLeftAfterReap) {
      retiredReason = `All ${killedWorkerCount} task workers completed and reaped`;
    } else {
      retiredReason = 'No active or waiting swarm workers';
    }
  }

  return {
    isLive,
    isArchived: !isLive,
    liveWorkerCount,
    killedWorkerCount,
    retiredReason,
  };
}

const IGNORED_PATH_SEG_RE =
  /\/(?:\.gemini|\.antigravity|memory|\.local\/bin|\.cache|node_modules)\b|^\/google\/bin\//;
const IGNORED_GENERAL_NON_HOST_SEG_RE =
  /\/(?:memory|\.local\/bin|\.cache|node_modules)\b|^\/google\/bin\//;
const HOST_DATA_NAME_RE = /\/(?:\.gemini|\.antigravity)\b/;

// ---------------------------------------------------------------------------
// What the host knows about a conversation
// ---------------------------------------------------------------------------

export const CONV_LOOKUP_OK_TTL_MS = 60_000;
export const CONV_LOOKUP_EMPTY_TTL_MS = 30_000;
export const CONV_LOOKUP_TIMEOUT_MS = 2_000;
export const CONV_LOOKUP_MAX_RUNNING = 2;
export const CONV_LOOKUP_MAX_ENTRIES = 512;

// The project a folder belongs to: its git checkout (the main checkout for a linked
// worktree), or the folder itself when `init` has set it up. '' for a folder that is
// gone, lies under the host app's data folder without `init`, or is no project. Never a guess.
function projectRootOfFolder(rawPath, opts = {}) {
  const cleaned = cleanCandidateFsPath(rawPath);
  if (!cleaned || !isAbsolute(cleaned) || !existsSync(cleaned)) return '';
  const cleanedReal = safeRealpath(resolve(cleaned));
  const gitRoot = resolveMainGitRoot(cleaned, opts);
  if (gitRoot) {
    const inHostAppDataRoot = isAppDataPath(gitRoot, opts?.appDataDirs);
    const cleanedInAppData = isAppDataPath(cleaned, opts?.appDataDirs);
    if (inHostAppDataRoot && !runtimeStateDir(gitRoot)) return '';
    if (!inHostAppDataRoot && cleanedInAppData) {
      const isWorktreeOrClone =
        cleanedReal !== gitRoot && !cleanedReal.startsWith(`${gitRoot}${sep}`);
      if (!isWorktreeOrClone && !runtimeStateDir(gitRoot)) {
        try {
          if (statSync(join(cleanedReal, '.agents', 'coordinator')).isDirectory()) return cleanedReal;
        } catch {
          // not set up
        }
        return '';
      }
    }
    return gitRoot;
  }
  try {
    if (statSync(join(cleanedReal, '.agents', 'coordinator')).isDirectory()) return cleanedReal;
  } catch {
    // not a project
  }
  return '';
}

function folderOfUri(raw) {
  const txt = typeof raw === 'string' ? raw.trim() : '';
  if (!txt) return '';
  let fsPath = txt;
  if (txt.startsWith('file://')) {
    try {
      fsPath = fileURLToPath(txt);
    } catch {
      return '';
    }
  }
  return isAbsolute(fsPath) ? fsPath : '';
}

// Reads the few fields the board needs from the host's answer for one conversation, and
// nothing else: the answer for a worker is large, since it holds the worker's brief.
// A field that is missing counts the same as an empty one. The result is small and safe
// to keep:
//   rootConversationId  the conversation this one was started from (a swarm's coordinator
//                       for a swarm worker)
//   folderRoot          the project folder, '' when it is not known
//   slug                the project name in `owner/repo` form, '' when the host has none
//   outsideProject      the host says the conversation has no folder at all
//   known               a project folder was found
// Workspaces in more than one project give no folder: the first is not taken. A folder
// that no longer exists (a worker's own folder is deleted when its swarm ends) gives no
// folder either, and the other fields still stand.
export function parseConversationProject(answer) {
  const out = {
    known: false,
    reason: '',
    rootConversationId: '',
    folderRoot: '',
    slug: '',
    outsideProject: false,
    multiProject: false,
  };
  if (!answer || typeof answer !== 'object') {
    out.reason = 'The host gave no answer for this conversation.';
    return out;
  }
  const hostError = answer.error;
  if (typeof hostError === 'string' ? hostError.trim() : Boolean(hostError)) {
    out.reason = 'The host does not know this conversation.';
    return out;
  }
  const event = answer.response?.conversationMetadata || answer.response?.conversation_metadata;
  const meta = event && typeof event === 'object' ? event.metadata : null;
  if (!meta || typeof meta !== 'object') {
    out.reason = 'The host answer names no conversation.';
    return out;
  }
  const rootId = meta.rootConversationId ?? meta.root_conversation_id;
  if (typeof rootId === 'string' && ID_RE.test(rootId)) out.rootConversationId = rootId;
  const listOf = (v) => (Array.isArray(v) ? v : []);
  const workspaces = listOf(meta.workspaces);
  const uris = listOf(meta.workspaceUris ?? meta.workspace_uris);
  const folders = [];
  const names = new Set();
  for (const ws of workspaces) {
    if (!ws || typeof ws !== 'object') continue;
    const folder =
      folderOfUri(ws.gitRootAbsoluteUri ?? ws.git_root_absolute_uri) ||
      folderOfUri(ws.workspaceFolderAbsoluteUri ?? ws.workspace_folder_absolute_uri);
    if (folder) folders.push(folder);
    const name = ws.repository?.computedName ?? ws.repository?.computed_name;
    if (typeof name === 'string' && name.trim()) names.add(name.trim());
  }
  if (folders.length === 0) {
    for (const uri of uris) {
      const folder = folderOfUri(uri);
      if (folder) folders.push(folder);
    }
  }
  if (names.size === 1) out.slug = [...names][0];
  if (workspaces.length === 0 && uris.length === 0) {
    out.outsideProject = true;
    out.reason = 'This conversation is outside any project.';
    return out;
  }
  const roots = new Set();
  for (const folder of folders) {
    const root = projectRootOfFolder(folder);
    if (root) roots.add(root);
  }
  if (roots.size > 1 || names.size > 1) {
    out.slug = '';
    out.multiProject = true;
    out.reason = PROJECT_MULTI_MESSAGE;
    return out;
  }
  if (roots.size === 0) {
    out.reason = 'The folder of this conversation is gone or is not a project.';
    return out;
  }
  out.folderRoot = [...roots][0];
  out.known = true;
  return out;
}

// Asks the host about conversations without ever making a board refresh wait. `get`
// answers at once from what is already known and starts a call in the background when
// the answer is missing or old. A call has a time limit, at most two run at a time, and
// only the small result above is kept. A good answer is kept for a minute, since a
// conversation's folder can change; a failed, slow or empty one for half a minute.
export function createConversationLookup({
  fetchMetadata = null,
  now = Date.now,
  okTtlMs = CONV_LOOKUP_OK_TTL_MS,
  emptyTtlMs = CONV_LOOKUP_EMPTY_TTL_MS,
  timeoutMs = CONV_LOOKUP_TIMEOUT_MS,
  maxRunning = CONV_LOOKUP_MAX_RUNNING,
  maxEntries = CONV_LOOKUP_MAX_ENTRIES,
} = {}) {
  const entries = new Map();
  // The newest answer goes to the end; the oldest are dropped when there are too many.
  const keep = (id, entry) => {
    entries.delete(id);
    entries.set(id, entry);
    while (entries.size > maxEntries) entries.delete(entries.keys().next().value);
  };
  const running = new Map();
  const start = (id) => {
    if (typeof fetchMetadata !== 'function' || running.has(id) || running.size >= maxRunning) return;
    let timer = null;
    const limit = new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('time limit')), timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
    });
    let asked;
    try {
      asked = Promise.resolve(fetchMetadata(id));
    } catch (err) {
      asked = Promise.reject(err);
    }
    const call = Promise.race([asked, limit])
      .then((answer) => {
        const info = parseConversationProject(answer);
        // A top-level chat names itself as its root, which places it nowhere.
        const startedByAnother = Boolean(info.rootConversationId && info.rootConversationId !== id);
        const usable = info.known || info.outsideProject || info.multiProject || startedByAnother;
        keep(id, { info: usable ? info : null, at: now(), ttl: usable ? okTtlMs : emptyTtlMs });
      })
      .catch(() => {
        keep(id, { info: null, at: now(), ttl: emptyTtlMs });
      })
      .finally(() => {
        clearTimeout(timer);
        running.delete(id);
      });
    running.set(id, call);
  };
  return {
    get(id) {
      if (typeof id !== 'string' || !ID_RE.test(id)) return null;
      const entry = entries.get(id);
      if (!entry) {
        start(id);
        return null;
      }
      const age = now() - entry.at;
      if (age < entry.ttl) return entry.info;
      start(id);
      // The last good answer stands while the new call runs, for no longer than a call may take.
      return entry.info && age < entry.ttl + timeoutMs ? entry.info : null;
    },
    settled() {
      return Promise.allSettled([...running.values()]).then(() => undefined);
    },
    snapshot() {
      return Object.fromEntries([...entries].map(([id, e]) => [id, e.info]));
    },
  };
}

// The host call itself. Its output is parsed and dropped: it is never logged or saved.
function fetchConversationMetadataFromHost(convId) {
  return new Promise((resolvePromise, rejectPromise) => {
    const exe = process.env.ANTIGRAVITY_AGENTAPI_EXE;
    const file = exe || 'agentapi';
    const args = exe
      ? ['agentapi', 'get-conversation-metadata', convId]
      : ['get-conversation-metadata', convId];
    execFile(
      file,
      args,
      { timeout: CONV_LOOKUP_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
      (err, stdout) => {
        if (err) {
          rejectPromise(new Error('the host call failed'));
          return;
        }
        try {
          resolvePromise(JSON.parse(stdout));
        } catch {
          rejectPromise(new Error('the host answer could not be read'));
        }
      }
    );
  });
}

// The lookup the running board uses. Tests and the command line have none.
let activeConversationLookup = null;
export function setConversationLookup(lookup) {
  activeConversationLookup = lookup || null;
}

// The project a piece of text from outside points at: a board message, or a tool call in a
// transcript. Two rules hold for all of it. Only a full path names a folder (see
// resolveMainGitRoot), so nothing is read against the folder the board runs in. And the
// plugin's own folder is never the answer: every coordinator reads its skill file and
// runs its commands there, so text that names it proves nothing. The plugin can still be
// the project when the page or the host says so.
let pluginFolders = null;
function projectRootFromText(rawPath, opts = {}) {
  const cleaned = cleanCandidateFsPath(rawPath);
  if (!cleaned) return '';
  if (opts?.mustExist && (!isAbsolute(cleaned) || !existsSync(resolve(cleaned)))) return '';
  const root = resolveMainGitRoot(cleaned, opts);
  if (!root) return '';
  if (!pluginFolders) {
    pluginFolders = new Set([PLUGIN_ROOT, safeRealpath(PLUGIN_ROOT), resolveMainGitRoot(PLUGIN_ROOT) || PLUGIN_ROOT]);
  }
  if (pluginFolders.has(root)) return '';
  const inHostAppDataRoot = HOST_DATA_NAME_RE.test(root) || isAppDataPath(root, opts?.appDataDirs);
  const cleanedResolved = realizeExistingPrefix(cleaned);
  const cleanedInHostAppData =
    HOST_DATA_NAME_RE.test(cleaned) ||
    HOST_DATA_NAME_RE.test(cleanedResolved) ||
    isAppDataPath(cleaned, opts?.appDataDirs);
  if (inHostAppDataRoot) {
    if (!runtimeStateDir(root)) return '';
  } else if (cleanedInHostAppData) {
    const isWorktreeOrClone =
      cleanedResolved !== root && !cleanedResolved.startsWith(`${root}${sep}`);
    if (!isWorktreeOrClone && !runtimeStateDir(root)) return '';
  }
  return root;
}

function projectRootFromTranscript(tr, opts = {}) {
  const candidates =
    Array.isArray(tr?.hintedPaths) && tr.hintedPaths.length > 0
      ? tr.hintedPaths
      : tr?.hintedPath
      ? [tr.hintedPath]
      : [];
  for (const p of candidates) {
    const root = projectRootFromText(p, opts);
    if (root) return root;
  }
  return '';
}

function scanBoardMsgsForRepoRoot(boardMsgs = [], opts = {}) {
  const priorityPatterns = [
    /WORKSPACE_PATH\*{0,2}:\*{0,2}\s*['"`(\[]?([^\s"'`):,;<>\]]+)/g,
    /--repo(?:-dir)?[=\s]+['"`(\[]?([^\s"'`):,;<>\]]+)/g,
    /((?:~\/|\/)[^\s"'`):,;<>\]]+?\/\.coord-worktrees\/[^\s/"'`):,;<>\]]+)/g,
  ];
  const statedWorkFolderPaths = new Set();
  // A message that states the work folder outright is believed first. A stated work
  // folder that no longer exists names no project and is never walked up in the general pass.
  for (let i = boardMsgs.length - 1; i >= 0; i--) {
    const txt = String(boardMsgs[i]?.text || '');
    for (const re of priorityPatterns) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(txt)) !== null) {
        const cand = cleanCandidateFsPath(m[1]);
        if (cand) statedWorkFolderPaths.add(cand);
        const root = projectRootFromText(cand, { ...opts, mustExist: true });
        if (root) return root;
      }
    }
  }

  const generalPathRe =
    /(?:~\/|\/(?:usr|home|Users|var|opt|tmp|private|workspace|workspaces|mnt|Volumes)\/)[^\s"'`):,;<>\]]+/g;
  for (let i = boardMsgs.length - 1; i >= 0; i--) {
    const txt = String(boardMsgs[i]?.text || '');
    generalPathRe.lastIndex = 0;
    let m;
    while ((m = generalPathRe.exec(txt)) !== null) {
      const cand = cleanCandidateFsPath(m[0]);
      if (!cand || IGNORED_GENERAL_NON_HOST_SEG_RE.test(cand) || statedWorkFolderPaths.has(cand)) {
        continue;
      }
      const root = projectRootFromText(cand, opts);
      if (root) return root;
    }
  }

  // A path inside the plugin's own folder proves nothing: every coordinator reads its
  // skill file there. It is not taken as the project.
  return '';
}

function inferNativeSwarmRepoRoot({ id = '', appData = null, memberMap = {}, boardMsgs = [], appDataDirs = null } = {}) {
  const opts = appDataDirs ? { appDataDirs } : appData ? { appDataDirs: [appData] } : {};
  const fromBoard = scanBoardMsgsForRepoRoot(boardMsgs, opts);
  if (fromBoard) return fromBoard;

  if (appData && id && ID_RE.test(id)) {
    const coordTr = summarizeTranscript(appData, id);
    const root = projectRootFromTranscript(coordTr, opts);
    if (root) return root;
  }

  const memberEntries = Object.values(memberMap || {});
  for (let i = 0; i < Math.min(memberEntries.length, 16); i++) {
    const conv = memberEntries[i]?.conversation_id || '';
    if (!appData || !conv || !ID_RE.test(conv)) continue;
    const tr = summarizeTranscript(appData, conv, { killed: Boolean(memberEntries[i]?.killed) });
    const root = projectRootFromTranscript(tr, opts);
    if (root) return root;
  }

  if (appData && id) {
    const wtRoot = join(appData, 'worktrees', id);
    if (existsSync(wtRoot)) {
      try {
        for (const sub of readdirSync(wtRoot).slice(0, 6)) {
          const root = projectRootFromText(join(wtRoot, sub), opts);
          if (root) return root;
        }
      } catch {
        // ignore
      }
    }
  }

  // Not known. The host is asked next (see withHostProjects); the plugin's folder and
  // the folder the board runs in are never used in its place.
  return '';
}

const swarmSummaryCache = new Map();
function resolveNativeSwarmSummary({ id, appData, sdir, bPath, ms, bs, memberMap, appDataDirs = null }) {
  // The coordinator's transcript is part of the key: a folder can first show up there, with
  // the member list and the board unchanged.
  const ts = id && appData ? statOf(join(appData, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl')) : { mtime: 0, size: -1 };
  const cacheKey = `${ms.mtime}:${ms.size}:${bs.mtime}:${bs.size}:${ts.mtime}:${ts.size}`;
  const cached = swarmSummaryCache.get(sdir);
  if (
    cached &&
    cached.key === cacheKey &&
    (!cached.data.repoRoot || existsSync(cached.data.repoRoot))
  ) {
    return cached.data;
  }

  const boardMsgs = parseBoardJsonlFile(bPath);
  const repoRoot = inferNativeSwarmRepoRoot({ id, appData, memberMap, boardMsgs, appDataDirs });
  const repoSlug = repoRoot ? readLocalRepoMetadataSync(repoRoot).repoSlug : '';
  const liveness = classifySwarmLiveness({
    memberMap,
    boardMsgs,
    appData,
    isLocalBoard: false,
    repoRoot,
  });
  const data = {
    repoRoot,
    repoSlug,
    ...liveness,
  };
  swarmSummaryCache.set(sdir, { key: cacheKey, data });
  return data;
}

function inferRepoRootFromSwarm(swarm, boardMsgs, enrichedMembers = {}, opts = {}) {
  const pathOpts = opts?.appDataDirs
    ? opts
    : swarm?.appData
    ? { appDataDirs: [swarm.appData] }
    : {};
  if (swarm?.repoRoot) {
    const explicit = projectRootOfFolder(swarm.repoRoot, pathOpts);
    if (explicit) return explicit;
  }

  const fromBoard = scanBoardMsgsForRepoRoot(boardMsgs, pathOpts);
  if (fromBoard) return fromBoard;

  for (const mem of Object.values(enrichedMembers)) {
    const root = projectRootFromTranscript(mem?.tr, pathOpts);
    if (root) return root;
  }

  if (process.env.COORDINATOR_TARGET_REPO) {
    const envRoot = projectRootOfFolder(resolve(process.env.COORDINATOR_TARGET_REPO), pathOpts);
    if (envRoot) return envRoot;
  }

  // Not known: the caller shows the swarm and touches no project's files.
  return '';
}

// Project folders learned in memory from a swarm's coordinator chat or a confirmed
// worker chat when messages, transcripts, and the host answer name none. Held for the
// life of this board process only and never written to disk.
const learnedSwarmRepoRoots = new Map();
// Last valid project folder resolved for each native swarm in this board process, kept in
// memory only so a swarm keeps its project if its newest/only stated work folder is deleted.
const rememberedSwarmRepoRoots = new Map();

// Fills in the project of a swarm whose messages and transcripts name none, from what the
// host knows about its coordinator's conversation (the swarm's id) or, failing that, a
// folder learned or remembered in memory for that swarm. Only live swarms, the swarm asked
// for and the swarm of the conversation are looked up, so other ended swarms cost no host calls.
function withHostProjects(swarms, lookup, alsoIds = [], { appDataDirs = null } = {}) {
  if (!Array.isArray(swarms)) return swarms;
  const placed = swarms.map((s) => {
    if (!s || s.isLocalBoard) return s;
    const pathOpts = appDataDirs
      ? { appDataDirs }
      : s.appData
      ? { appDataDirs: [s.appData] }
      : {};
    if (s.repoRoot) {
      // A project named in messages or transcripts beats any previously learned folder.
      learnedSwarmRepoRoots.delete(s.id);
      rememberedSwarmRepoRoots.set(s.id, s.repoRoot);
      return s;
    }
    const wanted = alsoIds.includes(s.id) || (s.isLive !== false && !s.isArchived);
    if (lookup && wanted) {
      const info = lookup.get(s.id);
      if (info?.known) {
        learnedSwarmRepoRoots.delete(s.id);
        rememberedSwarmRepoRoots.set(s.id, info.folderRoot);
        return {
          ...s,
          repoRoot: info.folderRoot,
          repoSlug: readLocalRepoMetadataSync(info.folderRoot).repoSlug || info.slug || '',
        };
      }
    }
    const learned = learnedSwarmRepoRoots.get(s.id) || '';
    const validLearned = learned ? projectRootOfFolder(learned, pathOpts) : '';
    if (validLearned) {
      return {
        ...s,
        repoRoot: validLearned,
        repoSlug: readLocalRepoMetadataSync(validLearned).repoSlug || '',
        _learnedRepoRoot: true,
      };
    }
    if (learned) learnedSwarmRepoRoots.delete(s.id);
    const remembered = rememberedSwarmRepoRoots.get(s.id) || '';
    const validRemembered = remembered ? projectRootOfFolder(remembered, pathOpts) : '';
    if (validRemembered) {
      return {
        ...s,
        repoRoot: validRemembered,
        repoSlug: readLocalRepoMetadataSync(validRemembered).repoSlug || '',
        _rememberedRepoRoot: true,
      };
    }
    if (remembered) rememberedSwarmRepoRoots.delete(s.id);
    return s;
  });
  return dropShadowedLocalBoards(placed);
}

const LIST_SWARMS_TTL_MS = 5000;
const listSwarmsCache = new Map();
let nativeBrainScanCache = { ts: 0, appDataSig: '', found: [], nonSwarmRecent: [] };

export function listSwarms(currentConvId = '', explicitRepoDir = '', opts = {}) {
  const hasCustomOpts = Boolean(opts && Object.keys(opts).length > 0);
  const appDataDirs = Array.isArray(opts?.appDataDirs) ? opts.appDataDirs : findAppDataDirs();
  const appDataSig = appDataDirs.join('|');
  const resolvedExplicitForKey = explicitRepoDir
    ? projectRootOfFolder(explicitRepoDir, { appDataDirs })
    : '';
  const listCacheKey = `${currentConvId || ''}::${resolvedExplicitForKey || ''}::${appDataSig}`;
  const nowTs = Date.now();
  if (!hasCustomOpts) {
    const cachedList = listSwarmsCache.get(listCacheKey);
    if (cachedList && nowTs - cachedList.ts < LIST_SWARMS_TTL_MS) {
      return cachedList.data;
    }
  }

  const found = [];
  const seen = new Set();
  const transcriptRepoCandidates = [];

  if (
    !hasCustomOpts &&
    nativeBrainScanCache.ts > 0 &&
    nowTs - nativeBrainScanCache.ts < LIST_SWARMS_TTL_MS &&
    nativeBrainScanCache.appDataSig === appDataSig
  ) {
    for (const s of nativeBrainScanCache.found) {
      seen.add(s.id);
      found.push(s);
    }
    for (const appData of appDataDirs) {
      if (currentConvId && ID_RE.test(currentConvId)) {
        const tr = summarizeTranscript(appData, currentConvId);
        const root = projectRootFromTranscript(tr, { appDataDirs });
        if (root) transcriptRepoCandidates.push(root);
      }
    }
    for (const r of nativeBrainScanCache.nonSwarmRecent) {
      transcriptRepoCandidates.push(r);
    }
  } else {
    const recentRoots = [];
    for (const appData of appDataDirs) {
      let entries = [];
      try {
        entries = readdirSync(join(appData, 'brain'));
      } catch {
        continue;
      }

      if (currentConvId && ID_RE.test(currentConvId)) {
        const tr = summarizeTranscript(appData, currentConvId);
        const root = projectRootFromTranscript(tr, { appDataDirs });
        if (root) transcriptRepoCandidates.push(root);
      }

      const nonSwarmRecent = [];
      for (const id of entries) {
        if (seen.has(id) || !ID_RE.test(id)) continue;
        const sdir = join(appData, 'brain', id, '.system_generated', 'swarm');
        const mPath = join(sdir, 'members.json');
        const bPath = join(sdir, 'board.jsonl');
        if (!existsSync(mPath)) {
          const tPath = join(appData, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
          const ts = statOf(tPath);
          if (ts.size >= 0) {
            nonSwarmRecent.push({ appData, id, mtime: ts.mtime });
          }
          continue;
        }
        seen.add(id);
        const ms = statOf(mPath);
        const bs = statOf(bPath);
        const rosterRaw = readCached(mPath).text;
        let title = 'Coordinator Swarm';
        let memberMap = {};
        try {
          const parsed = JSON.parse(rosterRaw || '{}');
          title = parsed.title || 'Coordinator Swarm';
          memberMap = parsed.members || {};
        } catch {
          // ignore
        }
        const summary = resolveNativeSwarmSummary({
          id,
          appData,
          sdir,
          bPath,
          ms,
          bs,
          memberMap,
          appDataDirs,
        });
        found.push({
          id,
          isLocalBoard: false,
          repoRoot: summary.repoRoot || '',
          repoSlug: summary.repoSlug || '',
          isLive: summary.isLive,
          isArchived: summary.isArchived,
          liveWorkerCount: summary.liveWorkerCount,
          retiredReason: summary.retiredReason || '',
          appData,
          swarmDir: sdir,
          boardPath: bPath,
          title,
          members: memberMap,
          memberCount: Object.keys(memberMap).length,
          updatedAt: Math.max(ms.mtime, bs.mtime),
        });
      }

      nonSwarmRecent.sort((a, b) => b.mtime - a.mtime);
      for (const item of nonSwarmRecent.slice(0, 6)) {
        const tr = summarizeTranscript(item.appData, item.id);
        const rRoot = projectRootFromTranscript(tr, { appDataDirs });
        if (rRoot) {
          recentRoots.push(rRoot);
          transcriptRepoCandidates.push(rRoot);
        }
      }
    }
    if (!hasCustomOpts) {
      nativeBrainScanCache = {
        ts: nowTs,
        appDataSig,
        found: [...found],
        nonSwarmRecent: recentRoots,
      };
    }
  }

  const nativeRepoRoots = new Set();
  const nativeRepoSlugs = new Set();
  for (const s of found) {
    if (!s.isLocalBoard) {
      if (s.repoRoot) nativeRepoRoots.add(s.repoRoot);
      if (s.repoSlug && !s.repoSlug.startsWith('local/')) nativeRepoSlugs.add(s.repoSlug);
    }
  }

  // Also discover local fallback boards (<repo>/.agents/coordinator/runtime/board.jsonl)
  // ONLY when no native swarm already exists for the same repository.
  const localRepoCandidates = [];
  if (explicitRepoDir) {
    localRepoCandidates.push(projectRootOfFolder(explicitRepoDir, { appDataDirs }));
  }
  if (!opts?.skipEnvRepo && process.env.COORDINATOR_TARGET_REPO) {
    localRepoCandidates.push(
      projectRootOfFolder(resolve(process.env.COORDINATOR_TARGET_REPO), { appDataDirs })
    );
  }
  localRepoCandidates.push(...transcriptRepoCandidates);
  // The folder the board process runs in is no project of anyone's: only a folder a
  // caller names is looked at.
  if (opts?.cwd) {
    localRepoCandidates.push(resolveMainGitRoot(opts.cwd));
  }

  for (const repoRoot of localRepoCandidates) {
    if (!repoRoot) continue;
    if (nativeRepoRoots.has(repoRoot)) continue;
    const localBoardPath = join(repoRoot, '.agents', 'coordinator', 'runtime', 'board.jsonl');
    const localTransitionsPath = join(
      repoRoot,
      '.agents',
      'coordinator',
      'runtime',
      'transitions.jsonl'
    );
    const localArchivePath = join(
      repoRoot,
      '.agents',
      'coordinator',
      'runtime',
      'archive.jsonl'
    );
    const localMembersPath = join(repoRoot, '.agents', 'coordinator', 'runtime', 'members.json');
    if (
      !existsSync(localBoardPath) &&
      !existsSync(localTransitionsPath) &&
      !existsSync(localArchivePath) &&
      !existsSync(localMembersPath)
    ) {
      continue;
    }
    const meta = readLocalRepoMetadataSync(repoRoot);
    if (!meta.repoSlug.startsWith('local/') && nativeRepoSlugs.has(meta.repoSlug)) continue;

    const localId = `local-${basename(repoRoot)}`;
    if (seen.has(localId)) continue;
    seen.add(localId);
    const bs = statOf(localBoardPath);
    const ts = statOf(localTransitionsPath);
    const as = statOf(localArchivePath);
    const ms = statOf(localMembersPath);
    let localTitle = `Local Board · ${meta.repoSlug}`;
    let localMemberMap = {};
    if (ms.size > 0) {
      const { text: rosterRaw } = readCached(localMembersPath, 512 * 1024);
      try {
        const parsed = JSON.parse(rosterRaw || '{}');
        if (parsed && typeof parsed === 'object') {
          if (parsed.title) localTitle = String(parsed.title);
          if (parsed.members && typeof parsed.members === 'object') {
            localMemberMap = parsed.members;
          }
        }
      } catch {
        // ignore malformed members.json
      }
    }
    const localBoardMsgs = existsSync(localBoardPath) ? parseBoardJsonlFile(localBoardPath) : [];
    const liveness = classifySwarmLiveness({
      memberMap: localMemberMap,
      boardMsgs: localBoardMsgs,
      appData: appDataDirs[0] || null,
      isLocalBoard: true,
      repoRoot,
    });
    found.push({
      id: localId,
      isLocalBoard: true,
      repoRoot,
      repoSlug: meta.repoSlug || '',
      isLive: liveness.isLive,
      isArchived: liveness.isArchived,
      liveWorkerCount: liveness.liveWorkerCount,
      retiredReason: liveness.retiredReason || '',
      appData: appDataDirs[0] || null,
      swarmDir: dirname(localBoardPath),
      boardPath: localBoardPath,
      title: localTitle,
      members: localMemberMap,
      memberCount: Object.keys(localMemberMap).length,
      updatedAt: Math.max(bs.mtime, ts.mtime, as.mtime, ms.mtime, 0),
    });
  }

  found.sort((a, b) => {
    const liveDiff = Number(Boolean(b.isLive)) - Number(Boolean(a.isLive));
    if (liveDiff !== 0) return liveDiff;
    if (b.isLive && a.isLive) {
      const nativeDiff = Number(!b.isLocalBoard) - Number(!a.isLocalBoard);
      if (nativeDiff !== 0) return nativeDiff;
    }
    return (b.updatedAt || 0) - (a.updatedAt || 0);
  });
  if (!hasCustomOpts) {
    listSwarmsCache.set(listCacheKey, { ts: nowTs, data: found });
  }
  return found;
}

function resolveConvHintedRepo(currentConvId, appDataDirsOverride = null) {
  if (!currentConvId || !ID_RE.test(currentConvId)) return '';
  const dirs = Array.isArray(appDataDirsOverride) ? appDataDirsOverride : findAppDataDirs();
  for (const appData of dirs) {
    const tr = summarizeTranscript(appData, currentConvId);
    const root = projectRootFromTranscript(tr, { appDataDirs: dirs });
    if (root) return root;
  }
  return '';
}

function swarmMatchesRepo(s, repoRoot, repoSlug = '') {
  if (!s) return false;
  if (repoRoot && s.repoRoot && s.repoRoot === repoRoot) return true;
  if (repoSlug && !repoSlug.startsWith('local/') && s.repoSlug === repoSlug) return true;
  return false;
}

// Which swarm a board request gets, or null for none. In order:
//   1. A swarm picked by hand (`requestedSwarmId`), wherever the page was opened. One that
//      no longer exists is ignored.
//   2. Membership, which outranks the folder: the conversation is a live swarm's
//      coordinator or is in its member list, even when the conversation's own folder is
//      another project or a separate clone. The second source is the root conversation id
//      the host reports (`opts.convInfo`), and it counts only when it names a known swarm:
//      a helper of an ordinary chat has a root id too and is no member. For a folder other
//      than the swarm's, a project name that differs from the swarm's makes the project
//      unknown; an empty name leaves the swarm match to decide.
//   3. Otherwise the conversation's project, strictly: only swarms of that project, and
//      none when it has none. Another project's live swarm is never offered.
//   4. With no project (the sidebar dashboard, or a chat the host says is outside any
//      project): the one live swarm on the machine. With none, or more than one, there is
//      no automatic choice.
// A conversation whose project the host could not tell gets no swarm.
export function selectSwarm(
  swarms,
  requestedSwarmId,
  currentConvId,
  explicitRepoRoot = '',
  opts = {}
) {
  if (!Array.isArray(swarms) || !swarms.length) return null;
  if (requestedSwarmId) {
    const hit = swarms.find((s) => s.id === requestedSwarmId);
    if (hit) return hit;
  }
  const isLive = (s) => Boolean(s) && s.isLive !== false && !s.isArchived;
  const convInfo = opts?.convInfo || null;
  const lookupActive = Boolean(opts?.lookupActive || convInfo);

  const normalizedExplicitRoot = explicitRepoRoot
    ? projectRootOfFolder(explicitRepoRoot, { appDataDirs: opts?.appDataDirs || null }) || ''
    : '';
  const explicitRepoSlug = normalizedExplicitRoot
    ? readLocalRepoMetadataSync(normalizedExplicitRoot).repoSlug
    : '';

  let convMatchedSwarm = null;
  if (currentConvId && ID_RE.test(currentConvId)) {
    // A live swarm is looked for first: a conversation can be on the list of an ended
    // swarm and of a live one.
    const coordinates = (s) => s.id === currentConvId;
    const lists = (s) => Object.values(s.members || {}).some((m) => m?.conversation_id === currentConvId);
    convMatchedSwarm =
      swarms.find((s) => isLive(s) && coordinates(s)) ||
      swarms.find((s) => isLive(s) && lists(s)) ||
      swarms.find(coordinates) ||
      swarms.find(lists) ||
      null;
    if (!convMatchedSwarm && convInfo?.rootConversationId && convInfo.rootConversationId !== currentConvId) {
      const rootSwarm = swarms.find((s) => s.id === convInfo.rootConversationId) || null;
      if (rootSwarm) {
        const sameFolder = Boolean(
          convInfo.folderRoot && rootSwarm.repoRoot && convInfo.folderRoot === rootSwarm.repoRoot
        );
        const namesDiffer = Boolean(
          convInfo.slug && rootSwarm.repoSlug && convInfo.slug !== rootSwarm.repoSlug
        );
        // In a folder of its own under another project's name: the project is unknown.
        if (!sameFolder && namesDiffer) return null;
        convMatchedSwarm = rootSwarm;
      }
    }
    // A live swarm the conversation belongs to is the answer, whatever its folder. A
    // conversation of an ended swarm gets its project's live swarm below instead.
    if (isLive(convMatchedSwarm)) return convMatchedSwarm;
    // An ended swarm does not outrank the folder. A conversation that is now in another
    // project gets nothing of the old one.
    const convFolder = normalizedExplicitRoot || (convInfo?.known ? convInfo.folderRoot : '');
    if (convMatchedSwarm && convFolder) {
      const folderSlug = normalizedExplicitRoot
        ? explicitRepoSlug
        : readLocalRepoMetadataSync(convFolder).repoSlug;
      if (!swarmMatchesRepo(convMatchedSwarm, convFolder, folderSlug)) convMatchedSwarm = null;
    }
  }

  const hintedConvRoot =
    (convMatchedSwarm?.repoRoot || '') ||
    (convInfo?.known ? convInfo.folderRoot : '') ||
    (!lookupActive && currentConvId
      ? resolveConvHintedRepo(currentConvId, opts?.appDataDirs || null)
      : '');
  const candidateRoots = [];
  if (normalizedExplicitRoot) candidateRoots.push(normalizedExplicitRoot);
  if (hintedConvRoot && !candidateRoots.includes(hintedConvRoot)) {
    candidateRoots.push(hintedConvRoot);
  }

  for (const targetRoot of candidateRoots) {
    const targetSlug =
      targetRoot === normalizedExplicitRoot
        ? explicitRepoSlug
        : readLocalRepoMetadataSync(targetRoot).repoSlug;
    const repoSwarms = swarms.filter((s) => swarmMatchesRepo(s, targetRoot, targetSlug));
    if (repoSwarms.length > 0) {
      const liveNative = repoSwarms.find((s) => isLive(s) && !s.isLocalBoard);
      if (liveNative) return liveNative;
      const liveAny = repoSwarms.find((s) => isLive(s));
      if (liveAny) return liveAny;
      if (convMatchedSwarm && repoSwarms.includes(convMatchedSwarm)) return convMatchedSwarm;
      return repoSwarms[0];
    }
  }
  // The project is known and has no swarm of its own.
  if (candidateRoots.length > 0) return convMatchedSwarm || null;

  // A conversation whose project the host could not tell.
  if (currentConvId && lookupActive && !convInfo?.outsideProject) return convMatchedSwarm || null;

  // No project at all: the one live swarm on the machine, and no choice among several.
  const live = swarms.filter((s) => isLive(s));
  if (live.length === 1) return live[0];
  return convMatchedSwarm || null;
}

// A project's local board is not listed beside a swarm of the same project. The list is
// first built before the host has placed every swarm, so a swarm whose messages name no
// folder yet would otherwise appear twice: once as itself and once as a local board.
export function dropShadowedLocalBoards(swarms) {
  if (!Array.isArray(swarms)) return swarms;
  const nativeRoots = new Set(
    swarms.filter((s) => s && !s.isLocalBoard && s.repoRoot && s.isLive !== false && !s.isArchived).map((s) => s.repoRoot)
  );
  return swarms.filter((s) => !(s?.isLocalBoard && nativeRoots.has(s.repoRoot)));
}

// A conversation a swarm started, not on its member list, in a folder of its own that
// carries another project's name: its project is unknown.
function cloneNameConflict(swarms, currentConvId, convInfo) {
  const rootId = convInfo?.rootConversationId || '';
  if (!currentConvId || !rootId || rootId === currentConvId || !Array.isArray(swarms)) return false;
  const rootSwarm = swarms.find((s) => s.id === rootId);
  if (!rootSwarm) return false;
  const listed = swarms.some(
    (s) =>
      s.id === currentConvId ||
      Object.values(s.members || {}).some((m) => m?.conversation_id === currentConvId)
  );
  if (listed) return false;
  const sameFolder = Boolean(convInfo.folderRoot && rootSwarm.repoRoot && convInfo.folderRoot === rootSwarm.repoRoot);
  const namesDiffer = Boolean(convInfo.slug && rootSwarm.repoSlug && convInfo.slug !== rootSwarm.repoSlug);
  return !sameFolder && namesDiffer;
}

// What the page needs to list a swarm in its dropdown.
function swarmsForPage(swarms, repoRoot, repoSlug, activeSwarmId = '') {
  return (Array.isArray(swarms) ? swarms : []).map((s) => {
    const sIsArchived = Boolean(s.isArchived);
    const sIsLive = s.isLive !== undefined ? Boolean(s.isLive) : !sIsArchived;
    const sHasRepoMeta = Boolean(s.repoRoot || s.repoSlug);
    const matchesActiveRepo = sHasRepoMeta
      ? Boolean(repoRoot || repoSlug) && swarmMatchesRepo(s, repoRoot, repoSlug)
      : Boolean(activeSwarmId) && s.id === activeSwarmId;
    return {
      id: s.id,
      shortId: s.isLocalBoard ? 'local' : s.id.slice(0, 8),
      title: s.title,
      isLocalBoard: Boolean(s.isLocalBoard),
      isLive: sIsLive,
      isArchived: sIsArchived,
      liveWorkerCount: Number(s.liveWorkerCount ?? 0),
      repoRoot: s.repoRoot || '',
      repoSlug: s.repoSlug || '',
      matchesActiveRepo,
      memberCount: s.memberCount,
      updatedAt: s.updatedAt,
    };
  });
}

export const PROJECT_MULTI_MESSAGE = 'This conversation has folders in more than one project.';
export const PROJECT_CLONE_NAME_MESSAGE =
  "This conversation was started by a swarm, but its folder carries another project's name.";
export const PROJECT_UNKNOWN_MESSAGE =
  'The board does not know which project this is, so it shows nothing and saves nothing. Open it from a chat in a project, or pick a swarm from the list.';

export function parseDemoStep(raw, { allowString = false } = {}) {
  if (typeof raw === 'number') {
    return Number.isInteger(raw) && raw >= 0 && raw <= 5 ? raw : null;
  }
  if (allowString && typeof raw === 'string' && /^[0-5]$/.test(raw)) {
    return Number(raw);
  }
  return null;
}

// The key a finished answer is kept under for a moment. It holds the conversation, so two
// chats in different projects never get each other's answer.
export function stateCacheKey({
  requestedSwarmId = '',
  convProjectRoot = '',
  currentConvId = '',
  demo = false,
  demoStep = null,
} = {}) {
  if (!demo) return `${requestedSwarmId}::${convProjectRoot}::${currentConvId}`;
  const validStep = parseDemoStep(demoStep);
  return validStep === null ? 'demo' : `demo::step:${validStep}`;
}

// ---------------------------------------------------------------------------
// Background Pollers: LS Quota + Per-Repo coord_cli.py (info, prs, worktrees) + Issues
// ---------------------------------------------------------------------------

const GENERIC_TICKET_TITLE_RE = /^(?:Issue|PR)\s*#\d+\s*$/i;
const CHAT_TIMESTAMP_TITLE_RE =
  /^(?:PR\s*#\d+\s*:\s*)?\d{1,4}:\d{2}(?::\d{2})?Z?(?:\b|[,\s])/i;

export function isRealTicketTitle(title, _issue = 0) {
  const cleaned = String(title || '').trim();
  if (!cleaned) return false;
  if (GENERIC_TICKET_TITLE_RE.test(cleaned)) return false;
  if (CHAT_TIMESTAMP_TITLE_RE.test(cleaned)) return false;
  return true;
}

const GQL_FALLBACK_WARNING_RE = /(?:rate limit|budget low|graphql paused)/i;

export function readGhMetaCache(repoRoot) {
  const empty = {
    issues: {},
    mergedPrs: {},
    openPrs: [],
    tombstones: {},
    lastGoodSyncUtc: null,
    syncWarning: '',
    graphqlCooldownUntil: 0,
  };
  if (!repoRoot) return empty;
  const cachePath = join(repoRoot, '.agents', 'coordinator', 'runtime', 'gh_meta_cache.json');
  if (!existsSync(cachePath)) return empty;
  try {
    const parsed = JSON.parse(readFileSync(cachePath, 'utf-8'));
    if (!parsed || typeof parsed !== 'object') return empty;
    const issues = {};
    for (const [k, v] of Object.entries(parsed.issues || {})) {
      const num = Number(v?.number || k || 0);
      if (num > 0 && v && typeof v === 'object') {
        issues[num] = {
          number: num,
          title: String(v.title || `Issue #${num}`),
          state: String(v.state || 'OPEN').toUpperCase(),
          labels: Array.isArray(v.labels) ? v.labels.map((l) => String(l || '')).filter(Boolean) : [],
          url: v.url ? String(v.url) : '',
          closedAt: v.closedAt || v.closed_at ? String(v.closedAt || v.closed_at) : '',
        };
      }
    }
    const mergedPrs = {};
    const rawMerged = parsed.merged_prs || parsed.mergedPrs || {};
    for (const [k, v] of Object.entries(rawMerged)) {
      const num = Number(v?.number || k || 0);
      if (num > 0 && v && typeof v === 'object') {
        mergedPrs[num] = {
          number: num,
          mergedAt: String(v.mergedAt || v.merged_at || ''),
          title: String(v.title || ''),
          headRefName: String(v.headRefName || v.head_ref_name || ''),
        };
        const closing = (Array.isArray(v.closingIssues) ? v.closingIssues : [])
          .map((n) => Number(n))
          .filter((n) => Number.isInteger(n) && n > 0);
        if (closing.length > 0) mergedPrs[num].closingIssues = closing;
        if (v.author) mergedPrs[num].author = String(v.author);
        if (v.isBotPr || v.is_bot_pr) mergedPrs[num].isBotPr = true;
      }
    }
    const openPrs = Array.isArray(parsed.open_prs)
      ? parsed.open_prs
      : Array.isArray(parsed.openPrs)
      ? parsed.openPrs
      : [];
    const tombstones = {};
    for (const [k, v] of Object.entries(parsed.tombstones || {})) {
      const num = Number(k || 0);
      if (num > 0 && v && typeof v === 'object') {
        tombstones[num] = { ...v };
      }
    }
    return {
      issues,
      mergedPrs,
      openPrs,
      tombstones,
      lastGoodSyncUtc: parsed.last_good_sync_utc ? String(parsed.last_good_sync_utc) : null,
      syncWarning: parsed.sync_warning ? String(parsed.sync_warning) : '',
      graphqlCooldownUntil: Number(parsed.graphql_cooldown_until) || 0,
    };
  } catch {
    return empty;
  }
}

export function writeGhMetaCache(
  repoRoot,
  {
    issues = null,
    mergedPrs = null,
    openPrs = null,
    tombstones = null,
    syncOk = false,
    lastGoodSyncUtc = undefined,
    syncWarning = undefined,
  } = {}
) {
  if (!repoRoot || !isAbsolute(String(repoRoot)) || !existsSync(repoRoot)) return;
  // Only a project that has been set up gets a cache file. The board never creates the
  // coordinator folder in a project just because it was opened there.
  if (!existsSync(join(repoRoot, '.agents', 'coordinator'))) return;
  const runtimeDir = join(repoRoot, '.agents', 'coordinator', 'runtime');
  try {
    mkdirSync(runtimeDir, { recursive: true });
    const gitignorePath = join(runtimeDir, '.gitignore');
    if (!existsSync(gitignorePath)) {
      writeFileSync(gitignorePath, '*\n', 'utf-8');
    }
    const current = readGhMetaCache(repoRoot);
    const nextIssues = {};
    for (const [k, v] of Object.entries(current.issues)) {
      nextIssues[String(k)] = v;
    }
    if (issues && typeof issues === 'object') {
      for (const [k, inc] of Object.entries(issues)) {
        if (!inc || typeof inc !== 'object') continue;
        const ks = String(inc.number || k);
        const prev = nextIssues[ks];
        const merged = prev ? { ...prev, ...inc } : { ...inc };
        if (prev && isRealTicketTitle(prev.title) && !isRealTicketTitle(inc.title)) {
          merged.title = prev.title;
        }
        nextIssues[ks] = merged;
      }
    }

    const nextMergedPrs = {};
    for (const [k, v] of Object.entries(current.mergedPrs)) {
      nextMergedPrs[String(k)] = v;
    }
    if (mergedPrs && typeof mergedPrs === 'object') {
      for (const [k, mp] of Object.entries(mergedPrs)) {
        if (mp && typeof mp === 'object') {
          nextMergedPrs[String(mp.number || k)] = { ...mp };
        }
      }
    }

    const nextTombstones = {};
    for (const [k, v] of Object.entries(current.tombstones)) {
      nextTombstones[String(k)] = v;
    }
    if (tombstones && typeof tombstones === 'object') {
      for (const [k, tb] of Object.entries(tombstones)) {
        if (tb && typeof tb === 'object') {
          nextTombstones[String(k)] = { ...tb };
        }
      }
    }

    const cachePath = join(runtimeDir, 'gh_meta_cache.json');
    let rawExisting = {};
    if (existsSync(cachePath)) {
      try {
        const parsedRaw = JSON.parse(readFileSync(cachePath, 'utf-8'));
        if (parsedRaw && typeof parsedRaw === 'object' && !Array.isArray(parsedRaw)) {
          rawExisting = parsedRaw;
        }
      } catch {
        rawExisting = {};
      }
    }
    const payload = {
      ...rawExisting,
      issues: nextIssues,
      merged_prs: nextMergedPrs,
      open_prs: Array.isArray(openPrs) ? openPrs : current.openPrs,
      tombstones: nextTombstones,
      last_good_sync_utc:
        lastGoodSyncUtc !== undefined
          ? lastGoodSyncUtc
            ? String(lastGoodSyncUtc)
            : null
          : syncOk
          ? new Date().toISOString()
          : current.lastGoodSyncUtc,
      sync_warning:
        syncWarning !== undefined ? (syncWarning ? String(syncWarning) : null) : current.syncWarning || null,
    };

    const tmpPath = join(
      runtimeDir,
      `.gh_meta_cache.json.tmp.${process.pid}.${Math.random().toString(16).slice(2, 8)}`
    );
    writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf-8');
    renameSync(tmpPath, cachePath);
  } catch {
    // ignore read-only or ephemeral filesystem errors
  }
}

export function resolveGhRestRepoParts(meta = {}) {
  if (typeof meta === 'string') {
    return { host: meta.trim() || 'github.com', owner: '', name: '' };
  }
  let host = String(meta?.host || 'github.com').trim();
  let owner = String(meta?.owner || '').trim();
  let name = String(meta?.name || '').trim();
  if ((!owner || !name) && meta?.ghRepoArg) {
    const segs = String(meta.ghRepoArg)
      .split('/')
      .map((s) => s.trim())
      .filter(Boolean);
    if (segs.length === 3) {
      host = segs[0];
      owner = segs[1];
      name = segs[2];
    } else if (segs.length === 2) {
      owner = segs[0];
      name = segs[1];
    }
  }
  if ((!owner || !name) && meta?.repoSlug) {
    const segs = String(meta.repoSlug)
      .split('/')
      .map((s) => s.trim())
      .filter(Boolean);
    if (segs.length === 2) {
      owner = segs[0];
      name = segs[1];
    }
  }
  return { host: host || 'github.com', owner, name };
}

export function buildGhRestApiArgs(meta, endpoint) {
  const { host } = resolveGhRestRepoParts(meta);
  const args = ['api'];
  if (host && host.toLowerCase() !== 'github.com' && host.toLowerCase() !== 'local') {
    args.push('--hostname', host);
  }
  args.push(endpoint);
  return args;
}

export function normalizeRestIssueItem(it) {
  if (!it || typeof it !== 'object' || it.pull_request) return null;
  const num = Number(it.number || 0);
  if (!(num > 0)) return null;
  const rawLabels = Array.isArray(it.labels) ? it.labels : [];
  const labels = rawLabels
    .map((l) => (typeof l === 'string' ? l : l?.name || ''))
    .map((s) => String(s).trim())
    .filter(Boolean);
  const rawHtmlUrl = it.html_url ? String(it.html_url) : '';
  const fallbackUrl =
    typeof it.url === 'string' && !it.url.includes('/api/') && !it.url.includes('api.github.com')
      ? it.url
      : '';
  return {
    number: num,
    title: String(it.title || `Issue #${num}`),
    state: String(it.state || 'OPEN').toUpperCase(),
    labels,
    url: rawHtmlUrl || fallbackUrl,
    closedAt: String(it.closed_at || it.closedAt || ''),
  };
}

const EXPLICIT_CLOSING_CLAUSE_RE =
  /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+[`'"]?#\d{1,6}[`'"]?(?:\s*(?:,|and|&|\/|\+)\s*(?:(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+)?[`'"]?#\d{1,6}[`'"]?)*/gi;
const PURE_PAREN_ISSUE_LIST_RE =
  /\(\s*(#\d{1,6}(?:\s*(?:,|and|&|\/|\+)\s*#\d{1,6})*)\s*\)/gi;

function extractExplicitClosingIssues(text, excludePrNum = 0) {
  const skip = Number(excludePrNum) || 0;
  const out = [];
  const seen = new Set();
  for (const clause of String(text || '').matchAll(EXPLICIT_CLOSING_CLAUSE_RE)) {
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

function extractPureTitleIssueList(title, excludePrNum = 0) {
  const skip = Number(excludePrNum) || 0;
  const out = [];
  const seen = new Set();
  for (const parenMatch of String(title || '').matchAll(PURE_PAREN_ISSUE_LIST_RE)) {
    for (const numMatch of parenMatch[1].matchAll(/#(\d{1,6})\b/g)) {
      const n = Number(numMatch[1]);
      if (Number.isInteger(n) && n > 0 && n !== skip && !seen.has(n)) {
        seen.add(n);
        out.push(n);
      }
    }
  }
  return out;
}

export function normalizeRestMergedPrItem(p) {
  if (!p || typeof p !== 'object') return null;
  const num = Number(p.number || 0);
  const mergedAt = String(p.merged_at || p.mergedAt || '').trim();
  if (!(num > 0) || !mergedAt) return null;
  const author = String(p.user?.login || p.author?.login || p.author || '').trim();
  const authorType = String(p.user?.type || p.author?.__typename || p.authorType || '').trim();
  const headRefName = String(p.head?.ref || p.headRefName || '');
  const title = String(p.title || '');
  const rawClosing = Array.isArray(p.closingIssues)
    ? p.closingIssues
    : Array.isArray(p.closing_issues)
    ? p.closing_issues
    : extractExplicitClosingIssues(`${title}\n${p.body || ''}`, num);
  const closingIssues = [
    ...new Set(
      rawClosing
        .map((n) => Number(n))
        .filter((n) => Number.isInteger(n) && n > 0 && n !== num)
    ),
  ];
  const isBotPr = Boolean(
    p.is_bot_pr ||
      p.isBotPr ||
      authorType.toLowerCase() === 'bot' ||
      author.toLowerCase().endsWith('[bot]') ||
      author.toLowerCase().startsWith('app/') ||
      /^(?:dependabot|renovate)\//i.test(headRefName)
  );
  return {
    number: num,
    mergedAt,
    title,
    headRefName,
    ...(closingIssues.length > 0 ? { closingIssues } : {}),
    author,
    isBotPr,
  };
}

const quotaCache = { updatedAt: 0, inFlight: false, pools: [], models: [] };
const repoCaches = new Map(); // repoRoot -> { info, prs, mergedPrs, worktrees, issues, backlog, tombstones, sync }
const wtFilesCache = new Map(); // `${wtPath}::${baseBranch}` -> { updatedAt, inFlight, files }

export function getRepoCache(repoRoot) {
  // With no project the cache is empty and tied to no folder.
  const key = repoRoot || '';
  if (!repoCaches.has(key)) {
    const persisted = key ? readGhMetaCache(key) : {};
    repoCaches.set(key, {
      info: { updatedAt: 0, inFlight: false, data: readLocalRepoMetadataSync(key) },
      prs: {
        updatedAt: 0,
        inFlight: false,
        list: Array.isArray(persisted.openPrs) ? persisted.openPrs : [],
        error: null,
      },
      mergedPrs: { updatedAt: 0, inFlight: false, map: { ...persisted.mergedPrs } },
      worktrees: {
        updatedAt: 0,
        inFlight: false,
        summary: { active: 0, safeToRemove: 0, dirty: 0, items: [] },
      },
      issues: { updatedAt: 0, inFlight: false, map: { ...persisted.issues } },
      backlog: { updatedAt: 0, inFlight: false, data: null },
      tombstones: { ...persisted.tombstones },
      sync: {
        lastSuccessAt: persisted.lastGoodSyncUtc || null,
        stale: Boolean(persisted.syncWarning),
        warning: persisted.syncWarning || '',
      },
    });
  }
  return repoCaches.get(key);
}

// A project that is only being looked at, with no swarm of its own selected, is refreshed
// in memory and nothing is saved in its folder. The cache file is written again as soon
// as one of its swarms is selected or the operator runs an action on it.
function saveGhMeta(viewOnly, repoRoot, data) {
  if (viewOnly) return;
  writeGhMetaCache(repoRoot, data);
}

// Whether a refresh that starts now may save anything in the project's folder. It is
// decided once, when the refresh starts, so a page view that comes in while a refresh the
// operator asked for is still running cannot switch its saving off. A project that is not
// set up is never saved to.
function refreshIsViewOnly(rc, repoRoot) {
  return Boolean(rc.viewOnly) || !runtimeStateDir(repoRoot);
}

// What the command-line tool is told for such a refresh: it then saves no cache file,
// records no CI failure, fetches nothing and makes no folder in the project.
function cliEnvFor(viewOnly) {
  return { env: viewOnly ? { COORD_VIEW_ONLY: '1' } : {} };
}

function runExecJson(cmd, args, timeoutMs = 20000, cwd = PLUGIN_ROOT, extra = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const extraEnv = extra?.env && Object.keys(extra.env).length > 0 ? extra.env : null;
    execFile(
      cmd,
      args,
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
        ...(extraEnv ? { env: { ...process.env, ...extraEnv } } : {}),
      },
      (err, stdout, stderr) => {
        if (err) {
          rejectPromise(new Error(stderr?.trim() || err.message));
          return;
        }
        try {
          resolvePromise(JSON.parse(stdout));
        } catch (parseErr) {
          rejectPromise(new Error(`Invalid JSON from ${basename(cmd)}: ${parseErr.message}`));
        }
      }
    );
  });
}


// Accepts the Language Server address as bare `host:port` or as a full `http://` or
// `https://` URL. HTTPS is used only when the address asks for it.
export function parseLsAddress(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`;
  try {
    const url = new URL(withScheme);
    const protocol = url.protocol === 'https:' ? 'https:' : 'http:';
    return {
      protocol,
      hostname: url.hostname.replace(/^\[|\]$/g, '') || '127.0.0.1',
      port: Number(url.port) || (protocol === 'https:' ? 443 : 5387),
    };
  } catch {
    return null;
  }
}

function callLsRpc(method, bodyObj = {}) {
  const addr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!addr || !csrf) return Promise.resolve(null);
  const target = parseLsAddress(addr);
  if (!target) return Promise.resolve(null);
  const payload = JSON.stringify(bodyObj);
  const requestFn = target.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolvePromise) => {
    const req = requestFn(
      {
        hostname: target.hostname,
        port: target.port,
        path: `/exa.language_server_pb.LanguageServerService/${method}`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          'x-codeium-csrf-token': csrf,
        },
        timeout: 4000,
      },
      (res) => {
        let chunks = '';
        res.setEncoding('utf-8');
        res.on('data', (d) => {
          chunks += d;
        });
        res.on('end', () => {
          try {
            resolvePromise(JSON.parse(chunks));
          } catch {
            resolvePromise(null);
          }
        });
      }
    );
    req.on('error', () => resolvePromise(null));
    req.on('timeout', () => {
      req.destroy();
      resolvePromise(null);
    });
    req.write(payload);
    req.end();
  });
}

async function refreshQuota(force = false) {
  const now = Date.now();
  if (!force && (quotaCache.inFlight || now - quotaCache.updatedAt < 15000)) return;
  quotaCache.inFlight = true;
  try {
    // RetrieveUserQuotaSummary lists every quota window (weekly and five-hour) per shared
    // pool; quotaInfo on a model config carries only one of them.
    const [resp, availResp, summaryResp] = await Promise.all([
      callLsRpc('GetCascadeModelConfigData', {}),
      callLsRpc('GetAvailableModels', {}),
      callLsRpc('RetrieveUserQuotaSummary', {}),
    ]);
    const configs = Array.isArray(resp?.clientModelConfigs) ? resp.clientModelConfigs : [];
    const catalogModels =
      availResp?.response?.models && typeof availResp.response.models === 'object'
        ? availResp.response.models
        : null;
    if (configs.length > 0) {
      const grouped = groupQuotaPools(configs, catalogModels, summaryResp);
      quotaCache.pools = grouped.pools;
      quotaCache.models = grouped.models;
    }
    quotaCache.updatedAt = Date.now();
  } finally {
    quotaCache.inFlight = false;
  }
}

async function refreshRepoInfo(repoRoot, force = false) {
  const rc = getRepoCache(repoRoot);
  const viewOnly = refreshIsViewOnly(rc, repoRoot);
  const now = Date.now();
  if (!force && (rc.info.inFlight || now - rc.info.updatedAt < 60000)) return;
  if (!existsSync(BUNDLED_COORD_CLI) || !existsSync(repoRoot)) return;
  rc.info.inFlight = true;
  try {
    const info = await runExecJson(
      'python3',
      [BUNDLED_COORD_CLI, '--repo-dir', repoRoot, 'info', '--json'],
      10000,
      repoRoot,
      cliEnvFor(viewOnly)
    );
    if (info && typeof info === 'object') {
      const parsedSettle =
        info.settle_seconds !== undefined &&
        info.settle_seconds !== null &&
        Number.isFinite(Number(info.settle_seconds))
          ? Math.max(0, Math.trunc(Number(info.settle_seconds)))
          : rc.info.data.settleSeconds;
      rc.info.data = {
        ...rc.info.data,
        repoRoot: info.repo_root || repoRoot,
        host: info.host || rc.info.data.host,
        owner: info.owner || rc.info.data.owner,
        name: info.name || rc.info.data.name,
        repoSlug: info.repo_slug || rc.info.data.repoSlug,
        ghRepoArg: info.gh_repo_arg || rc.info.data.ghRepoArg,
        webBaseUrl: info.web_base_url || rc.info.data.webBaseUrl,
        ghCli: info.gh_cli || rc.info.data.ghCli,
        baseBranch: info.base_branch || rc.info.data.baseBranch,
        settleSeconds: parsedSettle,
        dryRun: info.dry_run !== undefined ? Boolean(info.dry_run) : Boolean(rc.info.data.dryRun),
        autoMerge:
          info.auto_merge !== undefined
            ? Boolean(info.auto_merge)
            : Boolean(rc.info.data.autoMerge ?? true),
        crossFamilyReview:
          info.cross_family_review !== undefined
            ? Boolean(info.cross_family_review)
            : Boolean(rc.info.data.crossFamilyReview ?? true),
        minCrossFamilyQuotaPct:
          info.min_cross_family_quota_pct !== undefined &&
          Number.isFinite(Number(info.min_cross_family_quota_pct))
            ? Math.max(0, Math.trunc(Number(info.min_cross_family_quota_pct)))
            : Number(rc.info.data.minCrossFamilyQuotaPct ?? 15),
        mergedRetentionHours:
          info.merged_retention_hours !== undefined &&
          Number.isFinite(Number(info.merged_retention_hours))
            ? Number(info.merged_retention_hours)
            : Number(rc.info.data.mergedRetentionHours ?? 24),
        backlogSource: info.backlog_source || rc.info.data.backlogSource || 'github',
        deliveryMode: info.delivery_mode || rc.info.data.deliveryMode || 'github_pr',
        botLogins: Array.isArray(info.bot_logins)
          ? info.bot_logins.map((x) => String(x))
          : rc.info.data.botLogins || ['dependabot[bot]', 'renovate[bot]'],
        nitCollectorIssues: info.nit_collector_issues || rc.info.data.nitCollectorIssues || {},
        trackerIssueNumbers: info.tracker_issue_numbers || rc.info.data.trackerIssueNumbers || [],
        pitfallsPath: info.pitfalls_path || rc.info.data.pitfallsPath || null,
        maxParallelGates:
          info.max_parallel_gates !== undefined &&
          Number.isFinite(Number(info.max_parallel_gates))
            ? Math.max(1, Math.trunc(Number(info.max_parallel_gates)))
            : rc.info.data.maxParallelGates || null,
        hostCapacity:
          info.host_capacity && typeof info.host_capacity === 'object'
            ? shapeHostCapacity(info.host_capacity)
            : rc.info.data.hostCapacity || null,
      };
    }
    rc.info.updatedAt = Date.now();
  } catch {
    rc.info.updatedAt = Date.now();
  } finally {
    rc.info.inFlight = false;
  }
}

export async function refreshPrs(repoRoot, force = false, execJsonFn = runExecJson) {
  const rc = getRepoCache(repoRoot);
  const viewOnly = refreshIsViewOnly(rc, repoRoot);
  const now = Date.now();
  if (!force && (rc.prs.inFlight || now - rc.prs.updatedAt < 45000)) return;
  if (!existsSync(BUNDLED_COORD_CLI) || !existsSync(repoRoot)) return;
  if (rc.info.data?.deliveryMode === 'local_branch' || rc.info.data?.owner === 'local') return;
  rc.prs.inFlight = true;
  try {
    const cliArgs = [BUNDLED_COORD_CLI, '--repo-dir', repoRoot, 'prs', '--json'];
    if (force) cliArgs.push('--no-cache');
    const list = await execJsonFn('python3', cliArgs, 22000, repoRoot, cliEnvFor(viewOnly));
    if (!Array.isArray(list)) {
      throw new Error(
        typeof list?.error === 'string'
          ? list.error
          : 'PR sync did not return an array; serving cached state'
      );
    }
    rc.prs.list = list;
    rc.prs.error = null;
    const diskMeta = readGhMetaCache(repoRoot);
    const cliWarn = String(diskMeta.syncWarning || '').trim();
    const isLiveSync = !cliWarn || GQL_FALLBACK_WARNING_RE.test(cliWarn);
    if (isLiveSync) {
      rc.sync.lastSuccessAt = diskMeta.lastGoodSyncUtc || new Date().toISOString();
    } else {
      rc.sync.lastSuccessAt = diskMeta.lastGoodSyncUtc || rc.sync.lastSuccessAt || '';
    }
    rc.sync.stale = Boolean(cliWarn);
    rc.sync.warning = cliWarn;
    saveGhMeta(viewOnly, repoRoot, {
      openPrs: list,
      syncOk: isLiveSync,
      syncWarning: cliWarn || null,
    });
    rc.prs.updatedAt = Date.now();
  } catch (err) {
    rc.prs.error = err.message;
    rc.sync.stale = true;
    rc.sync.warning = err.message || 'PR sync failed; serving cached state';
    saveGhMeta(viewOnly, repoRoot, { syncWarning: rc.sync.warning });
    rc.prs.updatedAt = Date.now();
  } finally {
    rc.prs.inFlight = false;
  }
}

export async function refreshWorktrees(repoRoot, force = false) {
  const rc = getRepoCache(repoRoot);
  const viewOnly = refreshIsViewOnly(rc, repoRoot);
  const now = Date.now();
  if (!force && (rc.worktrees.inFlight || now - rc.worktrees.updatedAt < 45000)) return;
  if (!existsSync(BUNDLED_COORD_CLI) || !existsSync(repoRoot)) return;
  rc.worktrees.inFlight = true;
  try {
    const cliArgs = [BUNDLED_COORD_CLI, '--repo-dir', repoRoot, 'worktrees', '--skip-sizes', '--json'];
    if (force) cliArgs.push('--no-cache');
    const res = await runExecJson(
      'python3',
      cliArgs,
      20000,
      repoRoot,
      cliEnvFor(viewOnly)
    );
    const items = Array.isArray(res?.worktrees) ? res.worktrees : Array.isArray(res) ? res : [];
    let active = 0;
    let safeToRemove = 0;
    let dirty = 0;
    for (const w of items) {
      if (w.is_main) continue;
      const cls = String(w.classification || w.verdict || '');
      if (cls === 'SAFE_TO_REMOVE') safeToRemove++;
      else if (cls.includes('DIRTY')) dirty++;
      else active++;
    }
    rc.worktrees.summary = { active, safeToRemove, dirty, items };
    rc.worktrees.updatedAt = Date.now();
  } catch {
    rc.worktrees.updatedAt = Date.now();
  } finally {
    rc.worktrees.inFlight = false;
  }
}

export async function refreshIssues(repoRoot, force = false, execJsonFn = runExecJson) {
  const rc = getRepoCache(repoRoot);
  const viewOnly = refreshIsViewOnly(rc, repoRoot);
  const now = Date.now();
  if (!force && (rc.issues.inFlight || now - rc.issues.updatedAt < 60000)) return;
  const meta = rc.info.data;
  const { owner, name } = resolveGhRestRepoParts(meta);
  if (
    !meta?.ghCli ||
    !owner ||
    !name ||
    owner === 'local' ||
    meta.backlogSource === 'local' ||
    meta.backlogSource === 'command'
  ) {
    return;
  }
  rc.issues.inFlight = true;
  try {
    const maxPages = Object.keys(rc.issues.map).length < 20 ? 4 : 1;
    const mergedPatch = {};
    for (let page = 1; page <= maxPages; page++) {
      const endpoint =
        maxPages === 1
          ? `repos/${owner}/${name}/issues?state=all&sort=updated&direction=desc&per_page=100`
          : `repos/${owner}/${name}/issues?state=all&sort=updated&direction=desc&per_page=100&page=${page}`;
      const list = await execJsonFn(
        meta.ghCli,
        buildGhRestApiArgs(meta, endpoint),
        18000,
        repoRoot
      );
      if (!Array.isArray(list)) {
        throw new Error(
          typeof list?.message === 'string'
            ? list.message
            : 'GitHub REST issues sync failed; serving cached metadata'
        );
      }
      if (list.length === 0) break;
      for (const it of list) {
        const norm = normalizeRestIssueItem(it);
        if (!norm) continue;
        const prev = rc.issues.map[norm.number];
        if (prev && isRealTicketTitle(prev.title) && !isRealTicketTitle(norm.title)) {
          norm.title = prev.title;
        }
        mergedPatch[norm.number] = norm;
      }
      if (list.length < 100) break;
    }
    if (Object.keys(mergedPatch).length > 0) {
      rc.issues.map = { ...rc.issues.map, ...mergedPatch };
    }
    rc.sync.lastSuccessAt = new Date().toISOString();
    const diskMeta = readGhMetaCache(repoRoot);
    // The on-disk warning written by the CLI is the only source here. Reading the
    // in-memory copy as well let a warning that the CLI had already cleared come back.
    const diskWarning = String(diskMeta.syncWarning || '').trim();
    const cooldownExpired =
      diskMeta.graphqlCooldownUntil > 0 && diskMeta.graphqlCooldownUntil * 1000 <= Date.now();
    const activeGqlWarning =
      !cooldownExpired && GQL_FALLBACK_WARNING_RE.test(diskWarning) ? diskWarning : '';
    if (activeGqlWarning) {
      rc.sync.stale = true;
      rc.sync.warning = activeGqlWarning;
    } else if (!rc.prs.error) {
      rc.sync.stale = false;
      rc.sync.warning = '';
    }
    saveGhMeta(viewOnly, repoRoot, {
      issues: rc.issues.map,
      syncOk: true,
      syncWarning: rc.prs.error || activeGqlWarning ? rc.sync.warning : null,
    });
    rc.issues.updatedAt = Date.now();
  } catch (err) {
    rc.sync.stale = true;
    rc.sync.warning = err?.message || 'GitHub REST issues sync failed; serving cached metadata';
    saveGhMeta(viewOnly, repoRoot, { syncWarning: rc.sync.warning });
    rc.issues.updatedAt = Date.now();
  } finally {
    rc.issues.inFlight = false;
  }
}

function triggerWorktreeFilesRefresh(wtPath, baseBranch = 'main') {
  if (!wtPath || !existsSync(wtPath)) return [];
  const cacheKey = `${wtPath}::${baseBranch}`;
  const now = Date.now();
  const hit = wtFilesCache.get(cacheKey);
  if (hit && (hit.inFlight || now - hit.updatedAt < 15000)) return hit.files;
  const entry = hit || { updatedAt: 0, inFlight: false, files: [] };
  entry.inFlight = true;
  wtFilesCache.set(cacheKey, entry);

  execFile(
    'git',
    ['diff', '--name-status', `origin/${baseBranch}...HEAD`],
    { cwd: wtPath, timeout: 6000 },
    (_err, stdout) => {
      execFile('git', ['status', '--porcelain'], { cwd: wtPath, timeout: 5000 }, (_e2, stOut) => {
        const seen = new Map();
        for (const line of String(stdout || '').split('\n')) {
          const m = /^([AMDRT])\S*\s+(.+)$/.exec(line.trim());
          if (m) seen.set(m[2].trim(), m[1]);
        }
        for (const line of String(stOut || '').split('\n')) {
          if (line.length < 4) continue;
          const code = line.slice(0, 2).trim() || 'M';
          const rel = line.slice(3).trim();
          if (rel && !seen.has(rel)) seen.set(rel, code === '??' ? 'U' : code[0]);
        }
        entry.files = [...seen.entries()].slice(0, 25).map(([relPath, status]) => ({
          relPath,
          status,
          fileUri: pathToFileURL(join(wtPath, relPath)).href,
        }));
        entry.updatedAt = Date.now();
        entry.inFlight = false;
      });
    }
  );
  return entry.files;
}

export async function refreshBacklog(
  repoRoot,
  force = false,
  { reuseFreshPrCache = false, execJsonFn = runExecJson, viewOnly: viewOnlyOverride = undefined } = {}
) {
  const rc = getRepoCache(repoRoot);
  const viewOnly = typeof viewOnlyOverride === 'boolean' ? viewOnlyOverride : refreshIsViewOnly(rc, repoRoot);
  const now = Date.now();
  if (!force && (rc.backlog.inFlight || now - rc.backlog.updatedAt < 120000)) return;
  if (!existsSync(BUNDLED_COORD_CLI) || !existsSync(repoRoot)) return;
  rc.backlog.inFlight = true;
  try {
    const cliArgs = [BUNDLED_COORD_CLI, '--repo-dir', repoRoot, 'backlog', '--json'];
    if (force && !reuseFreshPrCache) cliArgs.push('--no-cache');
    const data = await execJsonFn(
      'python3',
      cliArgs,
      25000,
      repoRoot,
      cliEnvFor(viewOnly)
    );
    if (data && typeof data === 'object') {
      rc.backlog.data = data;
      const buckets = [
        'dispatchable_ready',
        'soft_ready',
        'in_flight_pr',
        'blocked',
        'human_only',
        'teammate_lane',
        'epics_and_trackers',
        'not_ready',
      ];
      let addedAny = false;
      for (const b of buckets) {
        for (const it of Array.isArray(data[b]) ? data[b] : []) {
          const num = Number(it?.number || 0);
          if (!num) continue;
          const prev = rc.issues.map[num];
          if (!prev) {
            rc.issues.map[num] = {
              number: num,
              title: String(it.title || `Issue #${num}`),
              state: 'OPEN',
              labels: Array.isArray(it.labels) ? it.labels.map((l) => String(l || '')) : [],
              url: it.url ? String(it.url) : '',
              closedAt: '',
            };
            addedAny = true;
          } else if (!isRealTicketTitle(prev.title) && isRealTicketTitle(it.title)) {
            rc.issues.map[num] = { ...prev, title: String(it.title) };
            addedAny = true;
          }
        }
      }
      if (
        typeof data.board_warning === 'string' &&
        GQL_FALLBACK_WARNING_RE.test(data.board_warning)
      ) {
        rc.sync.stale = true;
        rc.sync.warning = data.board_warning;
      } else if (!data.board_warning && !rc.prs.error) {
        // A clean backlog run means the GraphQL pause is over; drop the in-memory copy
        // so it cannot be written back to disk after the CLI cleared it.
        rc.sync.stale = false;
        rc.sync.warning = '';
      }
      if (addedAny) {
        saveGhMeta(viewOnly, repoRoot, { issues: rc.issues.map });
      }
    }
    rc.backlog.updatedAt = Date.now();
  } catch {
    rc.backlog.updatedAt = Date.now();
  } finally {
    rc.backlog.inFlight = false;
  }
}

export async function refreshMergedPrs(repoRoot, force = false, execJsonFn = runExecJson) {
  const rc = getRepoCache(repoRoot);
  const viewOnly = refreshIsViewOnly(rc, repoRoot);
  const now = Date.now();
  if (!force && (rc.mergedPrs.inFlight || now - rc.mergedPrs.updatedAt < 60000)) return;
  const meta = rc.info.data;
  const { owner, name } = resolveGhRestRepoParts(meta);
  if (
    !meta?.ghCli ||
    !owner ||
    !name ||
    owner === 'local' ||
    meta.deliveryMode === 'local_branch'
  ) {
    return;
  }
  rc.mergedPrs.inFlight = true;
  try {
    const endpoint = `repos/${owner}/${name}/pulls?state=closed&sort=updated&direction=desc&per_page=80`;
    const list = await execJsonFn(
      meta.ghCli,
      buildGhRestApiArgs(meta, endpoint),
      18000,
      repoRoot
    );
    if (!Array.isArray(list)) {
      throw new Error(
        typeof list?.message === 'string'
          ? list.message
          : 'GitHub REST merged PR sync failed; serving cached metadata'
      );
    }
    const mergedPatch = {};
    const tombPatch = {};
    for (const p of list) {
      const norm = normalizeRestMergedPrItem(p);
      if (!norm) continue;
      mergedPatch[norm.number] = norm;
      const closedIssues = extractMergedPrIssues(norm);
      for (const iss of closedIssues) {
        if (iss > 0 && !rc.tombstones[iss]) {
          tombPatch[iss] = {
            terminal: true,
            merged_pr: norm.number,
            merged_at: norm.mergedAt,
          };
        }
      }
    }
    if (Object.keys(mergedPatch).length > 0) {
      rc.mergedPrs.map = { ...rc.mergedPrs.map, ...mergedPatch };
    }
    if (Object.keys(tombPatch).length > 0) {
      rc.tombstones = { ...rc.tombstones, ...tombPatch };
    }
    rc.sync.lastSuccessAt = new Date().toISOString();
    saveGhMeta(viewOnly, repoRoot, {
      mergedPrs: rc.mergedPrs.map,
      tombstones: rc.tombstones,
      syncOk: true,
    });
    rc.mergedPrs.updatedAt = Date.now();
  } catch (err) {
    rc.sync.stale = true;
    rc.sync.warning = err?.message || 'GitHub REST merged PR sync failed; serving cached metadata';
    saveGhMeta(viewOnly, repoRoot, { syncWarning: rc.sync.warning });
    rc.mergedPrs.updatedAt = Date.now();
  } finally {
    rc.mergedPrs.inFlight = false;
  }
}

function kickRepoRefresh(repoRoot, force = false) {
  void refreshQuota(force);
  if (repoRoot) {
    void refreshRepoInfo(repoRoot, force);
    void refreshPrs(repoRoot, force).then(() =>
      refreshBacklog(repoRoot, force, { reuseFreshPrCache: true })
    );
    void refreshMergedPrs(repoRoot, force);
    void refreshWorktrees(repoRoot, force);
    void refreshIssues(repoRoot, force);
  }
}

// ---------------------------------------------------------------------------
// Pure Ticket Gate & Bounce Inference + Gate 5 Human Review Queue
// ---------------------------------------------------------------------------

// The role and every leading number of a worker name, as written: `adv-rev-129-1` gives
// adv-rev and [129, 1]. It says nothing about what the numbers mean.
function parseWorkerNameNumbers(name) {
  const strippedPrefix = String(name || '').trim().replace(/^swarm-/i, '');
  const raw = /^(?:dev|test-rev|adv-(?:re)?rev)-[a-z0-9-]+-[0-9a-f]{8}$/i.test(strippedPrefix)
    ? strippedPrefix.replace(/-[0-9a-f]{8}$/i, '')
    : strippedPrefix;
  const match = /^(dev|test-rev|adv-(?:re)?rev)-([a-z0-9-]+)$/i.exec(raw);
  if (!match) return null;
  const rawKind = match[1].toLowerCase();
  const kind = rawKind.startsWith('adv-') ? 'adv-rev' : rawKind;
  const numbers = [];
  const seen = new Set();
  for (const seg of match[2].split('-')) {
    if (!/^\d{1,6}$/.test(seg)) break;
    const n = Number(seg);
    if (n > 0 && !seen.has(n)) {
      seen.add(n);
      numbers.push(n);
    }
  }
  if (numbers.length === 0) return null;
  return { kind, numbers };
}

// Evidence that an issue is in the pipeline, given as a function, a Set or a list of
// issue numbers. With none given, no later number has evidence.
function hasIssueEvidence(evidence, n) {
  if (typeof evidence === 'function') return Boolean(evidence(n));
  if (evidence instanceof Set) return evidence.has(n);
  if (Array.isArray(evidence)) return evidence.includes(n);
  return false;
}

// The first number in a name is always its issue. A later number is an issue only when
// there is evidence for it; without evidence it is a copy number and is left out. The
// size of the number is never used to decide: `dev-3-1` can be a bundle or a copy.
function keepEvidencedNumbers(numbers, evidence) {
  return numbers.filter((n, idx) => idx === 0 || hasIssueEvidence(evidence, n));
}

// The issues a worker name stands for: `dev-300-301` is a bundle of two tickets, and
// `adv-rev-129-1` is the first copy of the reviewer of ticket 129. The spawn tool makes
// names of the second kind by itself, so the name alone cannot tell the two apart.
// `evidence` says which later numbers are issues in the pipeline with this worker (its
// brief names them as bundle members, a transition record exists, a pull request closes
// them, or a dispatch or lock record lists them).
export function parseWorkerNameIssues(name, evidence = null) {
  const parsed = parseWorkerNameNumbers(name);
  if (!parsed) return null;
  return { kind: parsed.kind, issues: keepEvidencedNumbers(parsed.numbers, evidence) };
}

// True for a history row that exists only because a worker's copy number was once read
// as an issue number: the ticket is not merged, has no pull request, and every worker on
// record for it is named for another issue first and holds this number as a later part.
// `hasOwnEvidence` says whether the issue has a record of its own, such as a transition.
// A row this rule cannot judge (no worker on record, a worker with no numbers, a merge, a
// pull request) is never called one.
export function isCopyNumberOnlyRow(row, hasOwnEvidence = null) {
  if (!row || typeof row !== 'object') return false;
  const issue = Number(row.issue);
  if (!(issue > 0)) return false;
  if (row.merged || Number(row.gate) === 6 || Number(row.prNumber) > 0) return false;
  const names = Object.keys(row.workerMaxSteps && typeof row.workerMaxSteps === 'object' ? row.workerMaxSteps : {});
  if (names.length === 0) return false;
  for (const name of names) {
    const parsed = parseWorkerNameNumbers(name);
    if (!parsed) return false;
    if (parsed.numbers[0] === issue || !parsed.numbers.slice(1).includes(issue)) return false;
  }
  return !hasIssueEvidence(hasOwnEvidence, issue);
}

// Named workstreams: worker handles with a slug instead of an issue number, e.g.
// `dev-nit-analyst`, `test-rev-nit-analyst`, `adv-rev-nit-analyst-r2`. Nit-cleanup and
// chore lanes use them when the only issue they reference is a tracker or nit collector.
export function parseWorkerNameWorkstream(name) {
  const raw = String(name || '').trim().replace(/^swarm-/i, '');
  if (!raw || parseWorkerNameIssues(raw)) return null;
  if (/^(?:monitor|pr-mgr|pr_mgr|coordinator|operator)(?:[-_]|$)/i.test(raw)) return null;
  const match = /^(dev|test-rev|adv-(?:re)?rev)-(.+)$/i.exec(raw);
  if (!match) return null;
  const rawKind = match[1].toLowerCase();
  const kind = rawKind.startsWith('adv-') ? 'adv-rev' : rawKind;
  let slug = match[2].toLowerCase();
  // Drop a trailing clone hash (`-21393007`). A hash almost always holds a digit, which
  // keeps real words made only of the letters a-f from being cut off.
  const hash = /-([0-9a-f]{8})$/.exec(slug);
  if (hash && /\d/.test(hash[1])) slug = slug.slice(0, -9);
  slug = slug.replace(/-r\d+$/, '');
  if (!/^[a-z][a-z0-9-]*$/.test(slug) || slug.endsWith('-')) return null;
  return { kind, slug };
}

// Workstream cards keep a numeric `issue` so ledger keys, pause state, and DOM ids work the
// same as for numbered issues. The number comes from the slug and sits far above real issue
// numbers; `displayId` carries the slug the operator sees.
const WORKSTREAM_ID_BASE = 9_000_000;
const WORKSTREAM_ID_SPAN = 900_000;
const workstreamSlugById = new Map();

export function workstreamTicketId(slug) {
  let h = 0x811c9dc5;
  for (const ch of String(slug || '')) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return WORKSTREAM_ID_BASE + (h % WORKSTREAM_ID_SPAN);
}

function workstreamSlugTokenRe(slug) {
  const escaped = String(slug).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^a-z0-9-])${escaped}(?![a-z0-9]|-[a-z0-9])`, 'i');
}

export function extractBriefBoldTitle(text) {
  for (const m of String(text || '').matchAll(/\*\*([^*\n]{6,160})\*\*/g)) {
    const cleaned = m[1].trim().replace(/[:.\s]+$/, '');
    if (cleaned.length >= 6 && /[a-z]/i.test(cleaned) && !/^@/.test(cleaned)) return cleaned;
  }
  return '';
}

// Swaps the internal workstream number for the slug in operator messages, so the
// Coordinator reads `[nit-analyst]` and `@dev-nit-analyst` and never a made-up issue number.
export function relabelWorkstreamRefs(text) {
  let out = String(text ?? '');
  for (const [id, slug] of workstreamSlugById.entries()) {
    if (!out.includes(String(id))) continue;
    out = out
      .replaceAll(`@dev-${id}`, `@dev-${slug}`)
      .replaceAll(`[#${id}]`, `[${slug}]`)
      .replaceAll(`issue #${id}`, `workstream ${slug}`)
      .replaceAll(`#${id}`, `workstream ${slug}`);
  }
  return out;
}

function findWorktreeForWorkstream(swarmId, items, slug, opts = {}) {
  const prHeadBranch = String(opts.prHeadBranch || '').trim().replace(/^refs\/heads\//i, '');
  const slugRe = workstreamSlugTokenRe(slug);
  const mustExist = opts.mustExist !== false;
  for (const w of items || []) {
    if (!w || w.is_main) continue;
    const base = basename(String(w.path || ''));
    const parsed = parseWorkerNameWorkstream(base);
    const rawBranch = String(w.branch || '').trim().replace(/^refs\/heads\//i, '');
    if (
      (parsed && parsed.kind === 'dev' && parsed.slug === slug) ||
      (prHeadBranch && rawBranch === prHeadBranch) ||
      (rawBranch && slugRe.test(rawBranch))
    ) {
      if (w.path && (!mustExist || existsSync(w.path))) {
        return { path: w.path, branch: rawBranch };
      }
    }
  }
  if (swarmId) {
    const hasOverrideDirs = Array.isArray(opts.appDataDirs);
    const appDataDirs = hasOverrideDirs ? opts.appDataDirs : findAppDataDirs();
    for (const appData of appDataDirs) {
      const wtRoot = join(appData, 'worktrees', swarmId);
      const allDirs = readSwarmWorktreeDirs(wtRoot, hasOverrideDirs);
      if (!allDirs) continue;
      const dirs = allDirs.filter((d) => {
        if (!/^swarm-/i.test(d)) return false;
        const parsed = parseWorkerNameWorkstream(d);
        return Boolean(parsed && parsed.kind === 'dev' && parsed.slug === slug);
      });
      if (dirs.length) {
        dirs.sort();
        return { path: join(wtRoot, dirs[dirs.length - 1]), branch: '' };
      }
    }
  }
  return null;
}

// The issues a branch name stands for, by the same rule as a worker name: the first
// number is its issue, and a later number counts only with evidence.
function extractLeadingBranchIssues(branch, evidence = null) {
  const raw = String(branch || '').trim();
  if (!raw) return [];
  const fromWorker = parseWorkerNameIssues(raw, evidence);
  if (fromWorker) return fromWorker.issues;
  const withoutRefs = raw.replace(/^refs\/heads\//i, '');
  const slashMatch = /^[a-z][a-z0-9._-]*\/(.+)$/i.exec(withoutRefs);
  const body = slashMatch ? slashMatch[1] : withoutRefs;
  const numbers = [];
  const seen = new Set();
  for (const seg of body.split(/[-/]/)) {
    if (!/^\d{1,6}$/.test(seg)) break;
    const n = Number(seg);
    if (n > 0 && !seen.has(n)) {
      seen.add(n);
      numbers.push(n);
    }
  }
  return keepEvidencedNumbers(numbers, evidence);
}

const swarmWorktreeDirsCache = new Map();
const SWARM_WT_DIRS_TTL_MS = 2000;

function readSwarmWorktreeDirs(wtRoot, bypassCache = false) {
  const nowTs = Date.now();
  if (!bypassCache) {
    const cached = swarmWorktreeDirsCache.get(wtRoot);
    if (cached && nowTs - cached.ts < SWARM_WT_DIRS_TTL_MS) return cached.dirs;
  }
  let dirs = null;
  if (existsSync(wtRoot)) {
    try {
      dirs = readdirSync(wtRoot);
    } catch {
      dirs = null;
    }
  }
  if (!bypassCache) {
    swarmWorktreeDirsCache.set(wtRoot, { ts: nowTs, dirs });
  }
  return dirs;
}

export function findWorktreeForIssue(swarmId, repoCache, issue, opts = {}) {
  const targetIssue = Number(issue);
  if (!(targetIssue > 0)) return null;
  const candidateIssues = [targetIssue];
  if (Array.isArray(opts?.candidateIssues)) {
    for (const raw of opts.candidateIssues) {
      const n = Number(raw);
      if (Number.isInteger(n) && n > 0 && !candidateIssues.includes(n)) {
        candidateIssues.push(n);
      }
    }
  }
  const prHeadBranch = String(opts?.prHeadBranch || '').trim().replace(/^refs\/heads\//i, '');
  // A worktree folder or branch named `dev-10-24` belongs to ticket 24 only when there is
  // evidence that 24 is an issue in the pipeline; otherwise 24 is a copy number.
  const issueEvidence = opts?.issueEvidence ?? null;

  const items = repoCache?.worktrees?.summary?.items || [];
  for (const candIssue of candidateIssues) {
    for (const w of items) {
      if (w.is_main) continue;
      const base = basename(String(w.path || ''));
      const parsedPath = parseWorkerNameIssues(base, issueEvidence);
      const rawBranch = String(w.branch || '').trim().replace(/^refs\/heads\//i, '');
      const branchIssues = extractLeadingBranchIssues(rawBranch, issueEvidence);
      const exactBranchMatch = Boolean(prHeadBranch && rawBranch && rawBranch === prHeadBranch);
      const legacyEndsMatch =
        !parsedPath && !/-[0-9a-f]{8}$/i.test(base) && String(w.path || '').endsWith(`-${candIssue}`);
      if (
        exactBranchMatch ||
        branchIssues.includes(candIssue) ||
        Boolean(parsedPath && parsedPath.issues.includes(candIssue)) ||
        legacyEndsMatch
      ) {
        if (w.path && existsSync(w.path)) return w.path;
      }
    }
  }
  if (swarmId) {
    const hasOverrideDirs = Array.isArray(opts?.appDataDirs);
    const appDataDirs = hasOverrideDirs ? opts.appDataDirs : findAppDataDirs();
    for (const appData of appDataDirs) {
      const wtRoot = join(appData, 'worktrees', swarmId);
      const allDirs = readSwarmWorktreeDirs(wtRoot, hasOverrideDirs);
      if (!allDirs) continue;
      for (const candIssue of candidateIssues) {
        const dirs = allDirs.filter((d) => {
          if (!/^swarm-/i.test(d)) return false;
          const parsed = parseWorkerNameIssues(d, issueEvidence);
          return Boolean(parsed && parsed.kind === 'dev' && parsed.issues.includes(candIssue));
        });
        if (dirs.length) {
          dirs.sort();
          return join(wtRoot, dirs[dirs.length - 1]);
        }
      }
    }
  }
  return null;
}

// Issues closed by a merged pull request. Only explicit closing clauses (`Closes #N`,
// `Fixes #N`, `Resolves #N`) or leading branch issue numbers count; bracketed numbers in
// the pull request title (`[#99]`, `[99]`, `(#99)`, `(Part of #99)`) never mark another
// ticket as merged.
export function extractMergedPrIssues(pr, evidence = null) {
  if (!pr || typeof pr !== 'object') return [];
  const selfNum = Number(pr.number || 0);
  const rawClosing = Array.isArray(pr.closing_issues)
    ? pr.closing_issues
    : Array.isArray(pr.closingIssues)
    ? pr.closingIssues
    : [];
  const explicitClosing =
    rawClosing.length > 0
      ? rawClosing
      : extractExplicitClosingIssues(`${pr.title || ''}\n${pr.body || ''}`, selfNum);
  const out = [];
  const seen = new Set();
  const add = (raw) => {
    const n = Number(raw);
    if (Number.isInteger(n) && n > 0 && n !== selfNum && !seen.has(n)) {
      seen.add(n);
      out.push(n);
    }
  };
  for (const raw of explicitClosing) add(raw);
  // The branch name adds the tickets of a bundle that the closing clause left out.
  const pureTitleSeen = new Set(extractPureTitleIssueList(pr.title || '', selfNum));
  const branch = pr.head_branch || pr.headRefName || '';
  for (const n of extractLeadingBranchIssues(
    branch,
    (x) => seen.has(x) || pureTitleSeen.has(x) || hasIssueEvidence(evidence, x)
  )) {
    add(n);
  }
  return out;
}

// The issues an open pull request is for. What it says it closes comes first. Then its
// branch name, where a later number counts only when a pure `(#N, #M)` list in the title
// or `evidence` confirms it. Bracketed prose or `[#N]`/`[N]` tags in the title never match.
export function extractIssuesFromPr(pr, evidence = null) {
  if (!pr || typeof pr !== 'object') return [];
  const selfNum = Number(pr.number || 0);
  const rawClosing = Array.isArray(pr.closing_issues)
    ? pr.closing_issues
    : Array.isArray(pr.closingIssues)
    ? pr.closingIssues
    : [];
  const explicitClosing =
    rawClosing.length > 0
      ? rawClosing
      : extractExplicitClosingIssues(`${pr.title || ''}\n${pr.body || ''}`, selfNum);
  if (explicitClosing.length > 0) {
    const out = [];
    const seen = new Set();
    for (const raw of explicitClosing) {
      const n = Number(raw);
      if (Number.isInteger(n) && n > 0 && n !== selfNum && !seen.has(n)) {
        seen.add(n);
        out.push(n);
      }
    }
    if (out.length > 0) return out;
  }
  const titleOut = extractPureTitleIssueList(pr.title || '', selfNum);
  const titleSeen = new Set(titleOut);
  const branchIssues = extractLeadingBranchIssues(
    pr.head_branch || pr.headRefName || '',
    (n) => titleSeen.has(n) || hasIssueEvidence(evidence, n)
  ).filter((n) => n !== selfNum);
  if (branchIssues.length > 0) return branchIssues;
  return titleOut;
}

const WT_CODE_OR_TEST_TREE_RE =
  /^(?:tests?|__tests__|spec|src|lib|app|packages|dashboard|containers|scripts|infra|cmd|internal)\//i;
const WT_TEST_FILE_RE =
  /(?:^|\/)(?:tests?|__tests__|spec)\/|(?:\.|_)(?:test|spec)\.[a-z0-9]+$|(?:^|\/)test_[^/]+\.py$/i;

export function classifyWorktreeProgress(changedFiles = []) {
  let hasTestChanges = false;
  let hasSourceChanges = false;
  if (!Array.isArray(changedFiles)) {
    return { hasTestChanges, hasSourceChanges };
  }
  for (const item of changedFiles) {
    const relPath = String(item?.relPath || item?.path || '')
      .trim()
      .replace(/\\/g, '/')
      .replace(/^\.\/+/, '');
    if (!relPath) continue;
    if (relPath === '.agents/coordinator' || relPath.startsWith('.agents/coordinator/')) {
      continue;
    }
    const status = String(item?.status || 'M').trim().toUpperCase();
    const inCodeOrTestTree = WT_CODE_OR_TEST_TREE_RE.test(relPath);
    if (status === 'U' && !inCodeOrTestTree) {
      continue;
    }
    if (WT_TEST_FILE_RE.test(relPath)) {
      hasTestChanges = true;
    } else {
      hasSourceChanges = true;
    }
  }
  return { hasTestChanges, hasSourceChanges };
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

export function extractMergedPrNumbers(text) {
  const txt = String(text || '');
  if (!txt) return [];
  const out = [];
  const seen = new Set();
  MERGED_LIST_HEAD_RE.lastIndex = 0;
  let headMatch;
  while ((headMatch = MERGED_LIST_HEAD_RE.exec(txt)) !== null) {
    let cursor = headMatch.index + headMatch[0].length;
    let first = true;
    while (cursor < txt.length) {
      MERGED_LIST_ITEM_RE.lastIndex = cursor;
      const itemMatch = MERGED_LIST_ITEM_RE.exec(txt);
      if (!itemMatch) break;
      if (first && /^\s*(?:,|and\b|&)/i.test(itemMatch[0])) break;
      first = false;
      const prNum = Number(itemMatch[1]);
      if (prNum > 0 && !seen.has(prNum)) {
        seen.add(prNum);
        out.push(prNum);
      }
      cursor = MERGED_LIST_ITEM_RE.lastIndex;
    }
    if (cursor > MERGED_LIST_HEAD_RE.lastIndex) {
      MERGED_LIST_HEAD_RE.lastIndex = cursor;
    }
  }
  return out;
}

export function matchesTicketMergeText(text, { issue, linkedPrNum }) {
  const txt = String(text || '');
  if (!txt || (!txt.includes('MERGED') && !txt.includes('merged'))) return false;
  if (linkedPrNum) {
    const mergedPrs = extractMergedPrNumbers(txt);
    if (mergedPrs.includes(Number(linkedPrNum))) return true;
  }
  if (issue) {
    const issueTagRe = new RegExp(
      `\\[#${Number(issue)}\\]\\s*(?:@\\S+\\s+)?MERGED\\b(?:\\s+[Pp][Rr]s?\\s+#?(\\d+)\\b)?`,
      'g'
    );
    for (const m of txt.matchAll(issueTagRe)) {
      const mergedPr = m[1] ? Number(m[1]) : null;
      if (!mergedPr || !linkedPrNum || mergedPr === Number(linkedPrNum)) {
        return true;
      }
    }
  }
  return false;
}

const LEADING_TAG_BLOCK_RE = /^(?:\s*(?:@[a-zA-Z0-9._-]+|\[\s*#\d{1,6}\s*\]))+/gm;

function extractLeadingTagIssues(text) {
  const out = [];
  const seen = new Set();
  for (const block of String(text || '').matchAll(LEADING_TAG_BLOCK_RE)) {
    for (const m of block[0].matchAll(TAG_ISSUE_RE)) {
      const n = Number(m[1]);
      if (n > 0 && !seen.has(n)) {
        seen.add(n);
        out.push(n);
      }
    }
  }
  return out;
}

const EXTRACT_PR_TRIGGER_RE = /\b(?:DRAFT_PR_(?:OPEN|READY)|TAKEOVER\s+PR|MERGED)\b/i;

export function extractTicketPrNumber(text, { issue, agent = '', workerNames = new Set() }) {
  const txt = String(text || '');
  if (!txt || !EXTRACT_PR_TRIGGER_RE.test(txt)) return null;
  if (workerNames.has(agent)) {
    let latestWorkerPr = null;
    for (const m of txt.matchAll(/\bDRAFT_PR_(?:OPEN|READY)\s+#?(\d+)/gi)) {
      latestWorkerPr = Number(m[1]);
    }
    if (latestWorkerPr) return latestWorkerPr;
  }
  let latestPr = null;
  const numIssue = Number(issue);
  const namesThisIssueRe = new RegExp(
    `\\b(?:issue|Closes|Fixes|Resolves)\\s+#${numIssue}\\b`,
    'i'
  );
  for (const clause of txt.split(/\n+|(?<=[.;])\s+/)) {
    if (!EXTRACT_PR_TRIGGER_RE.test(clause)) continue;
    const tags = extractLeadingTagIssues(clause);
    if (tags.length > 0 && !tags.includes(numIssue)) continue;
    const namesThisIssue = tags.includes(numIssue) || namesThisIssueRe.test(clause);
    if (!namesThisIssue && !workerNames.has(agent)) continue;

    const candidates = [
      ...[...clause.matchAll(/\bDRAFT_PR_(?:OPEN|READY)\s+#?(\d+)/gi)].map((m) => Number(m[1])),
      ...[...clause.matchAll(/\bTAKEOVER\s+PR\s+#?(\d+)/gi)].map((m) => Number(m[1])),
      ...extractMergedPrNumbers(clause),
    ].filter((n) => n > 0);
    if (candidates.length === 0) continue;

    const explicitlyAnnotated = candidates.filter((prNum) =>
      new RegExp(
        `\\b(?:[Pp][Rr]s?\\s+#?|#)${prNum}\\s*\\((?:Closes|Fixes|Resolves|issue)?\\s*#${numIssue}\\b`,
        'i'
      ).test(clause)
    );
    const pool = explicitlyAnnotated.length > 0 ? explicitlyAnnotated : candidates;
    for (const prNum of pool) {
      const foreignAnnot = new RegExp(
        `\\b(?:[Pp][Rr]s?\\s+#?|#)${prNum}\\s*\\((?:(?:Closes|Fixes|Resolves|Part\\s+of)\\s+)?#(?!${numIssue}\\b)\\d+`,
        'i'
      );
      if (foreignAnnot.test(clause)) continue;
      latestPr = prNum;
    }
  }
  return latestPr;
}

export function extractScopedTicketText(
  rawText,
  { issue, linkedPrNum, agent = '', workerNames = new Set(), preTags = null, prePrs = null }
) {
  const txt = String(rawText || '');
  if (!txt) return '';
  if (workerNames.has(agent)) return txt;

  const numIssue = Number(issue);
  const numPr = linkedPrNum ? Number(linkedPrNum) : null;
  const allTags = Array.isArray(preTags) ? preTags : extractLeadingTagIssues(txt);
  const allPrs = Array.isArray(prePrs)
    ? prePrs
    : [...new Set([...txt.matchAll(/\b[Pp][Rr]\s+#?(\d+)\b/g)].map((m) => Number(m[1])))];
  const hasForeignIssueTag = allTags.some((n) => n !== numIssue);
  const hasForeignPrRef = allPrs.some((p) => !numPr || p !== numPr);
  if (!hasForeignIssueTag && !hasForeignPrRef) return txt;

  const ownIssueClauseRe = new RegExp(`\\b(?:issue|Closes|Fixes|Resolves)\\s+#${numIssue}\\b`, 'i');
  const workerMentions = [...workerNames].map((wn) => `@${wn}`);
  const kept = [];
  for (const para of txt.split(/\n\s*\n/)) {
    let paraMatchesTicket = false;
    for (const clause of para.split(/\n+|(?<=[.;])\s+/)) {
      const c = clause.trim();
      if (!c) continue;
      const clauseTags = extractLeadingTagIssues(c);
      const clausePrs = [...c.matchAll(/\b[Pp][Rr]\s+#?(\d+)\b/g)].map((m) => Number(m[1]));
      const explicitlyNamesOwnPr = numPr !== null && clausePrs.includes(numPr);
      if (clauseTags.length > 0 && !clauseTags.includes(numIssue) && !explicitlyNamesOwnPr) {
        paraMatchesTicket = false;
        continue;
      }
      if (clausePrs.length > 0 && !explicitlyNamesOwnPr) {
        paraMatchesTicket = false;
        continue;
      }
      const namesTicket =
        clauseTags.includes(numIssue) ||
        explicitlyNamesOwnPr ||
        ownIssueClauseRe.test(c) ||
        workerMentions.some((wm) => c.includes(wm));
      if (namesTicket) {
        paraMatchesTicket = true;
        kept.push(c);
      } else if (paraMatchesTicket) {
        kept.push(c);
      }
    }
  }
  return kept.join('\n');
}

const PROSE_SIGNAL_PREFIX_RE =
  /\b(?:until|before|after|for|eligible|will|would|should|could|hold|holding|awaiting|waiting|defer|deferred|deferring|skip|skipping|without|never|not|if|when|unless|post|posting|stage|staging|plan|planning|once)\b/i;

export function extractBoardSignalHeadline(rawText) {
  const txt = String(rawText || '');
  if (!txt) return '';
  const sanitized = txt.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, ' ');
  for (const line of sanitized.split('\n')) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return '';
}

function classifyBoardSignalAgentRole(agent) {
  const a = String(agent || '').trim().toLowerCase();
  if (!a) return 'unknown';
  if (a === 'coordinator') return 'coordinator';
  if (a === 'pr-mgr' || a.startsWith('pr-mgr-') || a.startsWith('pr_mgr')) return 'pr-mgr';
  if (a.startsWith('dev-')) return 'dev';
  if (a.startsWith('test-rev-')) return 'test-rev';
  if (a.startsWith('adv-rev-') || a.startsWith('adv-rerev-')) return 'adv-rev';
  return 'other';
}

// The pattern that tests whether a signal word opens the message, built once for each
// signal word. Building it on every call took close to half of a board build.
const leadPatternCache = new Map();
function leadPatternOf(tokenRe) {
  let leadRe = leadPatternCache.get(tokenRe.source);
  if (!leadRe) {
    leadRe = new RegExp(`^(?:${tokenRe.source})`, 'i');
    leadPatternCache.set(tokenRe.source, leadRe);
  }
  return leadRe;
}

function isAnnouncedHeadlineToken(headline, lead, tokenRe) {
  if (!headline) return false;
  if (leadPatternOf(tokenRe).test(lead)) return true;
  const match = tokenRe.exec(headline);
  if (!match) return false;
  const prefix = headline.slice(Math.max(0, match.index - 48), match.index);
  return !PROSE_SIGNAL_PREFIX_RE.test(prefix);
}

const EMPTY_SIGNAL_TOKENS = new Set();

export function matchBoardSignalTokens(rawText, agent = '') {
  const headline = extractBoardSignalHeadline(rawText);
  if (!headline) return EMPTY_SIGNAL_TOKENS;
  const tokens = new Set();
  const role = classifyBoardSignalAgentRole(agent);
  const lead = headline
    .replace(/^(?:(?:@[a-z0-9._-]+|\[#\d+\])\s*)+/i, '')
    .replace(/^[-*•:\s—–]+/, '')
    .trim();
  const hasUnderscore = headline.includes('_');

  const isCoord = role === 'coordinator';
  const isCoordOrPrMgr = role === 'coordinator' || role === 'pr-mgr';
  const isDev = role === 'dev';
  const isTestRevOrCoord = role === 'test-rev' || role === 'coordinator';
  const isAdvRev = role === 'adv-rev';

  if (isCoord) {
    if (hasUnderscore && isAnnouncedHeadlineToken(headline, lead, /\bPLAN_APPROVED\b/i)) {
      tokens.add('PLAN_APPROVED');
    }
    if (hasUnderscore && isAnnouncedHeadlineToken(headline, lead, /\bFAST_TRACK_APPROVED\b/i)) {
      tokens.add('FAST_TRACK_APPROVED');
    }
    if (hasUnderscore && isAnnouncedHeadlineToken(headline, lead, /\bLOOP_RESOLVED\b/i)) {
      tokens.add('LOOP_RESOLVED');
    }
    if (isAnnouncedHeadlineToken(headline, lead, /\bTAKEOVER\s+PR\b/i)) {
      tokens.add('TAKEOVER');
    }
  }

  if (isDev) {
    if (hasUnderscore && isAnnouncedHeadlineToken(headline, lead, /\bRED_TESTS_READY\b/i)) {
      tokens.add('RED_TESTS_READY');
    }
    if (hasUnderscore && isAnnouncedHeadlineToken(headline, lead, /\bRED_TESTS_UPDATED\b/i)) {
      tokens.add('RED_TESTS_UPDATED');
    }
    if (hasUnderscore && isAnnouncedHeadlineToken(headline, lead, /\bDRAFT_PR_OPEN\b/i)) {
      tokens.add('DRAFT_PR_OPEN');
    }
    if (hasUnderscore && isAnnouncedHeadlineToken(headline, lead, /\bDRAFT_PR_READY\b/i)) {
      tokens.add('DRAFT_PR_READY');
    }
    if (hasUnderscore && /^LOCAL_PRE_PR_READY\b/i.test(lead)) {
      tokens.add('LOCAL_PRE_PR_READY');
    }
    if (
      (hasUnderscore &&
        isAnnouncedHeadlineToken(headline, lead, /\b(?:BOUNCE_FIXED|PR_FIXES_PUSHED)\b/i)) ||
      isAnnouncedHeadlineToken(headline, lead, /Follow-up fix pushed/i)
    ) {
      tokens.add('BOUNCE_FIXED');
    }
  }

  if (isTestRevOrCoord) {
    if (
      (hasUnderscore && isAnnouncedHeadlineToken(headline, lead, /\bTESTS_APPROVED\b/i)) ||
      (isCoord && isAnnouncedHeadlineToken(headline, lead, /Red tests approved/i))
    ) {
      tokens.add('TESTS_APPROVED');
    }
    if (
      hasUnderscore &&
      isAnnouncedHeadlineToken(headline, lead, /\bTESTS_(?:CHANGES_NEEDED|NEED_WORK)\b/i)
    ) {
      tokens.add('TESTS_CHANGES_NEEDED');
    }
  }

  if (isAdvRev) {
    if (hasUnderscore && isAnnouncedHeadlineToken(headline, lead, /\bADV_REVIEW_CLEAN\b/i)) {
      tokens.add('ADV_REVIEW_CLEAN');
    }
    if (
      hasUnderscore &&
      isAnnouncedHeadlineToken(headline, lead, /\b(?:ADV_CHANGES_NEEDED|ADV_REVIEW_CHANGES_NEEDED)\b/i)
    ) {
      tokens.add('ADV_CHANGES_NEEDED');
    }
  }

  if (isCoordOrPrMgr || isAdvRev) {
    if (hasUnderscore && isAnnouncedHeadlineToken(headline, lead, /\bBOT_PR_ASSESSING\b/i)) {
      tokens.add('BOT_PR_ASSESSING');
    }
    if (hasUnderscore && isAnnouncedHeadlineToken(headline, lead, /\bBOT_PR_APPROVED\b/i)) {
      tokens.add('BOT_PR_APPROVED');
    }
    if (hasUnderscore && isAnnouncedHeadlineToken(headline, lead, /\bBOT_PR_CONCERNS\b/i)) {
      tokens.add('BOT_PR_CONCERNS');
    }
    if (
      isAnnouncedHeadlineToken(headline, lead, BOUNCE_SIGNAL_RE) ||
      isAnnouncedHeadlineToken(headline, lead, /follow-up on Ready PR/i)
    ) {
      tokens.add('BOUNCE');
    }
    if (hasUnderscore && isAnnouncedHeadlineToken(headline, lead, /\bREREVIEW_NEEDED\b/i)) {
      tokens.add('REREVIEW_NEEDED');
    }
  }

  return tokens;
}

// An event row with no usable time cannot be placed on its ticket's timeline, so it is
// left out of the time figures and a step around it may be measured wrongly. The time
// cannot be recovered, but it is said: the board state and the CLI Scorecard answer carry
// this warning for as long as the file holds such rows.
function noteRowsWithoutTime(file, count) {
  const key = `${file}#no_time`;
  if (count > 0) {
    noteDataWarning(
      file,
      'no_time',
      `${count} transition ${
        count === 1 ? 'row has' : 'rows have'
      } no usable time and ${
        count === 1 ? 'is' : 'are'
      } left out of the time figures, so a step next to ${
        count === 1 ? 'it' : 'them'
      } may be measured wrongly: ${file}`,
      { key }
    );
  } else {
    dataWarnings.delete(key);
  }
}

const transitionsParsedCache = new Map();
export function parseTransitionRecords(repoDir) {
  if (!repoDir) return [];
  const p = join(repoDir, '.agents', 'coordinator', 'runtime', 'transitions.jsonl');
  const r = readCached(p);
  const raw = r.text;
  if (!raw) {
    noteRowsWithoutTime(p, 0);
    return [];
  }
  const key = `${r.mtime}:${r.size}`;
  const hit = transitionsParsedCache.get(p);
  if (hit && hit.key === key && hit.raw === raw) {
    noteRowsWithoutTime(p, hit.noTime);
    return hit.out;
  }
  const out = [];
  let noTime = 0;
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const rec = JSON.parse(trimmed);
      if (rec && Number(rec.issue) > 0 && typeof rec.event === 'string') {
        out.push(rec);
        if (!(parseBoardTimeMs(rec.ts) > 0)) noTime += 1;
      }
    } catch {
      // ignore malformed line
    }
  }
  transitionsParsedCache.set(p, { key, raw, out, noTime });
  noteRowsWithoutTime(p, noTime);
  return out;
}

const archiveParsedCache = new Map();
export function parseArchiveRecords(repoDir) {
  if (!repoDir) return { transitions: [], boardMsgs: [] };
  const p = join(repoDir, '.agents', 'coordinator', 'runtime', 'archive.jsonl');
  const r = readCached(p);
  const raw = r.text;
  if (!raw) {
    noteRowsWithoutTime(p, 0);
    return { transitions: [], boardMsgs: [] };
  }
  const key = `${r.mtime}:${r.size}`;
  const hit = archiveParsedCache.get(p);
  if (hit && hit.key === key && hit.raw === raw) {
    noteRowsWithoutTime(p, hit.noTime);
    return hit.out;
  }
  const transitions = [];
  const boardMsgs = [];
  let noTime = 0;
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const rec = JSON.parse(trimmed);
      if (!rec || typeof rec !== 'object') continue;
      const kind = String(rec.archive_kind || '');
      if (
        kind === 'transition' ||
        (!kind && Number(rec.issue) > 0 && typeof rec.event === 'string' && typeof rec.text !== 'string')
      ) {
        if (Number(rec.issue) > 0 && typeof rec.event === 'string') {
          // A row with no time of its own keeps the archive time for readers that only
          // need an order, and is marked: that time is not when the event happened.
          const ownTime = parseBoardTimeMs(rec.ts) > 0;
          if (!ownTime) noTime += 1;
          transitions.push({
            ...rec,
            ts: ownTime ? rec.ts : rec.archived_at || '',
            ...(ownTime ? {} : { tsMissing: true }),
          });
        }
      } else if (
        kind === 'board' ||
        (!kind && typeof rec.seq === 'number' && typeof rec.text === 'string')
      ) {
        if (typeof rec.seq === 'number') {
          boardMsgs.push({
            ...rec,
            time: rec.time || rec.archived_at || '',
          });
        }
      }
    } catch {
      // ignore malformed line
    }
  }
  const out = { transitions, boardMsgs };
  archiveParsedCache.set(p, { key, raw, out, noTime });
  noteRowsWithoutTime(p, noTime);
  return out;
}

export function normalizeGateReceiptRow(rec) {
  if (!rec || typeof rec !== 'object') return null;
  const issue = Number(rec.issue || 0);
  const headOid = String(rec.head_oid || rec.headOid || '').trim();
  const ts = String(rec.ts || '');
  const rawFiles = Array.isArray(rec.changed_files)
    ? rec.changed_files
    : Array.isArray(rec.changedFiles)
    ? rec.changedFiles
    : [];
  return {
    ts,
    tsMs: parseBoardTimeMs(ts),
    issue: Number.isFinite(issue) && issue > 0 ? issue : 0,
    headOid,
    passed: Boolean(rec.passed),
    durationSeconds: Math.max(0, Number(rec.duration_seconds ?? rec.durationSeconds ?? 0) || 0),
    gateCmdSeconds: Math.max(0, Number(rec.gate_cmd_seconds ?? rec.gateCmdSeconds ?? 0) || 0),
    pathGatesSeconds: Math.max(
      0,
      Number(rec.path_gates_seconds ?? rec.pathGatesSeconds ?? 0) || 0
    ),
    changedFiles: rawFiles.map((f) => String(f || '').trim()).filter(Boolean),
  };
}

const gateReceiptsParsedCache = new Map();
export function parseGateReceipts(repoDir) {
  if (!repoDir) return [];
  const p = join(repoDir, '.agents', 'coordinator', 'runtime', 'gate_receipts.jsonl');
  const r = readCached(p);
  const raw = r.text;
  if (!raw) return [];
  const key = `${r.mtime}:${r.size}`;
  const hit = gateReceiptsParsedCache.get(p);
  if (hit && hit.key === key && hit.raw === raw) return hit.out;
  const out = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const norm = normalizeGateReceiptRow(JSON.parse(trimmed));
      if (norm && (norm.issue > 0 || norm.headOid)) {
        out.push(norm);
      }
    } catch {
      // ignore malformed line
    }
  }
  gateReceiptsParsedCache.set(p, { key, raw, out });
  return out;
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

const GATE_QUEUE_STALE_MS = 2 * 3600_000;

export function parseGateQueue(repoDir, { nowMs = Date.now(), rawQueue = null } = {}) {
  const byIssue = new Map();
  let parsed = rawQueue;
  if (!parsed) {
    if (!repoDir) return byIssue;
    const p = join(repoDir, '.agents', 'coordinator', 'runtime', 'gate_queue.json');
    const raw = readCached(p).text;
    if (!raw) return byIssue;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return byIssue;
    }
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.entries)) {
    return byIssue;
  }

  const defaultMax = Math.max(1, Number(parsed.max_parallel_gates || 1));
  const aliveEntries = [];
  for (const e of parsed.entries) {
    if (!e || typeof e !== 'object') continue;
    const issue = Number(e.issue || 0);
    const state = String(e.state || '');
    if (!(issue > 0) || (state !== 'queued' && state !== 'running')) continue;
    const pid = Number(e.pid || 0);
    if (!isProcessAlive(pid)) continue;
    const tsStr = String(e.started_at || e.enqueued_at || '');
    const tsMs = parseBoardTimeMs(tsStr);
    if (tsMs > 0 && nowMs > 0 && nowMs - tsMs > GATE_QUEUE_STALE_MS) continue;
    const rawWorkersAlloc = Number(e.workers_allocated || 0);
    const rawActiveGates = Number(e.active_running_gates || 0);
    aliveEntries.push({
      seq: Number(e.seq || 0),
      issue,
      pid,
      state,
      slot: e.slot !== undefined && e.slot !== null ? Number(e.slot) : null,
      maxParallelGates: Math.max(1, Number(e.max_parallel_gates || defaultMax)),
      workersAllocated: rawWorkersAlloc > 0 ? Math.trunc(rawWorkersAlloc) : null,
      activeRunningGates: rawActiveGates > 0 ? Math.trunc(rawActiveGates) : null,
      enqueuedAtMs: parseBoardTimeMs(String(e.enqueued_at || '')),
      startedAtMs: parseBoardTimeMs(String(e.started_at || '')),
      worktree: String(e.worktree || ''),
    });
  }

  const queuedSorted = aliveEntries
    .filter((e) => e.state === 'queued')
    .sort((a, b) => a.seq - b.seq);
  const posBySeq = new Map();
  queuedSorted.forEach((e, idx) => {
    posBySeq.set(e.seq, idx + 1);
  });

  const allEntries = [];
  for (const e of aliveEntries) {
    const shaped = {
      ...e,
      position: e.state === 'queued' ? posBySeq.get(e.seq) || 1 : 0,
    };
    const prev = byIssue.get(e.issue);
    if (
      !prev ||
      (e.state === 'running' && prev.state !== 'running') ||
      (e.state === prev.state && e.seq >= prev.seq)
    ) {
      byIssue.set(e.issue, shaped);
    }
    allEntries.push(shaped);
  }
  // Every live entry, for lookups by worktree: several named workstreams can file their
  // gate runs under one shared collector issue, which the per-issue map would collapse.
  byIssue.allEntries = allEntries;
  return byIssue;
}

const MULTI_APP_ROOT_CONTAINERS = new Set([
  'dashboard',
  'web',
  'apps',
  'packages',
  'sidecars',
  'services',
  'clients',
]);

export function inferSingleSubsystemPrefix(changedFiles = []) {
  const cleaned = (Array.isArray(changedFiles) ? changedFiles : [])
    .map((f) =>
      String(typeof f === 'object' && f !== null ? f.relPath || f.path || '' : f || '')
        .replace(/\\/g, '/')
        .replace(/^\.?\//, '')
        .trim()
    )
    .filter((f) => f && !f.startsWith('.agents/'));
  if (cleaned.length === 0) return '';

  const prefixes = new Set();
  for (const p of cleaned) {
    const parts = p.split('/').filter(Boolean);
    if (parts.length <= 1) return '';
    if (parts.length >= 3 && MULTI_APP_ROOT_CONTAINERS.has(parts[0])) {
      prefixes.add(`${parts[0]}/${parts[1]}`);
    } else {
      prefixes.add(parts[0]);
    }
  }
  if (prefixes.size === 1) {
    const [only] = [...prefixes];
    if (only === 'src' || only === 'tests') return '';
    return only;
  }
  const nonTests = [...prefixes].filter((px) => px !== 'tests' && px !== 'test');
  if (
    nonTests.length === 1 &&
    nonTests[0] !== 'src' &&
    !cleaned.some((f) => f.endsWith('.py') || f.startsWith('src/'))
  ) {
    return nonTests[0];
  }
  return '';
}

export function reconstructTicketSubPhases({
  events = [],
  phaseTransitions = [],
  issueGateReceipts = [],
  gate = 1,
  evalNowMs = Date.now(),
  batonBucket = 'dev',
  settleWindowSeconds = 300,
  prevSubPhaseMs = null,
}) {
  const rawItems = [];
  for (const e of events) {
    const ms = typeof e.timeMs === 'number' ? e.timeMs : parseBoardTimeMs(e.rawTime || e.time || '');
    if (ms > 0) {
      rawItems.push({
        ms,
        seq: Number(e.seq || 0),
        kind: e.kind || 'post',
        agent: String(e.agent || ''),
        text: String(e.rawText || e.text || ''),
        typedEvent: '',
      });
    }
  }
  for (let idx = 0; idx < phaseTransitions.length; idx++) {
    const tr = phaseTransitions[idx];
    const ms = parseBoardTimeMs(tr.ts);
    if (ms > 0) {
      rawItems.push({
        ms,
        seq: 1_000_000 + Number(tr.seq || idx),
        kind: 'transition',
        agent: String(tr.agent || ''),
        text: String(tr.reason || ''),
        typedEvent: String(tr.event || '').toUpperCase(),
      });
    }
  }
  rawItems.sort((a, b) => (a.ms !== b.ms ? a.ms - b.ms : a.seq - b.seq));

  // Pre-collect timestamps where a board message explicitly mentions/wakes @test-rev-* or @adv-rev-*
  const reviewerWakeTimes = rawItems
    .filter((it) => !it.typedEvent && it.text.includes('@') && /@(?:test-rev|adv-rev)-/i.test(it.text))
    .map((it) => it.ms);
  const hasSimultaneousReviewerWake = (ms) =>
    reviewerWakeTimes.some((wMs) => Math.abs(wMs - ms) <= 3000);

  let devRawMs = 0;
  let reviewerMs = 0;
  let ciSettleMs = 0;
  const g5ActiveCapMs = Math.max(
    60_000,
    (Number(settleWindowSeconds) > 0 ? Number(settleWindowSeconds) : 60) * 1000 + 90_000
  );

  let owner = null;
  let cursorMs = 0;
  let sawReviewerWakeInSpan = false;
  let g5ActiveUsedMs = 0;

  const flushSpan = (toMs, closingReason = '') => {
    if (!owner || cursorMs <= 0 || toMs <= cursorMs) {
      cursorMs = Math.max(cursorMs, toMs);
      return;
    }
    const delta = toMs - cursorMs;
    if (owner === 'dev') {
      devRawMs += delta;
    } else if (owner === 'reviewer') {
      reviewerMs += delta;
    } else if (owner === 'await_reviewer') {
      if (closingReason === 'reviewer_verdict' && !sawReviewerWakeInSpan) {
        const assumedRev = Math.min(delta, 12 * 60_000);
        reviewerMs += assumedRev;
      }
    } else if (owner === 'gate5') {
      const room = Math.max(0, g5ActiveCapMs - g5ActiveUsedMs);
      const activeSlice = Math.min(delta, room);
      ciSettleMs += activeSlice;
      g5ActiveUsedMs += activeSlice;
    }
    cursorMs = toMs;
  };

  for (const it of rawItems) {
    const ev = it.typedEvent;
    const txt = it.text;
    const isBrief = !ev && it.kind === 'brief';
    const sigTokens = ev || isBrief ? EMPTY_SIGNAL_TOKENS : matchBoardSignalTokens(txt, it.agent);
    const isRevWake = !ev && txt.includes('@') && /@(?:test-rev|adv-rev)-/i.test(txt);

    if (!owner) {
      if (ev === 'TAKEOVER' || sigTokens.has('TAKEOVER')) {
        owner = 'gate5';
      } else if (
        ev === 'DRAFT_PR_OPEN' ||
        ev === 'BOUNCE_FIXED' ||
        ev === 'RED_TESTS_READY'
      ) {
        owner = hasSimultaneousReviewerWake(it.ms) ? 'reviewer' : 'await_reviewer';
        sawReviewerWakeInSpan = owner === 'reviewer';
      } else if (isRevWake) {
        owner = 'reviewer';
        sawReviewerWakeInSpan = true;
      } else if (ev === 'LOCAL_PRE_PR_READY' || sigTokens.has('LOCAL_PRE_PR_READY')) {
        owner = 'human_wait';
      } else if (ev === 'MERGED') {
        owner = 'merged';
      } else {
        owner = 'dev';
      }
      cursorMs = it.ms;
      continue;
    }

    if (
      ev === 'MERGED' ||
      (!ev &&
        !isBrief &&
        (txt.includes('MERGED') || txt.includes('merged')) &&
        (it.agent === 'coordinator' || it.agent.startsWith('pr-mgr')) &&
        /\bMERGED(?::|\s+PR\b)/i.test(extractBoardSignalHeadline(txt)))
    ) {
      flushSpan(it.ms, 'merged');
      owner = 'merged';
      continue;
    }

    if (ev === 'TAKEOVER' || sigTokens.has('TAKEOVER')) {
      flushSpan(it.ms, 'takeover');
      owner = 'gate5';
      continue;
    }

    if (
      ev === 'PLAN_APPROVED' ||
      ev === 'FAST_TRACK_APPROVED' ||
      sigTokens.has('PLAN_APPROVED') ||
      sigTokens.has('FAST_TRACK_APPROVED')
    ) {
      flushSpan(it.ms, 'plan_approved');
      owner = 'dev';
      continue;
    }

    if (
      ev === 'RED_TESTS_READY' ||
      ev === 'DRAFT_PR_OPEN' ||
      ev === 'BOUNCE_FIXED' ||
      ev === 'REREVIEW_NEEDED' ||
      sigTokens.has('RED_TESTS_READY') ||
      sigTokens.has('DRAFT_PR_OPEN') ||
      sigTokens.has('DRAFT_PR_READY') ||
      sigTokens.has('BOUNCE_FIXED') ||
      sigTokens.has('REREVIEW_NEEDED')
    ) {
      const directWake = isRevWake || hasSimultaneousReviewerWake(it.ms);
      if (
        owner === 'dev' ||
        owner === 'gate5' ||
        owner === 'await_takeover' ||
        owner === 'human_wait'
      ) {
        flushSpan(it.ms, 'handoff_to_reviewer');
        owner = directWake ? 'reviewer' : 'await_reviewer';
        sawReviewerWakeInSpan = directWake;
      } else if (directWake && owner === 'await_reviewer') {
        flushSpan(it.ms, 'reviewer_wake');
        owner = 'reviewer';
        sawReviewerWakeInSpan = true;
      }
      continue;
    }

    if (isRevWake && owner === 'await_reviewer') {
      flushSpan(it.ms, 'reviewer_wake');
      owner = 'reviewer';
      sawReviewerWakeInSpan = true;
      continue;
    }

    if (
      ev === 'TESTS_APPROVED' ||
      ev === 'TESTS_CHANGES_NEEDED' ||
      ev === 'ADV_CHANGES_NEEDED' ||
      sigTokens.has('TESTS_APPROVED') ||
      sigTokens.has('TESTS_CHANGES_NEEDED') ||
      sigTokens.has('ADV_CHANGES_NEEDED')
    ) {
      flushSpan(it.ms, 'reviewer_verdict');
      owner = 'dev';
      sawReviewerWakeInSpan = false;
      continue;
    }

    if (ev === 'LOCAL_PRE_PR_READY' || sigTokens.has('LOCAL_PRE_PR_READY')) {
      flushSpan(it.ms, 'local_pre_pr_ready');
      owner = 'human_wait';
      sawReviewerWakeInSpan = false;
      continue;
    }

    if (
      ev === 'ADV_REVIEW_CLEAN' ||
      ev === 'BOT_PR_APPROVED' ||
      sigTokens.has('ADV_REVIEW_CLEAN') ||
      sigTokens.has('BOT_PR_APPROVED')
    ) {
      flushSpan(it.ms, 'reviewer_verdict');
      owner = 'await_takeover';
      sawReviewerWakeInSpan = false;
      continue;
    }

    if (ev === 'BOT_PR_ASSESSING' || sigTokens.has('BOT_PR_ASSESSING')) {
      flushSpan(it.ms, 'bot_pr_assessing');
      owner = 'reviewer';
      sawReviewerWakeInSpan = true;
      continue;
    }

    if (ev === 'BOT_PR_CONCERNS' || sigTokens.has('BOT_PR_CONCERNS')) {
      flushSpan(it.ms, 'bot_pr_concerns');
      owner = 'human_wait';
      sawReviewerWakeInSpan = false;
      continue;
    }

    if (ev === 'BOUNCE' || sigTokens.has('BOUNCE')) {
      flushSpan(it.ms, 'bounce');
      owner = 'dev';
      sawReviewerWakeInSpan = false;
    }
  }

  // Attribute open trailing span up to evalNowMs based on live batonBucket when gate < 6
  if (gate >= 1 && gate <= 5 && cursorMs > 0 && evalNowMs > cursorMs) {
    const trailingDelta = evalNowMs - cursorMs;
    if (batonBucket === 'dev') {
      devRawMs += trailingDelta;
    } else if (batonBucket === 'reviewer') {
      reviewerMs += trailingDelta;
    } else if (batonBucket === 'ci_settle') {
      if (gate === 5) {
        const room = Math.max(0, g5ActiveCapMs - g5ActiveUsedMs);
        ciSettleMs += Math.min(trailingDelta, room);
      } else {
        ciSettleMs += trailingDelta;
      }
    } else if (batonBucket === 'verify_gate_queue' || batonBucket === 'idle_handoff') {
      // Queued gate slot or idle relay wait — not added to the four working-time parts
    }
    // Note: batonBucket === 'human_wait' is intentionally excluded from active buckets
  }

  const verifyGateMs = Math.round(
    (Array.isArray(issueGateReceipts) ? issueGateReceipts : []).reduce(
      (acc, r) => acc + Math.max(0, Number(r?.durationSeconds || 0)) * 1000,
      0
    )
  );
  const netDevMs = Math.max(0, devRawMs - Math.min(devRawMs, verifyGateMs));

  const out = {
    devMs: Math.round(netDevMs),
    verifyGateMs,
    reviewerMs: Math.round(reviewerMs),
    ciSettleMs: Math.round(ciSettleMs),
  };

  if (prevSubPhaseMs && typeof prevSubPhaseMs === 'object') {
    for (const k of ['devMs', 'verifyGateMs', 'reviewerMs', 'ciSettleMs']) {
      const pv = Number(prevSubPhaseMs[k] || 0);
      if (pv > out[k]) out[k] = Math.round(pv);
    }
  }

  return out;
}

function stripSimpleMd(s) {
  return String(s || '')
    .replace(/^\s*[-*•]\s+/, '')
    .replace(/\[([^\]]+)\]\(file:\/\/[^)]+\)/g, '`$1`')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .trim();
}

function cleanTruncateSentence(s, maxLen = 260) {
  const flat = String(s || '').replace(/\s+/g, ' ').trim();
  if (flat.length <= maxLen) return flat;
  const slice = flat.slice(0, maxLen);
  const sentIdx = Math.max(slice.lastIndexOf('. '), slice.lastIndexOf('? '), slice.lastIndexOf('! '));
  if (sentIdx >= Math.floor(maxLen * 0.45)) return slice.slice(0, sentIdx + 1).trim();
  const wordIdx = slice.lastIndexOf(' ');
  return `${(wordIdx > 40 ? slice.slice(0, wordIdx) : slice).trim()}…`;
}

export function parseEscalationContent(rawText, meta = {}) {
  const fullText = String(rawText || '').trim();
  const lines = fullText.split(/\r?\n/);

  let issue = meta.issue ? Number(meta.issue) : null;
  if (!issue) {
    const issueMatch = /\[#(\d+)\]|(?:^|\s)#(\d{1,6})\b/.exec(lines[0] || fullText);
    if (issueMatch) issue = Number(issueMatch[1] || issueMatch[2]);
  }

  let headline = String(meta.headline || '').trim();
  const summaryLines = [];
  const options = [];
  const recLines = [];
  let section = '';
  let sawStructuredHeader = false;

  for (let idx = 0; idx < lines.length; idx++) {
    const rawLine = lines[idx];
    const trimmed = rawLine.trim();
    if (!trimmed) {
      if (section === 'summary' && summaryLines.length > 0) section = 'after_summary';
      continue;
    }

    if (idx === 0 && /\[NEEDS_DECISION\]|\bNEEDS_DECISION\b/i.test(trimmed)) {
      sawStructuredHeader = true;
      const h = trimmed
        .replace(/^@\S+\s+/, '')
        .replace(/\[NEEDS_DECISION\]|\bNEEDS_DECISION\b/gi, '')
        .replace(/^[\s:—–-]+/, '')
        .trim();
      if (h && !headline) headline = stripSimpleMd(h);
      continue;
    }

    const sumHdr = /^(?:#+\s*)?(?:\*\*)?Summary(?:\*\*)?\s*:\s*(.*)$/i.exec(trimmed);
    if (sumHdr) {
      sawStructuredHeader = true;
      section = 'summary';
      if (sumHdr[1].trim()) summaryLines.push(stripSimpleMd(sumHdr[1]));
      continue;
    }

    const optHdr = /^(?:#+\s*)?(?:\*\*)?Options?(?:\*\*)?\s*:\s*(.*)$/i.exec(trimmed);
    if (optHdr) {
      sawStructuredHeader = true;
      section = 'options';
      if (optHdr[1].trim()) {
        const body = stripSimpleMd(optHdr[1]);
        options.push({
          id: 'A',
          label: `A) ${body}`,
          replyText: `Option A: ${body}`,
        });
      }
      continue;
    }

    const recHdr = /^(?:#+\s*)?(?:\*\*)?Recommendation(?:\*\*)?\s*:\s*(.*)$/i.exec(trimmed);
    if (recHdr) {
      sawStructuredHeader = true;
      section = 'recommendation';
      if (recHdr[1].trim()) recLines.push(stripSimpleMd(recHdr[1]));
      continue;
    }

    if (
      /^(?:#+\s*)?(?:\*\*)?(?:Context|Details?|Background|Notes?|Full\s+Trace|Recent\s+ticket\s+events)(?:\*\*)?\s*:/i.test(
        trimmed
      )
    ) {
      section = 'context';
      continue;
    }

    if (section === 'summary') {
      summaryLines.push(stripSimpleMd(trimmed));
    } else if (section === 'options') {
      const optMatch =
        /^(?:[-*•]\s*)?(?:\*\*)?(?:Option\s+)?([A-Za-z0-9]+)[).:\-](?:\*\*)?\s+(.+)$/i.exec(
          trimmed
        );
      if (optMatch) {
        const id = optMatch[1].toUpperCase();
        const body = stripSimpleMd(optMatch[2]);
        options.push({
          id,
          label: `${id}) ${body}`,
          replyText: `Option ${id}: ${body}`,
        });
      } else if (/^[-*•]\s+/.test(trimmed)) {
        const id = String.fromCharCode(65 + options.length);
        const body = stripSimpleMd(trimmed);
        options.push({
          id,
          label: `${id}) ${body}`,
          replyText: `Option ${id}: ${body}`,
        });
      }
    } else if (section === 'recommendation') {
      recLines.push(stripSimpleMd(trimmed));
    }
  }

  // Fallback extraction when message did not use explicit Summary/Options/Recommendation headers
  if (!sawStructuredHeader || (summaryLines.length === 0 && options.length === 0)) {
    const cleanedLead = fullText
      .replace(/^@\S+\s+/, '')
      .replace(/^\[#\d+\]\s*/, '')
      .replace(/^(?:\[NEEDS_DECISION\]|NEEDS_DECISION|NEEDS_USER)\s*[:—–-]?\s*/i, '')
      .trim();

    if (options.length === 0) {
      const candidateLines = [];
      for (const line of lines) {
        if (
          /^(?:Recent\s+ticket\s+events|Full\s+stack\s+trace|Context|Details?)\s*:/i.test(
            line.trim()
          )
        ) {
          break;
        }
        const m =
          /^\s*(?:[-*•]\s*)?(?:\*\*)?(?:Option\s+)?([A-Da-d1-4])[).](?:\*\*)?\s+(.+)$/.exec(line);
        if (m) {
          const id = m[1].toUpperCase();
          const body = stripSimpleMd(m[2]);
          candidateLines.push({ id, label: `${id}) ${body}`, replyText: `Option ${id}: ${body}` });
        }
      }
      if (candidateLines.length >= 2) {
        for (const c of candidateLines) options.push(c);
      }
    }

    if (
      options.length === 0 &&
      /\(\s*[aA1]\s*\)/.test(cleanedLead) &&
      /\(\s*[bB2]\s*\)/.test(cleanedLead)
    ) {
      const inlineRe =
        /\(\s*([a-zA-Z0-9])\s*\)\s*([^;]+?)(?=(?:,\s*(?:or\s+)?|\s+or\s+)\(\s*[a-zA-Z0-9]\s*\)|[.?!](?:\s|$)|$)/g;
      const seenIds = new Set();
      for (const m of cleanedLead.matchAll(inlineRe)) {
        const prefixBefore = cleanedLead.slice(Math.max(0, m.index - 24), m.index);
        if (/\b(?:recommend|suggest|prefer|pick|choose)\s*$/i.test(prefixBefore)) continue;
        const id = m[1].toUpperCase();
        if (seenIds.has(id)) continue;
        seenIds.add(id);
        const body = stripSimpleMd(m[2]).replace(/,\s*$/, '');
        options.push({ id, label: `${id}) ${body}`, replyText: `Option ${id}: ${body}` });
      }
    }

    if (recLines.length === 0) {
      for (const sent of cleanedLead.split(/\n+|(?<=[.?!])\s+/)) {
        if (/^(?:I\s+|We\s+|My\s+)?(?:recommend(?:ation)?|suggest(?:ion)?)\b/i.test(sent.trim())) {
          recLines.push(stripSimpleMd(sent.trim()));
          break;
        }
      }
    }

    if (summaryLines.length === 0) {
      const firstPara = cleanedLead.split(/\n\s*\n/)[0] || cleanedLead;
      const beforeInlineOpts = firstPara
        .replace(/\b(?:Fixes|Options?)\s+need\s+a\s+decision\s*:[\s\S]*$/i, '')
        .replace(/\(\s*[aA1]\s*\)[\s\S]*$/, '')
        .trim();
      const questionLine = lines
        .map((l) => l.trim())
        .find((l) => l.endsWith('?') && l.length <= 220);
      const baseSummary = beforeInlineOpts || questionLine || firstPara;
      summaryLines.push(cleanTruncateSentence(baseSummary, 260));
    }
  }

  if (options.length === 0 && Array.isArray(meta.defaultOptions) && meta.defaultOptions.length > 0) {
    for (const opt of meta.defaultOptions) options.push(opt);
  }
  if (recLines.length === 0 && meta.defaultRecommendation) {
    recLines.push(String(meta.defaultRecommendation).trim());
  }

  const summary = cleanTruncateSentence(summaryLines.join(' ').trim() || fullText, 300);
  const recommendation = recLines.join(' ').trim();
  let recommendedOptionId = '';
  if (recommendation && options.length > 0) {
    const recMatch =
      /\bOption\s+([A-Z0-9])\b|\(\s*([a-zA-Z0-9])\s*\)|^([A-Z0-9])[).:\s]/i.exec(recommendation);
    const cand = (recMatch?.[1] || recMatch?.[2] || recMatch?.[3] || '').toUpperCase();
    if (cand && options.some((o) => o.id === cand)) {
      recommendedOptionId = cand;
    }
  }

  return {
    issue,
    headline,
    summary,
    options,
    recommendation,
    recommendedOptionId,
    fullText,
    text: summary,
  };
}

export function isBoardMessageOperatorEscalation(m, idx, boardMsgs = []) {
  if (!m || m.kind === 'brief') return false;
  const txt = String(m.text || '').trim();
  if (!txt) return false;

  const isConditionalInstruction =
    /\b(?:if|unless|when|in\s+that\s+case)\b[^\n]{0,80}\bpost\s+(?:LOOP_CAP_REACHED|REVIEW_CONFLICT)\b/i.test(
      txt
    );
  const hasExplicitDecisionTag = /\[NEEDS_DECISION\]|\bNEEDS_DECISION\b|\bNEEDS_USER\b/i.test(txt);
  if (m.agent === 'coordinator') {
    return hasExplicitDecisionTag || /^@(?:user|operator)\b/i.test(txt);
  }

  if (isConditionalInstruction && !hasExplicitDecisionTag) return false;

  const hasWorkflowBlocker = /\bOAuth\b.*\bworkflow\b|\bworkflow`?\s+scope\b/i.test(txt);
  if (!hasExplicitDecisionTag && !hasWorkflowBlocker) return false;

  const issueMatch = /\[#(\d+)\]/.exec(txt);
  const msgIssueTag = issueMatch ? `[#${issueMatch[1]}]` : '';
  for (let j = idx + 1; j < boardMsgs.length; j++) {
    const newer = boardMsgs[j];
    if (!newer || newer.kind === 'brief' || newer.agent !== 'coordinator') continue;
    const newerTxt = String(newer.text || '');
    if (/\[NEEDS_DECISION\]|\bNEEDS_DECISION\b|\bNEEDS_USER\b/i.test(newerTxt)) continue;
    if (
      (m.agent && newerTxt.includes(`@${m.agent}`)) ||
      (msgIssueTag && newerTxt.includes(msgIssueTag))
    ) {
      return false;
    }
  }
  return true;
}

export function inferTicketFromSignals({
  issue,
  events = [],
  issueTransitions = [],
  issueWorkers = [],
  workerNames = null,
  pr = null,
  prsUpdatedAt = 0,
  mergedPrs = null,
  linkedPrNum = null,
  ghIssue = null,
  isPrBackedTicket = false,
  workstream = null,
  mergedPrTitle = '',
  cachedIssueTitle = '',
  tombstone = null,
  skipEventPrScan = false,
  webBaseUrl = 'https://github.com/local/repository',
  settleWindowSeconds = 300,
  epicLabel = '',
  paused = false,
  worktree = null,
  prMgrDaemon = null,
  nowMs = 0,
  issueGateReceipts = [],
  gateQueueEntry = null,
  prevLedgerRecord = null,
}) {
  const evalNowMs = typeof nowMs === 'number' && nowMs > 0 ? nowMs : Date.now();
  const effectiveWorkerNames =
    workerNames instanceof Set ? workerNames : new Set(issueWorkers.map((w) => w.name));

  let effectiveLinkedPrNum = pr?.number || linkedPrNum || null;
  let lockedLinkedPrFromTransition = false;
  let bestTransitionPrMs = 0;
  let bestTransitionPrSeq = -1;
  for (const tr of issueTransitions) {
    const ev = String(tr.event || '').toUpperCase();
    if (ev === 'LOCAL_PRE_PR_READY') continue;
    if (ev === 'REOPENED' && !pr) {
      effectiveLinkedPrNum = null;
      lockedLinkedPrFromTransition = false;
      bestTransitionPrMs = parseBoardTimeMs(tr.ts);
      bestTransitionPrSeq = Number(tr.seq || 0);
      continue;
    }
    if (Number(tr.pr) > 0 && !pr) {
      const tMs = parseBoardTimeMs(tr.ts);
      const tSeq = Number(tr.seq || 0);
      if (
        !lockedLinkedPrFromTransition ||
        effectiveLinkedPrNum === null ||
        (tSeq > 0 && tSeq >= bestTransitionPrSeq) ||
        tMs >= bestTransitionPrMs
      ) {
        effectiveLinkedPrNum = Number(tr.pr);
        lockedLinkedPrFromTransition = true;
        if (tMs > 0) bestTransitionPrMs = tMs;
        if (tSeq > 0) bestTransitionPrSeq = tSeq;
      }
    }
  }
  if (!effectiveLinkedPrNum && !lockedLinkedPrFromTransition && !skipEventPrScan) {
    let bestPrMs = bestTransitionPrMs;
    for (const e of events) {
      const rawTxt = e.rawText || e.text || '';
      if (/\bLOCAL_PRE_PR_READY\b/i.test(rawTxt)) continue;
      const extracted = extractTicketPrNumber(rawTxt, {
        issue,
        agent: e.agent || '',
        workerNames: effectiveWorkerNames,
      });
      if (extracted) {
        const eMs = parseBoardTimeMs(e.rawTime || e.time || '');
        if (effectiveLinkedPrNum === null || eMs >= bestPrMs || bestPrMs === 0) {
          effectiveLinkedPrNum = extracted;
          if (eMs > 0) bestPrMs = eMs;
        }
      }
    }
  }

  const initialNonBriefEvents = events
    .filter((e) => e.kind !== 'brief')
    .map((e) => ({
      ...e,
      scopedText: extractScopedTicketText(e.rawText || e.text || '', {
        issue,
        linkedPrNum: effectiveLinkedPrNum,
        agent: e.agent || '',
        workerNames: effectiveWorkerNames,
        preTags: e.tagIssues || null,
        prePrs: e.prRefs || null,
      }),
    }));

  let priorTrMergeSeq = -1;
  let priorBoardMergeSeq = -1;
  let priorMergeMs = 0;
  let hadPriorExplicitMerge = false;
  let mergedPrFromTr = null;

  if (!pr && tombstone && tombstone.terminal === true) {
    hadPriorExplicitMerge = true;
    if (Number(tombstone.seq) > 0) {
      priorTrMergeSeq = Math.max(priorTrMergeSeq, Number(tombstone.seq));
    }
    if (tombstone.merged_at) {
      priorMergeMs = Math.max(priorMergeMs, parseBoardTimeMs(tombstone.merged_at));
    }
    if (Number(tombstone.merged_pr) > 0) {
      mergedPrFromTr = Number(tombstone.merged_pr);
      if (!effectiveLinkedPrNum) effectiveLinkedPrNum = mergedPrFromTr;
    }
  }

  if (!pr && effectiveLinkedPrNum && mergedPrs && mergedPrs[effectiveLinkedPrNum]) {
    hadPriorExplicitMerge = true;
    priorMergeMs = Math.max(
      priorMergeMs,
      parseBoardTimeMs(mergedPrs[effectiveLinkedPrNum].mergedAt)
    );
  }

  for (const tr of issueTransitions) {
    if (String(tr.event || '').toUpperCase() === 'MERGED') {
      hadPriorExplicitMerge = true;
      priorTrMergeSeq = Math.max(priorTrMergeSeq, Number(tr.seq || 0));
      priorMergeMs = Math.max(priorMergeMs, parseBoardTimeMs(tr.ts));
      if (Number(tr.pr) > 0) {
        mergedPrFromTr = Number(tr.pr);
        if (!pr) effectiveLinkedPrNum = Number(tr.pr);
      }
    }
  }
  for (const e of initialNonBriefEvents) {
    if (e.agent === 'coordinator' || String(e.agent || '').startsWith('pr-mgr')) {
      if (matchesTicketMergeText(e.scopedText, { issue, linkedPrNum: effectiveLinkedPrNum })) {
        hadPriorExplicitMerge = true;
        priorBoardMergeSeq = Math.max(priorBoardMergeSeq, Number(e.seq || 0));
        priorMergeMs = Math.max(priorMergeMs, parseBoardTimeMs(e.rawTime || e.time || ''));
      }
    }
  }

  // Guarantee 1: Once a ticket has a typed MERGED transition or merged_prs match, seal it
  // permanently as terminal (`gate === 6`). It MUST NEVER return to Gates 1-5 unless there
  // is a newer explicit typed `REOPENED` transition in `transitions.jsonl` or an actual
  // currently-open PR in `prsList` closing that issue (`Boolean(pr)`).
  let reopenedAfterMerge = false;
  if (!isPrBackedTicket && !workstream && !pr && ghIssue?.state !== 'CLOSED' && hadPriorExplicitMerge) {
    reopenedAfterMerge = issueTransitions.some((tr) => {
      if (String(tr.event || '').toUpperCase() !== 'REOPENED') return false;
      const tSeq = Number(tr.seq || 0);
      const tMs = parseBoardTimeMs(tr.ts);
      if (priorTrMergeSeq >= 0 && tSeq > 0) {
        return tSeq > priorTrMergeSeq;
      }
      return priorMergeMs > 0 ? tMs > priorMergeMs : true;
    });
  }

  if (reopenedAfterMerge) {
    effectiveLinkedPrNum = null;
  }

  const phaseTransitions = reopenedAfterMerge
    ? issueTransitions.filter((tr) => {
        const tSeq = Number(tr.seq || 0);
        const tMs = parseBoardTimeMs(tr.ts);
        if (priorTrMergeSeq >= 0 && tSeq > priorTrMergeSeq) {
          return priorMergeMs <= 0 || tMs === 0 || tMs >= priorMergeMs;
        }
        return priorMergeMs > 0 && tMs > priorMergeMs;
      })
    : issueTransitions;

  const nonBriefEvents = reopenedAfterMerge
    ? initialNonBriefEvents
        .filter((e) => {
          const eSeq = Number(e.seq || 0);
          const eMs = parseBoardTimeMs(e.rawTime || e.time || '');
          if (priorBoardMergeSeq >= 0 && eSeq > priorBoardMergeSeq) {
            return priorMergeMs <= 0 || eMs === 0 || eMs >= priorMergeMs;
          }
          return priorMergeMs > 0 && eMs > priorMergeMs;
        })
        .map((e) => ({
          ...e,
          scopedText: extractScopedTicketText(e.rawText || e.text || '', {
            issue,
            linkedPrNum: effectiveLinkedPrNum,
            agent: e.agent || '',
            workerNames: effectiveWorkerNames,
          }),
        }))
    : initialNonBriefEvents;

  const scopedNonBriefText = nonBriefEvents.map((e) => e.scopedText).join('\n');

  const testRevs = reopenedAfterMerge
    ? issueWorkers.filter((w) => w.kind === 'test-rev' && !w.killed)
    : issueWorkers.filter((w) => w.kind === 'test-rev');
  const advRevs = reopenedAfterMerge
    ? issueWorkers.filter((w) => w.kind === 'adv-rev' && !w.killed)
    : issueWorkers.filter((w) => w.kind === 'adv-rev');
  const devs = issueWorkers.filter((w) => w.kind === 'dev');

  // Extract numbered AC1..ACk count
  const acNums = new Set();
  for (const m of scopedNonBriefText.matchAll(AC_TOKEN_RE)) {
    const n = Number(m[1]);
    if (n > 0) acNums.add(n);
  }
  const acCount = acNums.size;

  // Extract 5-bucket ORIGIN tags from PR + typed transitions + scoped board events
  const originSet = new Set(
    Array.isArray(pr?.adv_bounce_origins)
      ? pr.adv_bounce_origins
          .map((o) => String(o).toUpperCase())
          .filter((o) => ORIGIN_BUCKETS.includes(o))
      : []
  );
  for (const tr of phaseTransitions) {
    const ev = String(tr.event || '').toUpperCase();
    // Gate 2 test-review causes have their own Gate 2 churn summary; only Gate 4/5 PR
    // change-request causes belong on `bounceOrigins`.
    if (!['ADV_CHANGES_NEEDED', 'BOUNCE', 'REREVIEW_NEEDED'].includes(ev)) continue;
    const orig = String(tr.origin || '').toUpperCase();
    if (ORIGIN_BUCKETS.includes(orig)) originSet.add(orig);
  }
  for (const e of nonBriefEvents) {
    const ev = String(e.event || '').toUpperCase();
    const txt = String(e.scopedText || '');
    if (ev === 'TESTS_CHANGES_NEEDED' || /\bTESTS_CHANGES_NEEDED\b/i.test(txt)) continue;
    for (const m of txt.matchAll(ORIGIN_TAG_RE)) {
      const bucket = String(m[1] || '').toUpperCase();
      if (ORIGIN_BUCKETS.includes(bucket)) originSet.add(bucket);
    }
  }
  const bounceOrigins = [...originSet];

  const trEventsSet = new Set(phaseTransitions.map((t) => String(t.event || '').toUpperCase()));
  const boardSignalUnion = new Set();
  for (const e of nonBriefEvents) {
    for (const tok of matchBoardSignalTokens(e.scopedText, e.agent)) {
      boardSignalUnion.add(tok);
    }
  }
  const fastTrack =
    trEventsSet.has('FAST_TRACK_APPROVED') || boardSignalUnion.has('FAST_TRACK_APPROVED');
  const hasPlanApproved =
    trEventsSet.has('PLAN_APPROVED') || fastTrack || boardSignalUnion.has('PLAN_APPROVED');
  const hasRedReady =
    trEventsSet.has('RED_TESTS_READY') ||
    boardSignalUnion.has('RED_TESTS_READY') ||
    boardSignalUnion.has('RED_TESTS_UPDATED');
  const hasTestsApproved =
    fastTrack || trEventsSet.has('TESTS_APPROVED') || boardSignalUnion.has('TESTS_APPROVED');
  const hasDraftPrSignal =
    Boolean(pr) ||
    trEventsSet.has('DRAFT_PR_OPEN') ||
    boardSignalUnion.has('DRAFT_PR_OPEN') ||
    boardSignalUnion.has('DRAFT_PR_READY');

  let lastTakeoverSeq = -1;
  let lastTakeoverMs = 0;
  let lastPlanApprovedMs = 0;
  let lastFastTrackMs = 0;
  let firstRedReadyMs = 0;
  let lastTestsApprovedMs = 0;
  let firstDraftPrMs = 0;
  let lastDraftPrSeq = -1;
  let firstLocalPrePrMs = 0;
  let lastLocalPrePrSeq = -1;
  let lastTypedLocalPrePrSeq = -1;
  let lastBoardLocalPrePrSeq = -1;
  let preStageParentPr = 0;
  let lastBatonSignalMs = 0;
  let lastBounceSeq = -1;
  let lastBounceMs = 0;
  let lastBounceFixedSeq = -1;
  let lastBounceReason = '';
  let inActiveBounce = false;
  let bounceCycles = 0;
  let testChangesRounds = 0;
  let lastLoopTripSeq = -1;
  let lastLoopTripReason = '';
  let lastLoopResolvedSeq = -1;

  const phaseEventsAll = reopenedAfterMerge
    ? events.filter((e) => {
        const eSeq = Number(e.seq || 0);
        const eMs = parseBoardTimeMs(e.rawTime || e.time || '');
        if (priorBoardMergeSeq >= 0 && eSeq > priorBoardMergeSeq) {
          return priorMergeMs <= 0 || eMs === 0 || eMs >= priorMergeMs;
        }
        return priorMergeMs > 0 && eMs > priorMergeMs;
      })
    : events;

  let firstSignalMs = 0;
  for (const e of phaseEventsAll) {
    const eMs = typeof e.timeMs === 'number' ? e.timeMs : parseBoardTimeMs(e.rawTime || e.time || '');
    if (eMs > 0 && (firstSignalMs === 0 || eMs < firstSignalMs)) {
      firstSignalMs = eMs;
    }
    if (eMs > lastBatonSignalMs) lastBatonSignalMs = eMs;
  }
  for (const tr of phaseTransitions) {
    const tMs = parseBoardTimeMs(tr.ts);
    if (tMs > 0 && (firstSignalMs === 0 || tMs < firstSignalMs)) {
      firstSignalMs = tMs;
    }
    if (tMs > lastBatonSignalMs) lastBatonSignalMs = tMs;
  }

  const combinedTimeline = [
    ...nonBriefEvents.map((e) => ({
      orderMs: typeof e.timeMs === 'number' ? e.timeMs : parseBoardTimeMs(e.rawTime || e.time || ''),
      seq: e.seq,
      agent: e.agent || '',
      text: e.text || e.scopedText || '',
      scopedText: e.scopedText || '',
      typedEvent: '',
      transitionPr: 0,
    })),
    ...phaseTransitions.map((tr, idx) => ({
      orderMs: parseBoardTimeMs(tr.ts),
      seq: 1_000_000 + Number(tr.seq || idx),
      agent: tr.agent || '',
      text: tr.reason || `${tr.event}${tr.pr ? ` PR #${tr.pr}` : ''}`,
      scopedText: '',
      typedEvent: String(tr.event || '').toUpperCase(),
      transitionPr: Number(tr.pr || 0),
    })),
  ].sort((a, b) =>
    a.orderMs && b.orderMs && a.orderMs !== b.orderMs ? a.orderMs - b.orderMs : a.seq - b.seq
  );

  for (const item of combinedTimeline) {
    const rt = item.scopedText || '';
    const ev = item.typedEvent;
    const iMs = item.orderMs || 0;
    const sigTokens = ev ? EMPTY_SIGNAL_TOKENS : matchBoardSignalTokens(rt, item.agent);
    const hasUnder = rt.includes('_');
    const hasLoopStr =
      hasUnder &&
      (rt.includes('LOOP_CAP') ||
        rt.includes('REVIEW_CONFLICT') ||
        rt.includes('loop_cap') ||
        rt.includes('review_conflict'));

    if (ev === 'PLAN_APPROVED' || sigTokens.has('PLAN_APPROVED')) {
      if (iMs > lastPlanApprovedMs) lastPlanApprovedMs = iMs;
    }
    if (ev === 'FAST_TRACK_APPROVED' || sigTokens.has('FAST_TRACK_APPROVED')) {
      if (iMs > lastFastTrackMs) lastFastTrackMs = iMs;
    }
    if (
      ev === 'RED_TESTS_READY' ||
      sigTokens.has('RED_TESTS_READY') ||
      sigTokens.has('RED_TESTS_UPDATED')
    ) {
      if (iMs > 0 && (firstRedReadyMs === 0 || iMs < firstRedReadyMs)) {
        firstRedReadyMs = iMs;
      }
    }
    if (ev === 'TESTS_APPROVED' || sigTokens.has('TESTS_APPROVED')) {
      if (iMs > lastTestsApprovedMs) lastTestsApprovedMs = iMs;
    }
    if (
      ev === 'DRAFT_PR_OPEN' ||
      sigTokens.has('DRAFT_PR_OPEN') ||
      sigTokens.has('DRAFT_PR_READY')
    ) {
      lastDraftPrSeq = item.seq;
      if (iMs > 0 && (firstDraftPrMs === 0 || iMs < firstDraftPrMs)) {
        firstDraftPrMs = iMs;
      }
    }
    if (ev === 'LOCAL_PRE_PR_READY' || sigTokens.has('LOCAL_PRE_PR_READY')) {
      lastLocalPrePrSeq = item.seq;
      if (ev === 'LOCAL_PRE_PR_READY') {
        lastTypedLocalPrePrSeq = item.seq;
      } else {
        lastBoardLocalPrePrSeq = item.seq;
      }
      if (iMs > 0 && (firstLocalPrePrMs === 0 || iMs < firstLocalPrePrMs)) {
        firstLocalPrePrMs = iMs;
      }
      if (item.transitionPr > 0) {
        preStageParentPr = item.transitionPr;
      } else {
        const parentMatch = `${item.text || ''} ${rt}`.match(/\bPR\s*#(\d+)/i);
        if (parentMatch) preStageParentPr = Number(parentMatch[1]) || preStageParentPr;
      }
    }
    if (ev === 'TESTS_CHANGES_NEEDED' || sigTokens.has('TESTS_CHANGES_NEEDED')) {
      testChangesRounds += 1;
    }
    if (
      ev === 'TAKEOVER' ||
      ev === 'BOT_PR_APPROVED' ||
      sigTokens.has('TAKEOVER') ||
      sigTokens.has('BOT_PR_APPROVED')
    ) {
      lastTakeoverSeq = item.seq;
      if (iMs > lastTakeoverMs) lastTakeoverMs = iMs;
      inActiveBounce = false;
    }
    if (ev === 'BOUNCE' || sigTokens.has('BOUNCE')) {
      lastBounceSeq = item.seq;
      lastBounceMs = Math.max(lastBounceMs, item.orderMs);
      lastBounceReason = item.text || rt;
      if (!inActiveBounce) {
        bounceCycles += 1;
        inActiveBounce = true;
      }
    }
    if (ev === 'REREVIEW_NEEDED' || sigTokens.has('REREVIEW_NEEDED')) {
      lastBounceSeq = item.seq;
      lastBounceMs = Math.max(lastBounceMs, item.orderMs);
      if (!lastBounceReason) lastBounceReason = item.text || rt;
    }
    if (
      ev === 'BOUNCE_FIXED' ||
      ev === 'ADV_REVIEW_CLEAN' ||
      sigTokens.has('BOUNCE_FIXED') ||
      sigTokens.has('ADV_REVIEW_CLEAN')
    ) {
      lastBounceFixedSeq = item.seq;
      inActiveBounce = false;
    }
    const isConditionalInstruction =
      hasLoopStr &&
      /\b(?:if|unless|when|in\s+that\s+case)\b[^\n]{0,80}\bpost\s+(?:LOOP_CAP_REACHED|REVIEW_CONFLICT)\b/i.test(
        rt
      );
    if (
      ev === 'LOOP_CAP_REACHED' ||
      ev === 'REVIEW_CONFLICT' ||
      (hasLoopStr &&
        !isConditionalInstruction &&
        item.agent !== 'coordinator' &&
        /\b(?:LOOP_CAP_REACHED|REVIEW_CONFLICT)\b/i.test(extractBoardSignalHeadline(rt))) ||
      (hasLoopStr &&
        !isConditionalInstruction &&
        item.agent === 'coordinator' &&
        /\bLOOP_CAP_REACHED\b/i.test(extractBoardSignalHeadline(rt)))
    ) {
      lastLoopTripSeq = item.seq;
      lastLoopTripReason = item.text || rt;
    }
    if (
      ev === 'LOOP_RESOLVED' ||
      ev === 'TESTS_APPROVED' ||
      ev === 'ADV_REVIEW_CLEAN' ||
      ev === 'TAKEOVER' ||
      sigTokens.has('LOOP_RESOLVED') ||
      sigTokens.has('TESTS_APPROVED') ||
      sigTokens.has('ADV_REVIEW_CLEAN') ||
      sigTokens.has('TAKEOVER')
    ) {
      lastLoopResolvedSeq = item.seq;
    }
  }

  const wasBouncedOnBoard = lastBounceSeq > -1 || lastBounceFixedSeq > -1;

  const changesReqList = Array.isArray(pr?.changes_requested_by) ? pr.changes_requested_by : [];
  const unfixedHumanRevs = changesReqList.filter((d) => !d.fix_pushed_since);
  const humanThreads = Array.isArray(pr?.unresolved_human_threads) ? pr.unresolved_human_threads : [];
  const botThreads = Array.isArray(pr?.unresolved_bot_threads) ? pr.unresolved_bot_threads : [];
  const botBodyReviews = Array.isArray(pr?.bot_body_inline_reviews_on_head)
    ? pr.bot_body_inline_reviews_on_head
    : [];
  const reviewersNeedingRerequest = Array.isArray(pr?.reviewers_needing_rerequest)
    ? pr.reviewers_needing_rerequest
    : [];
  const waitingRerequestedReviewers = Array.isArray(pr?.waiting_rerequested_reviewers)
    ? pr.waiting_rerequested_reviewers
    : [];
  const needsAdvRereview = Boolean(pr?.needs_adv_rereview);
  const humanEscape = Boolean(pr?.human_escape);
  const humanEscapeReviewers = Array.isArray(pr?.human_escape_reviewers)
    ? pr.human_escape_reviewers
    : [];
  const headShort = (pr?.head_oid || '').slice(0, 7);
  const lastAdvShort = pr?.last_adv_review_oid || '';

  const mergedPrObj = effectiveLinkedPrNum
    ? mergedPrs?.[effectiveLinkedPrNum] || mergedPrs?.[String(effectiveLinkedPrNum)] || null
    : null;
  const hasBotTransition = phaseTransitions.some((tr) =>
    ['BOT_PR_ASSESSING', 'BOT_PR_APPROVED', 'BOT_PR_CONCERNS'].includes(
      String(tr.event || '').toUpperCase()
    )
  );
  const isBotPr = Boolean(
    pr?.is_bot_pr ||
      pr?.isBotPr ||
      mergedPrObj?.isBotPr ||
      mergedPrObj?.is_bot_pr ||
      hasBotTransition
  );
  const botAuthor = String(pr?.author || mergedPrObj?.author || '');

  let botAssessmentStatus = isBotPr
    ? ['approved', 'concerns', 'assessing', 'needs_assessment'].includes(
        String(pr?.bot_assessment_status || '')
      )
      ? String(pr.bot_assessment_status)
      : 'needs_assessment'
    : 'not_applicable';
  let latestBotTr = null;
  if (isBotPr) {
    for (const tr of phaseTransitions) {
      const ev = String(tr.event || '').toUpperCase();
      if (!['BOT_PR_ASSESSING', 'BOT_PR_APPROVED', 'BOT_PR_CONCERNS'].includes(ev)) continue;
      if (tr.head_oid && pr?.head_oid) {
        const trSha = String(tr.head_oid).toLowerCase();
        const prSha = String(pr.head_oid).toLowerCase();
        if (!prSha.startsWith(trSha) && !trSha.startsWith(prSha)) continue;
      }
      latestBotTr = tr;
    }
    if (latestBotTr) {
      const bEv = String(latestBotTr.event || '').toUpperCase();
      if (bEv === 'BOT_PR_APPROVED') {
        botAssessmentStatus = 'approved';
      } else if (bEv === 'BOT_PR_CONCERNS') {
        botAssessmentStatus = 'concerns';
      } else if (bEv === 'BOT_PR_ASSESSING' && botAssessmentStatus === 'needs_assessment') {
        botAssessmentStatus = 'assessing';
      }
    }
    if ((pr?.approved_by?.length || 0) > 0 && botAssessmentStatus !== 'concerns') {
      botAssessmentStatus = 'approved';
    }
  }
  const botAssessmentSummary = isBotPr
    ? String(pr?.bot_assessment_summary || latestBotTr?.reason || '')
    : '';
  const botConcerns = isBotPr
    ? Array.isArray(pr?.bot_concerns) && pr.bot_concerns.length > 0
      ? pr.bot_concerns.map((c) => String(c))
      : botAssessmentStatus === 'concerns' && botAssessmentSummary
      ? [botAssessmentSummary]
      : []
    : [];

  const prLatestSignalMs = pr?.latest_signal_utc ? Date.parse(pr.latest_signal_utc) : 0;
  const githubClearedSubsequentBounce =
    Boolean(pr && !pr.is_draft) &&
    lastBounceMs > 0 &&
    prsUpdatedAt >= lastBounceMs &&
    prLatestSignalMs > lastBounceMs &&
    unfixedHumanRevs.length === 0 &&
    humanThreads.length === 0 &&
    botThreads.length === 0 &&
    botBodyReviews.length === 0 &&
    !needsAdvRereview &&
    pr.merge_state_status !== 'DIRTY';
  const hasUnfixedBoardBounce =
    lastBounceSeq > Math.max(lastTakeoverSeq, lastBounceFixedSeq) && !githubClearedSubsequentBounce;

  const devWorking = devs.some((w) => !w.killed && w.state === 'working');
  const advWorking = advRevs.some((w) => !w.killed && w.state === 'working');

  let reviewLoop = null;
  if (pr && !pr.is_draft) {
    if (unfixedHumanRevs.length > 0 || humanThreads.length > 0) {
      const who = [
        ...new Set([
          ...unfixedHumanRevs.map((d) => `@${d.login}`),
          ...humanThreads.map((t) => `@${t.author}`),
        ]),
      ].join(', ');
      const firstSnippet =
        unfixedHumanRevs.find((d) => d.snippet)?.snippet ||
        (humanThreads[0] ? `${humanThreads[0].path}:${humanThreads[0].line} — ${humanThreads[0].snippet}` : '');
      reviewLoop = {
        kind: 'HUMAN_CHANGES_REQUESTED',
        severity: 'red',
        needsBounceLoop: true,
        headline: `↩ Changes Requested by ${who || 'Reviewer'}`,
        detail:
          firstSnippet ||
          'Must go back through dev fix → cross-family adversarial re-review → reviewer re-request.',
        cta: devWorking ? '' : 'bounce_to_dev',
      };
    } else if (botThreads.length > 0 || botBodyReviews.length > 0 || hasUnfixedBoardBounce) {
      const count = botThreads.length + botBodyReviews.length;
      const firstBot = botThreads[0]
        ? `${botThreads[0].path}:${botThreads[0].line} — ${botThreads[0].snippet}`
        : botBodyReviews[0]?.snippet || lastBounceReason;
      reviewLoop = {
        kind: 'BOT_CHANGES_REQUESTED',
        severity: 'red',
        needsBounceLoop: true,
        headline:
          count > 0
            ? `↩ PR Review Requested Changes (${count} bot finding${count === 1 ? '' : 's'})`
            : '↩ Bounced from PR Review — Needs Dev Fix',
        detail:
          firstBot ||
          'Bounced during Ready PR review; requires dev fix + fresh adversarial re-review.',
        cta: devWorking ? '' : 'bounce_to_dev',
      };
    } else if (needsAdvRereview) {
      const shaDelta = lastAdvShort ? `${lastAdvShort} → ${headShort}` : `head ${headShort}`;
      reviewLoop = {
        kind: 'NEEDS_ADV_REREVIEW',
        severity: advWorking ? 'violet' : 'amber',
        needsBounceLoop: true,
        headline: advWorking
          ? `↻ Adversarial Re-Review Running (${shaDelta})`
          : `⚠ Fix Pushed (${shaDelta}) — Needs Re-Review`,
        detail: advWorking
          ? `Cross-family reviewer auditing post-bounce commit ${headShort} before returning to Gate 5.`
          : `${wasBouncedOnBoard ? 'Post-bounce fix' : 'New commit'} ${headShort} has not been re-reviewed yet; must pass adv-rev before Gate 5.`,
        cta: advWorking ? '' : 'rerun_adversarial',
      };
    } else if (isBotPr && botAssessmentStatus === 'concerns') {
      reviewLoop = {
        kind: 'BOT_PR_CONCERNS',
        severity: 'red',
        needsBounceLoop: true,
        headline: `⚠ Bot PR Concerns Raised (${botAuthor || 'bot'})`,
        detail:
          botConcerns[0] ||
          botAssessmentSummary ||
          'Coordinator assessment found concerns requiring operator review before merge.',
        cta: 'approve_merge_bot_pr',
      };
    } else if (isBotPr && botAssessmentStatus === 'assessing') {
      reviewLoop = {
        kind: 'BOT_PR_ASSESSING',
        severity: 'violet',
        needsBounceLoop: true,
        headline: `🤖 Assessing Bot PR (${botAuthor || 'bot'}${headShort ? ` · ${headShort}` : ''})`,
        detail:
          botAssessmentSummary ||
          'Coordinator is analyzing dependency diff, semver impact, lockfile integrity, and CI gates.',
        cta: '',
      };
    } else if (isBotPr && botAssessmentStatus === 'needs_assessment') {
      reviewLoop = {
        kind: 'BOT_PR_NEEDS_ASSESSMENT',
        severity: 'amber',
        needsBounceLoop: true,
        headline: `🤖 Bot PR Awaiting Assessment (${botAuthor || 'bot'})`,
        detail:
          'Queued for Coordinator bot-PR assessment (diff safety, semver bump, and gate check) before approval & merge.',
        cta: 'assess_bot_pr',
      };
    } else if (reviewersNeedingRerequest.length > 0) {
      const who = reviewersNeedingRerequest.map((u) => `@${u}`).join(', ');
      reviewLoop = {
        kind: 'NEEDS_REREQUEST',
        severity: 'amber',
        needsBounceLoop: false,
        headline: `↻ Re-Reviewed ✓ — Re-Request ${who}`,
        detail: `Adversarial LGTM verified on ${headShort}; pr-mgr needs to re-request human review.`,
        cta: '',
      };
    } else if (waitingRerequestedReviewers.length > 0) {
      const who = waitingRerequestedReviewers.map((u) => `@${u}`).join(', ');
      reviewLoop = {
        kind: 'WAITING_REREVIEW',
        severity: 'violet',
        needsBounceLoop: false,
        headline: `↻ Awaiting Re-Review from ${who}`,
        detail: `Bounce fix + adversarial re-review complete on ${headShort}; waiting on reviewer.`,
        cta: '',
      };
    }
  } else if (pr && pr.is_draft && pr.last_adv_review_verdict === 'CHANGES_NEEDED') {
    reviewLoop = {
      kind: 'DRAFT_CHANGES_NEEDED',
      severity: 'amber',
      needsBounceLoop: true,
      headline: `↩ Adv Review Requested Changes (${lastAdvShort || headShort})`,
      detail: devWorking
        ? 'Developer is addressing blocking adversarial findings.'
        : 'Blocking findings posted on Draft PR; needs dev fix + re-review.',
      cta: '',
    };
  }

  const needsBounceBackToGate4 = Boolean(reviewLoop?.needsBounceLoop) || hasUnfixedBoardBounce;
  const hasTakeover =
    (trEventsSet.has('TAKEOVER') || boardSignalUnion.has('TAKEOVER')) && !needsBounceBackToGate4;

  const latestBoardMergeMs = reopenedAfterMerge ? 0 : priorMergeMs;
  const hasExplicitBoardMerge = reopenedAfterMerge ? false : hadPriorExplicitMerge;
  const boardMergeApplies =
    !reopenedAfterMerge &&
    hasExplicitBoardMerge &&
    (!pr || (latestBoardMergeMs > 0 && prsUpdatedAt < latestBoardMergeMs));
  const closedIssueApplies =
    !pr && ghIssue?.state === 'CLOSED' && (issueWorkers.length > 0 || hasDraftPrSignal);
  const hasMergedSignal = boardMergeApplies || closedIssueApplies;

  const wtProgress = classifyWorktreeProgress(worktree?.changedFiles || []);
  const hasActiveDevWorker = devs.some((w) => !w.killed);
  const hasTypedLocalPrePr = lastTypedLocalPrePrSeq > Math.max(lastDraftPrSeq, lastTakeoverSeq);
  const hasBoardLocalPrePr =
    (hasTestsApproved || fastTrack) &&
    lastBoardLocalPrePrSeq > Math.max(lastDraftPrSeq, lastTakeoverSeq);
  const isLocalPrePrReady = !pr && (hasTypedLocalPrePr || hasBoardLocalPrePr);

  let gate = 1;
  if (hasMergedSignal) {
    gate = 6;
  } else if (pr && !pr.is_draft && !needsBounceBackToGate4) {
    gate = 5;
  } else if (hasTakeover && !pr) {
    gate = 5;
  } else if (hasDraftPrSignal || isLocalPrePrReady || advRevs.length > 0 || needsBounceBackToGate4) {
    gate = 4;
  } else if (
    hasTestsApproved ||
    (hasActiveDevWorker && wtProgress.hasSourceChanges && (wtProgress.hasTestChanges || hasPlanApproved))
  ) {
    gate = 3;
  } else if (
    hasPlanApproved ||
    hasRedReady ||
    testRevs.length > 0 ||
    (hasActiveDevWorker && wtProgress.hasTestChanges)
  ) {
    gate = 2;
  } else {
    gate = 1;
  }

  let settleRemaining = settleWindowSeconds;
  let ciSettled5m = false;
  let settleActive = false;
  if (pr) {
    const hasPendingOrFailing =
      (pr.pending_checks?.length || 0) > 0 || (pr.failing_checks?.length || 0) > 0;
    if (pr.latest_signal_utc) {
      const elapsed = Math.max(
        0,
        Math.floor((evalNowMs - Date.parse(pr.latest_signal_utc)) / 1000)
      );
      settleRemaining = hasPendingOrFailing
        ? settleWindowSeconds
        : Math.max(0, settleWindowSeconds - elapsed);
      ciSettled5m = settleRemaining === 0 && !hasPendingOrFailing;
      settleActive =
        !pr.is_draft && settleWindowSeconds > 0 && !hasPendingOrFailing && settleRemaining > 0;
    } else {
      settleRemaining =
        typeof pr.settle_seconds_remaining === 'number'
          ? pr.settle_seconds_remaining
          : settleWindowSeconds;
      ciSettled5m =
        pr.ci_settled_5m !== undefined
          ? Boolean(pr.ci_settled_5m)
          : settleRemaining === 0 && !hasPendingOrFailing;
      settleActive =
        !pr.is_draft &&
        settleWindowSeconds > 0 &&
        !hasPendingOrFailing &&
        !ciSettled5m &&
        typeof pr.settle_seconds_remaining === 'number' &&
        settleRemaining > 0;
    }
  }

  // A repository that declares it has no CI ("ci": "none") has no check to settle after;
  // the local verify-gate receipt on the head commit is the evidence instead.
  if (pr?.ci_not_required) {
    settleRemaining = 0;
    ciSettled5m = true;
    settleActive = false;
  }

  const hasActiveGateQueue = Boolean(
    gateQueueEntry && (gateQueueEntry.state === 'queued' || gateQueueEntry.state === 'running')
  );
  const workingWorker =
    issueWorkers.find((w) => !w.killed && w.state === 'error') ||
    (hasActiveGateQueue
      ? devs.find((w) => !w.killed && w.state === 'working') || devs.find((w) => !w.killed) || null
      : null) ||
    issueWorkers.find((w) => !w.killed && w.state === 'working') ||
    issueWorkers.find((w) => !w.killed && w.state === 'stalled') ||
    (gate === 5 && prMgrDaemon ? { kind: 'pr-mgr', ...prMgrDaemon } : null) ||
    issueWorkers.find((w) => !w.killed) ||
    issueWorkers[issueWorkers.length - 1] ||
    null;

  const typedAdvRounds = phaseTransitions.filter((tr) => {
    const ev = String(tr.event || '').toUpperCase();
    return ev === 'ADV_CHANGES_NEEDED' || ev === 'ADV_REVIEW_CLEAN';
  }).length;

  const advRound = Math.max(
    advRevs.length,
    typedAdvRounds,
    ...[...scopedNonBriefText.matchAll(/Round\s+(\d+)/gi)].map((m) => Number(m[1]) || 0),
    gate >= 4 ? 1 : 0
  );

  const isOrphanedAllReaped =
    gate >= 1 &&
    gate <= 3 &&
    issueWorkers.length > 0 &&
    issueWorkers.every((w) => Boolean(w.killed)) &&
    !worktree &&
    !pr &&
    !gateQueueEntry;

  let subPhase = '';
  if (isOrphanedAllReaped) {
    subPhase = '⚠ Orphaned (all workers reaped)';
  } else if (gate === 1 && acCount > 0) {
    subPhase = `Scoping plan (AC1..AC${acCount})`;
  } else if (gate === 2) {
    subPhase = testRevs.some((w) => !w.killed && w.state === 'working')
      ? 'Auditing red tests'
      : (trEventsSet.has('TESTS_CHANGES_NEEDED') || boardSignalUnion.has('TESTS_CHANGES_NEEDED')) &&
        !hasTestsApproved
      ? 'Fixing red tests'
      : 'Writing red tests';
  } else if (gate === 3) {
    subPhase = fastTrack
      ? '⚡ Fast-Track · Gate 2 skipped'
      : devWorking
      ? 'Implementing & running local gate'
      : 'Implementation in progress';
  } else if (gate === 4) {
    const draftFailingCount = pr?.is_draft ? pr.failing_checks?.length || 0 : 0;
    if (draftFailingCount > 0) {
      subPhase = devWorking
        ? `✗ Draft CI failing (${draftFailingCount}) · Dev fixing`
        : `✗ FAILING_CI on Draft (${draftFailingCount} red)`;
    } else if (pr && !pr.is_draft && reviewLoop?.needsBounceLoop) {
      if (reviewLoop.kind === 'HUMAN_CHANGES_REQUESTED') {
        subPhase = devWorking ? '↩ Fixing human review changes' : '↩ Changes requested · Needs dev fix';
      } else if (reviewLoop.kind === 'BOT_CHANGES_REQUESTED') {
        subPhase = devWorking ? '↩ Fixing PR review findings' : '↩ Bounced from PR review · Needs fix';
      } else if (reviewLoop.kind === 'NEEDS_ADV_REREVIEW') {
        subPhase = advWorking
          ? `↻ Round ${advRound + 1} · Re-reviewing bounce fix`
          : '⚠ Bounce fix pushed · Needs adv re-review';
      } else if (reviewLoop.kind === 'BOT_PR_CONCERNS') {
        subPhase = '⚠ Bot PR concerns · Awaiting operator';
      } else if (reviewLoop.kind === 'BOT_PR_ASSESSING') {
        subPhase = '🤖 Assessing bot PR';
      } else if (reviewLoop.kind === 'BOT_PR_NEEDS_ASSESSMENT') {
        subPhase = '🤖 Bot PR · Needs assessment';
      } else {
        subPhase = `↩ Bounced · Round ${advRound}`;
      }
    } else if (isLocalPrePrReady && !devWorking && !advWorking) {
      subPhase = preStageParentPr
        ? `⏸ Pre-staged on PR #${preStageParentPr} · Awaiting parent merge`
        : '⏸ Pre-staged locally · Awaiting parent merge';
    } else {
      subPhase = advWorking
        ? `Round ${advRound} · Auditing`
        : devWorking
        ? `Round ${advRound} · Dev fixing`
        : `Round ${advRound} · Awaiting Coordinator`;
    }
  } else if (gate === 5) {
    const rawGate5Action = pr?.next_action || '';
    const effectiveGate5Action =
      isBotPr &&
      botAssessmentStatus === 'approved' &&
      (rawGate5Action === 'BOT_PR_NEEDS_ASSESSMENT' || rawGate5Action === 'BOT_PR_ASSESSING')
        ? (pr?.failing_checks?.length || 0) > 0
          ? 'FAILING_CI'
          : (pr?.pending_checks?.length || 0) > 0
          ? 'WAITING_CI'
          : !ciSettled5m
          ? 'WAITING_5M_BOT_SETTLE'
          : (pr?.approved_by?.length || 0) > 0
          ? 'READY_TO_MERGE'
          : 'BOT_PR_READY_FOR_SELF_APPROVE_AND_MERGE'
        : rawGate5Action;
    subPhase =
      effectiveGate5Action || (ciSettled5m ? 'Settled · Awaiting review/merge' : 'Bot settle window');
  }

  const rawPrCandidateTitle = (pr?.title || mergedPrTitle || '')
    .replace(/\s*\(#\d+\)\s*$/, '')
    .replace(new RegExp(`^PR\\s*#?${issue}\\s*[:—–-]\\s*`, 'i'), '')
    .trim();
  const cleanGhTitle = isRealTicketTitle(ghIssue?.title, issue) ? String(ghIssue.title).trim() : '';
  const cleanPrTitle = isRealTicketTitle(rawPrCandidateTitle, issue) ? rawPrCandidateTitle : '';
  const cleanCachedTitle = isRealTicketTitle(cachedIssueTitle, issue)
    ? String(cachedIssueTitle).trim()
    : isRealTicketTitle(prevLedgerRecord?.title, issue)
    ? String(prevLedgerRecord.title).trim()
    : '';
  const titleText = workstream
    ? cleanPrTitle || workstream.title || cleanCachedTitle || `Workstream ${workstream.slug}`
    : cleanGhTitle
    ? cleanGhTitle
    : isPrBackedTicket
    ? cleanPrTitle
      ? `PR #${issue}: ${cleanPrTitle}`
      : cleanCachedTitle || `PR #${issue}`
    : cleanPrTitle || cleanCachedTitle || `Issue #${issue}`;

  const advTotalRounds = Math.max(
    Number(pr?.adv_review_rounds || 0),
    typedAdvRounds,
    nonBriefEvents.filter((e) => /\bADV_REVIEW_(?:CHANGES_NEEDED|CLEAN)\b/i.test(e.scopedText || ''))
      .length
  );
  const advFailureStreak = Number(pr?.adv_consecutive_failures || 0);
  const advStreakCap = Number(pr?.adv_loop_cap || (pr && !pr.is_draft ? 2 : 3));
  const hasActiveBoardTrip = lastLoopTripSeq > lastLoopResolvedSeq;

  let loopTripped = false;
  let loopWarn = false;
  let loopBadge = '';
  let loopReason = '';

  if (gate < 6) {
    if (hasActiveBoardTrip) {
      loopTripped = true;
      loopBadge = /REVIEW_CONFLICT/i.test(lastLoopTripReason)
        ? '🛑 Review Conflict'
        : '🛑 Loop Cap Tripped';
      loopReason = lastLoopTripReason;
    } else if (!hasTestsApproved && testChangesRounds >= 2) {
      loopTripped = true;
      loopBadge = `🛑 Test Loop ${testChangesRounds}/2`;
      loopReason = `Red-test audit hit ${testChangesRounds}/2 change rounds without convergence.`;
    } else if (Boolean(pr?.adv_loop_cap_exceeded)) {
      loopTripped = true;
      loopBadge = `🛑 Adv Loop ${advFailureStreak}/${advStreakCap}`;
      loopReason = `Adversarial review hit ${advFailureStreak}/${advStreakCap} consecutive Changes Needed rounds without LGTM.`;
    } else if (bounceCycles > 2 || (bounceCycles >= 2 && hasUnfixedBoardBounce)) {
      loopTripped = true;
      loopBadge = `🛑 Bounce Cap ${bounceCycles}/2`;
      loopReason = `Ready PR has bounced ${bounceCycles} times (cap: 2 bounces).`;
    } else if (gate === 2 && testChangesRounds > 0 && !hasTestsApproved) {
      loopWarn = true;
      loopBadge = `⚠ Test Loop ${testChangesRounds}/2`;
    } else if (gate === 4) {
      if (pr && !pr.is_draft && bounceCycles > 0) {
        loopWarn = bounceCycles >= 2 || advFailureStreak >= 1;
        loopBadge = `${loopWarn ? '⚠ ' : ''}Bounce ${bounceCycles}/2 · Adv r${Math.max(1, advTotalRounds)}`;
      } else if (advFailureStreak >= advStreakCap - 1) {
        loopWarn = true;
        loopBadge = `⚠ Adv Loop ${advFailureStreak}/${advStreakCap} (final)`;
      } else if (advTotalRounds > 0) {
        loopBadge = `Adv Loop ${advTotalRounds}/3`;
      }
    }
  }

  const loopGuard = {
    tripped: loopTripped,
    warn: loopWarn,
    badge: loopBadge,
    reason: loopReason,
    testChangesRounds,
    advTotalRounds,
    advFailureStreak,
    advStreakCap,
    bounceCycles,
  };

  const resolvedEpic =
    epicLabel || (ghIssue?.labels?.find((l) => l.startsWith('area:') || l.startsWith('epic:')) || '');
  // Area label(s) on the issue; when 2+ exist, choose the one matching most changed files once
  // `ticketChangedFiles` is assembled below.
  const ghAreaLabels = explicitAreaLabels(ghIssue?.labels || []);
  const issueAreaLabels = ghAreaLabels.length > 0 ? ghAreaLabels : recordAreaLabels(prevLedgerRecord);

  let effectiveMergedAtMs = latestBoardMergeMs || 0;
  if (gate === 6 && effectiveMergedAtMs <= 0) {
    const closedAtMs = ghIssue?.closedAt ? parseBoardTimeMs(ghIssue.closedAt) : 0;
    let latestSignalMs = 0;
    for (const tr of issueTransitions) {
      latestSignalMs = Math.max(latestSignalMs, parseBoardTimeMs(tr.ts));
    }
    for (const e of events) {
      latestSignalMs = Math.max(latestSignalMs, parseBoardTimeMs(e.rawTime || e.time || ''));
    }
    effectiveMergedAtMs = closedAtMs > 0 ? closedAtMs : latestSignalMs;
  }

  // Compute live Stage Entry Clock, SLA Tone & Active Baton Classification
  const prevSameGateStartMs =
    prevLedgerRecord && Number(prevLedgerRecord.gate) === gate
      ? Number(prevLedgerRecord.gateEnteredAtMs || 0)
      : 0;
  let stageEnteredAtMs = 0;
  if (gate === 1) {
    stageEnteredAtMs = firstSignalMs || prevSameGateStartMs || evalNowMs;
  } else if (gate === 2) {
    stageEnteredAtMs =
      lastPlanApprovedMs || firstRedReadyMs || prevSameGateStartMs || firstSignalMs || evalNowMs;
  } else if (gate === 3) {
    stageEnteredAtMs =
      (fastTrack ? lastFastTrackMs || lastPlanApprovedMs : lastTestsApprovedMs) ||
      prevSameGateStartMs ||
      firstSignalMs ||
      evalNowMs;
  } else if (gate === 4) {
    if (pr && !pr.is_draft && needsBounceBackToGate4) {
      const latestHumanCrMs = Math.max(
        0,
        ...changesReqList.map((c) => parseBoardTimeMs(c.submitted_at || ''))
      );
      stageEnteredAtMs =
        lastBounceMs || latestHumanCrMs || prevSameGateStartMs || firstDraftPrMs || evalNowMs;
    } else {
      stageEnteredAtMs =
        firstDraftPrMs || firstLocalPrePrMs || prevSameGateStartMs || firstSignalMs || evalNowMs;
    }
  } else if (gate === 5) {
    stageEnteredAtMs = lastTakeoverMs || prevSameGateStartMs || evalNowMs;
  }

  const stageElapsedSec =
    gate >= 1 && gate <= 5 && stageEnteredAtMs > 0
      ? Math.max(0, Math.floor((evalNowMs - stageEnteredAtMs) / 1000))
      : 0;

  const testRevWorking = testRevs.some((w) => !w.killed && w.state === 'working');
  const prPendingChecksCount = pr?.pending_checks?.length || 0;
  const rawPrNextAction = pr?.next_action || '';
  const prNextAction =
    isBotPr &&
    botAssessmentStatus === 'approved' &&
    (rawPrNextAction === 'BOT_PR_NEEDS_ASSESSMENT' || rawPrNextAction === 'BOT_PR_ASSESSING')
      ? (pr?.failing_checks?.length || 0) > 0
        ? 'FAILING_CI'
        : prPendingChecksCount > 0
        ? 'WAITING_CI'
        : !ciSettled5m
        ? 'WAITING_5M_BOT_SETTLE'
        : (pr?.approved_by?.length || 0) > 0
        ? 'READY_TO_MERGE'
        : 'BOT_PR_READY_FOR_SELF_APPROVE_AND_MERGE'
      : rawPrNextAction;
  const isLocalPrePrWaiting =
    gate === 4 &&
    isLocalPrePrReady &&
    !devWorking &&
    !advWorking &&
    !testRevWorking &&
    !gateQueueEntry;
  const isBotPrConcernsWaiting = gate === 4 && isBotPr && botAssessmentStatus === 'concerns';
  const isWaitingHumanNow =
    Boolean(paused) ||
    isLocalPrePrWaiting ||
    isBotPrConcernsWaiting ||
    (gate === 5 &&
      (HUMAN_WAIT_ACTIONS.has(String(subPhase || prNextAction).trim()) ||
        (Boolean(pr) &&
          ciSettled5m &&
          prPendingChecksCount === 0 &&
          (pr.failing_checks?.length || 0) === 0 &&
          botThreads.length === 0 &&
          prNextAction !== 'READY_TO_MERGE' &&
          prNextAction !== 'BOT_PR_READY_FOR_SELF_APPROVE_AND_MERGE')));

  let stageTone = 'normal';
  if (gate === 6) {
    stageTone = 'done';
  } else if (isWaitingHumanNow) {
    stageTone = 'normal';
  } else if (gate >= 1 && gate <= 3) {
    stageTone = stageElapsedSec >= 2700 ? 'alert' : stageElapsedSec >= 1200 ? 'warn' : 'normal';
  } else if (gate === 4) {
    stageTone = stageElapsedSec >= 2700 ? 'alert' : stageElapsedSec >= 1800 ? 'warn' : 'normal';
  } else if (gate === 5 && !isWaitingHumanNow) {
    stageTone = stageElapsedSec >= 1800 ? 'alert' : stageElapsedSec >= 900 ? 'warn' : 'normal';
  }

  let batonBucket = 'dev';
  let batonLabel = '🛠 dev working';
  if (gate === 6) {
    batonBucket = 'merged';
    batonLabel = 'Merged ✓';
  } else if (isOrphanedAllReaped) {
    batonBucket = 'idle_handoff';
    batonLabel = '⚠ Orphaned (all workers reaped)';
  } else if (isWaitingHumanNow) {
    batonBucket = 'human_wait';
    batonLabel = paused
      ? '⏸ Paused'
      : isBotPrConcernsWaiting
      ? '⚠ Bot PR concerns · Awaiting operator'
      : isLocalPrePrWaiting
      ? preStageParentPr
        ? `⏸ Awaiting PR #${preStageParentPr} merge`
        : '⏸ Awaiting parent merge'
      : '👤 Awaiting human review';
  } else if (gate === 4 && isBotPr && botAssessmentStatus === 'assessing') {
    batonBucket = 'reviewer';
    batonLabel = '🤖 Assessing bot PR';
  } else if (gate === 4 && isBotPr && botAssessmentStatus === 'needs_assessment') {
    batonBucket = 'idle_handoff';
    batonLabel = '🤖 Needs bot PR assessment';
  } else if (gateQueueEntry && gateQueueEntry.state === 'queued') {
    batonBucket = 'verify_gate_queue';
    batonLabel = '⏳ Queued for gate slot';
    const qPos = Math.max(1, Number(gateQueueEntry.position || 1));
    subPhase = `⏳ Queued for gate slot (#${qPos} in line)`;
  } else if (gateQueueEntry && gateQueueEntry.state === 'running') {
    batonBucket = 'dev';
    batonLabel = '⚙ Running verify-gate';
    const slotNum = Math.max(1, Number(gateQueueEntry.slot ?? 0) + 1);
    const maxSlots = Math.max(slotNum, Number(gateQueueEntry.maxParallelGates || 1));
    const wAlloc = Math.trunc(Number(gateQueueEntry.workersAllocated || 0));
    const workerSuffix = wAlloc > 0 ? ` · ${wAlloc}w` : '';
    subPhase = `⚙ Running local gate (slot ${slotNum}/${maxSlots}${workerSuffix})`;
  } else if (advWorking || testRevWorking) {
    batonBucket = 'reviewer';
    batonLabel = advWorking ? '🔍 adv-rev working' : '🧪 test-rev working';
  } else if (devWorking) {
    batonBucket = 'dev';
    batonLabel = '🛠 dev working';
  } else if (prPendingChecksCount > 0 || (gate === 5 && settleActive)) {
    batonBucket = 'ci_settle';
    batonLabel = gate === 5 && settleActive ? '⏳ 5m bot settle' : '⏳ CI running';
  } else if (
    gate === 5 &&
    isBotPr &&
    (prNextAction === 'BOT_PR_READY_FOR_SELF_APPROVE_AND_MERGE' || prNextAction === 'READY_TO_MERGE')
  ) {
    batonBucket = 'ci_settle';
    batonLabel = '🤖 Ready to approve & merge';
  } else if (gate === 5 && prMgrDaemon && !prMgrDaemon.killed && prMgrDaemon.state === 'working') {
    batonBucket = 'ci_settle';
    batonLabel = '⚙ pr-mgr draining';
  } else {
    batonBucket = 'idle_handoff';
    batonLabel = '⚠ Idle handoff';
  }

  const prevSameBatonMs =
    prevLedgerRecord && prevLedgerRecord.batonBucket === batonBucket
      ? Number(prevLedgerRecord.batonEnteredAtMs || 0)
      : 0;
  const batonEnteredAtMs =
    gate === 6
      ? 0
      : Math.max(lastBatonSignalMs, prevSameBatonMs, stageEnteredAtMs) || evalNowMs;
  const batonElapsedSec =
    gate < 6 && batonEnteredAtMs > 0
      ? Math.max(0, Math.floor((evalNowMs - batonEnteredAtMs) / 1000))
      : 0;

  const subPhaseMs = reconstructTicketSubPhases({
    events: phaseEventsAll,
    phaseTransitions,
    issueGateReceipts,
    gate,
    evalNowMs,
    batonBucket,
    settleWindowSeconds,
    prevSubPhaseMs: prevLedgerRecord?.subPhaseMs || null,
  });

  const changedFileSet = new Set();
  for (const f of Array.isArray(pr?.changed_files) ? pr.changed_files : []) {
    if (f) changedFileSet.add(String(f));
  }
  for (const f of Array.isArray(worktree?.changedFiles) ? worktree.changedFiles : []) {
    const rel = typeof f === 'object' && f !== null ? f.relPath || f.path || '' : f;
    if (rel) changedFileSet.add(String(rel));
  }
  for (const r of Array.isArray(issueGateReceipts) ? issueGateReceipts : []) {
    for (const f of Array.isArray(r?.changedFiles) ? r.changedFiles : []) {
      if (f) changedFileSet.add(String(f));
    }
  }
  const ticketChangedFiles = [...changedFileSet].sort();
  const areaChoice = chooseAreaFromLabels(issueAreaLabels, ticketChangedFiles);
  const resolvedArea = areaChoice.area;

  const gateDurationsMin = {};
  if (prevLedgerRecord?.activeGateDurationsMs) {
    for (const g of [1, 2, 3, 4, 5]) {
      const ms = Number(
        prevLedgerRecord.activeGateDurationsMs[g] ??
          prevLedgerRecord.activeGateDurationsMs[String(g)] ??
          0
      );
      if (ms > 0) gateDurationsMin[g] = Math.round((ms / 60000) * 10) / 10;
    }
  }
  if (gate >= 1 && gate <= 5 && stageElapsedSec > 0 && !isWaitingHumanNow) {
    const curMin = Math.round((stageElapsedSec / 60) * 10) / 10;
    gateDurationsMin[gate] = Math.max(Number(gateDurationsMin[gate] || 0), curMin);
  }
  const humanWaitMinutes = prevLedgerRecord?.humanWaitMs
    ? Math.round((Number(prevLedgerRecord.humanWaitMs) / 60000) * 10) / 10
    : 0;

  const workstreamFields = workstream
    ? {
        isWorkstreamTicket: true,
        workstreamSlug: workstream.slug,
        displayId: workstream.slug,
        ticketKey: `workstream:${workstream.slug}`,
        trackerIssues: [...(workstream.trackerIssues || [])],
      }
    : {};
  const workstreamUrl = workstream
    ? pr?.url ||
      (effectiveLinkedPrNum ? `${webBaseUrl}/pull/${effectiveLinkedPrNum}` : '') ||
      (workstream.trackerIssues?.length ? `${webBaseUrl}/issues/${workstream.trackerIssues[0]}` : '')
    : '';

  return {
    issue,
    ...workstreamFields,
    title: titleText,
    isPrBackedTicket: Boolean(isPrBackedTicket),
    isBotPr: Boolean(isBotPr),
    botAuthor,
    botAssessmentStatus,
    botAssessmentSummary,
    botConcerns,
    terminal: gate === 6,
    mergedPr: gate === 6 ? effectiveLinkedPrNum || mergedPrFromTr || null : null,
    mergedAt: gate === 6 && effectiveMergedAtMs > 0 ? new Date(effectiveMergedAtMs).toISOString() : '',
    issueUrl: workstream
      ? workstreamUrl
      : ghIssue?.url ||
        (isPrBackedTicket ? pr?.url || `${webBaseUrl}/pull/${issue}` : `${webBaseUrl}/issues/${issue}`),
    epic: resolvedEpic,
    area: resolvedArea,
    areas: areaChoice.areas,
    areaSource: areaChoice.areaSource,
    otherAreaLabels: areaChoice.otherAreaLabels,
    gate,
    mergedAtMs: effectiveMergedAtMs,
    stageEnteredAtMs,
    stageElapsedSec,
    stageTone,
    batonBucket,
    batonLabel,
    batonElapsedSec,
    subPhaseMs,
    gateDurationsMin,
    humanWaitMinutes,
    changedFiles: ticketChangedFiles,
    fastTrack,
    acCount,
    bounceOrigins,
    humanEscape,
    humanEscapeReviewers,
    subPhase,
    localPrePrReady: isLocalPrePrReady,
    preStageParentPr: preStageParentPr || null,
    advRound,
    reviewLoop,
    loopGuard,
    paused: Boolean(paused),
    pr: pr
      ? {
          number: pr.number,
          url: pr.url || `${webBaseUrl}/pull/${pr.number}`,
          isStub: false,
          isDraft: Boolean(pr.is_draft),
          isBotPr: Boolean(isBotPr),
          author: botAuthor,
          botAssessmentStatus,
          botAssessmentSummary,
          botConcerns,
          branch: pr.head_branch,
          headOid: headShort,
          containsMain: Boolean(pr.contains_origin_main),
          mergeFastPath: Boolean(pr.merge_fast_path),
          needsTrialMergeGate: Boolean(pr.needs_trial_merge_gate),
          touchesSharedContract: Boolean(pr.touches_shared_contract),
          overlappingOpenPrs: Array.isArray(pr.overlapping_open_prs) ? pr.overlapping_open_prs : [],
          passingCount: pr.passing_checks_count || 0,
          ciNotRequired: Boolean(pr.ci_not_required),
          localGateOnHead: Boolean(pr.verified_local_gate_on_head),
          pendingCount: pr.pending_checks?.length || 0,
          failingCount: pr.failing_checks?.length || 0,
          failingChecks: pr.failing_checks || [],
          settleRemaining,
          settleActive,
          ciSettled5m,
          reviewDecision: pr.review_decision || '',
          requestedReviewers: pr.requested_reviewers || [],
          approvedBy: pr.approved_by || [],
          changesRequestedBy: changesReqList,
          reviewersNeedingRerequest,
          waitingRerequestedReviewers,
          hadPriorAdvReview: Boolean(pr.had_prior_adv_review),
          lastAdvReviewOid: lastAdvShort,
          lastAdvReviewVerdict: pr.last_adv_review_verdict || '',
          advLgtmOnHead: Boolean(pr.adv_lgtm_on_head),
          pureMainMergeSinceAdvLgtm: Boolean(pr.pure_main_merge_since_adv_lgtm),
          needsAdvRereview,
          humanEscape,
          bounceOrigins,
          unresolvedBotThreads: botThreads.length,
          unresolvedHumanThreads: humanThreads.length,
          unresolvedHumanThreadItems: humanThreads.slice(0, 8),
          unresolvedBotThreadItems: botThreads.slice(0, 8),
          botBodyInlineReviews: botBodyReviews.slice(0, 6),
          nextAction: prNextAction,
        }
      : effectiveLinkedPrNum
      ? {
          number: effectiveLinkedPrNum,
          url: `${webBaseUrl}/pull/${effectiveLinkedPrNum}`,
          isStub: true,
          isDraft: gate < 5,
          isBotPr: Boolean(isBotPr),
          author: botAuthor,
          botAssessmentStatus,
          botAssessmentSummary,
          botConcerns,
          branch: '',
          headOid: '',
          containsMain: true,
          mergeFastPath: true,
          needsTrialMergeGate: false,
          touchesSharedContract: false,
          overlappingOpenPrs: [],
          passingCount: 0,
          pendingCount: 0,
          failingCount: 0,
          failingChecks: [],
          settleRemaining: settleWindowSeconds,
          settleActive: false,
          ciSettled5m: false,
          reviewDecision: '',
          requestedReviewers: [],
          approvedBy: [],
          changesRequestedBy: [],
          reviewersNeedingRerequest: [],
          waitingRerequestedReviewers: [],
          hadPriorAdvReview: false,
          lastAdvReviewOid: '',
          lastAdvReviewVerdict: '',
          advLgtmOnHead: false,
          pureMainMergeSinceAdvLgtm: false,
          needsAdvRereview: false,
          humanEscape: false,
          bounceOrigins: [],
          unresolvedBotThreads: 0,
          unresolvedHumanThreads: 0,
          unresolvedHumanThreadItems: [],
          unresolvedBotThreadItems: [],
          botBodyInlineReviews: [],
          nextAction: '',
        }
      : null,
    activeWorker: workingWorker
      ? {
          name: workingWorker.name,
          conversationId: workingWorker.conversationId || '',
          model: workingWorker.model || 'inherit',
          state: workingWorker.state || 'waiting',
          steps: workingWorker.steps || 0,
          activity: workingWorker.activity || 'Idle',
          retryingError: Boolean(workingWorker.retryingError),
          quotaError: Boolean(workingWorker.quotaError),
          errorReason: workingWorker.errorReason || '',
        }
      : null,
    workers: issueWorkers.map((w) => ({
      name: w.name,
      kind: w.kind,
      conversationId: w.conversationId || '',
      model: w.model || 'inherit',
      state: w.state || 'waiting',
      killed: Boolean(w.killed),
      steps: w.steps || 0,
      activity: w.activity || 'Idle',
      retryingError: Boolean(w.retryingError),
      quotaError: Boolean(w.quotaError),
      errorReason: w.errorReason || '',
      tail: w.tail || [],
      ...(w.tokenUsage ? { tokenUsage: w.tokenUsage } : {}),
    })),
    worktree,
    events: events.slice(-18),
  };
}

export function sortHumanReviewQueue(tickets = []) {
  const readyTickets = (tickets || []).filter(
    (t) => t.gate === 5 && t.pr && !t.pr.isDraft && !t.pr.isStub
  );

  const scored = readyTickets.map((t) => {
    const pr = t.pr;
    const overlaps = Array.isArray(pr.overlappingOpenPrs) ? pr.overlappingOpenPrs.length : 0;
    const settled = Boolean(pr.ciSettled5m) && (pr.failingCount || 0) === 0;
    const isBotReadyMerge = pr.nextAction === 'BOT_PR_READY_FOR_SELF_APPROVE_AND_MERGE';
    const isReadyMerge = pr.nextAction === 'READY_TO_MERGE' || isBotReadyMerge;
    const shared = Boolean(pr.touchesSharedContract);

    let priorityBucket = 5;
    let tier = 'SETTLING_CI';
    let tierLabel = '5 · Settling / CI Running';

    if (settled && overlaps === 0 && !shared && isReadyMerge) {
      priorityBucket = 1;
      tier = isBotReadyMerge ? 'BOT_PR_READY' : 'READY_LEAF';
      tierLabel = isBotReadyMerge
        ? '1 · 🤖 Bot PR Assessed · Ready to Approve & Merge'
        : '1 · Ready Leaf (Drain First)';
    } else if (settled && overlaps === 0 && !shared) {
      priorityBucket = 2;
      tier = 'REVIEW_LEAF';
      tierLabel = '2 · Disjoint Leaf (Fast Unblocker)';
    } else if (settled && overlaps === 0 && shared) {
      priorityBucket = 3;
      tier = 'SHARED_CONTRACT';
      tierLabel = '3 · Shared Contract (Merge After Leaves)';
    } else if (overlaps > 0) {
      priorityBucket = 4;
      tier = 'OVERLAPPING_FILES';
      tierLabel = `4 · Shares Files (${overlaps} Sibling PR${overlaps === 1 ? '' : 's'})`;
    }

    return {
      priorityBucket,
      isReadyMerge,
      tier,
      tierLabel,
      issue: t.issue,
      displayId: t.displayId || '',
      prNumber: pr.number,
      title: t.title,
      url: pr.url,
      issueUrl: t.issueUrl,
      touchesSharedContract: shared,
      overlappingCount: overlaps,
      ciSettled5m: settled,
      settleActive: Boolean(pr.settleActive),
      settleRemaining: pr.settleRemaining ?? 0,
      advLgtm: Boolean(pr.advLgtmOnHead || pr.pureMainMergeSinceAdvLgtm),
      nextAction: pr.nextAction || '',
      reviewers: pr.approvedBy?.length ? pr.approvedBy : pr.requestedReviewers || [],
    };
  });

  scored.sort((a, b) => {
    if (a.priorityBucket !== b.priorityBucket) return a.priorityBucket - b.priorityBucket;
    if (a.isReadyMerge !== b.isReadyMerge) return a.isReadyMerge ? -1 : 1;
    return a.prNumber - b.prNumber;
  });

  return scored.map((item, idx) => {
    const { priorityBucket: _pb, isReadyMerge: _rm, ...rest } = item;
    return { rank: idx + 1, ...rest };
  });
}

export function formatReviewDigestMarkdown(queueItems = [], repoInfo = {}) {
  const slug = repoInfo?.repoSlug || 'repository';
  const base = repoInfo?.webBaseUrl || '';
  if (!queueItems.length) {
    return `### Gate 5 Human Review Queue — ${slug}\n_No Ready PRs currently waiting in Gate 5._`;
  }
  const lines = [`### Gate 5 Human Review Queue — ${slug}`];
  for (const q of queueItems) {
    const prLink = q.url ? `[PR #${q.prNumber}](${q.url})` : `PR #${q.prNumber}`;
    const issUrl = q.issueUrl || (base ? `${base}/issues/${q.issue}` : '');
    const issLabel = q.displayId || `#${q.issue}`;
    const issLink = issUrl ? `[${issLabel}](${issUrl})` : issLabel;
    const advTxt = q.advLgtm ? 'Adv LGTM ✓' : 'Adv pending';
    const settleTxt = q.ciSettled5m ? 'Settled ✓' : `Settle ${q.settleRemaining}s left`;
    lines.push(`- [ ] ${prLink} — ${q.title} (${issLink}) · **${q.tierLabel}** · ${advTxt} · ${settleTxt}`);
  }
  return lines.join('\n');
}

// Keeps the CLI's snake_case host capacity fields and adds camelCase lane fields for the UI.
export function shapeHostCapacity(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const lanes = Number(raw.recommended_wave_lanes ?? raw.recommendedWaveLanes);
  return {
    ...raw,
    recommendedWaveLanes: Number.isFinite(lanes) && lanes > 0 ? Math.trunc(lanes) : null,
    recommendedWaveLanesSource: String(
      raw.recommended_wave_lanes_source ?? raw.recommendedWaveLanesSource ?? ''
    ),
  };
}

export function resolveRecommendedWaveLanes(repoInfo) {
  const cap = repoInfo?.hostCapacity;
  const lanes = Number(cap?.recommendedWaveLanes ?? cap?.recommended_wave_lanes);
  return Number.isFinite(lanes) && lanes > 0 ? Math.trunc(lanes) : 0;
}

// Open issues the backlog command left out because they carry no ready label: how many,
// the labels that make one ready, and one line to show. No item is made for them, so the
// board draws no card and counts none of them as ready.
function shapeNotReady(backlogData) {
  const rows = Array.isArray(backlogData?.not_ready) ? backlogData.not_ready : [];
  const labels = Array.isArray(backlogData?.ready_labels)
    ? backlogData.ready_labels.map((l) => String(l || '').trim()).filter(Boolean)
    : [];
  const count = rows.length;
  if (count === 0) return { count: 0, labels, note: '' };
  const given = typeof backlogData.not_ready_note === 'string' ? backlogData.not_ready_note.trim() : '';
  const how =
    labels.length === 1
      ? `the label: ${labels[0]}`
      : labels.length > 1
      ? `one of the labels: ${labels.join(', ')}`
      : 'a ready label';
  const note =
    given ||
    `${count === 1 ? '1 open issue is' : `${count} open issues are`} not marked ready. An issue becomes ready with ${how}.`;
  return { count, labels, note };
}

export function buildUpNextQueue(
  backlogData = null,
  tickets = [],
  webBaseUrl = 'https://github.com/local/repository',
  { recommendedWaveLanes = 0 } = {}
) {
  const laneCap =
    Number.isFinite(Number(recommendedWaveLanes)) && Number(recommendedWaveLanes) > 0
      ? Math.trunc(Number(recommendedWaveLanes))
      : 0;
  if (!backlogData || typeof backlogData !== 'object') {
    return {
      loaded: false,
      backlogSource: 'github',
      boardWarning: null,
      readyCount: 0,
      softReadyCount: 0,
      lockedFilesCount: 0,
      activeEditFilesCount: 0,
      settledReviewFilesCount: 0,
      bundleCandidates: [],
      disjointReadyIds: [],
      bundledReadyIds: [],
      waveDispatchIds: [],
      waveDeferredIds: [],
      recommendedWaveLanes: laneCap,
      notReady: shapeNotReady(null),
      items: [],
    };
  }

  const backlogSource = String(backlogData.backlog_source || 'github');
  const boardWarning = backlogData.board_warning ? String(backlogData.board_warning) : null;

  const activeIssueSet = new Set(
    (Array.isArray(tickets) ? tickets : []).map((t) => Number(t?.issue)).filter((n) => n > 0)
  );
  const inFlightFiles =
    backlogData.in_flight_files && typeof backlogData.in_flight_files === 'object'
      ? backlogData.in_flight_files
      : {};
  const activeEditFiles =
    backlogData.active_edit_files && typeof backlogData.active_edit_files === 'object'
      ? backlogData.active_edit_files
      : {};
  const settledReviewFiles =
    backlogData.settled_review_files && typeof backlogData.settled_review_files === 'object'
      ? backlogData.settled_review_files
      : {};
  const lockedFilesCount = Object.keys(inFlightFiles).length;
  const activeEditFilesCount = Object.keys(activeEditFiles).length;
  const settledReviewFilesCount = Object.keys(settledReviewFiles).length;
  const bundleCandidates = (Array.isArray(backlogData.bundle_candidates)
    ? backlogData.bundle_candidates
    : []
  )
    .map((bc) => {
      const issues = Array.isArray(bc?.issues)
        ? bc.issues.map((n) => Number(n)).filter((n) => n > 0 && !activeIssueSet.has(n))
        : [];
      if (issues.length < 2) return null;
      return {
        area: String(bc?.area || ''),
        issues,
        sharedFiles: Array.isArray(bc?.shared_files) ? bc.shared_files.map(String) : [],
        allMentionedFiles: Array.isArray(bc?.all_mentioned_files)
          ? bc.all_mentioned_files.map(String)
          : [],
        activeEditOverlaps: Array.isArray(bc?.active_edit_overlaps)
          ? bc.active_edit_overlaps.map(String)
          : [],
        branchSlug: `dev-${issues.join('-')}`,
        closesClause: issues.map((n) => `Closes #${n}`).join(', '),
        // 'explicit': the tickets name the same files. 'shared_contract': at least one
        // ticket names no code file and inherits the repo's shared core files.
        overlapSource: bc?.overlap_source === 'shared_contract' ? 'shared_contract' : 'explicit',
        inferredSharedFiles: Array.isArray(bc?.inferred_shared_files)
          ? bc.inferred_shared_files.map(String)
          : [],
        // Bundles with the same overlapGroup edit the same files and merge one after another.
        overlapGroup: Number(bc?.overlap_group) || 0,
      };
    })
    .filter(Boolean);
  const cleanBase = String(webBaseUrl || '').replace(/\/+$/, '');

  const shapeItem = (raw, isSoft) => {
    const issue = Number(raw?.number || 0);
    if (!issue || activeIssueSet.has(issue)) return null;
    const epicNum = Number(raw?.epic || raw?.parent || 0) || null;
    const labels = Array.isArray(raw?.labels) ? raw.labels.map((l) => String(l || '')) : [];
    const areas = labels.filter((l) => l.startsWith('area:'));
    const openBlockers = Array.isArray(raw?.open_blockers)
      ? raw.open_blockers.map((n) => Number(n)).filter(Boolean)
      : [];
    const blockerOpenPrs = Array.isArray(raw?.blocker_open_prs)
      ? raw.blocker_open_prs.map((n) => Number(n)).filter(Boolean)
      : [];
    const mentionedLockedFiles = Array.isArray(raw?.mentioned_locked_files)
      ? raw.mentioned_locked_files
          .filter((m) => m && m.path)
          .map((m) => ({
            path: String(m.path),
            prs: Array.isArray(m.prs) ? m.prs.map((p) => Number(p)).filter(Boolean) : [],
          }))
      : [];

    let statusKind = 'disjoint';
    let statusLabel = '⚡ Disjoint from open PRs';
    if (isSoft) {
      statusKind = 'soft_ready';
      const prHint = blockerOpenPrs.length
        ? blockerOpenPrs.map((p) => `PR #${p}`).join(', ')
        : openBlockers.map((b) => `#${b}`).join(', ');
      statusLabel = prHint ? `⏳ Soft-ready behind ${prHint}` : '⏳ Soft-ready';
    } else if (mentionedLockedFiles.length > 0) {
      statusKind = 'warn_locked';
      const prSet = [...new Set(mentionedLockedFiles.flatMap((m) => m.prs))];
      const prTxt = prSet.length ? ` (${prSet.map((p) => `PR #${p}`).join(', ')})` : '';
      statusLabel = `⚠ Mentions ${mentionedLockedFiles.length} locked file${
        mentionedLockedFiles.length === 1 ? '' : 's'
      }${prTxt}`;
    }

    return {
      issue,
      title: String(raw?.title || `Issue #${issue}`),
      bucket: isSoft ? 'soft_ready' : 'dispatchable_ready',
      statusKind,
      statusLabel,
      issueUrl: raw?.url ? String(raw.url) : cleanBase ? `${cleanBase}/issues/${issue}` : '',
      epic: epicNum,
      epicUrl: epicNum && cleanBase ? `${cleanBase}/issues/${epicNum}` : '',
      areas,
      labels,
      openBlockers,
      blockerOpenPrs,
      mentionedLockedFiles,
    };
  };

  const readyItems = (Array.isArray(backlogData.dispatchable_ready)
    ? backlogData.dispatchable_ready
    : []
  )
    .map((r) => shapeItem(r, false))
    .filter(Boolean)
    .sort((a, b) => {
      const aWarn = a.statusKind === 'disjoint' ? 0 : 1;
      const bWarn = b.statusKind === 'disjoint' ? 0 : 1;
      if (aWarn !== bWarn) return aWarn - bWarn;
      return a.issue - b.issue;
    });

  const softItems = (Array.isArray(backlogData.soft_ready) ? backlogData.soft_ready : [])
    .map((r) => shapeItem(r, true))
    .filter(Boolean)
    .sort((a, b) => a.issue - b.issue);

  const disjointReadyIds = readyItems
    .filter((it) => it.statusKind === 'disjoint')
    .map((it) => it.issue);
  // A raw wave launches one worker per ticket. Tickets that belong to a bundle candidate
  // edit the same files as their bundle mates, so they are left for a bundle dispatch, and
  // the wave is capped at the host's recommended lane count.
  const bundledIssueSet = new Set(bundleCandidates.flatMap((bc) => bc.issues));
  const bundledReadyIds = disjointReadyIds.filter((n) => bundledIssueSet.has(n));
  const unbundledDisjointIds = disjointReadyIds.filter((n) => !bundledIssueSet.has(n));
  const waveDispatchIds = laneCap > 0 ? unbundledDisjointIds.slice(0, laneCap) : unbundledDisjointIds;
  const waveDeferredIds = unbundledDisjointIds.slice(waveDispatchIds.length);

  return {
    loaded: true,
    backlogSource,
    boardWarning,
    readyCount: readyItems.length,
    softReadyCount: softItems.length,
    lockedFilesCount,
    activeEditFilesCount,
    settledReviewFilesCount,
    bundleCandidates,
    disjointReadyIds,
    bundledReadyIds,
    waveDispatchIds,
    waveDeferredIds,
    recommendedWaveLanes: laneCap,
    notReady: shapeNotReady(backlogData),
    items: [...readyItems, ...softItems],
  };
}

export function readHumanEscapes(repoRoot, repoSlug = '') {
  if (!repoRoot) return [];
  const p = join(repoRoot, '.agents', 'coordinator', 'runtime', 'human_escapes.jsonl');
  const raw = readCached(p).text;
  if (!raw) return [];
  const out = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (!obj || !Number(obj.pr)) continue;
      if (repoSlug && obj.repo_slug && obj.repo_slug !== repoSlug) continue;
      out.push({
        ...obj,
        devFamily: coarseModelFamily(obj.dev_model || obj.devFamily || ''),
        advFamily: coarseModelFamily(obj.adv_model || obj.advFamily || ''),
      });
    } catch {
      // ignore malformed line
    }
  }
  out.sort((a, b) => {
    const ta = Date.parse(a.updated_at || a.ts || '') || 0;
    const tb = Date.parse(b.updated_at || b.ts || '') || 0;
    if (tb !== ta) return tb - ta;
    return Number(b.pr || 0) - Number(a.pr || 0);
  });
  return out;
}

// The command that reads every merged pull request on record for escapes.
export const ESCAPE_SWEEP_COMMAND = 'coord_cli.py escapes --reclassify --all-merged';

// Whether the merged pull requests on record were ever swept for escapes. A finished
// sweep leaves `escape_sweep.json` in the runtime folder, also when it found nothing. A
// project swept by 0.5.0, which wrote no such file, is known by a record that sweep added.
// Without either, a project has no escape records because nobody looked, and its rate is
// not zero but unknown.
//
// `init` writes the file for a project with no merged pull requests on record. That file
// says "nothing to sweep", so it stands only for merges that came after it: when a merge
// on record is older than the file (history from before 0.5.0 that was carried over
// later, say), the project still has to be swept. `transitions` and `records` are what the
// Scorecard is built from; a MERGED transition decides, and with none the merged rows do.
export function escapesWereSwept(repoRoot, repoSlug = '', humanEscapes = [], { transitions = [], records = [] } = {}) {
  // A record that 0.5.0's sweep added has no `sweep_classifier`. From 0.5.1 a sweep's
  // records carry it and do not count here: such a sweep is known by the file it writes
  // when it has read every pull request, and one that stopped half way wrote none.
  const sweptBefore = (Array.isArray(humanEscapes) ? humanEscapes : []).some(
    (e) =>
      e &&
      e.found_by === 'sweep' &&
      e.sweep_classifier === undefined &&
      (!repoSlug || !e.repo_slug || e.repo_slug === repoSlug)
  );
  if (sweptBefore) return true;
  if (!repoRoot) return false;
  const raw = readCached(join(repoRoot, '.agents', 'coordinator', 'runtime', 'escape_sweep.json')).text;
  if (!raw) return false;
  try {
    const note = JSON.parse(raw);
    const sweptAtMs = note && typeof note === 'object' ? Date.parse(note.swept_at) : NaN;
    if (!(sweptAtMs > 0)) return false;
    if (repoSlug && note.repo_slug && note.repo_slug !== repoSlug) return false;
    if (note.written_by !== 'init') return true;
    const merges = (Array.isArray(transitions) ? transitions : []).filter(
      (tr) => tr && String(tr.event || '').trim().toUpperCase() === 'MERGED'
    );
    if (merges.length > 0) {
      // A merge with no readable time cannot be shown to have come after the file.
      return merges.every((tr) => parseBoardTimeMs(tr.ts || tr.time || '') >= sweptAtMs);
    }
    return (Array.isArray(records) ? records : [])
      .filter((r) => r && (!repoSlug || r.repoSlug === repoSlug) && (r.merged || Number(r.gate) === 6))
      .every(
        (r) =>
          Number(r.mergedAtMs || (Number(r.gate) === 6 ? r.gateEnteredAtMs : 0) || r.updatedAtMs || 0) >= sweptAtMs
      );
  } catch {
    return false;
  }
}

export function readCiFailures(repoRoot, repoSlug = '') {
  if (!repoRoot) return [];
  const p = join(repoRoot, '.agents', 'coordinator', 'runtime', 'ci_failures.jsonl');
  const raw = readCached(p).text;
  if (!raw) return [];
  const out = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (!obj || !Number(obj.pr)) continue;
      if (repoSlug && obj.repo_slug && obj.repo_slug !== repoSlug) continue;
      out.push(obj);
    } catch {
      // ignore malformed line
    }
  }
  out.sort((a, b) => {
    const ta = Date.parse(a.recorded_at || '') || 0;
    const tb = Date.parse(b.recorded_at || '') || 0;
    if (tb !== ta) return tb - ta;
    return Number(b.pr || 0) - Number(a.pr || 0);
  });
  return out;
}

// ---------------------------------------------------------------------------
// Persistent Continuous-Improvement Outcome Ledger & Scorecard Aggregation
// ---------------------------------------------------------------------------

export const LEDGER_FORMAT = 2;
const LEDGER_VOLATILE_FLUSH_MS = 60_000;

// The board history: one row per ticket, kept in memory and saved as one file.
//
// File shape (format 2): a first line `{"ledgerFormat":2,...}`, then one JSON row per
// ticket. Every save writes the whole file to a temporary file and renames it, so the file
// cannot grow with the number of changes and a reader never sees half a write. Versions
// before 0.5.0 added a line for every change and never removed one. Such a file is read
// line by line, the newest row per ticket is kept, the file is rewritten in the new shape
// and the old file stays beside it as a backup.
//
// A store built with `repoRoot` keeps its file in that project's runtime folder and reads
// the project's rows once from the places older versions used. A store built with
// `ledgerPath` uses exactly that file. `readOnly` never changes anything on disk.
function normalizeWorkerRole(rawRoleOrKind) {
  const s = String(rawRoleOrKind || '').trim().toLowerCase();
  if (s === 'dev' || s === 'developer' || s.startsWith('dev-')) return 'developer';
  if (s === 'test-rev' || s === 'test_reviewer' || s === 'testreviewer' || s.startsWith('test-rev-')) {
    return 'test_reviewer';
  }
  if (
    s === 'adv-rev' ||
    s === 'adv-rerev' ||
    s === 'code_reviewer' ||
    s === 'codereviewer' ||
    s.startsWith('adv-rev-') ||
    s.startsWith('adv-rerev-')
  ) {
    return 'code_reviewer';
  }
  return '';
}

function normalizeTokenCounts(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const pick = (snake, camel) => {
    const v = raw[snake] !== undefined ? raw[snake] : raw[camel];
    return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
  };
  const inTok = pick('input_tokens', 'inputTokens');
  const outTok = pick('output_tokens', 'outputTokens');
  const cacheTok = pick('cache_read_tokens', 'cacheReadTokens');
  if (inTok === null && outTok === null && cacheTok === null) return null;
  return {
    input_tokens: inTok ?? 0,
    output_tokens: outTok ?? 0,
    cache_read_tokens: cacheTok ?? 0,
  };
}

function mergeWorkerTokenEntry(prevEntry, nextEntry) {
  const nextCounts = normalizeTokenCounts(nextEntry);
  if (!nextCounts) return prevEntry || null;
  const prevCounts = normalizeTokenCounts(prevEntry);
  return {
    ...(nextEntry.role ? { role: nextEntry.role } : prevEntry?.role ? { role: prevEntry.role } : {}),
    name: String(nextEntry.name || prevEntry?.name || ''),
    conversationId: String(nextEntry.conversationId || prevEntry?.conversationId || ''),
    input_tokens: Math.max(prevCounts?.input_tokens || 0, nextCounts.input_tokens),
    output_tokens: Math.max(prevCounts?.output_tokens || 0, nextCounts.output_tokens),
    cache_read_tokens: Math.max(prevCounts?.cache_read_tokens || 0, nextCounts.cache_read_tokens),
  };
}

function mergeDaemonTokensBucket(targetMap, incomingMap) {
  if (!incomingMap || typeof incomingMap !== 'object' || Array.isArray(incomingMap)) return false;
  let changed = false;
  for (const [convKey, rawEntry] of Object.entries(incomingMap)) {
    if (!convKey || !rawEntry || typeof rawEntry !== 'object') continue;
    const prev = targetMap[convKey] || null;
    const merged = mergeWorkerTokenEntry(prev, {
      name: String(rawEntry.name || convKey),
      conversationId: String(rawEntry.conversationId || convKey),
      ...rawEntry,
    });
    if (!merged) continue;
    if (
      !prev ||
      merged.input_tokens !== prev.input_tokens ||
      merged.output_tokens !== prev.output_tokens ||
      merged.cache_read_tokens !== prev.cache_read_tokens
    ) {
      targetMap[convKey] = merged;
      changed = true;
    }
  }
  return changed;
}

function mergeDaemonTokensForSlug(storeMap, slug, incoming) {
  if (!slug || !incoming || typeof incoming !== 'object' || Array.isArray(incoming)) return false;
  if (!storeMap[slug]) storeMap[slug] = { coordinator: {}, prMgr: {} };
  const bucket = storeMap[slug];
  let changed = false;
  if (mergeDaemonTokensBucket(bucket.coordinator, incoming.coordinator)) changed = true;
  if (mergeDaemonTokensBucket(bucket.prMgr, incoming.prMgr)) changed = true;
  if (
    Object.keys(bucket.coordinator).length === 0 &&
    Object.keys(bucket.prMgr).length === 0
  ) {
    delete storeMap[slug];
  }
  return changed;
}

export class LedgerStore {
  constructor({
    ledgerPath = '',
    repoRoot = '',
    readOnly = false,
    legacyLedgerPaths = null,
    volatileFlushMs = LEDGER_VOLATILE_FLUSH_MS,
    chunkBytes = 1024 * 1024,
  } = {}) {
    this.repoRoot = repoRoot && isAbsolute(String(repoRoot)) ? resolve(String(repoRoot)) : '';
    this.ledgerPath = ledgerPath || ledgerPathForRepo(this.repoRoot);
    this.readOnly = Boolean(readOnly);
    this.byKey = new Map();
    this._chunkBytes = chunkBytes;
    this._volatileFlushMs = volatileFlushMs;
    this._legacyLedgerPaths = Array.isArray(legacyLedgerPaths)
      ? legacyLedgerPaths
      : ledgerPath || !this.ledgerPath
      ? []
      : null;
    this._importedSlugs = new Set();
    this._daemonTokensBySlug = {};
    this._ownSlug = '';
    this._notes = new Map();
    this._legacyTried = new Set();
    this._canWrite = Boolean(this.ledgerPath) && !this.readOnly;
    this._diskStamp = 'missing';
    this._dirty = false;
    this._volatileDirty = false;
    this._lastFlushAtMs = 0;
    this._loadFromDisk();
  }

  // What went wrong, or what was converted, as plain objects for the board and the CLI.
  // Neither kind has a time limit here: a problem stays, and a notice about a finished
  // conversion stays until the person closes it on the board.
  get warnings() {
    const out = [];
    for (const [kind, w] of this._notes) {
      out.push({
        file: w.file,
        kind,
        level: w.level,
        message: w.message,
        ...(w.details ? { details: w.details } : {}),
      });
    }
    return out;
  }

  // A notice (level "info") is one short line; counts and paths go in `details`.
  _note(kind, level, message, file = this.ledgerPath, details = '') {
    this._notes.set(kind, { file, level, message, details, atMs: Date.now() });
    if (level === 'info') noticeStores.add(new WeakRef(this));
  }

  // Reads the file by streaming it. With `merge`, rows already in memory are kept unless
  // the file holds a newer one: this is how two boards on one project share the file.
  _loadFromDisk({ merge = false } = {}) {
    const p = this.ledgerPath;
    if (!p) return;
    // Every look at the file decides afresh whether it may be saved to.
    this._lastLoadAtMs = Date.now();
    this._canWrite = !this.readOnly;
    for (const kind of ['unreadable', 'newer_format', 'convert_failed']) this._notes.delete(kind);
    const st = statOf(p);
    if (st.size < 0 && st.missing) {
      this._diskStamp = 'missing';
      return;
    }
    let header = null;
    let rowsWithoutKey = 0;
    const rows = new Map();
    let stats = null;
    try {
      stats = readJsonLinesSync(
        p,
        (row, lineNo) => {
          if (lineNo === 1 && !row.key && Number(row.ledgerFormat) > 0) {
            header = row;
            return;
          }
          if (!row.key) {
            rowsWithoutKey += 1;
            return;
          }
          rows.set(String(row.key), row);
        },
        { chunkBytes: this._chunkBytes }
      );
    } catch (err) {
      // Never write over a file that could not be read.
      this._canWrite = false;
      this._diskStamp = `unreadable:${st.mtime}:${st.size}`;
      this._note(
        'unreadable',
        'warning',
        `Board history could not be read (${err?.code || err?.message || err}), so the Scorecard starts empty and nothing is saved until this is fixed: ${p}`
      );
      return;
    }
    const badLines = stats.badLines + rowsWithoutKey;

    // `changedAtMs` moves with every lasting change to a row; `updatedAtMs` only when the
    // ticket's state changes. Rows from before 0.5.0 have only the second.
    const changedAt = (r) => Math.max(Number(r.changedAtMs || 0), Number(r.updatedAtMs || 0));
    let memoryIsNewer = false;
    for (const [key, row] of rows) {
      const mine = merge ? this.byKey.get(key) : null;
      if (!mine || changedAt(row) > changedAt(mine)) {
        this.byKey.set(key, row);
      } else if (changedAt(mine) > changedAt(row)) {
        memoryIsNewer = true;
      }
    }
    if (merge) {
      for (const key of this.byKey.keys()) {
        if (!rows.has(key)) memoryIsNewer = true;
      }
      // Another board's older row reached the file after ours: put ours back at the next save.
      if (memoryIsNewer) this._dirty = true;
    }
    if (header && Array.isArray(header.legacyImportedSlugs)) {
      for (const slug of header.legacyImportedSlugs) this._importedSlugs.add(String(slug));
    }
    if (header && header.daemonTokensBySlug && typeof header.daemonTokensBySlug === 'object') {
      for (const [slug, daemonData] of Object.entries(header.daemonTokensBySlug)) {
        if (!this._isForeign(slug)) {
          mergeDaemonTokensForSlug(this._daemonTokensBySlug, slug, daemonData);
        }
      }
    }
    this._diskStamp = `${st.mtime}:${st.size}`;

    if (header && Number(header.ledgerFormat) > LEDGER_FORMAT) {
      this._canWrite = false;
      this._note(
        'newer_format',
        'warning',
        `Board history was written by a newer version of the plugin (format ${header.ledgerFormat}). It is read but not saved by this version: ${p}`
      );
      return;
    }
    if (header || stats.lines === 0) {
      if (badLines > 0) {
        // The next save rewrites the file without those lines. Keep the file as it is now.
        let kept = '';
        if (!this.readOnly) {
          // Named after the content, so reading the same damaged file again, by this
          // store or by the CLI, makes no second copy.
          try {
            const digest = createHash('sha256').update(readFileSync(p)).digest('hex').slice(0, 12);
            const backup = `${p}.damaged.${digest}.bak`;
            if (!existsSync(backup)) copyFileSync(p, backup);
            kept = ` The file as it was is kept as ${backup}`;
          } catch (err) {
            this._canWrite = false;
            kept = ` A copy could not be made (${err?.code || err?.message || err}), so nothing is saved until this is fixed.`;
          }
        }
        this._note(
          'skipped_lines',
          'warning',
          `${badLines} lines of board history could not be read and were skipped: ${p}.${kept}`
        );
      } else if (!merge) {
        this._notes.delete('skipped_lines');
      }
      return;
    }

    // The old shape: no first line naming the format, and a line for every change.
    const skipped = badLines > 0 ? ` ${badLines} lines could not be read and were left out.` : '';
    if (this.readOnly) {
      if (badLines > 0) {
        this._note(
          'skipped_lines',
          'warning',
          `${badLines} lines of board history could not be read and were skipped: ${p}`
        );
      }
      return;
    }
    let backup = `${p}.old-shape.bak`;
    if (existsSync(backup)) backup = `${p}.old-shape.${Date.now()}.bak`;
    try {
      try {
        linkSync(p, backup);
      } catch {
        copyFileSync(p, backup);
      }
    } catch (err) {
      this._canWrite = false;
      this._note(
        'convert_failed',
        'warning',
        `Board history is in the old shape and a backup could not be made (${err?.code || err?.message || err}), so it is left as it is and nothing new is saved: ${p}`
      );
      return;
    }
    if (this._flush(Date.now())) {
      const newSize = statOf(p).size;
      this._note(
        'converted',
        'info',
        'Board history was in an older shape and has been converted. The old file is kept.',
        p,
        `Board history was in the old shape: ${stats.lines} lines for ${rows.size} tickets (${formatBytes(st.size)}). It now holds one row per ticket (${formatBytes(newSize)}).${skipped} The old file is kept as ${backup}`
      );
    }
  }

  // Picks up what another board saved since this one last looked, and a file that could
  // not be read before and can be now.
  _refreshFromDisk() {
    if (!this.ledgerPath) return;
    const st = statOf(this.ledgerPath);
    const stamp = st.size < 0 && st.missing ? 'missing' : `${st.mtime}:${st.size}`;
    if (stamp === this._diskStamp || `unreadable:${stamp}` === this._diskStamp) {
      // A conversion that failed for want of a backup is tried again once a minute.
      const retry =
        this._notes.has('convert_failed') && Date.now() - (this._lastLoadAtMs || 0) >= 60_000;
      if (!retry) return;
    }
    this._loadFromDisk({ merge: true });
  }

  // Rows for a project saved by a version before 0.5.0, read once. The old files held every
  // project together; only this project's rows are copied, the newest per ticket. The old
  // files are never changed.
  // The one project name this store holds rows for, '' while that is not known. A store
  // with a project folder is for that project alone: its name is the one its git remote
  // gives, and for a folder with no remote the name its rows already carry.
  _projectSlug() {
    if (!this.repoRoot) return '';
    if (this._ownSlug) return this._ownSlug;
    const fromGit = readLocalRepoMetadataSync(this.repoRoot).repoSlug || '';
    if (fromGit && !fromGit.startsWith('local/')) {
      this._ownSlug = fromGit;
      return fromGit;
    }
    const held = new Set();
    for (const row of this.byKey.values()) if (row?.repoSlug) held.add(row.repoSlug);
    return held.size === 1 ? [...held][0] : '';
  }

  // True for rows this store must not hold: rows under another project's name, or rows
  // that come from a swarm of another project folder (`sourceRepoRoot`, when given).
  _isForeign(repoSlug, sourceRepoRoot = undefined) {
    if (!this.repoRoot) return false;
    if (sourceRepoRoot !== undefined && sourceRepoRoot !== null) {
      const from = sourceRepoRoot ? resolve(String(sourceRepoRoot)) : '';
      if (from !== this.repoRoot) return true;
    }
    const own = this._projectSlug();
    return Boolean(own && repoSlug && repoSlug !== own);
  }

  _refuseForeign(repoSlug) {
    this._note(
      'foreign_rows',
      'warning',
      `History for another project (${repoSlug || 'unnamed'}) was not saved into this project's history. Nothing was changed: ${this.ledgerPath || this.repoRoot}`
    );
  }

  _importLegacy(repoSlug) {
    if (!repoSlug || this._importedSlugs.has(repoSlug) || this._legacyTried.has(repoSlug)) return;
    // Old history of another project is not carried into this one.
    if (this._isForeign(repoSlug)) return;
    if (this._legacyLedgerPaths !== null && this._legacyLedgerPaths.length === 0) return;
    this._legacyTried.add(repoSlug);
    const paths =
      this._legacyLedgerPaths !== null
        ? this._legacyLedgerPaths
        : legacyDataDirs().map((d) => join(d, 'ledger.jsonl'));
    const newest = new Map();
    const filesRead = [];
    let failed = 0;
    const mine = this.ledgerPath ? resolve(this.ledgerPath) : '';
    for (const lp of paths) {
      if (!lp || resolve(lp) === mine || statOf(lp).size <= 0) continue;
      try {
        readJsonLinesSync(
          lp,
          (row) => {
            if (!row.key || row.repoSlug !== repoSlug) return;
            const cur = newest.get(row.key);
            if (!cur || Number(row.updatedAtMs || 0) >= Number(cur.updatedAtMs || 0)) {
              newest.set(String(row.key), row);
            }
          },
          { chunkBytes: this._chunkBytes }
        );
        filesRead.push(lp);
      } catch (err) {
        failed += 1;
        this._note(
          'legacy_unreadable',
          'warning',
          `Board history from before 0.5.0 could not be read (${err?.code || err?.message || err}) and was not carried over. It is tried again when the board next starts: ${lp}`,
          lp
        );
      }
    }
    // Done for good only when every old file was read. Otherwise the next start tries again.
    if (failed === 0) this._importedSlugs.add(repoSlug);
    if (filesRead.length === 0) return;
    let added = 0;
    for (const [key, row] of newest) {
      if (this.byKey.has(key)) continue;
      this.byKey.set(key, row);
      added += 1;
    }
    // Save even when nothing was found, so the old files are not read again. The save
    // drops rows that only a copy number made, so count what is left of what was read.
    const addedKeys = [...newest.keys()].filter((key) => this.byKey.get(key) === newest.get(key));
    this._flush(Date.now());
    added = addedKeys.filter((key) => this.byKey.has(key)).length;
    if (added > 0) {
      this._note(
        'imported',
        'info',
        'Board history from where older versions kept it was read and saved in this project.',
        this.ledgerPath,
        `Read ${added} tickets of board history for ${repoSlug} from where older versions kept it and saved them in this project. The old file is left as it is and is not read again: ${filesRead.join(', ')}`
      );
    }
  }

  // Takes over the rows another store held in memory, such as the rows of a project that
  // had no place to save to until now, and saves them.
  adoptRows(other) {
    const changedAt = (r) => Math.max(Number(r.changedAtMs || 0), Number(r.updatedAtMs || 0));
    let taken = 0;
    // Rows held for another project folder are not taken at all.
    if (this.repoRoot && other?.repoRoot && other.repoRoot !== this.repoRoot) {
      if (other.byKey.size > 0) this._refuseForeign('');
      return 0;
    }
    for (const [key, row] of other.byKey) {
      if (this._isForeign(row?.repoSlug)) {
        this._refuseForeign(row?.repoSlug);
        continue;
      }
      const mine = this.byKey.get(key);
      if (mine && changedAt(mine) >= changedAt(row)) continue;
      this.byKey.set(key, row);
      taken += 1;
    }
    if (other?._daemonTokensBySlug && typeof other._daemonTokensBySlug === 'object') {
      for (const [slug, daemonData] of Object.entries(other._daemonTokensBySlug)) {
        if (this._isForeign(slug)) continue;
        if (mergeDaemonTokensForSlug(this._daemonTokensBySlug, slug, daemonData)) {
          taken += 1;
        }
      }
    }
    if (taken > 0) {
      this._dirty = true;
      this._flush(Date.now());
    }
    return taken;
  }

  // Makes the store current for a project before its rows are read or changed.
  syncForRepo(repoSlug = '') {
    this._refreshFromDisk();
    this._importLegacy(repoSlug);
  }

  // Drops the rows that only a worker's copy number made (see isCopyNumberOnlyRow) and
  // returns how many. A row is never dropped when it carries `seenOnBoard`: the board
  // saved it for a ticket it was showing, which since 0.5.0 a copy number cannot be. That
  // mark is in the file, so it holds across restarts and for every board on the project.
  // An unmarked row, left by an older version, is kept when its ticket has a transition
  // record in the project, live or archived, or when `boardEvidence(issue)` says the board
  // has evidence for it; such a row is then marked too. Nothing is dropped when there is
  // nothing to judge by: no function given and no project folder, no transition record at
  // all, or a transition file that is there but could not be read. The caller saves.
  _dropCopyNumberRows(boardEvidence = null, repoSlug = '') {
    if (!this._canWrite) return 0;
    const candidates = [...this.byKey.values()].filter(
      (r) => !r.seenOnBoard && (!repoSlug || r.repoSlug === repoSlug) && isCopyNumberOnlyRow(r, null)
    );
    if (candidates.length === 0) return 0;
    const ask = typeof boardEvidence === 'function' ? boardEvidence : null;
    const onRecord = new Set();
    let recordsWhole = Boolean(this.repoRoot);
    if (this.repoRoot) {
      const runtimeDir = join(this.repoRoot, '.agents', 'coordinator', 'runtime');
      const rows = [...(parseArchiveRecords(this.repoRoot)?.transitions || []), ...parseTransitionRecords(this.repoRoot)];
      for (const name of ['archive.jsonl', 'transitions.jsonl']) {
        const st = statOf(join(runtimeDir, name));
        // There, with something in it, and yet not read: too large or unreadable.
        if (!(st.size < 0 && st.missing) && st.size !== 0 && readCached(join(runtimeDir, name)).text === null) {
          recordsWhole = false;
        }
      }
      for (const tr of rows) {
        const n = Number(tr?.issue);
        if (n > 0) onRecord.add(n);
      }
    }
    if (!ask && (!recordsWhole || onRecord.size === 0)) return 0;
    let dropped = 0;
    for (const row of candidates) {
      const key = String(row.key);
      const issue = Number(row.issue);
      if (onRecord.has(issue)) continue;
      if (ask && ask(issue)) {
        // Marked as changed now, so that another board on this project takes the marked
        // row over when it next reads the file.
        this.byKey.set(key, {
          ...row,
          seenOnBoard: true,
          changedAtMs: Math.max(Date.now(), Number(row.changedAtMs || 0) + 1),
        });
        this._dirty = true;
        this._marked = true;
        continue;
      }
      // With the board's evidence but records that could not be read, keep the row.
      if (this.repoRoot && !recordsWhole) continue;
      if (this.byKey.delete(key)) dropped += 1;
    }
    return dropped;
  }

  // The same, saved at once. The board calls this with what it knows when it builds a
  // view, of a live swarm or an archived one.
  dropCopyNumberRows(boardEvidence = null, repoSlug = '') {
    this._marked = false;
    const dropped = this._dropCopyNumberRows(boardEvidence, repoSlug);
    if (dropped > 0 || this._marked) {
      this._dirty = true;
      this._flush(Date.now());
    }
    this._marked = false;
    return dropped;
  }

  _flush(nowMs) {
    if (!this._canWrite) return false;
    // No save writes a copy-number row back, with or without a live swarm.
    this._dropCopyNumberRows();
    try {
      ensureStateDir(dirname(this.ledgerPath));
      const headerObj = {
        ledgerFormat: LEDGER_FORMAT,
        rows: this.byKey.size,
        legacyImportedSlugs: [...this._importedSlugs].sort(),
        ...(Object.keys(this._daemonTokensBySlug).length > 0
          ? { daemonTokensBySlug: this._daemonTokensBySlug }
          : {}),
      };
      const lines = [JSON.stringify(headerObj)];
      for (const rec of this.byKey.values()) lines.push(JSON.stringify(rec));
      writeFileAtomicSync(this.ledgerPath, `${lines.join('\n')}\n`);
      this._diskStamp = fileStamp(this.ledgerPath);
      this._dirty = false;
      this._volatileDirty = false;
      this._lastFlushAtMs = nowMs;
      this._notes.delete('write_failed');
      return true;
    } catch (err) {
      this._note(
        'write_failed',
        'warning',
        `Board history could not be saved (${err?.code || err?.message || err}); what the Scorecard learned since the last save is lost if the board restarts: ${this.ledgerPath}`
      );
      return false;
    }
  }

  recordSnapshot({
    repoSlug,
    tickets = [],
    nowMs = Date.now(),
    catalogModels = [],
    sourceRepoRoot = undefined,
    daemonTokens = null,
  }) {
    if (!repoSlug || (!Array.isArray(tickets) && !daemonTokens)) {
      return { appended: 0, written: false };
    }
    if (Array.isArray(tickets) && tickets.length === 0 && !daemonTokens) {
      return { appended: 0, written: false };
    }
    // The rule lives here as well as at the call sites: rows of another project are
    // refused, and nothing is saved.
    if (this._isForeign(repoSlug, sourceRepoRoot)) {
      this._refuseForeign(repoSlug);
      return { appended: 0, written: false, refused: 'foreign_project' };
    }
    this.syncForRepo(repoSlug);

    if (daemonTokens && typeof daemonTokens === 'object') {
      const hadSlugDaemons = Boolean(this._daemonTokensBySlug[repoSlug]);
      const daemonChanged = mergeDaemonTokensForSlug(
        this._daemonTokensBySlug,
        repoSlug,
        daemonTokens
      );
      if (daemonChanged) {
        if (!hadSlugDaemons) this._dirty = true;
        else this._volatileDirty = true;
      }
    }

    // `appended` counts tickets whose saved row changed in a lasting way.
    let appended = 0;

    for (const t of tickets) {
      const issue = Number(t.issue);
      if (!issue) continue;
      const key = `${repoSlug}#${issue}`;
      const prev = this.byKey.get(key) || null;

      const workers = Array.isArray(t.workers) ? t.workers : [];
      const devWorker = workers.find((w) => w.kind === 'dev') || null;
      const advWorker = workers.find((w) => w.kind === 'adv-rev') || null;

      // The family is saved when it is first known and then kept, with the model that
      // gave it: a worker seen later on an automatic setting, or a later worker on another
      // model, does not rewrite it. A row that knew no family, or only a raw model name,
      // takes the first family that becomes known.
      const pickFamily = (worker, prevFamily, prevModel) => {
        const savedFamily = familyOfSavedRow(prevFamily, prevModel, catalogModels);
        if (isKnownModelFamily(savedFamily)) return { family: savedFamily, model: prevModel || '' };
        const workerModel = String(worker?.model || '').trim();
        const seen = [
          resolveModelFamily(worker?.modelFamily, catalogModels),
          resolveModelFamily(workerModel, catalogModels),
        ];
        const model = (isUnsetModelName(workerModel) ? '' : workerModel) || prevModel || workerModel;
        const known = seen.find(isKnownModelFamily);
        if (known) return { family: known, model };
        const named = [...seen, savedFamily].find((f) => f !== 'Unknown');
        return { family: named || 'Unknown', model };
      };
      const { family: devFamily, model: devModel } = pickFamily(devWorker, prev?.devFamily, prev?.devModel);
      const { family: advFamily, model: advModel } = pickFamily(advWorker, prev?.advFamily, prev?.advModel);

      const workerMaxSteps = { ...(prev?.workerMaxSteps || {}) };
      const workerQuota429 = { ...(prev?.workerQuota429 || {}) };
      const workerTokenUsage = {};
      if (prev?.workerTokenUsage && typeof prev.workerTokenUsage === 'object') {
        for (const [k, v] of Object.entries(prev.workerTokenUsage)) {
          const norm = mergeWorkerTokenEntry(null, v);
          if (norm) workerTokenUsage[k] = norm;
        }
      }
      for (const w of workers) {
        const wKey = String(w?.name || w?.kind || '');
        if (!wKey) continue;
        const wSteps = Number(w?.steps || 0);
        if (wSteps > (workerMaxSteps[wKey] || 0)) {
          workerMaxSteps[wKey] = wSteps;
        }
        if (w?.quotaError) {
          workerQuota429[wKey] = Math.max(1, Number(workerQuota429[wKey] || 0));
        }
        const role = normalizeWorkerRole(w?.kind || w?.role || w?.name);
        if (role && w?.tokenUsage) {
          const tokKey = String(w?.conversationId || wKey);
          const mergedTok = mergeWorkerTokenEntry(workerTokenUsage[tokKey] || null, {
            role,
            name: String(w?.name || wKey),
            conversationId: String(w?.conversationId || ''),
            ...w.tokenUsage,
          });
          if (mergedTok) workerTokenUsage[tokKey] = mergedTok;
        }
      }
      const hasWorkerTokenUsage = Object.keys(workerTokenUsage).length > 0;
      const steps = Math.max(
        Number(prev?.steps || 0),
        Object.values(workerMaxSteps).reduce((acc, v) => acc + Number(v || 0), 0)
      );
      const quota429Count = Math.max(
        Number(prev?.quota429Count || 0),
        Object.values(workerQuota429).reduce((acc, v) => acc + Number(v || 0), 0)
      );
      const reapedSteps =
        workers.length > 0 && workers.every((w) => Boolean(w?.killed)) ? steps : 0;

      const changedFileSet = new Set(Array.isArray(prev?.changedFiles) ? prev.changedFiles : []);
      for (const f of Array.isArray(t.changedFiles) ? t.changedFiles : []) {
        if (f) changedFileSet.add(String(f));
      }
      const changedFiles = [...changedFileSet].sort();

      // Only area:* labels are saved as area/areas. An epic label or number is not one.
      const incomingAreas = explicitAreaLabels(t.areas);
      const fallbackAreas =
        incomingAreas.length > 0 ? incomingAreas : explicitAreaLabels([t.area, t.epic]);
      const prevAreas = recordAreaLabels(prev);
      const areas = fallbackAreas.length > 0 ? fallbackAreas : prevAreas;
      const area = areas.length > 0 ? chooseAreaFromLabels(areas, changedFiles).area : 'unscoped';
      const gate = Number(t.gate || 1);
      const merged = gate === 6 || Boolean(prev?.merged);
      const fastTrack = Boolean(t.fastTrack || prev?.fastTrack);

      const testRounds = Math.max(
        Number(t.loopGuard?.testChangesRounds || 0),
        Number(prev?.testRounds || 0)
      );
      const advRounds = Math.max(
        Number(t.loopGuard?.advTotalRounds || t.advRound || 0),
        Number(prev?.advRounds || 0)
      );
      const bounceCycles = Math.max(
        Number(t.loopGuard?.bounceCycles || 0),
        Number(prev?.bounceCycles || 0)
      );

      const originSet = new Set([...(prev?.bounceOrigins || []), ...(t.bounceOrigins || [])]);
      const bounceOrigins = [...originSet].filter((o) => ORIGIN_BUCKETS.includes(o)).sort();
      const humanEscape = Boolean(t.humanEscape || t.pr?.humanEscape || prev?.humanEscape);
      const humanWait = isTicketWaitingOnHuman(t);
      const batonBucket =
        typeof t.batonBucket === 'string' && t.batonBucket
          ? t.batonBucket
          : merged
          ? 'merged'
          : humanWait
          ? 'human_wait'
          : 'dev';

      // The PR a ticket shipped in. Several tickets can share one compound PR, and the
      // Scorecard counts repeat patterns per PR, not per ticket.
      const prNumber =
        Number(t.pr?.number || t.mergedPr || 0) > 0
          ? Number(t.pr?.number || t.mergedPr)
          : Number(prev?.prNumber || 0);

      const mergeSubPhaseMs = (baseObj, incomingObj) => {
        const mergedObj = {
          devMs: Math.max(0, Math.round(Number(baseObj?.devMs || 0))),
          verifyGateMs: Math.max(0, Math.round(Number(baseObj?.verifyGateMs || 0))),
          reviewerMs: Math.max(0, Math.round(Number(baseObj?.reviewerMs || 0))),
          ciSettleMs: Math.max(0, Math.round(Number(baseObj?.ciSettleMs || 0))),
        };
        if (incomingObj && typeof incomingObj === 'object') {
          for (const k of ['devMs', 'verifyGateMs', 'reviewerMs', 'ciSettleMs']) {
            const iv = Math.round(Number(incomingObj[k] || 0));
            if (iv > mergedObj[k]) mergedObj[k] = iv;
          }
        }
        return mergedObj;
      };

      const signature = JSON.stringify({
        gate,
        merged,
        fastTrack,
        area,
        areas,
        devModel,
        advModel,
        devFamily,
        advFamily,
        testRounds,
        advRounds,
        bounceCycles,
        bounceOrigins,
        humanEscape,
        humanWait,
        batonBucket,
        quota429Count,
      });

      const resolvedTitle = isRealTicketTitle(t.title, issue)
        ? String(t.title).trim()
        : isRealTicketTitle(prev?.title, issue)
        ? String(prev.title).trim()
        : String(t.title || prev?.title || `Issue #${issue}`).trim();

      if (prev && prev.signature === signature && prev.tracksActiveDurations) {
        const updatedSubPhaseMs = t.subPhaseMs
          ? mergeSubPhaseMs(prev.subPhaseMs, t.subPhaseMs)
          : prev.subPhaseMs || null;
        // What a person would call a change to the ticket: saved at once.
        const lastingChange =
          resolvedTitle !== prev.title ||
          prNumber !== Number(prev.prNumber || 0) ||
          changedFiles.join('\n') !== (Array.isArray(prev.changedFiles) ? prev.changedFiles : []).join('\n');
        // Counters and timers that move on every poll: kept current in memory and saved at
        // most once a minute, so they never cause a write on their own poll.
        const perPoll = (r) =>
          JSON.stringify([
            r.steps || 0,
            r.quota429Count || 0,
            r.reapedSteps || 0,
            r.workerMaxSteps || {},
            r.workerQuota429 || {},
            r.workerTokenUsage || null,
            r.subPhaseMs || null,
          ]);
        const updatedFastRecord = {
          ...prev,
          // A ticket on the board is a real ticket, whatever its worker is called.
          seenOnBoard: true,
          title: resolvedTitle,
          steps,
          quota429Count,
          reapedSteps,
          workerMaxSteps,
          workerQuota429,
          ...(hasWorkerTokenUsage ? { workerTokenUsage } : {}),
          subPhaseMs: updatedSubPhaseMs,
          changedFiles,
          areas,
          prNumber,
        };
        if (!hasWorkerTokenUsage) delete updatedFastRecord.workerTokenUsage;
        if (lastingChange || !prev.seenOnBoard) {
          updatedFastRecord.changedAtMs = nowMs;
          this.byKey.set(key, updatedFastRecord);
          this._dirty = true;
          appended += 1;
        } else if (perPoll(updatedFastRecord) !== perPoll(prev)) {
          this.byKey.set(key, updatedFastRecord);
          this._volatileDirty = true;
        }
        continue;
      }

      const gateDurationsMs = { ...(prev?.gateDurationsMs || {}) };
      let gateEnteredAtMs = prev?.gateEnteredAtMs ?? nowMs;
      if (prev && typeof prev.gate === 'number' && prev.gate !== gate && prev.gate >= 1 && prev.gate <= 5) {
        const elapsed = Math.max(0, nowMs - (prev.gateEnteredAtMs || nowMs));
        if (elapsed > 0) {
          gateDurationsMs[prev.gate] = (gateDurationsMs[prev.gate] || 0) + elapsed;
        }
        gateEnteredAtMs = nowMs;
      }

      let activeGateDurationsMs = {};
      let humanWaitMs = 0;
      let phaseEnteredAtMs = nowMs;
      if (prev?.tracksActiveDurations) {
        activeGateDurationsMs = { ...(prev.activeGateDurationsMs || {}) };
        humanWaitMs = Number(prev.humanWaitMs || 0);
        const prevPhaseStart = prev.phaseEnteredAtMs ?? prev.gateEnteredAtMs ?? nowMs;
        if (
          typeof prev.gate === 'number' &&
          prev.gate >= 1 &&
          prev.gate <= 5 &&
          (prev.gate !== gate || Boolean(prev.humanWait) !== humanWait)
        ) {
          const phaseElapsed = Math.max(0, nowMs - prevPhaseStart);
          if (phaseElapsed > 0) {
            if (prev.humanWait) {
              humanWaitMs += phaseElapsed;
            } else {
              activeGateDurationsMs[prev.gate] =
                (activeGateDurationsMs[prev.gate] || 0) + phaseElapsed;
            }
          }
          phaseEnteredAtMs = nowMs;
        } else {
          phaseEnteredAtMs = prevPhaseStart;
        }
      } else if (prev) {
        for (const g of [1, 2, 3, 4]) {
          const v = Number(prev.gateDurationsMs?.[g] ?? prev.gateDurationsMs?.[String(g)] ?? 0);
          if (v > 0) activeGateDurationsMs[g] = v;
        }
        const rawG5 = Number(prev.gateDurationsMs?.[5] ?? prev.gateDurationsMs?.['5'] ?? 0);
        if (rawG5 > 0) {
          activeGateDurationsMs[5] = Math.min(rawG5, LEGACY_GATE5_ACTIVE_CAP_MS);
          humanWaitMs = Math.max(0, rawG5 - LEGACY_GATE5_ACTIVE_CAP_MS);
        }
        if (typeof prev.gate === 'number' && prev.gate >= 1 && prev.gate <= 5) {
          const phaseElapsed = Math.max(0, nowMs - (prev.gateEnteredAtMs || nowMs));
          if (phaseElapsed > 0) {
            if (prev.gate === 5) {
              const room = Math.max(
                0,
                LEGACY_GATE5_ACTIVE_CAP_MS - (activeGateDurationsMs[5] || 0)
              );
              const activeAdd = Math.min(phaseElapsed, room);
              if (activeAdd > 0) {
                activeGateDurationsMs[5] = (activeGateDurationsMs[5] || 0) + activeAdd;
              }
              humanWaitMs += Math.max(0, phaseElapsed - activeAdd);
            } else if (prev.gate !== gate) {
              activeGateDurationsMs[prev.gate] =
                (activeGateDurationsMs[prev.gate] || 0) + phaseElapsed;
            }
          }
        }
        phaseEnteredAtMs =
          prev.gate === gate && prev.gate >= 1 && prev.gate <= 4
            ? prev.gateEnteredAtMs ?? nowMs
            : nowMs;
      }

      const liveBatonAccum = mergeSubPhaseMs(prev?.subPhaseMs, null);
      let batonEnteredAtMs = nowMs;
      if (prev) {
        const prevBaton = prev.batonBucket || (prev.humanWait ? 'human_wait' : 'dev');
        const prevBatonStart = prev.batonEnteredAtMs ?? prev.phaseEnteredAtMs ?? prev.gateEnteredAtMs ?? nowMs;
        if (prevBaton !== batonBucket || prev.gate !== gate) {
          const batonElapsed = Math.max(0, nowMs - prevBatonStart);
          if (batonElapsed > 0 && typeof prev.gate === 'number' && prev.gate >= 1 && prev.gate <= 5) {
            if (prevBaton === 'dev') liveBatonAccum.devMs += batonElapsed;
            else if (prevBaton === 'verify_gate_queue') liveBatonAccum.verifyGateMs += batonElapsed;
            else if (prevBaton === 'reviewer') liveBatonAccum.reviewerMs += batonElapsed;
            else if (prevBaton === 'ci_settle') liveBatonAccum.ciSettleMs += batonElapsed;
          }
          batonEnteredAtMs = nowMs;
        } else {
          batonEnteredAtMs = prevBatonStart;
        }
      }
      const subPhaseMs = mergeSubPhaseMs(liveBatonAccum, t.subPhaseMs);

      const nextRecord = {
        key,
        repoSlug,
        issue,
        title: resolvedTitle,
        area,
        areas,
        gate,
        merged,
        fastTrack,
        devModel,
        devFamily,
        advModel,
        advFamily,
        steps,
        quota429Count,
        reapedSteps,
        workerMaxSteps,
        workerQuota429,
        ...(hasWorkerTokenUsage ? { workerTokenUsage } : {}),
        testRounds,
        advRounds,
        bounceCycles,
        bounceOrigins,
        humanEscape,
        humanWait,
        batonBucket,
        batonEnteredAtMs,
        tracksActiveDurations: true,
        // A ticket on the board is a real ticket, whatever its worker is called.
        seenOnBoard: true,
        gateEnteredAtMs,
        phaseEnteredAtMs,
        gateDurationsMs,
        activeGateDurationsMs,
        humanWaitMs,
        subPhaseMs,
        changedFiles,
        prNumber,
        signature,
        updatedAtMs: nowMs,
        changedAtMs: nowMs,
      };

      this.byKey.set(key, nextRecord);
      this._dirty = true;
      appended += 1;
    }

    let written = false;
    if (this._dirty) {
      written = this._flush(nowMs);
    } else if (
      this._volatileDirty &&
      Math.abs(nowMs - this._lastFlushAtMs) >= this._volatileFlushMs
    ) {
      written = this._flush(nowMs);
    }

    return { appended, written };
  }

  // Removes rows by key and saves. Used for rows that should never have been written.
  dropRows(keys = []) {
    let dropped = 0;
    for (const key of keys) {
      if (this.byKey.delete(String(key))) dropped += 1;
    }
    if (dropped > 0) {
      this._dirty = true;
      this._flush(Date.now());
    }
    return dropped;
  }

  // Reloads the store from disk right after audited removal replaces board_ledger.jsonl,
  // keeping kept metadata (such as daemonTokensBySlug) and never writing .damaged.*.bak copies.
  reloadFromDiskAfterRemoval() {
    const p = this.ledgerPath;
    if (!p) return false;
    this._lastLoadAtMs = Date.now();
    this._canWrite = !this.readOnly;
    for (const kind of ['unreadable', 'newer_format', 'convert_failed']) this._notes.delete(kind);
    const st = statOf(p);
    if (st.size < 0 && st.missing) {
      this.byKey.clear();
      this._importedSlugs.clear();
      this._daemonTokensBySlug = {};
      this._diskStamp = 'missing';
      this._dirty = false;
      this._volatileDirty = false;
      return true;
    }
    let header = null;
    const rows = new Map();
    try {
      readJsonLinesSync(
        p,
        (row, lineNo) => {
          if (lineNo === 1 && !row.key && Number(row.ledgerFormat) > 0) {
            header = row;
            return;
          }
          if (row.key) rows.set(String(row.key), row);
        },
        { chunkBytes: this._chunkBytes }
      );
    } catch (err) {
      this._canWrite = false;
      this._diskStamp = `unreadable:${st.mtime}:${st.size}`;
      this._note(
        'unreadable',
        'warning',
        `Board history could not be read (${err?.code || err?.message || err}), so the Scorecard starts empty and nothing is saved until this is fixed: ${p}`
      );
      return false;
    }
    this.byKey.clear();
    for (const [key, row] of rows) this.byKey.set(key, row);
    this._importedSlugs.clear();
    if (header && Array.isArray(header.legacyImportedSlugs)) {
      for (const slug of header.legacyImportedSlugs) this._importedSlugs.add(String(slug));
    }
    this._daemonTokensBySlug = {};
    if (header && header.daemonTokensBySlug && typeof header.daemonTokensBySlug === 'object') {
      for (const [slug, daemonData] of Object.entries(header.daemonTokensBySlug)) {
        if (!this._isForeign(slug)) {
          mergeDaemonTokensForSlug(this._daemonTokensBySlug, slug, daemonData);
        }
      }
    }
    this._diskStamp = `${st.mtime}:${st.size}`;
    this._dirty = false;
    this._volatileDirty = false;
    this._lastFlushAtMs = Date.now();
    if (header && Number(header.ledgerFormat) > LEDGER_FORMAT) {
      this._canWrite = false;
      this._note(
        'newer_format',
        'warning',
        `Board history was written by a newer version of the plugin (format ${header.ledgerFormat}). It is read but not saved by this version: ${p}`
      );
    }
    return true;
  }

  getTicketRecords({ repoSlug = '' } = {}) {
    this.syncForRepo(repoSlug);
    const all = [...this.byKey.values()];
    if (!repoSlug) return all;
    return all.filter((r) => r.repoSlug === repoSlug);
  }

  getDaemonTokens({ repoSlug = '' } = {}) {
    this.syncForRepo(repoSlug);
    if (repoSlug) {
      const hit = this._daemonTokensBySlug[repoSlug];
      return hit || null;
    }
    const keys = Object.keys(this._daemonTokensBySlug);
    return keys.length === 1 ? this._daemonTokensBySlug[keys[0]] : null;
  }
}

// ---------------------------------------------------------------------------
// Scorecard insights: area inference, pitfalls file budget, Gate 2 churn, evidence,
// and the ranked Operator Action Brief
// ---------------------------------------------------------------------------

const GATE2_ORIGIN_BUCKETS = ['MOCK_DRIFT', 'MISSING_AC', 'WEAK_ASSERTION', 'ASYMMETRY', 'RACE_CLOCK'];
const GATE2_ORIGIN_LABELS = {
  MOCK_DRIFT: 'Mocks out of step with the real interface',
  MISSING_AC: 'Acceptance criterion with no test',
  WEAK_ASSERTION: 'Assertion too loose to fail',
  ASYMMETRY: 'One side of a paired case untested',
  RACE_CLOCK: 'Timing or clock dependent test',
};
// Gate 2 findings a fast script can catch without reading the ticket.
const GATE2_LINTABLE_ORIGINS = new Set(['MOCK_DRIFT', 'RACE_CLOCK', 'ASYMMETRY']);
// The Gate 2 card is raised when fewer than this share of tickets left test review with
// no change requested, across at least this many tickets.
const GATE2_CARD_CLEAN_PCT = 60;
const GATE2_CARD_MIN_TICKETS = 4;
// The kinds of finding a fast script can check, each with the words that identify it.
// Nothing else is called script-checkable: a cause such as INFRA, or a word such as
// "config" in a finding, does not make it so.
export const SCRIPT_CHECKABLE_FINDINGS = [
  {
    kind: 'lockfile',
    label: 'Lockfile not updated',
    words: /\block ?files?\b|\b(?:package-lock|yarn\.lock|pnpm-lock|uv\.lock|poetry\.lock|cargo\.lock|go\.sum)\b/i,
  },
  {
    kind: 'unused_code',
    label: 'Unused import, variable or dead code',
    words: /\bunused (?:import|variable|argument|parameter|function|code)s?\b|\bdead code\b/i,
  },
  {
    kind: 'lint_format',
    label: 'Lint or format error',
    words: /\blint(?:er|ing)?\b|\bformatt?(?:er|ing)\b|\b(?:ruff|eslint|prettier|flake8|gofmt|rustfmt)\b/i,
  },
  {
    kind: 'type_check',
    label: 'Type check error',
    words: /\btype[- ]?check(?:er|ing|s)?\b|\btype errors?\b|\b(?:mypy|pyright|tsc)\b/i,
  },
  {
    kind: 'schema_drift',
    label: 'Schema or generated file out of step with its source',
    words: /\bschema (?:drift(?:ed|s|ing)?|mismatch|parity)\b|\b(?:golden|snapshot|generated) files? (?:(?:is|was|are|were) )?(?:not (?:updated|regenerated)|out of date|stale)\b|\bout of (?:sync|step) with\b/i,
  },
  {
    kind: 'env_example',
    label: 'Setting missing from the example environment file',
    words: /\.env\.example\b/i,
  },
];

// The kind of script-checkable finding a text names, or '' when it names none.
export function scriptCheckableKind(text) {
  const src = typeof text === 'string' ? text : '';
  if (!src.trim()) return '';
  return SCRIPT_CHECKABLE_FINDINGS.find((entry) => entry.words.test(src))?.kind || '';
}

// A pull request joins a repeat-pattern card through its files when it shares at least
// this share of the changed files of whichever of the two changed fewer, or through its
// finding when the two findings share at least this many distinctive words and at least
// this share of the distinctive words of the shorter finding.
const PATTERN_SHARED_FILE_SHARE = 0.5;
const PATTERN_SHARED_WORDS = 2;
const PATTERN_SHARED_WORD_SHARE = 1 / 3;

export const PITFALL_MAX_BULLETS = 35;
export const PITFALL_MAX_BYTES = 12 * 1024;
export const PITFALL_TARGET_BYTES = 10 * 1024;
const PITFALL_AREA_TAG_RE = /(?:\[\s*)?\barea:([a-z0-9][a-z0-9_-]*)\b(?:\s*\])?/gi;
const PITFALL_GLOBAL_HEADING_RE = /global|cross[- ]cutting|repo[- ]wide|general|all areas/i;

const BRIEF_TIERS = {
  deterministic_check: { tier: 1, label: '⚡ Promote to Fast Deterministic Check (<5s)' },
  wave_config: { tier: 2, label: '🧭 Adjust Wave / Gate Config' },
  pitfall_rule: { tier: 3, label: '📌 Keep / Add Compact [area:*] Pitfall or Gate 2 Rule' },
  do_not: { tier: 4, label: '🛑 Do NOT Promote / Do NOT Add to Default verify-gate' },
};

const AREA_DIR_HINTS = [
  ['docs', ['docs', 'doc', 'documentation']],
  ['infra', ['.github', 'infra', 'terraform', 'deploy', 'ops', 'ci', 'k8s', 'helm']],
  ['mobile', ['ios', 'android', 'mobile']],
  ['frontend', ['frontend', 'web', 'ui', 'dashboard', 'client', 'components', 'pages', 'styles']],
  ['server', ['server', 'backend', 'api', 'services', 'worker', 'workers', 'db', 'migrations']],
  ['tests', ['tests', 'test', 'e2e', '__tests__']],
];
const AREA_EXT_HINTS = {
  md: 'docs',
  mdx: 'docs',
  rst: 'docs',
  tf: 'infra',
  tsx: 'frontend',
  jsx: 'frontend',
  css: 'frontend',
  scss: 'frontend',
  html: 'frontend',
  vue: 'frontend',
  svelte: 'frontend',
  swift: 'mobile',
  kt: 'mobile',
  py: 'server',
  go: 'server',
  rs: 'server',
  java: 'server',
  rb: 'server',
  sql: 'server',
};
const AREA_TITLE_HINTS = [
  ['docs', /\b(?:docs?|documentation|readme|guide|glossary)\b/i],
  ['infra', /\b(?:ci|deploy(?:ment)?|terraform|pipeline|workflow|docker)\b/i],
  ['mobile', /\b(?:ios|android|mobile)\b/i],
  ['frontend', /\b(?:ui|screen|button|page|layout|css|component|dashboard|theme)\b/i],
  ['server', /\b(?:api|endpoint|server|backend|database|migration|queue|worker)\b/i],
];

// Guess a subsystem slug (docs, frontend, server, ...) from file paths, then the title.
// The same rules back `coord_cli.py label-areas`.
export function inferAreaSlug(paths = [], title = '') {
  const votes = new Map();
  for (const raw of Array.isArray(paths) ? paths : []) {
    const norm = String(raw || '').trim().replace(/^(?:\.\/)+/, '').toLowerCase();
    if (!norm) continue;
    const parts = norm.split('/');
    let slug = '';
    for (const seg of parts.slice(0, -1)) {
      const hit = AREA_DIR_HINTS.find(([, names]) => names.includes(seg));
      if (hit) slug = hit[0];
      if (slug && slug !== 'tests') break;
    }
    if (!slug || slug === 'tests') {
      const leaf = parts[parts.length - 1];
      const ext = leaf.includes('.') ? leaf.slice(leaf.lastIndexOf('.') + 1) : '';
      slug = AREA_EXT_HINTS[ext] || slug;
    }
    if (slug) votes.set(slug, (votes.get(slug) || 0) + 1);
  }
  if (votes.size > 0) {
    // Tests ride along with the code they cover, so they only win when alone.
    const entries = [...votes.entries()];
    const nonTest = entries.filter(([k]) => k !== 'tests');
    const pool = nonTest.length ? nonTest : entries;
    pool.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    return pool[0][0];
  }
  for (const [area, re] of AREA_TITLE_HINTS) {
    if (re.test(String(title || ''))) return area;
  }
  return '';
}

function isExplicitAreaLabel(area) {
  return typeof area === 'string' && area.trim().toLowerCase().startsWith('area:');
}

function compareLexicographically(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function explicitAreaLabels(rawLabels) {
  const list = Array.isArray(rawLabels) ? rawLabels : rawLabels ? [rawLabels] : [];
  const seenLower = new Set();
  const out = [];
  for (const raw of list) {
    const lbl = typeof raw === 'string' ? raw.trim() : '';
    if (!lbl.toLowerCase().startsWith('area:')) continue;
    const key = lbl.toLowerCase();
    if (seenLower.has(key)) continue;
    seenLower.add(key);
    out.push(lbl);
  }
  return out;
}

function recordAreaLabels(record) {
  if (!record || typeof record !== 'object') return [];
  const combined = [
    ...(Array.isArray(record.areas) ? record.areas : []),
    ...(Array.isArray(record.labels) ? record.labels : []),
    record.area,
  ];
  return explicitAreaLabels(combined);
}

function normalizeMatchFilePath(filePath) {
  return String(filePath || '').trim().replace(/^(?:\.\/)+/, '').toLowerCase();
}

// True when the label's slug (after `area:`) is a folder segment of `filePath` or when
// single-file `inferAreaSlug` returns that slug.
export function fileMatchesAreaSlug(filePath, slug) {
  const cleanSlug = String(slug || '').trim().toLowerCase();
  const norm = normalizeMatchFilePath(filePath);
  if (!norm || !cleanSlug) return false;
  const parts = norm.split('/').filter(Boolean);
  if (parts.slice(0, -1).includes(cleanSlug)) return true;
  return inferAreaSlug([norm], '') === cleanSlug;
}

function countAreaLabelFileMatches(label, files) {
  const slug = String(label || '').trim().slice(5).trim().toLowerCase();
  if (!slug) return 0;
  const uniqueFiles = new Set();
  for (const raw of Array.isArray(files) ? files : []) {
    const norm = normalizeMatchFilePath(raw);
    if (norm) uniqueFiles.add(norm);
  }
  let count = 0;
  for (const f of uniqueFiles) {
    if (fileMatchesAreaSlug(f, slug)) count += 1;
  }
  return count;
}

// Choose one area:* label from an issue's own area:* labels. One label stays as-is; 2+
// pick the label matching most changed files (folder segment or single-file inferAreaSlug),
// breaking ties or zero-match cases lexicographically.
export function chooseAreaFromLabels(rawLabels, files = []) {
  const labels = explicitAreaLabels(rawLabels);
  if (labels.length === 0) {
    return { area: '', areas: [], areaSource: '', otherAreaLabels: [] };
  }
  if (labels.length === 1) {
    return { area: labels[0], areas: labels, areaSource: 'issue_label', otherAreaLabels: [] };
  }
  const scored = labels.map((label) => ({
    label,
    matches: countAreaLabelFileMatches(label, files),
  }));
  scored.sort((a, b) => b.matches - a.matches || compareLexicographically(a.label, b.label));
  const winner = scored[0];
  const tiedAtTop = scored.filter((s) => s.matches === winner.matches);
  const areaSource =
    winner.matches > 0 && tiedAtTop.length === 1 ? 'changed_files' : 'tie_lexicographic';
  const otherAreaLabels = labels
    .filter((l) => l !== winner.label)
    .sort(compareLexicographically);
  return { area: winner.label, areas: labels, areaSource, otherAreaLabels };
}

export function describeAreaProvenance({ area = '', areaSource = '', otherAreaLabels = [], areas = [] } = {}) {
  const others = explicitAreaLabels(otherAreaLabels).sort(compareLexicographically);
  const memberAreas = [
    ...new Set((Array.isArray(areas) ? areas : []).map((a) => String(a || '').trim()).filter(Boolean)),
  ].sort(compareLexicographically);
  if (areaSource === 'issue_label') return 'area from issue label';
  if (areaSource === 'changed_files') return 'area from issue labels, chosen by changed files';
  if (areaSource === 'shared_files') {
    return memberAreas.length
      ? `area from shared files across member areas (${memberAreas.join(', ')})`
      : 'area from member labels, chosen by shared files';
  }
  if (areaSource === 'cross_area_global') {
    return memberAreas.length
      ? `area:global (shared files did not decide across member areas: ${memberAreas.join(', ')})`
      : 'area:global (shared files did not decide)';
  }
  if (areaSource === 'tie_lexicographic') {
    return others.length
      ? `area from issue labels (files did not decide; other labels: ${others.join(', ')})`
      : 'area from issue labels (files did not decide)';
  }
  if (areaSource === 'inferred' || String(area).startsWith('inferred:')) {
    return 'area guessed from changed files';
  }
  if (areaSource === 'repo_wide' || area === 'repo-wide' || area === 'unscoped') {
    return 'no area label or matching changed files (repo-wide)';
  }
  if (isExplicitAreaLabel(area)) return 'area from issue label';
  return '';
}

// The area a ticket is grouped under: its area:* label(s), else a guess from its files
// (written "inferred:<slug>"). An epic label or an epic number is not an area.
export function resolveRecordArea(record, fallback = 'unscoped') {
  const labels = recordAreaLabels(record);
  if (labels.length > 0) {
    return chooseAreaFromLabels(labels, record?.changedFiles || []).area;
  }
  const slug = inferAreaSlug(record?.changedFiles || [], record?.title || '');
  return slug ? `inferred:${slug}` : fallback;
}

// Size and tag health of review-pitfalls.md. Every bullet is prompt text that workers read,
// so the file has a budget; bullets also need an [area:<slug>] tag so `pitfalls --area` can
// leave out rules that do not apply to a ticket.
export function auditPitfallsText(text) {
  const src = String(text || '');
  let bulletCount = 0;
  let untaggedBullets = 0;
  const byArea = new Map();
  let headingTags = [];
  const tagsIn = (line) =>
    [...line.matchAll(PITFALL_AREA_TAG_RE)].map((m) => m[1].toLowerCase().replace(/[\s_]+/g, '-'));
  for (const line of src.split('\n')) {
    if (line.startsWith('## ')) {
      headingTags = tagsIn(line);
      if (headingTags.length === 0 && PITFALL_GLOBAL_HEADING_RE.test(line.slice(3))) {
        headingTags = ['global'];
      }
      continue;
    }
    if (!/^ ?[-*]\s+\S/.test(line)) continue;
    bulletCount += 1;
    const inline = tagsIn(line);
    const tags = inline.length ? inline : headingTags;
    if (tags.length === 0) {
      untaggedBullets += 1;
      byArea.set('untagged', (byArea.get('untagged') || 0) + 1);
    }
    for (const tag of tags) byArea.set(tag, (byArea.get(tag) || 0) + 1);
  }
  const byteSize = Buffer.byteLength(src, 'utf-8');
  const bloated = bulletCount > PITFALL_MAX_BULLETS || byteSize > PITFALL_MAX_BYTES;
  return {
    bulletCount,
    byteSize,
    approxTokens: Math.floor(byteSize / 4),
    byAreaCounts: Object.fromEntries(
      [...byArea.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    ),
    untaggedBullets,
    status: bloated ? 'bloated' : 'healthy',
    maxBullets: PITFALL_MAX_BULLETS,
    maxBytes: PITFALL_MAX_BYTES,
    targetBytes: PITFALL_TARGET_BYTES,
  };
}

function snippet(text, max = 160) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

// Words that label a review record (which round, which cause, which kind of pass) and say
// nothing about what was found.
const REVIEW_LABEL_WORDS = new Set([
  'round', 'rounds', 'review', 'reviews', 'rereview', 'delta', 'local', 'verdict', 'also',
  'changes', 'requested', 'needed', 'blocker', 'blockers', 'bounce', 'bounced', 'spec',
  'plan', 'infra', 'none', 'null', 'unknown', 'todo',
]);
const COMMON_WORDS = new Set([
  'that', 'this', 'with', 'from', 'have', 'does', 'into', 'when', 'then', 'than', 'they',
  'them', 'were', 'will', 'been', 'being', 'which', 'what', 'where', 'while', 'there',
  'their', 'these', 'those', 'should', 'would', 'could', 'must', 'only', 'more', 'some',
  'each', 'every', 'other', 'over', 'under', 'about', 'after', 'before', 'because', 'still',
  'even', 'such', 'both', 'same', 'very', 'just', 'like', 'onto', 'upon', 'without', 'instead',
]);
// Words nearly every review finding uses. They say too little to name a finding or to
// link two findings to each other.
const GENERIC_REVIEW_WORDS = new Set([
  'test', 'tests', 'tested', 'testing', 'untested', 'code', 'change', 'changed', 'file',
  'files', 'case', 'cases', 'check', 'checks', 'checked', 'missing', 'failing', 'fails',
  'failed', 'failure', 'error', 'errors', 'issue', 'issues', 'incomplete', 'wrong', 'broken',
  'needs', 'need', 'make', 'makes', 'added', 'adds', 'path', 'paths', 'line', 'lines',
  'function', 'method', 'value', 'values', 'covered', 'coverage', 'cover', 'thread',
  'threads', 'comment', 'comments', 'finding', 'findings', 'defect', 'defects', 'valid',
]);

// The plain words of a text, in lower case: four letters or more, with record labels
// (round numbers, event and cause names such as BOT_BLOCKER, pull request and commit
// references) and the most common English words left out.
function contentWords(text) {
  const cleaned = String(text || '')
    .replace(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g, ' ')
    .replace(/[#@][A-Za-z0-9]+/g, ' ')
    .toLowerCase();
  const out = [];
  for (const word of cleaned.split(/[^\p{L}]+/u)) {
    if (!word || REVIEW_LABEL_WORDS.has(word) || COMMON_WORDS.has(word)) continue;
    const loChars = word.match(/\p{General_Category=Other_Letter}/gu);
    if (loChars && loChars.length >= 2) {
      for (let i = 0; i + 1 < loChars.length; i += 2) {
        out.push(loChars[i] + loChars[i + 1]);
      }
      continue;
    }
    if (word.length < 4) continue;
    out.push(word);
  }
  return out;
}

// The words that can link two findings: the content words that are not used by nearly
// every finding.
export function distinctiveWords(text) {
  return new Set(contentWords(text).filter((word) => !GENERIC_REVIEW_WORDS.has(word)));
}

// What a change request found, from its recorded reason: the reason with a leading label
// such as "Round 1:" or "PR #12 Round 2 CHANGES_REQUESTED:" taken off. A reason that is
// only a label ("Round 1", "BOT_BLOCKER", an empty text), or that holds fewer than two
// distinctive words ("5 review threads", "Missing tests"), names no finding and gives ''.
export function findingText(reason) {
  if (typeof reason !== 'string') return '';
  let body = reason.replace(/\s+/g, ' ').trim();
  const colon = body.indexOf(':');
  if (colon >= 0) {
    const label = body.slice(0, colon).replace(/\([^)]*\)/g, ' ');
    if (distinctiveWords(label).size === 0) body = body.slice(colon + 1).trim();
  }
  body = body.replace(/^(?:round|r)\s*\d+(?:\s*\/\s*\d+)?\s*[-–—.,;]\s+/i, '');
  return distinctiveWords(body).size >= 2 ? body : '';
}

// The kind of test problem a test change request names: its `test_category`, or, on older
// rows, a test category kept in `origin`. A cause such as CODE_BUG is not a test category.
function gate2CategoryOf(tr) {
  for (const raw of [tr?.test_category, tr?.origin]) {
    const name = String(raw || '').trim().toUpperCase();
    if (GATE2_ORIGIN_BUCKETS.includes(name)) return name;
  }
  return '';
}

// Gate 2 (test review) clean rate and what the change requests on record found.
// `sample` holds the tickets that reached the gate and left it, `clean` those that left
// with no change requested. Only change requests of tickets in the sample are read.
function summarizeGate2Churn({ sample, clean, rowByIssue, transitions, areaOf }) {
  const evaluated = sample.size;
  const churnedIssues = [...sample].filter((n) => !clean.has(n)).sort((a, b) => a - b);
  const churnedSet = new Set(churnedIssues);
  const cleanPct = evaluated ? Math.round(((evaluated - churnedIssues.length) / evaluated) * 100) : null;
  const categoryCounts = {};
  const reasons = [];
  const seen = new Set();
  let changeRequests = 0;
  let rowsWithoutFinding = 0;
  for (const tr of [...transitions].reverse()) {
    if (String(tr.event || '').toUpperCase() !== 'TESTS_CHANGES_NEEDED') continue;
    if (!churnedSet.has(Number(tr.issue))) continue;
    changeRequests += 1;
    const category = gate2CategoryOf(tr);
    if (category) categoryCounts[category] = (categoryCounts[category] || 0) + 1;
    const text = snippet(findingText(tr.reason));
    if (!text) {
      rowsWithoutFinding += 1;
      continue;
    }
    if (seen.has(text.toLowerCase())) continue;
    seen.add(text.toLowerCase());
    reasons.push({ issue: Number(tr.issue), origin: category, text });
  }
  const areaCounts = {};
  for (const issue of churnedIssues) {
    const r = rowByIssue.get(issue);
    if (!r) continue;
    const a = areaOf(r);
    areaCounts[a] = (areaCounts[a] || 0) + 1;
  }
  const byCount = (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]);
  const topArea = Object.entries(areaCounts).sort(byCount)[0]?.[0] || '';
  const sortedCategories = Object.entries(categoryCounts).sort(byCount);
  const topOrigin = sortedCategories[0]?.[0] || '';
  const detected = evaluated >= GATE2_CARD_MIN_TICKETS && cleanPct < GATE2_CARD_CLEAN_PCT;
  const areaTag = topArea.replace(/^inferred:/, 'area:') || 'area:<x>';
  // A named mechanical category is enough for a fast check. A checklist bullet needs a
  // finding to name. With neither there is nothing to turn into a rule.
  const recommendationKind = GATE2_LINTABLE_ORIGINS.has(topOrigin)
    ? 'hygiene_check'
    : reasons.length > 0
    ? 'checklist'
    : 'none';
  let recommendation = '';
  if (detected && recommendationKind === 'hygiene_check') {
    recommendation = `Add a fast test-file hygiene check (a script that runs in seconds) for "${
      GATE2_ORIGIN_LABELS[topOrigin] || topOrigin
    }" and run it before test review.`;
  } else if (detected && recommendationKind === 'checklist') {
    recommendation = `Add one short [${areaTag}] Gate 2 checklist bullet that names the missed case, so red tests cover it on the first round.`;
  }
  return {
    detected,
    evaluated,
    churned: churnedIssues.length,
    gate2CleanPct: cleanPct,
    issues: churnedIssues,
    changeRequests,
    rowsWithoutFinding,
    topArea,
    topOrigin,
    topOriginLabel: GATE2_ORIGIN_LABELS[topOrigin] || '',
    origins: sortedCategories.map(([origin, count]) => ({
      origin,
      count,
      label: GATE2_ORIGIN_LABELS[origin] || origin,
    })),
    reasons: reasons.slice(0, 4),
    recommendationKind,
    recommendation,
  };
}

// One verdict per Scorecard item, so the operator can see what to do with each one
// without reading the whole panel.
export const REC_VERDICTS = {
  do: { order: 0, label: '✅ Do it' },
  blocked: { order: 1, label: '🧹 Compact first' },
  analyze: { order: 2, label: '🔎 Needs analysis' },
  watch: { order: 3, label: '👀 Watch, no action yet' },
  dont: { order: 4, label: "🛑 Don't act" },
  done: { order: 5, label: '✓ Done' },
};

function makeRec(verdict, why, actionKey = '', buttonLabel = '', extra = {}) {
  const v = REC_VERDICTS[verdict] ? verdict : 'analyze';
  return { verdict: v, label: REC_VERDICTS[v].label, why, actionKey, buttonLabel, ...extra };
}

function sortByRec(items) {
  return items
    .map((item, idx) => ({ item, idx }))
    .sort(
      (a, b) =>
        (REC_VERDICTS[a.item.rec?.verdict]?.order ?? 9) -
          (REC_VERDICTS[b.item.rec?.verdict]?.order ?? 9) || a.idx - b.idx
    )
    .map((x) => x.item);
}

function summarizeRecs(...lists) {
  const out = Object.fromEntries(Object.keys(REC_VERDICTS).map((k) => [k, 0]));
  for (const list of lists) {
    for (const item of list || []) {
      const v = item?.rec?.verdict;
      if (v && v in out) out[v] += 1;
    }
  }
  return out;
}

const ANALYSIS_REQUESTED_WHY = 'Analysis was requested from the Coordinator. Wait for its report before acting.';
const isLooseArea = (area) => !area || area === 'repo-wide' || area === 'unscoped';

const EFFECT_CHECK_SKIPPED_ACTIONS = new Set(['analyze_item', 'compact_pitfalls']);

function normalizeAreaScope(area) {
  const raw = String(area || '').trim().toLowerCase();
  if (!raw || raw === 'repo-wide' || raw === 'unscoped' || raw === 'global' || raw === 'area:global') {
    return '';
  }
  const slug = raw
    .replace(/^(?:area|inferred):/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug ? `area:${slug}` : '';
}

function buildActionStateView(act, effect = null) {
  if (!act || typeof act !== 'object') return null;
  return {
    id: String(act.id || ''),
    action: String(act.action || ''),
    key: String(act.key || ''),
    area: String(act.area || ''),
    state: String(act.state || 'requested'),
    requestedAt: String(act.requestedAt || ''),
    acknowledgedAt: String(act.acknowledgedAt || ''),
    completedAt: String(act.completedAt || ''),
    declinedAt: String(act.declinedAt || ''),
    link: String(act.link || ''),
    reason: String(act.reason || ''),
    effect: effect || null,
  };
}

function evaluateScorecardActionEffects({
  actionsMap = {},
  fullList = [],
  transitionList = [],
  gateReceipts = [],
  repoEscapes = [],
  repoCiFailures = [],
  resolveRecordArea,
  reviewFactsByIssue,
  reviewOfFacts,
  reviewOf,
  rowByIssueAll,
  reviewsFromRecords = false,
  minMergedPrs = EFFECT_CHECK_MIN_MERGED_PRS,
  // True while the escape rate is not known (see computeScorecard): no escape rate of an
  // area is then measured either.
  escapeRateUnknown = false,
}) {
  const effectsById = new Map();
  const actionEffects = [];
  const actionMeasures = {};
  if (!actionsMap || typeof actionsMap !== 'object') {
    return { effectsById, actionEffects, actionMeasures };
  }

  // Only a fix with a measure named when it was requested is checked. A request for
  // analysis or for compacting the lessons file changes no measure.
  const measured = Object.values(actionsMap).filter(
    (a) =>
      a &&
      typeof a === 'object' &&
      !EFFECT_CHECK_SKIPPED_ACTIONS.has(String(a.action || '')) &&
      a.baseline &&
      typeof a.baseline === 'object' &&
      a.baseline.metric
  );
  const doneEntries = measured.filter((a) => a.state === 'done');
  const pendingEntries = measured.filter(
    (a) => a.state === 'requested' || a.state === 'acknowledged'
  );
  if (measured.length === 0) {
    return { effectsById, actionEffects, actionMeasures };
  }

  const rowByIssue = new Map(fullList.map((r) => [Number(r.issue), r]));
  const prUnits = new Map(); // prNum -> { pr, issues: Set, areas: Set, mergedAtMs: number }
  const ensurePrUnit = (prNum) => {
    let u = prUnits.get(prNum);
    if (!u) {
      u = { pr: prNum, issues: new Set(), areas: new Set(), mergedAtMs: 0 };
      prUnits.set(prNum, u);
    }
    return u;
  };

  for (const r of fullList) {
    if (!(r.merged || r.gate === 6)) continue;
    const prNum = Number(r.linkedPr?.number || r.prNumber || r.pr || 0);
    if (!(prNum > 0)) continue;
    const u = ensurePrUnit(prNum);
    const iss = Number(r.issue || 0);
    if (iss > 0) u.issues.add(iss);
    const ar = normalizeAreaScope(resolveRecordArea(r));
    if (ar) u.areas.add(ar);
    const ms = parseBoardTimeMs(r.mergedAt || '');
    if (ms > u.mergedAtMs) u.mergedAtMs = ms;
  }

  for (const tr of transitionList) {
    if (String(tr.event || '').toUpperCase() !== 'MERGED') continue;
    const prNum = Number(tr.pr || 0);
    if (!(prNum > 0)) continue;
    const u = ensurePrUnit(prNum);
    const iss = Number(tr.issue || 0);
    if (iss > 0) {
      u.issues.add(iss);
      const row = rowByIssue.get(iss);
      if (row) {
        const ar = normalizeAreaScope(resolveRecordArea(row));
        if (ar) u.areas.add(ar);
      }
    }
    const trArea = normalizeAreaScope(tr.area);
    if (trArea) u.areas.add(trArea);
    const ms = parseBoardTimeMs(tr.ts || tr.time || '');
    if (ms > u.mergedAtMs) u.mergedAtMs = ms;
  }

  const escapedPrSet = new Set(
    repoEscapes
      .filter((e) => humanEscapeClass(e) === 'escape' && Number(e.pr) > 0)
      .map((e) => Number(e.pr))
  );
  const ciFailedPrSet = new Set(
    repoCiFailures
      .filter((c) => String(c.category || '') !== 'TRANSIENT_INFRA' && Number(c.pr) > 0)
      .map((c) => Number(c.pr))
  );

  const measureSubset = (metric, units, prefix = '') => {
    const issueSet = new Set();
    for (const u of units) {
      for (const iss of u.issues) issueSet.add(iss);
    }
    if (metric === 'area_escape_rate_pct') {
      if (escapeRateUnknown || units.length === 0) return null;
      const hits = units.filter((u) => escapedPrSet.has(u.pr)).length;
      return Math.round((100 * hits) / units.length);
    }
    if (metric === 'area_ci_failure_rate_pct') {
      if (units.length === 0) return null;
      const hits = units.filter((u) => ciFailedPrSet.has(u.pr)).length;
      return Math.round((100 * hits) / units.length);
    }
    if (metric === 'verify_gate_median_minutes') {
      const cleanPrefix = String(prefix || '').replace(/^\/+|\/+$/g, '');
      const matching = (gateReceipts || []).filter((gr) => {
        if (!issueSet.has(Number(gr.issue || 0))) return false;
        if (!(Number(gr.gateCmdSeconds || gr.durationSeconds || 0) > 0)) return false;
        if (!cleanPrefix) return true;
        const files = Array.isArray(gr.changedFiles) ? gr.changedFiles : [];
        return files.length > 0 && files.every((f) => f.startsWith(`${cleanPrefix}/`));
      });
      if (matching.length === 0) return null;
      const mins = matching
        .map((gr) => Number(gr.gateCmdSeconds || gr.durationSeconds || 0) / 60)
        .sort((a, b) => a - b);
      return Math.round(quantileOfSorted(mins, 0.5) * 10) / 10;
    }
    const rvs = [...issueSet]
      .map((iss) =>
        reviewsFromRecords
          ? reviewOfFacts(reviewFactsByIssue.get(iss), rowByIssueAll.get(iss) || rowByIssue.get(iss))
          : reviewOf(rowByIssue.get(iss) || {})
      )
      .filter((rv) => rv && rv.gate4Sample);
    if (rvs.length === 0) return null;
    if (metric === 'adv_rounds_median') {
      const rounds = rvs
        .map((rv) => Number(rv.advRounds || 0))
        .filter((n) => n > 0)
        .sort((a, b) => a - b);
      return rounds.length > 0 ? Math.round(quantileOfSorted(rounds, 0.5) * 10) / 10 : null;
    }
    const bouncedCount = rvs.filter((rv) => !rv.gate4Clean || rv.bounced).length;
    return Math.round((100 * bouncedCount) / rvs.length);
  };

  const defaultMetricForAction = (actName) => {
    if (actName === 'distill_latency_churn') {
      return { metric: 'adv_rounds_median', label: 'Gate 4 adversarial rounds', unit: ' rounds' };
    }
    if (actName === 'propose_scoped_gate') {
      return { metric: 'verify_gate_median_minutes', label: 'Local verify-gate median', unit: 'm' };
    }
    if (actName === 'distill_escape') {
      return { metric: 'area_escape_rate_pct', label: 'Human escape rate', unit: '%' };
    }
    if (actName === 'distill_ci_failure' || actName === 'file_ci_issue') {
      return { metric: 'area_ci_failure_rate_pct', label: 'CI failure rate', unit: '%' };
    }
    return { metric: 'area_bounce_rate_pct', label: 'Gate 4 bounce rate', unit: '%' };
  };

  const allUnitsSorted = [...prUnits.values()].sort((a, b) =>
    a.mergedAtMs !== b.mergedAtMs ? a.mergedAtMs - b.mergedAtMs : a.pr - b.pr
  );
  // The pull requests a measure is about: those of the area, and for a scoped gate only
  // those with a gate run whose files all sit under the prefix.
  const unitsFor = (targetArea, metric, prefix) => {
    let units = allUnitsSorted.filter((u) => !targetArea || u.areas.has(targetArea));
    const cleanPrefix = String(prefix || '').replace(/^\/+|\/+$/g, '');
    if (metric === 'verify_gate_median_minutes' && cleanPrefix) {
      const issuesUnderPrefix = new Set();
      for (const gr of gateReceipts || []) {
        const files = Array.isArray(gr.changedFiles) ? gr.changedFiles : [];
        if (files.length > 0 && files.every((f) => f.startsWith(`${cleanPrefix}/`))) {
          issuesUnderPrefix.add(Number(gr.issue || 0));
        }
      }
      units = units.filter((u) => [...u.issues].some((iss) => issuesUnderPrefix.has(iss)));
    }
    return units;
  };

  // What each requested fix measures right now. `coord_cli.py operator-action` stores it
  // as the baseline when the fix is marked done.
  for (const act of pendingEntries) {
    const cfg = act.baseline;
    const targetArea = normalizeAreaScope(cfg.area || act.area || '');
    const value = measureSubset(
      String(cfg.metric),
      unitsFor(targetArea, String(cfg.metric), cfg.prefix),
      String(cfg.prefix || '')
    );
    actionMeasures[String(act.id || '')] = value;
  }

  for (const act of doneEntries) {
    const baseCfg = act.baseline;
    const defMeta = defaultMetricForAction(act.action);
    const metric = String(baseCfg.metric);
    const unit = String(baseCfg.unit || defMeta.unit);
    const label = String(baseCfg.label || defMeta.label);
    const targetArea = normalizeAreaScope(baseCfg.area || act.area || '');
    const prefix = String(baseCfg.prefix || '');
    const appliedIso = String(baseCfg.appliedAt || act.completedAt || act.updatedAt || '');
    const appliedMs = parseBoardTimeMs(appliedIso);
    const priorSet = new Set(
      (Array.isArray(baseCfg.mergedPrsAtApply) ? baseCfg.mergedPrsAtApply : [])
        .map((n) => Number(n))
        .filter((n) => n > 0)
    );

    const matchingUnits = unitsFor(targetArea, metric, prefix);
    const isPrior = (u) =>
      priorSet.has(u.pr) || (appliedMs > 0 && u.mergedAtMs > 0 && u.mergedAtMs <= appliedMs);
    const priorUnits = matchingUnits.filter(isPrior);
    const laterUnits = matchingUnits.filter((u) => !isPrior(u));

    const stored =
      typeof baseCfg.value === 'number' && Number.isFinite(baseCfg.value)
        ? Math.round(baseCfg.value * 10) / 10
        : null;
    // A record from before the value was stored: the same measure over the pull requests
    // that were merged when the fix was applied.
    const baselineValue = stored !== null ? stored : measureSubset(metric, priorUnits, prefix);

    const areaLabel = targetArea || (prefix ? `${prefix}/**` : 'repo-wide');
    const laterCount = laterUnits.length;
    const common = {
      id: String(act.id || ''),
      action: String(act.action || ''),
      key: String(act.key || ''),
      area: areaLabel,
      link: String(act.link || ''),
      metric,
      label,
      unit,
      baselineValue,
      afterValue: null,
      delta: null,
      moved: null,
      laterMergedPrs: laterCount,
      requiredMergedPrs: minMergedPrs,
    };
    const measuredAfter = laterCount >= minMergedPrs ? measureSubset(metric, laterUnits, prefix) : null;
    let effectObj;
    if (baselineValue === null || !Number.isFinite(baselineValue)) {
      effectObj = {
        ...common,
        status: 'no_baseline',
        summary: `No measure was on record for ${areaLabel} when this fix was applied, so its effect cannot be checked.`,
      };
    } else if (laterCount < minMergedPrs) {
      effectObj = {
        ...common,
        status: 'waiting',
        summary: `Waiting for ${minMergedPrs - laterCount} more merged PR(s) in ${areaLabel} (${laterCount}/${minMergedPrs} since fix).`,
      };
    } else if (measuredAfter === null && escapeRateUnknown && metric === 'area_escape_rate_pct') {
      effectObj = {
        ...common,
        status: 'waiting',
        summary: `The escape rate is not known yet, so the effect of this fix cannot be checked. Run "${ESCAPE_SWEEP_COMMAND}".`,
      };
    } else if (measuredAfter === null) {
      effectObj = {
        ...common,
        status: 'waiting',
        summary: `${laterCount} PR(s) merged in ${areaLabel} since the fix, but none of them has this measure on record yet.`,
      };
    } else if (baselineValue === 0 && measuredAfter === 0) {
      effectObj = {
        ...common,
        afterValue: 0,
        delta: 0,
        status: 'held_at_zero',
        summary: `Stayed at 0${unit} across ${laterCount} later merged PRs in ${areaLabel}. It was already 0${unit} when the fix was applied, so it could not go lower.`,
      };
    } else {
      const moved = measuredAfter < baselineValue;
      effectObj = {
        ...common,
        afterValue: measuredAfter,
        delta: Math.round((measuredAfter - baselineValue) * 10) / 10,
        moved,
        status: moved ? 'improved' : 'did_not_move',
        summary: moved
          ? `Moved: ${baselineValue}${unit} → ${measuredAfter}${unit} across ${laterCount} later merged PRs in ${areaLabel}.`
          : `Did not move: ${baselineValue}${unit} → ${measuredAfter}${unit} across ${laterCount} later merged PRs in ${areaLabel}.`,
      };
    }
    effectsById.set(String(act.id || ''), effectObj);
    actionEffects.push(effectObj);
  }

  const orderRank = { did_not_move: 0, improved: 1, held_at_zero: 2, waiting: 3, no_baseline: 4 };
  actionEffects.sort(
    (a, b) => (orderRank[a.status] ?? 9) - (orderRank[b.status] ?? 9) || a.id.localeCompare(b.id)
  );
  return { effectsById, actionEffects, actionMeasures };
}

function buildOperatorBrief({
  pitfallCandidates,
  singlePrBlips,
  gate2Churn,
  pitfallHealth,
  areaLabelCoverage,
  latencyBottlenecks,
  latencyResolved,
  scopedGateBlindSpots,
  slowGate,
  undistilledEscapes,
  promotedSet = new Set(),
  operatorActions = {},
  effectsById = new Map(),
}) {
  const cards = [];
  const add = (tierKey, score, card) => {
    const tier = BRIEF_TIERS[tierKey];
    // A card with only text to act on is sent to the Coordinator as a directive.
    const operatorAction =
      card.operatorAction ||
      (tierKey !== 'do_not' && !card.noSend
        ? {
            action: 'apply_brief_card',
            cardId: card.id,
            title: card.title,
            evidence: card.evidence,
            text: card.action,
          }
        : null);
    const { noSend, ...rest } = card;
    const slotKey = operatorAction
      ? `${operatorAction.action}::${
          resolveScorecardActionItemKey(operatorAction.action, operatorAction) || card.id
        }`
      : '';
    const actRec =
      (slotKey && operatorActions?.[slotKey]) ||
      operatorActions?.[`apply_brief_card::${card.id}`] ||
      null;
    const actionState = actRec ? buildActionStateView(actRec, effectsById.get(actRec.id) || null) : null;
    const isActedOrPending = actionState
      ? actionState.state === 'requested' ||
        actionState.state === 'acknowledged' ||
        actionState.state === 'done'
      : promotedSet.has(`brief:${card.id}`);
    cards.push({
      tierKey,
      tier: tier.tier,
      tierLabel: tier.label,
      score,
      panel: '',
      buttonLabel: operatorAction ? '📨 Send to Coordinator' : '',
      requested: isActedOrPending,
      actionState,
      ...rest,
      operatorAction,
    });
  };
  const bloated = pitfallHealth?.status === 'bloated';

  // One card per scoped gate, however many tests it skips.
  const spotsByPattern = new Map();
  for (const spot of scopedGateBlindSpots || []) {
    const key = String(spot.pattern || '');
    if (!spotsByPattern.has(key)) spotsByPattern.set(key, []);
    spotsByPattern.get(key).push(spot);
  }
  for (const [pattern, spots] of [...spotsByPattern.entries()].slice(0, 2)) {
    const first = spots[0];
    const files = spots.map((sp) => sp.test_file);
    const shown = files.slice(0, 3).join(', ');
    const more = files.length > 3 ? ` (+${files.length - 3} more)` : '';
    add('deterministic_check', 95, {
      id: `blind_spot:${pattern}`,
      title:
        spots.length === 1
          ? `Scoped gate "${pattern}" skips a test that reads ${first.prefix}/`
          : `Scoped gate "${pattern}" skips ${spots.length} tests that read ${first.prefix}/`,
      evidence:
        spots.length === 1
          ? `${first.test_file} reads ${first.prefix}/ (${first.reference}), but the scoped command "${snippet(first.command, 70)}" does not run it.`
          : `${shown}${more} read ${first.prefix}/, but the scoped command "${snippet(first.command, 70)}" runs none of them.`,
      action:
        spots.length === 1
          ? first.fix
          : `Extend scoped_gates["${pattern}"] so it also runs: ${shown}${more}.`,
      impact: 'A change under that path can no longer pass the local gate while breaking these tests; the fix adds seconds, not minutes.',
      risk: 'Dropping the scoped gate would also close the gap, but every small change would pay for the full suite again.',
      testFiles: files,
    });
  }

  for (const c of pitfallCandidates || []) {
    const evidenceText = (c.evidence || []).map((e) => `${e.ref}: ${e.text}`).join(' | ');
    // Items that still need analysis, or are blocked, are listed in their panel only.
    if (c.rec && c.rec.verdict !== 'do') continue;
    const lintable = c.rec ? c.rec.actionKey === 'graduate_pitfall' : Boolean(c.lintable);
    const saw = `${c.prCount} separate PRs in ${c.area} bounced for ${c.originLabel || c.origin}${
      evidenceText ? `: ${evidenceText}` : '.'
    }`;
    if (lintable) {
      add('deterministic_check', 80 + c.prCount, {
        id: `check:${c.key}`,
        title: `Turn the repeated ${c.area} ${c.origin} finding into a fast check`,
        evidence: saw,
        action: 'Write a script or lint rule that fails in under 5 seconds on this mistake, and add it to verify-gate (use "Graduate to Deterministic Check").',
        impact: 'The mistake is caught on every commit before review, at no cost in worker prompt size.',
        risk: 'A prose rule would depend on every worker reading and applying it, and it makes every prompt longer.',
        candidateKey: c.key,
        issues: c.issues,
        prs: c.prs,
        panel: 'pitfalls',
        buttonLabel: '🛡 Graduate to Check',
        operatorAction: {
          action: 'graduate_pitfall',
          key: c.key,
          area: c.area,
          origin: c.origin,
          issues: c.issues,
        },
      });
    } else if (!bloated) {
      add('pitfall_rule', 55 + c.prCount, {
        id: `rule:${c.key}`,
        title: `Add one compact ${c.area} rule for the repeated ${c.origin} finding`,
        evidence: saw,
        action: `Promote one short [${String(c.area).replace(/^inferred:/, 'area:')}] bullet that names the missed case.`,
        impact: `Workers on ${c.area} tickets see it at Gate 1; other tickets do not pay for it.`,
        risk: 'This pattern needs judgment, so a script cannot check it. Keep the bullet to one line so the file stays in budget.',
        candidateKey: c.key,
        issues: c.issues,
        prs: c.prs,
        panel: 'pitfalls',
        buttonLabel: '📌 Append Pitfall Rule',
        operatorAction: {
          action: 'promote_pitfall',
          key: c.key,
          area: c.area,
          origin: c.origin,
          ruleText: c.suggestedRule,
          issues: c.issues,
        },
      });
    }
  }

  if (gate2Churn?.detected) {
    const kind = gate2Churn.recommendationKind;
    const cleanCount = gate2Churn.evaluated - gate2Churn.churned;
    const reasonTxt = (gate2Churn.reasons || []).map((r) => `#${r.issue}: ${r.text}`).join(' | ');
    const needed = `${gate2Churn.churned} of ${gate2Churn.evaluated} tickets needed test changes${
      gate2Churn.topOriginLabel ? ` (most common: ${gate2Churn.topOriginLabel})` : ''
    }`;
    const noFinding =
      gate2Churn.changeRequests > 0
        ? `None of the ${gate2Churn.changeRequests} change request${
            gate2Churn.changeRequests === 1 ? '' : 's'
          } on record names a finding`
        : 'No change request on record names a finding';
    add(kind === 'hygiene_check' ? 'deterministic_check' : kind === 'checklist' ? 'pitfall_rule' : 'wave_config', 70, {
      id: 'gate2_churn',
      title: `Only ${gate2Churn.gate2CleanPct}% of tickets left Gate 2 test review with no change requested (${cleanCount} of ${gate2Churn.evaluated})`,
      evidence: `${needed}. ${reasonTxt || `${noFinding}.`}`,
      action:
        kind === 'none'
          ? 'There is nothing on record to turn into a rule yet. Have the test reviewer record one sentence naming the finding, and its test category, with every change request.'
          : gate2Churn.recommendation,
      impact:
        kind === 'none'
          ? 'With the findings on record, the next look at this figure can say what to fix.'
          : 'Each avoided Gate 2 round saves a full test-review turn before any code is written.',
      risk:
        kind === 'hygiene_check'
          ? 'A checklist bullet would help less: this kind of mistake is mechanical and a script catches it every time.'
          : kind === 'checklist'
          ? 'A script cannot judge whether a test covers the right case; a long checklist would be skimmed, so keep it to one bullet.'
          : 'A rule written without a recorded finding would be a guess.',
      issues: gate2Churn.issues,
    });
  }

  for (const b of latencyBottlenecks || []) {
    if (b.rec && b.rec.verdict !== 'do') continue;
    if (b.kind === 'SCOPED_VERIFY_GATE') {
      add('wave_config', 60, {
        id: b.key,
        title: b.title,
        evidence: `${b.ticketCount} ticket(s) that only touched ${b.prefix}/ spent a median of ${b.medianMinutes}m in the local gate (p90 ${b.p90Minutes}m, n=${b.sampleCount}).`,
        action: `Add a scoped_gates entry for "${b.prefix}/**" that runs only the checks those files need, and keep "max_parallel_gates": "auto".`,
        impact: 'Small changes under that path finish the local gate in a fraction of the time.',
        risk: 'Check "coord_cli.py audit-ci-parity" afterwards: a scoped gate must still run any test elsewhere that reads those files.',
        issues: b.issues,
        panel: 'latency',
        buttonLabel: '⚡ Propose Scoped Gate',
        operatorAction: {
          action: 'propose_scoped_gate',
          key: b.key,
          prefix: b.prefix,
          medianMinutes: b.medianMinutes,
          p90Minutes: b.p90Minutes,
          sampleCount: b.sampleCount,
          issues: b.issues,
        },
      });
    }
  }

  if (areaLabelCoverage?.needsLabels) {
    add('wave_config', 50, {
      id: 'area_labels',
      title: `${areaLabelCoverage.unlabeledPct}% of tracked tickets have no area:* label`,
      evidence: `${areaLabelCoverage.unlabeled} of ${areaLabelCoverage.total} tickets are grouped by a guess from their files.`,
      action: 'Run "coord_cli.py label-areas --json" to see proposed labels, then "--apply" to add them.',
      impact: 'Pitfall rules, bundles, and this Scorecard group by real subsystems, and workers get only the rules for their area.',
      risk: 'Guessed areas are good enough to read trends, but too rough to scope rules that workers must follow.',
    });
  }

  if (undistilledEscapes > 0 && !bloated) {
    add('pitfall_rule', 58, {
      id: 'undistilled_escapes',
      title: `${undistilledEscapes} human review catch(es) not yet turned into a guard`,
      evidence: 'A person found a problem after the adversarial review passed, and the lesson is not recorded yet.',
      action: 'Open "Captured Human Review Escapes" and distill each one into a test, a fast check, or one [area:*] bullet.',
      impact: 'The same miss is caught before a person has to find it again.',
      risk: 'Leaving these as chat history means the next reviewer model repeats the miss.',
      panel: 'humanEscapes',
      noSend: true,
    });
  }

  if (bloated) {
    add('do_not', 90, {
      id: 'pitfalls_bloated',
      title: 'Do NOT add more prose to review-pitfalls.md until it is compacted',
      evidence: `The file has ${pitfallHealth.bulletCount} bullets and ${Math.round(pitfallHealth.byteSize / 1024)} KiB (budget: ${pitfallHealth.maxBullets} bullets, ${Math.round(pitfallHealth.maxBytes / 1024)} KiB; about ${pitfallHealth.approxTokens} tokens in every worker prompt).${
        pitfallHealth.untaggedBullets ? ` ${pitfallHealth.untaggedBullets} bullets have no [area:*] tag.` : ''
      }`,
      action: 'Use "Compact & Graduate Pitfalls": move anything a script can check into tests or checks, delete one-off PR stories that tests already cover, and tag what remains.',
      impact: `Back under ${pitfallHealth.maxBullets} bullets and ${Math.round(pitfallHealth.targetBytes / 1024)} KiB, real rules stop being buried and every prompt gets shorter.`,
      risk: 'Each extra bullet is read on every ticket; past the budget, workers skim and the rules that matter are missed.',
      actionKey: 'compact_pitfalls',
      buttonLabel: '🧹 Compact & Graduate Pitfalls',
      operatorAction: { action: 'compact_pitfalls' },
    });
  }

  for (const blip of (singlePrBlips || []).slice(0, 1)) {
    add('do_not', 45, {
      id: `blip:${blip.key}`,
      title: `Do NOT promote the ${blip.area} ${blip.origin} bounce: it is one PR`,
      evidence: `PR #${blip.prs[0]} closes ${blip.issues.length} tickets (${blip.issues.map((i) => `#${i}`).join(', ')}) and bounced once.`,
      action: 'Leave it. Promote only when a second, separate PR bounces for the same reason.',
      impact: 'Keeps one-off events out of the pitfalls file and out of every later prompt.',
      risk: 'Counting tickets, not PRs, would make a single bundle look like a repeating pattern.',
      issues: blip.issues,
      prs: blip.prs,
      panel: 'pitfalls',
    });
  }

  for (const r of (latencyResolved || []).slice(0, 1)) {
    add('do_not', 40, {
      id: `stale:${r.key}`,
      title: `Do NOT act on the ${r.prefix}/ gate latency: it is already fixed`,
      evidence: `Older tickets took a median of ${r.medianMinutes}m in the local gate (p90 ${r.p90Minutes}m, n=${r.sampleCount}); the last ${r.recentRuns} passing runs under the scoped gate have a median of ${r.recentMedianMinutes}m.`,
      action: 'No change needed. The older figure ages out of the "Last 20 Tickets" window.',
      impact: 'Avoids re-tuning a gate that is already fast.',
      risk: 'Acting on an old figure would spend time on a problem that no longer exists.',
      panel: 'latency',
    });
  }

  if (slowGate) {
    add('do_not', 35, {
      id: 'slow_default_gate',
      title: 'Do NOT add slow suites to the default verify-gate',
      evidence: `The per-commit gate command already takes a median of ${slowGate.medianSeconds}s (p90 ${slowGate.p90Seconds}s, n=${slowGate.runs}) over its last passing runs.`,
      action: 'Keep suites that take over 60 seconds (full browser or simulator end-to-end runs, for example) out of gate_command. Run them through path_gates for the files that need them, or once before the PR is marked ready.',
      impact: 'Every commit keeps a short feedback loop, and the slow suite still runs where it can fail.',
      risk: 'A slow default gate is paid on every commit by every worker, and it queues behind the gate slots.',
    });
  }

  cards.sort((a, b) => a.tier - b.tier || b.score - a.score);
  const doNots = cards.filter((c) => c.tierKey === 'do_not');
  const dos = cards.filter((c) => c.tierKey !== 'do_not');
  // Up to five cards: the strongest actions first, with room kept for up to two "do not"s.
  const reserved = Math.min(2, doNots.length);
  const pickedDos = dos.slice(0, 5 - reserved);
  const picked = [...pickedDos, ...doNots.slice(0, 5 - pickedDos.length)];
  return picked.map(({ score, ...card }, idx) => ({ rank: idx + 1, ...card }));
}

// ---------------------------------------------------------------------------
// Step times, built from the times written in the runtime records
// ---------------------------------------------------------------------------

const roundTo1 = (n) => Math.round(n * 10) / 10;

// The value at fraction q (0 to 1) of a sorted list, with linear interpolation between ranks.
function quantileOfSorted(sorted, q) {
  if (sorted.length === 0) return 0;
  const rank = (sorted.length - 1) * q;
  const lo = Math.floor(rank);
  const hi = Math.min(lo + 1, sorted.length - 1);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (rank - lo);
}

// Median, p90 and sample size of a list of numbers. The two figures are rounded to one
// decimal place. An empty list gives zeros. A value that is not a finite number is left out.
export function medianP90(values) {
  const sorted = (Array.isArray(values) ? values : [])
    .filter((v) => typeof v === 'number' && Number.isFinite(v))
    .sort((a, b) => a - b);
  return {
    median: roundTo1(quantileOfSorted(sorted, 0.5)),
    p90: roundTo1(quantileOfSorted(sorted, 0.9)),
    n: sorted.length,
  };
}

export const DEFAULT_ACTIVITY_WINDOW_MINUTES = 60;
// The longest a local gate run is taken to last, when the project sets no limit of its own.
export const DEFAULT_GATE_TIMEOUT_SECONDS = 900;

// A setting that must be a finite number above zero, given as a number or as text that is
// one. Anything else gives the fallback.
function positiveNumberOr(value, fallback) {
  const n =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
      ? Number(value)
      : NaN;
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// Every step of a ticket's life that the records can time, in pipeline order. A "human"
// step is time spent waiting for a person; it is never counted as worker time. `bucket`
// is the kind of work a worker step's time counts as.
export const STEP_DEFS = [
  { key: 'write_tests', label: 'Write the failing tests', gate: 2, kind: 'worker', bucket: 'dev' },
  { key: 'test_verdict', label: 'Test review verdict', gate: 2, kind: 'worker', bucket: 'reviewer' },
  { key: 'test_fix', label: 'Fix tests after test review', gate: 2, kind: 'worker', bucket: 'dev' },
  { key: 'build', label: 'Build to draft PR', gate: 3, kind: 'worker', bucket: 'dev' },
  { key: 'first_adv_verdict', label: 'Draft PR to first adversarial verdict', gate: 4, kind: 'worker', bucket: 'reviewer' },
  { key: 'review_fix', label: 'Fix after adversarial review', gate: 4, kind: 'worker', bucket: 'dev' },
  { key: 're_review', label: 'Re-review after a fix', gate: 4, kind: 'worker', bucket: 'reviewer' },
  { key: 'clean_to_ready', label: 'Clean review to ready for a person', gate: 4, kind: 'worker', bucket: 'ci_settle' },
  { key: 'bounce_fix', label: 'Fix after a bounce', gate: 4, kind: 'worker', bucket: 'dev' },
  { key: 'human_review', label: 'Waiting for a person', gate: 5, kind: 'human', bucket: '' },
  { key: 'loop_ruling', label: 'Coordinator ruling at the round limit', gate: null, kind: 'worker', bucket: 'reviewer' },
];

// Working time by kind of work. Time a local gate was running is its own bucket and is
// taken out of the step it ran in, so the buckets of a ticket add up to its working time.
export const WORK_BUCKETS = [
  { key: 'dev', label: 'Dev Coding & Tests' },
  { key: 'verify_gate', label: 'Local verify-gate' },
  { key: 'reviewer', label: 'Test & Adv Review' },
  { key: 'ci_settle', label: 'Remote CI & Settle' },
];

// The step that each event starts. An event that is not listed here starts no step.
const STEP_STARTED_BY_EVENT = {
  PLAN_APPROVED: 'write_tests',
  RED_TESTS_READY: 'test_verdict',
  TESTS_CHANGES_NEEDED: 'test_fix',
  TESTS_APPROVED: 'build',
  DRAFT_PR_OPEN: 'first_adv_verdict',
  ADV_CHANGES_NEEDED: 'review_fix',
  REREVIEW_NEEDED: 're_review',
  BOUNCE_FIXED: 're_review',
  ADV_REVIEW_CLEAN: 'clean_to_ready',
  BOUNCE: 'bounce_fix',
  TAKEOVER: 'human_review',
  LOCAL_PRE_PR_READY: 'human_review',
  LOOP_CAP_REACHED: 'loop_ruling',
  // Fast track skips the test gate: the build starts at once.
  FAST_TRACK_APPROVED: 'build',
};
// These events do not end the step that is running. They count as a sign of activity.
const STEP_CARRY_ON_EVENTS = new Set(['LOOP_RESOLVED', 'REVIEW_CONFLICT']);

// Splits one worker step into working time and paused or offline time. The signs of
// activity are the two ends of the step and every mark inside it. A gap between two
// neighbouring signs is working time when it is no longer than the window, or when a gate
// was running for all of it. A longer gap is paused or offline time, whole. `gateMs` is
// the part of the working time during which a gate was running.
function splitWorkerStep(startMs, endMs, marks, runs, windowMs) {
  const signs = new Set([startMs, endMs]);
  for (const ms of marks) {
    if (ms > startMs && ms < endMs) signs.add(ms);
  }
  for (const [runStart, runEnd] of runs) {
    if (runStart > startMs && runStart < endMs) signs.add(runStart);
    if (runEnd > startMs && runEnd < endMs) signs.add(runEnd);
  }
  const sorted = [...signs].sort((a, b) => a - b);
  let activeMs = 0;
  let pausedMs = 0;
  let gateMs = 0;
  for (let i = 1; i < sorted.length; i++) {
    const from = sorted[i - 1];
    const to = sorted[i];
    const gap = to - from;
    const gateWasRunning = runs.some(([runStart, runEnd]) => runStart <= from && runEnd >= to);
    if (gateWasRunning) gateMs += gap;
    if (gap <= windowMs || gateWasRunning) activeMs += gap;
    else pausedMs += gap;
  }
  return { activeMs, pausedMs, gateMs };
}

// Times every finished step of every ticket from the runtime records alone:
// - `transitions`: event records with `ts`, `seq`, `issue` and `event`;
// - `gateReceipts`: local gate runs with `ts` (the end), `issue` and `duration_seconds`;
// - `boardMsgs`: board messages that name an `issue` and carry a `time`.
// Per ticket, events are put in time order (then `seq`). The stretch from one event to
// the next is one step, named by the event it starts from, and it counts only when both
// ends are events. Steps do not overlap, so no minute is counted twice.
// `skippedEvents` counts the event rows that had no usable time and were left out.
export function computeStepTimes({
  transitions = [],
  gateReceipts = [],
  boardMsgs = [],
  windowMinutes = DEFAULT_ACTIVITY_WINDOW_MINUTES,
  gateTimeoutSeconds = DEFAULT_GATE_TIMEOUT_SECONDS,
} = {}) {
  const activityWindowMinutes = positiveNumberOr(windowMinutes, DEFAULT_ACTIVITY_WINDOW_MINUTES);
  const windowMs = activityWindowMinutes * 60_000;
  // A receipt is a sign of activity only up to the gate time limit: one that claims a run
  // of days must not turn days into working time.
  const maxRunSeconds = positiveNumberOr(gateTimeoutSeconds, DEFAULT_GATE_TIMEOUT_SECONDS);

  const eventsByIssue = new Map();
  let skippedEvents = 0;
  (Array.isArray(transitions) ? transitions : []).forEach((tr, idx) => {
    if (!tr || typeof tr.event !== 'string') return;
    const issue = Number(tr.issue);
    if (!(issue > 0)) return;
    // `tsMissing` marks an archived row that had no time of its own.
    const ms = tr.tsMissing ? 0 : parseBoardTimeMs(tr.ts);
    if (!(ms > 0)) {
      skippedEvents += 1;
      return;
    }
    if (!eventsByIssue.has(issue)) eventsByIssue.set(issue, []);
    eventsByIssue
      .get(issue)
      .push({ ms, seq: Number(tr.seq) || 0, idx, event: tr.event.trim().toUpperCase() });
  });

  const runsByIssue = new Map();
  for (const rec of Array.isArray(gateReceipts) ? gateReceipts : []) {
    if (!rec) continue;
    const issue = Number(rec.issue);
    const endMs = Number(rec.tsMs) > 0 ? Number(rec.tsMs) : parseBoardTimeMs(rec.ts);
    if (!(issue > 0) || !(endMs > 0) || !eventsByIssue.has(issue)) continue;
    const seconds = Math.min(
      maxRunSeconds,
      Math.max(0, Number(rec.durationSeconds ?? rec.duration_seconds ?? 0) || 0)
    );
    if (!runsByIssue.has(issue)) runsByIssue.set(issue, []);
    runsByIssue.get(issue).push([endMs - seconds * 1000, endMs]);
  }
  const marksByIssue = new Map();
  for (const msg of Array.isArray(boardMsgs) ? boardMsgs : []) {
    if (!msg) continue;
    const issue = Number(msg.issue);
    if (!(issue > 0) || !eventsByIssue.has(issue)) continue;
    const ms = parseBoardTimeMs(msg.time || msg.ts);
    if (!(ms > 0)) continue;
    if (!marksByIssue.has(issue)) marksByIssue.set(issue, []);
    marksByIssue.get(issue).push(ms);
  }

  const stepDefByKey = new Map(STEP_DEFS.map((d) => [d.key, d]));
  const stepTotals = new Map(
    STEP_DEFS.map((d) => [d.key, { stepCount: 0, samplesMin: [], pausedMs: 0, pausedCount: 0 }])
  );
  const tickets = [];

  for (const [issue, allEvents] of eventsByIssue.entries()) {
    // A plan approval in the same second as a fast-track approval is the same decision:
    // the build starts there, whichever of the two rows comes first.
    const fastTrackSeconds = new Set(
      allEvents
        .filter((ev) => ev.event === 'FAST_TRACK_APPROVED')
        .map((ev) => Math.floor(ev.ms / 1000))
    );
    const events = allEvents.filter(
      (ev) => !(ev.event === 'PLAN_APPROVED' && fastTrackSeconds.has(Math.floor(ev.ms / 1000)))
    );
    events.sort((a, b) => a.ms - b.ms || a.seq - b.seq || a.idx - b.idx);
    const runs = runsByIssue.get(issue) || [];
    const marks = marksByIssue.get(issue) || [];
    const ticket = {
      issue,
      merged: false,
      firstEventMs: events[0].ms,
      lastEventMs: events[events.length - 1].ms,
      workerStepCount: 0,
      humanStepCount: 0,
      workingMs: 0,
      pausedMs: 0,
      humanMs: 0,
      gateMs: {},
      bucketMs: Object.fromEntries(WORK_BUCKETS.map((b) => [b.key, 0])),
    };

    // Adds one finished stretch to the figures of the step it belongs to.
    const record = (key, startMs, endMs, stepMarks) => {
      const def = stepDefByKey.get(key);
      const totals = stepTotals.get(key);
      const lengthMs = endMs - startMs;
      totals.stepCount += 1;
      if (def.kind === 'human') {
        ticket.humanStepCount += 1;
        ticket.humanMs += lengthMs;
        if (lengthMs > 0) totals.samplesMin.push(lengthMs / 60_000);
        return;
      }
      const { activeMs, pausedMs, gateMs } = splitWorkerStep(
        startMs,
        endMs,
        [...marks, ...stepMarks],
        runs,
        windowMs
      );
      ticket.workerStepCount += 1;
      ticket.workingMs += activeMs;
      ticket.pausedMs += pausedMs;
      ticket.bucketMs.verify_gate += gateMs;
      ticket.bucketMs[def.bucket] += activeMs - gateMs;
      if (def.gate && activeMs > 0) {
        ticket.gateMs[def.gate] = (ticket.gateMs[def.gate] || 0) + activeMs;
      }
      if (activeMs > 0) totals.samplesMin.push(activeMs / 60_000);
      if (pausedMs > 0) {
        totals.pausedMs += pausedMs;
        totals.pausedCount += 1;
      }
    };

    let running = null; // { key, startMs, marks }
    let beforeRuling = null; // the step a round-limit ruling interrupted
    // After a clean review the ticket either goes on to more work or waits for a person,
    // and only the next real event says which: a merge means a person was awaited. A
    // stretch that a round-limit ruling cut short is held here until that is known.
    let heldClean = [];
    const settleHeldClean = (asHumanWait) => {
      for (const part of heldClean) {
        record(asHumanWait ? 'human_review' : 'clean_to_ready', part.startMs, part.endMs, part.marks);
      }
      heldClean = [];
    };
    const finish = (endMs, endEvent) => {
      if (!running) return;
      if (running.key !== 'clean_to_ready') {
        record(running.key, running.startMs, endMs, running.marks);
      } else if (endEvent === 'LOOP_CAP_REACHED') {
        heldClean.push({ startMs: running.startMs, endMs, marks: running.marks });
      } else {
        const asHumanWait = endEvent === 'MERGED';
        settleHeldClean(asHumanWait);
        record(asHumanWait ? 'human_review' : 'clean_to_ready', running.startMs, endMs, running.marks);
      }
      running = null;
    };
    const start = (key, startMs) => {
      running = { key, startMs, marks: [] };
    };

    for (const ev of events) {
      if (STEP_CARRY_ON_EVENTS.has(ev.event)) {
        if (ev.event === 'LOOP_RESOLVED' && running?.key === 'loop_ruling') {
          // The ruling is over. The step it interrupted carries on from here.
          finish(ev.ms, ev.event);
          if (beforeRuling) start(beforeRuling, ev.ms);
          beforeRuling = null;
        } else if (running) {
          running.marks.push(ev.ms);
        }
        continue;
      }
      if (ev.event === 'LOOP_CAP_REACHED') {
        if (running && running.key !== 'loop_ruling') beforeRuling = running.key;
        else if (!running) beforeRuling = null;
        finish(ev.ms, ev.event);
        start('loop_ruling', ev.ms);
        continue;
      }
      if (ev.event === 'ADV_REVIEW_CLEAN' && (running?.key === 'clean_to_ready' || heldClean.length)) {
        // A clean review recorded again changes nothing: the same stretch carries on.
        if (running?.key === 'clean_to_ready') {
          running.marks.push(ev.ms);
        } else {
          finish(ev.ms, ev.event);
          beforeRuling = null;
          start('clean_to_ready', ev.ms);
        }
        continue;
      }
      finish(ev.ms, ev.event);
      settleHeldClean(ev.event === 'MERGED');
      beforeRuling = null;
      if (ev.event === 'MERGED') ticket.merged = true;
      const key = STEP_STARTED_BY_EVENT[ev.event];
      if (key) start(key, ev.ms);
    }
    // The records end before anything says a person was awaited: worker time.
    settleHeldClean(false);
    // A step still open after the last event is not finished, so it is not counted.

    const gateMinutes = {};
    for (const [gate, ms] of Object.entries(ticket.gateMs)) gateMinutes[gate] = roundTo1(ms / 60_000);
    const bucketMinutes = {};
    for (const [bucket, ms] of Object.entries(ticket.bucketMs)) {
      bucketMinutes[bucket] = roundTo1(ms / 60_000);
    }
    tickets.push({
      issue,
      merged: ticket.merged,
      firstEventMs: ticket.firstEventMs,
      lastEventMs: ticket.lastEventMs,
      workerStepCount: ticket.workerStepCount,
      humanStepCount: ticket.humanStepCount,
      workingMinutes: roundTo1(ticket.workingMs / 60_000),
      pausedOrOfflineMinutes: roundTo1(ticket.pausedMs / 60_000),
      humanWaitMinutes: roundTo1(ticket.humanMs / 60_000),
      gateMinutes,
      bucketMinutes,
    });
  }
  tickets.sort((a, b) => a.issue - b.issue);

  const steps = STEP_DEFS.map((def) => {
    const totals = stepTotals.get(def.key);
    const stats = medianP90(totals.samplesMin);
    return {
      key: def.key,
      label: def.label,
      gate: def.gate,
      kind: def.kind,
      stepCount: totals.stepCount,
      sampleCount: stats.n,
      medianMinutes: stats.median,
      p90Minutes: stats.p90,
      pausedOrOfflineMinutes: roundTo1(totals.pausedMs / 60_000),
      pausedCount: totals.pausedCount,
    };
  });

  return { activityWindowMinutes, steps, tickets, skippedEvents };
}

// ---------------------------------------------------------------------------
// Review rounds and gate clean rates, from the transition records
// ---------------------------------------------------------------------------

const GATE2_EVENTS = new Set(['PLAN_APPROVED', 'RED_TESTS_READY', 'TESTS_CHANGES_NEEDED', 'TESTS_APPROVED']);
// An event that can only happen after the test gate.
const AFTER_GATE2_EVENTS = new Set([
  'DRAFT_PR_OPEN',
  'ADV_CHANGES_NEEDED',
  'ADV_REVIEW_CLEAN',
  'REREVIEW_NEEDED',
  'LOCAL_PRE_PR_READY',
  'TAKEOVER',
  'BOUNCE',
  'BOUNCE_FIXED',
  'MERGED',
]);
const GATE4_ENTRY_EVENTS = new Set(['DRAFT_PR_OPEN', 'ADV_CHANGES_NEEDED', 'ADV_REVIEW_CLEAN']);
const GATE4_EXIT_EVENTS = new Set(['TAKEOVER', 'LOCAL_PRE_PR_READY', 'MERGED']);
// Rulings and conflicts are not verdicts: they neither add a round nor separate two
// records of the same clean pass.
const ROUND_NEUTRAL_EVENTS = new Set(['LOOP_RESOLVED', 'REVIEW_CONFLICT', 'LOOP_CAP_REACHED']);

// A whole round number carried by a change request in its own `round` field, or 0. A
// number written inside the reason text is not read.
function roundNumberOf(row) {
  const n = row?.round;
  return typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : 0;
}

// Per ticket, what the transition records say about its reviews.
// - A review round is one verdict on record: a request for changes or a clean pass. A
//   clean pass recorded twice in a row counts once. When a change request carries its own
//   round number and that number is higher than the count so far, the number is used.
// - A ticket is in a gate's clean rate only when it reached the gate and left it. It left
//   the test gate clean when no test change was requested, and the adversarial gate clean
//   when no change was requested before its first hand-over or merge.
// - `fastTrack` marks a ticket that skipped the test gate, so callers can leave it out.
export function computeReviewFacts({ transitions = [] } = {}) {
  const eventsByIssue = new Map();
  (Array.isArray(transitions) ? transitions : []).forEach((tr, idx) => {
    if (!tr || typeof tr.event !== 'string') return;
    const issue = Number(tr.issue);
    if (!(issue > 0)) return;
    if (!eventsByIssue.has(issue)) eventsByIssue.set(issue, []);
    eventsByIssue.get(issue).push({
      ms: tr.tsMissing ? 0 : parseBoardTimeMs(tr.ts),
      seq: Number(tr.seq) || 0,
      idx,
      event: tr.event.trim().toUpperCase(),
      row: tr,
    });
  });
  const tickets = [];
  for (const [issue, events] of eventsByIssue.entries()) {
    events.sort((a, b) => a.ms - b.ms || a.seq - b.seq || a.idx - b.idx);
    const facts = {
      issue,
      fastTrack: false,
      testRounds: 0,
      advRounds: 0,
      gate2: { reached: false, left: false, clean: false },
      gate4: { reached: false, left: false, clean: false, bounced: false },
    };
    let lastWasTestApproval = false;
    let lastWasAdvClean = false;
    let testChangesBeforeLeaving = 0;
    let advChangesBeforeLeaving = 0;
    for (const ev of events) {
      const name = ev.event;
      if (name === 'FAST_TRACK_APPROVED') facts.fastTrack = true;

      // Gate 2: reached at its first event, left at the approval or at any later-gate event.
      if (GATE2_EVENTS.has(name)) {
        facts.gate2.reached = true;
        if (name === 'TESTS_CHANGES_NEEDED' && !facts.gate2.left) testChangesBeforeLeaving += 1;
        if (name === 'TESTS_APPROVED') facts.gate2.left = true;
      } else if (facts.gate2.reached && AFTER_GATE2_EVENTS.has(name)) {
        facts.gate2.left = true;
      }

      // Gate 4: reached at the pull request or the first verdict, left at the first
      // hand-over or merge after that.
      if (GATE4_ENTRY_EVENTS.has(name)) facts.gate4.reached = true;
      if (facts.gate4.reached) {
        if (name === 'ADV_CHANGES_NEEDED' && !facts.gate4.left) advChangesBeforeLeaving += 1;
        if (GATE4_EXIT_EVENTS.has(name)) facts.gate4.left = true;
        if (name === 'BOUNCE') facts.gate4.bounced = true;
      }

      // Rounds.
      if (ROUND_NEUTRAL_EVENTS.has(name)) continue;
      if (name === 'ADV_CHANGES_NEEDED') {
        facts.advRounds = Math.max(facts.advRounds + 1, roundNumberOf(ev.row));
      } else if (name === 'ADV_REVIEW_CLEAN' && !lastWasAdvClean) {
        facts.advRounds += 1;
      }
      if (name === 'TESTS_CHANGES_NEEDED') {
        facts.testRounds = Math.max(facts.testRounds + 1, roundNumberOf(ev.row));
      } else if (name === 'TESTS_APPROVED' && !lastWasTestApproval) {
        facts.testRounds += 1;
      }
      lastWasAdvClean = name === 'ADV_REVIEW_CLEAN';
      lastWasTestApproval = name === 'TESTS_APPROVED';
    }
    facts.gate2.clean = facts.gate2.left && testChangesBeforeLeaving === 0;
    facts.gate4.clean = facts.gate4.left && advChangesBeforeLeaving === 0;
    tickets.push(facts);
  }
  tickets.sort((a, b) => a.issue - b.issue);
  return { tickets };
}

// Counts for a group of tickets, from the per-ticket review figures: each clean rate with
// its sample size, and the review rounds as median, p90 and sample size. A rate with no
// sample is unknown (null), never 100% or 0%.
function summarizeReviews(reviews) {
  const rate = (sample, hit, name) => {
    const n = sample.length;
    const count = sample.filter(hit).length;
    return { pct: n ? Math.round((count / n) * 100) : null, [name]: count, n };
  };
  const gate2 = reviews.filter((x) => x.gate2Sample);
  const gate4 = reviews.filter((x) => x.gate4Sample);
  return {
    gate2Clean: rate(gate2, (x) => x.gate2Clean, 'clean'),
    gate4Clean: rate(gate4, (x) => x.gate4Clean, 'clean'),
    bounced: rate(gate4, (x) => x.bounced, 'bounced'),
    advRounds: medianP90(reviews.map((x) => x.advRounds).filter((n) => n > 0)),
    testRounds: medianP90(reviews.map((x) => x.testRounds).filter((n) => n > 0)),
  };
}

const NO_REVIEW_FIGURES = Object.freeze({
  gate2Sample: false,
  gate2Clean: false,
  gate4Sample: false,
  gate4Clean: false,
  bounced: false,
  advRounds: 0,
  testRounds: 0,
});

// How a captured human review was classified. Rows written before classification existed,
// and rows with a value this version does not know, are "unclassified".
const HUMAN_ESCAPE_CLASS_RANK = { escape: 0, follow_up: 1, not_escape: 2, unclassified: 3 };
function humanEscapeClass(row) {
  const cls = String(row?.classification || '');
  return cls === 'escape' || cls === 'follow_up' || cls === 'not_escape' ? cls : 'unclassified';
}

function summarizeUnitTokens(rows = [], mergedKeysByIssue = new Map()) {
  const mergedRows = (Array.isArray(rows) ? rows : []).filter((r) => r && (r.merged || r.gate === 6));
  const rowBaseKey = (r) => {
    if (Number(r.prNumber) > 0) return `pr:${Number(r.prNumber)}`;
    const issue = Number(r.issue);
    const prKeys = [...(mergedKeysByIssue.get(issue) || [])].filter((k) => k.startsWith('pr:'));
    return prKeys.length === 1 ? prKeys[0] : '';
  };

  // Map worker conversations observed on rows with a known PR so a bundled sibling row
  // without prNumber joins the same PR unit instead of splitting or double-counting.
  const convToPr = new Map();
  const unresolvedConvCounts = new Map();
  const ROLE_PRIORITY = { developer: 0, test_reviewer: 1, code_reviewer: 2 };
  const rowWorkerEntries = (r) => {
    const wtu = r.workerTokenUsage && typeof r.workerTokenUsage === 'object' ? r.workerTokenUsage : null;
    if (!wtu) return [];
    const list = [];
    for (const [wKey, rawW] of Object.entries(wtu)) {
      const role = normalizeWorkerRole(rawW?.role || rawW?.kind || rawW?.name || wKey);
      const cid = String(rawW?.conversationId || '').trim();
      if (role && cid) list.push({ role, cid });
    }
    list.sort((a, b) => (ROLE_PRIORITY[a.role] ?? 9) - (ROLE_PRIORITY[b.role] ?? 9));
    return list;
  };

  for (const r of mergedRows) {
    const baseKey = rowBaseKey(r);
    const seenCids = new Set();
    for (const { cid } of rowWorkerEntries(r)) {
      if (seenCids.has(cid)) continue;
      seenCids.add(cid);
      if (baseKey) {
        const prev = convToPr.get(cid);
        if (!prev) convToPr.set(cid, baseKey);
        else if (prev !== baseKey) convToPr.set(cid, 'AMBIGUOUS');
      } else {
        unresolvedConvCounts.set(cid, (unresolvedConvCounts.get(cid) || 0) + 1);
      }
    }
  }

  const unitMap = new Map();
  for (const r of mergedRows) {
    const issue = Number(r.issue);
    let unitKey = rowBaseKey(r);
    if (!unitKey) {
      const entries = rowWorkerEntries(r);
      for (const { cid } of entries) {
        const mapped = convToPr.get(cid);
        if (mapped && mapped !== 'AMBIGUOUS') {
          unitKey = mapped;
          break;
        }
      }
      if (!unitKey) {
        for (const { cid } of entries) {
          if ((unresolvedConvCounts.get(cid) || 0) > 1) {
            unitKey = `conv:${cid}`;
            break;
          }
        }
      }
    }
    if (!unitKey) unitKey = `issue:${issue}`;
    if (!unitMap.has(unitKey)) unitMap.set(unitKey, []);
    unitMap.get(unitKey).push(r);
  }

  const recordedUnits = [];
  for (const unitRows of unitMap.values()) {
    const workersByKey = new Map();
    for (const row of unitRows) {
      const wtu = row.workerTokenUsage && typeof row.workerTokenUsage === 'object' ? row.workerTokenUsage : null;
      if (!wtu) continue;
      for (const [wKey, rawW] of Object.entries(wtu)) {
        const role = normalizeWorkerRole(rawW?.role || rawW?.kind || rawW?.name || wKey);
        const counts = normalizeTokenCounts(rawW);
        if (!role || !counts) continue;
        const dedupKey = String(rawW?.conversationId || wKey || rawW?.name || '');
        if (!dedupKey) continue;
        const merged = mergeWorkerTokenEntry(workersByKey.get(dedupKey) || null, {
          role,
          name: String(rawW?.name || wKey),
          conversationId: String(rawW?.conversationId || ''),
          ...counts,
        });
        if (merged) workersByKey.set(dedupKey, merged);
      }
    }
    if (workersByKey.size === 0) continue;

    const roles = {
      developer: { hasRecord: false, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, uncached_tokens: 0 },
      test_reviewer: { hasRecord: false, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, uncached_tokens: 0 },
      code_reviewer: { hasRecord: false, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, uncached_tokens: 0 },
    };
    let input_tokens = 0;
    let output_tokens = 0;
    let cache_read_tokens = 0;
    for (const w of workersByKey.values()) {
      const bucket = roles[w.role];
      if (!bucket) continue;
      bucket.hasRecord = true;
      bucket.input_tokens += w.input_tokens;
      bucket.output_tokens += w.output_tokens;
      bucket.cache_read_tokens += w.cache_read_tokens;
      bucket.uncached_tokens += w.input_tokens + w.output_tokens;
      input_tokens += w.input_tokens;
      output_tokens += w.output_tokens;
      cache_read_tokens += w.cache_read_tokens;
    }
    recordedUnits.push({
      input_tokens,
      output_tokens,
      cache_read_tokens,
      uncached_tokens: input_tokens + output_tokens,
      roles,
    });
  }

  const roleSummary = (roleKey) => {
    const units = recordedUnits.filter((u) => u.roles[roleKey].hasRecord);
    let inSum = 0;
    let outSum = 0;
    let cacheSum = 0;
    for (const u of units) {
      inSum += u.roles[roleKey].input_tokens;
      outSum += u.roles[roleKey].output_tokens;
      cacheSum += u.roles[roleKey].cache_read_tokens;
    }
    return {
      unitCount: units.length,
      uncached: medianP90(units.map((u) => u.roles[roleKey].uncached_tokens)),
      cacheRead: medianP90(units.map((u) => u.roles[roleKey].cache_read_tokens)),
      input_tokens: inSum,
      output_tokens: outSum,
      cache_read_tokens: cacheSum,
      uncached_tokens: inSum + outSum,
    };
  };

  let totalIn = 0;
  let totalOut = 0;
  let totalCache = 0;
  for (const u of recordedUnits) {
    totalIn += u.input_tokens;
    totalOut += u.output_tokens;
    totalCache += u.cache_read_tokens;
  }

  return {
    mergedUnitCount: unitMap.size,
    recordedUnitCount: recordedUnits.length,
    noRecordCount: unitMap.size - recordedUnits.length,
    uncached: medianP90(recordedUnits.map((u) => u.uncached_tokens)),
    cacheRead: medianP90(recordedUnits.map((u) => u.cache_read_tokens)),
    input: medianP90(recordedUnits.map((u) => u.input_tokens)),
    output: medianP90(recordedUnits.map((u) => u.output_tokens)),
    totals: {
      input_tokens: totalIn,
      output_tokens: totalOut,
      cache_read_tokens: totalCache,
      uncached_tokens: totalIn + totalOut,
    },
    byRole: {
      developer: roleSummary('developer'),
      testReviewer: roleSummary('test_reviewer'),
      codeReviewer: roleSummary('code_reviewer'),
    },
  };
}

function summarizeDaemonTokenBucket(bucket) {
  if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket)) return null;
  let count = 0;
  let input_tokens = 0;
  let output_tokens = 0;
  let cache_read_tokens = 0;
  for (const entry of Object.values(bucket)) {
    const counts = normalizeTokenCounts(entry);
    if (!counts) continue;
    count += 1;
    input_tokens += counts.input_tokens;
    output_tokens += counts.output_tokens;
    cache_read_tokens += counts.cache_read_tokens;
  }
  if (count === 0) return null;
  return {
    known: true,
    input_tokens,
    output_tokens,
    cache_read_tokens,
    uncached_tokens: input_tokens + output_tokens,
  };
}

const GATE_ORDER_PLAN_EVENTS = new Set(['PLAN_APPROVED', 'FAST_TRACK_APPROVED']);
const GATE_ORDER_PR_READY_EVENTS = new Set(['DRAFT_PR_OPEN', 'LOCAL_PRE_PR_READY']);
const GATE4_ADV_REVIEW_EVENTS = new Set([
  'ADV_REVIEW_CLEAN',
  'ADV_CHANGES_NEEDED',
  'REREVIEW_NEEDED',
]);

// Evaluate the 4 gate-order rules for merged units (single tickets or bundled PRs) in the
// chosen window. Bot pull requests (BOT_PR_*) are excluded from checks and denominators,
// and merged units with zero transition records are counted separately as "no record".
function evaluateGateOrderForMergedUnits({
  list = [],
  transitionList = [],
  windowIssues = null,
  windowPrs = new Set(),
  mergedKeysByIssue = new Map(),
} = {}) {
  const seenKeys = new Set();
  const deduped = [];
  (Array.isArray(transitionList) ? transitionList : []).forEach((tr, idx) => {
    if (!tr || typeof tr.event !== 'string') return;
    const rawEvent = tr.event.trim();
    if (!rawEvent) return;
    const ev = rawEvent.toUpperCase();
    const issue = Number(tr.issue) || 0;
    const pr = Number(tr.pr) || 0;
    const seq = Number(tr.seq) || 0;
    const ts = String(tr.ts || '');
    const key =
      seq > 0
        ? `${issue}:${seq}:${ev}:${ts}:${pr}`
        : `idx:${idx}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    deduped.push({
      seq,
      ts,
      ms: tr.tsMissing ? 0 : parseBoardTimeMs(ts) || 0,
      idx,
      issue,
      pr,
      rawEvent,
      ev,
      forced: tr.forced === true,
    });
  });
  deduped.sort((a, b) => a.ms - b.ms || a.seq - b.seq || a.idx - b.idx);

  const rowByIssue = new Map();
  for (const r of list) {
    const iss = Number(r.issue);
    if (iss > 0) rowByIssue.set(iss, r);
  }
  const latestEventByIssue = new Map();
  for (const tr of deduped) {
    if (tr.issue > 0) latestEventByIssue.set(tr.issue, tr.ev);
  }

  const unitMap = new Map();
  const ensureUnit = (unitKey, prNum = 0) => {
    if (!unitMap.has(unitKey)) {
      unitMap.set(unitKey, {
        unitKey,
        pr: prNum > 0 ? prNum : 0,
        issues: new Set(),
        fastTrack: false,
        eventsByKey: new Map(),
      });
    }
    const u = unitMap.get(unitKey);
    if (prNum > 0 && !(u.pr > 0)) u.pr = prNum;
    return u;
  };

  const mergedRows = list.filter((r) => r.merged || r.gate === 6);
  for (const r of mergedRows) {
    const issue = Number(r.issue);
    const rowPr = Number(r.prNumber) > 0 ? Number(r.prNumber) : 0;
    let unitKey = rowPr > 0 ? `pr:${rowPr}` : '';
    let prNum = rowPr;
    if (!unitKey && issue > 0) {
      const prKeys = [...(mergedKeysByIssue.get(issue) || [])].filter((k) => k.startsWith('pr:'));
      if (prKeys.length === 1) {
        unitKey = prKeys[0];
        prNum = Number(unitKey.slice(3)) || 0;
      } else {
        unitKey = `issue:${issue}`;
      }
    }
    if (!unitKey) continue;
    const u = ensureUnit(unitKey, prNum);
    if (issue > 0) u.issues.add(issue);
    if (r.fastTrack) u.fastTrack = true;
  }

  for (const tr of deduped) {
    if (tr.ev !== 'MERGED') continue;
    const issue = tr.issue;
    const pr = tr.pr;
    if (!(issue > 0) && !(pr > 0)) continue;
    if (windowIssues && !windowIssues.has(issue) && !(pr > 0 && windowPrs.has(pr))) continue;
    const row = issue > 0 ? rowByIssue.get(issue) : null;
    if (row && !(row.merged || row.gate === 6) && latestEventByIssue.get(issue) === 'REOPENED') {
      continue;
    }
    const unitKey = pr > 0 ? `pr:${pr}` : `issue:${issue}`;
    const u = ensureUnit(unitKey, pr);
    if (issue > 0) u.issues.add(issue);
  }

  // Link every PR to its issues, and split each issue's transitions into REOPENED cycles so
  // pre-PR events (pr: null) attach cleanly to the PR unit of their cycle.
  const prToIssues = new Map();
  for (const u of unitMap.values()) {
    if (u.pr > 0) {
      if (!prToIssues.has(u.pr)) prToIssues.set(u.pr, new Set());
      for (const iss of u.issues) prToIssues.get(u.pr).add(iss);
    }
  }
  const eventsByIssue = new Map();
  for (const tr of deduped) {
    if (tr.pr > 0 && tr.issue > 0) {
      if (!prToIssues.has(tr.pr)) prToIssues.set(tr.pr, new Set());
      prToIssues.get(tr.pr).add(tr.issue);
    }
    if (tr.issue > 0) {
      if (!eventsByIssue.has(tr.issue)) eventsByIssue.set(tr.issue, []);
      eventsByIssue.get(tr.issue).push(tr);
    }
  }

  const addUnitEvent = (u, tr) => {
    const k = `${tr.idx}:${tr.seq}:${tr.ev}:${tr.issue}:${tr.pr}`;
    if (!u.eventsByKey.has(k)) u.eventsByKey.set(k, tr);
    if (tr.issue > 0) u.issues.add(tr.issue);
  };

  for (const tr of deduped) {
    if (tr.pr > 0) {
      const u = unitMap.get(`pr:${tr.pr}`);
      if (u) addUnitEvent(u, tr);
    }
  }

  for (const [issue, issEvents] of eventsByIssue.entries()) {
    const issUnit = unitMap.get(`issue:${issue}`) || null;
    if (issUnit) {
      for (const tr of issEvents) addUnitEvent(issUnit, tr);
    }
    // Find merged PR units linked to this issue (from transitions or merged ledger rows).
    const linkedPrs = new Set();
    for (const [prNum, issSet] of prToIssues.entries()) {
      if (issSet.has(issue) && unitMap.has(`pr:${prNum}`)) linkedPrs.add(prNum);
    }
    if (linkedPrs.size === 0) continue;

    // Split issue transitions on REOPENED so pr-less events in a cycle attach to that cycle's PR.
    const cycles = [];
    let cur = [];
    for (const tr of issEvents) {
      cur.push(tr);
      if (tr.ev === 'REOPENED') {
        cycles.push(cur);
        cur = [];
      }
    }
    if (cur.length > 0) cycles.push(cur);

    let sawPriorPrCycle = false;
    for (let cycIdx = 0; cycIdx < cycles.length; cycIdx += 1) {
      const cyc = cycles[cycIdx];
      const cycPrs = [...new Set(cyc.map((t) => t.pr).filter((p) => p > 0))];
      let targetPrs = cycPrs.filter((p) => unitMap.has(`pr:${p}`));
      if (targetPrs.length === 0 && cycIdx === 0 && cycPrs.length === 0 && !sawPriorPrCycle && linkedPrs.size === 1) {
        targetPrs = [...linkedPrs];
      }
      if (cycPrs.length > 0) sawPriorPrCycle = true;
      if (targetPrs.length === 0) continue;
      for (const tr of cyc) {
        if (tr.pr > 0) continue;
        // Attach pre-PR (pr: null) or REOPENED events to the cycle's PR(s).
        for (const prNum of targetPrs) {
          const u = unitMap.get(`pr:${prNum}`);
          if (u) addUnitEvent(u, tr);
        }
      }
    }
  }

  let checkedUnits = 0;
  let violationUnits = 0;
  let noRecordUnits = 0;
  let botPrExcluded = 0;
  const violationsRaw = [];

  for (const u of unitMap.values()) {
    const events = [...u.eventsByKey.values()].sort(
      (a, b) => a.ms - b.ms || a.seq - b.seq || a.idx - b.idx
    );
    if (events.length === 0) {
      noRecordUnits += 1;
      continue;
    }
    if (events.some((e) => e.ev.startsWith('BOT_PR_'))) {
      botPrExcluded += 1;
      continue;
    }
    checkedUnits += 1;

    const cycles = [];
    let cur = [];
    for (const e of events) {
      if (e.ev === 'REOPENED') {
        cycles.push({ events: cur, reopenedAfter: true });
        cur = [];
      } else {
        cur.push(e);
      }
    }
    if (cur.length > 0 || cycles.length === 0) {
      // A trailing cycle after REOPENED with no MERGED event yet is still in progress.
      if (cycles.length === 0 || cur.some((e) => e.ev === 'MERGED')) {
        cycles.push({ events: cur, reopenedAfter: false });
      }
    }

    const failedRuleMap = new Map();
    const noteFailure = (rule, code, label, detail) => {
      if (!failedRuleMap.has(rule)) {
        failedRuleMap.set(rule, { rule, code, label, detail });
      }
    };

    for (const cyc of cycles) {
      const evs = cyc.events;
      if (evs.length === 0) continue;

      // Rule 1: PLAN_APPROVED or FAST_TRACK_APPROVED comes first.
      const firstPlanIdx = evs.findIndex((e) => GATE_ORDER_PLAN_EVENTS.has(e.ev));
      if (firstPlanIdx === -1) {
        noteFailure(
          1,
          'PLAN_FIRST',
          'Rule 1: Plan approved first',
          'Missing PLAN_APPROVED or FAST_TRACK_APPROVED'
        );
      } else if (firstPlanIdx > 0) {
        noteFailure(
          1,
          'PLAN_FIRST',
          'Rule 1: Plan approved first',
          `${evs[0].rawEvent} recorded before ${evs[firstPlanIdx].rawEvent}`
        );
      }

      // Rule 2: TESTS_APPROVED comes ahead of DRAFT_PR_OPEN and LOCAL_PRE_PR_READY (unless fast-tracked).
      const isFastTrack = u.fastTrack || evs.some((e) => e.ev === 'FAST_TRACK_APPROVED');
      if (!isFastTrack) {
        const firstTestsIdx = evs.findIndex((e) => e.ev === 'TESTS_APPROVED');
        const firstPrReadyIdx = evs.findIndex((e) => GATE_ORDER_PR_READY_EVENTS.has(e.ev));
        if (firstTestsIdx === -1) {
          noteFailure(
            2,
            'TESTS_BEFORE_PR',
            'Rule 2: Tests approved before PR',
            firstPrReadyIdx >= 0
              ? `Missing TESTS_APPROVED before ${evs[firstPrReadyIdx].rawEvent}`
              : 'Missing TESTS_APPROVED'
          );
        } else if (firstPrReadyIdx !== -1 && firstPrReadyIdx < firstTestsIdx) {
          noteFailure(
            2,
            'TESTS_BEFORE_PR',
            'Rule 2: Tests approved before PR',
            `${evs[firstPrReadyIdx].rawEvent} recorded before TESTS_APPROVED`
          );
        }
      }

      // Rule 3: ADV_REVIEW_CLEAN comes ahead of TAKEOVER, unless TAKEOVER was forced (forced: true).
      let sawAdvClean = false;
      let sawForcedTakeover = false;
      let badTakeover = null;
      for (const e of evs) {
        if (e.ev === 'ADV_REVIEW_CLEAN') sawAdvClean = true;
        else if (e.ev === 'TAKEOVER') {
          if (e.forced) sawForcedTakeover = true;
          else if (!sawAdvClean && !badTakeover) badTakeover = e;
        }
      }
      if (badTakeover) {
        noteFailure(
          3,
          'ADV_BEFORE_TAKEOVER',
          'Rule 3: Adversarial clean before takeover',
          'Non-forced TAKEOVER recorded without prior ADV_REVIEW_CLEAN'
        );
      } else if (!sawAdvClean && !sawForcedTakeover) {
        noteFailure(
          3,
          'ADV_BEFORE_TAKEOVER',
          'Rule 3: Adversarial clean before takeover',
          'Missing ADV_REVIEW_CLEAN (no forced TAKEOVER)'
        );
      }

      // Rule 4: MERGED comes last, unless REOPENED follows it.
      const firstMergedIdx = evs.findIndex((e) => e.ev === 'MERGED');
      if (firstMergedIdx === -1) {
        noteFailure(4, 'MERGED_LAST', 'Rule 4: MERGED comes last', 'Missing MERGED event');
      } else {
        const afterMerged = evs.slice(firstMergedIdx + 1).find((e) => e.ev !== 'MERGED');
        if (afterMerged) {
          noteFailure(
            4,
            'MERGED_LAST',
            'Rule 4: MERGED comes last',
            `${afterMerged.rawEvent} recorded after MERGED without REOPENED`
          );
        }
      }
    }

    if (failedRuleMap.size > 0) {
      violationUnits += 1;
      const issues = [...u.issues].filter((n) => n > 0).sort((a, b) => a - b);
      const lastEv = events[events.length - 1];
      violationsRaw.push({
        unitKey: u.unitKey,
        pr: u.pr || 0,
        issues,
        primaryIssue: issues[0] || 0,
        failedRules: [...failedRuleMap.values()].sort((a, b) => a.rule - b.rule),
        events: events.map((e) => ({
          ts: e.ts,
          issue: e.issue,
          pr: e.pr || null,
          event: e.rawEvent,
          ...(e.forced ? { forced: true } : {}),
        })),
        eventNames: events.map((e) => e.rawEvent),
        _lastMs: lastEv?.ms || 0,
        _lastSeq: lastEv?.seq || 0,
      });
    }
  }

  violationsRaw.sort(
    (a, b) =>
      b._lastMs - a._lastMs ||
      b._lastSeq - a._lastSeq ||
      a.primaryIssue - b.primaryIssue ||
      a.pr - b.pr
  );
  const gateOrderViolations = violationsRaw.map(({ _lastMs, _lastSeq, ...item }) => item);

  return {
    gateOrder: {
      checkedUnits,
      violationUnits,
      cleanUnits: checkedUnits - violationUnits,
      noRecordUnits,
      botPrExcluded,
      totalMergedUnits: checkedUnits + noRecordUnits,
    },
    gateOrderViolations,
  };
}

export function computeScorecard(
  records = [],
  {
    repoSlug = '',
    promotedKeys = [],
    operatorActions = {},
    effectCheckMinPrs = EFFECT_CHECK_MIN_MERGED_PRS,
    window = 'all',
    humanEscapes = [],
    // False when the merged pull requests on record were never swept for escapes (see
    // escapesWereSwept). The rate is then unknown, not zero.
    escapesSwept = true,
    ciFailures = [],
    // Accepted so older callers keep working. No figure uses it any more: time figures
    // come from the runtime records, not from the board's own clock.
    settleSeconds = 300,
    catalogModels = [],
    transitions = [],
    pitfallsText = null,
    scopedGates = null,
    gateReceipts = [],
    scopedGateBlindSpots = [],
    boardMsgs = [],
    activityWindowMinutes = DEFAULT_ACTIVITY_WINDOW_MINUTES,
    gateTimeoutSeconds = DEFAULT_GATE_TIMEOUT_SECONDS,
    daemonTokens = null,
  } = {}
) {
  // A history row that only a worker's copy number made is left out of every figure. The
  // board drops such rows from the file; this covers an answer read before it has.
  const issuesWithTransitions = new Set(
    (Array.isArray(transitions) ? transitions : []).map((tr) => Number(tr?.issue)).filter((n) => n > 0)
  );
  const fullList = (Array.isArray(records) ? records : [])
    .filter((r) => !repoSlug || r.repoSlug === repoSlug)
    .filter((r) => !isCopyNumberOnlyRow(r, issuesWithTransitions))
    .slice()
    .sort((a, b) => {
      const ta = Number(a.updatedAtMs || 0);
      const tb = Number(b.updatedAtMs || 0);
      if (ta !== tb) return ta - tb;
      return Number(a.issue || 0) - Number(b.issue || 0);
    });
  const normWindow = window === 'last20' ? 'last20' : 'all';
  const rawWindowList = normWindow === 'last20' ? fullList.slice(-20) : fullList;
  const repoEscapes = (Array.isArray(humanEscapes) ? humanEscapes : []).filter(
    (e) => e && (!repoSlug || !e.repo_slug || e.repo_slug === repoSlug)
  );
  const repoCiFailures = (Array.isArray(ciFailures) ? ciFailures : []).filter(
    (c) => c && (!repoSlug || !c.repo_slug || c.repo_slug === repoSlug)
  );
  const transitionList = (Array.isArray(transitions) ? transitions : []).filter(
    (tr) => tr && typeof tr.event === 'string'
  );
  // Captured reviews classified as a follow-up or as not an escape are counted and
  // nothing more. Escapes, and rows an older version wrote with no classification, are
  // the ones that are listed and that mark their ticket.
  const listedEscapes = repoEscapes.filter((e) => {
    const cls = humanEscapeClass(e);
    return cls === 'escape' || cls === 'unclassified';
  });
  // A captured human review escape counts for its ticket even when the live ticket never
  // carried the flag (for example a solo owner whose review arrives as a plain comment).
  const escapeIssues = new Set(listedEscapes.map((e) => Number(e.issue)).filter((n) => n > 0));
  const escapePrs = new Set(listedEscapes.map((e) => Number(e.pr)).filter((n) => n > 0));
  const list = rawWindowList.map((r) =>
    !r.humanEscape &&
    (escapeIssues.has(Number(r.issue)) ||
      (Number(r.prNumber) > 0 && escapePrs.has(Number(r.prNumber))))
      ? { ...r, humanEscape: true }
      : r
  );
  const totalTrackedAllTime = fullList.length;
  const promotedSet = new Set(promotedKeys || []);

  // Time figures come from the times written in the runtime records. In the last-20
  // window only the tickets in the window are measured.
  const windowIssues =
    normWindow === 'last20' ? new Set(list.map((r) => Number(r.issue))) : null;
  const stepTimeResult = computeStepTimes({
    transitions: windowIssues
      ? transitionList.filter((tr) => windowIssues.has(Number(tr.issue)))
      : transitionList,
    gateReceipts,
    boardMsgs,
    windowMinutes: activityWindowMinutes,
    gateTimeoutSeconds,
  });
  const stepTickets = stepTimeResult.tickets;
  const stepTicketByIssue = new Map(stepTickets.map((t) => [t.issue, t]));

  const trackedTickets = list.length;
  const mergedTickets = list.filter((r) => r.merged || r.gate === 6).length;

  // Review rounds and clean rates come from the transition records. A project with no
  // transition records at all keeps its figures, read from what the board counted on
  // each history row.
  const reviewsFromRecords = transitionList.length > 0;
  const reviewFacts = computeReviewFacts({
    transitions: windowIssues
      ? transitionList.filter((tr) => windowIssues.has(Number(tr.issue)))
      : transitionList,
  });
  const reviewFactsByIssue = new Map(reviewFacts.tickets.map((t) => [t.issue, t]));
  const rowByIssueAll = new Map(list.map((r) => [Number(r.issue), r]));
  const reviewOfFacts = (f, r) =>
    !f || f.fastTrack || r?.fastTrack
      ? NO_REVIEW_FIGURES
      : {
          gate2Sample: f.gate2.reached && f.gate2.left,
          gate2Clean: f.gate2.clean,
          gate4Sample: f.gate4.reached && f.gate4.left,
          gate4Clean: f.gate4.clean,
          bounced: f.gate4.bounced,
          advRounds: f.advRounds,
          testRounds: f.testRounds,
        };
  // One history row's review figures.
  const reviewOf = (r) => {
    if (reviewsFromRecords) return reviewOfFacts(reviewFactsByIssue.get(Number(r.issue)), r);
    if (r?.fastTrack) return NO_REVIEW_FIGURES;
    const pastGate2 = Number(r.gate || 1) >= 3 || Boolean(r.merged);
    const inGate4 = Number(r.gate || 1) >= 4 || Boolean(r.merged);
    return {
      gate2Sample: Number(r.gate || 1) >= 2 || Boolean(r.merged),
      gate2Clean: Number(r.testRounds || 0) === 0,
      gate4Sample: inGate4,
      gate4Clean:
        (r.advRounds || 0) <= 1 &&
        (r.bounceCycles || 0) === 0 &&
        !r.humanEscape &&
        (r.bounceOrigins || []).length === 0,
      bounced:
        (r.bounceCycles || 0) > 0 || (r.advRounds || 0) > 1 || (r.bounceOrigins || []).length > 0,
      advRounds: inGate4 ? Math.max(1, Number(r.advRounds || 1)) : 0,
      // The row counts requests for test changes; the approval is one more verdict.
      testRounds: pastGate2 ? Number(r.testRounds || 0) + 1 : 0,
    };
  };
  // The headline figures count every ticket on record in the window, with or without a
  // history row.
  const reviewHeadline = summarizeReviews(
    reviewsFromRecords
      ? reviewFacts.tickets.map((f) => reviewOfFacts(f, rowByIssueAll.get(f.issue)))
      : list.map(reviewOf)
  );
  const gate4Evaluated = list.filter((r) => r.gate >= 4 || r.merged);
  const cleanPassRatePct = reviewHeadline.gate4Clean.pct;
  const bounceRatePct = reviewHeadline.bounced.pct;

  // Human review escape rate: pull requests whose captured review is classified as an
  // escape, out of the merged pull requests in the window. In the last-20 window only
  // reviews of the window's tickets and pull requests are counted.
  const windowPrs = new Set(list.map((r) => Number(r.prNumber)).filter((n) => n > 0));
  const windowEscapes = windowIssues
    ? repoEscapes.filter(
        (e) => windowIssues.has(Number(e.issue)) || windowPrs.has(Number(e.pr))
      )
    : repoEscapes;
  // One count per pull request, however many rows it has. A row with no pull request
  // number is counted by its ticket.
  const escapeClassByUnit = new Map();
  const escapeRowByUnit = new Map();
  // Per unit, the escape-classified records: their causes and the tickets they name.
  const escapeCausesByUnit = new Map();
  const escapeIssuesByUnit = new Map();
  for (const e of windowEscapes) {
    const pr = Number(e.pr);
    const issue = Number(e.issue);
    if (!(pr > 0) && !(issue > 0)) continue;
    const unit = pr > 0 ? `pr:${pr}` : `issue:${issue}`;
    const cls = humanEscapeClass(e);
    if (cls === 'escape') {
      if (!escapeCausesByUnit.has(unit)) escapeCausesByUnit.set(unit, new Set());
      escapeCausesByUnit.get(unit).add(String(e.cause || '').trim().toLowerCase());
      if (!escapeIssuesByUnit.has(unit)) escapeIssuesByUnit.set(unit, new Set());
      if (issue > 0) escapeIssuesByUnit.get(unit).add(issue);
    }
    const known = escapeClassByUnit.get(unit);
    if (!known || HUMAN_ESCAPE_CLASS_RANK[cls] < HUMAN_ESCAPE_CLASS_RANK[known]) {
      escapeClassByUnit.set(unit, cls);
      escapeRowByUnit.set(unit, e);
    }
  }
  const countEscapeClass = (cls) => [...escapeClassByUnit.values()].filter((c) => c === cls).length;
  // The merged pull requests of the window, each counted once. `coord_cli.py escapes`
  // counts the same thing from the same records.
  const mergedRows = list.filter((r) => r.merged || r.gate === 6);
  const mergedPrKeys = new Set();
  const mergedKeysByIssue = new Map();
  const addMergedIssueKey = (issue, key) => {
    if (!(issue > 0) || !key) return;
    if (!mergedKeysByIssue.has(issue)) mergedKeysByIssue.set(issue, new Set());
    mergedKeysByIssue.get(issue).add(key);
  };
  // Decides whether an escape record sits on a merged pull request: the key of that
  // pull request, or '' when it is not merged in this window.
  let mergedKeyOfEscape;
  let mergedWithoutRecord = 0;
  if (transitionList.length > 0) {
    // The merge events on record: every distinct pull request named by a MERGED event of
    // a window ticket, so a ticket merged through several pull requests brings each of
    // them. A ticket whose MERGED events name no pull request counts as one. The all-time
    // window takes every MERGED event, whether or not its ticket has a history row. In
    // the last-20 window an event belongs when its ticket is in the window, or when it
    // names the pull request of a window row: a merge is sometimes recorded under another
    // ticket number than the row's.
    const mergedEventIssues = new Set();
    const issuesWithPr = new Set();
    for (const tr of transitionList) {
      if (String(tr.event).trim().toUpperCase() !== 'MERGED') continue;
      const issue = Number(tr.issue);
      const pr = Number(tr.pr);
      if (!(issue > 0)) continue;
      if (windowIssues && !windowIssues.has(issue) && !(pr > 0 && windowPrs.has(pr))) continue;
      mergedEventIssues.add(issue);
      if (pr > 0) {
        const key = `pr:${pr}`;
        mergedPrKeys.add(key);
        addMergedIssueKey(issue, key);
        issuesWithPr.add(issue);
      }
    }
    for (const issue of mergedEventIssues) {
      if (!issuesWithPr.has(issue)) {
        const key = `issue:${issue}`;
        mergedPrKeys.add(key);
        addMergedIssueKey(issue, key);
      }
    }
    // A merged history row with no merge event on record is not in the rate: neither its
    // ticket has a MERGED event nor does any MERGED event name its pull request.
    mergedWithoutRecord = mergedRows.filter(
      (r) =>
        !mergedEventIssues.has(Number(r.issue)) &&
        !(Number(r.prNumber) > 0 && mergedPrKeys.has(`pr:${Number(r.prNumber)}`))
    ).length;
    // An escape record counts when its pull request is in the set. One that names no
    // pull request counts when its ticket is in the set as merged with none on record.
    mergedKeyOfEscape = (row) => {
      const pr = Number(row.pr);
      const key = pr > 0 ? `pr:${pr}` : `issue:${Number(row.issue)}`;
      return mergedPrKeys.has(key) ? key : '';
    };
  } else {
    // A project with no transition records at all: count from the history rows, so the
    // rate is not lost. A merged row's pull request is the number on the row, or else the
    // ticket itself.
    const mergedKeyByIssue = new Map();
    for (const r of mergedRows) {
      const issue = Number(r.issue);
      const key = Number(r.prNumber) > 0 ? `pr:${Number(r.prNumber)}` : `issue:${issue}`;
      mergedPrKeys.add(key);
      mergedKeyByIssue.set(issue, key);
      addMergedIssueKey(issue, key);
    }
    // Matched by pull request number, or by ticket when the record names no pull request
    // or the merged row carries none.
    mergedKeyOfEscape = (row) => {
      const pr = Number(row.pr);
      if (pr > 0 && mergedPrKeys.has(`pr:${pr}`)) return `pr:${pr}`;
      const ticketKey = mergedKeyByIssue.get(Number(row.issue)) || '';
      return ticketKey && (!(pr > 0) || ticketKey.startsWith('issue:')) ? ticketKey : '';
    };
  }
  // Only an escape on a merged pull request is in the rate, and each merged pull request
  // is counted once, so the rate cannot pass 100%. The others are reported apart.
  const escapedMergedKeys = new Set();
  // Per escaped merged pull request: the causes its records give and the tickets they name.
  const causesByMergedKey = new Map();
  const escapedKeysByIssue = new Map();
  let escapesNotMerged = 0;
  for (const [unit, cls] of escapeClassByUnit.entries()) {
    if (cls !== 'escape') continue;
    const mergedKey = mergedKeyOfEscape(escapeRowByUnit.get(unit));
    if (!mergedKey) {
      escapesNotMerged += 1;
      continue;
    }
    escapedMergedKeys.add(mergedKey);
    if (!causesByMergedKey.has(mergedKey)) causesByMergedKey.set(mergedKey, new Set());
    for (const cause of escapeCausesByUnit.get(unit) || []) causesByMergedKey.get(mergedKey).add(cause);
    for (const issue of escapeIssuesByUnit.get(unit) || []) {
      if (!escapedKeysByIssue.has(issue)) escapedKeysByIssue.set(issue, new Set());
      escapedKeysByIssue.get(issue).add(mergedKey);
    }
  }
  const escapeCount = Math.min(escapedMergedKeys.size, mergedPrKeys.size);
  // Each escape by the cause the coordinator set on its record: a defect in the code, or
  // a gap in the process. A pull request with a code cause on any of its records is a
  // code escape. A record with no cause, or one this version does not know, is "unset".
  const escapesByCause = { code: 0, process: 0, unset: 0 };
  for (const key of escapedMergedKeys) {
    const causes = causesByMergedKey.get(key) || new Set();
    escapesByCause[causes.has('code') ? 'code' : causes.has('process') ? 'process' : 'unset'] += 1;
  }
  // While any escape record is unclassified the rate is not known: it is null, never a
  // zero that would read as "no escapes", and `rateReason` says why.
  // The same holds while the merged pull requests on record were never swept: no record
  // then means that nobody looked.
  const unclassifiedCount = countEscapeClass('unclassified');
  const sweepMissing = !escapesSwept && mergedPrKeys.size > 0;
  const escapeRateUnknown = unclassifiedCount > 0 || sweepMissing;
  const humanEscapeRatePct =
    escapeRateUnknown
      ? null
      : mergedPrKeys.size
      ? Math.round((100 * escapeCount) / mergedPrKeys.size)
      : 0;
  const humanEscapeCounts = {
    escapes: escapeCount,
    escapesNotMerged,
    followUps: countEscapeClass('follow_up'),
    notEscapes: countEscapeClass('not_escape'),
    unclassified: unclassifiedCount,
    mergedPrs: mergedPrKeys.size,
    mergedWithoutRecord,
    byCause: escapesByCause,
    ratePct: humanEscapeRatePct,
    rateReason: sweepMissing
      ? `The ${mergedPrKeys.size} merged pull request${
          mergedPrKeys.size === 1 ? ' on record has' : 's on record have'
        } not been swept for escapes, so there is no rate yet. Run "${ESCAPE_SWEEP_COMMAND}" once.`
      : unclassifiedCount > 0
        ? `${unclassifiedCount} escape record${
            unclassifiedCount === 1 ? ' has' : 's have'
          } not been re-checked, so there is no rate yet. Run "coord_cli.py escapes --reclassify".`
        : '',
  };
  // What the rate leaves out, in plain words. Empty when it leaves nothing out.
  const humanEscapeNote = [
    sweepMissing
      ? `The merged pull requests on record have not been swept for escapes, so the escape rate is not shown. Run "${ESCAPE_SWEEP_COMMAND}" once.`
      : '',
    humanEscapeCounts.unclassified > 0
      ? `${humanEscapeCounts.unclassified} captured review${
          humanEscapeCounts.unclassified === 1 ? ' was' : 's were'
        } written by an older version with no classification and ${
          humanEscapeCounts.unclassified === 1 ? 'is' : 'are'
        } not counted in the escape rate. Run "coord_cli.py escapes --reclassify" to classify ${
          humanEscapeCounts.unclassified === 1 ? 'it' : 'them'
        }.`
      : '',
    mergedWithoutRecord > 0
      ? `${mergedWithoutRecord} merged ticket${
          mergedWithoutRecord === 1 ? ' has' : 's have'
        } no merge event on record and ${mergedWithoutRecord === 1 ? 'is' : 'are'} not in the rate.`
      : '',
  ]
    .filter(Boolean)
    .join(' ');

  // Ready checks (TAKEOVER transitions in the chosen window): forced vs checked.
  // Old records without `forced` (or with any non-boolean value) count as checked.
  // A pull request marked Ready more than once counts as forced if any TAKEOVER was forced.
  const minReadyRatePrs =
    Number(effectCheckMinPrs) > 0 ? Number(effectCheckMinPrs) : EFFECT_CHECK_MIN_MERGED_PRS;
  const prsByIssue = new Map();
  for (const tr of transitionList) {
    const iss = Number(tr.issue);
    const prNum = Number(tr.pr);
    if (!(iss > 0) || !(prNum > 0)) continue;
    if (!prsByIssue.has(iss)) prsByIssue.set(iss, new Set());
    prsByIssue.get(iss).add(prNum);
  }
  const rowPrByIssue = new Map();
  for (const r of list) {
    const iss = Number(r.issue);
    const prNum = Number(r.prNumber);
    if (iss > 0 && prNum > 0) rowPrByIssue.set(iss, prNum);
  }
  const seenTakeoverKeys = new Set();
  const forcedReadyPrKeys = new Set();
  const checkedReadyPrKeys = new Set();
  const forcedReadyEventsRaw = [];
  let unmatchedReadyCount = 0;
  for (let idx = 0; idx < transitionList.length; idx += 1) {
    const tr = transitionList[idx];
    if (String(tr.event).trim().toUpperCase() !== 'TAKEOVER') continue;
    const issue = Number(tr.issue);
    const rawPr = Number(tr.pr);
    if (!(issue > 0) && !(rawPr > 0)) continue;
    const trKey = `${issue > 0 ? issue : 0}:${tr.seq ?? ''}:TAKEOVER:${tr.ts || ''}:${
      rawPr > 0 ? rawPr : ''
    }`;
    if (seenTakeoverKeys.has(trKey)) continue;
    seenTakeoverKeys.add(trKey);

    let unit = '';
    let pr = rawPr > 0 ? rawPr : 0;
    if (pr > 0) {
      unit = `pr:${pr}`;
    } else if (issue > 0) {
      const mergedSet = mergedKeysByIssue.get(issue);
      if (mergedSet && mergedSet.size === 1) {
        unit = [...mergedSet][0];
        if (unit.startsWith('pr:')) pr = Number(unit.slice(3)) || 0;
      } else if (!mergedSet || mergedSet.size === 0) {
        const trPrs = prsByIssue.get(issue);
        const rowPr = rowPrByIssue.get(issue) || 0;
        if (trPrs && trPrs.size === 1) {
          pr = [...trPrs][0];
          unit = `pr:${pr}`;
        } else if ((!trPrs || trPrs.size === 0) && rowPr > 0) {
          pr = rowPr;
          unit = `pr:${pr}`;
        }
      }
    }

    if (
      windowIssues &&
      !windowIssues.has(issue) &&
      !(pr > 0 && windowPrs.has(pr))
    ) {
      continue;
    }
    if (tr.forced === true) {
      forcedReadyEventsRaw.push({
        pr: pr > 0 ? pr : 0,
        issue: issue > 0 ? issue : 0,
        ts: String(tr.ts || ''),
        reason: String(tr.reason || ''),
        agent: String(tr.agent || ''),
        headOid: String(tr.head_oid || ''),
        seq: Number(tr.seq || 0),
        _ms: parseBoardTimeMs(tr.ts || '') || 0,
        _idx: idx,
      });
    }
    if (!unit) {
      unmatchedReadyCount += 1;
      continue;
    }
    if (tr.forced === true) {
      forcedReadyPrKeys.add(unit);
    } else {
      checkedReadyPrKeys.add(unit);
    }
  }
  for (const unit of forcedReadyPrKeys) checkedReadyPrKeys.delete(unit);
  forcedReadyEventsRaw.sort((a, b) => b._ms - a._ms || b.seq - a.seq || b._idx - a._idx);
  const forcedReadyEvents = forcedReadyEventsRaw.map(({ _ms, _idx, ...ev }) => ev);
  const noReadyRecordKeys = new Set();
  for (const unit of mergedPrKeys) {
    if (!forcedReadyPrKeys.has(unit) && !checkedReadyPrKeys.has(unit)) {
      noReadyRecordKeys.add(unit);
    }
  }
  const summarizeReadyEscapes = (unitSet, { includeRate = true } = {}) => {
    let mergedCount = 0;
    let escapeHits = 0;
    for (const unit of unitSet) {
      if (!mergedPrKeys.has(unit)) continue;
      mergedCount += 1;
      if (escapedMergedKeys.has(unit)) escapeHits += 1;
    }
    if (!includeRate) {
      return { escapes: escapeHits, mergedPrs: mergedCount };
    }
    return {
      escapes: escapeHits,
      mergedPrs: mergedCount,
      ratePct:
        escapeRateUnknown || mergedCount < minReadyRatePrs
          ? null
          : Math.round((100 * escapeHits) / mergedCount),
    };
  };
  const forcedReady = {
    forcedPrs: forcedReadyPrKeys.size,
    checkedPrs: checkedReadyPrKeys.size,
    readyPrs: forcedReadyPrKeys.size + checkedReadyPrKeys.size,
    forcedEvents: forcedReadyEvents.length,
    unmatchedCount: unmatchedReadyCount,
    minMergedPrs: minReadyRatePrs,
    forcedEscapes: summarizeReadyEscapes(forcedReadyPrKeys),
    checkedEscapes: summarizeReadyEscapes(checkedReadyPrKeys),
    noReadyRecord: summarizeReadyEscapes(noReadyRecordKeys, { includeRate: false }),
  };

  const gateOrderResult = evaluateGateOrderForMergedUnits({
    list,
    transitionList,
    windowIssues,
    windowPrs,
    mergedKeysByIssue,
  });

  // Per-ticket totals, for merged tickets only. A ticket counts as merged when its
  // history row says so or when its records hold a MERGED event.
  const mergedRowIssues = new Set(
    list.filter((r) => r.merged || r.gate === 6).map((r) => Number(r.issue))
  );
  const mergedStepTickets = stepTickets.filter((t) => t.merged || mergedRowIssues.has(t.issue));
  const workedTickets = mergedStepTickets.filter((t) => t.workerStepCount > 0);
  const workingMinutes = medianP90(workedTickets.map((t) => t.workingMinutes));
  const pausedOrOfflineMinutes = medianP90(workedTickets.map((t) => t.pausedOrOfflineMinutes));
  const humanWaitMinutes = medianP90(
    mergedStepTickets.filter((t) => t.humanStepCount > 0).map((t) => t.humanWaitMinutes)
  );
  const workerSteps = medianP90(list.map((r) => Number(r.steps || 0)).filter((n) => n > 0));
  const totalQuota429s = list.reduce((acc, r) => acc + Number(r.quota429Count || 0), 0);

  // Escapes of a group of history rows (a model family, a pairing, an area), from the
  // classified escape records: an escape belongs to the group of the ticket or the pull
  // request it names. Follow-ups and reviews that were not escapes never count. The rate
  // is out of the group's merged pull requests, and is unknown (null) while any escape
  // record is unclassified. The flag on a history row is not read.
  const escapesOfRows = (items) => {
    const escaped = new Set();
    const mergedOfGroup = new Set();
    for (const r of items) {
      const issue = Number(r.issue);
      const prKey = Number(r.prNumber) > 0 ? `pr:${Number(r.prNumber)}` : '';
      const issueKey = `issue:${issue}`;
      const recordedKeys = mergedKeysByIssue.get(issue) || new Set();
      const rowKeys = new Set([prKey, issueKey, ...recordedKeys].filter(Boolean));
      for (const key of rowKeys) {
        if (escapedMergedKeys.has(key)) escaped.add(key);
      }
      for (const key of escapedKeysByIssue.get(issue) || []) escaped.add(key);
      if (!(r.merged || r.gate === 6 || recordedKeys.size > 0)) continue;
      for (const key of rowKeys) {
        if (mergedPrKeys.has(key)) mergedOfGroup.add(key);
      }
    }
    for (const key of escaped) mergedOfGroup.add(key);
    return {
      humanEscapeCount: escaped.size,
      humanEscapeMergedPrs: mergedOfGroup.size,
      humanEscapePct:
        escapeRateUnknown
          ? null
          : mergedOfGroup.size
          ? Math.round((100 * escaped.size) / mergedOfGroup.size)
          : 0,
    };
  };

  const windowTokenSummary = summarizeUnitTokens(list, mergedKeysByIssue);
  const anyTicketHasTokens = list.some(
    (r) =>
      r?.workerTokenUsage &&
      typeof r.workerTokenUsage === 'object' &&
      Object.values(r.workerTokenUsage).some((w) => normalizeTokenCounts(w) !== null)
  );
  const coordinatorTokens = summarizeDaemonTokenBucket(daemonTokens?.coordinator);
  const prMgrTokens = summarizeDaemonTokenBucket(daemonTokens?.prMgr);
  const tokensKpi = {
    known:
      windowTokenSummary.recordedUnitCount > 0 ||
      anyTicketHasTokens ||
      coordinatorTokens !== null ||
      prMgrTokens !== null,
    ...windowTokenSummary,
    coordinator: coordinatorTokens,
    prMgr: prMgrTokens,
  };

  // 1. By Developer Model Family
  const familyMap = new Map();
  for (const r of list) {
    const fam = familyOfSavedRow(r.devFamily, r.devModel, catalogModels);
    if (!familyMap.has(fam)) familyMap.set(fam, []);
    familyMap.get(fam).push(r);
  }
  const byModelFamily = [...familyMap.entries()]
    .map(([family, items]) => {
      const review = summarizeReviews(items.map(reviewOf));
      const famTokens = summarizeUnitTokens(items, mergedKeysByIssue);
      const tokensKnown = famTokens.recordedUnitCount > 0;
      return {
        family,
        tickets: items.length,
        merged: items.filter((x) => x.merged || x.gate === 6).length,
        gate2CleanPct: review.gate2Clean.pct,
        gate2N: review.gate2Clean.n,
        gate4CleanPct: review.gate4Clean.pct,
        gate4N: review.gate4Clean.n,
        advRounds: review.advRounds,
        ...escapesOfRows(items),
        tokensKnown,
        tokenUnitCount: famTokens.recordedUnitCount,
        tokenNoRecordCount: famTokens.noRecordCount,
        medianUncachedTokens: tokensKnown ? famTokens.uncached.median : null,
        medianCacheReadTokens: tokensKnown ? famTokens.cacheRead.median : null,
        medianInputTokens: tokensKnown ? famTokens.input.median : null,
        medianOutputTokens: tokensKnown ? famTokens.output.median : null,
      };
    })
    .sort((a, b) => b.tickets - a.tickets);

  // 2. By Area Label
  const areaMap = new Map();
  for (const r of list) {
    const area = resolveRecordArea(r);
    if (!areaMap.has(area)) areaMap.set(area, []);
    areaMap.get(area).push(r);
  }
  const labeledCount = list.filter((r) => recordAreaLabels(r).length > 0).length;
  const unlabeledPct = list.length
    ? Math.round(((list.length - labeledCount) / list.length) * 100)
    : 0;
  const areaLabelCoverage = {
    total: list.length,
    labeled: labeledCount,
    unlabeled: list.length - labeledCount,
    unlabeledPct,
    needsLabels: list.length >= 4 && unlabeledPct > 50,
    helper: 'coord_cli.py label-areas --json',
  };
  const byArea = [...areaMap.entries()]
    .map(([area, items]) => {
      const review = summarizeReviews(items.map(reviewOf));
      const originCounts = {};
      for (const x of items) {
        for (const o of x.bounceOrigins || []) {
          originCounts[o] = (originCounts[o] || 0) + 1;
        }
      }
      const topOrigin =
        Object.entries(originCounts).sort((a, b) => b[1] - a[1])[0]?.[0] || '—';
      return {
        area,
        tickets: items.length,
        merged: items.filter((x) => x.merged || x.gate === 6).length,
        cleanPassPct: review.gate4Clean.pct,
        bouncePct: review.bounced.pct,
        cleanN: review.gate4Clean.n,
        humanEscapeCount: escapesOfRows(items).humanEscapeCount,
        topOrigin,
      };
    })
    .sort((a, b) => b.tickets - a.tickets);

  // 3. Time per gate: one sample per ticket, the working minutes of its steps in that
  // gate. Gate 5 is a person's review, so its figure is waiting time and is marked "human".
  // No event marks the start of planning, so Gate 1 has no measured time.
  const gateCycleTimes = [1, 2, 3, 4, 5].map((g) => {
    const samples =
      g === 5
        ? stepTickets.filter((t) => t.humanWaitMinutes > 0).map((t) => t.humanWaitMinutes)
        : stepTickets.map((t) => Number(t.gateMinutes[g] || 0)).filter((m) => m > 0);
    const stats = medianP90(samples);
    return {
      gate: g,
      label: GATE_LABELS[g],
      kind: g === 5 ? 'human' : 'worker',
      medianMinutes: stats.median,
      p90Minutes: stats.p90,
      sampleCount: stats.n,
    };
  });

  // 4. Causes of change requests, and repeat-pattern cards.
  const originTallies = Object.fromEntries(ORIGIN_BUCKETS.map((b) => [b, 0]));
  // One item per pull request and cause. A compound pull request that closes six tickets
  // and is sent back once is one item. A row with no pull request number takes the pull
  // request its ticket's records name; a ticket with no pull request on record cannot be
  // listed and is left out.
  const prOfIssueOnRecord = new Map();
  const prsByIssueOnRecord = new Map();
  const prOriginsByIssueOnRecord = new Map();
  for (const tr of transitionList) {
    const pr = Number(tr.pr);
    const issue = Number(tr.issue);
    if (pr > 0 && issue > 0) {
      prOfIssueOnRecord.set(issue, pr);
      if (!prsByIssueOnRecord.has(issue)) prsByIssueOnRecord.set(issue, new Set());
      prsByIssueOnRecord.get(issue).add(pr);
      const ev = String(tr.event || '').toUpperCase();
      const orig = String(tr.origin || '').toUpperCase();
      if (['ADV_CHANGES_NEEDED', 'BOUNCE', 'REREVIEW_NEEDED'].includes(ev) && ORIGIN_BUCKETS.includes(orig)) {
        if (!prOriginsByIssueOnRecord.has(issue)) prOriginsByIssueOnRecord.set(issue, new Map());
        const byPr = prOriginsByIssueOnRecord.get(issue);
        if (!byPr.has(pr)) byPr.set(pr, new Set());
        byPr.get(pr).add(orig);
      }
    }
  }
  const addPatternItem = (r, pr, origin, includeRowFiles) => {
    const itemKey = `${pr}::${origin}`;
    if (!patternItems.has(itemKey)) {
      patternItems.set(itemKey, { pr, origin, rows: [], issues: [], titles: [], files: new Set() });
    }
    const item = patternItems.get(itemKey);
    item.rows.push(r);
    if (!item.issues.includes(Number(r.issue))) {
      item.issues.push(Number(r.issue));
      item.titles.push(r.title || `Issue #${r.issue}`);
    }
    if (includeRowFiles) {
      for (const f of r.changedFiles || []) {
        const norm = String(f || '').trim().replace(/^(?:\.\/)+/, '');
        if (norm) item.files.add(norm);
      }
    }
  };
  const patternItems = new Map();
  for (const r of list) {
    const issue = Number(r.issue);
    const causes = (r.bounceOrigins || []).filter((orig) => ORIGIN_BUCKETS.includes(orig));
    for (const orig of causes) originTallies[orig] += 1;
    // A long-lived tracker issue can span several pull requests: attribute each cause to the
    // pull request whose change request recorded it, not to whichever pull request merged last.
    if ((prsByIssueOnRecord.get(issue)?.size || 0) > 1) {
      const byPr = prOriginsByIssueOnRecord.get(issue);
      if (byPr) {
        for (const [pr, origSet] of byPr.entries()) {
          for (const origin of origSet) {
            if (causes.includes(origin)) {
              addPatternItem(r, pr, origin, pr === Number(r.prNumber));
            }
          }
        }
      }
      continue;
    }
    const pr = Number(r.prNumber) > 0 ? Number(r.prNumber) : prOfIssueOnRecord.get(issue) || 0;
    if (!(pr > 0)) continue;
    for (const origin of causes) addPatternItem(r, pr, origin, true);
  }

  const totalOrigins = Object.values(originTallies).reduce((a, b) => a + b, 0);
  const bounceOrigins = ORIGIN_BUCKETS.map((orig) => ({
    origin: orig,
    label: ORIGIN_LABELS[orig],
    count: originTallies[orig],
    pct: totalOrigins > 0 ? Math.round((originTallies[orig] / totalOrigins) * 100) : 0,
  }));

  // The area of an item: its tickets' area:* label(s), using changed files when 2+ labels
  // exist, else a guess from its changed files.
  const areaOfItem = (item) => {
    const itemFiles = [...item.files];
    if (item.rows.length === 1) {
      const onlyRow = item.rows[0];
      const rowLabels = recordAreaLabels(onlyRow);
      if (rowLabels.length > 0) {
        const files = itemFiles.length > 0 ? itemFiles : onlyRow.changedFiles || [];
        return chooseAreaFromLabels(rowLabels, files);
      }
    } else if (item.rows.length > 1) {
      const ticketCounts = new Map();
      const allExplicit = new Map();
      const rowMultiSources = new Map();
      for (const r of item.rows) {
        const rowLabels = recordAreaLabels(r);
        if (rowLabels.length === 0) continue;
        const files = itemFiles.length > 0 ? itemFiles : r.changedFiles || [];
        const picked = chooseAreaFromLabels(rowLabels, files);
        ticketCounts.set(picked.area, (ticketCounts.get(picked.area) || 0) + 1);
        for (const lbl of rowLabels) {
          const key = lbl.toLowerCase();
          if (!allExplicit.has(key)) allExplicit.set(key, lbl);
        }
        if (rowLabels.length >= 2) {
          if (!rowMultiSources.has(picked.area)) rowMultiSources.set(picked.area, new Set());
          rowMultiSources.get(picked.area).add(picked.areaSource);
        }
      }
      if (allExplicit.size === 1) {
        const only = [...allExplicit.values()][0];
        return { area: only, areas: [only], areaSource: 'issue_label', otherAreaLabels: [] };
      }
      if (allExplicit.size >= 2) {
        const allLabels = [...allExplicit.values()];
        const candidates = allLabels.map((label) => ({
          label,
          tickets: ticketCounts.get(label) || 0,
          fileMatches: countAreaLabelFileMatches(label, itemFiles),
        }));
        candidates.sort(
          (a, b) =>
            b.tickets - a.tickets ||
            b.fileMatches - a.fileMatches ||
            compareLexicographically(a.label, b.label)
        );
        const winner = candidates[0];
        const otherAreaLabels = allLabels
          .filter((l) => l !== winner.label)
          .sort(compareLexicographically);
        const tiedByTickets = candidates.filter((c) => c.tickets === winner.tickets);
        let areaSource = 'tie_lexicographic';
        if (tiedByTickets.length >= 2) {
          const tiedByFiles = tiedByTickets.filter((c) => c.fileMatches === winner.fileMatches);
          areaSource =
            winner.fileMatches > 0 && tiedByFiles.length === 1
              ? 'changed_files'
              : 'tie_lexicographic';
        } else if (rowMultiSources.get(winner.label)?.has('changed_files') && !rowMultiSources.get(winner.label)?.has('tie_lexicographic')) {
          areaSource = 'changed_files';
        }
        return { area: winner.label, areas: allLabels, areaSource, otherAreaLabels };
      }
    }
    const slug = inferAreaSlug(itemFiles, item.rows[0]?.title || '');
    return slug
      ? { area: `inferred:${slug}`, areas: [], areaSource: 'inferred', otherAreaLabels: [] }
      : { area: 'repo-wide', areas: [], areaSource: 'repo_wide', otherAreaLabels: [] };
  };
  // What was found on an item's pull request, newest first: the findings of its change
  // requests on record, then what a person wrote in a captured review, then a CI failure.
  // A reason that is only a label ("Round 1", a cause name, an empty text) is no finding.
  const findingsOfItem = (item) => {
    const out = [];
    const seen = new Set();
    const push = (source, raw, order) => {
      const text = snippet(findingText(raw));
      if (!text || seen.has(text.toLowerCase())) return;
      seen.add(text.toLowerCase());
      out.push({ source, text, order, words: distinctiveWords(text) });
    };
    const mine = (pr, issue) =>
      Number(pr) > 0
        ? Number(pr) === item.pr
        : item.issues.includes(Number(issue)) && (prsByIssueOnRecord.get(Number(issue))?.size || 0) <= 1;
    for (let i = transitionList.length - 1; i >= 0; i -= 1) {
      const tr = transitionList[i];
      const ev = String(tr.event || '').toUpperCase();
      if (!['ADV_CHANGES_NEEDED', 'BOUNCE', 'REREVIEW_NEEDED'].includes(ev)) continue;
      if (!mine(tr.pr, tr.issue)) continue;
      const cause = String(tr.origin || '').toUpperCase();
      if (ORIGIN_BUCKETS.includes(cause) && cause !== item.origin) continue;
      push('transition', tr.reason, i);
    }
    for (const e of listedEscapes) {
      if (!mine(e.pr, e.issue)) continue;
      for (const c of Array.isArray(e.reviewer_comments) ? e.reviewer_comments : []) {
        push('human_review', c?.body, -1);
      }
    }
    for (const fail of repoCiFailures) {
      if (!mine(fail.pr, fail.issue)) continue;
      push('ci_failure', fail.summary || fail.signature || fail.check_name, -1);
    }
    return out;
  };
  const sharedWordsOf = (a, b) => [...a.words].filter((w) => b.words.has(w));

  // A pull request joins the card of the first pull request (lowest number) of the same
  // area and cause that it shares files or finding words with. One that shares neither
  // with any is left on its own: the same cause in the same area is not a pattern by
  // itself.
  const patternClusters = [];
  const sortedPatternItems = [...patternItems.values()]
    .map((item) => {
      const areaInfo = areaOfItem(item);
      return {
        ...item,
        area: areaInfo.area,
        areas: areaInfo.areas,
        areaSource: areaInfo.areaSource,
        otherAreaLabels: areaInfo.otherAreaLabels,
        findings: findingsOfItem(item),
      };
    })
    .sort((a, b) => a.pr - b.pr || a.origin.localeCompare(b.origin));
  for (const item of sortedPatternItems) {
    let placed = false;
    for (const cluster of patternClusters) {
      const first = cluster.members[0];
      if (first.item.origin !== item.origin) continue;
      const sharedFiles = [...item.files].filter((f) => first.item.files.has(f));
      const fewer = Math.min(item.files.size, first.item.files.size);
      const byFiles = fewer > 0 && sharedFiles.length / fewer >= PATTERN_SHARED_FILE_SHARE;
      // The finding of this pull request that is closest to the first one's finding.
      let finding = item.findings[0] || null;
      let sharedWords = [];
      if (first.finding) {
        for (const candidate of item.findings) {
          const words = sharedWordsOf(first.finding, candidate);
          if (words.length > sharedWords.length) {
            sharedWords = words;
            finding = candidate;
          }
        }
      }
      const shorter = first.finding && finding ? Math.min(first.finding.words.size, finding.words.size) : 0;
      const wordsMatch =
        sharedWords.length >= PATTERN_SHARED_WORDS &&
        shorter > 0 &&
        sharedWords.length / shorter >= PATTERN_SHARED_WORD_SHARE;
      const canJoinByWords = first.item.area === item.area && wordsMatch;
      if (!byFiles && !canJoinByWords) continue;
      cluster.members.push({
        item,
        finding,
        byFiles,
        byWords: wordsMatch,
        sharedFiles: byFiles ? sharedFiles : [],
        sharedWords: wordsMatch ? sharedWords : [],
        joinedBy: byFiles && canJoinByWords ? 'files and words' : byFiles ? 'files' : 'words',
      });
      placed = true;
      break;
    }
    if (!placed) {
      patternClusters.push({
        members: [
          {
            item,
            finding: item.findings[0] || null,
            byFiles: false,
            byWords: false,
            sharedFiles: [],
            sharedWords: [],
            joinedBy: 'first',
          },
        ],
      });
    }
  }

  const shapeCluster = (cluster) => {
    const members = cluster.members;
    const first = members[0].item;
    const prs = members.map((m) => m.item.pr);
    const issues = [...new Set(members.flatMap((m) => m.item.issues))].sort((a, b) => a - b);
    const refs = prs.map((n) => `PR #${n}`).join(', ');
    // The findings agree when every pull request has one and each shares words with the
    // first. Only then is a rule offered, quoted from the latest finding on record.
    const findingsAgree =
      members.length >= 2 && members.every((m, idx) => Boolean(m.finding) && (idx === 0 || m.byWords));
    const latest = members
      .filter((m) => m.finding)
      .reduce((best, m) => (!best || m.finding.order >= best.finding.order ? m : best), null);
    const kinds = new Set(members.map((m) => scriptCheckableKind(m.finding?.text || '')));
    const checkKind = findingsAgree && kinds.size === 1 ? [...kinds][0] : '';
    const fileCounts = new Map();
    for (const m of members) for (const f of m.sharedFiles) fileCounts.set(f, (fileCounts.get(f) || 0) + 1);
    const allSharedFiles = [...fileCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([f]) => f);
    const areas = [...new Set(members.map((m) => m.item.area))].sort(compareLexicographically);
    let groupArea = first.area;
    let areaSource = first.areaSource || '';
    let otherAreaLabels = [];
    if (areas.length <= 1) {
      const otherAreaSet = new Set();
      const areaSources = new Set();
      for (const m of members) {
        if (m.item.areaSource) areaSources.add(m.item.areaSource);
        for (const lbl of m.item.otherAreaLabels || []) {
          if (lbl && lbl !== first.area) otherAreaSet.add(lbl);
        }
      }
      otherAreaLabels = [...otherAreaSet].sort(compareLexicographically);
      if (!isExplicitAreaLabel(first.area)) {
        areaSource = first.area.startsWith('inferred:') ? 'inferred' : 'repo_wide';
      } else if (areaSources.has('tie_lexicographic')) {
        areaSource = 'tie_lexicographic';
      } else if (areaSources.has('changed_files')) {
        areaSource = 'changed_files';
      } else {
        areaSource = 'issue_label';
      }
    } else {
      const explicitPool = [
        ...new Set(
          members.flatMap((m) =>
            Array.isArray(m.item.areas) && m.item.areas.length > 0
              ? m.item.areas
              : isExplicitAreaLabel(m.item.area)
              ? [m.item.area]
              : []
          )
        ),
      ].sort(compareLexicographically);
      if (explicitPool.length >= 2) {
        const picked = chooseAreaFromLabels(explicitPool, allSharedFiles);
        if (picked.areaSource === 'changed_files') {
          groupArea = picked.area;
          areaSource = 'shared_files';
          otherAreaLabels = explicitPool.filter((l) => l !== groupArea);
        } else {
          groupArea = 'area:global';
          areaSource = 'cross_area_global';
          otherAreaLabels = explicitPool;
        }
      } else if (explicitPool.length === 1 && countAreaLabelFileMatches(explicitPool[0], allSharedFiles) > 0) {
        groupArea = explicitPool[0];
        areaSource = 'shared_files';
        otherAreaLabels = [];
      } else {
        groupArea = 'area:global';
        areaSource = 'cross_area_global';
        otherAreaLabels = explicitPool;
      }
    }
    const areaProvenance = describeAreaProvenance({
      area: groupArea,
      areaSource,
      otherAreaLabels,
      areas,
    });
    const formedBySharedFiles = members.some((m) => m.byFiles);
    return {
      key: `${groupArea}::${first.origin}::pr:${prs[0]}`,
      area: groupArea,
      areas,
      areaInferred: !isExplicitAreaLabel(groupArea),
      areaSource,
      otherAreaLabels,
      areaProvenance,
      formedBySharedFiles,
      origin: first.origin,
      originLabel: ORIGIN_LABELS[first.origin],
      count: prs.length,
      prCount: prs.length,
      prs,
      issues,
      titles: members.flatMap((m) => m.item.titles).slice(0, 3),
      prFindings: members.map((m) => ({
        pr: m.item.pr,
        issues: [...m.item.issues].sort((a, b) => a - b),
        text: m.finding?.text || '',
        source: m.finding?.source || '',
        joinedBy: m.joinedBy,
      })),
      sharedFiles: allSharedFiles.slice(0, 3),
      sharedWords: [...new Set(members.flatMap((m) => m.sharedWords))].sort().slice(0, 6),
      evidence: members
        .filter((m) => m.finding)
        .map((m) => ({ source: m.finding.source, ref: `PR #${m.item.pr}`, text: m.finding.text })),
      evidenceBased: members.some((m) => m.finding),
      findingsAgree,
      checkKind,
      checkLabel: SCRIPT_CHECKABLE_FINDINGS.find((entry) => entry.kind === checkKind)?.label || '',
      lintable: Boolean(checkKind),
      suggestedRule:
        findingsAgree && latest
          ? `In ${groupArea}: ${latest.finding.text.replace(/[.\s]+$/, '')} (seen in ${refs}).`
          : '',
    };
  };

  const pitfallCandidates = patternClusters
    .filter((c) => c.members.length >= 2)
    .sort((a, b) => b.members.length - a.members.length)
    .map(shapeCluster)
    .filter((c) => !promotedSet.has(c.key));
  // One PR that closes several tickets and bounced once: shown as a "do not promote" note.
  const singlePrBlips = patternClusters
    .filter((c) => c.members.length === 1 && c.members[0].item.issues.length >= 2)
    .map(shapeCluster);

  // 5. Cross-Family devFamily x advFamily Pairing Matrix
  const advReviewedIssues = new Set();
  const advReviewedPrs = new Set();
  for (const tr of transitionList) {
    const ev = String(tr.event || '').trim().toUpperCase();
    if (!GATE4_ADV_REVIEW_EVENTS.has(ev)) continue;
    const iss = Number(tr.issue);
    const prNum = Number(tr.pr);
    if (iss > 0) advReviewedIssues.add(iss);
    if (prNum > 0) advReviewedPrs.add(prNum);
  }
  const pairingMap = new Map();
  for (const r of gate4Evaluated) {
    const devFam = coarseModelFamily(familyOfSavedRow(r.devFamily, r.devModel, catalogModels));
    const advFam = coarseModelFamily(familyOfSavedRow(r.advFamily, r.advModel, catalogModels));
    if (reviewsFromRecords) {
      const iss = Number(r.issue);
      const prNum = Number(r.prNumber);
      const hasAdvTransition =
        advReviewedIssues.has(iss) || (prNum > 0 && advReviewedPrs.has(prNum));
      const rev = reviewOf(r);
      if (!hasAdvTransition && !(rev.gate4Sample && advFam !== 'Unknown')) continue;
    } else {
      if (r.fastTrack) continue;
      if (advFam === 'Unknown' && Number(r.advRounds || 0) <= 0) continue;
    }
    const pairKey = `${devFam} → ${advFam}`;
    if (!pairingMap.has(pairKey)) {
      pairingMap.set(pairKey, { devFamily: devFam, advFamily: advFam, items: [] });
    }
    pairingMap.get(pairKey).items.push(r);
  }
  const byModelPairing = [...pairingMap.entries()]
    .map(([pairKey, { devFamily, advFamily, items }]) => {
      const review = summarizeReviews(items.map(reviewOf));
      return {
        pairKey,
        devFamily,
        advFamily,
        tickets: items.length,
        merged: items.filter((x) => x.merged || x.gate === 6).length,
        cleanPassPct: review.gate4Clean.pct,
        bouncePct: review.bounced.pct,
        cleanN: review.gate4Clean.n,
        advRounds: review.advRounds,
        ...escapesOfRows(items),
      };
    })
    .sort((a, b) => b.tickets - a.tickets);

  const normalizedEscapes = listedEscapes.map((e) => ({
    ...e,
    devFamily: coarseModelFamily(e.dev_model || e.devFamily || 'Unknown', catalogModels),
    advFamily: coarseModelFamily(e.adv_model || e.advFamily || 'Unknown', catalogModels),
  }));

  const normalizedCiFailures = (Array.isArray(ciFailures) ? ciFailures : []).filter(
    (c) => !repoSlug || !c.repo_slug || c.repo_slug === repoSlug
  );
  const unresolvedCiFailures = normalizedCiFailures.filter((c) => !c.resolved).length;

  // 6. Working time by kind of work, and the bottleneck findings built on it. One sample
  // per merged ticket, from the same step times and gate receipts as the figures above.
  const bucketStats = WORK_BUCKETS.map((b) => {
    const values = workedTickets.map((t) => Number(t.bucketMinutes[b.key] || 0));
    return { ...b, stats: medianP90(values), totalMinutes: values.reduce((acc, v) => acc + v, 0) };
  });
  const allBucketMinutes = bucketStats.reduce((acc, b) => acc + b.totalMinutes, 0);
  // Each bucket: the median and p90 over the merged tickets, and its share of all their
  // working minutes. A ticket's buckets add up to its working time.
  const latencySummary = {
    sampleCount: workedTickets.length,
    totalMedianMinutes: workingMinutes.median,
    totalP90Minutes: workingMinutes.p90,
    buckets: bucketStats.map((b) => ({
      key: b.key,
      label: b.label,
      medianMinutes: b.stats.median,
      p90Minutes: b.stats.p90,
      sampleCount: b.stats.n,
      sharePct: allBucketMinutes > 0 ? Math.round((b.totalMinutes / allBucketMinutes) * 100) : 0,
    })),
  };

  const latencyBottlenecks = [];

  // Detector A: SCOPED_VERIFY_GATE (narrow subsystem PRs with a median of 3.0m or more in verify-gate)
  const receiptRows = (Array.isArray(gateReceipts) ? gateReceipts : [])
    .map((r) => (r && r.durationSeconds === undefined ? normalizeGateReceiptRow(r) : r))
    .filter((r) => r && r.passed)
    .sort((a, b) => Number(b.tsMs || 0) - Number(a.tsMs || 0));
  const scopedGateKeys =
    scopedGates && typeof scopedGates === 'object' ? Object.keys(scopedGates) : [];
  const scopedGateKeyFor = (prefix) =>
    scopedGateKeys.find((key) =>
      String(key)
        .split(',')
        .some((glob) => {
          const literal = glob.trim().replace(/^\.\//, '').split(/[*?[]/)[0].replace(/\/+$/, '');
          return Boolean(literal) && (prefix === literal || prefix.startsWith(`${literal}/`));
        })
    ) || '';
  const latencyResolved = [];
  const scopedGroups = new Map();
  // Gate-run minutes per merged ticket come from the gate receipts; the path a ticket
  // touched comes from its history row.
  const rowByIssue = new Map(list.map((r) => [Number(r.issue), r]));
  for (const t of workedTickets) {
    const vgMs = Number(t.bucketMinutes.verify_gate || 0) * 60_000;
    if (vgMs <= 0) continue;
    const prefix = inferSingleSubsystemPrefix(rowByIssue.get(t.issue)?.changedFiles || []);
    if (!prefix) continue;
    if (!scopedGroups.has(prefix)) scopedGroups.set(prefix, []);
    scopedGroups.get(prefix).push({ issue: t.issue, vgMs });
  }
  for (const [prefix, items] of scopedGroups.entries()) {
    const vgStats = medianP90(items.map((x) => x.vgMs / 60_000));
    if ((items.length >= 2 && vgStats.median >= 3) || (items.length === 1 && vgStats.median >= 6)) {
      const bKey = `latency:scoped_gate:${prefix}`;
      const issues = items.map((x) => x.issue).sort((a, b) => a - b);
      // Once a scoped gate exists for this path and recent passing runs are quick, the
      // slow figure is history. Report it as fixed and stop raising the alert.
      const scopedKey = scopedGateKeyFor(prefix);
      const recentRuns = scopedKey
        ? receiptRows
            .filter(
              (r) =>
                Number(r.durationSeconds || 0) > 0 &&
                inferSingleSubsystemPrefix(r.changedFiles || []) === prefix
            )
            .slice(0, 5)
        : [];
      const recentMedianSec = quantileOfSorted(
        recentRuns.map((r) => Number(r.durationSeconds || 0)).sort((a, b) => a - b),
        0.5
      );
      if (recentRuns.length >= 3 && recentMedianSec < 150) {
        latencyResolved.push({
          key: bKey,
          kind: 'SCOPED_VERIFY_GATE',
          status: 'verified_fast',
          prefix,
          scopedGate: scopedKey,
          medianMinutes: vgStats.median,
          p90Minutes: vgStats.p90,
          sampleCount: vgStats.n,
          recentMedianMinutes: roundTo1(recentMedianSec / 60),
          recentRuns: recentRuns.length,
          issues,
        });
        continue;
      }
      latencyBottlenecks.push({
        key: bKey,
        kind: 'SCOPED_VERIFY_GATE',
        severity: vgStats.median >= 5 ? 'red' : 'amber',
        prefix,
        medianMinutes: vgStats.median,
        p90Minutes: vgStats.p90,
        sampleCount: vgStats.n,
        ticketCount: items.length,
        issues,
        title: `Narrow "${prefix}/" edits: median ${vgStats.median}m in local verify-gate (p90 ${vgStats.p90}m, n=${vgStats.n})`,
        recommendation: `Propose a path-scoped fast delta gate for "${prefix}/**" in coordinator.json while keeping full repository suite parity whenever shared or backend paths change.`,
        action: 'propose_scoped_gate',
        actioned: promotedSet.has(bKey),
      });
    }
  }

  // Time lost waiting between steps cannot be told apart from work in the records, so
  // there is no finding for it.

  // Detector C: MULTI_ROUND_GATE4_CHURN. An area where the typical ticket takes three or
  // more adversarial rounds, or two with 25 or more working minutes in Gate 4.
  for (const [area, items] of areaMap.entries()) {
    const g4Items = items.filter((x) => x.gate >= 4 || x.merged);
    const roundsOf = (x) => reviewOf(x).advRounds;
    const rounds = medianP90(g4Items.map(roundsOf).filter((n) => n > 0));
    if (rounds.n < 2) continue;
    // Gate 4 working minutes per ticket, from the step times.
    const g4Stats = medianP90(
      g4Items
        .map((x) => Number(stepTicketByIssue.get(Number(x.issue))?.gateMinutes?.[4] || 0))
        .filter((m) => m > 0)
    );
    if (rounds.median >= 3 || (rounds.median >= 2 && g4Stats.median >= 25.0)) {
      const originCounts = {};
      for (const x of g4Items) {
        for (const o of x.bounceOrigins || []) {
          originCounts[o] = (originCounts[o] || 0) + 1;
        }
      }
      const topOrigin = Object.entries(originCounts).sort((a, b) => b[1] - a[1])[0]?.[0] || 'CODE_BUG';
      const bKey = `latency:gate4_churn:${area}`;
      const churnIssues = g4Items
        .filter((x) => roundsOf(x) >= 2)
        .map((x) => x.issue)
        .sort((a, b) => a - b);
      latencyBottlenecks.push({
        key: bKey,
        kind: 'MULTI_ROUND_GATE4_CHURN',
        severity: rounds.median >= 3 ? 'red' : 'amber',
        area,
        topOrigin,
        advRounds: rounds,
        medianMinutes: g4Stats.median,
        p90Minutes: g4Stats.p90,
        sampleCount: g4Stats.n,
        ticketCount: rounds.n,
        issues: churnIssues.length ? churnIssues : g4Items.map((x) => x.issue),
        title: `${area}: median ${rounds.median} Gate 4 adversarial rounds (p90 ${rounds.p90}, n=${rounds.n})${
          g4Stats.n > 0
            ? `; median ${g4Stats.median}m in Gate 4 (p90 ${g4Stats.p90}m, n=${g4Stats.n})`
            : ''
        }`,
        recommendation: `Inspect recurring Round-1 ${topOrigin} blockers in ${area} and add a deterministic pre-flight check or [${area}] pitfall rule so PRs pass Gate 4 on Round 1.`,
        action: 'distill_latency_churn',
        actioned: promotedSet.has(bKey),
      });
    }
  }

  const gate2Sample = new Set();
  const gate2CleanSet = new Set();
  const noteGate2 = (issue, rv) => {
    if (!rv.gate2Sample) return;
    gate2Sample.add(issue);
    if (rv.gate2Clean) gate2CleanSet.add(issue);
  };
  if (reviewsFromRecords) {
    for (const f of reviewFacts.tickets) noteGate2(f.issue, reviewOfFacts(f, rowByIssueAll.get(f.issue)));
  } else {
    for (const r of list) noteGate2(Number(r.issue), reviewOf(r));
  }
  const gate2Churn = summarizeGate2Churn({
    sample: gate2Sample,
    clean: gate2CleanSet,
    rowByIssue: rowByIssueAll,
    transitions: windowIssues
      ? transitionList.filter((tr) => windowIssues.has(Number(tr.issue)))
      : transitionList,
    areaOf: resolveRecordArea,
  });
  const pitfallHealth = typeof pitfallsText === 'string' ? auditPitfallsText(pitfallsText) : null;
  const gateCmdRuns = receiptRows.filter((r) => Number(r.gateCmdSeconds || 0) > 0).slice(0, 10);
  const gateCmdSorted = gateCmdRuns
    .map((r) => Number(r.gateCmdSeconds || 0))
    .sort((a, b) => a - b);
  const gateCmdMedianSec = quantileOfSorted(gateCmdSorted, 0.5);
  const slowGate =
    gateCmdRuns.length >= 3 && gateCmdMedianSec >= 60
      ? {
          medianSeconds: Math.round(gateCmdMedianSec),
          p90Seconds: Math.round(quantileOfSorted(gateCmdSorted, 0.9)),
          runs: gateCmdRuns.length,
        }
      : null;
  const blindSpots = Array.isArray(scopedGateBlindSpots) ? scopedGateBlindSpots : [];

  // 7. One verdict per item: do it, compact first, needs analysis, watch, don't act, done.
  const pitfallsBloated = pitfallHealth?.status === 'bloated';
  const refsOf = (c) =>
    (c.prs?.length ? c.prs.map((n) => `PR #${n}`) : (c.issues || []).map((i) => `#${i}`))
      .slice(0, 4)
      .join(', ');
  const analyzeRec = (key, why) =>
    promotedSet.has(`analyze:${key}`)
      ? makeRec('analyze', ANALYSIS_REQUESTED_WHY, '', '', { requested: true })
      : makeRec('analyze', why, 'analyze_item', '🔎 Ask Coordinator to Analyze');

  for (const c of pitfallCandidates) {
    const tag = `[${String(c.area).replace(/^inferred:/, 'area:')}]`;
    const without = c.prFindings.filter((f) => !f.text).map((f) => `PR #${f.pr}`);
    if (!c.evidenceBased) {
      c.rec = analyzeRec(
        c.key,
        `${c.prCount} PRs were sent back for ${c.originLabel || c.origin}: a review asked for changes, its finding was not written down here, and the review comment on the pull request has it, so it is not clear they share one cause. Read ${refsOf(c)} before anything is written.`
      );
    } else if (!c.findingsAgree) {
      c.rec = analyzeRec(
        c.key,
        without.length
          ? `${without.join(', ')} — a review asked for changes, its finding was not written down here, and the review comment on the pull request has it, so it is not clear these ${c.prCount} PRs share one cause. Have them read before anything is written.`
          : `The findings differ from one PR to the next, so this may be more than one problem. Have ${refsOf(c)} read before anything is written.`
      );
    } else if (c.lintable) {
      c.rec = makeRec(
        'do',
        `${c.prCount} separate PRs hit this and a script can check it (${c.checkLabel}). A fast check catches it on every commit and adds nothing to worker prompts.`,
        'graduate_pitfall',
        '🛡 Graduate to Check'
      );
    } else if (isLooseArea(c.area)) {
      c.rec = analyzeRec(
        c.key,
        `These PRs share no area, so a rule here would be read on every ticket. Confirm it is one pattern (${refsOf(c)}) before adding it.`
      );
    } else if (pitfallsBloated) {
      c.rec = makeRec(
        'blocked',
        `This needs a judgment rule, but review-pitfalls.md is over budget. Compact the file first, then add one short ${tag} bullet.`,
        'compact_pitfalls',
        '🧹 Compact First'
      );
    } else {
      c.rec = makeRec(
        'do',
        `${c.prCount} separate PRs hit this and it needs judgment, so a script cannot check it. Add one short ${tag} bullet.`,
        'promote_pitfall',
        '📌 Append Pitfall Rule'
      );
    }
  }
  for (const blip of singlePrBlips) {
    blip.rec = makeRec(
      'dont',
      `One PR (#${blip.prs[0]}) that closes ${blip.issues.length} tickets bounced once. That is one event, not a repeat. Act only if a second PR bounces for the same reason.`
    );
  }

  const candidateKeySet = new Set(pitfallCandidates.map((c) => `${c.area}::${c.origin}`));
  for (const b of latencyBottlenecks) {
    if (b.actioned) {
      b.rec = makeRec('done', 'Already sent to the Coordinator.');
    } else if (b.kind === 'SCOPED_VERIFY_GATE') {
      b.rec =
        b.ticketCount >= 2
          ? makeRec(
              'do',
              `${b.ticketCount} tickets that only touched ${b.prefix}/ spent a median of ${b.medianMinutes}m in the full local gate (p90 ${b.p90Minutes}m, n=${b.sampleCount}). A scoped gate removes most of that wait.`,
              'propose_scoped_gate',
              '⚡ Propose Scoped Gate'
            )
          : makeRec(
              'watch',
              `Only one ticket under ${b.prefix}/ so far. Wait for a second before changing the gate config.`,
              'propose_scoped_gate',
              '⚡ Propose Scoped Gate'
            );
    } else if (candidateKeySet.has(`${b.area}::${b.topOrigin}`)) {
      b.rec = makeRec(
        'dont',
        `The Repeat-Pitfall item for ${b.area} ${b.topOrigin} covers the same tickets. Act there once; doing both would add two guards for one problem.`,
        'distill_latency_churn',
        '🛡 Distill Round-1 Check'
      );
    } else if (isLooseArea(b.area)) {
      b.rec = analyzeRec(
        b.key,
        `These tickets share no area, so the extra review rounds may have unrelated causes. Have the Round-1 findings compared before adding a check.`
      );
    } else if (b.ticketCount < 3) {
      b.rec = makeRec(
        'watch',
        `Only ${b.ticketCount} tickets in ${b.area} so far. Two slow reviews are not yet a pattern; look again after the next wave.`,
        'distill_latency_churn',
        '🛡 Distill Round-1 Check'
      );
    } else {
      b.rec = makeRec(
        'do',
        `${b.ticketCount} tickets in ${b.area} take a median of ${b.advRounds.median} review rounds (p90 ${b.advRounds.p90}), mostly for ${b.topOrigin}. One Round-1 check for the common finding saves a review round per ticket.`,
        'distill_latency_churn',
        '🛡 Distill Round-1 Check'
      );
    }
  }
  for (const r of latencyResolved) {
    r.rec = makeRec(
      'dont',
      `Already fixed: the last ${r.recentRuns} passing runs under the scoped gate have a median of ${r.recentMedianMinutes}m. The older median of ${r.medianMinutes}m will age out.`
    );
  }

  const ciWithRecs = normalizedCiFailures.map((cf) => {
    const occ = Number(cf.occurrences || 1);
    const cat = String(cf.category || 'REPEATABLE_PITFALL');
    const ciKey = String(cf.id || cf.signature || `pr:${cf.pr}`);
    let rec;
    if (cf.resolved) {
      rec = makeRec('done', `Resolved${cf.resolution_kind ? ` as ${cf.resolution_kind}` : ''}${cf.resolution_ref ? ` (${cf.resolution_ref})` : ''}.`);
    } else if (cat === 'UNRELATED_REPO_BUG' || occ >= 2) {
      rec = makeRec(
        'do',
        occ >= 2
          ? `Seen ${occ} times. File one tracking issue so workers stop re-fixing it on every PR.`
          : 'This failure is not caused by the ticket. File a tracking issue so workers stop spending turns on it.',
        'file_ci_issue',
        '🐛 File Issue'
      );
    } else if (cat === 'TRANSIENT_INFRA') {
      rec = makeRec('dont', 'A one-off infrastructure hiccup. There is nothing to fix; it is flagged again if it repeats.');
    } else if (cat === 'LOCAL_CI_GAP') {
      rec = makeRec(
        'do',
        'Passed the local gate but failed CI. Add the missing check to verify-gate so it fails before the push.',
        'distill_ci_failure',
        '🛡 Add Gate Check'
      );
    } else if (cf.signature || cf.log_snippet) {
      rec = makeRec(
        'do',
        'A worker mistake that can repeat. Add a check if a script can catch it, otherwise one short area bullet.',
        'distill_ci_failure',
        '🛡 Add Gate / Pitfall'
      );
    } else {
      rec = analyzeRec(ciKey, 'No log or signature was captured for this failure. Have the failing job read before deciding on a fix.');
    }
    return { ...cf, rec };
  });

  const escapesWithRecs = normalizedEscapes.map((e) => {
    const comments = Array.isArray(e.reviewer_comments) ? e.reviewer_comments : [];
    const text = comments.map((c) => c?.body || '').join(' | ');
    let rec;
    if (e.distilled) {
      rec = makeRec('done', 'Already turned into a guard.');
    } else if (!text.trim()) {
      rec = analyzeRec(
        `escape:${e.pr}`,
        `A person asked for changes on PR #${e.pr} after the adversarial review passed, but no comment text was captured. Have the PR read first.`
      );
    } else if (scriptCheckableKind(text)) {
      rec = makeRec(
        'do',
        'A person caught this after review passed, and a script can check it. Add the check, then mark this distilled.',
        'distill_escape',
        '🔬 Distill into a Check'
      );
    } else {
      rec = makeRec(
        'do',
        'A person caught this after review passed. Add a test for the missed case, or one short area bullet if a test cannot cover it.',
        'distill_escape',
        '🔬 Distill Escape'
      );
    }
    return { ...e, rec };
  });

  const { effectsById, actionEffects, actionMeasures } = evaluateScorecardActionEffects({
    actionsMap: operatorActions,
    fullList,
    transitionList,
    gateReceipts: receiptRows,
    repoEscapes,
    repoCiFailures,
    resolveRecordArea,
    reviewFactsByIssue,
    reviewOfFacts,
    reviewOf,
    rowByIssueAll,
    reviewsFromRecords,
    // The effect check looks at every merged pull request, whatever the window shows.
    escapeRateUnknown: unclassifiedCount > 0 || !escapesSwept,
    minMergedPrs: Number(effectCheckMinPrs) > 0 ? Number(effectCheckMinPrs) : EFFECT_CHECK_MIN_MERGED_PRS,
  });

  const findActionForSlots = (slots) => {
    if (!operatorActions || typeof operatorActions !== 'object') return null;
    for (const sid of slots) {
      const rec = operatorActions[sid];
      if (rec && typeof rec === 'object') return rec;
    }
    return null;
  };

  const applyActionRecordToItem = (item, slots) => {
    const act = findActionForSlots(slots);
    if (!act) return item;
    const eff = effectsById.get(String(act.id || '')) || null;
    const view = buildActionStateView(act, eff);
    item.actionState = view;
    if (view.state === 'done') {
      const doneNote = view.link
        ? `Done (${view.link}).${eff ? ` ${eff.summary}` : ''}`
        : `Completed by Coordinator.${eff ? ` ${eff.summary}` : ''}`;
      item.rec = makeRec('done', doneNote, '', '', {
        actionStatus: 'done',
        actionId: view.id,
        link: view.link,
        effect: eff,
      });
      if ('actioned' in item) item.actioned = true;
    } else if (view.state === 'requested' || view.state === 'acknowledged') {
      const isAnalyze = view.action === 'analyze_item';
      item.rec = {
        ...item.rec,
        why: isAnalyze ? ANALYSIS_REQUESTED_WHY : item.rec.why,
        actionKey: isAnalyze ? '' : item.rec.actionKey,
        requested: true,
        actionStatus: view.state,
        actionId: view.id,
      };
    } else if (view.state === 'declined') {
      item.rec = {
        ...item.rec,
        requested: false,
        actionStatus: 'declined',
        declinedReason: view.reason,
        actionId: view.id,
      };
      if ('actioned' in item) item.actioned = false;
    }
    return item;
  };

  for (const c of pitfallCandidates) {
    applyActionRecordToItem(c, [
      `promote_pitfall::${c.key}`,
      `graduate_pitfall::${c.key}`,
      `analyze_item::${c.key}`,
    ]);
  }
  for (const b of latencyBottlenecks) {
    applyActionRecordToItem(b, [`${b.action}::${b.key}`, `analyze_item::${b.key}`]);
  }
  for (const cf of ciWithRecs) {
    const ciKey = String(cf.id || cf.signature || `pr:${cf.pr}`);
    applyActionRecordToItem(cf, [
      `distill_ci_failure::${ciKey}`,
      `file_ci_issue::${ciKey}`,
      `analyze_item::${ciKey}`,
    ]);
  }
  for (const escRow of escapesWithRecs) {
    applyActionRecordToItem(escRow, [
      `distill_escape::escape:${escRow.pr}`,
      `distill_escape::${escRow.pr}`,
      `analyze_item::escape:${escRow.pr}`,
    ]);
  }

  const sortedCandidates = sortByRec(pitfallCandidates);
  const sortedBottlenecks = sortByRec(latencyBottlenecks);
  const sortedCi = sortByRec(ciWithRecs);
  const sortedEscapes = sortByRec(escapesWithRecs);
  const recommendationSummary = {
    latency: summarizeRecs(sortedBottlenecks, latencyResolved),
    ciFailures: summarizeRecs(sortedCi),
    humanEscapes: summarizeRecs(sortedEscapes),
    pitfalls: summarizeRecs(sortedCandidates, singlePrBlips),
  };

  const operatorBrief = buildOperatorBrief({
    pitfallCandidates: sortedCandidates,
    singlePrBlips,
    gate2Churn,
    pitfallHealth,
    areaLabelCoverage,
    latencyBottlenecks: sortedBottlenecks,
    latencyResolved,
    scopedGateBlindSpots: blindSpots,
    slowGate,
    undistilledEscapes: listedEscapes.filter((e) => !e.distilled).length,
    promotedSet,
    operatorActions,
    effectsById,
  });

  return {
    repoSlug,
    window: normWindow,
    totalTrackedAllTime,
    operatorBrief,
    actionEffects,
    actionMeasures,
    recommendationSummary,
    gate2Churn,
    pitfallHealth,
    areaLabelCoverage,
    singlePrBlips,
    latencyResolved,
    scopedGateBlindSpots: blindSpots,
    slowGate,
    kpis: {
      trackedTickets,
      mergedTickets,
      // Where the review figures below come from: 'records' (the transition records) or
      // 'history rows' (a project with no transition records at all).
      reviewSource: reviewsFromRecords ? 'records' : 'history rows',
      gate2Clean: reviewHeadline.gate2Clean,
      gate4Clean: reviewHeadline.gate4Clean,
      bounced: reviewHeadline.bounced,
      advRounds: reviewHeadline.advRounds,
      testRounds: reviewHeadline.testRounds,
      cleanPassRatePct,
      cleanFirstPassPct: cleanPassRatePct,
      bounceRatePct,
      humanEscapeRatePct,
      humanEscapes: humanEscapeCounts,
      forcedReady,
      gateOrder: gateOrderResult.gateOrder,
      gate2CleanPct: reviewHeadline.gate2Clean.pct,
      workingMinutes,
      pausedOrOfflineMinutes,
      humanWaitMinutes,
      workerSteps,
      totalQuota429s,
      tokens: tokensKpi,
      unresolvedCiFailures,
    },
    byModelFamily,
    byModelPairing,
    byArea,
    gateCycleTimes,
    stepTimes: stepTimeResult.steps,
    // Event rows that had no usable time and are in none of the time figures.
    skippedEvents: stepTimeResult.skippedEvents,
    activityWindowMinutes: stepTimeResult.activityWindowMinutes,
    bounceOrigins,
    pitfallCandidates: sortedCandidates,
    humanEscapes: sortedEscapes,
    humanEscapeNote,
    forcedReadyEvents,
    gateOrderViolations: gateOrderResult.gateOrderViolations,
    ciFailures: sortedCi,
    latencySummary,
    latencyBottlenecks: sortedBottlenecks,
  };
}

// Heading for an area section in review-pitfalls.md. The [area:<slug>] tag is what
// `coord_cli.py pitfalls --area <slug>` matches on.
export function pitfallSectionHeading(area) {
  const raw = String(area || '').trim();
  const slug = raw
    .toLowerCase()
    .replace(/^(?:area|inferred):/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!slug || slug === 'repo-wide' || slug === 'unscoped' || slug === 'global') {
    return { slug: 'global', heading: '## [area:global] Repo-wide' };
  }
  const name = slug.replace(/-/g, ' ').replace(/\b[a-z]/g, (ch) => ch.toUpperCase());
  return { slug, heading: `## [area:${slug}] ${name}` };
}

// Read-only pre-flight check for a proposed pitfall promotion. The board never edits or
// creates review-pitfalls.md directly; the Coordinator writes validated single-line
// bullets through `coord_cli.py pitfalls --add`.
export function promotePitfallRule({
  repoRoot,
  pitfallsPath = '',
  area = 'repo-wide',
  origin = 'CODE_BUG',
  ruleText,
  issues = [],
  force = false,
}) {
  if (!repoRoot || !ruleText) {
    return { ok: false, error: 'Missing repoRoot or ruleText' };
  }
  const envPitfalls = (process.env.COORDINATOR_PITFALLS_PATH || '').trim();
  const filePath =
    pitfallsPath || envPitfalls || join(repoRoot, '.agents', 'coordinator', 'review-pitfalls.md');

  const { slug, heading: sectionHeader } = pitfallSectionHeading(area);
  const issueNote = issues.length ? ` (from ${issues.map((i) => `#${i}`).join(', ')})` : '';
  const cleanRule = String(ruleText).trim().replace(/^-\s*/, '');
  const bullet = `- **[${origin}]** ${cleanRule}${cleanRule.includes('#') ? '' : issueNote}`;

  const content = existsSync(filePath) ? readFileSync(filePath, 'utf-8') : '';
  const health = auditPitfallsText(content);
  if (health.status === 'bloated' && !force) {
    return {
      ok: false,
      blocked: true,
      reason: 'pitfalls_bloated',
      pitfallHealth: health,
      path: filePath,
      error: `review-pitfalls.md is over budget (${health.bulletCount} bullets, ${Math.round(
        health.byteSize / 1024
      )} KiB; budget ${health.maxBullets} bullets, ${Math.round(
        health.maxBytes / 1024
      )} KiB). Use "Compact & Graduate Pitfalls" before adding another rule.`,
    };
  }

  if (content && content.includes(cleanRule)) {
    return {
      ok: true,
      passive: true,
      alreadyPresent: true,
      path: filePath,
      areaSlug: slug,
      areaTag: `[area:${slug}]`,
      sectionHeader,
      suggestedBullet: bullet,
      pitfallHealth: health,
    };
  }

  return {
    ok: true,
    passive: true,
    alreadyPresent: false,
    path: filePath,
    areaSlug: slug,
    areaTag: `[area:${slug}]`,
    sectionHeader,
    suggestedBullet: bullet,
    pitfallHealth: health,
  };
}

function readCoordinatorConfigSync(repoRoot) {
  const merged = {};
  for (const name of ['coordinator.json', 'coordinator.local.json']) {
    try {
      const parsed = JSON.parse(
        readFileSync(join(repoRoot, '.agents', 'coordinator', name), 'utf-8')
      );
      if (parsed && typeof parsed === 'object') Object.assign(merged, parsed);
    } catch {
      // missing or unreadable config layer
    }
  }
  return merged;
}

// Everything the Scorecard reads for one repository, in one place, so the board API and
// `coord_cli.py scorecard` produce the same numbers.
export function buildRepoScorecard({
  repoRoot = '',
  repoSlug = '',
  records = [],
  window = 'all',
  promotedKeys = [],
  operatorActions = null,
  settleSeconds = 300,
  catalogModels = [],
  pitfallsPath = '',
  scopedGateBlindSpots = [],
  daemonTokens = null,
} = {}) {
  let pitfallsText = null;
  let scopedGates = null;
  let transitions = [];
  let gateReceipts = [];
  let humanEscapes = [];
  let ciFailures = [];
  let boardMsgs = [];
  let activityWindowMinutes = DEFAULT_ACTIVITY_WINDOW_MINUTES;
  let gateTimeoutSeconds = DEFAULT_GATE_TIMEOUT_SECONDS;
  let resolvedActions = operatorActions;
  if (repoRoot) {
    if (resolvedActions === null) {
      resolvedActions = loadOperatorState(repoRoot).scorecardActions || {};
    }
    const cfg = readCoordinatorConfigSync(repoRoot);
    // A gap longer than this between two signs of activity counts as paused or offline.
    activityWindowMinutes = cfg.activity_window_minutes;
    // A gate receipt counts as activity for no longer than one gate command may run.
    gateTimeoutSeconds = cfg.gate_timeout_seconds;
    scopedGates = cfg.scoped_gates && typeof cfg.scoped_gates === 'object' ? cfg.scoped_gates : null;
    const envPitfalls = (process.env.COORDINATOR_PITFALLS_PATH || '').trim();
    const filePath =
      pitfallsPath || envPitfalls || join(repoRoot, '.agents', 'coordinator', 'review-pitfalls.md');
    try {
      pitfallsText = existsSync(filePath) ? readFileSync(filePath, 'utf-8') : '';
    } catch {
      pitfallsText = null;
    }
    const archive = parseArchiveRecords(repoRoot);
    const archivedTransitions = (archive?.transitions || []).filter(Boolean);
    transitions = [...archivedTransitions, ...parseTransitionRecords(repoRoot)];
    // Board messages kept in the project's own runtime folder: the archived ones and the
    // local board file. A native swarm's board lives outside the project and is not read
    // here, so the board page and the CLI give the same figures.
    boardMsgs = [
      ...(archive?.boardMsgs || []),
      ...parseBoardJsonlFile(join(repoRoot, '.agents', 'coordinator', 'runtime', 'board.jsonl')),
    ];
    gateReceipts = parseGateReceipts(repoRoot);
    humanEscapes = readHumanEscapes(repoRoot, repoSlug);
    ciFailures = readCiFailures(repoRoot, repoSlug);
  }
  const resolvedDaemonTokens =
    daemonTokens !== null
      ? daemonTokens
      : repoRoot
      ? getLedgerStore(repoRoot).getDaemonTokens({ repoSlug })
      : null;
  return computeScorecard(records, {
    repoSlug,
    promotedKeys,
    operatorActions: resolvedActions || {},
    window,
    humanEscapes,
    escapesSwept: repoRoot
      ? escapesWereSwept(repoRoot, repoSlug, humanEscapes, { transitions, records })
      : true,
    ciFailures,
    settleSeconds,
    catalogModels,
    transitions,
    pitfallsText,
    scopedGates,
    gateReceipts,
    scopedGateBlindSpots,
    boardMsgs,
    activityWindowMinutes,
    gateTimeoutSeconds,
    daemonTokens: resolvedDaemonTokens,
  });
}

// One history store per project, shared by every reader in this process.
const ledgerStores = new Map();

export function getLedgerStore(repoRoot = '') {
  const key = repoRoot && isAbsolute(String(repoRoot)) ? resolve(String(repoRoot)) : '';
  let store = ledgerStores.get(key);
  // A project set up after the board first saw it gets its file from then on.
  if (store && !store.ledgerPath && key && ledgerPathForRepo(key)) {
    const fresh = new LedgerStore({ repoRoot: key });
    fresh.adoptRows(store);
    store = fresh;
    ledgerStores.set(key, store);
  }
  if (!store) {
    store = new LedgerStore({ repoRoot: key });
    ledgerStores.set(key, store);
  }
  return store;
}

const STATE_SNAPSHOT_TTL_MS = 1500;
const stateSnapshotCache = new Map();

export function invalidateStateSnapshotCache() {
  stateSnapshotCache.clear();
  listSwarmsCache.clear();
  nativeBrainScanCache = { ts: 0, appDataSig: '', found: [], nonSwarmRecent: [] };
}

const BOARD_ISSUE_WORD_RE = /\bissue\s+#(\d{1,6})\b/gi;
const BOARD_PAREN_ISSUE_RE = /\(\s*(?:Closes|Fixes|Resolves)\s+#(\d{1,6})\b/gi;
const BOARD_CLOSES_GROUP_RE =
  /\bCloses\s+[`'"]?#\d{1,6}[`'"]?(?:\s*(?:,|and|&|\/|\+)\s*(?:Closes\s+)?[`'"]?#\d{1,6}[`'"]?)*/gi;
const BOARD_HASH_NUM_RE = /#(\d{1,6})\b/g;
const BOARD_MENTION_RE = /@([a-zA-Z0-9]+(?:[-_][a-zA-Z0-9]+)*)/g;
const BOARD_PR_CANDIDATE_RE = /\bPR\s+#?(\d{1,6})\b|#(\d{1,6})\b/gi;
const BOARD_EXPLICIT_PR_RE = /\bPR\s+#(\d{1,6})\b/gi;
const BOARD_EPIC_RE = /Parent:\s*Epic\s*#(\d+)/i;
const BOARD_DISPATCH_SIGNAL_RE =
  /PLAN_APPROVED|FAST_TRACK_APPROVED|RED_TESTS|TESTS_APPROVED|DRAFT_PR|LOCAL_PRE_PR_READY|TAKEOVER|MERGED|@dev-|@test-rev-|@adv-rev-/;
const BOARD_LOCAL_PRE_PR_RE = /\bLOCAL_PRE_PR_READY\b/i;
const BRIEF_LEADING_MENTION_RE = /^@([a-zA-Z0-9]+(?:[-_][a-zA-Z0-9]+)*)\b/;
const BRIEF_BUNDLE_PHRASE_RE =
  /\b(?:issues?|tickets?|slices?|bundle(?:\s+[a-z0-9-]+)?)\s*(?:\([^)\n]{0,140}\)|[:\s]+)?(?:for\s+)?[`'"]?(?:Closes\s+)?#\d{1,6}[`'"]?(?:\s*(?:,|and|&|\/|\+)\s*[`'"]?(?:Closes\s+)?#\d{1,6}[`'"]?)+/gi;
const BRIEF_BULLET_ISSUE_RE = /^\s*[-*]\s+[`'"]?#(\d{1,6})[`'"]?\s*:/gm;
const PR_ANNOT_CLOSES_RE =
  /`?\bPR\s*`?#(\d{1,6})`?\s*\(([^)\n]{1,600})\)/gi;

function extractBriefBundleIssues(txt) {
  const seen = new Set();
  const addNum = (raw) => {
    const n = Number(raw);
    if (Number.isInteger(n) && n > 0) seen.add(n);
  };

  const firstLine = txt.split('\n', 1)[0] || '';
  for (const m of firstLine.matchAll(TAG_ISSUE_RE)) {
    addNum(m[1]);
  }
  for (const span of txt.matchAll(BOARD_CLOSES_GROUP_RE)) {
    for (const hm of span[0].matchAll(BOARD_HASH_NUM_RE)) {
      addNum(hm[1]);
    }
  }
  const headSlice = txt.slice(0, 480);
  for (const span of headSlice.matchAll(BRIEF_BUNDLE_PHRASE_RE)) {
    for (const hm of span[0].matchAll(BOARD_HASH_NUM_RE)) {
      addNum(hm[1]);
    }
  }
  const bulletNums = [];
  for (const bm of txt.matchAll(BRIEF_BULLET_ISSUE_RE)) {
    const n = Number(bm[1]);
    if (n > 0 && !bulletNums.includes(n)) bulletNums.push(n);
  }
  if (bulletNums.length >= 2) {
    for (const n of bulletNums) seen.add(n);
  }
  return [...seen];
}

function indexTicketBoardMessages(ticketBoardMsgs) {
  const entries = new Array(ticketBoardMsgs.length);
  const byIssue = new Map();
  const byWorker = new Map();
  const byPrCandidate = new Map();
  const explicitPrRefs = new Set();
  const prClosesHints = new Map();

  const pushIdx = (map, key, idx) => {
    let arr = map.get(key);
    if (!arr) {
      arr = [];
      map.set(key, arr);
    }
    if (arr.length === 0 || arr[arr.length - 1] !== idx) {
      arr.push(idx);
    }
  };

  const timeMsCache = new Map();
  for (let idx = 0; idx < ticketBoardMsgs.length; idx++) {
    const msg = ticketBoardMsgs[idx];
    const txt = String(msg.text || '');
    const agent = String(msg.agent || '');
    const rawTime = String(msg.time || '');
    const shortTime = rawTime.split(' ')[1] || rawTime || '';
    let timeMs = timeMsCache.get(rawTime);
    if (timeMs === undefined) {
      timeMs = parseBoardTimeMs(rawTime);
      timeMsCache.set(rawTime, timeMs);
    }
    const kind = msg.kind || 'post';
    const issueField = typeof msg.issue === 'number' && msg.issue > 0 ? msg.issue : 0;

    const hasHash = txt.includes('#');
    const hasAt = txt.includes('@');
    const hasPrLetter = txt.includes('PR') || txt.includes('pr') || txt.includes('Pr');

    const tagIssues = [];
    const prRefs = [];
    const issueSetLocal = new Set();
    if (issueField > 0) issueSetLocal.add(issueField);

    if (hasHash) {
      if (txt.includes('[#')) {
        for (const n of extractLeadingTagIssues(txt)) {
          tagIssues.push(n);
          issueSetLocal.add(n);
        }
      }
      if (txt.includes('issue') || txt.includes('Issue') || txt.includes('ISSUE')) {
        for (const m of txt.matchAll(BOARD_ISSUE_WORD_RE)) {
          const n = Number(m[1]);
          if (n > 0) issueSetLocal.add(n);
        }
      }
      if (txt.includes('(')) {
        for (const m of txt.matchAll(BOARD_PAREN_ISSUE_RE)) {
          const n = Number(m[1]);
          if (n > 0) issueSetLocal.add(n);
        }
      }
      if (txt.includes('Closes') || txt.includes('closes') || txt.includes('CLOSES')) {
        for (const span of txt.matchAll(BOARD_CLOSES_GROUP_RE)) {
          for (const hm of span[0].matchAll(BOARD_HASH_NUM_RE)) {
            const n = Number(hm[1]);
            if (n > 0) issueSetLocal.add(n);
          }
        }
      }
    }

    const workerSetLocal = new Set();
    if (agent) workerSetLocal.add(agent);
    if (hasAt) {
      for (const m of txt.matchAll(BOARD_MENTION_RE)) {
        if (m[1]) workerSetLocal.add(m[1]);
      }
    }

    const prSetLocal = new Set();
    if (hasHash || hasPrLetter) {
      for (const m of txt.matchAll(BOARD_PR_CANDIDATE_RE)) {
        const n = Number(m[1] || m[2]);
        if (n > 0) prSetLocal.add(n);
      }
    }

    if (hasPrLetter) {
      for (const m of txt.matchAll(BOARD_EXPLICIT_PR_RE)) {
        const prNum = Number(m[1]);
        if (prNum > 0) {
          explicitPrRefs.add(prNum);
          prRefs.push(prNum);
        }
      }
      if (txt.includes('(')) {
        for (const pm of txt.matchAll(PR_ANNOT_CLOSES_RE)) {
          const prNum = Number(pm[1]);
          const inner = String(pm[2] || '').trim();
          if (!(prNum > 0) || !inner) continue;
          explicitPrRefs.add(prNum);
          if (!prRefs.includes(prNum)) prRefs.push(prNum);
          for (const cSpan of inner.matchAll(BOARD_CLOSES_GROUP_RE)) {
            let hintSet = prClosesHints.get(prNum);
            if (!hintSet) {
              hintSet = new Set();
              prClosesHints.set(prNum, hintSet);
            }
            for (const hm of cSpan[0].matchAll(BOARD_HASH_NUM_RE)) {
              const cNum = Number(hm[1]);
              if (cNum > 0) hintSet.add(cNum);
            }
          }
        }
      }
    }

    let briefTargetWorker = '';
    let briefBundleIssues = [];
    if (kind === 'brief') {
      const lead = BRIEF_LEADING_MENTION_RE.exec(txt.trimStart());
      if (lead?.[1]) briefTargetWorker = lead[1];
      briefBundleIssues = extractBriefBundleIssues(txt);
    }

    const epicMatch = txt.includes('Epic') || txt.includes('epic') ? BOARD_EPIC_RE.exec(txt) : null;
    const entry = {
      idx,
      seq: msg.seq,
      issueField,
      shortTime,
      rawTime,
      timeMs,
      agent,
      kind,
      rawText: txt,
      flatFull: oneLine(txt, 260),
      epicLabel: epicMatch ? `E#${epicMatch[1]}` : '',
      hasLocalPrePrReady:
        (txt.includes('LOCAL_PRE') || txt.includes('local_pre')) && BOARD_LOCAL_PRE_PR_RE.test(txt),
      hasDispatchSignal: BOARD_DISPATCH_SIGNAL_RE.test(txt),
      tagIssues,
      prRefs,
      briefTargetWorker,
      briefBundleIssues,
    };
    entries[idx] = entry;

    for (const iss of issueSetLocal) pushIdx(byIssue, iss, idx);
    for (const wn of workerSetLocal) pushIdx(byWorker, wn, idx);
    for (const pNum of prSetLocal) pushIdx(byPrCandidate, pNum, idx);
  }

  return {
    entries,
    byIssue,
    byWorker,
    byPrCandidate,
    explicitPrRefs,
    prClosesHints,
  };
}

const boardIndexCache = new Map();
const fixtureBoardWeakCache = new WeakMap();

function buildOrGetBoardIndex(boardCacheId, archivedBoardMsgs, boardMsgs) {
  if (boardCacheId) {
    const hit = boardIndexCache.get(boardCacheId);
    if (hit && hit.archRef === archivedBoardMsgs && hit.liveRef === boardMsgs) {
      return hit;
    }
  } else if (
    Array.isArray(boardMsgs) &&
    (!Array.isArray(archivedBoardMsgs) || archivedBoardMsgs.length === 0)
  ) {
    const weakHit = fixtureBoardWeakCache.get(boardMsgs);
    if (weakHit && weakHit.len === boardMsgs.length) {
      return weakHit.res;
    }
  }
  const seenBoardMsgKeys = new Set();
  const ticketBoardMsgs = [];
  const sourceList =
    Array.isArray(archivedBoardMsgs) && archivedBoardMsgs.length > 0
      ? [...archivedBoardMsgs, ...boardMsgs]
      : boardMsgs;
  for (const m of sourceList) {
    if (!m || typeof m.seq !== 'number') continue;
    const txt = m.text || '';
    const mKey = `${m.seq}:${m.issue ?? ''}:${m.time || ''}:${m.agent || ''}:${txt.length}:${txt.slice(0, 48)}`;
    if (seenBoardMsgKeys.has(mKey)) continue;
    seenBoardMsgKeys.add(mKey);
    ticketBoardMsgs.push(m);
  }
  const boardIndex = indexTicketBoardMessages(ticketBoardMsgs);
  const res = { archRef: archivedBoardMsgs, liveRef: boardMsgs, ticketBoardMsgs, boardIndex };
  if (boardCacheId) {
    boardIndexCache.set(boardCacheId, res);
  } else if (
    Array.isArray(boardMsgs) &&
    (!Array.isArray(archivedBoardMsgs) || archivedBoardMsgs.length === 0)
  ) {
    fixtureBoardWeakCache.set(boardMsgs, { len: boardMsgs.length, res });
  }
  return res;
}

export function validateBoardState(
  state,
  {
    transitions = [],
    knownPrNumbers = null,
    issuesMap = null,
    cachedTitles = null,
  } = {}
) {
  const warnings = [];
  const tickets = Array.isArray(state?.tickets) ? state.tickets : [];
  const transList = Array.isArray(transitions) ? transitions : [];
  const knownPrSet =
    knownPrNumbers instanceof Set
      ? knownPrNumbers
      : Array.isArray(knownPrNumbers)
      ? new Set(knownPrNumbers.map((n) => Number(n)).filter((n) => n > 0))
      : new Set();

  const mergedSeqByIssue = new Map();
  const mergedMsByIssue = new Map();
  const reopenSeqByIssue = new Map();
  const reopenMsByIssue = new Map();
  for (const tr of transList) {
    const iss = Number(tr?.issue || 0);
    if (!(iss > 0)) continue;
    const ev = String(tr?.event || '').toUpperCase();
    const seq = Number(tr?.seq || 0);
    const ms = parseBoardTimeMs(tr?.ts);
    const tPr = Number(tr?.pr || 0);
    if (tPr > 0 && ev !== 'LOCAL_PRE_PR_READY' && (!issuesMap || !issuesMap[tPr])) {
      knownPrSet.add(tPr);
    }
    if (ev === 'MERGED') {
      mergedSeqByIssue.set(iss, Math.max(mergedSeqByIssue.get(iss) ?? -1, seq));
      mergedMsByIssue.set(iss, Math.max(mergedMsByIssue.get(iss) ?? 0, ms));
    } else if (ev === 'REOPENED') {
      reopenSeqByIssue.set(iss, Math.max(reopenSeqByIssue.get(iss) ?? -1, seq));
      reopenMsByIssue.set(iss, Math.max(reopenMsByIssue.get(iss) ?? 0, ms));
    }
  }

  for (const t of tickets) {
    const iss = Number(t?.issue || 0);
    const gate = Number(t?.gate || 0);
    const title = String(t?.title || '').trim();
    const hasOpenPr = Boolean(t?.pr && !t.pr.isStub);

    // Invariant 1: Zero tickets with a MERGED transition (and no newer typed REOPENED transition
    // or open PR) appear in Gates 1-5.
    if (gate >= 1 && gate <= 5 && mergedSeqByIssue.has(iss) && !hasOpenPr) {
      const mSeq = mergedSeqByIssue.get(iss) ?? -1;
      const mMs = mergedMsByIssue.get(iss) ?? 0;
      const rSeq = reopenSeqByIssue.get(iss) ?? -1;
      const rMs = reopenMsByIssue.get(iss) ?? 0;
      const hasNewerReopen =
        reopenSeqByIssue.has(iss) &&
        ((mSeq >= 0 && rSeq > 0 ? rSeq > mSeq : false) || (mMs > 0 && rMs > mMs));
      if (!hasNewerReopen) {
        warnings.push({
          code: 'TERMINAL_MERGED_IN_ACTIVE_GATE',
          issue: iss,
          gate,
          message: `Ticket #${iss} has a MERGED transition without a newer REOPENED transition or open PR, but appeared in Gate ${gate}.`,
        });
      }
    }

    // Invariant 2: Zero tickets have titles starting with timestamps/digits from chat snippets
    // or regressing from a cached real title to `Issue #<N>`.
    if (
      /^(?:wake\s+after\s+)?\d{1,2}:\d{2}(?::\d{2})?/i.test(title) ||
      /^\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}/.test(title)
    ) {
      warnings.push({
        code: 'CORRUPT_CHAT_TIMESTAMP_TITLE',
        issue: iss,
        title,
        message: `Ticket #${iss} has a chat-timestamp snippet as its title: "${title}".`,
      });
    }
    const priorKnownTitle =
      (cachedTitles && (cachedTitles[iss] || cachedTitles[String(iss)])) ||
      (issuesMap && issuesMap[iss]?.title) ||
      '';
    if (
      isRealTicketTitle(priorKnownTitle, iss) &&
      (title === `Issue #${iss}` || title === `PR #${iss}` || !title)
    ) {
      warnings.push({
        code: 'REGRESSED_CACHED_TITLE',
        issue: iss,
        title,
        expectedTitle: priorKnownTitle,
        message: `Ticket #${iss} regressed from known real title "${priorKnownTitle}" to "${title}".`,
      });
    }

    // Invariant 3: Zero knownPrNumbers appear as standalone non-isPrBackedTicket issue cards.
    if (
      knownPrSet.has(iss) &&
      !t?.isPrBackedTicket &&
      (!issuesMap || !issuesMap[iss])
    ) {
      warnings.push({
        code: 'PR_NUMBER_LEAKED_AS_ISSUE_CARD',
        issue: iss,
        message: `Known PR #${iss} leaked onto the board as a non-PR-backed issue card.`,
      });
    }

    // Invariant 4: Zero tickets in Gates 1-3 with all workers killed (and no active worktree
    // or open PR) claim active "Scoping plan" / "Writing red tests" / "Implementation in progress" sub-phases.
    const workers = Array.isArray(t?.workers) ? t.workers : [];
    const allKilled = workers.length > 0 && workers.every((w) => Boolean(w.killed));
    if (gate >= 1 && gate <= 3 && allKilled && !t?.worktree && !hasOpenPr) {
      const sp = String(t?.subPhase || '');
      if (
        /Scoping plan|Writing red tests|Auditing red tests|Fixing red tests|Implementation in progress|Implementing & running local gate/i.test(
          sp
        )
      ) {
        warnings.push({
          code: 'ORPHANED_ALL_KILLED_ACTIVE_SUBPHASE',
          issue: iss,
          gate,
          subPhase: sp,
          message: `Ticket #${iss} in Gate ${gate} has 100% killed workers and no worktree/PR, but claims active subPhase "${sp}".`,
        });
      }
    }
  }

  return {
    ok: warnings.length === 0,
    warnings,
  };
}

function computeStalePausedIssues(pausedIssues = {}, tickets = []) {
  if (!pausedIssues || typeof pausedIssues !== 'object' || Array.isArray(pausedIssues)) return [];
  const onBoard = new Set(
    (Array.isArray(tickets) ? tickets : []).map((t) => Number(t?.issue)).filter((n) => n > 0)
  );
  const stale = [];
  for (const [rawKey, val] of Object.entries(pausedIssues)) {
    if (!val) continue;
    const key = String(rawKey);
    const num = Number(key);
    const isIssueNum = Number.isInteger(num) && num > 0 && String(num) === key.trim();
    if (isIssueNum && onBoard.has(num)) continue;
    const detail =
      val && typeof val === 'object' && !Array.isArray(val)
        ? String(val.reason || val.title || val.note || '').trim()
        : '';
    stale.push({
      key,
      issue: isIssueNum ? num : null,
      label: isIssueNum ? `#${num}` : key,
      detail,
      stale: true,
    });
  }
  stale.sort((a, b) => {
    if (a.issue !== null && b.issue !== null) return a.issue - b.issue;
    if (a.issue !== null) return -1;
    if (b.issue !== null) return 1;
    return a.key.localeCompare(b.key);
  });
  return stale;
}

/**
 * The board's state answer. Every answer, demo and cached ones included, carries the
 * plugin version so that the page and `coord_cli.py --version` agree.
 */
export function buildFullState(...args) {
  const state = buildFullStateWithoutVersion(...args);
  if (!state || typeof state !== 'object') return state;
  const { version, commit, modified, label } = getPluginVersion();
  const plugin = { version, commit, modified, label };
  const isDemo = Boolean(args[0]?.demo);
  const pluginUpdate = isDemo
    ? { updatedOnDisk: false, runningCommit: commit, diskCommit: commit, message: '' }
    : defaultPluginUpdateChecker();
  if (!Object.isExtensible(state)) return { ...state, plugin, pluginUpdate };
  state.plugin = plugin;
  state.pluginUpdate = pluginUpdate;
  return state;
}

function buildFullStateWithoutVersion(
  {
    requestedSwarmId = '',
    currentConvId = '',
    explicitRepoDir = '',
    explicitMultiProject = false,
    demo = false,
    demoStep = null,
  } = {},
  fixture = null,
  runtimeOpts = {}
) {
  const validDemoStep = demo ? parseDemoStep(demoStep) : null;
  const hasRuntimeOpts = Boolean(runtimeOpts && Object.keys(runtimeOpts).length > 0);
  const canUseSnapshotCache = !fixture && !hasRuntimeOpts;
  const runtimeAppDataDirs = Array.isArray(runtimeOpts?.appDataDirs)
    ? runtimeOpts.appDataDirs
    : null;
  let resolvedExplicitRepo = explicitRepoDir
    ? projectRootOfFolder(explicitRepoDir, { appDataDirs: runtimeAppDataDirs }) || ''
    : '';
  // What the host knows about this conversation. Never waited for: an answer that is not
  // in yet means "not known" for this refresh.
  const convLookup =
    fixture || demo
      ? null
      : runtimeOpts?.convLookup !== undefined
      ? runtimeOpts.convLookup
      : activeConversationLookup;
  const convInfo = convLookup && currentConvId ? convLookup.get(currentConvId) : null;
  // The project of the conversation the page was opened from: the folder the page sent,
  // else the folder the host reports.
  // Folders in more than one project, as the page or the host reports them: no folder
  // decides, and the first one is not taken.
  const multiProject = !demo && Boolean(explicitMultiProject || convInfo?.multiProject);
  if (multiProject) resolvedExplicitRepo = '';
  // What the host said earlier about one folder does not stand against two projects now.
  const placedInfo = multiProject && convInfo
    ? { ...convInfo, known: false, folderRoot: '', outsideProject: false, multiProject: true }
    : convInfo;
  let convProjectRoot = resolvedExplicitRepo || (placedInfo?.known ? placedInfo.folderRoot : '');
  let noProjectReason = multiProject ? PROJECT_MULTI_MESSAGE : '';
  const primaryCacheKey =
    demo || requestedSwarmId || convProjectRoot || currentConvId
      ? `${stateCacheKey({ requestedSwarmId, convProjectRoot, currentConvId, demo, demoStep: validDemoStep })}${multiProject ? '::multi' : ''}`
      : '';
  const cacheNowMs = Date.now();
  if (canUseSnapshotCache && primaryCacheKey) {
    const cached = stateSnapshotCache.get(primaryCacheKey);
    if (cached && cacheNowMs - cached.ts < STATE_SNAPSHOT_TTL_MS) {
      return cached.data;
    }
  }

  if (demo) {
    const demoData = buildDemoState({ step: validDemoStep });
    demoData.dataWarnings = shapeDataWarnings(demoData.dataWarnings);
    demoData.projectDataAudit = emptyProjectDataAudit();
    if (canUseSnapshotCache && primaryCacheKey) {
      stateSnapshotCache.set(primaryCacheKey, { ts: cacheNowMs, data: demoData });
    }
    return demoData;
  }

  const listOpts = Array.isArray(runtimeOpts?.appDataDirs)
    ? { appDataDirs: runtimeOpts.appDataDirs, skipEnvRepo: true, cwd: null }
    : {};
  const swarms = fixture
    ? Array.isArray(fixture.swarms)
      ? fixture.swarms
      : fixture.swarm
      ? [fixture.swarm]
      : []
    : withHostProjects(
        listSwarms(currentConvId, convProjectRoot, listOpts),
        convLookup,
        [requestedSwarmId, currentConvId, convInfo?.rootConversationId || ''],
        { appDataDirs: listOpts.appDataDirs || null }
      );
  if (!fixture && cloneNameConflict(swarms, currentConvId, convInfo)) {
    resolvedExplicitRepo = '';
    convProjectRoot = '';
    noProjectReason = PROJECT_CLONE_NAME_MESSAGE;
  }
  const activeSwarm = fixture
    ? fixture.swarm || (requestedSwarmId ? selectSwarm(swarms, requestedSwarmId, currentConvId, resolvedExplicitRepo) : swarms[0] || null)
    : selectSwarm(swarms, requestedSwarmId, currentConvId, resolvedExplicitRepo, {
        convInfo: placedInfo,
        lookupActive: Boolean(convLookup) || Boolean(noProjectReason),
        appDataDirs: listOpts.appDataDirs || null,
      });
  // A swarm picked by hand that is no longer there: the page is told, and drops it.
  const requestedSwarmMissing = Boolean(
    requestedSwarmId && !swarms.some((s) => s.id === requestedSwarmId)
  );
  const selection = !activeSwarm
    ? 'none'
    : requestedSwarmId && activeSwarm.id === requestedSwarmId
    ? 'requested'
    : 'auto';
  const mayRefresh = !fixture && !runtimeOpts?.noRefresh;
  if (!activeSwarm) {
    // The conversation's own project, or one the operator named in the environment. The
    // plugin's folder and the folder the board runs in are never used: with no project
    // the answer is empty and no project's files are read or written.
    const fallbackRepoRoot =
      convProjectRoot ||
      (fixture || noProjectReason
        ? ''
        : projectRootOfFolder(process.env.COORDINATOR_TARGET_REPO || '', {
            appDataDirs: runtimeAppDataDirs,
          }));
    const rc = getRepoCache(fallbackRepoRoot);
    if (fallbackRepoRoot && !fixture) rc.viewOnly = true;
    if (fallbackRepoRoot && mayRefresh) {
      kickRepoRefresh(fallbackRepoRoot, false);
    }
    const projectUnknown = !fallbackRepoRoot;
    const noSwarmOpState = !fixture && !projectUnknown ? loadOperatorState(fallbackRepoRoot) : null;
    return {
      demo: false,
      nowUtc: new Date().toISOString(),
      activeRepoRoot: fallbackRepoRoot,
      conversationRepoRoot: convProjectRoot,
      projectUnknown,
      projectUnknownReason: projectUnknown ? noProjectReason || PROJECT_UNKNOWN_MESSAGE : '',
      selection,
      requestedSwarmMissing,
      repo: rc.info.data,
      githubSync: buildGithubSyncStatus({
        lastSuccessAt: rc.sync?.lastSuccessAt || '',
        stale: Boolean(rc.sync?.stale),
        warning: rc.sync?.warning || '',
        error: rc.prs?.error || '',
      }),
      integrityWarnings: [],
      dataWarnings:
        fixture || projectUnknown
          ? []
          : getDataWarnings(fallbackRepoRoot, null, {
              notSetUp: Boolean(convProjectRoot && fallbackRepoRoot === convProjectRoot),
              allowNotSetUp: !convProjectRoot || fallbackRepoRoot === convProjectRoot,
            }),
      projectDataAudit:
        fixture || projectUnknown
          ? emptyProjectDataAudit()
          : buildProjectDataAuditSummary(fallbackRepoRoot, { swarms }),
      // Swarms of other projects stay in the list, marked as such, so they can be picked.
      swarms: swarmsForPage(swarms, fallbackRepoRoot, projectUnknown ? '' : rc.info.data?.repoSlug || ''),
      swarm: null,
      stalePausedIssues: computeStalePausedIssues(noSwarmOpState?.pausedIssues, []),
      quotaPools: quotaCache.pools,
      availableModels: quotaCache.models,
      crossFamilyStatus: computeCrossFamilyStatus({
        crossFamilyReview: rc.info.data?.crossFamilyReview !== false,
        minCrossFamilyQuotaPct: rc.info.data?.minCrossFamilyQuotaPct ?? 15,
        models: quotaCache.models,
        pools: quotaCache.pools,
      }),
      worktrees: rc.worktrees.summary,
      tickets: [],
      reviewQueue: [],
      reviewDigestMarkdown: formatReviewDigestMarkdown([], rc.info.data),
      upNext: buildUpNextQueue(rc.backlog.data, [], rc.info.data?.webBaseUrl || '', {
        recommendedWaveLanes: resolveRecommendedWaveLanes(rc.info.data),
      }),
      daemons: [],
      escalation: null,
    };
  }

  const resolvedSwarmCacheKey = `swarm::${activeSwarm.id}::${activeSwarm.repoRoot || ''}::${selection}::${convProjectRoot}::${requestedSwarmMissing ? 'gone' : ''}`;
  if (canUseSnapshotCache) {
    const cachedBySwarm = stateSnapshotCache.get(resolvedSwarmCacheKey);
    if (cachedBySwarm && cacheNowMs - cachedBySwarm.ts < STATE_SNAPSHOT_TTL_MS) {
      return cachedBySwarm.data;
    }
  }

  const {
    id: swarmId,
    isLocalBoard,
    appData,
    boardPath,
    title,
    members: rawMembers = {},
  } = activeSwarm;
  const isArchivedSwarm = Boolean(activeSwarm.isArchived && !isLocalBoard);
  const boardMsgs = fixture ? fixture.boardMsgs || [] : parseBoardJsonlFile(boardPath);

  const activeCatalogModels = fixture?.availableModels || quotaCache.models || [];
  const enrichedMembers = {};
  const enrichNowMs = runtimeOpts?.nowMs || fixture?.nowMs || Date.now();
  for (const [name, m] of Object.entries(rawMembers)) {
    const conv = m?.conversation_id || '';
    const tr = fixture
      ? m?.tr || null
      : summarizeTranscript(appData, conv, { killed: Boolean(m?.killed) });
    let state = 'waiting';
    let retryingError = false;
    if (m?.killed) state = 'killed';
    else if (tr) {
      state = tr.runState;
      // A trailing error on a member the runtime still reports as working is an automatic
      // retry in flight. It becomes a real halt when the member stops working or the error
      // sits unrecovered past the grace window.
      if (state === 'error' && (m?.state === 'working' || m?.wake_mode === 'working')) {
        const errAtMs = Number(tr.errorAtMs) > 0 ? Number(tr.errorAtMs) : Number(tr.mtime) || 0;
        const withinGrace =
          errAtMs > 0 ? enrichNowMs - errAtMs <= RETRY_ERROR_GRACE_MS : Number(tr.retryAttempt) > 0;
        if (withinGrace) {
          state = 'working';
          retryingError = true;
        }
      }
      if (state === 'working' && !retryingError && Date.now() - tr.mtime > STALL_MS) {
        state = 'stalled';
      }
    } else if (m?.wake_mode === 'working') {
      state = 'working';
    }
    const retryAttempt = retryingError ? Number(tr?.retryAttempt) || 0 : 0;

    const modelSlug = m?.applied_model || m?.desired_model || m?.model || 'inherit';
    const modelLabel = m?.model_display_name || m?.label || '';
    let modelFamily = resolveModelFamily(modelSlug, activeCatalogModels);
    if (modelLabel && (modelFamily === modelSlug || modelFamily === 'Custom' || modelFamily === 'Other')) {
      modelFamily = resolveModelFamily(`${modelSlug} ${modelLabel}`, activeCatalogModels);
    }

    enrichedMembers[name] = {
      name,
      conversationId: conv,
      role: m?.role || 'worker',
      model: modelSlug,
      modelFamily,
      killed: Boolean(m?.killed),
      state,
      lastReadSeq: m?.last_read_seq || 0,
      steps: tr?.totalSteps || 0,
      plannerStepIdx: tr?.lastPlannerStepIdx ?? -1,
      errorStepIdx: tr?.lastErrorStepIdx ?? -1,
      activity: m?.killed
        ? 'Reaped after gate completion'
        : retryingError
        ? retryAttempt > 0
          ? `⟳ Retrying API error (attempt ${retryAttempt})…`
          : '⟳ Retrying after API error…'
        : tr?.lastActivity || 'Idle',
      retryingError,
      retryAttempt,
      quotaError: Boolean(!m?.killed && tr?.quotaError),
      errorReason: !m?.killed ? tr?.errorReason || '' : '',
      tail: tr?.tail || [],
      tokenUsage: tr?.tokenUsage || m?.tokenUsage || null,
      tr,
    };
  }

  // The project is the swarm's own, never the folder the page was opened from: a swarm of
  // another project, picked by hand or joined as a member, reads and writes only its own
  // project. When the swarm's project cannot be told it is '' and no project file is
  // touched.
  const usedFallbackRoot = Boolean(activeSwarm._learnedRepoRoot || activeSwarm._rememberedRepoRoot);
  const swarmPathOpts = listOpts.appDataDirs
    ? { appDataDirs: listOpts.appDataDirs }
    : appData
    ? { appDataDirs: [appData] }
    : {};
  let repoRoot = fixture
    ? fixture.repoRoot || activeSwarm.repoRoot || ''
    : usedFallbackRoot
    ? inferRepoRootFromSwarm(
        { ...activeSwarm, repoRoot: '' },
        boardMsgs,
        enrichedMembers,
        swarmPathOpts
      ) ||
      activeSwarm.repoRoot ||
      ''
    : inferRepoRootFromSwarm(activeSwarm, boardMsgs, enrichedMembers, swarmPathOpts);
  if (!fixture && repoRoot && !isLocalBoard) {
    rememberedSwarmRepoRoots.set(swarmId, repoRoot);
  }
  if (!fixture && usedFallbackRoot && repoRoot && repoRoot !== activeSwarm.repoRoot) {
    // A message or transcript later named another folder; it beats the learned/remembered one.
    learnedSwarmRepoRoots.delete(swarmId);
    activeSwarm.repoRoot = repoRoot;
    activeSwarm.repoSlug = readLocalRepoMetadataSync(repoRoot).repoSlug || '';
    delete activeSwarm._learnedRepoRoot;
    delete activeSwarm._rememberedRepoRoot;
  }
  if (!fixture && !repoRoot && !isLocalBoard && !multiProject && !noProjectReason && convProjectRoot) {
    const isCoordinatorChat = Boolean(currentConvId && currentConvId === swarmId);
    const isListedWorker = Boolean(
      currentConvId &&
        Object.values(rawMembers || {}).some((m) => m?.conversation_id === currentConvId)
    );
    const folderSlug = readLocalRepoMetadataSync(convProjectRoot).repoSlug;
    const hostConfirmsProject = Boolean(
      isListedWorker &&
        placedInfo?.known &&
        placedInfo.folderRoot === convProjectRoot &&
        placedInfo.slug &&
        placedInfo.slug === folderSlug
    );
    if (isCoordinatorChat || hostConfirmsProject) {
      repoRoot = convProjectRoot;
      learnedSwarmRepoRoots.set(swarmId, repoRoot);
      activeSwarm.repoRoot = repoRoot;
      activeSwarm.repoSlug = folderSlug || '';
      activeSwarm._learnedRepoRoot = true;
      invalidateStateSnapshotCache();
      listSwarmsCache.clear();
    }
  }
  const projectUnknown = !fixture && !repoRoot;
  const rc = getRepoCache(repoRoot);
  if (repoRoot && !fixture) rc.viewOnly = false;
  if (repoRoot && mayRefresh) {
    kickRepoRefresh(repoRoot, false);
  }
  const repoInfo = fixture?.repo || rc.info.data;
  const archiveData = fixture
    ? fixture.archive || { transitions: [], boardMsgs: [] }
    : parseArchiveRecords(repoRoot);
  const liveTransitions = fixture ? fixture.transitions || [] : parseTransitionRecords(repoRoot);
  const archivedTransitions = Array.isArray(archiveData?.transitions) ? archiveData.transitions : [];
  const seenTransitionKeys = new Set();
  const transitions = [];
  for (const tr of [...archivedTransitions, ...liveTransitions]) {
    if (!tr || !(Number(tr.issue) > 0) || typeof tr.event !== 'string') continue;
    const trKey = `${tr.issue}:${tr.seq ?? ''}:${tr.event}:${tr.ts || ''}:${tr.pr || ''}`;
    if (seenTransitionKeys.has(trKey)) continue;
    seenTransitionKeys.add(trKey);
    transitions.push(tr);
  }
  const archivedBoardMsgs = isArchivedSwarm
    ? []
    : Array.isArray(archiveData?.boardMsgs)
    ? archiveData.boardMsgs
    : [];
  const { ticketBoardMsgs, boardIndex } = buildOrGetBoardIndex(
    fixture ? '' : `${swarmId}::${repoRoot}::${isArchivedSwarm ? '1' : '0'}`,
    archivedBoardMsgs,
    boardMsgs
  );
  const rawPrsList = fixture
    ? fixture.prs || (Array.isArray(fixture.ghMetaCache?.open_prs) ? fixture.ghMetaCache.open_prs : [])
    : rc.prs.list;
  // Never overlay current open PRs onto a retired/archived swarm snapshot
  const prsList = isArchivedSwarm ? [] : rawPrsList;
  const suppressedOpenPrCount = isArchivedSwarm ? rawPrsList.length : 0;
  const prsUpdatedAt = isArchivedSwarm ? 0 : fixture ? fixture.prsUpdatedAt ?? 0 : rc.prs.updatedAt;
  const diskMeta = fixture
    ? fixture.ghMetaCache || (fixture.repoRoot ? readGhMetaCache(fixture.repoRoot) : null)
    : null;
  const mergedPrsMap = fixture
    ? { ...(diskMeta?.mergedPrs || {}), ...(fixture.mergedPrs || {}) }
    : rc.mergedPrs.map;
  const tombstonesMap = fixture
    ? { ...(diskMeta?.tombstones || {}), ...(fixture.tombstones || {}) }
    : rc.tombstones || {};
  const backlogData = isArchivedSwarm
    ? null
    : fixture
    ? fixture.backlog !== undefined
      ? fixture.backlog
      : null
    : rc.backlog.data;
  const baseIssuesMap = fixture
    ? { ...(diskMeta?.issues || {}), ...(fixture.issues || {}) }
    : rc.issues.map;
  const issuesMap = { ...baseIssuesMap };
  if (backlogData && typeof backlogData === 'object') {
    for (const b of [
      'dispatchable_ready',
      'soft_ready',
      'in_flight_pr',
      'blocked',
      'human_only',
      'teammate_lane',
      'epics_and_trackers',
      'not_ready',
    ]) {
      for (const it of Array.isArray(backlogData[b]) ? backlogData[b] : []) {
        const num = Number(it?.number || 0);
        if (!num) continue;
        const existing = issuesMap[num];
        if (!existing) {
          issuesMap[num] = {
            number: num,
            title: String(it.title || `Issue #${num}`),
            state: 'OPEN',
            labels: Array.isArray(it.labels) ? it.labels.map((l) => String(l || '')) : [],
            url: it.url ? String(it.url) : '',
          };
        } else if (!existing.url && it.url) {
          issuesMap[num] = { ...existing, url: String(it.url) };
        }
      }
    }
  }

  const skipTrackerIssues = new Set([
    ...Object.values(repoInfo.nitCollectorIssues || {}).map((n) => Number(n)),
    ...(repoInfo.trackerIssueNumbers || []).map((n) => Number(n)),
  ]);

  // Issues that something other than a worker, branch or folder name shows to be in the
  // pipeline. A later number in such a name (`dev-300-301`, `adv-rev-129-1`) counts as an
  // issue only when it is in this set, or when the worker's own brief names it as a
  // bundle member; otherwise it is a copy number.
  const evidencedIssues = new Set();
  const addIssueEvidence = (raw) => {
    const n = Number(raw);
    if (Number.isInteger(n) && n > 0) evidencedIssues.add(n);
  };
  // A transition record exists for it.
  for (const tr of transitions) addIssueEvidence(tr.issue);
  // A pull request closes it, relates to it, or names it in its title.
  for (const pr of prsList) {
    for (const n of Array.isArray(pr?.closing_issues) ? pr.closing_issues : []) addIssueEvidence(n);
    for (const n of Array.isArray(pr?.related_issues) ? pr.related_issues : []) addIssueEvidence(n);
    for (const n of extractIssuesFromPr({ number: pr?.number, title: pr?.title || '' })) {
      addIssueEvidence(n);
    }
  }
  for (const mp of Object.values(mergedPrsMap || {})) {
    for (const n of extractMergedPrIssues(mp)) addIssueEvidence(n);
  }
  // A dispatch record lists it: a brief that names its tickets, a typed board post for the
  // issue, or a tagged post that carries a dispatch or gate signal.
  for (const entry of boardIndex.entries) {
    if (entry.kind === 'brief') for (const n of entry.briefBundleIssues) addIssueEvidence(n);
    if (entry.issueField > 0) addIssueEvidence(entry.issueField);
    if (entry.hasDispatchSignal) for (const n of entry.tagIssues) addIssueEvidence(n);
  }
  // A lock or gate record lists it: an edit lock from the backlog, a ticket the backlog
  // links to an open pull request, or a local gate run.
  if (backlogData && typeof backlogData === 'object') {
    const editLocks =
      backlogData.active_edit_files && typeof backlogData.active_edit_files === 'object'
        ? Object.values(backlogData.active_edit_files)
        : [];
    for (const holders of editLocks) {
      for (const n of Array.isArray(holders) ? holders : [holders]) addIssueEvidence(n);
    }
    for (const it of Array.isArray(backlogData.in_flight_pr) ? backlogData.in_flight_pr : []) {
      addIssueEvidence(it?.number);
    }
  }
  const evidenceGateReceipts = fixture
    ? Array.isArray(fixture.gateReceipts)
      ? fixture.gateReceipts
      : []
    : parseGateReceipts(repoRoot);
  for (const gr of evidenceGateReceipts) addIssueEvidence(gr?.issue);
  const hasPipelineEvidence = (n) => evidencedIssues.has(n);

  // Issues the backlog classes as an epic, tracker or spec. A worker name alone never
  // makes a card for one of these; its own transition or pull request does.
  const epicLikeIssues = new Set();
  if (backlogData && typeof backlogData === 'object') {
    for (const it of Array.isArray(backlogData.epics_and_trackers) ? backlogData.epics_and_trackers : []) {
      const n = Number(it?.number || 0);
      if (n > 0) epicLikeIssues.add(n);
    }
  }
  for (const [rawNum, info] of Object.entries(issuesMap)) {
    const labels = Array.isArray(info?.labels) ? info.labels : [];
    if (labels.some((l) => /^(?:epic|spec|tracker)$/i.test(String(l || '').trim()))) {
      epicLikeIssues.add(Number(rawNum));
    }
  }

  // Build known PR number registry & PR -> non-tracker child issue mapping across open PRs,
  // merged PRs, typed transitions, and explicit `PR #<N>` board annotations.
  const prByIssue = new Map();
  const prByNumber = new Map();
  const prOwnersByNumber = new Map();
  const siblingIssuesByIssue = new Map();
  const knownPrNumbers = new Set();
  const prNonTrackerIssues = new Map();
  const prBackedTicketNums = new Set();

  const unionSiblings = (group) => {
    const clean = [...new Set(group.filter((n) => Number.isInteger(n) && n > 0 && !skipTrackerIssues.has(n)))];
    if (clean.length <= 1) return;
    const mergedSet = new Set(clean);
    for (const iss of clean) {
      for (const existing of siblingIssuesByIssue.get(iss) || []) {
        mergedSet.add(existing);
      }
    }
    const mergedArr = [...mergedSet].sort((a, b) => a - b);
    for (const iss of mergedArr) {
      siblingIssuesByIssue.set(iss, mergedArr);
    }
  };

  const registerPrIssues = (prNum, candidateIssues) => {
    const num = Number(prNum);
    if (!(num > 0) || issuesMap[num]) return [];
    knownPrNumbers.add(num);
    let childSet = prNonTrackerIssues.get(num);
    if (!childSet) {
      childSet = new Set();
      prNonTrackerIssues.set(num, childSet);
    }
    for (const raw of candidateIssues || []) {
      const iss = Number(raw);
      if (Number.isInteger(iss) && iss > 0 && iss !== num && !skipTrackerIssues.has(iss)) {
        childSet.add(iss);
      }
    }
    return [...childSet];
  };

  for (const pr of prsList) {
    prByNumber.set(pr.number, pr);
    const rawPrIssues = extractIssuesFromPr(pr, hasPipelineEvidence);
    const relatedNonTracker = Array.isArray(pr.related_issues)
      ? pr.related_issues.map((n) => Number(n)).filter((n) => n > 0 && !skipTrackerIssues.has(n))
      : [];
    const childIssues = registerPrIssues(pr.number, [
      ...rawPrIssues.filter((n) => !skipTrackerIssues.has(n)),
      ...relatedNonTracker,
    ]);
    if (childIssues.length > 0) {
      let owners = prOwnersByNumber.get(pr.number);
      if (!owners) {
        owners = new Set();
        prOwnersByNumber.set(pr.number, owners);
      }
      for (const iss of childIssues) {
        prByIssue.set(iss, pr);
        owners.add(iss);
      }
      if (childIssues.length > 1) {
        unionSiblings(childIssues);
      }
    } else if (!issuesMap[pr.number]) {
      // Open PR (including bot-authored PRs) that only references an epic/tracker in skipTrackerIssues (or zero child issues)
      prBackedTicketNums.add(pr.number);
    }
  }

  for (const [rawPrKey, mp] of Object.entries(mergedPrsMap || {})) {
    const prNum = Number(mp?.number || rawPrKey || 0);
    if (!(prNum > 0) || issuesMap[prNum]) continue;
    const fromMergedMeta = extractMergedPrIssues(
      {
        ...mp,
        number: prNum,
        title: mp?.title || '',
        head_branch: mp?.headRefName || '',
      },
      hasPipelineEvidence
    );
    const registeredChildren = registerPrIssues(prNum, fromMergedMeta);
    if (registeredChildren.length === 0 && (mp?.isBotPr || mp?.is_bot_pr)) {
      prBackedTicketNums.add(prNum);
    }
  }

  const transitionsByIssue = new Map();
  const transitionsByPr = new Map();
  for (const tr of transitions) {
    const tIss = Number(tr.issue || 0);
    const tPr = Number(tr.pr || 0);
    if (tIss > 0) {
      let list = transitionsByIssue.get(tIss);
      if (!list) {
        list = [];
        transitionsByIssue.set(tIss, list);
      }
      list.push(tr);
    }
    if (tPr > 0) {
      let pList = transitionsByPr.get(tPr);
      if (!pList) {
        pList = [];
        transitionsByPr.set(tPr, pList);
      }
      pList.push(tr);
      if (!issuesMap[tPr] && String(tr.event || '').toUpperCase() !== 'LOCAL_PRE_PR_READY') {
        registerPrIssues(tPr, tIss > 0 && !skipTrackerIssues.has(tIss) ? [tIss] : []);
      }
    }
  }

  for (const prNum of boardIndex.explicitPrRefs) {
    if (!issuesMap[prNum]) {
      const hintSet = boardIndex.prClosesHints.get(prNum);
      registerPrIssues(prNum, hintSet ? [...hintSet] : []);
    }
  }

  const isKnownPrNotIssue = (num) => !issuesMap[num] && knownPrNumbers.has(num);

  // Discover pre-PR bundle sibling groups from worker briefs (`kind === 'brief'`) and
  // multi-issue worktree branch names (`feat/461-462-...`).
  const workerBriefBundles = new Map();
  for (const entry of boardIndex.entries) {
    if (entry.kind !== 'brief' || entry.briefBundleIssues.length === 0) continue;
    const cleanBundle = entry.briefBundleIssues.filter(
      (n) => !skipTrackerIssues.has(n) && !isKnownPrNotIssue(n)
    );
    if (cleanBundle.length >= 2) {
      if (entry.briefTargetWorker) {
        workerBriefBundles.set(entry.briefTargetWorker, {
          issues: cleanBundle,
          seq: entry.seq,
          timeMs: entry.timeMs,
        });
      }
      unionSiblings(cleanBundle);
    }
  }

  const wtSummaryItems = fixture
    ? Array.isArray(fixture.worktrees?.items)
      ? fixture.worktrees.items
      : []
    : rc.worktrees?.summary?.items || [];
  const multiIssueWorktreeGroups = [];
  for (const w of wtSummaryItems) {
    if (!w || w.is_main) continue;
    const brIssues = extractLeadingBranchIssues(w.branch || '', hasPipelineEvidence).filter(
      (n) => !skipTrackerIssues.has(n) && !isKnownPrNotIssue(n)
    );
    if (brIssues.length >= 2) {
      multiIssueWorktreeGroups.push(brIssues);
      unionSiblings(brIssues);
    }
  }

  const issueSet = new Set();
  const workersByIssue = new Map();
  const attachWorkerToIssue = (issue, workerObj) => {
    if (!(issue > 0) || skipTrackerIssues.has(issue)) return;
    issueSet.add(issue);
    let arr = workersByIssue.get(issue);
    if (!arr) {
      arr = [];
      workersByIssue.set(issue, arr);
    }
    if (!arr.some((x) => x.name === workerObj.name)) {
      arr.push(workerObj);
    }
  };

  // The issues a worker's name stands for, by the evidence rule: the pipeline evidence
  // above, plus the bundle members named in the worker's own brief.
  const workerNameIssues = (name) => {
    const briefIssues = workerBriefBundles.get(name)?.issues || [];
    return parseWorkerNameIssues(name, (n) => hasPipelineEvidence(n) || briefIssues.includes(n));
  };
  // An epic, tracker or spec with no transition and no pull request of its own.
  const isEpicWithoutOwnRecord = (n) =>
    epicLikeIssues.has(n) && !transitionsByIssue.has(n) && !prByIssue.has(n) && !isKnownPrNotIssue(n);

  for (const mem of Object.values(enrichedMembers)) {
    const parsedWorker = workerNameIssues(mem.name);
    const briefBundle = workerBriefBundles.get(mem.name);
    if (parsedWorker) {
      const shapedWorker = { kind: parsedWorker.kind, ...mem };
      for (const rawNum of parsedWorker.issues) {
        // A worker name alone never makes a card for an epic, tracker or spec.
        if (isEpicWithoutOwnRecord(rawNum)) continue;
        if (isKnownPrNotIssue(rawNum)) {
          const childTargets = [...(prNonTrackerIssues.get(rawNum) || [])];
          if (childTargets.length > 0) {
            for (const targetIss of childTargets) {
              attachWorkerToIssue(targetIss, shapedWorker);
            }
          } else {
            // PR only references an epic/tracker in skipTrackerIssues (e.g. PR #476 -> Part of #57)
            prBackedTicketNums.add(rawNum);
            attachWorkerToIssue(rawNum, shapedWorker);
          }
        } else {
          attachWorkerToIssue(rawNum, shapedWorker);
        }
      }
      if (briefBundle && briefBundle.issues.length >= 2) {
        for (const bIss of briefBundle.issues) {
          attachWorkerToIssue(bIss, shapedWorker);
        }
      }
    } else if (briefBundle && briefBundle.issues.length >= 2) {
      const lowerRole = String(mem.role || '').toLowerCase();
      const inferredKind = lowerRole.includes('test')
        ? 'test-rev'
        : lowerRole.includes('adv')
        ? 'adv-rev'
        : 'dev';
      const shapedWorker = { kind: inferredKind, ...mem };
      for (const bIss of briefBundle.issues) {
        attachWorkerToIssue(bIss, shapedWorker);
      }
    }
  }

  // Share active workers across multi-issue worktree branches (`feat/461-462-...`) in Gates 1-3
  // before a PR opens (excluding single-issue reaped workers from earlier merged sub-PRs).
  for (const brGroup of multiIssueWorktreeGroups) {
    const sharedActive = new Map();
    for (const iss of brGroup) {
      for (const w of workersByIssue.get(iss) || []) {
        const parsedW = workerNameIssues(w.name);
        const isMultiNamed = Boolean(parsedW && parsedW.issues.length >= 2);
        const isMultiBriefed = Boolean((workerBriefBundles.get(w.name)?.issues.length || 0) >= 2);
        if (!w.killed || isMultiNamed || isMultiBriefed) {
          if (!sharedActive.has(w.name)) sharedActive.set(w.name, w);
        }
      }
    }
    for (const iss of brGroup) {
      for (const wObj of sharedActive.values()) {
        attachWorkerToIssue(iss, wObj);
      }
    }
  }

  // Share compound/active workers across all non-tracker `closing_issues` of an open multi-issue PR
  // (e.g., `dev-465-470` on a PR closing `[465, 466, 467, 468, 469, 470]`).
  for (const pr of prsList) {
    const prIssues = [...(prNonTrackerIssues.get(pr.number) || [])];
    if (prIssues.length <= 1) continue;
    const sharedByName = new Map();
    for (const iss of prIssues) {
      for (const w of workersByIssue.get(iss) || []) {
        const parsedW = workerNameIssues(w.name);
        const isMultiNamed = Boolean(parsedW && parsedW.issues.length >= 2);
        const isMultiBriefed = Boolean((workerBriefBundles.get(w.name)?.issues.length || 0) >= 2);
        if (!w.killed || isMultiNamed || isMultiBriefed || prIssues.length >= 2) {
          // Skip single-issue killed workers that belong to a prior merged sub-PR on only one issue
          const singlePriorIssue =
            w.killed && !isMultiNamed && !isMultiBriefed && parsedW?.issues.length === 1
              ? parsedW.issues[0]
              : 0;
          const hadOtherMergedSubPr =
            singlePriorIssue > 0 &&
            (transitionsByIssue.get(singlePriorIssue) || []).some(
              (tr) =>
                String(tr.event || '').toUpperCase() === 'MERGED' &&
                Number(tr.pr || 0) > 0 &&
                Number(tr.pr) !== pr.number
            );
          if (!hadOtherMergedSubPr && !sharedByName.has(w.name)) {
            sharedByName.set(w.name, w);
          }
        }
      }
    }
    for (const iss of prIssues) {
      issueSet.add(iss);
      for (const wObj of sharedByName.values()) {
        attachWorkerToIssue(iss, wObj);
      }
    }
  }

  for (const prNum of prBackedTicketNums) {
    issueSet.add(prNum);
  }

  if (!isArchivedSwarm || isLocalBoard) {
    for (const tr of transitions) {
      const n = Number(tr.issue);
      if (n > 0 && !skipTrackerIssues.has(n)) {
        if (isKnownPrNotIssue(n)) {
          const childTargets = [...(prNonTrackerIssues.get(n) || [])];
          if (childTargets.length > 0) {
            for (const cIss of childTargets) issueSet.add(cIss);
          } else {
            prBackedTicketNums.add(n);
            issueSet.add(n);
          }
        } else {
          issueSet.add(n);
        }
      }
    }
  }

  for (const entry of boardIndex.entries) {
    if (entry.issueField > 0 && !skipTrackerIssues.has(entry.issueField)) {
      if (isKnownPrNotIssue(entry.issueField)) {
        const childTargets = [...(prNonTrackerIssues.get(entry.issueField) || [])];
        if (childTargets.length > 0) {
          for (const cIss of childTargets) issueSet.add(cIss);
        } else {
          prBackedTicketNums.add(entry.issueField);
          issueSet.add(entry.issueField);
        }
      } else {
        issueSet.add(entry.issueField);
      }
    }
    for (const n of entry.tagIssues) {
      if (isKnownPrNotIssue(n)) {
        const childTargets = [...(prNonTrackerIssues.get(n) || [])];
        if (childTargets.length > 0) {
          for (const cIss of childTargets) issueSet.add(cIss);
        } else if (isLocalBoard || workersByIssue.has(n) || entry.hasDispatchSignal) {
          prBackedTicketNums.add(n);
          issueSet.add(n);
        }
        continue;
      }
      if (workersByIssue.has(n) || !skipTrackerIssues.has(n)) {
        if (isLocalBoard || workersByIssue.has(n) || entry.hasDispatchSignal) {
          issueSet.add(n);
        }
      }
    }
  }

  for (const [iss] of prByIssue.entries()) {
    issueSet.add(iss);
  }

  // With no known project there is no history store at all.
  const activeLedgerStore =
    runtimeOpts?.ledgerStore || (fixture || !repoRoot ? null : getLedgerStore(repoRoot));
  if (activeLedgerStore && repoInfo?.repoSlug && typeof activeLedgerStore.syncForRepo === 'function') {
    activeLedgerStore.syncForRepo(repoInfo.repoSlug);
  }
  const operatorState = fixture ? demoOperatorState : loadOperatorState(repoRoot);
  const hasExplicitNow =
    typeof runtimeOpts?.nowMs === 'number' || typeof fixture?.nowMs === 'number';
  const evalNowMs = runtimeOpts?.nowMs || fixture?.nowMs || Date.now();
  const gateQueueByIssue = isArchivedSwarm
    ? new Map()
    : parseGateQueue(repoRoot, {
        nowMs: evalNowMs,
        rawQueue: fixture?.gateQueue || null,
      });

  // Share active verify-gate slot queue state across pre-PR / compound bundle siblings
  // (e.g., `dev-462` running `verify-gate --issue 462` for Bundle `#461 + #462`).
  for (const [iss, siblings] of siblingIssuesByIssue.entries()) {
    if (gateQueueByIssue.has(iss)) continue;
    let bestSiblingQueue = null;
    for (const sib of siblings) {
      const q = gateQueueByIssue.get(sib);
      if (!q) continue;
      if (!bestSiblingQueue || (q.state === 'running' && bestSiblingQueue.state !== 'running')) {
        bestSiblingQueue = q;
      }
    }
    if (bestSiblingQueue) {
      gateQueueByIssue.set(iss, bestSiblingQueue);
    }
  }

  // Record earliest brief start timestamp per bundle sibling pair so pre-PR transitions
  // (`PLAN_APPROVED`, `RED_TESTS_READY`, `TESTS_APPROVED`) recorded on one bundle issue
  // propagate cleanly to its sibling before a PR opens.
  const bundleStartMsByIssue = new Map();
  const bundleWorkerNames = new Set();
  for (const [wName, bInfo] of workerBriefBundles.entries()) {
    bundleWorkerNames.add(wName);
    for (const bIss of bInfo.issues) {
      if (bInfo.timeMs > 0) {
        const prev = bundleStartMsByIssue.get(bIss) || 0;
        if (prev === 0 || bInfo.timeMs < prev) {
          bundleStartMsByIssue.set(bIss, bInfo.timeMs);
        }
      }
    }
  }

  const rawGateReceipts = fixture
    ? Array.isArray(fixture.gateReceipts)
      ? fixture.gateReceipts.map((r) => normalizeGateReceiptRow(r)).filter(Boolean)
      : []
    : parseGateReceipts(repoRoot);
  const gateReceiptsByIssue = new Map();
  const seenReceiptKeys = new Set();
  for (const gr of rawGateReceipts) {
    if (!gr.issue) continue;
    const rKey = `${gr.issue}:${gr.headOid}:${gr.ts}:${gr.passed}`;
    if (seenReceiptKeys.has(rKey)) continue;
    seenReceiptKeys.add(rKey);
    if (!gateReceiptsByIssue.has(gr.issue)) gateReceiptsByIssue.set(gr.issue, []);
    gateReceiptsByIssue.get(gr.issue).push(gr);
  }
  for (const [iss, pr] of prByIssue.entries()) {
    if (pr?.head_gate_receipt && typeof pr.head_gate_receipt === 'object') {
      const normPrRec = normalizeGateReceiptRow({
        ...pr.head_gate_receipt,
        issue: iss,
        head_oid: pr.head_oid || '',
      });
      if (normPrRec) {
        const listForIss = gateReceiptsByIssue.get(iss) || [];
        const alreadyHasSha = listForIss.some(
          (x) => x.headOid && normPrRec.headOid && x.headOid === normPrRec.headOid
        );
        if (!alreadyHasSha) {
          listForIss.push(normPrRec);
          gateReceiptsByIssue.set(iss, listForIss);
        }
      }
    }
  }

  // Named workstreams (`dev-nit-analyst`, `test-rev-nit-analyst`, ...): lanes whose workers
  // carry a slug and reference only tracker / nit-collector issues. Each one gets a card
  // from Gate 1 on, and the PR it opens later is linked onto the same card.
  const workstreamById = new Map();
  const workstreamDrafts = new Map();
  for (const mem of Object.values(enrichedMembers)) {
    if (parseWorkerNameIssues(mem.name)) continue;
    if ((workerBriefBundles.get(mem.name)?.issues.length || 0) >= 2) continue;
    const parsedWs = parseWorkerNameWorkstream(mem.name);
    if (!parsedWs) continue;
    let draft = workstreamDrafts.get(parsedWs.slug);
    if (!draft) {
      draft = { slug: parsedWs.slug, workers: [] };
      workstreamDrafts.set(parsedWs.slug, draft);
    }
    draft.workers.push({ kind: parsedWs.kind, ...mem });
  }
  for (const draft of [...workstreamDrafts.values()].sort((a, b) => a.slug.localeCompare(b.slug))) {
    const { slug } = draft;
    const wsNames = new Set(draft.workers.map((w) => w.name));
    const slugRe = workstreamSlugTokenRe(slug);

    const msgIdx = new Set();
    for (const wn of wsNames) {
      for (const mIdx of boardIndex.byWorker.get(wn) || []) msgIdx.add(mIdx);
    }
    for (const entry of boardIndex.entries) {
      if (!msgIdx.has(entry.idx) && entry.rawText.includes(slug) && slugRe.test(entry.rawText)) {
        msgIdx.add(entry.idx);
      }
    }
    const sortedIdx = [...msgIdx].sort((a, b) => a - b);

    let briefTitle = '';
    const trackerIssues = [];
    for (const mIdx of sortedIdx) {
      const entry = boardIndex.entries[mIdx];
      const isOwnBrief = entry.kind === 'brief' && wsNames.has(entry.briefTargetWorker);
      if (isOwnBrief && (!briefTitle || /^dev-/i.test(entry.briefTargetWorker))) {
        briefTitle = extractBriefBoldTitle(entry.rawText) || briefTitle;
      }
      if (isOwnBrief || wsNames.has(entry.agent)) {
        const refs = [
          ...entry.tagIssues,
          ...[...entry.rawText.matchAll(/\bPart\s+of\s+#(\d+)/gi)].map((m) => Number(m[1])),
        ];
        for (const n of refs) {
          if (skipTrackerIssues.has(n) && !trackerIssues.includes(n)) trackerIssues.push(n);
        }
      }
    }

    const wsWt = findWorktreeForWorkstream(swarmId, wtSummaryItems, slug, {
      mustExist: !fixture,
      appDataDirs: fixture ? fixture.appDataDirs || [] : undefined,
    });
    const wsBranches = new Set();
    for (const w of wtSummaryItems) {
      if (!w || w.is_main) continue;
      const rawBranch = String(w.branch || '').trim().replace(/^refs\/heads\//i, '');
      if (!rawBranch) continue;
      const parsedDir = parseWorkerNameWorkstream(basename(String(w.path || '')));
      if ((parsedDir && parsedDir.slug === slug) || slugRe.test(rawBranch)) wsBranches.add(rawBranch);
    }
    const branchIsOurs = (branch) => {
      const b = String(branch || '').trim().replace(/^refs\/heads\//i, '');
      return Boolean(b) && (wsBranches.has(b) || slugRe.test(b));
    };
    // Only a PR that no numbered issue owns can belong to a workstream.
    const isUnownedPr = (num) =>
      num > 0 && !issuesMap[num] && (prNonTrackerIssues.get(num)?.size || 0) === 0;

    // PR link, strongest evidence first: open PR on the lane's branch, a typed transition by
    // a lane worker, `DRAFT_PR_OPEN` / `PR #<N>` in a lane worker's own message, then a
    // merged PR on the lane's branch.
    let prNum = 0;
    for (const pr of prsList) {
      if (isUnownedPr(pr.number) && branchIsOurs(pr.head_branch)) prNum = pr.number;
    }
    const wsTransitions = [];
    for (const tr of transitions) {
      const tIss = Number(tr.issue || 0);
      if (wsNames.has(String(tr.agent || '')) && (tIss === 0 || skipTrackerIssues.has(tIss))) {
        wsTransitions.push(tr);
        const tPr = Number(tr.pr || 0);
        if (!prNum && isUnownedPr(tPr) && String(tr.event || '').toUpperCase() !== 'LOCAL_PRE_PR_READY') {
          prNum = tPr;
        }
      }
    }
    if (!prNum) {
      let announced = 0;
      let mentioned = 0;
      for (const mIdx of sortedIdx) {
        const entry = boardIndex.entries[mIdx];
        if (!wsNames.has(entry.agent) || entry.kind === 'brief' || entry.hasLocalPrePrReady) continue;
        const draftMatch = /\bDRAFT_PR_(?:OPEN|READY)\b[^\n]{0,40}?#(\d+)/i.exec(entry.rawText);
        if (draftMatch && isUnownedPr(Number(draftMatch[1]))) announced = Number(draftMatch[1]);
        for (const pRef of entry.prRefs) {
          if (isUnownedPr(pRef) && (prByNumber.has(pRef) || mergedPrsMap?.[pRef])) mentioned = pRef;
        }
      }
      prNum = announced || mentioned;
    }
    if (!prNum) {
      for (const [rawKey, mp] of Object.entries(mergedPrsMap || {})) {
        const mNum = Number(mp?.number || rawKey || 0);
        if (isUnownedPr(mNum) && branchIsOurs(mp?.headRefName)) prNum = mNum;
      }
    }

    if (!prNum && draft.workers.every((w) => w.killed)) continue;

    if (prNum) {
      // The lane's card owns this PR now, so the standalone PR card must not appear too.
      for (const w of workersByIssue.get(prNum) || []) {
        if (!wsNames.has(w.name)) {
          wsNames.add(w.name);
          draft.workers.push(w);
          for (const mIdx of boardIndex.byWorker.get(w.name) || []) msgIdx.add(mIdx);
        }
      }
      prBackedTicketNums.delete(prNum);
      issueSet.delete(prNum);
      workersByIssue.delete(prNum);
      const seenTr = new Set(wsTransitions.map((tr) => `${tr.seq}:${tr.event}:${tr.ts}`));
      for (const tr of [...(transitionsByPr.get(prNum) || []), ...(transitionsByIssue.get(prNum) || [])]) {
        const k = `${tr.seq}:${tr.event}:${tr.ts}`;
        if (!seenTr.has(k)) {
          seenTr.add(k);
          wsTransitions.push(tr);
        }
      }
      for (const mIdx of boardIndex.byPrCandidate.get(prNum) || []) msgIdx.add(mIdx);
    }
    wsTransitions.sort((a, b) => Number(a.seq || 0) - Number(b.seq || 0));

    let wsId = workstreamTicketId(slug);
    while (workstreamById.has(wsId) || issueSet.has(wsId)) wsId += 1;
    workstreamSlugById.set(wsId, slug);
    workstreamById.set(wsId, {
      slug,
      title: briefTitle,
      trackerIssues,
      prNum: prNum || null,
      transitions: wsTransitions,
      msgIdx,
      worktree: wsWt,
    });
    issueSet.add(wsId);
    workersByIssue.set(wsId, draft.workers);
  }

  const tickets = [];
  for (const issue of [...issueSet].sort((a, b) => a - b)) {
    const workstream = workstreamById.get(issue) || null;
    const isPrBackedTicket = prBackedTicketNums.has(issue);
    // Workstream and PR-backed cards already know their PR; chat text must not re-link them.
    const prLinkFixed = isPrBackedTicket || Boolean(workstream);
    const issueWorkers = workersByIssue.get(issue) || [];
    const workerNames = new Set(issueWorkers.map((w) => w.name));
    const siblingPrIssues = siblingIssuesByIssue.get(issue) || [issue];

    const directTransitions = workstream
      ? workstream.transitions
      : transitionsByIssue.get(issue) || [];
    let issueTransitions = directTransitions;
    if (workstream) {
      // Already merged with the linked PR's transitions above.
    } else if (isPrBackedTicket) {
      const prTransitions = transitionsByPr.get(issue) || [];
      if (prTransitions.length > 0) {
        const seenSeqs = new Set(directTransitions.map((tr) => `${tr.seq}:${tr.event}:${tr.ts}`));
        issueTransitions = [...directTransitions];
        for (const tr of prTransitions) {
          const k = `${tr.seq}:${tr.event}:${tr.ts}`;
          if (!seenSeqs.has(k)) {
            seenSeqs.add(k);
            issueTransitions.push(tr);
          }
        }
        issueTransitions.sort((a, b) => Number(a.seq || 0) - Number(b.seq || 0));
      }
    } else if (siblingPrIssues.length > 1) {
      const minBundleMs = bundleStartMsByIssue.get(issue) || 0;
      const extraPrePr = [];
      const seenSeqs = new Set(directTransitions.map((tr) => `${tr.seq}:${tr.event}:${tr.ts}`));
      for (const sib of siblingPrIssues) {
        if (sib === issue) continue;
        for (const tr of transitionsByIssue.get(sib) || []) {
          if (Number(tr.pr || 0) > 0) continue;
          const trMs = parseBoardTimeMs(tr.ts);
          const byBundleWorker = bundleWorkerNames.has(String(tr.agent || ''));
          const afterBundleBrief = minBundleMs > 0 && trMs >= minBundleMs - 5000;
          if (!byBundleWorker && !afterBundleBrief) continue;
          const k = `${tr.seq}:${tr.event}:${tr.ts}`;
          if (!seenSeqs.has(k)) {
            seenSeqs.add(k);
            extraPrePr.push(tr);
          }
        }
      }
      if (extraPrePr.length > 0) {
        issueTransitions = [...directTransitions, ...extraPrePr].sort(
          (a, b) => Number(a.seq || 0) - Number(b.seq || 0)
        );
      }
    }

    const directOpenPr = workstream
      ? (workstream.prNum && prByNumber.get(workstream.prNum)) || null
      : isPrBackedTicket
      ? prByNumber.get(issue) || null
      : prByIssue.get(issue) || null;
    const hasOpenPrForIssue = Boolean(directOpenPr);
    let linkedPrNum = workstream
      ? workstream.prNum
      : directOpenPr
      ? directOpenPr.number
      : isPrBackedTicket
      ? issue
      : null;
    let latestLinkedPrMs = 0;
    let lockedPrFromTransition = false;
    let latestTransitionPrSeq = -1;
    if (!hasOpenPrForIssue && !prLinkFixed) {
      for (const tr of issueTransitions) {
        const ev = String(tr.event || '').toUpperCase();
        if (ev === 'LOCAL_PRE_PR_READY') continue;
        if (ev === 'REOPENED') {
          linkedPrNum = null;
          lockedPrFromTransition = false;
          latestLinkedPrMs = parseBoardTimeMs(tr.ts);
          latestTransitionPrSeq = Number(tr.seq || 0);
          continue;
        }
        if (Number(tr.pr) > 0) {
          const owners = prOwnersByNumber.get(Number(tr.pr));
          if (!owners || owners.size === 0 || owners.has(issue)) {
            const tMs = parseBoardTimeMs(tr.ts);
            const tSeq = Number(tr.seq || 0);
            if (
              !lockedPrFromTransition ||
              linkedPrNum === null ||
              (tSeq > 0 && tSeq >= latestTransitionPrSeq) ||
              tMs >= latestLinkedPrMs
            ) {
              linkedPrNum = Number(tr.pr);
              lockedPrFromTransition = true;
              if (tMs > 0) latestLinkedPrMs = tMs;
              if (tSeq > 0) latestTransitionPrSeq = tSeq;
            }
          }
        }
      }
      const tomb = tombstonesMap?.[issue] || tombstonesMap?.[String(issue)] || null;
      if (!lockedPrFromTransition && tomb?.terminal === true && Number(tomb.merged_pr) > 0) {
        linkedPrNum = Number(tomb.merged_pr);
        lockedPrFromTransition = true;
      }
    }

    const idxSet = new Set();
    for (const mIdx of boardIndex.byIssue.get(issue) || []) idxSet.add(mIdx);
    for (const wn of workerNames) {
      for (const mIdx of boardIndex.byWorker.get(wn) || []) idxSet.add(mIdx);
    }
    if (linkedPrNum) {
      for (const mIdx of boardIndex.byPrCandidate.get(linkedPrNum) || []) idxSet.add(mIdx);
    }
    if (workstream) {
      for (const mIdx of workstream.msgIdx) idxSet.add(mIdx);
    }

    let matchedIndices = [...idxSet].sort((a, b) => a - b);
    // Guarantee 1: When typed transitions (or tombstones) already establish `linkedPrNum`,
    // NEVER let the fallback board-message regex loop overwrite `linkedPrNum` with an
    // unrelated PR number from post-merge status prose!
    if (
      !hasOpenPrForIssue &&
      !prLinkFixed &&
      !lockedPrFromTransition &&
      matchedIndices.length > 0
    ) {
      let updatedLinkedPr = false;
      for (const mIdx of matchedIndices) {
        const entry = boardIndex.entries[mIdx];
        if (entry.hasLocalPrePrReady) continue;
        const extractedPr = extractTicketPrNumber(entry.rawText, {
          issue,
          agent: entry.agent,
          workerNames,
        });
        if (extractedPr) {
          const owners = prOwnersByNumber.get(extractedPr);
          if (!owners || owners.size === 0 || owners.has(issue)) {
            const mMs = entry.timeMs;
            if (linkedPrNum === null || mMs >= latestLinkedPrMs || latestLinkedPrMs === 0) {
              if (linkedPrNum !== extractedPr) updatedLinkedPr = true;
              linkedPrNum = extractedPr;
              if (mMs > 0) latestLinkedPrMs = mMs;
            }
          }
        }
      }
      if (updatedLinkedPr && linkedPrNum) {
        for (const mIdx of boardIndex.byPrCandidate.get(linkedPrNum) || []) idxSet.add(mIdx);
        matchedIndices = [...idxSet].sort((a, b) => a - b);
      }
    }

    let epicLabel = '';
    const events = new Array(matchedIndices.length);
    const issueTagPrefix = `[#${issue}]`;
    for (let k = 0; k < matchedIndices.length; k++) {
      const entry = boardIndex.entries[matchedIndices[k]];
      if (entry.epicLabel) epicLabel = entry.epicLabel;
      const displayTxt = entry.flatFull.startsWith(issueTagPrefix)
        ? entry.flatFull.slice(issueTagPrefix.length).trimStart().slice(0, 220)
        : entry.flatFull.slice(0, 220);
      events[k] = {
        seq: entry.seq,
        time: entry.shortTime,
        rawTime: entry.rawTime,
        timeMs: entry.timeMs,
        agent: entry.agent,
        kind: entry.kind,
        text: displayTxt,
        rawText: entry.rawText,
        tagIssues: entry.tagIssues,
        prRefs: entry.prRefs,
      };
      if (workstream) {
        // `[#127]` on a lane's message names its collector issue, not another ticket, so the
        // tag is dropped before the text is scoped to this card.
        const trackerTags = entry.tagIssues.filter((n) => skipTrackerIssues.has(n));
        if (trackerTags.length > 0) {
          let scoped = entry.rawText;
          for (const n of trackerTags) scoped = scoped.replaceAll(`[#${n}]`, '');
          events[k].rawText = scoped.trimStart();
          events[k].tagIssues = entry.tagIssues.filter((n) => !skipTrackerIssues.has(n));
        }
      }
    }

    const pr = directOpenPr || (linkedPrNum ? prByNumber.get(linkedPrNum) : null) || null;
    const ghIssue = isPrBackedTicket ? null : issuesMap[issue] || null;
    const mergedPrTitle = (linkedPrNum && mergedPrsMap?.[linkedPrNum]?.title) || '';
    const candidateWtIssues = [issue, ...siblingPrIssues.filter((x) => x !== issue)];
    let fixtureWt = null;
    if (workstream && fixture?.worktreesByIssue) {
      fixtureWt =
        fixture.worktreesByIssue[`workstream:${workstream.slug}`] ||
        fixture.worktreesByIssue[workstream.slug] ||
        null;
    } else if (fixture?.worktreesByIssue) {
      for (const cand of candidateWtIssues) {
        const hit = fixture.worktreesByIssue[cand] || fixture.worktreesByIssue[String(cand)];
        if (hit) {
          fixtureWt = hit;
          break;
        }
      }
    }
    const wtLookupOpts = {
      candidateIssues: candidateWtIssues,
      prHeadBranch: pr?.head_branch || '',
      issueEvidence: hasPipelineEvidence,
    };
    const wtPath = workstream
      ? fixtureWt?.path || workstream.worktree?.path || null
      : fixture
      ? fixtureWt?.path ||
        (fixture.worktrees || fixture.appDataDirs
          ? findWorktreeForIssue(
              swarmId,
              { worktrees: { summary: fixture.worktrees || { items: [] } } },
              issue,
              { ...wtLookupOpts, appDataDirs: fixture.appDataDirs || [] }
            )
          : null)
      : findWorktreeForIssue(swarmId, rc, issue, wtLookupOpts);
    const changedFiles = fixture
      ? Array.isArray(fixtureWt?.changedFiles)
        ? fixtureWt.changedFiles
        : wtPath && Array.isArray(fixture?.worktreeFilesByPath?.[wtPath])
        ? fixture.worktreeFilesByPath[wtPath]
        : []
      : wtPath
      ? triggerWorktreeFilesRefresh(wtPath, repoInfo.baseBranch)
      : [];
    const resolvedWorktree = fixtureWt
      ? {
          name: fixtureWt.name || (wtPath ? basename(wtPath) : `wt-${issue}`),
          path: wtPath || '',
          changedFiles,
        }
      : wtPath
      ? {
          name: basename(wtPath),
          path: wtPath,
          changedFiles,
        }
      : null;

    const prevLedgerRecord =
      repoInfo?.repoSlug && activeLedgerStore?.byKey
        ? activeLedgerStore.byKey.get(`${repoInfo.repoSlug}#${issue}`) || null
        : null;

    let effectiveGateReceipts = gateReceiptsByIssue.get(issue) || [];
    let workstreamGateQueueEntry = null;
    if (workstream) {
      // verify-gate runs for a lane are filed under its collector issue; match them by the
      // lane's worktree (queue) and by the linked PR head (receipt) instead of by number.
      if (wtPath) {
        workstreamGateQueueEntry =
          (gateQueueByIssue.allEntries || []).find((q) => q.worktree && q.worktree === wtPath) ||
          null;
      }
      if (pr?.head_gate_receipt && typeof pr.head_gate_receipt === 'object') {
        const normRec = normalizeGateReceiptRow({
          ...pr.head_gate_receipt,
          issue,
          head_oid: pr.head_oid || '',
        });
        if (normRec) effectiveGateReceipts = [normRec];
      }
    } else if (effectiveGateReceipts.length === 0 && siblingPrIssues.length > 1) {
      const minBundleMs = bundleStartMsByIssue.get(issue) || 0;
      for (const sib of siblingPrIssues) {
        if (sib === issue) continue;
        const sibReceipts = (gateReceiptsByIssue.get(sib) || []).filter(
          (r) => minBundleMs === 0 || r.tsMs >= minBundleMs - 5000
        );
        if (sibReceipts.length > 0) {
          effectiveGateReceipts = sibReceipts;
          break;
        }
      }
    }

    const issueTombstone = tombstonesMap?.[issue] || tombstonesMap?.[String(issue)] || null;
    const cachedIssueTitle =
      (ghIssue && isRealTicketTitle(ghIssue.title, issue) ? ghIssue.title : '') ||
      (prevLedgerRecord && isRealTicketTitle(prevLedgerRecord.title, issue)
        ? prevLedgerRecord.title
        : '');

    const ticket = inferTicketFromSignals({
      issue,
      events,
      issueTransitions,
      issueWorkers,
      workerNames,
      pr,
      prsUpdatedAt,
      mergedPrs: mergedPrsMap,
      linkedPrNum,
      ghIssue,
      isPrBackedTicket,
      workstream: workstream
        ? {
            slug: workstream.slug,
            title: workstream.title,
            trackerIssues: workstream.trackerIssues,
          }
        : null,
      mergedPrTitle,
      cachedIssueTitle,
      tombstone: issueTombstone,
      skipEventPrScan: true,
      webBaseUrl: repoInfo.webBaseUrl,
      settleWindowSeconds: repoInfo.settleSeconds ?? 300,
      epicLabel,
      paused: Boolean(!fixture && operatorState.pausedIssues[String(issue)]),
      worktree: resolvedWorktree,
      prMgrDaemon: enrichedMembers['pr-mgr'] || null,
      nowMs: evalNowMs,
      issueGateReceipts: effectiveGateReceipts,
      gateQueueEntry: workstream ? workstreamGateQueueEntry : gateQueueByIssue.get(issue) || null,
      prevLedgerRecord,
    });
    tickets.push(ticket);
  }

  // A history row that only a copy number made (the old reading of `adv-rev-129-1` as
  // tickets 129 and 1) is dropped, for a live swarm and for an archived one. A row is
  // kept whenever the ticket has a card now, any evidence above, a merge or a pull request.
  // History is saved only for a swarm that belongs to the project the store is for. The
  // store checks the same thing again itself.
  const swarmOwnsRepo =
    Boolean(fixture) || (Boolean(repoRoot) && (!activeSwarm.repoRoot || activeSwarm.repoRoot === repoRoot));
  if (
    (!fixture || runtimeOpts?.ledgerStore) &&
    swarmOwnsRepo &&
    repoInfo?.repoSlug &&
    typeof activeLedgerStore?.dropCopyNumberRows === 'function'
  ) {
    const shownIssues = new Set(tickets.map((t) => Number(t.issue)));
    const bundleBriefIssues = new Set();
    for (const info of workerBriefBundles.values()) for (const n of info.issues) bundleBriefIssues.add(n);
    activeLedgerStore.syncForRepo(repoInfo.repoSlug);
    activeLedgerStore.dropCopyNumberRows(
      (n) => shownIssues.has(n) || hasPipelineEvidence(n) || bundleBriefIssues.has(n) || prByIssue.has(n),
      repoInfo.repoSlug
    );
  }

  if (
    (!fixture || runtimeOpts?.ledgerStore) &&
    activeLedgerStore &&
    swarmOwnsRepo &&
    !isArchivedSwarm &&
    tickets.length > 0 &&
    repoInfo?.repoSlug
  ) {
    const daemonTokens = { coordinator: {}, prMgr: {} };
    const coordConvForTokens =
      enrichedMembers.coordinator?.conversationId ||
      (!isLocalBoard && ID_RE.test(swarmId) ? swarmId : '');
    if (enrichedMembers.coordinator?.tokenUsage) {
      const ck = coordConvForTokens || 'coordinator';
      daemonTokens.coordinator[ck] = {
        name: 'coordinator',
        conversationId: coordConvForTokens,
        ...enrichedMembers.coordinator.tokenUsage,
      };
    } else if (!fixture && appData && coordConvForTokens && ID_RE.test(coordConvForTokens)) {
      const coordTok = readTranscriptTokenUsage(
        join(appData, 'brain', coordConvForTokens, '.system_generated', 'logs', 'transcript.jsonl')
      );
      if (coordTok) {
        daemonTokens.coordinator[coordConvForTokens] = {
          name: 'coordinator',
          conversationId: coordConvForTokens,
          ...coordTok,
        };
      }
    }
    for (const mem of Object.values(enrichedMembers)) {
      const lower = String(mem.name || '').toLowerCase();
      const lowerRole = String(mem.role || '').toLowerCase();
      const isCoord =
        lower === 'coordinator' || lower.startsWith('coordinator-') || lowerRole === 'coordinator';
      const isPrMgr =
        lower === 'pr-mgr' ||
        lower === 'pr_mgr' ||
        lower.startsWith('pr-mgr-') ||
        lower.startsWith('pr_mgr-') ||
        lowerRole === 'pr-mgr' ||
        lowerRole === 'pr_mgr';
      if (isCoord && mem.tokenUsage) {
        const ck = mem.conversationId || mem.name;
        daemonTokens.coordinator[ck] = {
          name: mem.name,
          conversationId: mem.conversationId || '',
          ...mem.tokenUsage,
        };
      } else if (isPrMgr && mem.tokenUsage) {
        const pk = mem.conversationId || mem.name;
        daemonTokens.prMgr[pk] = {
          name: mem.name,
          conversationId: mem.conversationId || '',
          ...mem.tokenUsage,
        };
      }
    }
    const hasDaemonTokens =
      Object.keys(daemonTokens.coordinator).length > 0 || Object.keys(daemonTokens.prMgr).length > 0;
    activeLedgerStore.recordSnapshot({
      repoSlug: repoInfo.repoSlug,
      tickets,
      nowMs: evalNowMs,
      catalogModels: activeCatalogModels,
      ...(hasDaemonTokens ? { daemonTokens } : {}),
      ...(fixture ? {} : { sourceRepoRoot: activeSwarm.repoRoot || repoRoot }),
    });
  }

  const rawRetention = repoInfo?.mergedRetentionHours;
  const retentionHours =
    rawRetention !== undefined && rawRetention !== null && Number.isFinite(Number(rawRetention))
      ? Number(rawRetention)
      : 24;
  const shouldAgeMerged = (!fixture || hasExplicitNow) && retentionHours > 0;
  let expiredMergedCount = 0;
  const visibleTickets = shouldAgeMerged
    ? tickets.filter((t) => {
        if (
          t.gate === 6 &&
          t.mergedAtMs > 0 &&
          evalNowMs - t.mergedAtMs > retentionHours * 3600_000
        ) {
          expiredMergedCount += 1;
          return false;
        }
        return true;
      })
    : tickets;

  const daemons = [];
  for (const sysName of ['coordinator', 'pr-mgr', 'monitor']) {
    for (const mem of Object.values(enrichedMembers)) {
      if (mem.name === sysName || mem.name.startsWith(`${sysName}-`)) {
        if (!mem.killed) {
          daemons.push({
            name: mem.name,
            conversationId: mem.conversationId,
            model: mem.model,
            state: mem.state,
            steps: mem.steps,
            errorStepIdx: mem.errorStepIdx ?? -1,
            activity: mem.activity,
            retryingError: Boolean(mem.retryingError),
            quotaError: Boolean(mem.quotaError),
            errorReason: mem.errorReason || '',
          });
        }
      }
    }
  }

  const nonSys = Object.values(enrichedMembers).filter(
    (m) => !['coordinator', 'pr-mgr', 'monitor'].some((p) => m.name === p || m.name.startsWith(`${p}-`))
  );

  const dismissedEscalations = fixture?.dismissedEscalations || operatorState.dismissedEscalations;
  let escalation = null;
  const coord = enrichedMembers.coordinator;
  const coordConvId =
    coord?.conversationId ||
    (!isLocalBoard && ID_RE.test(swarmId)
      ? swarmId
      : currentConvId && ID_RE.test(currentConvId)
      ? currentConvId
      : '');
  const erroredAgent = [...daemons, ...nonSys.filter((m) => !m.killed)].find(
    (a) => a.state === 'error'
  );
  if (erroredAgent) {
    const errKeyIdx =
      typeof erroredAgent.errorStepIdx === 'number' && erroredAgent.errorStepIdx >= 0
        ? erroredAgent.errorStepIdx
        : erroredAgent.steps;
    const escKey = `${swarmId}:err:${erroredAgent.name}:${errKeyIdx}`;
    if (!dismissedEscalations[escKey]) {
      const rawErr =
        erroredAgent.errorReason || erroredAgent.activity || 'Agent turn aborted on error.';
      const isCapacityOrModelErr =
        /503|429|capacity|RESOURCE_EXHAUSTED|UNAVAILABLE|unknown model/i.test(rawErr);
      const parsed = parseEscalationContent(rawErr, {
        defaultOptions: isCapacityOrModelErr
          ? [
              {
                id: 'A',
                label:
                  'A) Switch coordinator and active dev workers off unavailable model pool to highest-headroom frontier coding pool and resume',
                replyText:
                  'Switch coordinator and active dev workers off any unavailable or 429/503 model pool to the highest-headroom frontier coding pool and resume active ticket gates.',
              },
              {
                id: 'B',
                label:
                  'B) Switch stalled/errored agents to high-throughput flash fallback pool and resume active gates',
                replyText:
                  'Switch stalled or capacity-blocked agents to a high-throughput flash fallback pool and resume active ticket gates.',
              },
            ]
          : [],
        defaultRecommendation: isCapacityOrModelErr
          ? 'Option A — switch off the 503/unavailable model pool to a healthy frontier pool and continue active gates.'
          : '',
      });
      escalation = {
        key: escKey,
        kind: 'runtime_error',
        conversationId: erroredAgent.conversationId || coordConvId,
        source: `@${erroredAgent.name}${erroredAgent.model ? ` (${erroredAgent.model})` : ''}`,
        ...parsed,
      };
    }
  }
  if (!escalation && coord?.tr && coord.state === 'waiting' && !coord.tr.parkedInSwarmWait) {
    const content = coord.tr.lastPlannerContent || '';
    const hasStructuredDecision =
      /\[NEEDS_DECISION\]|\bNEEDS_DECISION\b|\bNEEDS_USER\b/i.test(content) ||
      (/(?:^|\n)\s*(?:#+\s*)?(?:\*\*)?Summary(?:\*\*)?\s*:/i.test(content) &&
        /(?:^|\n)\s*(?:#+\s*)?(?:\*\*)?(?:Options?|Recommendation)(?:\*\*)?\s*:/i.test(content));
    const endsWithDirectQuestion = /\?\s*$/m.test(content);
    if (coord.tr.askedQuestion || hasStructuredDecision || endsWithDirectQuestion) {
      const plannerIdx =
        typeof coord.tr.lastPlannerStepIdx === 'number' && coord.tr.lastPlannerStepIdx >= 0
          ? coord.tr.lastPlannerStepIdx
          : coord.steps;
      const escKey = `${swarmId}:planner:${plannerIdx}`;
      if (!dismissedEscalations[escKey] && !dismissedEscalations[`${swarmId}:${coord.steps}`]) {
        const parsed = parseEscalationContent(content);
        escalation = {
          key: escKey,
          kind: 'decision',
          conversationId: coordConvId,
          source: 'Coordinator',
          ...parsed,
        };
      }
    }
  }
  if (!escalation) {
    const trippedTicket = tickets.find((t) => t.loopGuard?.tripped);
    if (trippedTicket) {
      const escKey = `${swarmId}:loopcap:${trippedTicket.issue}:${trippedTicket.loopGuard.advTotalRounds}:${trippedTicket.loopGuard.bounceCycles}:${trippedTicket.loopGuard.testChangesRounds}`;
      if (!dismissedEscalations[escKey]) {
        const reasonLine =
          trippedTicket.loopGuard.reason ||
          `Ticket #${trippedTicket.issue} reached the dev/review round cap — decide once or break the loop.`;
        const recentEvLines = (trippedTicket.events || [])
          .slice(-4)
          .map((e) => `[#${e.seq} @${e.agent}] ${e.rawText || e.text}`)
          .join('\n\n');
        const fullLoopText = recentEvLines
          ? `${reasonLine}\n\nRecent ticket events:\n${recentEvLines}`
          : reasonLine;
        const parsed = parseEscalationContent(fullLoopText, {
          issue: trippedTicket.issue,
          headline: `#${trippedTicket.issue} — ${trippedTicket.title}`,
          defaultOptions: [
            {
              id: 'A',
              label: `A) Break loop — log non-P0 items to nit backlog and advance #${trippedTicket.issue}`,
              replyText: `Break the review loop on #${trippedTicket.issue}: log any non-P0 items via append-nits, post the loop ruling comment titled "${LOOP_RULING_TITLE}" as SKILL.md section 5 describes, and advance cleanly.`,
            },
            {
              id: 'B',
              label: `B) Allow 1 targeted fix + delta re-review pass on #${trippedTicket.issue}`,
              replyText: `Allow one more targeted dev fix + delta adversarial pass on #${trippedTicket.issue} focused strictly on the remaining blocker.`,
            },
            {
              id: 'C',
              label: `C) Pause #${trippedTicket.issue} for manual review while keeping other tickets moving`,
              replyText: `Pause #${trippedTicket.issue} for my inspection and keep all other tickets moving.`,
            },
          ],
          defaultRecommendation:
            'Option A — log non-P0 polish to the nit backlog and advance unless a true spec or invariant conflict remains.',
        });
        escalation = {
          key: escKey,
          kind: 'loop_cap',
          conversationId: trippedTicket.activeWorker?.conversationId || coordConvId,
          source: `Loop Circuit Breaker · #${trippedTicket.issue}${trippedTicket.pr ? ` (PR #${trippedTicket.pr.number})` : ''}`,
          ...parsed,
          summary: cleanTruncateSentence(reasonLine, 280),
          text: cleanTruncateSentence(reasonLine, 280),
        };
      }
    }
  }
  if (!escalation) {
    for (let i = boardMsgs.length - 1; i >= Math.max(0, boardMsgs.length - 16); i--) {
      const m = boardMsgs[i];
      if (isBoardMessageOperatorEscalation(m, i, boardMsgs)) {
        const escKey = `${swarmId}:board:${m.seq}`;
        if (!dismissedEscalations[escKey]) {
          const senderMem = m.agent ? enrichedMembers[m.agent] : null;
          const parsed = parseEscalationContent(m.text || '');
          escalation = {
            key: escKey,
            kind: 'decision',
            conversationId: senderMem?.conversationId || coordConvId,
            source: m.agent || 'Coordinator',
            ...parsed,
          };
          break;
        }
      }
    }
  }

  if (isArchivedSwarm) {
    escalation = null;
  }

  const workingCount = nonSys.filter((m) => !m.killed && m.state === 'working').length;
  const waitingCount = nonSys.filter((m) => !m.killed && m.state === 'waiting').length;
  const reapedCount = nonSys.filter((m) => m.killed).length;
  const bouncedCount = visibleTickets.filter((t) => Boolean(t.reviewLoop?.needsBounceLoop)).length;
  const needsRereviewCount = visibleTickets.filter(
    (t) => t.reviewLoop?.kind === 'NEEDS_ADV_REREVIEW'
  ).length;
  const readyToMergeCount = visibleTickets.filter(
    (t) => t.pr?.nextAction === 'READY_TO_MERGE'
  ).length;

  const reviewQueue = isArchivedSwarm ? [] : sortHumanReviewQueue(visibleTickets);
  const reviewDigestMarkdown = formatReviewDigestMarkdown(reviewQueue, repoInfo);
  const effectiveWebBaseUrl = fixture?.webBaseUrl || repoInfo?.webBaseUrl || '';
  const upNext = buildUpNextQueue(backlogData, tickets, effectiveWebBaseUrl, {
    recommendedWaveLanes: resolveRecommendedWaveLanes(repoInfo),
  });

  const activeRepoSlug = repoInfo?.repoSlug || '';
  const liveReplacement = isArchivedSwarm
    ? swarms.find(
        (s) =>
          s.id !== swarmId &&
          s.isLive !== false &&
          !s.isArchived &&
          swarmMatchesRepo(s, repoRoot, activeRepoSlug)
      ) || null
    : null;

  const cachedTitlesMap = {};
  for (const [num, issObj] of Object.entries(issuesMap || {})) {
    if (issObj?.title && isRealTicketTitle(issObj.title, num)) {
      cachedTitlesMap[num] = issObj.title;
    }
  }
  if (repoInfo?.repoSlug && activeLedgerStore?.byKey) {
    for (const [k, rec] of activeLedgerStore.byKey.entries()) {
      if (rec?.repoSlug === repoInfo.repoSlug && isRealTicketTitle(rec?.title, rec?.issue)) {
        cachedTitlesMap[rec.issue] = rec.title;
      }
    }
  }

  const syncStatusSource = fixture?.githubSync
    ? fixture.githubSync
    : diskMeta
    ? {
        lastSuccessAt: diskMeta.lastGoodSyncUtc || '',
        stale: Boolean(diskMeta.syncWarning),
        warning: diskMeta.syncWarning || '',
      }
    : {
        lastSuccessAt: rc.sync?.lastSuccessAt || '',
        stale: Boolean(rc.sync?.stale),
        warning: rc.sync?.warning || '',
      };

  const integrityCheck = validateBoardState(
    { tickets: visibleTickets },
    {
      transitions,
      knownPrNumbers,
      issuesMap,
      cachedTitles: cachedTitlesMap,
    }
  );

  const resultSnapshot = {
    demo: false,
    nowUtc: new Date().toISOString(),
    activeRepoRoot: repoRoot,
    conversationRepoRoot: convProjectRoot,
    projectUnknown,
    projectUnknownReason: projectUnknown ? noProjectReason || PROJECT_UNKNOWN_MESSAGE : '',
    selection,
    requestedSwarmMissing,
    repo: repoInfo,
    githubSync: buildGithubSyncStatus({
      lastSuccessAt: syncStatusSource.lastSuccessAt || '',
      stale: Boolean(syncStatusSource.stale),
      warning: syncStatusSource.warning || '',
      error: fixture ? '' : rc.prs?.error || '',
    }),
    integrityWarnings: integrityCheck.warnings,
    // A fixture state reports only what its own history store has to say.
    dataWarnings: fixture
      ? shapeDataWarnings(activeLedgerStore?.warnings || [])
      : projectUnknown
      ? []
      : getDataWarnings(repoRoot, activeLedgerStore, {
          notSetUp:
            (!convProjectRoot || repoRoot === convProjectRoot) &&
            (tickets.length > 0 || Boolean(convProjectRoot)),
          allowNotSetUp: !convProjectRoot || repoRoot === convProjectRoot,
        }),
    projectDataAudit:
      fixture || projectUnknown || (convProjectRoot && safeRealpath(convProjectRoot) !== safeRealpath(repoRoot))
        ? emptyProjectDataAudit()
        : buildProjectDataAuditSummary(repoRoot, { swarms }),
    swarms: swarmsForPage(swarms, repoRoot, activeRepoSlug, swarmId),
    swarm: {
      id: swarmId,
      shortId: isLocalBoard ? 'local' : swarmId.slice(0, 8),
      title,
      mode: isLocalBoard ? 'local-board' : 'swarm',
      isLive: !isArchivedSwarm,
      isArchived: isArchivedSwarm,
      liveWorkerCount: Number(activeSwarm.liveWorkerCount ?? workingCount + waitingCount),
      retiredReason: activeSwarm.retiredReason || '',
      suppressedOpenPrCount,
      liveReplacementSwarmId: liveReplacement?.id || '',
      liveReplacementTitle: liveReplacement?.title || '',
      totalMessages: boardMsgs.length,
      workingCount,
      waitingCount,
      reapedCount,
      bouncedCount,
      needsRereviewCount,
      readyToMergeCount,
      expiredMergedCount,
      mergedRetentionHours: retentionHours,
    },
    quotaPools: fixture?.quotaPools || quotaCache.pools,
    availableModels: fixture?.availableModels || quotaCache.models,
    crossFamilyStatus: computeCrossFamilyStatus({
      crossFamilyReview: repoInfo?.crossFamilyReview !== false,
      minCrossFamilyQuotaPct: repoInfo?.minCrossFamilyQuotaPct ?? 15,
      models: fixture?.availableModels || quotaCache.models,
      pools: fixture?.quotaPools || quotaCache.pools,
    }),
    worktrees: rc.worktrees.summary,
    daemons,
    escalation,
    reviewQueue,
    reviewDigestMarkdown,
    upNext,
    tickets: visibleTickets,
    stalePausedIssues:
      fixture || projectUnknown
        ? []
        : computeStalePausedIssues(operatorState.pausedIssues, visibleTickets),
  };
  if (canUseSnapshotCache) {
    const storeTs = Date.now();
    if (primaryCacheKey) {
      stateSnapshotCache.set(primaryCacheKey, { ts: storeTs, data: resultSnapshot });
    }
    stateSnapshotCache.set(resolvedSwarmCacheKey, { ts: storeTs, data: resultSnapshot });
  }
  return resultSnapshot;
}

// ---------------------------------------------------------------------------
// Self-Test CLI & SidecarApp Server Startup (Only When Executed Directly)
// ---------------------------------------------------------------------------

const SCOPED_GATE_AUDIT_TTL_MS = 10 * 60 * 1000;

// Asks coord_cli.py which scoped gates skip a test that reads their files. Started by a
// Scorecard request and cached for ten minutes; the result shows on the next refresh.
function refreshScopedGateAudit(repoRoot) {
  if (!repoRoot || !existsSync(BUNDLED_COORD_CLI) || !existsSync(repoRoot)) return;
  const rc = getRepoCache(repoRoot);
  if (!rc.audit) rc.audit = { updatedAt: 0, inFlight: false, blindSpots: [] };
  if (rc.audit.inFlight || Date.now() - rc.audit.updatedAt < SCOPED_GATE_AUDIT_TTL_MS) return;
  rc.audit.inFlight = true;
  execFile(
    'python3',
    [BUNDLED_COORD_CLI, '--repo-dir', repoRoot, 'audit-ci-parity', '--json'],
    { cwd: repoRoot, timeout: 20000 },
    (_err, stdout) => {
      // The command exits non-zero when it finds gaps, so the output is read either way.
      try {
        const parsed = JSON.parse(String(stdout || '{}'));
        rc.audit.blindSpots = Array.isArray(parsed.scoped_gate_blind_spots)
          ? parsed.scoped_gate_blind_spots
          : [];
      } catch {
        // keep the previous result
      }
      rc.audit.updatedAt = Date.now();
      rc.audit.inFlight = false;
    }
  );
}

function argValue(flag) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : '';
}

// In the default Scorecard answer these lists are cut down. The numbers, the tables and
// the action brief are always whole, and so is every item that asks for action.
const SCORECARD_SUMMARY_LIST_LIMITS = {
  pitfallCandidates: 5,
  latencyBottlenecks: 5,
  latencyResolved: 5,
  singlePrBlips: 5,
  humanEscapes: 3,
  forcedReadyEvents: 20,
  gateOrderViolations: 20,
  ciFailures: 3,
  scopedGateBlindSpots: 5,
  byArea: 10,
};
const SCORECARD_ACTION_VERDICTS = new Set(['do', 'blocked', 'analyze']);

// The short form of a Scorecard answer. Each long list keeps every item whose verdict asks
// for action, then the first of the rest up to the list's limit. `omitted` counts what was
// left out of each list.
export function summarizeScorecard(card) {
  const out = { ...card, detail: 'summary' };
  const omitted = {};
  for (const [name, limit] of Object.entries(SCORECARD_SUMMARY_LIST_LIMITS)) {
    const list = card[name];
    if (!Array.isArray(list) || list.length <= limit) continue;
    const asksForAction = (x) => SCORECARD_ACTION_VERDICTS.has(x?.rec?.verdict);
    const action = list.filter(asksForAction);
    const rest = list.filter((x) => !asksForAction(x));
    const kept = [...action, ...rest.slice(0, Math.max(0, limit - action.length))];
    if (kept.length < list.length) {
      omitted[name] = list.length - kept.length;
      out[name] = kept;
    }
  }
  if (Object.keys(omitted).length > 0) {
    out.omitted = omitted;
    out.omittedNote =
      'Long lists are cut down; every item that asks for action is kept. Pass --full for every item.';
  }
  return out;
}

// `node main.mjs --scorecard --repo-dir <dir> [--window all|last20] [--full]`: prints the
// Scorecard as JSON and exits. Used by `coord_cli.py scorecard`. It reads the same history
// file and operator state as the board, from the project's runtime folder. A file named
// with --ledger-file is read and never changed.
export function runScorecardCli({
  repoDir = '',
  window = 'all',
  ledgerFile = '',
  blindSpotsFile = '',
  full = false,
} = {}) {
  const carryOverWas = oldStateCarryOverOn;
  oldStateCarryOverOn = false;
  try {
    return runScorecardCliInner({ repoDir, window, ledgerFile, blindSpotsFile, full });
  } finally {
    oldStateCarryOverOn = carryOverWas;
  }
}

function runScorecardCliInner({ repoDir, window, ledgerFile, blindSpotsFile, full }) {
  const repoRoot = resolveMainGitRoot(resolve(repoDir || process.cwd())) || resolve(repoDir || process.cwd());
  const repoInfo = readLocalRepoMetadataSync(repoRoot) || {};
  const store = ledgerFile
    ? new LedgerStore({ ledgerPath: ledgerFile, readOnly: true })
    : getLedgerStore(repoRoot);
  let blindSpots = [];
  if (blindSpotsFile) {
    try {
      const parsed = JSON.parse(readFileSync(blindSpotsFile, 'utf-8'));
      blindSpots = Array.isArray(parsed) ? parsed : [];
    } catch (err) {
      blindSpots = [];
      noteDataWarning(
        blindSpotsFile,
        'unreadable',
        `The scoped-gate scan result could not be read (${err?.code || err?.message || err}), so skipped tests are missing from this answer: ${blindSpotsFile}`
      );
    }
  }
  const repoSlug = repoInfo.repoSlug || '';
  const fullCard = {
    ok: true,
    repo: { repoSlug, repoRoot, webBaseUrl: repoInfo.webBaseUrl || '' },
    detail: 'full',
    ...buildRepoScorecard({
      repoRoot,
      repoSlug,
      records: store.getTicketRecords({ repoSlug }),
      daemonTokens: store.getDaemonTokens({ repoSlug }),
      window: window === 'last20' ? 'last20' : 'all',
      promotedKeys: Object.keys(loadOperatorState(repoRoot).promotedPitfalls || {}),
      settleSeconds: repoInfo.settleSeconds ?? 300,
      pitfallsPath: repoInfo.pitfallsPath || '',
      scopedGateBlindSpots: blindSpots,
    }),
  };
  const card = full ? fullCard : summarizeScorecard(fullCard);
  card.dataWarnings = getDataWarnings(repoRoot, store, { notSetUp: !ledgerFile });
  return card;
}

const PROJECT_DATA_AUDIT_COMMAND = 'coord_cli.py audit-project-data';

let projectDataAuditReadCount = 0;

export function getProjectDataAuditReadCount() {
  return projectDataAuditReadCount;
}

const auditFileCaches = {
  json: new Map(),
  ledger: new Map(),
  transitions: new Map(),
  archive: new Map(),
  escapes: new Map(),
  localBoard: new Map(),
  swarmBoard: new Map(),
  tickets: new Map(),
  gitConfig: new Map(),
  hashes: new Map(),
};

function readAuditCache(cacheMap, cacheKey, stamp, parseFn) {
  const hit = cacheMap.get(cacheKey);
  if (hit && hit.stamp === stamp) return hit.value;
  projectDataAuditReadCount += 1;
  const value = parseFn();
  cacheMap.set(cacheKey, { stamp, value });
  return value;
}

function emptyProjectDataAudit() {
  return {
    hasFindings: false,
    command: PROJECT_DATA_AUDIT_COMMAND,
    line: '',
  };
}

function stampForAuditStat(st) {
  return st.size < 0 && st.missing
    ? 'missing'
    : st.size < 0
    ? `err:${st.code || 'err'}`
    : `${st.mtime}:${st.size}:${st.mode ?? 0}`;
}

function resolveTicketsDirForAudit(repoRoot, errors = null, trackStat = statOf) {
  let raw = '.agents/coordinator/tickets';
  const cfgPaths = [
    (process.env.COORDINATOR_CONFIG_PATH || '').trim() ||
      join(repoRoot, '.agents', 'coordinator', 'coordinator.json'),
    (process.env.COORDINATOR_LOCAL_CONFIG_PATH || '').trim() ||
      join(repoRoot, '.agents', 'coordinator', 'coordinator.local.json'),
  ];
  for (const cp of cfgPaths) {
    if (!cp) continue;
    const st = trackStat(cp);
    if (st.size < 0) {
      if (!st.missing && errors) {
        errors.push({
          file: cp,
          message: `Settings file could not be read (${st.code || 'unreadable'}): ${cp}`,
        });
      }
      continue;
    }
    const res = readAuditCache(auditFileCaches.json, cp, stampForAuditStat(st), () => {
      try {
        const parsed = JSON.parse(readFileSync(cp, 'utf-8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('not a JSON object');
        }
        return { data: parsed, error: null };
      } catch (err) {
        return {
          data: null,
          error: {
            file: cp,
            message: `Settings file could not be read (${err?.code || err?.message || err}): ${cp}`,
          },
        };
      }
    });
    if (res.error) {
      if (errors) errors.push(res.error);
      continue;
    }
    if (typeof res.data?.tickets_dir === 'string' && res.data.tickets_dir.trim()) {
      raw = res.data.tickets_dir.trim();
    }
  }
  const expanded = raw.startsWith('~/')
    ? join(HOME, raw.slice(2))
    : raw === '~'
    ? HOME
    : raw;
  return isAbsolute(expanded) ? resolve(expanded) : resolve(repoRoot, expanded);
}

function extractMarkdownTicketNumber(rawText, filePath) {
  const raw = String(rawText || '');
  let body = raw;
  let fmNumber = 0;
  if (raw.startsWith('---\n')) {
    const endIdx = raw.indexOf('\n---\n', 4);
    if (endIdx !== -1) {
      const fmBlock = raw.slice(4, endIdx);
      body = raw.slice(endIdx + 5);
      for (const ln of fmBlock.split('\n')) {
        const colon = ln.indexOf(':');
        if (colon <= 0) continue;
        const k = ln.slice(0, colon).trim().toLowerCase();
        if (k === 'number' || k === 'id') {
          const v = ln.slice(colon + 1).trim().replace(/^['"]|['"]$/g, '');
          const m = /(\d+)\s*$/.exec(v);
          if (m && Number(m[1]) > 0) fmNumber = Number(m[1]);
        }
      }
    }
  }
  if (fmNumber > 0) return fmNumber;
  const hMatch = /^#\s+(?:(?:#|0*)(\d+)\s*[:.\-—]\s*)?/m.exec(body);
  if (hMatch && hMatch[1] && Number(hMatch[1]) > 0) return Number(hMatch[1]);
  const stem = basename(filePath).replace(/\.md$/i, '');
  const fnMatch = /^0*(\d+)(?:[-_.]|$)/.exec(stem);
  if (fnMatch && Number(fnMatch[1]) > 0) return Number(fnMatch[1]);
  return 0;
}

function extractWorkLaneFromRow(row) {
  const issue = Number(row?.issue || 0);
  const explicitSlug = String(row?.workstreamSlug || '').trim().toLowerCase();
  const workerNames = [
    ...Object.keys(row?.workerMaxSteps && typeof row.workerMaxSteps === 'object' ? row.workerMaxSteps : {}),
    ...Object.keys(row?.workerQuota429 && typeof row.workerQuota429 === 'object' ? row.workerQuota429 : {}),
  ];
  let parsedSlug = '';
  for (const name of workerNames) {
    const ws = parseWorkerNameWorkstream(name);
    if (ws?.slug) {
      parsedSlug = ws.slug;
      break;
    }
  }
  let titleSlug = '';
  if (issue >= WORKSTREAM_ID_BASE) {
    const m = /^Workstream\s+([a-z][a-z0-9-]*)$/i.exec(String(row?.title || '').trim());
    if (m) titleSlug = m[1].toLowerCase();
  }
  const slug = explicitSlug || parsedSlug || titleSlug;
  const isWorkLane = Boolean(explicitSlug) || issue >= WORKSTREAM_ID_BASE;
  return { isWorkLane, slug };
}

function findOldSharedOperatorStateForAudit(realRoot, trackStat = statOf) {
  const searchedPaths = [];
  for (const dir of legacyDataDirs()) {
    const p = join(dir, OPERATOR_STATE_FILE_NAME);
    if (!searchedPaths.includes(p)) searchedPaths.push(p);
  }
  for (const p of searchedPaths) {
    const st = trackStat(p);
    if (st.size < 0 && st.missing) continue;
    const carriedPath = join(dirname(p), OLD_STATE_RECORD_FILE_NAME);
    if (st.size < 0) {
      return {
        ok: false,
        error: {
          file: p,
          message: `Old shared ${OPERATOR_STATE_FILE_NAME} could not be read (${st.code || 'unreadable'}): ${p}`,
        },
        info: {
          found: true,
          path: p,
          searchedPaths,
          carriedOverPath: carriedPath,
          carriedOverFound: false,
          hadStateFile: null,
          carriedOverRecord: null,
        },
        oldState: null,
      };
    }
    const oldRes = readAuditCache(auditFileCaches.json, p, stampForAuditStat(st), () => {
      try {
        const parsed = JSON.parse(readFileSync(p, 'utf-8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('not a JSON object');
        }
        return { data: normalizeOperatorState(parsed), error: null };
      } catch (err) {
        return {
          data: null,
          error: {
            file: p,
            message: `Old shared ${OPERATOR_STATE_FILE_NAME} could not be read (${err?.code || err?.message || err}): ${p}`,
          },
        };
      }
    });
    if (oldRes.error) {
      return {
        ok: false,
        error: oldRes.error,
        info: {
          found: true,
          path: p,
          searchedPaths,
          carriedOverPath: carriedPath,
          carriedOverFound: false,
          hadStateFile: null,
          carriedOverRecord: null,
        },
        oldState: null,
      };
    }
    const parsedOld = oldRes.data;
    let carriedOverFound = false;
    let hadStateFile = null;
    let carriedOverRecord = null;
    const cst = trackStat(carriedPath);
    if (!(cst.size < 0 && cst.missing)) {
      if (cst.size < 0) {
        return {
          ok: false,
          error: {
            file: carriedPath,
            message: `${OLD_STATE_RECORD_FILE_NAME} could not be read (${cst.code || 'unreadable'}): ${carriedPath}`,
          },
          info: {
            found: true,
            path: p,
            searchedPaths,
            carriedOverPath: carriedPath,
            carriedOverFound: false,
            hadStateFile: null,
            carriedOverRecord: null,
          },
          oldState: null,
        };
      }
      const carriedRes = readAuditCache(auditFileCaches.json, carriedPath, stampForAuditStat(cst), () => {
        try {
          const carriedParsed = JSON.parse(readFileSync(carriedPath, 'utf-8'));
          if (!carriedParsed || typeof carriedParsed !== 'object' || Array.isArray(carriedParsed)) {
            throw new Error('not a JSON object');
          }
          return { data: carriedParsed, error: null };
        } catch (err) {
          return {
            data: null,
            error: {
              file: carriedPath,
              message: `${OLD_STATE_RECORD_FILE_NAME} could not be read (${err?.code || err?.message || err}): ${carriedPath}`,
            },
          };
        }
      });
      if (carriedRes.error) {
        return {
          ok: false,
          error: carriedRes.error,
          info: {
            found: true,
            path: p,
            searchedPaths,
            carriedOverPath: carriedPath,
            carriedOverFound: false,
            hadStateFile: null,
            carriedOverRecord: null,
          },
          oldState: null,
        };
      }
      carriedOverFound = true;
      const projects = carriedRes.data?.projects;
      if (projects && typeof projects === 'object' && !Array.isArray(projects) && Object.hasOwn(projects, realRoot)) {
        const rec = projects[realRoot];
        if (rec && typeof rec === 'object') {
          carriedOverRecord = rec;
          if (typeof rec.hadStateFile === 'boolean') hadStateFile = rec.hadStateFile;
        }
      }
    }
    return {
      ok: true,
      error: null,
      info: {
        found: true,
        path: p,
        searchedPaths,
        carriedOverPath: carriedPath,
        carriedOverFound,
        hadStateFile,
        carriedOverRecord,
      },
      oldState: parsedOld,
    };
  }
  return {
    ok: true,
    error: null,
    info: {
      found: false,
      path: '',
      searchedPaths,
      carriedOverPath: '',
      carriedOverFound: false,
      hadStateFile: null,
      carriedOverRecord: null,
    },
    oldState: null,
  };
}

function readCachedLedgerForAudit(ledgerPath, readSources, absentSources, skippedLines, errors, trackStat = statOf) {
  const st = trackStat(ledgerPath);
  if (st.size < 0) {
    if (st.missing) absentSources.push({ label: LEDGER_FILE_NAME, path: ledgerPath });
    else {
      errors.push({
        file: ledgerPath,
        message: `${LEDGER_FILE_NAME} could not be read (${st.code || 'unreadable'}): ${ledgerPath}`,
      });
    }
    return { rows: [], workLaneCandidates: [] };
  }
  const cached = readAuditCache(auditFileCaches.ledger, ledgerPath, stampForAuditStat(st), () => {
    const ledgerRows = new Map();
    const rowMeta = new WeakMap();
    let badRows = 0;
    try {
      const stats = readJsonLinesSync(
        ledgerPath,
        (row, lineNo, meta) => {
          if (lineNo === 1 && !row.key && Number(row.ledgerFormat) > 0) return;
          const issueNum = Number(row.issue || 0);
          const rowKey = row.key ? String(row.key) : issueNum > 0 ? `#${issueNum}` : '';
          if (!rowKey) {
            badRows += 1;
            return;
          }
          rowMeta.set(row, meta);
          const changedAt = Math.max(Number(row.changedAtMs || 0), Number(row.updatedAtMs || 0));
          const prev = ledgerRows.get(rowKey);
          const prevAt = prev ? Math.max(Number(prev.changedAtMs || 0), Number(prev.updatedAtMs || 0)) : -1;
          if (!prev || changedAt >= prevAt) ledgerRows.set(rowKey, row);
        },
        { withRawLine: true }
      );
      const rows = [...ledgerRows.values()];
      const workLaneCandidates = [];
      for (const row of rows) {
        const lane = extractWorkLaneFromRow(row);
        if (lane.isWorkLane && lane.slug) workLaneCandidates.push(lane.slug);
      }
      return {
        rows,
        rowMeta,
        workLaneCandidates,
        badLines: stats.badLines + badRows,
        error: null,
      };
    } catch (err) {
      return {
        rows: [],
        rowMeta: new WeakMap(),
        workLaneCandidates: [],
        badLines: 0,
        error: {
          file: ledgerPath,
          message: `${LEDGER_FILE_NAME} could not be read (${err?.code || err?.message || err}): ${ledgerPath}`,
        },
      };
    }
  });
  if (cached.error) {
    errors.push(cached.error);
    return { rows: [], workLaneCandidates: [] };
  }
  readSources.push({ label: LEDGER_FILE_NAME, path: ledgerPath });
  if (cached.badLines > 0) skippedLines.push({ file: ledgerPath, count: cached.badLines });
  return cached;
}

function findUnsettledWorkLaneSlugs(workLaneCandidates, ownWorkLanes, candidateTextSources) {
  return workLaneCandidates.filter((slug) => {
    if (ownWorkLanes.has(slug)) return false;
    const tokenRe = workstreamSlugTokenRe(slug);
    return !candidateTextSources.some((arr) =>
      arr.some((txt) => txt.includes(slug) && tokenRe.test(txt))
    );
  });
}

function buildAuditSwarmInputs(activeSwarms, realRoot, gitSlug) {
  const out = [];
  for (const s of activeSwarms) {
    if (!s || s.isLocalBoard) continue;
    const isOwn = swarmMatchesRepo(s, realRoot, gitSlug);
    out.push({
      id: String(s.id || ''),
      repoRoot: String(s.repoRoot || ''),
      repoSlug: String(s.repoSlug || ''),
      boardPath: String(s.boardPath || ''),
      members: isOwn ? Object.keys(s.members || {}).sort() : null,
    });
  }
  return out;
}

// Read-only audit of saved project history and operator state. Reads files directly without
// creating folders, converting ledgers, writing backups, or carrying over old state.
// Returns { report, inputs } so callers caching the answer watch the exact inputs read or found absent.
function runProjectDataAudit(repoDir = '', { swarms = null } = {}) {
  const rawInput = String(repoDir || '').trim() || process.cwd();
  const resolvedInput = resolve(rawInput);
  let inputIsDir = false;
  try {
    inputIsDir = existsSync(resolvedInput) && statSync(resolvedInput).isDirectory();
  } catch {
    inputIsDir = false;
  }
  if (!inputIsDir) {
    return {
      report: {
        ok: false,
        hasFindings: false,
        reportFingerprint: '',
        repo: { repoRoot: resolvedInput, repoSlug: '', localBoardId: '' },
        oldSharedFile: { found: false, path: '', searchedPaths: [], carriedOverPath: '', carriedOverFound: false, hadStateFile: null, carriedOverRecord: null },
        evidenceSources: { read: [], absent: [] },
        skippedLines: [],
        errors: [{ file: resolvedInput, message: `Target folder does not exist or is not a directory: ${resolvedInput}` }],
        historyRows: [],
        nameDiffersWithEvidence: [],
        dismissedBanners: [],
        scorecardMarks: [],
        counts: { historyRows: 0, nameDiffersWithEvidence: 0, dismissedBanners: 0, scorecardMarks: 0, total: 0 },
      },
      inputs: null,
    };
  }

  const gitRoot = resolveMainGitRoot(resolvedInput);
  const realRoot = safeRealpath(gitRoot || resolvedInput);
  const localBoardId = `local-${basename(realRoot)}`;

  const rtDir = join(realRoot, '.agents', 'coordinator', 'runtime');
  const ledgerPath = join(rtDir, LEDGER_FILE_NAME);
  const opStatePath = join(rtDir, OPERATOR_STATE_FILE_NAME);
  const transitionsPath = join(rtDir, 'transitions.jsonl');
  const archivePath = join(rtDir, 'archive.jsonl');
  const ghMetaPath = join(rtDir, 'gh_meta_cache.json');
  const escapesPath = join(rtDir, 'human_escapes.jsonl');
  const localMembersPath = join(rtDir, 'members.json');
  const localBoardPath = join(rtDir, 'board.jsonl');

  const readSources = [];
  const absentSources = [];
  const skippedLines = [];
  const errors = [];
  const fileInputs = new Map();
  const trackStat = (p) => {
    const st = statOf(p);
    if (!fileInputs.has(p)) fileInputs.set(p, stampForAuditStat(st));
    return st;
  };

  // Validate .git/config and coordinator settings files before trusting derived repoSlug or tickets_dir.
  const gitCfgPath = join(realRoot, '.git', 'config');
  const gitCfgStat = trackStat(gitCfgPath);
  if (gitCfgStat.size < 0) {
    if (!gitCfgStat.missing) {
      errors.push({
        file: gitCfgPath,
        message: `Git config could not be read (${gitCfgStat.code || 'unreadable'}): ${gitCfgPath}`,
      });
    }
  } else {
    const gitCfgRes = readAuditCache(auditFileCaches.gitConfig, gitCfgPath, stampForAuditStat(gitCfgStat), () => {
      try {
        readFileSync(gitCfgPath, 'utf-8');
        return { error: null };
      } catch (err) {
        return {
          error: {
            file: gitCfgPath,
            message: `Git config could not be read (${err?.code || err?.message || err}): ${gitCfgPath}`,
          },
        };
      }
    });
    if (gitCfgRes.error) errors.push(gitCfgRes.error);
  }

  const ticketsDir = resolveTicketsDirForAudit(realRoot, errors, trackStat);
  const repoMeta = readLocalRepoMetadataSync(realRoot);

  const readJsonObjectCached = (p, label) => {
    const st = trackStat(p);
    if (st.size < 0) {
      if (st.missing) {
        absentSources.push({ label, path: p });
        return { exists: false, data: null };
      }
      errors.push({
        file: p,
        message: `${label} could not be read (${st.code || 'unreadable'}): ${p}`,
      });
      return { exists: true, data: null };
    }
    const cached = readAuditCache(auditFileCaches.json, p, stampForAuditStat(st), () => {
      try {
        const parsed = JSON.parse(readFileSync(p, 'utf-8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('not a JSON object');
        }
        return { data: parsed, error: null };
      } catch (err) {
        return {
          data: null,
          error: {
            file: p,
            message: `${label} could not be read (${err?.code || err?.message || err}): ${p}`,
          },
        };
      }
    });
    if (cached.error) {
      errors.push(cached.error);
      return { exists: true, data: null };
    }
    readSources.push({ label, path: p });
    return { exists: true, data: cached.data };
  };

  // 1. Read board_ledger.jsonl (cached by its own stamp).
  const ledgerRes = readCachedLedgerForAudit(ledgerPath, readSources, absentSources, skippedLines, errors, trackStat);
  const ledgerRows = ledgerRes.rows;
  const ledgerRowMeta = ledgerRes.rowMeta || new WeakMap();

  // Git remote slug decides swarm ownership; rowOwnSlug is used only when judging ledger rows.
  const gitSlug = repoMeta.repoSlug || '';
  const gitSlugLower = gitSlug.toLowerCase();
  let rowOwnSlug = gitSlug;
  if (!rowOwnSlug || rowOwnSlug.startsWith('local/')) {
    const held = new Map();
    for (const row of ledgerRows) {
      const s = String(row.repoSlug || '').trim();
      if (s) held.set(s.toLowerCase(), held.get(s.toLowerCase()) || s);
    }
    if (held.size === 1) {
      rowOwnSlug = [...held.values()][0];
    } else if (held.size > 1) {
      rowOwnSlug = '';
    }
  }
  const rowOwnSlugLower = rowOwnSlug.toLowerCase();

  // 2. Read project operator_state.json (without carry-over or writing).
  const opRes = readJsonObjectCached(opStatePath, OPERATOR_STATE_FILE_NAME);
  const opState = opRes.data ? normalizeOperatorState(opRes.data) : emptyOperatorState();

  // 3. Read old shared operator_state.json + operator_state_carried_over.json.
  const oldSharedRes = findOldSharedOperatorStateForAudit(realRoot, trackStat);
  if (!oldSharedRes.ok && oldSharedRes.error) errors.push(oldSharedRes.error);

  // 4. Gather the 4 kinds of evidence & local swarm records (each cached by its own file stamp).
  const evidencedIssues = new Set();
  const knownProjectPrs = new Set();
  const ownWorkLanes = new Set();
  const candidateTextSources = [];

  const addPositiveIssue = (raw) => {
    const n = Number(raw);
    if (Number.isInteger(n) && n > 0) evidencedIssues.add(n);
  };
  const recordAgentLane = (agent) => {
    const ws = parseWorkerNameWorkstream(agent);
    if (ws?.slug) ownWorkLanes.add(ws.slug);
  };

  // 4a. transitions.jsonl
  const trStat = trackStat(transitionsPath);
  if (trStat.size < 0) {
    if (trStat.missing) absentSources.push({ label: 'transitions.jsonl', path: transitionsPath });
    else errors.push({ file: transitionsPath, message: `transitions.jsonl could not be read (${trStat.code || 'unreadable'}): ${transitionsPath}` });
  } else {
    const trCached = readAuditCache(auditFileCaches.transitions, transitionsPath, stampForAuditStat(trStat), () => {
      const issues = [];
      const mergedPrs = [];
      const agents = [];
      try {
        const stats = readJsonLinesSync(transitionsPath, (rec) => {
          const iss = Number(rec.issue || 0);
          if (Number.isInteger(iss) && iss > 0) issues.push(iss);
          if (String(rec.event || '').toUpperCase() === 'MERGED' && Number(rec.pr) > 0) {
            mergedPrs.push(Number(rec.pr));
          }
          if (rec.agent) agents.push(String(rec.agent));
        });
        return { issues, mergedPrs, agents, badLines: stats.badLines, error: null };
      } catch (err) {
        return {
          issues: [],
          mergedPrs: [],
          agents: [],
          badLines: 0,
          error: {
            file: transitionsPath,
            message: `transitions.jsonl could not be read (${err?.code || err?.message || err}): ${transitionsPath}`,
          },
        };
      }
    });
    if (trCached.error) errors.push(trCached.error);
    else {
      readSources.push({ label: 'transitions.jsonl', path: transitionsPath });
      if (trCached.badLines > 0) skippedLines.push({ file: transitionsPath, count: trCached.badLines });
      for (const n of trCached.issues) evidencedIssues.add(n);
      for (const p of trCached.mergedPrs) knownProjectPrs.add(p);
      for (const a of trCached.agents) recordAgentLane(a);
    }
  }

  // 4b. archive.jsonl
  const arStat = trackStat(archivePath);
  if (arStat.size < 0) {
    if (arStat.missing) absentSources.push({ label: 'archive.jsonl', path: archivePath });
    else errors.push({ file: archivePath, message: `archive.jsonl could not be read (${arStat.code || 'unreadable'}): ${archivePath}` });
  } else {
    const arCached = readAuditCache(auditFileCaches.archive, archivePath, stampForAuditStat(arStat), () => {
      const issues = [];
      const mergedPrs = [];
      const agents = [];
      const msgTexts = [];
      try {
        const stats = readJsonLinesSync(archivePath, (rec) => {
          const kind = String(rec.archive_kind || '');
          if (
            kind === 'transition' ||
            (!kind && Number(rec.issue) > 0 && typeof rec.event === 'string' && typeof rec.text !== 'string')
          ) {
            const iss = Number(rec.issue || 0);
            if (Number.isInteger(iss) && iss > 0) issues.push(iss);
            if (String(rec.event || '').toUpperCase() === 'MERGED' && Number(rec.pr) > 0) {
              mergedPrs.push(Number(rec.pr));
            }
          } else if (typeof rec.text === 'string' && rec.text) {
            msgTexts.push(rec.text);
          }
          if (rec.agent) agents.push(String(rec.agent));
        });
        return { issues, mergedPrs, agents, msgTexts, badLines: stats.badLines, error: null };
      } catch (err) {
        return {
          issues: [],
          mergedPrs: [],
          agents: [],
          msgTexts: [],
          badLines: 0,
          error: {
            file: archivePath,
            message: `archive.jsonl could not be read (${err?.code || err?.message || err}): ${archivePath}`,
          },
        };
      }
    });
    if (arCached.error) errors.push(arCached.error);
    else {
      readSources.push({ label: 'archive.jsonl', path: archivePath });
      if (arCached.badLines > 0) skippedLines.push({ file: archivePath, count: arCached.badLines });
      for (const n of arCached.issues) evidencedIssues.add(n);
      for (const p of arCached.mergedPrs) knownProjectPrs.add(p);
      for (const a of arCached.agents) recordAgentLane(a);
      if (arCached.msgTexts.length > 0) candidateTextSources.push(arCached.msgTexts);
    }
  }

  // 4c. gh_meta_cache.json
  const ghRes = readJsonObjectCached(ghMetaPath, 'gh_meta_cache.json');
  if (ghRes.data) {
    const rawIssues = ghRes.data.issues;
    if (rawIssues && typeof rawIssues === 'object' && !Array.isArray(rawIssues)) {
      for (const [k, v] of Object.entries(rawIssues)) {
        addPositiveIssue(v?.number || k);
      }
    }
    const rawOpen = [
      ...(Array.isArray(ghRes.data.open_prs) ? ghRes.data.open_prs : []),
      ...(Array.isArray(ghRes.data.openPrs) ? ghRes.data.openPrs : []),
      ...(Array.isArray(ghRes.data.open_prs_raw) ? ghRes.data.open_prs_raw : []),
    ];
    for (const pr of rawOpen) {
      if (!pr || typeof pr !== 'object') continue;
      const prNum = Number(pr.number || 0);
      if (prNum > 0) knownProjectPrs.add(prNum);
      for (const n of Array.isArray(pr.closing_issues) ? pr.closing_issues : []) addPositiveIssue(n);
      for (const n of Array.isArray(pr.closingIssues) ? pr.closingIssues : []) addPositiveIssue(n);
      for (const n of Array.isArray(pr.related_issues) ? pr.related_issues : []) addPositiveIssue(n);
      for (const n of Array.isArray(pr.relatedIssues) ? pr.relatedIssues : []) addPositiveIssue(n);
      for (const n of extractIssuesFromPr(pr)) addPositiveIssue(n);
    }
    const rawMerged = ghRes.data.merged_prs || ghRes.data.mergedPrs || {};
    if (rawMerged && typeof rawMerged === 'object' && !Array.isArray(rawMerged)) {
      for (const [k, mp] of Object.entries(rawMerged)) {
        if (!mp || typeof mp !== 'object') continue;
        const prNum = Number(mp.number || k || 0);
        if (prNum > 0) knownProjectPrs.add(prNum);
        for (const n of Array.isArray(mp.closingIssues) ? mp.closingIssues : []) addPositiveIssue(n);
        for (const n of Array.isArray(mp.closing_issues) ? mp.closing_issues : []) addPositiveIssue(n);
        for (const n of extractMergedPrIssues({ ...mp, number: prNum })) addPositiveIssue(n);
      }
    }
    const rawTombstones = ghRes.data.tombstones || {};
    if (rawTombstones && typeof rawTombstones === 'object' && !Array.isArray(rawTombstones)) {
      for (const [k, tb] of Object.entries(rawTombstones)) {
        if (tb && typeof tb === 'object' && tb.terminal === true) {
          addPositiveIssue(k);
          if (Number(tb.merged_pr) > 0) knownProjectPrs.add(Number(tb.merged_pr));
        }
      }
    }
  }

  // 4d. human_escapes.jsonl
  const escStat = trackStat(escapesPath);
  if (escStat.size < 0) {
    if (escStat.missing) absentSources.push({ label: 'human_escapes.jsonl', path: escapesPath });
    else errors.push({ file: escapesPath, message: `human_escapes.jsonl could not be read (${escStat.code || 'unreadable'}): ${escapesPath}` });
  } else {
    const escCached = readAuditCache(auditFileCaches.escapes, escapesPath, stampForAuditStat(escStat), () => {
      const records = [];
      try {
        const stats = readJsonLinesSync(escapesPath, (rec) => {
          records.push({
            repoSlug: String(rec.repo_slug || '').trim().toLowerCase(),
            issue: Number(rec.issue || 0),
            pr: Number(rec.pr || 0),
          });
        });
        return { records, badLines: stats.badLines, error: null };
      } catch (err) {
        return {
          records: [],
          badLines: 0,
          error: {
            file: escapesPath,
            message: `human_escapes.jsonl could not be read (${err?.code || err?.message || err}): ${escapesPath}`,
          },
        };
      }
    });
    if (escCached.error) errors.push(escCached.error);
    else {
      readSources.push({ label: 'human_escapes.jsonl', path: escapesPath });
      if (escCached.badLines > 0) skippedLines.push({ file: escapesPath, count: escCached.badLines });
      for (const rec of escCached.records) {
        const escapeMatchesProject =
          !rec.repoSlug ||
          !gitSlugLower ||
          rec.repoSlug === gitSlugLower ||
          (gitSlugLower.startsWith('local/') && rowOwnSlugLower.startsWith('local/') && rec.repoSlug === rowOwnSlugLower);
        if (escapeMatchesProject) {
          addPositiveIssue(rec.issue);
          if (rec.pr > 0) knownProjectPrs.add(rec.pr);
        }
      }
    }
  }

  // 4e. Local Markdown tickets/*.md
  const tdStat = trackStat(ticketsDir);
  let ticketsMdListing = null;
  if (tdStat.size < 0) {
    if (tdStat.missing) absentSources.push({ label: 'tickets/*.md', path: ticketsDir });
    else {
      errors.push({
        file: ticketsDir,
        message: `Tickets folder could not be read (${tdStat.code || 'unreadable'}): ${ticketsDir}`,
      });
    }
  } else {
    try {
      const mdNames = readdirSync(ticketsDir)
        .filter((f) => f.toLowerCase().endsWith('.md') && f.toLowerCase() !== 'readme.md')
        .sort();
      ticketsMdListing = { dir: ticketsDir, mdNames };
      if (mdNames.length > 0) {
        const mdStamps = mdNames.map((f) => `${f}:${stampForAuditStat(trackStat(join(ticketsDir, f)))}`).join('|');
        const tdCached = readAuditCache(auditFileCaches.tickets, ticketsDir, `${stampForAuditStat(tdStat)}|${mdStamps}`, () => {
          const issues = [];
          for (const fname of mdNames) {
            const fp = join(ticketsDir, fname);
            try {
              const num = extractMarkdownTicketNumber(readFileSync(fp, 'utf-8'), fp);
              if (Number.isInteger(num) && num > 0) issues.push(num);
            } catch (err) {
              return {
                issues: [],
                error: {
                  file: fp,
                  message: `Ticket file could not be read (${err?.code || err?.message || err}): ${fp}`,
                },
              };
            }
          }
          return { issues, error: null };
        });
        if (tdCached.error) errors.push(tdCached.error);
        else {
          readSources.push({ label: 'tickets/*.md', path: ticketsDir });
          for (const n of tdCached.issues) evidencedIssues.add(n);
        }
      } else {
        absentSources.push({ label: 'tickets/*.md', path: ticketsDir });
      }
    } catch (err) {
      errors.push({
        file: ticketsDir,
        message: `Tickets folder could not be read (${err?.code || err?.message || err}): ${ticketsDir}`,
      });
    }
  }

  // 4f. Local swarm runtime files (for named work lanes).
  const localMemRes = readJsonObjectCached(localMembersPath, 'members.json');
  if (localMemRes.data?.members && typeof localMemRes.data.members === 'object') {
    for (const mName of Object.keys(localMemRes.data.members)) recordAgentLane(mName);
  }
  const lbStat = trackStat(localBoardPath);
  if (lbStat.size < 0) {
    if (lbStat.missing) absentSources.push({ label: 'board.jsonl', path: localBoardPath });
    else errors.push({ file: localBoardPath, message: `board.jsonl could not be read (${lbStat.code || 'unreadable'}): ${localBoardPath}` });
  } else {
    const lbCached = readAuditCache(auditFileCaches.localBoard, localBoardPath, stampForAuditStat(lbStat), () => {
      const agents = [];
      const msgTexts = [];
      try {
        const stats = readJsonLinesSync(localBoardPath, (msg) => {
          if (msg.agent) agents.push(String(msg.agent));
          if (typeof msg.text === 'string' && msg.text) msgTexts.push(msg.text);
        });
        return { agents, msgTexts, badLines: stats.badLines, error: null };
      } catch (err) {
        return {
          agents: [],
          msgTexts: [],
          badLines: 0,
          error: {
            file: localBoardPath,
            message: `board.jsonl could not be read (${err?.code || err?.message || err}): ${localBoardPath}`,
          },
        };
      }
    });
    if (lbCached.error) errors.push(lbCached.error);
    else {
      readSources.push({ label: 'board.jsonl', path: localBoardPath });
      if (lbCached.badLines > 0) skippedLines.push({ file: localBoardPath, count: lbCached.badLines });
      for (const a of lbCached.agents) recordAgentLane(a);
      if (lbCached.msgTexts.length > 0) candidateTextSources.push(lbCached.msgTexts);
    }
  }

  // 5. Native swarms on the machine. Decide ownership by git remote / folder (not ledger rows),
  // check member rosters first, and only read own swarm board.jsonl files when unsettled lanes remain.
  const allSwarms = Array.isArray(swarms) ? swarms : listSwarms('', realRoot, { skipEnvRepo: true });
  const nativeSwarmsById = new Map();
  const ownNativeSwarms = [];
  for (const s of allSwarms) {
    if (!s || s.isLocalBoard) continue;
    nativeSwarmsById.set(s.id, s);
    if (swarmMatchesRepo(s, realRoot, gitSlug)) {
      ownNativeSwarms.push(s);
      for (const mName of Object.keys(s.members || {})) recordAgentLane(mName);
    }
  }
  const swarmInputs = buildAuditSwarmInputs(allSwarms, realRoot, gitSlug);

  const unsettledLaneSlugs = findUnsettledWorkLaneSlugs(
    ledgerRes.workLaneCandidates,
    ownWorkLanes,
    candidateTextSources
  );
  if (unsettledLaneSlugs.length > 0) {
    for (const s of ownNativeSwarms) {
      if (!s.boardPath) continue;
      const sbStat = trackStat(s.boardPath);
      if (sbStat.size < 0) {
        if (!sbStat.missing) {
          errors.push({
            file: s.boardPath,
            message: `Swarm board could not be read (${sbStat.code || 'unreadable'}): ${s.boardPath}`,
          });
        }
        continue;
      }
      const sbCached = readAuditCache(auditFileCaches.swarmBoard, s.boardPath, stampForAuditStat(sbStat), () => {
        const agents = [];
        const msgTexts = [];
        try {
          readJsonLinesSync(s.boardPath, (msg) => {
            if (msg.agent) agents.push(String(msg.agent));
            if (typeof msg.text === 'string' && msg.text) msgTexts.push(msg.text);
          });
          return { agents, msgTexts, error: null };
        } catch (err) {
          return {
            agents: [],
            msgTexts: [],
            error: {
              file: s.boardPath,
              message: `Swarm board could not be read (${err?.code || err?.message || err}): ${s.boardPath}`,
            },
          };
        }
      });
      if (sbCached.error) errors.push(sbCached.error);
      else {
        for (const a of sbCached.agents) recordAgentLane(a);
        if (sbCached.msgTexts.length > 0) candidateTextSources.push(sbCached.msgTexts);
      }
    }
  }

  const inputs = {
    realRoot,
    gitSlug,
    files: [...fileInputs.entries()],
    ticketsMdListing,
    swarms: swarmInputs,
  };

  // On any whole-file read error, return ok: false with empty finding lists so callers never act
  // on a partial list.
  if (errors.length > 0) {
    return {
      report: {
        ok: false,
        hasFindings: false,
        reportFingerprint: '',
        repo: { repoRoot: realRoot, repoSlug: rowOwnSlug, localBoardId },
        oldSharedFile: oldSharedRes.info,
        evidenceSources: { read: readSources, absent: absentSources },
        skippedLines,
        errors,
        historyRows: [],
        nameDiffersWithEvidence: [],
        dismissedBanners: [],
        scorecardMarks: [],
        counts: { historyRows: 0, nameDiffersWithEvidence: 0, dismissedBanners: 0, scorecardMarks: 0, total: 0 },
      },
      inputs,
    };
  }

  const historyRows = [];
  const nameDiffersWithEvidence = [];
  const rowTargets = new WeakMap();
  for (const row of ledgerRows) {
    const issue = Number(row.issue || 0);
    const rowSlug = String(row.repoSlug || '').trim();
    const rowSlugLower = rowSlug.toLowerCase();
    const foreignSlug = Boolean(rowSlugLower && rowOwnSlugLower && rowSlugLower !== rowOwnSlugLower);
    const { isWorkLane, slug: workstreamSlug } = extractWorkLaneFromRow(row);
    const lineMeta = ledgerRowMeta.get(row) || null;

    let laneFound = false;
    if (isWorkLane && workstreamSlug) {
      if (ownWorkLanes.has(workstreamSlug)) {
        laneFound = true;
      } else {
        const tokenRe = workstreamSlugTokenRe(workstreamSlug);
        laneFound = candidateTextSources.some((arr) => arr.some((txt) => txt.includes(workstreamSlug) && tokenRe.test(txt)));
      }
    }
    const hasNumberEvidence = !isWorkLane && (evidencedIssues.has(issue) || knownProjectPrs.has(issue));

    if (foreignSlug) {
      if (hasNumberEvidence || (isWorkLane && laneFound)) {
        nameDiffersWithEvidence.push({
          key: String(row.key || `${rowSlug}#${issue}`),
          repoSlug: rowSlug,
          projectSlug: rowOwnSlug,
          issue,
          prNumber: Number(row.prNumber || 0),
          title: String(row.title || ''),
          isWorkLane,
          workstreamSlug,
          seenOnBoard: Boolean(row.seenOnBoard),
          reasonCode: 'name_differs_with_evidence',
          reason: `name differs (${rowSlug}), but this number has evidence here; check by hand`,
        });
      } else {
        const item = {
          key: String(row.key || `${rowSlug}#${issue}`),
          repoSlug: rowSlug,
          issue,
          prNumber: Number(row.prNumber || 0),
          title: String(row.title || ''),
          isWorkLane,
          workstreamSlug,
          seenOnBoard: Boolean(row.seenOnBoard),
          reasonCode: 'another_project',
          reason: `another project's name on the row (${rowSlug})`,
        };
        if (lineMeta) rowTargets.set(item, lineMeta);
        historyRows.push(item);
      }
      continue;
    }

    if (isWorkLane) {
      if (!laneFound) {
        const item = {
          key: String(row.key || `${rowSlug || rowOwnSlug}#${issue}`),
          repoSlug: rowSlug,
          issue,
          prNumber: Number(row.prNumber || 0),
          title: String(row.title || ''),
          isWorkLane: true,
          workstreamSlug,
          seenOnBoard: Boolean(row.seenOnBoard),
          reasonCode: 'unknown_work_lane',
          reason: "named work lane not in this project's swarm records",
        };
        if (lineMeta) rowTargets.set(item, lineMeta);
        historyRows.push(item);
      }
      continue;
    }

    if (!hasNumberEvidence) {
      const item = {
        key: String(row.key || `${rowSlug || rowOwnSlug}#${issue}`),
        repoSlug: rowSlug,
        issue,
        prNumber: Number(row.prNumber || 0),
        title: String(row.title || ''),
        isWorkLane: false,
        workstreamSlug: '',
        seenOnBoard: Boolean(row.seenOnBoard),
        reasonCode: 'no_evidence',
        reason: 'no evidence found',
      };
      if (lineMeta) rowTargets.set(item, lineMeta);
      historyRows.push(item);
    }
  }
  historyRows.sort((a, b) => a.issue - b.issue || a.key.localeCompare(b.key));
  nameDiffersWithEvidence.sort((a, b) => a.issue - b.issue || a.key.localeCompare(b.key));

  const ownSwarmIds = new Set(ownNativeSwarms.map((s) => s.id));
  const dismissedBanners = [];
  for (const key of Object.keys(opState.dismissedEscalations || {})) {
    const at = key.indexOf(':');
    const owner = at > 0 ? key.slice(0, at) : '';
    if (!owner) {
      dismissedBanners.push({
        key,
        owner: '',
        reasonCode: 'missing_owner',
        reason: 'missing swarm prefix',
      });
      continue;
    }
    if (ownSwarmIds.has(owner) || owner === localBoardId) continue;
    if (owner.startsWith('local-')) {
      dismissedBanners.push({
        key,
        owner,
        reasonCode: 'other_project_swarm',
        reason: "names another project's local board",
      });
      continue;
    }
    const knownSwarm = nativeSwarmsById.get(owner);
    if (knownSwarm) {
      if (knownSwarm.repoRoot || knownSwarm.repoSlug) {
        dismissedBanners.push({
          key,
          owner,
          reasonCode: 'other_project_swarm',
          reason: `names a swarm of another project (${knownSwarm.repoSlug || knownSwarm.repoRoot})`,
          ownerRepoSlug: knownSwarm.repoSlug || '',
        });
      }
      continue;
    }
    dismissedBanners.push({
      key,
      owner,
      reasonCode: 'unknown_swarm',
      reason: 'names a swarm the machine no longer knows',
    });
  }
  dismissedBanners.sort((a, b) => a.key.localeCompare(b.key));

  const scorecardMarks = [];
  if (oldSharedRes.info.found && oldSharedRes.oldState) {
    for (const field of ['promotedPitfalls', 'scorecardActions']) {
      const projMap = opState[field] || {};
      const oldMap = oldSharedRes.oldState[field] || {};
      for (const key of Object.keys(projMap)) {
        if (Object.hasOwn(oldMap, key)) {
          scorecardMarks.push({
            field,
            key,
            reasonCode: 'in_old_shared_file',
            reason: 'also sits in the old shared file',
          });
        }
      }
    }
  }
  scorecardMarks.sort((a, b) => a.field.localeCompare(b.field) || a.key.localeCompare(b.key));

  const counts = {
    historyRows: historyRows.length,
    nameDiffersWithEvidence: nameDiffersWithEvidence.length,
    dismissedBanners: dismissedBanners.length,
    scorecardMarks: scorecardMarks.length,
    total:
      historyRows.length +
      nameDiffersWithEvidence.length +
      dismissedBanners.length +
      scorecardMarks.length,
  };
  const shaOrMissing = (p) => {
    const st = statOf(p);
    if (st.size < 0) return st.missing ? 'missing' : `err:${st.code || 'err'}`;
    const stamp = stampForAuditStat(st);
    const hit = auditFileCaches.hashes.get(p);
    if (hit && hit.stamp === stamp) return hit.sha;
    try {
      const sha = createHash('sha256').update(readFileSync(p)).digest('hex');
      auditFileCaches.hashes.set(p, { stamp, sha });
      return sha;
    } catch (err) {
      return `err:${err?.code || 'err'}`;
    }
  };
  const reportFingerprint = createHash('sha256')
    .update(
      JSON.stringify({
        version: 1,
        repo: { repoRoot: realRoot, repoSlug: rowOwnSlug, localBoardId },
        oldSharedFilePath: oldSharedRes.info.path || '',
        skippedLines,
        historyRows,
        nameDiffersWithEvidence,
        dismissedBanners,
        scorecardMarks,
        targetHashes: {
          ledger: shaOrMissing(ledgerPath),
          operatorState: shaOrMissing(opStatePath),
        },
        files: [...fileInputs.entries()].sort((a, b) => a[0].localeCompare(b[0])),
        ticketsMdListing,
        swarms: swarmInputs,
      })
    )
    .digest('hex');

  return {
    report: {
      ok: true,
      hasFindings: counts.total > 0,
      reportFingerprint,
      repo: { repoRoot: realRoot, repoSlug: rowOwnSlug, localBoardId },
      oldSharedFile: oldSharedRes.info,
      evidenceSources: { read: readSources, absent: absentSources },
      skippedLines,
      errors: [],
      historyRows,
      nameDiffersWithEvidence,
      dismissedBanners,
      scorecardMarks,
      counts,
    },
    inputs,
    rowTargets,
  };
}

export function auditProjectData(repoDir = '', { swarms = null, includeInputs = false } = {}) {
  const { report, inputs } = runProjectDataAudit(repoDir, { swarms });
  return includeInputs ? { ...report, inputsUsed: inputs } : report;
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

const BOARD_DIR_REAL = safeRealpath(__dirname);
const BOARD_MAIN_REAL = safeRealpath(__filename);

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

export function detectRunningBoardProcesses({ procRoot = '/proc', processProbe = null } = {}) {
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

  const psRes = spawnSync('ps', ['-eo', 'pid=,uid=,args='], {
    encoding: 'utf-8',
    timeout: 5000,
  });
  if (psRes.error || psRes.status !== 0) {
    return {
      ok: false,
      processes: [],
      error: `Could not inspect running processes (${psRes.error?.message || psRes.stderr || 'ps failed'}).`,
    };
  }
  const processes = [];
  for (const line of String(psRes.stdout || '').split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    const uid = Number(m[2]);
    if (myUid !== null && uid !== myUid) continue;
    processes.push(
      buildNormalizedProcessRecord({
        pid,
        uid,
        cmdline: m[3].trim(),
        cwd: pid === process.pid ? process.cwd() : '',
        env: pid === process.pid ? { ...process.env } : null,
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

  const cwdRoot = resolveMainGitRoot(cwd) || safeRealpath(cwd);
  const targetEnv = String(proc.env.COORDINATOR_TARGET_REPO || '').trim();
  const targetRoot = targetEnv ? resolveMainGitRoot(targetEnv) || safeRealpath(targetEnv) : '';
  if ((cwdRoot && cwdRoot === realRoot) || (targetRoot && targetRoot === realRoot) || cmd.includes(realRoot)) {
    return {
      relevant: true,
      error: `A board sidecar process (${pidLabel}) is running on this project; use "Review & clean up…" on the board notice, or close the board (or close the host app / turn off the plugin if it restarts automatically) and run again.`,
    };
  }

  const procHome = proc.env.HOME ? resolve(String(proc.env.HOME)) : '';
  const procData = proc.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR
    ? resolve(String(proc.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR))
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

function checkProjectRuntimeLiveness(realRoot, gitSlug, { swarms = null } = {}) {
  const rtDir = join(realRoot, '.agents', 'coordinator', 'runtime');
  const localMembersPath = join(rtDir, 'members.json');
  const localBoardPath = join(rtDir, 'board.jsonl');
  const gateQueuePath = join(rtDir, 'gate_queue.json');

  let localMemberMap = {};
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

  if (!(lmStat.size < 0 && lmStat.missing) || !(lbStat.size < 0 && lbStat.missing)) {
    const localId = `local-${basename(realRoot)}`;
    const localLive = classifySwarmLiveness({
      memberMap: localMemberMap,
      boardMsgs: localBoardMsgs,
      appData: findAppDataDirs()[0] || null,
      isLocalBoard: true,
      repoRoot: realRoot,
    });
    if (localLive.isLive) {
      return {
        ok: false,
        kind: 'live_swarm',
        error: `Local board ${localId} is up on this project; run the step again when it has ended.`,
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
      return {
        ok: false,
        kind: 'live_swarm',
        error: `Live swarm ${s.id} has an unknown project folder; cannot tell if it belongs here. Run the step again when it has ended.`,
      };
    }
    if (swarmMatchesRepo(s, realRoot, gitSlug)) {
      return {
        ok: false,
        kind: 'live_swarm',
        error: `Live swarm ${s.id} is running on this project; run the step again when it has ended.`,
      };
    }
  }

  return { ok: true, kind: '', error: '' };
}

function checkBoardAndSwarmsForRemoval(realRoot, gitSlug, { swarms = null, procRoot = '/proc', processProbe = null } = {}) {
  const procRes = detectRunningBoardProcesses({ procRoot, processProbe });
  if (!procRes.ok) {
    return { ok: false, error: procRes.error };
  }
  const curHome = process.env.HOME ? resolve(String(process.env.HOME)) : '';
  const curDataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR
    ? resolve(String(process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR))
    : '';
  for (const proc of procRes.processes) {
    const verdict = classifyBoardProcessForRepo(proc, realRoot, curHome, curDataDir);
    if (verdict.relevant && verdict.error) {
      return { ok: false, error: verdict.error };
    }
  }

  const liveRes = checkProjectRuntimeLiveness(realRoot, gitSlug, { swarms });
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
    removeMarks = [],
    removeLanes = [],
    swarms = null,
    procRoot = '/proc',
    processProbe = null,
    ioHooks = null,
    now = () => new Date(),
  } = {}
) {
  const expectedFp = String(reportFingerprint || '').trim().toLowerCase();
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

  // Step 1: Check for any running board sidecar, active local board, active gate queue, or live swarm.
  const boardCheck = checkBoardAndSwarmsForRemoval(realRoot, gitSlug, {
    swarms,
    procRoot,
    processProbe,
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

  // Step 2: Re-run the audit and verify the report fingerprint matches.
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
  if (String(report.reportFingerprint || '').toLowerCase() !== expectedFp) {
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
    });
    if (!reCheckBoard.ok) return { ok: false, file: realRoot, message: reCheckBoard.error };
    const skipPaths = alreadyRenamed.length > 0 ? new Set(alreadyRenamed.map((p) => p.targetPath)) : null;
    if (!areAuditInputsValid(inputs, curSwarms, { skipPaths })) {
      return {
        ok: false,
        file: realRoot,
        message: 'Project or swarm files changed between check and write; refusing removal.',
      };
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

export async function runAuditCli(argv = [], opts = {}) {
  const args = Array.isArray(argv) ? argv : [];
  const valOf = (flag) => {
    const idx = args.indexOf(flag);
    return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : '';
  };
  const valuesOf = (flag) => {
    const out = [];
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] === flag && i + 1 < args.length) out.push(args[i + 1]);
    }
    return out;
  };

  const repoDir = valOf('--repo-dir');
  let payload;
  if (args.includes('--remove')) {
    payload = removeProjectData(repoDir, {
      reportFingerprint: valOf('--report-fingerprint'),
      removeMarks: valuesOf('--remove-mark'),
      removeLanes: valuesOf('--remove-lane'),
      ...opts,
    });
  } else {
    payload = auditProjectData(repoDir);
  }
  process.stdout.on('error', (err) => process.exit(err?.code === 'EPIPE' ? 0 : 1));
  await new Promise((done) => process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`, done));
  return args.includes('--remove') ? (payload.ok ? 0 : 2) : 0;
}

const projectDataAuditCache = new Map();

function areAuditSwarmInputsEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (
      x.id !== y.id ||
      x.repoRoot !== y.repoRoot ||
      x.repoSlug !== y.repoSlug ||
      x.boardPath !== y.boardPath
    ) {
      return false;
    }
    if ((x.members === null) !== (y.members === null)) return false;
    if (x.members !== null) {
      if (x.members.length !== y.members.length) return false;
      for (let j = 0; j < x.members.length; j += 1) {
        if (x.members[j] !== y.members[j]) return false;
      }
    }
  }
  return true;
}

function areAuditInputsValid(inputs, activeSwarms, { skipPaths = null } = {}) {
  if (!inputs) return false;
  for (const [p, expectedStamp] of inputs.files) {
    if (skipPaths && skipPaths.has(p)) continue;
    if (stampForAuditStat(statOf(p)) !== expectedStamp) return false;
  }
  if (inputs.ticketsMdListing) {
    try {
      const curMdNames = readdirSync(inputs.ticketsMdListing.dir)
        .filter((f) => f.toLowerCase().endsWith('.md') && f.toLowerCase() !== 'readme.md')
        .sort();
      const prev = inputs.ticketsMdListing.mdNames;
      if (curMdNames.length !== prev.length) return false;
      for (let i = 0; i < prev.length; i += 1) {
        if (curMdNames[i] !== prev[i]) return false;
      }
    } catch {
      return false;
    }
  }
  const currentSwarms = buildAuditSwarmInputs(activeSwarms, inputs.realRoot, inputs.gitSlug);
  return areAuditSwarmInputsEqual(inputs.swarms, currentSwarms);
}

function buildProjectDataAuditSummary(repoRoot, { swarms = null } = {}) {
  const realRoot = safeRealpath(resolveMainGitRoot(repoRoot) || repoRoot);
  const activeSwarms = Array.isArray(swarms) ? swarms : listSwarms('', realRoot, { skipEnvRepo: true });
  const hit = projectDataAuditCache.get(realRoot);
  const result =
    hit && areAuditInputsValid(hit.inputs, activeSwarms)
      ? hit.result
      : (() => {
          const { report, inputs } = runProjectDataAudit(realRoot, { swarms: activeSwarms });
          if (inputs) {
            projectDataAuditCache.set(realRoot, { inputs, result: report });
          }
          return report;
        })();
  if (!result.ok || !result.hasFindings) {
    return emptyProjectDataAudit();
  }
  return {
    hasFindings: true,
    command: PROJECT_DATA_AUDIT_COMMAND,
    line: `Saved project data has items with no local evidence. Run \`${PROJECT_DATA_AUDIT_COMMAND}\` to list them.`,
    counts: result.counts,
  };
}

const isMainModule = Boolean(process.argv[1] && resolve(process.argv[1]) === __filename);

async function runSelftest() {
  const isDemo = process.argv.includes('--demo');
  if (!isDemo) {
    // A command-line self-test: the project is the one named in the environment, or the
    // folder the command is run in. There is no other fallback.
    const root = resolveMainGitRoot(resolve(process.env.COORDINATOR_TARGET_REPO || process.cwd())) || '';
    await Promise.all(
      root
        ? [
            refreshQuota(true),
            refreshRepoInfo(root, true),
            refreshPrs(root, true).then(() => refreshBacklog(root, true, { reuseFreshPrCache: true })),
            refreshWorktrees(root, true),
            refreshIssues(root, true),
          ]
        : [refreshQuota(true)]
    );
  }
  const snap = buildFullState({ demo: isDemo });
  const scorecard = isDemo
    ? computeScorecard(DEMO_LEDGER_RECORDS, {
        repoSlug: DEMO_REPO_INFO.repoSlug,
        humanEscapes: DEMO_HUMAN_ESCAPES,
        ciFailures: DEMO_CI_FAILURES,
        ...DEMO_SCORECARD_EXTRAS,
      })
    : computeScorecard(
        getLedgerStore(snap.activeRepoRoot || snap.repo?.repoRoot || '').getTicketRecords({
          repoSlug: snap.repo?.repoSlug,
        }),
        {
          repoSlug: snap.repo?.repoSlug || '',
          humanEscapes: readHumanEscapes(snap.repo?.repoRoot || '', snap.repo?.repoSlug || ''),
          escapesSwept: escapesWereSwept(
            snap.repo?.repoRoot || '',
            snap.repo?.repoSlug || '',
            readHumanEscapes(snap.repo?.repoRoot || '', snap.repo?.repoSlug || '')
          ),
          ciFailures: readCiFailures(snap.repo?.repoRoot || '', snap.repo?.repoSlug || ''),
          catalogModels: snap.availableModels || quotaCache.models || [],
        }
      );
  console.log(
    JSON.stringify(
      {
        demo: snap.demo,
        repo: snap.repo,
        swarm: snap.swarm,
        quotaPools: snap.quotaPools,
        reviewQueueCount: snap.reviewQueue.length,
        ticketCount: snap.tickets.length,
        scorecardKpis: scorecard.kpis,
        pitfallCandidatesCount: scorecard.pitfallCandidates.length,
      },
      null,
      2
    )
  );
}

// The project of a list of workspace folders, as the page sends them. Folders in more
// than one project give no project: the first is not taken.
export function resolveWorkspaceRepoDirs(rawList) {
  let list = rawList;
  if (typeof list === 'string') {
    try {
      list = JSON.parse(list);
    } catch {
      list = [];
    }
  }
  if (!Array.isArray(list)) list = [];
  const roots = new Set();
  for (const raw of list.slice(0, 32)) {
    const root = typeof raw === 'string' ? resolveWorkspaceRepoDir(raw) : '';
    if (root) roots.add(root);
  }
  if (roots.size > 1) return { dir: '', multiProject: true };
  return { dir: roots.size === 1 ? [...roots][0] : '', multiProject: false };
}

function workspaceOfRequest(q) {
  const many = resolveWorkspaceRepoDirs(q?.workspaceUris);
  if (many.multiProject || many.dir) return many;
  return { dir: resolveWorkspaceRepoDir(q?.workspaceUri), multiProject: false };
}

export function resolveWorkspaceRepoDir(rawUriOrPath) {
  const raw = String(rawUriOrPath || '').trim();
  if (!raw) return '';
  let fsPath = raw;
  if (raw.startsWith('file://')) {
    try {
      fsPath = fileURLToPath(raw);
    } catch {
      return '';
    }
  }
  if (!isAbsolute(fsPath)) return '';
  // A git checkout, or a folder that `init` has set up. Anything else is no project.
  return projectRootOfFolder(fsPath);
}

export function buildBoardHtml({
  cssOverride = null,
  jsOverride = null,
  pluginVersion = null,
} = {}) {
  const versionLabel = escapeHtmlText((pluginVersion || getPluginVersion()).label);
  const html = readFileSync(join(__dirname, 'index.html'), 'utf-8').replace(
    /(<footer id="plugin-version"[^>]*>)[^<]*(<\/footer>)/,
    (_match, open, close) => `${open}${versionLabel}${close}`
  );
  const rawCss =
    typeof cssOverride === 'string' ? cssOverride : readFileSync(join(__dirname, 'styles.css'), 'utf-8');
  const rawJs =
    typeof jsOverride === 'string' ? jsOverride : readFileSync(join(__dirname, 'app.js'), 'utf-8');
  const safeCss = rawCss.replace(/<\/style/gi, '<\\/style');
  const safeJs = rawJs.replace(/<\/script/gi, '<\\/script');

  return html
    .replace(
      /<link\s+rel=["']stylesheet["']\s+href=["']\/styles\.css["']\s*\/?>/i,
      () => `<style>\n${safeCss}\n</style>`
    )
    .replace(
      /<script\s+type=["']module["']\s+src=["']\/app\.js["']\s*><\/script>/i,
      () => `<script>\n(function () {\n'use strict';\n${safeJs}\n})();\n</script>`
    );
}

// The Scorecard for the project of a board answer. With no known project it is empty and
// reads no file.
export function buildScorecardAnswer({ snap, window = 'all', repoSlug: askedSlug = '', refreshAudit = false } = {}) {
  const windowMode = window === 'last20' ? 'last20' : 'all';
  const scoreRepoRoot = snap?.activeRepoRoot || '';
  if (!scoreRepoRoot) {
    return {
      demo: false,
      repo: snap?.repo || readLocalRepoMetadataSync(''),
      projectUnknown: true,
      projectUnknownReason: PROJECT_UNKNOWN_MESSAGE,
      ...computeScorecard([], { repoSlug: '', window: windowMode }),
    };
  }
  // A name sent by the page counts only when it is this project's own.
  const ownSlug = snap.repo?.repoSlug || '';
  const repoSlug = askedSlug && askedSlug === ownSlug ? askedSlug : ownSlug;
  const scoreStore = getLedgerStore(scoreRepoRoot);
  const records = scoreStore.getTicketRecords({ repoSlug });
  const promotedKeys = Object.keys(loadOperatorState(scoreRepoRoot).promotedPitfalls || {});
  // The scoped-gate audit runs only when someone opens the Scorecard, never on a timer.
  if (refreshAudit) refreshScopedGateAudit(scoreRepoRoot);
  return {
    demo: false,
    repo: snap.repo,
    projectUnknown: false,
    ...buildRepoScorecard({
      repoRoot: scoreRepoRoot,
      repoSlug,
      records,
      daemonTokens: scoreStore.getDaemonTokens({ repoSlug }),
      promotedKeys,
      window: windowMode,
      settleSeconds: snap.repo?.settleSeconds ?? 300,
      catalogModels: snap.availableModels || quotaCache.models || [],
      pitfallsPath: snap.repo?.pitfallsPath || '',
      scopedGateBlindSpots: getRepoCache(scoreRepoRoot).audit?.blindSpots || [],
    }),
  };
}

const FORBIDDEN_AUDIT_PATH_OVERRIDE_KEYS = [
  'repoDir',
  'repoRoot',
  'projectRoot',
  'targetRepo',
  'ledgerPath',
  'operatorStatePath',
  'runtimeDir',
  'path',
  'dir',
  'file',
];

function hasRawWorkspaceParam(params) {
  if (!params || typeof params !== 'object') return false;
  if (typeof params.workspaceUri === 'string' && params.workspaceUri.trim() !== '') return true;
  if (Array.isArray(params.workspaceUris)) return params.workspaceUris.length > 0;
  if (typeof params.workspaceUris === 'string') {
    const trimmed = params.workspaceUris.trim();
    return trimmed !== '' && trimmed !== '[]';
  }
  return false;
}

function resolveScopedBoardProject(
  params = {},
  { appConfig = {}, boundRepoRoot = '', stateOpts = {}, auditOpts = {} } = {}
) {
  const input = params && typeof params === 'object' ? params : {};
  for (const k of FORBIDDEN_AUDIT_PATH_OVERRIDE_KEYS) {
    if (
      Object.hasOwn(input, k) &&
      input[k] !== undefined &&
      input[k] !== null &&
      String(input[k]).trim() !== ''
    ) {
      return {
        ok: false,
        status: 403,
        error: 'Refusing request: explicit repository or file paths are not allowed.',
      };
    }
  }

  const isDemo = input.demo === '1' || input.demo === 'true' || input.demo === true;
  if (isDemo) {
    return {
      ok: false,
      status: 400,
      demo: true,
      error: 'Project data cleanup is not available in Demo Mode.',
    };
  }

  const runtimeAppDataDirs = Array.isArray(stateOpts?.appDataDirs) ? stateOpts.appDataDirs : null;
  const { dir: explicitRepoDir, multiProject: explicitMultiProject } = workspaceOfRequest(input);
  if (explicitMultiProject) {
    return {
      ok: false,
      status: 403,
      projectUnknown: true,
      error: 'Refusing request: workspace folders span multiple projects.',
    };
  }
  if (hasRawWorkspaceParam(input) && !explicitRepoDir) {
    return {
      ok: false,
      status: 403,
      projectUnknown: true,
      error: 'Refusing request: workspace folder does not resolve to an open project.',
    };
  }

  const currentConvId =
    typeof input.conversationId === 'string' && input.conversationId.trim()
      ? input.conversationId.trim()
      : String(appConfig?.conversationId || '');
  const convLookup =
    stateOpts?.convLookup !== undefined ? stateOpts.convLookup : activeConversationLookup;
  const convInfo = convLookup && currentConvId ? convLookup.get(currentConvId) : null;
  if (convInfo?.multiProject) {
    return {
      ok: false,
      status: 403,
      projectUnknown: true,
      error: 'Refusing request: active conversation spans multiple projects.',
    };
  }
  const convRoot = convInfo?.known && convInfo.folderRoot ? safeRealpath(convInfo.folderRoot) : '';
  const resolvedExplicit = explicitRepoDir ? safeRealpath(explicitRepoDir) : '';
  if (resolvedExplicit && convRoot && resolvedExplicit !== convRoot) {
    return {
      ok: false,
      status: 403,
      error: 'Refusing request: workspace folder does not match the active conversation project.',
    };
  }

  const rawBound = String(boundRepoRoot || '').trim();
  const resolvedBound = rawBound
    ? projectRootOfFolder(rawBound, { appDataDirs: runtimeAppDataDirs }) ||
      safeRealpath(resolveMainGitRoot(rawBound) || rawBound)
    : '';
  const canonicalBound = resolvedBound ? safeRealpath(resolvedBound) : '';
  if (canonicalBound) {
    if (resolvedExplicit && resolvedExplicit !== canonicalBound) {
      return {
        ok: false,
        status: 403,
        error: 'Refusing request: cannot view or modify saved data for another project.',
      };
    }
    if (convRoot && convRoot !== canonicalBound) {
      return {
        ok: false,
        status: 403,
        error: 'Refusing request: conversation belongs to another project.',
      };
    }
  }

  const pageRepoRoot = resolvedExplicit || convRoot || canonicalBound;
  if (!pageRepoRoot) {
    return {
      ok: false,
      status: 403,
      projectUnknown: true,
      error: 'The board does not know which project this page is open on.',
    };
  }

  const realRoot = safeRealpath(resolveMainGitRoot(pageRepoRoot) || pageRepoRoot);
  const gitSlug = readLocalRepoMetadataSync(realRoot).repoSlug || '';
  const listOpts = runtimeAppDataDirs
    ? { appDataDirs: runtimeAppDataDirs, skipEnvRepo: true, cwd: null }
    : { skipEnvRepo: true };
  const swarms = Array.isArray(auditOpts?.swarms)
    ? auditOpts.swarms
    : listSwarms('', realRoot, listOpts);
  const requestedSwarmId = typeof input.swarmId === 'string' ? input.swarmId.trim() : '';
  if (requestedSwarmId) {
    const sw = swarms.find((s) => s && s.id === requestedSwarmId);
    if (sw && !swarmMatchesRepo(sw, realRoot, gitSlug)) {
      return {
        ok: false,
        status: 403,
        error: 'Refusing request: selected swarm belongs to another project.',
      };
    }
  }

  return { ok: true, realRoot, gitSlug, listOpts };
}

function formatBoardLiveSwarmMessage(liveCheck) {
  if (!liveCheck || liveCheck.ok) return '';
  if (liveCheck.kind === 'live_swarm' || liveCheck.kind === 'active_gate') {
    return 'A live swarm is running on this project; try again after the swarm has ended.';
  }
  return liveCheck.error || 'A live swarm is running on this project; try again after the swarm has ended.';
}

export async function boardAuditProjectData(params = {}, opts = {}) {
  const scope = resolveScopedBoardProject(params, opts);
  if (!scope.ok) {
    return {
      status: scope.status || 403,
      body: {
        ok: false,
        hasFindings: false,
        ...(scope.demo ? { demo: true } : {}),
        ...(scope.projectUnknown ? { projectUnknown: true } : {}),
        historyRows: [],
        nameDiffersWithEvidence: [],
        dismissedBanners: [],
        scorecardMarks: [],
        errors: [{ file: '', message: scope.error }],
        error: scope.error,
      },
    };
  }

  const { realRoot, gitSlug, listOpts } = scope;
  return await withProjectStoreLock(realRoot, () => {
    const existingStore = ledgerStores.get(realRoot);
    if (existingStore && existingStore._canWrite && (existingStore._dirty || existingStore._volatileDirty)) {
      existingStore._flush(Date.now());
    }
    const swarms = Array.isArray(opts?.auditOpts?.swarms)
      ? opts.auditOpts.swarms
      : listSwarms('', realRoot, listOpts);
    const report = auditProjectData(realRoot, { swarms });
    const liveCheck = checkProjectRuntimeLiveness(realRoot, gitSlug, { swarms });
    const liveSwarmActive = !liveCheck.ok;
    const liveSwarmError = liveSwarmActive ? formatBoardLiveSwarmMessage(liveCheck) : '';
    return {
      status: report.ok ? 200 : 422,
      body: {
        ...report,
        liveSwarmActive,
        liveSwarmError,
        ...(report.ok ? {} : { error: report.errors?.[0]?.message || 'Could not audit project data.' }),
      },
    };
  });
}

export async function boardRemoveProjectData(params = {}, opts = {}) {
  const scope = resolveScopedBoardProject(params, opts);
  if (!scope.ok) {
    return {
      status: scope.status || 403,
      body: {
        ok: false,
        removed: false,
        ...(scope.demo ? { demo: true } : {}),
        ...(scope.projectUnknown ? { projectUnknown: true } : {}),
        copies: [],
        removedItems: { historyRows: [], dismissedBanners: [], scorecardMarks: [], workLanes: [] },
        errors: [{ file: '', message: scope.error }],
        error: scope.error,
      },
    };
  }

  const { realRoot, gitSlug, listOpts } = scope;
  const auditOpts = opts?.auditOpts || {};
  const removeMarks = Array.isArray(params?.removeMarks)
    ? params.removeMarks.map((v) => String(v || ''))
    : [];
  const removeLanes = Array.isArray(params?.removeLanes)
    ? params.removeLanes.map((v) => String(v || ''))
    : [];

  return await withProjectStoreLock(realRoot, () => {
    const existingStore = ledgerStores.get(realRoot);
    if (existingStore && existingStore._canWrite && (existingStore._dirty || existingStore._volatileDirty)) {
      existingStore._flush(Date.now());
    }

    const swarms = Array.isArray(auditOpts?.swarms)
      ? auditOpts.swarms
      : listSwarms('', realRoot, listOpts);
    const liveCheck = checkProjectRuntimeLiveness(realRoot, gitSlug, { swarms });
    if (!liveCheck.ok) {
      const msg = formatBoardLiveSwarmMessage(liveCheck);
      return {
        status: 409,
        body: {
          ok: false,
          removed: false,
          liveSwarmActive: true,
          copies: [],
          removedItems: { historyRows: [], dismissedBanners: [], scorecardMarks: [], workLanes: [] },
          errors: [{ file: realRoot, message: msg }],
          error: msg,
        },
      };
    }

    const res = removeProjectData(realRoot, {
      reportFingerprint: params?.reportFingerprint,
      removeMarks,
      removeLanes,
      swarms,
      processProbe: auditOpts.processProbe || null,
      ioHooks: auditOpts.ioHooks || null,
      now: auditOpts.now || (() => new Date()),
    });

    if (res.removed) {
      const store = ledgerStores.get(realRoot);
      if (store && typeof store.reloadFromDiskAfterRemoval === 'function') {
        store.reloadFromDiskAfterRemoval();
      }
      syncOperatorStateCacheAfterRemoval(realRoot);
      projectDataAuditCache.delete(realRoot);
      invalidateStateSnapshotCache();
    }

    if (!res.ok) {
      const errMsg = res.errors?.[0]?.message || 'Removal refused.';
      const isConflict =
        /changed|fingerprint|live swarm|local board|verify-gate|between check and write/i.test(errMsg);
      const isBadInput = /pass --report-fingerprint|--remove-mark|--remove-lane|not in the audit list|check-by-hand/i.test(
        errMsg
      );
      return {
        status: isConflict ? 409 : isBadInput ? 400 : 422,
        body: {
          ...res,
          error: errMsg,
        },
      };
    }

    const copyCount = Array.isArray(res.copies) ? res.copies.length : 0;
    const message = res.removed
      ? `Removed audited project data (${copyCount} backup ${copyCount === 1 ? 'copy' : 'copies'} kept).`
      : 'Nothing to remove; no files changed.';
    return {
      status: 200,
      body: {
        ...res,
        message,
      },
    };
  });
}

export function createBoardApiHandlers({
  appConfig = {},
  sendToConversation = null,
  boundRepoRoot = '',
  stateOpts = {},
  auditOpts = {},
} = {}) {
  const hasStateOpts = Boolean(stateOpts && Object.keys(stateOpts).length > 0);
  const scopeOpts = { appConfig, boundRepoRoot, stateOpts, auditOpts };
  return {
    getState(query = {}) {
      const demo = query?.demo === '1' || query?.demo === 'true' || query?.demo === true;
      const demoStep = demo ? parseDemoStep(query?.demoStep, { allowString: true }) : null;
      const requestedSwarmId = typeof query?.swarmId === 'string' ? query.swarmId : '';
      const currentConvId =
        typeof query?.conversationId === 'string'
          ? query.conversationId
          : appConfig.conversationId || '';
      const { dir: explicitRepoDir, multiProject: explicitMultiProject } = workspaceOfRequest(query);
      const args = {
        requestedSwarmId,
        currentConvId,
        explicitRepoDir,
        explicitMultiProject,
        demo,
        demoStep,
      };
      return hasStateOpts ? buildFullState(args, null, stateOpts) : buildFullState(args);
    },
    getScorecard(query = {}) {
      const demo = query?.demo === '1' || query?.demo === 'true' || query?.demo === true;
      const windowMode = query?.window === 'last20' ? 'last20' : 'all';
      if (demo) {
        return {
          demo: true,
          repo: DEMO_REPO_INFO,
          ...computeScorecard(DEMO_LEDGER_RECORDS, {
            repoSlug: DEMO_REPO_INFO.repoSlug,
            promotedKeys: Object.keys(demoOperatorState.promotedPitfalls || {}),
            operatorActions: demoOperatorState.scorecardActions || {},
            window: windowMode,
            humanEscapes: DEMO_HUMAN_ESCAPES,
            ciFailures: DEMO_CI_FAILURES,
            ...DEMO_SCORECARD_EXTRAS,
          }),
        };
      }
      const requestedSwarmId = typeof query?.swarmId === 'string' ? query.swarmId : '';
      const currentConvId =
        typeof query?.conversationId === 'string'
          ? query.conversationId
          : appConfig.conversationId || '';
      const { dir: explicitRepoDir, multiProject: explicitMultiProject } = workspaceOfRequest(query);
      const args = {
        requestedSwarmId,
        currentConvId,
        explicitRepoDir,
        explicitMultiProject,
        demo: false,
      };
      const snap = hasStateOpts ? buildFullState(args, null, stateOpts) : buildFullState(args);
      return buildScorecardAnswer({
        snap,
        window: windowMode,
        repoSlug: typeof query?.repoSlug === 'string' ? query.repoSlug : '',
        refreshAudit: true,
      });
    },
    closeNotice(body = {}) {
      return closeDataNotice(body?.id);
    },
    postAction(body = {}) {
      return executeOperatorAction(body, {
        ...stateOpts,
        fallbackConvId: appConfig.conversationId || '',
        sendToConversation,
      });
    },
    getAuditProjectData(query = {}) {
      return boardAuditProjectData(query, scopeOpts);
    },
    postAuditProjectDataRemove(body = {}) {
      return boardRemoveProjectData(body, scopeOpts);
    },
  };
}

export function createBoardRequestHandler({
  token = '',
  appConfig = {},
  sendToConversation = null,
  boundRepoRoot = '',
  stateOpts = {},
  auditOpts = {},
} = {}) {
  const handlers = createBoardApiHandlers({
    appConfig,
    sendToConversation,
    boundRepoRoot,
    stateOpts,
    auditOpts,
  });

  const apiRoutes = new Map([
    ['/api/state', { GET: (data) => handlers.getState(data) }],
    ['/api/scorecard', { GET: (data) => handlers.getScorecard(data) }],
    ['/api/notice/close', { POST: (data) => handlers.closeNotice(data) }],
    ['/api/action', { POST: (data) => handlers.postAction(data) }],
    ['/api/audit-project-data', { GET: (data) => handlers.getAuditProjectData(data) }],
    ['/api/audit-project-data/remove', { POST: (data) => handlers.postAuditProjectDataRemove(data) }],
  ]);

  const sendJson = (res, status, payload) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload));
  };

  return (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const method = String(req.method || 'GET').toUpperCase();

    if (method !== 'GET' && token) {
      const provided = req.headers['x-sidecar-token'] || url.searchParams.get('token');
      if (provided !== token) {
        sendJson(res, 401, { error: 'unauthorized' });
        return;
      }
    }

    if (method === 'GET' && (url.pathname === '/' || url.pathname === '/dashboard')) {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(buildBoardHtml());
      return;
    }
    if (method === 'GET' && url.pathname === '/styles.css') {
      res.writeHead(200, { 'Content-Type': 'text/css' });
      res.end(readFileSync(join(__dirname, 'styles.css'), 'utf-8'));
      return;
    }
    if (method === 'GET' && url.pathname === '/app.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      res.end(readFileSync(join(__dirname, 'app.js'), 'utf-8'));
      return;
    }
    if (method === 'GET' && url.pathname === '/demo_fixtures.mjs') {
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      res.end(readFileSync(join(__dirname, 'demo_fixtures.mjs'), 'utf-8'));
      return;
    }

    const routeMethods = apiRoutes.get(url.pathname);
    if (!routeMethods) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const handler = routeMethods[method];
    if (!handler) {
      sendJson(res, 405, { error: 'Method Not Allowed' });
      return;
    }

    let rawBody = '';
    req.on('data', (chunk) => {
      rawBody += chunk;
    });
    req.on('end', async () => {
      try {
        const data = {};
        if (method === 'GET' || url.searchParams.size > 0) {
          for (const [k, v] of url.searchParams.entries()) {
            if (k.toLowerCase() !== 'token') data[k] = v;
          }
        }
        if (rawBody) {
          let parsed;
          try {
            parsed = JSON.parse(rawBody);
          } catch {
            sendJson(res, 400, { ok: false, error: 'Invalid JSON request body.' });
            return;
          }
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            sendJson(res, 400, { ok: false, error: 'Expected JSON object request body.' });
            return;
          }
          Object.assign(data, parsed);
        }
        const out = await handler(data);
        if (out && typeof out === 'object' && typeof out.status === 'number' && out.body !== undefined) {
          sendJson(res, out.status, out.body);
          return;
        }
        sendJson(res, 200, out);
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err?.message || String(err) });
      }
    });
  };
}

async function startSidecarServer() {
  const { SidecarApp, Response } = await import('sidecar_sdk');
  const app = new SidecarApp();
  // Read the plugin version once, as the board starts.
  getPluginVersion();

  const projectIdCache = new Map();
  function resolveProjectId(convId) {
    if (!convId || !ID_RE.test(convId)) return '';
    if (projectIdCache.has(convId)) return projectIdCache.get(convId);
    try {
      const data = app.getConversationMetadata(convId);
      const metaEvent =
        data?.response?.conversationMetadata || data?.response?.conversation_metadata;
      const pid = metaEvent?.metadata?.projectId || metaEvent?.metadata?.project_id || '';
      if (pid) projectIdCache.set(convId, pid);
      return pid;
    } catch {
      return '';
    }
  }

  function sendToConversation(convId, message) {
    if (!convId || !ID_RE.test(convId)) throw new Error('Invalid target conversationId');
    const projectId = resolveProjectId(convId);
    return app.sendMessage(convId, message, projectId ? { projectId } : {});
  }

  const handlers = createBoardApiHandlers({
    appConfig: app.config,
    sendToConversation,
    boundRepoRoot: process.env.COORDINATOR_TARGET_REPO || '',
  });
  const toSidecarResult = (out) =>
    out && typeof out === 'object' && typeof out.status === 'number' && out.body !== undefined
      ? new Response(JSON.stringify(out.body), {
          contentType: 'application/json',
          status: out.status,
        })
      : out;

  const serveHtml = () => buildBoardHtml();
  app.page('/', serveHtml);
  app.page('/dashboard', serveHtml);

  app.api(
    '/styles.css',
    () =>
      new Response(readFileSync(join(__dirname, 'styles.css'), 'utf-8'), {
        contentType: 'text/css',
      }),
    'GET'
  );
  app.api(
    '/app.js',
    () =>
      new Response(readFileSync(join(__dirname, 'app.js'), 'utf-8'), {
        contentType: 'application/javascript',
      }),
    'GET'
  );
  app.api(
    '/demo_fixtures.mjs',
    () =>
      new Response(readFileSync(join(__dirname, 'demo_fixtures.mjs'), 'utf-8'), {
        contentType: 'application/javascript',
      }),
    'GET'
  );

  app.api('/api/state', (query) => handlers.getState(query), 'GET');
  app.api('/api/scorecard', (query) => handlers.getScorecard(query), 'GET');
  // Closing a notice. It is remembered in this process only and writes no file.
  app.api('/api/notice/close', (body) => handlers.closeNotice(body), 'POST');
  app.api('/api/action', (body) => handlers.postAction(body), 'POST');
  app.api(
    '/api/audit-project-data',
    async (query) => toSidecarResult(await handlers.getAuditProjectData(query)),
    'GET'
  );
  app.api(
    '/api/audit-project-data/remove',
    async (body) => toSidecarResult(await handlers.postAuditProjectDataRemove(body)),
    'POST'
  );

  // What the host knows about each conversation, asked in the background.
  setConversationLookup(createConversationLookup({ fetchMetadata: fetchConversationMetadataFromHost }));
  // No project is refreshed at start: the board learns its projects from the requests it
  // gets, never from the folder it runs in.
  void refreshQuota(true);
  await app.run();
}

function appendLocalBoardDirective(repoRoot, { issue = null, text = '', kind = 'directive' } = {}) {
  if (!repoRoot || !text) return Promise.resolve(false);
  const formatted = relabelWorkstreamRefs(
    issue && !text.includes(`[#${issue}]`)
      ? `[#${issue}] @coordinator ${text}`
      : text.includes('@coordinator')
      ? text
      : `@coordinator ${text}`
  );

  if (existsSync(BUNDLED_COORD_CLI)) {
    const args = [
      BUNDLED_COORD_CLI,
      '--repo-dir',
      repoRoot,
      'board',
      '--post',
      '--author',
      'operator-ui',
      '--kind',
      kind,
      '--message',
      formatted,
      '--json',
    ];
    if (issue) args.push('--issue', String(issue));
    return new Promise((resolvePromise) => {
      execFile('python3', args, { cwd: repoRoot, timeout: 8000 }, (err) => {
        if (!err) {
          resolvePromise(true);
          return;
        }
        resolvePromise(appendLocalBoardFallbackSync(repoRoot, { issue, text: formatted, kind }));
      });
    });
  }
  return Promise.resolve(appendLocalBoardFallbackSync(repoRoot, { issue, text: formatted, kind }));
}

function appendLocalBoardFallbackSync(repoRoot, { issue = null, text = '', kind = 'directive' }) {
  try {
    if (!runtimeStateDir(repoRoot)) return false;
    const runtimeDir = join(repoRoot, '.agents', 'coordinator', 'runtime');
    mkdirSync(runtimeDir, { recursive: true });
    const boardPath = join(runtimeDir, 'board.jsonl');
    let maxSeq = 0;
    if (existsSync(boardPath)) {
      for (const ln of readFileSync(boardPath, 'utf-8').split('\n')) {
        if (!ln.trim()) continue;
        try {
          const obj = JSON.parse(ln);
          if (typeof obj?.seq === 'number' && obj.seq > maxSeq) maxSeq = obj.seq;
        } catch {
          // skip
        }
      }
    }
    const nowIso = new Date().toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
    const entry = {
      seq: maxSeq + 1,
      time: nowIso,
      agent: 'operator-ui',
      kind,
      channel: 'main',
      issue: issue || null,
      mentions: ['coordinator'],
      text,
    };
    appendFileSync(boardPath, `${JSON.stringify(entry)}\n`, 'utf-8');
    return true;
  } catch {
    return false;
  }
}

export async function executeOperatorAction(
  body,
  opts = {}
) {
  invalidateStateSnapshotCache();
  try {
    // Workstream cards post their internal number; messages that leave the sidecar name
    // the lane by its slug instead.
    const send = opts.sendToConversation;
    const wrappedOpts =
      typeof send === 'function'
        ? {
            ...opts,
            sendToConversation: (...args) =>
              send(...args.map((a) => (typeof a === 'string' ? relabelWorkstreamRefs(a) : a))),
          }
        : opts;
    const result = await executeOperatorActionInner(body, wrappedOpts);
    if (result && typeof result.message === 'string') {
      result.message = relabelWorkstreamRefs(result.message);
    }
    return result;
  } catch (err) {
    if (err instanceof OperatorDeliveryError) return { ok: false, error: err.message };
    throw err;
  } finally {
    invalidateStateSnapshotCache();
  }
}

// Words for a median time carried by an operator action: the figure, then its p90 and
// sample size when the action sent them.
function describeMedianMinutes(body, fallback) {
  const median = Number(body?.medianMinutes || 0);
  const p90 = Number(body?.p90Minutes || 0);
  const n = Number(body?.sampleCount || 0);
  if (!(median > 0)) return { figure: fallback, spread: '' };
  return { figure: `${median}m`, spread: p90 > 0 && n > 0 ? ` (p90 ${p90}m, n=${n})` : '' };
}

const SCORECARD_TRACKED_ACTIONS = new Set([
  'apply_brief_card',
  'analyze_item',
  'compact_pitfalls',
  'promote_pitfall',
  'graduate_pitfall',
  'propose_scoped_gate',
  'distill_latency_churn',
  'distill_escape',
  'distill_ci_failure',
  'file_ci_issue',
]);

function resolveScorecardActionItemKey(action, body) {
  if (action === 'apply_brief_card') return String(body?.cardId || body?.key || '').trim();
  if (action === 'compact_pitfalls') return String(body?.key || 'review-pitfalls.md').trim();
  if (action === 'distill_escape') {
    const pr = Number(body?.pr || body?.prNumber || 0);
    return String(body?.key || (pr > 0 ? `escape:${pr}` : '')).trim();
  }
  if (action === 'distill_ci_failure' || action === 'file_ci_issue') {
    return String(body?.key || body?.id || body?.pr || '').trim();
  }
  return String(body?.key || '').trim();
}

function buildInitialActionBaseline(action, body) {
  const area = normalizeAreaScope(body?.area || '');
  const prefix = String(body?.prefix || '').trim();
  if (action === 'propose_scoped_gate') {
    return {
      metric: 'verify_gate_median_minutes',
      label: 'Local verify-gate median',
      unit: 'm',
      direction: 'lower',
      ...(area ? { area } : {}),
      ...(prefix ? { prefix } : {}),
    };
  }
  if (action === 'distill_latency_churn') {
    return {
      metric: 'adv_rounds_median',
      label: 'Gate 4 adversarial rounds',
      unit: ' rounds',
      direction: 'lower',
      ...(area ? { area } : {}),
    };
  }
  if (action === 'distill_escape') {
    return {
      metric: 'area_escape_rate_pct',
      label: 'Human escape rate',
      unit: '%',
      direction: 'lower',
      ...(area ? { area } : {}),
    };
  }
  if (action === 'distill_ci_failure' || action === 'file_ci_issue') {
    return {
      metric: 'area_ci_failure_rate_pct',
      label: 'CI failure rate',
      unit: '%',
      direction: 'lower',
      ...(area ? { area } : {}),
    };
  }
  if (action === 'promote_pitfall' || action === 'graduate_pitfall') {
    return {
      metric: 'area_bounce_rate_pct',
      label: 'Gate 4 bounce rate',
      unit: '%',
      direction: 'lower',
      ...(area ? { area } : {}),
    };
  }
  return null;
}

function recordScorecardActionRequest(
  stateObj,
  {
    repoRoot = '',
    isDemo = false,
    action = '',
    itemKey = '',
    area = '',
    baseline = null,
    nowMs = Date.now(),
    dedupWindowMs = OPERATOR_ACTION_DEDUP_MS,
  } = {}
) {
  const cleanKey = String(itemKey || action).trim();
  const slotId = `${action}::${cleanKey}`;
  if (!stateObj.scorecardActions || typeof stateObj.scorecardActions !== 'object') {
    stateObj.scorecardActions = {};
  }
  const existing = stateObj.scorecardActions[slotId];
  if (existing && typeof existing === 'object' && existing.state === 'done') {
    return {
      ok: false,
      alreadyDone: true,
      id: slotId,
      state: 'done',
      error: `Already done${existing.link ? ` (${existing.link})` : ''}. Its record is kept; send a directive if more work is needed.`,
    };
  }
  const winMs = Number.isFinite(Number(dedupWindowMs)) && Number(dedupWindowMs) >= 0
    ? Number(dedupWindowMs)
    : OPERATOR_ACTION_DEDUP_MS;
  if (
    existing &&
    typeof existing === 'object' &&
    Number(existing.requestedAtMs || 0) > 0 &&
    nowMs - Number(existing.requestedAtMs) < winMs
  ) {
    const retrySec = Math.max(1, Math.ceil((winMs - (nowMs - Number(existing.requestedAtMs))) / 1000));
    return {
      ok: false,
      duplicate: true,
      id: slotId,
      state: String(existing.state || 'requested'),
      retryAfterSeconds: retrySec,
      error: `Already ${existing.state || 'requested'} moments ago; wait ${retrySec}s before sending a duplicate request.`,
    };
  }
  const nowIso = new Date(nowMs).toISOString();
  const normArea = normalizeAreaScope(area);
  const record = {
    id: slotId,
    action,
    key: cleanKey,
    area: normArea || String(area || ''),
    state: 'requested',
    requestedAt: nowIso,
    requestedAtMs: nowMs,
    updatedAt: nowIso,
    updatedAtMs: nowMs,
    acknowledgedAt: '',
    completedAt: '',
    declinedAt: '',
    link: '',
    reason: '',
    ...(baseline ? { baseline } : {}),
  };
  stateObj.scorecardActions[slotId] = record;
  if (!isDemo && repoRoot) {
    saveOperatorState(repoRoot, stateObj);
  }
  return { ok: true, id: slotId, record, previous: existing || null };
}

class OperatorDeliveryError extends Error {}

async function executeOperatorActionInner(
  body,
  {
    snap: explicitSnap = null,
    fallbackConvId = '',
    sendToConversation = null,
    nowMs: rawNowMs = null,
    dedupWindowMs = OPERATOR_ACTION_DEDUP_MS,
    appDataDirs = null,
    noRefresh = false,
    convLookup = undefined,
  } = {}
) {
  const action = String(body?.action || '');
  const swarmId = String(body?.swarmId || '');
  const currentConvId = String(body?.conversationId || fallbackConvId || '');
  const issue = body?.issue ? Number(body.issue) : null;
  const isDemo = Boolean(body?.demo);
  const evalNowMs =
    typeof rawNowMs === 'number' && Number.isFinite(rawNowMs) && rawNowMs > 0
      ? rawNowMs
      : Date.now();

  if (isDemo) {
    if (SCORECARD_TRACKED_ACTIONS.has(action)) {
      const itemKey = resolveScorecardActionItemKey(action, body);
      if (action === 'apply_brief_card' && (!itemKey || !String(body?.text || '').trim())) {
        return { ok: false, demo: true, error: 'Missing Scorecard card or action text' };
      }
      if (action === 'analyze_item' && !itemKey) {
        return { ok: false, demo: true, error: 'Missing Scorecard item key' };
      }
      const req = recordScorecardActionRequest(demoOperatorState, {
        isDemo: true,
        action,
        itemKey: itemKey || action,
        area: String(body?.area || ''),
        baseline: buildInitialActionBaseline(action, body),
        nowMs: evalNowMs,
        dedupWindowMs,
      });
      if (!req.ok) return { ...req, demo: true };
      const demoMsg =
        action === 'analyze_item'
          ? '[Demo Mode] Simulated asking the Coordinator to analyze this item and report back.'
          : action === 'compact_pitfalls'
          ? '[Demo Mode] Simulated asking the Coordinator to compact review-pitfalls.md.'
          : action === 'apply_brief_card'
          ? '[Demo Mode] Simulated sending this recommendation to the Coordinator.'
          : action === 'propose_scoped_gate'
          ? `[Demo Mode] Simulated proposing path-scoped fast delta gate for "${body?.prefix || 'subsystem'}" in coordinator.json.`
          : action === 'distill_latency_churn'
          ? `[Demo Mode] Simulated distilling recurring Gate 4 churn in ${body?.area || 'domain'} into a Round-1 pre-flight check.`
          : action === 'graduate_pitfall'
          ? '[Demo Mode] Simulated graduating repeat catch into a deterministic verify-gate / lint check.'
          : action === 'promote_pitfall'
          ? '[Demo Mode] Simulated asking the Coordinator to add a scoped rule via coord_cli.py pitfalls --add.'
          : `[Demo Mode] Simulated requesting "${action}" from the Coordinator.`;
      return {
        ok: true,
        demo: true,
        id: req.id,
        state: 'requested',
        message: demoMsg,
      };
    }
    if (action === 'pause_ticket' && issue) {
      demoOperatorState.pausedIssues[String(issue)] = true;
      return { ok: true, demo: true, message: `[Demo Mode] Paused #${issue}.` };
    }
    if (action === 'resume_ticket' && issue) {
      delete demoOperatorState.pausedIssues[String(issue)];
      return { ok: true, demo: true, message: `[Demo Mode] Resumed #${issue}.` };
    }
    if (action === 'dismiss_escalation') {
      const key = String(body?.key || '');
      if (key) demoOperatorState.dismissedEscalations[key] = true;
      return { ok: true, demo: true, message: '[Demo Mode] Escalation banner dismissed.' };
    }
    if (action === 'set_cross_family') {
      const enabled = Boolean(body?.enabled);
      return {
        ok: true,
        demo: true,
        enabled,
        message: enabled
          ? '[Demo Mode] Cross-model review enforcement enabled.'
          : '[Demo Mode] Cross-model review enforcement overridden (single-family allowed).',
      };
    }
    return {
      ok: true,
      demo: true,
      message: `[Demo Mode] Simulated "${action}"${issue ? ` on #${issue}` : ''}. Switch off Demo Mode to control live swarms.`,
    };
  }

  const { dir: explicitRepoDir, multiProject: explicitMultiProject } = workspaceOfRequest(body);
  const stateOpts = {};
  if (Array.isArray(appDataDirs)) stateOpts.appDataDirs = appDataDirs;
  if (noRefresh) stateOpts.noRefresh = true;
  if (convLookup !== undefined) stateOpts.convLookup = convLookup;
  const stateArgs = { requestedSwarmId: swarmId, currentConvId, explicitRepoDir, explicitMultiProject };
  const snap =
    explicitSnap ||
    (Object.keys(stateOpts).length > 0
      ? buildFullState(stateArgs, null, stateOpts)
      : buildFullState(stateArgs));
  // The action lands in the project of the answer it was sent from: the swarm's own
  // project, or the conversation's when there is no swarm. A state handed in without one
  // (a fixture) may name the folder the page sent. With no project nothing is changed:
  // the plugin's folder and the folder the board runs in are never a fallback.
  const repoRoot =
    snap.activeRepoRoot || snap.repo?.repoRoot || (explicitSnap ? explicitRepoDir : '') || '';
  if (!repoRoot) {
    const refusal =
      'The board does not know which project this action is for, so it changed nothing and sent nothing. Open the board from a chat in the project, or pick its swarm, and try again.';
    return { ok: false, projectUnknown: true, error: refusal, message: refusal };
  }
  const repoInfo = snap.repo || readLocalRepoMetadataSync(repoRoot);
  return await withProjectStoreLock(repoRoot, async () => {
  // This project's saved operator state, read fresh so another board's changes are kept.
  const operatorState = loadOperatorState(repoRoot);

  if (action === 'set_cross_family') {
    const enabled = Boolean(body?.enabled);
    // The board never sets a project up. That is `coord_cli.py init`'s job.
    if (!runtimeStateDir(repoRoot)) {
      return {
        ok: false,
        error:
          'This project is not set up for the Coordinator yet, so nothing was changed. Run `coord_cli.py init` in it first.',
      };
    }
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
      writeFileSync(
        gitignorePath,
        `${baseTxt ? `${baseTxt}\n` : ''}${missing.join('\n')}\n`,
        'utf-8'
      );
    }

    const localCfgPath =
      (process.env.COORDINATOR_LOCAL_CONFIG_PATH || '').trim() ||
      join(coordDir, 'coordinator.local.json');
    let localObj = {};
    if (existsSync(localCfgPath)) {
      try {
        localObj = JSON.parse(readFileSync(localCfgPath, 'utf-8')) || {};
      } catch {
        localObj = {};
      }
    }
    localObj.cross_family_review = enabled;
    writeFileSync(localCfgPath, `${JSON.stringify(localObj, null, 2)}\n`, 'utf-8');
    fileCache.delete(localCfgPath);
    const rc = getRepoCache(repoRoot);
    rc.info.data = readLocalRepoMetadataSync(repoRoot);
    rc.info.updatedAt = Date.now();

    const policyNote = enabled
      ? 'Cross-Model Review set to ON (cross_family_review: true in coordinator.local.json) — use opposite vendor families for Gate 2 and Gate 4 reviews when quota >= floor.'
      : 'Cross-Model Review overridden to OFF (cross_family_review: false in coordinator.local.json) — operator quota/deadline override active; same-family frontier reviews allowed.';
    // The note goes on the project's own board file only when that board is what is shown.
    // Writing it for a project with no swarm would start a local board there.
    if (snap.swarm?.mode === 'local-board') {
      appendLocalBoardFallbackSync(repoRoot, { text: `@coordinator [POLICY] ${policyNote}`, kind: 'directive' });
    }

    const targetConv =
      snap.swarm?.mode === 'swarm' && ID_RE.test(snap.swarm.id)
        ? snap.swarm.id
        : snap.swarm?.mode === 'local-board' && ID_RE.test(currentConvId)
        ? currentConvId
        : '';
    if (targetConv && typeof sendToConversation === 'function') {
      try {
        await sendToConversation(targetConv, `[Operator Policy Update] ${policyNote}`);
      } catch {
        // board + coordinator.local.json already updated
      }
    }
    return {
      ok: true,
      enabled,
      message: enabled
        ? 'Cross-Model Review ON (saved to .agents/coordinator/coordinator.local.json).'
        : 'Cross-Model Review OFF — quota/deadline override active (saved to coordinator.local.json).',
    };
  }

  if (action === 'refresh') {
    getRepoCache(repoRoot).viewOnly = false;
    // Decided now for the whole refresh, the chained backlog step included: a page view
    // that comes in meanwhile does not switch its saving off.
    const actionViewOnly = !runtimeStateDir(repoRoot);
    await refreshRepoInfo(repoRoot, true);
    await Promise.all([
      refreshQuota(true),
      refreshPrs(repoRoot, true).then(() =>
        refreshBacklog(repoRoot, true, { reuseFreshPrCache: true, viewOnly: actionViewOnly })
      ),
      refreshMergedPrs(repoRoot, true),
      refreshWorktrees(repoRoot, true),
      refreshIssues(repoRoot, true),
    ]);
    return {
      ok: true,
      message: `Refreshed PRs, backlog, issues, quota pools, and worktrees for ${repoInfo.repoSlug}.`,
    };
  }

  if (action === 'dismiss_escalation') {
    const key = String(body?.key || '');
    if (key) {
      operatorState.dismissedEscalations[key] = true;
      saveOperatorState(repoRoot, operatorState);
    }
    return { ok: true, message: 'Escalation banner dismissed.' };
  }

  if (action === 'sync_board') {
    if (!existsSync(BUNDLED_COORD_CLI)) return { ok: false, error: 'coord_cli.py not found' };
    return await new Promise((resolvePromise) => {
      execFile(
        'python3',
        [BUNDLED_COORD_CLI, '--repo-dir', repoRoot, 'sync-board', '--apply'],
        { cwd: repoRoot, timeout: 25000 },
        (err, stdout, stderr) => {
          if (err) {
            resolvePromise({ ok: false, error: stderr?.trim() || err.message });
          } else {
            resolvePromise({
              ok: true,
              message: oneLine(stdout.trim() || 'Projects V2 board synced.', 160),
            });
          }
        }
      );
    });
  }

  const isLocalBoard = snap.swarm?.mode === 'local-board';
  const swarmConvId =
    snap.swarm && !isLocalBoard && ID_RE.test(String(snap.swarm.id || ''))
      ? String(snap.swarm.id)
      : '';
  const hasSwarm = Boolean(isLocalBoard || swarmConvId);
  const targetConvId =
    swarmConvId || (isLocalBoard && ID_RE.test(currentConvId) ? currentConvId : '');

  const hasOwnPause = (k) =>
    Boolean(
      k &&
        operatorState.pausedIssues &&
        typeof operatorState.pausedIssues === 'object' &&
        Object.hasOwn(operatorState.pausedIssues, k) &&
        operatorState.pausedIssues[k]
    );
  const rawPauseKey =
    body?.pauseKey !== undefined ? String(body.pauseKey) : issue ? String(issue) : '';
  const matchedPauseKey =
    issue && hasOwnPause(String(issue))
      ? String(issue)
      : rawPauseKey && hasOwnPause(rawPauseKey)
      ? rawPauseKey
      : '';

  const cardByIssue = new Map();
  const cardByPr = new Map();
  for (const t of Array.isArray(snap.tickets) ? snap.tickets : []) {
    const issNum = Number(t?.issue || 0);
    const prNum = Number(t?.pr?.number || 0);
    if (Number.isInteger(issNum) && issNum > 0) cardByIssue.set(issNum, t);
    if (Number.isInteger(prNum) && prNum > 0) cardByPr.set(prNum, t);
  }
  const ticketCardSet = new Set(cardByIssue.keys());
  const backlogSet = new Set();
  for (const it of Array.isArray(snap.upNext?.items) ? snap.upNext.items : []) {
    const n = Number(it?.issue || 0);
    if (n > 0) backlogSet.add(n);
  }
  for (const n of Array.isArray(snap.upNext?.disjointReadyIds) ? snap.upNext.disjointReadyIds : []) {
    if (Number(n) > 0) backlogSet.add(Number(n));
  }
  for (const n of Array.isArray(snap.upNext?.waveDispatchIds) ? snap.upNext.waveDispatchIds : []) {
    if (Number(n) > 0) backlogSet.add(Number(n));
  }
  for (const bc of Array.isArray(snap.upNext?.bundleCandidates) ? snap.upNext.bundleCandidates : []) {
    for (const n of Array.isArray(bc?.issues) ? bc.issues : []) {
      if (Number(n) > 0) backlogSet.add(Number(n));
    }
  }

  const refuseMissingTicket = (issNum) => {
    const msg = issNum
      ? `Ticket #${issNum} is not on this project's board. Nothing was changed and nothing was sent.`
      : "That ticket is not on this project's board. Nothing was changed and nothing was sent.";
    return { ok: false, missingTicket: true, error: msg, message: msg };
  };

  if (action === 'resume_ticket' && !hasSwarm) {
    if (!matchedPauseKey) {
      return refuseMissingTicket(issue);
    }
    delete operatorState.pausedIssues[matchedPauseKey];
    saveOperatorState(repoRoot, operatorState);
    const label = issue ? `#${issue}` : matchedPauseKey;
    return {
      ok: true,
      message: `Cleared pause for ${label} (no active swarm to notify).`,
    };
  }

  if (!hasSwarm) {
    const noSwarmMsg =
      'There is no active swarm for this project, so there is no Coordinator to notify. Nothing was changed and nothing was sent.';
    return { ok: false, noSwarm: true, error: noSwarmMsg, message: noSwarmMsg };
  }

  let pitfallPrecheck = null;
  if (action === 'promote_pitfall') {
    const area = String(body?.area || 'repo-wide');
    const origin = String(body?.origin || 'CODE_BUG');
    const ruleText = String(body?.ruleText || '').trim();
    const issues = Array.isArray(body?.issues) ? body.issues.map((n) => Number(n)).filter(Boolean) : [];
    pitfallPrecheck = promotePitfallRule({
      repoRoot,
      pitfallsPath: repoInfo.pitfallsPath || '',
      area,
      origin,
      ruleText,
      issues,
    });
    // An over-budget file refuses new rules immediately; the board never edits the file.
    if (!pitfallPrecheck.ok) return pitfallPrecheck;
  }

  if (action === 'nudge_worker') {
    const workerConvId = String(body?.workerConvId || '');
    const text = String(body?.text || '').trim();
    if (!ID_RE.test(workerConvId) || !text) {
      return { ok: false, error: 'Invalid worker or message' };
    }
    if (typeof sendToConversation === 'function') {
      sendToConversation(workerConvId, text);
    }
    return { ok: true, message: 'Sent message directly to worker conversation.' };
  }

  if (!isLocalBoard && !targetConvId) {
    return {
      ok: false,
      error: 'No active Coordinator swarm or conversation selected.',
    };
  }

  // The request most recently recorded by this call. When its message cannot be
  // delivered the record is taken back, so the operator can send it again at once.
  let lastRequest = null;
  const undoLastRequest = () => {
    if (!lastRequest) return;
    const { id, previous } = lastRequest;
    lastRequest = null;
    if (previous) operatorState.scorecardActions[id] = previous;
    else delete operatorState.scorecardActions[id];
    saveOperatorState(repoRoot, operatorState, { ownActions: [id] });
  };

  async function deliverCoordinatorMessage(
    msg,
    { directConvId = '', boardIssue = issue } = {}
  ) {
    let posted = false;
    if (isLocalBoard) {
      posted = Boolean(
        await appendLocalBoardDirective(repoRoot, { issue: boardIssue, text: msg, kind: 'directive' })
      );
    }
    const dest = directConvId && ID_RE.test(directConvId) ? directConvId : targetConvId;
    if (dest && typeof sendToConversation === 'function') {
      try {
        await sendToConversation(dest, msg);
      } catch (err) {
        if (!posted) {
          undoLastRequest();
          throw new OperatorDeliveryError(
            `The message could not be delivered (${err?.message || err}). Nothing was recorded; try again.`
          );
        }
      }
      return { wokeConversation: true };
    }
    if (isLocalBoard && !posted) {
      undoLastRequest();
      throw new OperatorDeliveryError(
        'The message could not be written to the local board. Nothing was recorded; try again.'
      );
    }
    return { wokeConversation: false };
  }

  const reportOutcomeHint = (slotId, defaultLink = '') =>
    `Acknowledge with \`python3 "${BUNDLED_COORD_CLI}" --repo-dir "${repoRoot}" operator-action --id "${slotId}" --state acknowledged\`, then report completion with \`--state done --link "${defaultLink || '<PR-or-file-link>'}"\` or decline with \`--state declined --reason "<why>"\`.`;

  if (action === 'promote_pitfall') {
    const area = String(body?.area || 'repo-wide');
    const origin = String(body?.origin || 'CODE_BUG');
    const ruleText = oneLine(String(body?.ruleText || '').trim(), 240);
    const issues = Array.isArray(body?.issues) ? body.issues.map((n) => Number(n)).filter(Boolean) : [];
    const effKey = String(body?.key || `${area}::${origin}`).trim();
    const req = recordScorecardActionRequest(operatorState, {
      repoRoot,
      action,
      itemKey: effKey,
      area,
      baseline: buildInitialActionBaseline(action, body),
      nowMs: evalNowMs,
      dedupWindowMs,
    });
    if (!req.ok) return req;
    lastRequest = req;
    const areaSlug = pitfallPrecheck?.areaSlug || pitfallSectionHeading(area).slug;
    const areaTag = pitfallPrecheck?.areaTag || `[area:${areaSlug}]`;
    const issueTxt = issues.length ? ` (seen on ${issues.map((n) => `#${n}`).join(', ')})` : '';
    await deliverCoordinatorMessage(
      `[Operator UI · Promote Pitfall Rule] Area "${area}" has recurring ${origin} catches${issueTxt}${
        ruleText ? ` (pattern: "${ruleText}")` : ''
      }. Distill one concise single-line invariant (do not copy raw review prose or write a catch-all) via \`python3 "${BUNDLED_COORD_CLI}" --repo-dir "${repoRoot}" pitfalls --area "${areaSlug}" --origin "${origin}" --add "<one-line checkable rule>"\`. ${reportOutcomeHint(
        req.id,
        '.agents/coordinator/review-pitfalls.md'
      )}`
    );
    return {
      ok: true,
      id: req.id,
      state: 'requested',
      path: pitfallPrecheck?.path || '',
      pitfallHealth: pitfallPrecheck?.pitfallHealth || null,
      message: `Requested Coordinator to distill a ${areaTag} [${origin}] bullet via coord_cli.py pitfalls --add.`,
    };
  }

  if (action === 'compact_pitfalls') {
    const req = recordScorecardActionRequest(operatorState, {
      repoRoot,
      action,
      itemKey: resolveScorecardActionItemKey(action, body),
      nowMs: evalNowMs,
      dedupWindowMs,
    });
    if (!req.ok) return req;
    lastRequest = req;
    const envPitfalls = (process.env.COORDINATOR_PITFALLS_PATH || '').trim();
    const filePath =
      repoInfo.pitfallsPath ||
      envPitfalls ||
      join(repoRoot, '.agents', 'coordinator', 'review-pitfalls.md');
    let health = null;
    try {
      health = auditPitfallsText(existsSync(filePath) ? readFileSync(filePath, 'utf-8') : '');
    } catch {
      health = null;
    }
    const sizeTxt = health
      ? `${health.bulletCount} bullets and ${Math.round(health.byteSize / 1024)} KiB (${health.untaggedBullets} without an [area:*] tag)`
      : 'more bullets than its budget allows';
    await deliverCoordinatorMessage(
      `[Operator UI · Compact & Graduate Pitfalls] review-pitfalls.md has ${sizeTxt}; the budget is ${PITFALL_MAX_BULLETS} bullets and ${Math.round(
        PITFALL_MAX_BYTES / 1024
      )} KiB. Compact it in one PR: (1) move every item a script can check into a test, lint rule, or verify-gate check, and delete the bullet; (2) delete one-off PR stories that a unit test already covers; (3) merge bullets that say the same thing; (4) give every remaining bullet or its heading an [area:<slug>] tag. Finish under ${PITFALL_MAX_BULLETS} bullets and ${Math.round(
        PITFALL_TARGET_BYTES / 1024
      )} KiB, and confirm with \`python3 "${BUNDLED_COORD_CLI}" --repo-dir "${repoRoot}" pitfalls --audit --json\`. ${reportOutcomeHint(
        req.id,
        '.agents/coordinator/review-pitfalls.md'
      )}`
    );
    return {
      ok: true,
      id: req.id,
      state: 'requested',
      pitfallHealth: health,
      message: 'Requested Coordinator to compact review-pitfalls.md and graduate checkable rules.',
    };
  }

  if (action === 'apply_brief_card') {
    const cardId = String(body?.cardId || '').trim();
    const title = oneLine(String(body?.title || ''), 200);
    const text = String(body?.text || '').trim();
    const evidence = oneLine(String(body?.evidence || ''), 600);
    if (!cardId || !text) return { ok: false, error: 'Missing Scorecard card or action text' };
    const req = recordScorecardActionRequest(operatorState, {
      repoRoot,
      action,
      itemKey: cardId,
      area: String(body?.area || ''),
      baseline: buildInitialActionBaseline(action, body),
      nowMs: evalNowMs,
      dedupWindowMs,
    });
    if (!req.ok) return req;
    lastRequest = req;
    await deliverCoordinatorMessage(
      `[Operator UI · Scorecard Action] ${title}${title.endsWith('.') ? '' : '.'}${
        evidence ? ` What was seen: ${evidence}` : ''
      } Do this: ${text} Report back with what changed. ${reportOutcomeHint(req.id)}`
    );
    return {
      ok: true,
      id: req.id,
      state: 'requested',
      message: 'Sent this Scorecard recommendation to the Coordinator.',
    };
  }

  if (action === 'analyze_item') {
    const key = String(body?.key || '').trim();
    const title = oneLine(String(body?.title || 'Scorecard item'), 200);
    const why = oneLine(String(body?.why || ''), 500);
    const bodyAreas = (Array.isArray(body?.areas) ? body.areas : [])
      .map((a) => oneLine(String(a || ''), 80))
      .filter(Boolean)
      .slice(0, 12);
    const sharedFiles = (Array.isArray(body?.sharedFiles) ? body.sharedFiles : [])
      .map((f) => oneLine(String(f || ''), 160))
      .filter(Boolean)
      .slice(0, 8);
    const formedBySharedFiles =
      body?.formedBySharedFiles !== undefined
        ? Boolean(body.formedBySharedFiles) && sharedFiles.length > 0
        : sharedFiles.length > 0;
    const areaProv = oneLine(
      String(
        body?.areaProvenance ||
          (body?.areaSource
            ? describeAreaProvenance({
                area: String(body?.area || ''),
                areaSource: String(body?.areaSource || ''),
                otherAreaLabels: Array.isArray(body?.otherAreaLabels) ? body.otherAreaLabels : [],
                areas: bodyAreas,
              })
            : '')
      ),
      200
    );
    const provTxt =
      areaProv && !title.includes(areaProv) && !why.includes(areaProv)
        ? ` Area source: ${areaProv}.`
        : '';
    const sharedFilesTxt =
      formedBySharedFiles && sharedFiles.length ? ` Shared files: ${sharedFiles.join(', ')}.` : '';
    const findingParts = (Array.isArray(body?.findings) ? body.findings : [])
      .map((f) => {
        const prNum = Number(f?.pr || 0);
        const txt = oneLine(String(f?.text || ''), 160);
        if (!prNum) return '';
        return `PR #${prNum}: ${txt || 'finding not recorded'}`;
      })
      .filter(Boolean)
      .slice(0, 8);
    const findingsTxt = findingParts.length ? ` Recorded findings: ${findingParts.join('; ')}.` : '';
    const nums = (list) => (Array.isArray(list) ? list.map((n) => Number(n)).filter(Boolean) : []);
    const refs = [
      ...nums(body?.prs).map((n) => `PR #${n}`),
      ...nums(body?.issues).map((n) => `#${n}`),
    ].slice(0, 12);
    if (!key) return { ok: false, error: 'Missing Scorecard item key' };
    const req = recordScorecardActionRequest(operatorState, {
      repoRoot,
      action,
      itemKey: key,
      area: String(body?.area || ''),
      nowMs: evalNowMs,
      dedupWindowMs,
    });
    if (!req.ok) return req;
    lastRequest = req;
    const replyInstruction = formedBySharedFiles
      ? 'and look for a script check first: reply with (a) one fast script or lint check that would have caught it (a check needs no area tag), then only if a script cannot check it (b) one short [area:<slug>] written rule, or (c) no common cause, leave it.'
      : 'and reply with exactly one of: (a) one fast script or lint check that would have caught it, (b) one short [area:<slug>] rule, or (c) no common cause, leave it.';
    await deliverCoordinatorMessage(
      `[Operator UI · Scorecard · Needs Analysis] ${title}.${provTxt}${sharedFilesTxt}${why ? ` ${why}` : ''}${findingsTxt}${
        refs.length ? ` Read ${refs.join(', ')}` : ' Read the related tickets and PRs'
      } (review comments, bounce reasons, and the fix commits) ${replyInstruction} Do not change any files yet; wait for the operator to pick. ${reportOutcomeHint(
        req.id
      )}`
    );
    return {
      ok: true,
      id: req.id,
      state: 'requested',
      message: `Asked the Coordinator to analyze "${title}" and report back.`,
    };
  }

  if (action === 'revive') {
    const msg = isLocalBoard
      ? `[Operator UI] Read pending local board updates via python3 "${BUNDLED_COORD_CLI}" --repo-dir "${repoRoot}" board --read --json, inspect active worktrees/subagents, and continue ticket gates.`
      : '[Operator UI] Check swarm{action:"status"} now, revive @monitor, @pr-mgr, or any stopped workers after restart, and continue active ticket gates.';
    await deliverCoordinatorMessage(msg);
    return { ok: true, message: 'Sent revive & status check pulse to Coordinator.' };
  }

  if (action === 'directive') {
    const escKey = String(body?.escalationKey || '').trim();
    const isActiveEscalationReply = Boolean(escKey && snap.escalation?.key === escKey);
    if (issue > 0 && !ticketCardSet.has(issue) && !isActiveEscalationReply) {
      return refuseMissingTicket(issue);
    }
    const text = String(body?.text || '').trim();
    if (!text) return { ok: false, error: 'Directive text cannot be empty' };
    const directiveIssue = issue > 0 && ticketCardSet.has(issue) ? issue : 0;
    const prefix = directiveIssue ? `[Operator UI · #${directiveIssue}]` : '[Operator UI]';
    const { wokeConversation } = await deliverCoordinatorMessage(`${prefix} ${text}`, {
      boardIssue: directiveIssue || null,
    });
    // The banner is dismissed only once the reply has left.
    if (escKey) {
      operatorState.dismissedEscalations[escKey] = true;
      saveOperatorState(repoRoot, operatorState);
    }
    return {
      ok: true,
      message: wokeConversation
        ? `Sent directive to Coordinator${directiveIssue ? ` for #${directiveIssue}` : ''}.`
        : `Recorded directive on local board${directiveIssue ? ` for #${directiveIssue}` : ''}.`,
    };
  }

  if (action === 'pause_ticket' && issue) {
    if (!ticketCardSet.has(issue)) return refuseMissingTicket(issue);
    operatorState.pausedIssues[String(issue)] = true;
    saveOperatorState(repoRoot, operatorState);
    await deliverCoordinatorMessage(
      `[Operator UI · #${issue}] Hold/pause any further gate dispatches or transitions on #${issue} until I resume it; keep all other tickets moving normally.`
    );
    return { ok: true, message: `Paused #${issue} and notified Coordinator.` };
  }

  if (action === 'resume_ticket') {
    if ((!issue || !ticketCardSet.has(issue)) && !matchedPauseKey) {
      return refuseMissingTicket(issue);
    }
    const keyToClear = matchedPauseKey || String(issue);
    delete operatorState.pausedIssues[keyToClear];
    saveOperatorState(repoRoot, operatorState);
    const label = issue ? `#${issue}` : keyToClear;
    await deliverCoordinatorMessage(
      `[Operator UI · ${label}] Resume normal gate progression on ${label}.`,
      { boardIssue: issue > 0 ? issue : null }
    );
    return { ok: true, message: `Resumed ${label} and notified Coordinator.` };
  }

  if (action === 'rerun_adversarial' && issue) {
    if (!ticketCardSet.has(issue)) return refuseMissingTicket(issue);
    const prNum = body?.prNumber ? ` (PR #${Number(body.prNumber)})` : '';
    const headInfo = body?.headOid ? ` on current head ${String(body.headOid)}` : '';
    await deliverCoordinatorMessage(
      `[Operator UI · #${issue}] Dispatch a fresh tier-safe cross-family adversarial review pass on #${issue}${prNum}${headInfo}, post the round verdict (` +
        '`### Adversarial Review — Round <K> (<sha>) — LGTM` or blocking issues with `ORIGIN: ...`) on the PR, and only hand back to @pr-mgr once LGTM is recorded on head.'
    );
    return { ok: true, message: `Requested fresh adversarial re-review on #${issue}${prNum}.` };
  }

  if (action === 'bounce_to_dev' && issue) {
    if (!ticketCardSet.has(issue)) return refuseMissingTicket(issue);
    const prNum = body?.prNumber ? `PR #${Number(body.prNumber)}` : `issue #${issue}`;
    const headInfo = body?.headOid ? ` (head ${String(body.headOid)})` : '';
    await deliverCoordinatorMessage(
      `[Operator UI · #${issue}] ${prNum}${headInfo} has requested changes / unresolved review findings. Bounce it back through the loop: wake @dev-${issue} to fix the findings and run verify-gate, then run a fresh cross-family adversarial re-review on the new SHA before returning ${prNum} to @pr-mgr.`
    );
    return { ok: true, message: `Bounced #${issue} (${prNum}) back to dev + re-review loop.` };
  }

  if (action === 'plan_of_3' && issue) {
    if (!ticketCardSet.has(issue)) return refuseMissingTicket(issue);
    await deliverCoordinatorMessage(
      `[Operator UI · #${issue} · Plan-of-3] Run Gate 1 read-only Best-of-3 architecture planning on #${issue}: if run_workflow is available, call run_workflow(ScriptPath="${BEST_OF_PLAN_WORKFLOW}", Args={"issue": ${issue}, "repo_dir": "${repoRoot}", "model": "pro"}, Description="Gate 1 Plan-of-3 for #${issue}"); otherwise dispatch 3 parallel read-only invoke_subagent planners (minimal-diff, concurrency/security, testability) and synthesize the winning AC1..ACk plan for dev-${issue}.`
    );
    return { ok: true, message: `Dispatched Gate 1 Plan-of-3 workflow for #${issue}.` };
  }

  if (action === 'ui_variants' && issue) {
    if (!ticketCardSet.has(issue)) return refuseMissingTicket(issue);
    await deliverCoordinatorMessage(
      `[Operator UI · #${issue} · UI Prototype-of-3] Run the 3-variant UI prototype flow on #${issue}: if run_workflow is available, call run_workflow(ScriptPath="${UI_VARIANTS_WORKFLOW}", Args={"issue": ${issue}, "repo_dir": "${repoRoot}", "model": "pro"}, Description="3-Variant UI Prototype for #${issue}"); otherwise use invoke_subagent in an isolated worktree to push ?variant=A|B|C onto throwaway branch prototype/${issue}-variants and show me the 3 options before full TDD.`
    );
    return { ok: true, message: `Dispatched 3-Variant UI Prototype workflow for #${issue}.` };
  }

  if (action === 'break_loop' && issue) {
    if (!ticketCardSet.has(issue)) return refuseMissingTicket(issue);
    const prNum = body?.prNumber ? ` (PR #${Number(body.prNumber)})` : '';
    await deliverCoordinatorMessage(
      `[Operator UI · #${issue} · Break Review Loop] Stop any further worker-to-worker review rounds on #${issue}${prNum}. Inspect the current diff once yourself: log any non-P0/stylistic residual items via coord_cli.py append-nits, post the loop ruling comment titled "${LOOP_RULING_TITLE}" as SKILL.md section 5 describes, and advance #${issue}${prNum} cleanly (or ask me in chat only if a true P0/spec blocker remains).`
    );
    return { ok: true, message: `Triggered loop circuit-breaker override on #${issue}${prNum}.` };
  }

  if (action === 'drain_ready_prs') {
    const ready = (snap.tickets || []).filter((t) => t.pr?.nextAction === 'READY_TO_MERGE');
    const prMgrMember = snap.daemons?.find((d) => d.name.startsWith('pr-mgr'));
    const listTxt = ready.length
      ? ready.map((t) => `PR #${t.pr.number} (#${t.issue})`).join(', ')
      : 'all READY_TO_MERGE PRs';
    if (!isLocalBoard && prMgrMember?.conversationId && ID_RE.test(prMgrMember.conversationId)) {
      await deliverCoordinatorMessage(
        `[Operator UI · Fast-Drain Merge] Wake immediately and execute the READY_TO_MERGE Fast-Drain Batch Protocol across ${listTxt} in a single loop (merge disjoint non-shared-contract PRs first, shared-contract PRs last, skip scratch trial-merge gates whenever needs_trial_merge_gate == false, and immediately notify @coordinator if any sibling turns DIRTY).`,
        { directConvId: prMgrMember.conversationId }
      );
      return { ok: true, message: `Woke @pr-mgr to batch-drain ${listTxt} now.` };
    }
    await deliverCoordinatorMessage(
      `[Operator UI · Fast-Drain Merge] Batch-drain ${listTxt} in one turn (disjoint leaf PRs first, shared-contract PRs last, skipping scratch trial-merge gates where needs_trial_merge_gate == false).`
    );
    return { ok: true, message: `Requested Coordinator to batch-drain ${listTxt} now.` };
  }

  if (action === 'rereview_all_bounced') {
    const pending = (snap.tickets || []).filter((t) => t.reviewLoop?.kind === 'NEEDS_ADV_REREVIEW');
    if (pending.length === 0) {
      return { ok: true, message: 'No PRs currently awaiting post-bounce adversarial re-review.' };
    }
    const listTxt = pending
      .map(
        (t) =>
          `#${t.issue} (PR #${t.pr?.number}, head ${t.pr?.headOid}, last adv review ${t.pr?.lastAdvReviewOid || 'none'})`
      )
      .join('; ');
    await deliverCoordinatorMessage(
      `[Operator UI · Batch Re-Review] The following Ready PRs received post-bounce fix commits without a cross-family Adversarial Review LGTM on their current head SHA: ${listTxt}. Dispatch tier-safe cross-family adv-rev passes on each new head SHA and record LGTM comments on the PRs before @pr-mgr merges or resolves threads.`
    );
    return {
      ok: true,
      message: `Dispatched cross-family re-review request for ${pending.length} bounced PR(s).`,
    };
  }

  if (action === 'swap_model') {
    if (issue > 0 && !ticketCardSet.has(issue)) return refuseMissingTicket(issue);
    const worker = String(body?.worker || '').trim();
    const model = String(body?.model || '').trim();
    if (!worker || !model) return { ok: false, error: 'Select both worker and target model' };
    const scope = issue ? ` · #${issue}` : '';
    const swapMsg = isLocalBoard
      ? `[Operator UI${scope}] Route worker "${worker}" onto model "${model}" for its next invoke_subagent turn and record the model assignment on the local board.`
      : `[Operator UI${scope}] Switch worker "${worker}" to model "${model}" via swarm{action:"model", name:"${worker}", model:"${model}"} and have @${worker} resume its current task.`;
    await deliverCoordinatorMessage(swapMsg);
    return { ok: true, message: `Requested Coordinator to switch @${worker} → ${model}.` };
  }

  if (action === 'flip_ready' && issue) {
    if (!ticketCardSet.has(issue)) return refuseMissingTicket(issue);
    const prNumber = Number(body?.prNumber || 0);
    if (!prNumber) return { ok: false, error: 'No PR number linked yet' };
    // The board never asks for a direct flip. `promote-ready` re-reads live state, refuses
    // with named blockers when the PR is not ready, and records TAKEOVER when it is.
    await deliverCoordinatorMessage(
      `[Operator UI · #${issue}] Run the Ready check on PR #${prNumber}: \`python3 "${BUNDLED_COORD_CLI}" --repo-dir "${repoRoot}" promote-ready --pr ${prNumber} --issue ${issue} --json\`. If it exits non-zero, report each blocker it lists and fix or route them; do not mark PR #${prNumber} ready by any other means. If it succeeds it has marked the PR ready and recorded TAKEOVER, so then post TAKEOVER PR #${prNumber} to @pr-mgr.`
    );
    return {
      ok: true,
      message: `Requested Coordinator to run the Ready check (promote-ready) on PR #${prNumber}.`,
    };
  }

  const botCardMatches = (issNum, prNum) => {
    const targetCard = issNum > 0 ? cardByIssue.get(issNum) : cardByPr.get(prNum);
    if (!targetCard) return false;
    const cardPr = Number(targetCard?.pr?.number || 0);
    const cardIssue = Number(targetCard?.issue || 0);
    return cardPr > 0 ? cardPr === prNum : cardIssue === prNum;
  };

  if (action === 'assess_bot_pr') {
    const prNumber = Number(body?.prNumber || body?.pr || issue || 0);
    if (!prNumber) return { ok: false, error: 'Missing PR number for assess_bot_pr' };
    if (!botCardMatches(issue, prNumber)) return refuseMissingTicket(issue || prNumber);
    const ghCli = repoInfo.ghCli || 'gh';
    await deliverCoordinatorMessage(
      `[Operator UI · PR #${prNumber} · Bot PR Assessment] Record BOT_PR_ASSESSING via \`python3 "${BUNDLED_COORD_CLI}" --repo-dir "${repoRoot}" transition --issue ${prNumber} --event BOT_PR_ASSESSING --pr ${prNumber} --agent coordinator\` and run a full bot-PR assessment via \`python3 "${BUNDLED_COORD_CLI}" --repo-dir "${repoRoot}" assess-bot-pr --pr ${prNumber} --run-gate --record --post --json\`. If it answers ASSESS_AGAIN_LATER (exit code 3), part of the PR could not be read and nothing was recorded: run the same command again in a few minutes. If concerns are found, escalate to the operator with [NEEDS_DECISION]. If clean (verdict LGTM), approve (\`${ghCli} pr review ${prNumber} --approve\`) and squash-merge (\`${ghCli} pr merge ${prNumber} --squash --delete-branch\`) once CI & the 5m settle window are green, then record MERGED.`
    );
    return {
      ok: true,
      message: `Requested Coordinator to assess & merge Bot PR #${prNumber}.`,
    };
  }

  if (action === 'approve_merge_bot_pr') {
    const prNumber = Number(body?.prNumber || body?.pr || issue || 0);
    if (!prNumber) return { ok: false, error: 'Missing PR number for approve_merge_bot_pr' };
    if (!botCardMatches(issue, prNumber)) return refuseMissingTicket(issue || prNumber);
    const ghCli = repoInfo.ghCli || 'gh';
    await deliverCoordinatorMessage(
      `[Operator UI · PR #${prNumber} · Operator Approved Bot PR] Operator reviewed and approved Bot PR #${prNumber}. Record \`python3 "${BUNDLED_COORD_CLI}" --repo-dir "${repoRoot}" transition --issue ${prNumber} --event BOT_PR_APPROVED --pr ${prNumber} --agent operator --reason "Operator approved bot PR for merge"\`, approve (\`${ghCli} pr review ${prNumber} --approve\`), squash-merge (\`${ghCli} pr merge ${prNumber} --squash --delete-branch\`) once CI checks pass, and record \`MERGED\`.`
    );
    return {
      ok: true,
      message: `Requested Coordinator to approve & squash-merge Bot PR #${prNumber}.`,
    };
  }

  if (action === 'graduate_pitfall') {
    const area = String(body?.area || 'repo-wide');
    const origin = String(body?.origin || 'CODE_BUG');
    const effKey = String(body?.key || `${area}::${origin}`).trim();
    const issues = Array.isArray(body?.issues) ? body.issues.map((n) => Number(n)).filter(Boolean) : [];
    const issueTxt = issues.length ? ` (seen on ${issues.map((n) => `#${n}`).join(', ')})` : '';
    const req = recordScorecardActionRequest(operatorState, {
      repoRoot,
      action,
      itemKey: effKey,
      area,
      baseline: buildInitialActionBaseline(action, body),
      nowMs: evalNowMs,
      dedupWindowMs,
    });
    if (!req.ok) return req;
    lastRequest = req;
    await deliverCoordinatorMessage(
      `[Operator UI · Graduate Pitfall] Area "${area}" has recurring ${origin} catches${issueTxt}. Graduate this pattern into a deterministic automated check (repository hygiene test, linter rule, or verify-gate check) so CI catches it mechanically rather than relying on prose review checklists. ${reportOutcomeHint(
        req.id
      )}`
    );
    return {
      ok: true,
      id: req.id,
      state: 'requested',
      message: `Requested Coordinator to graduate ${area} [${origin}] into a deterministic check.`,
    };
  }

  if (action === 'distill_escape') {
    const prNumber = Number(body?.pr || body?.prNumber || 0);
    if (!prNumber) return { ok: false, error: 'Missing PR number for distill_escape' };
    const area = String(body?.area || 'unscoped');
    const summary = String(body?.summary || '').trim();
    const req = recordScorecardActionRequest(operatorState, {
      repoRoot,
      action,
      itemKey: `escape:${prNumber}`,
      area,
      baseline: buildInitialActionBaseline(action, body),
      nowMs: evalNowMs,
      dedupWindowMs,
    });
    if (!req.ok) return req;
    lastRequest = req;
    const issueTxt = issue ? ` (#${issue}, ${area})` : ` (${area})`;
    const summaryTxt = summary ? ` Reviewer finding: "${oneLine(summary, 220)}".` : '';
    await deliverCoordinatorMessage(
      `[Operator UI · Distill Human Escape · PR #${prNumber}] Inspect captured escape on PR #${prNumber}${issueTxt} via \`python3 "${BUNDLED_COORD_CLI}" --repo-dir "${repoRoot}" escapes --undistilled --json\`.${summaryTxt} Automate a deterministic hygiene/lint check where feasible or add a concise [${area}] bullet via \`coord_cli.py pitfalls --add\`, then run \`python3 "${BUNDLED_COORD_CLI}" --repo-dir "${repoRoot}" escapes --mark-distilled ${prNumber} --cause code\` (or \`--cause process\` when the escape was about the process rather than the code). ${reportOutcomeHint(
        req.id
      )}`
    );
    return {
      ok: true,
      id: req.id,
      state: 'requested',
      message: `Requested Coordinator to distill human escape from PR #${prNumber}.`,
    };
  }

  if (action === 'distill_ci_failure') {
    const recId = String(body?.id || body?.pr || '').trim();
    const prNumber = Number(body?.pr || body?.prNumber || 0);
    if (!recId) return { ok: false, error: 'Missing CI failure id or PR number' };
    const area = String(body?.area || 'area:global');
    const category = String(body?.category || 'LOCAL_CI_GAP');
    const sig = String(body?.signature || '').trim();
    const resKind = category === 'LOCAL_CI_GAP' ? 'gate_check' : 'pitfall';
    const req = recordScorecardActionRequest(operatorState, {
      repoRoot,
      action,
      itemKey: recId,
      area,
      baseline: buildInitialActionBaseline(action, body),
      nowMs: evalNowMs,
      dedupWindowMs,
    });
    if (!req.ok) return req;
    lastRequest = req;
    await deliverCoordinatorMessage(
      `[Operator UI · Distill CI Failure · PR #${prNumber || recId}] Inspect captured CI failure "${recId}" (${category}${sig ? `, sig=${sig}` : ''}) via \`python3 "${BUNDLED_COORD_CLI}" --repo-dir "${repoRoot}" ci-failures --undistilled --json\`. Add a deterministic pre-push check (in .agents/coordinator/coordinator.json path_gates / gate_command or repo hygiene) or a concise [${area}] rule via \`coord_cli.py pitfalls --add\` so workers stop repeating it, then run \`python3 "${BUNDLED_COORD_CLI}" --repo-dir "${repoRoot}" ci-failures --mark-resolved "${recId}" --resolution-kind ${resKind} --resolution-ref "${area}"\`. ${reportOutcomeHint(
        req.id
      )}`
    );
    return {
      ok: true,
      id: req.id,
      state: 'requested',
      message: `Requested Coordinator to distill CI failure (${sig || recId}) into a gate check / pitfall.`,
    };
  }

  if (action === 'file_ci_issue') {
    const recId = String(body?.id || body?.pr || '').trim();
    const prNumber = Number(body?.pr || body?.prNumber || 0);
    if (!recId) return { ok: false, error: 'Missing CI failure id or PR number' };
    const ghCli = snap?.repo?.ghCli || 'gh';
    const checkName = String(body?.checkName || 'CI check');
    const sig = String(body?.signature || '').trim();
    const occ = Number(body?.occurrences || 1);
    const summary = oneLine(String(body?.summary || ''), 200);
    const req = recordScorecardActionRequest(operatorState, {
      repoRoot,
      action,
      itemKey: recId,
      area: String(body?.area || ''),
      baseline: buildInitialActionBaseline(action, body),
      nowMs: evalNowMs,
      dedupWindowMs,
    });
    if (!req.ok) return req;
    lastRequest = req;
    await deliverCoordinatorMessage(
      `[Operator UI · File CI Flake / Bug Issue · PR #${prNumber || recId}] Captured CI failure "${recId}" on check "${checkName}"${sig ? ` (sig=${sig}, ${occ}x)` : ''}${summary ? `: "${summary}"` : ''}. File a concise tracking issue via \`${ghCli} issue create\` with the failing job, signature, and repro snippet so workers stop burning turns on an unrelated/flaky CI failure, then mark it resolved via \`python3 "${BUNDLED_COORD_CLI}" --repo-dir "${repoRoot}" ci-failures --mark-resolved "${recId}" --resolution-kind issue --resolution-ref "#<NEW_ISSUE>"\`. ${reportOutcomeHint(
        req.id
      )}`
    );
    return {
      ok: true,
      id: req.id,
      state: 'requested',
      message: `Requested Coordinator to file a tracking issue for CI failure (${sig || checkName}).`,
    };
  }

  if (action === 'dispatch_issue' && issue) {
    if (!backlogSet.has(issue) && !ticketCardSet.has(issue)) {
      const msg = `Ticket #${issue} is not in this project's backlog or board. Nothing was sent.`;
      return { ok: false, missingTicket: true, error: msg, message: msg };
    }
    await deliverCoordinatorMessage(
      `[Operator UI · #${issue} · Gate 0 Dispatch] Dispatch issue #${issue} into Gate 1 now: verify zero file-lock overlap against open PRs via coord_cli.py backlog --json, route onto a healthy model pool, and spawn dev-${issue}.`
    );
    return { ok: true, message: `Requested Coordinator to dispatch #${issue} into Gate 1.` };
  }

  if (action === 'dispatch_bundle') {
    const ids = [
      ...new Set(
        (Array.isArray(body?.issues) ? body.issues : [])
          .map((n) => Number(n))
          .filter((n) => Number.isInteger(n) && n > 0)
      ),
    ].sort((a, b) => a - b);
    if (ids.length < 2 || ids.length > 3) {
      return { ok: false, error: 'A bundle dispatch needs 2 or 3 issue numbers.' };
    }
    const missingIds = ids.filter((id) => !backlogSet.has(id) && !ticketCardSet.has(id));
    if (missingIds.length > 0) {
      const msg = `Ticket(s) ${missingIds.map((n) => `#${n}`).join(', ')} are not in this project's backlog or board. Nothing was sent.`;
      return { ok: false, missingTicket: true, error: msg, message: msg };
    }
    // The worker handle is always rebuilt from the issue numbers.
    const branchSlug = `dev-${ids.join('-')}`;
    const closesClause = ids.map((n) => `Closes #${n}`).join(', ');
    const listTxt = ids.map((n) => `#${n}`).join(', ');
    const candidate = (snap.upNext?.bundleCandidates || []).find(
      (bc) => bc.issues.length === ids.length && bc.issues.every((n) => ids.includes(n))
    );
    const filesTxt = candidate?.sharedFiles?.length
      ? ` They all edit ${candidate.sharedFiles.slice(0, 6).join(', ')}${
          candidate.overlapSource === 'shared_contract'
            ? " (the repo's shared core files, inferred for tickets that name no file)"
            : ''
        }.`
      : '';
    await deliverCoordinatorMessage(
      `[Operator UI · Gate 0 Bundle · ${branchSlug}] Dispatch ${listTxt} into Gate 1 now as ONE compound worker \`${branchSlug}\` on a single branch and a single PR (${closesClause}).${filesTxt} Re-check file locks against open PRs via coord_cli.py backlog --json, route the worker onto a healthy model pool, and do not start another bundle that edits the same files until this one merges.`
    );
    return {
      ok: true,
      message: `Requested Coordinator to dispatch bundle ${branchSlug} (${closesClause}).`,
    };
  }

  if (action === 'dispatch_wave') {
    const rawIds = Array.isArray(body?.issues)
      ? body.issues.map((n) => Number(n)).filter(Boolean)
      : snap.upNext?.waveDispatchIds || snap.upNext?.disjointReadyIds || [];
    if (Array.isArray(body?.issues)) {
      const missingIds = rawIds.filter((id) => !backlogSet.has(id) && !ticketCardSet.has(id));
      if (missingIds.length > 0) {
        const msg = `Ticket(s) ${missingIds.map((n) => `#${n}`).join(', ')} are not in this project's backlog or board. Nothing was sent.`;
        return { ok: false, missingTicket: true, error: msg, message: msg };
      }
    }
    if (!rawIds.length) {
      return { ok: true, message: 'No disjoint ready issues currently queued in Gate 0.' };
    }
    const listTxt = rawIds.map((n) => `#${n}`).join(', ');
    await deliverCoordinatorMessage(
      `[Operator UI · Gate 0 Disjoint Wave] Dispatch the next disjoint ready wave into Gate 1 now (${listTxt}): confirm non-overlapping ASSIGNED_FILES against in_flight_files and active sibling plans, apply the 15% cross-family quota reserve rule, and launch dev workers.`
    );
    return {
      ok: true,
      message: `Requested Coordinator to dispatch disjoint wave (${listTxt}).`,
    };
  }

  if (action === 'propose_scoped_gate') {
    const prefix = String(body?.prefix || 'subsystem').trim();
    const effKey = String(body?.key || `latency:scoped_gate:${prefix}`).trim();
    const timeTxt = describeMedianMinutes(body, 'several minutes');
    const rawIds = Array.isArray(body?.issues)
      ? body.issues.map((n) => Number(n)).filter(Boolean)
      : [];
    const issueTxt = rawIds.length ? ` (measured across ${rawIds.map((n) => `#${n}`).join(', ')})` : '';
    const req = recordScorecardActionRequest(operatorState, {
      repoRoot,
      action,
      itemKey: effKey,
      area: String(body?.area || ''),
      baseline: buildInitialActionBaseline(action, body),
      nowMs: evalNowMs,
      dedupWindowMs,
    });
    if (!req.ok) return req;
    lastRequest = req;
    await deliverCoordinatorMessage(
      `[Operator UI · Stage Latency Flywheel · Scoped Gate Proposal] Narrow PRs touching only "${prefix}/**"${issueTxt} are taking a median of ${timeTxt.figure} per local verify-gate run${timeTxt.spread}. Inspect .github/workflows and .agents/coordinator/coordinator.json (gate_command + path_gates) via \`python3 "${BUNDLED_COORD_CLI}" --repo-dir "${repoRoot}" audit-ci-parity --json\`, and post a structured [NEEDS_DECISION] proposal showing how to scope local verify-gate for pure "${prefix}/**" diffs without reducing CI parity or test coverage on shared/backend paths. Do not weaken coordinator.json until I approve the proposal. ${reportOutcomeHint(
        req.id,
        '.agents/coordinator/coordinator.json'
      )}`
    );
    return {
      ok: true,
      id: req.id,
      state: 'requested',
      message: `Requested Coordinator to draft a zero-regression scoped gate proposal for "${prefix}/**".`,
    };
  }

  if (action === 'distill_latency_churn') {
    const area = String(body?.area || 'repo-wide').trim();
    const effKey = String(body?.key || `latency:gate4_churn:${area}`).trim();
    const topOrigin = String(body?.topOrigin || 'CODE_BUG').trim();
    const rounds = body?.advRounds && typeof body.advRounds === 'object' ? body.advRounds : {};
    const roundsTxt =
      Number(rounds.median) > 0
        ? `a median of ${Number(rounds.median)} Gate 4 adversarial rounds${
            Number(rounds.n) > 0 ? ` (p90 ${Number(rounds.p90)}, n=${Number(rounds.n)})` : ''
          }`
        : 'several Gate 4 adversarial rounds';
    const rawIds = Array.isArray(body?.issues)
      ? body.issues.map((n) => Number(n)).filter(Boolean)
      : [];
    const issueTxt = rawIds.length ? ` (${rawIds.map((n) => `#${n}`).join(', ')})` : '';
    const req = recordScorecardActionRequest(operatorState, {
      repoRoot,
      action,
      itemKey: effKey,
      area,
      baseline: buildInitialActionBaseline(action, body),
      nowMs: evalNowMs,
      dedupWindowMs,
    });
    if (!req.ok) return req;
    lastRequest = req;
    await deliverCoordinatorMessage(
      `[Operator UI · Stage Latency Flywheel · Gate 4 Churn] Area "${area}"${issueTxt} takes ${roundsTxt} (top origin: ${topOrigin}). Inspect the Round-1 blocking review comments on those PRs and add either a deterministic pre-push hygiene check or a concise [${area}] bullet via \`coord_cli.py pitfalls --add\` so future tickets pass Gate 4 on Round 1. ${reportOutcomeHint(
        req.id
      )}`
    );
    return {
      ok: true,
      id: req.id,
      state: 'requested',
      message: `Requested Coordinator to distill Round-1 Gate 4 blockers for ${area}.`,
    };
  }

  return { ok: false, error: `Unknown action: ${action}` };
  });
}

if (isMainModule) {
  if (process.argv.includes('--audit-project-data')) {
    const rc = await runAuditCli(process.argv.slice(2));
    process.exit(rc);
  } else if (process.argv.includes('--scorecard')) {
    const card = runScorecardCli({
      repoDir: argValue('--repo-dir'),
      window: argValue('--window'),
      ledgerFile: argValue('--ledger-file'),
      blindSpotsFile: argValue('--blind-spots-file'),
      full: process.argv.includes('--full'),
    });
    // Exit only after the whole answer has left the process. Exiting straight after the
    // write cut any answer longer than a pipe's buffer (64 KiB) short.
    // A reader that has seen enough and closed the pipe is not an error.
    process.stdout.on('error', (err) => process.exit(err?.code === 'EPIPE' ? 0 : 1));
    await new Promise((done) => process.stdout.write(`${JSON.stringify(card, null, 2)}\n`, done));
    process.exit(0);
  } else if (process.argv.includes('--selftest')) {
    await runSelftest();
    process.exit(0);
  } else {
    await startSidecarServer();
  }
}
