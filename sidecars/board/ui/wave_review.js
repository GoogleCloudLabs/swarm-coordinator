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
 * Swarm Coordinator Frontend — Slim Wave Review status card.
 *
 * Replaces the duplicated embedded diff viewer with a lightweight status summary card
 * (Wave/PR status, verify-wave & adversarial review receipts, Focus Code file counts,
 * wave-level decisions, and an Open Guided Review button handing off to the standalone
 * Guided PR Review web app via guided_review_url or local `guided-review serve`).
 */

const WAVE_POLL_MS = 15000;
const WAVE_DEFAULT_HEAD = 'preview/wave-1';
const LOCAL_GUIDED_REVIEW_ORIGIN = 'http://localhost:8080';
const LOCAL_SERVE_HINT = 'guided-review serve --repo .';

const WAVE_ENUM_WORDS = {
  AWAITING_WAVE_REVIEW: 'awaiting review',
  APPROVED: 'approved',
  FIXES_REQUESTED: 'fixes requested',
  STALE_HEAD: 'approved an older commit',
  ADV_REVIEW_CLEAN: 'LGTM',
  ADV_CHANGES_NEEDED: 'changes requested',
};

const waveHeadParam = initialParams.get('waveHead') || '';

ui.waveReview = ui.waveReview || {
  data: null,
  error: '',
  loading: false,
  head: waveHeadParam,
  headPinned: Boolean(waveHeadParam),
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
  return { nitComposerOpen: false };
}

function waveView() {
  if (!ui.waveReview.view) ui.waveReview.view = defaultWaveReviewViewState();
  return ui.waveReview.view;
}

function waveOwn(map, key) {
  return map && typeof map === 'object' && Object.hasOwn(map, key) ? map[key] : undefined;
}

