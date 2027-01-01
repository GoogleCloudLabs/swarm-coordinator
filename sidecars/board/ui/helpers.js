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

// Board UI shared state, formatting, tooltips, host bridges, action dispatch, and telemetry strip.

const GATE2_TEST_ROUND_CAP = 3;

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
    hint: `Developer writes failing behavioral tests covering AC1..ACk at public interfaces. An independent Test-Expert Reviewer runs tests blind within a ${GATE2_TEST_ROUND_CAP}-round circuit-breaker cap.`,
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
const SHOW_DEMO_TOGGLE_STORAGE_KEY = 'swarm-coordinator.board.showDemoToggle';

function readShowDemoTogglePref() {
  try {
    if (typeof localStorage === 'undefined' || !localStorage) return true;
    const raw = localStorage.getItem(SHOW_DEMO_TOGGLE_STORAGE_KEY);
    if (raw === 'false' || raw === '0') return false;
    return true;
  } catch {
    return true;
  }
}

function writeShowDemoTogglePref(visible) {
  try {
    if (typeof localStorage === 'undefined' || !localStorage) return;
    localStorage.setItem(SHOW_DEMO_TOGGLE_STORAGE_KEY, visible ? 'true' : 'false');
  } catch {
    // ignore storage errors in restricted environments
  }
}

