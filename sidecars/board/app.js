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
 * Swarm Coordinator Frontend — 6-Gate Pipeline + Review Queue + Scorecard + Demo Mode
 */

const GATES = [
  {
    id: 1,
    short: '1. Plan',
    title: '1. Scope & Plan',
    hint: 'Developer reads the issue, ADRs, and review-pitfalls.md, lists numbered AC1..ACk, checks open-PR file locks for zero overlap, and awaits PLAN_APPROVED (or FAST_TRACK_APPROVED).',
  },
  {
    id: 2,
    short: '2. Red Tests',
    title: '2. Red Tests & Audit',
    hint: 'Developer writes failing behavioral tests covering AC1..ACk at public seams. An independent Test-Expert Reviewer runs tests blind within a 2-round circuit-breaker cap.',
  },
  {
    id: 3,
    short: '3. Build & CI',
    title: '3. Implement & Local CI',
    hint: 'Developer writes minimal production code, passes coord_cli.py verify-gate (project gate command + lock drift + test-deletion guard), and opens a silent Draft PR.',
  },
  {
    id: 4,
    short: '4. Adv / Bounce',
    title: '4. Adversarial & Bounce Loop',
    hint: 'Tier-safe opposite-family model audits the Draft PR (or delta-audits a post-Ready bounce fix) and tags findings with 5-bucket ORIGIN. Hard cap of 3 Draft rounds / 2 bounces.',
  },
  {
    id: 5,
    short: '5. 5m Settle',
    title: '5. Ready & 5m Bot Settle',
    hint: 'PR is Ready for human review. @pr-mgr assigns reviewers, enforces the mandatory 5-minute post-CI bot settle window, resolves verified bot threads, and watches for approval.',
  },
  {
    id: 6,
    short: '6. Merged',
    title: '6. Merged',
    hint: 'Squash-merged via @pr-mgr Fast-Drain (disjoint leaves first, shared contracts last), board synced to Done, and isolated git branch clone reaped.',
  },
];

const initialParams = new URLSearchParams(window.location.search);
const pageToken = initialParams.get('token') || '';

const ui = {
  selectedSwarmId: initialParams.get('swarmId') || '',
  demoMode: initialParams.get('demo') === '1' || initialParams.get('demo') === 'true',
  activeView: initialParams.get('view') === 'scorecard' ? 'scorecard' : 'pipeline',
  scorecardWindow: initialParams.get('window') === 'last20' ? 'last20' : 'all',
  workspaceUri: '',
  upNextExpanded: false,
  quotaExpanded: false,
  showAllMerged: false,
  demoCrossFamily: true,
  hideEmptyGates: window.innerWidth < 960,
  drawerIssue: null,
  drawerTranscriptWorker: '',
  controlsRenderedForKey: '',
  lastData: null,
  lastScorecard: null,
  lastEscalationKey: '',
};

const apiFetch = (url, opts = {}) => {
  if (window.sidecar?.fetch) return window.sidecar.fetch(url, opts);
  const headers = new Headers(opts.headers || {});
  if (opts.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (pageToken && !headers.has('X-Sidecar-Token')) {
    headers.set('X-Sidecar-Token', pageToken);
  }
  return fetch(url, { ...opts, headers });
};

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function tipAttr(title, body) {
  if (!body) return '';
  return `data-tip-title="${esc(title || '')}" data-tip="${esc(body)}"`;
}

function safeHref(url) {
  const raw = String(url ?? '').trim();
  return /^https?:\/\//i.test(raw) ? raw : '#';
}

function isFileUrl(url) {
  return /^file:\/\//i.test(String(url ?? '').trim());
}

function renderIssueRefLink({ issue, url, title = '', stopCard = true }) {
  const rawUrl = String(url ?? '').trim();
  const stopAttr = stopCard ? 'data-stop-card="1"' : '';
  if (isFileUrl(rawUrl)) {
    const detail = title
      ? `Click to open local ticket file for #${issue} in the host viewer: "${title}"`
      : `Click to open local ticket file for #${issue} in the host viewer.`;
    return `<button type="button" class="mono issue-link" data-open-file="${esc(rawUrl)}" ${stopAttr} ${tipAttr(
      `Local Ticket #${issue}`,
      detail
    )}>#${issue} 📄</button>`;
  }
  const detail = title
    ? `Click to open Issue #${issue} in a new tab: "${title}"`
    : `Click to open Issue #${issue} in a new tab.`;
  return `<a href="${esc(safeHref(rawUrl))}" target="_blank" rel="noopener noreferrer" class="mono issue-link" ${stopAttr} ${tipAttr(
    `Issue #${issue}`,
    detail
  )}>#${issue} ↗</a>`;
}

function currentWebBaseUrl() {
  return (
    ui.lastData?.repo?.webBaseUrl ||
    ui.lastScorecard?.repo?.webBaseUrl ||
    'https://github.com/local/repository'
  );
}

function syncUrlQuery() {
  try {
    const url = new URL(window.location.href);
    if (ui.demoMode) url.searchParams.set('demo', '1');
    else url.searchParams.delete('demo');
    if (ui.activeView === 'scorecard') url.searchParams.set('view', 'scorecard');
    else url.searchParams.delete('view');
    if (ui.scorecardWindow === 'last20') url.searchParams.set('window', 'last20');
    else url.searchParams.delete('window');
    if (ui.selectedSwarmId && !ui.demoMode) url.searchParams.set('swarmId', ui.selectedSwarmId);
    else url.searchParams.delete('swarmId');
    window.history.replaceState({}, '', url.toString());
  } catch {
    // ignore inside restricted iframes
  }
}

