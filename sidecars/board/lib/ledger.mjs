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

// Persistent outcome ledger store (board_ledger.jsonl) and legacy migration.

import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, linkSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';

import {
  HOME,
  ensureStateDir,
  fileStamp,
  formatBytes,
  ledgerPathForRepo,
  ledgerStores,
  legacyDataDirs,
  noticeStores,
  readJsonLinesSync,
  statOf,
  writeFileAtomicSync,
} from './runtime.mjs';
import {
  familyOfSavedRow,
  isKnownModelFamily,
  isUnsetModelName,
  resolveModelFamily,
} from './models.mjs';
import { readCached, readLocalRepoMetadataSync } from './discovery.mjs';
import {
  ORIGIN_BUCKETS,
  chooseAreaFromLabels,
  explicitAreaLabels,
  extractIssuesFromPr,
  extractMergedPrIssues,
  isRealTicketTitle,
  recordAreaLabels,
} from './gates.mjs';
import {
  isCopyNumberOnlyRow,
  isPhantomBriefRow,
  mergeDaemonTokensForSlug,
  mergeWorkerTokenEntry,
  normalizeTokenCounts,
  normalizeWorkerRole,
  parseArchiveRecords,
  parseTransitionRecords,
} from './scorecard_metrics.mjs';
import { registerLedgerStoreGetter } from './scorecard.mjs';
import { LEGACY_GATE5_ACTIVE_CAP_MS, isTicketWaitingOnHuman } from './workstreams.mjs';

// ---------------------------------------------------------------------------
// Persistent Continuous-Improvement Outcome Ledger & Scorecard Aggregation
// ---------------------------------------------------------------------------

export const LEDGER_FORMAT = 2;
const LEDGER_VOLATILE_FLUSH_MS = 60_000;
const QUOTA_ERROR_CLASSES = ['429', '503', 'other'];
const MAX_LEDGER_QUOTA_STEPS = 50;
const MAX_LEDGER_QUOTA_SEEN_KEYS = 2048;

function isPlainObject(val) {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

function setOwnProp(obj, key, value) {
  Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
}

function emptyQuotaByClass() {
  return { '429': 0, '503': 0, other: 0 };
}

function normalizeQuotaByClass(raw) {
  const out = emptyQuotaByClass();
  if (!isPlainObject(raw)) return out;
  for (const cls of QUOTA_ERROR_CLASSES) {
    const n = Object.hasOwn(raw, cls) ? Number(raw[cls] || 0) : 0;
    if (Number.isFinite(n) && n > 0) out[cls] = Math.floor(n);
  }
  return out;
}

function mergeWorkerQuotaEntry(prevEntry, incoming, meta = {}) {
  const prev = isPlainObject(prevEntry) ? prevEntry : null;
  const next = isPlainObject(incoming) ? incoming : null;
  if (!prev && !next) return null;
  const seenSteps = {};
  let truncated = Boolean(prev?.truncated || next?.truncated);
  let seenCount = 0;
  const absorbSeen = (src) => {
    if (!isPlainObject(src)) return;
    for (const [k, v] of Object.entries(src)) {
      const key = String(k || '').trim();
      const cls = QUOTA_ERROR_CLASSES.includes(v) ? v : '';
      if (!key || !cls || Object.hasOwn(seenSteps, key)) continue;
      if (seenCount < MAX_LEDGER_QUOTA_SEEN_KEYS) {
        setOwnProp(seenSteps, key, cls);
        seenCount += 1;
      } else {
        truncated = true;
      }
    }
  };
  absorbSeen(prev?.seenSteps);
  absorbSeen(next?.seenSteps);

  const stepMap = new Map();
  const absorbSteps = (list) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (!isPlainObject(item)) continue;
      const key = String(item.step ?? '').trim();
      const cls = QUOTA_ERROR_CLASSES.includes(item.class) ? item.class : '';
      if (!key || !cls) continue;
      if (!stepMap.has(key)) {
        stepMap.set(key, {
          step: key,
          class: cls,
          ts: typeof item.ts === 'string' ? item.ts : '',
          retryAttempt: Math.max(0, Math.floor(Number(item.retryAttempt || 0) || 0)),
        });
      }
      if (!Object.hasOwn(seenSteps, key)) {
        if (seenCount < MAX_LEDGER_QUOTA_SEEN_KEYS) {
          setOwnProp(seenSteps, key, cls);
          seenCount += 1;
        } else {
          truncated = true;
        }
      }
    }
  };
  absorbSteps(prev?.steps);
  absorbSteps(next?.steps);

  const prevBy = normalizeQuotaByClass(prev?.byClass);
  const nextBy = normalizeQuotaByClass(next?.byClass);
  const seenBy = emptyQuotaByClass();
  for (const cls of Object.values(seenSteps)) seenBy[cls] += 1;
  const byClass = emptyQuotaByClass();
  for (const cls of QUOTA_ERROR_CLASSES) {
    byClass[cls] = Math.max(prevBy[cls], nextBy[cls], seenBy[cls]);
  }
  const total = byClass['429'] + byClass['503'] + byClass.other;
  const name = String(meta.name || next?.name || prev?.name || '').trim();
  const conversationId = String(meta.conversationId || next?.conversationId || prev?.conversationId || '').trim();
  return {
    name,
    conversationId,
    total,
    byClass,
    seenSteps,
    steps: [...stepMap.values()].slice(-MAX_LEDGER_QUOTA_STEPS),
    ...(truncated ? { truncated: true } : {}),
  };
}