const ui = {
  selectedSwarmId: initialParams.get('swarmId') || '',
  userPinnedSwarm: Boolean(initialParams.get('swarmId')),
  showAllSwarms: false,
  showDemoToggle: readShowDemoTogglePref(),
  demoMode: initialParams.get('demo') === '1' || initialParams.get('demo') === 'true',
  demoWalk:
    (initialParams.get('demo') === '1' || initialParams.get('demo') === 'true') &&
    initialParams.get('walk') === '1',
  demoStep: 0,
  activeView:
    initialParams.get('view') === 'scorecard'
      ? 'scorecard'
      : initialParams.get('view') === 'settings'
      ? 'settings'
      : initialParams.get('view') === 'wave-review'
      ? 'wave-review'
      : 'pipeline',
  scorecardWindow: initialParams.get('window') === 'last20' ? 'last20' : 'all',
  workspaceUri: '',
  workspaceUris: [],
  upNextExpanded: false,
  // Board card filter: 'all', 'active', 'waiting' or 'needs_you'. Never saved.
  cardFilter: 'all',
  // Notices this page closed, and what the notices box shows now.
  closedNoticeIds: new Set(),
  noticesShown: '',
  reviewQueueExpanded: false,
  quotaExpanded: false,
  scorePanelsExpanded: {
    latency: false,
    ciFailures: false,
    humanEscapes: false,
    pitfalls: false,
    forcedReady: false,
    gateOrder: false,
  },
  showAllMerged: false,
  demoCrossFamily: true,
  hideEmptyGates: window.innerWidth < 960,
  drawerIssue: null,
  drawerTranscriptWorker: '',
  controlsRenderedForKey: '',
  lastData: null,
  lastScorecard: null,
  lastSettings: null,
  settingsDraft: {
    target: 'local',
    values: {},
    dirtyKeys: new Set(),
    errors: {},
    saving: false,
    globalError: '',
    repoRoot: '',
    demoMode: false,
  },
  lastEscalationKey: '',
  expandedEscalationKey: '',
  locallyDismissedKeys: new Set(),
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
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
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

// Label for a ticket: `#479` for a numbered issue, the slug (`nit-analyst`) for a named
// workstream. Workstream cards carry an internal number that is never shown.
function ticketLabel(t) {
  return t?.displayId ? String(t.displayId) : `#${t?.issue}`;
}

function ticketDevHandle(t) {
  return `@dev-${t?.workstreamSlug || t?.issue}`;
}

function renderIssueRefLink({ issue, url, title = '', stopCard = true, label = '', trackerIssues = [] }) {
  const rawUrl = String(url ?? '').trim();
  const stopAttr = stopCard ? 'data-stop-card="1"' : '';
  if (label) {
    // Named workstream: link to its PR once one is open, else to the collector issue it is
    // part of, and never to an /issues/<number> page that does not exist.
    const tracker = Array.isArray(trackerIssues) && trackerIssues.length ? ` Part of #${trackerIssues.join(', #')}.` : '';
    const detail = `${title ? `"${title}".` : 'Named workstream.'}${tracker}`;
    if (!/^https?:\/\//i.test(rawUrl)) {
      return `<span class="mono issue-link workstream-id" ${stopAttr} ${tipAttr(
        `Workstream ${label}`,
        detail
      )}>${esc(label)}</span>`;
    }
    return `<a href="${esc(safeHref(rawUrl))}" target="_blank" rel="noopener noreferrer" class="mono issue-link workstream-id" ${stopAttr} ${tipAttr(
      `Workstream ${label}`,
      `${detail} Click to open ${/\/pull\//.test(rawUrl) ? 'its pull request' : 'the collector issue'} in a new tab.`
    )}>${esc(label)} ↗</a>`;
  }
  if (isFileUrl(rawUrl)) {
    const detail = title
      ? `Click to open local ticket file for #${issue} in the host viewer: "${title}"`
      : `Click to open local ticket file for #${issue} in the host viewer.`;
    return `<button type="button" class="mono issue-link" data-open-file="${esc(rawUrl)}" ${stopAttr} ${tipAttr(
      `Local Ticket #${issue}`,
      detail
    )}>#${esc(issue)} 📄</button>`;
  }
  const detail = title
    ? `Click to open Issue #${issue} in a new tab: "${title}"`
    : `Click to open Issue #${issue} in a new tab.`;
  return `<a href="${esc(safeHref(rawUrl))}" target="_blank" rel="noopener noreferrer" class="mono issue-link" ${stopAttr} ${tipAttr(
    `Issue #${issue}`,
    detail
  )}>#${esc(issue)} ↗</a>`;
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
    if (ui.demoMode && ui.demoWalk) url.searchParams.set('walk', '1');
    else url.searchParams.delete('walk');
    if (ui.activeView === 'scorecard') url.searchParams.set('view', 'scorecard');
    else if (ui.activeView === 'settings') url.searchParams.set('view', 'settings');
    else if (ui.activeView === 'wave-review') url.searchParams.set('view', 'wave-review');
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
  const safeBase = esc(base);
  // Single-pass replacement (avoids sequential /pull/$1 -> #$2 double-linkifying inside data-tip attributes)
  return safe.replace(/\bPR\s+#(\d+)\b|(^|[\s(\[])#(\d{1,6})\b/gi, (_match, prNum, prefix, issueNum) => {
    if (prNum) {
      return `<a href="${safeBase}/pull/${prNum}" target="_blank" rel="noopener noreferrer" class="inline-gh-link" data-stop-card="1" data-tip-title="Pull Request #${prNum}" data-tip="Click to open PR #${prNum} on GitHub in a new tab.">PR #${prNum} ↗</a>`;
    }
    return `${prefix}<a href="${safeBase}/issues/${issueNum}" target="_blank" rel="noopener noreferrer" class="inline-gh-link" data-stop-card="1" data-tip-title="Issue #${issueNum}" data-tip="Click to open Issue #${issueNum} on GitHub in a new tab.">#${issueNum}</a>`;
  });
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