function linkifyRepoRefs(text, explicitBaseUrl = '') {
  const base = safeHref(explicitBaseUrl || currentWebBaseUrl());
  const safe = esc(text);
  if (base === '#') return safe;
  return safe
    .replace(
      /\bPR\s+#(\d+)\b/gi,
      `<a href="${esc(base)}/pull/$1" target="_blank" rel="noopener noreferrer" class="inline-gh-link" data-stop-card="1" data-tip-title="Pull Request #$1" data-tip="Click to open PR #$1 on GitHub in a new tab.">PR #$1 ↗</a>`
    )
    .replace(
      /(^|[\s(\[])#(\d{1,6})\b/g,
      `$1<a href="${esc(base)}/issues/$2" target="_blank" rel="noopener noreferrer" class="inline-gh-link" data-stop-card="1" data-tip-title="Issue #$2" data-tip="Click to open Issue #$2 on GitHub in a new tab.">#$2</a>`
    );
}

function explainWorkerRole(name) {
  const n = String(name || '');
  if (n.startsWith('dev-')) {
    return 'Ticket Developer: works in an isolated branch clone through Gate 1 (Plan), Gate 2 (Red Tests), Gate 3 (Implementation & verify-gate), and Gate 4 fixes.';
  }
  if (n.startsWith('test-rev-')) {
    return 'Independent Test-Expert Reviewer: runs failing tests blind in Gate 2 against AC1..ACk and the verbatim issue spec without seeing developer rationale.';
  }
  if (n.startsWith('adv-rev-') || n.startsWith('adv-rerev-')) {
    return 'Cross-Family Adversarial Reviewer: tier-safe opposite model family from the developer; audits Spec, Standards, and project invariants in Gate 4.';
  }
  if (n.startsWith('pr-mgr')) {
    return 'Standing PR-Manager Daemon: owns Gate 5 & 6 — enforces 5m post-CI bot settle, resolves verified bot threads, assigns reviewers, and Fast-Drain merges approved PRs.';
  }
  if (n.startsWith('monitor')) {
    return 'Standing Swarm Monitor Daemon: checks every 10 minutes for stalled workers or silent failures and wakes the single member who can unstick them.';
  }
  return `Swarm worker @${n}`;
}

function renderEpicPill(epic) {
  if (!epic) return '';
  const base = currentWebBaseUrl();
  const m = /^E#(\d+)$/.exec(epic);
  if (m) {
    const num = m[1];
    const epicHref = safeHref(`${base}/issues/${num}`);
    if (epicHref !== '#') {
      return `<a href="${esc(epicHref)}" target="_blank" rel="noopener noreferrer" class="pill mono" data-stop-card="1" ${tipAttr(
        `Parent Epic #${num}`,
        `Click to open Parent Epic #${num} on GitHub (also holds non-blocking Nit Collector batches when configured).`
      )}>${esc(epic)} ↗</a>`;
    }
  }
  return `<span class="pill" ${tipAttr(
    'Domain Area Label',
    `Issue label "${epic}" used for domain routing, review-pitfalls.md lookup, and file-lock grouping.`
  )}>${esc(epic)}</span>`;
}

function explainWorkerState(state, quotaError, errorReason = '') {
  if (state === 'error') {
    return errorReason
      ? `Halted on runtime/API error: ${errorReason}`
      : 'Halted on a runtime or model API error. Open chat or click Wake Coordinator / Revive to recover.';
  }
  if (quotaError) {
    return errorReason
      ? `Hit a 429/503 quota or capacity error: ${errorReason}`
      : 'Hit a 429/503 quota or capacity error on its last turn. Coordinator or Swap Model can move it to a healthy fallback pool.';
  }
  if (state === 'working') {
    return 'Actively executing a model turn or tool call right now.';
  }
  if (state === 'waiting') {
    return 'Asleep on the swarm board (swarm_wait). Consumes zero tokens until @mentioned or woken by cron.';
  }
  if (state === 'stalled' || state === 'stopped') {
    return 'Stopped or stalled (e.g. after a restart or transient abort). Click Revive / Pulse to resume.';
  }
  if (state === 'killed') {
    return 'Permanently reaped after completing its gate or PR merge (isolated workspace deleted).';
  }
  return `Current runtime state: ${state || 'unknown'}`;
}

function explainSubPhase(sub) {
  const s = String(sub || '');
  if (!s) return '';
  if (s === 'WAITING_HUMAN_REVIEW') {
    return 'All CI checks passed, the 5-minute bot settle window finished, and cross-family Adversarial Review LGTM is recorded. Waiting for a human teammate to approve.';
  }
  if (s === 'READY_TO_MERGE') {
    return 'Review satisfied (human approval or solo-repo Adversarial LGTM), CI settled, CLEAN against base branch, and 0 unresolved threads. Ready for @pr-mgr Fast-Drain squash-merge!';
  }
  if (s.startsWith('WAITING_5M_BOT_SETTLE')) {
    return 'CI finished green; waiting out the mandatory 5-minute post-CI window so asynchronous review bots finish posting before @pr-mgr resolves threads or merges.';
  }
  if (s === 'WAITING_CI') {
    return 'CI presubmit checks are currently running on the latest commit.';
  }
  if (s === 'FAILING_CI') {
    return 'One or more CI checks failed on the latest commit. @pr-mgr reruns known flakes once or bounces real failures back to the developer.';
  }
  if (s === 'UNRESOLVED_BOT_THREADS') {
    return 'Automated review bot posted inline review comments that have not been resolved yet. @pr-mgr verifies fixes or bounces real bugs to dev.';
  }
  if (s === 'UNRESOLVED_HUMAN_THREADS' || s === 'CHANGES_REQUESTED_NEEDS_FIX') {
    return 'A human reviewer left unresolved comments or requested changes. Needs a developer fix commit plus a delta-scoped adversarial re-review.';
  }
  if (s === 'BOUNCE_FIX_NEEDS_ADV_REREVIEW' || s.includes('Needs adv re-review')) {
    return 'A post-Ready fix commit was pushed, and it still needs a delta-scoped cross-family Adversarial Review LGTM before returning to Gate 5.';
  }
  if (s.startsWith('CHANGES_REQUESTED_NEEDS_REREQUEST')) {
    return 'Bounce fix + Adversarial LGTM + 5m bot settle are all complete; @pr-mgr will re-request review from the human reviewer who asked for changes.';
  }
  if (s.startsWith('WAITING_REREVIEW')) {
    return 'Bounce fix passed adversarial re-review and human re-review has been requested.';
  }
  if (s === 'CONFLICTING_NEEDS_MAIN_MERGE') {
    return 'Branch has a merge conflict (DIRTY) with base branch. Developer needs to merge origin/main forward (pure main syncs preserve existing Adv LGTM).';
  }
  if (s === 'NEEDS_REVIEWER_REQUEST') {
    return 'PR flipped to Ready and needs @pr-mgr to request human reviewers.';
  }
  if (s === 'DRY_RUN_HOLD') {
    return 'Dry-run mode active (dry_run: true): PR passed review, CI settle, and thread checks, and is held before squash-merge.';
  }
  if (s === 'DRY_RUN_NO_REVIEWER_PING') {
    return 'Dry-run mode active (dry_run: true): skipping automated reviewer assignment so teammates are not notified during dry-run runs.';
  }
  if (s === 'READY_FOR_MANUAL_MERGE') {
    return 'Auto-merge disabled (auto_merge: false): PR passed review, CI settle, and thread checks, and is ready for manual merge.';
  }
  if (s.startsWith('ADV_LOOP_CAP_REACHED')) {
    return 'Hit the anti-whack-a-mole adversarial review round cap. Worker ping-pong is halted for Coordinator refereeing.';
  }
  if (s.includes('Fast-Track')) {
    return 'Pure docs/config/chore ticket approved for Fast-Track: skipped Gate 2 red-test ceremony straight to Gate 3 verify-gate.';
  }
  if (s.includes('Auditing red tests')) {
    return 'Independent Test-Expert Reviewer is running failing behavioral tests blind against AC1..ACk and the verbatim issue spec.';
  }
  if (s.includes('Writing red tests') || s.includes('Fixing red tests')) {
    return 'Developer is authoring failing behavioral tests at public interface seams before writing implementation code.';
  }
  if (s.includes('Auditing') || s.includes('Re-reviewing')) {
    return 'Cross-family Adversarial Reviewer (opposite model family from developer) is auditing the PR diff against Spec, Standards, and project invariants.';
  }
  return `Current ticket sub-stage: ${s}`;
}

function formatSettleShortLabel(sec) {
  const s = Math.max(0, Math.trunc(Number(sec ?? 300)));
  if (s <= 0) return '';
  if (s % 60 === 0) return `${s / 60}m`;
  return `${s}s`;
}

function getGatesForRepo(settleSec = ui.lastData?.repo?.settleSeconds ?? 300) {
  const s = Math.max(0, Math.trunc(Number(settleSec ?? 300)));
  const dur = formatSettleShortLabel(s);
  return GATES.map((g) => {
    if (g.id !== 5) return g;
    if (s <= 0) {
      return {
        ...g,
        short: '5. Ready',
        title: '5. Ready & Merge',
        hint: 'PR is Ready for human review and merge (post-CI bot settle disabled: settle_seconds=0). @pr-mgr assigns reviewers, resolves verified bot threads, and watches for approval.',
      };
    }
    return {
      ...g,
      short: `5. ${dur} Settle`,
      title: `5. Ready & ${dur} Bot Settle`,
      hint: `PR is Ready for human review. @pr-mgr assigns reviewers, enforces the mandatory ${dur} post-CI bot settle window, resolves verified bot threads, and watches for approval.`,
    };
  });
}

const tipState = { x: -1, y: -1, visible: false, timer: null, currentKey: '' };

function positionTooltip(tipEl, clientX, clientY) {
  const pad = 10;
  const offset = 14;
  const rect = tipEl.getBoundingClientRect();
  let left = clientX + offset;
  let top = clientY + offset;
  if (left + rect.width + pad > window.innerWidth) {
    left = Math.max(pad, window.innerWidth - rect.width - pad);
  }
  if (top + rect.height + pad > window.innerHeight) {
    top = Math.max(pad, clientY - rect.height - 12);
  }
  tipEl.style.left = `${Math.round(left)}px`;
  tipEl.style.top = `${Math.round(top)}px`;
}

function renderTooltipForTarget(target) {
  const tipEl = document.getElementById('floating-tooltip');
  if (!tipEl) return;
  if (!target) {
    clearTimeout(tipState.timer);
    tipState.visible = false;
    tipState.currentKey = '';
    tipEl.classList.add('hidden');
    return;
  }
  const title = target.getAttribute('data-tip-title') || '';
  const body = target.getAttribute('data-tip') || '';
  if (!body) {
    tipEl.classList.add('hidden');
    tipState.visible = false;
    tipState.currentKey = '';
    return;
  }
  const key = `${title}||${body}`;
  const showNow = () => {
    if (tipState.currentKey !== key) {
      tipState.currentKey = key;
      tipEl.innerHTML =
        (title ? `<div class="floating-tip-title">${esc(title)}</div>` : '') +
        `<div class="floating-tip-body">${esc(body)}</div>`;
    }
    tipEl.classList.remove('hidden');
    tipState.visible = true;
    positionTooltip(tipEl, tipState.x, tipState.y);
  };

  if (tipState.visible) {
    showNow();
  } else {
    clearTimeout(tipState.timer);
    tipState.timer = setTimeout(showNow, 110);
  }
}

function syncTooltipAtPointer() {
  if (tipState.x < 0 || tipState.y < 0) return;
  const el = document.elementFromPoint(tipState.x, tipState.y);
  renderTooltipForTarget(el ? el.closest('[data-tip]') : null);
}

document.addEventListener('pointermove', (e) => {
  tipState.x = e.clientX;
  tipState.y = e.clientY;
  const target = e.target instanceof Element ? e.target.closest('[data-tip]') : null;
  renderTooltipForTarget(target);
});

document.addEventListener('pointerdown', () => renderTooltipForTarget(null));
document.addEventListener('scroll', () => syncTooltipAtPointer(), true);
window.addEventListener('blur', () => renderTooltipForTarget(null));
document.documentElement.addEventListener('mouseleave', () => {
  tipState.x = -1;
  tipState.y = -1;
  renderTooltipForTarget(null);
});

function showToast(msg, isError = false) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.style.borderColor = isError ? '#ef4444' : 'var(--primary, #3b82f6)';
  el.classList.remove('hidden');
  clearTimeout(window.__opsToastTimer);
  window.__opsToastTimer = setTimeout(() => el.classList.add('hidden'), 3800);
}

async function copyTextToClipboard(text) {
  if (!text) return false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to textarea copy inside sandboxed iframes
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function formatClock(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

function formatResetCountdown(iso) {
  if (!iso) return '';
  const diffMs = Date.parse(iso) - Date.now();
  if (!Number.isFinite(diffMs) || diffMs <= 0) return 'resetting';
  const mins = Math.floor(diffMs / 60000);
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

function openConversationInHost(convId) {
  if (!convId) return;
  if (ui.demoMode) {
    showToast(`[Demo Mode] Simulated jumping to conversation ${convId}.`);
    return;
  }
  if (window.sidecar?.ui?.toggleConversation) {
    window.sidecar.ui.toggleConversation(convId);
  } else {
    showToast(`Conversation ID: ${convId}`);
  }
}

function openFileInHost(fileUri) {
  if (!fileUri) return;
  if (ui.demoMode) {
    showToast(`[Demo Mode] Simulated opening ${fileUri} in file viewer.`);
    return;
  }
  if (window.sidecar?.ui?.toggleAuxPane) {
    window.sidecar.ui.toggleAuxPane({ tabType: 'fileView', uri: fileUri });
  } else {
    showToast(`File URI: ${fileUri}`);
  }
}

async function postOperatorAction(payload) {
  try {
    const swarmId = payload.swarmId || ui.lastData?.swarm?.id || '';
    const conversationId = payload.conversationId || window.sidecar?.conversationId || '';
    const workspaceUri = payload.workspaceUri || ui.workspaceUri || '';
    const res = await apiFetch('/api/action', {
      method: 'POST',
      body: JSON.stringify({ ...payload, swarmId, conversationId, workspaceUri, demo: ui.demoMode }),
    });
    const out = await res.json();
    if (!res.ok || out.ok === false) {
      showToast(out.error || `Request failed (${res.status})`, true);
      return false;
    }
    showToast(out.message || 'Action dispatched.');
    await pollAll();
    return true;
  } catch (err) {
    showToast(`Action error: ${err.message}`, true);
    return false;
  }
}

// ---------------------------------------------------------------------------
// Top Bar & View Switcher Wiring
// ---------------------------------------------------------------------------

function applyActiveView() {
  const isScorecard = ui.activeView === 'scorecard';
  document.getElementById('pipeline-view').classList.toggle('hidden', isScorecard);
  document.getElementById('scorecard-view').classList.toggle('hidden', !isScorecard);
  document.getElementById('hide-empty-wrap').classList.toggle('hidden', isScorecard);

  const tabPipe = document.getElementById('tab-pipeline');
  const tabScore = document.getElementById('tab-scorecard');
  tabPipe.classList.toggle('active', !isScorecard);
  tabPipe.setAttribute('aria-selected', String(!isScorecard));
  tabScore.classList.toggle('active', isScorecard);
  tabScore.setAttribute('aria-selected', String(isScorecard));

  syncUrlQuery();
  if (isScorecard) {
    void pollScorecard();
  } else {
    renderUpNextBar();
    renderReviewQueueBar();
    renderKanban();
  }
}

function syncDemoButtonState() {
  const btn = document.getElementById('btn-demo-toggle');
  if (!btn) return;
  const hasLiveSwarm = Boolean(ui.lastData?.swarm) && !ui.demoMode;
  btn.classList.toggle('hidden', hasLiveSwarm);
  btn.classList.toggle('btn-demo-active', ui.demoMode);
  btn.textContent = ui.demoMode ? '🎭 Exit Demo' : '🎭 Preview Demo';
}

function currentCrossFamilyEnabled(data = ui.lastData) {
  if (ui.demoMode) return Boolean(ui.demoCrossFamily);
  return data?.repo?.crossFamilyReview !== false;
}

function syncCrossModelButtonState(data = ui.lastData) {
  const btn = document.getElementById('btn-cross-model-toggle');
  if (!btn) return;
  const enabled = currentCrossFamilyEnabled(data);
  const floorPct = data?.repo?.minCrossFamilyQuotaPct ?? 15;
  btn.classList.toggle('btn-success', enabled);
  btn.classList.toggle('btn-warn', !enabled);
  btn.textContent = enabled ? '🔀 Cross-Model: ON' : '⚡ Cross-Model: OFF';
  btn.setAttribute(
    'data-tip-title',
    enabled
      ? 'Cross-Model Family Reviews: ON (Default)'
      : 'Cross-Model Family Reviews: OFF (Operator Override)'
  );
  btn.setAttribute(
    'data-tip',
    enabled
      ? `Gate 2 (test-rev) and Gate 4 (adv-rev) automatically route to an opposite model family (e.g. Claude ↔ Gemini) whenever opposite-family quota >= ${floorPct}%. Click to override OFF if conserving quota or racing a deadline.`
      : 'Operator override active (cross_family_review: false in .agents/coordinator/coordinator.local.json) — Coordinator may use same-family frontier reviewers to conserve scarce quota or meet a deadline. Click to re-enable Cross-Model.'
  );
}

function renderTelemetryStrip(data) {
  const strip = document.getElementById('telemetry-strip');
  if (!strip || !data) return;

  const pools = data.quotaPools || [];
  const daemons = data.daemons || [];
  const coordDaemon = daemons.find(
    (d) => d.name === 'coordinator' || d.name.startsWith('coordinator-')
  );
  const prMgr = daemons.find((d) => d.name.startsWith('pr-mgr'));
  const mon = daemons.find((d) => d.name.startsWith('monitor'));

  if (pools.length === 0 && daemons.length === 0) {
    strip.innerHTML = '';
    return;
  }

  // Group sub-pools by coarse vendor family (bottleneck min % shown on 1-line summary)
  const familyMap = new Map();
  for (const p of pools) {
    const fam = p.family || p.title || 'Model';
    if (!familyMap.has(fam)) {
      familyMap.set(fam, { family: fam, minPct: null, maxPct: null, items: [] });
    }
    const g = familyMap.get(fam);
    g.items.push(p);
    if (typeof p.pct === 'number') {
      g.minPct = g.minPct === null ? p.pct : Math.min(g.minPct, p.pct);
      g.maxPct = g.maxPct === null ? p.pct : Math.max(g.maxPct, p.pct);
    }
  }

  const summaryPills = [...familyMap.values()].map((g) => {
    const pct = g.minPct;
    const toneCls = pct === null ? '' : pct <= 10 ? 'low' : pct <= 25 ? 'warn' : '';
    const breakdown = g.items
      .map((it) => {
        const r = formatResetCountdown(it.resetTime);
        return `${it.title}: ${typeof it.pct === 'number' ? `${it.pct}%` : '—'}${r ? ` (resets ${r})` : ''}`;
      })
      .join(' · ');
    return `
      <span class="quota-pill ${toneCls}" ${tipAttr(`${g.family} Quota`, breakdown)}>
        <span class="quota-dot ${toneCls}"></span>
        <span>${esc(g.family)}</span>
        <strong class="mono">${pct !== null ? `${pct}%` : '—'}</strong>
      </span>
    `;
  });

  if (daemons.length > 0) {
    const hasDaemonErr = daemons.some((d) => d.state === 'error' || d.quotaError);
    const daemonDotCls = hasDaemonErr
      ? 'error'
      : daemons.some((d) => d.state === 'working')
      ? 'working'
      : 'waiting';
    summaryPills.push(`
      <span class="quota-pill ${hasDaemonErr ? 'low' : ''}" ${tipAttr(
        'Standing Swarm Daemons',
        daemons
          .map((d) => `@${d.name}: ${d.state} (${d.errorReason || d.activity})`)
          .join(' · ')
      )}>
        <span class="pulse-dot ${daemonDotCls}"></span>
        <span>Daemons</span>
        <strong class="mono">${daemons.length}</strong>
      </span>
    `);
  }

  const quotaCards = pools.map((p) => {
    const pct = typeof p.pct === 'number' ? p.pct : null;
    const fillCls =
      pct === null ? 'fill-good' : pct <= 10 ? 'fill-low' : pct <= 25 ? 'fill-warn' : 'fill-good';
    const resetTxt = formatResetCountdown(p.resetTime);
    const poolDesc =
      (p.hint || 'Dynamically discovered model quota pool.') +
      (pct !== null ? ` Remaining: ${pct}%.` : '') +
      (resetTxt ? ` Resets in ${resetTxt}.` : '');
    return `
      <div class="telemetry-card" ${tipAttr(p.title, poolDesc)}>
        <div class="telemetry-top">
          <span class="telemetry-label">${esc(p.title)}</span>
          <strong class="mono">${pct !== null ? `${pct}%` : '—'}${resetTxt ? ` · ${esc(resetTxt)}` : ''}</strong>
        </div>
        <div class="progress-track">
          <div class="progress-fill ${fillCls}" style="width: ${pct !== null ? Math.max(2, pct) : 0}%"></div>
        </div>
      </div>
    `;
  });

  const renderDaemonChip = (label, d) => {
    if (!d) return `<span style="color:var(--muted-foreground,#94a3b8)">${esc(label)}: off</span>`;
    const isErr = d.state === 'error' || d.quotaError;
    const dotCls = isErr ? 'error' : d.state;
    return `<button
      type="button"
      class="daemon-chip ${isErr ? 'error' : ''}"
      data-open-daemon-conv="${esc(d.conversationId || '')}"
      ${tipAttr(
        `@${d.name} (${d.model || 'inherit'})`,
        explainWorkerState(d.state, d.quotaError, d.errorReason || d.activity)
      )}
    ><span class="pulse-dot ${esc(dotCls)}"></span> ${esc(label)} (${esc(d.state)})</button>`;
  };

  const daemonHtml =
    daemons.length > 0
      ? `
    <div class="telemetry-card" ${tipAttr(
      'Standing Swarm Daemons',
      'Core control-plane agents: @coordinator orchestrates waves and gates; @pr-mgr handles Gate 5 bot-settle and merges; @monitor checks for stalled workers.'
    )}>
      <div class="telemetry-top">
        <span class="telemetry-label">Daemons</span>
        <span class="mono">${daemons.length} live</span>
      </div>
      <div style="margin-top:5px; font-size:12px; display:flex; flex-wrap:wrap; gap:6px; align-items:center;">
        ${renderDaemonChip('coord', coordDaemon)}
        ${renderDaemonChip('pr-mgr', prMgr)}
        ${renderDaemonChip('monitor', mon)}
      </div>
    </div>
  `
      : '';

  strip.innerHTML = `
    <div
      class="quota-summary-bar"
      data-toggle-quota="1"
      ${tipAttr(
        'Model Quota Summary (Click to Expand / Collapse)',
        `Showing bottleneck remaining quota per model family across ${pools.length} pool(s). Click to ${ui.quotaExpanded ? 'hide' : 'inspect'} individual sub-pools and reset timers.`
      )}
    >
      <div class="quota-summary-left">
        <span style="color:var(--muted-foreground,#94a3b8); font-weight:600;">Quota</span>
        ${summaryPills.join('')}
      </div>
      <span class="quota-expand-btn mono">${ui.quotaExpanded ? '▴ Hide pools' : `▾ ${pools.length} pools`}</span>
    </div>
    ${ui.quotaExpanded ? `<div class="telemetry-grid">${quotaCards.join('')}${daemonHtml}</div>` : ''}
  `;

  strip.querySelector('[data-toggle-quota]')?.addEventListener('click', () => {
    ui.quotaExpanded = !ui.quotaExpanded;
    renderTelemetryStrip(ui.lastData);
    syncTooltipAtPointer();
  });
  strip.querySelectorAll('[data-open-daemon-conv]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openConversationInHost(btn.getAttribute('data-open-daemon-conv'));
    });
  });
}

document.getElementById('tab-pipeline').addEventListener('click', () => {
  ui.activeView = 'pipeline';
  applyActiveView();
});

document.getElementById('tab-scorecard').addEventListener('click', () => {
  ui.activeView = 'scorecard';
  applyActiveView();
});

document.getElementById('btn-demo-toggle').addEventListener('click', async () => {
  ui.demoMode = !ui.demoMode;
  ui.drawerIssue = null;
  closeDrawer();
  syncDemoButtonState();
  syncUrlQuery();
  await pollAll();
  showToast(
    ui.demoMode
      ? 'Showcase Demo Mode enabled (acme-cloud/payment-router).'
      : 'Switched back to live local swarm discovery.'
  );
});

const hideEmptyEl = document.getElementById('hide-empty-gates');
hideEmptyEl.checked = ui.hideEmptyGates;
hideEmptyEl.addEventListener('change', () => {
  ui.hideEmptyGates = hideEmptyEl.checked;
  renderKanban();
});

document.getElementById('btn-cross-model-toggle')?.addEventListener('click', async () => {
  const nextEnabled = !currentCrossFamilyEnabled();
  if (ui.demoMode) {
    ui.demoCrossFamily = nextEnabled;
    syncCrossModelButtonState();
    showToast(
      nextEnabled
        ? '[Demo Mode] Cross-Model review policy ON.'
        : '[Demo Mode] Cross-Model review policy OFF (quota override).'
    );
    return;
  }
  await postOperatorAction({ action: 'set_cross_family', enabled: nextEnabled });
});

document.getElementById('swarm-select').addEventListener('change', (e) => {
  ui.selectedSwarmId = e.target.value;
  syncUrlQuery();
  void pollAll();
});

document.getElementById('btn-drain-ready')?.addEventListener('click', () => {
  postOperatorAction({ action: 'drain_ready_prs' });
});

document.getElementById('btn-rereview-bounced').addEventListener('click', () => {
  postOperatorAction({ action: 'rereview_all_bounced' });
});

document.getElementById('btn-revive').addEventListener('click', () => {
  postOperatorAction({ action: 'revive' });
});

document.getElementById('btn-sync-board').addEventListener('click', () => {
  showToast('Syncing Projects V2 board…');
  postOperatorAction({ action: 'sync_board' });
});

document.getElementById('btn-refresh').addEventListener('click', () => {
  showToast('Refreshing PRs, issues, quota pools, and worktrees…');
  postOperatorAction({ action: 'refresh' });
});

document.getElementById('global-directive-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = document.getElementById('global-directive-input');
  const text = input.value.trim();
  if (!text) return;
  const ok = await postOperatorAction({ action: 'directive', text });
  if (ok) input.value = '';
});

document.getElementById('drawer-backdrop').addEventListener('click', closeDrawer);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && ui.drawerIssue !== null) closeDrawer();
});

// ---------------------------------------------------------------------------
// Render Header Telemetry & Escalation Banner
// ---------------------------------------------------------------------------

function renderHeader(data) {
  syncDemoButtonState();
  syncCrossModelButtonState(data);

  const repoBadge = document.getElementById('repo-badge');
  const repoHref = safeHref(data.repo?.webBaseUrl);
  if (data.repo?.repoSlug && repoHref !== '#') {
    repoBadge.href = repoHref;
    repoBadge.textContent = `${data.repo.repoSlug} ↗`;
    repoBadge.setAttribute(
      'data-tip',
      `Target repository: ${data.repo.repoSlug} (${repoHref}). Click to open on GitHub.`
    );
    repoBadge.classList.remove('hidden');
  } else {
    repoBadge.classList.add('hidden');
  }

  const select = document.getElementById('swarm-select');
  const swarms = data.swarms || [];
  const desiredOptions = `${ui.demoMode ? 'demo' : 'live'}::` + swarms.map((s) => `${s.id}:${s.title}`).join('|');
  if (select.dataset.sig !== desiredOptions) {
    select.dataset.sig = desiredOptions;
    select.innerHTML = swarms.length
      ? swarms
          .map(
            (s) =>
              `<option value="${esc(s.id)}">${esc(s.title)} (${esc(s.shortId)})</option>`
          )
          .join('')
      : `<option value="">No active swarms</option>`;
  }
  if (data.swarm?.id && select.value !== data.swarm.id) {
    select.value = data.swarm.id;
  }

  const sub = document.getElementById('header-subtitle');
  const rerevBtn = document.getElementById('btn-rereview-bounced');
  const drainBtn = document.getElementById('btn-drain-ready');

  if (!data.swarm) {
    sub.textContent =
      'No active swarm or local board found yet. Start /coordinator or click 🎭 Demo Mode to preview.';
    rerevBtn.classList.add('hidden');
    drainBtn?.classList.add('hidden');
  } else {
    const wt = data.worktrees || { active: 0, safeToRemove: 0, dirty: 0 };
    const bounced = data.swarm.bouncedCount || 0;
    const needRerev = data.swarm.needsRereviewCount || 0;
    const readyMerge = data.swarm.readyToMergeCount || 0;
    const demoPrefix = data.demo ? '🎭 SHOWCASE DEMO · ' : '';
    const bounceSuffix = bounced > 0 ? ` · ↩ ${bounced} in bounce/re-review loop` : '';
    const readySuffix = readyMerge > 0 ? ` · ⚡ ${readyMerge} ready to merge` : '';
    sub.textContent = `${demoPrefix}${data.tickets.length} tickets · ${data.swarm.workingCount} working · ${data.swarm.waitingCount} waiting · ${data.swarm.reapedCount} reaped · ${wt.active} active clones (${wt.safeToRemove} orphan)${bounceSuffix}${readySuffix}`;

    if (readyMerge > 0 && drainBtn) {
      drainBtn.textContent = `⚡ Drain Ready PRs (${readyMerge})`;
      drainBtn.classList.remove('hidden');
    } else {
      drainBtn?.classList.add('hidden');
    }
    if (needRerev > 0) {
      rerevBtn.textContent = `🔍 Re-Review Bounced (${needRerev})`;
      rerevBtn.classList.remove('hidden');
    } else {
      rerevBtn.classList.add('hidden');
    }
  }

  // Compact 1-Line Collapsible Quota + Daemons Bar
  renderTelemetryStrip(data);

  // Escalation Banner (only re-render when escalation key changes so reply input is never wiped)
  const escBox = document.getElementById('escalation-container');
  const escKey = data.escalation?.key || '';
  if (!escKey) {
    escBox.classList.add('hidden');
    escBox.innerHTML = '';
    ui.lastEscalationKey = '';
  } else if (ui.lastEscalationKey !== escKey) {
    ui.lastEscalationKey = escKey;
    const isRuntimeErr = data.escalation.kind === 'runtime_error';
    const escConvId = String(data.escalation.conversationId || '').trim();
    escBox.classList.remove('hidden');
    escBox.innerHTML = `
      <div class="escalation-card ${isRuntimeErr ? 'runtime-error' : ''}">
        <div class="escalation-header">
          <span ${tipAttr(
            isRuntimeErr ? 'Runtime / Model API Error' : 'Operator Escalation',
            isRuntimeErr
              ? 'An orchestrator or worker turn aborted on a runtime or 429/503 model capacity error instead of parking cleanly.'
              : 'Surfaced when a ticket hits a real product/architecture fork, protected-resource guardrail, or anti-whack-a-mole loop cap.'
          )}>${isRuntimeErr ? '🚨 AGENT HALTED ON ERROR' : '⚠ NEEDS DECISION'} · ${esc(data.escalation.source)}</span>
          <div style="display:flex; align-items:center; gap:6px;">
            ${
              escConvId
                ? `<button type="button" id="btn-open-esc-chat" class="btn btn-xs btn-secondary" ${tipAttr(
                    'Open Halted Agent Chat',
                    'Jump directly to this agent conversation thread in the host window.'
                  )}>Open Chat</button>`
                : ''
            }
            <button type="button" id="btn-dismiss-esc" class="btn btn-xs btn-secondary" ${tipAttr(
              'Dismiss Notice',
              'Hide this escalation banner without sending a message.'
            )}>Dismiss</button>
          </div>
        </div>
        <div class="escalation-body">${linkifyRepoRefs(data.escalation.text)}</div>
        <form id="esc-reply-form" class="control-row">
          <input id="esc-reply-input" type="text" class="input-text" placeholder="${
            isRuntimeErr
              ? 'Optional recovery note (or click Wake Coordinator to resume)…'
              : 'Type decision or answer for Coordinator…'
          }" autocomplete="off" />
          <button type="submit" class="btn btn-primary btn-xs" ${tipAttr(
            isRuntimeErr ? 'Wake Coordinator' : 'Send Decision',
            isRuntimeErr
              ? 'Wake the Coordinator to recover the halted turn or switch fallback model pools.'
              : 'Send your answer to the Coordinator and clear this escalation banner.'
          )}>${isRuntimeErr ? 'Wake Coordinator' : 'Send Decision'}</button>
        </form>
      </div>
    `;
    escBox.querySelectorAll('[data-stop-card]').forEach((el) => {
      el.addEventListener('click', (e) => e.stopPropagation());
    });
    document.getElementById('btn-open-esc-chat')?.addEventListener('click', () => {
      openConversationInHost(escConvId);
    });
    document.getElementById('btn-dismiss-esc').addEventListener('click', () => {
      postOperatorAction({ action: 'dismiss_escalation', key: escKey });
    });
    document.getElementById('esc-reply-form').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const rawVal = document.getElementById('esc-reply-input').value.trim();
      const val =
        rawVal ||
        (isRuntimeErr
          ? 'Recover halted agent turn, switch off any 429/503 capacity-exhausted model slug, and resume active ticket gates.'
          : '');
      if (!val) return;
      await postOperatorAction({ action: 'directive', text: val, escalationKey: escKey });
    });
  }
  syncTooltipAtPointer();
}

// ---------------------------------------------------------------------------
// Gate 0 · Up Next Collapsible Backlog Queue
// ---------------------------------------------------------------------------

function renderUpNextBar() {
  const bar = document.getElementById('up-next-bar');
  if (!bar) return;
  const data = ui.lastData;
  const upNext = data?.upNext;
  if (
    !upNext?.loaded ||
    ui.activeView !== 'pipeline' ||
    (!upNext.boardWarning &&
      upNext.readyCount === 0 &&
      upNext.softReadyCount === 0 &&
      upNext.lockedFilesCount === 0)
  ) {
    bar.classList.add('hidden');
    bar.innerHTML = '';
    return;
  }

  const base = data?.repo?.webBaseUrl || currentWebBaseUrl();
  const disjointIds = Array.isArray(upNext.disjointReadyIds) ? upNext.disjointReadyIds : [];
  const caret = ui.upNextExpanded ? '▾' : '▸';
  const sourceLabel = String(upNext.backlogSource || data?.repo?.backlogSource || 'github');
  const warningHtml = upNext.boardWarning
    ? `<span class="pill pill-amber mono" ${tipAttr(
        'Backlog Adapter Notice',
        upNext.boardWarning
      )}>⚠ ${esc(upNext.boardWarning)}</span>`
    : '';

  const itemsHtml = ui.upNextExpanded
    ? `
      <div class="up-next-list">
        ${
          !(upNext.items || []).length
            ? `<div class="up-next-row"><span style="color:var(--muted-foreground,#94a3b8)">No unscheduled ready or soft-ready tickets outside active swarm gates (${upNext.lockedFilesCount} locked files across open PRs).</span></div>`
            : (upNext.items || [])
                .map((it) => {
                  const rowCls =
                    it.statusKind === 'warn_locked'
                      ? 'warn-lock'
                      : it.statusKind === 'soft_ready'
                      ? 'soft-ready'
                      : '';
                  const badgeCls =
                    it.statusKind === 'disjoint'
                      ? 'pill-green'
                      : it.statusKind === 'warn_locked'
                      ? 'pill-amber'
                      : 'pill-sky';
                  const lockTip =
                    it.statusKind === 'warn_locked' && it.mentionedLockedFiles?.length
                      ? `Mentions files currently touched by open PRs: ${it.mentionedLockedFiles
                          .map((m) => `${m.path} (${(m.prs || []).map((p) => `PR #${p}`).join(', ')})`)
                          .join('; ')}`
                      : it.statusKind === 'soft_ready'
                      ? `Blocked only by in-flight PR(s) ${(it.blockerOpenPrs || [])
                          .map((p) => `PR #${p}`)
                          .join(', ')} (blockers: ${(it.openBlockers || []).map((b) => `#${b}`).join(', ')}).`
                      : 'Zero mentioned files collide with in-flight open PR file locks — safe to dispatch immediately.';

                  const linkedPrBadges =
                    it.statusKind === 'warn_locked'
                      ? [...new Set((it.mentionedLockedFiles || []).flatMap((m) => m.prs || []))]
                      : it.statusKind === 'soft_ready'
                      ? it.blockerOpenPrs || []
                      : [];

                  return `
                    <div class="up-next-row ${rowCls}">
                      <div class="worker-line" style="flex-wrap:wrap; gap:6px;">
                        ${renderIssueRefLink({
                          issue: it.issue,
                          url: it.issueUrl || `${base}/issues/${it.issue}`,
                          title: it.title,
                        })}
                        ${
                          it.epic
                            ? `<a
                                href="${esc(safeHref(it.epicUrl || `${base}/issues/${it.epic}`))}"
                                target="_blank"
                                rel="noopener noreferrer"
                                class="pill mono"
                                data-stop-card="1"
                                ${tipAttr(`Parent Epic #${it.epic}`, `Open Parent Epic #${it.epic} on GitHub.`)}
                              >E#${it.epic} ↗</a>`
                            : ''
                        }
                        ${(it.areas || [])
                          .map(
                            (ar) =>
                              `<span class="pill mono" ${tipAttr(
                                'Domain Area',
                                `Label ${ar} scopes review-pitfalls.md rules and file-lock checks.`
                              )}>${esc(ar)}</span>`
                          )
                          .join('')}
                        <span style="font-weight:600">${esc(it.title)}</span>
                      </div>
                      <div class="worker-line" style="flex-wrap:wrap; gap:6px;">
                        <span class="pill mono ${badgeCls}" ${tipAttr('Gate 0 Conflict & Blocker Check', lockTip)}>${esc(
                          it.statusLabel
                        )}</span>
                        ${linkedPrBadges
                          .map(
                            (prNum) =>
                              `<a
                                href="${esc(safeHref(`${base}/pull/${prNum}`))}"
                                target="_blank"
                                rel="noopener noreferrer"
                                class="pill mono inline-gh-link"
                                data-stop-card="1"
                                ${tipAttr(`Open PR #${prNum}`, `Inspect open Pull Request #${prNum} on GitHub.`)}
                              >PR #${prNum} ↗</a>`
                          )
                          .join('')}
                        <button
                          type="button"
                          class="btn btn-secondary btn-xs"
                          data-dispatch-issue="${it.issue}"
                          data-stop-card="1"
                          ${tipAttr(
                            `Dispatch #${it.issue} to Gate 1`,
                            `Instruct Coordinator to verify file locks and spawn @dev-${it.issue} in Gate 1.`
                          )}
                        >Dispatch #${it.issue}</button>
                      </div>
                    </div>
                  `;
                })
                .join('')
        }
      </div>
    `
    : '';

  bar.classList.remove('hidden');
  bar.innerHTML = `
    <div class="review-queue-head">
      <button
        type="button"
        class="up-next-toggle-btn"
        data-toggle-up-next="1"
        aria-expanded="${String(ui.upNextExpanded)}"
        ${tipAttr(
          'Gate 0 · Up Next Backlog Strip',
          'Live backlog triage from coord_cli.py backlog --json (polled every 45s): checks ready and soft-ready issues against open-PR file locks before dispatch. Click to expand or collapse.'
        )}
      >
        <span class="mono">${caret}</span>
        <strong>Gate 0 · Up Next (${upNext.readyCount} ready · ${upNext.softReadyCount} soft-ready · ${upNext.lockedFilesCount} locked files)</strong>
        <span class="pill mono" ${tipAttr(
          'Active Backlog Adapter',
          `Tickets loaded via backlog_source: "${sourceLabel}".`
        )}>${esc(sourceLabel)}</span>
      </button>
      <div class="worker-line" style="flex-wrap:wrap; gap:6px;">
        ${warningHtml}
        ${
          disjointIds.length > 0
            ? `<button
                type="button"
                class="btn btn-primary btn-xs"
                data-dispatch-wave="1"
                data-stop-card="1"
                ${tipAttr(
                  'Dispatch Disjoint Wave',
                  `Dispatch ${disjointIds.map((n) => `#${n}`).join(', ')} into Gate 1 — zero mentioned file-lock overlaps with currently open PRs.`
                )}
              >▶ Dispatch Disjoint Wave (${disjointIds.length})</button>`
            : ''
        }
        <button
          type="button"
          class="btn btn-secondary btn-xs"
          data-toggle-up-next="1"
          ${tipAttr('Toggle Gate 0 Queue', ui.upNextExpanded ? 'Collapse Gate 0 backlog rows.' : 'Expand Gate 0 backlog candidates.')}
        >${ui.upNextExpanded ? 'Hide' : 'Expand'}</button>
      </div>
    </div>
    ${itemsHtml}
  `;

  bar.querySelectorAll('[data-stop-card]').forEach((el) => {
    el.addEventListener('click', (e) => e.stopPropagation());
  });
  bar.querySelectorAll('[data-toggle-up-next]').forEach((btn) => {
    btn.addEventListener('click', () => {
      ui.upNextExpanded = !ui.upNextExpanded;
      renderUpNextBar();
    });
  });
  bar.querySelector('[data-dispatch-wave]')?.addEventListener('click', () => {
    postOperatorAction({ action: 'dispatch_wave', issues: disjointIds });
  });
  bar.querySelectorAll('[data-dispatch-issue]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const iss = Number(btn.getAttribute('data-dispatch-issue'));
      if (iss) postOperatorAction({ action: 'dispatch_issue', issue: iss });
    });
  });
  bar.querySelectorAll('[data-open-file]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openFileInHost(btn.getAttribute('data-open-file'));
    });
  });
}

