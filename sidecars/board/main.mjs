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
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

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

import {
  EFFECT_CHECK_MIN_MERGED_PRS,
  HOME,
  ID_RE,
  LEDGER_FILE_NAME,
  OLD_STATE_RECORD_FILE_NAME,
  OPERATOR_ACTION_DEDUP_MS,
  OPERATOR_STATE_FILE_NAME,
  PLUGIN_DISK_CHECK_TTL_MS,
  PLUGIN_ROOT,
  closeDataNotice,
  createPluginUpdateChecker,
  dataWarnings,
  defaultPluginUpdateChecker,
  demoOperatorState,
  emptyOperatorState,
  ensureStateDir,
  fileStamp,
  findAppDataDirs,
  formatBytes,
  getDataWarnings,
  getOldStateCarryOverOn,
  getPluginVersion,
  ledgerPathForRepo,
  ledgerStores,
  legacyDataDirs,
  loadOperatorState,
  normalizeOperatorState,
  noteDataWarning,
  noticeStores,
  operatorStatePathForRepo,
  parseBoardTimeMs,
  readJsonLinesSync,
  readPluginVersion,
  registerStateInvalidator,
  resetDemoOperatorState,
  runtimeStateDir,
  safeRealpath,
  saveOperatorState,
  setOldStateCarryOverOn,
  shapeDataWarnings,
  splitOldOperatorState,
  statOf,
  syncOperatorStateCacheAfterRemoval,
  withProjectStoreLock,
  writeFileAtomicSync,
} from './lib/runtime.mjs';
import {
  classifyModelFamily,
  classifyQuotaWindowKind,
  coarseModelFamily,
  computeCrossFamilyStatus,
  effectiveQuota,
  familyOfSavedRow,
  groupQuotaPools,
  isKnownModelFamily,
  isUnsetModelName,
  normalizeQuotaSummary,
  parseQuotaWindowHours,
  quotaWindowLabel,
  resolveModelFamily,
} from './lib/models.mjs';
import {
  CONV_LOOKUP_EMPTY_TTL_MS,
  CONV_LOOKUP_MAX_ENTRIES,
  CONV_LOOKUP_MAX_RUNNING,
  CONV_LOOKUP_OK_TTL_MS,
  CONV_LOOKUP_TIMEOUT_MS,
  PROJECT_CLONE_NAME_MESSAGE,
  PROJECT_MULTI_MESSAGE,
  PROJECT_UNKNOWN_MESSAGE,
  classifySwarmLiveness,
  cloneNameConflict,
  createConversationLookup,
  dropShadowedLocalBoards,
  fetchConversationMetadataFromHost,
  fileCache,
  getActiveConversationLookup,
  inferRepoRootFromSwarm,
  invalidateDiscoveryCaches,
  learnedSwarmRepoRoots,
  listSwarms,
  listSwarmsCache,
  oneLine,
  parseBoardJsonlFile,
  parseConversationProject,
  parseDemoStep,
  parseGitRemoteUrl,
  projectRootOfFolder,
  readCached,
  readLocalRepoMetadataSync,
  readTranscriptTokenUsage,
  rememberedSwarmRepoRoots,
  resolveMainGitRoot,
  selectSwarm,
  setConversationLookup,
  stateCacheKey,
  summarizeTranscript,
  summarizeTranscriptSteps,
  swarmMatchesRepo,
  swarmsForPage,
  withHostProjects,
} from './lib/discovery.mjs';
import {
  BUNDLED_COORD_CLI,
  RETRY_ERROR_GRACE_MS,
  buildGithubSyncStatus,
  buildGhRestApiArgs,
  classifyGithubSyncMode,
  getRepoCache,
  kickRepoRefresh,
  normalizeRestIssueItem,
  normalizeRestMergedPrItem,
  parseLsAddress,
  quotaCache,
  readGhMetaCache,
  refreshBacklog,
  refreshIssues,
  refreshMergedPrs,
  refreshPrs,
  refreshQuota,
  refreshRepoInfo,
  refreshWorktrees,
  resolveGhRestRepoParts,
  triggerWorktreeFilesRefresh,
  writeGhMetaCache,
} from './lib/pollers.mjs';
import {
  BOUNCE_SIGNAL_RE,
  HUMAN_WAIT_ACTIONS,
  ORIGIN_BUCKETS,
  TAG_ISSUE_RE,
  chooseAreaFromLabels,
  classifyWorktreeProgress,
  compareLexicographically,
  countAreaLabelFileMatches,
  explicitAreaLabels,
  extractBoardSignalHeadline,
  extractIssuesFromPr,
  extractLeadingBranchIssues,
  extractLeadingTagIssues,
  extractMergedPrIssues,
  extractMergedPrNumbers,
  extractScopedTicketText,
  extractTicketPrNumber,
  fileMatchesAreaSlug,
  hasIssueEvidence,
  inferAreaSlug,
  inferTicketFromSignals,
  isExplicitAreaLabel,
  isRealTicketTitle,
  matchBoardSignalTokens,
  matchesTicketMergeText,
  parseWorkerNameIssues,
  parseWorkerNameNumbers,
  reconstructTicketSubPhases,
  recordAreaLabels,
} from './lib/gates.mjs';
import {
  buildUpNextQueue,
  formatReviewDigestMarkdown,
  resolveRecommendedWaveLanes,
  shapeHostCapacity,
  sortHumanReviewQueue,
} from './lib/up_next.mjs';
import {
  ESCAPE_SWEEP_COMMAND,
  escapesWereSwept,
  isCopyNumberOnlyRow,
  mergeDaemonTokensForSlug,
  mergeWorkerTokenEntry,
  normalizeAreaScope,
  normalizeGateReceiptRow,
  normalizeTokenCounts,
  normalizeWorkerRole,
  parseArchiveRecords,
  parseGateReceipts,
  parseTransitionRecords,
  readCiFailures,
  readHumanEscapes,
  resolveScorecardActionItemKey,
} from './lib/scorecard_metrics.mjs';
import {
  PITFALL_MAX_BULLETS,
  PITFALL_MAX_BYTES,
  PITFALL_TARGET_BYTES,
  auditPitfallsText,
  describeAreaProvenance,
  pitfallSectionHeading,
  promotePitfallRule,
} from './lib/scorecard_insights.mjs';
import {
  buildRepoScorecard,
  computeScorecard,
  registerLedgerStoreGetter,
} from './lib/scorecard.mjs';
import {
  WORKSTREAM_ID_BASE,
  auditProjectData,
  buildProjectDataAuditSummary,
  emptyProjectDataAudit,
  parseWorkerNameWorkstream,
  projectDataAuditCache,
  workstreamSlugTokenRe,
} from './lib/project_audit.mjs';
import {
  checkProjectRuntimeLiveness,
  isProcessAlive,
  removeProjectData,
} from './lib/project_audit_remove.mjs';