function explainWorkerState(state, quotaError, errorReason = '', swarmWaitBgStalled = false) {
  if (swarmWaitBgStalled) {
    return 'Parked in swarm_wait after starting a background command without posting on the board. Click Nudge on the card to wake it.';
  }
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
  if (s === 'BOT_PR_READY_FOR_SELF_APPROVE_AND_MERGE') {
    return 'Bot-authored PR passed Coordinator assessment, CI checks, and the 5-minute settle window with 0 concerns. Ready for Coordinator / @pr-mgr to approve and squash-merge.';
  }
  if (s === 'BOT_PR_NEEDS_ASSESSMENT' || s.includes('Needs assessment')) {
    return 'Automated dependency or security bot PR awaiting Coordinator analysis (diff safety, semver bump level, lockfile/manifest consistency, and gate check).';
  }
  if (s === 'BOT_PR_ASSESSING' || s.includes('Assessing bot PR')) {
    return 'Coordinator is actively analyzing the bot PR diff, semver bump, and gate checks before deciding whether to auto-merge or escalate concerns.';
  }
  if (s === 'BOT_PR_CONCERNS_NEEDS_OPERATOR' || s.includes('Bot PR concerns')) {
    return 'Coordinator found concerns on this bot PR (such as a major version bump, unexpected non-dependency edits, or failing checks) and escalated to the operator for decision.';
  }
  if (s.startsWith('WAITING_5M_BOT_SETTLE')) {
    return 'CI finished green; waiting out the mandatory 5-minute post-CI window so asynchronous review bots finish posting before @pr-mgr resolves threads or merges.';
  }
  if (s === 'WAITING_CI') {
    return 'CI presubmit checks are currently running on the latest commit.';
  }
  if (s.startsWith('WAITING_COMPLETE_DATA')) {
    const parts = (/\(([^)]*)\)/.exec(s) || [])[1] || 'some parts';
    return `Part of this pull request could not be read in full (${parts}), so it is not treated as ready and must not be merged yet. This clears on a later refresh, once the code host answers the full query again.`;
  }
  if (s === 'WAITING_LOCAL_GATE') {
    return 'This repository has no CI ("ci": "none"), and the latest commit has no passing local verify-gate receipt yet. Run coord_cli.py verify-gate on that commit before review or merge continues.';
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
    return 'Branch has a merge conflict with its base branch. The developer needs to merge the base branch forward and settle the conflict. A conflict settled by hand needs a delta adversarial re-review; only a merge that git completes by itself keeps the earlier Adv LGTM.';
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
    return 'Hit the adversarial review round cap. Back-and-forth review rounds are stopped so the Coordinator can decide once.';
  }
  if (s.includes('Fast-Track')) {
    return 'Pure docs/config/chore ticket approved for Fast-Track: skipped Gate 2 red-test step straight to Gate 3 verify-gate.';
  }
  if (s.includes('Auditing red tests')) {
    return 'Independent Test-Expert Reviewer is running failing behavioral tests blind against AC1..ACk and the verbatim issue spec.';
  }
  if (s.includes('Writing red tests') || s.includes('Fixing red tests')) {
    return 'Developer is authoring failing behavioral tests at public interfaces before writing implementation code.';
  }
  if (s.includes('Auditing') || s.includes('Re-reviewing')) {
    return 'Cross-family Adversarial Reviewer (opposite model family from developer) is auditing the PR diff against Spec, Standards, and project invariants.';
  }
  if (s.startsWith('⏳ Queued for gate slot')) {
    return 'Waiting in fair FIFO order (.agents/coordinator/runtime/gate_queue.json) for a local verify-gate execution slot so parallel worktrees never overload host CPUs.';
  }
  if (s.startsWith('⚙ Running local gate')) {
    return 'Actively executing coord_cli.py verify-gate inside a FIFO slot with elastic test worker allocation (Nw = allocated workers scaled dynamically from host CPU/RAM capacity and live concurrent gate slots).';
  }
  if (s.startsWith('⏸ Pre-staged')) {
    return 'Passed all 4 local quality gates (Plan, Red Tests, verify-gate, and Adversarial Review) on a depth-1 parent branch and is parked waiting for the parent Gate 5 PR to squash-merge before rebasing onto main.';
  }
  if (s.includes('Orphaned (all workers reaped)')) {
    return 'All workers attached to this Gate 1–3 ticket have been reaped and no active branch worktree or open PR exists.';
  }
  return `Current ticket sub-stage: ${s}`;
}

function formatSettleShortLabel(sec) {
  const s = Math.max(0, Math.trunc(Number(sec ?? 300)));
  if (s <= 0) return '';
  if (s % 60 === 0) return `${s / 60}m`;
  return `${s}s`;
}

function formatStageDuration(sec) {
  const s = Math.max(0, Math.floor(Number(sec || 0)));
  if (s < 60) return `${s}s`;
  const totalMin = Math.floor(s / 60);
  const remSec = s % 60;
  if (totalMin < 60) {
    return `${totalMin}m ${String(remSec).padStart(2, '0')}s`;
  }
  const hrs = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  return `${hrs}h ${String(remMin).padStart(2, '0')}m`;
}

