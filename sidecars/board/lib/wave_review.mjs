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

// The board side of the Wave Review tab.
//
// GET /api/wave-review runs `coord_cli.py wave-review --json` for the page's project and
// keeps the answer until the head commit or one of the runtime files it reads changes. On
// top of the CLI answer it adds what the tab shows and the CLI does not carry: each file's
// diff, the diff of each fix commit the swarm made after a review finding, the changes
// since the reviewer last looked, and the pinned verification strip.
//
// POST /api/wave-review/{comment,approve,request-fixes} write to the commit-pinned review
// ledger through the same CLI and then tell the Coordinator on the swarm's board. A board
// with no swarm selected, a project that is not set up, or COORD_VIEW_ONLY=1 is view-only:
// those routes answer 403 and change nothing.

import { execFile } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { executeOperatorAction } from './actions.mjs';
import { BUNDLED_COORD_CLI } from './pollers.mjs';
import { runtimeStateDir, safeRealpath } from './runtime.mjs';
import { buildFullState, workspaceOfRequest } from './state.mjs';
import { parseOptionalFiniteNumber } from './wave_receipts.mjs';

export const WAVE_REVIEW_CACHE_MAX = 24;
const CLI_TIMEOUT_MS = 90_000;
const GIT_TIMEOUT_MS = 30_000;
const MAX_BUFFER = 64 * 1024 * 1024;
const FILE_DIFF_MAX_BYTES = 200 * 1024;
const ALL_DIFFS_MAX_BYTES = 3 * 1024 * 1024;
const FIX_DIFF_MAX_BYTES = 120 * 1024;
const FIX_DIFF_MAX_COMMITS = 30;
const SINCE_DIFF_MAX_BYTES = 1024 * 1024;
const COMMENT_MAX_CHARS = 4000;
const SUMMARY_MAX_CHARS = 2000;
const REVIEWER_MAX_CHARS = 120;
const COMMENT_KINDS = new Set(['fix', 'nit', 'question']);
const PROFILES = new Set(['traditional', 'agent_optimized']);
const REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const WAVE_REF_RE = /^preview\/wave-([1-9][0-9]{0,8})$/;
const DELIVERY_MODES = new Set(['github_pr', 'local_branch', 'wave_preview']);
const REVIEW_SURFACES = new Set(['github', 'coordinator_ui']);
const HEADS_MAX_WAVES = 50;
const HEADS_MAX_PRS = 100;
const PR_TITLE_MAX_CHARS = 200;
const LOCAL_GUIDED_REVIEW_ORIGIN = 'http://localhost:8080';
const LOCAL_SERVE_CMD = 'guided-review serve --repo .';

const waveReviewCache = new Map();

export function clearWaveReviewCache() {
  waveReviewCache.clear();
}

// Drop every cached answer for one project, after a write to its review ledger.
function evictWaveReviewCache(root) {
  for (const key of [...waveReviewCache.keys()]) {
    try {
      if (JSON.parse(key)[0] === root) waveReviewCache.delete(key);
    } catch {
      waveReviewCache.delete(key);
    }
  }
}

function runFile(cmd, args, { cwd, env = null, timeout = GIT_TIMEOUT_MS } = {}) {
  return new Promise((resolvePromise) => {
    execFile(
      cmd,
      args,
      {
        cwd,
        timeout,
        maxBuffer: MAX_BUFFER,
        encoding: 'utf-8',
        env: env ? { ...process.env, ...env } : process.env,
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
        resolvePromise({ code, stdout: String(stdout || ''), stderr: String(stderr || ''), error: err || null });
      }
    );
  });
}

async function git(dir, args) {
  // Paths with non-ASCII characters are printed as they are, the same way wave_review.py reads them.
  const res = await runFile('git', ['-c', 'core.quotePath=false', '-C', dir, ...args], { cwd: dir });
  return res.code === 0 ? res.stdout : null;
}

async function resolveCommit(dir, ref) {
  const text = String(ref || '').trim();
  if (!text || text.startsWith('-')) return null;
  const out = await git(dir, ['rev-parse', '--verify', '--quiet', `${text}^{commit}`]);
  const sha = out ? out.trim() : '';
  return /^[0-9a-f]{7,64}$/.test(sha) ? sha : null;
}

// The head the CLI will read: the ref itself, or its origin copy when only that exists.
async function resolveHead(dir, ref) {
  const sha = await resolveCommit(dir, ref);
  if (sha) return sha;
  return String(ref).startsWith('origin/') ? null : resolveCommit(dir, `origin/${ref}`);
}

// A file's change stamp: its modification time and its size. The size catches a write
// that lands within the same clock tick as the one before.
function mtimeOf(path) {
  try {
    const st = statSync(path);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return '';
  }
}

function runtimeFile(root, name) {
  return join(root, '.agents', 'coordinator', 'runtime', name);
}

function readJsonlRows(path) {
  let text = '';
  try {
    text = readFileSync(path, 'utf-8');
  } catch {
    return [];
  }
  const rows = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const row = JSON.parse(trimmed);
      if (row && typeof row === 'object' && !Array.isArray(row)) rows.push(row);
    } catch {
      // A torn or foreign line is skipped.
    }
  }
  return rows;
}

function readJsonObject(path) {
  try {
    const obj = JSON.parse(readFileSync(path, 'utf-8'));
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
  } catch {
    return {};
  }
}

// coordinator.json with coordinator.local.json on top, read only for the few keys the tab shows.
function readProjectConfig(root) {
  const dir = join(root, '.agents', 'coordinator');
  return { ...readJsonObject(join(dir, 'coordinator.json')), ...readJsonObject(join(dir, 'coordinator.local.json')) };
}

function configMtimes(root) {
  const dir = join(root, '.agents', 'coordinator');
  return [mtimeOf(join(dir, 'coordinator.json')), mtimeOf(join(dir, 'coordinator.local.json'))];
}

function isDemo(input) {
  return input?.demo === true || input?.demo === '1' || input?.demo === 'true';
}

function isEnvViewOnly() {
  return String(process.env.COORD_VIEW_ONLY || '').trim() === '1';
}

function oneLineText(raw, max) {
  const text = String(raw ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function parsePositiveInt(raw) {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: null };
  const num = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isInteger(num) || num < 1) return { ok: false, value: null };
  return { ok: true, value: num };
}