function readStrictJsonFile(filePath) {
  const st = statOf(filePath);
  if (st.size < 0) return { ok: Boolean(st.missing), data: null };
  if (st.size === 0) return { ok: true, data: null };
  const raw = readCached(filePath).text;
  if (raw === null) return { ok: false, data: null };
  if (!raw.trim()) return { ok: true, data: null };
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, data: null };
    return { ok: true, data: parsed };
  } catch {
    return { ok: false, data: null };
  }
}

function readStrictJsonLines(filePath, onObject) {
  const st = statOf(filePath);
  if (st.size < 0) return Boolean(st.missing);
  if (st.size === 0) return true;
  const raw = readCached(filePath).text;
  if (raw === null) return false;
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return false;
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
    onObject(obj);
  }
  return true;
}

function resolveTicketsDirForPrune(repoRoot) {
  let raw = '.agents/coordinator/tickets';
  const cfgPaths = [
    (process.env.COORDINATOR_CONFIG_PATH || '').trim() ||
      join(repoRoot, '.agents', 'coordinator', 'coordinator.json'),
    (process.env.COORDINATOR_LOCAL_CONFIG_PATH || '').trim() ||
      join(repoRoot, '.agents', 'coordinator', 'coordinator.local.json'),
  ];
  for (const cp of cfgPaths) {
    if (!cp) continue;
    const res = readStrictJsonFile(cp);
    if (!res.ok) return { ok: false, dir: '' };
    if (typeof res.data?.tickets_dir === 'string' && res.data.tickets_dir.trim()) {
      raw = res.data.tickets_dir.trim();
    }
  }
  const expanded = raw.startsWith('~/') ? join(HOME, raw.slice(2)) : raw === '~' ? HOME : raw;
  return { ok: true, dir: isAbsolute(expanded) ? resolve(expanded) : resolve(repoRoot, expanded) };
}