function computeClientStageTone(gate, stageElapsedSec, batonBucket) {
  const g = Number(gate || 1);
  const sec = Math.max(0, Number(stageElapsedSec || 0));
  if (g === 6) return 'done';
  if (batonBucket === 'human_wait') return 'normal';
  if (g >= 1 && g <= 3) return sec >= 2700 ? 'alert' : sec >= 1200 ? 'warn' : 'normal';
  if (g === 4) return sec >= 2700 ? 'alert' : sec >= 1800 ? 'warn' : 'normal';
  if (g === 5 && batonBucket !== 'human_wait') {
    return sec >= 1800 ? 'alert' : sec >= 900 ? 'warn' : 'normal';
  }
  return 'normal';
}

function renderStageWaterfall(t) {
  const sp = t.subPhaseMs || {};
  const segments = [
    { key: 'dev', cls: 'seg-dev', label: 'Dev', ms: Math.max(0, Number(sp.devMs || 0)) },
    { key: 'gate', cls: 'seg-gate', label: 'verify-gate', ms: Math.max(0, Number(sp.verifyGateMs || 0)) },
    { key: 'rev', cls: 'seg-rev', label: 'Reviewer', ms: Math.max(0, Number(sp.reviewerMs || 0)) },
    { key: 'ci', cls: 'seg-ci', label: 'CI/Settle', ms: Math.max(0, Number(sp.ciSettleMs || 0)) },
  ];
  const totalMs = segments.reduce((acc, s) => acc + s.ms, 0);
  const totalMin = Math.round((totalMs / 60000) * 10) / 10;
  const batonCls =
    t.batonBucket === 'idle_handoff'
      ? 'pill-amber'
      : t.batonBucket === 'verify_gate_queue'
      ? 'pill-violet'
      : t.batonBucket === 'reviewer'
      ? 'pill-green'
      : t.batonBucket === 'dev'
      ? 'pill-sky'
      : t.batonBucket === 'ci_settle'
      ? 'pill-violet'
      : '';
  const gateChips = [1, 2, 3, 4, 5]
    .map((g) => {
      const m = Number(t.gateDurationsMin?.[g] ?? t.gateDurationsMin?.[String(g)] ?? 0);
      if (m <= 0) return '';
      const isCur = Number(t.gate) === g;
      return `<span class="pill mono ${isCur ? 'pill-sky' : ''}">G${g}: ${m}m</span>`;
    })
    .filter(Boolean)
    .join('');

  return `
    <div class="waterfall-box" ${tipAttr(
      'Active Stage Wall-Clock Attribution',
      'Separates active coding, local verify-gate test execution, cross-family review, and CI/settle. Excludes human PR approval wait.'
    )}>
      <div class="waterfall-head">
        <div class="worker-line">
          <strong>Stage Wall-Clock Waterfall</strong>
          ${
            t.gate < 6
              ? `<span class="pill mono stage-timer stage-timer-${esc(
                  t.stageTone || 'normal'
                )}" data-drawer-stage-clock="${t.issue}">⏱ Gate ${t.gate}: ${esc(
                  formatStageDuration(t.stageElapsedSec || 0)
                )}</span>`
              : `<span class="pill mono pill-green">Merged ✓</span>`
          }
          ${
            t.batonLabel
              ? `<span class="pill mono ${batonCls}">${esc(t.batonLabel)}${
                  t.gate < 6 && (t.batonElapsedSec || 0) >= 60
                    ? ` · ${esc(formatStageDuration(t.batonElapsedSec))}`
                    : ''
                }</span>`
              : ''
          }
        </div>
        <span class="mono" style="color:var(--muted-foreground,#94a3b8)">
          Active total: ${totalMin > 0 ? `${totalMin}m` : '—'}${
            t.humanWaitMinutes > 0 ? ` (excl. ${t.humanWaitMinutes}m PR approval wait)` : ''
          }
        </span>
      </div>
      <div class="waterfall-track">
        ${
          totalMs > 0
            ? segments
                .filter((s) => s.ms > 0)
                .map((s) => {
                  const pct = Math.max(2, Math.round((s.ms / totalMs) * 100));
                  const mins = Math.round((s.ms / 60000) * 10) / 10;
                  return `<div class="waterfall-seg ${s.cls}" style="width:${pct}%" ${tipAttr(
                    s.label,
                    `${mins}m (${Math.round((s.ms / totalMs) * 100)}% of active working time)`
                  )}></div>`;
                })
                .join('')
            : ''
        }
      </div>
      <div class="waterfall-legend">
        ${segments
          .map((s) => {
            const mins = Math.round((s.ms / 60000) * 10) / 10;
            const pct = totalMs > 0 ? Math.round((s.ms / totalMs) * 100) : 0;
            return `<span class="waterfall-legend-item"><span class="waterfall-dot ${s.cls}"></span><span>${esc(
              s.label
            )}:</span><strong class="mono">${mins}m</strong><span class="mono" style="color:var(--muted-foreground,#94a3b8)">(${pct}%)</span></span>`;
          })
          .join('')}
      </div>
      ${gateChips ? `<div class="worker-line" style="gap:5px;">${gateChips}</div>` : ''}
    </div>
  `;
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
  if (h >= 48) return `${Math.floor(h / 24)}d ${h % 24}h`;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