function validRef(raw) {
  const text = String(raw ?? '').trim();
  return REF_RE.test(text) && !text.includes('..') && !text.endsWith('/') && !text.endsWith('.lock');
}

function badRequest(error) {
  return { status: 400, body: { ok: false, error } };
}

function opt(flag, value) {
  return `${flag}=${value}`;
}

// The `coord_cli.py wave-review` argument list for one request. Every value is passed as
// `--flag=value`, so a value that starts with a dash is never read as a flag.
export function waveReviewCliArgs(repoRoot, action, input = {}) {
  const args = ['--repo-dir', repoRoot, 'wave-review'];
  if (action === 'payload') {
    if (input.head) args.push(opt('--head', input.head));
    if (input.wave) args.push(opt('--wave', input.wave));
    if (input.base) args.push(opt('--base', input.base));
    if (input.workflowProfile) args.push(opt('--workflow-profile', input.workflowProfile));
  } else if (action === 'comment') {
    args.push('--comment', opt('--wave', input.wave), opt('--head', input.head));
    args.push(opt('--kind', input.kind), opt('--body', input.body));
    if (input.file) args.push(opt('--file', input.file));
    if (input.line) args.push(opt('--line', input.line));
    if (input.ticket) args.push(opt('--ticket', input.ticket));
    if (input.deferNit) args.push('--defer-nit');
  } else if (action === 'approve') {
    args.push('--approve', opt('--wave', input.wave), opt('--head', input.head));
    args.push(opt('--reviewer', input.reviewer));
  } else if (action === 'request_fixes') {
    args.push('--request-fixes', opt('--wave', input.wave), opt('--head', input.head));
    args.push(opt('--summary', input.summary));
    if (input.reviewer) args.push(opt('--reviewer', input.reviewer));
  }
  args.push('--json');
  return args;
}