// ---------------------------------------------------------------------------
// Gate 5 Human Review Queue Sorter & 1-Click Markdown Digest
// ---------------------------------------------------------------------------

function renderReviewQueueBar() {
  const bar = document.getElementById('review-queue-bar');
  if (!bar) return;
  const data = ui.lastData;
  const queue = data?.reviewQueue || [];
  if (!queue.length || ui.activeView !== 'pipeline') {
    bar.classList.add('hidden');
    bar.innerHTML = '';
    return;
  }

  bar.classList.remove('hidden');
  bar.innerHTML = `
    <div class="review-queue-head">
      <div class="worker-line">
        <strong ${tipAttr(
          'Gate 5 Human Review & Merge Queue',
          'Orders Ready PRs from fastest zero-conflict leaf unblockers (drain first) to shared-contract PRs (drain last) and PRs still in 5m bot settle.'
        )}>Gate 5 Human Review Queue (${queue.length})</strong>
        <span style="font-size:12px; color:var(--muted-foreground,#94a3b8)">Ordered: Ready Leaves → Review Leaves → Shared Contracts → Overlaps / Settling</span>
      </div>
      <button
        type="button"
        id="btn-copy-review-digest"
        class="btn btn-secondary btn-xs"
        ${tipAttr(
          'Copy Markdown Review Checklist',
          'Copy a ranked Markdown checklist of all Gate 5 Ready PRs with GitHub links, tier tags, and Adversarial LGTM status.'
        )}
      >📋 Copy Review Digest</button>
    </div>
    <div class="review-queue-items">
      ${queue
        .map((q) => {
          const pillCls =
            q.tier === 'READY_LEAF'
              ? 'pill-green'
              : q.tier === 'REVIEW_LEAF'
              ? 'pill-sky'
              : q.tier === 'SHARED_CONTRACT'
              ? 'pill-amber'
              : '';
          return `
            <div class="review-queue-item" data-rq-issue="${q.issue}" ${tipAttr(
              `${q.tierLabel} · PR #${q.prNumber}`,
              `${q.title} (#${q.issue}) — Click item to inspect in Peek Drawer, or click PR #${q.prNumber} ↗ to open on GitHub.`
            )}>
              <span class="pill mono ${pillCls}">${esc(q.tierLabel)}</span>
              <a
                href="${esc(safeHref(q.url))}"
                target="_blank"
                rel="noopener noreferrer"
                class="mono inline-gh-link"
                data-stop-card="1"
              >PR #${q.prNumber} ↗</a>
              <span style="max-width:240px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${esc(q.title)}</span>
              ${
                q.ciSettled5m
                  ? `<span class="mono" style="color:#34d399">Settled ✓</span>`
                  : `<span class="mono" style="color:#fbbf24">${formatClock(q.settleRemaining)}</span>`
              }
            </div>
          `;
        })
        .join('')}
    </div>
  `;

  bar.querySelectorAll('[data-stop-card]').forEach((el) => {
    el.addEventListener('click', (e) => e.stopPropagation());
  });
  bar.querySelectorAll('[data-rq-issue]').forEach((el) => {
    el.addEventListener('click', () => openDrawer(Number(el.getAttribute('data-rq-issue'))));
  });
  document.getElementById('btn-copy-review-digest')?.addEventListener('click', async () => {
    const md = ui.lastData?.reviewDigestMarkdown || '';
    const ok = await copyTextToClipboard(md);
    showToast(
      ok
        ? 'Copied Gate 5 Markdown review digest to clipboard.'
        : 'Clipboard access blocked in this iframe.',
      !ok
    );
  });
}