export {
  EFFECT_CHECK_MIN_MERGED_PRS,
  LEDGER_FILE_NAME,
  OPERATOR_ACTION_DEDUP_MS,
  PLUGIN_DISK_CHECK_TTL_MS,
  closeDataNotice,
  createPluginUpdateChecker,
  findAppDataDirs,
  getDataWarnings,
  getPluginVersion,
  ledgerPathForRepo,
  loadOperatorState,
  operatorStatePathForRepo,
  parseBoardTimeMs,
  readJsonLinesSync,
  readPluginVersion,
  resetDemoOperatorState,
  runtimeStateDir,
  saveOperatorState,
  shapeDataWarnings,
  splitOldOperatorState,
  writeFileAtomicSync,
} from './lib/runtime.mjs';
export {
  classifyModelFamily,
  classifyQuotaWindowKind,
  coarseModelFamily,
  computeCrossFamilyStatus,
  effectiveQuota,
  groupQuotaPools,
  normalizeQuotaSummary,
  parseQuotaWindowHours,
  quotaWindowLabel,
  resolveModelFamily,
} from './lib/models.mjs';
export {
  CONV_LOOKUP_EMPTY_TTL_MS,
  CONV_LOOKUP_MAX_ENTRIES,
  CONV_LOOKUP_MAX_RUNNING,
  CONV_LOOKUP_OK_TTL_MS,
  CONV_LOOKUP_TIMEOUT_MS,
  PROJECT_CLONE_NAME_MESSAGE,
  PROJECT_MULTI_MESSAGE,
  PROJECT_UNKNOWN_MESSAGE,
  classifySwarmLiveness,
  createConversationLookup,
  dropShadowedLocalBoards,
  listSwarms,
  parseConversationProject,
  parseDemoStep,
  parseGitRemoteUrl,
  readTranscriptTokenUsage,
  selectSwarm,
  setConversationLookup,
  stateCacheKey,
  summarizeTranscriptSteps,
} from './lib/discovery.mjs';
export {
  RETRY_ERROR_GRACE_MS,
  buildGhRestApiArgs,
  buildGithubSyncStatus,
  classifyGithubSyncMode,
  getRepoCache,
  normalizeRestIssueItem,
  normalizeRestMergedPrItem,
  parseLsAddress,
  readGhMetaCache,
  refreshBacklog,
  refreshIssues,
  refreshMergedPrs,
  refreshPrs,
  refreshWorktrees,
  resolveGhRestRepoParts,
  writeGhMetaCache,
} from './lib/pollers.mjs';
export {
  BOUNCE_SIGNAL_RE,
  ORIGIN_BUCKETS,
  chooseAreaFromLabels,
  classifyWorktreeProgress,
  extractBoardSignalHeadline,
  extractIssuesFromPr,
  extractMergedPrIssues,
  extractMergedPrNumbers,
  extractScopedTicketText,
  extractTicketPrNumber,
  fileMatchesAreaSlug,
  inferAreaSlug,
  inferTicketFromSignals,
  isRealTicketTitle,
  matchBoardSignalTokens,
  matchesTicketMergeText,
  parseWorkerNameIssues,
  reconstructTicketSubPhases,
} from './lib/gates.mjs';
export {
  buildUpNextQueue,
  formatReviewDigestMarkdown,
  resolveRecommendedWaveLanes,
  shapeHostCapacity,
  sortHumanReviewQueue,
} from './lib/up_next.mjs';
export {
  DEFAULT_ACTIVITY_WINDOW_MINUTES,
  DEFAULT_GATE_TIMEOUT_SECONDS,
  ESCAPE_SWEEP_COMMAND,
  STEP_DEFS,
  WORK_BUCKETS,
  computeReviewFacts,
  computeStepTimes,
  escapesWereSwept,
  inferSingleSubsystemPrefix,
  isCopyNumberOnlyRow,
  medianP90,
  normalizeGateReceiptRow,
  parseArchiveRecords,
  parseGateReceipts,
  parseTransitionRecords,
  readCiFailures,
  readHumanEscapes,
} from './lib/scorecard_metrics.mjs';
export {
  PITFALL_MAX_BULLETS,
  PITFALL_MAX_BYTES,
  PITFALL_TARGET_BYTES,
  REC_VERDICTS,
  SCRIPT_CHECKABLE_FINDINGS,
  auditPitfallsText,
  describeAreaProvenance,
  distinctiveWords,
  findingText,
  pitfallSectionHeading,
  promotePitfallRule,
  resolveRecordArea,
  scriptCheckableKind,
} from './lib/scorecard_insights.mjs';
export {
  buildRepoScorecard,
  computeScorecard,
} from './lib/scorecard.mjs';
export {
  auditProjectData,
  getProjectDataAuditReadCount,
  parseWorkerNameWorkstream,
} from './lib/project_audit.mjs';
export {
  detectRunningBoardProcesses,
  isProcessAlive,
  removeProjectData,
} from './lib/project_audit_remove.mjs';

