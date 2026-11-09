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
 * - Records deduplicated gate/bounce/escape transitions to <sidecar_data>/ledger.jsonl
 * - Serves Showcase Mode (?demo=1) from demo_fixtures.mjs for zero-setup demos
 */

import { execFile } from 'node:child_process';
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  DEMO_HUMAN_ESCAPES,
  DEMO_LEDGER_RECORDS,
  DEMO_REPO_INFO,
  buildDemoState,
} from './demo_fixtures.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PLUGIN_ROOT = resolve(__dirname, '..', '..');
const HOME = homedir();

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
const MERGED_LIST_HEAD_RE = /\bMERGED\s+(?=[Pp][Rr]s?\s+#?\d+\b)/g;
const MERGED_LIST_ITEM_RE =
  /\s*(?:,\s*(?:and\s+)?|and\s+)?(?:[Pp][Rr]s?\s+#?|#)(\d+)(?:\s*\([^)]*\))?/y;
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

const ORIGIN_RULE_TEMPLATES = {
  SPEC: (area, issues) =>
    `In ${area}, verify ambiguous edge-case outcomes explicitly in Gate 1 AC1..ACk before coding (seen in ${issues.map((i) => `#${i}`).join(', ')}).`,
  PLAN: (area, issues) =>
    `In ${area}, enumerate every shared caller and contract file in Gate 1 before implementation (seen in ${issues.map((i) => `#${i}`).join(', ')}).`,
  WEAK_TESTS: (area, issues) =>
    `In ${area}, assert exact boundary, negative, and replay/concurrency inputs at the public seam in Gate 2 red tests (seen in ${issues.map((i) => `#${i}`).join(', ')}).`,
  CODE_BUG: (area, issues) =>
    `In ${area}, audit rounding, null/empty inputs, and state-transition invariants before opening Draft PRs (seen in ${issues.map((i) => `#${i}`).join(', ')}).`,
  INFRA: (area, issues) =>
    `In ${area}, run the full local gate command and verify lockfile/environment parity before pushing (seen in ${issues.map((i) => `#${i}`).join(', ')}).`,
};

const GATE_LABELS = {
  1: '1. Scope & Plan',
  2: '2. Red Tests & Audit',
  3: '3. Build & Local CI',
  4: '4. Adversarial & Bounce',
  5: '5. Ready & 5m Settle',
};

const TRANSCRIPT_TAIL_BYTES = 131072; // 128 KiB tail per worker transcript
const STALL_MS = 10 * 60 * 1000;

// ---------------------------------------------------------------------------
// AppData, Sidecar Storage & Operator State Persistence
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

  const out = [];
  for (const c of candidates) {
    if (!out.includes(c) && existsSync(join(c, 'brain'))) {
      out.push(c);
    }
  }
  return out;
}

function getSidecarDataDir() {
  if (process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR) {
    try {
      mkdirSync(process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR, { recursive: true });
    } catch {
      // ignore
    }
    return process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  }
  const appDirs = findAppDataDirs();
  const hostBase = appDirs[0] || join(HOME, '.gemini', 'antigravity');
  const dir = join(hostBase, 'sidecar_data', 'swarm-coordinator', 'data');
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    // ignore
  }
  return dir;
}

function getOperatorStatePath() {
  return join(getSidecarDataDir(), 'operator_state.json');
}

function loadOperatorState() {
  try {
    const p = getOperatorStatePath();
    if (!existsSync(p)) {
      return { pausedIssues: {}, dismissedEscalations: {}, promotedPitfalls: {} };
    }
    const parsed = JSON.parse(readFileSync(p, 'utf-8'));
    return {
      pausedIssues: parsed?.pausedIssues || {},
      dismissedEscalations: parsed?.dismissedEscalations || {},
      promotedPitfalls: parsed?.promotedPitfalls || {},
    };
  } catch {
    return { pausedIssues: {}, dismissedEscalations: {}, promotedPitfalls: {} };
  }
}

function saveOperatorState(st) {
  try {
    writeFileSync(getOperatorStatePath(), JSON.stringify(st, null, 2), 'utf-8');
  } catch {
    // ignore
  }
}

let operatorState = loadOperatorState();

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

export function classifyModelFamily(rawModelOrLabel) {
  const raw = String(rawModelOrLabel || '').trim();
  if (!raw) {
    return { idPrefix: 'other', family: 'Other', vendor: 'other', tier: 'standard' };
  }
  const tier = /lite|haiku|mini|nano/i.test(raw)
    ? 'lite'
    : /flash/i.test(raw)
    ? 'flash'
    : /opus|pro|ultra|sonnet|high|thinking/i.test(raw)
    ? 'frontier'
    : 'standard';

  if (/claude|anthropic|opus|sonnet|haiku/i.test(raw)) {
    return { idPrefix: 'claude', family: 'Claude', vendor: 'anthropic', tier };
  }
  if (/flash/i.test(raw)) {
    return { idPrefix: 'gemini-flash', family: 'Gemini Flash', vendor: 'google', tier };
  }
  if (/gemini|pro|ultra/i.test(raw)) {
    return { idPrefix: 'gemini-pro', family: 'Gemini Pro', vendor: 'google', tier };
  }
  if (/gpt|openai|\bo[134]\b/i.test(raw)) {
    return { idPrefix: 'openai', family: 'OpenAI', vendor: 'openai', tier };
  }
  const cleaned = raw.replace(/\([^)]*\)/g, '').trim().split(/\s+/).slice(0, 2).join(' ') || 'Custom';
  return {
    idPrefix: slugifyModelLabel(cleaned) || 'custom',
    family: cleaned,
    vendor: 'other',
    tier,
  };
}

