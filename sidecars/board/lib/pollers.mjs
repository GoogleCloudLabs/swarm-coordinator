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
 * Background pollers, GitHub REST cache, and Language Server quota RPC helpers.
 */

import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { basename, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { PLUGIN_ROOT, runtimeStateDir } from './runtime.mjs';
import { groupQuotaPools } from './models.mjs';
import { readLocalRepoMetadataSync } from './discovery.mjs';
import {
  extractExplicitClosingIssues,
  extractMergedPrIssues,
  isRealTicketTitle,
} from './gates.mjs';
import { shapeHostCapacity } from './up_next.mjs';

export const BUNDLED_COORD_CLI = join(PLUGIN_ROOT, 'skills', 'coordinator', 'scripts', 'coord_cli.py');

// The agent runtime retries a failed model call on its own, and logs each failed attempt
// as an error step while it waits to try again. For this long, a trailing error on a member
// the runtime still reports as working is treated as a retry in flight, not a halt.
export const RETRY_ERROR_GRACE_MS = 180_000;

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

export const quotaCache = { updatedAt: 0, inFlight: false, pools: [], models: [] };
const repoCaches = new Map(); // repoRoot -> { info, prs, mergedPrs, worktrees, issues, backlog, tombstones, sync }
const wtFilesCache = new Map(); // `${wtPath}::${baseBranch}` -> { updatedAt, inFlight, files }

export function getRepoCache(repoRoot) {
  // With no project the cache is empty and tied to no folder.
  const key = repoRoot || '';
  if (!repoCaches.has(key)) {
    const persisted = key ? readGhMetaCache(key) : {};
    repoCaches.set(key, {
      info: { updatedAt: 0, inFlight: false, generation: 0, data: readLocalRepoMetadataSync(key) },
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

export async function refreshQuota(force = false) {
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

export function refreshRepoInfoFromDisk(repoRoot) {
  const rc = getRepoCache(repoRoot);
  rc.info.generation = (rc.info.generation || 0) + 1;
  rc.info.data = readLocalRepoMetadataSync(repoRoot);
  rc.info.updatedAt = Date.now();
  return rc.info.data;
}

export async function refreshRepoInfo(repoRoot, force = false) {
  const rc = getRepoCache(repoRoot);
  const viewOnly = refreshIsViewOnly(rc, repoRoot);
  const now = Date.now();
  if (!force && (rc.info.inFlight || now - rc.info.updatedAt < 60000)) return;
  if (!existsSync(BUNDLED_COORD_CLI) || !existsSync(repoRoot)) return;
  const startGen = rc.info.generation || 0;
  rc.info.inFlight = true;
  try {
    const info = await runExecJson(
      'python3',
      [BUNDLED_COORD_CLI, '--repo-dir', repoRoot, 'info', '--json'],
      10000,
      repoRoot,
      cliEnvFor(viewOnly)
    );
    if ((rc.info.generation || 0) !== startGen) {
      // Settings changed on disk while `coord_cli.py info` was running; preserve newer local metadata
      // and only merge non-config runtime fields if present.
      if (info && typeof info === 'object') {
        rc.info.data = {
          ...rc.info.data,
          pitfallsPath: info.pitfalls_path || rc.info.data.pitfallsPath || null,
          hostCapacity:
            info.host_capacity && typeof info.host_capacity === 'object'
              ? shapeHostCapacity(info.host_capacity)
              : rc.info.data.hostCapacity || null,
        };
      }
      rc.info.updatedAt = Date.now();
      return;
    }
    if (info && typeof info === 'object') {
      const parsedSettle =
        info.settle_seconds !== undefined &&
        info.settle_seconds !== null &&
        Number.isFinite(Number(info.settle_seconds))
          ? Math.max(0, Math.trunc(Number(info.settle_seconds)))
          : rc.info.data.settleSeconds;
      const nextInfo = { ...rc.info.data };
      delete nextInfo.overlappingTickets;
      rc.info.data = {
        ...nextInfo,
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
            : Boolean(rc.info.data.autoMerge ?? false),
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
        ...(info.overlapping_tickets === 'together' ? { overlappingTickets: 'together' } : {}),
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

export function triggerWorktreeFilesRefresh(wtPath, baseBranch = 'main') {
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

export function kickRepoRefresh(repoRoot, force = false) {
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
