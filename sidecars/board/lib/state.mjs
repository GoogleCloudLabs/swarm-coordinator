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

// Board snapshot assembly, caching, validation, and scoped-gate audit triggering.

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildDemoState } from '../demo_fixtures.mjs';
import {
  ID_RE,
  dataWarnings,
  defaultPluginUpdateChecker,
  demoOperatorState,
  getDataWarnings,
  getPluginVersion,
  loadOperatorState,
  parseBoardTimeMs,
  registerStateInvalidator,
  safeRealpath,
  shapeDataWarnings,
} from './runtime.mjs';
import { computeCrossFamilyStatus, resolveModelFamily } from './models.mjs';
import {
  LIVE_REPO_SWARM_ID,
  PROJECT_CLONE_NAME_MESSAGE,
  PROJECT_MULTI_MESSAGE,
  PROJECT_UNKNOWN_MESSAGE,
  cloneNameConflict,
  getActiveConversationLookup,
  inferRepoRootFromSwarm,
  invalidateDiscoveryCaches,
  learnedSwarmRepoRoots,
  listSwarms,
  listSwarmsCache,
  parseBoardJsonlFile,
  parseDemoStep,
  projectRootOfFolder,
  readLocalRepoMetadataSync,
  readTranscriptTokenUsage,
  rememberedSwarmRepoRoots,
  selectSwarm,
  stateCacheKey,
  summarizeTranscript,
  swarmMatchesRepo,
  swarmsForPage,
  withHostProjects,
} from './discovery.mjs';
import {
  BUNDLED_COORD_CLI,
  RETRY_ERROR_GRACE_MS,
  buildGithubSyncStatus,
  getRepoCache,
  kickRepoRefresh,
  quotaCache,
  readGhMetaCache,
  triggerWorktreeFilesRefresh,
} from './pollers.mjs';
import {
  extractIssuesFromPr,
  extractLeadingBranchIssues,
  extractMergedPrIssues,
  extractTicketPrNumber,
  inferTicketFromSignals,
  isRealTicketTitle,
  parseWorkerNameIssues,
} from './gates.mjs';
import {
  buildUpNextQueue,
  formatReviewDigestMarkdown,
  resolveRecommendedWaveLanes,
  sortHumanReviewQueue,
} from './up_next.mjs';
import {
  normalizeGateReceiptRow,
  parseArchiveRecords,
  parseGateReceipts,
  parseTransitionRecords,
} from './scorecard_metrics.mjs';
import {
  buildProjectDataAuditSummary,
  emptyProjectDataAudit,
  parseWorkerNameWorkstream,
  workstreamSlugTokenRe,
} from './project_audit.mjs';
import {
  LOOP_RULING_TITLE,
  STALL_MS,
  buildOrGetBoardIndex,
  cleanTruncateSentence,
  extractBriefBoldTitle,
  findWorktreeForIssue,
  findWorktreeForWorkstream,
  isBoardMessageOperatorEscalation,
  parseEscalationContent,
  parseGateQueue,
  resolveBriefEntryIssues,
  workstreamSlugById,
  workstreamTicketId,
} from './workstreams.mjs';
import { getLedgerStore, summarizeTicketTokenUsage } from './ledger.mjs';
import { latestRiskBandForTicket, readRiskBands } from './risk_band.mjs';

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