export function coarseModelFamily(rawFamOrModel) {
  const raw = String(rawFamOrModel || '').trim();
  if (!raw || /^unknown$/i.test(raw)) return 'Unknown';
  if (/claude|anthropic|opus|sonnet|haiku/i.test(raw)) return 'Claude';
  if (/gemini|flash|\bpro\b|ultra/i.test(raw)) return 'Gemini';
  if (/gpt|openai|\bo[134]\b/i.test(raw)) return 'OpenAI';
  return raw;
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

export function groupQuotaPools(clientModelConfigs = [], catalogModels = null) {
  const configs = Array.isArray(clientModelConfigs) ? clientModelConfigs : [];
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
    const pct = remFrac !== null ? Math.round(remFrac * 100) : null;
    const resetTime = cfg?.quotaInfo?.resetTime || null;

    const groupKey = `${info.idPrefix}::${resetTime || 'shared'}`;
    if (!buckets.has(groupKey)) {
      buckets.set(groupKey, {
        idPrefix: info.idPrefix,
        family: info.family,
        pct,
        resetTime,
        labels: [],
      });
    }
    const b = buckets.get(groupKey);
    if (label) b.labels.push(label);
    if (pct !== null) {
      b.pct = b.pct === null ? pct : Math.min(b.pct, pct);
    }

    const mappedCatalogIds = catalogByEnum.get(rawSlug);
    if (mappedCatalogIds && mappedCatalogIds.length > 0) {
      for (const catId of mappedCatalogIds) {
        if (seenSlugs.has(catId)) continue;
        seenSlugs.add(catId);
        const catInfo = classifyModelFamily(`${catId} ${label}`);
        models.push({
          slug: catId,
          label: mappedCatalogIds.length > 1 ? `${label || catId} (${catId})` : label || catId,
          pct,
          family: catInfo.family,
          tier: catInfo.tier,
        });
      }
    } else if (rawSlug && !seenSlugs.has(rawSlug)) {
      seenSlugs.add(rawSlug);
      models.push({
        slug: rawSlug,
        label: label || rawSlug,
        pct,
        family: info.family,
        tier: info.tier,
      });
    }
  }

  // Count how many distinct reset buckets exist per family so multi-pool families get clear titles
  const familyCounts = new Map();
  for (const b of buckets.values()) {
    familyCounts.set(b.family, (familyCounts.get(b.family) || 0) + 1);
  }
  const familyIndex = new Map();
  const pools = [];
  for (const b of buckets.values()) {
    const totalForFamily = familyCounts.get(b.family) || 1;
    const idx = (familyIndex.get(b.family) || 0) + 1;
    familyIndex.set(b.family, idx);
    const id = totalForFamily > 1 ? `${b.idPrefix}-${idx}` : b.idPrefix;
    const title = totalForFamily > 1 ? `${b.family} Pool #${idx}` : `${b.family} Pool`;
    pools.push({
      id,
      title,
      family: b.family,
      pct: b.pct,
      resetTime: b.resetTime,
      modelCount: b.labels.length,
      hint: defaultPoolHint(b.family),
    });
  }

  for (const fallback of [
    { slug: 'auto', label: 'Host Default (auto)', family: 'Gemini Pro', tier: 'frontier' },
    { slug: 'pro', label: 'Frontier Pro Alias (pro)', family: 'Gemini Pro', tier: 'frontier' },
    { slug: 'flash', label: 'Fast Tier Alias (flash)', family: 'Gemini Flash', tier: 'flash' },
  ]) {
    if (!seenSlugs.has(fallback.slug)) {
      models.push({ ...fallback, pct: null });
    }
  }

  return { pools, models };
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

function resolveMainGitRoot(startPath) {
  if (!startPath) return null;
  let cur = resolve(startPath);
  for (let depth = 0; depth < 12; depth++) {
    const dotGit = join(cur, '.git');
    if (existsSync(dotGit)) {
      try {
        const st = statSync(dotGit);
        if (st.isDirectory()) return safeRealpath(cur);
        if (st.isFile()) {
          const content = readFileSync(dotGit, 'utf-8').trim();
          const m = /^gitdir:\s*(.+)$/i.exec(content);
          if (m) {
            const gitDir = isAbsolute(m[1]) ? m[1] : resolve(cur, m[1]);
            // Worktree gitdir points to <mainRepo>/.git/worktrees/<name>
            const worktreesMarker = `${join('.git', 'worktrees')}`;
            const idx = gitDir.indexOf(worktreesMarker);
            if (idx > 0) {
              return safeRealpath(gitDir.slice(0, idx - 1));
            }
          }
          return safeRealpath(cur);
        }
      } catch {
        return safeRealpath(cur);
      }
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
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

  const sshMatch = /^(?:ssh:\/\/)?git@([^/:]+)[:/](.+)$/.exec(trimmed);
  const httpsMatch = /^https?:\/\/([^/]+)\/(.+)$/.exec(trimmed);
  if (sshMatch) {
    host = sshMatch[1];
    pathPart = sshMatch[2];
  } else if (httpsMatch) {
    host = httpsMatch[1];
    pathPart = httpsMatch[2];
  } else {
    pathPart = trimmed;
  }

  pathPart = pathPart.replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '');
  const segs = pathPart.split('/').filter(Boolean);
  const name = segs.pop() || fallbackName;
  const owner = segs.join('/') || 'local';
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

function readLocalRepoMetadataSync(repoRoot) {
  const root = repoRoot || PLUGIN_ROOT;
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
    return { mtime: s.mtimeMs, size: s.size };
  } catch {
    return { mtime: 0, size: -1 };
  }
}

const fileCache = new Map();
function readCached(p, maxBytes = 8 * 1024 * 1024) {
  const s = statOf(p);
  if (s.size < 0 || s.size > maxBytes) return { text: null, ...s };
  const key = `${s.mtime}:${s.size}`;
  const hit = fileCache.get(p);
  if (hit && hit.key === key) return { text: hit.text, ...s };
  try {
    const text = readFileSync(p, 'utf-8');
    fileCache.set(p, { key, text });
    return { text, ...s };
  } catch {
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
  const out = String(s || '')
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
  let askedQuestion = false;
  let quotaError = false;
  let errorReason = '';
  let hintedPath = '';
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
          if (!hintedPath && candidatePath.startsWith('/')) {
            hintedPath = candidatePath;
          }
          const label = describeToolCall(tc);
          if (tc.name === 'ask_question') askedQuestion = true;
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

    const tailSlice = lastPlannerIdx >= 0 ? safeSteps.slice(lastPlannerIdx + 1) : safeSteps;
    let lastErrMsgIdx = -1;
    let lastUserInputIdx = -1;
    for (let i = 0; i < tailSlice.length; i++) {
      const x = tailSlice[i];
      if (x.type === 'ERROR_MESSAGE' && (x.error || x.content)) {
        lastErrMsgIdx = i;
      } else if (x.type === 'USER_INPUT') {
        lastUserInputIdx = i;
      }
    }

    if (lastErrMsgIdx >= 0 && lastErrMsgIdx > lastUserInputIdx) {
      let lastToolError = '';
      for (let i = Math.max(0, lastUserInputIdx + 1); i < lastErrMsgIdx; i++) {
        const x = tailSlice[i];
        if (x.status === 'ERROR' && x.type !== 'ERROR_MESSAGE' && (x.content || x.error)) {
          lastToolError = cleanTranscriptError(x.content || x.error);
        }
      }
      const apiErr = cleanTranscriptError(
        tailSlice[lastErrMsgIdx].error || tailSlice[lastErrMsgIdx].content
      );
      errorReason = lastToolError ? `${apiErr} (after tool error: ${lastToolError})` : apiErr;
      runState = 'error';
      parkedInSwarmWait = false;
      lastActivity = `⚠ ${oneLine(errorReason, 130)}`;
      quotaError = QUOTA_ERR_RE.test(errorReason);
    } else if (lastUserInputIdx >= 0) {
      runState = 'working';
      parkedInSwarmWait = false;
      lastActivity = 'Thinking…';
    } else if (lastPlannerIdx >= 0) {
      const pr = safeSteps[lastPlannerIdx];
      const tcs = Array.isArray(pr.tool_calls) ? pr.tool_calls : [];
      lastPlannerContent = typeof pr.content === 'string' ? pr.content.trim() : '';
      if (tcs.length === 0) {
        runState = 'waiting';
        lastActivity = oneLine(lastPlannerContent || thinkingHeading(pr.thinking), 100);
      } else {
        const hasSwarmWait = tcs.some((tc) => tc.name === 'swarm_wait');
        const toolSteps = tailSlice.filter(
          (x) => x.type !== 'ERROR_MESSAGE' && x.type !== 'USER_INPUT'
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
    askedQuestion,
    quotaError,
    errorReason,
    hintedPath,
    tail: recentTail.slice(-8),
  };
}

const transcriptCache = new Map();
function summarizeTranscript(appData, conv) {
  if (!appData || !conv || !ID_RE.test(conv)) return null;
  const p = join(appData, 'brain', conv, '.system_generated', 'logs', 'transcript.jsonl');
  const s = statOf(p);
  if (s.size < 0) return null;
  const key = `${s.mtime}:${s.size}`;
  const hit = transcriptCache.get(p);
  if (hit && hit.key === key) return hit.data;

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

  const data = summarizeTranscriptSteps(steps, s.mtime);
  transcriptCache.set(p, { key, data });
  return data;
}

// ---------------------------------------------------------------------------
// Swarm & Local Fallback Board Discovery
// ---------------------------------------------------------------------------

function parseBoardJsonlFile(boardPath) {
  const raw = readCached(boardPath).text || '';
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
  return msgs;
}

function inferRepoRootFromSwarm(swarm, boardMsgs, enrichedMembers = {}) {
  if (process.env.COORDINATOR_TARGET_REPO) {
    const envRoot = resolveMainGitRoot(process.env.COORDINATOR_TARGET_REPO);
    if (envRoot) return envRoot;
  }
  if (swarm?.repoRoot) {
    const explicit = resolveMainGitRoot(swarm.repoRoot);
    if (explicit) return explicit;
  }

  const pathPatterns = [
    /WORKSPACE_PATH:\s*([^\s"'`]+)/g,
    /--repo-dir[=\s]+([^\s"'`]+)/g,
    /(\/[^\s"'`):]+?\/\.coord-worktrees\/[^\s"'`):]+)/g,
  ];

  for (let i = boardMsgs.length - 1; i >= 0; i--) {
    const txt = String(boardMsgs[i]?.text || '');
    for (const re of pathPatterns) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(txt)) !== null) {
        const root = resolveMainGitRoot(m[1]);
        if (root && root !== PLUGIN_ROOT) return root;
      }
    }
  }

  for (const mem of Object.values(enrichedMembers)) {
    const hp = mem?.tr?.hintedPath;
    if (hp) {
      const root = resolveMainGitRoot(hp);
      if (root && root !== PLUGIN_ROOT) return root;
    }
  }

  return resolveMainGitRoot(process.cwd()) || PLUGIN_ROOT;
}

function listSwarms(currentConvId = '', explicitRepoDir = '') {
  const found = [];
  const seen = new Set();
  const transcriptRepoCandidates = [];

  for (const appData of findAppDataDirs()) {
    let entries = [];
    try {
      entries = readdirSync(join(appData, 'brain'));
    } catch {
      continue;
    }

    if (currentConvId && ID_RE.test(currentConvId)) {
      const tr = summarizeTranscript(appData, currentConvId);
      if (tr?.hintedPath) {
        transcriptRepoCandidates.push(resolveMainGitRoot(tr.hintedPath));
      }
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
      found.push({
        id,
        isLocalBoard: false,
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
      if (tr?.hintedPath) {
        transcriptRepoCandidates.push(resolveMainGitRoot(tr.hintedPath));
      }
    }
  }

  // Also discover local fallback boards (<repo>/.agents/coordinator/runtime/board.jsonl)
  const localRepoCandidates = [];
  if (explicitRepoDir) {
    localRepoCandidates.push(resolveMainGitRoot(explicitRepoDir));
  }
  if (process.env.COORDINATOR_TARGET_REPO) {
    localRepoCandidates.push(resolveMainGitRoot(process.env.COORDINATOR_TARGET_REPO));
  }
  localRepoCandidates.push(...transcriptRepoCandidates);
  localRepoCandidates.push(resolveMainGitRoot(process.cwd()));

  for (const repoRoot of localRepoCandidates) {
    if (!repoRoot) continue;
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
    const localId = `local-${basename(repoRoot)}`;
    if (seen.has(localId)) continue;
    seen.add(localId);
    const bs = statOf(localBoardPath);
    const ts = statOf(localTransitionsPath);
    const as = statOf(localArchivePath);
    const ms = statOf(localMembersPath);
    const meta = readLocalRepoMetadataSync(repoRoot);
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
    found.push({
      id: localId,
      isLocalBoard: true,
      repoRoot,
      appData: findAppDataDirs()[0] || null,
      swarmDir: dirname(localBoardPath),
      boardPath: localBoardPath,
      title: localTitle,
      members: localMemberMap,
      memberCount: Object.keys(localMemberMap).length,
      updatedAt: Math.max(bs.mtime, ts.mtime, as.mtime, ms.mtime, 0),
    });
  }

  found.sort((a, b) => b.updatedAt - a.updatedAt);
  return found;
}

function resolveConvHintedRepo(currentConvId) {
  if (!currentConvId || !ID_RE.test(currentConvId)) return '';
  for (const appData of findAppDataDirs()) {
    const tr = summarizeTranscript(appData, currentConvId);
    if (tr?.hintedPath) {
      const root = resolveMainGitRoot(tr.hintedPath);
      if (root) return root;
    }
  }
  return '';
}

function selectSwarm(swarms, requestedSwarmId, currentConvId, explicitRepoRoot = '') {
  if (!swarms.length) return null;
  if (requestedSwarmId) {
    const hit = swarms.find((s) => s.id === requestedSwarmId);
    if (hit) return hit;
  }
  if (explicitRepoRoot) {
    const explicitHit = swarms.find((s) => s.repoRoot === explicitRepoRoot);
    if (explicitHit) return explicitHit;
  }
  if (currentConvId && ID_RE.test(currentConvId)) {
    const asCoord = swarms.find((s) => s.id === currentConvId);
    if (asCoord) return asCoord;
    for (const s of swarms) {
      for (const m of Object.values(s.members)) {
        if (m?.conversation_id === currentConvId) return s;
      }
    }
    const hintedRepo = resolveConvHintedRepo(currentConvId);
    if (hintedRepo) {
      const localMatch = swarms.find((s) => s.isLocalBoard && s.repoRoot === hintedRepo);
      if (localMatch) return localMatch;
    }
  }
  return swarms[0];
}

// ---------------------------------------------------------------------------
// Background Pollers: LS Quota + Per-Repo coord_cli.py (info, prs, worktrees) + Issues
// ---------------------------------------------------------------------------

const quotaCache = { updatedAt: 0, inFlight: false, pools: [], models: [] };
const repoCaches = new Map(); // repoRoot -> { info, prs, worktrees, issues }
const wtFilesCache = new Map(); // `${wtPath}::${baseBranch}` -> { updatedAt, inFlight, files }

function getRepoCache(repoRoot) {
  const key = repoRoot || PLUGIN_ROOT;
  if (!repoCaches.has(key)) {
    repoCaches.set(key, {
      info: { updatedAt: 0, inFlight: false, data: readLocalRepoMetadataSync(key) },
      prs: { updatedAt: 0, inFlight: false, list: [], error: null },
      worktrees: {
        updatedAt: 0,
        inFlight: false,
        summary: { active: 0, safeToRemove: 0, dirty: 0, items: [] },
      },
      issues: { updatedAt: 0, inFlight: false, map: {} },
      backlog: { updatedAt: 0, inFlight: false, data: null },
    });
  }
  return repoCaches.get(key);
}

function runExecJson(cmd, args, timeoutMs = 20000, cwd = PLUGIN_ROOT) {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      cmd,
      args,
      { cwd, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 },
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

function callLsRpc(method, bodyObj = {}) {
  const addr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!addr || !csrf) return Promise.resolve(null);
  const [host, portStr] = addr.split(':');
  const payload = JSON.stringify(bodyObj);
  return new Promise((resolvePromise) => {
    const req = httpRequest(
      {
        hostname: host || '127.0.0.1',
        port: Number(portStr) || 5387,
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
    const [resp, availResp] = await Promise.all([
      callLsRpc('GetCascadeModelConfigData', {}),
      callLsRpc('GetAvailableModels', {}),
    ]);
    const configs = Array.isArray(resp?.clientModelConfigs) ? resp.clientModelConfigs : [];
    const catalogModels =
      availResp?.response?.models && typeof availResp.response.models === 'object'
        ? availResp.response.models
        : null;
    if (configs.length > 0) {
      const grouped = groupQuotaPools(configs, catalogModels);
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
  const now = Date.now();
  if (!force && (rc.info.inFlight || now - rc.info.updatedAt < 60000)) return;
  if (!existsSync(BUNDLED_COORD_CLI) || !existsSync(repoRoot)) return;
  rc.info.inFlight = true;
  try {
    const info = await runExecJson(
      'python3',
      [BUNDLED_COORD_CLI, '--repo-dir', repoRoot, 'info', '--json'],
      10000,
      repoRoot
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
      };
    }
    rc.info.updatedAt = Date.now();
  } catch {
    rc.info.updatedAt = Date.now();
  } finally {
    rc.info.inFlight = false;
  }
}

async function refreshPrs(repoRoot, force = false) {
  const rc = getRepoCache(repoRoot);
  const now = Date.now();
  if (!force && (rc.prs.inFlight || now - rc.prs.updatedAt < 20000)) return;
  if (!existsSync(BUNDLED_COORD_CLI) || !existsSync(repoRoot)) return;
  if (rc.info.data?.deliveryMode === 'local_branch' || rc.info.data?.owner === 'local') return;
  rc.prs.inFlight = true;
  try {
    const list = await runExecJson(
      'python3',
      [BUNDLED_COORD_CLI, '--repo-dir', repoRoot, 'prs', '--json'],
      22000,
      repoRoot
    );
    if (Array.isArray(list)) {
      rc.prs.list = list;
      rc.prs.error = null;
    }
    rc.prs.updatedAt = Date.now();
  } catch (err) {
    rc.prs.error = err.message;
    rc.prs.updatedAt = Date.now();
  } finally {
    rc.prs.inFlight = false;
  }
}

async function refreshWorktrees(repoRoot, force = false) {
  const rc = getRepoCache(repoRoot);
  const now = Date.now();
  if (!force && (rc.worktrees.inFlight || now - rc.worktrees.updatedAt < 25000)) return;
  if (!existsSync(BUNDLED_COORD_CLI) || !existsSync(repoRoot)) return;
  rc.worktrees.inFlight = true;
  try {
    const res = await runExecJson(
      'python3',
      [BUNDLED_COORD_CLI, '--repo-dir', repoRoot, 'worktrees', '--skip-sizes', '--json'],
      20000,
      repoRoot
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

async function refreshIssues(repoRoot, force = false) {
  const rc = getRepoCache(repoRoot);
  const now = Date.now();
  if (!force && (rc.issues.inFlight || now - rc.issues.updatedAt < 45000)) return;
  const meta = rc.info.data;
  if (
    !meta?.ghCli ||
    !meta?.ghRepoArg ||
    meta.owner === 'local' ||
    meta.backlogSource === 'local' ||
    meta.backlogSource === 'command'
  ) {
    return;
  }
  rc.issues.inFlight = true;
  try {
    const list = await runExecJson(
      meta.ghCli,
      [
        'issue',
        'list',
        '-R',
        meta.ghRepoArg,
        '--state',
        'all',
        '--limit',
        '120',
        '--json',
        'number,title,state,labels,url,closedAt',
      ],
      18000,
      repoRoot
    );
    if (Array.isArray(list)) {
      const map = {};
      for (const it of list) {
        const labels = Array.isArray(it.labels) ? it.labels.map((l) => l.name || '') : [];
        map[it.number] = {
          number: it.number,
          title: it.title || `Issue #${it.number}`,
          state: it.state || 'OPEN',
          labels,
          url: it.url ? String(it.url) : '',
          closedAt: it.closedAt ? String(it.closedAt) : '',
        };
      }
      rc.issues.map = map;
    }
    rc.issues.updatedAt = Date.now();
  } catch {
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

async function refreshBacklog(repoRoot, force = false) {
  const rc = getRepoCache(repoRoot);
  const now = Date.now();
  if (!force && (rc.backlog.inFlight || now - rc.backlog.updatedAt < 45000)) return;
  if (!existsSync(BUNDLED_COORD_CLI) || !existsSync(repoRoot)) return;
  rc.backlog.inFlight = true;
  try {
    const data = await runExecJson(
      'python3',
      [BUNDLED_COORD_CLI, '--repo-dir', repoRoot, 'backlog', '--json'],
      25000,
      repoRoot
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
      ];
      for (const b of buckets) {
        for (const it of Array.isArray(data[b]) ? data[b] : []) {
          const num = Number(it?.number || 0);
          if (!num || rc.issues.map[num]) continue;
          rc.issues.map[num] = {
            number: num,
            title: String(it.title || `Issue #${num}`),
            state: 'OPEN',
            labels: Array.isArray(it.labels) ? it.labels.map((l) => String(l || '')) : [],
            url: it.url ? String(it.url) : '',
          };
        }
      }
    }
    rc.backlog.updatedAt = Date.now();
  } catch {
    rc.backlog.updatedAt = Date.now();
  } finally {
    rc.backlog.inFlight = false;
  }
}

function kickRepoRefresh(repoRoot, force = false) {
  void refreshQuota(force);
  if (repoRoot) {
    void refreshRepoInfo(repoRoot, force);
    void refreshPrs(repoRoot, force);
    void refreshWorktrees(repoRoot, force);
    void refreshIssues(repoRoot, force);
    void refreshBacklog(repoRoot, force);
  }
}

// ---------------------------------------------------------------------------
// Pure Ticket Gate & Bounce Inference + Gate 5 Human Review Queue
// ---------------------------------------------------------------------------

export function parseWorkerNameIssues(name) {
  const strippedPrefix = String(name || '').trim().replace(/^swarm-/i, '');
  const raw = /^(?:dev|test-rev|adv-(?:re)?rev)-[a-z0-9-]+-[0-9a-f]{8}$/i.test(strippedPrefix)
    ? strippedPrefix.replace(/-[0-9a-f]{8}$/i, '')
    : strippedPrefix;
  const match = /^(dev|test-rev|adv-(?:re)?rev)-([a-z0-9-]+)$/i.exec(raw);
  if (!match) return null;
  const rawKind = match[1].toLowerCase();
  const kind = rawKind.startsWith('adv-') ? 'adv-rev' : rawKind;
  const issues = [];
  const seen = new Set();
  for (const seg of match[2].split('-')) {
    if (!/^\d{1,6}$/.test(seg)) break;
    const n = Number(seg);
    if (n > 0 && !seen.has(n)) {
      seen.add(n);
      issues.push(n);
    }
  }
  if (issues.length === 0) return null;
  return { kind, issues };
}

function extractLeadingBranchIssues(branch) {
  const raw = String(branch || '').trim();
  if (!raw) return [];
  const fromWorker = parseWorkerNameIssues(raw);
  if (fromWorker) return fromWorker.issues;
  const withoutRefs = raw.replace(/^refs\/heads\//i, '');
  const slashMatch = /^[a-z][a-z0-9._-]*\/(.+)$/i.exec(withoutRefs);
  const body = slashMatch ? slashMatch[1] : withoutRefs;
  const issues = [];
  const seen = new Set();
  for (const seg of body.split(/[-/]/)) {
    if (!/^\d{1,6}$/.test(seg)) break;
    const n = Number(seg);
    if (n > 0 && !seen.has(n)) {
      seen.add(n);
      issues.push(n);
    }
  }
  return issues;
}

export function findWorktreeForIssue(swarmId, repoCache, issue, opts = {}) {
  const targetIssue = Number(issue);
  if (!(targetIssue > 0)) return null;
  const items = repoCache?.worktrees?.summary?.items || [];
  for (const w of items) {
    if (w.is_main) continue;
    const base = basename(String(w.path || ''));
    const parsedPath = parseWorkerNameIssues(base);
    const branchIssues = extractLeadingBranchIssues(w.branch || '');
    const legacyEndsMatch =
      !parsedPath && !/-[0-9a-f]{8}$/i.test(base) && String(w.path || '').endsWith(`-${targetIssue}`);
    if (
      branchIssues.includes(targetIssue) ||
      Boolean(parsedPath && parsedPath.issues.includes(targetIssue)) ||
      legacyEndsMatch
    ) {
      if (w.path && existsSync(w.path)) return w.path;
    }
  }
  if (swarmId) {
    const appDataDirs = Array.isArray(opts?.appDataDirs) ? opts.appDataDirs : findAppDataDirs();
    for (const appData of appDataDirs) {
      const wtRoot = join(appData, 'worktrees', swarmId);
      if (!existsSync(wtRoot)) continue;
      try {
        const dirs = readdirSync(wtRoot).filter((d) => {
          if (!/^swarm-/i.test(d)) return false;
          const parsed = parseWorkerNameIssues(d);
          return Boolean(parsed && parsed.kind === 'dev' && parsed.issues.includes(targetIssue));
        });
        if (dirs.length) {
          dirs.sort();
          return join(wtRoot, dirs[dirs.length - 1]);
        }
      } catch {
        // ignore
      }
    }
  }
  return null;
}

export function extractIssuesFromPr(pr) {
  if (!pr || typeof pr !== 'object') return [];
  if (Array.isArray(pr.closing_issues) && pr.closing_issues.length > 0) {
    const out = [];
    const seen = new Set();
    for (const raw of pr.closing_issues) {
      const n = Number(raw);
      if (Number.isInteger(n) && n > 0 && !seen.has(n)) {
        seen.add(n);
        out.push(n);
      }
    }
    if (out.length > 0) return out;
  }
  const branchIssues = extractLeadingBranchIssues(pr.head_branch || '');
  if (branchIssues.length > 0) return branchIssues;
  const titleOut = [];
  const titleSeen = new Set();
  for (const parenMatch of String(pr.title || '').matchAll(/\(([^)]*#\d+[^)]*)\)/g)) {
    for (const numMatch of parenMatch[1].matchAll(/#(\d{1,6})\b/g)) {
      const n = Number(numMatch[1]);
      if (n > 0 && !titleSeen.has(n)) {
        titleSeen.add(n);
        titleOut.push(n);
      }
    }
  }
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

export function parseBoardTimeMs(rawTime) {
  const s = String(rawTime || '').trim().replace(/\s+UTC$/i, 'Z');
  if (!s) return 0;
  const iso = s.includes('T') ? s : `${s.replace(' ', 'T')}${s.endsWith('Z') ? '' : 'Z'}`;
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
      if (first && /^\s*(?:,|and\b)/i.test(itemMatch[0])) break;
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
  if (!txt) return false;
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

export function extractTicketPrNumber(text, { issue, agent = '', workerNames = new Set() }) {
  const txt = String(text || '');
  if (!txt) return null;
  if (workerNames.has(agent)) {
    let latestWorkerPr = null;
    for (const m of txt.matchAll(/\bDRAFT_PR_(?:OPEN|READY)\s+#?(\d+)/gi)) {
      latestWorkerPr = Number(m[1]);
    }
    if (latestWorkerPr) return latestWorkerPr;
  }
  let latestPr = null;
  const numIssue = Number(issue);
  for (const clause of txt.split(/\n+|(?<=[.;])\s+/)) {
    const tags = [...clause.matchAll(/\[#(\d+)\]/g)].map((m) => Number(m[1]));
    if (tags.length > 0 && !tags.includes(numIssue)) continue;
    const namesThisIssue =
      tags.includes(numIssue) ||
      new RegExp(`(?:\\bissue|\\bCloses|\\bPart\\s+of|\\()\\s*#${numIssue}\\b`, 'i').test(clause);
    if (!namesThisIssue && !workerNames.has(agent)) continue;

    const candidates = [
      ...[...clause.matchAll(/\bDRAFT_PR_(?:OPEN|READY)\s+#?(\d+)/gi)].map((m) => Number(m[1])),
      ...[...clause.matchAll(/\bTAKEOVER\s+PR\s+#?(\d+)/gi)].map((m) => Number(m[1])),
      ...extractMergedPrNumbers(clause),
    ].filter((n) => n > 0);
    if (candidates.length === 0) continue;

    const explicitlyAnnotated = candidates.filter((prNum) =>
      new RegExp(
        `\\b(?:[Pp][Rr]s?\\s+#?|#)${prNum}\\s*\\([^)]*#${numIssue}\\b`,
        'i'
      ).test(clause)
    );
    const pool = explicitlyAnnotated.length > 0 ? explicitlyAnnotated : candidates;
    for (const prNum of pool) {
      const foreignAnnot = new RegExp(
        `\\b(?:[Pp][Rr]s?\\s+#?|#)${prNum}\\s*\\((?:(?:Closes|Part\\s+of)\\s+)?#(?!${numIssue}\\b)\\d+`,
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
  { issue, linkedPrNum, agent = '', workerNames = new Set() }
) {
  const txt = String(rawText || '');
  if (!txt) return '';
  if (workerNames.has(agent)) return txt;

  const numIssue = Number(issue);
  const numPr = linkedPrNum ? Number(linkedPrNum) : null;
  const allTags = [...new Set([...txt.matchAll(/\[#(\d+)\]/g)].map((m) => Number(m[1])))];
  const allPrs = [...new Set([...txt.matchAll(/\b[Pp][Rr]\s+#?(\d+)\b/g)].map((m) => Number(m[1])))];
  const hasForeignIssueTag = allTags.some((n) => n !== numIssue);
  const hasForeignPrRef = allPrs.some((p) => !numPr || p !== numPr);
  if (!hasForeignIssueTag && !hasForeignPrRef) return txt;

  const kept = [];
  for (const para of txt.split(/\n\s*\n/)) {
    let paraMatchesTicket = false;
    for (const clause of para.split(/\n+|(?<=[.;])\s+/)) {
      const c = clause.trim();
      if (!c) continue;
      const clauseTags = [...c.matchAll(/\[#(\d+)\]/g)].map((m) => Number(m[1]));
      const clausePrs = [...c.matchAll(/\b[Pp][Rr]\s+#?(\d+)\b/g)].map((m) => Number(m[1]));
      if (clauseTags.length > 0 && !clauseTags.includes(numIssue)) {
        paraMatchesTicket = false;
        continue;
      }
      if (clausePrs.length > 0 && (!numPr || !clausePrs.includes(numPr))) {
        paraMatchesTicket = false;
        continue;
      }
      const namesTicket =
        clauseTags.includes(numIssue) ||
        (numPr !== null && clausePrs.includes(numPr)) ||
        new RegExp(`(?:\\bissue|\\bCloses|\\()\\s*#${numIssue}\\b`, 'i').test(c) ||
        [...workerNames].some((wn) => c.includes(`@${wn}`));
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

export function parseTransitionRecords(repoDir) {
  if (!repoDir) return [];
  const p = join(repoDir, '.agents', 'coordinator', 'runtime', 'transitions.jsonl');
  const raw = readCached(p).text;
  if (!raw) return [];
  const out = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const rec = JSON.parse(trimmed);
      if (rec && Number(rec.issue) > 0 && typeof rec.event === 'string') {
        out.push(rec);
      }
    } catch {
      // ignore malformed line
    }
  }
  return out;
}

export function parseArchiveRecords(repoDir) {
  if (!repoDir) return { transitions: [], boardMsgs: [] };
  const p = join(repoDir, '.agents', 'coordinator', 'runtime', 'archive.jsonl');
  const raw = readCached(p).text;
  if (!raw) return { transitions: [], boardMsgs: [] };
  const transitions = [];
  const boardMsgs = [];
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
          transitions.push({
            ...rec,
            ts: rec.ts || rec.archived_at || '',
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
  return { transitions, boardMsgs };
}

export function inferTicketFromSignals({
  issue,
  events = [],
  issueTransitions = [],
  issueWorkers = [],
  workerNames = null,
  pr = null,
  prsUpdatedAt = 0,
  linkedPrNum = null,
  ghIssue = null,
  webBaseUrl = 'https://github.com/local/repository',
  settleWindowSeconds = 300,
  epicLabel = '',
  paused = false,
  worktree = null,
  prMgrDaemon = null,
}) {
  const effectiveWorkerNames =
    workerNames instanceof Set ? workerNames : new Set(issueWorkers.map((w) => w.name));

  let effectiveLinkedPrNum = pr?.number || linkedPrNum || null;
  if (!effectiveLinkedPrNum) {
    let bestPrMs = 0;
    for (const tr of issueTransitions) {
      if (Number(tr.pr) > 0) {
        const tMs = parseBoardTimeMs(tr.ts);
        if (effectiveLinkedPrNum === null || tMs >= bestPrMs) {
          effectiveLinkedPrNum = Number(tr.pr);
          if (tMs > 0) bestPrMs = tMs;
        }
      }
    }
    for (const e of events) {
      const extracted = extractTicketPrNumber(e.rawText || e.text || '', {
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
      }),
    }));

  let priorTrMergeSeq = -1;
  let priorBoardMergeSeq = -1;
  let priorMergeMs = 0;
  let hadPriorExplicitMerge = false;

  for (const tr of issueTransitions) {
    if (String(tr.event || '').toUpperCase() === 'MERGED') {
      if (!tr.pr || !effectiveLinkedPrNum || Number(tr.pr) === Number(effectiveLinkedPrNum)) {
        hadPriorExplicitMerge = true;
        priorTrMergeSeq = Math.max(priorTrMergeSeq, Number(tr.seq || 0));
        priorMergeMs = Math.max(priorMergeMs, parseBoardTimeMs(tr.ts));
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

  let reopenedAfterMerge = false;
  if (!pr && ghIssue?.state !== 'CLOSED' && hadPriorExplicitMerge) {
    const hasLiveAssignedWorker = issueWorkers.some((w) => !w.killed);
    const reopenEvents = new Set([
      'PLAN_APPROVED',
      'FAST_TRACK_APPROVED',
      'RED_TESTS_READY',
      'TESTS_APPROVED',
      'DRAFT_PR_OPEN',
      'TAKEOVER',
    ]);
    const hasPostMergeTransition = issueTransitions.some((tr) => {
      const ev = String(tr.event || '').toUpperCase();
      if (!reopenEvents.has(ev)) return false;
      const tSeq = Number(tr.seq || 0);
      const tMs = parseBoardTimeMs(tr.ts);
      return (priorTrMergeSeq >= 0 && tSeq > priorTrMergeSeq) || (priorMergeMs > 0 && tMs > priorMergeMs);
    });
    const reopenTextRe =
      /\b(?:PLAN_APPROVED|FAST_TRACK_APPROVED|RED_TESTS_READY|TESTS_APPROVED|DRAFT_PR_(?:OPEN|READY)|TAKEOVER\s+PR)\b/i;
    const hasPostMergeEvent = initialNonBriefEvents.some((e) => {
      const eSeq = Number(e.seq || 0);
      const eMs = parseBoardTimeMs(e.rawTime || e.time || '');
      const isAfter =
        (priorBoardMergeSeq >= 0 && eSeq > priorBoardMergeSeq) ||
        (priorMergeMs > 0 && eMs > priorMergeMs);
      if (!isAfter) return false;
      const freshScoped = extractScopedTicketText(e.rawText || e.text || '', {
        issue,
        linkedPrNum: null,
        agent: e.agent || '',
        workerNames: effectiveWorkerNames,
      });
      return reopenTextRe.test(freshScoped);
    });
    reopenedAfterMerge = hasLiveAssignedWorker || hasPostMergeTransition || hasPostMergeEvent;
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

  const coordEvents = nonBriefEvents.filter(
    (e) => e.agent === 'coordinator' || String(e.agent || '').startsWith('pr-mgr')
  );
  const coordText = coordEvents.map((e) => e.scopedText).join('\n');
  const devText = nonBriefEvents
    .filter((e) => String(e.agent || '').startsWith('dev-'))
    .map((e) => e.scopedText)
    .join('\n');
  const testRevText = nonBriefEvents
    .filter((e) => String(e.agent || '').startsWith('test-rev-'))
    .map((e) => e.scopedText)
    .join('\n');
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
    const orig = String(tr.origin || '').toUpperCase();
    if (ORIGIN_BUCKETS.includes(orig)) originSet.add(orig);
  }
  for (const m of scopedNonBriefText.matchAll(ORIGIN_TAG_RE)) {
    const bucket = String(m[1] || '').toUpperCase();
    if (ORIGIN_BUCKETS.includes(bucket)) originSet.add(bucket);
  }
  const bounceOrigins = [...originSet];

  const trEventsSet = new Set(phaseTransitions.map((t) => String(t.event || '').toUpperCase()));
  const fastTrack =
    trEventsSet.has('FAST_TRACK_APPROVED') ||
    /\bFAST_TRACK_APPROVED\b/i.test(coordText) ||
    /\bFAST_TRACK_APPROVED\b/i.test(scopedNonBriefText);
  const hasPlanApproved =
    trEventsSet.has('PLAN_APPROVED') || fastTrack || /\bPLAN_APPROVED\b/.test(coordText);
  const hasRedReady =
    trEventsSet.has('RED_TESTS_READY') ||
    /\bRED_TESTS_READY\b|\bRED_TESTS_UPDATED\b/.test(devText);
  const hasTestsApproved =
    fastTrack ||
    trEventsSet.has('TESTS_APPROVED') ||
    /\bTESTS_APPROVED\b/.test(testRevText) ||
    /Red tests approved/i.test(coordText);
  const hasDraftPrSignal =
    Boolean(pr) ||
    trEventsSet.has('DRAFT_PR_OPEN') ||
    /\bDRAFT_PR_(?:OPEN|READY)\b/.test(devText);

  let lastTakeoverSeq = -1;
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

  const combinedTimeline = [
    ...nonBriefEvents.map((e) => ({
      orderMs: parseBoardTimeMs(e.rawTime || e.time || ''),
      seq: e.seq,
      text: e.text || e.scopedText || '',
      scopedText: e.scopedText || '',
      typedEvent: '',
    })),
    ...phaseTransitions.map((tr, idx) => ({
      orderMs: parseBoardTimeMs(tr.ts),
      seq: 1_000_000 + Number(tr.seq || idx),
      text: tr.reason || `${tr.event}${tr.pr ? ` PR #${tr.pr}` : ''}`,
      scopedText: '',
      typedEvent: String(tr.event || '').toUpperCase(),
    })),
  ].sort((a, b) =>
    a.orderMs && b.orderMs && a.orderMs !== b.orderMs ? a.orderMs - b.orderMs : a.seq - b.seq
  );

  for (const item of combinedTimeline) {
    const rt = item.scopedText || '';
    const ev = item.typedEvent;
    if (ev === 'TESTS_CHANGES_NEEDED' || /\bTESTS_CHANGES_NEEDED\b/i.test(rt)) {
      testChangesRounds += 1;
    }
    if (ev === 'TAKEOVER' || /\bTAKEOVER\s+PR\b/i.test(rt)) {
      lastTakeoverSeq = item.seq;
      inActiveBounce = false;
    }
    if (ev === 'BOUNCE' || BOUNCE_SIGNAL_RE.test(rt) || /follow-up on Ready PR/i.test(rt)) {
      lastBounceSeq = item.seq;
      lastBounceMs = Math.max(lastBounceMs, item.orderMs);
      lastBounceReason = item.text || rt;
      if (!inActiveBounce) {
        bounceCycles += 1;
        inActiveBounce = true;
      }
    }
    if (ev === 'REREVIEW_NEEDED' || /\bREREVIEW_NEEDED\b/i.test(rt)) {
      lastBounceSeq = item.seq;
      lastBounceMs = Math.max(lastBounceMs, item.orderMs);
      if (!lastBounceReason) lastBounceReason = item.text || rt;
    }
    if (
      ev === 'BOUNCE_FIXED' ||
      ev === 'ADV_REVIEW_CLEAN' ||
      /\b(?:BOUNCE_FIXED|ADV_REVIEW_CLEAN)\b/i.test(rt) ||
      /Follow-up fix pushed/i.test(rt)
    ) {
      lastBounceFixedSeq = item.seq;
      inActiveBounce = false;
    }
    if (
      ev === 'LOOP_CAP_REACHED' ||
      ev === 'REVIEW_CONFLICT' ||
      /\b(?:LOOP_CAP_REACHED|REVIEW_CONFLICT)\b/i.test(rt)
    ) {
      lastLoopTripSeq = item.seq;
      lastLoopTripReason = item.text || rt;
    }
    if (
      ev === 'LOOP_RESOLVED' ||
      ev === 'TESTS_APPROVED' ||
      ev === 'ADV_REVIEW_CLEAN' ||
      ev === 'TAKEOVER' ||
      /\b(?:LOOP_RESOLVED|TESTS_APPROVED|ADV_REVIEW_CLEAN)\b/i.test(rt) ||
      /\bTAKEOVER\s+PR\b/i.test(rt)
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
    (trEventsSet.has('TAKEOVER') || /\bTAKEOVER\s+PR\b/.test(coordText)) && !needsBounceBackToGate4;

  let latestBoardMergeMs = 0;
  let hasExplicitBoardMerge = false;
  if (!reopenedAfterMerge) {
    for (const tr of phaseTransitions) {
      if (String(tr.event || '').toUpperCase() === 'MERGED') {
        if (!tr.pr || !effectiveLinkedPrNum || Number(tr.pr) === Number(effectiveLinkedPrNum)) {
          hasExplicitBoardMerge = true;
          latestBoardMergeMs = Math.max(latestBoardMergeMs, parseBoardTimeMs(tr.ts));
        }
      }
    }
    for (const e of coordEvents) {
      if (matchesTicketMergeText(e.scopedText, { issue, linkedPrNum: effectiveLinkedPrNum })) {
        hasExplicitBoardMerge = true;
        latestBoardMergeMs = Math.max(latestBoardMergeMs, parseBoardTimeMs(e.rawTime || e.time || ''));
      }
    }
  }
  const boardMergeApplies =
    !reopenedAfterMerge &&
    hasExplicitBoardMerge &&
    (!pr || (latestBoardMergeMs > 0 && prsUpdatedAt < latestBoardMergeMs));
  const closedIssueApplies =
    !pr && ghIssue?.state === 'CLOSED' && (issueWorkers.length > 0 || hasDraftPrSignal);
  const hasMergedSignal = boardMergeApplies || closedIssueApplies;

  const wtProgress = classifyWorktreeProgress(worktree?.changedFiles || []);
  const hasActiveDevWorker = devs.some((w) => !w.killed);

  let gate = 1;
  if (hasMergedSignal) {
    gate = 6;
  } else if (pr && !pr.is_draft && !needsBounceBackToGate4) {
    gate = 5;
  } else if (hasTakeover && !pr) {
    gate = 5;
  } else if (hasDraftPrSignal || advRevs.length > 0 || needsBounceBackToGate4) {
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
  if (pr) {
    if (pr.latest_signal_utc) {
      const elapsed = Math.max(0, Math.floor((Date.now() - Date.parse(pr.latest_signal_utc)) / 1000));
      settleRemaining =
        pr.pending_checks?.length > 0 || pr.failing_checks?.length > 0
          ? settleWindowSeconds
          : Math.max(0, settleWindowSeconds - elapsed);
      ciSettled5m =
        settleRemaining === 0 &&
        (pr.pending_checks?.length || 0) === 0 &&
        (pr.failing_checks?.length || 0) === 0;
    } else {
      settleRemaining =
        typeof pr.settle_seconds_remaining === 'number'
          ? pr.settle_seconds_remaining
          : settleWindowSeconds;
      ciSettled5m =
        pr.ci_settled_5m !== undefined
          ? Boolean(pr.ci_settled_5m)
          : settleRemaining === 0 &&
            (pr.pending_checks?.length || 0) === 0 &&
            (pr.failing_checks?.length || 0) === 0;
    }
  }

  const workingWorker =
    issueWorkers.find((w) => !w.killed && w.state === 'error') ||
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

  let subPhase = '';
  if (gate === 1 && acCount > 0) {
    subPhase = `Scoping plan (AC1..AC${acCount})`;
  } else if (gate === 2) {
    subPhase = testRevs.some((w) => !w.killed && w.state === 'working')
      ? 'Auditing red tests'
      : (trEventsSet.has('TESTS_CHANGES_NEEDED') || /\bTESTS_CHANGES_NEEDED\b/.test(testRevText)) &&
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
    if (pr && !pr.is_draft && reviewLoop?.needsBounceLoop) {
      if (reviewLoop.kind === 'HUMAN_CHANGES_REQUESTED') {
        subPhase = devWorking ? '↩ Fixing human review changes' : '↩ Changes requested · Needs dev fix';
      } else if (reviewLoop.kind === 'BOT_CHANGES_REQUESTED') {
        subPhase = devWorking ? '↩ Fixing PR review findings' : '↩ Bounced from PR review · Needs fix';
      } else if (reviewLoop.kind === 'NEEDS_ADV_REREVIEW') {
        subPhase = advWorking
          ? `↻ Round ${advRound + 1} · Re-reviewing bounce fix`
          : '⚠ Bounce fix pushed · Needs adv re-review';
      } else {
        subPhase = `↩ Bounced · Round ${advRound}`;
      }
    } else {
      subPhase = advWorking
        ? `Round ${advRound} · Auditing`
        : devWorking
        ? `Round ${advRound} · Dev fixing`
        : `Round ${advRound} · Awaiting Coordinator`;
    }
  } else if (gate === 5) {
    subPhase = pr?.next_action || (ciSettled5m ? 'Settled · Awaiting review/merge' : 'Bot settle window');
  }

  const titleText =
    ghIssue?.title || (pr?.title ? pr.title.replace(/\s*\(#\d+\)\s*$/, '') : `Issue #${issue}`);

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

  return {
    issue,
    title: titleText,
    issueUrl: ghIssue?.url || `${webBaseUrl}/issues/${issue}`,
    epic: resolvedEpic,
    gate,
    mergedAtMs: effectiveMergedAtMs,
    fastTrack,
    acCount,
    bounceOrigins,
    humanEscape,
    humanEscapeReviewers,
    subPhase,
    advRound,
    reviewLoop,
    loopGuard,
    paused: Boolean(paused),
    pr: pr
      ? {
          number: pr.number,
          url: pr.url || `${webBaseUrl}/pull/${pr.number}`,
          isDraft: Boolean(pr.is_draft),
          branch: pr.head_branch,
          headOid: headShort,
          containsMain: Boolean(pr.contains_origin_main),
          mergeFastPath: Boolean(pr.merge_fast_path),
          needsTrialMergeGate: Boolean(pr.needs_trial_merge_gate),
          touchesSharedContract: Boolean(pr.touches_shared_contract),
          overlappingOpenPrs: Array.isArray(pr.overlapping_open_prs) ? pr.overlapping_open_prs : [],
          passingCount: pr.passing_checks_count || 0,
          pendingCount: pr.pending_checks?.length || 0,
          failingCount: pr.failing_checks?.length || 0,
          failingChecks: pr.failing_checks || [],
          settleRemaining,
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
          nextAction: pr.next_action || '',
        }
      : effectiveLinkedPrNum
      ? {
          number: effectiveLinkedPrNum,
          url: `${webBaseUrl}/pull/${effectiveLinkedPrNum}`,
          isDraft: gate < 5,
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
      quotaError: Boolean(w.quotaError),
      errorReason: w.errorReason || '',
      tail: w.tail || [],
    })),
    worktree,
    events: events.slice(-18),
  };
}

export function sortHumanReviewQueue(tickets = []) {
  const readyTickets = (tickets || []).filter((t) => t.gate === 5 && t.pr && !t.pr.isDraft);

  const scored = readyTickets.map((t) => {
    const pr = t.pr;
    const overlaps = Array.isArray(pr.overlappingOpenPrs) ? pr.overlappingOpenPrs.length : 0;
    const settled = Boolean(pr.ciSettled5m) && (pr.failingCount || 0) === 0;
    const isReadyMerge = pr.nextAction === 'READY_TO_MERGE';
    const shared = Boolean(pr.touchesSharedContract);

    let priorityBucket = 5;
    let tier = 'SETTLING_CI';
    let tierLabel = '5 · Settling / CI Running';

    if (settled && overlaps === 0 && !shared && isReadyMerge) {
      priorityBucket = 1;
      tier = 'READY_LEAF';
      tierLabel = '1 · Ready Leaf (Drain First)';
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
      prNumber: pr.number,
      title: t.title,
      url: pr.url,
      issueUrl: t.issueUrl,
      touchesSharedContract: shared,
      overlappingCount: overlaps,
      ciSettled5m: settled,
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
    const issLink = issUrl ? `[#${q.issue}](${issUrl})` : `#${q.issue}`;
    const advTxt = q.advLgtm ? 'Adv LGTM ✓' : 'Adv pending';
    const settleTxt = q.ciSettled5m ? 'Settled ✓' : `Settle ${q.settleRemaining}s left`;
    lines.push(`- [ ] ${prLink} — ${q.title} (${issLink}) · **${q.tierLabel}** · ${advTxt} · ${settleTxt}`);
  }
  return lines.join('\n');
}

export function buildUpNextQueue(
  backlogData = null,
  tickets = [],
  webBaseUrl = 'https://github.com/local/repository'
) {
  if (!backlogData || typeof backlogData !== 'object') {
    return {
      loaded: false,
      backlogSource: 'github',
      boardWarning: null,
      readyCount: 0,
      softReadyCount: 0,
      lockedFilesCount: 0,
      disjointReadyIds: [],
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
  const lockedFilesCount = Object.keys(inFlightFiles).length;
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
      statusKind = 'locked_warning';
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

  return {
    loaded: true,
    backlogSource,
    boardWarning,
    readyCount: readyItems.length,
    softReadyCount: softItems.length,
    lockedFilesCount,
    disjointReadyIds,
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

// ---------------------------------------------------------------------------
// Persistent Continuous-Improvement Outcome Ledger & Scorecard Aggregation
// ---------------------------------------------------------------------------

export class LedgerStore {
  constructor({ ledgerPath } = {}) {
    this.ledgerPath = ledgerPath || join(getSidecarDataDir(), 'ledger.jsonl');
    this.byKey = new Map();
    this._loadFromDisk();
  }

  _loadFromDisk() {
    if (!existsSync(this.ledgerPath)) return;
    try {
      const raw = readFileSync(this.ledgerPath, 'utf-8');
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue;
        try {
          const rec = JSON.parse(line);
          if (rec && rec.key) {
            this.byKey.set(rec.key, rec);
          }
        } catch {
          // skip partial line
        }
      }
    } catch {
      // ignore read failure
    }
  }

  recordSnapshot({ repoSlug, tickets = [], nowMs = Date.now() }) {
    if (!repoSlug || !Array.isArray(tickets) || tickets.length === 0) {
      return { appended: 0 };
    }
    try {
      mkdirSync(dirname(this.ledgerPath), { recursive: true });
    } catch {
      // ignore
    }

    let appended = 0;
    const linesToAppend = [];

    for (const t of tickets) {
      const issue = Number(t.issue);
      if (!issue) continue;
      const key = `${repoSlug}#${issue}`;
      const prev = this.byKey.get(key) || null;

      const workers = Array.isArray(t.workers) ? t.workers : [];
      const devWorker = workers.find((w) => w.kind === 'dev') || null;
      const advWorker = workers.find((w) => w.kind === 'adv-rev') || null;

      const devModel = devWorker?.model || prev?.devModel || '';
      const advModel = advWorker?.model || prev?.advModel || '';
      const devFamily = devModel ? classifyModelFamily(devModel).family : prev?.devFamily || 'Unknown';
      const advFamily = advModel ? classifyModelFamily(advModel).family : prev?.advFamily || 'Unknown';

      const workerMaxSteps = { ...(prev?.workerMaxSteps || {}) };
      const workerQuota429 = { ...(prev?.workerQuota429 || {}) };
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
      }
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

      const area =
        (typeof t.epic === 'string' && t.epic.startsWith('area:') ? t.epic : '') ||
        prev?.area ||
        (t.epic || 'unscoped');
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

      const signature = JSON.stringify({
        gate,
        merged,
        fastTrack,
        area,
        devModel,
        advModel,
        testRounds,
        advRounds,
        bounceCycles,
        bounceOrigins,
        humanEscape,
        quota429Count,
        reapedSteps,
      });

      if (prev && prev.signature === signature) {
        if (steps !== prev.steps || quota429Count !== prev.quota429Count) {
          this.byKey.set(key, {
            ...prev,
            steps,
            quota429Count,
            workerMaxSteps,
            workerQuota429,
          });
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

      const nextRecord = {
        key,
        repoSlug,
        issue,
        title: t.title || prev?.title || `Issue #${issue}`,
        area,
        gate,
        merged,
        fastTrack,
        devModel,
        devFamily,
        advModel,
        advFamily,
        steps,
        quota429Count,
        workerMaxSteps,
        workerQuota429,
        testRounds,
        advRounds,
        bounceCycles,
        bounceOrigins,
        humanEscape,
        gateEnteredAtMs,
        gateDurationsMs,
        signature,
        updatedAtMs: nowMs,
      };

      this.byKey.set(key, nextRecord);
      linesToAppend.push(JSON.stringify(nextRecord));
      appended += 1;
    }

    if (linesToAppend.length > 0) {
      try {
        appendFileSync(this.ledgerPath, `${linesToAppend.join('\n')}\n`, 'utf-8');
      } catch {
        // ignore write errors in read-only environments
      }
    }

    return { appended };
  }

  getTicketRecords({ repoSlug = '' } = {}) {
    const all = [...this.byKey.values()];
    if (!repoSlug) return all;
    return all.filter((r) => r.repoSlug === repoSlug);
  }
}

export function computeScorecard(
  records = [],
  { repoSlug = '', promotedKeys = [], window = 'all', humanEscapes = [] } = {}
) {
  const fullList = (Array.isArray(records) ? records : [])
    .filter((r) => !repoSlug || r.repoSlug === repoSlug)
    .slice()
    .sort((a, b) => {
      const ta = Number(a.updatedAtMs || 0);
      const tb = Number(b.updatedAtMs || 0);
      if (ta !== tb) return ta - tb;
      return Number(a.issue || 0) - Number(b.issue || 0);
    });
  const normWindow = window === 'last20' ? 'last20' : 'all';
  const list = normWindow === 'last20' ? fullList.slice(-20) : fullList;
  const totalTrackedAllTime = fullList.length;
  const promotedSet = new Set(promotedKeys || []);

  const trackedTickets = list.length;
  const mergedTickets = list.filter((r) => r.merged || r.gate === 6).length;

  const gate4Evaluated = list.filter((r) => r.gate >= 4 || r.merged);
  const cleanPasses = gate4Evaluated.filter(
    (r) =>
      (r.advRounds || 0) <= 1 &&
      (r.bounceCycles || 0) === 0 &&
      !r.humanEscape &&
      (r.bounceOrigins || []).length === 0
  ).length;
  const cleanPassRatePct = gate4Evaluated.length
    ? Math.round((cleanPasses / gate4Evaluated.length) * 100)
    : 100;

  const bouncedTickets = gate4Evaluated.filter(
    (r) => (r.bounceCycles || 0) > 0 || (r.advRounds || 0) > 1 || (r.bounceOrigins || []).length > 0
  ).length;
  const bounceRatePct = gate4Evaluated.length
    ? Math.round((bouncedTickets / gate4Evaluated.length) * 100)
    : 0;

  const humanPool = list.filter(
    (r) => r.gate >= 5 || r.merged || r.humanEscape || (r.bounceCycles || 0) > 0
  );
  const humanEscapeTickets = humanPool.filter((r) => Boolean(r.humanEscape)).length;
  const humanEscapeRatePct = humanPool.length
    ? Math.round((humanEscapeTickets / humanPool.length) * 100)
    : 0;

  const completedTotalsMin = list
    .filter((r) => r.merged || r.gate === 6)
    .map((r) => {
      const vals = Object.values(r.gateDurationsMs || {}).filter((v) => typeof v === 'number' && v > 0);
      return vals.length ? vals.reduce((a, b) => a + b, 0) / 60000 : 0;
    })
    .filter((m) => m > 0);
  const avgCycleMinutes = completedTotalsMin.length
    ? Math.round((completedTotalsMin.reduce((a, b) => a + b, 0) / completedTotalsMin.length) * 10) / 10
    : 0;

  const stepSamples = list.map((r) => Number(r.steps || 0)).filter((s) => s > 0);
  const avgWorkerSteps = stepSamples.length
    ? Math.round((stepSamples.reduce((a, b) => a + b, 0) / stepSamples.length) * 10) / 10
    : 0;
  const totalQuota429s = list.reduce((acc, r) => acc + Number(r.quota429Count || 0), 0);

  // 1. By Developer Model Family
  const familyMap = new Map();
  for (const r of list) {
    const fam = r.devFamily || classifyModelFamily(r.devModel).family || 'Unknown';
    if (!familyMap.has(fam)) familyMap.set(fam, []);
    familyMap.get(fam).push(r);
  }
  const byModelFamily = [...familyMap.entries()]
    .map(([family, items]) => {
      const g2Clean = items.filter((x) => (x.testRounds || 0) === 0).length;
      const g4Items = items.filter((x) => x.gate >= 4 || x.merged);
      const g4Clean = g4Items.filter(
        (x) => (x.advRounds || 0) <= 1 && (x.bounceCycles || 0) === 0 && !x.humanEscape
      ).length;
      const avgRounds = g4Items.length
        ? Math.round(
            (g4Items.reduce((acc, x) => acc + Math.max(1, Number(x.advRounds || 1)), 0) /
              g4Items.length) *
              10
          ) / 10
        : 1.0;
      const hItems = items.filter(
        (x) => x.gate >= 5 || x.merged || x.humanEscape || (x.bounceCycles || 0) > 0
      );
      const hEsc = hItems.filter((x) => Boolean(x.humanEscape)).length;
      return {
        family,
        tickets: items.length,
        merged: items.filter((x) => x.merged || x.gate === 6).length,
        gate2CleanPct: Math.round((g2Clean / items.length) * 100),
        gate4CleanPct: g4Items.length ? Math.round((g4Clean / g4Items.length) * 100) : 100,
        avgAdvRounds: avgRounds,
        humanEscapePct: hItems.length ? Math.round((hEsc / hItems.length) * 100) : 0,
      };
    })
    .sort((a, b) => b.tickets - a.tickets);

  // 2. By Area Label
  const areaMap = new Map();
  for (const r of list) {
    const area = r.area || 'unscoped';
    if (!areaMap.has(area)) areaMap.set(area, []);
    areaMap.get(area).push(r);
  }
  const byArea = [...areaMap.entries()]
    .map(([area, items]) => {
      const g4Items = items.filter((x) => x.gate >= 4 || x.merged);
      const clean = g4Items.filter(
        (x) =>
          (x.advRounds || 0) <= 1 &&
          (x.bounceCycles || 0) === 0 &&
          !x.humanEscape &&
          (x.bounceOrigins || []).length === 0
      ).length;
      const bounced = g4Items.filter(
        (x) => (x.bounceCycles || 0) > 0 || (x.advRounds || 0) > 1 || (x.bounceOrigins || []).length > 0
      ).length;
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
        cleanPassPct: g4Items.length ? Math.round((clean / g4Items.length) * 100) : 100,
        bouncePct: g4Items.length ? Math.round((bounced / g4Items.length) * 100) : 0,
        humanEscapeCount: items.filter((x) => Boolean(x.humanEscape)).length,
        topOrigin,
      };
    })
    .sort((a, b) => b.tickets - a.tickets);

  // 3. Gate 1..5 Cycle Times
  const gateCycleTimes = [1, 2, 3, 4, 5].map((g) => {
    const samples = list
      .map((r) => r.gateDurationsMs?.[g] ?? r.gateDurationsMs?.[String(g)] ?? 0)
      .filter((ms) => typeof ms === 'number' && ms > 0);
    const avgMinutes = samples.length
      ? Math.round((samples.reduce((a, b) => a + b, 0) / samples.length / 60000) * 10) / 10
      : 0;
    return {
      gate: g,
      label: GATE_LABELS[g],
      avgMinutes,
      sampleCount: samples.length,
    };
  });

  // 4. 5-Bucket Bounce Origins + 2+ Repeat-Pitfall Promotion Candidates
  const originTallies = Object.fromEntries(ORIGIN_BUCKETS.map((b) => [b, 0]));
  const pitfallClusters = new Map();

  for (const r of list) {
    const area = r.area || 'repo-wide';
    for (const orig of r.bounceOrigins || []) {
      if (!ORIGIN_BUCKETS.includes(orig)) continue;
      originTallies[orig] += 1;
      const cKey = `${area}::${orig}`;
      if (!pitfallClusters.has(cKey)) {
        pitfallClusters.set(cKey, { key: cKey, area, origin: orig, issues: [], titles: [] });
      }
      const cl = pitfallClusters.get(cKey);
      if (!cl.issues.includes(r.issue)) {
        cl.issues.push(r.issue);
        cl.titles.push(r.title || `Issue #${r.issue}`);
      }
    }
  }

  const totalOrigins = Object.values(originTallies).reduce((a, b) => a + b, 0);
  const bounceOrigins = ORIGIN_BUCKETS.map((orig) => ({
    origin: orig,
    label: ORIGIN_LABELS[orig],
    count: originTallies[orig],
    pct: totalOrigins > 0 ? Math.round((originTallies[orig] / totalOrigins) * 100) : 0,
  }));

  const pitfallCandidates = [...pitfallClusters.values()]
    .filter((c) => c.issues.length >= 2 && !promotedSet.has(c.key))
    .sort((a, b) => b.issues.length - a.issues.length)
    .map((c) => {
      const tmpl = ORIGIN_RULE_TEMPLATES[c.origin] || ORIGIN_RULE_TEMPLATES.CODE_BUG;
      return {
        key: c.key,
        area: c.area,
        origin: c.origin,
        originLabel: ORIGIN_LABELS[c.origin],
        count: c.issues.length,
        issues: c.issues.sort((a, b) => a - b),
        titles: c.titles.slice(0, 3),
        suggestedRule: tmpl(c.area, c.issues),
      };
    });

  // 5. Cross-Family devFamily x advFamily Pairing Matrix
  const pairingMap = new Map();
  for (const r of gate4Evaluated) {
    const devFam = coarseModelFamily(r.devFamily || r.devModel || 'Unknown');
    const advFam = coarseModelFamily(r.advFamily || r.advModel || 'Unknown');
    const pairKey = `${devFam} → ${advFam}`;
    if (!pairingMap.has(pairKey)) {
      pairingMap.set(pairKey, { devFamily: devFam, advFamily: advFam, items: [] });
    }
    pairingMap.get(pairKey).items.push(r);
  }
  const byModelPairing = [...pairingMap.entries()]
    .map(([pairKey, { devFamily, advFamily, items }]) => {
      const clean = items.filter(
        (x) =>
          (x.advRounds || 0) <= 1 &&
          (x.bounceCycles || 0) === 0 &&
          !x.humanEscape &&
          (x.bounceOrigins || []).length === 0
      ).length;
      const bounced = items.filter(
        (x) =>
          (x.bounceCycles || 0) > 0 || (x.advRounds || 0) > 1 || (x.bounceOrigins || []).length > 0
      ).length;
      const avgAdvRounds =
        Math.round(
          (items.reduce((acc, x) => acc + Math.max(1, Number(x.advRounds || 1)), 0) / items.length) *
            10
        ) / 10;
      const hItems = items.filter(
        (x) => x.gate >= 5 || x.merged || x.humanEscape || (x.bounceCycles || 0) > 0
      );
      const hEsc = hItems.filter((x) => Boolean(x.humanEscape)).length;
      return {
        pairKey,
        devFamily,
        advFamily,
        tickets: items.length,
        merged: items.filter((x) => x.merged || x.gate === 6).length,
        cleanPassPct: Math.round((clean / items.length) * 100),
        bouncePct: Math.round((bounced / items.length) * 100),
        avgAdvRounds,
        humanEscapeCount: hEsc,
        humanEscapePct: hItems.length ? Math.round((hEsc / hItems.length) * 100) : 0,
      };
    })
    .sort((a, b) => b.tickets - a.tickets);

  const normalizedEscapes = (Array.isArray(humanEscapes) ? humanEscapes : [])
    .filter((e) => !repoSlug || !e.repo_slug || e.repo_slug === repoSlug)
    .map((e) => ({
      ...e,
      devFamily: coarseModelFamily(e.dev_model || e.devFamily || 'Unknown'),
      advFamily: coarseModelFamily(e.adv_model || e.advFamily || 'Unknown'),
    }));

  return {
    repoSlug,
    window: normWindow,
    totalTrackedAllTime,
    kpis: {
      trackedTickets,
      mergedTickets,
      cleanPassRatePct,
      cleanFirstPassPct: cleanPassRatePct,
      bounceRatePct,
      humanEscapeRatePct,
      avgCycleMinutes,
      avgWorkerSteps,
      totalQuota429s,
    },
    byModelFamily,
    byModelPairing,
    byArea,
    gateCycleTimes,
    bounceOrigins,
    pitfallCandidates,
    humanEscapes: normalizedEscapes,
  };
}

export function promotePitfallRule({
  repoRoot,
  pitfallsPath = '',
  area = 'repo-wide',
  origin = 'CODE_BUG',
  ruleText,
  issues = [],
}) {
  if (!repoRoot || !ruleText) {
    return { ok: false, error: 'Missing repoRoot or ruleText' };
  }
  const envPitfalls = (process.env.COORDINATOR_PITFALLS_PATH || '').trim();
  const filePath = pitfallsPath || envPitfalls || join(repoRoot, '.agents', 'coordinator', 'review-pitfalls.md');
  mkdirSync(dirname(filePath), { recursive: true });

  const sectionHeader = `## ${area}`;
  const issueNote = issues.length ? ` (from ${issues.map((i) => `#${i}`).join(', ')})` : '';
  const cleanRule = String(ruleText).trim().replace(/^-\s*/, '');
  const bullet = `- **[${origin}]** ${cleanRule}${cleanRule.includes('#') ? '' : issueNote}`;

  let content = existsSync(filePath)
    ? readFileSync(filePath, 'utf-8')
    : '# Repository Review Pitfalls\n\nArea-scoped guardrails distilled from recurring review findings.\n';

  if (content.includes(cleanRule)) {
    return { ok: true, alreadyPresent: true, path: filePath };
  }

  const lines = content.split('\n');
  const secIdx = lines.findIndex((l) => l.trim() === sectionHeader);
  if (secIdx >= 0) {
    lines.splice(secIdx + 1, 0, bullet);
    content = lines.join('\n');
  } else {
    if (!content.endsWith('\n')) content += '\n';
    content += `\n${sectionHeader}\n${bullet}\n`;
  }

  writeFileSync(filePath, content, 'utf-8');
  return { ok: true, alreadyPresent: false, path: filePath };
}

const defaultLedgerStore = new LedgerStore();

// ---------------------------------------------------------------------------
// Full 6-Gate Pipeline State Builder
// ---------------------------------------------------------------------------

export function buildFullState(
  {
    requestedSwarmId = '',
    currentConvId = '',
    explicitRepoDir = '',
    demo = false,
  } = {},
  fixture = null,
  runtimeOpts = {}
) {
  if (demo) {
    return buildDemoState();
  }

  const resolvedExplicitRepo = explicitRepoDir ? resolveMainGitRoot(explicitRepoDir) : '';
  const swarms = fixture
    ? fixture.swarm
      ? [fixture.swarm]
      : []
    : listSwarms(currentConvId, resolvedExplicitRepo);
  const activeSwarm = fixture
    ? fixture.swarm || null
    : selectSwarm(swarms, requestedSwarmId, currentConvId, resolvedExplicitRepo);
  if (!activeSwarm) {
    const fallbackRepoRoot =
      resolvedExplicitRepo ||
      resolveMainGitRoot(process.env.COORDINATOR_TARGET_REPO || '') ||
      resolveMainGitRoot(process.cwd()) ||
      PLUGIN_ROOT;
    if (!fixture) {
      kickRepoRefresh(fallbackRepoRoot, false);
    }
    const rc = getRepoCache(fallbackRepoRoot);
    return {
      demo: false,
      nowUtc: new Date().toISOString(),
      repo: rc.info.data,
      swarms: [],
      swarm: null,
      quotaPools: quotaCache.pools,
      availableModels: quotaCache.models,
      worktrees: rc.worktrees.summary,
      tickets: [],
      reviewQueue: [],
      reviewDigestMarkdown: formatReviewDigestMarkdown([], rc.info.data),
      upNext: buildUpNextQueue(rc.backlog.data, [], rc.info.data?.webBaseUrl || ''),
      daemons: [],
      escalation: null,
    };
  }

  const {
    id: swarmId,
    isLocalBoard,
    appData,
    boardPath,
    title,
    members: rawMembers = {},
  } = activeSwarm;
  const boardMsgs = fixture ? fixture.boardMsgs || [] : parseBoardJsonlFile(boardPath);

  const enrichedMembers = {};
  for (const [name, m] of Object.entries(rawMembers)) {
    const conv = m?.conversation_id || '';
    const tr = fixture ? m?.tr || null : summarizeTranscript(appData, conv);
    let state = 'waiting';
    if (m?.killed) state = 'killed';
    else if (tr) {
      state = tr.runState;
      if (state === 'working' && Date.now() - tr.mtime > STALL_MS) state = 'stalled';
    } else if (m?.wake_mode === 'working') {
      state = 'working';
    }

    enrichedMembers[name] = {
      name,
      conversationId: conv,
      role: m?.role || 'worker',
      model: m?.applied_model || m?.desired_model || m?.model || 'inherit',
      killed: Boolean(m?.killed),
      state,
      lastReadSeq: m?.last_read_seq || 0,
      steps: tr?.totalSteps || 0,
      activity: m?.killed ? 'Reaped after gate completion' : tr?.lastActivity || 'Idle',
      quotaError: Boolean(!m?.killed && tr?.quotaError),
      errorReason: !m?.killed ? tr?.errorReason || '' : '',
      tail: tr?.tail || [],
      tr,
    };
  }

  const repoRoot = fixture
    ? fixture.repoRoot || activeSwarm.repoRoot || PLUGIN_ROOT
    : resolvedExplicitRepo || inferRepoRootFromSwarm(activeSwarm, boardMsgs, enrichedMembers);
  if (!fixture) {
    kickRepoRefresh(repoRoot, false);
  }
  const rc = getRepoCache(repoRoot);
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
  const archivedBoardMsgs = Array.isArray(archiveData?.boardMsgs) ? archiveData.boardMsgs : [];
  const seenBoardMsgKeys = new Set();
  const ticketBoardMsgs = [];
  for (const m of [...archivedBoardMsgs, ...boardMsgs]) {
    if (!m || typeof m.seq !== 'number') continue;
    const mKey = `${m.seq}:${m.issue ?? ''}:${m.time || ''}:${m.agent || ''}:${m.text || ''}`;
    if (seenBoardMsgKeys.has(mKey)) continue;
    seenBoardMsgKeys.add(mKey);
    ticketBoardMsgs.push(m);
  }
  const prsList = fixture ? fixture.prs || [] : rc.prs.list;
  const prsUpdatedAt = fixture ? fixture.prsUpdatedAt ?? 0 : rc.prs.updatedAt;
  const backlogData = fixture
    ? fixture.backlog !== undefined
      ? fixture.backlog
      : null
    : rc.backlog.data;
  const baseIssuesMap = fixture ? fixture.issues || {} : rc.issues.map;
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

  const prByIssue = new Map();
  const prByNumber = new Map();
  const prOwnersByNumber = new Map();
  for (const pr of prsList) {
    prByNumber.set(pr.number, pr);
    const prIssues = extractIssuesFromPr(pr);
    if (prIssues.length > 0) {
      let owners = prOwnersByNumber.get(pr.number);
      if (!owners) {
        owners = new Set();
        prOwnersByNumber.set(pr.number, owners);
      }
      for (const iss of prIssues) {
        prByIssue.set(iss, pr);
        owners.add(iss);
      }
    }
  }

  const issueSet = new Set();
  const workersByIssue = new Map();

  for (const mem of Object.values(enrichedMembers)) {
    const parsedWorker = parseWorkerNameIssues(mem.name);
    if (parsedWorker) {
      for (const issue of parsedWorker.issues) {
        issueSet.add(issue);
        if (!workersByIssue.has(issue)) workersByIssue.set(issue, []);
        workersByIssue.get(issue).push({ kind: parsedWorker.kind, ...mem });
      }
    }
  }

  for (const tr of transitions) {
    const n = Number(tr.issue);
    if (n > 0 && !skipTrackerIssues.has(n)) {
      issueSet.add(n);
    }
  }

  for (const msg of ticketBoardMsgs) {
    if (typeof msg.issue === 'number' && msg.issue > 0 && !skipTrackerIssues.has(msg.issue)) {
      issueSet.add(msg.issue);
    }
    for (const m of String(msg.text || '').matchAll(TAG_ISSUE_RE)) {
      const n = Number(m[1]);
      if (workersByIssue.has(n) || !skipTrackerIssues.has(n)) {
        if (
          isLocalBoard ||
          workersByIssue.has(n) ||
          /PLAN_APPROVED|FAST_TRACK_APPROVED|RED_TESTS|TESTS_APPROVED|DRAFT_PR|TAKEOVER|MERGED|@dev-|@test-rev-|@adv-rev-/.test(
            msg.text || ''
          )
        ) {
          issueSet.add(n);
        }
      }
    }
  }

  for (const [iss, pr] of prByIssue.entries()) {
    if (!pr.is_bot_pr) issueSet.add(iss);
  }

  const tickets = [];
  for (const issue of [...issueSet].sort((a, b) => a - b)) {
    const issueWorkers = workersByIssue.get(issue) || [];
    const workerNames = new Set(issueWorkers.map((w) => w.name));
    const issueTransitions = transitions.filter((tr) => Number(tr.issue) === issue);

    const hasOpenPrForIssue = prByIssue.has(issue);
    let linkedPrNum = hasOpenPrForIssue ? prByIssue.get(issue).number : null;
    let latestLinkedPrMs = 0;
    if (!hasOpenPrForIssue) {
      for (const tr of issueTransitions) {
        if (Number(tr.pr) > 0) {
          const owners = prOwnersByNumber.get(Number(tr.pr));
          if (!owners || owners.size === 0 || owners.has(issue)) {
            const tMs = parseBoardTimeMs(tr.ts);
            if (linkedPrNum === null || tMs >= latestLinkedPrMs) {
              linkedPrNum = Number(tr.pr);
              if (tMs > 0) latestLinkedPrMs = tMs;
            }
          }
        }
      }
    }

    let epicLabel = '';
    const events = [];

    for (const msg of ticketBoardMsgs) {
      const txt = String(msg.text || '');
      const mentionsIssueTag =
        msg.issue === issue ||
        txt.includes(`[#${issue}]`) ||
        new RegExp(`\\bissue\\s+#${issue}\\b`, 'i').test(txt) ||
        new RegExp(`\\(\\s*(?:(?:Closes|Part\\s+of)\\s+)?#${issue}\\b`, 'i').test(txt);
      const mentionsWorker = [...workerNames].some(
        (wn) => txt.includes(`@${wn}`) || msg.agent === wn
      );
      const mentionsLinkedPr =
        linkedPrNum && new RegExp(`\\bPR\\s+#?${linkedPrNum}\\b|#${linkedPrNum}\\b`, 'i').test(txt);

      if (mentionsIssueTag || mentionsWorker || mentionsLinkedPr) {
        if (!hasOpenPrForIssue) {
          const extractedPr = extractTicketPrNumber(txt, {
            issue,
            agent: msg.agent || '',
            workerNames,
          });
          if (extractedPr) {
            const owners = prOwnersByNumber.get(extractedPr);
            if (!owners || owners.size === 0 || owners.has(issue)) {
              const mMs = parseBoardTimeMs(msg.time || '');
              if (linkedPrNum === null || mMs >= latestLinkedPrMs || latestLinkedPrMs === 0) {
                linkedPrNum = extractedPr;
                if (mMs > 0) latestLinkedPrMs = mMs;
              }
            }
          }
        }
        const epicMatch = /Parent:\s*Epic\s*#(\d+)/i.exec(txt);
        if (epicMatch) {
          epicLabel = `E#${epicMatch[1]}`;
        }
        events.push({
          seq: msg.seq,
          time: (msg.time || '').split(' ')[1] || msg.time || '',
          rawTime: msg.time || '',
          agent: msg.agent || '',
          kind: msg.kind || 'post',
          text: oneLine(txt.replace(new RegExp(`^\\[#${issue}\\]\\s*`), ''), 220),
          rawText: txt,
        });
      }
    }

    const pr = prByIssue.get(issue) || (linkedPrNum ? prByNumber.get(linkedPrNum) : null) || null;
    const ghIssue = issuesMap[issue] || null;
    const fixtureWt =
      fixture?.worktreesByIssue?.[issue] || fixture?.worktreesByIssue?.[String(issue)] || null;
    const wtPath = fixture
      ? fixtureWt?.path ||
        (fixture.worktrees || fixture.appDataDirs
          ? findWorktreeForIssue(
              swarmId,
              { worktrees: { summary: fixture.worktrees || { items: [] } } },
              issue,
              { appDataDirs: fixture.appDataDirs || [] }
            )
          : null)
      : findWorktreeForIssue(swarmId, rc, issue);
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

    const ticket = inferTicketFromSignals({
      issue,
      events,
      issueTransitions,
      issueWorkers,
      workerNames,
      pr,
      prsUpdatedAt,
      linkedPrNum,
      ghIssue,
      webBaseUrl: repoInfo.webBaseUrl,
      settleWindowSeconds: repoInfo.settleSeconds ?? 300,
      epicLabel,
      paused: Boolean(!fixture && operatorState.pausedIssues[String(issue)]),
      worktree: resolvedWorktree,
      prMgrDaemon: enrichedMembers['pr-mgr'] || null,
    });
    tickets.push(ticket);
  }

  const activeLedgerStore = runtimeOpts?.ledgerStore || defaultLedgerStore;
  const hasExplicitNow =
    typeof runtimeOpts?.nowMs === 'number' || typeof fixture?.nowMs === 'number';
  const evalNowMs = runtimeOpts?.nowMs || fixture?.nowMs || Date.now();

  if (!fixture && tickets.length > 0 && repoInfo?.repoSlug) {
    activeLedgerStore.recordSnapshot({
      repoSlug: repoInfo.repoSlug,
      tickets,
      nowMs: evalNowMs,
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
            activity: mem.activity,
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

  let escalation = null;
  const erroredAgent = [...daemons, ...nonSys.filter((m) => !m.killed)].find(
    (a) => a.state === 'error'
  );
  if (erroredAgent) {
    const escKey = `${swarmId}:err:${erroredAgent.name}:${erroredAgent.steps}`;
    if (!operatorState.dismissedEscalations[escKey]) {
      escalation = {
        key: escKey,
        kind: 'runtime_error',
        conversationId: erroredAgent.conversationId || '',
        source: `@${erroredAgent.name}${erroredAgent.model ? ` (${erroredAgent.model})` : ''}`,
        text: oneLine(erroredAgent.errorReason || erroredAgent.activity, 380),
      };
    }
  }
  const coord = enrichedMembers.coordinator;
  if (!escalation && coord?.tr && coord.state === 'waiting' && !coord.tr.parkedInSwarmWait) {
    const content = coord.tr.lastPlannerContent || '';
    if (
      coord.tr.askedQuestion ||
      /\?|confirm|decision|ambiguit|Merge Danger|workflow scope|approve/i.test(content)
    ) {
      const escKey = `${swarmId}:${coord.steps}`;
      if (!operatorState.dismissedEscalations[escKey]) {
        escalation = {
          key: escKey,
          source: 'Coordinator',
          text: oneLine(content, 380),
        };
      }
    }
  }
  if (!escalation) {
    const trippedTicket = tickets.find((t) => t.loopGuard?.tripped);
    if (trippedTicket) {
      const escKey = `${swarmId}:loopcap:${trippedTicket.issue}:${trippedTicket.loopGuard.advTotalRounds}:${trippedTicket.loopGuard.bounceCycles}:${trippedTicket.loopGuard.testChangesRounds}`;
      if (!operatorState.dismissedEscalations[escKey]) {
        escalation = {
          key: escKey,
          source: `Loop Circuit Breaker · #${trippedTicket.issue}${trippedTicket.pr ? ` (PR #${trippedTicket.pr.number})` : ''}`,
          text:
            trippedTicket.loopGuard.reason ||
            `Ticket #${trippedTicket.issue} reached the dev/review iteration cap — referee or break loop to avoid whack-a-mole.`,
        };
      }
    }
  }
  if (!escalation) {
    for (let i = boardMsgs.length - 1; i >= Math.max(0, boardMsgs.length - 12); i--) {
      const m = boardMsgs[i];
      if (
        /workflow`?\s+scope|OAuth.*workflow|NEEDS_USER|READY_FOR_HUMAN|LOOP_CAP_REACHED|REVIEW_CONFLICT/i.test(
          m.text || ''
        )
      ) {
        const escKey = `${swarmId}:board:${m.seq}`;
        if (!operatorState.dismissedEscalations[escKey]) {
          escalation = {
            key: escKey,
            source: m.agent || 'pr-mgr',
            text: oneLine(m.text, 380),
          };
          break;
        }
      }
    }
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

  const reviewQueue = sortHumanReviewQueue(visibleTickets);
  const reviewDigestMarkdown = formatReviewDigestMarkdown(reviewQueue, repoInfo);
  const effectiveWebBaseUrl = fixture?.webBaseUrl || repoInfo?.webBaseUrl || '';
  const upNext = buildUpNextQueue(backlogData, tickets, effectiveWebBaseUrl);

  return {
    demo: false,
    nowUtc: new Date().toISOString(),
    repo: repoInfo,
    swarms: swarms.map((s) => ({
      id: s.id,
      shortId: s.id.slice(0, 8),
      title: s.title,
      isLocalBoard: Boolean(s.isLocalBoard),
      memberCount: s.memberCount,
      updatedAt: s.updatedAt,
    })),
    swarm: {
      id: swarmId,
      shortId: swarmId.slice(0, 8),
      title,
      mode: isLocalBoard ? 'local-board' : 'swarm',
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
    quotaPools: quotaCache.pools,
    availableModels: quotaCache.models,
    worktrees: rc.worktrees.summary,
    daemons,
    escalation,
    reviewQueue,
    reviewDigestMarkdown,
    upNext,
    tickets: visibleTickets,
  };
}

// ---------------------------------------------------------------------------
// Self-Test CLI & SidecarApp Server Startup (Only When Executed Directly)
// ---------------------------------------------------------------------------

const isMainModule = Boolean(process.argv[1] && resolve(process.argv[1]) === __filename);

async function runSelftest() {
  const isDemo = process.argv.includes('--demo');
  if (!isDemo) {
    const root = resolveMainGitRoot(process.env.COORDINATOR_TARGET_REPO || process.cwd()) || PLUGIN_ROOT;
    await Promise.all([
      refreshQuota(true),
      refreshRepoInfo(root, true),
      refreshPrs(root, true),
      refreshWorktrees(root, true),
      refreshIssues(root, true),
      refreshBacklog(root, true),
    ]);
  }
  const snap = buildFullState({ demo: isDemo });
  const scorecard = isDemo
    ? computeScorecard(DEMO_LEDGER_RECORDS, {
        repoSlug: DEMO_REPO_INFO.repoSlug,
        humanEscapes: DEMO_HUMAN_ESCAPES,
      })
    : computeScorecard(defaultLedgerStore.getTicketRecords({ repoSlug: snap.repo?.repoSlug }), {
        repoSlug: snap.repo?.repoSlug || '',
        humanEscapes: readHumanEscapes(snap.repo?.repoRoot || '', snap.repo?.repoSlug || ''),
      });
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
  const root = resolveMainGitRoot(fsPath);
  return root || '';
}

export function buildBoardHtml({ cssOverride = null, jsOverride = null } = {}) {
  const html = readFileSync(join(__dirname, 'index.html'), 'utf-8');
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

async function startSidecarServer() {
  const { SidecarApp, Response } = await import('sidecar_sdk');
  const app = new SidecarApp();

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

  app.api(
    '/api/state',
    (query) => {
      const demo = query?.demo === '1' || query?.demo === 'true' || query?.demo === true;
      const requestedSwarmId = typeof query?.swarmId === 'string' ? query.swarmId : '';
      const currentConvId =
        typeof query?.conversationId === 'string'
          ? query.conversationId
          : app.config.conversationId || '';
      const explicitRepoDir = resolveWorkspaceRepoDir(query?.workspaceUri);
      return buildFullState({ requestedSwarmId, currentConvId, explicitRepoDir, demo });
    },
    'GET'
  );

  app.api(
    '/api/scorecard',
    (query) => {
      const demo = query?.demo === '1' || query?.demo === 'true' || query?.demo === true;
      const windowMode = query?.window === 'last20' ? 'last20' : 'all';
      const promotedKeys = Object.keys(operatorState.promotedPitfalls || {});
      if (demo) {
        return {
          demo: true,
          repo: DEMO_REPO_INFO,
          ...computeScorecard(DEMO_LEDGER_RECORDS, {
            repoSlug: DEMO_REPO_INFO.repoSlug,
            promotedKeys,
            window: windowMode,
            humanEscapes: DEMO_HUMAN_ESCAPES,
          }),
        };
      }
      const requestedSwarmId = typeof query?.swarmId === 'string' ? query.swarmId : '';
      const currentConvId =
        typeof query?.conversationId === 'string'
          ? query.conversationId
          : app.config.conversationId || '';
      const explicitRepoDir = resolveWorkspaceRepoDir(query?.workspaceUri);
      const snap = buildFullState({
        requestedSwarmId,
        currentConvId,
        explicitRepoDir,
        demo: false,
      });
      const repoSlug =
        (typeof query?.repoSlug === 'string' && query.repoSlug) || snap.repo?.repoSlug || '';
      const records = defaultLedgerStore.getTicketRecords({ repoSlug });
      const humanEscapes = readHumanEscapes(snap.repo?.repoRoot || '', repoSlug);
      return {
        demo: false,
        repo: snap.repo,
        ...computeScorecard(records, {
          repoSlug,
          promotedKeys,
          window: windowMode,
          humanEscapes,
        }),
      };
    },
    'GET'
  );

  app.api(
    '/api/action',
    (body) =>
      executeOperatorAction(body, {
        fallbackConvId: app.config.conversationId || '',
        sendToConversation,
      }),
    'POST'
  );

  kickRepoRefresh(resolveMainGitRoot(process.cwd()) || PLUGIN_ROOT, true);
  await app.run();
}

function appendLocalBoardDirective(repoRoot, { issue = null, text = '', kind = 'directive' } = {}) {
  if (!repoRoot || !text) return Promise.resolve(false);
  const formatted =
    issue && !text.includes(`[#${issue}]`)
      ? `[#${issue}] @coordinator ${text}`
      : text.includes('@coordinator')
      ? text
      : `@coordinator ${text}`;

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

function resolvedOrFallbackRepoRoot(explicitRepoDir, fallbackRoot) {
  if (explicitRepoDir) {
    const main = resolveMainGitRoot(explicitRepoDir);
    if (main) return main;
  }
  return fallbackRoot || PLUGIN_ROOT;
}

export async function executeOperatorAction(
  body,
  { snap: explicitSnap = null, fallbackConvId = '', sendToConversation = null } = {}
) {
  const action = String(body?.action || '');
  const swarmId = String(body?.swarmId || '');
  const currentConvId = String(body?.conversationId || fallbackConvId || '');
  const issue = body?.issue ? Number(body.issue) : null;
  const isDemo = Boolean(body?.demo);

  if (isDemo) {
    if (action === 'promote_pitfall' || action === 'graduate_pitfall') {
      const key = String(body?.key || '');
      if (key) operatorState.promotedPitfalls[key] = true;
      return {
        ok: true,
        demo: true,
        message:
          action === 'graduate_pitfall'
            ? '[Demo Mode] Simulated graduating repeat catch into a deterministic verify-gate / lint check.'
            : '[Demo Mode] Simulated promoting guardrail to .agents/coordinator/review-pitfalls.md.',
      };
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

  const explicitRepoDir = resolveWorkspaceRepoDir(body?.workspaceUri);
  const snap =
    explicitSnap ||
    buildFullState({ requestedSwarmId: swarmId, currentConvId, explicitRepoDir });
  const repoInfo = snap.repo || readLocalRepoMetadataSync(PLUGIN_ROOT);
  const repoRoot = resolvedOrFallbackRepoRoot(explicitRepoDir, repoInfo.repoRoot);

  if (action === 'set_cross_family') {
    const enabled = Boolean(body?.enabled);
    const coordDir = join(repoRoot, '.agents', 'coordinator');
    mkdirSync(coordDir, { recursive: true });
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
    appendLocalBoardFallbackSync(repoRoot, { text: `@coordinator [POLICY] ${policyNote}`, kind: 'directive' });

    const targetConv =
      snap.swarm?.mode === 'swarm' && ID_RE.test(snap.swarm.id)
        ? snap.swarm.id
        : ID_RE.test(currentConvId)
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
    await Promise.all([
      refreshQuota(true),
      refreshRepoInfo(repoRoot, true),
      refreshPrs(repoRoot, true),
      refreshWorktrees(repoRoot, true),
      refreshIssues(repoRoot, true),
      refreshBacklog(repoRoot, true),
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
      saveOperatorState(operatorState);
    }
    return { ok: true, message: 'Escalation banner dismissed.' };
  }

  if (action === 'promote_pitfall') {
    const key = String(body?.key || '');
    const area = String(body?.area || 'repo-wide');
    const origin = String(body?.origin || 'CODE_BUG');
    const ruleText = String(body?.ruleText || '').trim();
    const issues = Array.isArray(body?.issues) ? body.issues.map((n) => Number(n)).filter(Boolean) : [];
    const res = promotePitfallRule({ repoRoot, area, origin, ruleText, issues });
    if (!res.ok) return res;
    if (key) {
      operatorState.promotedPitfalls[key] = true;
      saveOperatorState(operatorState);
    }
    return {
      ok: true,
      path: res.path,
      message: res.alreadyPresent
        ? `Guardrail already present in .agents/coordinator/review-pitfalls.md.`
        : `Appended ${area} [${origin}] guardrail to .agents/coordinator/review-pitfalls.md.`,
    };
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

  const effectiveSwarmId = swarmId || snap.swarm?.id || '';
  const isLocalBoard =
    snap.swarm?.mode === 'local-board' || effectiveSwarmId.startsWith('local-');
  const targetConvId = ID_RE.test(effectiveSwarmId)
    ? effectiveSwarmId
    : ID_RE.test(currentConvId)
    ? currentConvId
    : '';

  if (!isLocalBoard && !targetConvId) {
    return {
      ok: false,
      error: 'No active Coordinator swarm or conversation selected.',
    };
  }

  async function deliverCoordinatorMessage(msg, { directConvId = '' } = {}) {
    if (isLocalBoard) {
      await appendLocalBoardDirective(repoRoot, { issue, text: msg, kind: 'directive' });
    }
    const dest = directConvId && ID_RE.test(directConvId) ? directConvId : targetConvId;
    if (dest && typeof sendToConversation === 'function') {
      sendToConversation(dest, msg);
      return { wokeConversation: true };
    }
    return { wokeConversation: false };
  }

  if (action === 'revive') {
    const msg = isLocalBoard
      ? `[Operator UI] Read pending local board updates via python3 "${BUNDLED_COORD_CLI}" --repo-dir "${repoRoot}" board --read --json, inspect active worktrees/subagents, and continue ticket gates.`
      : '[Operator UI] Check swarm{action:"status"} now, revive @monitor, @pr-mgr, or any stopped workers after restart, and continue active ticket gates.';
    await deliverCoordinatorMessage(msg);
    return { ok: true, message: 'Sent revive & status check pulse to Coordinator.' };
  }

  if (action === 'directive') {
    const text = String(body?.text || '').trim();
    if (!text) return { ok: false, error: 'Directive text cannot be empty' };
    const prefix = issue ? `[Operator UI · #${issue}]` : '[Operator UI]';
    if (body?.escalationKey) {
      operatorState.dismissedEscalations[String(body.escalationKey)] = true;
      saveOperatorState(operatorState);
    }
    const { wokeConversation } = await deliverCoordinatorMessage(`${prefix} ${text}`);
    return {
      ok: true,
      message: wokeConversation
        ? `Sent directive to Coordinator${issue ? ` for #${issue}` : ''}.`
        : `Recorded directive on local board${issue ? ` for #${issue}` : ''}.`,
    };
  }

  if (action === 'pause_ticket' && issue) {
    operatorState.pausedIssues[String(issue)] = true;
    saveOperatorState(operatorState);
    await deliverCoordinatorMessage(
      `[Operator UI · #${issue}] Hold/pause any further gate dispatches or transitions on #${issue} until I resume it; keep all other tickets moving normally.`
    );
    return { ok: true, message: `Paused #${issue} and notified Coordinator.` };
  }

  if (action === 'resume_ticket' && issue) {
    delete operatorState.pausedIssues[String(issue)];
    saveOperatorState(operatorState);
    await deliverCoordinatorMessage(
      `[Operator UI · #${issue}] Resume normal gate progression on #${issue}.`
    );
    return { ok: true, message: `Resumed #${issue} and notified Coordinator.` };
  }

  if (action === 'rerun_adversarial' && issue) {
    const prNum = body?.prNumber ? ` (PR #${Number(body.prNumber)})` : '';
    const headInfo = body?.headOid ? ` on current head ${String(body.headOid)}` : '';
    await deliverCoordinatorMessage(
      `[Operator UI · #${issue}] Dispatch a fresh tier-safe cross-family adversarial review pass on #${issue}${prNum}${headInfo}, post the round verdict (` +
        '`### Adversarial Review — Round <K> (<sha>) — LGTM` or blocking issues with `ORIGIN: ...`) on the PR, and only hand back to @pr-mgr once LGTM is recorded on head.'
    );
    return { ok: true, message: `Requested fresh adversarial re-review on #${issue}${prNum}.` };
  }

  if (action === 'bounce_to_dev' && issue) {
    const prNum = body?.prNumber ? `PR #${Number(body.prNumber)}` : `issue #${issue}`;
    const headInfo = body?.headOid ? ` (head ${String(body.headOid)})` : '';
    await deliverCoordinatorMessage(
      `[Operator UI · #${issue}] ${prNum}${headInfo} has requested changes / unresolved review findings. Bounce it back through the loop: wake @dev-${issue} to fix the findings and run verify-gate, then run a fresh cross-family adversarial re-review on the new SHA before returning ${prNum} to @pr-mgr.`
    );
    return { ok: true, message: `Bounced #${issue} (${prNum}) back to dev + re-review loop.` };
  }

  if (action === 'plan_of_3' && issue) {
    await deliverCoordinatorMessage(
      `[Operator UI · #${issue} · Plan-of-3] Run Gate 1 read-only Best-of-3 architecture planning on #${issue}: if run_workflow is available, call run_workflow(ScriptPath="${BEST_OF_PLAN_WORKFLOW}", Args={"issue": ${issue}, "repo_dir": "${repoRoot}", "model": "pro"}, Description="Gate 1 Plan-of-3 for #${issue}"); otherwise dispatch 3 parallel read-only invoke_subagent planners (minimal-diff, concurrency/security, testability) and synthesize the winning AC1..ACk plan for dev-${issue}.`
    );
    return { ok: true, message: `Dispatched Gate 1 Plan-of-3 workflow for #${issue}.` };
  }

  if (action === 'ui_variants' && issue) {
    await deliverCoordinatorMessage(
      `[Operator UI · #${issue} · UI Prototype-of-3] Run the 3-variant UI prototype flow on #${issue}: if run_workflow is available, call run_workflow(ScriptPath="${UI_VARIANTS_WORKFLOW}", Args={"issue": ${issue}, "repo_dir": "${repoRoot}", "model": "pro"}, Description="3-Variant UI Prototype for #${issue}"); otherwise use invoke_subagent in an isolated worktree to push ?variant=A|B|C onto throwaway branch prototype/${issue}-variants and show me the 3 options before full TDD.`
    );
    return { ok: true, message: `Dispatched 3-Variant UI Prototype workflow for #${issue}.` };
  }

  if (action === 'break_loop' && issue) {
    const prNum = body?.prNumber ? ` (PR #${Number(body.prNumber)})` : '';
    await deliverCoordinatorMessage(
      `[Operator UI · #${issue} · Break Review Loop] Stop any further worker-to-worker review iterations on #${issue}${prNum} so we don't play whack-a-mole. Inspect the current diff once yourself: log any non-P0/stylistic residual items via coord_cli.py append-nits, post LOOP_RESOLVED on the board, and advance #${issue}${prNum} cleanly (or ask me in chat only if a true P0/spec blocker remains).`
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
    const prNumber = Number(body?.prNumber || 0);
    if (!prNumber) return { ok: false, error: 'No PR number linked yet' };
    const ghCli = repoInfo.ghCli || 'gh';
    await deliverCoordinatorMessage(
      `[Operator UI · #${issue}] Verify local & CI checks on PR #${prNumber} are green, flip PR #${prNumber} from Draft to Ready (${ghCli} pr ready ${prNumber}), and post TAKEOVER PR #${prNumber} to @pr-mgr.`
    );
    return { ok: true, message: `Requested Coordinator to flip PR #${prNumber} Ready → pr-mgr.` };
  }

  if (action === 'graduate_pitfall') {
    const key = String(body?.key || '');
    const area = String(body?.area || 'repo-wide');
    const origin = String(body?.origin || 'CODE_BUG');
    const issues = Array.isArray(body?.issues) ? body.issues.map((n) => Number(n)).filter(Boolean) : [];
    const issueTxt = issues.length ? ` (seen on ${issues.map((n) => `#${n}`).join(', ')})` : '';
    if (key) {
      operatorState.promotedPitfalls[key] = true;
      saveOperatorState(operatorState);
    }
    await deliverCoordinatorMessage(
      `[Operator UI · Graduate Pitfall] Area "${area}" has recurring ${origin} catches${issueTxt}. Graduate this pattern into a deterministic automated check (repository hygiene test, linter rule, or verify-gate check) so CI catches it mechanically rather than relying on prose review checklists.`
    );
    return {
      ok: true,
      message: `Requested Coordinator to graduate ${area} [${origin}] into a deterministic check.`,
    };
  }

  if (action === 'distill_escape') {
    const prNumber = Number(body?.pr || body?.prNumber || 0);
    if (!prNumber) return { ok: false, error: 'Missing PR number for distill_escape' };
    const area = String(body?.area || 'unscoped');
    const summary = String(body?.summary || '').trim();
    const issueTxt = issue ? ` (#${issue}, ${area})` : ` (${area})`;
    const summaryTxt = summary ? ` Reviewer finding: "${oneLine(summary, 220)}".` : '';
    await deliverCoordinatorMessage(
      `[Operator UI · Distill Human Escape · PR #${prNumber}] Inspect captured escape on PR #${prNumber}${issueTxt} via \`python3 "${BUNDLED_COORD_CLI}" --repo-dir "${repoRoot}" escapes --undistilled --json\`.${summaryTxt} Automate a deterministic hygiene/lint check where feasible or add a concise [${area}] bullet to .agents/coordinator/review-pitfalls.md, then run \`python3 "${BUNDLED_COORD_CLI}" --repo-dir "${repoRoot}" escapes --mark-distilled ${prNumber}\`.`
    );
    return {
      ok: true,
      message: `Requested Coordinator to distill human escape from PR #${prNumber}.`,
    };
  }

  if (action === 'dispatch_issue' && issue) {
    await deliverCoordinatorMessage(
      `[Operator UI · #${issue} · Gate 0 Dispatch] Dispatch issue #${issue} into Gate 1 now: verify zero file-lock overlap against open PRs via coord_cli.py backlog --json, route onto a healthy model pool, and spawn dev-${issue}.`
    );
    return { ok: true, message: `Requested Coordinator to dispatch #${issue} into Gate 1.` };
  }

  if (action === 'dispatch_wave') {
    const rawIds = Array.isArray(body?.issues)
      ? body.issues.map((n) => Number(n)).filter(Boolean)
      : snap.upNext?.disjointReadyIds || [];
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

  return { ok: false, error: `Unknown action: ${action}` };
}

if (isMainModule) {
  if (process.argv.includes('--selftest')) {
    await runSelftest();
    process.exit(0);
  } else {
    await startSidecarServer();
  }
}
