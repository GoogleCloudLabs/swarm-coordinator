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
 * Swarm Coordinator Frontend — Wave Review tab.
 *
 * Shows one wave preview branch (`preview/wave-<N>`) as a guided walkthrough: a slim sticky
 * focus bar (head, verify-wave, wiring, Focus Reviewed progress and the three actions), an
 * Executive Wave Brief with a line-breakdown bar, then four collapsible steps behind a
 * sticky outline: Try the Solution, Focus Code (one card per high-risk file, each with a
 * Mark Reviewed toggle kept per project and head commit), Virtual File Chapters (By Risk
 * Tier, Virtual File or Risk Hunks, By Ticket) and Tests & Automated Proof. Line and chapter
 * comments, Approve & Merge Wave, Send Fix to Swarm and Defer to Nit Backlog post to
 * /api/wave-review/*. Every string from the server goes through esc(); values kept in data
 * attributes go through waveAttr() so no attribute ever holds raw markup.
 */

const WAVE_TIER_TITLES = { must_read: 'Must Read', skim: 'Skim', collapsed: 'Collapsed' };
const WAVE_POLL_MS = 15000;
const WAVE_DEFAULT_HEAD = 'preview/wave-1';
const WAVE_MARKS_KEY = 'waveReviewMarks';
const WAVE_STEPS = [
  { key: 'try', short: '1 · Try the Solution', title: 'Step 1 · Try the Solution', hint: 'See the change working first.', open: true },
  { key: 'focus', short: '2 · Focus Code', title: 'Step 2 · Focus Code', hint: 'High-risk files only.', open: true },
  { key: 'chapters', short: '3 · File Chapters', title: 'Step 3 · Virtual File Chapters', hint: 'Optional deep dive.', open: false },
  { key: 'tests', short: '4 · Tests & Proof', title: 'Step 4 · Tests & Automated Proof', hint: 'AC checklist and verify-wave.', open: false },
];
// Bar order: the low-risk buckets first, the code that needs the closest read last.
const WAVE_BREAKDOWN = [
  ['tests_fixtures', 'Tests & Fixtures'],
  ['styling_assets', 'Styling / CSS'],
  ['ui_components', 'UI Components'],
  ['core_logic', 'Core Logic & Server'],
];
// Coordinator ledger words a reviewer should never have to decode. Only these exact words
// are rewritten inside free text, so constants, environment variables and paths that happen
// to be in capitals (AGENT_UNIT, docs/MIGRATION_GUIDE.md) stay as written.
const WAVE_PLAIN_WORDS = {
  ADV_CHANGES_NEEDED: 'a reviewer change request',
  ADV_REVIEW_CLEAN: 'a clean review',
  TESTS_CHANGES_NEEDED: 'a test review change request',
  TESTS_APPROVED: 'approved tests',
  RED_TESTS_READY: 'failing tests ready',
  BOUNCE_FIXED: 'a fixed bounce',
  WEAK_TESTS: 'weak tests',
  CODE_BUG: 'code bug',
};
const WAVE_PLAIN_RE = new RegExp(`(^|[^A-Za-z0-9_./-])(${Object.keys(WAVE_PLAIN_WORDS).join('|')})(?![A-Za-z0-9_./-])`, 'g');
// Status, event and origin values shown on their own (one whole value, never prose).
const WAVE_ENUM_WORDS = {
  ...WAVE_PLAIN_WORDS,
  ADV_CHANGES_NEEDED: 'reviewer asked for changes',
  TESTS_CHANGES_NEEDED: 'test reviewer asked for changes',
  AWAITING_WAVE_REVIEW: 'awaiting review',
  APPROVED: 'approved',
  FIXES_REQUESTED: 'fixes requested',
  STALE_HEAD: 'approved an older commit',
  BOUNCE: 'bounced',
  SPEC: 'spec gap',
  PLAN: 'plan gap',
  INFRA: 'infrastructure',
};
const WAVE_STATUS_WORDS = { A: 'New', M: 'Modified', D: 'Deleted', R: 'Renamed', C: 'Copied', T: 'Changed' };

const waveHeadParam = initialParams.get('waveHead') || '';

ui.waveReview = ui.waveReview || {
  data: null,
  error: '',
  loading: false,
  // The branch last asked for. Pinned only by ?waveHead= or the reviewer typing one; else
  // it follows the latest verify-wave receipt (see resolveWaveHead).
  head: waveHeadParam,
  headPinned: Boolean(waveHeadParam),
  // The Head selector's list and the project's mode, from the last answer (kept while a
  // new branch loads or is refused, so the dropdown never disappears).
  heads: [],
  deliveryMode: '',
  reviewSurface: '',
  reviewer: '',
  view: null,
  rootWired: false,
  lastPollMs: 0,
};

try {
  ui.waveReview.reviewer = window.localStorage?.getItem('waveReviewReviewer') || '';
} catch {
  ui.waveReview.reviewer = '';
}

function defaultWaveReviewViewState() {
  return {
    mode: 'risk',
    fixDiffOpen: {},
    expanded: {},
    openFiles: {},
    focusOpen: {},
    steps: {},
    walkChecked: {},
    testDiffsOpen: false,
    reviewed: {},
    reviewedKey: '',
    composer: null,
    sinceOpen: true,
  };
}

// Fill in whatever a saved or hand-built view state lacks, in place.
function waveFillView(vs) {
  for (const [key, value] of Object.entries(defaultWaveReviewViewState())) {
    if (!(key in vs) || (vs[key] === null && key !== 'composer')) vs[key] = value;
  }
  return vs;
}

// A value from a server map by its own key only, so a key such as `__proto__` or
// `constructor` never reads an inherited property.
function waveOwn(map, key) {
  return map && typeof map === 'object' && Object.hasOwn(map, key) ? map[key] : undefined;
}

function waveTierTitle(tier) {
  return waveOwn(WAVE_TIER_TITLES, tier) || '';
}

function wavePlural(n, word) {
  return `${n} ${word}${Number(n) === 1 ? '' : 's'}`;
}

// Plain English for the coordinator ledger words (ADV_CHANGES_NEEDED, WEAK_TESTS, ...) inside
// free text. Nothing else changes; a sentence that starts with a ledger word is capitalized.
function wavePlain(text) {
  return String(text ?? '').replace(WAVE_PLAIN_RE, (_m, lead, tok, offset) => {
    const word = waveOwn(WAVE_PLAIN_WORDS, tok) || tok;
    return `${lead}${offset === 0 && !lead ? word.charAt(0).toUpperCase() + word.slice(1) : word}`;
  });
}

// One status, event or origin value in plain words: `APPROVED` -> `approved`.
function waveEnum(value) {
  const raw = String(value ?? '').trim();
  const word = waveOwn(WAVE_ENUM_WORDS, raw);
  if (word) return word;
  return /^[A-Z][A-Z0-9_]*$/.test(raw) ? raw.toLowerCase().replace(/_/g, ' ') : raw;
}

function waveNum(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return 0;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function wavePct(value) {
  return Math.round(Math.min(100, waveNum(value)) * 10) / 10;
}

// The chapter a comment without a file belongs to: the label in its leading
// `[Must Read] ` / `[#412] ` tag, else its ticket, else the whole wave. null for a file comment.
function waveCommentChapter(c) {
  if (c.file) return null;
  const m = /^\[([^\]\n]{1,80})\] /.exec(String(c.body || ''));
  if (m) return m[1];
  if (c.ticket) return `#${c.ticket}`;
  return 'wave';
}

function waveChapterComments(resp, label) {
  return (resp?.payload?.review_status?.comments || []).filter((c) => waveCommentChapter(c) === label);
}

function waveView() {
  if (!ui.waveReview.view) ui.waveReview.view = defaultWaveReviewViewState();
  return waveFillView(ui.waveReview.view);
}

// A value for a data attribute: URI-encoded (so spaces, quotes and angle brackets cannot
// appear) and then HTML-escaped.
function waveAttr(value) {
  let text = String(value ?? '');
  try {
    text = encodeURI(text);
  } catch {
    text = '';
  }
  return esc(text);
}

function waveAttrRead(value) {
  try {
    return decodeURI(String(value ?? ''));
  } catch {
    return '';
  }
}

function waveShort(sha) {
  return esc(String(sha || '').slice(0, 7));
}

function waveDuration(sec) {
  const n = Number(sec);
  if (!Number.isFinite(n) || n < 0) return '';
  if (n < 120) return `${Math.round(n)}s`;
  return `${Math.floor(n / 60)}m ${Math.round(n % 60)}s`;
}

// ---------------------------------------------------------------------------
// Which branch to review (#185)
// ---------------------------------------------------------------------------