// ---------------------------------------------------------------------------
// Render 6-Gate Kanban Pipeline
// ---------------------------------------------------------------------------

function prChecksBadge(pr) {
  if (!pr) return '';
  if (pr.failingCount > 0) {
    return `<span class="pill pill-red" ${tipAttr(
      `Failing CI Checks on PR #${pr.number}`,
      `Failing on head ${pr.headOid}: ${pr.failingChecks.join(', ')}`
    )}>✗ ${pr.failingCount} failing</span>`;
  }
  if (pr.pendingCount > 0) {
    return `<span class="pill pill-amber" ${tipAttr(
      `Running CI Checks on PR #${pr.number}`,
      `${pr.pendingCount} CI check(s) still running on commit ${pr.headOid} (${pr.passingCount} passed so far).`
    )}>⏳ ${pr.pendingCount} pending</span>`;
  }
  if (pr.passingCount > 0) {
    return `<span class="pill pill-green" ${tipAttr(
      `All CI Checks Green on PR #${pr.number}`,
      `All ${pr.passingCount} CI checks passed on head commit ${pr.headOid}.`
    )}>✓ ${pr.passingCount} checks</span>`;
  }
  return '';
}

function renderReviewLoopBanner(t, includeActions = true) {
  const rl = t.reviewLoop;
  if (!rl) return '';
  const pr = t.pr;
  const sevCls =
    rl.severity === 'red' ? 'bounce-red' : rl.severity === 'violet' ? 'bounce-sky' : 'bounce-amber';
  let ctaHtml = '';
  if (includeActions && rl.cta === 'rerun_adversarial') {
    ctaHtml = `<button type="button" class="btn btn-warn btn-xs" data-rerun-adv="${t.issue}" data-pr-num="${pr?.number || ''}" data-head-oid="${esc(pr?.headOid || '')}" ${tipAttr(
      'Dispatch Delta Re-Review',
      `Instruct Coordinator to run a delta-scoped cross-family Adversarial Review on head ${pr?.headOid || 'HEAD'} so #${t.issue} can return to Gate 5.`
    )}>🔍 Send to Re-Review</button>`;
  } else if (includeActions && rl.cta === 'bounce_to_dev') {
    ctaHtml = `<button type="button" class="btn btn-warn btn-xs" data-bounce-dev="${t.issue}" data-pr-num="${pr?.number || ''}" data-head-oid="${esc(pr?.headOid || '')}" ${tipAttr(
      'Bounce PR to Developer',
      `Wake @dev-${t.issue} to fix the review findings on PR #${pr?.number || ''}, push a commit, and run delta adversarial re-review.`
    )}>↩ Bounce to Dev</button>`;
  }
  return `
    <div class="bounce-box ${sevCls}" ${tipAttr('PR Review / Re-Review Loop', rl.detail || rl.headline)}>
      <div class="bounce-headline">
        <span>${esc(rl.headline)}</span>
        ${ctaHtml}
      </div>
      ${rl.detail ? `<div class="bounce-detail">${esc(rl.detail)}</div>` : ''}
    </div>
  `;
}

function renderTicketCard(t) {
  const aw = t.activeWorker;
  const hasWorkerErr = aw?.state === 'error' || Boolean(aw?.quotaError);
  const dotCls = hasWorkerErr ? 'error' : aw?.state || 'waiting';
  const pr = t.pr;
  const rl = t.reviewLoop;
  const lg = t.loopGuard;
  const settleTotal = Number(ui.lastData?.repo?.settleSeconds ?? 300);
  const settlePct = pr
    ? settleTotal <= 0
      ? 100
      : Math.min(
          100,
          Math.max(0, Math.round(((settleTotal - pr.settleRemaining) / settleTotal) * 100))
        )
    : 0;
  const cardAccent = t.paused
    ? 'paused'
    : lg?.tripped || hasWorkerErr
    ? 'bounced-red'
    : rl?.needsBounceLoop
    ? rl.severity === 'red'
      ? 'bounced-red'
      : rl.severity === 'violet'
      ? 'bounced-sky'
      : 'bounced-amber'
    : '';

  const lgTipBody = lg
    ? `${lg.reason ? lg.reason + ' · ' : ''}Budgets used — Gate 2 Red-Test rounds: ${lg.testChangesRounds}/2 · Gate 4 Adv failure streak: ${lg.advFailureStreak}/${lg.advStreakCap} (${lg.advTotalRounds} total rounds) · Post-Ready bounces: ${lg.bounceCycles}/2.`
    : '';

  return `
    <article class="ticket-card ${cardAccent}" data-open-issue="${t.issue}">
      <div class="card-top">
        <div class="worker-line">
          ${renderIssueRefLink({ issue: t.issue, url: t.issueUrl, title: t.title })}
          ${renderEpicPill(t.epic)}
          ${
            t.fastTrack
              ? `<span class="pill pill-sky" ${tipAttr(
                  'Fast-Track Docs / Config Lane',
                  'Pure docs/config/chore change with zero behavioral seams — skipped Gate 2 red-test audit.'
                )}>⚡ Fast-Track</span>`
              : ''
          }
          ${
            t.acCount > 0
              ? `<span class="pill mono" ${tipAttr(
                  'Acceptance Criteria Spec Trace',
                  `Gate 1 enumerated AC1..AC${t.acCount} for 1-to-1 verification in Gate 2.`
                )}>AC1..AC${t.acCount}</span>`
              : ''
          }
          ${
            t.paused
              ? `<span class="pill pill-amber" ${tipAttr(
                  'Ticket Paused by Operator',
                  `Coordinator will hold gate transitions on #${t.issue} until you click Resume.`
                )}>PAUSED</span>`
              : ''
          }
        </div>
        <div class="worker-line">
          ${
            pr
              ? `<a
                  href="${esc(safeHref(pr.url))}"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="pill mono"
                  data-stop-card="1"
                  ${tipAttr(
                    `${pr.isDraft ? 'Draft' : 'Ready'} Pull Request #${pr.number}`,
                    `Click to open PR #${pr.number} on GitHub (branch: ${pr.branch || '?'}, head: ${pr.headOid || '?'}).`
                  )}
                >${pr.isDraft ? 'Draft' : 'PR'} #${pr.number} ↗</a>`
              : ''
          }
          ${prChecksBadge(pr)}
        </div>
      </div>

      <h3 class="card-title" ${tipAttr(
        `Inspect Ticket #${t.issue}`,
        `Click anywhere on this card to open the Peek & Operator Controls drawer (live worker transcript tail, PR threads, timeline, and branch files).`
      )}>${esc(t.title)}</h3>

      ${
        aw
          ? `<div class="worker-line">
              <span class="pulse-dot ${esc(dotCls)}" ${tipAttr(
                `Worker Status: ${
                  aw.quotaError
                    ? '429/503 Quota or Capacity Error'
                    : aw.state === 'error'
                    ? 'Halted on Runtime Error'
                    : aw.state
                }`,
                explainWorkerState(aw.state, aw.quotaError, aw.errorReason)
              )}></span>
              <span class="mono" style="font-weight:600" ${tipAttr(
                `Assigned Agent: @${aw.name}`,
                explainWorkerRole(aw.name)
              )}>${esc(aw.name)}</span>
              <span class="pill" ${tipAttr(
                'Pinned Worker Model',
                `@${aw.name} is running on "${aw.model}". You can switch models live from Peek & Controls if a pool runs low.`
              )}>${esc(aw.model)}</span>
              <span style="color:var(--muted-foreground,#94a3b8)" ${tipAttr(
                'Worker Transcript Steps',
                `${aw.steps} step(s) recorded in @${aw.name}'s conversation log. Open Peek & Controls to read its live transcript tail.`
              )}>s${aw.steps}</span>
              ${
                aw.quotaError
                  ? `<span class="pill pill-red" ${tipAttr(
                      '429/503 Quota or Capacity Exhausted',
                      explainWorkerState(aw.state, true, aw.errorReason)
                    )}>429/503</span>`
                  : aw.state === 'error'
                  ? `<span class="pill pill-red" ${tipAttr(
                      'Worker Halted on Error',
                      explainWorkerState('error', false, aw.errorReason)
                    )}>⚠ Error</span>`
                  : ''
              }
            </div>`
          : ''
      }

      ${
        t.subPhase || lg?.badge || (t.bounceOrigins && t.bounceOrigins.length > 0) || t.humanEscape
          ? `<div class="worker-line">
              ${
                t.subPhase
                  ? `<span class="pill ${
                      t.subPhase.includes('FAILING') ||
                      t.subPhase.includes('BOUNCE') ||
                      t.subPhase.includes('Changes requested') ||
                      t.subPhase.includes('Bounced')
                        ? 'pill-red'
                        : t.subPhase.includes('Needs adv re-review') ||
                          t.subPhase.startsWith('DRY_RUN_') ||
                          t.subPhase === 'READY_FOR_MANUAL_MERGE'
                        ? 'pill-amber'
                        : t.gate === 4
                        ? 'pill-sky'
                        : 'pill-green'
                    }" ${tipAttr('Current Sub-Stage', explainSubPhase(t.subPhase))}>${esc(t.subPhase)}</span>`
                  : ''
              }
              ${
                lg?.badge
                  ? `<span class="pill mono ${lg.tripped ? 'pill-red' : lg.warn ? 'pill-amber' : ''}" ${tipAttr(
                      'Anti-Whack-a-Mole Loop Circuit Breaker',
                      lgTipBody
                    )}>${esc(lg.badge)}</span>`
                  : ''
              }
              ${(t.bounceOrigins || [])
                .map(
                  (orig) =>
                    `<span class="pill pill-amber mono" ${tipAttr(
                      '5-Bucket Bounce Origin',
                      `Tagged ORIGIN: ${orig} — tracked in ledger.jsonl for Scorecard repeat-pitfall detection.`
                    )}>ORIGIN: ${esc(orig)}</span>`
                )
                .join('')}
              ${
                t.humanEscape
                  ? `<span class="pill pill-red" ${tipAttr(
                      'Human Review Escape Recorded',
                      'A human reviewer requested changes after Adversarial Review posted LGTM — tracked in Scorecard Human Escape Rate.'
                    )}>Human Escape</span>`
                  : ''
              }
            </div>`
          : ''
      }

      ${
        lg?.tripped
          ? `
        <div class="bounce-box bounce-red" ${tipAttr('Circuit Breaker Tripped', lgTipBody)}>
          <div class="bounce-headline">
            <span>${esc(lg.badge || '🛑 Loop Circuit Breaker Tripped')}</span>
            <button type="button" class="btn btn-warn btn-xs" data-break-loop="${t.issue}" data-pr-num="${pr?.number || ''}" ${tipAttr(
              'Break Review Loop',
              'Stop worker ping-pong immediately: Coordinator referees once, routes non-P0 items to Nit Collector, and advances or escalates a single blocker.'
            )}>⏭ Break Loop</button>
          </div>
          <div class="bounce-detail">${esc(lg.reason || 'Reached hard iteration cap — halt worker ping-pong and referee once.')}</div>
        </div>
      `
          : ''
      }

      ${renderReviewLoopBanner(t, true)}

      ${
        t.gate === 5 && pr
          ? `
        <div class="settle-box">
          ${
            settleTotal > 0
              ? `<div class="telemetry-top" ${tipAttr(
                  `Mandatory ${formatSettleShortLabel(settleTotal)} Post-CI Bot Settle Guardrail`,
                  `After all CI checks turn green, @pr-mgr waits ${formatSettleShortLabel(settleTotal)} so asynchronous review bots finish posting inline threads before resolving comments or squash-merging.`
                )}>
                  <span style="color:#34d399; font-weight:500;">${esc(formatSettleShortLabel(settleTotal))} Bot Settle</span>
                  <span class="mono" style="color:#34d399; font-weight:600;">${
                    pr.failingCount > 0
                      ? 'Paused (CI failing)'
                      : pr.settleRemaining > 0
                      ? `${formatClock(pr.settleRemaining)} left`
                      : 'Settled ✓'
                  }</span>
                </div>
                <div class="progress-track">
                  <div class="progress-fill fill-good" style="width:${pr.failingCount > 0 ? 0 : settlePct}%"></div>
                </div>`
              : ''
          }
          <div style="margin-top:${settleTotal > 0 ? '5px' : '0'}; font-size:12px; color:var(--muted-foreground,#94a3b8)">
            <span ${tipAttr(
              'GitHub Human Review Decision',
              pr.approvedBy?.length
                ? `Approved on GitHub by @${pr.approvedBy.join(', @')}.`
                : pr.requestedReviewers?.length
                ? `Awaiting human review from @${pr.requestedReviewers.join(', @')}.`
                : `Current GitHub reviewDecision: ${pr.reviewDecision || 'PENDING'}.`
            )}>Decision: <strong>${esc(pr.reviewDecision || 'PENDING')}</strong></span>
            ${
              pr.advLgtmOnHead
                ? ` · <span style="color:#34d399" ${tipAttr(
                    'Cross-Family Adversarial LGTM Verified',
                    `Opposite-family Adversarial Reviewer posted LGTM matching current head commit ${pr.headOid}.`
                  )}>Adv LGTM ✓ (${esc(pr.headOid)})</span>`
                : pr.pureMainMergeSinceAdvLgtm
                ? ` · <span style="color:#34d399" ${tipAttr(
                    'Adversarial LGTM Preserved Across Main Sync',
                    `Only pure base-branch merge commits landed since Adv LGTM on ${pr.lastAdvReviewOid || '?'}; no fresh LLM re-review needed.`
                  )}>Adv LGTM ✓ (main sync)</span>`
                : ''
            }
            ${pr.approvedBy?.length ? ` · Approved: @${esc(pr.approvedBy.join(', @'))}` : ''}
          </div>
          <div style="margin-top:5px; display:flex; flex-wrap:wrap; gap:5px;">
            ${
              pr.mergeFastPath
                ? `<span class="pill pill-green" ${tipAttr(
                    pr.touchesSharedContract ? 'Fast Merge (Drain Last in Batch)' : 'Fast-Drain Merge Ready',
                    pr.touchesSharedContract
                      ? 'Zero overlapping changes on base branch (skips scratch trial-merge suite), but touches a shared contract file so @pr-mgr merges disjoint leaf PRs ahead of it.'
                      : 'Disjoint from base-branch advances since branch point — @pr-mgr skips the scratch trial-merge suite and squash-merges immediately once approved.'
                  )}>⚡ Fast Merge${pr.touchesSharedContract ? ' (merge last)' : ''}</span>`
                : pr.needsTrialMergeGate
                ? `<span class="pill pill-amber" ${tipAttr(
                    'Scratch Trial-Merge Gate Required',
                    'Base branch advanced on overlapping files or shared contracts since this branch diverged — @pr-mgr will run verify-gate in a disposable scratch worktree before squash-merging.'
                  )}>Trial Gate Needed</span>`
                : ''
            }
            ${
              pr.overlappingOpenPrs?.length
                ? `<span class="pill pill-amber" ${tipAttr(
                    'In-Flight Sibling PR File Overlap',
                    pr.overlappingOpenPrs.map((o) => `PR #${o.pr}: ${o.files.join(', ')}`).join(' · ')
                  )}>⚠ Shares files w/ PR ${pr.overlappingOpenPrs.map((o) => `#${o.pr}`).join(', ')}</span>`
                : ''
            }
          </div>
        </div>
      `
          : t.gate < 6 && !rl && ((aw?.activity && aw.activity !== 'Idle') || t.events?.length > 0)
          ? `<div class="activity-box mono" ${tipAttr(
              `Latest Step (${aw?.name || t.events?.[t.events.length - 1]?.agent || 'board'})`,
              (aw?.activity && aw.activity !== 'Idle' ? aw.activity : t.events?.[t.events.length - 1]?.text) || ''
            )}>${esc(
              (aw?.activity && aw.activity !== 'Idle' ? aw.activity : t.events?.[t.events.length - 1]?.text) || ''
            )}</div>`
          : ''
      }

      <div class="card-actions">
        <button type="button" class="btn btn-secondary btn-xs" data-open-issue="${t.issue}" ${tipAttr(
          'Open Peek & Operator Controls',
          `Slide open the detailed inspector for #${t.issue}: review status, worker transcripts, board timeline, branch files, and operator actions.`
        )}>Peek &amp; Controls</button>
        ${
          aw?.conversationId
            ? `<button type="button" class="btn btn-secondary btn-xs" data-chat-conv="${esc(aw.conversationId)}" ${tipAttr(
                `Open @${aw.name} Conversation`,
                `Jump directly to @${aw.name}'s chat session in the host window.`
              )}>Worker Chat</button>`
            : ''
        }
        ${
          t.gate < 6
            ? `<button
                type="button"
                class="btn ${t.paused ? 'btn-success' : 'btn-warn'} btn-xs"
                data-toggle-pause="${t.issue}"
                data-paused="${t.paused ? '1' : '0'}"
                ${tipAttr(
                  t.paused ? `Resume Ticket #${t.issue}` : `Pause Ticket #${t.issue}`,
                  t.paused
                    ? `Lift the operator hold on #${t.issue} and tell Coordinator to resume advancing gates.`
                    : `Hold gate transitions on #${t.issue} while letting all other parallel tickets continue.`
                )}
              >
                ${t.paused ? 'Resume' : 'Pause'}
              </button>`
            : ''
        }
      </div>
    </article>
  `;
}