function quotaWindowLabel(kind) {
  if (kind === '7d') return 'Weekly';
  return kind || '';
}

// One line per quota window, e.g. "Weekly: 37% (resets in 6d 1h) · 5h: 85% (resets in 2h 49m)".
function describeQuotaWindows(pool) {
  const windows = Array.isArray(pool?.windows)
    ? pool.windows.filter((w) => typeof w?.pct === 'number')
    : [];
  if (windows.length === 0) {
    const r = formatResetCountdown(pool?.resetTime);
    const label = pool?.windowLabel || quotaWindowLabel(pool?.windowKind);
    return `${label ? `${label}: ` : ''}${typeof pool?.pct === 'number' ? `${pool.pct}%` : '—'}${
      r ? ` (resets in ${r})` : ''
    }`;
  }
  return windows
    .map((w) => {
      const r = formatResetCountdown(w.resetTime);
      return `${w.label || quotaWindowLabel(w.kind) || 'quota'}: ${w.pct}%${r ? ` (resets in ${r})` : ''}`;
    })
    .join(' · ');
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

async function postOperatorAction(payload, triggerEl = null) {
  // The buttons to hold while the request is in flight: the one clicked (or a form's
  // submit button), or a list of them.
  const controls = (Array.isArray(triggerEl) ? triggerEl : [triggerEl])
    .map((el) =>
      el && el.tagName === 'FORM' ? el.querySelector('button[type="submit"], button') : el
    )
    .filter(Boolean);
  if (controls.some((el) => el.disabled)) return false;
  // The page is redrawn by timers, which makes new, enabled buttons. The action itself is
  // tracked, so the same action cannot be sent again from a redrawn button, and the timers
  // leave the page alone until it settles.
  if (!ui.inFlightActions) ui.inFlightActions = new Set();
  const actionKey = [
    payload.action,
    payload.issue ?? '',
    payload.key ?? payload.cardId ?? payload.id ?? payload.pr ?? payload.prNumber ?? '',
    payload.escalationKey ?? '',
  ].join('|');
  if (ui.inFlightActions.has(actionKey)) return false;
  ui.inFlightActions.add(actionKey);
  for (const el of controls) {
    el.disabled = true;
    el.setAttribute?.('aria-busy', 'true');
  }
  let succeeded = false;
  try {
    const swarmId = payload.swarmId || ui.lastData?.swarm?.id || '';
    const conversationId = payload.conversationId || window.sidecar?.conversationId || '';
    const workspaceUri = payload.workspaceUri || ui.workspaceUri || '';
    const res = await apiFetch('/api/action', {
      method: 'POST',
      body: JSON.stringify({
        ...payload,
        swarmId,
        conversationId,
        workspaceUri,
        workspaceUris: payload.workspaceUri ? [] : ui.workspaceUris,
        demo: ui.demoMode,
      }),
    });
    const out = await res.json();
    if (!res.ok || out.ok === false) {
      showToast(out.error || out.message || `Request failed (${res.status})`, true);
    } else {
      showToast(out.message || 'Action dispatched.');
      succeeded = true;
    }
  } catch (err) {
    showToast(`Action error: ${err.message}`, true);
  } finally {
    ui.inFlightActions.delete(actionKey);
    for (const el of controls) {
      el.disabled = false;
      el.removeAttribute?.('aria-busy');
    }
  }
  if (succeeded) await pollAll();
  return succeeded;
}

// ---------------------------------------------------------------------------
// Top Bar & View Switcher Wiring
// ---------------------------------------------------------------------------

function applyActiveView() {
  const isScorecard = ui.activeView === 'scorecard';
  const isSettings = ui.activeView === 'settings';
  const isWaveReview = ui.activeView === 'wave-review';
  const isPipeline = !isScorecard && !isSettings && !isWaveReview;
  document.getElementById('pipeline-view')?.classList.toggle('hidden', !isPipeline);
  document.getElementById('scorecard-view')?.classList.toggle('hidden', !isScorecard);
  document.getElementById('settings-view')?.classList.toggle('hidden', !isSettings);
  document.getElementById('wave-review-view')?.classList.toggle('hidden', !isWaveReview);
  document.getElementById('hide-empty-wrap')?.classList.toggle('hidden', !isPipeline);
  // Focus Mode: the Wave Review tab folds the operational chrome (quota strip, directive
  // input, archived-swarm banner) so the wave's own focus bar gets the screen.
  document.body?.classList?.toggle('wave-focus-mode', isWaveReview);

  const tabPipe = document.getElementById('tab-pipeline');
  const tabScore = document.getElementById('tab-scorecard');
  const tabSettings = document.getElementById('tab-settings');
  tabPipe?.classList.toggle('active', isPipeline);
  tabPipe?.setAttribute('aria-selected', String(isPipeline));
  tabScore?.classList.toggle('active', isScorecard);
  tabScore?.setAttribute('aria-selected', String(isScorecard));
  tabSettings?.classList.toggle('active', isSettings);
  tabSettings?.setAttribute('aria-selected', String(isSettings));
  const tabWave = document.getElementById('tab-wave-review');
  tabWave?.classList.toggle('active', isWaveReview);
  tabWave?.setAttribute('aria-selected', String(isWaveReview));

  syncUrlQuery();
  if (isScorecard) {
    void pollScorecard();
  } else if (isWaveReview) {
    if (typeof renderWaveReview === 'function') renderWaveReview();
    if (typeof pollWaveReview === 'function') void pollWaveReview();
  } else if (isSettings) {
    if (typeof renderSettings === 'function') renderSettings();
    if (typeof pollSettings === 'function') void pollSettings();
  } else {
    renderUpNextBar();
    renderReviewQueueBar();
    renderKanban();
  }
}

function truncateDisplayTitle(text, maxLen = 80) {
  const cleaned = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned || cleaned.length <= maxLen) return cleaned;
  const slice = cleaned.slice(0, Math.max(1, maxLen - 1));
  const lastSpace = slice.lastIndexOf(' ');
  const cut = lastSpace >= Math.floor(maxLen * 0.6) ? slice.slice(0, lastSpace) : slice;
  return `${cut.replace(/[\s,.;:\-—–]+$/, '')}…`;
}