export function workspaceOfRequest(q) {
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

const STATE_SNAPSHOT_TTL_MS = 1500;
const stateSnapshotCache = new Map();

export function invalidateStateSnapshotCache() {
  stateSnapshotCache.clear();
  invalidateDiscoveryCaches();
}
registerStateInvalidator(() => stateSnapshotCache.clear());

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

/**
 * Filters open PRs on an archived swarm to those whose PR number appears in
 * this swarm's own board messages and was not already merged in its transitions.
 */
function filterArchivedSwarmOpenPrs(
  rawPrsList,
  { boardIndex, enrichedMembers, transitions }
) {
  const swarmPrNums = new Set(boardIndex.explicitPrRefs);
  for (const pNum of boardIndex.byPrCandidate.keys()) swarmPrNums.add(pNum);

  const swarmIssueNums = new Set();
  for (const entry of boardIndex.entries) {
    if (entry.issueField > 0) swarmIssueNums.add(entry.issueField);
    if (entry.kind === 'brief') {
      for (const n of entry.briefBundleIssues) swarmIssueNums.add(n);
    }
    for (const n of entry.tagIssues) swarmIssueNums.add(n);
  }
  for (const mem of Object.values(enrichedMembers || {})) {
    const parsed = parseWorkerNameIssues(mem.name, (n) => swarmIssueNums.has(n));
    if (parsed) {
      for (const n of parsed.issues) swarmIssueNums.add(n);
    }
  }

  if (!Array.isArray(rawPrsList) || rawPrsList.length === 0) {
    return { prsList: [], swarmIssueNums };
  }

  const swarmMergedPrNums = new Set();
  for (const tr of transitions || []) {
    if (String(tr.event || '').toUpperCase() !== 'MERGED') continue;
    const tPr = Number(tr.pr || 0);
    const tIss = Number(tr.issue || 0);
    if (tPr > 0 && (swarmIssueNums.has(tIss) || swarmPrNums.has(tPr))) {
      swarmMergedPrNums.add(tPr);
    }
  }

  const prsList = rawPrsList.filter((pr) => {
    const prNum = Number(pr?.number || 0);
    return prNum > 0 && swarmPrNums.has(prNum) && !swarmMergedPrNums.has(prNum);
  });
  return { prsList, swarmIssueNums };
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
  const resolvedSwarm = fixture
    ? fixture.swarm || (requestedSwarmId ? selectSwarm(swarms, requestedSwarmId, currentConvId, resolvedExplicitRepo) : swarms[0] || null)
    : selectSwarm(swarms, requestedSwarmId, currentConvId, resolvedExplicitRepo, {
        convInfo: placedInfo,
        lookupActive: Boolean(convLookup) || Boolean(noProjectReason),
        appDataDirs: listOpts.appDataDirs || null,
      });
  // A swarm picked by hand that is no longer there: the page is told, and drops it.
  const requestedSwarmMissing = Boolean(
    requestedSwarmId &&
      requestedSwarmId !== LIVE_REPO_SWARM_ID &&
      !swarms.some((s) => s.id === requestedSwarmId)
  );
  const fallbackRepoRoot =
    convProjectRoot ||
    (fixture || noProjectReason
      ? ''
      : projectRootOfFolder(process.env.COORDINATOR_TARGET_REPO || '', {
          appDataDirs: runtimeAppDataDirs,
        }));
  const makeLiveRepoSwarm = (rootDir, slug = '') => ({
    id: LIVE_REPO_SWARM_ID, isLocalBoard: false, isLiveRepoView: true, isLive: true, isArchived: false,
    repoRoot: rootDir, repoSlug: slug || (rootDir ? readLocalRepoMetadataSync(rootDir).repoSlug : '') || '',
    appData: null, boardPath: '', title: 'Live repository (no active swarm)', members: {}, liveWorkerCount: 0,
  });
  let activeSwarm = resolvedSwarm;
  if (requestedSwarmId === LIVE_REPO_SWARM_ID && !noProjectReason) {
    const targetRoot = resolvedExplicitRepo || fallbackRepoRoot || (fixture ? fixture.repo?.repoRoot || '' : '');
    if (targetRoot) activeSwarm = makeLiveRepoSwarm(targetRoot, fixture?.repo?.repoSlug || '');
  } else if (
    !requestedSwarmId && !fixture?.swarm && resolvedSwarm?.isArchived && !resolvedSwarm.isLocalBoard && !noProjectReason
  ) {
    const targetRoot = resolvedSwarm.repoRoot || resolvedExplicitRepo || fallbackRepoRoot;
    const targetSlug = resolvedSwarm.repoSlug || (targetRoot ? readLocalRepoMetadataSync(targetRoot).repoSlug : '') || fixture?.repo?.repoSlug || '';
    const hasLiveForRepo = swarms.some((s) => s && !s.isArchived && s.isLive !== false && swarmMatchesRepo(s, targetRoot, targetSlug));
    const peekPrs = fixture
      ? fixture.prs || (Array.isArray(fixture.ghMetaCache?.open_prs) ? fixture.ghMetaCache.open_prs : [])
      : targetRoot ? getRepoCache(targetRoot).prs.list : [];
    if (!hasLiveForRepo && Array.isArray(peekPrs) && peekPrs.length > 0 && targetRoot) {
      activeSwarm = makeLiveRepoSwarm(targetRoot, targetSlug);
    }
  }
  const selection = !activeSwarm
    ? 'none'
    : activeSwarm.isLiveRepoView
    ? 'live_repo'
    : requestedSwarmId && activeSwarm.id === requestedSwarmId
    ? 'requested'
    : 'auto';
  const mayRefresh = !fixture && !runtimeOpts?.noRefresh;
  if (!activeSwarm) {
    // The conversation's own project, or one the operator named in the environment. The
    // plugin's folder and the folder the board runs in are never used: with no project
    // the answer is empty and no project's files are read or written.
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
  const isLiveRepoView = Boolean(activeSwarm.isLiveRepoView);
  const isArchivedSwarm = Boolean(activeSwarm.isArchived && !isLocalBoard);
  const boardMsgs = isLiveRepoView ? [] : fixture ? fixture.boardMsgs || [] : parseBoardJsonlFile(boardPath);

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
      swarmWaitBgStalled: Boolean(!m?.killed && state === 'waiting' && tr?.swarmWaitBgStalled),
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
  if (repoRoot && !fixture) rc.viewOnly = isLiveRepoView;
  if (repoRoot && mayRefresh) {
    kickRepoRefresh(repoRoot, false);
  }
  const repoInfo = fixture?.repo || rc.info.data;
  const skipTrackerIssues = new Set([
    ...Object.values(repoInfo.nitCollectorIssues || {}).map((n) => Number(n)),
    ...(repoInfo.trackerIssueNumbers || []).map((n) => Number(n)),
  ]);
  const archiveData =
    isLiveRepoView
      ? { transitions: [], boardMsgs: [] }
      : fixture
      ? fixture.archive || { transitions: [], boardMsgs: [] }
      : parseArchiveRecords(repoRoot);
  const liveTransitions = fixture ? fixture.transitions || [] : parseTransitionRecords(repoRoot);
  const archivedTransitions = Array.isArray(archiveData?.transitions) ? archiveData.transitions : [];
  const archivedBoardMsgs = isArchivedSwarm || isLiveRepoView
    ? []
    : Array.isArray(archiveData?.boardMsgs)
    ? archiveData.boardMsgs
    : [];
  const { ticketBoardMsgs, boardIndex } = buildOrGetBoardIndex(
    fixture ? '' : `${swarmId}::${repoRoot}::${isArchivedSwarm ? '1' : '0'}`,
    archivedBoardMsgs,
    boardMsgs
  );
  let archivedCutoffMs = Number(activeSwarm.updatedAt || 0);
  if (isArchivedSwarm) {
    for (const entry of boardIndex.entries) {
      if (entry.timeMs > archivedCutoffMs) archivedCutoffMs = entry.timeMs;
    }
  }
  const rawPrsList = fixture
    ? fixture.prs || (Array.isArray(fixture.ghMetaCache?.open_prs) ? fixture.ghMetaCache.open_prs : [])
    : rc.prs.list;
  const liveRepoOpenPrNums = new Set();
  const liveRepoOpenIssueNums = new Set();
  if (isLiveRepoView) {
    for (const pr of rawPrsList) {
      if (Number(pr?.number) > 0) liveRepoOpenPrNums.add(Number(pr.number));
      for (const n of extractIssuesFromPr(pr)) liveRepoOpenIssueNums.add(Number(n));
      for (const n of Array.isArray(pr?.related_issues) ? pr.related_issues : []) {
        if (Number(n) > 0) liveRepoOpenIssueNums.add(Number(n));
      }
    }
  }
  const seenTransitionKeys = new Set();
  const transitions = [];
  for (const tr of [...archivedTransitions, ...liveTransitions]) {
    if (!tr || !(Number(tr.issue) > 0) || typeof tr.event !== 'string') continue;
    if (
      isLiveRepoView &&
      !liveRepoOpenIssueNums.has(Number(tr.issue)) &&
      !(Number(tr.pr) > 0 && liveRepoOpenPrNums.has(Number(tr.pr)))
    ) {
      continue;
    }
    if (isArchivedSwarm && archivedCutoffMs > 0) {
      const trMs = parseBoardTimeMs(tr.ts || '');
      if (trMs > archivedCutoffMs) continue;
    }
    const trKey = `${tr.issue}:${tr.seq ?? ''}:${tr.event}:${tr.ts || ''}:${tr.pr || ''}`;
    if (seenTransitionKeys.has(trKey)) continue;
    seenTransitionKeys.add(trKey);
    transitions.push(tr);
  }
  // On archived swarms, only retain open PRs whose PR number appears in this swarm's boardMsgs.
  const archivedPrFilter = isArchivedSwarm
    ? filterArchivedSwarmOpenPrs(rawPrsList, {
        boardIndex,
        enrichedMembers,
        transitions,
      })
    : null;
  const prsList = isArchivedSwarm ? archivedPrFilter.prsList : rawPrsList;
  const archivedSwarmIssueNums = isArchivedSwarm ? archivedPrFilter.swarmIssueNums : null;
  const suppressedOpenPrCount = isArchivedSwarm ? rawPrsList.length - prsList.length : 0;
  const prsUpdatedAt =
    isArchivedSwarm && prsList.length === 0
      ? 0
      : fixture
      ? fixture.prsUpdatedAt ?? 0
      : rc.prs.updatedAt;
  const diskMeta = fixture
    ? fixture.ghMetaCache || (fixture.repoRoot ? readGhMetaCache(fixture.repoRoot) : null)
    : null;
  const mergedPrsMap = isLiveRepoView
    ? {}
    : fixture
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
  // On archived swarms, ignore extra PR issue refs that were not already in this swarm.
  for (const pr of prsList) {
    for (const n of Array.isArray(pr?.closing_issues) ? pr.closing_issues : []) {
      if (!isArchivedSwarm || archivedSwarmIssueNums.has(Number(n))) addIssueEvidence(n);
    }
    for (const n of Array.isArray(pr?.related_issues) ? pr.related_issues : []) {
      if (!isArchivedSwarm || archivedSwarmIssueNums.has(Number(n))) addIssueEvidence(n);
    }
    for (const n of extractIssuesFromPr({ number: pr?.number, title: pr?.title || '' })) {
      if (!isArchivedSwarm || archivedSwarmIssueNums.has(Number(n))) addIssueEvidence(n);
    }
  }
  for (const mp of Object.values(mergedPrsMap || {})) {
    for (const n of extractMergedPrIssues(mp)) addIssueEvidence(n);
  }
  // A dispatch record lists it: a brief that names its tickets, a typed board post for the
  // issue, or a tagged post that carries a dispatch or gate signal.
  const transitionIssueNums = new Set(transitions.map((tr) => Number(tr?.issue)).filter((n) => n > 0));
  for (const entry of boardIndex.entries) {
    if (entry.kind === 'brief') {
      for (const n of resolveBriefEntryIssues(entry, { issuesMap, tombstonesMap, transitionIssues: transitionIssueNums, skipTrackerIssues })) addIssueEvidence(n);
    }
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
    const scopedChildIssues = [...rawPrIssues.filter((n) => !skipTrackerIssues.has(n)), ...relatedNonTracker].filter(
      (n) => !isArchivedSwarm || archivedSwarmIssueNums.has(n)
    );
    const childIssues = registerPrIssues(pr.number, scopedChildIssues);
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
    if (entry.kind !== 'brief') continue;
    const cleanBundle = resolveBriefEntryIssues(entry, { issuesMap, tombstonesMap, transitionIssues: transitionsByIssue, skipTrackerIssues, isKnownPrNotIssue });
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
      for (const mIdx of boardIndex.byPrCandidate.get(prNum) || []) {
        const entry = boardIndex.entries[mIdx];
        if (entry?.isTicketScopedWorker && !entry.scopedIssues.includes(prNum)) continue;
        msgIdx.add(mIdx);
      }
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

  const riskBandsList = fixture
    ? Array.isArray(fixture.riskBands)
      ? fixture.riskBands
      : repoRoot
      ? readRiskBands(repoRoot, repoInfo?.repoSlug || '')
      : []
    : readRiskBands(repoRoot, repoInfo?.repoSlug || '');

  const CHANGE_REQUEST_EVENTS = new Set(['TESTS_CHANGES_NEEDED', 'ADV_CHANGES_NEEDED', 'BOUNCE']);
  const roundHistoryByIssue = new Map();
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

    const canAttachPrCandidate = (mIdx) => {
      const entry = boardIndex.entries[mIdx];
      if (!entry?.isTicketScopedWorker) return true;
      return entry.scopedIssues.includes(issue) || entry.scopedIssues.includes(linkedPrNum);
    };
    const idxSet = new Set();
    for (const mIdx of boardIndex.byIssue.get(issue) || []) idxSet.add(mIdx);
    for (const wn of workerNames) {
      for (const mIdx of boardIndex.byWorker.get(wn) || []) idxSet.add(mIdx);
    }
    if (linkedPrNum) {
      for (const mIdx of boardIndex.byPrCandidate.get(linkedPrNum) || []) {
        if (canAttachPrCandidate(mIdx)) idxSet.add(mIdx);
      }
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
        for (const mIdx of boardIndex.byPrCandidate.get(linkedPrNum) || []) {
          if (canAttachPrCandidate(mIdx)) idxSet.add(mIdx);
        }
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
    const riskBand = latestRiskBandForTicket(riskBandsList, {
      prNumber: ticket.pr?.number || ticket.mergedPr || linkedPrNum || 0,
      issue: ticket.issue,
      repoSlug: repoInfo?.repoSlug || '',
    });
    if (riskBand) ticket.riskBand = riskBand;
    const prIssues = linkedPrNum ? [...(prNonTrackerIssues.get(linkedPrNum) || [])] : [];
    const bundleIssues = [...new Set([...siblingPrIssues, ...prIssues])].sort((a, b) => a - b);
    ticket.tokenUsage = summarizeTicketTokenUsage({
      workers: issueWorkers,
      ledgerRecord: prevLedgerRecord,
      bundled: bundleIssues.length > 1,
      bundleIssues,
    });
    let lastMergeIdx = -1;
    let hasReopenedAfterMerge = false;
    for (let i = 0; i < issueTransitions.length; i++) {
      const ev = String(issueTransitions[i]?.event || '').toUpperCase();
      if (ev === 'MERGED') lastMergeIdx = i;
      else if (ev === 'REOPENED' && lastMergeIdx >= 0) hasReopenedAfterMerge = true;
    }
    const phaseChangeTransitions =
      hasReopenedAfterMerge && lastMergeIdx >= 0
        ? issueTransitions.slice(lastMergeIdx + 1)
        : issueTransitions;
    const changeHistory = phaseChangeTransitions
      .filter((tr) => CHANGE_REQUEST_EVENTS.has(String(tr?.event || '').toUpperCase()))
      .map((tr) => ({
        event: String(tr.event || '').toUpperCase(),
        round: Number.isFinite(Number(tr.round)) && Number(tr.round) > 0 ? Number(tr.round) : 0,
        origin: String(tr.origin || '').trim(),
        reason: String(tr.reason || '').trim(),
      }));
    if (changeHistory.length > 0) {
      roundHistoryByIssue.set(issue, changeHistory.slice(-8));
    }
    tickets.push(ticket);
  }

  // A history row that only a copy number made (the old reading of `adv-rev-129-1` as
  // tickets 129 and 1) is dropped, for a live swarm and for an archived one. A row is
  // kept whenever the ticket has a card now, any evidence above, a merge or a pull request.
  // History is saved only for a swarm that belongs to the project the store is for. The
  // store checks the same thing again itself.
  const swarmOwnsRepo =
    !isLiveRepoView &&
    (Boolean(fixture) || (Boolean(repoRoot) && (!activeSwarm.repoRoot || activeSwarm.repoRoot === repoRoot)));
  if (
    (!fixture || runtimeOpts?.ledgerStore) &&
    swarmOwnsRepo &&
    repoInfo?.repoSlug &&
    typeof activeLedgerStore?.dropCopyNumberRows === 'function'
  ) {
    const shownIssues = new Set(tickets.map((t) => Number(t.issue)));
    const bundleBriefIssues = new Set();
    for (const info of workerBriefBundles.values()) for (const n of info.issues) bundleBriefIssues.add(n);
    const hasBoardEvidence = (n) =>
      shownIssues.has(n) || hasPipelineEvidence(n) || bundleBriefIssues.has(n) || prByIssue.has(n);
    activeLedgerStore.syncForRepo(repoInfo.repoSlug);
    activeLedgerStore.dropCopyNumberRows(hasBoardEvidence, repoInfo.repoSlug);
    activeLedgerStore.dropPhantomBriefRows?.(
      (n) => hasBoardEvidence(n) || Boolean(issuesMap[n]) || Boolean(tombstonesMap?.[n]),
      repoInfo.repoSlug,
      { knownPrOwners: prNonTrackerIssues }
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
            swarmWaitBgStalled: Boolean(mem.swarmWaitBgStalled),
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
        const isGate2Loop =
          trippedTicket.gate === 2 ||
          (trippedTicket.loopGuard.testChangesRounds > 0 &&
            trippedTicket.loopGuard.advTotalRounds === 0 &&
            trippedTicket.loopGuard.bounceCycles === 0 &&
            !trippedTicket.pr);
        const loopDefaultOptions = isGate2Loop
          ? [
              {
                id: 'A',
                label: 'A) Allow 1 targeted test-fix pass for the remaining blocker',
                replyText: `Allow 1 targeted Gate 2 test-fix pass on #${trippedTicket.issue} focused strictly on the remaining blocker, then re-run the test audit.`,
              },
              {
                id: 'B',
                label: `B) Pause #${trippedTicket.issue} for manual inspection while other tickets keep moving`,
                replyText: `Pause #${trippedTicket.issue} for manual inspection and keep all other tickets moving.`,
              },
              {
                id: 'C',
                label: `C) Override and advance #${trippedTicket.issue} to Gate 3 implementation (only if the remaining item is non-blocking)`,
                replyText: `Override Gate 2 on #${trippedTicket.issue} (confirming the remaining item is non-blocking), record TESTS_APPROVED, and advance #${trippedTicket.issue} to Gate 3 implementation.`,
              },
            ]
          : [
              {
                id: 'A',
                label: 'A) Allow 1 targeted fix + delta re-review pass',
                replyText: `Allow 1 targeted dev fix + delta adversarial re-review pass on #${trippedTicket.issue} focused strictly on the remaining blocker.`,
              },
              {
                id: 'B',
                label: `B) Pause #${trippedTicket.issue} for manual inspection while other tickets keep moving`,
                replyText: `Pause #${trippedTicket.issue} for manual inspection and keep all other tickets moving.`,
              },
              {
                id: 'C',
                label:
                  'C) Break loop — log non-P0 polish via append-nits and post the loop ruling (only if no CODE_BUG, SPEC or security blocker remains)',
                replyText: `Break the review loop on #${trippedTicket.issue}: log any non-P0 polish via append-nits, post the loop ruling comment titled "${LOOP_RULING_TITLE}" as SKILL.md section 5 describes, and advance cleanly (only if no CODE_BUG, SPEC, or security blocker remains).`,
              },
            ];
        const summaryText = cleanTruncateSentence(reasonLine, 280);
        escalation = {
          key: escKey,
          kind: 'loop_cap',
          issue: trippedTicket.issue,
          headline: `#${trippedTicket.issue} — ${trippedTicket.title}`,
          conversationId: trippedTicket.activeWorker?.conversationId || coordConvId,
          source: `#${trippedTicket.issue}${trippedTicket.pr ? ` (PR #${trippedTicket.pr.number})` : ''}`,
          roundHistory: roundHistoryByIssue.get(trippedTicket.issue) || [],
          options: loopDefaultOptions,
          recommendation: '',
          recommendedOptionId: '',
          remainingBlocker: '',
          fullText: fullLoopText,
          summary: summaryText,
          text: summaryText,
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

  if (isArchivedSwarm || isLiveRepoView) {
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
  const repoSwarms = isArchivedSwarm
    ? swarms.filter((s) => !s.isLocalBoard && swarmMatchesRepo(s, repoRoot, activeRepoSlug))
    : [];
  const hasUpdatedAtMeta = repoSwarms.some((s) => Number(s.updatedAt || 0) > 0);
  const activeUpdatedAt = Number(activeSwarm.updatedAt || 0);
  const activeRepoIdx = repoSwarms.findIndex((s) => s.id === swarmId);
  const isLatestRepoSwarm =
    !isArchivedSwarm ||
    (!liveReplacement &&
      !repoSwarms.some((s, idx) => {
        if (s.id === swarmId) return false;
        if (s.isLive !== false && !s.isArchived) return true;
        if (hasUpdatedAtMeta) return Number(s.updatedAt || 0) > activeUpdatedAt;
        return activeRepoIdx >= 0 && idx < activeRepoIdx;
      }));

  const reviewQueue =
    isArchivedSwarm && (!isLatestRepoSwarm || prsList.length === 0)
      ? []
      : sortHumanReviewQueue(visibleTickets);
  const reviewDigestMarkdown = formatReviewDigestMarkdown(reviewQueue, repoInfo);
  const effectiveWebBaseUrl = fixture?.webBaseUrl || repoInfo?.webBaseUrl || '';
  const upNext = buildUpNextQueue(backlogData, tickets, effectiveWebBaseUrl, {
    recommendedWaveLanes: resolveRecommendedWaveLanes(repoInfo),
  });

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
    liveRepoMode: isLiveRepoView,
    swarm: {
      id: swarmId,
      shortId: isLiveRepoView ? 'repo' : isLocalBoard ? 'local' : swarmId.slice(0, 8),
      title,
      mode: isLiveRepoView ? 'live-repo' : isLocalBoard ? 'local-board' : 'swarm',
      isLiveRepoView,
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
export function refreshScopedGateAudit(repoRoot) {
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
