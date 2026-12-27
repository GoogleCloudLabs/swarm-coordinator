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

// HTTP server routes, HTML asset inlining, scoped project audit handlers, and CLI runners.

import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEMO_CI_FAILURES,
  DEMO_HUMAN_ESCAPES,
  DEMO_LEDGER_RECORDS,
  DEMO_REPO_INFO,
  DEMO_SCORECARD_EXTRAS,
} from '../demo_fixtures.mjs';
import {
  ID_RE,
  closeDataNotice,
  demoOperatorState,
  getAuditNoticeMeta,
  getDataWarnings,
  getOldStateCarryOverOn,
  getPluginVersion,
  ledgerStores,
  loadOperatorState,
  noteDataWarning,
  runtimeStateDir,
  safeRealpath,
  saveOperatorState,
  setOldStateCarryOverOn,
  syncOperatorStateCacheAfterRemoval,
  withProjectStoreLock,
} from './runtime.mjs';
import {
  PROJECT_UNKNOWN_MESSAGE,
  createConversationLookup,
  fetchConversationMetadataFromHost,
  getActiveConversationLookup,
  listSwarms,
  parseDemoStep,
  projectRootOfFolder,
  readLocalRepoMetadataSync,
  resolveMainGitRoot,
  setConversationLookup,
  swarmMatchesRepo,
  withHostProjects,
} from './discovery.mjs';
import { getRepoCache, quotaCache, refreshQuota } from './pollers.mjs';
import { buildRepoScorecard, computeScorecard } from './scorecard.mjs';
import { auditProjectData, projectDataAuditCache } from './project_audit.mjs';
import { checkProjectRuntimeLiveness, removeProjectData } from './project_audit_remove.mjs';
import { escapeHtmlText } from './workstreams.mjs';
import { LedgerStore, getLedgerStore } from './ledger.mjs';
import {
  buildFullState,
  invalidateStateSnapshotCache,
  refreshScopedGateAudit,
  resolveWorkspaceRepoDir,
  resolveWorkspaceRepoDirs,
  workspaceOfRequest,
} from './state.mjs';
import { executeOperatorAction } from './actions.mjs';
import { getProjectSettings, saveProjectSettings } from './settings.mjs';
import {
  waveReviewApprove,
  waveReviewComment,
  waveReviewGet,
  waveReviewRequestFixes,
} from './wave_review.mjs';

export { resolveWorkspaceRepoDir, resolveWorkspaceRepoDirs } from './state.mjs';

const BOARD_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');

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

export const BOARD_UI_SCRIPTS = [
  'ui/helpers.js',
  'ui/header.js',
  'ui/pipeline.js',
  'ui/scorecard.js',
  'ui/settings.js',
  'ui/drawer.js',
  'ui/wave_review.js',
  'app.js',
];

// The Wave Review tab's own stylesheet, served next to styles.css and inlined after it.
export const BOARD_EXTRA_STYLESHEET = 'wave_review.css';