function renderKanban() {
  const root = document.getElementById('kanban-root');
  if (!root || ui.activeView !== 'pipeline') return;
  const data = ui.lastData;
  if (!data || !data.swarm) {
    root.innerHTML = `<div class="empty-gate">No active Coordinator swarm found yet. Run <strong>/coordinator</strong> in chat, or <button type="button" class="btn btn-secondary btn-xs" data-enter-demo="1">🎭 Preview Showcase Wave</button></div>`;
    root.querySelector('[data-enter-demo]')?.addEventListener('click', () => {
      document.getElementById('btn-demo-toggle')?.click();
    });
    syncTooltipAtPointer();
    return;
  }

  const tickets = data.tickets || [];
  const expiredMergedCount = Number(data.swarm?.expiredMergedCount || 0);
  const retentionHours = Number(data.swarm?.mergedRetentionHours ?? data.repo?.mergedRetentionHours ?? 24);

  const activeGates = getGatesForRepo(data.repo?.settleSeconds);
  let cols = activeGates.map((g) => {
    const items = tickets.filter((t) => t.gate === g.id);
    if (g.id === 6) {
      items.sort((a, b) => (b.mergedAtMs || 0) - (a.mergedAtMs || 0) || b.issue - a.issue);
    }
    return { ...g, items };
  });

  if (ui.hideEmptyGates) {
    const activeNonEmpty = cols.filter((c) => c.id !== 6 && c.items.length > 0);
    if (activeNonEmpty.length > 0) {
      cols = activeNonEmpty;
    } else {
      const nonEmpty = cols.filter((c) => c.items.length > 0);
      if (nonEmpty.length > 0) cols = nonEmpty;
    }
  }

  root.innerHTML = `
    <div class="kanban-grid">
      ${cols
        .map((col) => {
          const isMergedCol = col.id === 6;
          const hiddenRecentCount =
            isMergedCol && !ui.showAllMerged && col.items.length > 5 ? col.items.length - 5 : 0;
          const visibleItems =
            isMergedCol && !ui.showAllMerged ? col.items.slice(0, 5) : col.items;
          return `
        <section class="gate-column">
          <div class="gate-header" ${tipAttr(col.title, col.hint)}>
            <span class="gate-title">${esc(col.title)}</span>
            <span class="gate-count mono" ${tipAttr(
              `${col.items.length} Ticket(s) in ${col.short}`,
              col.hint
            )}>${col.items.length}</span>
          </div>
          ${
            col.items.length === 0
              ? `<div class="empty-gate">No tickets in ${esc(col.short)}${
                  isMergedCol && expiredMergedCount > 0
                    ? ` (last ${retentionHours}h)`
                    : ''
                }</div>`
              : visibleItems.map(renderTicketCard).join('')
          }
          ${
            isMergedCol && col.items.length > 5
              ? `<button type="button" class="gate-footer-pill" data-toggle-merged-all="1">${
                  ui.showAllMerged
                    ? '▴ Show recent 5 only'
                    : `+${hiddenRecentCount} merged earlier (<${retentionHours}h) · Show all`
                }</button>`
              : ''
          }
          ${
            isMergedCol && expiredMergedCount > 0
              ? `<button type="button" class="gate-footer-pill" data-open-scorecard="1" ${tipAttr(
                  'Aged Off Pipeline Automatically',
                  `${expiredMergedCount} merged ticket(s) older than ${retentionHours}h were automatically cleared from the active Pipeline and preserved in the Scorecard ledger.`
                )}>✓ ${expiredMergedCount} aged &gt;${retentionHours}h → View Scorecard</button>`
              : ''
          }
        </section>
      `;
        })
        .join('')}
    </div>
  `;

  root.querySelector('[data-toggle-merged-all]')?.addEventListener('click', () => {
    ui.showAllMerged = !ui.showAllMerged;
    renderKanban();
  });

  root.querySelector('[data-open-scorecard]')?.addEventListener('click', () => {
    ui.activeView = 'scorecard';
    applyActiveView();
  });

  root.querySelectorAll('[data-stop-card]').forEach((el) => {
    el.addEventListener('click', (e) => {
      e.stopPropagation();
    });
  });

  root.querySelectorAll('[data-chat-conv]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openConversationInHost(btn.getAttribute('data-chat-conv'));
    });
  });

  root.querySelectorAll('[data-toggle-pause]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const issue = Number(btn.getAttribute('data-toggle-pause'));
      const isPaused = btn.getAttribute('data-paused') === '1';
      postOperatorAction({ action: isPaused ? 'resume_ticket' : 'pause_ticket', issue });
    });
  });

  root.querySelectorAll('[data-rerun-adv]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const issue = Number(btn.getAttribute('data-rerun-adv'));
      const prNumber = Number(btn.getAttribute('data-pr-num')) || undefined;
      const headOid = btn.getAttribute('data-head-oid') || undefined;
      postOperatorAction({ action: 'rerun_adversarial', issue, prNumber, headOid });
    });
  });

  root.querySelectorAll('[data-bounce-dev]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const issue = Number(btn.getAttribute('data-bounce-dev'));
      const prNumber = Number(btn.getAttribute('data-pr-num')) || undefined;
      const headOid = btn.getAttribute('data-head-oid') || undefined;
      postOperatorAction({ action: 'bounce_to_dev', issue, prNumber, headOid });
    });
  });

  root.querySelectorAll('[data-break-loop]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const issue = Number(btn.getAttribute('data-break-loop'));
      const prNumber = Number(btn.getAttribute('data-pr-num')) || undefined;
      postOperatorAction({ action: 'break_loop', issue, prNumber });
    });
  });

  root.querySelectorAll('[data-open-issue]').forEach((el) => {
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      openDrawer(Number(el.getAttribute('data-open-issue')));
    });
  });

  root.querySelectorAll('[data-open-file]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openFileInHost(btn.getAttribute('data-open-file'));
    });
  });

  syncTooltipAtPointer();
}

// ---------------------------------------------------------------------------
// Render Continuous-Improvement Scorecard View
// ---------------------------------------------------------------------------