// The one format for the coordinator's loop ruling comment. SKILL.md section 5 defines it
// and the review parser reads it as the approval for the named commit.
const LOOP_RULING_TITLE = '### Adversarial Review — LOOP_RESOLVED (`<head_sha[:7]>`) — LGTM';

function escapeHtmlText(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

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

const PR_OPEN_RE = /\bDRAFT_PR_(?:OPEN|READY)\s+#?(\d+)/i;
const TAKEOVER_RE = /\bTAKEOVER\s+PR\s+#?(\d+)/i;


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

const STALL_MS = 10 * 60 * 1000;


// ---------------------------------------------------------------------------
// Workstreams, Runtime Logs, and Escalation Parsing
// ---------------------------------------------------------------------------




// Workstream cards keep a numeric `issue` so ledger keys, pause state, and DOM ids work the
// same as for numbered issues. The number comes from the slug and sits far above real issue
// numbers; `displayId` carries the slug the operator sees.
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

const STATE_SNAPSHOT_TTL_MS = 1500;
const stateSnapshotCache = new Map();

export function invalidateStateSnapshotCache() {
  stateSnapshotCache.clear();
  invalidateDiscoveryCaches();
}
registerStateInvalidator(() => stateSnapshotCache.clear());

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
      : getActiveConversationLookup();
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
  const carryOverWas = getOldStateCarryOverOn();
  setOldStateCarryOverOn(false);
  try {
    return runScorecardCliInner({ repoDir, window, ledgerFile, blindSpotsFile, full });
  } finally {
    setOldStateCarryOverOn(carryOverWas);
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
    stateOpts?.convLookup !== undefined ? stateOpts.convLookup : getActiveConversationLookup();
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