function collectRepoEvidenceForPhantomPrune(repoRoot, repoSlug = '') {
  const onRecord = new Set();
  if (!repoRoot) return { whole: false, onRecord };
  const addNum = (raw) => {
    const n = Number(raw);
    if (Number.isInteger(n) && n > 0) onRecord.add(n);
  };
  const runtimeDir = join(repoRoot, '.agents', 'coordinator', 'runtime');
  for (const name of ['transitions.jsonl', 'archive.jsonl', 'gate_receipts.jsonl']) {
    if (!readStrictJsonLines(join(runtimeDir, name), (obj) => addNum(obj.issue))) {
      return { whole: false, onRecord };
    }
  }
  if (
    !readStrictJsonLines(join(runtimeDir, 'human_escapes.jsonl'), (obj) => {
      if (!repoSlug || !obj.repo_slug || obj.repo_slug === repoSlug) addNum(obj.issue);
    })
  ) {
    return { whole: false, onRecord };
  }
  const metaRes = readStrictJsonFile(join(runtimeDir, 'gh_meta_cache.json'));
  if (!metaRes.ok) return { whole: false, onRecord };
  if (metaRes.data) {
    for (const [k, v] of Object.entries(metaRes.data.issues || {})) addNum(v?.number || k);
    for (const k of Object.keys(metaRes.data.tombstones || {})) addNum(k);
    const openPrs = Array.isArray(metaRes.data.open_prs)
      ? metaRes.data.open_prs
      : Array.isArray(metaRes.data.openPrs)
      ? metaRes.data.openPrs
      : [];
    for (const pr of openPrs) {
      for (const n of extractIssuesFromPr(pr)) addNum(n);
      for (const n of Array.isArray(pr?.related_issues) ? pr.related_issues : []) addNum(n);
    }
    const mergedPrs = metaRes.data.merged_prs || metaRes.data.mergedPrs || {};
    for (const [k, mp] of Object.entries(mergedPrs)) {
      for (const n of extractMergedPrIssues({ ...(mp || {}), number: Number(mp?.number || k || 0) })) {
        addNum(n);
      }
    }
  }
  const tdRes = resolveTicketsDirForPrune(repoRoot);
  if (!tdRes.ok) return { whole: false, onRecord };
  const tst = statOf(tdRes.dir);
  if (tst.size < 0) {
    if (!tst.missing) return { whole: false, onRecord };
  } else {
    try {
      for (const fname of readdirSync(tdRes.dir)) {
        if (!/\.md$/i.test(fname)) continue;
        const m = /^0*(\d+)(?:[-_.]|$)/.exec(fname.replace(/\.md$/i, ''));
        if (m) addNum(m[1]);
      }
    } catch {
      return { whole: false, onRecord };
    }
  }
  return { whole: true, onRecord };
}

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

  // Drops rows created only from non-issue `#N` numbers in another ticket's brief. Unlike
  // copy-number pruning, phantom brief rows were saved with `seenOnBoard: true`, so that
  // flag does not exempt them; instead, every present runtime evidence source is checked
  // fail-closed and `_flush()` never invokes this method.
  dropPhantomBriefRows(boardEvidence = null, repoSlug = '', { knownPrOwners = null } = {}) {
    if (!this._canWrite) return 0;
    const candidates = [...this.byKey.values()].filter(
      (r) => (!repoSlug || r.repoSlug === repoSlug) && isPhantomBriefRow(r, null, { knownPrOwners })
    );
    if (candidates.length === 0) return 0;
    const ask = typeof boardEvidence === 'function' ? boardEvidence : null;
    const { whole, onRecord } = this.repoRoot
      ? collectRepoEvidenceForPhantomPrune(this.repoRoot, repoSlug)
      : { whole: false, onRecord: new Set() };
    if (this.repoRoot && !whole) return 0;
    if (!ask && onRecord.size === 0) return 0;
    let dropped = 0;
    for (const row of candidates) {
      const key = String(row.key);
      const issue = Number(row.issue);
      if (onRecord.has(issue) || (ask && ask(issue))) continue;
      if (this.byKey.delete(key)) dropped += 1;
    }
    if (dropped > 0) {
      this._dirty = true;
      this._flush(Date.now());
    }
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
      const workerQuota429 = {};
      if (isPlainObject(prev?.workerQuota429)) {
        for (const [k, v] of Object.entries(prev.workerQuota429)) {
          setOwnProp(workerQuota429, k, v);
        }
      }
      const workerQuotaErrors = {};
      if (isPlainObject(prev?.workerQuotaErrors)) {
        for (const [k, v] of Object.entries(prev.workerQuotaErrors)) {
          const norm = mergeWorkerQuotaEntry(null, v, { name: v?.name || k });
          if (norm && norm.total > 0) setOwnProp(workerQuotaErrors, k, norm);
        }
      }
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
        const convId = String(w?.conversationId || '').trim();
        const wSteps = Number(w?.steps || 0);
        if (wSteps > (workerMaxSteps[wKey] || 0)) {
          workerMaxSteps[wKey] = wSteps;
        }
        const hasIncomingQuotaErrors = isPlainObject(w?.quotaErrors);
        if (hasIncomingQuotaErrors) {
          const qKey = convId || wKey;
          if (
            convId &&
            !Object.hasOwn(workerQuotaErrors, convId) &&
            Object.hasOwn(workerQuotaErrors, wKey) &&
            !workerQuotaErrors[wKey].conversationId
          ) {
            setOwnProp(workerQuotaErrors, convId, workerQuotaErrors[wKey]);
            delete workerQuotaErrors[wKey];
          }
          const existingQ = Object.hasOwn(workerQuotaErrors, qKey) ? workerQuotaErrors[qKey] : null;
          const mergedQ = mergeWorkerQuotaEntry(existingQ, w.quotaErrors, {
            name: String(w?.name || wKey),
            conversationId: convId,
          });
          if (mergedQ && mergedQ.total > 0) setOwnProp(workerQuotaErrors, qKey, mergedQ);
        }
        if (w?.quotaError && !hasIncomingQuotaErrors) {
          const prevCount = Object.hasOwn(workerQuota429, wKey) ? Number(workerQuota429[wKey] || 0) : 0;
          setOwnProp(workerQuota429, wKey, Math.max(1, prevCount));
        }
        const role = normalizeWorkerRole(w?.kind || w?.role || w?.name);
        if (role && w?.tokenUsage) {
          const tokKey = convId || wKey;
          const mergedTok = mergeWorkerTokenEntry(workerTokenUsage[tokKey] || null, {
            role,
            name: String(w?.name || wKey),
            conversationId: convId,
            ...w.tokenUsage,
          });
          if (mergedTok) workerTokenUsage[tokKey] = mergedTok;
        }
      }
      const histQuotaByName = new Map();
      const quotaErrorsByClass = normalizeQuotaByClass(prev?.quotaErrorsByClass);
      const summedQuotaByClass = emptyQuotaByClass();
      for (const [k, qEntry] of Object.entries(workerQuotaErrors)) {
        const nameKey = String(qEntry.name || k);
        histQuotaByName.set(nameKey, (histQuotaByName.get(nameKey) || 0) + Number(qEntry.total || 0));
        for (const cls of QUOTA_ERROR_CLASSES) {
          summedQuotaByClass[cls] += Number(qEntry.byClass?.[cls] || 0);
        }
      }
      for (const cls of QUOTA_ERROR_CLASSES) {
        quotaErrorsByClass[cls] = Math.max(quotaErrorsByClass[cls], summedQuotaByClass[cls]);
      }
      for (const [nameKey, total] of histQuotaByName.entries()) {
        if (total > 0) {
          const prevCount = Object.hasOwn(workerQuota429, nameKey)
            ? Number(workerQuota429[nameKey] || 0)
            : 0;
          setOwnProp(workerQuota429, nameKey, Math.max(prevCount, total));
        }
      }
      const hasWorkerQuotaErrors =
        Object.keys(workerQuotaErrors).length > 0 ||
        quotaErrorsByClass['429'] + quotaErrorsByClass['503'] + quotaErrorsByClass.other > 0;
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
            r.workerQuotaErrors || null,
            r.quotaErrorsByClass || null,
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
          ...(hasWorkerQuotaErrors ? { workerQuotaErrors, quotaErrorsByClass } : {}),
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
        ...(hasWorkerQuotaErrors ? { workerQuotaErrors, quotaErrorsByClass } : {}),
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
registerLedgerStoreGetter(getLedgerStore);