function renderScorecard() {
  const root = document.getElementById('scorecard-root');
  if (!root || ui.activeView !== 'scorecard') return;
  const sc = ui.lastScorecard;
  if (!sc) {
    root.innerHTML = `<div class="empty-gate">Loading continuous-improvement ledger…</div>`;
    return;
  }

  const k = sc.kpis || {
    trackedTickets: 0,
    mergedTickets: 0,
    cleanPassRatePct: 100,
    bounceRatePct: 0,
    humanEscapeRatePct: 0,
    avgCycleMinutes: 0,
  };

  if (k.trackedTickets === 0) {
    root.innerHTML = `
      <div class="score-panel">
        <h2>No Outcome Ledger History Yet (${esc(sc.repo?.repoSlug || 'local')})</h2>
        <p style="margin:0; color:var(--muted-foreground,#94a3b8)">
          As tickets move across Gates 1–6, Swarm Coordinator records deduplicated gate durations, model pairings, 5-bucket bounce origins, and human review escapes in <span class="mono">ledger.jsonl</span>. Click <strong>🎭 Demo Mode</strong> above to explore a 14-ticket showcase scorecard.
        </p>
      </div>
    `;
    syncTooltipAtPointer();
    return;
  }

  const maxGateMin = Math.max(1, ...(sc.gateCycleTimes || []).map((g) => g.avgMinutes || 0));
  const maxOriginCount = Math.max(1, ...(sc.bounceOrigins || []).map((o) => o.count || 0));
  const webBase = sc.repo?.webBaseUrl || currentWebBaseUrl();
  const activeWindow = sc.window === 'last20' || ui.scorecardWindow === 'last20' ? 'last20' : 'all';
  const totalAllTime = Number(sc.totalTrackedAllTime ?? k.trackedTickets);

  const windowHeaderHtml = `
    <div class="review-queue-head">
      <div class="worker-line">
        <strong>Continuous-Improvement Flywheel (${esc(sc.repo?.repoSlug || sc.repoSlug || 'local')})</strong>
        <span style="font-size:12px; color:var(--muted-foreground,#94a3b8)">
          Showing ${activeWindow === 'last20' ? `last ${k.trackedTickets} of ${totalAllTime}` : `all ${k.trackedTickets}`} tracked tickets
        </span>
      </div>
      <div class="window-toggle" role="group" aria-label="Scorecard Rolling Window">
        <button
          type="button"
          class="btn btn-xs ${activeWindow === 'all' ? 'btn-primary' : 'btn-secondary'}"
          data-score-window="all"
          ${tipAttr('All-Time Ledger Window', 'Aggregate KPIs, model pairings, and domain bounce rates across every recorded ticket.')}
        >Window: All Time (${totalAllTime})</button>
        <button
          type="button"
          class="btn btn-xs ${activeWindow === 'last20' ? 'btn-primary' : 'btn-secondary'}"
          data-score-window="last20"
          ${tipAttr('Rolling Last 20 Tickets', 'Inspect recent flywheel velocity and escape rates over the latest 20 tickets.')}
        >Last 20 Tickets</button>
      </div>
    </div>
  `;

  const pitfallHtml = (sc.pitfallCandidates || []).length
    ? `
      <section class="score-panel">
        <div class="review-queue-head">
          <h2 ${tipAttr(
            '2+ Repeat-Pitfall Graduation Prompts',
            'Whenever 2 or more tickets in the same area:* share a bounce ORIGIN bucket, graduate the check into verify-gate / repository lint tests (preferred) or append a scoped rule to .agents/coordinator/review-pitfalls.md.'
          )}>🔁 Repeat-Pitfall Candidates (${sc.pitfallCandidates.length})</h2>
          <span style="font-size:12px; color:var(--muted-foreground,#94a3b8)">2+ recurring findings in the same domain → graduate to deterministic check or scoped pitfall rule</span>
        </div>
        ${sc.pitfallCandidates
          .map(
            (c, idx) => `
          <div class="pitfall-card">
            <div class="review-queue-head">
              <div class="worker-line">
                <span class="pill mono pill-amber">${esc(c.area)}</span>
                <span class="pill mono">ORIGIN: ${esc(c.origin)}</span>
                <span style="font-weight:600">${c.count} occurrences (${c.issues
                  .map((iss) => linkifyRepoRefs(`#${iss}`, webBase))
                  .join(', ')})</span>
              </div>
              <div class="worker-line">
                <button
                  type="button"
                  class="btn btn-secondary btn-xs"
                  data-copy-pitfall="${idx}"
                  ${tipAttr('Copy Markdown Bullet', 'Copy this guardrail rule to clipboard.')}
                >📋 Copy</button>
                <button
                  type="button"
                  class="btn btn-secondary btn-xs"
                  data-promote-pitfall="${idx}"
                  ${tipAttr(
                    'Append to .agents/coordinator/review-pitfalls.md',
                    `Secondary fallback: write this bullet under "## ${c.area}" in .agents/coordinator/review-pitfalls.md.`
                  )}
                >Append Pitfall Rule</button>
                <button
                  type="button"
                  class="btn btn-primary btn-xs"
                  data-graduate-pitfall="${idx}"
                  ${tipAttr(
                    'Graduate to Deterministic Check (verify-gate / repo lint)',
                    `Instruct Coordinator to turn this recurring ${c.area} [${c.origin}] pattern into an automated hygiene/lint test so CI catches it mechanically.`
                  )}
                >🛡 Graduate to Deterministic Check</button>
              </div>
            </div>
            <div class="mono" style="font-size:12px; color:var(--foreground,#f1f5f9)">- **[${esc(c.origin)}]** ${esc(c.suggestedRule)}</div>
          </div>
        `
          )
          .join('')}
      </section>
    `
    : '';

  const escapesList = sc.humanEscapes || [];
  const escapesHtml = escapesList.length
    ? `
      <section class="score-panel">
        <div class="review-queue-head">
          <h2 ${tipAttr(
            'Captured Human Review Escapes (human_escapes.jsonl)',
            'Concrete human reviewer findings caught in Gate 5 AFTER cross-family Adversarial Review posted LGTM — captured automatically on merge via coord_cli.py record-escape.'
          )}>🔬 Captured Human Review Escapes (${escapesList.filter((e) => !e.distilled).length} undistilled / ${escapesList.length} total)</h2>
          <span style="font-size:12px; color:var(--muted-foreground,#94a3b8)">Captured substance from <span class="mono">.agents/coordinator/runtime/human_escapes.jsonl</span></span>
        </div>
        ${escapesList
          .map((escItem, idx) => {
            const prNum = Number(escItem.pr || 0);
            const issNum = Number(escItem.issue || 0);
            const comments = Array.isArray(escItem.reviewer_comments) ? escItem.reviewer_comments : [];
            const fixFiles = Array.isArray(escItem.fix_files) ? escItem.fix_files : [];
            return `
              <div class="escape-card ${escItem.distilled ? 'distilled' : ''}">
                <div class="review-queue-head">
                  <div class="worker-line" style="flex-wrap:wrap; gap:6px;">
                    <a
                      href="${esc(safeHref(`${webBase}/pull/${prNum}`))}"
                      target="_blank"
                      rel="noopener noreferrer"
                      class="pill mono inline-gh-link"
                      data-stop-card="1"
                      ${tipAttr(`Pull Request #${prNum}`, `Open merged PR #${prNum} on GitHub.`)}
                    >PR #${prNum} ↗</a>
                    ${
                      issNum
                        ? renderIssueRefLink({
                            issue: issNum,
                            url: escItem.issue_url || `${webBase}/issues/${issNum}`,
                            title: escItem.title || '',
                          })
                        : ''
                    }
                    <span class="pill mono">${esc(escItem.area || 'unscoped')}</span>
                    <span class="pill mono" ${tipAttr(
                      'Builder → Adversarial Reviewer Family Pair',
                      `Dev model: ${escItem.dev_model || escItem.devFamily} · Adv model: ${escItem.adv_model || escItem.advFamily}`
                    )}>${esc(escItem.devFamily)} → ${esc(escItem.advFamily)}</span>
                    ${
                      (escItem.human_reviewers || []).length
                        ? `<span style="color:var(--muted-foreground,#94a3b8)">caught by @${esc(
                            escItem.human_reviewers.join(', @')
                          )}</span>`
                        : ''
                    }
                  </div>
                  <div class="worker-line">
                    ${
                      escItem.distilled
                        ? `<span class="pill pill-green mono" ${tipAttr(
                            'Already Distilled',
                            `Marked distilled via coord_cli.py escapes --mark-distilled ${prNum}.`
                          )}>Distilled ✓</span>`
                        : `<button
                            type="button"
                            class="btn btn-primary btn-xs"
                            data-distill-escape="${idx}"
                            ${tipAttr(
                              'Distill Escape into Lint / Scoped Pitfall',
                              `Instruct Coordinator to inspect PR #${prNum}'s captured reviewer comments, add a deterministic check or [${escItem.area || 'unscoped'}] pitfall rule, and mark PR #${prNum} distilled.`
                            )}
                          >🔬 Distill Escape → Lint / Pitfall</button>`
                    }
                  </div>
                </div>
                ${escItem.title ? `<div style="font-weight:600; font-size:12px;">${esc(escItem.title)}</div>` : ''}
                ${comments
                  .slice(0, 3)
                  .map(
                    (cm) => `
                  <div class="escape-comment">
                    <div class="mono" style="color:var(--muted-foreground,#94a3b8); margin-bottom:2px;">
                      @${esc(cm.author || 'reviewer')}${cm.path ? ` · ${esc(cm.path)}${cm.line ? `:${cm.line}` : ''}` : ''}
                    </div>
                    <div>${esc(cm.body || '')}</div>
                  </div>
                `
                  )
                  .join('')}
                ${
                  fixFiles.length
                    ? `<div class="mono" style="font-size:11px; color:var(--muted-foreground,#94a3b8)">Fixed files: ${esc(
                        fixFiles.join(', ')
                      )}</div>`
                    : ''
                }
              </div>
            `;
          })
          .join('')}
      </section>
    `
    : '';

  const pairingHtml = (sc.byModelPairing || []).length
    ? `
      <section class="score-panel">
        <h2 ${tipAttr(
          'Cross-Family Builder × Adversarial Pairing Matrix',
          'Measures how each Dev Family → Adversarial Family pairing performs on 1st-pass clean rate, bounce rate, adversarial rounds, and human review escapes.'
        )}>Cross-Family Pairing Matrix (<span class="mono">devFamily × advFamily</span>)</h2>
        <table class="score-table">
          <thead>
            <tr>
              <th>Dev → Adv Pairing</th>
              <th>Tickets</th>
              <th>1st-Pass Clean</th>
              <th>Bounce %</th>
              <th>Avg Adv Rnds</th>
              <th>Human Escapes</th>
            </tr>
          </thead>
          <tbody>
            ${(sc.byModelPairing || [])
              .map(
                (p) => `
              <tr>
                <td><strong class="mono">${esc(p.pairKey)}</strong></td>
                <td class="mono">${p.tickets} (${p.merged} merged)</td>
                <td class="mono" style="color:${p.cleanPassPct >= 70 ? '#34d399' : '#fbbf24'}">${p.cleanPassPct}%</td>
                <td class="mono">${p.bouncePct}%</td>
                <td class="mono">${p.avgAdvRounds}</td>
                <td class="mono" style="color:${p.humanEscapeCount > 0 ? '#f87171' : '#34d399'}">${p.humanEscapeCount} (${p.humanEscapePct}%)</td>
              </tr>
            `
              )
              .join('')}
          </tbody>
        </table>
      </section>
    `
    : '';

  root.innerHTML = `
    ${windowHeaderHtml}

    <section class="kpi-grid">
      <div class="kpi-card" ${tipAttr(
        'Tracked Tickets in Window',
        `Distinct issues in the ${activeWindow === 'last20' ? 'Last 20 Tickets' : 'All-Time'} window for ${sc.repoSlug || 'this repository'}.`
      )}>
        <div class="telemetry-label">Tracked Tickets</div>
        <div class="kpi-value mono">${k.trackedTickets}</div>
        <div class="kpi-sub">${k.mergedTickets} merged to base branch</div>
      </div>

      <div class="kpi-card" ${tipAttr(
        '1st-Pass Adversarial Clean Rate',
        'Percentage of Gate 4+ tickets that passed cross-family adversarial review on Round 1 with zero post-Ready bounces and zero human escapes.'
      )}>
        <div class="telemetry-label">1st-Pass Clean Rate</div>
        <div class="kpi-value mono" style="color:${k.cleanPassRatePct >= 70 ? '#34d399' : '#fbbf24'}">${k.cleanPassRatePct}%</div>
        <div class="kpi-sub">Bounce rate: ${k.bounceRatePct}%</div>
      </div>

      <div class="kpi-card" ${tipAttr(
        'Human Review Escape Rate',
        'Percentage of Ready/Merged PRs where a human reviewer requested changes AFTER cross-family Adversarial Review posted LGTM. Lower is better.'
      )}>
        <div class="telemetry-label">Human Review Escape Rate</div>
        <div class="kpi-value mono" style="color:${k.humanEscapeRatePct <= 15 ? '#34d399' : '#f87171'}">${k.humanEscapeRatePct}%</div>
        <div class="kpi-sub">Target: &lt;= 10% escape rate</div>
      </div>

      <div class="kpi-card" ${tipAttr(
        'Average End-to-End Gate Cycle Time',
        'Mean cumulative time across Gates 1–5 for merged tickets recorded in ledger.jsonl.'
      )}>
        <div class="telemetry-label">Avg Merged Cycle Time</div>
        <div class="kpi-value mono">${k.avgCycleMinutes > 0 ? `${k.avgCycleMinutes}m` : '—'}</div>
        <div class="kpi-sub">Across Gates 1–5</div>
      </div>

      <div class="kpi-card" ${tipAttr(
        'Worker Steps & 429 Quota Telemetry',
        'High-water worker tool steps and 429 quota hits preserved in ledger.jsonl even after ticket workers are reaped at Gate 6.'
      )}>
        <div class="telemetry-label">Avg Worker Steps</div>
        <div class="kpi-value mono">${k.avgWorkerSteps > 0 ? k.avgWorkerSteps : '—'}</div>
        <div class="kpi-sub" style="color:${k.totalQuota429s > 0 ? '#fbbf24' : 'inherit'}">429 quota hits: ${k.totalQuota429s || 0}</div>
      </div>
    </section>

    ${escapesHtml}
    ${pitfallHtml}
    ${pairingHtml}

    <div class="score-two-col">
      <section class="score-panel">
        <h2 ${tipAttr(
          'Average Duration per Gate',
          'Average minutes tickets spend inside each pipeline gate before advancing.'
        )}>Gate 1–5 Cycle-Time Breakdown</h2>
        ${(sc.gateCycleTimes || [])
          .map((g) => {
            const widthPct = g.avgMinutes > 0 ? Math.max(4, Math.round((g.avgMinutes / maxGateMin) * 100)) : 0;
            return `
              <div class="bar-row" ${tipAttr(g.label, `${g.sampleCount} recorded gate transition(s); average ${g.avgMinutes} minutes.`)}>
                <div class="bar-meta">
                  <span>${esc(g.label)}</span>
                  <span class="mono">${g.avgMinutes > 0 ? `${g.avgMinutes}m` : '—'} <span style="color:var(--muted-foreground,#94a3b8)">(n=${g.sampleCount})</span></span>
                </div>
                <div class="progress-track">
                  <div class="progress-fill fill-sky" style="width:${widthPct}%"></div>
                </div>
              </div>
            `;
          })
          .join('')}
      </section>

      <section class="score-panel">
        <h2 ${tipAttr(
          '5-Bucket Bounce Origin Taxonomy',
          'Root-cause classification tagged by Adversarial Reviewers (ORIGIN: SPEC | PLAN | WEAK_TESTS | CODE_BUG | INFRA).'
        )}>5-Bucket Bounce Origin Breakdown</h2>
        ${(sc.bounceOrigins || [])
          .map((b) => {
            const widthPct = b.count > 0 ? Math.max(4, Math.round((b.count / maxOriginCount) * 100)) : 0;
            const fillCls =
              b.origin === 'WEAK_TESTS' || b.origin === 'CODE_BUG' ? 'fill-warn' : 'fill-good';
            return `
              <div class="bar-row" ${tipAttr(`ORIGIN: ${b.origin}`, `${b.label}: ${b.count} ticket(s) (${b.pct}% of tagged bounce origins).`)}>
                <div class="bar-meta">
                  <span><span class="mono" style="font-weight:600">${esc(b.origin)}</span> · ${esc(b.label)}</span>
                  <span class="mono">${b.count} (${b.pct}%)</span>
                </div>
                <div class="progress-track">
                  <div class="progress-fill ${fillCls}" style="width:${widthPct}%"></div>
                </div>
              </div>
            `;
          })
          .join('')}
      </section>
    </div>

    <div class="score-two-col">
      <section class="score-panel">
        <h2 ${tipAttr(
          'Developer Model Family Telemetry',
          'Compares 1st-pass Gate 2 red-test rate, Gate 4 adversarial clean-pass rate, average adversarial rounds, and human review escape rate by builder model family.'
        )}>By Developer Model Family</h2>
        <table class="score-table">
          <thead>
            <tr>
              <th>Model Family</th>
              <th>Tickets</th>
              <th>Gate 2 Clean</th>
              <th>Gate 4 Clean</th>
              <th>Avg Adv Rnds</th>
              <th>Human Escape</th>
            </tr>
          </thead>
          <tbody>
            ${(sc.byModelFamily || [])
              .map(
                (f) => `
              <tr>
                <td><strong>${esc(f.family)}</strong></td>
                <td class="mono">${f.tickets} (${f.merged} merged)</td>
                <td class="mono">${f.gate2CleanPct}%</td>
                <td class="mono">${f.gate4CleanPct}%</td>
                <td class="mono">${f.avgAdvRounds}</td>
                <td class="mono" style="color:${f.humanEscapePct > 0 ? '#f87171' : '#34d399'}">${f.humanEscapePct}%</td>
              </tr>
            `
              )
              .join('')}
          </tbody>
        </table>
      </section>

      <section class="score-panel">
        <h2 ${tipAttr(
          'Domain Area Breakdown',
          'Identifies which codebase areas pass cleanly vs accumulate bounces or human review escapes.'
        )}>By Domain Area (<span class="mono">area:*</span>)</h2>
        <table class="score-table">
          <thead>
            <tr>
              <th>Area</th>
              <th>Tickets</th>
              <th>Clean Pass</th>
              <th>Bounce %</th>
              <th>Escapes</th>
              <th>Top Origin</th>
            </tr>
          </thead>
          <tbody>
            ${(sc.byArea || [])
              .map(
                (a) => `
              <tr>
                <td><span class="pill mono">${esc(a.area)}</span></td>
                <td class="mono">${a.tickets}</td>
                <td class="mono">${a.cleanPassPct}%</td>
                <td class="mono">${a.bouncePct}%</td>
                <td class="mono" style="color:${a.humanEscapeCount > 0 ? '#f87171' : 'inherit'}">${a.humanEscapeCount}</td>
                <td class="mono">${esc(a.topOrigin)}</td>
              </tr>
            `
              )
              .join('')}
          </tbody>
        </table>
      </section>
    </div>
  `;

  root.querySelectorAll('[data-stop-card]').forEach((el) => {
    el.addEventListener('click', (e) => e.stopPropagation());
  });
  root.querySelectorAll('[data-open-file]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openFileInHost(btn.getAttribute('data-open-file'));
    });
  });

  root.querySelectorAll('[data-score-window]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const nextWin = btn.getAttribute('data-score-window') === 'last20' ? 'last20' : 'all';
      if (ui.scorecardWindow === nextWin) return;
      ui.scorecardWindow = nextWin;
      syncUrlQuery();
      await pollScorecard();
    });
  });

  root.querySelectorAll('[data-copy-pitfall]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const idx = Number(btn.getAttribute('data-copy-pitfall'));
      const cand = sc.pitfallCandidates?.[idx];
      if (!cand) return;
      const line = `- **[${cand.origin}]** ${cand.suggestedRule}`;
      const ok = await copyTextToClipboard(line);
      showToast(ok ? 'Copied guardrail bullet to clipboard.' : 'Clipboard copy unavailable.', !ok);
    });
  });

  root.querySelectorAll('[data-promote-pitfall]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const idx = Number(btn.getAttribute('data-promote-pitfall'));
      const cand = sc.pitfallCandidates?.[idx];
      if (!cand) return;
      await postOperatorAction({
        action: 'promote_pitfall',
        key: cand.key,
        area: cand.area,
        origin: cand.origin,
        ruleText: cand.suggestedRule,
        issues: cand.issues,
      });
    });
  });

  root.querySelectorAll('[data-graduate-pitfall]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const idx = Number(btn.getAttribute('data-graduate-pitfall'));
      const cand = sc.pitfallCandidates?.[idx];
      if (!cand) return;
      await postOperatorAction({
        action: 'graduate_pitfall',
        key: cand.key,
        area: cand.area,
        origin: cand.origin,
        issues: cand.issues,
      });
    });
  });

  root.querySelectorAll('[data-distill-escape]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const idx = Number(btn.getAttribute('data-distill-escape'));
      const escItem = sc.humanEscapes?.[idx];
      if (!escItem) return;
      const firstBody = escItem.reviewer_comments?.[0]?.body || '';
      await postOperatorAction({
        action: 'distill_escape',
        pr: escItem.pr,
        issue: escItem.issue,
        area: escItem.area,
        summary: firstBody,
      });
    });
  });

  syncTooltipAtPointer();
}

// ---------------------------------------------------------------------------
// Slide-Over Peek & Operator Controls Drawer
// ---------------------------------------------------------------------------

function openDrawer(issue) {
  ui.drawerIssue = issue;
  ui.controlsRenderedForKey = '';
  const t = ui.lastData?.tickets?.find((x) => x.issue === issue);
  if (t) {
    const defWorker = t.workers.find((w) => !w.killed) || t.workers[t.workers.length - 1];
    ui.drawerTranscriptWorker = defWorker?.name || '';
  }
  document.getElementById('drawer-backdrop').classList.remove('hidden');
  document.getElementById('peek-drawer').classList.remove('hidden');
  renderDrawer();
}

function closeDrawer() {
  ui.drawerIssue = null;
  ui.controlsRenderedForKey = '';
  document.getElementById('drawer-backdrop').classList.add('hidden');
  document.getElementById('peek-drawer').classList.add('hidden');
  renderTooltipForTarget(null);
}

function renderDrawer() {
  if (ui.drawerIssue === null || !ui.lastData) return;
  const t = ui.lastData.tickets.find((x) => x.issue === ui.drawerIssue);
  if (!t) {
    closeDrawer();
    return;
  }

  const headerEl = document.getElementById('drawer-header');
  headerEl.innerHTML = `
    <div>
      <div class="worker-line">
        ${renderIssueRefLink({ issue: t.issue, url: t.issueUrl, title: t.title, stopCard: false })}
        ${renderEpicPill(t.epic)}
        ${
          t.fastTrack
            ? `<span class="pill pill-sky">⚡ Fast-Track</span>`
            : ''
        }
        ${
          t.acCount > 0
            ? `<span class="pill mono">AC1..AC${t.acCount}</span>`
            : ''
        }
        ${
          t.pr
            ? `<a
                href="${esc(safeHref(t.pr.url))}"
                target="_blank"
                rel="noopener noreferrer"
                class="pill mono"
                ${tipAttr(
                  `${t.pr.isDraft ? 'Draft' : 'Ready'} Pull Request #${t.pr.number}`,
                  `Click to open PR #${t.pr.number} on GitHub (branch: ${t.pr.branch || '?'}, head: ${t.pr.headOid || '?'}).`
                )}
              >${t.pr.isDraft ? 'Draft' : 'Ready'} PR #${t.pr.number} ↗</a>`
            : ''
        }
        ${prChecksBadge(t.pr)}
        ${
          t.paused
            ? `<span class="pill pill-amber" ${tipAttr(
                'Ticket Paused by Operator',
                `Gate transitions on #${t.issue} are paused until you click Resume Ticket.`
              )}>PAUSED</span>`
            : ''
        }
      </div>
      <h2 style="margin:6px 0 0; font-size:14px; font-weight:600;">${esc(t.title)}</h2>
    </div>
    <button type="button" id="btn-close-drawer" class="btn btn-secondary btn-xs" ${tipAttr(
      'Close Inspector',
      'Close the Peek & Operator Controls drawer (or press Esc).'
    )}>Close ✕</button>
  `;
  document.getElementById('btn-close-drawer').addEventListener('click', closeDrawer);
  headerEl.querySelectorAll('[data-open-file]').forEach((btn) => {
    btn.addEventListener('click', () => openFileInHost(btn.getAttribute('data-open-file')));
  });

  const liveWorkers = t.workers.filter((w) => !w.killed);
  const models = ui.lastData.availableModels || [];
  const controlsSig = `${ui.demoMode}|${t.issue}|${t.paused}|${t.gate}|${t.pr?.number || 0}|${t.pr?.isDraft}|${t.pr?.headOid || ''}|${t.reviewLoop?.kind || ''}|${t.loopGuard?.tripped ? 1 : 0}|${liveWorkers.map((w) => w.name).join(',')}|${models.length}`;
  const controlsEl = document.getElementById('drawer-controls');

  if (ui.controlsRenderedForKey !== controlsSig) {
    ui.controlsRenderedForKey = controlsSig;
    controlsEl.innerHTML = `
      <div style="font-size:12px; font-weight:600; color:var(--muted-foreground,#94a3b8); text-transform:uppercase;">Operator Controls · #${t.issue}</div>

      <div class="control-row">
        <button
          type="button"
          id="ctl-pause"
          class="btn ${t.paused ? 'btn-success' : 'btn-warn'} btn-xs"
          ${tipAttr(
            t.paused ? `Resume Ticket #${t.issue}` : `Pause Ticket #${t.issue}`,
            t.paused
              ? `Lift the operator hold on #${t.issue} and resume gate transitions.`
              : `Hold gate transitions on #${t.issue} while letting sibling tickets proceed.`
          )}
        >
          ${t.paused ? '▶ Resume Ticket' : '⏸ Pause Ticket'}
        </button>
        <button
          type="button"
          id="ctl-rerun-adv"
          class="btn ${t.reviewLoop?.kind === 'NEEDS_ADV_REREVIEW' ? 'btn-warn' : 'btn-secondary'} btn-xs"
          ${tipAttr(
            'Dispatch Cross-Family Adversarial Review',
            `Spawn or wake an opposite-family Adversarial Reviewer to audit PR #${t.pr?.number || '?'} on commit ${t.pr?.headOid || 'HEAD'}.`
          )}
        >
          🔍 ${t.reviewLoop?.kind === 'NEEDS_ADV_REREVIEW' ? 'Send Bounce Fix to Re-Review' : 'Re-Run Adversarial Review'}
        </button>
        ${
          t.reviewLoop?.cta === 'bounce_to_dev'
            ? `<button
                type="button"
                id="ctl-bounce-dev"
                class="btn btn-warn btn-xs"
                ${tipAttr(
                  'Bounce PR to Developer & Re-Review',
                  `Send review findings to @dev-${t.issue}, require verify-gate pass, and run delta adversarial re-review.`
                )}
              >↩ Bounce to Dev &amp; Re-Review</button>`
            : ''
        }
        ${
          t.gate === 2 || t.gate === 4 || t.loopGuard?.tripped || t.loopGuard?.warn
            ? `<button
                type="button"
                id="ctl-break-loop"
                class="btn ${t.loopGuard?.tripped ? 'btn-warn' : 'btn-secondary'} btn-xs"
                ${tipAttr(
                  'Break Dev / Review Loop',
                  'Stop worker ping-pong immediately, log non-P0 items via append-nits, and either advance to the next gate or surface the single P0 decision.'
                )}
              >⏭ Break Loop → Nit &amp; Advance</button>`
            : ''
        }
        ${
          t.gate <= 2
            ? `<button
                type="button"
                id="ctl-plan-of-3"
                class="btn btn-secondary btn-xs"
                ${tipAttr(
                  'Best-of-3 Architecture Plan (Pro Pool)',
                  'Run 3 parallel read-only candidate plans (Minimal-Seam, Failure-Mode, Testability) + blind hybrid-grafting judge.'
                )}
              >🎲 Plan-of-3</button>
               <button
                type="button"
                id="ctl-ui-variants"
                class="btn btn-secondary btn-xs"
                ${tipAttr(
                  '3 Switchable UI Prototypes',
                  `Build 3 structurally distinct ?variant=A|B|C UI layouts on throwaway branch prototype/${t.issue}-variants so you can pick before TDD.`
                )}
              >🎨 UI Variants (3)</button>`
            : ''
        }
        ${
          t.pr && t.pr.isDraft
            ? `<button
                type="button"
                id="ctl-flip-ready"
                class="btn btn-success btn-xs"
                ${tipAttr(
                  'Flip Draft PR Ready for Review',
                  `Mark Draft PR #${t.pr.number} Ready on GitHub and hand it off to @pr-mgr (Gate 5).`
                )}
              >🚀 Flip Ready → pr-mgr</button>`
            : ''
        }
      </div>

      ${
        liveWorkers.length > 0
          ? `
        <div class="control-row">
          <select
            id="ctl-swap-worker"
            class="select-compact"
            ${tipAttr('Select Ticket Worker', 'Choose which active worker on this ticket to switch to another model.')}
          >
            ${liveWorkers.map((w) => `<option value="${esc(w.name)}">@${esc(w.name)} (${esc(w.model)})</option>`).join('')}
          </select>
          <select
            id="ctl-swap-model"
            class="select-compact"
            ${tipAttr('Select Target Model & Remaining Quota', 'Choose a model pool with healthy remaining quota headroom.')}
          >
            ${models
              .map(
                (m) =>
                  `<option value="${esc(m.slug)}">${esc(m.label)}${m.pct !== null ? ` (${m.pct}%)` : ''}</option>`
              )
              .join('')}
          </select>
          <button
            type="button"
            id="ctl-swap-btn"
            class="btn btn-secondary btn-xs"
            ${tipAttr(
              'Hot-Swap Worker Model',
              'Switch the selected waiting worker to the chosen model while keeping its full conversation history.'
            )}
          >Swap Model</button>
        </div>
      `
          : ''
      }

      <form id="ctl-ticket-directive" class="control-row">
        <input
          id="ctl-ticket-input"
          type="text"
          class="input-text"
          placeholder="Send instruction scoped to #${t.issue}…"
          autocomplete="off"
          ${tipAttr(
            `Scoped Directive for #${t.issue}`,
            `Send an instruction tagged [#${t.issue}] directly to the Coordinator.`
          )}
        />
        <button
          type="submit"
          class="btn btn-primary btn-xs"
          ${tipAttr('Send Ticket Directive', `Dispatch this [#${t.issue}]-scoped instruction to Coordinator.`)}
        >Send to Coordinator</button>
      </form>
    `;

    document.getElementById('ctl-pause')?.addEventListener('click', () => {
      postOperatorAction({ action: t.paused ? 'resume_ticket' : 'pause_ticket', issue: t.issue });
    });
    document.getElementById('ctl-rerun-adv')?.addEventListener('click', () => {
      postOperatorAction({
        action: 'rerun_adversarial',
        issue: t.issue,
        prNumber: t.pr?.number,
        headOid: t.pr?.headOid,
      });
    });
    document.getElementById('ctl-bounce-dev')?.addEventListener('click', () => {
      postOperatorAction({
        action: 'bounce_to_dev',
        issue: t.issue,
        prNumber: t.pr?.number,
        headOid: t.pr?.headOid,
      });
    });
    document.getElementById('ctl-break-loop')?.addEventListener('click', () => {
      postOperatorAction({
        action: 'break_loop',
        issue: t.issue,
        prNumber: t.pr?.number,
      });
    });
    document.getElementById('ctl-plan-of-3')?.addEventListener('click', () => {
      postOperatorAction({ action: 'plan_of_3', issue: t.issue });
    });
    document.getElementById('ctl-ui-variants')?.addEventListener('click', () => {
      postOperatorAction({ action: 'ui_variants', issue: t.issue });
    });
    document.getElementById('ctl-flip-ready')?.addEventListener('click', () => {
      postOperatorAction({ action: 'flip_ready', issue: t.issue, prNumber: t.pr?.number });
    });
    document.getElementById('ctl-swap-btn')?.addEventListener('click', () => {
      const worker = document.getElementById('ctl-swap-worker').value;
      const model = document.getElementById('ctl-swap-model').value;
      postOperatorAction({ action: 'swap_model', issue: t.issue, worker, model });
    });
    document.getElementById('ctl-ticket-directive')?.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const inp = document.getElementById('ctl-ticket-input');
      const text = inp.value.trim();
      if (!text) return;
      const ok = await postOperatorAction({ action: 'directive', issue: t.issue, text });
      if (ok) inp.value = '';
    });
  }

  if (!t.workers.some((w) => w.name === ui.drawerTranscriptWorker)) {
    ui.drawerTranscriptWorker = (t.workers.find((w) => !w.killed) || t.workers[0])?.name || '';
  }
  const selectedWorkerObj = t.workers.find((w) => w.name === ui.drawerTranscriptWorker) || null;

  const pr = t.pr;
  const prReviewSectionHtml = pr
    ? `
    <div class="section-heading">PR Review &amp; Re-Review Loop (PR #${pr.number})</div>
    ${t.reviewLoop ? `<div style="margin-bottom:8px;">${renderReviewLoopBanner(t, false)}</div>` : ''}
    <div class="list-box">
      ${
        t.loopGuard
          ? `
      <div class="list-item">
        <strong>Loop Circuit Breaker:</strong>
        <span class="pill mono ${t.loopGuard.tripped ? 'pill-red' : t.loopGuard.warn ? 'pill-amber' : 'pill-green'}" style="margin-left:6px;" ${tipAttr(
          'Anti-Whack-a-Mole Loop Caps',
          'Hard caps prevent endless worker ping-pong: max 2 Gate-2 red-test rounds, max 3 consecutive Draft adversarial rounds, and max 2 post-Ready bounce cycles.'
        )}>
          ${t.loopGuard.tripped ? esc(t.loopGuard.badge || 'TRIPPED') : 'Within Cap'}
        </span>
        <span class="mono" style="margin-left:6px; color:var(--muted-foreground,#94a3b8)">
          Tests ${t.loopGuard.testChangesRounds}/2 · Adv streak ${t.loopGuard.advFailureStreak}/${t.loopGuard.advStreakCap} (${t.loopGuard.advTotalRounds} total) · Bounces ${t.loopGuard.bounceCycles}/2
        </span>
        ${t.loopGuard.reason ? `<div style="margin-top:4px; color:#f87171;">${esc(t.loopGuard.reason)}</div>` : ''}
      </div>`
          : ''
      }
      <div class="list-item">
        <strong>Adversarial Review Coverage:</strong>
        ${
          pr.advLgtmOnHead
            ? `<span class="pill pill-green mono" style="margin-left:6px;" ${tipAttr(
                'Verified on Current Commit',
                `Opposite-family Adversarial Reviewer posted LGTM matching head SHA ${pr.headOid}.`
              )}>✓ LGTM on head ${esc(pr.headOid)}</span>`
            : pr.pureMainMergeSinceAdvLgtm
            ? `<span class="pill pill-green mono" style="margin-left:6px;" ${tipAttr(
                'Preserved Across Main Conflict Sync',
                `Only pure base-branch merge commits occurred since Adv LGTM on ${pr.lastAdvReviewOid || '?'}; no fresh LLM re-review needed.`
              )}>✓ LGTM preserved across pure main merge (${esc(pr.lastAdvReviewOid || '?')} → ${esc(pr.headOid)})</span>`
            : pr.needsAdvRereview
            ? `<span class="pill pill-amber mono" style="margin-left:6px;" ${tipAttr(
                'Adversarial Re-Review Required',
                `New feature/fix commit ${pr.headOid} landed after ${pr.lastAdvReviewOid || 'initial open'}; @pr-mgr holds merge until delta Adv LGTM lands.`
              )}>⚠ Needs Re-Review (last: ${esc(pr.lastAdvReviewOid || 'none')} → head: ${esc(pr.headOid)})</span>`
            : pr.lastAdvReviewOid
            ? `<span class="pill mono" style="margin-left:6px;">${esc(pr.lastAdvReviewVerdict || 'PENDING')} @ ${esc(pr.lastAdvReviewOid)}</span>`
            : `<span style="margin-left:6px; color:var(--muted-foreground,#94a3b8)">Not yet posted</span>`
        }
        ${(t.bounceOrigins || [])
          .map((o) => `<span class="pill pill-amber mono" style="margin-left:6px;">ORIGIN: ${esc(o)}</span>`)
          .join('')}
      </div>
      <div class="list-item">
        <strong>Merge Finish-Line Path:</strong>
        ${
          pr.mergeFastPath
            ? `<span class="pill pill-green" style="margin-left:6px;" ${tipAttr(
                'Fast-Drain Eligible',
                'Zero overlapping advances on base branch since branch point — @pr-mgr skips the scratch trial-merge suite on merge.'
              )}>⚡ Fast Merge Ready (0 trial-gate overlaps)</span>`
            : `<span class="pill pill-amber" style="margin-left:6px;" ${tipAttr(
                'Scratch Trial-Merge Gate Needed',
                'Base branch advanced on overlapping or shared-contract files — @pr-mgr will run verify-gate in a disposable scratch worktree before squash-merging.'
              )}>Scratch Trial-Merge Gate Needed</span>`
        }
        ${
          pr.touchesSharedContract
            ? `<span class="pill mono" style="margin-left:6px;" ${tipAttr(
                'Shared Contract File Touched',
                'Modifies shared config, schema, or lockfiles — @pr-mgr drains disjoint leaf PRs first and merges shared-contract PRs last.'
              )}>Shared Contract · Merge Last</span>`
            : ''
        }
        ${
          pr.overlappingOpenPrs?.length
            ? `<div style="margin-top:4px; color:#fbbf24;">⚠ Shares files with open ${pr.overlappingOpenPrs
                .map((o) => linkifyRepoRefs(`PR #${o.pr}`) + ` (${esc(o.files.join(', '))})`)
                .join('; ')}</div>`
            : `<span style="margin-left:6px; color:var(--muted-foreground,#94a3b8)">0 file overlaps with sibling open PRs</span>`
        }
      </div>
      <div class="list-item">
        <strong>Human Review Status:</strong>
        <span style="margin-left:6px;">${esc(pr.reviewDecision || (pr.isDraft ? 'DRAFT' : 'PENDING'))}</span>
        ${pr.approvedBy?.length ? ` · <span class="pill pill-green">@${esc(pr.approvedBy.join(', @'))} approved</span>` : ''}
        ${pr.requestedReviewers?.length ? ` · <span style="color:var(--muted-foreground,#94a3b8)">Requested: @${esc(pr.requestedReviewers.join(', @'))}</span>` : ''}
        ${pr.humanEscape ? ` · <span class="pill pill-red">Human Escape Recorded</span>` : ''}
      </div>
      ${(pr.changesRequestedBy || [])
        .map(
          (cr) => `
        <div class="list-item">
          <span class="pill pill-red">CHANGES_REQUESTED</span>
          <strong class="mono" style="margin-left:4px;">@${esc(cr.login)}</strong>
          <span class="mono" style="color:var(--muted-foreground,#94a3b8)">@ ${esc(cr.commit_oid || '?')}</span>
          <span class="pill ${cr.fix_pushed_since ? 'pill-amber' : 'pill-red'}" style="margin-left:4px;">
            ${
              cr.fix_pushed_since && cr.re_requested
                ? 'Fix pushed · Awaiting re-review'
                : cr.fix_pushed_since
                ? 'Fix pushed · Needs adv-rev / re-request'
                : 'Needs dev fix'
            }
          </span>
          ${cr.snippet ? `<div style="margin-top:4px; color:var(--muted-foreground,#cbd5e1)">${esc(cr.snippet)}</div>` : ''}
        </div>
      `
        )
        .join('')}
      ${(pr.unresolvedHumanThreadItems || [])
        .map(
          (th) => `
        <div class="list-item">
          <span class="pill pill-red">Human Thread</span>
          <strong class="mono" style="margin-left:4px;">@${esc(th.author)}</strong>
          <span class="mono" style="color:var(--muted-foreground,#94a3b8)">${esc(th.path)}:${th.line ?? '?'}</span>
          <div style="margin-top:4px;">${esc(th.snippet || '')}</div>
        </div>
      `
        )
        .join('')}
      ${(pr.unresolvedBotThreadItems || [])
        .map(
          (th) => `
        <div class="list-item">
          <span class="pill pill-amber">Bot Thread</span>
          <span class="mono" style="margin-left:4px;">${esc(th.path)}:${th.line ?? '?'}</span>
          <div style="margin-top:4px;">${esc(th.snippet || '')}</div>
        </div>
      `
        )
        .join('')}
      ${(pr.botBodyInlineReviews || [])
        .map(
          (br) => `
        <div class="list-item">
          <span class="pill pill-amber">Bot Inline Review</span>
          <span class="mono" style="margin-left:4px;">@${esc(br.author)}</span>
          <div style="margin-top:4px;">${esc(br.snippet || '')}</div>
        </div>
      `
        )
        .join('')}
    </div>
  `
    : '';

  const liveEl = document.getElementById('drawer-live-body');
  const activeGates = getGatesForRepo(ui.lastData?.repo?.settleSeconds);
  liveEl.innerHTML = `
    <div class="stepper-grid">
      ${activeGates.map((g) => {
        const cls = g.id === t.gate ? 'current' : g.id < t.gate ? 'done' : '';
        const statusTxt = g.id === t.gate ? ' (Current Gate)' : g.id < t.gate ? ' (Completed)' : '';
        return `<div class="stepper-cell ${cls}" ${tipAttr(`${g.title}${statusTxt}`, g.hint)}>${esc(g.short)}</div>`;
      }).join('')}
    </div>

    ${prReviewSectionHtml}

    <div class="section-heading">Ticket Workers (${t.workers.length})</div>
    <div class="list-box">
      ${
        t.workers.length === 0
          ? `<div class="list-item" style="color:var(--muted-foreground,#94a3b8)">No dedicated swarm workers recorded for #${t.issue}.</div>`
          : t.workers
              .map(
                (w) => `
          <div class="list-item" style="display:flex; align-items:flex-start; justify-content:space-between; gap:8px;">
            <div>
              <div class="worker-line">
                <span class="pulse-dot ${esc(w.state === 'error' || w.quotaError ? 'error' : w.state)}" ${tipAttr(
                  `Worker Status: ${
                    w.quotaError
                      ? '429/503 Quota or Capacity Error'
                      : w.state === 'error'
                      ? 'Halted on Runtime Error'
                      : w.state
                  }`,
                  explainWorkerState(w.state, w.quotaError, w.errorReason)
                )}></span>
                <strong class="mono" ${tipAttr(`@${w.name}`, explainWorkerRole(w.name))}>${esc(w.name)}</strong>
                <span class="pill">${esc(w.model)}</span>
                <span style="color:var(--muted-foreground,#94a3b8)">(${esc(w.state)} · ${w.steps} steps)</span>
              </div>
              <div class="mono" style="margin-top:4px; color:var(--muted-foreground,#94a3b8)">${esc(w.activity)}</div>
            </div>
            <button
              type="button"
              class="btn btn-secondary btn-xs"
              data-drawer-chat="${esc(w.conversationId)}"
              ${tipAttr(`Open @${w.name} Chat`, `Open @${w.name}'s full conversation thread in the host window.`)}
            >Open Chat</button>
          </div>
        `
              )
              .join('')
      }
    </div>

    <div class="section-heading">Live Worker Transcript Tail</div>
    ${
      t.workers.length > 0
        ? `
      <div class="tab-strip">
        ${t.workers
          .map(
            (w) => `
          <button
            type="button"
            class="btn btn-xs ${w.name === ui.drawerTranscriptWorker ? 'btn-primary' : 'btn-secondary'}"
            data-tail-tab="${esc(w.name)}"
            ${tipAttr(`View @${w.name} Transcript`, `Inspect the latest tool calls and outputs from @${w.name}.`)}
          >
            ${esc(w.name)}
          </button>
        `
          )
          .join('')}
      </div>
      <div class="list-box">
        ${
          !selectedWorkerObj || !selectedWorkerObj.tail?.length
            ? `<div class="list-item" style="color:var(--muted-foreground,#94a3b8)">No recent transcript steps captured.</div>`
            : selectedWorkerObj.tail
                .map(
                  (st) => `
            <div class="list-item">
              <div class="worker-line">
                <span class="mono" style="color:var(--muted-foreground,#94a3b8)">#${st.step}</span>
                <span class="pill mono">${esc(st.tool)}</span>
              </div>
              <div class="mono" style="margin-top:4px; word-break:break-word;">${esc(st.text)}</div>
            </div>
          `
                )
                .join('')
        }
      </div>
    `
        : `<div class="list-box"><div class="list-item">No worker transcripts available.</div></div>`
    }

    <div class="section-heading">Filtered [#${t.issue}] Swarm Board Timeline</div>
    <div class="list-box">
      ${
        !t.events?.length
          ? `<div class="list-item" style="color:var(--muted-foreground,#94a3b8)">No board events for #${t.issue}.</div>`
          : [...t.events]
              .reverse()
              .map(
                (ev) => `
          <div class="list-item">
            <span class="mono" style="color:var(--muted-foreground,#94a3b8)">#${ev.seq} ${esc(ev.time)}</span>
            <strong style="margin-left:6px;">${esc(ev.agent)}:</strong>
            <span style="margin-left:4px;">${linkifyRepoRefs(ev.text)}</span>
          </div>
        `
              )
              .join('')
      }
    </div>

    <div class="section-heading">Isolated Branch Clone ${t.worktree ? `(${esc(t.worktree.name)})` : ''}</div>
    <div class="list-box">
      ${
        !t.worktree
          ? `<div class="list-item" style="color:var(--muted-foreground,#94a3b8)">No active branch clone on disk (either merged/reaped or not created).</div>`
          : !t.worktree.changedFiles?.length
          ? `<div class="list-item mono" style="color:var(--muted-foreground,#94a3b8)">${esc(t.worktree.path)} (clean vs base branch)</div>`
          : t.worktree.changedFiles
              .map(
                (f) => `
          <div class="list-item" style="display:flex; align-items:center; justify-content:space-between; gap:8px;">
            <span class="mono" style="word-break:break-all;"><span class="pill">${esc(f.status)}</span> ${esc(f.relPath)}</span>
            <button
              type="button"
              class="btn btn-secondary btn-xs"
              data-open-file="${esc(f.fileUri)}"
              ${tipAttr('Open File in AuxPane', `Open ${f.relPath} from this isolated branch clone in the host file viewer.`)}
            >Open File</button>
          </div>
        `
              )
              .join('')
      }
    </div>
  `;

  liveEl.querySelectorAll('[data-stop-card]').forEach((el) => {
    el.addEventListener('click', (e) => e.stopPropagation());
  });
  liveEl.querySelectorAll('[data-drawer-chat]').forEach((btn) => {
    btn.addEventListener('click', () => openConversationInHost(btn.getAttribute('data-drawer-chat')));
  });
  liveEl.querySelectorAll('[data-tail-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      ui.drawerTranscriptWorker = btn.getAttribute('data-tail-tab');
      renderDrawer();
    });
  });
  liveEl.querySelectorAll('[data-open-file]').forEach((btn) => {
    btn.addEventListener('click', () => openFileInHost(btn.getAttribute('data-open-file')));
  });
  syncTooltipAtPointer();
}

// ---------------------------------------------------------------------------
// Polling & Live 1s Settle Countdown Loop
// ---------------------------------------------------------------------------

async function pollState() {
  try {
    const qs = new URLSearchParams();
    if (ui.demoMode) qs.set('demo', '1');
    else if (ui.selectedSwarmId) qs.set('swarmId', ui.selectedSwarmId);
    if (window.sidecar?.conversationId) qs.set('conversationId', window.sidecar.conversationId);
    if (ui.workspaceUri) qs.set('workspaceUri', ui.workspaceUri);

    const res = await apiFetch(`/api/state?${qs.toString()}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    ui.lastData = data;
    document.getElementById('live-dot').className = 'pulse-dot working';
    renderHeader(data);
    renderUpNextBar();
    renderReviewQueueBar();
    renderKanban();
    if (ui.drawerIssue !== null) renderDrawer();
  } catch (err) {
    document.getElementById('live-dot').className = 'pulse-dot error';
    document.getElementById('header-subtitle').textContent = `Disconnected from sidecar: ${err.message}`;
  }
}

