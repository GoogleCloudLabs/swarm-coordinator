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
 * Git repository discovery, cached transcript readers, and swarm discovery/selection.
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  GENERAL_ABS_PATH_RE,
  HOME,
  HOST_DATA_NAME_RE,
  ID_RE,
  IGNORED_GENERAL_NON_HOST_SEG_RE,
  MAX_JSON_LINE_BYTES,
  PLUGIN_ROOT,
  STATED_WORK_PRIORITY_PATTERNS,
  cleanCandidateFsPath,
  clearDataWarning,
  evaluateStatedWorkPathsForProject,
  extractStatedWorkPathsFromBoardMsgs,
  extractStatedWorkPathsFromTranscript,
  findAppDataDirs,
  formatBytes,
  isAppDataPath,
  isUnderAppWorktrees,
  noteDataWarning,
  parseBoardTimeMs,
  realizeExistingPrefix,
  registerStateInvalidator,
  registerSwarmLister,
  runtimeStateDir,
  safeRealpath,
  statOf,
} from './runtime.mjs';

const QUOTA_ERR_RE =
  /RESOURCE_EXHAUSTED|UNAVAILABLE|No capacity available|quota|\b(?:429|503)\b|exhausted your capacity|rate.?limit|overloaded/i;
const QUOTA_429_RE = /\b429\b/;
const QUOTA_503_RE = /\b503\b/;
const QUOTA_429_TEXT_RE = /RESOURCE_EXHAUSTED|exhausted your capacity|rate.?limit/i;
const QUOTA_503_TEXT_RE = /UNAVAILABLE|No capacity available|overloaded/i;
const MAX_QUOTA_STEPS = 50;
const MAX_QUOTA_SEEN = 2048;
const MAX_TOKEN_CACHE = 512;
const TRANSCRIPT_TAIL_BYTES = 131072; // 128 KiB tail per worker transcript
const API_RETRY_ATTEMPT_RE = /API error \(attempt (\d+)\)/i;
const BG_TASK_RUNNING_RE =
  /^(?:(?:Created At|Completed At):[^\n]*\n)*Tool is running as a background task(?:\s+with\s+task\s+id:\s*([A-Za-z0-9._/-]+))?/i;
const CLI_BOARD_POST_RE = /\bcoord_cli\.py\b[^\n]*\bboard\b[^\n]*--post\b/i;
const BG_DONE_VERB_RE = /\b(?:finished|completed|exited|done|failed)\b/i;
const BG_GENERIC_DONE_RE =
  /Task id\s+"[^"]+"\s+finished|Background\s+(?:task|command)\b[^\n]*\b(?:finished|completed|exited|done|failed)\b/i;

// ---------------------------------------------------------------------------
// Git Repository & Config Auto-Discovery (Zero Hardcoded Repo Constants)
// ---------------------------------------------------------------------------
const gitRootCache = new Map();
const GIT_ROOT_CACHE_TTL_MS = 5000;