function waveNum(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return 0;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function wavePlural(n, word) {
  return `${n} ${word}${Number(n) === 1 ? '' : 's'}`;
}

function waveEnum(value) {
  const raw = String(value ?? '').trim();
  const word = waveOwn(WAVE_ENUM_WORDS, raw);
  if (word) return word;
  return /^[A-Z][A-Z0-9_]*$/.test(raw) ? raw.toLowerCase().replace(/_/g, ' ') : raw;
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
// Smart Head selection
// ---------------------------------------------------------------------------

function waveHeadList(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (h) => h && typeof h === 'object' && typeof h.ref === 'string' && h.ref.trim() && (h.kind === 'wave' || h.kind === 'pr')
  );
}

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

function rememberWaveHeads(body) {
  if (!body || typeof body !== 'object') return;
  const wr = ui.waveReview;
  if (Array.isArray(body.availableHeads)) wr.heads = waveHeadList(body.availableHeads);
  if (typeof body.deliveryMode === 'string') wr.deliveryMode = body.deliveryMode;
  if (typeof body.reviewSurface === 'string') wr.reviewSurface = body.reviewSurface;
}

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

function waveShownHead() {
  return ui.waveReview.head || resolveWaveHead();
}

function waveTargetRef(resp) {
  const ref = typeof resp?.payload?.head?.ref === 'string' ? resp.payload.head.ref.trim() : '';
  return (ref || waveShownHead()).replace(/^origin\//, '');
}

function wavePrPreview(resp) {
  if (!resp?.ok || !resp.payload) return null;
  const target = waveTargetRef(resp);
  if (waveIsWaveRef(target)) return null;
  const info = waveHeadsInfo(resp);
  if (info.reviewSurface !== 'github' && info.deliveryMode !== 'github_pr') return null;
  return { pr: resp.matchedPr || info.heads.find((h) => h.kind === 'pr' && h.ref === target) || null };
}

function setWaveHead(raw) {
  const next = String(raw ?? '').trim();
  if (!next) return false;
  const wr = ui.waveReview;
  wr.headPinned = true;
  if (next === wr.head && (wr.data || wr.loading)) return false;
  wr.head = next;
  wr.data = null;
  wr.error = '';
  waveView().nitComposerOpen = false;
  renderWaveReview();
  void pollWaveReview({ force: true });
  return true;
}

// ---------------------------------------------------------------------------
// Slim status summary card rendering
// ---------------------------------------------------------------------------

function waveHeadOption(h, selected) {
  const suffix = h.needsFetch ? ' · needs git fetch' : '';
  const text = `${h.label || h.ref}${h.title ? ` — ${h.title}` : ''}${suffix}`;
  const isSelected = selected && h.ref === selected && !h.needsFetch;
  return `<option value="${esc(h.ref)}"${h.needsFetch ? ' disabled' : ''}${isSelected ? ' selected' : ''}>${esc(text)}</option>`;
}

function renderWaveHeadSelect(resp) {
  const { heads } = waveHeadsInfo(resp);
  if (!heads.length) return '';
  const selected = waveTargetRef(resp);
  const waves = heads.filter((h) => h.kind === 'wave');
  const prs = heads.filter((h) => h.kind === 'pr');
  const inList = heads.some((h) => h.ref === selected && !h.needsFetch);
  const groups = [];
  if (!inList && selected) {
    groups.push(`<option value="${esc(selected)}" selected>Custom: ${esc(selected)}</option>`);
  } else if (!inList) {
    groups.push('<option value="" selected>Choose a wave or PR…</option>');
  }
  if (waves.length) {
    groups.push(`<optgroup label="Wave previews">${waves.map((h) => waveHeadOption(h, selected)).join('')}</optgroup>`);
  }
  if (prs.length) {
    groups.push(`<optgroup label="Open pull requests">${prs.map((h) => waveHeadOption(h, selected)).join('')}</optgroup>`);
  }
  return `<select id="wave-head-select" class="select-compact wave-head-select" aria-label="Choose wave or PR branch">${groups.join('')}</select>`;
}

function renderWaveHeadBar(resp) {
  const head = waveShownHead();
  const { heads } = waveHeadsInfo(resp);
  const fetchHint = heads.some((h) => h.needsFetch)
    ? '<span class="wave-muted wave-head-hint">Run <code class="mono">git fetch origin</code> to load remote-only branches.</span>'
    : '';
  return `<div class="wave-head-bar">
    <label class="wave-field">Target ${renderWaveHeadSelect(resp)}
      <input id="wave-head-input" class="input-text mono" type="text" value="${esc(head)}" placeholder="preview/wave-1 or branch" aria-label="Wave or branch ref" />
    </label>
    ${fetchHint}
  </div>`;
}

function renderWaveHeadControls(message, isError, resp = null) {
  return `<div class="wave-review">
    <section class="wave-status-card">
      ${renderWaveHeadBar(resp)}
      <div class="wave-empty ${isError ? 'wave-error' : 'wave-muted'}">${esc(message)}</div>
    </section>
  </div>`;
}

function waveVerifyBadge(resp) {
  const vw = resp.strip?.verifyWave;
  if (!vw) return '<span class="wave-strip-item wave-muted">verify-wave: none</span>';
  const state = vw.timedOut ? 'timed out' : vw.passed ? 'passed' : 'failed';
  const cls = vw.passed && !vw.stale ? 'wave-strip-ok' : 'wave-strip-warn';
  const dur = vw.durationSeconds !== null && vw.durationSeconds !== undefined ? ` · ${waveDuration(vw.durationSeconds)}` : '';
  const tests = vw.tests
    ? ` · ${vw.tests.passed} passed${vw.tests.failed ? `, ${vw.tests.failed} failed` : ''}${vw.tests.skipped ? `, ${vw.tests.skipped} skipped` : ''}`
    : '';
  const stale = vw.stale ? ' (older commit)' : '';
  return `<span class="wave-strip-item ${cls}" data-verify-wave-badge>verify-wave ${esc(state)}${esc(dur)}${esc(tests)}${esc(stale)}</span>`;
}

function waveAdvBadge(resp) {
  const adv = resp.strip?.advRevWave;
  if (!adv) return '';
  const headSha = resp.payload?.head?.sha || '';
  const stale = adv.headOid && headSha && adv.headOid !== headSha;
  const cls = adv.verdict === 'LGTM' && !stale ? 'wave-strip-ok' : 'wave-strip-warn';
  return `<span class="wave-strip-item ${cls}">${esc(adv.agent)}: ${esc(adv.verdict)}${stale ? ' (older head)' : ''}</span>`;
}

function waveWiringBadge(resp) {
  const count = waveNum(resp.strip?.protectedWiringEdits);
  const cls = count > 0 ? 'wave-strip-warn' : 'wave-strip-ok';
  return `<span class="wave-strip-item ${cls}">${esc(count)} protected wiring ${count === 1 ? 'edit' : 'edits'}</span>`;
}

function waveSinceBadge(resp) {
  const since = resp.sinceLastReview;
  if (!since || typeof since !== 'object' || !since.fromSha || !since.toSha) return '';
  const files = Array.isArray(since.files) ? since.files.length : 0;
  return `<span class="wave-strip-item wave-strip-warn" data-since-last-review="1">Changes since last review: ${waveShort(since.fromSha)} → ${waveShort(since.toSha)} (${esc(wavePlural(files, 'file'))})</span>`;
}

function waveFocusCountsOf(resp) {
  const fc = resp.focusCounts;
  const s = resp.payload?.summary || {};
  return {
    mustRead: waveNum(fc?.mustRead ?? s.must_read),
    skim: waveNum(fc?.skim ?? s.skim),
    collapsed: waveNum(fc?.collapsed ?? s.collapsed),
    total: waveNum(fc?.total ?? s.files),
    added: waveNum(fc?.added ?? s.added),
    removed: waveNum(fc?.removed ?? s.removed),
    tickets: Array.isArray(fc?.tickets) ? fc.tickets : Array.isArray(s.tickets) ? s.tickets : [],
  };
}

function waveFallbackSummary(payload, counts) {
  const brief = payload?.wave_brief?.executive_summary;
  if (typeof brief === 'string' && brief.trim()) return brief.trim();
  const scope = payload?.wave ? `Wave ${payload.wave}` : waveTargetRef({ payload });
  const tickets = counts.tickets.length ? ` across ${counts.tickets.map((t) => `#${t}`).join(', ')}` : '';
  return `${scope} changes ${wavePlural(counts.total, 'file')} (+${counts.added}/-${counts.removed} lines)${tickets}: ${counts.mustRead} Focus Code must-read, ${counts.skim} skim, ${counts.collapsed} collapsed.`;
}

function resolveClientGuidedReview(resp) {
  const g = resp.guidedReview || {};
  const head = waveTargetRef(resp) || WAVE_DEFAULT_HEAD;
  const encodedHead = head
    .split('/')
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  const openUrl = typeof g.openUrl === 'string' && g.openUrl.trim()
    ? g.openUrl.trim()
    : `${LOCAL_GUIDED_REVIEW_ORIGIN}/local/${encodedHead}`;
  return {
    configuredUrl: g.configuredUrl || null,
    openUrl,
    source: g.source || 'local_serve',
    prNumber: g.prNumber || null,
    localServeCommand: g.localServeCommand || LOCAL_SERVE_HINT,
  };
}

function renderGuidedCta(resp, prPreview) {
  const guided = resolveClientGuidedReview(resp);
  const href = safeHref(guided.openUrl);
  const openBtn =
    href !== '#'
      ? `<a id="wave-open-guided-review" class="btn btn-primary wave-open-guided-btn" href="${esc(href)}" target="_blank" rel="noopener noreferrer">Open Guided Review</a>`
      : '<button type="button" id="wave-open-guided-review" class="btn btn-primary wave-open-guided-btn" disabled>Open Guided Review</button>';

  const prInfo = prPreview?.pr || resp.matchedPr || null;
  const prHref = prInfo?.url ? safeHref(prInfo.url) : '#';
  const prLink =
    prInfo?.pr && prHref !== '#'
      ? `<a class="btn btn-secondary wave-pr-link" href="${esc(prHref)}" target="_blank" rel="noopener noreferrer">Open PR #${esc(prInfo.pr)} on GitHub</a>`
      : '';

  const previewHref = resp.strip?.previewUrl ? safeHref(resp.strip.previewUrl) : '#';
  const previewLink =
    previewHref !== '#'
      ? `<a class="btn btn-secondary wave-pr-link" href="${esc(previewHref)}" target="_blank" rel="noopener noreferrer">Open live preview</a>`
      : '';

  const hint = guided.configuredUrl
    ? `<span class="wave-muted wave-guided-hint">Standalone Guided PR Review (${esc(guided.configuredUrl)})</span>`
    : `<span class="wave-muted wave-guided-hint">Local mode: run <code class="mono">${esc(guided.localServeCommand)}</code> or set <code class="mono">guided_review_url</code> in <code class="mono">coordinator.json</code>.</span>`;

  return `<div class="wave-guided-cta">
    <div class="wave-cta-buttons">${openBtn}${prLink}${previewLink}</div>
    ${hint}
  </div>`;
}

function renderFocusCountsCard(payload, counts) {
  const mustReadPaths = (payload?.files || [])
    .filter((f) => f && f.tier === 'must_read' && typeof f.path === 'string')
    .slice(0, 8);
  const tickets = counts.tickets.map((t) => `<span class="pill mono">#${esc(t)}</span>`).join(' ');
  const fileList = mustReadPaths.length
    ? `<ul class="wave-must-read-list">${mustReadPaths
        .map((f) => `<li><span class="mono">${esc(f.path)}</span> <span class="wave-muted">+${esc(waveNum(f.added))}/-${esc(waveNum(f.removed))}</span></li>`)
        .join('')}</ul>`
    : '<div class="wave-muted">No high-risk Focus Code files flagged in this target.</div>';

  return `<div class="wave-focus-counts">
    <div class="wave-count-tile wave-count-must" data-focus-count="must_read">
      <span class="wave-count-num mono">${esc(counts.mustRead)}</span>
      <span class="wave-count-label">Must Read (Focus Code)</span>
    </div>
    <div class="wave-count-tile wave-count-skim" data-focus-count="skim">
      <span class="wave-count-num mono">${esc(counts.skim)}</span>
      <span class="wave-count-label">Skim</span>
    </div>
    <div class="wave-count-tile wave-count-collapsed" data-focus-count="collapsed">
      <span class="wave-count-num mono">${esc(counts.collapsed)}</span>
      <span class="wave-count-label">Collapsed (Tests / Styles / Gen)</span>
    </div>
    <div class="wave-count-meta">
      <span class="mono">${esc(wavePlural(counts.total, 'file'))} · +${esc(counts.added)}/-${esc(counts.removed)} lines</span>
      ${tickets ? `<span class="wave-ticket-pills">${tickets}</span>` : ''}
    </div>
  </div>
  ${fileList}`;
}

function renderWaveDecisions(resp, vs, prPreview) {
  if (prPreview) return '';
  const disabled = resp.viewOnly ? ' disabled' : '';
  const nitComposer = vs.nitComposerOpen
    ? `<div class="wave-nit-composer">
        <input id="wave-nit-input" class="input-text" type="text" placeholder="Non-blocking nit note to defer…" aria-label="Nit note" />
        <button type="button" class="btn btn-secondary" data-nit-submit="1"${disabled}>Save deferred nit</button>
        <button type="button" class="btn btn-secondary" data-nit-cancel="1">Cancel</button>
      </div>`
    : '';
  return `<div class="wave-decision-bar">
    <input id="wave-reviewer-input" class="input-text" type="text" value="${esc(ui.waveReview.reviewer)}" placeholder="Your name" aria-label="Your name"${disabled} />
    <input id="wave-fix-summary" class="input-text" type="text" placeholder="Fix summary (optional)" aria-label="Fix summary"${disabled} />
    <button type="button" id="wave-btn-approve" class="btn btn-success"${disabled}>Approve &amp; Merge Wave</button>
    <button type="button" id="wave-btn-send-fix" class="btn btn-warn"${disabled}>Send Fix to Swarm</button>
    <button type="button" id="wave-btn-defer-nit" class="btn btn-secondary"${disabled}>Defer to Nit Backlog</button>
  </div>${nitComposer}`;
}

function buildWaveReviewHtml(resp, viewState) {
  const vs = viewState && typeof viewState === 'object' ? viewState : defaultWaveReviewViewState();
  if (!resp) return renderWaveHeadControls('Loading wave status…', false);
  if (!resp.ok || !resp.payload) {
    return renderWaveHeadControls(resp.error || 'The wave status could not be loaded.', true, resp);
  }
  const prPreview = wavePrPreview(resp);
  const effectiveResp = prPreview && !resp.viewOnly ? { ...resp, viewOnly: true, prPreview: true } : resp;
  const payload = effectiveResp.payload;
  const counts = waveFocusCountsOf(effectiveResp);
  const status = payload.review_status || {};
  const stateLabel = status.state ? waveEnum(status.state) : '';
  const titleLabel = payload.wave ? `Wave ${payload.wave}` : waveTargetRef(effectiveResp);
  const prBadge = prPreview ? '<span class="pill wave-pr-badge">PR Preview (read-only)</span>' : '';
  const statePill = stateLabel ? `<span class="pill mono wave-state-pill">${esc(stateLabel)}</span>` : '';
  const viewOnlyBanner =
    effectiveResp.viewOnly && !prPreview
      ? `<div class="wave-viewonly-note">View-only: ${esc(effectiveResp.viewOnlyReason || 'this board cannot record a review for this project.')}</div>`
      : '';
  const demoBanner = effectiveResp.demo
    ? '<div class="wave-viewonly-note">Demo Mode: sample wave status card; actions are simulated.</div>'
    : '';
  const summary = waveFallbackSummary(payload, counts);

  return `<div class="wave-review">
    <section class="wave-status-card" data-wave-status-card="1">
      <div class="wave-status-header">
        <div class="wave-status-title">
          <strong>${esc(titleLabel)}</strong>
          <span class="mono wave-muted">${esc(payload.head?.ref || '')} @ ${waveShort(payload.head?.sha)}</span>
          ${prBadge}${statePill}
        </div>
        ${renderWaveHeadBar(effectiveResp)}
      </div>
      ${viewOnlyBanner}${demoBanner}
      <p class="wave-status-summary">${esc(summary)}</p>
      <div class="wave-status-badges">
        ${waveVerifyBadge(effectiveResp)}
        ${waveAdvBadge(effectiveResp)}
        ${waveWiringBadge(effectiveResp)}
        ${waveSinceBadge(effectiveResp)}
      </div>
      ${renderFocusCountsCard(payload, counts)}
      ${renderGuidedCta(effectiveResp, prPreview)}
      ${renderWaveDecisions(effectiveResp, vs, prPreview)}
    </section>
  </div>`;
}

// ---------------------------------------------------------------------------
// Data fetching & actions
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

function waveReviewIsTyping() {
  const el = document.activeElement;
  const root = document.getElementById('wave-review-root');
  if (!el || !root || typeof root.contains !== 'function' || !root.contains(el)) return false;
  return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT';
}

async function pollWaveReview({ force = false } = {}) {
  const wr = ui.waveReview;
  if (wr.loading && !force) return;
  wr.loading = true;
  wr.lastPollMs = Date.now();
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
  if (wr.pollSeq === seq && !wr.headPinned && resolveWaveHead() !== head) {
    wr.data = null;
    wr.error = '';
    await pollWaveReview({ force: true });
    return;
  }
  if (ui.activeView === 'wave-review' && !waveView().nitComposerOpen && !waveReviewIsTyping()) renderWaveReview();
}

async function postWaveReviewAction(route, fields) {
  const data = ui.waveReview.data;
  const payload = data?.payload;
  if (!payload?.head?.sha || !payload.wave) {
    showToast('Load a wave first: no wave preview head is shown.', true);
    return false;
  }
  if (wavePrPreview(data)) {
    showToast('This is a read-only PR preview: open Guided PR Review or GitHub to review.', true);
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
    // Storage can be disabled inside a host frame.
  }
  return postWaveReviewAction('approve', { reviewer: name });
}

function sendWaveFixes(summary = '') {
  const fields = { summary: String(summary || '').trim() };
  if (ui.waveReview.reviewer) fields.reviewer = ui.waveReview.reviewer;
  return postWaveReviewAction('request-fixes', fields);
}

// ---------------------------------------------------------------------------
// Delegated event wiring
// ---------------------------------------------------------------------------

async function handleWaveReviewClick(e) {
  const t = e.target?.closest ? e.target.closest('button, a') : null;
  if (!t || t.tagName === 'A') return;
  const vs = waveView();
  const ds = t.dataset || {};
  if (t.id === 'wave-btn-approve') {
    await approveWave(document.getElementById('wave-reviewer-input')?.value || '');
  } else if (t.id === 'wave-btn-send-fix') {
    await sendWaveFixes(document.getElementById('wave-fix-summary')?.value || '');
  } else if (t.id === 'wave-btn-defer-nit') {
    vs.nitComposerOpen = !vs.nitComposerOpen;
    renderWaveReview();
  } else if (ds.nitCancel) {
    vs.nitComposerOpen = false;
    renderWaveReview();
  } else if (ds.nitSubmit) {
    const text = String(document.getElementById('wave-nit-input')?.value || '').trim();
    if (!text) {
      showToast('Enter a nit note first.', true);
      return;
    }
    if (await deferWaveNit({ body: text })) {
      vs.nitComposerOpen = false;
      renderWaveReview();
    }
  }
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
  }
}

function wireWaveReviewRoot(root) {
  if (ui.waveReview.rootWired || !root?.addEventListener) return;
  ui.waveReview.rootWired = true;
  root.addEventListener('click', (e) => {
    void handleWaveReviewClick(e);
  });
  root.addEventListener('change', handleWaveReviewChange);
  root.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.target?.id !== 'wave-head-input') return;
    e.preventDefault?.();
    setWaveHead(e.target.value);
  });
}

function maybeRefreshWaveReview() {
  if (ui.activeView !== 'wave-review' || waveView().nitComposerOpen) return;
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
