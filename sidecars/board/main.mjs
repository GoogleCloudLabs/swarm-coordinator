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


import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEMO_CI_FAILURES,
  DEMO_HUMAN_ESCAPES,
  DEMO_LEDGER_RECORDS,
  DEMO_REPO_INFO,
  DEMO_SCORECARD_EXTRAS,
} from './demo_fixtures.mjs';
import { resolveMainGitRoot } from './lib/discovery.mjs';
import {
  quotaCache,
  refreshBacklog,
  refreshIssues,
  refreshPrs,
  refreshQuota,
  refreshRepoInfo,
  refreshWorktrees,
} from './lib/pollers.mjs';
import { escapesWereSwept, readCiFailures, readHumanEscapes } from './lib/scorecard_metrics.mjs';
import { readRiskBands } from './lib/risk_band.mjs';
import { computeScorecard } from './lib/scorecard.mjs';
import { getLedgerStore } from './lib/ledger.mjs';
import { buildFullState } from './lib/state.mjs';
import { runAuditCli, runScorecardCli, startSidecarServer } from './lib/server.mjs';

const __filename = fileURLToPath(import.meta.url);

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
  LIVE_REPO_SWARM_ID,
  LOCAL_BOARD_RECENCY_MS,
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
  isPhantomBriefRow,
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
export {
  extractBriefBoldTitle,
  findWorktreeForIssue,
  isBoardMessageOperatorEscalation,
  parseEscalationContent,
  parseGateQueue,
  relabelWorkstreamRefs,
  workstreamTicketId,
} from './lib/workstreams.mjs';
export {
  LEDGER_FORMAT,
  LedgerStore,
  getLedgerStore,
  summarizeTicketTokenUsage,
} from './lib/ledger.mjs';
export {
  buildFullState,
  invalidateStateSnapshotCache,
  validateBoardState,
} from './lib/state.mjs';
export { executeOperatorAction } from './lib/actions.mjs';
export {
  ACTIVITY_STALL_SEC,
  ACTIVITY_STATES,
  annotateCardActivities,
  annotateUpNextActivity,
  applyEscalationActivity,
  buildActivityIndex,
  deriveCardActivity,
  formatActivityDuration,
} from './lib/card_activity.mjs';
export {
  RISK_BANDS,
  latestRiskBandForTicket,
  normalizeRiskBandName,
  normalizeRiskBandRecord,
  readRiskBands,
  resolveInitialRiskBandByUnit,
  summarizeRiskBandCalibration,
} from './lib/risk_band.mjs';
export {
  DEFAULT_COORDINATOR_CONFIG,
  SETTINGS_SCHEMA,
  getProjectSettings,
  resetDemoSettingsState,
  resetProjectSettings,
  saveProjectSettings,
  validateSettingsPayload,
} from './lib/settings.mjs';
export {
  boardAuditProjectData,
  boardGetSettings,
  boardPostSettings,
  boardRemoveProjectData,
  buildBoardHtml,
  buildScorecardAnswer,
  createBoardApiHandlers,
  createBoardRequestHandler,
  resolveWorkspaceRepoDir,
  resolveWorkspaceRepoDirs,
  runAuditCli,
  runScorecardCli,
  summarizeScorecard,
} from './lib/server.mjs';
export {
  buildDemoWaveReview,
  clearWaveReviewCache,
  openFixComments,
  parseTestCounts,
  resolvePreviewUrl,
  splitUnifiedDiff,
  waveReviewApprove,
  waveReviewCliArgs,
  waveReviewComment,
  waveReviewGet,
  waveReviewRequestFixes,
  waveReviewViewOnlyReason,
} from './lib/wave_review.mjs';

function argValue(flag) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : '';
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
          riskBands: readRiskBands(snap.repo?.repoRoot || '', snap.repo?.repoSlug || ''),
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