const STANDING_DAEMON_PREFIXES = ['coordinator', 'pr-mgr', 'pr_mgr', 'monitor'];
const TOKEN_ROLE_ORDER = { developer: 0, test_reviewer: 1, code_reviewer: 2 };

function isStandingDaemonTokenSource(name, role) {
  const n = String(name || '').trim().toLowerCase();
  const r = String(role || '').trim().toLowerCase();
  return STANDING_DAEMON_PREFIXES.some(
    (p) => n === p || n.startsWith(`${p}-`) || r === p || r.startsWith(`${p}-`)
  );
}

function resolveWorkerTokenModel(rawModel, role, ledgerRecord) {
  const direct = String(rawModel || '').trim();
  if (direct && !isUnsetModelName(direct)) return direct;
  const fallback =
    role === 'developer'
      ? ledgerRecord?.devModel
      : role === 'code_reviewer'
      ? ledgerRecord?.advModel
      : '';
  const fbTrimmed = String(fallback || '').trim();
  return fbTrimmed && !isUnsetModelName(fbTrimmed) ? fbTrimmed : '';
}

/**
 * Aggregate per-ticket token usage across live worker snapshots and saved
 * `board_ledger.jsonl` `workerTokenUsage` rows without double-counting live
 * workers or including standing daemons.
 */