export function resolveMainGitRoot(startPath, opts = {}) {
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
export function readLocalRepoMetadataSync(repoRoot) {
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
  const autoMerge = userCfg.auto_merge !== undefined ? Boolean(userCfg.auto_merge) : false;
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

export const fileCache = new Map();
export function readCached(p, maxBytes = 8 * 1024 * 1024) {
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

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasPendingBgTaskBeforeSwarmWait(safeSteps) {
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
  let swarmWaitBgStalled = false;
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
          const candidatePath = unquote(args.Path || args.AbsolutePath || args.TargetFile || args.Cwd || '');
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
          swarmWaitBgStalled = hasPendingBgTaskBeforeSwarmWait(safeSteps);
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
    swarmWaitBgStalled,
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

function parseJsonObjectLineBuf(lineBuf) {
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

function scanJsonLinesFromOffsetSync(fd, startOffset, size, onCommittedLine, onTailLine) {
  const buf = Buffer.allocUnsafe(TRANSCRIPT_TOKEN_CHUNK_BYTES);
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
      if (!bad) onCommittedLine(lineBuf);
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

  if (carry.length > 0 && !tooLong && typeof onTailLine === 'function') {
    const tailBuf = Buffer.concat(carry);
    if (tailBuf.length <= MAX_JSON_LINE_BYTES) onTailLine(tailBuf);
  }
  return committedOffset;
}

function classifyQuotaError(text) {
  if (!text || !QUOTA_ERR_RE.test(text)) return '';
  if (QUOTA_429_RE.test(text)) return '429';
  if (QUOTA_503_RE.test(text)) return '503';
  return QUOTA_429_TEXT_RE.test(text) ? '429' : QUOTA_503_TEXT_RE.test(text) ? '503' : 'other';
}

function accumulateStepQuota(step, lineNum, target, committedSeen = null) {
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

function readTranscriptUsageAndQuota(p) {
  if (!p) return { tokenUsage: null, quotaErrors: null };
  let st;
  try {
    st = statSync(p);
  } catch {
    transcriptTokenCache.delete(p);
    return { tokenUsage: null, quotaErrors: null };
  }
  const size = Number(st.size || 0);
  const mtimeMs = Number(st.mtimeMs || 0);
  const ino = typeof st.ino === 'number' && Number.isFinite(st.ino) ? st.ino : 0;
  const dev = typeof st.dev === 'number' && Number.isFinite(st.dev) ? st.dev : 0;
  if (size <= 0) {
    transcriptTokenCache.delete(p);
    return { tokenUsage: null, quotaErrors: null };
  }

  let entry = transcriptTokenCache.get(p);
  const inodeChanged = Boolean(entry && ino > 0 && (entry.ino !== ino || entry.dev !== dev));
  const shrunk = Boolean(entry && size < entry.offset);
  if (entry && !inodeChanged && !shrunk && entry.offset === size && entry.mtimeMs === mtimeMs) {
    transcriptTokenCache.delete(p);
    transcriptTokenCache.set(p, entry);
    return { tokenUsage: entry.lastResult, quotaErrors: entry.lastQuotaResult };
  }

  let fd;
  try {
    fd = openSync(p, 'r');
    const replaced = Boolean(entry && !inodeChanged && !shrunk && entry.offset > 0 && entry.prefixLen > 0 && readPrefixFingerprint(fd, entry.prefixLen) !== entry.prefixHash);
    if (!entry || inodeChanged || shrunk || replaced) {
      entry = {
        ino, dev, prefixLen: 0, prefixHash: '', offset: 0, mtimeMs: 0, size: 0, lineCount: 0,
        hasTokenFields: false, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0,
        seenQuotaSteps: {}, seenQuotaCount: 0, quotaTruncated: false,
        quotaByClass: { '429': 0, '503': 0, other: 0 }, quotaSteps: [],
        lastResult: null, lastQuotaResult: null,
      };
    }

    if (size > entry.offset) {
      // Evaluate trailing bytes without advancing committed offset so partial lines retry cleanly.
      const tailTok = { hasTokenFields: false, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0 };
      const tailQ = { seenQuotaSteps: {}, seenQuotaCount: 0, quotaTruncated: false, quotaByClass: { '429': 0, '503': 0, other: 0 }, quotaSteps: [] };
      entry.offset = scanJsonLinesFromOffsetSync(
        fd, entry.offset, size,
        (lineBuf) => {
          const step = parseJsonObjectLineBuf(lineBuf);
          accumulateStepTokenFields(step, entry);
          accumulateStepQuota(step, entry.lineCount++, entry);
        },
        (tailBuf) => {
          const step = parseJsonObjectLineBuf(tailBuf);
          accumulateStepTokenFields(step, tailTok);
          accumulateStepQuota(step, entry.lineCount, tailQ, entry.seenQuotaSteps);
        }
      );
      if (entry.offset > entry.prefixLen && entry.prefixLen < 256) {
        entry.prefixLen = Math.min(256, entry.offset);
        entry.prefixHash = readPrefixFingerprint(fd, entry.prefixLen);
      }
      if (!(entry.hasTokenFields || tailTok.hasTokenFields)) entry.lastResult = null;
      else {
        const input_tokens = entry.input_tokens + tailTok.input_tokens;
        const output_tokens = entry.output_tokens + tailTok.output_tokens;
        const cache_read_tokens = entry.cache_read_tokens + tailTok.cache_read_tokens;
        entry.lastResult = { input_tokens, output_tokens, cache_read_tokens, uncached_tokens: input_tokens + output_tokens };
      }
      const byClass = { '429': entry.quotaByClass['429'] + tailQ.quotaByClass['429'], '503': entry.quotaByClass['503'] + tailQ.quotaByClass['503'], other: entry.quotaByClass.other + tailQ.quotaByClass.other };
      const seenSteps = { ...entry.seenQuotaSteps };
      let seenCount = entry.seenQuotaCount;
      let truncated = entry.quotaTruncated || tailQ.quotaTruncated;
      for (const [k, v] of Object.entries(tailQ.seenQuotaSteps)) {
        if (Object.hasOwn(seenSteps, k)) continue;
        if (seenCount < MAX_QUOTA_SEEN) { seenSteps[k] = v; seenCount += 1; } else truncated = true;
      }
      entry.lastQuotaResult = { total: byClass['429'] + byClass['503'] + byClass.other, byClass, seenSteps, steps: [...entry.quotaSteps, ...tailQ.quotaSteps].slice(-MAX_QUOTA_STEPS), truncated };
    }

    entry.mtimeMs = mtimeMs;
    entry.size = size;
    transcriptTokenCache.delete(p);
    transcriptTokenCache.set(p, entry);
    while (transcriptTokenCache.size > MAX_TOKEN_CACHE) transcriptTokenCache.delete(transcriptTokenCache.keys().next().value);
    return { tokenUsage: entry.lastResult, quotaErrors: entry.lastQuotaResult };
  } catch {
    return { tokenUsage: entry?.lastResult ?? null, quotaErrors: entry?.lastQuotaResult ?? null };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export const readTranscriptTokenUsage = (p) => readTranscriptUsageAndQuota(p).tokenUsage;
export const readTranscriptQuotaErrors = (p) => readTranscriptUsageAndQuota(p).quotaErrors;

export function summarizeTranscript(appData, conv, opts = {}) {
  if (!appData || !conv || !ID_RE.test(conv)) return null;
  const isKilled = Boolean(opts?.killed);
  const killedKey = `${appData}::${conv}`;
  const p = join(appData, 'brain', conv, '.system_generated', 'logs', 'transcript.jsonl');
  const attachScan = (base, scan) => {
    const next = { ...base };
    if (scan.tokenUsage) next.tokenUsage = scan.tokenUsage;
    if (scan.quotaErrors) next.quotaErrors = scan.quotaErrors;
    return next;
  };
  if (isKilled && killedTranscriptCache.has(killedKey)) {
    const cachedKilled = killedTranscriptCache.get(killedKey);
    if (!cachedKilled) return null;
    const scan = readTranscriptUsageAndQuota(p);
    if (
      (scan.tokenUsage && cachedKilled.tokenUsage !== scan.tokenUsage) ||
      (scan.quotaErrors && cachedKilled.quotaErrors !== scan.quotaErrors)
    ) {
      const updated = attachScan(cachedKilled, scan);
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
  const scan = readTranscriptUsageAndQuota(p);
  const key = `${s.mtime}:${s.size}`;
  const hit = transcriptCache.get(p);
  if (hit && hit.key === key) {
    const data = scan.tokenUsage || scan.quotaErrors ? attachScan(hit.data, scan) : hit.data;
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
  const data = scan.tokenUsage || scan.quotaErrors ? attachScan(baseData, scan) : baseData;
  if (isKilled) killedTranscriptCache.set(killedKey, data);
  return data;
}

// ---------------------------------------------------------------------------
// Swarm & Local Fallback Board Discovery
// ---------------------------------------------------------------------------

const boardParsedCache = new Map();

function recordBoardPathError(boardPath, detail, missing = false) {
  boardParsedCache.delete(boardPath);
  if (missing) {
    let brokenLink = false;
    try {
      brokenLink = lstatSync(boardPath).isSymbolicLink();
    } catch {
      brokenLink = false;
    }
    if (!brokenLink) {
      clearDataWarning(boardPath);
      return;
    }
    detail = 'broken symlink';
  }
  noteDataWarning(
    boardPath,
    'unreadable',
    `${basename(boardPath)} could not be read (${detail}), so what it holds is missing from the board: ${boardPath}`
  );
}

export function parseBoardJsonlFile(boardPath) {
  if (!boardPath) return [];
  let st;
  try {
    st = statSync(boardPath);
  } catch (err) {
    const code = err?.code || '';
    recordBoardPathError(boardPath, code || err?.message || 'unknown error', code === 'ENOENT' || code === 'ENOTDIR');
    return [];
  }
  if (!st.isFile()) {
    recordBoardPathError(boardPath, st.isDirectory() ? 'EISDIR' : 'not a regular file');
    return [];
  }

  const statMeta = (s) => ({
    size: Number(s.size || 0),
    mtimeMs: Number(s.mtimeMs || 0),
    ino: typeof s.ino === 'number' && Number.isFinite(s.ino) ? s.ino : 0,
    dev: typeof s.dev === 'number' && Number.isFinite(s.dev) ? s.dev : 0,
  });
  const s0 = statMeta(st);

  const entry = boardParsedCache.get(boardPath);
  const classify = (s) => {
    const inodeChanged = Boolean(entry && s.ino > 0 && (entry.ino !== s.ino || entry.dev !== s.dev));
    const shrunk = Boolean(entry && (s.size < entry.size || s.size < entry.offset));
    const sameSizeMtimeChanged = Boolean(entry && s.size === entry.size && s.mtimeMs !== entry.mtimeMs);
    return { inodeChanged, shrunk, sameSizeMtimeChanged };
  };
  const c0 = classify(s0);
  if (entry && !c0.inodeChanged && !c0.shrunk && !c0.sameSizeMtimeChanged && entry.size === s0.size) {
    clearDataWarning(boardPath);
    return entry.msgs;
  }

  if (s0.size <= 0) {
    const emptyMsgs = [];
    boardParsedCache.set(boardPath, {
      ...s0,
      offset: 0,
      prefixLen: 0,
      prefixHash: '',
      committedMsgs: emptyMsgs,
      msgs: emptyMsgs,
    });
    clearDataWarning(boardPath);
    return emptyMsgs;
  }

  let fd;
  try {
    fd = openSync(boardPath, 'r');
    const fst = fstatSync(fd);
    if (!fst.isFile()) {
      recordBoardPathError(boardPath, fst.isDirectory() ? 'EISDIR' : 'not a regular file');
      return [];
    }
    const { size, mtimeMs, ino, dev } = statMeta(fst);
    if (size <= 0) {
      const emptyMsgs = [];
      boardParsedCache.set(boardPath, {
        ino, dev, mtimeMs, size: 0, offset: 0, prefixLen: 0, prefixHash: '',
        committedMsgs: emptyMsgs, msgs: emptyMsgs,
      });
      clearDataWarning(boardPath);
      return emptyMsgs;
    }

    const { inodeChanged, shrunk, sameSizeMtimeChanged } = classify({ size, mtimeMs, ino, dev });
    let canAppend = Boolean(
      entry && !inodeChanged && !shrunk && !sameSizeMtimeChanged && size > entry.size && entry.offset > 0
    );
    if (canAppend && entry.prefixLen > 0 && readPrefixFingerprint(fd, entry.prefixLen) !== entry.prefixHash) {
      canAppend = false;
    }

    const committedMsgs = canAppend ? entry.committedMsgs : [];
    const tailMsgs = [];
    const pushIfSeq = (buf, out) => {
      const m = parseJsonObjectLineBuf(buf);
      if (m && typeof m.seq === 'number') out.push(m);
    };
    const startOffset = canAppend ? entry.offset : 0;
    const committedOffset = scanJsonLinesFromOffsetSync(
      fd,
      startOffset,
      size,
      (lineBuf) => pushIfSeq(lineBuf, committedMsgs),
      (tailBuf) => pushIfSeq(tailBuf, tailMsgs)
    );

    let prefixLen = canAppend ? entry.prefixLen : 0;
    let prefixHash = canAppend ? entry.prefixHash : '';
    if (committedOffset > prefixLen && prefixLen < 256) {
      prefixLen = Math.min(256, committedOffset);
      prefixHash = readPrefixFingerprint(fd, prefixLen);
    }

    const msgs = tailMsgs.length > 0 ? [...committedMsgs, ...tailMsgs] : committedMsgs.slice();
    boardParsedCache.set(boardPath, {
      ino,
      dev,
      mtimeMs,
      size,
      offset: committedOffset,
      prefixLen,
      prefixHash,
      committedMsgs,
      msgs,
    });
    clearDataWarning(boardPath);
    return msgs;
  } catch (err) {
    const code = err?.code || '';
    recordBoardPathError(boardPath, code || err?.message || 'unknown error', code === 'ENOENT' || code === 'ENOTDIR');
    return [];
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

export const LIVE_REPO_SWARM_ID = '__live_repo__';
export const LOCAL_BOARD_RECENCY_MS = 60 * 60 * 1000;

const RETIREMENT_POST_RE =
  /^\s*\[(?:done|retired|complete|completed|closed)\]\b|\b(?:session|swarm|wave)\s+retired\b|\ball\s+waves?\s+complete(?:d)?\s+and\s+retired\b|\bwork\s+moved\s+to\s+new\b/i;

export function classifySwarmLiveness({
  memberMap = {},
  boardMsgs = [],
  appData = null,
  isLocalBoard = false,
  isShadowed = false,
  repoRoot = '',
  nowMs = Date.now(),
  localRecencyMs = LOCAL_BOARD_RECENCY_MS,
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
  let latestLocalActivityMs = 0;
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
        if (tMs > latestLocalActivityMs) latestLocalActivityMs = tMs;
      } else if (RETIREMENT_POST_RE.test(text)) {
        latestRetirement = { seq: msg.seq, timeMs: tMs, text: oneLine(text, 160) };
      } else if (tMs > latestLocalActivityMs) {
        latestLocalActivityMs = tMs;
      }
    } else if (author) {
      if (msg.seq >= latestWorkerActivitySeq) latestWorkerActivitySeq = msg.seq;
      if (tMs > latestWorkerActivityMs) latestWorkerActivityMs = tMs;
      if (tMs > latestLocalActivityMs) latestLocalActivityMs = tMs;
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
    const hasLiveWorkers = liveWorkerCount >= 1 && !onlyMonitorLeftAfterReap;
    const hasRecentLocalActivity =
      latestLocalActivityMs > 0 && nowMs - latestLocalActivityMs <= localRecencyMs;
    isLive = !isShadowed && !retiredAfterLastWorker && (hasLiveWorkers || hasRecentLocalActivity);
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
export function projectRootOfFolder(rawPath, opts = {}) {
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
export function fetchConversationMetadataFromHost(convId) {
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
function getPluginFolders() {
  if (!pluginFolders) {
    pluginFolders = new Set([PLUGIN_ROOT, safeRealpath(PLUGIN_ROOT), resolveMainGitRoot(PLUGIN_ROOT) || PLUGIN_ROOT]);
  }
  return pluginFolders;
}

function projectRootFromText(rawPath, opts = {}) {
  const cleaned = cleanCandidateFsPath(rawPath);
  if (!cleaned) return '';
  if (opts?.mustExist && (!isAbsolute(cleaned) || !existsSync(resolve(cleaned)))) return '';
  const root = resolveMainGitRoot(cleaned, opts);
  if (!root) return '';
  if (getPluginFolders().has(root)) return '';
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
  const statedWorkFolderPaths = new Set();
  // A message that states the work folder outright is believed first. A stated work
  // folder that no longer exists names no project and is never walked up in the general pass.
  for (let i = boardMsgs.length - 1; i >= 0; i--) {
    const txt = String(boardMsgs[i]?.text || '');
    for (const re of STATED_WORK_PRIORITY_PATTERNS) {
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

  for (let i = boardMsgs.length - 1; i >= 0; i--) {
    const txt = String(boardMsgs[i]?.text || '');
    GENERAL_ABS_PATH_RE.lastIndex = 0;
    let m;
    while ((m = GENERAL_ABS_PATH_RE.exec(txt)) !== null) {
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

function collectNativeSwarmStatedWorkPaths({ id = '', appData = null, memberMap = {}, boardMsgs = [] } = {}) {
  const seen = new Set();
  const out = [];
  const add = (p) => {
    if (p && !seen.has(p)) {
      seen.add(p);
      out.push(p);
    }
  };
  for (const p of extractStatedWorkPathsFromBoardMsgs(boardMsgs)) add(p);
  if (appData && id && ID_RE.test(id)) {
    for (const p of extractStatedWorkPathsFromTranscript(summarizeTranscript(appData, id))) add(p);
  }
  const memberEntries = Object.values(memberMap || {});
  for (let i = 0; i < Math.min(memberEntries.length, 16); i++) {
    const conv = memberEntries[i]?.conversation_id || '';
    if (!appData || !conv || conv === id || !ID_RE.test(conv)) continue;
    const tr = summarizeTranscript(appData, conv, { killed: Boolean(memberEntries[i]?.killed) });
    for (const p of extractStatedWorkPathsFromTranscript(tr)) add(p);
  }
  return out;
}

function evaluateSwarmStatedPaths(swarm, projectRoot, { appDataDirs = null, extraPaths = null } = {}) {
  if (!swarm || !projectRoot) return { hasStatedWorkPath: false, matchesProject: false, workingElsewhere: false };
  const stated = [
    ...(Array.isArray(swarm.statedWorkPaths) ? swarm.statedWorkPaths : []),
    ...(Array.isArray(extraPaths) ? extraPaths : []),
  ];
  if (stated.length === 0) return { hasStatedWorkPath: false, matchesProject: false, workingElsewhere: false };
  const pathOpts = appDataDirs ? { appDataDirs } : swarm.appData ? { appDataDirs: [swarm.appData] } : {};
  return evaluateStatedWorkPathsForProject(stated, projectRoot, {
    appDataDirs: pathOpts.appDataDirs || null,
    pluginDirs: [...getPluginFolders()],
    resolveGitRoot: (cand) => resolveMainGitRoot(cand, pathOpts),
  });
}

export const isSwarmWorkingOutsideProject = (swarm, projectRoot, opts) =>
  evaluateSwarmStatedPaths(swarm, projectRoot, opts).workingElsewhere;

export const swarmStatesPathInProject = (swarm, projectRoot, opts) =>
  evaluateSwarmStatedPaths(swarm, projectRoot, opts).matchesProject;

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
  // The coordinator's and workers' transcripts are part of the key: a working folder can
  // first show up in a transcript with members.json and board.jsonl unchanged.
  const ts = id && appData ? statOf(join(appData, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl')) : { mtime: 0, size: -1 };
  const memberEntries = Object.values(memberMap || {});
  const workerTrStamps = [];
  for (let i = 0; i < Math.min(memberEntries.length, 16); i++) {
    const conv = memberEntries[i]?.conversation_id || '';
    if (!appData || !conv || conv === id || !ID_RE.test(conv)) continue;
    const ws = statOf(join(appData, 'brain', conv, '.system_generated', 'logs', 'transcript.jsonl'));
    workerTrStamps.push(`${conv}:${ws.mtime}:${ws.size}`);
  }
  const cacheKey = `${ms.mtime}:${ms.size}:${bs.mtime}:${bs.size}:${ts.mtime}:${ts.size}:${workerTrStamps.join(',')}`;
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
  const statedWorkPaths = repoRoot
    ? []
    : collectNativeSwarmStatedWorkPaths({ id, appData, memberMap, boardMsgs });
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
    statedWorkPaths,
    ...liveness,
  };
  swarmSummaryCache.set(sdir, { key: cacheKey, data });
  return data;
}

export function inferRepoRootFromSwarm(swarm, boardMsgs, enrichedMembers = {}, opts = {}) {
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
export const learnedSwarmRepoRoots = new Map();
// Last valid project folder resolved for each native swarm in this board process, kept in
// memory only so a swarm keeps its project if its newest/only stated work folder is deleted.
export const rememberedSwarmRepoRoots = new Map();
const inferredSwarmRepoRoots = new Set();

// Fills in the project of a swarm whose messages and transcripts name none, from what the
// host knows about its coordinator's conversation (the swarm's id) or, failing that, a
// folder learned or remembered in memory for that swarm. Only live swarms, the swarm asked
// for and the swarm of the conversation are looked up, so other ended swarms cost no host calls.
export function withHostProjects(swarms, lookup, alsoIds = [], { appDataDirs = null } = {}) {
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
      inferredSwarmRepoRoots.add(s.id);
      return s;
    }
    const wanted = alsoIds.includes(s.id) || (s.isLive !== false && !s.isArchived);
    if (lookup && wanted) {
      const info = lookup.get(s.id);
      if (info?.known) {
        if (isSwarmWorkingOutsideProject(s, info.folderRoot, pathOpts)) {
          learnedSwarmRepoRoots.delete(s.id);
          if (!inferredSwarmRepoRoots.has(s.id)) rememberedSwarmRepoRoots.delete(s.id);
          return {
            ...s,
            repoRoot: '',
            repoSlug: '',
            workingElsewhere: true,
          };
        }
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
      if (isSwarmWorkingOutsideProject(s, validLearned, pathOpts)) {
        learnedSwarmRepoRoots.delete(s.id);
        return { ...s, repoRoot: '', repoSlug: '', workingElsewhere: true };
      }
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
      if (!inferredSwarmRepoRoots.has(s.id) && isSwarmWorkingOutsideProject(s, validRemembered, pathOpts)) {
        rememberedSwarmRepoRoots.delete(s.id);
        return { ...s, repoRoot: '', repoSlug: '', workingElsewhere: true };
      }
      return {
        ...s,
        repoRoot: validRemembered,
        repoSlug: readLocalRepoMetadataSync(validRemembered).repoSlug || '',
        _rememberedRepoRoot: true,
      };
    }
    if (remembered) {
      rememberedSwarmRepoRoots.delete(s.id);
      inferredSwarmRepoRoots.delete(s.id);
    }
    return s;
  });
  return dropShadowedLocalBoards(placed);
}

const LIST_SWARMS_TTL_MS = 5000;
export const listSwarmsCache = new Map();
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
          statedWorkPaths: summary.statedWorkPaths || [],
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

export function swarmMatchesRepo(s, repoRoot, repoSlug = '') {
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
  if (requestedSwarmId === LIVE_REPO_SWARM_ID) return null;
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
    if (convMatchedSwarm?.workingElsewhere) convMatchedSwarm = null;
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
  const live = swarms.filter((s) => isLive(s) && !s.workingElsewhere);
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
export function cloneNameConflict(swarms, currentConvId, convInfo) {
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
export function swarmsForPage(swarms, repoRoot, repoSlug, activeSwarmId = '') {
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

export function getActiveConversationLookup() {
  return activeConversationLookup;
}

export function invalidateDiscoveryCaches() {
  listSwarmsCache.clear();
  nativeBrainScanCache = { ts: 0, appDataSig: '', found: [], nonSwarmRecent: [] };
}

registerStateInvalidator(invalidateDiscoveryCaches);
registerSwarmLister(() => withHostProjects(listSwarms(), activeConversationLookup));
