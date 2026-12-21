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

// Read-only project data audit and stamp-keyed file caches.

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

import {
  HOME,
  LEDGER_FILE_NAME,
  OLD_STATE_RECORD_FILE_NAME,
  OPERATOR_STATE_FILE_NAME,
  emptyOperatorState,
  isAuditNoticeClosed,
  legacyDataDirs,
  normalizeOperatorState,
  readJsonLinesSync,
  registerAuditNotice,
  safeRealpath,
  statOf,
} from './runtime.mjs';
import {
  listSwarms,
  readLocalRepoMetadataSync,
  resolveMainGitRoot,
  swarmMatchesRepo,
} from './discovery.mjs';
import {
  extractIssuesFromPr,
  extractMergedPrIssues,
  parseWorkerNameIssues,
} from './gates.mjs';

export { parseWorkerNameIssues };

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

export const WORKSTREAM_ID_BASE = 9_000_000;

export function workstreamSlugTokenRe(slug) {
  const escaped = String(slug).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^a-z0-9-])${escaped}(?![a-z0-9]|-[a-z0-9])`, 'i');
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

export function emptyProjectDataAudit() {
  return {
    hasFindings: false,
    command: PROJECT_DATA_AUDIT_COMMAND,
    line: '',
    findingsFingerprint: '',
    noticeId: '',
    dismissed: false,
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
export function runProjectDataAudit(repoDir = '', { swarms = null } = {}) {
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
        findingsFingerprint: '',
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
    dismissedAuditFingerprint:
      typeof opState.dismissedAuditFingerprint === 'string' ? opState.dismissedAuditFingerprint : '',
  };

  // On any whole-file read error, return ok: false with empty finding lists so callers never act
  // on a partial list.
  if (errors.length > 0) {
    return {
      report: {
        ok: false,
        hasFindings: false,
        reportFingerprint: '',
        findingsFingerprint: '',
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
    const rawLastSeenAtMs = Math.max(
      Number(row.changedAtMs || 0),
      Number(row.updatedAtMs || 0),
      Number(row.lastSeenAtMs || 0),
      Number(row.firstSeenAtMs || 0)
    );
    const lastSeenAtMs = Number.isFinite(rawLastSeenAtMs) && rawLastSeenAtMs > 0 ? rawLastSeenAtMs : null;

    const prefixedLaneIssues =
      isWorkLane && workstreamSlug
        ? parseWorkerNameIssues(`dev-${workstreamSlug}`)?.issues || []
        : [];
    const prefixedRealIssue = prefixedLaneIssues.find(
      (n) => evidencedIssues.has(n) || knownProjectPrs.has(n)
    );

    let laneFound = false;
    if (isWorkLane && workstreamSlug && !prefixedRealIssue) {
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
          lastSeenAtMs,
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
          lastSeenAtMs,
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
          lastSeenAtMs,
          reasonCode: 'unknown_work_lane',
          reason: prefixedRealIssue
            ? `prefixed worker ID for issue #${prefixedRealIssue} (not a separate work lane)`
            : "named work lane not in this project's swarm records",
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
        lastSeenAtMs,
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
  const findingsFingerprint = createHash('sha256')
    .update(
      JSON.stringify({
        version: 1,
        repoRoot: realRoot,
        historyRows,
        nameDiffersWithEvidence,
        dismissedBanners,
        scorecardMarks,
        skippedLines,
      })
    )
    .digest('hex');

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
      findingsFingerprint,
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

export const projectDataAuditCache = new Map();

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

export function areAuditInputsValid(inputs, activeSwarms, { skipPaths = null } = {}) {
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

export function buildProjectDataAuditSummary(repoRoot, { swarms = null } = {}) {
  const realRoot = safeRealpath(resolveMainGitRoot(repoRoot) || repoRoot);
  const activeSwarms = Array.isArray(swarms) ? swarms : listSwarms('', realRoot, { skipEnvRepo: true });
  const hit = projectDataAuditCache.get(realRoot);
  const cachedEntry =
    hit && areAuditInputsValid(hit.inputs, activeSwarms)
      ? hit
      : (() => {
          const { report, inputs } = runProjectDataAudit(realRoot, { swarms: activeSwarms });
          const entry = { inputs, result: report };
          if (inputs) {
            projectDataAuditCache.set(realRoot, entry);
          }
          return entry;
        })();
  const result = cachedEntry.result;
  if (!result.ok || !result.hasFindings) {
    return emptyProjectDataAudit();
  }
  const findingsFingerprint = String(result.findingsFingerprint || '');
  const noticeId = createHash('sha256')
    .update(`project_data_audit\u0000${realRoot}\u0000${findingsFingerprint}`)
    .digest('hex')
    .slice(0, 16);
  registerAuditNotice(noticeId, realRoot, findingsFingerprint);
  const persistedFp = String(cachedEntry.inputs?.dismissedAuditFingerprint || '');
  const dismissed =
    isAuditNoticeClosed(noticeId) ||
    (Boolean(findingsFingerprint) && persistedFp === findingsFingerprint);
  return {
    hasFindings: true,
    command: PROJECT_DATA_AUDIT_COMMAND,
    line: 'Found saved history entries that do not match this repository (nothing is broken). Click Review & clean up… to preview them; backups are created before anything is removed.',
    counts: result.counts,
    findingsFingerprint,
    noticeId,
    dismissed,
  };
}