export function summarizeTicketTokenUsage({
  workers = [],
  ledgerRecord = null,
  bundled = false,
  bundleIssues = [],
} = {}) {
  const cleanBundleIssues = [
    ...new Set(
      (Array.isArray(bundleIssues) ? bundleIssues : [])
        .map((n) => Number(n))
        .filter((n) => Number.isInteger(n) && n > 0)
    ),
  ].sort((a, b) => a - b);
  const isBundled = Boolean(bundled || cleanBundleIssues.length > 1);

  const byKey = new Map();
  const absorb = (rawEntry, rawKey = '') => {
    if (!rawEntry || typeof rawEntry !== 'object') return;
    const name = String(rawEntry.name || rawKey || '').trim();
    const convId = String(rawEntry.conversationId || '').trim();
    const rawRole = rawEntry.kind || rawEntry.role || name || rawKey;
    if (isStandingDaemonTokenSource(name, rawRole) || isStandingDaemonTokenSource(rawKey, rawRole)) {
      return;
    }
    const role = normalizeWorkerRole(rawRole);
    if (!role) return;
    const counts = normalizeTokenCounts(rawEntry.tokenUsage || rawEntry);
    if (!counts) return;

    let targetKey = convId ? `conv:${convId}` : name ? `name:${name}` : '';
    if (!targetKey) return;

    if (convId && !byKey.has(targetKey) && name && byKey.has(`name:${name}`)) {
      byKey.set(targetKey, byKey.get(`name:${name}`));
      byKey.delete(`name:${name}`);
    } else if (!convId && name && !byKey.has(targetKey)) {
      const nameMatches = [...byKey.entries()].filter(([, v]) => v.name === name);
      if (nameMatches.length === 1) targetKey = nameMatches[0][0];
    }

    const prev = byKey.get(targetKey) || null;
    const resolvedModel = resolveWorkerTokenModel(rawEntry.model, role, ledgerRecord);
    const input_tokens = Math.max(prev?.input_tokens || 0, counts.input_tokens);
    const output_tokens = Math.max(prev?.output_tokens || 0, counts.output_tokens);
    const cache_read_tokens = Math.max(prev?.cache_read_tokens || 0, counts.cache_read_tokens);
    byKey.set(targetKey, {
      name: name || prev?.name || '',
      role,
      model: resolvedModel || prev?.model || '',
      conversationId: convId || prev?.conversationId || '',
      input_tokens,
      output_tokens,
      uncached_tokens: input_tokens + output_tokens,
      cache_read_tokens,
    });
  };

  const savedMap =
    ledgerRecord?.workerTokenUsage && typeof ledgerRecord.workerTokenUsage === 'object'
      ? ledgerRecord.workerTokenUsage
      : null;
  if (savedMap) {
    for (const [wKey, entry] of Object.entries(savedMap)) {
      absorb(entry, wKey);
    }
  }
  for (const w of Array.isArray(workers) ? workers : []) {
    absorb(w, w?.name || '');
  }

  const workerRows = [...byKey.values()].sort((a, b) => {
    const rDiff = (TOKEN_ROLE_ORDER[a.role] ?? 9) - (TOKEN_ROLE_ORDER[b.role] ?? 9);
    return rDiff !== 0 ? rDiff : a.name.localeCompare(b.name);
  });

  let input_tokens = 0;
  let output_tokens = 0;
  let cache_read_tokens = 0;
  for (const w of workerRows) {
    input_tokens += w.input_tokens;
    output_tokens += w.output_tokens;
    cache_read_tokens += w.cache_read_tokens;
  }

  return {
    known: workerRows.length > 0,
    input_tokens,
    output_tokens,
    uncached_tokens: input_tokens + output_tokens,
    cache_read_tokens,
    bundled: isBundled,
    bundleIssues: isBundled ? cleanBundleIssues : [],
    workers: workerRows,
  };
}
