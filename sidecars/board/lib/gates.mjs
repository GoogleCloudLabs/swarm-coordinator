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
 * Ticket gate inference, sub-phases, bounce state, PR/worker issue extraction, and board signal parsing.
 */

import {
  extractSanitizedClosingIssues,
  parseBoardTimeMs,
  prioritizePrIssues,
} from './runtime.mjs';

export const TAG_ISSUE_RE = /\[#(\d+)\]/g;
const MERGED_LIST_HEAD_RE = /\bMERGED:?\s+(?=[Pp][Rr]s?\s+#?\d+\b)/g;
const MERGED_LIST_ITEM_RE =
  /\s*(?:,\s*(?:(?:and|&)\s+)?|(?:and|&)\s+)?(?:[Pp][Rr]s?\s+#?|#)(\d+)(?:\s*\([^)]*\))?/y;
const ORIGIN_TAG_RE = /\bORIGIN\s*:\s*(SPEC|PLAN|WEAK_TESTS|CODE_BUG|INFRA)\b/gi;
const AC_TOKEN_RE = /\bAC(\d{1,2})\b/g;

export const BOUNCE_SIGNAL_RE = /(?<![-\w])BOUNCE(?:_FIX_NEEDED|\s+PR\b)/i;
export const ORIGIN_BUCKETS = ['SPEC', 'PLAN', 'WEAK_TESTS', 'CODE_BUG', 'INFRA'];

export const HUMAN_WAIT_ACTIONS = new Set([
  'WAITING_HUMAN_REVIEW',
  'AWAITING_WAVE_REVIEW',
  'DRY_RUN_HOLD',
  'DRY_RUN_NO_REVIEWER_PING',
  'READY_FOR_MANUAL_MERGE',
]);

const GENERIC_TICKET_TITLE_RE = /^(?:Issue|PR)\s*#\d+\s*$/i;
const CHAT_TIMESTAMP_TITLE_RE =
  /^(?:PR\s*#\d+\s*:\s*)?\d{1,4}:\d{2}(?::\d{2})?Z?(?:\b|[,\s])/i;

export function isRealTicketTitle(title, _issue = 0) {
  const cleaned = String(title || '').trim();
  if (!cleaned) return false;
  if (GENERIC_TICKET_TITLE_RE.test(cleaned)) return false;
  if (CHAT_TIMESTAMP_TITLE_RE.test(cleaned)) return false;
  return true;
}

const PURE_PAREN_ISSUE_LIST_RE =
  /\(\s*(#\d{1,6}(?:\s*(?:,|and|&|\/|\+)\s*#\d{1,6})*)\s*\)/gi;

export function extractExplicitClosingIssues(text, excludePrNum = 0) {
  return extractSanitizedClosingIssues(text, excludePrNum);
}

function extractPureTitleIssueList(title, excludePrNum = 0) {
  const skip = Number(excludePrNum) || 0;
  const out = [];
  const seen = new Set();
  for (const parenMatch of String(title || '').matchAll(PURE_PAREN_ISSUE_LIST_RE)) {
    for (const numMatch of parenMatch[1].matchAll(/#(\d{1,6})\b/g)) {
      const n = Number(numMatch[1]);
      if (Number.isInteger(n) && n > 0 && n !== skip && !seen.has(n)) {
        seen.add(n);
        out.push(n);
      }
    }
  }
  return out;
}

const AREA_DIR_HINTS = [
  ['docs', ['docs', 'doc', 'documentation']],
  ['infra', ['.github', 'infra', 'terraform', 'deploy', 'ops', 'ci', 'k8s', 'helm']],
  ['mobile', ['ios', 'android', 'mobile']],
  ['frontend', ['frontend', 'web', 'ui', 'dashboard', 'client', 'components', 'pages', 'styles']],
  ['server', ['server', 'backend', 'api', 'services', 'worker', 'workers', 'db', 'migrations']],
  ['tests', ['tests', 'test', 'e2e', '__tests__']],
];
const AREA_EXT_HINTS = {
  md: 'docs',
  mdx: 'docs',
  rst: 'docs',
  tf: 'infra',
  tsx: 'frontend',
  jsx: 'frontend',
  css: 'frontend',
  scss: 'frontend',
  html: 'frontend',
  vue: 'frontend',
  svelte: 'frontend',
  swift: 'mobile',
  kt: 'mobile',
  py: 'server',
  go: 'server',
  rs: 'server',
  java: 'server',
  rb: 'server',
  sql: 'server',
};
const AREA_TITLE_HINTS = [
  ['docs', /\b(?:docs?|documentation|readme|guide|glossary)\b/i],
  ['infra', /\b(?:ci|deploy(?:ment)?|terraform|pipeline|workflow|docker)\b/i],
  ['mobile', /\b(?:ios|android|mobile)\b/i],
  ['frontend', /\b(?:ui|screen|button|page|layout|css|component|dashboard|theme)\b/i],
  ['server', /\b(?:api|endpoint|server|backend|database|migration|queue|worker)\b/i],
];

// Guess a subsystem slug (docs, frontend, server, ...) from file paths, then the title.
// The same rules back `coord_cli.py label-areas`.
export function inferAreaSlug(paths = [], title = '') {
  const votes = new Map();
  for (const raw of Array.isArray(paths) ? paths : []) {
    const norm = String(raw || '').trim().replace(/^(?:\.\/)+/, '').toLowerCase();
    if (!norm) continue;
    const parts = norm.split('/');
    let slug = '';
    for (const seg of parts.slice(0, -1)) {
      const hit = AREA_DIR_HINTS.find(([, names]) => names.includes(seg));
      if (hit) slug = hit[0];
      if (slug && slug !== 'tests') break;
    }
    if (!slug || slug === 'tests') {
      const leaf = parts[parts.length - 1];
      const ext = leaf.includes('.') ? leaf.slice(leaf.lastIndexOf('.') + 1) : '';
      slug = AREA_EXT_HINTS[ext] || slug;
    }
    if (slug) votes.set(slug, (votes.get(slug) || 0) + 1);
  }
  if (votes.size > 0) {
    // Tests ride along with the code they cover, so they only win when alone.
    const entries = [...votes.entries()];
    const nonTest = entries.filter(([k]) => k !== 'tests');
    const pool = nonTest.length ? nonTest : entries;
    pool.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    return pool[0][0];
  }
  for (const [area, re] of AREA_TITLE_HINTS) {
    if (re.test(String(title || ''))) return area;
  }
  return '';
}

export function isExplicitAreaLabel(area) {
  return typeof area === 'string' && area.trim().toLowerCase().startsWith('area:');
}

export function compareLexicographically(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function explicitAreaLabels(rawLabels) {
  const list = Array.isArray(rawLabels) ? rawLabels : rawLabels ? [rawLabels] : [];
  const seenLower = new Set();
  const out = [];
  for (const raw of list) {
    const lbl = typeof raw === 'string' ? raw.trim() : '';
    if (!lbl.toLowerCase().startsWith('area:')) continue;
    const key = lbl.toLowerCase();
    if (seenLower.has(key)) continue;
    seenLower.add(key);
    out.push(lbl);
  }
  return out;
}

export function recordAreaLabels(record) {
  if (!record || typeof record !== 'object') return [];
  const combined = [
    ...(Array.isArray(record.areas) ? record.areas : []),
    ...(Array.isArray(record.labels) ? record.labels : []),
    record.area,
  ];
  return explicitAreaLabels(combined);
}

function normalizeMatchFilePath(filePath) {
  return String(filePath || '').trim().replace(/^(?:\.\/)+/, '').toLowerCase();
}

// True when the label's slug (after `area:`) is a folder segment of `filePath` or when
// single-file `inferAreaSlug` returns that slug.
export function fileMatchesAreaSlug(filePath, slug) {
  const cleanSlug = String(slug || '').trim().toLowerCase();
  const norm = normalizeMatchFilePath(filePath);
  if (!norm || !cleanSlug) return false;
  const parts = norm.split('/').filter(Boolean);
  if (parts.slice(0, -1).includes(cleanSlug)) return true;
  return inferAreaSlug([norm], '') === cleanSlug;
}

export function countAreaLabelFileMatches(label, files) {
  const slug = String(label || '').trim().slice(5).trim().toLowerCase();
  if (!slug) return 0;
  const uniqueFiles = new Set();
  for (const raw of Array.isArray(files) ? files : []) {
    const norm = normalizeMatchFilePath(raw);
    if (norm) uniqueFiles.add(norm);
  }
  let count = 0;
  for (const f of uniqueFiles) {
    if (fileMatchesAreaSlug(f, slug)) count += 1;
  }
  return count;
}

// Choose one area:* label from an issue's own area:* labels. One label stays as-is; 2+
// pick the label matching most changed files (folder segment or single-file inferAreaSlug),
// breaking ties or zero-match cases lexicographically.
export function chooseAreaFromLabels(rawLabels, files = []) {
  const labels = explicitAreaLabels(rawLabels);
  if (labels.length === 0) {
    return { area: '', areas: [], areaSource: '', otherAreaLabels: [] };
  }
  if (labels.length === 1) {
    return { area: labels[0], areas: labels, areaSource: 'issue_label', otherAreaLabels: [] };
  }
  const scored = labels.map((label) => ({
    label,
    matches: countAreaLabelFileMatches(label, files),
  }));
  scored.sort((a, b) => b.matches - a.matches || compareLexicographically(a.label, b.label));
  const winner = scored[0];
  const tiedAtTop = scored.filter((s) => s.matches === winner.matches);
  const areaSource =
    winner.matches > 0 && tiedAtTop.length === 1 ? 'changed_files' : 'tie_lexicographic';
  const otherAreaLabels = labels
    .filter((l) => l !== winner.label)
    .sort(compareLexicographically);
  return { area: winner.label, areas: labels, areaSource, otherAreaLabels };
}

// The role and every leading number of a worker name, as written: `adv-rev-129-1` gives
// adv-rev and [129, 1]. Also handles single-letter arm/batch prefixes before numeric
// issue IDs (e.g. `dev-e-34`, `test-rev-a-12-13`, `adv-rev-b-42-r2`). It says nothing
// about what the numbers mean.
export function parseWorkerNameNumbers(name) {
  const strippedPrefix = String(name || '').trim().replace(/^swarm-/i, '');
  const raw = /^(?:dev|test-rev|adv-(?:re)?rev)-[a-z0-9-]+-[0-9a-f]{8}$/i.test(strippedPrefix)
    ? strippedPrefix.replace(/-[0-9a-f]{8}$/i, '')
    : strippedPrefix;
  const match = /^(dev|test-rev|adv-(?:re)?rev)-([a-z0-9-]+)$/i.exec(raw);
  if (!match) return null;
  const rawKind = match[1].toLowerCase();
  const kind = rawKind.startsWith('adv-') ? 'adv-rev' : rawKind;
  const segments = match[2].split('-');
  const startIdx =
    segments.length >= 2 && /^[a-z]$/i.test(segments[0]) && /^\d{1,6}$/.test(segments[1])
      ? 1
      : 0;
  const numbers = [];
  const seen = new Set();
  for (let i = startIdx; i < segments.length; i += 1) {
    const seg = segments[i];
    if (!/^\d{1,6}$/.test(seg)) break;
    const n = Number(seg);
    if (n > 0 && !seen.has(n)) {
      seen.add(n);
      numbers.push(n);
    }
  }
  if (numbers.length === 0) return null;
  return { kind, numbers };
}

// Evidence that an issue is in the pipeline, given as a function, a Set or a list of
// issue numbers. With none given, no later number has evidence.
export function hasIssueEvidence(evidence, n) {
  if (typeof evidence === 'function') return Boolean(evidence(n));
  if (evidence instanceof Set) return evidence.has(n);
  if (Array.isArray(evidence)) return evidence.includes(n);
  return false;
}

// The first number in a name is always its issue. A later number is an issue only when
// there is evidence for it; without evidence it is a copy number and is left out. The
// size of the number is never used to decide: `dev-3-1` can be a bundle or a copy.
function keepEvidencedNumbers(numbers, evidence) {
  return numbers.filter((n, idx) => idx === 0 || hasIssueEvidence(evidence, n));
}

// The issues a worker name stands for: `dev-300-301` is a bundle of two tickets, and
// `adv-rev-129-1` is the first copy of the reviewer of ticket 129. The spawn tool makes
// names of the second kind by itself, so the name alone cannot tell the two apart.
// `evidence` says which later numbers are issues in the pipeline with this worker (its
// brief names them as bundle members, a transition record exists, a pull request closes
// them, or a dispatch or lock record lists them).
export function parseWorkerNameIssues(name, evidence = null) {
  const parsed = parseWorkerNameNumbers(name);
  if (!parsed) return null;
  return { kind: parsed.kind, issues: keepEvidencedNumbers(parsed.numbers, evidence) };
}

// The issues a branch name stands for, by the same rule as a worker name: the first
// number is its issue, and a later number counts only with evidence.
export function extractLeadingBranchIssues(branch, evidence = null) {
  const raw = String(branch || '').trim();
  if (!raw) return [];
  const fromWorker = parseWorkerNameIssues(raw, evidence);
  if (fromWorker) return fromWorker.issues;
  const withoutRefs = raw.replace(/^refs\/heads\//i, '');
  const slashMatch = /^[a-z][a-z0-9._-]*\/(.+)$/i.exec(withoutRefs);
  const body = slashMatch ? slashMatch[1] : withoutRefs;
  const numbers = [];
  const seen = new Set();
  for (const seg of body.split(/[-/]/)) {
    if (!/^\d{1,6}$/.test(seg)) break;
    const n = Number(seg);
    if (n > 0 && !seen.has(n)) {
      seen.add(n);
      numbers.push(n);
    }
  }
  return keepEvidencedNumbers(numbers, evidence);
}

// Issues closed by a merged pull request. Only explicit closing clauses (`Closes #N`,
// `Fixes #N`, `Resolves #N`) or leading branch issue numbers count; bracketed numbers in
// the pull request title (`[#99]`, `[99]`, `(#99)`, `(Part of #99)`) never mark another
// ticket as merged.
export function extractMergedPrIssues(pr, evidence = null) {
  if (!pr || typeof pr !== 'object') return [];
  const selfNum = Number(pr.number || 0);
  const rawClosing = Array.isArray(pr.closing_issues)
    ? pr.closing_issues
    : Array.isArray(pr.closingIssues)
    ? pr.closingIssues
    : [];
  const explicitClosing =
    rawClosing.length > 0
      ? rawClosing
      : extractExplicitClosingIssues(`${pr.title || ''}\n${pr.body || ''}`, selfNum);
  const out = [];
  const seen = new Set();
  const add = (raw) => {
    const n = Number(raw);
    if (Number.isInteger(n) && n > 0 && n !== selfNum && !seen.has(n)) {
      seen.add(n);
      out.push(n);
    }
  };
  for (const raw of explicitClosing) add(raw);
  // The branch name adds the tickets of a bundle that the closing clause left out.
  const pureTitleSeen = new Set(extractPureTitleIssueList(pr.title || '', selfNum));
  const branch = pr.head_branch || pr.headRefName || '';
  for (const n of extractLeadingBranchIssues(
    branch,
    (x) => seen.has(x) || pureTitleSeen.has(x) || hasIssueEvidence(evidence, x)
  )) {
    add(n);
  }
  return prioritizePrIssues(out, pr);
}

// The issues an open pull request is for. What it says it closes comes first. Then its
// branch name, where a later number counts only when a pure `(#N, #M)` list in the title
// or `evidence` confirms it. Bracketed prose or `[#N]`/`[N]` tags in the title never match.
export function extractIssuesFromPr(pr, evidence = null) {
  if (!pr || typeof pr !== 'object') return [];
  const selfNum = Number(pr.number || 0);
  const rawClosing = Array.isArray(pr.closing_issues)
    ? pr.closing_issues
    : Array.isArray(pr.closingIssues)
    ? pr.closingIssues
    : [];
  const explicitClosing =
    rawClosing.length > 0
      ? rawClosing
      : extractExplicitClosingIssues(`${pr.title || ''}\n${pr.body || ''}`, selfNum);
  if (explicitClosing.length > 0) {
    const out = [];
    const seen = new Set();
    for (const raw of explicitClosing) {
      const n = Number(raw);
      if (Number.isInteger(n) && n > 0 && n !== selfNum && !seen.has(n)) {
        seen.add(n);
        out.push(n);
      }
    }
    if (out.length > 0) return prioritizePrIssues(out, pr);
  }
  const titleOut = extractPureTitleIssueList(pr.title || '', selfNum);
  const titleSeen = new Set(titleOut);
  const branchIssues = extractLeadingBranchIssues(
    pr.head_branch || pr.headRefName || '',
    (n) => titleSeen.has(n) || hasIssueEvidence(evidence, n)
  ).filter((n) => n !== selfNum);
  if (branchIssues.length > 0) return branchIssues;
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
      if (first && /^\s*(?:,|and\b|&)/i.test(itemMatch[0])) break;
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
  if (!txt || (!txt.includes('MERGED') && !txt.includes('merged'))) return false;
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

const LEADING_TAG_BLOCK_RE = /^(?:\s*(?:@[a-zA-Z0-9._-]+|\[\s*#\d{1,6}\s*\]))+/gm;

export function extractLeadingTagIssues(text) {
  const out = [];
  const seen = new Set();
  for (const block of String(text || '').matchAll(LEADING_TAG_BLOCK_RE)) {
    for (const m of block[0].matchAll(TAG_ISSUE_RE)) {
      const n = Number(m[1]);
      if (n > 0 && !seen.has(n)) {
        seen.add(n);
        out.push(n);
      }
    }
  }
  return out;
}

const EXTRACT_PR_TRIGGER_RE = /\b(?:DRAFT_PR_(?:OPEN|READY)|TAKEOVER\s+PR|MERGED)\b/i;

export function extractTicketPrNumber(text, { issue, agent = '', workerNames = new Set() }) {
  const txt = String(text || '');
  if (!txt || !EXTRACT_PR_TRIGGER_RE.test(txt)) return null;
  if (workerNames.has(agent)) {
    let latestWorkerPr = null;
    for (const m of txt.matchAll(/\bDRAFT_PR_(?:OPEN|READY)\s+#?(\d+)/gi)) {
      latestWorkerPr = Number(m[1]);
    }
    if (latestWorkerPr) return latestWorkerPr;
  }
  let latestPr = null;
  const numIssue = Number(issue);
  const namesThisIssueRe = new RegExp(
    `\\b(?:issue|Closes|Fixes|Resolves)\\s+#${numIssue}\\b`,
    'i'
  );
  for (const clause of txt.split(/\n+|(?<=[.;])\s+/)) {
    if (!EXTRACT_PR_TRIGGER_RE.test(clause)) continue;
    const tags = extractLeadingTagIssues(clause);
    if (tags.length > 0 && !tags.includes(numIssue)) continue;
    const namesThisIssue = tags.includes(numIssue) || namesThisIssueRe.test(clause);
    if (!namesThisIssue && !workerNames.has(agent)) continue;

    const candidates = [
      ...[...clause.matchAll(/\bDRAFT_PR_(?:OPEN|READY)\s+#?(\d+)/gi)].map((m) => Number(m[1])),
      ...[...clause.matchAll(/\bTAKEOVER\s+PR\s+#?(\d+)/gi)].map((m) => Number(m[1])),
      ...extractMergedPrNumbers(clause),
    ].filter((n) => n > 0);
    if (candidates.length === 0) continue;

    const explicitlyAnnotated = candidates.filter((prNum) =>
      new RegExp(
        `\\b(?:[Pp][Rr]s?\\s+#?|#)${prNum}\\s*\\((?:Closes|Fixes|Resolves|issue)?\\s*#${numIssue}\\b`,
        'i'
      ).test(clause)
    );
    const pool = explicitlyAnnotated.length > 0 ? explicitlyAnnotated : candidates;
    for (const prNum of pool) {
      const foreignAnnot = new RegExp(
        `\\b(?:[Pp][Rr]s?\\s+#?|#)${prNum}\\s*\\((?:(?:Closes|Fixes|Resolves|Part\\s+of)\\s+)?#(?!${numIssue}\\b)\\d+`,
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
  { issue, linkedPrNum, agent = '', workerNames = new Set(), preTags = null, prePrs = null }
) {
  const txt = String(rawText || '');
  if (!txt) return '';
  if (workerNames.has(agent)) return txt;

  const numIssue = Number(issue);
  const numPr = linkedPrNum ? Number(linkedPrNum) : null;
  const allTags = Array.isArray(preTags) ? preTags : extractLeadingTagIssues(txt);
  const parsedAgent = agent ? parseWorkerNameNumbers(agent) : null;
  if (parsedAgent) {
    const msgLeadMatch = /^(?:\s*(?:@[a-zA-Z0-9._-]+|\[\s*#\d{1,6}\s*\]))+/.exec(txt);
    const msgLeadTags = msgLeadMatch ? extractLeadingTagIssues(msgLeadMatch[0]) : [];
    const ownsIssue =
      parsedAgent.numbers[0] === numIssue ||
      (numPr !== null && parsedAgent.numbers[0] === numPr) ||
      msgLeadTags.includes(numIssue);
    if (!ownsIssue) return '';
  }
  const allPrs = Array.isArray(prePrs)
    ? prePrs
    : [...new Set([...txt.matchAll(/\b[Pp][Rr]\s+#?(\d+)\b/g)].map((m) => Number(m[1])))];
  const hasForeignIssueTag = allTags.some((n) => n !== numIssue);
  const hasForeignPrRef = allPrs.some((p) => !numPr || p !== numPr);
  if (!hasForeignIssueTag && !hasForeignPrRef) return txt;

  const ownIssueClauseRe = new RegExp(`\\b(?:issue|Closes|Fixes|Resolves)\\s+#${numIssue}\\b`, 'i');
  const workerMentions = [...workerNames].map((wn) => `@${wn}`);
  const kept = [];
  for (const para of txt.split(/\n\s*\n/)) {
    let paraMatchesTicket = false;
    for (const clause of para.split(/\n+|(?<=[.;])\s+/)) {
      const c = clause.trim();
      if (!c) continue;
      const clauseTags = extractLeadingTagIssues(c);
      const clausePrs = [...c.matchAll(/\b[Pp][Rr]\s+#?(\d+)\b/g)].map((m) => Number(m[1]));
      const explicitlyNamesOwnPr = numPr !== null && clausePrs.includes(numPr);
      if (clauseTags.length > 0 && !clauseTags.includes(numIssue) && !explicitlyNamesOwnPr) {
        paraMatchesTicket = false;
        continue;
      }
      if (clausePrs.length > 0 && !explicitlyNamesOwnPr) {
        paraMatchesTicket = false;
        continue;
      }
      const namesTicket =
        clauseTags.includes(numIssue) ||
        explicitlyNamesOwnPr ||
        ownIssueClauseRe.test(c) ||
        workerMentions.some((wm) => c.includes(wm));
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

const PROSE_SIGNAL_PREFIX_RE =
  /\b(?:until|before|after|for|eligible|will|would|should|could|hold|holding|awaiting|waiting|defer|deferred|deferring|skip|skipping|without|never|not|if|when|unless|post|posting|stage|staging|plan|planning|once)\b/i;

export function extractBoardSignalHeadline(rawText) {
  const txt = String(rawText || '');
  if (!txt) return '';
  const sanitized = txt.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, ' ');
  for (const line of sanitized.split('\n')) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return '';
}

function classifyBoardSignalAgentRole(agent) {
  const a = String(agent || '').trim().toLowerCase();
  if (!a) return 'unknown';
  if (a === 'coordinator') return 'coordinator';
  if (a === 'pr-mgr' || a.startsWith('pr-mgr-') || a.startsWith('pr_mgr')) return 'pr-mgr';
  if (a.startsWith('dev-')) return 'dev';
  if (a.startsWith('test-rev-')) return 'test-rev';
  if (a.startsWith('adv-rev-') || a.startsWith('adv-rerev-')) return 'adv-rev';
  return 'other';
}

// The pattern that tests whether a signal word opens the message, built once for each
// signal word. Building it on every call took close to half of a board build.
const leadPatternCache = new Map();
function leadPatternOf(tokenRe) {
  let leadRe = leadPatternCache.get(tokenRe.source);
  if (!leadRe) {
    leadRe = new RegExp(`^(?:${tokenRe.source})`, 'i');
    leadPatternCache.set(tokenRe.source, leadRe);
  }
  return leadRe;
}

function isAnnouncedHeadlineToken(headline, lead, tokenRe) {
  if (!headline) return false;
  if (leadPatternOf(tokenRe).test(lead)) return true;
  const match = tokenRe.exec(headline);
  if (!match) return false;
  const prefix = headline.slice(Math.max(0, match.index - 48), match.index);
  return !PROSE_SIGNAL_PREFIX_RE.test(prefix);
}

const EMPTY_SIGNAL_TOKENS = new Set();

export function matchBoardSignalTokens(rawText, agent = '') {
  const headline = extractBoardSignalHeadline(rawText);
  if (!headline) return EMPTY_SIGNAL_TOKENS;
  const tokens = new Set();
  const role = classifyBoardSignalAgentRole(agent);
  const lead = headline
    .replace(/^(?:(?:@[a-z0-9._-]+|\[#\d+\])\s*)+/i, '')
    .replace(/^[-*•:\s—–]+/, '')
    .trim();
  const hasUnderscore = headline.includes('_');

  const isCoord = role === 'coordinator';
  const isCoordOrPrMgr = role === 'coordinator' || role === 'pr-mgr';
  const isDev = role === 'dev';
  const isTestRevOrCoord = role === 'test-rev' || role === 'coordinator';
  const isAdvRev = role === 'adv-rev';

  if (isCoord) {
    if (hasUnderscore && isAnnouncedHeadlineToken(headline, lead, /\bPLAN_APPROVED\b/i)) {
      tokens.add('PLAN_APPROVED');
    }
    if (hasUnderscore && isAnnouncedHeadlineToken(headline, lead, /\bFAST_TRACK_APPROVED\b/i)) {
      tokens.add('FAST_TRACK_APPROVED');
    }
    if (hasUnderscore && isAnnouncedHeadlineToken(headline, lead, /\bLOOP_RESOLVED\b/i)) {
      tokens.add('LOOP_RESOLVED');
    }
    if (isAnnouncedHeadlineToken(headline, lead, /\bTAKEOVER\s+PR\b/i)) {
      tokens.add('TAKEOVER');
    }
  }

  if (isDev) {
    if (hasUnderscore && isAnnouncedHeadlineToken(headline, lead, /\bRED_TESTS_READY\b/i)) {
      tokens.add('RED_TESTS_READY');
    }
    if (hasUnderscore && isAnnouncedHeadlineToken(headline, lead, /\bRED_TESTS_UPDATED\b/i)) {
      tokens.add('RED_TESTS_UPDATED');
    }
    if (hasUnderscore && isAnnouncedHeadlineToken(headline, lead, /\bDRAFT_PR_OPEN\b/i)) {
      tokens.add('DRAFT_PR_OPEN');
    }
    if (hasUnderscore && isAnnouncedHeadlineToken(headline, lead, /\bDRAFT_PR_READY\b/i)) {
      tokens.add('DRAFT_PR_READY');
    }
    if (hasUnderscore && /^LOCAL_PRE_PR_READY\b/i.test(lead)) {
      tokens.add('LOCAL_PRE_PR_READY');
    }
    if (
      (hasUnderscore &&
        isAnnouncedHeadlineToken(headline, lead, /\b(?:BOUNCE_FIXED|PR_FIXES_PUSHED)\b/i)) ||
      isAnnouncedHeadlineToken(headline, lead, /Follow-up fix pushed/i)
    ) {
      tokens.add('BOUNCE_FIXED');
    }
  }

  if (isTestRevOrCoord) {
    if (
      (hasUnderscore && isAnnouncedHeadlineToken(headline, lead, /\bTESTS_APPROVED\b/i)) ||
      (isCoord && isAnnouncedHeadlineToken(headline, lead, /Red tests approved/i))
    ) {
      tokens.add('TESTS_APPROVED');
    }
    if (
      hasUnderscore &&
      isAnnouncedHeadlineToken(headline, lead, /\bTESTS_(?:CHANGES_NEEDED|NEED_WORK)\b/i)
    ) {
      tokens.add('TESTS_CHANGES_NEEDED');
    }
  }

  if (isAdvRev) {
    if (hasUnderscore && isAnnouncedHeadlineToken(headline, lead, /\bADV_REVIEW_CLEAN\b/i)) {
      tokens.add('ADV_REVIEW_CLEAN');
    }
    if (
      hasUnderscore &&
      isAnnouncedHeadlineToken(headline, lead, /\b(?:ADV_CHANGES_NEEDED|ADV_REVIEW_CHANGES_NEEDED)\b/i)
    ) {
      tokens.add('ADV_CHANGES_NEEDED');
    }
  }

  if (isCoordOrPrMgr || isAdvRev) {
    if (hasUnderscore && isAnnouncedHeadlineToken(headline, lead, /\bBOT_PR_ASSESSING\b/i)) {
      tokens.add('BOT_PR_ASSESSING');
    }
    if (hasUnderscore && isAnnouncedHeadlineToken(headline, lead, /\bBOT_PR_APPROVED\b/i)) {
      tokens.add('BOT_PR_APPROVED');
    }
    if (hasUnderscore && isAnnouncedHeadlineToken(headline, lead, /\bBOT_PR_CONCERNS\b/i)) {
      tokens.add('BOT_PR_CONCERNS');
    }
    if (
      isAnnouncedHeadlineToken(headline, lead, BOUNCE_SIGNAL_RE) ||
      isAnnouncedHeadlineToken(headline, lead, /follow-up on Ready PR/i)
    ) {
      tokens.add('BOUNCE');
    }
    if (hasUnderscore && isAnnouncedHeadlineToken(headline, lead, /\bREREVIEW_NEEDED\b/i)) {
      tokens.add('REREVIEW_NEEDED');
    }
  }

  return tokens;
}

export function reconstructTicketSubPhases({
  events = [],
  phaseTransitions = [],
  issueGateReceipts = [],
  gate = 1,
  evalNowMs = Date.now(),
  batonBucket = 'dev',
  settleWindowSeconds = 300,
  prevSubPhaseMs = null,
}) {
  const rawItems = [];
  for (const e of events) {
    const ms = typeof e.timeMs === 'number' ? e.timeMs : parseBoardTimeMs(e.rawTime || e.time || '');
    if (ms > 0) {
      rawItems.push({
        ms,
        seq: Number(e.seq || 0),
        kind: e.kind || 'post',
        agent: String(e.agent || ''),
        text: String(e.rawText || e.text || ''),
        typedEvent: '',
      });
    }
  }
  for (let idx = 0; idx < phaseTransitions.length; idx++) {
    const tr = phaseTransitions[idx];
    const ms = parseBoardTimeMs(tr.ts);
    if (ms > 0) {
      rawItems.push({
        ms,
        seq: 1_000_000 + Number(tr.seq || idx),
        kind: 'transition',
        agent: String(tr.agent || ''),
        text: String(tr.reason || ''),
        typedEvent: String(tr.event || '').toUpperCase(),
      });
    }
  }
  rawItems.sort((a, b) => (a.ms !== b.ms ? a.ms - b.ms : a.seq - b.seq));

  // Pre-collect timestamps where a board message explicitly mentions/wakes @test-rev-* or @adv-rev-*
  const reviewerWakeTimes = rawItems
    .filter((it) => !it.typedEvent && it.text.includes('@') && /@(?:test-rev|adv-rev)-/i.test(it.text))
    .map((it) => it.ms);
  const hasSimultaneousReviewerWake = (ms) =>
    reviewerWakeTimes.some((wMs) => Math.abs(wMs - ms) <= 3000);

  let devRawMs = 0;
  let reviewerMs = 0;
  let ciSettleMs = 0;
  const g5ActiveCapMs = Math.max(
    60_000,
    (Number(settleWindowSeconds) > 0 ? Number(settleWindowSeconds) : 60) * 1000 + 90_000
  );

  let owner = null;
  let cursorMs = 0;
  let sawReviewerWakeInSpan = false;
  let g5ActiveUsedMs = 0;

  const flushSpan = (toMs, closingReason = '') => {
    if (!owner || cursorMs <= 0 || toMs <= cursorMs) {
      cursorMs = Math.max(cursorMs, toMs);
      return;
    }
    const delta = toMs - cursorMs;
    if (owner === 'dev') {
      devRawMs += delta;
    } else if (owner === 'reviewer') {
      reviewerMs += delta;
    } else if (owner === 'await_reviewer') {
      if (closingReason === 'reviewer_verdict' && !sawReviewerWakeInSpan) {
        const assumedRev = Math.min(delta, 12 * 60_000);
        reviewerMs += assumedRev;
      }
    } else if (owner === 'gate5') {
      const room = Math.max(0, g5ActiveCapMs - g5ActiveUsedMs);
      const activeSlice = Math.min(delta, room);
      ciSettleMs += activeSlice;
      g5ActiveUsedMs += activeSlice;
    }
    cursorMs = toMs;
  };

  for (const it of rawItems) {
    const ev = it.typedEvent;
    const txt = it.text;
    const isBrief = !ev && it.kind === 'brief';
    const sigTokens = ev || isBrief ? EMPTY_SIGNAL_TOKENS : matchBoardSignalTokens(txt, it.agent);
    const isRevWake = !ev && txt.includes('@') && /@(?:test-rev|adv-rev)-/i.test(txt);

    if (!owner) {
      if (ev === 'TAKEOVER' || sigTokens.has('TAKEOVER')) {
        owner = 'gate5';
      } else if (
        ev === 'DRAFT_PR_OPEN' ||
        ev === 'BOUNCE_FIXED' ||
        ev === 'RED_TESTS_READY'
      ) {
        owner = hasSimultaneousReviewerWake(it.ms) ? 'reviewer' : 'await_reviewer';
        sawReviewerWakeInSpan = owner === 'reviewer';
      } else if (isRevWake) {
        owner = 'reviewer';
        sawReviewerWakeInSpan = true;
      } else if (ev === 'LOCAL_PRE_PR_READY' || sigTokens.has('LOCAL_PRE_PR_READY')) {
        owner = 'human_wait';
      } else if (ev === 'MERGED') {
        owner = 'merged';
      } else {
        owner = 'dev';
      }
      cursorMs = it.ms;
      continue;
    }

    if (
      ev === 'MERGED' ||
      (!ev &&
        !isBrief &&
        (txt.includes('MERGED') || txt.includes('merged')) &&
        (it.agent === 'coordinator' || it.agent.startsWith('pr-mgr')) &&
        /\bMERGED(?::|\s+PR\b)/i.test(extractBoardSignalHeadline(txt)))
    ) {
      flushSpan(it.ms, 'merged');
      owner = 'merged';
      continue;
    }

    if (ev === 'TAKEOVER' || sigTokens.has('TAKEOVER')) {
      flushSpan(it.ms, 'takeover');
      owner = 'gate5';
      continue;
    }

    if (
      ev === 'PLAN_APPROVED' ||
      ev === 'FAST_TRACK_APPROVED' ||
      sigTokens.has('PLAN_APPROVED') ||
      sigTokens.has('FAST_TRACK_APPROVED')
    ) {
      flushSpan(it.ms, 'plan_approved');
      owner = 'dev';
      continue;
    }

    if (
      ev === 'RED_TESTS_READY' ||
      ev === 'DRAFT_PR_OPEN' ||
      ev === 'BOUNCE_FIXED' ||
      ev === 'REREVIEW_NEEDED' ||
      sigTokens.has('RED_TESTS_READY') ||
      sigTokens.has('DRAFT_PR_OPEN') ||
      sigTokens.has('DRAFT_PR_READY') ||
      sigTokens.has('BOUNCE_FIXED') ||
      sigTokens.has('REREVIEW_NEEDED')
    ) {
      const directWake = isRevWake || hasSimultaneousReviewerWake(it.ms);
      if (
        owner === 'dev' ||
        owner === 'gate5' ||
        owner === 'await_takeover' ||
        owner === 'human_wait'
      ) {
        flushSpan(it.ms, 'handoff_to_reviewer');
        owner = directWake ? 'reviewer' : 'await_reviewer';
        sawReviewerWakeInSpan = directWake;
      } else if (directWake && owner === 'await_reviewer') {
        flushSpan(it.ms, 'reviewer_wake');
        owner = 'reviewer';
        sawReviewerWakeInSpan = true;
      }
      continue;
    }

    if (isRevWake && owner === 'await_reviewer') {
      flushSpan(it.ms, 'reviewer_wake');
      owner = 'reviewer';
      sawReviewerWakeInSpan = true;
      continue;
    }

    if (
      ev === 'TESTS_APPROVED' ||
      ev === 'TESTS_CHANGES_NEEDED' ||
      ev === 'ADV_CHANGES_NEEDED' ||
      sigTokens.has('TESTS_APPROVED') ||
      sigTokens.has('TESTS_CHANGES_NEEDED') ||
      sigTokens.has('ADV_CHANGES_NEEDED')
    ) {
      flushSpan(it.ms, 'reviewer_verdict');
      owner = 'dev';
      sawReviewerWakeInSpan = false;
      continue;
    }

    if (ev === 'LOCAL_PRE_PR_READY' || sigTokens.has('LOCAL_PRE_PR_READY')) {
      flushSpan(it.ms, 'local_pre_pr_ready');
      owner = 'human_wait';
      sawReviewerWakeInSpan = false;
      continue;
    }

    if (
      ev === 'ADV_REVIEW_CLEAN' ||
      ev === 'BOT_PR_APPROVED' ||
      sigTokens.has('ADV_REVIEW_CLEAN') ||
      sigTokens.has('BOT_PR_APPROVED')
    ) {
      flushSpan(it.ms, 'reviewer_verdict');
      owner = 'await_takeover';
      sawReviewerWakeInSpan = false;
      continue;
    }

    if (ev === 'BOT_PR_ASSESSING' || sigTokens.has('BOT_PR_ASSESSING')) {
      flushSpan(it.ms, 'bot_pr_assessing');
      owner = 'reviewer';
      sawReviewerWakeInSpan = true;
      continue;
    }

    if (ev === 'BOT_PR_CONCERNS' || sigTokens.has('BOT_PR_CONCERNS')) {
      flushSpan(it.ms, 'bot_pr_concerns');
      owner = 'human_wait';
      sawReviewerWakeInSpan = false;
      continue;
    }

    if (ev === 'BOUNCE' || sigTokens.has('BOUNCE')) {
      flushSpan(it.ms, 'bounce');
      owner = 'dev';
      sawReviewerWakeInSpan = false;
    }
  }

  // Attribute open trailing span up to evalNowMs based on live batonBucket when gate < 6
  if (gate >= 1 && gate <= 5 && cursorMs > 0 && evalNowMs > cursorMs) {
    const trailingDelta = evalNowMs - cursorMs;
    if (batonBucket === 'dev') {
      devRawMs += trailingDelta;
    } else if (batonBucket === 'reviewer') {
      reviewerMs += trailingDelta;
    } else if (batonBucket === 'ci_settle') {
      if (gate === 5) {
        const room = Math.max(0, g5ActiveCapMs - g5ActiveUsedMs);
        ciSettleMs += Math.min(trailingDelta, room);
      } else {
        ciSettleMs += trailingDelta;
      }
    } else if (batonBucket === 'verify_gate_queue' || batonBucket === 'idle_handoff') {
      // Queued gate slot or idle relay wait — not added to the four working-time parts
    }
    // Note: batonBucket === 'human_wait' is intentionally excluded from active buckets
  }

  const verifyGateMs = Math.round(
    (Array.isArray(issueGateReceipts) ? issueGateReceipts : []).reduce(
      (acc, r) => acc + Math.max(0, Number(r?.durationSeconds || 0)) * 1000,
      0
    )
  );
  const netDevMs = Math.max(0, devRawMs - Math.min(devRawMs, verifyGateMs));

  const out = {
    devMs: Math.round(netDevMs),
    verifyGateMs,
    reviewerMs: Math.round(reviewerMs),
    ciSettleMs: Math.round(ciSettleMs),
  };

  if (prevSubPhaseMs && typeof prevSubPhaseMs === 'object') {
    for (const k of ['devMs', 'verifyGateMs', 'reviewerMs', 'ciSettleMs']) {
      const pv = Number(prevSubPhaseMs[k] || 0);
      if (pv > out[k]) out[k] = Math.round(pv);
    }
  }

  return out;
}

/** Picks the most recently active (or latest-stage) worker when all ticket workers are retired. */
function pickFallbackIssueWorker(workers, events, transitions, gate) {
  if (!workers.length) return null;
  const roleRank = (k) =>
    gate >= 4 ? (k === 'adv-rev' ? 3 : k === 'dev' ? 2 : k === 'test-rev' ? 1 : 0) : gate === 3 ? (k === 'dev' ? 3 : k === 'test-rev' ? 2 : k === 'adv-rev' ? 1 : 0) : k === 'test-rev' ? 3 : k === 'dev' ? 2 : k === 'adv-rev' ? 1 : 0;
  const act = new Map();
  const bump = (ag, ms, seq) => {
    if (!ag) return;
    const c = act.get(ag) || { ms: 0, seq: 0 };
    if (ms > c.ms) c.ms = ms;
    if (seq > c.seq) c.seq = seq;
    act.set(ag, c);
  };
  for (const e of events) bump(e.agent, typeof e.timeMs === 'number' ? e.timeMs : parseBoardTimeMs(e.rawTime || e.time || ''), Number(e.seq || 0));
  for (const tr of transitions) bump(tr.agent, parseBoardTimeMs(tr.ts || ''), Number(tr.seq || 0));
  let best = workers[0], bestSc = null;
  for (const w of workers) {
    const a = act.get(w.name) || { ms: 0, seq: 0 };
    const sc = [Math.max(a.ms, parseBoardTimeMs(w.lastPostTime || ''), Number(w.tr?.mtime || 0)), Math.max(a.seq, Number(w.lastPostSeq || 0)), roleRank(w.kind), Number(w.lastReadSeq || 0), Number(w.steps || 0)];
    if (!bestSc || sc.some((v, i) => v > bestSc[i] && sc.slice(0, i).every((x, j) => x === bestSc[j]))) { best = w; bestSc = sc; }
  }
  return best;
}

export function inferTicketFromSignals({
  issue,
  events = [],
  issueTransitions = [],
  issueWorkers = [],
  workerNames = null,
  pr = null,
  prsUpdatedAt = 0,
  mergedPrs = null,
  linkedPrNum = null,
  ghIssue = null,
  isPrBackedTicket = false,
  workstream = null,
  mergedPrTitle = '',
  cachedIssueTitle = '',
  tombstone = null,
  skipEventPrScan = false,
  webBaseUrl = 'https://github.com/local/repository',
  settleWindowSeconds = 300,
  epicLabel = '',
  paused = false,
  worktree = null,
  prMgrDaemon = null,
  nowMs = 0,
  issueGateReceipts = [],
  gateQueueEntry = null,
  prevLedgerRecord = null,
}) {
  const evalNowMs = typeof nowMs === 'number' && nowMs > 0 ? nowMs : Date.now();
  const effectiveWorkerNames =
    workerNames instanceof Set ? workerNames : new Set(issueWorkers.map((w) => w.name));

  let effectiveLinkedPrNum = pr?.number || linkedPrNum || null;
  let lockedLinkedPrFromTransition = false;
  let bestTransitionPrMs = 0;
  let bestTransitionPrSeq = -1;
  for (const tr of issueTransitions) {
    const ev = String(tr.event || '').toUpperCase();
    if (ev === 'LOCAL_PRE_PR_READY') continue;
    if (ev === 'REOPENED' && !pr) {
      effectiveLinkedPrNum = null;
      lockedLinkedPrFromTransition = false;
      bestTransitionPrMs = parseBoardTimeMs(tr.ts);
      bestTransitionPrSeq = Number(tr.seq || 0);
      continue;
    }
    if (Number(tr.pr) > 0 && !pr) {
      const tMs = parseBoardTimeMs(tr.ts);
      const tSeq = Number(tr.seq || 0);
      if (
        !lockedLinkedPrFromTransition ||
        effectiveLinkedPrNum === null ||
        (tSeq > 0 && tSeq >= bestTransitionPrSeq) ||
        tMs >= bestTransitionPrMs
      ) {
        effectiveLinkedPrNum = Number(tr.pr);
        lockedLinkedPrFromTransition = true;
        if (tMs > 0) bestTransitionPrMs = tMs;
        if (tSeq > 0) bestTransitionPrSeq = tSeq;
      }
    }
  }
  if (!effectiveLinkedPrNum && !lockedLinkedPrFromTransition && !skipEventPrScan) {
    let bestPrMs = bestTransitionPrMs;
    for (const e of events) {
      const rawTxt = e.rawText || e.text || '';
      if (/\bLOCAL_PRE_PR_READY\b/i.test(rawTxt)) continue;
      const extracted = extractTicketPrNumber(rawTxt, {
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
        preTags: e.tagIssues || null,
        prePrs: e.prRefs || null,
      }),
    }));

  let priorTrMergeSeq = -1;
  let priorBoardMergeSeq = -1;
  let priorMergeMs = 0;
  let hadPriorExplicitMerge = false;
  let mergedPrFromTr = null;

  if (!pr && tombstone && tombstone.terminal === true) {
    hadPriorExplicitMerge = true;
    if (Number(tombstone.seq) > 0) {
      priorTrMergeSeq = Math.max(priorTrMergeSeq, Number(tombstone.seq));
    }
    if (tombstone.merged_at) {
      priorMergeMs = Math.max(priorMergeMs, parseBoardTimeMs(tombstone.merged_at));
    }
    if (Number(tombstone.merged_pr) > 0) {
      mergedPrFromTr = Number(tombstone.merged_pr);
      if (!effectiveLinkedPrNum) effectiveLinkedPrNum = mergedPrFromTr;
    }
  }

  if (!pr && effectiveLinkedPrNum && mergedPrs && mergedPrs[effectiveLinkedPrNum]) {
    hadPriorExplicitMerge = true;
    priorMergeMs = Math.max(
      priorMergeMs,
      parseBoardTimeMs(mergedPrs[effectiveLinkedPrNum].mergedAt)
    );
  }

  for (const tr of issueTransitions) {
    if (String(tr.event || '').toUpperCase() === 'MERGED') {
      hadPriorExplicitMerge = true;
      priorTrMergeSeq = Math.max(priorTrMergeSeq, Number(tr.seq || 0));
      priorMergeMs = Math.max(priorMergeMs, parseBoardTimeMs(tr.ts));
      if (Number(tr.pr) > 0) {
        mergedPrFromTr = Number(tr.pr);
        if (!pr) effectiveLinkedPrNum = Number(tr.pr);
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

  // Guarantee 1: Once a ticket has a typed MERGED transition or merged_prs match, seal it
  // permanently as terminal (`gate === 6`). It MUST NEVER return to Gates 1-5 unless there
  // is a newer explicit typed `REOPENED` transition in `transitions.jsonl` or an actual
  // currently-open PR in `prsList` closing that issue (`Boolean(pr)`).
  let reopenedAfterMerge = false;
  if (!isPrBackedTicket && !workstream && !pr && ghIssue?.state !== 'CLOSED' && hadPriorExplicitMerge) {
    reopenedAfterMerge = issueTransitions.some((tr) => {
      if (String(tr.event || '').toUpperCase() !== 'REOPENED') return false;
      const tSeq = Number(tr.seq || 0);
      const tMs = parseBoardTimeMs(tr.ts);
      if (priorTrMergeSeq >= 0 && tSeq > 0) {
        return tSeq > priorTrMergeSeq;
      }
      return priorMergeMs > 0 ? tMs > priorMergeMs : true;
    });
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
    const ev = String(tr.event || '').toUpperCase();
    // Gate 2 test-review causes have their own Gate 2 churn summary; only Gate 4/5 PR
    // change-request causes belong on `bounceOrigins`.
    if (!['ADV_CHANGES_NEEDED', 'BOUNCE', 'REREVIEW_NEEDED'].includes(ev)) continue;
    const orig = String(tr.origin || '').toUpperCase();
    if (ORIGIN_BUCKETS.includes(orig)) originSet.add(orig);
  }
  for (const e of nonBriefEvents) {
    const ev = String(e.event || '').toUpperCase();
    const txt = String(e.scopedText || '');
    if (ev === 'TESTS_CHANGES_NEEDED' || /\bTESTS_CHANGES_NEEDED\b/i.test(txt)) continue;
    for (const m of txt.matchAll(ORIGIN_TAG_RE)) {
      const bucket = String(m[1] || '').toUpperCase();
      if (ORIGIN_BUCKETS.includes(bucket)) originSet.add(bucket);
    }
  }
  const bounceOrigins = [...originSet];

  const trEventsSet = new Set(phaseTransitions.map((t) => String(t.event || '').toUpperCase()));
  const boardSignalUnion = new Set();
  for (const e of nonBriefEvents) {
    for (const tok of matchBoardSignalTokens(e.scopedText, e.agent)) {
      boardSignalUnion.add(tok);
    }
  }
  const fastTrack =
    trEventsSet.has('FAST_TRACK_APPROVED') || boardSignalUnion.has('FAST_TRACK_APPROVED');
  const hasPlanApproved =
    trEventsSet.has('PLAN_APPROVED') || fastTrack || boardSignalUnion.has('PLAN_APPROVED');
  const hasRedReady =
    trEventsSet.has('RED_TESTS_READY') ||
    boardSignalUnion.has('RED_TESTS_READY') ||
    boardSignalUnion.has('RED_TESTS_UPDATED');
  const hasTestsApproved =
    fastTrack || trEventsSet.has('TESTS_APPROVED') || boardSignalUnion.has('TESTS_APPROVED');
  const hasDraftPrSignal =
    Boolean(pr) ||
    trEventsSet.has('DRAFT_PR_OPEN') ||
    boardSignalUnion.has('DRAFT_PR_OPEN') ||
    boardSignalUnion.has('DRAFT_PR_READY');

  let lastTakeoverSeq = -1;
  let lastTakeoverMs = 0;
  let lastPlanApprovedMs = 0;
  let lastFastTrackMs = 0;
  let firstRedReadyMs = 0;
  let lastTestsApprovedMs = 0;
  let firstDraftPrMs = 0;
  let lastDraftPrSeq = -1;
  let firstLocalPrePrMs = 0;
  let lastLocalPrePrSeq = -1;
  let lastTypedLocalPrePrSeq = -1;
  let lastBoardLocalPrePrSeq = -1;
  let preStageParentPr = 0;
  let lastBatonSignalMs = 0;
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

  const phaseEventsAll = reopenedAfterMerge
    ? events.filter((e) => {
        const eSeq = Number(e.seq || 0);
        const eMs = parseBoardTimeMs(e.rawTime || e.time || '');
        if (priorBoardMergeSeq >= 0 && eSeq > priorBoardMergeSeq) {
          return priorMergeMs <= 0 || eMs === 0 || eMs >= priorMergeMs;
        }
        return priorMergeMs > 0 && eMs > priorMergeMs;
      })
    : events;

  let firstSignalMs = 0;
  for (const e of phaseEventsAll) {
    const eMs = typeof e.timeMs === 'number' ? e.timeMs : parseBoardTimeMs(e.rawTime || e.time || '');
    if (eMs > 0 && (firstSignalMs === 0 || eMs < firstSignalMs)) {
      firstSignalMs = eMs;
    }
    if (eMs > lastBatonSignalMs) lastBatonSignalMs = eMs;
  }
  for (const tr of phaseTransitions) {
    const tMs = parseBoardTimeMs(tr.ts);
    if (tMs > 0 && (firstSignalMs === 0 || tMs < firstSignalMs)) {
      firstSignalMs = tMs;
    }
    if (tMs > lastBatonSignalMs) lastBatonSignalMs = tMs;
  }

  const combinedTimeline = [
    ...nonBriefEvents.map((e) => ({
      orderMs: typeof e.timeMs === 'number' ? e.timeMs : parseBoardTimeMs(e.rawTime || e.time || ''),
      seq: e.seq,
      agent: e.agent || '',
      text: e.text || e.scopedText || '',
      scopedText: e.scopedText || '',
      typedEvent: '',
      transitionPr: 0,
    })),
    ...phaseTransitions.map((tr, idx) => ({
      orderMs: parseBoardTimeMs(tr.ts),
      seq: 1_000_000 + Number(tr.seq || idx),
      agent: tr.agent || '',
      text: tr.reason || `${tr.event}${tr.pr ? ` PR #${tr.pr}` : ''}`,
      scopedText: '',
      typedEvent: String(tr.event || '').toUpperCase(),
      transitionPr: Number(tr.pr || 0),
    })),
  ].sort((a, b) =>
    a.orderMs && b.orderMs && a.orderMs !== b.orderMs ? a.orderMs - b.orderMs : a.seq - b.seq
  );

  for (const item of combinedTimeline) {
    const rt = item.scopedText || '';
    const ev = item.typedEvent;
    const iMs = item.orderMs || 0;
    const sigTokens = ev ? EMPTY_SIGNAL_TOKENS : matchBoardSignalTokens(rt, item.agent);
    const hasUnder = rt.includes('_');
    const hasLoopStr =
      hasUnder &&
      (rt.includes('LOOP_CAP') ||
        rt.includes('REVIEW_CONFLICT') ||
        rt.includes('loop_cap') ||
        rt.includes('review_conflict'));

    if (ev === 'PLAN_APPROVED' || sigTokens.has('PLAN_APPROVED')) {
      if (iMs > lastPlanApprovedMs) lastPlanApprovedMs = iMs;
    }
    if (ev === 'FAST_TRACK_APPROVED' || sigTokens.has('FAST_TRACK_APPROVED')) {
      if (iMs > lastFastTrackMs) lastFastTrackMs = iMs;
    }
    if (
      ev === 'RED_TESTS_READY' ||
      sigTokens.has('RED_TESTS_READY') ||
      sigTokens.has('RED_TESTS_UPDATED')
    ) {
      if (iMs > 0 && (firstRedReadyMs === 0 || iMs < firstRedReadyMs)) {
        firstRedReadyMs = iMs;
      }
    }
    if (ev === 'TESTS_APPROVED' || sigTokens.has('TESTS_APPROVED')) {
      if (iMs > lastTestsApprovedMs) lastTestsApprovedMs = iMs;
    }
    if (
      ev === 'DRAFT_PR_OPEN' ||
      sigTokens.has('DRAFT_PR_OPEN') ||
      sigTokens.has('DRAFT_PR_READY')
    ) {
      lastDraftPrSeq = item.seq;
      if (iMs > 0 && (firstDraftPrMs === 0 || iMs < firstDraftPrMs)) {
        firstDraftPrMs = iMs;
      }
    }
    if (ev === 'LOCAL_PRE_PR_READY' || sigTokens.has('LOCAL_PRE_PR_READY')) {
      lastLocalPrePrSeq = item.seq;
      if (ev === 'LOCAL_PRE_PR_READY') {
        lastTypedLocalPrePrSeq = item.seq;
      } else {
        lastBoardLocalPrePrSeq = item.seq;
      }
      if (iMs > 0 && (firstLocalPrePrMs === 0 || iMs < firstLocalPrePrMs)) {
        firstLocalPrePrMs = iMs;
      }
      if (item.transitionPr > 0) {
        preStageParentPr = item.transitionPr;
      } else {
        const parentMatch = `${item.text || ''} ${rt}`.match(/\bPR\s*#(\d+)/i);
        if (parentMatch) preStageParentPr = Number(parentMatch[1]) || preStageParentPr;
      }
    }
    if (ev === 'TESTS_CHANGES_NEEDED' || sigTokens.has('TESTS_CHANGES_NEEDED')) {
      testChangesRounds += 1;
    }
    if (
      ev === 'TAKEOVER' ||
      ev === 'BOT_PR_APPROVED' ||
      sigTokens.has('TAKEOVER') ||
      sigTokens.has('BOT_PR_APPROVED')
    ) {
      lastTakeoverSeq = item.seq;
      if (iMs > lastTakeoverMs) lastTakeoverMs = iMs;
      inActiveBounce = false;
    }
    if (ev === 'BOUNCE' || sigTokens.has('BOUNCE')) {
      lastBounceSeq = item.seq;
      lastBounceMs = Math.max(lastBounceMs, item.orderMs);
      lastBounceReason = item.text || rt;
      if (!inActiveBounce) {
        bounceCycles += 1;
        inActiveBounce = true;
      }
    }
    if (ev === 'REREVIEW_NEEDED' || sigTokens.has('REREVIEW_NEEDED')) {
      lastBounceSeq = item.seq;
      lastBounceMs = Math.max(lastBounceMs, item.orderMs);
      if (!lastBounceReason) lastBounceReason = item.text || rt;
    }
    if (
      ev === 'BOUNCE_FIXED' ||
      ev === 'ADV_REVIEW_CLEAN' ||
      sigTokens.has('BOUNCE_FIXED') ||
      sigTokens.has('ADV_REVIEW_CLEAN')
    ) {
      lastBounceFixedSeq = item.seq;
      inActiveBounce = false;
    }
    const isConditionalInstruction =
      hasLoopStr &&
      /\b(?:if|unless|when|in\s+that\s+case)\b[^\n]{0,80}\bpost\s+(?:LOOP_CAP_REACHED|REVIEW_CONFLICT)\b/i.test(
        rt
      );
    if (
      ev === 'LOOP_CAP_REACHED' ||
      ev === 'REVIEW_CONFLICT' ||
      (hasLoopStr &&
        !isConditionalInstruction &&
        item.agent !== 'coordinator' &&
        /\b(?:LOOP_CAP_REACHED|REVIEW_CONFLICT)\b/i.test(extractBoardSignalHeadline(rt))) ||
      (hasLoopStr &&
        !isConditionalInstruction &&
        item.agent === 'coordinator' &&
        /\bLOOP_CAP_REACHED\b/i.test(extractBoardSignalHeadline(rt)))
    ) {
      lastLoopTripSeq = item.seq;
      lastLoopTripReason = item.text || rt;
    }
    if (
      ev === 'LOOP_RESOLVED' ||
      ev === 'TESTS_APPROVED' ||
      ev === 'ADV_REVIEW_CLEAN' ||
      ev === 'TAKEOVER' ||
      sigTokens.has('LOOP_RESOLVED') ||
      sigTokens.has('TESTS_APPROVED') ||
      sigTokens.has('ADV_REVIEW_CLEAN') ||
      sigTokens.has('TAKEOVER')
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

  const mergedPrObj = effectiveLinkedPrNum
    ? mergedPrs?.[effectiveLinkedPrNum] || mergedPrs?.[String(effectiveLinkedPrNum)] || null
    : null;
  const hasBotTransition = phaseTransitions.some((tr) =>
    ['BOT_PR_ASSESSING', 'BOT_PR_APPROVED', 'BOT_PR_CONCERNS'].includes(
      String(tr.event || '').toUpperCase()
    )
  );
  const isBotPr = Boolean(
    pr?.is_bot_pr ||
      pr?.isBotPr ||
      mergedPrObj?.isBotPr ||
      mergedPrObj?.is_bot_pr ||
      hasBotTransition
  );
  const botAuthor = String(pr?.author || mergedPrObj?.author || '');

  let botAssessmentStatus = isBotPr
    ? ['approved', 'concerns', 'assessing', 'needs_assessment'].includes(
        String(pr?.bot_assessment_status || '')
      )
      ? String(pr.bot_assessment_status)
      : 'needs_assessment'
    : 'not_applicable';
  let latestBotTr = null;
  if (isBotPr) {
    for (const tr of phaseTransitions) {
      const ev = String(tr.event || '').toUpperCase();
      if (!['BOT_PR_ASSESSING', 'BOT_PR_APPROVED', 'BOT_PR_CONCERNS'].includes(ev)) continue;
      if (tr.head_oid && pr?.head_oid) {
        const trSha = String(tr.head_oid).toLowerCase();
        const prSha = String(pr.head_oid).toLowerCase();
        if (!prSha.startsWith(trSha) && !trSha.startsWith(prSha)) continue;
      }
      latestBotTr = tr;
    }
    if (latestBotTr) {
      const bEv = String(latestBotTr.event || '').toUpperCase();
      if (bEv === 'BOT_PR_APPROVED') {
        botAssessmentStatus = 'approved';
      } else if (bEv === 'BOT_PR_CONCERNS') {
        botAssessmentStatus = 'concerns';
      } else if (bEv === 'BOT_PR_ASSESSING' && botAssessmentStatus === 'needs_assessment') {
        botAssessmentStatus = 'assessing';
      }
    }
    if ((pr?.approved_by?.length || 0) > 0 && botAssessmentStatus !== 'concerns') {
      botAssessmentStatus = 'approved';
    }
  }
  const botAssessmentSummary = isBotPr
    ? String(pr?.bot_assessment_summary || latestBotTr?.reason || '')
    : '';
  const botConcerns = isBotPr
    ? Array.isArray(pr?.bot_concerns) && pr.bot_concerns.length > 0
      ? pr.bot_concerns.map((c) => String(c))
      : botAssessmentStatus === 'concerns' && botAssessmentSummary
      ? [botAssessmentSummary]
      : []
    : [];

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
    } else if (isBotPr && botAssessmentStatus === 'concerns') {
      reviewLoop = {
        kind: 'BOT_PR_CONCERNS',
        severity: 'red',
        needsBounceLoop: true,
        headline: `⚠ Bot PR Concerns Raised (${botAuthor || 'bot'})`,
        detail:
          botConcerns[0] ||
          botAssessmentSummary ||
          'Coordinator assessment found concerns requiring operator review before merge.',
        cta: 'approve_merge_bot_pr',
      };
    } else if (isBotPr && botAssessmentStatus === 'assessing') {
      reviewLoop = {
        kind: 'BOT_PR_ASSESSING',
        severity: 'violet',
        needsBounceLoop: true,
        headline: `🤖 Assessing Bot PR (${botAuthor || 'bot'}${headShort ? ` · ${headShort}` : ''})`,
        detail:
          botAssessmentSummary ||
          'Coordinator is analyzing dependency diff, semver impact, lockfile integrity, and CI gates.',
        cta: '',
      };
    } else if (isBotPr && botAssessmentStatus === 'needs_assessment') {
      reviewLoop = {
        kind: 'BOT_PR_NEEDS_ASSESSMENT',
        severity: 'amber',
        needsBounceLoop: true,
        headline: `🤖 Bot PR Awaiting Assessment (${botAuthor || 'bot'})`,
        detail:
          'Queued for Coordinator bot-PR assessment (diff safety, semver bump, and gate check) before approval & merge.',
        cta: 'assess_bot_pr',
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
    (trEventsSet.has('TAKEOVER') || boardSignalUnion.has('TAKEOVER')) && !needsBounceBackToGate4;

  const latestBoardMergeMs = reopenedAfterMerge ? 0 : priorMergeMs;
  const hasExplicitBoardMerge = reopenedAfterMerge ? false : hadPriorExplicitMerge;
  const boardMergeApplies =
    !reopenedAfterMerge &&
    hasExplicitBoardMerge &&
    (!pr || (latestBoardMergeMs > 0 && prsUpdatedAt < latestBoardMergeMs));
  const closedIssueApplies =
    !pr && ghIssue?.state === 'CLOSED' && (issueWorkers.length > 0 || hasDraftPrSignal);
  const hasMergedSignal = boardMergeApplies || closedIssueApplies;

  const wtProgress = classifyWorktreeProgress(worktree?.changedFiles || []);
  const hasActiveDevWorker = devs.some((w) => !w.killed);
  const hasTypedLocalPrePr = lastTypedLocalPrePrSeq > Math.max(lastDraftPrSeq, lastTakeoverSeq);
  const hasBoardLocalPrePr =
    (hasTestsApproved || fastTrack) &&
    lastBoardLocalPrePrSeq > Math.max(lastDraftPrSeq, lastTakeoverSeq);
  const isLocalPrePrReady = !pr && (hasTypedLocalPrePr || hasBoardLocalPrePr);

  let gate = 1;
  if (hasMergedSignal) {
    gate = 6;
  } else if (pr && !pr.is_draft && !needsBounceBackToGate4) {
    gate = 5;
  } else if (hasTakeover && !pr) {
    gate = 5;
  } else if (hasDraftPrSignal || isLocalPrePrReady || advRevs.length > 0 || needsBounceBackToGate4) {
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

  let settleRemaining = pr ? settleWindowSeconds : 0;
  let ciSettled5m = false;
  let settleActive = false;
  if (pr) {
    const hasPendingOrFailing =
      (pr.pending_checks?.length || 0) > 0 || (pr.failing_checks?.length || 0) > 0;
    if (pr.latest_signal_utc) {
      const elapsed = Math.max(
        0,
        Math.floor((evalNowMs - Date.parse(pr.latest_signal_utc)) / 1000)
      );
      settleRemaining = hasPendingOrFailing
        ? settleWindowSeconds
        : Math.max(0, settleWindowSeconds - elapsed);
      ciSettled5m = settleRemaining === 0 && !hasPendingOrFailing;
      settleActive =
        !pr.is_draft && settleWindowSeconds > 0 && !hasPendingOrFailing && settleRemaining > 0;
    } else {
      settleRemaining =
        typeof pr.settle_seconds_remaining === 'number'
          ? pr.settle_seconds_remaining
          : pr.ci_settled_5m && !hasPendingOrFailing
          ? 0
          : settleWindowSeconds;
      ciSettled5m =
        pr.ci_settled_5m !== undefined
          ? Boolean(pr.ci_settled_5m)
          : settleRemaining === 0 && !hasPendingOrFailing;
      settleActive =
        !pr.is_draft &&
        settleWindowSeconds > 0 &&
        !hasPendingOrFailing &&
        !ciSettled5m &&
        typeof pr.settle_seconds_remaining === 'number' &&
        settleRemaining > 0;
    }
  }

  // A repository that declares it has no CI ("ci": "none") has no check to settle after;
  // the local verify-gate receipt on the head commit is the evidence instead.
  if (pr?.ci_not_required) {
    settleRemaining = 0;
    ciSettled5m = true;
    settleActive = false;
  }

  const hasActiveGateQueue = Boolean(
    gateQueueEntry && (gateQueueEntry.state === 'queued' || gateQueueEntry.state === 'running')
  );
  const workingWorker =
    issueWorkers.find((w) => !w.killed && w.state === 'error') ||
    (hasActiveGateQueue
      ? devs.find((w) => !w.killed && w.state === 'working') || devs.find((w) => !w.killed) || null
      : null) ||
    issueWorkers.find((w) => !w.killed && w.state === 'working') ||
    issueWorkers.find((w) => !w.killed && w.state === 'stalled') ||
    issueWorkers.find((w) => !w.killed && w.swarmWaitBgStalled) ||
    (gate === 5 && prMgrDaemon ? { kind: 'pr-mgr', ...prMgrDaemon } : null) ||
    issueWorkers.find((w) => !w.killed) ||
    pickFallbackIssueWorker(issueWorkers, nonBriefEvents, issueTransitions, gate);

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

  const isOrphanedAllReaped =
    gate >= 1 &&
    gate <= 3 &&
    issueWorkers.length > 0 &&
    issueWorkers.every((w) => Boolean(w.killed)) &&
    !worktree &&
    !pr &&
    !gateQueueEntry;

  let subPhase = '';
  if (isOrphanedAllReaped) {
    subPhase = '⚠ Orphaned (all workers reaped)';
  } else if (gate === 1 && acCount > 0) {
    subPhase = `Scoping plan (AC1..AC${acCount})`;
  } else if (gate === 2) {
    subPhase = testRevs.some((w) => !w.killed && w.state === 'working')
      ? 'Auditing red tests'
      : (trEventsSet.has('TESTS_CHANGES_NEEDED') || boardSignalUnion.has('TESTS_CHANGES_NEEDED')) &&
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
    const draftFailingCount = pr?.is_draft ? pr.failing_checks?.length || 0 : 0;
    if (draftFailingCount > 0) {
      subPhase = devWorking
        ? `✗ Draft CI failing (${draftFailingCount}) · Dev fixing`
        : `✗ FAILING_CI on Draft (${draftFailingCount} red)`;
    } else if (pr && !pr.is_draft && reviewLoop?.needsBounceLoop) {
      if (reviewLoop.kind === 'HUMAN_CHANGES_REQUESTED') {
        subPhase = devWorking ? '↩ Fixing human review changes' : '↩ Changes requested · Needs dev fix';
      } else if (reviewLoop.kind === 'BOT_CHANGES_REQUESTED') {
        subPhase = devWorking ? '↩ Fixing PR review findings' : '↩ Bounced from PR review · Needs fix';
      } else if (reviewLoop.kind === 'NEEDS_ADV_REREVIEW') {
        subPhase = advWorking
          ? `↻ Round ${advRound + 1} · Re-reviewing bounce fix`
          : '⚠ Bounce fix pushed · Needs adv re-review';
      } else if (reviewLoop.kind === 'BOT_PR_CONCERNS') {
        subPhase = '⚠ Bot PR concerns · Awaiting operator';
      } else if (reviewLoop.kind === 'BOT_PR_ASSESSING') {
        subPhase = '🤖 Assessing bot PR';
      } else if (reviewLoop.kind === 'BOT_PR_NEEDS_ASSESSMENT') {
        subPhase = '🤖 Bot PR · Needs assessment';
      } else {
        subPhase = `↩ Bounced · Round ${advRound}`;
      }
    } else if (isLocalPrePrReady && !devWorking && !advWorking) {
      subPhase = preStageParentPr
        ? `⏸ Pre-staged on PR #${preStageParentPr} · Awaiting parent merge`
        : '⏸ Pre-staged locally · Awaiting parent merge';
    } else {
      subPhase = advWorking
        ? `Round ${advRound} · Auditing`
        : devWorking
        ? `Round ${advRound} · Dev fixing`
        : `Round ${advRound} · Awaiting Coordinator`;
    }
  } else if (gate === 5) {
    const rawGate5Action = pr?.next_action || '';
    const effectiveGate5Action =
      isBotPr &&
      botAssessmentStatus === 'approved' &&
      (rawGate5Action === 'BOT_PR_NEEDS_ASSESSMENT' || rawGate5Action === 'BOT_PR_ASSESSING')
        ? (pr?.failing_checks?.length || 0) > 0
          ? 'FAILING_CI'
          : (pr?.pending_checks?.length || 0) > 0
          ? 'WAITING_CI'
          : !ciSettled5m
          ? 'WAITING_5M_BOT_SETTLE'
          : (pr?.approved_by?.length || 0) > 0
          ? 'READY_TO_MERGE'
          : 'BOT_PR_READY_FOR_SELF_APPROVE_AND_MERGE'
        : rawGate5Action;
    subPhase =
      effectiveGate5Action ||
      (!pr ? 'PR status unavailable' : ciSettled5m ? 'Settled · Awaiting review/merge' : 'Bot settle window');
  }

  const rawPrCandidateTitle = (pr?.title || mergedPrTitle || '')
    .replace(/\s*\(#\d+\)\s*$/, '')
    .replace(new RegExp(`^PR\\s*#?${issue}\\s*[:—–-]\\s*`, 'i'), '')
    .trim();
  const cleanGhTitle = isRealTicketTitle(ghIssue?.title, issue) ? String(ghIssue.title).trim() : '';
  const cleanPrTitle = isRealTicketTitle(rawPrCandidateTitle, issue) ? rawPrCandidateTitle : '';
  const cleanCachedTitle = isRealTicketTitle(cachedIssueTitle, issue)
    ? String(cachedIssueTitle).trim()
    : isRealTicketTitle(prevLedgerRecord?.title, issue)
    ? String(prevLedgerRecord.title).trim()
    : '';
  const titleText = workstream
    ? cleanPrTitle || workstream.title || cleanCachedTitle || `Workstream ${workstream.slug}`
    : cleanGhTitle
    ? cleanGhTitle
    : isPrBackedTicket
    ? cleanPrTitle
      ? `PR #${issue}: ${cleanPrTitle}`
      : cleanCachedTitle || `PR #${issue}`
    : cleanPrTitle || cleanCachedTitle || `Issue #${issue}`;

  const advTotalRounds = Math.max(
    Number(pr?.adv_review_rounds || 0),
    typedAdvRounds,
    nonBriefEvents.filter((e) => /\bADV_REVIEW_(?:CHANGES_NEEDED|CLEAN)\b/i.test(e.scopedText || ''))
      .length
  );
  const advFailureStreak = Number(pr?.adv_consecutive_failures || 0);
  const advStreakCap = Number(pr?.adv_loop_cap || (pr && !pr.is_draft ? 2 : 3));
  const hasActiveBoardTrip = lastLoopTripSeq > lastLoopResolvedSeq;

  const GATE2_CHANGE_ROUND_CAP = 3;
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
    } else if (!hasTestsApproved && testChangesRounds >= GATE2_CHANGE_ROUND_CAP) {
      loopTripped = true;
      loopBadge = `🛑 Test Loop ${testChangesRounds}/${GATE2_CHANGE_ROUND_CAP}`;
      loopReason = `Red-test audit hit ${testChangesRounds}/${GATE2_CHANGE_ROUND_CAP} change rounds without convergence.`;
    } else if (Boolean(pr?.adv_loop_cap_exceeded)) {
      loopTripped = true;
      loopBadge = `🛑 Adv Loop ${advFailureStreak}/${advStreakCap}`;
      loopReason = `Adversarial review hit ${advFailureStreak}/${advStreakCap} consecutive Changes Needed rounds without LGTM.`;
    } else if (bounceCycles > 2 || (bounceCycles >= 2 && hasUnfixedBoardBounce)) {
      loopTripped = true;
      loopBadge = `🛑 Bounce Cap ${bounceCycles}/2`;
      loopReason = `Ready PR has bounced ${bounceCycles} times (cap: 2 bounces).`;
    } else if (gate === 2 && testChangesRounds >= GATE2_CHANGE_ROUND_CAP - 1 && !hasTestsApproved) {
      loopWarn = true;
      loopBadge = `⚠ Test Loop ${testChangesRounds}/${GATE2_CHANGE_ROUND_CAP}`;
    } else if (gate === 2 && testChangesRounds > 0 && !hasTestsApproved) {
      loopBadge = `Test Loop ${testChangesRounds}/${GATE2_CHANGE_ROUND_CAP}`;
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
    testChangesCap: GATE2_CHANGE_ROUND_CAP,
    advTotalRounds,
    advFailureStreak,
    advStreakCap,
    bounceCycles,
  };

  const resolvedEpic =
    epicLabel || (ghIssue?.labels?.find((l) => l.startsWith('area:') || l.startsWith('epic:')) || '');
  // Area label(s) on the issue; when 2+ exist, choose the one matching most changed files once
  // `ticketChangedFiles` is assembled below.
  const ghAreaLabels = explicitAreaLabels(ghIssue?.labels || []);
  const issueAreaLabels = ghAreaLabels.length > 0 ? ghAreaLabels : recordAreaLabels(prevLedgerRecord);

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

  // Compute live Stage Entry Clock, SLA Tone & Active Baton Classification
  const prevSameGateStartMs =
    prevLedgerRecord && Number(prevLedgerRecord.gate) === gate
      ? Number(prevLedgerRecord.gateEnteredAtMs || 0)
      : 0;
  let stageEnteredAtMs = 0;
  if (gate === 1) {
    stageEnteredAtMs = firstSignalMs || prevSameGateStartMs || evalNowMs;
  } else if (gate === 2) {
    stageEnteredAtMs =
      lastPlanApprovedMs || firstRedReadyMs || prevSameGateStartMs || firstSignalMs || evalNowMs;
  } else if (gate === 3) {
    stageEnteredAtMs =
      (fastTrack ? lastFastTrackMs || lastPlanApprovedMs : lastTestsApprovedMs) ||
      prevSameGateStartMs ||
      firstSignalMs ||
      evalNowMs;
  } else if (gate === 4) {
    if (pr && !pr.is_draft && needsBounceBackToGate4) {
      const latestHumanCrMs = Math.max(
        0,
        ...changesReqList.map((c) => parseBoardTimeMs(c.submitted_at || ''))
      );
      stageEnteredAtMs =
        lastBounceMs || latestHumanCrMs || prevSameGateStartMs || firstDraftPrMs || evalNowMs;
    } else {
      stageEnteredAtMs =
        firstDraftPrMs || firstLocalPrePrMs || prevSameGateStartMs || firstSignalMs || evalNowMs;
    }
  } else if (gate === 5) {
    stageEnteredAtMs = lastTakeoverMs || prevSameGateStartMs || evalNowMs;
  }

  const stageElapsedSec =
    gate >= 1 && gate <= 5 && stageEnteredAtMs > 0
      ? Math.max(0, Math.floor((evalNowMs - stageEnteredAtMs) / 1000))
      : 0;

  const testRevWorking = testRevs.some((w) => !w.killed && w.state === 'working');
  const prPendingChecksCount = pr?.pending_checks?.length || 0;
  const rawPrNextAction = pr?.next_action || '';
  const prNextAction =
    isBotPr &&
    botAssessmentStatus === 'approved' &&
    (rawPrNextAction === 'BOT_PR_NEEDS_ASSESSMENT' || rawPrNextAction === 'BOT_PR_ASSESSING')
      ? (pr?.failing_checks?.length || 0) > 0
        ? 'FAILING_CI'
        : prPendingChecksCount > 0
        ? 'WAITING_CI'
        : !ciSettled5m
        ? 'WAITING_5M_BOT_SETTLE'
        : (pr?.approved_by?.length || 0) > 0
        ? 'READY_TO_MERGE'
        : 'BOT_PR_READY_FOR_SELF_APPROVE_AND_MERGE'
      : rawPrNextAction;
  const isLocalPrePrWaiting =
    gate === 4 &&
    isLocalPrePrReady &&
    !devWorking &&
    !advWorking &&
    !testRevWorking &&
    !gateQueueEntry;
  const isBotPrConcernsWaiting = gate === 4 && isBotPr && botAssessmentStatus === 'concerns';
  const isWaitingHumanNow =
    Boolean(paused) ||
    isLocalPrePrWaiting ||
    isBotPrConcernsWaiting ||
    (gate === 5 &&
      (HUMAN_WAIT_ACTIONS.has(String(subPhase || prNextAction).trim()) ||
        (Boolean(pr) &&
          ciSettled5m &&
          prPendingChecksCount === 0 &&
          (pr.failing_checks?.length || 0) === 0 &&
          botThreads.length === 0 &&
          prNextAction !== 'READY_TO_MERGE' &&
          prNextAction !== 'BOT_PR_READY_FOR_SELF_APPROVE_AND_MERGE')));

  const isStubWait = Boolean(!pr && effectiveLinkedPrNum && (gate === 5 || issueWorkers.every((w) => Boolean(w.killed))));

  let stageTone = 'normal';
  if (gate === 6) {
    stageTone = 'done';
  } else if (isWaitingHumanNow || isStubWait) {
    stageTone = 'normal';
  } else if (gate >= 1 && gate <= 3) {
    stageTone = stageElapsedSec >= 2700 ? 'alert' : stageElapsedSec >= 1200 ? 'warn' : 'normal';
  } else if (gate === 4) {
    stageTone = stageElapsedSec >= 2700 ? 'alert' : stageElapsedSec >= 1800 ? 'warn' : 'normal';
  } else if (gate === 5 && !isWaitingHumanNow) {
    stageTone = stageElapsedSec >= 1800 ? 'alert' : stageElapsedSec >= 900 ? 'warn' : 'normal';
  }

  let batonBucket = 'dev';
  let batonLabel = '🛠 dev working';
  if (gate === 6) {
    batonBucket = 'merged';
    batonLabel = 'Merged ✓';
  } else if (isOrphanedAllReaped) {
    batonBucket = 'idle_handoff';
    batonLabel = '⚠ Orphaned (all workers reaped)';
  } else if (isWaitingHumanNow) {
    batonBucket = 'human_wait';
    batonLabel = paused
      ? '⏸ Paused'
      : isBotPrConcernsWaiting
      ? '⚠ Bot PR concerns · Awaiting operator'
      : isLocalPrePrWaiting
      ? preStageParentPr
        ? `⏸ Awaiting PR #${preStageParentPr} merge`
        : '⏸ Awaiting parent merge'
      : '👤 Awaiting human review';
  } else if (gate === 4 && isBotPr && botAssessmentStatus === 'assessing') {
    batonBucket = 'reviewer';
    batonLabel = '🤖 Assessing bot PR';
  } else if (gate === 4 && isBotPr && botAssessmentStatus === 'needs_assessment') {
    batonBucket = 'idle_handoff';
    batonLabel = '🤖 Needs bot PR assessment';
  } else if (gateQueueEntry && gateQueueEntry.state === 'queued') {
    batonBucket = 'verify_gate_queue';
    batonLabel = '⏳ Queued for gate slot';
    const qPos = Math.max(1, Number(gateQueueEntry.position || 1));
    subPhase = `⏳ Queued for gate slot (#${qPos} in line)`;
  } else if (gateQueueEntry && gateQueueEntry.state === 'running') {
    batonBucket = 'dev';
    batonLabel = '⚙ Running verify-gate';
    const slotNum = Math.max(1, Number(gateQueueEntry.slot ?? 0) + 1);
    const maxSlots = Math.max(slotNum, Number(gateQueueEntry.maxParallelGates || 1));
    const wAlloc = Math.trunc(Number(gateQueueEntry.workersAllocated || 0));
    const workerSuffix = wAlloc > 0 ? ` · ${wAlloc}w` : '';
    subPhase = `⚙ Running local gate (slot ${slotNum}/${maxSlots}${workerSuffix})`;
  } else if (advWorking || testRevWorking) {
    batonBucket = 'reviewer';
    batonLabel = advWorking ? '🔍 adv-rev working' : '🧪 test-rev working';
  } else if (devWorking) {
    batonBucket = 'dev';
    batonLabel = '🛠 dev working';
  } else if (prPendingChecksCount > 0 || (gate === 5 && settleActive)) {
    batonBucket = 'ci_settle';
    batonLabel = gate === 5 && settleActive ? '⏳ 5m bot settle' : '⏳ CI running';
  } else if (
    gate === 5 &&
    isBotPr &&
    (prNextAction === 'BOT_PR_READY_FOR_SELF_APPROVE_AND_MERGE' || prNextAction === 'READY_TO_MERGE')
  ) {
    batonBucket = 'ci_settle';
    batonLabel = '🤖 Ready to approve & merge';
  } else if (gate === 5 && prMgrDaemon && !prMgrDaemon.killed && prMgrDaemon.state === 'working') {
    batonBucket = 'ci_settle';
    batonLabel = '⚙ pr-mgr draining';
  } else if (isStubWait) {
    batonBucket = 'human_wait';
    batonLabel = 'PR status unavailable';
  } else {
    batonBucket = 'idle_handoff';
    batonLabel = '⚠ Idle handoff';
  }

  const prevSameBatonMs =
    prevLedgerRecord && prevLedgerRecord.batonBucket === batonBucket
      ? Number(prevLedgerRecord.batonEnteredAtMs || 0)
      : 0;
  const batonEnteredAtMs =
    gate === 6
      ? 0
      : Math.max(lastBatonSignalMs, prevSameBatonMs, stageEnteredAtMs) || evalNowMs;
  const batonElapsedSec =
    gate < 6 && batonEnteredAtMs > 0
      ? Math.max(0, Math.floor((evalNowMs - batonEnteredAtMs) / 1000))
      : 0;

  const subPhaseMs = reconstructTicketSubPhases({
    events: phaseEventsAll,
    phaseTransitions,
    issueGateReceipts,
    gate,
    evalNowMs,
    batonBucket,
    settleWindowSeconds,
    prevSubPhaseMs: prevLedgerRecord?.subPhaseMs || null,
  });

  const changedFileSet = new Set();
  for (const f of Array.isArray(pr?.changed_files) ? pr.changed_files : []) {
    if (f) changedFileSet.add(String(f));
  }
  for (const f of Array.isArray(worktree?.changedFiles) ? worktree.changedFiles : []) {
    const rel = typeof f === 'object' && f !== null ? f.relPath || f.path || '' : f;
    if (rel) changedFileSet.add(String(rel));
  }
  for (const r of Array.isArray(issueGateReceipts) ? issueGateReceipts : []) {
    for (const f of Array.isArray(r?.changedFiles) ? r.changedFiles : []) {
      if (f) changedFileSet.add(String(f));
    }
  }
  const ticketChangedFiles = [...changedFileSet].sort();
  const areaChoice = chooseAreaFromLabels(issueAreaLabels, ticketChangedFiles);
  const resolvedArea = areaChoice.area;

  const gateDurationsMin = {};
  if (prevLedgerRecord?.activeGateDurationsMs) {
    for (const g of [1, 2, 3, 4, 5]) {
      const ms = Number(
        prevLedgerRecord.activeGateDurationsMs[g] ??
          prevLedgerRecord.activeGateDurationsMs[String(g)] ??
          0
      );
      if (ms > 0) gateDurationsMin[g] = Math.round((ms / 60000) * 10) / 10;
    }
  }
  if (gate >= 1 && gate <= 5 && stageElapsedSec > 0 && !isWaitingHumanNow) {
    const curMin = Math.round((stageElapsedSec / 60) * 10) / 10;
    gateDurationsMin[gate] = Math.max(Number(gateDurationsMin[gate] || 0), curMin);
  }
  const humanWaitMinutes = prevLedgerRecord?.humanWaitMs
    ? Math.round((Number(prevLedgerRecord.humanWaitMs) / 60000) * 10) / 10
    : 0;

  const workstreamFields = workstream
    ? {
        isWorkstreamTicket: true,
        workstreamSlug: workstream.slug,
        displayId: workstream.slug,
        ticketKey: `workstream:${workstream.slug}`,
        trackerIssues: [...(workstream.trackerIssues || [])],
      }
    : {};
  const workstreamUrl = workstream
    ? pr?.url ||
      (effectiveLinkedPrNum ? `${webBaseUrl}/pull/${effectiveLinkedPrNum}` : '') ||
      (workstream.trackerIssues?.length ? `${webBaseUrl}/issues/${workstream.trackerIssues[0]}` : '')
    : '';

  return {
    issue,
    ...workstreamFields,
    title: titleText,
    isPrBackedTicket: Boolean(isPrBackedTicket),
    isBotPr: Boolean(isBotPr),
    botAuthor,
    botAssessmentStatus,
    botAssessmentSummary,
    botConcerns,
    terminal: gate === 6,
    mergedPr: gate === 6 ? effectiveLinkedPrNum || mergedPrFromTr || null : null,
    mergedAt: gate === 6 && effectiveMergedAtMs > 0 ? new Date(effectiveMergedAtMs).toISOString() : '',
    issueUrl: workstream
      ? workstreamUrl
      : ghIssue?.url ||
        (isPrBackedTicket ? pr?.url || `${webBaseUrl}/pull/${issue}` : `${webBaseUrl}/issues/${issue}`),
    epic: resolvedEpic,
    area: resolvedArea,
    areas: areaChoice.areas,
    areaSource: areaChoice.areaSource,
    otherAreaLabels: areaChoice.otherAreaLabels,
    gate,
    mergedAtMs: effectiveMergedAtMs,
    stageEnteredAtMs,
    stageElapsedSec,
    stageTone,
    batonBucket,
    batonLabel,
    batonElapsedSec,
    subPhaseMs,
    gateDurationsMin,
    humanWaitMinutes,
    changedFiles: ticketChangedFiles,
    fastTrack,
    acCount,
    bounceOrigins,
    humanEscape,
    humanEscapeReviewers,
    subPhase,
    localPrePrReady: isLocalPrePrReady,
    preStageParentPr: preStageParentPr || null,
    advRound,
    reviewLoop,
    loopGuard,
    paused: Boolean(paused),
    pr: pr
      ? {
          number: pr.number,
          url: pr.url || `${webBaseUrl}/pull/${pr.number}`,
          isStub: false,
          isDraft: Boolean(pr.is_draft),
          isBotPr: Boolean(isBotPr),
          author: botAuthor,
          botAssessmentStatus,
          botAssessmentSummary,
          botConcerns,
          branch: pr.head_branch,
          headOid: headShort,
          head_oid: String(pr.head_oid || ''),
          containsMain: Boolean(pr.contains_origin_main),
          mergeFastPath: Boolean(pr.merge_fast_path),
          needsTrialMergeGate: Boolean(pr.needs_trial_merge_gate),
          touchesSharedContract: Boolean(pr.touches_shared_contract),
          overlappingOpenPrs: Array.isArray(pr.overlapping_open_prs) ? pr.overlapping_open_prs : [],
          passingCount: pr.passing_checks_count || 0,
          ciNotRequired: Boolean(pr.ci_not_required),
          localGateOnHead: Boolean(pr.verified_local_gate_on_head),
          pendingCount: pr.pending_checks?.length || 0,
          failingCount: pr.failing_checks?.length || 0,
          failingChecks: pr.failing_checks || [],
          settleRemaining,
          settleActive,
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
          humanReviewHold: Boolean(pr.human_review_hold),
          humanReviewHoldReason: pr.human_review_hold_reason || null,
          human_review_hold_reason: pr.human_review_hold_reason || null,
          nextAction: prNextAction,
        }
      : effectiveLinkedPrNum
      ? {
          number: effectiveLinkedPrNum,
          url: `${webBaseUrl}/pull/${effectiveLinkedPrNum}`,
          isStub: true,
          isDraft: gate < 5,
          isBotPr: Boolean(isBotPr),
          author: botAuthor,
          botAssessmentStatus,
          botAssessmentSummary,
          botConcerns,
          branch: '',
          headOid: '',
          containsMain: true,
          mergeFastPath: false,
          needsTrialMergeGate: false,
          touchesSharedContract: false,
          overlappingOpenPrs: [],
          passingCount: 0,
          pendingCount: 0,
          failingCount: 0,
          failingChecks: [],
          settleRemaining: 0,
          settleActive: false,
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
          humanReviewHold: false,
          humanReviewHoldReason: null,
          human_review_hold_reason: null,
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
          retryingError: Boolean(workingWorker.retryingError),
          swarmWaitBgStalled: Boolean(workingWorker.swarmWaitBgStalled),
          quotaError: Boolean(workingWorker.quotaError),
          errorReason: workingWorker.errorReason || '',
        }
      : null,
    swarmWaitStalledWorkers:
      gate < 6
        ? issueWorkers
            .filter((w) => !w.killed && Boolean(w.swarmWaitBgStalled))
            .map((w) => ({
              name: w.name,
              conversationId: w.conversationId || '',
              state: w.state || 'waiting',
              activity: w.activity || 'Idle',
            }))
        : [],
    swarmWaitBgStalled:
      gate < 6 && issueWorkers.some((w) => !w.killed && Boolean(w.swarmWaitBgStalled)),
    workers: issueWorkers.map((w) => ({
      name: w.name,
      kind: w.kind,
      conversationId: w.conversationId || '',
      model: w.model || 'inherit',
      state: w.state || 'waiting',
      killed: Boolean(w.killed),
      steps: w.steps || 0,
      activity: w.activity || 'Idle',
      retryingError: Boolean(w.retryingError),
      swarmWaitBgStalled: Boolean(w.swarmWaitBgStalled),
      quotaError: Boolean(w.quotaError),
      errorReason: w.errorReason || '',
      tail: w.tail || [],
      ...(w.tokenUsage ? { tokenUsage: w.tokenUsage } : {}),
      ...(w.quotaErrors ? { quotaErrors: w.quotaErrors } : {}),
    })),
    worktree,
    events: events.slice(-18),
  };
}