async function pollScorecard() {
  try {
    const qs = new URLSearchParams();
    if (ui.demoMode) qs.set('demo', '1');
    else if (ui.selectedSwarmId) qs.set('swarmId', ui.selectedSwarmId);
    if (ui.scorecardWindow === 'last20') qs.set('window', 'last20');
    if (window.sidecar?.conversationId) qs.set('conversationId', window.sidecar.conversationId);
    if (ui.workspaceUri) qs.set('workspaceUri', ui.workspaceUri);

    const res = await apiFetch(`/api/scorecard?${qs.toString()}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    ui.lastScorecard = await res.json();
    renderScorecard();
  } catch (err) {
    showToast(`Scorecard poll error: ${err.message}`, true);
  }
}

async function pollAll() {
  await pollState();
  if (ui.activeView === 'scorecard') {
    await pollScorecard();
  }
}

setInterval(() => {
  void pollState();
  if (ui.activeView === 'scorecard') {
    void pollScorecard();
  }
}, 2500);

// Smooth 1s local decrement on Gate 5 bot-settle clocks between 2.5s polls
setInterval(() => {
  if (!ui.lastData?.tickets) return;
  let ticked = false;
  for (const t of ui.lastData.tickets) {
    if (t.gate === 5 && t.pr && t.pr.failingCount === 0 && t.pr.settleRemaining > 0) {
      t.pr.settleRemaining -= 1;
      ticked = true;
    }
  }
  if (ticked) {
    for (const q of ui.lastData.reviewQueue || []) {
      if (!q.ciSettled5m && q.settleRemaining > 0) {
        q.settleRemaining -= 1;
      }
    }
    renderReviewQueueBar();
    renderKanban();
  }
}, 1000);

if (typeof window.sidecar?.onWorkspaceChange === 'function') {
  window.sidecar.onWorkspaceChange((uris) => {
    const nextUri = Array.isArray(uris) && uris.length > 0 ? String(uris[0] || '') : '';
    if (nextUri && nextUri !== ui.workspaceUri) {
      ui.workspaceUri = nextUri;
      void pollAll();
    }
  });
}

applyActiveView();
void pollAll();
