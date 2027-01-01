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

// Workstreams, worktree lookup, gate queues, operator escalations, and board message indexing.

import { existsSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';

import { PLUGIN_ROOT, findAppDataDirs, parseBoardTimeMs } from './runtime.mjs';
import { oneLine, readCached } from './discovery.mjs';
import {
  HUMAN_WAIT_ACTIONS,
  TAG_ISSUE_RE,
  extractLeadingBranchIssues,
  extractLeadingTagIssues,
  extractMergedPrNumbers,
  parseWorkerNameIssues,
  parseWorkerNameNumbers,
} from './gates.mjs';
import { parseWaveWorkerName } from './worker_roles.mjs';
import {
  WORKSTREAM_ID_BASE,
  parseWorkerNameWorkstream,
  workstreamSlugTokenRe,
} from './project_audit.mjs';
import { isProcessAlive } from './project_audit_remove.mjs';

// The one format for the coordinator's loop ruling comment. SKILL.md section 5 defines it
// and the review parser reads it as the approval for the named commit.
export const LOOP_RULING_TITLE = '### Adversarial Review — LOOP_RESOLVED (`<head_sha[:7]>`) — LGTM';

export function escapeHtmlText(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export const BEST_OF_PLAN_WORKFLOW = join(
  PLUGIN_ROOT,
  'skills',
  'coordinator',
  'scripts',
  'best_of_plan_workflow.py'
);
export const UI_VARIANTS_WORKFLOW = join(
  PLUGIN_ROOT,
  'skills',
  'coordinator',
  'scripts',
  'ui_variants_workflow.py'
);

export const PR_OPEN_RE = /\bDRAFT_PR_(?:OPEN|READY)\s+#?(\d+)/i;
export const TAKEOVER_RE = /\bTAKEOVER\s+PR\s+#?(\d+)/i;


export const LEGACY_GATE5_ACTIVE_CAP_MS = 390_000;

export function isTicketWaitingOnHuman(t) {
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

export const STALL_MS = 10 * 60 * 1000;


// ---------------------------------------------------------------------------
// Workstreams, Runtime Logs, and Escalation Parsing
// ---------------------------------------------------------------------------




// Workstream cards keep a numeric `issue` so ledger keys, pause state, and DOM ids work the
// same as for numbered issues. The number comes from the slug and sits far above real issue
// numbers; `displayId` carries the slug the operator sees.
const WORKSTREAM_ID_SPAN = 900_000;
export const workstreamSlugById = new Map();

export function workstreamTicketId(slug) {
  let h = 0x811c9dc5;
  for (const ch of String(slug || '')) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return WORKSTREAM_ID_BASE + (h % WORKSTREAM_ID_SPAN);
}


const WORK_LANE_TITLE_MAX_LEN = 80;

const BOILERPLATE_HEADING_PREFIX_RE =
  /^(?:workspace(?:\s*(?:&|and)\s*mode)?|mode|delivery\s+mode|execution(?:\s+rules?)?|hard\s+rules?|strict\s+rules?|non[- ]negotiable(?:\s+rules?)?|rules?|guardrails?|constraints?|gates?(?:\s+\d+)?|verification(?:\s+gate)?|local\s+gate|instructions?|coordination(?:\s+rules?)?|workflow|handoff|reporting|checklist|what\s+done\s+looks\s+like|done\s+criteria|acceptance\s+criteria|requirements?|scope\s*(?:&|and)\s*plan|background|context|important|note|warning|do\s+not\s+(?:push|merge|open|commit|modify))\b/i;

const BOILERPLATE_HEADING_BODY_RE =
  /\b(?:delivery_mode|wave_preview|do\s+not\s+push|never\s+push|do\s+not\s+open\s+a?\s*(?:github\s+)?pr|no\s+github\s+pr|never\s+merge)\b/i;

export function isBoilerplateBriefHeading(text) {
  const cleaned = String(text || '')
    .replace(/^#+\s*/, '')
    .replace(/[*_`]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return true;
  if (BOILERPLATE_HEADING_PREFIX_RE.test(cleaned)) return true;
  if (BOILERPLATE_HEADING_BODY_RE.test(cleaned)) return true;
  return false;
}

export function truncateWorkLaneTitle(text, maxLen = WORK_LANE_TITLE_MAX_LEN) {
  const cleaned = String(text || '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[:.\s]+$/, '');
  if (!cleaned) return '';
  if (cleaned.length <= maxLen) return cleaned;
  const slice = cleaned.slice(0, Math.max(1, maxLen - 1));
  const lastSpace = slice.lastIndexOf(' ');
  const cut = lastSpace >= Math.floor(maxLen * 0.6) ? slice.slice(0, lastSpace) : slice;
  return `${cut.replace(/[\s,.;:\-—–]+$/, '')}…`;
}

function cleanBriefTitleCandidate(raw) {
  const cleaned = String(raw || '')
    .replace(/[*_`]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[:.\s]+$/, '');
  if (cleaned.length < 6 || !/[a-z]/i.test(cleaned) || /^@/.test(cleaned)) return '';
  if (isBoilerplateBriefHeading(cleaned)) return '';
  return truncateWorkLaneTitle(cleaned);
}

export function extractBriefBoldTitle(text) {
  const src = String(text || '');
  if (!src.trim()) return '';

  // 1. Prefer an explicit summary/task/goal/title line if present.
  for (const m of src.matchAll(/^\s*(?:[-*]\s*)?(?:Task|Summary|Goal|Objective|Title)\s*:\s*(.+)$/gim)) {
    const candidate = cleanBriefTitleCandidate(m[1]);
    if (candidate) return candidate;
  }

  // 2. Non-boilerplate bold titles.
  for (const m of src.matchAll(/\*\*([^*\n]{6,200})\*\*/g)) {
    const candidate = cleanBriefTitleCandidate(m[1]);
    if (candidate) return candidate;
  }

  // 3. Non-boilerplate markdown headings.
  for (const m of src.matchAll(/^\s*#{1,3}\s+(.+)$/gm)) {
    const candidate = cleanBriefTitleCandidate(m[1]);
    if (candidate) return candidate;
  }

  // 4. Linked issue/branch line if no summary or heading was found.
  for (const m of src.matchAll(/^\s*(?:[-*]\s*)?(?:Issue|Ticket|Branch)\s*:\s*(.+)$/gim)) {
    const candidate = cleanBriefTitleCandidate(m[1]);
    if (candidate) return candidate;
  }

  // 5. Fallback to the first non-empty lead line (stripping leading @worker mention).
  for (const rawLine of src.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^#{1,6}\s/.test(line) || /^[-*•]\s/.test(line) || /^\d+[.)]\s/.test(line)) {
      continue;
    }
    const stripped = line.replace(/^@[a-zA-Z0-9]+(?:[-_][a-zA-Z0-9]+)*\b[\s:—–-]*/, '');
    const candidate = cleanBriefTitleCandidate(stripped);
    if (candidate) return candidate;
    break;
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

export function findWorktreeForWorkstream(swarmId, items, slug, opts = {}) {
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

export function readSwarmWorktreeDirs(wtRoot, bypassCache = false) {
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

function stripInlineMd(s) {
  return String(s || '')
    .replace(/\[([^\]]+)\]\(file:\/\/[^)]+\)/g, '`$1`')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .trim();
}

export function cleanTruncateSentence(s, maxLen = 260) {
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
  const questionLines = [];
  const contextLines = [];
  const blockerLines = [];
  const options = [];
  const recLines = [];
  let section = '';
  let sawStructuredHeader = false;
  let explicitConfirm = false;
  let currentOption = null;
  let currentOptionSub = '';
  const pushOption = (opt) => {
    if (!opt || !opt.id) return false;
    if (options.some((o) => o.id === opt.id)) return false;
    options.push(opt);
    return true;
  };

  for (let idx = 0; idx < lines.length; idx++) {
    const rawLine = lines[idx];
    const trimmed = rawLine.trim();
    if (!trimmed) {
      if (section === 'summary' && summaryLines.length > 0) section = 'after_summary';
      else if (
        section === 'context' &&
        contextLines.length > 0 &&
        contextLines[contextLines.length - 1] !== ''
      ) {
        contextLines.push('');
      }
      continue;
    }

    if (
      /^(?:#+\s*)?(?:\*\*|__)?(?:Full\s+Trace|Full\s+stack\s+trace|Recent\s+ticket\s+events)(?:\*\*|__)?\s*:(?:\*\*|__)?/i.test(
        trimmed
      )
    ) {
      break;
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

    const sumHdr =
      /^(?:#+\s*)?(?:\*\*|__)?Summary(?:\*\*|__)?\s*:(?:\*\*|__)?\s*(.*)$/i.exec(trimmed);
    if (sumHdr) {
      sawStructuredHeader = true;
      section = 'summary';
      currentOption = null;
      currentOptionSub = '';
      if (sumHdr[1].trim()) summaryLines.push(stripSimpleMd(sumHdr[1]));
      continue;
    }

    const questionHdr =
      /^(?:#+\s*)?(?:\*\*|__)?Question(?:\*\*|__)?\s*:(?:\*\*|__)?\s*(.*)$/i.exec(trimmed);
    if (questionHdr) {
      sawStructuredHeader = true;
      section = 'question';
      currentOption = null;
      currentOptionSub = '';
      if (questionHdr[1].trim()) questionLines.push(stripSimpleMd(questionHdr[1]));
      continue;
    }

    const confirmHdr =
      /^(?:#+\s*)?(?:\*\*|__)?Confirm(?:\*\*|__)?\s*:(?:\*\*|__)?\s*(.*)$/i.exec(trimmed);
    if (confirmHdr) {
      sawStructuredHeader = true;
      section = 'confirm';
      currentOption = null;
      currentOptionSub = '';
      const val = stripSimpleMd(confirmHdr[1]).trim();
      if (!val || /\b(?:yes|confirm|true)\b/i.test(val)) explicitConfirm = true;
      continue;
    }

    const blockerHdr =
      /^(?:#+\s*)?(?:\*\*|__)?Remaining\s+blockers?(?:\*\*|__)?\s*:(?:\*\*|__)?\s*(.*)$/i.exec(
        trimmed
      );
    if (blockerHdr) {
      sawStructuredHeader = true;
      section = 'blocker';
      currentOption = null;
      currentOptionSub = '';
      if (blockerHdr[1].trim()) blockerLines.push(stripSimpleMd(blockerHdr[1]));
      continue;
    }

    const optHdr =
      /^(?:#+\s*)?(?:\*\*|__)?Options?(?:\*\*|__)?\s*:(?:\*\*|__)?\s*(.*)$/i.exec(trimmed);
    if (optHdr) {
      sawStructuredHeader = true;
      section = 'options';
      currentOption = null;
      currentOptionSub = '';
      if (optHdr[1].trim()) {
        const body = stripSimpleMd(optHdr[1]).trim();
        if (body) {
          const opt = {
            id: 'A',
            label: `A) ${body}`,
            replyText: `Option A: ${body}`,
            pros: [],
            cons: [],
          };
          pushOption(opt);
          currentOption = opt;
        }
      }
      continue;
    }

    const recHdr =
      /^(?:#+\s*)?(?:\*\*|__)?Recommendation(?:\*\*|__)?\s*:(?:\*\*|__)?\s*(.*)$/i.exec(trimmed);
    if (recHdr) {
      sawStructuredHeader = true;
      section = 'recommendation';
      currentOption = null;
      currentOptionSub = '';
      if (recHdr[1].trim()) recLines.push(stripSimpleMd(recHdr[1]));
      continue;
    }

    const ctxHdr =
      /^(?:#+\s*)?(?:\*\*|__)?(?:Context|Details?|Background|Notes?)(?:\*\*|__)?\s*:(?:\*\*|__)?\s*(.*)$/i.exec(
        trimmed
      );
    if (ctxHdr) {
      section = 'context';
      currentOption = null;
      currentOptionSub = '';
      if (ctxHdr[1].trim()) contextLines.push(stripInlineMd(ctxHdr[1]));
      continue;
    }

    if (section === 'summary') {
      summaryLines.push(stripSimpleMd(trimmed));
    } else if (section === 'question') {
      questionLines.push(stripSimpleMd(trimmed));
    } else if (section === 'confirm') {
      if (/\b(?:yes|confirm|true)\b/i.test(stripSimpleMd(trimmed))) explicitConfirm = true;
    } else if (section === 'context') {
      contextLines.push(stripInlineMd(trimmed));
    } else if (section === 'blocker') {
      blockerLines.push(stripSimpleMd(trimmed));
    } else if (section === 'options') {
      const proConMatch =
        currentOption &&
        /^(?:[-*•]\s*)?(?:\*\*|__)?(Pros?|Cons?)(?:\*\*|__)?\s*:(?:\*\*|__)?\s*(.*)$/i.exec(trimmed);
      if (proConMatch) {
        currentOptionSub = /^pro/i.test(proConMatch[1]) ? 'pros' : 'cons';
        const val = stripSimpleMd(proConMatch[2]).trim();
        if (val) currentOption[currentOptionSub].push(val);
        continue;
      }
      const optMatch =
        /^(?:[-*•]\s*)?(?:\*\*)?(?:Option\s+)?([A-Za-z0-9]{1,2})[).:\-](?:\*\*)?\s+(.+)$/i.exec(
          trimmed
        );
      if (optMatch) {
        const id = optMatch[1].toUpperCase();
        const body = stripSimpleMd(optMatch[2]).trim();
        if (body) {
          const opt = {
            id,
            label: `${id}) ${body}`,
            replyText: `Option ${id}: ${body}`,
            pros: [],
            cons: [],
          };
          if (pushOption(opt)) {
            currentOption = opt;
            currentOptionSub = '';
          } else {
            currentOption = null;
            currentOptionSub = '';
          }
        }
      } else if (currentOption && currentOptionSub && /^\s+[-*•]\s+/.test(rawLine)) {
        const item = stripSimpleMd(trimmed).trim();
        if (item) currentOption[currentOptionSub].push(item);
      } else if (
        currentOption &&
        currentOptionSub &&
        /^\s+\S/.test(rawLine) &&
        !/^[-*•]\s+/.test(trimmed)
      ) {
        const cont = stripSimpleMd(trimmed).trim();
        if (cont) {
          const arr = currentOption[currentOptionSub];
          if (arr.length > 0) arr[arr.length - 1] = `${arr[arr.length - 1]} ${cont}`;
          else arr.push(cont);
        }
      } else if (/^[-*•]\s+/.test(trimmed)) {
        const id = String.fromCharCode(65 + options.length);
        const body = stripSimpleMd(trimmed).trim();
        if (body) {
          const opt = {
            id,
            label: `${id}) ${body}`,
            replyText: `Option ${id}: ${body}`,
            pros: [],
            cons: [],
          };
          if (pushOption(opt)) {
            currentOption = opt;
            currentOptionSub = '';
          } else {
            currentOption = null;
            currentOptionSub = '';
          }
        }
      }
    } else if (section === 'recommendation') {
      recLines.push(stripSimpleMd(trimmed));
    }
  }

  // Fallback extraction when message did not use explicit Summary/Question/Options/Recommendation headers
  if (!sawStructuredHeader || (summaryLines.length === 0 && questionLines.length === 0 && options.length === 0)) {
    const leadLines = [];
    for (const line of lines) {
      if (
        /^(?:Recent\s+ticket\s+events|Full\s+stack\s+trace|Context|Details?)\s*:/i.test(
          line.trim()
        )
      ) {
        break;
      }
      leadLines.push(line);
    }
    const leadText = leadLines.join('\n').trim();
    const cleanedLead = leadText
      .replace(/^(?:\s*(?:@\S+|\[#\d+\]|\[NEEDS_DECISION\]|NEEDS_DECISION|NEEDS_USER)\s*[:—–-]?\s*)+/i, '')
      .trim();
    const cleanedLines = cleanedLead ? cleanedLead.split(/\r?\n/) : [];

    // Tightened fallback option extraction: only top-level (unindented) lettered choice blocks
    // (Option A/B or A)/B)), never indented sub-lists, report steps, or conjunctive `and` lists.
    const optionLineLineIndices = new Set();
    if (options.length === 0) {
      const blocks = [];
      let curBlock = [];
      for (let i = 0; i < cleanedLines.length; i++) {
        const line = cleanedLines[i];
        if (!line.trim() || /^\s/.test(line)) {
          if (curBlock.length > 0) {
            blocks.push(curBlock);
            curBlock = [];
          }
          continue;
        }
        const m =
          /^(?:[-*•]\s*)?(?:\*\*)?(?:Option\s+([A-Da-d])\s*[).:]|([A-Da-d])[).])(?:\*\*)?\s+(.+)$/.exec(
            line
          );
        if (m) {
          const id = (m[1] || m[2]).toUpperCase();
          const rawBody = m[3].trim();
          const body = stripSimpleMd(rawBody).trim();
          if (body) {
            curBlock.push({
              lineIdx: i,
              rawBody,
              opt: {
                id,
                label: `${id}) ${body}`,
                replyText: `Option ${id}: ${body}`,
                pros: [],
                cons: [],
              },
            });
            continue;
          }
        }
        if (curBlock.length > 0) {
          blocks.push(curBlock);
          curBlock = [];
        }
      }
      if (curBlock.length > 0) blocks.push(curBlock);

      for (let b = blocks.length - 1; b >= 0; b--) {
        const blk = blocks[b];
        const isConjunctive =
          blk.slice(0, -1).some((item) => /(?:,|;)?\s+and\s*$/i.test(item.rawBody)) ||
          /^and\s+/i.test(blk[blk.length - 1]?.rawBody || '');
        if (isConjunctive) continue;
        const seenIds = new Set();
        const deduped = [];
        for (const item of blk) {
          if (seenIds.has(item.opt.id)) continue;
          seenIds.add(item.opt.id);
          deduped.push(item);
        }
        if (deduped.length >= 2) {
          for (const item of blk) optionLineLineIndices.add(item.lineIdx);
          for (const item of deduped) options.push(item.opt);
          break;
        }
      }
    }

    if (
      options.length === 0 &&
      /\(\s*[aA1]\s*\)/.test(cleanedLead) &&
      /\(\s*[bB2]\s*\)/.test(cleanedLead)
    ) {
      const inlineRe =
        /\(\s*([a-zA-Z0-9])\s*\)\s*([^;]+?)(?=(?:,\s*(?:or\s+)?|\s+or\s+)\(\s*[a-zA-Z0-9]\s*\)|(?<!\b(?:e\.g|i\.e))[.?!](?:\s|$)|$)/gi;
      const seenIds = new Set();
      const inlineCandidates = [];
      let sawConjunctiveInline = false;
      for (const m of cleanedLead.matchAll(inlineRe)) {
        const prefixBefore = cleanedLead.slice(Math.max(0, m.index - 24), m.index);
        if (/\b(?:recommend|suggest|prefer|pick|choose)\s*$/i.test(prefixBefore)) continue;
        if (/(?:,|;)?\s+and\s*$/i.test(m[2])) {
          sawConjunctiveInline = true;
          break;
        }
        const id = m[1].toUpperCase();
        if (seenIds.has(id)) continue;
        seenIds.add(id);
        const body = stripSimpleMd(m[2]).replace(/,\s*$/, '').trim();
        if (!body) continue;
        inlineCandidates.push({
          id,
          label: `${id}) ${body}`,
          replyText: `Option ${id}: ${body}`,
          pros: [],
          cons: [],
        });
      }
      if (!sawConjunctiveInline && inlineCandidates.length >= 2) {
        for (const c of inlineCandidates) options.push(c);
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

    if (summaryLines.length === 0 && questionLines.length === 0) {
      const QUESTION_START_RE =
        /^(?:Would\s+you\s+like(?:\s+me)?\s+to\b|Should\s+(?:I|we)\b|Do\s+you\s+want(?:\s+me)?\s+to\b|Want\s+me\s+to\b|Shall\s+(?:I|we)\b|May\s+(?:I|we)\b|OK\s+to\b|Okay\s+to\b|Ready\s+(?:for\s+me\s+)?to\b|Can\s+(?:I|we)\b|Proceed\s+with\b|Please\s+confirm\b|Confirm\s+(?:whether|if)\b|Which\s+(?:option|approach|path|strategy|mode|backend|format)\b|How\s+should\s+(?:I|we)\b)/i;
      let qStartIdx = -1;
      for (let i = cleanedLines.length - 1; i >= 0; i--) {
        if (optionLineLineIndices.has(i)) continue;
        if (QUESTION_START_RE.test(cleanedLines[i].trim())) {
          qStartIdx = i;
          break;
        }
      }
      if (qStartIdx >= 0) {
        const beforeText = cleanedLines.slice(0, qStartIdx).join('\n').trim();
        if (beforeText) {
          contextLines.unshift(...beforeText.split(/\r?\n/));
        }
        const qBlockLines = [];
        for (let i = qStartIdx; i < cleanedLines.length; i++) {
          const t = cleanedLines[i].trim();
          if (!t) break;
          if (optionLineLineIndices.has(i)) break;
          if (/^(?:I\s+|We\s+|My\s+)?(?:recommend(?:ation)?|suggest(?:ion)?)\b/i.test(t)) break;
          qBlockLines.push(t);
          const nextTrimmed = i + 1 < cleanedLines.length ? cleanedLines[i + 1].trim() : '';
          if (t.endsWith('?') && (i > qStartIdx || !/^(?:\d+[).]|[-*•])\s+/.test(nextTrimmed))) {
            break;
          }
        }
        const qText = qBlockLines
          .join(' ')
          .replace(/\b(?:Fixes|Options?)\s+need\s+a\s+decision\s*:[\s\S]*$/i, '')
          .replace(/\(\s*[aA1]\s*\)[\s\S]*$/, '')
          .trim();
        summaryLines.push(cleanTruncateSentence(qText || qBlockLines.join(' '), 1200));
      } else {
        const nonOptLead = cleanedLines
          .filter((_, idx) => !optionLineLineIndices.has(idx))
          .join('\n')
          .trim();
        const firstPara = (nonOptLead || cleanedLead).split(/\n\s*\n/)[0] || cleanedLead;
        const beforeInlineOpts = firstPara
          .replace(/\b(?:Fixes|Options?)\s+need\s+a\s+decision\s*:[\s\S]*$/i, '')
          .replace(/\(\s*[aA1]\s*\)[\s\S]*$/, '')
          .trim();
        const questionLine = cleanedLines
          .map((l) => l.trim())
          .find((l) => l.endsWith('?') && l.length <= 220);
        const baseSummary = beforeInlineOpts || questionLine || firstPara;
        summaryLines.push(cleanTruncateSentence(baseSummary, 1200));
      }
    }
  }

  if (options.length < 2 && Array.isArray(meta.defaultOptions) && meta.defaultOptions.length > 0) {
    options.length = 0;
    for (const opt of meta.defaultOptions) pushOption(opt);
  }
  if (recLines.length === 0 && meta.defaultRecommendation) {
    recLines.push(String(meta.defaultRecommendation).trim());
  }

  const context = contextLines.join('\n').trim();
  const remainingBlocker = blockerLines.join('\n').trim();
  const rawSummary = [...summaryLines, ...questionLines].join(' ').trim();
  const summary = rawSummary || remainingBlocker || cleanTruncateSentence(fullText, 600);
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

  const CONFIRM_PROMPT_RE =
    /^(?:Would\s+you\s+like(?:\s+me)?\s+to\b|Should\s+(?:I|we)\b|Do\s+you\s+want(?:\s+me)?\s+to\b|Want\s+me\s+to\b|Shall\s+(?:I|we)\b|May\s+(?:I|we)\b|OK\s+to\b|Okay\s+to\b|Ready\s+(?:for\s+me\s+)?to\b|Can\s+(?:I|we)\b|Proceed\s+with\b|Please\s+confirm\b|Confirm\s+(?:whether|if)\b)/i;
  const CHOICE_DISQUALIFIER_RE =
    /^(?:Which|What|How|Why|Where|When|Who)\b|\b(?:choose|pick|select)\s+(?:between|from|one)\b|\bor\b(?!\s+(?:not\b|no\b))/i;

  let decisionType = 'open';
  if (options.length >= 2) {
    decisionType = 'choice';
  } else if (explicitConfirm) {
    decisionType = 'confirm';
  } else if (
    options.length === 0 &&
    CONFIRM_PROMPT_RE.test(summary) &&
    !CHOICE_DISQUALIFIER_RE.test(summary)
  ) {
    decisionType = 'confirm';
  }

  return {
    issue,
    headline,
    summary,
    context,
    remainingBlocker,
    options,
    recommendation,
    recommendedOptionId,
    decisionType,
    fullText,
    text: summary,
  };
}

export function buildLoopCapEscalation(
  trippedTicket,
  { swarmId = '', coordConvId = '', roundHistory = [] } = {}
) {
  const escKey = `${swarmId}:loopcap:${trippedTicket.issue}:${trippedTicket.loopGuard.advTotalRounds}:${trippedTicket.loopGuard.bounceCycles}:${trippedTicket.loopGuard.testChangesRounds}`;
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
          pros: [],
          cons: [],
        },
        {
          id: 'B',
          label: `B) Pause #${trippedTicket.issue} for manual inspection while other tickets keep moving`,
          replyText: `Pause #${trippedTicket.issue} for manual inspection and keep all other tickets moving.`,
          pros: [],
          cons: [],
        },
        {
          id: 'C',
          label: `C) Override and advance #${trippedTicket.issue} to Gate 3 implementation (only if the remaining item is non-blocking)`,
          replyText: `Override Gate 2 on #${trippedTicket.issue} (confirming the remaining item is non-blocking), record TESTS_APPROVED, and advance #${trippedTicket.issue} to Gate 3 implementation.`,
          pros: [],
          cons: [],
        },
      ]
    : [
        {
          id: 'A',
          label: 'A) Allow 1 targeted fix + delta re-review pass',
          replyText: `Allow 1 targeted dev fix + delta adversarial re-review pass on #${trippedTicket.issue} focused strictly on the remaining blocker.`,
          pros: [],
          cons: [],
        },
        {
          id: 'B',
          label: `B) Pause #${trippedTicket.issue} for manual inspection while other tickets keep moving`,
          replyText: `Pause #${trippedTicket.issue} for manual inspection and keep all other tickets moving.`,
          pros: [],
          cons: [],
        },
        {
          id: 'C',
          label:
            'C) Break loop — log non-P0 polish via append-nits and post the loop ruling (only if no CODE_BUG, SPEC or security blocker remains)',
          replyText: `Break the review loop on #${trippedTicket.issue}: log any non-P0 polish via append-nits, post the loop ruling comment titled "${LOOP_RULING_TITLE}" as SKILL.md section 5 describes, and advance cleanly (only if no CODE_BUG, SPEC, or security blocker remains).`,
          pros: [],
          cons: [],
        },
      ];

  let latestRoundReason = '';
  for (let i = roundHistory.length - 1; i >= 0; i--) {
    const r = roundHistory[i];
    const reason = String(r?.reason || '').trim();
    if (reason) {
      const origin = String(r?.origin || '').trim();
      latestRoundReason = origin ? `${origin} — ${reason}` : reason;
      break;
    }
  }
  const remainingBlocker = latestRoundReason || String(reasonLine).trim();
  const recommendation = isGate2Loop
    ? `Default path: allow 1 targeted Gate 2 test-fix pass for #${trippedTicket.issue} if the remaining blocker is a clear missing check, or pause #${trippedTicket.issue} if requirements are ambiguous.`
    : `Default path: allow 1 targeted dev fix + delta review pass for #${trippedTicket.issue} if the remaining blocker is clear, or pause #${trippedTicket.issue} if it reflects an open spec trade-off (never defer CODE_BUG, SPEC, or security blockers as nits).`;
  const summaryText = cleanTruncateSentence(reasonLine, 280);

  return {
    key: escKey,
    kind: 'loop_cap',
    issue: trippedTicket.issue,
    headline: `#${trippedTicket.issue} — ${trippedTicket.title}`,
    conversationId: trippedTicket.activeWorker?.conversationId || coordConvId,
    source: `#${trippedTicket.issue}${trippedTicket.pr ? ` (PR #${trippedTicket.pr.number})` : ''}`,
    roundHistory,
    options: loopDefaultOptions,
    recommendation,
    recommendedOptionId: '',
    decisionType: 'choice',
    remainingBlocker,
    fullText: fullLoopText,
    summary: summaryText,
    text: summaryText,
  };
}

export function restorePendingPlannerEscalation({
  operatorState,
  dismissedEscalations = {},
  swarmId = '',
  coord = null,
}) {
  const followupsMap = operatorState?.escalationFollowups;
  if (!followupsMap || typeof followupsMap !== 'object' || Array.isArray(followupsMap)) {
    return null;
  }
  const prefix = `${swarmId}:planner:`;
  const curStep =
    coord?.tr && typeof coord.tr.lastPlannerStepIdx === 'number'
      ? coord.tr.lastPlannerStepIdx
      : -1;
  const curDismissed = curStep >= 0 && Boolean(dismissedEscalations[`${prefix}${curStep}`]);
  for (const key of Object.keys(followupsMap)) {
    if (!key.startsWith(prefix)) continue;
    if (Object.hasOwn(dismissedEscalations, key) && dismissedEscalations[key]) continue;
    const oldIdx = Number(key.slice(prefix.length) || -1);
    if (curDismissed && oldIdx >= 0 && oldIdx < curStep) continue;
    const entry = followupsMap[key];
    if (
      entry &&
      typeof entry === 'object' &&
      !Array.isArray(entry) &&
      entry.baseEscalation &&
      typeof entry.baseEscalation === 'object' &&
      String(entry.question || '').trim()
    ) {
      return {
        ...entry.baseEscalation,
        decisionType:
          entry.baseEscalation.decisionType ||
          (Array.isArray(entry.baseEscalation.options) && entry.baseEscalation.options.length >= 2
            ? 'choice'
            : parseEscalationContent(
                entry.baseEscalation.fullText || entry.baseEscalation.summary || ''
              ).decisionType),
        key,
      };
    }
  }
  return null;
}

export function attachEscalationFollowups(
  escalation,
  {
    operatorState,
    boardMsgs = [],
    coord = null,
    swarmId = '',
    dismissedEscalations = {},
    onPin = null,
  } = {}
) {
  if (!escalation || !escalation.key) return escalation;
  const followupsMap = operatorState?.escalationFollowups;
  if (!followupsMap || typeof followupsMap !== 'object' || Array.isArray(followupsMap)) {
    return escalation;
  }

  let mutatedState = false;
  const plannerPrefix = `${swarmId}:planner:`;
  const plannerContent =
    coord?.tr && coord.state !== 'working' ? String(coord.tr.lastPlannerContent || '').trim() : '';
  const plannerStep =
    coord?.tr && typeof coord.tr.lastPlannerStepIdx === 'number'
      ? coord.tr.lastPlannerStepIdx
      : -1;
  const plannerMtime = Number(coord?.tr?.mtime || 0);
  const plannerTailReply = Array.isArray(coord?.tr?.tail)
    ? [...coord.tr.tail].reverse().find((t) => t?.tool === 'reply' && Number(t?.step) === plannerStep)
    : null;

  // If a newer planner turn re-posed the decision (e.g. planner:6 superseding planner:4),
  // migrate the pending follow-up thread onto the active escalation key and clear the stale key.
  if (swarmId && escalation.key.startsWith(plannerPrefix)) {
    const curIdx = Number(escalation.key.slice(plannerPrefix.length) || -1);
    const oldKeys = Object.keys(followupsMap)
      .filter((k) => {
        if (!k.startsWith(plannerPrefix) || k === escalation.key) return false;
        const idx = Number(k.slice(plannerPrefix.length) || -1);
        return idx >= 0 && curIdx >= 0 && idx < curIdx;
      })
      .sort((a, b) => Number(a.slice(plannerPrefix.length)) - Number(b.slice(plannerPrefix.length)));
    if (oldKeys.length > 0) {
      const migratedItems = [];
      for (const oldKey of oldKeys) {
        const oldEntry = followupsMap[oldKey];
        if (
          oldEntry &&
          typeof oldEntry === 'object' &&
          !Array.isArray(oldEntry) &&
          !(Object.hasOwn(dismissedEscalations, oldKey) && dismissedEscalations[oldKey])
        ) {
          const hist = Array.isArray(oldEntry.history) ? oldEntry.history : [];
          const { history: _h, baseEscalation: _b, ...tail } = oldEntry;
          for (const hItem of hist) {
            if (hItem && typeof hItem === 'object' && String(hItem.question || '').trim()) {
              migratedItems.push(hItem);
            }
          }
          if (String(tail.question || '').trim()) {
            if (!String(tail.answer || '').trim() && plannerContent) {
              tail.answer = plannerContent;
              tail.answeredAt = String(plannerTailReply?.time || '');
              tail.source = 'Coordinator';
            }
            migratedItems.push(tail);
          }
        }
        delete followupsMap[oldKey];
        mutatedState = true;
      }
      if (migratedItems.length > 0) {
        const existingCur = Object.hasOwn(followupsMap, escalation.key)
          ? followupsMap[escalation.key]
          : null;
        if (existingCur && typeof existingCur === 'object' && !Array.isArray(existingCur)) {
          existingCur.history = [
            ...migratedItems,
            ...(Array.isArray(existingCur.history) ? existingCur.history : []),
          ];
        } else {
          const lastMig = migratedItems[migratedItems.length - 1];
          followupsMap[escalation.key] = {
            ...lastMig,
            ...(migratedItems.length > 1 ? { history: migratedItems.slice(0, -1) } : {}),
          };
        }
      } else if (Object.keys(followupsMap).length === 0) {
        delete operatorState.escalationFollowups;
      }
    }
  }

  if (!Object.hasOwn(followupsMap, escalation.key)) {
    if (mutatedState && typeof onPin === 'function') onPin();
    return escalation;
  }
  const rawEntry = followupsMap[escalation.key];
  if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
    if (mutatedState && typeof onPin === 'function') onPin();
    return escalation;
  }

  const items = [
    ...(Array.isArray(rawEntry.history) ? rawEntry.history : []),
    rawEntry,
  ].filter((it) => it && typeof it === 'object' && String(it.question || '').trim());
  if (items.length === 0) {
    if (mutatedState && typeof onPin === 'function') onPin();
    return escalation;
  }

  const escIssue = Number(escalation.issue || 0);
  const escBoardPrefix = `${swarmId}:board:`;
  const escBoardSeq = escalation.key.startsWith(escBoardPrefix)
    ? Number(escalation.key.slice(escBoardPrefix.length) || 0)
    : 0;

  const resolved = items.map((item, itemIdx) => {
    const question = String(item.question || '').trim();
    const requestedAt = String(item.requestedAt || '');
    const requestedAtMs = Number(item.requestedAtMs || 0);
    if (String(item.answer || '').trim()) {
      return {
        question,
        requestedAt,
        requestedAtMs,
        answer: String(item.answer).trim(),
        answeredAt: String(item.answeredAt || ''),
        source: String(item.source || 'Coordinator'),
        pending: false,
      };
    }

    const nextItem = itemIdx + 1 < items.length ? items[itemIdx + 1] : null;
    const baseSeq = Number(item.baselineBoardSeq || 0);
    const nextSeq = nextItem ? Number(nextItem.baselineBoardSeq || 0) : 0;
    const nextReqMs = nextItem ? Number(nextItem.requestedAtMs || 0) : 0;
    let firstBoardReply = null;
    for (let idx = 0; idx < boardMsgs.length; idx++) {
      const m = boardMsgs[idx];
      if (!m || m.kind === 'brief') continue;
      if (String(m.agent || '').trim().toLowerCase() !== 'coordinator') continue;
      const mSeq = Number(m.seq || 0);
      if (escBoardSeq > 0 && mSeq === escBoardSeq) continue;
      const mMs = parseBoardTimeMs(m.time || m.ts || '');
      const isAfter =
        baseSeq > 0
          ? mSeq > baseSeq
          : requestedAtMs > 0
          ? mMs > requestedAtMs
          : false;
      if (!isAfter) continue;
      if (nextItem) {
        const withinUpper =
          nextSeq > 0
            ? mSeq <= nextSeq
            : nextReqMs > 0
            ? mMs <= nextReqMs
            : true;
        if (!withinUpper) continue;
      }
      const txt = String(m.text || '').trim();
      if (!txt) continue;
      if (isBoardMessageOperatorEscalation(m, idx, boardMsgs)) continue;
      if (escIssue > 0) {
        const tagMatch = /\[#(\d+)\]/.exec(txt);
        if (tagMatch && Number(tagMatch[1]) !== escIssue) continue;
      }
      // Skip untagged Coordinator worker dispatches (e.g. "@dev-777 start Gate 1...").
      if (
        /^@(?!user\b|operator\b|all\b)[a-z0-9_-]+\b/i.test(txt) &&
        !(escIssue > 0 && txt.includes(`[#${escIssue}]`))
      ) {
        continue;
      }
      firstBoardReply = m;
      break;
    }

    if (firstBoardReply) {
      const ans = String(firstBoardReply.text || '').trim();
      const ansAt = String(firstBoardReply.time || firstBoardReply.ts || '');
      const ansSrc = String(firstBoardReply.agent || 'Coordinator');
      item.answer = ans;
      item.answeredAt = ansAt;
      item.source = ansSrc;
      mutatedState = true;
      return {
        question,
        requestedAt,
        requestedAtMs,
        answer: ans,
        answeredAt: ansAt,
        source: ansSrc,
        pending: false,
      };
    }

    const baseStep =
      typeof item.baselinePlannerStepIdx === 'number' ? item.baselinePlannerStepIdx : -1;
    const stepAdvanced =
      baseStep >= 0
        ? plannerStep > baseStep
        : requestedAtMs > 0 && plannerMtime > requestedAtMs;
    if (
      !nextItem &&
      plannerContent &&
      stepAdvanced &&
      plannerContent !== String(escalation.fullText || '').trim()
    ) {
      const ansAt = String(plannerTailReply?.time || '');
      item.answer = plannerContent;
      item.answeredAt = ansAt;
      item.source = 'Coordinator';
      mutatedState = true;
      return {
        question,
        requestedAt,
        requestedAtMs,
        answer: plannerContent,
        answeredAt: ansAt,
        source: 'Coordinator',
        pending: false,
      };
    }

    return {
      question,
      requestedAt,
      requestedAtMs,
      answer: '',
      answeredAt: '',
      source: 'Coordinator',
      pending: true,
    };
  });

  if (mutatedState && typeof onPin === 'function') onPin();

  const existingStatic = Array.isArray(escalation.followups) ? escalation.followups : [];
  const combined = existingStatic.length > 0 ? [...existingStatic, ...resolved] : resolved;

  return {
    ...escalation,
    followups: combined,
    followupPending: combined.some((f) => f.pending),
  };
}

export function isBoardMessageOperatorEscalation(m, idx, boardMsgs = [], opts = {}) {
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

  const activeFollowupKeys = opts?.activeFollowupKeys;
  const swarmId = String(opts?.swarmId || '');
  if (
    activeFollowupKeys &&
    swarmId &&
    typeof m.seq === 'number' &&
    activeFollowupKeys.has(`${swarmId}:board:${m.seq}`)
  ) {
    return true;
  }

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


const BOARD_ISSUE_WORD_RE = /\bissue\s+#(\d{1,6})\b/gi;
const BOARD_PAREN_ISSUE_RE = /\(\s*(?:Closes|Fixes|Resolves)\s+#(\d{1,6})\b/gi;
const BOARD_CLOSES_GROUP_RE =
  /\bCloses\s+[`'"]?#\d{1,6}[`'"]?(?:\s*(?:,|and|&|\/|\+)\s*(?:Closes\s+)?[`'"]?#\d{1,6}[`'"]?)*/gi;
const BOARD_HASH_NUM_RE = /#(\d{1,6})\b/g;
const BOARD_MENTION_RE = /@([a-zA-Z0-9]+(?:[-_][a-zA-Z0-9]+)*)/g;
const BOARD_PR_CANDIDATE_STRICT_RE =
  /\b(?:PR|DRAFT_PR_(?:OPEN|READY)|TAKEOVER\s+PR)\s+#?(\d{1,6})\b/gi;
const BOARD_EXPLICIT_PR_RE = /\bPR\s+#(\d{1,6})\b/gi;
const BOARD_EPIC_RE = /Parent:\s*Epic\s*#(\d+)/i;
const BOARD_DISPATCH_SIGNAL_RE =
  /PLAN_APPROVED|FAST_TRACK_APPROVED|RED_TESTS|TESTS_APPROVED|DRAFT_PR|LOCAL_PRE_PR_READY|TAKEOVER|MERGED|@dev-|@test-rev-|@adv-rev-/;
const BOARD_LOCAL_PRE_PR_RE = /\bLOCAL_PRE_PR_READY\b/i;
const BRIEF_LEADING_MENTION_RE = /^@([a-zA-Z0-9]+(?:[-_][a-zA-Z0-9]+)*)\b/;
const LEADING_MSG_TAG_BLOCK_RE = /^(?:\s*(?:@[a-zA-Z0-9._-]+|\[\s*#\d{1,6}\s*\]))+/;
const DEPENDENCY_PROSE_PREFIX_RE =
  /\b(?:Blocked\s+by|Part\s+of|Related(?:\s+to)?|fixture)\s*(?:[:\-–—(]\s*)?(?:["'`]\s*)?$/i;
const REVIEW_COMMENT_PROSE_PREFIX_RE =
  /\b(?:review|comments?|bot|addressing|checking|resolving|threads?)\s*(?:[:\-–—(]\s*)?$/i;
const BRIEF_BUNDLE_PHRASE_RE =
  /\b(?:issues?|tickets?|slices?|bundle(?:\s+[a-z0-9-]+)?)\s*(?:\([^)\n]{0,140}\)|[:\s]+)?(?:for\s+)?[`'"]?(?:Closes\s+)?#\d{1,6}[`'"]?(?:\s*(?:,|and|&|\/|\+)\s*[`'"]?(?:Closes\s+)?#\d{1,6}[`'"]?)+/gi;
const PR_ANNOT_CLOSES_RE =
  /`?\bPR\s*`?#(\d{1,6})`?\s*\(([^)\n]{1,600})\)/gi;
const BRIEF_FIRST_LINE_MAX_CHARS = 1000;
const BRIEF_HEADER_MAX_CHARS = 480;
const BRIEF_HEADER_STOP_LINE_RE = /^\s*(?:$|#{1,6}\s|[-*•]\s|\d+[.)]\s|>\s?|```|~~~)/;
const NEGATED_CLOSES_PREFIX_RE =
  /\b(?:do\s+not|don['’]t|never|avoid|without|not)\s+(?:(?:use|write|put|include|emit|add|say)\s+)?(?:[`'"]?Closes\s+[`'"]?#\d{1,6}[`'"]?\s*(?:,|or|and)\s*)*[`'"]?$/i;
const EXAMPLE_CLOSES_PREFIX_RE =
  /\b(?:e\.g\.|for\s+example|example|sample|like|such\s+as|quoted|literal|prose|string)\s*(?:[:\-–—(]\s*)?(?:[`'"]\s*)?$/i;

function extractLeadingMsgBlock(txt) {
  const m = LEADING_MSG_TAG_BLOCK_RE.exec(txt);
  if (!m) return { tags: [], mentions: [] };
  const block = m[0];
  const tags = [];
  if (block.includes('[#')) {
    for (const tm of block.matchAll(TAG_ISSUE_RE)) {
      const n = Number(tm[1]);
      if (n > 0 && !tags.includes(n)) tags.push(n);
    }
  }
  const mentions = [];
  if (block.includes('@')) {
    for (const mm of block.matchAll(BOARD_MENTION_RE)) {
      if (mm[1] && !mentions.includes(mm[1])) mentions.push(mm[1]);
    }
  }
  return { tags, mentions };
}

function hasDependencyProsePrefix(source, matchIndex) {
  if (matchIndex <= 0) return false;
  const slice = source.slice(Math.max(0, matchIndex - 40), matchIndex);
  return DEPENDENCY_PROSE_PREFIX_RE.test(slice);
}

function sliceToSafeIssueBoundary(str, maxChars) {
  if (str.length <= maxChars) return str;
  let cut = maxChars;
  if (cut > 0 && /\d/.test(str[cut])) {
    let j = cut;
    while (j > 0 && /\d/.test(str[j - 1])) j--;
    if (j > 0 && str[j - 1] === '#') {
      cut = j - 1;
    }
  }
  return str.slice(0, cut);
}

export function extractBriefHeaderSlice(source) {
  const normalized = String(source || '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const line0 = lines[0] || '';
  if (line0.length >= BRIEF_HEADER_MAX_CHARS) {
    return sliceToSafeIssueBoundary(line0, BRIEF_FIRST_LINE_MAX_CHARS);
  }
  let acc = line0;
  for (let i = 1; i < lines.length; i++) {
    const nextLine = lines[i];
    if (BRIEF_HEADER_STOP_LINE_RE.test(nextLine)) break;
    const candidate = `${acc}\n${nextLine}`;
    if (candidate.length <= BRIEF_HEADER_MAX_CHARS) {
      acc = candidate;
    } else {
      acc = sliceToSafeIssueBoundary(candidate, BRIEF_HEADER_MAX_CHARS);
      break;
    }
  }
  return acc;
}

function isInsideMatchedDoubleQuotes(text, idx, matchLen) {
  if (idx <= 0) return false;
  let quoteCount = 0;
  for (let i = 0; i < idx; i++) {
    if (text[i] === '"') quoteCount++;
  }
  if (quoteCount % 2 === 0) return false;
  return text.indexOf('"', idx + matchLen) !== -1;
}

function extractBriefIssueRefParts(txt) {
  const source = String(txt || '').replace(/\r\n?/g, '\n');
  const explicitSet = new Set();
  const firstLine = source.split('\n', 1)[0] || '';
  const tagIssues = [];
  for (const m of firstLine.matchAll(TAG_ISSUE_RE)) {
    const n = Number(m[1]);
    if (Number.isInteger(n) && n > 0) {
      if (!tagIssues.includes(n)) tagIssues.push(n);
      explicitSet.add(n);
    }
  }
  const headerSlice = extractBriefHeaderSlice(source);
  const closesIssues = [];
  for (const span of headerSlice.matchAll(BOARD_CLOSES_GROUP_RE)) {
    const idx = span.index ?? 0;
    const matchLen = span[0].length;
    if (hasDependencyProsePrefix(headerSlice, idx)) continue;
    if (idx > 0 && NEGATED_CLOSES_PREFIX_RE.test(headerSlice.slice(Math.max(0, idx - 80), idx))) {
      continue;
    }
    if (idx > 0 && EXAMPLE_CLOSES_PREFIX_RE.test(headerSlice.slice(Math.max(0, idx - 40), idx))) {
      continue;
    }
    if (isInsideMatchedDoubleQuotes(headerSlice, idx, matchLen)) continue;
    for (const hm of span[0].matchAll(BOARD_HASH_NUM_RE)) {
      const n = Number(hm[1]);
      if (Number.isInteger(n) && n > 0) {
        if (!closesIssues.includes(n)) closesIssues.push(n);
        explicitSet.add(n);
      }
    }
  }
  const phraseSet = new Set();
  const headSlice = source.slice(0, 480);
  const restrictToBundle = tagIssues.length === 1 && closesIssues.length < 2;
  for (const span of headSlice.matchAll(BRIEF_BUNDLE_PHRASE_RE)) {
    const idx = span.index ?? 0;
    const prefixSlice = idx > 0 ? headSlice.slice(Math.max(0, idx - 40), idx) : '';
    if (
      hasDependencyProsePrefix(headSlice, idx) ||
      REVIEW_COMMENT_PROSE_PREFIX_RE.test(prefixSlice)
    ) {
      continue;
    }
    if (
      restrictToBundle &&
      !/^\s*bundle\b/i.test(span[0]) &&
      !/\bbundle\s*[:-]?\s*$/i.test(headSlice.slice(Math.max(0, idx - 24), idx))
    ) {
      continue;
    }
    for (const hm of span[0].matchAll(BOARD_HASH_NUM_RE)) {
      const n = Number(hm[1]);
      if (Number.isInteger(n) && n > 0) phraseSet.add(n);
    }
  }
  return {
    tagIssues,
    closesIssues,
    explicitIssues: [...explicitSet],
    phraseIssues: [...phraseSet],
  };
}

export function extractBriefIssueRefs(txt) {
  const { explicitIssues, phraseIssues } = extractBriefIssueRefParts(txt);
  return { explicitIssues, phraseIssues };
}

export function extractBriefBundleIssues(txt) {
  const { explicitIssues, phraseIssues } = extractBriefIssueRefs(txt);
  return [...new Set([...explicitIssues, ...phraseIssues])];
}

export function resolveBriefEntryIssues(
  entry,
  {
    issuesMap = {},
    tombstonesMap = null,
    transitionIssues = null,
    skipTrackerIssues = null,
    isKnownPrNotIssue = null,
  } = {}
) {
  if (!entry || entry.kind !== 'brief') return [];
  const isExcluded = (n) =>
    Boolean(skipTrackerIssues?.has(n)) || Boolean(isKnownPrNotIssue && isKnownPrNotIssue(n));
  const phrase = Array.isArray(entry.briefPhraseIssues) ? entry.briefPhraseIssues : [];
  const hasIssueCatalog =
    Object.keys(issuesMap || {}).length > 0 || Object.keys(tombstonesMap || {}).length > 0;
  const targetNums = entry.briefTargetWorker
    ? parseWorkerNameNumbers(entry.briefTargetWorker)?.numbers || []
    : [];
  const hasBacking = (n) =>
    !hasIssueCatalog ||
    Boolean(issuesMap?.[n]) ||
    Boolean(tombstonesMap?.[n]) ||
    Boolean(transitionIssues?.has(n)) ||
    targetNums.includes(n);

  const out = [];
  const seen = new Set();
  if (Array.isArray(entry.briefTagIssues) && Array.isArray(entry.briefClosesIssues)) {
    const tagSet = new Set();
    for (const n of entry.briefTagIssues) {
      if (n > 0 && !isExcluded(n)) {
        tagSet.add(n);
        if (!seen.has(n)) {
          seen.add(n);
          out.push(n);
        }
      }
    }
    const overlapsWorkerOrTag = entry.briefClosesIssues.some(
      (n) => n > 0 && !isExcluded(n) && (targetNums.includes(n) || tagSet.has(n))
    );
    const retainAllCloses = !hasIssueCatalog || targetNums.length === 0 || overlapsWorkerOrTag;
    for (const n of entry.briefClosesIssues) {
      if (n > 0 && !isExcluded(n) && (retainAllCloses || hasBacking(n)) && !seen.has(n)) {
        seen.add(n);
        out.push(n);
      }
    }
  } else {
    const explicit = Array.isArray(entry.briefExplicitIssues)
      ? entry.briefExplicitIssues
      : entry.briefBundleIssues || [];
    for (const n of explicit) {
      if (n > 0 && !isExcluded(n) && !seen.has(n)) {
        seen.add(n);
        out.push(n);
      }
    }
  }
  if (phrase.length === 0) return out;
  for (const n of phrase) {
    if (n > 0 && !isExcluded(n) && hasBacking(n) && !seen.has(n)) {
      seen.add(n);
      out.push(n);
    }
  }
  return out;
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
  const agentScopeCache = new Map();
  const getAgentScope = (name) => {
    let cached = agentScopeCache.get(name);
    if (!cached) {
      const parsedNum = parseWorkerNameNumbers(name);
      const parsedWs = parsedNum ? null : parseWorkerNameWorkstream(name);
      cached = { parsedNum, parsedWs };
      agentScopeCache.set(name, cached);
    }
    return cached;
  };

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
    const agentScope = getAgentScope(agent);
    const isTicketScopedWorker = kind !== 'brief' && Boolean(agentScope.parsedNum);
    const isWorkstreamWorker = kind !== 'brief' && Boolean(agentScope.parsedWs);

    const trimmedTxt = txt.trimStart();
    const leadingBlock =
      (hasAt || hasHash) && (trimmedTxt.startsWith('[#') || trimmedTxt.startsWith('@'))
        ? extractLeadingMsgBlock(trimmedTxt)
        : { tags: [], mentions: [] };
    const isExplicitlyTagged =
      kind !== 'brief' && (issueField > 0 || leadingBlock.tags.length > 0);

    // A joint brief names the tickets to check, not a bundle to work on.
    const firstMention = leadingBlock.mentions[0];
    const waveBriefTarget = kind === 'brief' && parseWaveWorkerName(firstMention) ? firstMention : '';
    let briefTargetWorker = waveBriefTarget;
    let briefTagIssues = [];
    let briefClosesIssues = [];
    let briefExplicitIssues = [];
    let briefPhraseIssues = [];
    let briefBundleIssues = [];
    if (kind === 'brief' && !waveBriefTarget) {
      const lead = BRIEF_LEADING_MENTION_RE.exec(trimmedTxt);
      if (lead?.[1]) briefTargetWorker = lead[1];
      const refs = extractBriefIssueRefParts(txt);
      briefTagIssues = refs.tagIssues;
      briefClosesIssues = refs.closesIssues;
      briefExplicitIssues = refs.explicitIssues;
      briefPhraseIssues = refs.phraseIssues;
      briefBundleIssues = [...new Set([...briefExplicitIssues, ...briefPhraseIssues])];
    }

    const tagIssues = [];
    const prRefs = [];
    const issueSetLocal = new Set();
    if (issueField > 0) issueSetLocal.add(issueField);

    if (kind === 'brief') {
      for (const n of waveBriefTarget ? [] : leadingBlock.tags) {
        tagIssues.push(n);
        issueSetLocal.add(n);
      }
      for (const n of briefBundleIssues) issueSetLocal.add(n);
      if (briefTargetWorker) {
        const targetScope = getAgentScope(briefTargetWorker);
        if (targetScope.parsedNum) issueSetLocal.add(targetScope.parsedNum.numbers[0]);
      }
    } else if (isTicketScopedWorker) {
      for (const n of leadingBlock.tags) {
        tagIssues.push(n);
        issueSetLocal.add(n);
      }
      issueSetLocal.add(agentScope.parsedNum.numbers[0]);
    } else if (isExplicitlyTagged || isWorkstreamWorker) {
      for (const n of leadingBlock.tags) {
        tagIssues.push(n);
        issueSetLocal.add(n);
      }
    } else if (hasHash) {
      if (txt.includes('[#')) {
        for (const n of extractLeadingTagIssues(txt)) {
          tagIssues.push(n);
          issueSetLocal.add(n);
        }
      }
      const nlIdx = txt.indexOf('\n');
      const firstLine = nlIdx === -1 ? txt : txt.slice(0, nlIdx);
      if (
        firstLine.includes('#') &&
        (firstLine.includes('issue') || firstLine.includes('Issue') || firstLine.includes('ISSUE'))
      ) {
        for (const m of firstLine.matchAll(BOARD_ISSUE_WORD_RE)) {
          if (hasDependencyProsePrefix(firstLine, m.index)) continue;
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
    if (kind === 'brief') {
      if (briefTargetWorker) workerSetLocal.add(briefTargetWorker);
    } else if (isTicketScopedWorker) {
      // Ticket-scoped workers never index body @mentions into byWorker.
    } else if (isExplicitlyTagged || isWorkstreamWorker) {
      for (const mn of leadingBlock.mentions) workerSetLocal.add(mn);
    } else if (hasAt) {
      for (const m of txt.matchAll(BOARD_MENTION_RE)) {
        if (m[1] && !hasDependencyProsePrefix(txt, m.index)) workerSetLocal.add(m[1]);
      }
    }

    const prSetLocal = new Set();
    if (hasPrLetter || txt.includes('DRAFT_PR_') || txt.includes('TAKEOVER')) {
      for (const m of txt.matchAll(BOARD_PR_CANDIDATE_STRICT_RE)) {
        const n = Number(m[1]);
        if (n > 0) prSetLocal.add(n);
      }
    }
    if (hasHash && (txt.includes('MERGED') || txt.includes('merged'))) {
      for (const mNum of extractMergedPrNumbers(txt)) {
        if (mNum > 0) prSetLocal.add(mNum);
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
      if (!isTicketScopedWorker && txt.includes('(')) {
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
      isTicketScopedWorker,
      scopedIssues: [...issueSetLocal],
      tagIssues,
      prRefs,
      briefTargetWorker,
      briefTagIssues,
      briefClosesIssues,
      briefExplicitIssues,
      briefPhraseIssues,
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

export function buildOrGetBoardIndex(boardCacheId, archivedBoardMsgs, boardMsgs) {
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