export function buildBoardHtml({
  cssOverride = null,
  jsOverride = null,
  pluginVersion = null,
} = {}) {
  const versionLabel = escapeHtmlText((pluginVersion || getPluginVersion()).label);
  const html = readFileSync(join(BOARD_DIR, 'index.html'), 'utf-8').replace(
    /(<footer id="plugin-version"[^>]*>)[^<]*(<\/footer>)/,
    (_match, open, close) => `${open}${versionLabel}${close}`
  );
  const rawCss =
    typeof cssOverride === 'string' ? cssOverride : readFileSync(join(BOARD_DIR, 'styles.css'), 'utf-8');
  const safeWaveCss = readFileSync(join(BOARD_DIR, BOARD_EXTRA_STYLESHEET), 'utf-8').replace(
    /<\/style/gi,
    '<\\/style'
  );
  const rawJs =
    typeof jsOverride === 'string'
      ? jsOverride
      : BOARD_UI_SCRIPTS.map((rel) => readFileSync(join(BOARD_DIR, rel), 'utf-8')).join('\n');
  const safeCss = rawCss.replace(/<\/style/gi, '<\\/style');
  const safeJs = rawJs.replace(/<\/script/gi, '<\\/script');

  return html
    .replace(
      /<link\s+rel=["']stylesheet["']\s+href=["']\/styles\.css["']\s*\/?>/i,
      () => `<style>\n${safeCss}\n</style>`
    )
    .replace(
      /<link\s+rel=["']stylesheet["']\s+href=["']\/wave_review\.css["']\s*\/?>/i,
      () => `<style>\n${safeWaveCss}\n</style>`
    )
    .replace(/\s*<script\s+src=["']\/ui\/[^"']+["']\s*><\/script>/gi, '')
    .replace(
      /<script(?:\s+type=["']module["'])?\s+src=["']\/app\.js["']\s*><\/script>/i,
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

function listHostPlacedSwarmsForScope(
  { realRoot, listOpts, convLookup, alsoIds = [] },
  auditOpts = {}
) {
  if (Array.isArray(auditOpts?.swarms)) return auditOpts.swarms;
  return withHostProjects(listSwarms('', realRoot, listOpts), convLookup, alsoIds, {
    appDataDirs: listOpts?.appDataDirs || null,
  });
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
  const requestedSwarmId = typeof input.swarmId === 'string' ? input.swarmId.trim() : '';
  const alsoIds = [requestedSwarmId, currentConvId, convInfo?.rootConversationId || ''];
  const swarms = listHostPlacedSwarmsForScope(
    { realRoot, listOpts, convLookup, alsoIds },
    auditOpts
  );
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

  return { ok: true, realRoot, gitSlug, listOpts, convLookup, alsoIds };
}

function formatBoardLiveSwarmMessage(liveCheck) {
  if (!liveCheck || liveCheck.ok) return '';
  const raw = String(liveCheck.error || '').trim();
  if (!raw) {
    return 'A live swarm is running on this project; try again after the swarm has ended.';
  }
  if (/run the step again when it has ended/i.test(raw)) {
    return raw.replace(/run the step again when it has ended/gi, 'try again after the swarm has ended');
  }
  return raw;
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
    const swarms = listHostPlacedSwarmsForScope(scope, opts?.auditOpts);
    const report = auditProjectData(realRoot, { swarms });
    const liveCheck = checkProjectRuntimeLiveness(realRoot, gitSlug, {
      swarms,
      allowNonOverlappingLiveSwarm: true,
      auditReport: report.ok ? report : null,
    });
    const liveSwarmActive = !liveCheck.ok;
    const liveSwarmError = liveSwarmActive ? formatBoardLiveSwarmMessage(liveCheck) : '';
    const liveSwarmNote = !liveSwarmActive ? String(liveCheck.liveSwarmNote || '') : '';
    return {
      status: report.ok ? 200 : 422,
      body: {
        ...report,
        liveSwarmActive,
        liveSwarmError,
        liveSwarmNote,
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

    const swarms = listHostPlacedSwarmsForScope(scope, auditOpts);
    const preAudit = auditProjectData(realRoot, { swarms });
    const liveCheck = checkProjectRuntimeLiveness(realRoot, gitSlug, {
      swarms,
      allowNonOverlappingLiveSwarm: true,
      auditReport: preAudit.ok ? preAudit : null,
      removeLanes,
    });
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
      expectedFindingsFingerprint: params?.expectedFindingsFingerprint ?? params?.findingsFingerprint ?? '',
      removeMarks,
      removeLanes,
      swarms,
      processProbe: auditOpts.processProbe || null,
      ioHooks: auditOpts.ioHooks || null,
      now: auditOpts.now || (() => new Date()),
      allowNonOverlappingLiveSwarm: true,
      acquireOperatorStateLock: true,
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
        /changed|fingerprint|live swarm|local board|verify-gate|between check and write|overlap|held by another writer|runtime\.lock|operator_state\.json\.lock/i.test(
          errMsg
        );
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

function resolveSettingsScope(input = {}, opts = {}) {
  const scope = resolveScopedBoardProject(input, opts);
  if (!scope.ok) {
    return {
      ok: false,
      status: scope.status || 403,
      projectUnknown: Boolean(scope.projectUnknown),
      scopeConflict: scope.status === 403 && !scope.projectUnknown,
      error: scope.error,
    };
  }
  const requestedSwarmId = typeof input.swarmId === 'string' ? input.swarmId.trim() : '';
  const currentConvId =
    typeof input.conversationId === 'string' && input.conversationId.trim()
      ? input.conversationId.trim()
      : String(opts?.appConfig?.conversationId || '');
  const { dir: explicitRepoDir, multiProject: explicitMultiProject } = workspaceOfRequest(input);
  if (explicitRepoDir || currentConvId || requestedSwarmId) {
    const snapOpts = {
      ...(opts?.stateOpts && typeof opts.stateOpts === 'object' ? opts.stateOpts : {}),
      noRefresh: true,
    };
    const snap = buildFullState(
      {
        requestedSwarmId,
        currentConvId,
        explicitRepoDir,
        explicitMultiProject,
        demo: false,
      },
      null,
      snapOpts
    );
    const activeSnapRoot = snap?.activeRepoRoot ? safeRealpath(snap.activeRepoRoot) : '';
    if (activeSnapRoot && activeSnapRoot !== scope.realRoot) {
      return {
        ok: false,
        status: 403,
        scopeConflict: true,
        error:
          'Refusing request: the board active swarm belongs to a different project than the requested workspace.',
      };
    }
  }
  return {
    ok: true,
    realRoot: scope.realRoot,
    conversationId: currentConvId,
    swarmId: requestedSwarmId,
  };
}

export async function boardGetSettings(params = {}, opts = {}) {
  const input = params && typeof params === 'object' ? params : {};
  const isDemo = input.demo === '1' || input.demo === 'true' || input.demo === true;
  if (isDemo) {
    return { status: 200, body: getProjectSettings('', { demo: true }) };
  }
  const scope = resolveSettingsScope(input, opts);
  if (!scope.ok) {
    return {
      status: scope.status || 403,
      body: {
        ok: false,
        ...(scope.projectUnknown ? { projectUnknown: true } : {}),
        ...(scope.scopeConflict ? { scopeConflict: true } : {}),
        error: scope.error,
      },
    };
  }
  return { status: 200, body: getProjectSettings(scope.realRoot) };
}

export async function boardPostSettings(params = {}, opts = {}) {
  const input = params && typeof params === 'object' ? params : {};
  const isDemo = input.demo === '1' || input.demo === 'true' || input.demo === true;
  if (isDemo) {
    const res = await saveProjectSettings('', {
      target: input.target,
      updates: input.updates,
      resetKeys: input.resetKeys,
      resetAllLocal: input.resetAllLocal,
      demo: true,
    });
    return { status: res.status || (res.ok ? 200 : 400), body: res };
  }
  const scope = resolveSettingsScope(input, opts);
  if (!scope.ok) {
    return {
      status: scope.status || 403,
      body: {
        ok: false,
        ...(scope.projectUnknown ? { projectUnknown: true } : {}),
        ...(scope.scopeConflict ? { scopeConflict: true } : {}),
        error: scope.error,
      },
    };
  }
  const res = await saveProjectSettings(scope.realRoot, {
    target: input.target,
    updates: input.updates,
    resetKeys: input.resetKeys,
    resetAllLocal: input.resetAllLocal,
    demo: false,
    swarmId: scope.swarmId,
    conversationId: scope.conversationId,
    sendToConversation: opts?.sendToConversation || null,
    appDataDirs: Array.isArray(opts?.stateOpts?.appDataDirs) ? opts.stateOpts.appDataDirs : null,
  });
  return { status: res.status || (res.ok ? 200 : 400), body: res };
}

export function createBoardApiHandlers({
  appConfig = {},
  sendToConversation = null,
  boundRepoRoot = '',
  stateOpts = {},
  auditOpts = {},
} = {}) {
  const hasStateOpts = Boolean(stateOpts && Object.keys(stateOpts).length > 0);
  const scopeOpts = { appConfig, boundRepoRoot, stateOpts, auditOpts, sendToConversation };
  // The Wave Review routes use the same project checks as the Settings and cleanup routes.
  const waveCtx = {
    appConfig,
    stateOpts,
    sendToConversation,
    resolveScope: (input) => resolveScopedBoardProject(input, scopeOpts),
  };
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
    async closeNotice(body = {}) {
      const wanted = String(body?.id || '');
      const res = closeDataNotice(wanted);
      if (!res?.ok) return res;
      const meta = getAuditNoticeMeta(wanted);
      if (meta && meta.repoRoot && meta.findingsFingerprint && runtimeStateDir(meta.repoRoot)) {
        const realRoot = safeRealpath(meta.repoRoot);
        await withProjectStoreLock(realRoot, () => {
          const st = loadOperatorState(realRoot, { carryOver: false });
          if (st.dismissedAuditFingerprint !== meta.findingsFingerprint) {
            st.dismissedAuditFingerprint = meta.findingsFingerprint;
            saveOperatorState(realRoot, st);
          }
          projectDataAuditCache.delete(realRoot);
          invalidateStateSnapshotCache();
        });
      }
      return res;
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
    getSettings(query = {}) {
      return boardGetSettings(query, scopeOpts);
    },
    postSettings(body = {}) {
      return boardPostSettings(body, scopeOpts);
    },
    getWaveReview(query = {}) {
      return waveReviewGet(query, waveCtx);
    },
    postWaveReviewComment(body = {}) {
      return waveReviewComment(body, waveCtx);
    },
    postWaveReviewApprove(body = {}) {
      return waveReviewApprove(body, waveCtx);
    },
    postWaveReviewRequestFixes(body = {}) {
      return waveReviewRequestFixes(body, waveCtx);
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
    ['/api/settings', { GET: (data) => handlers.getSettings(data), POST: (data) => handlers.postSettings(data) }],
    ['/api/wave-review', { GET: (data) => handlers.getWaveReview(data) }],
    ['/api/wave-review/comment', { POST: (data) => handlers.postWaveReviewComment(data) }],
    ['/api/wave-review/approve', { POST: (data) => handlers.postWaveReviewApprove(data) }],
    ['/api/wave-review/request-fixes', { POST: (data) => handlers.postWaveReviewRequestFixes(data) }],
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
      res.end(readFileSync(join(BOARD_DIR, 'styles.css'), 'utf-8'));
      return;
    }
    if (method === 'GET' && url.pathname === `/${BOARD_EXTRA_STYLESHEET}`) {
      res.writeHead(200, { 'Content-Type': 'text/css' });
      res.end(readFileSync(join(BOARD_DIR, BOARD_EXTRA_STYLESHEET), 'utf-8'));
      return;
    }
    if (method === 'GET' && url.pathname === '/app.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      res.end(readFileSync(join(BOARD_DIR, 'app.js'), 'utf-8'));
      return;
    }
    if (method === 'GET' && BOARD_UI_SCRIPTS.includes(url.pathname.slice(1))) {
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      res.end(readFileSync(join(BOARD_DIR, url.pathname.slice(1)), 'utf-8'));
      return;
    }
    if (method === 'GET' && url.pathname === '/demo_fixtures.mjs') {
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      res.end(readFileSync(join(BOARD_DIR, 'demo_fixtures.mjs'), 'utf-8'));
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

export async function startSidecarServer() {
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
      new Response(readFileSync(join(BOARD_DIR, 'styles.css'), 'utf-8'), {
        contentType: 'text/css',
      }),
    'GET'
  );
  app.api(
    `/${BOARD_EXTRA_STYLESHEET}`,
    () =>
      new Response(readFileSync(join(BOARD_DIR, BOARD_EXTRA_STYLESHEET), 'utf-8'), {
        contentType: 'text/css',
      }),
    'GET'
  );
  app.api(
    '/app.js',
    () =>
      new Response(readFileSync(join(BOARD_DIR, 'app.js'), 'utf-8'), {
        contentType: 'application/javascript',
      }),
    'GET'
  );
  for (const rel of BOARD_UI_SCRIPTS.filter((s) => s !== 'app.js')) {
    app.api(
      `/${rel}`,
      () =>
        new Response(readFileSync(join(BOARD_DIR, rel), 'utf-8'), {
          contentType: 'application/javascript',
        }),
      'GET'
    );
  }
  app.api(
    '/demo_fixtures.mjs',
    () =>
      new Response(readFileSync(join(BOARD_DIR, 'demo_fixtures.mjs'), 'utf-8'), {
        contentType: 'application/javascript',
      }),
    'GET'
  );

  app.api('/api/state', (query) => handlers.getState(query), 'GET');
  app.api('/api/scorecard', (query) => handlers.getScorecard(query), 'GET');
  // Closing a notice. Audit notice dismissal also persists per-repo fingerprint if initialized.
  app.api('/api/notice/close', async (body) => handlers.closeNotice(body), 'POST');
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
  app.api(
    '/api/settings',
    async (query) => toSidecarResult(await handlers.getSettings(query)),
    'GET'
  );
  app.api(
    '/api/settings',
    async (body) => toSidecarResult(await handlers.postSettings(body)),
    'POST'
  );
  app.api('/api/wave-review', async (query) => toSidecarResult(await handlers.getWaveReview(query)), 'GET');
  for (const [route, handler] of [
    ['/api/wave-review/comment', handlers.postWaveReviewComment],
    ['/api/wave-review/approve', handlers.postWaveReviewApprove],
    ['/api/wave-review/request-fixes', handlers.postWaveReviewRequestFixes],
  ]) {
    app.api(route, async (body) => toSidecarResult(await handler(body)), 'POST');
  }

  // What the host knows about each conversation, asked in the background.
  setConversationLookup(createConversationLookup({ fetchMetadata: fetchConversationMetadataFromHost }));
  // No project is refreshed at start: the board learns its projects from the requests it
  // gets, never from the folder it runs in.
  void refreshQuota(true);
  await app.run();
}