// The pinned branch, else the branch of the project's latest verify-wave receipt, else the
// newest preview/wave-* branch, else (github_pr mode only) the newest open pull request
// branch that is here to read, else preview/wave-1.
function resolveWaveHead() {
  const wr = ui.waveReview;
  if (wr.headPinned && wr.head) return wr.head;
  const branch = ui.lastData?.waveGate?.branch;
  if (typeof branch === 'string') {
    const b = branch.trim();
    if (b && !b.startsWith('-') && !/\s/.test(b)) return b;
  }
  const heads = waveHeadList(wr.heads);
  const wave = heads.find((h) => h.kind === 'wave');
  if (wave) return wave.ref;
  if (wr.deliveryMode === 'github_pr') {
    const pr = heads.find((h) => h.kind === 'pr' && h.resolvable);
    if (pr) return pr.ref;
  }
  return WAVE_DEFAULT_HEAD;
}

// The well-formed entries of an availableHeads list, in the server's order.
function waveHeadList(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.filter((h) => h && typeof h === 'object' && typeof h.ref === 'string' && h.ref.trim() && (h.kind === 'wave' || h.kind === 'pr'));
}

// Keep the Head selector's list and the project's mode from any answer that has them.
function rememberWaveHeads(body) {
  if (!body || typeof body !== 'object') return;
  const wr = ui.waveReview;
  if (Array.isArray(body.availableHeads)) wr.heads = waveHeadList(body.availableHeads);
  if (typeof body.deliveryMode === 'string') wr.deliveryMode = body.deliveryMode;
  if (typeof body.reviewSurface === 'string') wr.reviewSurface = body.reviewSurface;
}

// The list and mode for one render: the answer's own, else the last ones seen.
function waveHeadsInfo(resp) {
  const wr = ui.waveReview;
  return {
    heads: waveHeadList(Array.isArray(resp?.availableHeads) ? resp.availableHeads : wr.heads),
    deliveryMode: typeof resp?.deliveryMode === 'string' ? resp.deliveryMode : wr.deliveryMode,
    reviewSurface: typeof resp?.reviewSurface === 'string' ? resp.reviewSurface : wr.reviewSurface,
  };
}