async function runWaveReviewCli(repoRoot, action, input, { viewOnly = false } = {}) {
  const res = await runFile('python3', [BUNDLED_COORD_CLI, ...waveReviewCliArgs(repoRoot, action, input)], {
    cwd: repoRoot,
    timeout: CLI_TIMEOUT_MS,
    env: viewOnly ? { COORD_VIEW_ONLY: '1' } : {},
  });
  let parsed = null;
  try {
    parsed = JSON.parse(res.stdout);
  } catch {
    parsed = null;
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  const detail = oneLineText(res.stderr || res.error?.message || 'no output', 400);
  return { ok: false, error: `coord_cli.py wave-review failed: ${detail}` };
}

// ---------------------------------------------------------------------------
// Diffs the tab shows
// ---------------------------------------------------------------------------

function unquoteGitPath(raw) {
  const text = String(raw || '');
  if (!text.startsWith('"')) return text;
  try {
    return JSON.parse(text);
  } catch {
    return text.slice(1, -1);
  }
}

// Split one `git diff` into per-file hunk text (from the first `@@` line on), keyed by the
// new path (the old path for a deletion). Exported for compatibility with main.mjs re-exports.
export function splitUnifiedDiff(text) {
  const out = new Map();
  const blocks = String(text || '').split(/^diff --git /m).slice(1);
  for (const block of blocks) {
    const lines = block.split('\n');
    let newPath = '';
    let oldPath = '';
    let first = -1;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (line.startsWith('@@')) {
        first = i;
        break;
      }
      if (line.startsWith('+++ ')) newPath = line.slice(4) === '/dev/null' ? '' : unquoteGitPath(line.slice(4)).replace(/^b\//, '');
      else if (line.startsWith('--- ')) oldPath = line.slice(4) === '/dev/null' ? '' : unquoteGitPath(line.slice(4)).replace(/^a\//, '');
      else if (line.startsWith('rename to ')) newPath = newPath || line.slice('rename to '.length);
    }
    const path = newPath || oldPath;
    if (!path) continue;
    out.set(path, first >= 0 ? lines.slice(first).join('\n') : '');
  }
  return out;
}

// ---------------------------------------------------------------------------
// Standalone Guided PR Review link & Focus Code summary (#193)
// ---------------------------------------------------------------------------

export function normalizeGuidedReviewUrl(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text || /[\s\u0000-\u001f\u007f]/.test(text)) return null;
  if (!/^https?:\/\//i.test(text)) return null;
  try {
    const parsed = new URL(text);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.hostname || parsed.username || parsed.password) return null;
    const authority = text.slice(text.indexOf('://') + 3).split(/[/?#]/, 1)[0];
    if (authority.includes('@')) return null;
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.protocol}//${parsed.host}${cleanPath}`;
  } catch {
    return null;
  }
}

function encodeRefSegments(ref) {
  return String(ref || '')
    .trim()
    .replace(/^origin\//, '')
    .split('/')
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

function parseRepoSlugFromRemote(rawUrl) {
  const text = String(rawUrl || '').trim();
  if (!text) return null;
  const scp = /^[^@\s]+@[^:\s]+:(.+)$/.exec(text);
  let pathPart = '';
  if (scp) {
    pathPart = scp[1];
  } else {
    try {
      pathPart = new URL(text).pathname;
    } catch {
      return null;
    }
  }
  const cleaned = pathPart.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
  const parts = cleaned.split('/').filter(Boolean);
  if (parts.length < 2) return null;
  const slug = `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
  return /^[^/\s]+\/[^/\s]+$/.test(slug) ? slug : null;
}

function parseRepoSlugFromPrUrl(prUrl) {
  const m = /^https?:\/\/[^/\s]+\/([^/\s]+)\/([^/\s]+)\/pull\/\d+/i.exec(String(prUrl || '').trim());
  return m ? `${m[1]}/${m[2]}` : null;
}

function parseCachedPrNumber(raw) {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw >= 1 ? raw : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const num = Number(trimmed);
    return Number.isSafeInteger(num) && num >= 1 ? num : null;
  }
  return null;
}

function findMatchingOpenPr(root, headRef) {
  const cleanHead = String(headRef || '').trim().replace(/^origin\//, '');
  if (!cleanHead) return null;
  let best = null;
  for (const row of openPrRows(root)) {
    if (!row || typeof row !== 'object') continue;
    const pr = parseCachedPrNumber(row.number);
    if (pr === null) continue;
    const state = String(row.state ?? 'OPEN').trim().toUpperCase();
    if (state && state !== 'OPEN') continue;
    const ref = prHeadRef(row).replace(/^origin\//, '');
    if (ref !== cleanHead) continue;
    if (!best || pr > best.pr) {
      best = {
        pr,
        ref,
        title: oneLineText(row.title, PR_TITLE_MAX_CHARS),
        url: httpUrlOrNull(row.url ?? row.html_url),
      };
    }
  }
  return best;
}

export function resolveGuidedReviewLink({ cfg = {}, headRef = '', matchedPr = null, repoSlug = null } = {}) {
  const configuredUrl = normalizeGuidedReviewUrl(cfg?.guided_review_url);
  const cleanHead = String(headRef || '').trim().replace(/^origin\//, '') || 'HEAD';
  const encodedHead = encodeRefSegments(cleanHead) || 'HEAD';
  const slug = String(repoSlug || '').trim() || null;
  const prNumber = Number.isInteger(matchedPr?.pr) && matchedPr.pr > 0 ? matchedPr.pr : null;
  if (configuredUrl && prNumber && slug && /^[^/\s]+\/[^/\s]+$/.test(slug)) {
    const [owner, repo] = slug.split('/');
    return {
      configuredUrl,
      openUrl: `${configuredUrl}/review/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pull/${prNumber}`,
      source: 'configured_pr',
      prNumber,
      repoSlug: slug,
      localServeCommand: LOCAL_SERVE_CMD,
    };
  }
  if (configuredUrl) {
    return {
      configuredUrl,
      openUrl: `${configuredUrl}/local/${encodedHead}`,
      source: 'configured_local',
      prNumber,
      repoSlug: slug,
      localServeCommand: LOCAL_SERVE_CMD,
    };
  }
  return {
    configuredUrl: null,
    openUrl: `${LOCAL_GUIDED_REVIEW_ORIGIN}/local/${encodedHead}`,
    source: 'local_serve',
    prNumber,
    repoSlug: slug,
    localServeCommand: LOCAL_SERVE_CMD,
  };
}

function buildFocusCounts(payload) {
  const s = payload?.summary || {};
  return {
    mustRead: Number(s.must_read || 0),
    skim: Number(s.skim || 0),
    collapsed: Number(s.collapsed || 0),
    total: Number(s.files || 0),
    added: Number(s.added || 0),
    removed: Number(s.removed || 0),
    tickets: Array.isArray(s.tickets) ? [...s.tickets] : [],
  };
}

function waveRows(rows, wave) {
  return rows.filter((r) => Number(r?.wave) === Number(wave) && typeof r?.action === 'string');
}

// The interdiff from the commit of the reviewer's last ledger row for this wave to the
// current head. null when there is no row yet or the head has not moved since.
async function buildSinceLastReview(root, payload, rows) {
  const wave = payload?.wave;
  const toSha = payload?.head?.sha;
  if (!wave || !toSha) return null;
  const mine = waveRows(rows, wave).filter((r) => typeof r.head_sha === 'string' && r.head_sha);
  if (!mine.length) return null;
  // The last review is the last decision (approve or request fixes). A comment made since
  // then, on the new head, does not move it. With no decision yet, it is the last commit
  // the reviewer commented on other than the current head.
  const decisions = mine.filter((r) => r.action === 'approve' || r.action === 'request_fixes');
  const anchor = decisions.length
    ? decisions[decisions.length - 1]
    : [...mine].reverse().find((r) => r.head_sha !== toSha);
  if (!anchor) return null;
  const fromRaw = anchor.head_sha;
  if (fromRaw === toSha) return null;
  const fromSha = await resolveCommit(root, fromRaw);
  if (!fromSha) return { fromSha: fromRaw, toSha, files: [], diff: '', unavailable: true };
  if (fromSha === toSha) return null;
  const numstat = await git(root, ['diff', '--no-color', '--no-ext-diff', '--no-renames', '--numstat', fromSha, toSha, '--']);
  const files = [];
  for (const line of String(numstat || '').split('\n')) {
    const m = line.match(/^(\d+|-)\t(\d+|-)\t(.+)$/);
    if (!m) continue;
    files.push({ path: m[3], added: m[1] === '-' ? 0 : Number(m[1]), removed: m[2] === '-' ? 0 : Number(m[2]) });
  }
  let diff = (await git(root, ['diff', '--no-color', '--no-ext-diff', '--no-renames', '-U3', fromSha, toSha, '--'])) || '';
  const truncated = diff.length > SINCE_DIFF_MAX_BYTES;
  if (truncated) diff = `${diff.slice(0, SINCE_DIFF_MAX_BYTES)}\n… (diff cut short)\n`;
  return { fromSha, toSha, files, diff, truncated };
}

// ---------------------------------------------------------------------------
// The pinned verification strip
// ---------------------------------------------------------------------------

function lastNumber(text, re) {
  let value = null;
  for (const m of text.matchAll(re)) value = Number(m[1]);
  return value;
}

// Test counts from the tail of a verify-wave run: pytest / jest ("12 passed, 1 skipped")
// or the Node test runner ("ℹ pass 12").
export function parseTestCounts(tail) {
  const text = String(tail || '');
  let passed = lastNumber(text, /(\d+) passed/g);
  let failed = lastNumber(text, /(\d+) failed/g);
  let skipped = lastNumber(text, /(\d+) skipped/g);
  if (passed === null) {
    passed = lastNumber(text, /^(?:ℹ|#) pass (\d+)/gm);
    if (passed !== null) {
      failed = lastNumber(text, /^(?:ℹ|#) fail (\d+)/gm);
      skipped = lastNumber(text, /^(?:ℹ|#) skipped (\d+)/gm);
    }
  }
  if (passed === null && failed === null) return null;
  return { passed: passed || 0, failed: failed || 0, skipped: skipped || 0 };
}

function buildVerifyWave(root, payload) {
  const summary = payload?.acceptance?.verify_wave;
  if (!summary || typeof summary !== 'object') return null;
  const rows = readJsonlRows(runtimeFile(root, 'wave_receipts.jsonl'));
  let receipt = null;
  for (const row of rows) {
    if (summary.head_oid && row.head_oid === summary.head_oid) receipt = row;
  }
  return {
    passed: summary.passed === true,
    stale: summary.stale === true,
    timedOut: summary.timed_out === true,
    headOid: String(summary.head_oid || ''),
    ts: String(summary.ts || ''),
    durationSeconds: parseOptionalFiniteNumber(summary.duration_seconds),
    tests: receipt ? parseTestCounts(receipt.output_tail) : null,
  };
}

function buildAdvRevWave(root, wave) {
  if (!wave) return null;
  const agentRe = new RegExp(`^adv-rev-wave-${Number(wave)}(?:$|[^0-9])`);
  let last = null;
  for (const row of readJsonlRows(runtimeFile(root, 'transitions.jsonl'))) {
    const event = String(row.event || '').toUpperCase();
    if (!agentRe.test(String(row.agent || ''))) continue;
    if (event !== 'ADV_REVIEW_CLEAN' && event !== 'ADV_CHANGES_NEEDED') continue;
    last = row;
  }
  if (!last) return null;
  const event = String(last.event).toUpperCase();
  return {
    agent: String(last.agent),
    verdict: event === 'ADV_REVIEW_CLEAN' ? 'LGTM' : 'CHANGES_NEEDED',
    event,
    headOid: String(last.head_oid || ''),
    ts: String(last.ts || ''),
    reason: oneLineText(last.reason, 300),
  };
}

export function resolvePreviewUrl(template, wave) {
  if (typeof template !== 'string' || !template.trim()) return null;
  if (template.includes('{wave}') && !wave) return null;
  const url = template.trim().replaceAll('{wave}', String(wave || ''));
  if (!/^https?:\/\//i.test(url)) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : null;
  } catch {
    return null;
  }
}

function buildStrip(root, payload, cfg) {
  const files = Array.isArray(payload?.files) ? payload.files : [];
  return {
    previewUrl: resolvePreviewUrl(cfg.wave_preview_url, payload?.wave),
    verifyWave: buildVerifyWave(root, payload),
    protectedWiringEdits: files.filter((f) => (f?.risk_signals || []).includes('protected_wiring')).length,
    advRevWave: buildAdvRevWave(root, payload?.wave),
  };
}

// ---------------------------------------------------------------------------
// Review targets for the Head selector (#189)
// ---------------------------------------------------------------------------

// The project's delivery mode and review surface, as coordinator.json spells them.
export function reviewModeOf(cfg) {
  const mode = String(cfg?.delivery_mode ?? '').trim().toLowerCase();
  const surface = String(cfg?.review_surface ?? '').trim().toLowerCase();
  return {
    deliveryMode: DELIVERY_MODES.has(mode) ? mode : 'github_pr',
    reviewSurface: REVIEW_SURFACES.has(surface) ? surface : 'github',
  };
}

function httpUrlOrNull(raw) {
  const text = String(raw ?? '').trim();
  if (!/^https?:\/\//i.test(text)) return null;
  try {
    const parsed = new URL(text);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : null;
  } catch {
    return null;
  }
}

// Branch names under refs/heads and refs/remotes/origin (without the prefix).
async function readBranchRefs(root) {
  const out = await git(root, ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes/origin']);
  const local = new Set();
  const origin = new Set();
  for (const line of String(out || '').split('\n')) {
    const ref = line.trim();
    if (ref.startsWith('refs/heads/')) local.add(ref.slice('refs/heads/'.length));
    else if (ref.startsWith('refs/remotes/origin/')) origin.add(ref.slice('refs/remotes/origin/'.length));
  }
  origin.delete('HEAD');
  return { local, origin };
}

function openPrRows(root) {
  const meta = readJsonObject(runtimeFile(root, 'gh_meta_cache.json'));
  const rows = [];
  for (const key of ['open_prs', 'openPrs', 'open_prs_raw']) {
    if (Array.isArray(meta[key])) rows.push(...meta[key]);
  }
  return rows;
}

function prHeadRef(row) {
  const raw = row.headRefName ?? row.head_ref_name ?? row.head_branch ?? row.head?.ref ?? '';
  return String(raw).trim();
}

// What the Head selector offers: preview/wave-* branches (newest wave first), then the
// head branches of open pull requests from gh_meta_cache.json (newest first). A pull
// request branch is resolvable when it is a local branch or origin/<branch>; one that
// exists only on GitHub is listed with needsFetch so the tab can say to run git fetch.
export async function buildAvailableHeads(root) {
  const { local, origin } = await readBranchRefs(root);
  const waves = new Map();
  for (const ref of [...local, ...origin]) {
    const m = WAVE_REF_RE.exec(ref);
    if (m) waves.set(ref, Number(m[1]));
  }
  const waveHeads = [...waves.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, HEADS_MAX_WAVES)
    .map(([ref, wave]) => ({ kind: 'wave', ref, wave, label: `${ref} (Wave ${wave})`, resolvable: true, needsFetch: false }));
  const prs = new Map();
  for (const row of openPrRows(root)) {
    if (!row || typeof row !== 'object') continue;
    const pr = parseCachedPrNumber(row.number);
    if (pr === null || prs.has(pr)) continue;
    const state = String(row.state ?? 'OPEN').trim().toUpperCase();
    if (state && state !== 'OPEN') continue;
    const ref = prHeadRef(row);
    if (!validRef(ref) || waves.has(ref)) continue;
    const resolvable = local.has(ref) || origin.has(ref);
    prs.set(pr, {
      kind: 'pr',
      ref,
      pr,
      title: oneLineText(row.title, PR_TITLE_MAX_CHARS),
      url: httpUrlOrNull(row.url ?? row.html_url),
      label: `PR #${pr} · ${ref}`,
      resolvable,
      needsFetch: !resolvable,
    });
  }
  const prHeads = [...prs.values()].sort((a, b) => b.pr - a.pr).slice(0, HEADS_MAX_PRS);
  return [...waveHeads, ...prHeads];
}

async function headSelectorFields(root, cfg) {
  let availableHeads = [];
  try {
    availableHeads = await buildAvailableHeads(root);
  } catch {
    availableHeads = [];
  }
  return { availableHeads, ...reviewModeOf(cfg) };
}

// ---------------------------------------------------------------------------
// Scope and view-only
// ---------------------------------------------------------------------------

function snapshotFor(input, ctx) {
  const { dir: explicitRepoDir, multiProject: explicitMultiProject } = workspaceOfRequest(input);
  const currentConvId =
    typeof input?.conversationId === 'string' && input.conversationId.trim()
      ? input.conversationId.trim()
      : String(ctx?.appConfig?.conversationId || '');
  return buildFullState(
    {
      requestedSwarmId: typeof input?.swarmId === 'string' ? input.swarmId.trim() : '',
      currentConvId,
      explicitRepoDir,
      explicitMultiProject,
      demo: false,
    },
    null,
    { ...(ctx?.stateOpts || {}), noRefresh: true }
  );
}

// Why this page may not write, or '' when it may. The board is view-only when no swarm of
// this project is selected (nobody would act on a review), the project is not set up, or
// the operator set COORD_VIEW_ONLY=1.
export function waveReviewViewOnlyReason(input, realRoot, ctx = {}) {
  if (isEnvViewOnly()) return 'View-only mode (COORD_VIEW_ONLY=1): the review ledger is not written.';
  if (!runtimeStateDir(realRoot)) {
    return 'View-only mode: this project is not set up for the Coordinator yet (run coord_cli.py init).';
  }
  let snap = null;
  try {
    snap = snapshotFor(input, ctx);
  } catch {
    snap = null;
  }
  const swarm = snap?.swarm;
  const sameProject = snap?.activeRepoRoot && safeRealpath(snap.activeRepoRoot) === realRoot;
  if (!swarm || swarm.isLiveRepoView || !sameProject) {
    return 'View-only mode: no swarm of this project is selected, so there is no Coordinator to act on the review.';
  }
  return '';
}

function scopeRefusal(scope) {
  return {
    status: scope.status || 403,
    body: {
      ok: false,
      ...(scope.projectUnknown ? { projectUnknown: true } : {}),
      error: scope.error || 'Refusing request.',
    },
  };
}

function resolveScope(input, ctx) {
  if (typeof ctx?.resolveScope !== 'function') {
    return { ok: false, status: 403, error: 'The board cannot tell which project this page is open on.' };
  }
  return ctx.resolveScope(input);
}

// ---------------------------------------------------------------------------
// GET /api/wave-review
// ---------------------------------------------------------------------------

function parseReadQuery(query) {
  const head = String(query?.head ?? '').trim();
  const base = String(query?.base ?? '').trim();
  const profile = String(query?.workflowProfile ?? '').trim();
  const wave = parsePositiveInt(query?.wave);
  if (!wave.ok) return { error: 'wave must be a positive wave number.' };
  if (head && !validRef(head)) return { error: 'head must be a branch name or commit id.' };
  if (base && !validRef(base)) return { error: 'base must be a branch name or commit id.' };
  if (profile && !PROFILES.has(profile)) return { error: 'workflowProfile must be traditional or agent_optimized.' };
  const resolvedHead = head || (wave.value ? `preview/wave-${wave.value}` : '');
  if (!resolvedHead) return { error: 'Pass head (for example preview/wave-1) or wave.' };
  return { head: resolvedHead, base, wave: wave.value, workflowProfile: profile };
}

export async function waveReviewGet(query = {}, ctx = {}) {
  const input = query && typeof query === 'object' ? query : {};
  if (isDemo(input)) return { status: 200, body: buildDemoWaveReview() };
  const scope = resolveScope(input, ctx);
  if (!scope.ok) return scopeRefusal(scope);
  const parsed = parseReadQuery(input);
  if (parsed.error) return badRequest(parsed.error);
  const root = scope.realRoot;
  const viewOnlyReason = waveReviewViewOnlyReason(input, root, ctx);

  const headSha = await resolveHead(root, parsed.head);
  const key = JSON.stringify([root, parsed.head, parsed.base, parsed.wave, parsed.workflowProfile]);
  const fingerprint = JSON.stringify([
    headSha,
    mtimeOf(runtimeFile(root, 'transitions.jsonl')),
    mtimeOf(runtimeFile(root, 'wave_reviews.jsonl')),
    mtimeOf(runtimeFile(root, 'wave_receipts.jsonl')),
    mtimeOf(runtimeFile(root, 'wave_brief.json')),
    ...configMtimes(root),
  ]);
  // The Head selector's list and Guided Review link are read fresh on every request so a
  // new branch, pull request, or URL config shows up immediately.
  const cfg = readProjectConfig(root);
  const heads = await headSelectorFields(root, cfg);
  const matchedPr = findMatchingOpenPr(root, parsed.head);
  const remoteSlug = parseRepoSlugFromPrUrl(matchedPr?.url) || parseRepoSlugFromRemote(await git(root, ['remote', 'get-url', 'origin']));
  const hit = headSha ? waveReviewCache.get(key) : null;
  if (hit && hit.fingerprint === fingerprint) {
    const guidedReview = resolveGuidedReviewLink({
      cfg,
      headRef: hit.body?.payload?.head?.ref || parsed.head,
      matchedPr,
      repoSlug: remoteSlug || hit.body?.payload?.review_bundle?.repo || null,
    });
    return {
      status: 200,
      body: { ...hit.body, ...heads, matchedPr, guidedReview, cached: true, viewOnly: Boolean(viewOnlyReason), viewOnlyReason },
    };
  }

  const payload = await runWaveReviewCli(root, 'payload', parsed, { viewOnly: true });
  if (!payload.ok) {
    return { status: 422, body: { ok: false, error: String(payload.error || 'wave-review refused the request.'), ...heads } };
  }
  const rows = readJsonlRows(runtimeFile(root, 'wave_reviews.jsonl'));
  const guidedReview = resolveGuidedReviewLink({
    cfg,
    headRef: payload?.head?.ref || parsed.head,
    matchedPr,
    repoSlug: remoteSlug || payload?.review_bundle?.repo || null,
  });
  const body = {
    ok: true,
    demo: false,
    payload,
    strip: buildStrip(root, payload, cfg),
    focusCounts: buildFocusCounts(payload),
    sinceLastReview: await buildSinceLastReview(root, payload, rows),
    autoMerge: cfg.auto_merge === true,
  };
  if (headSha) {
    waveReviewCache.set(key, { fingerprint, body });
    while (waveReviewCache.size > WAVE_REVIEW_CACHE_MAX) {
      waveReviewCache.delete(waveReviewCache.keys().next().value);
    }
  }
  return {
    status: 200,
    body: { ...body, ...heads, matchedPr, guidedReview, cached: false, viewOnly: Boolean(viewOnlyReason), viewOnlyReason },
  };
}

// ---------------------------------------------------------------------------
// POST /api/wave-review/{comment,approve,request-fixes}
// ---------------------------------------------------------------------------

function parseWriteBase(body) {
  const wave = parsePositiveInt(body?.wave);
  if (!wave.ok || !wave.value) return { error: 'wave must be a positive wave number.' };
  const head = String(body?.head ?? '').trim();
  if (!head || !validRef(head)) return { error: 'head must be the commit id (or branch) you reviewed.' };
  return { wave: wave.value, head };
}

function parseComment(body) {
  const base = parseWriteBase(body);
  if (base.error) return base;
  const kind = String(body?.kind ?? '').trim().toLowerCase();
  if (!COMMENT_KINDS.has(kind)) return { error: 'kind must be fix, nit or question.' };
  const text = String(body?.body ?? '').trim();
  if (!text) return { error: 'The comment text is empty.' };
  if (text.length > COMMENT_MAX_CHARS) return { error: `Keep a comment under ${COMMENT_MAX_CHARS} characters.` };
  const deferNit = body?.deferNit === true || body?.deferNit === 'true';
  if (deferNit && kind !== 'nit') return { error: 'Only a nit can be deferred to the nit backlog.' };
  const file = String(body?.file ?? '').trim();
  if (file.length > 500 || /[\r\n\0]/.test(file)) return { error: 'file must be a repo-relative path.' };
  const line = parsePositiveInt(body?.line);
  if (!line.ok) return { error: 'line must be a positive line number.' };
  if (line.value && !file) return { error: 'A line comment needs the file it is on.' };
  const ticket = parsePositiveInt(body?.ticket);
  if (!ticket.ok) return { error: 'ticket must be a positive ticket number.' };
  return { ...base, kind, body: text, deferNit, file, line: line.value, ticket: ticket.value };
}

function parseApprove(body) {
  const base = parseWriteBase(body);
  if (base.error) return base;
  const reviewer = oneLineText(body?.reviewer, REVIEWER_MAX_CHARS);
  if (!reviewer) return { error: 'Say who is approving (reviewer).' };
  return { ...base, reviewer };
}

function parseRequestFixes(body) {
  const base = parseWriteBase(body);
  if (base.error) return base;
  const summary = String(body?.summary ?? '').trim();
  if (summary.length > SUMMARY_MAX_CHARS) return { error: `Keep the summary under ${SUMMARY_MAX_CHARS} characters.` };
  return { ...base, summary, reviewer: oneLineText(body?.reviewer, REVIEWER_MAX_CHARS) };
}

const DEMO_MESSAGES = {
  comment: '[Demo Mode] Simulated recording a wave review comment.',
  approve: '[Demo Mode] Simulated approving the wave and signalling the Coordinator and pr-mgr.',
  request_fixes: '[Demo Mode] Simulated sending the fix comments to the swarm.',
};

async function prepareWrite(action, rawBody, ctx, parse) {
  const body = rawBody && typeof rawBody === 'object' ? rawBody : {};
  if (isDemo(body)) {
    return { done: { status: 200, body: { ok: true, demo: true, action, delivered: false, message: DEMO_MESSAGES[action] } } };
  }
  // A comment's `file` names a file inside the wave, not a project folder, so it is left
  // out of the project check (which refuses any request that names a path).
  let scopeInput = body;
  if (action === 'comment') {
    const { file: _commentFile, ...rest } = body;
    scopeInput = rest;
  }
  const scope = resolveScope(scopeInput, ctx);
  if (!scope.ok) return { done: scopeRefusal(scope) };
  const parsed = parse(body);
  if (parsed.error) return { done: badRequest(parsed.error) };
  const reason = waveReviewViewOnlyReason(body, scope.realRoot, ctx);
  if (reason) return { done: { status: 403, body: { ok: false, viewOnly: true, error: reason } } };
  return { root: scope.realRoot, parsed, body };
}

function cliRefusal(result) {
  return { status: 400, body: { ok: false, error: String(result?.error || 'wave-review refused the request.') } };
}

async function deliverToCoordinator(text, body, ctx) {
  const deliver =
    typeof ctx?.deliver === 'function'
      ? ctx.deliver
      : (msg, reqBody) =>
          executeOperatorAction(
            {
              action: 'directive',
              text: msg,
              workspaceUri: reqBody.workspaceUri,
              workspaceUris: reqBody.workspaceUris,
              conversationId: reqBody.conversationId,
              swarmId: reqBody.swarmId,
            },
            {
              ...(ctx?.stateOpts || {}),
              fallbackConvId: String(ctx?.appConfig?.conversationId || ''),
              sendToConversation: ctx?.sendToConversation || null,
            }
          );
  try {
    const res = await deliver(text, body);
    return { delivered: Boolean(res?.ok), deliveryError: res?.ok ? '' : String(res?.error || '') };
  } catch (err) {
    return { delivered: false, deliveryError: err?.message || String(err) };
  }
}

export async function waveReviewComment(rawBody = {}, ctx = {}) {
  const prep = await prepareWrite('comment', rawBody, ctx, parseComment);
  if (prep.done) return prep.done;
  const result = await runWaveReviewCli(prep.root, 'comment', prep.parsed);
  evictWaveReviewCache(prep.root);
  if (!result.ok) return cliRefusal(result);
  const nit = prep.parsed.deferNit;
  return {
    status: 200,
    body: {
      ok: true,
      action: 'comment',
      record: result.record,
      status: result.status,
      message: nit ? 'Nit recorded and deferred to the nit backlog.' : `Recorded ${prep.parsed.kind} comment.`,
    },
  };
}

export async function waveReviewApprove(rawBody = {}, ctx = {}) {
  const prep = await prepareWrite('approve', rawBody, ctx, parseApprove);
  if (prep.done) return prep.done;
  const { wave, reviewer } = prep.parsed;
  const result = await runWaveReviewCli(prep.root, 'approve', prep.parsed);
  evictWaveReviewCache(prep.root);
  if (!result.ok) return cliRefusal(result);
  const state = result.status?.state;
  const sha = String(result.record?.head_sha || '');
  if (state !== 'APPROVED') {
    return {
      status: 200,
      body: {
        ok: true,
        action: 'approve',
        record: result.record,
        status: result.status,
        delivered: false,
        message: `preview/wave-${wave} has moved past ${sha.slice(0, 12)} (${state}). Review the new head before approving.`,
      },
    };
  }
  const text =
    `@coordinator @pr-mgr [WAVE_APPROVED] Wave ${wave} was approved in the board's Wave Review tab by ${reviewer} ` +
    `at preview/wave-${wave} head ${sha.slice(0, 12)} (review ledger row ${result.record?.seq}). ` +
    `Confirm \`coord_cli.py wave-review --status --wave ${wave} --json\` reads APPROVED at this head, then promote and merge the batch PR. ` +
    'If the head moves again, the approval no longer counts.';
  const delivery = await deliverToCoordinator(text, prep.body, ctx);
  return {
    status: 200,
    body: {
      ok: true,
      action: 'approve',
      record: result.record,
      status: result.status,
      ...delivery,
      message: delivery.delivered
        ? `Approved wave ${wave} at ${sha.slice(0, 7)} and told the Coordinator.`
        : `Approved wave ${wave} at ${sha.slice(0, 7)}, but the Coordinator could not be told: ${delivery.deliveryError}`,
    },
  };
}

// Fix comments for the wave written after its last decision, oldest first.
export function openFixComments(rows, wave) {
  const mine = waveRows(rows, wave);
  let lastDecision = -1;
  mine.forEach((r, i) => {
    if (r.action === 'approve' || r.action === 'request_fixes') lastDecision = i;
  });
  return mine.slice(lastDecision + 1).filter((r) => r.action === 'comment' && r.comment_kind === 'fix');
}

function describeFixComment(row, idx) {
  const where = row.file ? `${row.file}${row.line ? `:${row.line}` : ''}` : 'whole wave';
  const ticket = row.ticket ? ` (#${row.ticket})` : '';
  return `${idx + 1}. ${where}${ticket}: ${oneLineText(row.body, 500)}`;
}

export async function waveReviewRequestFixes(rawBody = {}, ctx = {}) {
  const prep = await prepareWrite('request_fixes', rawBody, ctx, parseRequestFixes);
  if (prep.done) return prep.done;
  const { wave } = prep.parsed;
  const fixes = openFixComments(readJsonlRows(runtimeFile(prep.root, 'wave_reviews.jsonl')), wave);
  if (!fixes.length && !prep.parsed.summary) {
    return badRequest('Add at least one fix comment, or a summary of what must change, before sending fixes.');
  }
  const summary =
    prep.parsed.summary || `${fixes.length} fix comment${fixes.length === 1 ? '' : 's'} from the board's Wave Review tab.`;
  const result = await runWaveReviewCli(prep.root, 'request_fixes', { ...prep.parsed, summary });
  evictWaveReviewCache(prep.root);
  if (!result.ok) return cliRefusal(result);
  const sha = String(result.record?.head_sha || '');
  const lines = [
    `@coordinator [WAVE_FIXES_REQUESTED] Wave ${wave} at preview/wave-${wave} head ${sha.slice(0, 12)}: ${oneLineText(summary, 600)}`,
    fixes.length ? `Fix comments (${fixes.length}):` : 'No line comments; work from the summary.',
    ...fixes.map(describeFixComment),
    `Dispatch targeted fix workers onto preview/wave-${wave} for these items, rerun verify-gate and ` +
      `\`coord_cli.py verify-wave --branch preview/wave-${wave}\`, then hold the wave at AWAITING_WAVE_REVIEW for re-review in the Wave Review tab.`,
  ];
  const delivery = await deliverToCoordinator(lines.join('\n'), prep.body, ctx);
  return {
    status: 200,
    body: {
      ok: true,
      action: 'request_fixes',
      record: result.record,
      status: result.status,
      fixComments: fixes.length,
      ...delivery,
      message: delivery.delivered
        ? `Sent ${fixes.length} fix comment${fixes.length === 1 ? '' : 's'} to the swarm.`
        : `Recorded the fix request, but the Coordinator could not be told: ${delivery.deliveryError}`,
    },
  };
}

// ---------------------------------------------------------------------------
// Demo Mode sample
// ---------------------------------------------------------------------------

const DEMO_BASE = '0000000000000000000000000000000000000a01';
const DEMO_HEAD = '0000000000000000000000000000000000000a02';
const DEMO_FIX = '0000000000000000000000000000000000000a03';

function demoCard(what, prompts, bugs = []) {
  return { what_changed: what, bugs_already_caught_by_swarm: bugs, human_check_prompts: prompts };
}

export function buildDemoWaveReview() {
  const ac = [
    { id: 'AC1', text: 'a declined card is retried once', tests: [{ file: 'tests/test_retry.py', name: 'test_ac1_retry_once' }], status: 'verified' },
    { id: 'AC2', text: 'the retry never widens the token scope', tests: [], status: 'unmapped' },
  ];
  const files = [
    { path: 'src/auth/session.py', old_path: null, status: 'M', added: 6, removed: 2, changed_lines: 8, binary: false, tier: 'must_read', category: 'core_logic', risk_score: 40, risk_signals: ['sensitive_path'], risk_reasons: ['Sensitive path (auth).'], agent_unit: null, tickets: [412], commits: [DEMO_HEAD], hotspot: true, summary: 'Retries now ask for a read-only session token and log each one.', why_flagged: 'It decides what a retried payment may do with the customer session.' },
    { path: 'src/payments/retry.py', old_path: null, status: 'M', added: 14, removed: 3, changed_lines: 17, binary: false, tier: 'skim', category: 'core_logic', risk_score: 0, risk_signals: [], risk_reasons: ['Production code with no high-risk signal.'], agent_unit: null, tickets: [412], commits: [DEMO_HEAD], hotspot: false, summary: 'A declined card is charged one more time before the order fails.', why_flagged: null },
    { path: 'tests/test_retry.py', old_path: null, status: 'A', added: 22, removed: 0, changed_lines: 22, binary: false, tier: 'collapsed', category: 'tests_fixtures', risk_score: 0, risk_signals: ['test_file'], risk_reasons: ['Collapsed: test_file.'], agent_unit: null, tickets: [412], commits: [DEMO_HEAD], hotspot: false, summary: 'Covers the single retry and the read-only token.', why_flagged: null },
  ];
  const bug = {
    ticket: 412, event: 'ADV_CHANGES_NEEDED', round: 1, origin: 'CODE_BUG',
    reason: 'The retry reused a session token with write scope.',
    fix_commits: [{ sha: DEMO_FIX, subject: 'Request a read-only token for retries (#412)' }],
  };
  const payload = {
    ok: true,
    schema_version: 1,
    base: { ref: 'main', sha: DEMO_BASE },
    head: { ref: 'preview/wave-3', sha: DEMO_HEAD },
    merge_base: DEMO_BASE,
    wave: 3,
    workflow_profile: 'traditional',
    summary: { files: 3, added: 42, removed: 5, must_read: 1, skim: 1, collapsed: 1, tickets: [412] },
    line_breakdown: {
      core_logic: { files: 2, added: 20, removed: 5, changed_lines: 25, pct: 53.2 },
      ui_components: { files: 0, added: 0, removed: 0, changed_lines: 0, pct: 0 },
      styling_assets: { files: 0, added: 0, removed: 0, changed_lines: 0, pct: 0 },
      tests_fixtures: { files: 1, added: 22, removed: 0, changed_lines: 22, pct: 46.8 },
    },
    wave_brief: {
      head_sha: DEMO_HEAD,
      wave: 3,
      executive_summary: 'Wave 3 retries a declined card once, using a read-only session token so a retry can never widen what the session may do.',
      human_judgment_callouts: [
        'Is one retry the right limit for a declined card, or should some decline codes never retry?',
        'The token scope bug was caught and fixed in review; confirm the read-only token covers every retry path.',
        'No test checks that the retry keeps the token read-only (AC2); decide whether that needs a test before merge.',
      ],
      preview_walkthrough: [
        'Open the checkout page in the live preview.',
        'Pay with the test card that declines once and confirm the order goes through on the retry.',
        'Pay with the card that always declines and confirm the order fails after one retry.',
      ],
      file_summaries: {},
    },
    files,
    lineage: [{ sha: DEMO_HEAD, parents: [DEMO_BASE], subject: 'Retry declined cards once (#412)', tickets: [412], is_merge: false, files: files.map((f) => f.path) }],
    acceptance: { tickets: { 412: ac }, verify_wave: { passed: true, head_oid: DEMO_HEAD, branch: 'preview/wave-3', ts: '', exit_code: 0, timed_out: false, duration_seconds: 96, stale: false }, gate_receipt: null },
    by_risk: [
      { tier: 'must_read', title: 'Must Read', files: ['src/auth/session.py'], context_card: demoCard(['1 file(s), +6/-2 lines in src/auth.'], ['Confirm src/auth/session.py does not widen access to secrets, auth or permissions.'], [bug]) },
      { tier: 'skim', title: 'Skim', files: ['src/payments/retry.py'], context_card: demoCard(['1 file(s), +14/-3 lines in src/payments.'], []) },
      { tier: 'collapsed', title: 'Collapsed', files: ['tests/test_retry.py'], context_card: demoCard(['1 file(s), +22/-0 lines in tests.'], ['AC2 of #412 has no mapped test; check it by hand.']) },
    ],
    by_ticket: [{ ticket: 412, key: '#412', files: files.map((f) => f.path), commits: [DEMO_HEAD], acceptance_checklist: ac, context_card: demoCard(['3 file(s), +42/-5 lines.'], [], [bug]) }],
    virtual_files: files.map((f) => ({
      path: f.path, tier: f.tier, changed_lines: f.changed_lines, split: false,
      sections: [{ symbol: f.path, kind: 'file', start_line: 1, end_line: f.added, changed_lines: f.changed_lines, hunks: 1, risk_score: f.risk_score }],
    })),
    review_status: { ok: true, wave: 3, state: 'AWAITING_WAVE_REVIEW', reviewer: null, last_reviewed_head_sha: null, current_head_sha: DEMO_HEAD, head_ref: 'preview/wave-3', summary: null, decided_at: null, open_blocking_comments: 0, comments: [], decisions: [] },
  };
  return {
    ok: true,
    demo: true,
    cached: false,
    viewOnly: false,
    viewOnlyReason: '',
    reviewSurface: 'coordinator_ui',
    deliveryMode: 'wave_preview',
    availableHeads: [
      { kind: 'wave', ref: 'preview/wave-3', wave: 3, label: 'preview/wave-3 (Wave 3)', resolvable: true, needsFetch: false },
      { kind: 'wave', ref: 'preview/wave-2', wave: 2, label: 'preview/wave-2 (Wave 2)', resolvable: true, needsFetch: false },
    ],
    autoMerge: false,
    payload,
    focusCounts: buildFocusCounts(payload),
    matchedPr: {
      pr: 412,
      ref: 'preview/wave-3',
      title: 'Wave 3: Retry declined cards once (#412)',
      url: 'https://github.com/acme-cloud/payment-router/pull/412',
    },
    guidedReview: {
      configuredUrl: 'https://review.example.com',
      openUrl: 'https://review.example.com/review/acme-cloud/payment-router/pull/412',
      source: 'configured_pr',
      prNumber: 412,
      repoSlug: 'acme-cloud/payment-router',
      localServeCommand: LOCAL_SERVE_CMD,
    },
    strip: {
      previewUrl: 'https://preview.example.com/wave-3',
      verifyWave: { passed: true, stale: false, timedOut: false, headOid: DEMO_HEAD, ts: '', durationSeconds: 96, tests: { passed: 184, failed: 0, skipped: 2 } },
      protectedWiringEdits: 0,
      advRevWave: { agent: 'adv-rev-wave-3', verdict: 'LGTM', event: 'ADV_REVIEW_CLEAN', headOid: DEMO_HEAD, ts: '', reason: '' },
    },
    sinceLastReview: null,
  };
}
