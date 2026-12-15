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
 * Shows one wave preview branch (`preview/wave-<N>`) the way a reviewer reads it: a pinned
 * verification strip, chapters by risk tier, by virtual file (or risk hunk) or by ticket,
 * a Reviewer Brief above each chapter, and the changes since the last review. Line and
 * chapter comments, Approve & Merge Wave, Send Fix to Swarm and Defer to Nit Backlog post
 * to /api/wave-review/*. Every string from the server goes through esc(); values kept in
 * data attributes go through waveAttr() so no attribute ever holds raw markup.
 */

const WAVE_TIER_TITLES = { must_read: 'Must Read', skim: 'Skim', collapsed: 'Collapsed' };
const WAVE_POLL_MS = 15000;

ui.waveReview = ui.waveReview || {
  data: null,
  error: '',
  loading: false,
  head: initialParams.get('waveHead') || 'preview/wave-1',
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
  return { mode: 'risk', fixDiffOpen: {}, expanded: {}, openFiles: {}, composer: null, sinceOpen: true };
}

// A value from a server map by its own key only, so a key such as `__proto__` or
// `constructor` never reads an inherited property.
function waveOwn(map, key) {
  return map && typeof map === 'object' && Object.hasOwn(map, key) ? map[key] : undefined;
}

function waveTierTitle(tier) {
  return waveOwn(WAVE_TIER_TITLES, tier) || '';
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
  if (!ui.waveReview.view.openFiles) ui.waveReview.view.openFiles = {};
  return ui.waveReview.view;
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

function renderWaveComposer(vs, target) {
  const c = vs.composer;
  if (!c) return '';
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

function renderWaveDiffLines(resp, vs, file, lines, { comments = true } = {}) {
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
        ? renderWaveCommentList(waveCommentsFor(resp, file, l.newLine)) + renderWaveComposer(vs, { file, line: l.newLine })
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
// Strip, top bar and interdiff banner
// ---------------------------------------------------------------------------

function renderWaveStrip(resp) {
  const strip = resp?.strip || {};
  const href = safeHref(strip.previewUrl || '');
  const preview =
    href !== '#'
      ? `<a class="wave-strip-item wave-strip-link" href="${esc(href)}" target="_blank" rel="noopener noreferrer">Live preview</a>`
      : '<span class="wave-strip-item wave-muted">No live preview configured</span>';
  const vw = strip.verifyWave;
  let verify = '<span class="wave-strip-item wave-strip-warn">verify-wave: no receipt for this head</span>';
  if (vw) {
    const tests = vw.tests ? ` · ${esc(vw.tests.passed)} passed, ${esc(vw.tests.failed)} failed, ${esc(vw.tests.skipped)} skipped` : '';
    const state = vw.passed ? 'passed' : vw.timedOut ? 'timed out' : 'failed';
    const dur = waveDuration(vw.durationSeconds);
    verify = `<span class="wave-strip-item ${vw.passed && !vw.stale ? 'wave-strip-ok' : 'wave-strip-warn'}">verify-wave ${state}${dur ? ` · ${esc(dur)}` : ''}${tests}${vw.stale ? ' · older head' : ''}</span>`;
  }
  const wiring = Number(strip.protectedWiringEdits || 0);
  const wiringItem = `<span class="wave-strip-item ${wiring === 0 ? 'wave-strip-ok' : 'wave-strip-warn'}">${esc(wiring)} protected wiring edit${wiring === 1 ? '' : 's'}</span>`;
  const adv = strip.advRevWave;
  const headSha = resp?.payload?.head?.sha || '';
  const advOlder = Boolean(adv && adv.headOid && headSha && adv.headOid !== headSha);
  const advItem = adv
    ? `<span class="wave-strip-item ${adv.verdict === 'LGTM' && !advOlder ? 'wave-strip-ok' : 'wave-strip-warn'}">${esc(adv.agent)}: ${esc(adv.verdict)}${advOlder ? ` · older head ${waveShort(adv.headOid)}` : ''}</span>`
    : '<span class="wave-strip-item wave-muted">No adv-rev-wave verdict yet</span>';
  return `<section class="wave-strip" data-wave-strip aria-label="Wave verification">${preview}${verify}${wiringItem}${advItem}</section>`;
}

function renderWaveTopBar(resp, vs) {
  const payload = resp?.payload || {};
  const status = payload.review_status || {};
  const readOnly = Boolean(resp?.viewOnly);
  const dis = readOnly ? ' disabled' : '';
  const profile = payload.workflow_profile === 'agent_optimized' ? 'agent_optimized' : 'traditional';
  const modes = [
    ['risk', 'By Risk Tier'],
    ['virtual', profile === 'agent_optimized' ? 'Virtual File' : 'Risk Hunks'],
    ['ticket', 'By Ticket'],
  ];
  const summary = payload.summary || {};
  return `<section class="wave-topbar">
    <div class="wave-topbar-row">
      <div class="wave-title">
        <strong>Wave ${esc(payload.wave ?? '?')}</strong>
        <span class="mono">${esc(payload.head?.ref || '')} @ ${waveShort(payload.head?.sha)}</span>
        <span class="pill mono">${esc(status.state || 'no review yet')}</span>
        <span class="wave-muted">${esc(summary.files ?? 0)} files · +${esc(summary.added ?? 0)}/-${esc(summary.removed ?? 0)}</span>
      </div>
      <label class="wave-field">Head
        <input id="wave-head-input" class="input-text mono" type="text" value="${esc(ui.waveReview.head)}" />
      </label>
    </div>
    <div class="wave-topbar-row">
      <div class="wave-modes" role="tablist" aria-label="Wave Review view">
        ${modes
          .map(
            ([key, label]) =>
              `<button type="button" class="wave-mode-btn${vs.mode === key ? ' active' : ''}" data-wave-mode="${key}" role="tab" aria-selected="${vs.mode === key}">${label}</button>`
          )
          .join('')}
      </div>
      <div class="wave-actions">
        <input id="wave-reviewer-input" class="input-text" type="text" placeholder="Your name" value="${esc(ui.waveReview.reviewer)}"${dis} />
        <input id="wave-fix-summary" class="input-text" type="text" placeholder="Fix summary (optional)"${dis} />
        <button type="button" id="wave-btn-approve" class="btn btn-success"${dis}>Approve &amp; Merge Wave</button>
        <button type="button" id="wave-btn-send-fix" class="btn btn-warn"${dis}>Send Fix to Swarm</button>
        <button type="button" id="wave-btn-defer-nit" class="btn btn-secondary"${dis}>Defer to Nit Backlog</button>
      </div>
    </div>
    ${readOnly ? `<div class="wave-viewonly-note">View-only: ${esc(resp.viewOnlyReason || 'this board cannot record a review for this project.')}</div>` : ''}
    ${renderWaveCommentList(waveChapterComments(resp, 'wave'))}
    ${vs.composer && vs.composer.scope === 'wave' ? renderWaveComposer(vs, { chapter: 'wave' }) : ''}
  </section>`;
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
// Chapters
// ---------------------------------------------------------------------------

function renderWaveBrief(resp, vs, card, chapterKey, label) {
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
    return `<span class="pill mono">#${esc(b.ticket)}${round}</span> <span class="wave-muted">${esc(b.event)}${b.origin ? ` · ${esc(b.origin)}` : ''}</span> ${esc(b.reason || '')}${fixes}`;
  });
  return `<div class="wave-brief" data-reviewer-brief>
    <div class="wave-brief-col"><div class="wave-brief-title">What changed</div>${list(c.what_changed, (x) => esc(x))}</div>
    <div class="wave-brief-col"><div class="wave-brief-title">Already caught by reviewers</div>${bugs}</div>
    <div class="wave-brief-col"><div class="wave-brief-title">What you should verify</div>${list(c.human_check_prompts, (x) => esc(x))}</div>
    <div class="wave-brief-actions">
      <button type="button" class="btn btn-secondary" data-chapter-comment="${waveAttr(chapterKey)}"${resp?.viewOnly ? ' disabled' : ''}>Comment on this chapter</button>
    </div>
    ${renderWaveCommentList(waveChapterComments(resp, label))}
    ${renderWaveComposer(vs, { chapter: chapterKey })}
  </div>`;
}

function waveChecklistFor(payload, files) {
  const byTicket = payload?.acceptance?.tickets || {};
  const tickets = [...new Set(files.flatMap((f) => f.tickets || []))].sort((a, b) => a - b);
  return tickets.flatMap((t) => (byTicket[String(t)] || []).map((ac) => ({ ...ac, ticket: t })));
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

function renderWaveFile(resp, vs, file, { compact = false } = {}) {
  const diff = waveOwn(resp?.diffs, file.path);
  const signals = (file.risk_signals || []).map((s) => `<span class="pill mono">${esc(s)}</span>`).join(' ');
  const head = `<span class="mono">${esc(file.path)}</span> <span class="wave-muted">${esc(file.status || '')} +${esc(file.added ?? 0)}/-${esc(file.removed ?? 0)}</span> ${signals}`;
  const reasons = (file.risk_reasons || []).length ? `<div class="wave-muted">${(file.risk_reasons || []).map((r) => esc(r)).join(' ')}</div>` : '';
  const fileComments = renderWaveCommentList(waveCommentsFor(resp, file.path, undefined).filter((c) => !c.line));
  if (compact) {
    const open = Boolean(waveOwn(vs.openFiles, file.path)) || (vs.composer && vs.composer.file === file.path);
    return `<details class="wave-file wave-file-compact" data-wave-file="${waveAttr(file.path)}"${open ? ' open' : ''}><summary>${head}</summary>${reasons}${fileComments}${renderWaveDiff(resp, vs, file.path, diff)}</details>`;
  }
  return `<div class="wave-file"><div class="wave-file-head">${head}</div>${reasons}${fileComments}${renderWaveDiff(resp, vs, file.path, diff)}</div>`;
}

function waveFilesByPath(payload) {
  const map = new Map();
  for (const f of payload?.files || []) map.set(f.path, f);
  return map;
}

function renderWaveRiskChapters(resp, vs) {
  const payload = resp.payload;
  const byPath = waveFilesByPath(payload);
  return (payload.by_risk || [])
    .filter((ch) => (ch.files || []).length > 0)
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
        ${renderWaveBrief(resp, vs, ch.context_card, tier, waveTierTitle(tier))}
        ${body}
      </section>`;
    })
    .join('');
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
              ${renderWaveComposer(vs, { chapter: `file:${b.path}` })}</li>`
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
            ${mine.length ? renderWaveDiff(resp, vs, vf.path, 'x', { hunks: mine }) : ''}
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
        ${renderWaveBrief(resp, vs, ch.context_card, key, key)}
        ${renderWaveChecklist(checklist)}
        ${files.map((f) => renderWaveFile(resp, vs, f, { compact: true })).join('')}
      </section>`;
    })
    .join('');
}

function buildWaveReviewHtml(resp, viewState) {
  const vs = viewState || defaultWaveReviewViewState();
  if (!resp) return '<div class="wave-empty wave-muted">Loading the wave review…</div>';
  if (!resp.ok || !resp.payload) {
    return `<div class="wave-empty wave-error">${esc(resp.error || 'The wave review could not be loaded.')}</div>`;
  }
  const chapters =
    vs.mode === 'virtual'
      ? renderWaveVirtualFiles(resp, vs)
      : vs.mode === 'ticket'
      ? renderWaveTicketChapters(resp, vs)
      : renderWaveRiskChapters(resp, vs);
  const demo = resp.demo ? '<div class="wave-viewonly-note">Demo Mode: a sample wave; actions are simulated.</div>' : '';
  return `<div class="wave-review">
    <div class="wave-pinned">${renderWaveStrip(resp)}${renderWaveTopBar(resp, vs)}</div>
    ${demo}
    ${renderWaveSince(resp, vs)}
    <div class="wave-chapters">${chapters}</div>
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
  root.innerHTML = buildWaveReviewHtml(resp, waveView());
  wireWaveReviewRoot(root);
}

async function pollWaveReview({ force = false } = {}) {
  const wr = ui.waveReview;
  if (wr.loading && !force) return;
  wr.loading = true;
  wr.lastPollMs = Date.now();
  try {
    const qs = new URLSearchParams();
    const scope = waveScopeFields();
    if (scope.demo) qs.set('demo', '1');
    if (scope.swarmId) qs.set('swarmId', scope.swarmId);
    if (scope.conversationId) qs.set('conversationId', scope.conversationId);
    if (scope.workspaceUri) qs.set('workspaceUri', scope.workspaceUri);
    if (scope.workspaceUris) qs.set('workspaceUris', JSON.stringify(scope.workspaceUris));
    qs.set('head', wr.head || 'preview/wave-1');
    const res = await apiFetch(`/api/wave-review?${qs.toString()}`);
    const body = await res.json();
    if (body && body.ok && body.payload) {
      wr.data = body;
      wr.error = '';
    } else {
      wr.error = body?.error || `HTTP ${res.status}`;
      if (!res.ok) wr.data = null;
    }
  } catch (err) {
    wr.error = err?.message || String(err);
  } finally {
    wr.loading = false;
  }
  if (ui.activeView === 'wave-review' && !waveView().composer && !waveReviewIsTyping()) renderWaveReview();
}

// True while focus is in one of the tab's text fields, so a refresh does not wipe them.
function waveReviewIsTyping() {
  const el = document.activeElement;
  const root = document.getElementById('wave-review-root');
  if (!el || !root || typeof root.contains !== 'function' || !root.contains(el)) return false;
  return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT';
}

async function postWaveReviewAction(route, fields) {
  const data = ui.waveReview.data;
  const payload = data?.payload;
  if (!payload?.head?.sha || !payload.wave) {
    showToast('Load a wave first: no wave preview head is shown.', true);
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

async function handleWaveReviewClick(e) {
  const t = e.target?.closest ? e.target.closest('button, a') : null;
  if (!t || t.tagName === 'A') return;
  const vs = waveView();
  const ds = t.dataset || {};
  if (ds.waveMode) {
    vs.mode = ds.waveMode;
    vs.composer = null;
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
    vs.composer = { file: raw.slice(0, idx), line: Number(raw.slice(idx + 1)), kind: 'fix' };
    vs.openFiles[vs.composer.file] = true;
    renderWaveReview();
  } else if (ds.chapterComment) {
    const key = waveAttrRead(ds.chapterComment);
    const ticket = /^#(\d+)$/.exec(key);
    vs.composer = key.startsWith('file:')
      ? { chapter: key, file: key.slice(5), kind: 'fix' }
      : { chapter: key, kind: 'fix', ...(ticket ? { ticket: Number(ticket[1]) } : {}) };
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
      const raw = el?.getAttribute ? el.getAttribute('data-wave-file') : null;
      if (raw) waveView().openFiles[waveAttrRead(raw)] = Boolean(el.open);
    },
    true
  );
  root.addEventListener('change', (e) => {
    if (e.target?.id === 'wave-head-input') {
      const next = String(e.target.value || '').trim();
      if (next && next !== ui.waveReview.head) {
        ui.waveReview.head = next;
        ui.waveReview.data = null;
        waveView().composer = null;
        renderWaveReview();
        void pollWaveReview({ force: true });
      }
    } else if (e.target?.id === 'wave-reviewer-input') {
      ui.waveReview.reviewer = String(e.target.value || '').trim();
    }
  });
}

// Called from the page's timer: refresh the open tab now and then, never while the
// reviewer is typing a comment.
function maybeRefreshWaveReview() {
  if (ui.activeView !== 'wave-review' || waveView().composer) return;
  if (Date.now() - ui.waveReview.lastPollMs < WAVE_POLL_MS) return;
  void pollWaveReview();
}