function waveIsWaveRef(ref) {
  return /^preview\/wave-\d+$/.test(String(ref || '').replace(/^origin\//, ''));
}

// The branch a loaded answer shows: the payload's head ref, else the branch asked for.
function waveTargetRef(resp) {
  const ref = typeof resp?.payload?.head?.ref === 'string' ? resp.payload.head.ref.trim() : '';
  return (ref || waveShownHead()).replace(/^origin\//, '');
}

// A branch that is not a wave preview, on a project whose pull requests are reviewed on
// GitHub (or delivered as GitHub pull requests), is shown as a read-only PR preview: the
// guided walkthrough stays, the wave ledger actions go. Returns { pr } or null.
function wavePrPreview(resp) {
  if (!resp?.ok || !resp.payload) return null;
  const target = waveTargetRef(resp);
  if (waveIsWaveRef(target)) return null;
  const info = waveHeadsInfo(resp);
  if (info.reviewSurface !== 'github' && info.deliveryMode !== 'github_pr') return null;
  return { pr: info.heads.find((h) => h.kind === 'pr' && h.ref === target) || null };
}

function waveShownHead() {
  return ui.waveReview.head || resolveWaveHead();
}

// The reviewer typed a branch: keep it over later receipts and load it now.
function setWaveHead(raw) {
  const next = String(raw ?? '').trim();
  if (!next) return false;
  const wr = ui.waveReview;
  wr.headPinned = true;
  // Enter then blur reports the same branch twice; an errored branch may be retried.
  if (next === wr.head && (wr.data || wr.loading)) return false;
  wr.head = next;
  wr.data = null;
  wr.error = '';
  waveView().composer = null;
  renderWaveReview();
  void pollWaveReview({ force: true });
  return true;
}

// ---------------------------------------------------------------------------
// Mark Reviewed, kept per (workspaceUri, headSha) (#188)
// ---------------------------------------------------------------------------

function waveMarksScope() {
  if (ui.demoMode) return 'demo';
  return ui.workspaceUri || 'local';
}

function waveStorage() {
  try {
    return window.localStorage || null;
  } catch {
    return null;
  }
}

function readWaveMarks() {
  const store = waveStorage();
  if (!store) return {};
  try {
    const raw = JSON.parse(store.getItem(WAVE_MARKS_KEY) || '{}');
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

// The files marked reviewed for this project at this head. A record from another head
// reads as empty, so a new commit starts the review over.
function loadWaveReviewed(scope, headSha) {
  const rec = waveOwn(readWaveMarks(), scope);
  const out = Object.create(null);
  if (!rec || typeof rec !== 'object' || rec.headSha !== headSha || !Array.isArray(rec.files)) return out;
  for (const path of rec.files) if (typeof path === 'string' && path) out[path] = true;
  return out;
}

function writeWaveMarks(scope, headSha, files) {
  const store = waveStorage();
  if (!store) return;
  try {
    store.setItem(WAVE_MARKS_KEY, JSON.stringify({ ...readWaveMarks(), [scope]: { headSha, files } }));
  } catch {
    // Storage can be off or full inside a host frame; the marks still hold for this page.
  }
}

function syncWaveReviewed(resp, vs) {
  const head = resp?.payload?.head?.sha || '';
  const key = JSON.stringify([waveMarksScope(), head]);
  if (vs.reviewedKey === key) return;
  vs.reviewedKey = key;
  vs.reviewed = head ? loadWaveReviewed(waveMarksScope(), head) : Object.create(null);
}

function setWaveFileReviewed(path, on) {
  const resp = ui.waveReview.data;
  const head = resp?.payload?.head?.sha;
  if (!path || !head) return false;
  const vs = waveView();
  syncWaveReviewed(resp, vs);
  const next = Object.create(null);
  for (const key of Object.keys(vs.reviewed)) if (vs.reviewed[key]) next[key] = true;
  if (on) next[path] = true;
  else delete next[path];
  vs.reviewed = next;
  if (on) {
    vs.focusOpen[path] = false;
    if (vs.composer && vs.composer.file === path) vs.composer = null;
  }
  writeWaveMarks(waveMarksScope(), head, Object.keys(next).sort());
  return true;
}

// ---------------------------------------------------------------------------
// Diff parsing and rendering
// ---------------------------------------------------------------------------

function parseWaveDiff(text) {
  const hunks = [];
  let cur = null;
  let oldN = 0;
  let newN = 0;
  const lines = String(text || '').split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  for (const line of lines) {
    const m = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
    if (m) {
      oldN = Number(m[1]);
      newN = Number(m[3]);
      cur = { header: line, newStart: newN, newCount: m[4] === undefined ? 1 : Number(m[4]), lines: [] };
      hunks.push(cur);
      continue;
    }
    if (!cur) {
      cur = { header: '', newStart: 0, newCount: 0, lines: [] };
      hunks.push(cur);
    }
    if (/^(diff --git |index |--- |\+\+\+ |new file|deleted file|similarity|rename |\\ )/.test(line)) {
      cur.lines.push({ type: 'meta', text: line });
    } else if (line.startsWith('+')) {
      cur.lines.push({ type: 'add', text: line, newLine: newN });
      newN += 1;
    } else if (line.startsWith('-')) {
      cur.lines.push({ type: 'del', text: line, oldLine: oldN });
      oldN += 1;
    } else {
      cur.lines.push({ type: 'ctx', text: line, newLine: newN });
      newN += 1;
      oldN += 1;
    }
  }
  return hunks;
}

function waveCommentsFor(resp, file, line) {
  const rows = resp?.payload?.review_status?.comments || [];
  return rows.filter((c) => (c.file || '') === (file || '') && (line === undefined || Number(c.line || 0) === Number(line || 0)));
}

function renderWaveCommentList(rows) {
  if (!rows.length) return '';
  return `<ul class="wave-comment-list">${rows
    .map(
      (c) => `<li class="wave-comment wave-comment-${esc(c.comment_kind || 'note')}">
        <span class="pill mono">${esc(c.comment_kind || 'comment')}</span>
        ${c.deferred_nit ? '<span class="pill">deferred</span>' : ''}
        <span class="wave-comment-body">${esc(c.body || '')}</span>
        <span class="wave-muted mono">@ ${waveShort(c.head_sha)}</span>
      </li>`
    )
    .join('')}</ul>`;
}

// A composer opened in one step (`surface`: focus or chapters) renders only there, so a file
// shown in both Step 2 and Step 3 never gets two text boxes.
function waveSurfaceMatch(c, surface) {
  return !c?.surface || !surface || c.surface === surface;
}

function renderWaveComposer(vs, target) {
  const c = vs.composer;
  if (!c || !waveSurfaceMatch(c, target.surface)) return '';
  const match =
    (target.chapter && c.chapter === target.chapter) ||
    (target.file !== undefined && c.file === target.file && Number(c.line || 0) === Number(target.line || 0) && !c.chapter);
  if (!match) return '';
  const kind = c.kind || 'fix';
  const where = c.file ? `${c.file}${c.line ? `:${c.line}` : ''}` : c.chapter ? `chapter ${c.chapter}` : 'whole wave';
  return `<div class="wave-composer" data-composer>
    <div class="wave-muted">Comment on ${esc(where)}</div>
    <textarea id="wave-composer-text" class="input-text" rows="3" placeholder="What should change?"></textarea>
    <div class="wave-composer-row">
      <select id="wave-composer-kind" class="select-compact">
        ${['fix', 'nit', 'question'].map((k) => `<option value="${k}"${k === kind ? ' selected' : ''}>${k}</option>`).join('')}
      </select>
      <button type="button" class="btn btn-primary" data-composer-submit="1">Add comment</button>
      <button type="button" class="btn btn-secondary" data-composer-defer="1">Defer as nit</button>
      <button type="button" class="btn btn-secondary" data-composer-cancel="1">Cancel</button>
    </div>
  </div>`;
}

function renderWaveDiffLines(resp, vs, file, lines, { comments = true, surface } = {}) {
  const readOnly = Boolean(resp?.viewOnly);
  return lines
    .map((l) => {
      const cls = l.type === 'add' ? 'wave-diff-add' : l.type === 'del' ? 'wave-diff-del' : l.type === 'meta' ? 'wave-diff-meta' : 'wave-diff-ctx';
      const lineNo = l.newLine || '';
      const canComment = comments && file && l.newLine && l.type !== 'meta';
      const btn = canComment
        ? `<button type="button" class="wave-line-comment" data-comment-line="${waveAttr(`${file}:${l.newLine}`)}"${readOnly ? ' disabled' : ''} aria-label="Comment on line ${lineNo}">+</button>`
        : '<span class="wave-line-comment-gap"></span>';
      const inline = canComment
        ? renderWaveCommentList(waveCommentsFor(resp, file, l.newLine)) + renderWaveComposer(vs, { file, line: l.newLine, surface })
        : '';
      return `<div class="wave-diff-line ${cls}">${btn}<span class="wave-line-no mono">${esc(lineNo)}</span><code class="mono">${esc(l.text)}</code></div>${inline}`;
    })
    .join('');
}

function renderWaveDiff(resp, vs, file, text, opts = {}) {
  if (text === null) return '<div class="wave-muted">This diff is too large to show here; read it in git.</div>';
  if (text === undefined || text === '') return '<div class="wave-muted">No text change.</div>';
  const hunks = opts.hunks || parseWaveDiff(text);
  return `<div class="wave-diff">${hunks
    .map(
      (h) =>
        `${h.header ? `<div class="wave-diff-line wave-diff-hunk"><span class="wave-line-comment-gap"></span><span class="wave-line-no"></span><code class="mono">${esc(h.header)}</code></div>` : ''}${renderWaveDiffLines(resp, vs, file, h.lines, opts)}`
    )
    .join('')}</div>`;
}

// ---------------------------------------------------------------------------
// Focus bar, head controls and interdiff banner
// ---------------------------------------------------------------------------

function renderWaveHeadInput(resp) {
  return `${renderWaveHeadSelect(resp)}<label class="wave-field">Head
    <input id="wave-head-input" class="input-text mono" type="text" value="${esc(waveShownHead())}" aria-label="Wave branch" />
  </label>`;
}

function waveHeadOption(h, current) {
  const fallback = h.kind === 'wave' ? h.ref : `PR #${h.pr} · ${h.ref}`;
  const label = typeof h.label === 'string' && h.label.trim() ? h.label : fallback;
  const title = h.kind === 'pr' && typeof h.title === 'string' && h.title.trim() ? ` — ${h.title.trim()}` : '';
  const fetch = h.kind === 'pr' && !h.resolvable ? ' (needs git fetch)' : '';
  const attrs = `${h.ref === current ? ' selected' : ''}${fetch ? ' disabled' : ''}`;
  return `<option value="${esc(h.ref)}"${attrs}>${esc(label)}${esc(title)}${esc(fetch)}</option>`;
}

// The Head dropdown: wave previews, then open pull requests. A branch typed into the box
// that is not in the list shows as a custom choice.
function renderWaveHeadSelect(resp) {
  const { heads } = waveHeadsInfo(resp);
  if (!heads.length) return '';
  const current = resp?.ok && resp.payload ? waveTargetRef(resp) : waveShownHead();
  const waves = heads.filter((h) => h.kind === 'wave');
  const prs = heads.filter((h) => h.kind === 'pr');
  const known = heads.some((h) => h.ref === current);
  const custom = !known && current ? `<option value="" selected>Custom: ${esc(current)}</option>` : '';
  const group = (label, list) =>
    list.length ? `<optgroup label="${esc(label)}">${list.map((h) => waveHeadOption(h, current)).join('')}</optgroup>` : '';
  const needFetch = prs.filter((h) => !h.resolvable).length;
  const hint = needFetch
    ? `<span class="wave-muted wave-head-hint" data-wave-head-hint>${esc(wavePlural(needFetch, 'PR branch'))} not here yet: run git fetch origin to review ${needFetch === 1 ? 'it' : 'them'}.</span>`
    : '';
  return `<label class="wave-field">Review target
    <select id="wave-head-select" class="select-compact wave-head-select mono" aria-label="Review target">${custom}${group('Wave previews', waves)}${group('Open pull requests', prs)}</select>
  </label>${hint}`;
}

// Loading and error states keep the branch box, so the reviewer can switch branches here.
function renderWaveHeadControls(message, isError, resp = null) {
  return `<div class="wave-review">
    <section class="wave-focus-bar wave-head-controls" data-wave-head-controls aria-label="Wave branch">
      ${renderWaveHeadInput(resp)}
      <span class="wave-muted">Pick a review target, or type a branch such as preview/wave-2 and press Enter.</span>
    </section>
    <div class="wave-empty ${isError ? 'wave-error' : 'wave-muted'}">${esc(message)}</div>
  </div>`;
}

function waveVerifyBadge(resp) {
  const vw = resp?.strip?.verifyWave;
  if (!vw) return '<span class="wave-strip-item wave-strip-warn">verify-wave: no receipt for this head</span>';
  const tests = vw.tests ? ` · ${esc(vw.tests.passed)} passed, ${esc(vw.tests.failed)} failed, ${esc(vw.tests.skipped)} skipped` : '';
  const state = vw.passed ? 'passed' : vw.timedOut ? 'timed out' : 'failed';
  const dur = waveDuration(vw.durationSeconds);
  return `<span class="wave-strip-item ${vw.passed && !vw.stale ? 'wave-strip-ok' : 'wave-strip-warn'}">verify-wave ${state}${dur ? ` · ${esc(dur)}` : ''}${tests}${vw.stale ? ' · older head' : ''}</span>`;
}

function waveWiringBadge(resp) {
  const wiring = waveNum(resp?.strip?.protectedWiringEdits);
  return `<span class="wave-strip-item ${wiring === 0 ? 'wave-strip-ok' : 'wave-strip-warn'}">${esc(wiring)} protected wiring edit${wiring === 1 ? '' : 's'}</span>`;
}

function waveAdvBadge(resp) {
  const adv = resp?.strip?.advRevWave;
  if (!adv) return '<span class="wave-strip-item wave-muted">No adv-rev-wave verdict yet</span>';
  const headSha = resp?.payload?.head?.sha || '';
  const older = Boolean(adv.headOid && headSha && adv.headOid !== headSha);
  return `<span class="wave-strip-item ${adv.verdict === 'LGTM' && !older ? 'wave-strip-ok' : 'wave-strip-warn'}">${esc(adv.agent)}: ${esc(adv.verdict)}${older ? ` · older head ${waveShort(adv.headOid)}` : ''}</span>`;
}

function renderWaveFocusBar(resp, vs, focus) {
  const payload = resp.payload;
  const status = payload.review_status || {};
  const dis = resp.viewOnly ? ' disabled' : '';
  const done = focus.filter((f) => waveOwn(vs.reviewed, f.path)).length;
  const complete = focus.length > 0 && done === focus.length;
  const preview = wavePrPreview(resp);
  return `<section class="wave-focus-bar" data-wave-focus-bar aria-label="Wave review focus bar">
    <div class="wave-focus-title">
      <strong>${preview ? 'Branch' : `Wave ${esc(payload.wave ?? '?')}`}</strong>
      ${renderWaveHeadInput(resp)}
      <span class="mono wave-muted">@ ${waveShort(payload.head?.sha)}</span>
      ${preview ? '' : `<span class="pill">${esc(status.state ? waveEnum(status.state) : 'no review yet')}</span>`}
    </div>
    <div class="wave-focus-badges" data-wave-strip aria-label="Wave verification">${waveVerifyBadge(resp)}${waveWiringBadge(resp)}${waveAdvBadge(resp)}</div>
    <span class="wave-focus-progress" data-focus-progress data-complete="${complete}">${done} / ${focus.length} Focus Reviewed</span>
    ${preview ? renderWavePrPreviewActions(preview) : renderWaveActions(dis)}
  </section>`;
}

function renderWaveActions(dis) {
  return `<div class="wave-focus-actions">
      <input id="wave-reviewer-input" class="input-text" type="text" placeholder="Your name" value="${esc(ui.waveReview.reviewer)}"${dis} />
      <input id="wave-fix-summary" class="input-text" type="text" placeholder="Fix summary (optional)"${dis} />
      <button type="button" id="wave-btn-approve" class="btn btn-success"${dis}>Approve &amp; Merge Wave</button>
      <button type="button" id="wave-btn-send-fix" class="btn btn-warn"${dis}>Send Fix to Swarm</button>
      <button type="button" id="wave-btn-defer-nit" class="btn btn-secondary"${dis}>Defer to Nit Backlog</button>
    </div>`;
}

// The read-only PR preview replaces the wave ledger actions with a link to the pull request.
function renderWavePrPreviewActions(preview) {
  const href = safeHref(preview.pr?.url || '');
  const link =
    href !== '#' && preview.pr
      ? `<a id="wave-pr-link" class="btn btn-secondary wave-pr-link" href="${esc(href)}" target="_blank" rel="noopener noreferrer">Open PR #${esc(preview.pr.pr)} on GitHub</a>`
      : '';
  return `<div class="wave-focus-actions" data-wave-pr-preview>
      <span class="pill wave-pr-badge">PR Preview (read-only)</span>
      ${link}
      <span class="wave-muted">Review and merge this branch on GitHub; the wave approval actions do not apply.</span>
    </div>`;
}

function renderWaveSince(resp, vs) {
  const since = resp?.sinceLastReview;
  if (!since) return '';
  const files = Array.isArray(since.files) ? since.files : [];
  const body = since.unavailable
    ? '<div class="wave-muted">The last reviewed commit is no longer in this repository, so the interdiff cannot be shown.</div>'
    : `<ul class="wave-file-list">${files
        .map((f) => `<li><span class="mono">${esc(f.path)}</span> <span class="wave-muted">+${esc(f.added)}/-${esc(f.removed)}</span></li>`)
        .join('')}</ul>${vs.sinceOpen ? renderWaveDiff(resp, vs, '', since.diff || '', { comments: false }) : ''}`;
  return `<section class="wave-since-review" data-since-last-review>
    <div class="wave-since-head">
      <strong>Changes Since Your Last Review</strong>
      <span class="mono">${waveShort(since.fromSha)} → ${waveShort(since.toSha)}</span>
      <button type="button" class="btn btn-secondary" data-since-toggle="1">${vs.sinceOpen ? 'Hide interdiff' : 'Show interdiff'}</button>
    </div>
    ${body}
  </section>`;
}

// ---------------------------------------------------------------------------
// Executive Wave Brief and line breakdown
// ---------------------------------------------------------------------------

// The four buckets from payload.line_breakdown, else counted from per-file categories.
// null when the payload carries neither (an older CLI).
function waveBreakdown(payload) {
  const lb = payload?.line_breakdown;
  if (lb && typeof lb === 'object' && !Array.isArray(lb)) {
    return WAVE_BREAKDOWN.map(([key, label]) => {
      const row = waveOwn(lb, key) || {};
      return { key, label, lines: waveNum(row.changed_lines), pct: wavePct(row.pct) };
    });
  }
  const files = (payload?.files || []).filter((f) => f && WAVE_BREAKDOWN.some(([key]) => key === f.category));
  if (!files.length) return null;
  const lines = Object.fromEntries(WAVE_BREAKDOWN.map(([key]) => [key, 0]));
  for (const f of files) lines[f.category] += waveNum(f.changed_lines);
  const total = Object.values(lines).reduce((a, b) => a + b, 0);
  return WAVE_BREAKDOWN.map(([key, label]) => ({
    key,
    label,
    lines: lines[key],
    pct: total ? Math.round((lines[key] * 1000) / total) / 10 : 0,
  }));
}

function renderWaveBreakdown(payload) {
  const rows = waveBreakdown(payload);
  if (!rows) return '';
  const describe = (r) => `${r.label}: ${wavePlural(r.lines, 'line')} (${r.pct}%)`;
  return `<div class="wave-breakdown" data-line-breakdown>
    <div class="wave-breakdown-bar" role="img" aria-label="${esc(rows.map(describe).join(', '))}">${rows
      .map(
        (r) =>
          `<span class="wave-breakdown-seg wave-breakdown-${r.key}" data-breakdown-segment="${r.key}" style="width: ${r.pct}%" title="${esc(describe(r))}"></span>`
      )
      .join('')}</div>
    <ul class="wave-breakdown-legend">${rows
      .map(
        (r) =>
          `<li><span class="wave-breakdown-swatch wave-breakdown-${r.key}"></span>${esc(r.label)} · ${esc(wavePlural(r.lines, 'line'))} (${esc(r.pct)}%)</li>`
      )
      .join('')}</ul>
  </div>`;
}

function waveCallouts(payload) {
  const brief = payload?.wave_brief;
  const fromBrief = Array.isArray(brief?.human_judgment_callouts) ? brief.human_judgment_callouts : [];
  let items = fromBrief.filter((x) => typeof x === 'string' && x.trim());
  if (!items.length) {
    const chapters = (payload?.by_risk || []).slice().sort((a, b) => (a.tier === 'must_read' ? -1 : b.tier === 'must_read' ? 1 : 0));
    items = chapters.flatMap((ch) => ch?.context_card?.human_check_prompts || []).filter((x) => typeof x === 'string' && x.trim());
  }
  return [...new Set(items)].slice(0, 5);
}

function renderWaveExecBrief(resp, focus) {
  const payload = resp.payload;
  const summary = payload.summary || {};
  const fileCount = waveNum(summary.files) || (payload.files || []).length;
  const tickets = Array.isArray(summary.tickets) ? summary.tickets : [];
  const stats = `${wavePlural(fileCount, 'file')} · +${waveNum(summary.added)}/-${waveNum(summary.removed)} · ${wavePlural(focus.length, 'focus file')}`;
  const written = typeof payload.wave_brief?.executive_summary === 'string' ? payload.wave_brief.executive_summary.trim() : '';
  const fallback =
    `Wave ${payload.wave ?? '?'} changes ${wavePlural(fileCount, 'file')} (+${waveNum(summary.added)}/-${waveNum(summary.removed)})` +
    `${tickets.length ? ` for ${tickets.length === 1 ? 'ticket' : 'tickets'} ${tickets.map((t) => `#${t}`).join(', ')}` : ''}. ` +
    `${focus.length ? `${wavePlural(focus.length, 'high-risk file')} need${focus.length === 1 ? 's' : ''} a careful read in Step 2; the rest can be skimmed.` : 'No file is flagged high risk; a skim of Step 3 is enough.'}`;
  const callouts = waveCallouts(payload);
  return `<section class="wave-exec-brief" data-wave-exec-brief aria-label="Executive Wave Brief">
    <div class="wave-brief-title">Executive Wave Brief</div>
    <p class="wave-exec-summary">${esc(written || fallback)}</p>
    <div class="wave-muted">${esc(stats)}</div>
    ${renderWaveBreakdown(payload)}
    <div class="wave-brief-title">Where your judgment matters</div>
    ${
      callouts.length
        ? `<ul class="wave-callouts">${callouts.map((x) => `<li data-judgment-callout>${esc(wavePlain(x))}</li>`).join('')}</ul>`
        : '<div class="wave-muted">No judgment calls were flagged for this wave.</div>'
    }
  </section>`;
}

// ---------------------------------------------------------------------------
// Chapters
// ---------------------------------------------------------------------------

function renderWaveBrief(resp, vs, card, chapterKey, label, surface) {
  const c = card || {};
  const list = (items, fmt) =>
    items && items.length ? `<ul>${items.map((x) => `<li>${fmt(x)}</li>`).join('')}</ul>` : '<div class="wave-muted">Nothing recorded.</div>';
  const bugs = list(c.bugs_already_caught_by_swarm, (b) => {
    const fixes = (b.fix_commits || [])
      .map((fc) => {
        const open = Boolean(waveOwn(vs.fixDiffOpen, fc.sha));
        const diff = open ? renderWaveDiff(resp, vs, '', waveOwn(resp?.fixDiffs, fc.sha) ?? '', { comments: false }) : '';
        return `<div class="wave-fix-commit">
          <span class="mono">${waveShort(fc.sha)}</span> ${esc(fc.subject || '')}
          <button type="button" class="btn btn-secondary wave-fix-toggle" data-fix-diff-toggle="${waveAttr(fc.sha)}">${open ? 'Hide fix-only diff' : 'Show fix-only diff'}</button>
          ${diff}
        </div>`;
      })
      .join('');
    const round = b.round ? ` round ${esc(b.round)}` : '';
    return `<span class="pill mono">#${esc(b.ticket)}${round}</span> <span class="wave-muted">${esc(waveEnum(b.event))}${b.origin ? ` · ${esc(waveEnum(b.origin))}` : ''}</span> ${esc(b.reason || '')}${fixes}`;
  });
  return `<div class="wave-brief" data-reviewer-brief>
    <div class="wave-brief-col"><div class="wave-brief-title">What changed</div>${list(c.what_changed, (x) => esc(x))}</div>
    <div class="wave-brief-col"><div class="wave-brief-title">Already caught by reviewers</div>${bugs}</div>
    <div class="wave-brief-col"><div class="wave-brief-title">What you should verify</div>${list(c.human_check_prompts, (x) => esc(x))}</div>
    <div class="wave-brief-actions">
      <button type="button" class="btn btn-secondary" data-chapter-comment="${waveAttr(chapterKey)}"${resp?.viewOnly ? ' disabled' : ''}>Comment on this chapter</button>
    </div>
    ${renderWaveCommentList(waveChapterComments(resp, label))}
    ${renderWaveComposer(vs, { chapter: chapterKey, surface })}
  </div>`;
}

function waveChecklistFor(payload, files) {
  const byTicket = payload?.acceptance?.tickets || {};
  const tickets = [...new Set(files.flatMap((f) => f.tickets || []))].sort((a, b) => a - b);
  return tickets.flatMap((t) => (waveOwn(byTicket, String(t)) || []).map((ac) => ({ ...ac, ticket: t })));
}

function renderWaveChecklist(items) {
  if (!items.length) return '<div class="wave-checklist wave-muted" data-ac-checklist>No AC1..ACk checklist found for these files.</div>';
  return `<ul class="wave-checklist" data-ac-checklist>${items
    .map(
      (ac) => `<li class="wave-ac wave-ac-${esc(ac.status)}">
        <span class="pill mono">${esc(ac.id)}</span>${ac.ticket ? ` <span class="wave-muted">#${esc(ac.ticket)}</span>` : ''}
        ${esc(ac.text || '')}
        <span class="wave-muted">${esc(String(ac.status || '').replace(/_/g, ' '))}${(ac.tests || []).length ? ` · ${(ac.tests || []).map((t) => esc(t.name)).join(', ')}` : ''}</span>
      </li>`
    )
    .join('')}</ul>`;
}

function renderWaveFile(resp, vs, file, { compact = false, comments = true, surface = 'chapters' } = {}) {
  const diff = waveOwn(resp?.diffs, file.path);
  const signals = (file.risk_signals || []).map((s) => `<span class="pill mono">${esc(s)}</span>`).join(' ');
  const head = `<span class="mono">${esc(file.path)}</span> <span class="wave-muted">${esc(file.status || '')} +${esc(file.added ?? 0)}/-${esc(file.removed ?? 0)}</span> ${signals}`;
  const reasons = (file.risk_reasons || []).length ? `<div class="wave-muted">${(file.risk_reasons || []).map((r) => esc(r)).join(' ')}</div>` : '';
  const fileComments = renderWaveCommentList(waveCommentsFor(resp, file.path, undefined).filter((c) => !c.line));
  const body = renderWaveDiff(resp, vs, file.path, diff, { comments, surface });
  if (compact) {
    const composerHere = vs.composer && vs.composer.file === file.path && waveSurfaceMatch(vs.composer, surface);
    const open = Boolean(waveOwn(vs.openFiles, file.path)) || composerHere;
    return `<details class="wave-file wave-file-compact" data-wave-file="${waveAttr(file.path)}"${open ? ' open' : ''}><summary>${head}</summary>${reasons}${fileComments}${body}</details>`;
  }
  return `<div class="wave-file"><div class="wave-file-head">${head}</div>${reasons}${fileComments}${body}</div>`;
}

function waveFilesByPath(payload) {
  const map = new Map();
  for (const f of payload?.files || []) map.set(f.path, f);
  return map;
}

// Step 2's files: the Must Read tier (the strict Focus Code filter), in the payload's order.
function waveFocusFiles(payload) {
  const byPath = waveFilesByPath(payload);
  const chapter = (payload?.by_risk || []).find((ch) => ch && ch.tier === 'must_read');
  if (chapter) return (chapter.files || []).map((p) => byPath.get(p) || { path: p });
  return (payload?.files || []).filter((f) => f && f.tier === 'must_read');
}

function waveCategoryLabel(category) {
  const hit = WAVE_BREAKDOWN.find(([key]) => key === category);
  return hit ? hit[1] : '';
}

function waveFileSummary(file) {
  if (typeof file.summary === 'string' && file.summary.trim()) return file.summary.trim();
  if (typeof file.agent_unit?.summary === 'string' && file.agent_unit.summary.trim()) return file.agent_unit.summary.trim();
  const status = waveOwn(WAVE_STATUS_WORDS, file.status) || 'Changed';
  const area = waveCategoryLabel(file.category);
  return `${status} ${area ? `${area.toLowerCase()} ` : ''}file.`;
}

function waveWhyFlagged(file) {
  if (typeof file.why_flagged === 'string' && file.why_flagged.trim()) return file.why_flagged.trim();
  const reasons = (file.risk_reasons || []).filter((r) => typeof r === 'string' && r.trim());
  if (reasons.length) return reasons.join(' ');
  const signals = (file.risk_signals || []).filter((s) => typeof s === 'string' && s);
  if (signals.length) return signals.map((s) => s.replace(/_/g, ' ')).join(', ');
  return 'Marked high risk.';
}

function renderWaveFocusCard(resp, vs, file) {
  const path = file.path;
  const reviewed = Boolean(waveOwn(vs.reviewed, path));
  const composerHere = vs.composer && vs.composer.file === path && waveSurfaceMatch(vs.composer, 'focus');
  const open = Boolean(composerHere) || (!reviewed && Boolean(waveOwn(vs.focusOpen, path)));
  const signals = (file.risk_signals || []).map((s) => `<span class="pill mono">${esc(s)}</span>`).join(' ');
  const fileComments = renderWaveCommentList(waveCommentsFor(resp, path, undefined).filter((c) => !c.line));
  return `<article class="wave-focus-card" data-focus-file="${waveAttr(path)}" data-reviewed="${reviewed}">
    <label class="wave-mark-reviewed"><input type="checkbox" data-mark-reviewed="${waveAttr(path)}"${reviewed ? ' checked' : ''} /> Mark Reviewed</label>
    <details class="wave-file wave-focus-details" data-wave-file="${waveAttr(path)}" data-focus-details="1"${open ? ' open' : ''}>
      <summary class="wave-focus-summary">
        <span class="mono">${esc(path)}</span>
        <span class="wave-muted">+${esc(waveNum(file.added))}/-${esc(waveNum(file.removed))}</span>
        <span class="wave-focus-what">${esc(waveFileSummary(file))}</span>
        <span class="wave-muted wave-focus-why">Why flagged: ${esc(wavePlain(waveWhyFlagged(file)))}</span>
      </summary>
      ${signals ? `<div>${signals}</div>` : ''}
      ${fileComments}
      ${renderWaveDiff(resp, vs, path, waveOwn(resp?.diffs, path), { surface: 'focus' })}
    </details>
  </article>`;
}

function renderWaveRiskChapters(resp, vs, tiers) {
  const payload = resp.payload;
  const byPath = waveFilesByPath(payload);
  const out = (payload.by_risk || [])
    .filter((ch) => (ch.files || []).length > 0 && tiers.includes(waveTierTitle(ch.tier) ? ch.tier : 'skim'))
    .map((ch) => {
      const tier = waveTierTitle(ch.tier) ? ch.tier : 'skim';
      const key = `tier:${tier}`;
      const files = (ch.files || []).map((p) => byPath.get(p) || { path: p });
      const defaultOpen = tier !== 'collapsed';
      const expanded = vs.expanded[key] === undefined ? defaultOpen : Boolean(vs.expanded[key]);
      const compact = tier === 'skim';
      const body =
        tier === 'collapsed'
          ? `${renderWaveChecklist(waveChecklistFor(payload, files))}
             <button type="button" class="btn btn-secondary" data-chapter-toggle="${waveAttr(key)}">${expanded ? 'Hide' : 'Show'} ${files.length} file${files.length === 1 ? '' : 's'}</button>
             ${expanded ? files.map((f) => renderWaveFile(resp, vs, f, { compact: true })).join('') : ''}`
          : expanded
          ? files.map((f) => renderWaveFile(resp, vs, f, { compact })).join('')
          : '';
      return `<section class="wave-chapter wave-tier-${tier}" data-tier="${tier}" data-expanded="${expanded}"${compact ? ' data-compact="true"' : ''}>
        <div class="wave-chapter-head">
          <strong>${esc(ch.title || waveTierTitle(tier))}</strong>
          <span class="wave-muted">${files.length} file${files.length === 1 ? '' : 's'}</span>
          ${tier !== 'collapsed' ? `<button type="button" class="btn btn-secondary" data-chapter-toggle="${waveAttr(key)}">${expanded ? 'Collapse' : 'Expand'}</button>` : ''}
        </div>
        ${renderWaveBrief(resp, vs, ch.context_card, tier, waveTierTitle(tier), 'chapters')}
        ${body}
      </section>`;
    })
    .join('');
  return out || '<div class="wave-muted">Every changed file is in Step 2.</div>';
}

function renderWaveVirtualFiles(resp, vs) {
  const payload = resp.payload;
  const items = payload.virtual_files || [];
  if (!items.length) return '<div class="wave-muted">No virtual files for this wave.</div>';
  if (payload.workflow_profile === 'agent_optimized') {
    return items
      .map((vf) => {
        const bounds = (vf.boundaries || [])
          .map(
            (b) => `<li><span class="mono">${esc(b.path)}</span> <span class="wave-muted">lines ${esc(b.start_line)}-${esc(b.end_line)} · ${esc(waveTierTitle(b.tier) || b.tier || '')}${b.agent_unit?.summary ? ` · ${esc(b.agent_unit.summary)}` : ''}</span>
              <button type="button" class="btn btn-secondary" data-chapter-comment="${waveAttr(`file:${b.path}`)}"${resp.viewOnly ? ' disabled' : ''}>Comment</button>
              ${renderWaveComposer(vs, { chapter: `file:${b.path}`, surface: 'chapters' })}</li>`
          )
          .join('');
        const lines = String(vf.content || '').split('\n');
        if (lines.length && lines[lines.length - 1] === '') lines.pop();
        const body = lines
          .map((text, i) => {
            const cls = text.startsWith('=== AGENT_UNIT') ? 'wave-diff-hunk' : text.startsWith('+') ? 'wave-diff-add' : text.startsWith('-') ? 'wave-diff-del' : 'wave-diff-ctx';
            return `<div class="wave-diff-line ${cls}"><span class="wave-line-comment-gap"></span><span class="wave-line-no mono">${i + 1}</span><code class="mono">${esc(text)}</code></div>`;
          })
          .join('');
        return `<section class="wave-chapter wave-virtual" data-virtual-file="${waveAttr(vf.id)}">
          <div class="wave-chapter-head"><strong class="mono">${esc(vf.directory)}/</strong><span class="wave-muted">${esc(waveTierTitle(vf.tier) || vf.tier)} · ${esc(vf.total_lines)} lines</span></div>
          <ul class="wave-file-list">${bounds}</ul>
          <div class="wave-diff">${body}</div>
        </section>`;
      })
      .join('');
  }
  return items
    .map((vf) => {
      const hunks = parseWaveDiff(waveOwn(resp.diffs, vf.path) || '');
      const sections = (vf.sections || [])
        .map((sec) => {
          const start = Number(sec.start_line || 0);
          const end = Number(sec.end_line || start);
          const mine = hunks.filter((h) => h.newStart <= end && h.newStart + Math.max(h.newCount, 1) - 1 >= start);
          return `<div class="wave-hunk" data-risk-hunk>
            <div class="wave-hunk-head"><span class="mono">${esc(sec.symbol)}</span> <span class="wave-muted">${esc(sec.kind)} · lines ${esc(start)}-${esc(end)} · ${esc(sec.changed_lines)} changed · risk ${esc(sec.risk_score)}</span></div>
            ${mine.length ? renderWaveDiff(resp, vs, vf.path, 'x', { hunks: mine, surface: 'chapters' }) : ''}
          </div>`;
        })
        .join('');
      return `<section class="wave-chapter wave-hunks" data-risk-hunk-file="${waveAttr(vf.path)}">
        <div class="wave-chapter-head"><strong class="mono">${esc(vf.path)}</strong><span class="wave-muted">${esc(waveTierTitle(vf.tier) || vf.tier)} · ${esc(vf.changed_lines)} changed lines</span></div>
        ${sections}
      </section>`;
    })
    .join('');
}

function renderWaveTicketChapters(resp, vs) {
  const payload = resp.payload;
  const byPath = waveFilesByPath(payload);
  const chapters = payload.by_ticket || [];
  if (!chapters.length) return '<div class="wave-muted">No tickets are linked to this wave.</div>';
  return chapters
    .map((ch) => {
      const files = (ch.files || []).map((p) => byPath.get(p) || { path: p });
      const key = String(ch.key || (ch.ticket ? `#${ch.ticket}` : 'unlinked'));
      const checklist = (ch.acceptance_checklist || []).map((ac) => ({ ...ac, ticket: ch.ticket }));
      return `<section class="wave-chapter wave-ticket" data-ticket-chapter="${waveAttr(key)}">
        <div class="wave-chapter-head"><strong>${ch.ticket ? `Ticket #${esc(ch.ticket)}` : 'Not linked to a ticket'}</strong><span class="wave-muted">${files.length} file${files.length === 1 ? '' : 's'}</span></div>
        ${renderWaveBrief(resp, vs, ch.context_card, key, key, 'chapters')}
        ${renderWaveChecklist(checklist)}
        ${files.map((f) => renderWaveFile(resp, vs, f, { compact: true })).join('')}
      </section>`;
    })
    .join('');
}

// ---------------------------------------------------------------------------
// The four steps
// ---------------------------------------------------------------------------

function waveStepOpen(vs, step) {
  if (vs.composer?.surface === step.key) return true;
  if (Object.hasOwn(vs.steps || {}, step.key)) return Boolean(vs.steps[step.key]);
  return step.open;
}

function waveWalkthrough(payload) {
  const items = payload?.wave_brief?.preview_walkthrough;
  const written = Array.isArray(items) ? items.filter((x) => typeof x === 'string' && x.trim()) : [];
  if (written.length) return written;
  return (payload?.files || [])
    .filter((f) => f && (f.category === 'ui_components' || f.category === 'styling_assets'))
    .slice(0, 5)
    .map((f) => `Open the preview and check the screens that use ${f.path}.`);
}

function renderWaveStepTry(resp, vs) {
  const href = safeHref(resp.strip?.previewUrl || '');
  const preview =
    href !== '#'
      ? `<div class="wave-preview"><a class="btn btn-primary wave-preview-link" href="${esc(href)}" target="_blank" rel="noopener noreferrer">Open live preview</a> <span class="mono wave-muted">${esc(href)}</span></div>`
      : '<div class="wave-muted">No live preview configured. Set wave_preview_url in coordinator.json to link one here.</div>';
  const items = waveWalkthrough(resp.payload);
  const list = items.length
    ? `<ul class="wave-walkthrough">${items
        .map(
          (x, i) =>
            `<li data-walkthrough-item><label><input type="checkbox" data-walkthrough-check="${i}"${waveOwn(vs.walkChecked, String(i)) ? ' checked' : ''} /> ${esc(x)}</label></li>`
        )
        .join('')}</ul>`
    : '<div class="wave-muted">No walkthrough was recorded for this wave. Try the main flow the tickets describe.</div>';
  return `${preview}<div class="wave-brief-title">Walkthrough</div>${list}`;
}

function renderWaveStepFocus(resp, vs, focus) {
  const chapter = (resp.payload.by_risk || []).find((ch) => ch && ch.tier === 'must_read') || {};
  const cards = focus.map((f) => renderWaveFocusCard(resp, vs, f)).join('');
  return `<section class="wave-chapter wave-tier-must_read" data-tier="must_read" data-expanded="true">
    <div class="wave-chapter-head">
      <strong>${esc(chapter.title || 'Must Read')}</strong>
      <span class="wave-muted">${wavePlural(focus.length, 'file')} · open a card to read its diff, then tick Mark Reviewed</span>
    </div>
    ${focus.length ? renderWaveBrief(resp, vs, chapter.context_card, 'must_read', 'Must Read', 'focus') : ''}
    ${cards || '<div class="wave-muted">No high-risk files in this wave. Skim Step 3 if you want a closer look.</div>'}
  </section>`;
}

function renderWaveStepChapters(resp, vs) {
  const profile = resp.payload.workflow_profile === 'agent_optimized' ? 'agent_optimized' : 'traditional';
  const modes = [
    ['risk', 'By Risk Tier'],
    ['virtual', profile === 'agent_optimized' ? 'Virtual File' : 'Risk Hunks'],
    ['ticket', 'By Ticket'],
  ];
  const chapters =
    vs.mode === 'virtual'
      ? renderWaveVirtualFiles(resp, vs)
      : vs.mode === 'ticket'
      ? renderWaveTicketChapters(resp, vs)
      : renderWaveRiskChapters(resp, vs, ['skim', 'collapsed']);
  return `<div class="wave-modes" role="tablist" aria-label="Wave Review view">
      ${modes
        .map(
          ([key, label]) =>
            `<button type="button" class="wave-mode-btn${vs.mode === key ? ' active' : ''}" data-wave-mode="${key}" role="tab" aria-selected="${vs.mode === key}">${label}</button>`
        )
        .join('')}
    </div>
    <div class="wave-chapters">${chapters}</div>`;
}

function waveIsTestFile(f) {
  return Boolean(f) && (f.category === 'tests_fixtures' || (f.risk_signals || []).includes('test_file'));
}

function renderWaveStepTests(resp, vs) {
  const payload = resp.payload;
  const files = payload.files || [];
  const testFiles = files.filter(waveIsTestFile);
  const toggle = testFiles.length
    ? `<button type="button" class="btn btn-secondary" data-test-diffs-toggle="1">${vs.testDiffsOpen ? 'Hide test diffs' : 'Expand test diffs'}</button>`
    : '<div class="wave-muted">No test files changed in this wave.</div>';
  const diffs = vs.testDiffsOpen ? testFiles.map((f) => renderWaveFile(resp, vs, f, { comments: false })).join('') : '';
  return `<div class="wave-focus-badges">${waveVerifyBadge(resp)}${waveAdvBadge(resp)}</div>
    <div class="wave-brief-title">Behavioral checklist</div>
    ${renderWaveChecklist(waveChecklistFor(payload, files))}
    ${toggle}
    ${diffs}`;
}

function renderWaveSteps(resp, vs, focus) {
  const bodies = {
    try: () => renderWaveStepTry(resp, vs),
    focus: () => renderWaveStepFocus(resp, vs, focus),
    chapters: () => renderWaveStepChapters(resp, vs),
    tests: () => renderWaveStepTests(resp, vs),
  };
  const outline = WAVE_STEPS.map(
    (s) =>
      `<button type="button" class="wave-outline-link" data-step-nav="${s.key}" data-open="${waveStepOpen(vs, s)}">${esc(s.short)}</button>`
  ).join('');
  const steps = WAVE_STEPS.map(
    (s) => `<details class="wave-step" id="wave-step-${s.key}" data-step="${s.key}"${waveStepOpen(vs, s) ? ' open' : ''}>
      <summary>${esc(s.title)}<span class="wave-muted wave-step-hint">${esc(s.hint)}</span></summary>
      <div class="wave-step-body">${bodies[s.key]()}</div>
    </details>`
  ).join('');
  return `<div class="wave-steps-layout">
    <nav class="wave-outline" aria-label="Review steps">${outline}</nav>
    <div class="wave-steps">${steps}</div>
  </div>`;
}

function buildWaveReviewHtml(resp, viewState) {
  const vs = waveFillView(viewState || defaultWaveReviewViewState());
  if (!resp) return renderWaveHeadControls('Loading the wave review…', false);
  if (!resp.ok || !resp.payload) return renderWaveHeadControls(resp.error || 'The wave review could not be loaded.', true, resp);
  // A PR preview renders as view-only, so no comment control can write to the wave ledger.
  if (wavePrPreview(resp) && !resp.viewOnly) resp = { ...resp, viewOnly: true, prPreview: true };
  const focus = waveFocusFiles(resp.payload);
  const viewOnly = resp.viewOnly && !resp.prPreview
    ? `<div class="wave-viewonly-note">View-only: ${esc(resp.viewOnlyReason || 'this board cannot record a review for this project.')}</div>`
    : '';
  const demo = resp.demo ? '<div class="wave-viewonly-note">Demo Mode: a sample wave; actions are simulated.</div>' : '';
  const waveComments = renderWaveCommentList(waveChapterComments(resp, 'wave'));
  const waveComposer = vs.composer && vs.composer.scope === 'wave' ? renderWaveComposer(vs, { chapter: 'wave' }) : '';
  return `<div class="wave-review">
    ${renderWaveFocusBar(resp, vs, focus)}
    ${viewOnly}${demo}
    ${waveComments || waveComposer ? `<div class="wave-wave-comments">${waveComments}${waveComposer}</div>` : ''}
    ${renderWaveSince(resp, vs)}
    ${renderWaveExecBrief(resp, focus)}
    ${renderWaveSteps(resp, vs, focus)}
  </div>`;
}

// ---------------------------------------------------------------------------
// Data and actions
// ---------------------------------------------------------------------------

function waveScopeFields() {
  const out = {};
  if (ui.demoMode) out.demo = true;
  else if (ui.selectedSwarmId) out.swarmId = ui.selectedSwarmId;
  if (window.sidecar?.conversationId) out.conversationId = window.sidecar.conversationId;
  if (ui.workspaceUri) out.workspaceUri = ui.workspaceUri;
  if (ui.workspaceUris && ui.workspaceUris.length > 1) out.workspaceUris = ui.workspaceUris;
  return out;
}

function renderWaveReview() {
  const root = document.getElementById('wave-review-root');
  if (!root) return;
  const wr = ui.waveReview;
  const resp = wr.data || (wr.error ? { ok: false, error: wr.error } : null);
  const vs = waveView();
  if (resp?.ok && resp.payload) syncWaveReviewed(resp, vs);
  root.innerHTML = buildWaveReviewHtml(resp, vs);
  wireWaveReviewRoot(root);
}

async function pollWaveReview({ force = false } = {}) {
  const wr = ui.waveReview;
  if (wr.loading && !force) return;
  wr.loading = true;
  wr.lastPollMs = Date.now();
  // Only the latest poll may write: an older answer (same branch or not) is dropped.
  const seq = (wr.pollSeq = (wr.pollSeq || 0) + 1);
  const head = resolveWaveHead();
  wr.head = head;
  try {
    const qs = new URLSearchParams();
    const scope = waveScopeFields();
    if (scope.demo) qs.set('demo', '1');
    if (scope.swarmId) qs.set('swarmId', scope.swarmId);
    if (scope.conversationId) qs.set('conversationId', scope.conversationId);
    if (scope.workspaceUri) qs.set('workspaceUri', scope.workspaceUri);
    if (scope.workspaceUris) qs.set('workspaceUris', JSON.stringify(scope.workspaceUris));
    qs.set('head', head);
    const res = await apiFetch(`/api/wave-review?${qs.toString()}`);
    const body = await res.json();
    if (wr.pollSeq !== seq) return;
    rememberWaveHeads(body);
    if (body && body.ok && body.payload) {
      wr.data = body;
      wr.error = '';
    } else {
      wr.error = body?.error || `HTTP ${res.status}`;
      if (!res.ok) wr.data = null;
    }
  } catch (err) {
    if (wr.pollSeq !== seq) return;
    wr.error = err?.message || String(err);
  } finally {
    if (wr.pollSeq === seq) wr.loading = false;
  }
  // The answer's list can change the default target (the first poll of a pull request
  // repository asks for preview/wave-1): follow it at once rather than on the next tick.
  if (wr.pollSeq === seq && !wr.headPinned && resolveWaveHead() !== head) {
    wr.data = null;
    wr.error = '';
    await pollWaveReview({ force: true });
    return;
  }
  if (ui.activeView === 'wave-review' && !waveView().composer && !waveReviewIsTyping()) renderWaveReview();
}

// True while focus is in one of the tab's text fields, so a refresh does not wipe them.
function waveReviewIsTyping() {
  const el = document.activeElement;
  const root = document.getElementById('wave-review-root');
  if (!el || !root || typeof root.contains !== 'function' || !root.contains(el)) return false;
  if (el.tagName === 'INPUT') return el.type !== 'checkbox';
  return el.tagName === 'TEXTAREA' || el.tagName === 'SELECT';
}

async function postWaveReviewAction(route, fields) {
  const data = ui.waveReview.data;
  const payload = data?.payload;
  if (!payload?.head?.sha || !payload.wave) {
    showToast('Load a wave first: no wave preview head is shown.', true);
    return false;
  }
  if (wavePrPreview(data)) {
    showToast('This is a read-only PR preview: review and merge it on GitHub.', true);
    return false;
  }
  const body = { ...waveScopeFields(), wave: payload.wave, head: payload.head.sha, ...fields };
  try {
    const res = await apiFetch(`/api/wave-review/${route}`, { method: 'POST', body: JSON.stringify(body) });
    const out = await res.json();
    if (!res.ok || !out?.ok) {
      showToast(out?.error || `HTTP ${res.status}`, true);
      return false;
    }
    showToast(out.message || 'Done.');
    await pollWaveReview({ force: true });
    return true;
  } catch (err) {
    showToast(err?.message || String(err), true);
    return false;
  }
}

function submitWaveComment(draft = {}) {
  const fields = { body: String(draft.body || ''), kind: draft.kind || 'fix' };
  if (draft.file) fields.file = draft.file;
  if (draft.line) fields.line = Number(draft.line);
  if (draft.ticket) fields.ticket = Number(draft.ticket);
  if (draft.deferNit) fields.deferNit = true;
  return postWaveReviewAction('comment', fields);
}

function deferWaveNit(draft = {}) {
  return submitWaveComment({ ...draft, kind: 'nit', deferNit: true });
}

function approveWave(reviewer) {
  const name = String(reviewer ?? ui.waveReview.reviewer ?? '').trim();
  if (!name) {
    showToast('Type your name before approving the wave.', true);
    return Promise.resolve(false);
  }
  ui.waveReview.reviewer = name;
  try {
    window.localStorage?.setItem('waveReviewReviewer', name);
  } catch {
    // Storage can be off inside a host frame.
  }
  return postWaveReviewAction('approve', { reviewer: name });
}

function sendWaveFixes(summary = '') {
  const fields = { summary: String(summary || '').trim() };
  if (ui.waveReview.reviewer) fields.reviewer = ui.waveReview.reviewer;
  return postWaveReviewAction('request-fixes', fields);
}

// ---------------------------------------------------------------------------
// Event wiring (one delegated listener on the tab root)
// ---------------------------------------------------------------------------

function waveComposerDraft() {
  const c = waveView().composer || {};
  const text = document.getElementById('wave-composer-text')?.value || '';
  const kind = document.getElementById('wave-composer-kind')?.value || c.kind || 'fix';
  const draft = { body: text, kind };
  if (c.file) draft.file = c.file;
  if (c.line) draft.line = c.line;
  if (c.ticket) draft.ticket = c.ticket;
  // The ledger has no chapter field: a chapter comment names its chapter in the text.
  if (!c.file && c.chapter && c.chapter !== 'wave' && text.trim()) {
    draft.body = `[${waveTierTitle(c.chapter) || c.chapter}] ${text}`;
  }
  return draft;
}

// The step a control sits in: `focus` for Step 2, `chapters` for the rest of the page.
function waveSurfaceOf(el) {
  const step = el?.closest ? el.closest('[data-step]') : null;
  const key = step?.getAttribute ? step.getAttribute('data-step') : '';
  return key === 'focus' ? 'focus' : 'chapters';
}

async function handleWaveReviewClick(e) {
  const t = e.target?.closest ? e.target.closest('button, a') : null;
  if (!t || t.tagName === 'A') return;
  const vs = waveView();
  const ds = t.dataset || {};
  if (ds.waveMode) {
    vs.mode = ds.waveMode;
    vs.composer = null;
    renderWaveReview();
  } else if (ds.stepNav) {
    vs.steps[ds.stepNav] = true;
    renderWaveReview();
    document.getElementById(`wave-step-${ds.stepNav}`)?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
  } else if (ds.testDiffsToggle) {
    vs.testDiffsOpen = !vs.testDiffsOpen;
    renderWaveReview();
  } else if (ds.fixDiffToggle) {
    const sha = waveAttrRead(ds.fixDiffToggle);
    vs.fixDiffOpen[sha] = !vs.fixDiffOpen[sha];
    renderWaveReview();
  } else if (ds.chapterToggle) {
    const key = waveAttrRead(ds.chapterToggle);
    const section = t.closest('section');
    const current = section?.getAttribute('data-expanded') === 'true';
    vs.expanded[key] = !current;
    renderWaveReview();
  } else if (ds.sinceToggle) {
    vs.sinceOpen = !vs.sinceOpen;
    renderWaveReview();
  } else if (ds.commentLine) {
    const raw = waveAttrRead(ds.commentLine);
    const idx = raw.lastIndexOf(':');
    const surface = waveSurfaceOf(t);
    vs.composer = { file: raw.slice(0, idx), line: Number(raw.slice(idx + 1)), kind: 'fix', surface };
    if (surface === 'focus') vs.focusOpen[vs.composer.file] = true;
    else vs.openFiles[vs.composer.file] = true;
    renderWaveReview();
  } else if (ds.chapterComment) {
    const key = waveAttrRead(ds.chapterComment);
    const ticket = /^#(\d+)$/.exec(key);
    const surface = waveSurfaceOf(t);
    vs.composer = key.startsWith('file:')
      ? { chapter: key, file: key.slice(5), kind: 'fix', surface }
      : { chapter: key, kind: 'fix', surface, ...(ticket ? { ticket: Number(ticket[1]) } : {}) };
    renderWaveReview();
  } else if (ds.composerCancel) {
    vs.composer = null;
    renderWaveReview();
  } else if (ds.composerSubmit || ds.composerDefer) {
    const draft = waveComposerDraft();
    if (!draft.body.trim()) {
      showToast('The comment is empty.', true);
      return;
    }
    const ok = ds.composerDefer ? await deferWaveNit(draft) : await submitWaveComment(draft);
    if (ok) {
      vs.composer = null;
      renderWaveReview();
    }
  } else if (t.id === 'wave-btn-approve') {
    await approveWave(document.getElementById('wave-reviewer-input')?.value || '');
  } else if (t.id === 'wave-btn-send-fix') {
    await sendWaveFixes(document.getElementById('wave-fix-summary')?.value || '');
  } else if (t.id === 'wave-btn-defer-nit') {
    if (vs.composer && document.getElementById('wave-composer-text')?.value.trim()) {
      if (await deferWaveNit(waveComposerDraft())) {
        vs.composer = null;
        renderWaveReview();
      }
    } else {
      vs.composer = { scope: 'wave', chapter: 'wave', kind: 'nit' };
      renderWaveReview();
    }
  }
}

function waveDataAttr(el, name, key) {
  const viaAttr = el?.getAttribute ? el.getAttribute(name) : null;
  if (viaAttr !== null && viaAttr !== undefined) return viaAttr;
  const viaData = el?.dataset ? el.dataset[key] : undefined;
  return viaData === undefined ? null : viaData;
}

function handleWaveReviewChange(e) {
  const el = e.target;
  if (!el) return;
  if (el.id === 'wave-head-input') {
    setWaveHead(el.value);
    return;
  }
  if (el.id === 'wave-head-select') {
    if (el.value) setWaveHead(el.value);
    return;
  }
  if (el.id === 'wave-reviewer-input') {
    ui.waveReview.reviewer = String(el.value || '').trim();
    return;
  }
  const marked = waveDataAttr(el, 'data-mark-reviewed', 'markReviewed');
  if (marked !== null) {
    if (setWaveFileReviewed(waveAttrRead(marked), Boolean(el.checked))) renderWaveReview();
    return;
  }
  const walk = waveDataAttr(el, 'data-walkthrough-check', 'walkthroughCheck');
  if (walk !== null) waveView().walkChecked[String(walk)] = Boolean(el.checked);
}

function wireWaveReviewRoot(root) {
  if (ui.waveReview.rootWired || !root?.addEventListener) return;
  ui.waveReview.rootWired = true;
  root.addEventListener('click', (e) => {
    void handleWaveReviewClick(e);
  });
  // `toggle` does not bubble, so listen while it travels down to the <details>.
  root.addEventListener(
    'toggle',
    (e) => {
      const el = e.target;
      if (!el?.getAttribute) return;
      const vs = waveView();
      const step = el.getAttribute('data-step');
      if (step) {
        vs.steps[step] = Boolean(el.open);
        return;
      }
      const raw = el.getAttribute('data-wave-file');
      if (!raw) return;
      if (el.getAttribute('data-focus-details')) vs.focusOpen[waveAttrRead(raw)] = Boolean(el.open);
      else vs.openFiles[waveAttrRead(raw)] = Boolean(el.open);
    },
    true
  );
  root.addEventListener('change', handleWaveReviewChange);
  // Enter in the branch box loads it, with or without a surrounding form.
  root.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.target?.id !== 'wave-head-input') return;
    e.preventDefault?.();
    setWaveHead(e.target.value);
  });
}

// Called from the page's timer: refresh the open tab now and then, never while the
// reviewer is typing a comment. A newer verify-wave receipt on another branch moves an
// unpinned tab to that branch at once.
function maybeRefreshWaveReview() {
  if (ui.activeView !== 'wave-review' || waveView().composer) return;
  const wr = ui.waveReview;
  if (!wr.headPinned && wr.head && resolveWaveHead() !== wr.head) {
    wr.data = null;
    wr.error = '';
    void pollWaveReview({ force: true });
    return;
  }
  if (Date.now() - wr.lastPollMs < WAVE_POLL_MS) return;
  void pollWaveReview();
}