function formatAuditLastSeen(ms) {
  const n = Number(ms || 0);
  if (!Number.isFinite(n) || n <= 0) return '';
  try {
    const iso = new Date(n).toISOString();
    return `Last seen ${iso.slice(0, 10)}`;
  } catch {
    return '';
  }
}

function syncDemoButtonState() {
  const btn = document.getElementById('btn-demo-toggle');
  if (!btn) return;
  btn.classList.toggle('hidden', !ui.showDemoToggle);
  btn.classList.toggle('btn-demo-active', ui.demoMode);
  btn.textContent = ui.demoMode ? '🎭 Demo Active (Exit)' : '🎭 Demo Mode';
}

function setShowDemoTogglePref(visible) {
  const nextVisible = Boolean(visible);
  ui.showDemoToggle = nextVisible;
  writeShowDemoTogglePref(nextVisible);
  let exitedDemo = false;
  if (!nextVisible && ui.demoMode) {
    ui.demoMode = false;
    ui.demoWalk = false;
    ui.demoStep = 0;
    ui.drawerIssue = null;
    if (typeof closeDrawer === 'function') closeDrawer();
    syncUrlQuery();
    exitedDemo = true;
  }
  syncDemoButtonState();
  if (exitedDemo && typeof pollAll === 'function') {
    void pollAll();
  }
  return { showDemoToggle: ui.showDemoToggle, exitedDemo };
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
  // Reserve: the policy is ON, but too few model families have quota above the floor,
  // so reviews are falling back to the developer's own family until quota resets.
  const status = ui.demoMode ? null : data?.crossFamilyStatus || null;
  const reserve = enabled && status?.state === 'reserve';
  btn.classList.toggle('btn-success', enabled && !reserve);
  btn.classList.toggle('btn-warn', !enabled || reserve);
  btn.dataset.crossModelState = reserve ? 'reserve' : enabled ? 'on' : 'off';
  if (reserve) {
    const below = status.familiesBelowFloor || [];
    const belowTxt = below
      .map((fam) => `${fam} (${status.familyPct?.[fam] ?? '—'}%)`)
      .join(' and ');
    const resetTxt = formatResetCountdown(status.nextResetTime);
    btn.textContent = `🔀 Cross-Model: Reserve (<${floorPct}%)`;
    btn.setAttribute('data-tip-title', 'Cross-Model Family Reviews: ON, Falling Back on Low Quota');
    btn.setAttribute(
      'data-tip',
      `The cross-model policy is still ON. ${belowTxt || 'An opposite model family'} quota is below the ${floorPct}% floor, so Gate 2 (test-rev) and Gate 4 (adv-rev) reviews temporarily fall back to the developer's own model family until quota resets${
        resetTxt ? ` (in ${resetTxt})` : ''
      }. Click to turn the policy OFF.`
    );
    return;
  }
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
  const waveWorkers = data.waveWorkers || [];
  const coordDaemon = daemons.find(
    (d) => d.name === 'coordinator' || d.name.startsWith('coordinator-')
  );
  const prMgr = daemons.find((d) => d.name.startsWith('pr-mgr'));
  const mon = daemons.find((d) => d.name.startsWith('monitor'));

  if (pools.length === 0 && daemons.length === 0 && waveWorkers.length === 0) {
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
      .map((it) => `${it.title}${it.shared ? ' (shared)' : ''} — ${describeQuotaWindows(it)}`)
      .join(' | ');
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

  for (const w of waveWorkers) {
    const isError = w.state === 'error' || w.quotaError;
    const detail = explainWorkerState(w.state, w.quotaError, w.errorReason || w.activity);
    summaryPills.push(`<span class="quota-pill ${isError ? 'low' : ''}" ${tipAttr(w.name, detail)}>
      <span class="pulse-dot ${esc(isError ? 'error' : w.state)}"></span>
      <span>Wave ${esc(w.wave)} ${w.kind === 'joint-rev' ? 'joint review' : 'joint fix'}</span>
    </span>`);
  }

  const quotaCards = pools.map((p) => {
    const pct = typeof p.pct === 'number' ? p.pct : null;
    const fillCls =
      pct === null ? 'fill-good' : pct <= 10 ? 'fill-low' : pct <= 25 ? 'fill-warn' : 'fill-good';
    const resetTxt = formatResetCountdown(p.resetTime);
    const windowLabel = p.windowLabel || quotaWindowLabel(p.windowKind);
    const hasBothWindows = typeof p.weeklyPct === 'number' && typeof p.fiveHourPct === 'number';
    const members = Array.isArray(p.members) ? p.members : [];
    const memberTxt =
      members.length > 0
        ? ` Models: ${members.slice(0, 12).join(', ')}${members.length > 12 ? `, +${members.length - 12} more` : ''}.`
        : '';
    const poolDesc =
      (p.hint || 'Dynamically discovered model quota pool.') +
      ` ${describeQuotaWindows(p)}.` +
      (hasBothWindows ? ` Routing uses the lower of the two (${pct}%).` : '') +
      memberTxt;
    // Always name the window so a 5h timer and a weekly timer never look alike.
    const valueTxt = hasBothWindows
      ? `Weekly: ${p.weeklyPct}% · 5h: ${p.fiveHourPct}%`
      : `${pct !== null ? `${pct}%` : '—'}${windowLabel ? ` · ${windowLabel}` : ''}${
          resetTxt ? ` · ${windowLabel ? 'resets ' : ''}${resetTxt}` : ''
        }`;
    return `
      <div class="telemetry-card" data-quota-window="${esc(p.windowKind || '')}" ${tipAttr(p.title, poolDesc)}>
        <div class="telemetry-top">
          <span class="telemetry-label">${esc(p.title)}${
            p.shared ? ' <span class="pool-shared-badge">shared</span>' : ''
          }</span>
          <strong class="mono">${esc(valueTxt)}</strong>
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
