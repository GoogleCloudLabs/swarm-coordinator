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
    hint: 'Developer writes failing behavioral tests covering AC1..ACk at public interfaces. An independent Test-Expert Reviewer runs tests blind within a 2-round circuit-breaker cap.',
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
  userPinnedSwarm: Boolean(initialParams.get('swarmId')),
  showAllSwarms: false,
  demoMode: initialParams.get('demo') === '1' || initialParams.get('demo') === 'true',
  demoWalk:
    (initialParams.get('demo') === '1' || initialParams.get('demo') === 'true') &&
    initialParams.get('walk') === '1',
  demoStep: 0,
  activeView: initialParams.get('view') === 'scorecard' ? 'scorecard' : 'pipeline',
  scorecardWindow: initialParams.get('window') === 'last20' ? 'last20' : 'all',
  workspaceUri: '',
  workspaceUris: [],
  upNextExpanded: false,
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
  btn.classList.remove('hidden');
  btn.classList.toggle('btn-demo-active', ui.demoMode);
  btn.textContent = ui.demoMode ? '🎭 Demo Active (Exit)' : '🎭 Demo Mode';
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
  if (!ui.demoMode) {
    ui.demoWalk = false;
    ui.demoStep = 0;
  }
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
  await postOperatorAction(
    { action: 'set_cross_family', enabled: nextEnabled },
    document.getElementById('btn-cross-model-toggle')
  );
});

document.getElementById('swarm-select').addEventListener('change', (e) => {
  const val = e.target.value;
  if (val === '__show_all_swarms__') {
    ui.showAllSwarms = true;
    if (ui.lastData) renderHeader(ui.lastData);
    return;
  }
  if (val === '__hide_all_swarms__') {
    ui.showAllSwarms = false;
    const activeSwarm = (ui.lastData?.swarms || []).find((s) => s.id === ui.lastData?.swarm?.id);
    if (activeSwarm && (activeSwarm.isArchived || activeSwarm.matchesActiveRepo === false)) {
      const liveMatch = (ui.lastData?.swarms || []).find(
        (s) => s.matchesActiveRepo !== false && !s.isArchived && s.isLive !== false
      );
      if (liveMatch) {
        ui.selectedSwarmId = liveMatch.id;
        ui.userPinnedSwarm = false;
        syncUrlQuery();
        void pollAll();
        return;
      }
      // This project has no live swarm: go back to its own empty choice, not to the
      // swarm of another project that was being looked at.
      if (activeSwarm.matchesActiveRepo === false) {
        ui.selectedSwarmId = '';
        ui.userPinnedSwarm = false;
        syncUrlQuery();
        void pollAll();
        return;
      }
    }
    if (ui.lastData) renderHeader(ui.lastData);
    return;
  }
  ui.selectedSwarmId = val;
  ui.userPinnedSwarm = Boolean(val);
  if (ui.demoMode && !val.startsWith('demo-')) {
    ui.demoMode = false;
    syncDemoButtonState();
  }
  syncUrlQuery();
  void pollAll();
});

document.getElementById('btn-drain-ready')?.addEventListener('click', (e) => {
  postOperatorAction({ action: 'drain_ready_prs' }, e.currentTarget);
});

document.getElementById('btn-rereview-bounced').addEventListener('click', (e) => {
  postOperatorAction({ action: 'rereview_all_bounced' }, e.currentTarget);
});

document.getElementById('btn-revive').addEventListener('click', (e) => {
  postOperatorAction({ action: 'revive' }, e.currentTarget);
});

document.getElementById('btn-sync-board').addEventListener('click', (e) => {
  showToast('Syncing Projects V2 board…');
  postOperatorAction({ action: 'sync_board' }, e.currentTarget);
});

document.getElementById('btn-refresh').addEventListener('click', (e) => {
  showToast('Refreshing PRs, issues, quota pools, and worktrees…');
  postOperatorAction({ action: 'refresh' }, e.currentTarget);
});

document.getElementById('global-directive-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = document.getElementById('global-directive-input');
  const text = input.value.trim();
  if (!text) return;
  const ok = await postOperatorAction({ action: 'directive', text }, e.currentTarget);
  if (ok) input.value = '';
});

document.getElementById('drawer-backdrop').addEventListener('click', closeDrawer);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && ui.drawerIssue !== null) closeDrawer();
});

// ---------------------------------------------------------------------------
// Render Header Telemetry & Escalation Banner
// ---------------------------------------------------------------------------

function formatSwarmOptionLabel(s, { duplicateTitles = new Set(), showRepo = false, demo = false } = {}) {
  const baseTitle = String(s.title || 'Coordinator Swarm').trim();
  const isArchived = Boolean(s.isArchived) || s.isLive === false;
  const prefix = demo ? '🎭 DEMO · ' : isArchived ? 'Archived · ' : '🟢 LIVE · ';
  const needsShortId =
    !demo &&
    !s.isLocalBoard &&
    s.shortId &&
    s.shortId !== 'local' &&
    !String(s.id || '').startsWith('local-') &&
    duplicateTitles.has(baseTitle);
  const idSuffix = needsShortId ? ` · #${s.shortId}` : '';
  const repoSuffix =
    showRepo && s.repoSlug && !baseTitle.includes(s.repoSlug) ? ` (${s.repoSlug})` : '';
  return `${prefix}${baseTitle}${idSuffix}${repoSuffix}`;
}

function buildSwarmSelectHtml(swarms, activeSwarmId, isDemo) {
  if (!swarms.length) {
    return `<option value="">No active swarm for this project</option>`;
  }
  if (isDemo) {
    return swarms
      .map(
        (s) =>
          `<option value="${esc(s.id)}">${esc(formatSwarmOptionLabel(s, { demo: true }))}</option>`
      )
      .join('');
  }

  const titleCounts = new Map();
  for (const s of swarms) {
    const t = String(s.title || '').trim();
    titleCounts.set(t, (titleCounts.get(t) || 0) + 1);
  }
  const duplicateTitles = new Set(
    [...titleCounts.entries()].filter(([, cnt]) => cnt > 1).map(([t]) => t)
  );

  const activeLive = swarms.filter(
    (s) => s.matchesActiveRepo !== false && !s.isArchived && s.isLive !== false
  );
  const activeArchived = swarms.filter(
    (s) => s.matchesActiveRepo !== false && (Boolean(s.isArchived) || s.isLive === false)
  );
  const otherRepos = swarms.filter((s) => s.matchesActiveRepo === false);

  const renderOpt = (s, showRepo = false) =>
    `<option value="${esc(s.id)}">${esc(
      formatSwarmOptionLabel(s, { duplicateTitles, showRepo })
    )}</option>`;

  // This project has no swarm of its own to show: an empty choice stands first, so the
  // list never picks another project's swarm by itself and there is a way back to it.
  const noneForProject = !activeSwarmId;
  const emptyChoice = `<option value="">No active swarm for this project</option>`;

  if (!ui.showAllSwarms) {
    const visible = [...activeLive];
    if (visible.length === 0 && activeArchived.length > 0 && !noneForProject) {
      visible.push(activeArchived[0]);
    }
    if (activeSwarmId && !visible.some((s) => s.id === activeSwarmId)) {
      const selectedObj = swarms.find((s) => s.id === activeSwarmId);
      if (selectedObj) visible.push(selectedObj);
    }
    const hiddenCount = Math.max(0, swarms.length - visible.length);
    const parts = visible.map((s) => renderOpt(s, s.matchesActiveRepo === false));
    if (noneForProject) parts.unshift(emptyChoice);
    if (hiddenCount > 0) {
      parts.push(
        `<option value="__show_all_swarms__">📂 Show archived / other repos (${hiddenCount})…</option>`
      );
    }
    return parts.join('');
  }

  const groups = [];
  if (noneForProject) groups.push(emptyChoice);
  if (activeLive.length > 0) {
    groups.push(
      `<optgroup label="Active Repository · Live">${activeLive
        .map((s) => renderOpt(s, false))
        .join('')}</optgroup>`
    );
  }
  if (activeArchived.length > 0) {
    groups.push(
      `<optgroup label="Active Repository · Archived (${activeArchived.length})">${activeArchived
        .map((s) => renderOpt(s, false))
        .join('')}</optgroup>`
    );
  }
  if (otherRepos.length > 0) {
    groups.push(
      `<optgroup label="Other Repositories (${otherRepos.length})">${otherRepos
        .map((s) => renderOpt(s, true))
        .join('')}</optgroup>`
    );
  }
  if (activeArchived.length + otherRepos.length > 0) {
    groups.push(`<option value="__hide_all_swarms__">▴ Hide archived / other repos</option>`);
  }
  return groups.join('');
}

// Runtime files the board could not read, skipped for their size, or could not save. The
// numbers below may be missing what those files hold, so the page says so.
function renderPluginUpdateNotice(data) {
  const banner = document.getElementById('plugin-update-banner');
  if (!banner) return;
  if (data?.demo || !data?.pluginUpdate?.updatedOnDisk) {
    banner.classList.add('hidden');
    banner.textContent = '';
    return;
  }
  banner.classList.remove('hidden');
  banner.textContent =
    data.pluginUpdate.message || 'The plugin was updated on disk. Restart the board.';
}

function renderDataWarnings(data) {
  const banner = document.getElementById('data-warnings-banner');
  const noticeBox = document.getElementById('data-notices-banner');
  const warnings = Array.isArray(data?.dataWarnings) ? data.dataWarnings : [];
  // Data problems: the red box. They cannot be closed. The demo shows none.
  const problems = data?.demo ? [] : warnings.filter((w) => w.level !== 'info');
  if (banner) {
    banner.classList.remove('is-info');
    if (problems.length === 0) {
      banner.classList.add('hidden');
      banner.innerHTML = '';
    } else {
      banner.classList.remove('hidden');
      banner.innerHTML = `
    <div class="data-warnings-title">
      <span class="pill pill-red">Data problem</span>
      <span>Some runtime files could not be used. Figures on this page may be missing what they hold.</span>
    </div>
    <ul class="data-warnings-list">
      ${problems.map((w) => `<li>${esc(w.message || '')}</li>`).join('')}
    </ul>
  `;
    }
  }
  // Notices: one short line each in a neutral box, the rest behind a toggle, and a close
  // control. A notice this page closed is not drawn again, whatever a late answer says.
  if (!noticeBox) return;
  const notices = warnings.filter(
    (w) => w.level === 'info' && !ui.closedNoticeIds.has(String(w.id || ''))
  );
  const auditLine =
    !ui.demoMode && !data?.demo && data?.projectDataAudit?.hasFindings && data?.projectDataAudit?.line
      ? String(data.projectDataAudit.line)
      : '';
  if (notices.length === 0 && !auditLine) {
    noticeBox.classList.add('hidden');
    noticeBox.innerHTML = '';
    ui.noticesShown = '';
    return;
  }
  // Drawn again only when the list changed, so an opened toggle stays open between polls.
  const shown = JSON.stringify({
    notices: notices.map((w) => [w.id, w.message, w.details || '']),
    auditLine,
  });
  noticeBox.classList.remove('hidden');
  if (shown === ui.noticesShown) return;
  ui.noticesShown = shown;
  const auditHtml = auditLine
    ? `
    <div class="data-notice" data-audit-notice="1">
      <span class="pill">Notice</span>
      <span class="data-notice-text">${esc(auditLine)}</span>
      <button type="button" class="btn btn-secondary btn-xs data-notice-action" data-open-audit-cleanup="1">Review &amp; clean up…</button>
    </div>`
    : '';
  noticeBox.innerHTML =
    notices
      .map(
        (w) => `
    <div class="data-notice">
      <span class="pill">Notice</span>
      <span class="data-notice-text">${esc(w.message || '')}</span>
      ${
        w.closable && w.id
          ? `<button type="button" class="data-notice-close" data-close-notice="${esc(
              w.id
            )}" aria-label="Close this notice" title="Close">×</button>`
          : ''
      }
      ${
        w.details
          ? `<details class="data-notice-details"><summary>Details</summary><div>${esc(
              w.details
            )}</div></details>`
          : ''
      }
    </div>`
      )
      .join('') + auditHtml;
  noticeBox.querySelectorAll('[data-close-notice]').forEach((btn) => {
    btn.addEventListener('click', () => closeDataNotice(btn.getAttribute('data-close-notice')));
  });
  noticeBox.querySelectorAll('[data-open-audit-cleanup]').forEach((btn) => {
    btn.addEventListener('click', () => openAuditCleanupModal());
  });
}

// Closes one notice. The board remembers it until it restarts; nothing is saved.
async function closeDataNotice(id) {
  if (!id) return;
  ui.closedNoticeIds.add(String(id));
  renderDataWarnings(ui.lastData);
  try {
    const res = await apiFetch('/api/notice/close', {
      method: 'POST',
      body: JSON.stringify({ id: String(id), demo: ui.demoMode }),
    });
    const out = await res.json();
    if (!res.ok || out.ok === false) throw new Error(out.error || `Request failed (${res.status})`);
  } catch (err) {
    ui.closedNoticeIds.delete(String(id));
    renderDataWarnings(ui.lastData);
    showToast(`The notice could not be closed: ${err?.message || err}`, true);
  }
}

// Audit Cleanup Modal
const auditModalState = {
  open: false,
  loading: false,
  submitting: false,
  report: null,
  selectedMarks: new Set(),
  selectedLanes: new Set(),
  error: '',
  errorStale: false,
  result: null,
};

function auditContextParams() {
  return {
    workspaceUri: ui.workspaceUri || '',
    workspaceUris: Array.isArray(ui.workspaceUris) ? ui.workspaceUris : [],
    conversationId: window.sidecar?.conversationId || '',
    swarmId: ui.selectedSwarmId || '',
  };
}

function groupOptionalWorkLanes(report) {
  const lanes = new Map();
  for (const row of Array.isArray(report?.historyRows) ? report.historyRows : []) {
    if (row?.reasonCode !== 'unknown_work_lane') continue;
    const slug = String(row.workstreamSlug || '').trim();
    if (!slug) continue;
    const cur = lanes.get(slug) || { slug, rows: [] };
    cur.rows.push(row);
    lanes.set(slug, cur);
  }
  return [...lanes.values()].sort((a, b) => a.slug.localeCompare(b.slug));
}

function computeSelectedAuditRemovalCount(report, selectedMarks, selectedLanes) {
  if (!report) return 0;
  const autoRows = (Array.isArray(report.historyRows) ? report.historyRows : []).filter(
    (r) => r?.reasonCode === 'another_project' || r?.reasonCode === 'no_evidence'
  );
  const banners = Array.isArray(report.dismissedBanners) ? report.dismissedBanners : [];
  const laneRows = (Array.isArray(report.historyRows) ? report.historyRows : []).filter(
    (r) => r?.reasonCode === 'unknown_work_lane' && selectedLanes.has(String(r.workstreamSlug || ''))
  );
  const marks = (Array.isArray(report.scorecardMarks) ? report.scorecardMarks : []).filter((m) =>
    selectedMarks.has(`${m.field}:${m.key}`)
  );
  return autoRows.length + banners.length + laneRows.length + marks.length;
}

function closeAuditCleanupModal() {
  auditModalState.open = false;
  auditModalState.loading = false;
  auditModalState.submitting = false;
  document.getElementById('audit-cleanup-modal-backdrop')?.classList.add('hidden');
  document.getElementById('audit-cleanup-modal')?.classList.add('hidden');
}

async function openAuditCleanupModal() {
  if (ui.demoMode) return;
  auditModalState.open = true;
  auditModalState.loading = true;
  auditModalState.submitting = false;
  auditModalState.report = null;
  auditModalState.selectedMarks = new Set();
  auditModalState.selectedLanes = new Set();
  auditModalState.error = '';
  auditModalState.errorStale = false;
  auditModalState.result = null;
  document.getElementById('audit-cleanup-modal-backdrop')?.classList.remove('hidden');
  document.getElementById('audit-cleanup-modal')?.classList.remove('hidden');
  renderAuditCleanupModal();
  await loadAuditCleanupReport();
}

async function loadAuditCleanupReport() {
  auditModalState.loading = true;
  auditModalState.error = '';
  auditModalState.errorStale = false;
  auditModalState.result = null;
  auditModalState.selectedMarks = new Set();
  auditModalState.selectedLanes = new Set();
  renderAuditCleanupModal();
  try {
    const ctx = auditContextParams();
    const qs = new URLSearchParams();
    if (ctx.swarmId) qs.set('swarmId', ctx.swarmId);
    if (ctx.conversationId) qs.set('conversationId', ctx.conversationId);
    if (ctx.workspaceUri) qs.set('workspaceUri', ctx.workspaceUri);
    if (ctx.workspaceUris.length > 1) qs.set('workspaceUris', JSON.stringify(ctx.workspaceUris));
    const res = await apiFetch(`/api/audit-project-data?${qs.toString()}`);
    const out = await res.json();
    if (!res.ok || out?.ok === false) {
      auditModalState.report = null;
      auditModalState.error =
        out?.error || out?.errors?.[0]?.message || `Could not audit project data (${res.status}).`;
    } else {
      auditModalState.report = out;
    }
  } catch (err) {
    auditModalState.report = null;
    auditModalState.error = `Could not audit project data: ${err?.message || err}`;
  } finally {
    auditModalState.loading = false;
    renderAuditCleanupModal();
  }
}

async function submitAuditCleanupRemoval() {
  const rep = auditModalState.report;
  if (!rep || auditModalState.submitting || rep.liveSwarmActive) return;
  const count = computeSelectedAuditRemovalCount(
    rep,
    auditModalState.selectedMarks,
    auditModalState.selectedLanes
  );
  if (count === 0) return;

  auditModalState.submitting = true;
  auditModalState.error = '';
  auditModalState.errorStale = false;
  renderAuditCleanupModal();
  try {
    const ctx = auditContextParams();
    const res = await apiFetch('/api/audit-project-data/remove', {
      method: 'POST',
      body: JSON.stringify({
        reportFingerprint: rep.reportFingerprint,
        removeMarks: [...auditModalState.selectedMarks],
        removeLanes: [...auditModalState.selectedLanes],
        workspaceUri: ctx.workspaceUri,
        workspaceUris: ctx.workspaceUris,
        conversationId: ctx.conversationId,
        swarmId: ctx.swarmId,
      }),
    });
    const out = await res.json();
    if (!res.ok || out?.ok === false) {
      const errMsg =
        out?.error || out?.errors?.[0]?.message || `Removal refused (${res.status}).`;
      auditModalState.error = errMsg;
      auditModalState.errorStale = res.status === 409 && /changed|fingerprint/i.test(errMsg);
      if (out?.liveSwarmActive && auditModalState.report) {
        auditModalState.report = { ...auditModalState.report, liveSwarmActive: true, liveSwarmError: errMsg };
      }
      renderAuditCleanupModal();
      return;
    }
    auditModalState.result = out;
    renderAuditCleanupModal();
    await pollAll();
  } catch (err) {
    auditModalState.error = `Removal failed: ${err?.message || err}`;
    renderAuditCleanupModal();
  } finally {
    auditModalState.submitting = false;
    if (!auditModalState.result) renderAuditCleanupModal();
  }
}

function renderAuditCleanupModal() {
  const modal = document.getElementById('audit-cleanup-modal');
  if (!modal || !auditModalState.open) return;

  const rep = auditModalState.report;
  const repoLabel = rep?.repo?.repoSlug
    ? `${rep.repo.repoSlug}${rep.repo.repoRoot ? ` (${rep.repo.repoRoot})` : ''}`
    : rep?.repo?.repoRoot || '';

  const headerHtml = `
    <div class="audit-modal-header">
      <div>
        <h2 id="audit-cleanup-modal-title">Review &amp; clean up project data</h2>
        ${repoLabel ? `<div class="audit-modal-sub mono">${esc(repoLabel)}</div>` : ''}
      </div>
      <button type="button" class="btn btn-secondary btn-xs" data-audit-close="1" aria-label="Close">×</button>
    </div>`;

  if (auditModalState.loading) {
    modal.innerHTML = `
      ${headerHtml}
      <div class="audit-modal-body"><div>Reading saved project data and evidence…</div></div>
      <div class="audit-modal-footer">
        <button type="button" class="btn btn-secondary" data-audit-close="1">Cancel</button>
      </div>`;
    modal.querySelectorAll('[data-audit-close]').forEach((btn) => {
      btn.addEventListener('click', () => closeAuditCleanupModal());
    });
    return;
  }

  if (auditModalState.result) {
    const out = auditModalState.result;
    const copies = Array.isArray(out.copies) ? out.copies : [];
    const rm = out.removedItems || {};
    const removedTotal =
      (rm.historyRows?.length || 0) +
      (rm.workLanes?.length || 0) +
      (rm.dismissedBanners?.length || 0) +
      (rm.scorecardMarks?.length || 0);
    const copiesHtml = copies.length
      ? `
      <div class="audit-modal-section">
        <div class="audit-modal-section-title">Backup copies kept (${copies.length})</div>
        <ul class="audit-modal-list">
          ${copies
            .map(
              (c) =>
                `<li class="audit-modal-item mono">${esc(c.copy)}</li>`
            )
            .join('')}
        </ul>
      </div>`
      : '';
    modal.innerHTML = `
      ${headerHtml}
      <div class="audit-modal-body">
        <div class="audit-modal-success" data-audit-result="1">
          <strong>${esc(
            out.removed
              ? `Removed ${removedTotal} ${removedTotal === 1 ? 'item' : 'items'} after writing verified backups.`
              : 'Nothing was removed; no files changed.'
          )}</strong>
          <div>Backup copies stay beside each file until you delete them by hand.</div>
        </div>
        ${copiesHtml}
      </div>
      <div class="audit-modal-footer">
        <button type="button" class="btn btn-primary" data-audit-close="1">Done</button>
      </div>`;
    modal.querySelectorAll('[data-audit-close]').forEach((btn) => {
      btn.addEventListener('click', () => closeAuditCleanupModal());
    });
    return;
  }

  const autoRows = (Array.isArray(rep?.historyRows) ? rep.historyRows : []).filter(
    (r) => r?.reasonCode === 'another_project' || r?.reasonCode === 'no_evidence'
  );
  const workLanes = groupOptionalWorkLanes(rep);
  const banners = Array.isArray(rep?.dismissedBanners) ? rep.dismissedBanners : [];
  const marks = Array.isArray(rep?.scorecardMarks) ? rep.scorecardMarks : [];
  const handRows = Array.isArray(rep?.nameDiffersWithEvidence) ? rep.nameDiffersWithEvidence : [];
  const count = computeSelectedAuditRemovalCount(
    rep,
    auditModalState.selectedMarks,
    auditModalState.selectedLanes
  );

  const liveBannerHtml = rep?.liveSwarmActive
    ? `<div class="audit-modal-banner" data-audit-live-warning="1">${esc(
        rep.liveSwarmError || 'A live swarm is running on this project; try again after the swarm has ended.'
      )}</div>`
    : '';
  const errorHtml = auditModalState.error
    ? `<div class="audit-modal-error" data-audit-error="1">
        <span>${esc(auditModalState.error)}</span>
        ${
          auditModalState.errorStale
            ? '<button type="button" class="btn btn-secondary btn-xs" data-audit-refresh="1">Refresh audit</button>'
            : ''
        }
      </div>`
    : '';

  const formatRowText = (r) => {
    const label = r.isWorkLane ? `lane ${r.workstreamSlug || 'unknown'} (${r.key})` : r.key;
    const title = r.title ? ` [${r.title}]` : '';
    return `${label}${title} — ${r.reason || ''}`;
  };

  const autoRowsHtml = rep
    ? `<div class="audit-modal-section" data-audit-group="historyRows">
        <div class="audit-modal-section-title">
          <span>History rows with no evidence (${autoRows.length})</span>
          <span class="pill">Included</span>
        </div>
        ${
          autoRows.length === 0
            ? '<div class="audit-modal-sub">None</div>'
            : `<ul class="audit-modal-list">${autoRows
                .map((r) => `<li class="audit-modal-item">${esc(formatRowText(r))}</li>`)
                .join('')}</ul>`
        }
      </div>`
    : '';

  const lanesHtml =
    rep && workLanes.length > 0
      ? `<div class="audit-modal-section" data-audit-group="workLanes">
          <div class="audit-modal-section-title">
            <span>Named work lanes not in swarm records (${workLanes.length})</span>
            <span class="pill">Optional</span>
          </div>
          <ul class="audit-modal-list">
            ${workLanes
              .map((lane) => {
                const checked = auditModalState.selectedLanes.has(lane.slug);
                const detail = lane.rows.map((r) => r.title || r.key).join(', ');
                return `<li class="audit-modal-item">
                  <label style="display:flex;align-items:flex-start;gap:8px;cursor:pointer;">
                    <input type="checkbox" data-audit-lane="${esc(lane.slug)}" ${checked ? 'checked' : ''} />
                    <span><strong class="mono">${esc(lane.slug)}</strong> (${lane.rows.length} ${
                  lane.rows.length === 1 ? 'row' : 'rows'
                }${detail ? `: ${esc(detail)}` : ''})</span>
                  </label>
                </li>`;
              })
              .join('')}
          </ul>
        </div>`
      : '';

  const bannersHtml = rep
    ? `<div class="audit-modal-section" data-audit-group="dismissedBanners">
        <div class="audit-modal-section-title">
          <span>Dismissed banners for other or unknown swarms (${banners.length})</span>
          <span class="pill">Included</span>
        </div>
        ${
          banners.length === 0
            ? '<div class="audit-modal-sub">None</div>'
            : `<ul class="audit-modal-list">${banners
                .map(
                  (b) =>
                    `<li class="audit-modal-item"><span class="mono">${esc(b.key)}</span> — ${esc(
                      b.reason || ''
                    )}</li>`
                )
                .join('')}</ul>`
        }
      </div>`
    : '';

  const marksHtml =
    rep && marks.length > 0
      ? `<div class="audit-modal-section" data-audit-group="scorecardMarks">
          <div class="audit-modal-section-title">
            <span>Scorecard marks matching old shared file (${marks.length})</span>
            <span class="pill">Optional</span>
          </div>
          <ul class="audit-modal-list">
            ${marks
              .map((m) => {
                const id = `${m.field}:${m.key}`;
                const checked = auditModalState.selectedMarks.has(id);
                return `<li class="audit-modal-item">
                  <label style="display:flex;align-items:flex-start;gap:8px;cursor:pointer;">
                    <input type="checkbox" data-audit-mark="${esc(id)}" ${checked ? 'checked' : ''} />
                    <span class="mono">${esc(m.field)}: ${esc(m.key)}</span>
                  </label>
                </li>`;
              })
              .join('')}
          </ul>
        </div>`
      : '';

  const handHtml =
    rep && handRows.length > 0
      ? `<div class="audit-modal-section" data-audit-group="nameDiffersWithEvidence" data-readonly="1">
          <div class="audit-modal-section-title">
            <span>Rows whose project name differs with evidence here (${handRows.length})</span>
            <span class="pill pill-amber">Check by hand — never removed</span>
          </div>
          <ul class="audit-modal-list">
            ${handRows
              .map((r) => `<li class="audit-modal-item">${esc(formatRowText(r))}</li>`)
              .join('')}
          </ul>
        </div>`
      : '';

  const confirmDisabled = !rep || count === 0 || Boolean(rep.liveSwarmActive) || auditModalState.submitting;
  const confirmLabel = auditModalState.submitting
    ? 'Removing (writing backups)…'
    : `Remove ${count} ${count === 1 ? 'item' : 'items'} (backup first)`;

  modal.innerHTML = `
    ${headerHtml}
    <div class="audit-modal-body">
      ${liveBannerHtml}
      ${errorHtml}
      ${autoRowsHtml}
      ${lanesHtml}
      ${bannersHtml}
      ${marksHtml}
      ${handHtml}
    </div>
    <div class="audit-modal-footer">
      <button type="button" class="btn btn-secondary" data-audit-close="1">Cancel</button>
      <button type="button" class="btn btn-danger" data-audit-confirm="1" ${
        confirmDisabled ? 'disabled' : ''
      }>${esc(confirmLabel)}</button>
    </div>`;

  modal.querySelectorAll('[data-audit-close]').forEach((btn) => {
    btn.addEventListener('click', () => closeAuditCleanupModal());
  });
  modal.querySelectorAll('[data-audit-refresh]').forEach((btn) => {
    btn.addEventListener('click', () => loadAuditCleanupReport());
  });
  modal.querySelectorAll('[data-audit-lane]').forEach((chk) => {
    chk.addEventListener('change', (e) => {
      const slug = chk.getAttribute('data-audit-lane') || '';
      if (!slug) return;
      if (e?.target?.checked ?? chk.checked) auditModalState.selectedLanes.add(slug);
      else auditModalState.selectedLanes.delete(slug);
      renderAuditCleanupModal();
    });
  });
  modal.querySelectorAll('[data-audit-mark]').forEach((chk) => {
    chk.addEventListener('change', (e) => {
      const id = chk.getAttribute('data-audit-mark') || '';
      if (!id) return;
      if (e?.target?.checked ?? chk.checked) auditModalState.selectedMarks.add(id);
      else auditModalState.selectedMarks.delete(id);
      renderAuditCleanupModal();
    });
  });
  modal.querySelectorAll('[data-audit-confirm]').forEach((btn) => {
    btn.addEventListener('click', () => submitAuditCleanupRemoval());
  });
}

if (typeof document !== 'undefined') {
  document.getElementById('audit-cleanup-modal-backdrop')?.addEventListener?.('click', () => {
    closeAuditCleanupModal();
  });
  document.addEventListener?.('keydown', (e) => {
    if (e.key === 'Escape' && auditModalState.open) {
      closeAuditCleanupModal();
    }
  });
}
// End Audit Cleanup Modal

function renderArchivedSwarmBanner(data) {
  const banner = document.getElementById('archived-swarm-banner');
  if (!banner) return;
  if (data.demo || !data.swarm?.isArchived) {
    banner.classList.add('hidden');
    banner.innerHTML = '';
    return;
  }
  const reason = data.swarm.retiredReason || 'This swarm run has finished.';
  const prCount = Number(data.swarm.suppressedOpenPrCount || 0);
  const prNote =
    prCount > 0
      ? `Current open pull requests (${prCount}) are hidden so active repository work is not mixed into this archived run.`
      : 'Current repository pull requests are isolated from this archived run.';
  const liveId = String(data.swarm.liveReplacementSwarmId || '').trim();
  const liveTitle = String(data.swarm.liveReplacementTitle || 'Active Swarm').trim();
  banner.classList.remove('hidden');
  banner.innerHTML = `
    <div class="archived-banner-text">
      <span class="pill pill-amber">Archived Swarm</span>
      <span><strong>${esc(data.swarm.title || 'Retired Swarm')}</strong> — ${esc(reason)} ${esc(prNote)}</span>
    </div>
    ${
      liveId
        ? `<button type="button" class="btn btn-success btn-xs" data-switch-live-swarm="${esc(
            liveId
          )}">🟢 Switch to Live · ${esc(liveTitle)}</button>`
        : ''
    }
  `;
  banner.querySelector('[data-switch-live-swarm]')?.addEventListener('click', (e) => {
    const targetId = e.currentTarget.getAttribute('data-switch-live-swarm') || '';
    ui.selectedSwarmId = targetId;
    ui.userPinnedSwarm = false;
    syncUrlQuery();
    void pollAll();
  });
}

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

  const ghSyncPill = document.getElementById('gh-sync-pill');
  if (ghSyncPill) {
    const ghSync = data.githubSync || null;
    const ghMode =
      ghSync?.mode || (ghSync && (ghSync.stale || ghSync.warning) ? 'cached_stale' : 'live');
    if (!data.demo && ghSync && ghMode !== 'live') {
      const lastSyncShort = ghSync.lastSuccessAt
        ? `${ghSync.lastSuccessAt.replace('T', ' ').slice(0, 19)}Z`
        : '';
      ghSyncPill.dataset.syncMode = ghMode;
      if (ghMode === 'rest_fallback') {
        // GraphQL is paused but PRs, backlog, and issues keep refreshing over REST.
        ghSyncPill.textContent = '⚡ GitHub REST';
        ghSyncPill.setAttribute('data-tip-title', 'Live via GitHub REST (GraphQL Paused)');
        ghSyncPill.setAttribute(
          'data-tip',
          `GitHub data is current and refreshing over REST${
            lastSyncShort ? ` (last synced: ${lastSyncShort})` : ''
          }. ${ghSync.warning || 'GraphQL is paused to protect its budget.'}`
        );
      } else {
        ghSyncPill.textContent = '⚡ Cached GitHub';
        ghSyncPill.setAttribute('data-tip-title', 'Serving Persisted GitHub Metadata Cache');
        ghSyncPill.setAttribute(
          'data-tip',
          `Serving canonical on-disk GitHub cache (last synced: ${lastSyncShort || 'cached on disk'}). ${
            ghSync.warning || 'GitHub API temporarily rate-limited or unreachable.'
          }`
        );
      }
      ghSyncPill.classList.remove('hidden');
    } else {
      ghSyncPill.classList.add('hidden');
    }
  }

  const select = document.getElementById('swarm-select');
  const swarms = data.swarms || [];
  const desiredOptions =
    `${ui.demoMode ? 'demo' : 'live'}:${ui.showAllSwarms ? 'all' : 'scoped'}:${data.swarm?.id || ''}::` +
    swarms
      .map(
        (s) =>
          `${s.id}:${s.title}:${s.isLive ? '1' : '0'}:${s.isArchived ? '1' : '0'}:${
            s.matchesActiveRepo === false ? '0' : '1'
          }`
      )
      .join('|');
  if (select.dataset.sig !== desiredOptions) {
    select.dataset.sig = desiredOptions;
    select.innerHTML = buildSwarmSelectHtml(swarms, data.swarm?.id || '', Boolean(data.demo));
  }
  if (data.swarm?.id && select.value !== data.swarm.id) {
    select.value = data.swarm.id;
  }
  if (!data.swarm && !ui.showAllSwarms && select.value !== '') {
    select.value = '';
  }
  // There is nothing to revive when no swarm is shown.
  document.getElementById('btn-revive').disabled = !data.demo && !data.swarm;

  renderArchivedSwarmBanner(data);
  renderPluginUpdateNotice(data);
  renderDataWarnings(data);

  const sub = document.getElementById('header-subtitle');
  const rerevBtn = document.getElementById('btn-rereview-bounced');
  const drainBtn = document.getElementById('btn-drain-ready');

  if (!data.swarm) {
    sub.textContent = data.projectUnknown
      ? 'The board does not know which project this is, so it shows nothing and saves nothing. Open it from a chat in a project, or pick a swarm from the list.'
      : 'No active swarm for this project yet. Start /coordinator or click 🎭 Demo Mode to preview.';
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

  // Escalation Banner (only re-render when escalation key changes so reply input & expansion state are never wiped)
  const escBox = document.getElementById('escalation-container');
  const rawEscKey = data.escalation?.key || '';
  const escKey = rawEscKey && !ui.locallyDismissedKeys.has(rawEscKey) ? rawEscKey : '';
  if (!escKey) {
    escBox.classList.add('hidden');
    escBox.innerHTML = '';
    ui.lastEscalationKey = '';
  } else if (ui.lastEscalationKey !== escKey) {
    ui.lastEscalationKey = escKey;
    escBox.classList.remove('hidden');
    const escData = data.escalation;
    const isRuntimeErr = escData.kind === 'runtime_error';
    const isLoopCap = escData.kind === 'loop_cap';
    const escConvId = String(escData.conversationId || '').trim();
    const escTitle = isRuntimeErr
      ? `🚨 AGENT HALTED ON ERROR · ${esc(escData.source)}`
      : isLoopCap
      ? `🛑 LOOP CIRCUIT BREAKER · ${esc(escData.source)}`
      : `⚠ NEEDS DECISION · ${esc(escData.source)}`;
    const escHint = isRuntimeErr
      ? 'An orchestrator or worker turn aborted on a runtime or 429/503 model capacity error instead of parking cleanly. Automatic API retries still in flight are not reported here.'
      : 'Surfaced when a ticket hits a real product/architecture fork, protected-resource guardrail, or review loop cap.';

    const summaryText = escData.summary || escData.text || '';
    const fullText = escData.fullText || summaryText;
    const options = Array.isArray(escData.options) ? escData.options : [];
    const recommendation = escData.recommendation || '';
    const recOptId = escData.recommendedOptionId || '';
    const recOpt = options.find((o) => o.id === recOptId) || null;
    const isExpanded = ui.expandedEscalationKey === escKey;
    const headlineHtml = escData.headline
      ? `<span class="esc-headline-pill">${linkifyRepoRefs(escData.headline)}</span>`
      : '';

    const optionsHtml =
      options.length > 0
        ? `
          <div class="esc-section">
            <div class="esc-field-label">Options <span class="esc-field-hint">(click to pre-fill reply)</span></div>
            <div class="esc-options-list">
              ${options
                .map((opt, idx) => {
                  const isRec = recOptId && opt.id === recOptId;
                  return `
                    <button type="button" class="esc-option-btn${isRec ? ' is-recommended' : ''}" data-esc-opt-idx="${idx}" ${tipAttr(
                      `Select Option ${opt.id}`,
                      'Click to load this option into the decision input below (edit if needed, or press Send Decision).'
                    )}>
                      <span class="esc-option-text">${linkifyRepoRefs(opt.label)}</span>
                      ${isRec ? `<span class="esc-rec-pill">★ Recommended</span>` : ''}
                    </button>
                  `;
                })
                .join('')}
            </div>
          </div>
        `
        : '';

    const recApproveReply = recOpt
      ? recOpt.replyText
      : recommendation
      ? `Proceed with recommended option: ${recommendation}`
      : '';

    const recommendationHtml = recommendation
      ? `
          <div class="esc-rec-box">
            <div class="esc-rec-copy">
              <span class="esc-field-label">★ Recommendation</span>
              <span class="esc-rec-text">${linkifyRepoRefs(recommendation)}</span>
            </div>
            ${
              recApproveReply
                ? `<button type="button" id="btn-approve-rec" class="btn btn-xs btn-primary" ${tipAttr(
                    'Approve Recommendation in 1 Click',
                    `Immediately send: "${recApproveReply}"`
                  )}>✓ Approve Recommended</button>`
                : ''
            }
          </div>
        `
      : '';

    escBox.innerHTML = `
      <div class="escalation-card${isRuntimeErr ? ' runtime-error is-runtime-error' : ''}">
        <div class="escalation-header">
          <div class="escalation-title-wrap">
            <span ${tipAttr(
              isRuntimeErr ? 'Runtime / Model API Error' : 'Operator Escalation',
              escHint
            )}>${escTitle}</span>
            ${headlineHtml}
          </div>
          <div class="escalation-actions">
            ${
              fullText
                ? `<button type="button" id="btn-toggle-esc-full" class="btn btn-xs btn-secondary" ${tipAttr(
                    'Full Untruncated Message',
                    'Expand or collapse the complete multi-line message without leaving the board.'
                  )}>${isExpanded ? '▴ Hide full message' : '▾ Show full message'}</button>`
                : ''
            }
            ${
              escConvId
                ? `<button type="button" id="btn-open-esc-chat" class="btn btn-xs btn-secondary" ${tipAttr(
                    'Open Full Conversation',
                    'Jump directly to this agent conversation thread in the host window.'
                  )}>Open Chat ↗</button>`
                : ''
            }
            <button type="button" id="btn-dismiss-esc" class="btn btn-xs btn-secondary" ${tipAttr(
              'Dismiss Notice',
              'Hide this escalation banner without sending a message.'
            )}>Dismiss</button>
          </div>
        </div>
        <div class="escalation-body">
          <div class="esc-section">
            <div class="esc-field-label">Summary</div>
            <div class="esc-summary-text">${linkifyRepoRefs(summaryText)}</div>
          </div>
          ${optionsHtml}
          ${recommendationHtml}
          <div id="esc-fulltext-panel" class="esc-fulltext-panel${isExpanded ? '' : ' hidden'}">
            <div class="esc-field-label">Full Message</div>
            <pre class="esc-fulltext-pre">${linkifyRepoRefs(fullText)}</pre>
          </div>
        </div>
        <form id="esc-reply-form" class="control-row">
          <input id="esc-reply-input" type="text" class="input-text" placeholder="${
            isRuntimeErr
              ? 'Optional recovery note (or click Wake Coordinator to resume)…'
              : 'Click an option above or type your decision for Coordinator…'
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
    escBox.querySelectorAll('[data-esc-opt-idx]').forEach((btn) => {
      btn.addEventListener('click', (ev) => {
        if (ev.target instanceof Element && ev.target.closest('a')) return;
        const idx = Number(btn.getAttribute('data-esc-opt-idx'));
        const chosen = options[idx];
        if (!chosen) return;
        escBox.querySelectorAll('.esc-option-btn').forEach((b) => b.classList.remove('is-selected'));
        btn.classList.add('is-selected');
        const inp = document.getElementById('esc-reply-input');
        if (inp) {
          inp.value = chosen.replyText || chosen.label;
          inp.focus();
        }
      });
    });
    const clearEscalationAfterSuccess = () => {
      ui.locallyDismissedKeys.add(escKey);
      escBox.classList.add('hidden');
      escBox.innerHTML = '';
      ui.lastEscalationKey = '';
    };
    const approveBtnEl = document.getElementById('btn-approve-rec');
    const bannerControls = () =>
      [
        document.getElementById('btn-approve-rec'),
        document.getElementById('btn-dismiss-esc'),
        document.getElementById('esc-reply-form')?.querySelector?.('button[type="submit"], button'),
      ].filter(Boolean);
    const bannerIssue =
      escData.issue &&
      (data.tickets || []).some((t) => Number(t?.issue) === Number(escData.issue))
        ? escData.issue
        : undefined;
    approveBtnEl?.addEventListener('click', async () => {
      if (!recApproveReply) return;
      const ok = await postOperatorAction(
        {
          action: 'directive',
          issue: bannerIssue,
          text: recApproveReply,
          escalationKey: escKey,
        },
        bannerControls()
      );
      if (ok) clearEscalationAfterSuccess();
    });
    document.getElementById('btn-toggle-esc-full')?.addEventListener('click', (ev) => {
      const panel = document.getElementById('esc-fulltext-panel');
      if (!panel) return;
      const nowHidden = panel.classList.toggle('hidden');
      ui.expandedEscalationKey = nowHidden ? '' : escKey;
      ev.currentTarget.textContent = nowHidden ? '▾ Show full message' : '▴ Hide full message';
    });
    document.getElementById('btn-open-esc-chat')?.addEventListener('click', () => {
      openConversationInHost(escConvId);
    });
    const dismissBtnEl = document.getElementById('btn-dismiss-esc');
    dismissBtnEl.addEventListener('click', async () => {
      const ok = await postOperatorAction(
        { action: 'dismiss_escalation', key: escKey },
        bannerControls()
      );
      if (ok) clearEscalationAfterSuccess();
    });
    const replyFormEl = document.getElementById('esc-reply-form');
    replyFormEl.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const inputEl = document.getElementById('esc-reply-input');
      const rawVal = inputEl.value.trim();
      const val =
        rawVal ||
        (isRuntimeErr
          ? 'Recover halted agent turn, switch off any 429/503 capacity-exhausted model slug, and resume active ticket gates.'
          : '');
      if (!val) return;
      const ok = await postOperatorAction(
        {
          action: 'directive',
          issue: bannerIssue,
          text: val,
          escalationKey: escKey,
        },
        bannerControls()
      );
      if (ok) {
        inputEl.value = '';
        clearEscalationAfterSuccess();
      }
    });
  }
  syncTooltipAtPointer();
}

// ---------------------------------------------------------------------------
// Gate 0 · Up Next Collapsible Backlog Queue
// ---------------------------------------------------------------------------

// 'warn_locked' is the current status kind; 'locked_warning' is accepted for older sidecars.
function isLockedWarning(it) {
  return it?.statusKind === 'warn_locked' || it?.statusKind === 'locked_warning';
}

function renderUpNextBundles(bundles) {
  if (!bundles.length) return '';
  return bundles
    .map((bc, idx) => {
      const files = (bc.sharedFiles || []).slice(0, 4);
      const moreFiles = (bc.sharedFiles || []).length - files.length;
      const inferred = bc.overlapSource === 'shared_contract';
      const sourceTip = inferred
        ? `At least one of these tickets names no code file, so it is assumed to edit the repo's shared core files (${(
            bc.inferredSharedFiles || []
          ).join(', ')}).`
        : 'These tickets name the same code files.';
      return `
        <div class="up-next-row up-next-bundle">
          <div class="worker-line" style="flex-wrap:wrap; gap:6px;">
            <span class="pill pill-violet mono" ${tipAttr(
              'Bundle Candidate',
              `One compound worker and one PR for ${bc.closesClause}. ${sourceTip}`
            )}>📦 ${esc(bc.branchSlug)}</span>
            ${bc.area ? `<span class="pill mono">${esc(bc.area)}</span>` : ''}
            <span class="mono">${esc(bc.closesClause)}</span>
          </div>
          <div class="worker-line" style="flex-wrap:wrap; gap:6px;">
            <span class="pill mono ${inferred ? 'pill-sky' : 'pill-green'}" ${tipAttr(
              'Shared Files',
              `${sourceTip} Shared: ${(bc.sharedFiles || []).join(', ') || 'none listed'}.`
            )}>${inferred ? 'shared core' : 'same files'}: ${esc(files.join(', '))}${
        moreFiles > 0 ? ` +${moreFiles}` : ''
      }</span>
            ${
              (bc.activeEditOverlaps || []).length
                ? `<span class="pill pill-amber mono" ${tipAttr(
                    'Open PR Overlap',
                    `Files under active edit in open PRs: ${bc.activeEditOverlaps.join(', ')}.`
                  )}>⚠ ${bc.activeEditOverlaps.length} locked</span>`
                : ''
            }
            <button
              type="button"
              class="btn btn-primary btn-xs"
              data-dispatch-bundle="${idx}"
              data-stop-card="1"
              ${tipAttr(
                `Dispatch Bundle ${bc.branchSlug}`,
                `Instruct Coordinator to spawn one compound worker ${bc.branchSlug} on a single branch and PR (${bc.closesClause}).`
              )}
            >Dispatch Bundle</button>
          </div>
        </div>
      `;
    })
    .join('');
}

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
      upNext.lockedFilesCount === 0 &&
      !(upNext.notReady?.count > 0))
  ) {
    bar.classList.add('hidden');
    bar.innerHTML = '';
    return;
  }

  const base = data?.repo?.webBaseUrl || currentWebBaseUrl();
  const allDisjointIds = Array.isArray(upNext.disjointReadyIds) ? upNext.disjointReadyIds : [];
  // The wave launches one worker per ticket, so it skips tickets that belong to a bundle
  // candidate and stops at the host's recommended lane count.
  const disjointIds = Array.isArray(upNext.waveDispatchIds) ? upNext.waveDispatchIds : allDisjointIds;
  const bundles = Array.isArray(upNext.bundleCandidates) ? upNext.bundleCandidates : [];
  const bundledCount = Array.isArray(upNext.bundledReadyIds) ? upNext.bundledReadyIds.length : 0;
  const deferredCount = Array.isArray(upNext.waveDeferredIds) ? upNext.waveDeferredIds.length : 0;
  const waveLanes =
    upNext.recommendedWaveLanes || data?.repo?.hostCapacity?.recommendedWaveLanes || 0;
  const waveNote =
    (waveLanes ? ` Capped at ${waveLanes} worker lanes for this host.` : '') +
    (deferredCount ? ` ${deferredCount} more ready ticket(s) wait for the next wave.` : '') +
    (bundledCount
      ? ` ${bundledCount} ticket(s) that share files are left for the bundle buttons.`
      : '');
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
        ${renderUpNextBundles(bundles)}
        ${
          !(upNext.items || []).length
            ? `<div class="up-next-row"><span style="color:var(--muted-foreground,#94a3b8)">No unscheduled ready or soft-ready tickets outside active swarm gates (${upNext.lockedFilesCount} locked files across open PRs).</span></div>`
            : (upNext.items || [])
                .map((it) => {
                  const rowCls =
                    isLockedWarning(it)
                      ? 'warn-lock'
                      : it.statusKind === 'soft_ready'
                      ? 'soft-ready'
                      : '';
                  const badgeCls =
                    it.statusKind === 'disjoint'
                      ? 'pill-green'
                      : isLockedWarning(it)
                      ? 'pill-amber'
                      : 'pill-sky';
                  const lockTip =
                    isLockedWarning(it) && it.mentionedLockedFiles?.length
                      ? `Mentions files currently touched by open PRs: ${it.mentionedLockedFiles
                          .map((m) => `${m.path} (${(m.prs || []).map((p) => `PR #${p}`).join(', ')})`)
                          .join('; ')}`
                      : it.statusKind === 'soft_ready'
                      ? `Blocked only by in-flight PR(s) ${(it.blockerOpenPrs || [])
                          .map((p) => `PR #${p}`)
                          .join(', ')} (blockers: ${(it.openBlockers || []).map((b) => `#${b}`).join(', ')}).`
                      : 'Zero mentioned files collide with in-flight open PR file locks — safe to dispatch immediately.';

                  const linkedPrBadges =
                    isLockedWarning(it)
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
                              >E#${esc(it.epic)} ↗</a>`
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
                              >PR #${esc(prNum)} ↗</a>`
                          )
                          .join('')}
                        <button
                          type="button"
                          class="btn btn-secondary btn-xs"
                          data-dispatch-issue="${esc(it.issue)}"
                          data-stop-card="1"
                          ${tipAttr(
                            `Dispatch #${it.issue} to Gate 1`,
                            `Instruct Coordinator to verify file locks and spawn @dev-${it.issue} in Gate 1.`
                          )}
                        >Dispatch #${esc(it.issue)}</button>
                      </div>
                    </div>
                  `;
                })
                .join('')
        }
      </div>
    `
    : '';
  // Open issues with no ready label: one line, and no row or card for any of them.
  const notReadyHtml =
    upNext.notReady?.count > 0 && upNext.notReady.note
      ? `<span class="up-next-not-ready">${esc(upNext.notReady.note)}</span>`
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
        ${notReadyHtml}
        ${
          disjointIds.length > 0
            ? `<button
                type="button"
                class="btn btn-primary btn-xs"
                data-dispatch-wave="1"
                data-stop-card="1"
                ${tipAttr(
                  'Dispatch Disjoint Wave',
                  `Dispatch ${disjointIds.map((n) => `#${n}`).join(', ')} into Gate 1 — zero mentioned file-lock overlaps with currently open PRs.${waveNote}`
                )}
              >▶ Dispatch Disjoint Wave (${disjointIds.length}${
                waveLanes && deferredCount ? ` of ${disjointIds.length + deferredCount}` : ''
              })</button>`
            : ''
        }
        ${
          bundles.length > 0
            ? `<span class="pill pill-violet mono" ${tipAttr(
                'Bundle Candidates',
                `${bundles.length} group(s) of 2-3 ready tickets edit the same files. Expand the strip to dispatch each as one compound worker and one PR.`
              )}>📦 ${bundles.length} bundle${bundles.length === 1 ? '' : 's'}</span>`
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
  const waveBtn = bar.querySelector('[data-dispatch-wave]');
  waveBtn?.addEventListener('click', () => {
    postOperatorAction({ action: 'dispatch_wave', issues: disjointIds }, waveBtn);
  });
  bar.querySelectorAll('[data-dispatch-bundle]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const bc = bundles[Number(btn.getAttribute('data-dispatch-bundle'))];
      if (bc) {
        postOperatorAction(
          {
            action: 'dispatch_bundle',
            issues: bc.issues,
            branchSlug: bc.branchSlug,
          },
          btn
        );
      }
    });
  });
  bar.querySelectorAll('[data-dispatch-issue]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const iss = Number(btn.getAttribute('data-dispatch-issue'));
      if (iss) postOperatorAction({ action: 'dispatch_issue', issue: iss }, btn);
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

  const caret = ui.reviewQueueExpanded ? '▾' : '▸';
  let readyLeafCount = 0;
  let reviewLeafCount = 0;
  let sharedContractCount = 0;
  let otherCount = 0;
  let settledCount = 0;
  for (const q of queue) {
    if (q.tier === 'READY_LEAF') readyLeafCount += 1;
    else if (q.tier === 'REVIEW_LEAF') reviewLeafCount += 1;
    else if (q.tier === 'SHARED_CONTRACT') sharedContractCount += 1;
    else otherCount += 1;
    if (q.ciSettled5m) settledCount += 1;
  }
  const settlingCount = queue.length - settledCount;

  const summaryChips = [];
  if (readyLeafCount > 0) {
    summaryChips.push(`<span class="pill mono pill-green">${readyLeafCount} ready leaf</span>`);
  }
  if (reviewLeafCount > 0) {
    summaryChips.push(`<span class="pill mono pill-sky">${reviewLeafCount} review leaf</span>`);
  }
  if (sharedContractCount > 0) {
    summaryChips.push(`<span class="pill mono pill-amber">${sharedContractCount} shared</span>`);
  }
  if (otherCount > 0) {
    summaryChips.push(`<span class="pill mono">${otherCount} overlap/settling</span>`);
  }
  if (settlingCount > 0) {
    summaryChips.push(
      `<span class="mono" style="font-size:11.5px; color:var(--tone-amber)">${settlingCount} settling</span>`
    );
  } else if (settledCount > 0) {
    summaryChips.push(
      `<span class="mono" style="font-size:11.5px; color:var(--tone-green)">${settledCount}/${queue.length} settled ✓</span>`
    );
  }

  const itemsHtml = ui.reviewQueueExpanded
    ? `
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
                `${q.title} (${ticketLabel(q)}) — Click item to inspect in Peek Drawer, or click PR #${q.prNumber} ↗ to open on GitHub.`
              )}>
                <span class="pill mono ${pillCls}">${esc(q.tierLabel)}</span>
                <a
                  href="${esc(safeHref(q.url))}"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="mono inline-gh-link"
                  data-stop-card="1"
                >PR #${esc(q.prNumber)} ↗</a>
                <span style="max-width:240px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${esc(q.title)}</span>
                ${
                  q.ciSettled5m
                    ? `<span class="mono" style="color:var(--tone-green)">Settled ✓</span>`
                    : `<span class="mono" style="color:var(--tone-amber)">${formatClock(q.settleRemaining)}</span>`
                }
              </div>
            `;
          })
          .join('')}
      </div>
    `
    : '';

  bar.classList.remove('hidden');
  bar.classList.toggle('is-collapsed', !ui.reviewQueueExpanded);
  bar.innerHTML = `
    <div class="review-queue-head">
      <button
        type="button"
        class="up-next-toggle-btn"
        data-toggle-review-queue="1"
        aria-expanded="${String(ui.reviewQueueExpanded)}"
        ${tipAttr(
          'Gate 5 Human Review & Merge Queue (Click to Expand / Collapse)',
          'Orders Ready PRs from fastest zero-conflict leaf unblockers (drain first) to shared-contract PRs (drain last) and PRs still in 5m bot settle. Click to expand or collapse.'
        )}
      >
        <span class="mono">${caret}</span>
        <strong>Gate 5 Human Review Queue (${queue.length})</strong>
        ${summaryChips.join('')}
        ${
          ui.reviewQueueExpanded
            ? `<span style="font-size:12px; color:var(--muted-foreground,#94a3b8)">Ordered: Ready Leaves → Review Leaves → Shared Contracts → Overlaps / Settling</span>`
            : ''
        }
      </button>
      <div class="worker-line" style="flex-wrap:wrap; gap:6px;">
        <button
          type="button"
          id="btn-copy-review-digest"
          class="btn btn-secondary btn-xs"
          data-stop-card="1"
          ${tipAttr(
            'Copy Markdown Review Checklist',
            'Copy a ranked Markdown checklist of all Gate 5 Ready PRs with GitHub links, tier tags, and Adversarial LGTM status.'
          )}
        >📋 Copy Review Digest</button>
        <button
          type="button"
          class="btn btn-secondary btn-xs"
          data-toggle-review-queue="1"
          ${tipAttr(
            'Toggle Gate 5 Review Queue',
            ui.reviewQueueExpanded ? 'Collapse Gate 5 PR rows.' : `Expand all ${queue.length} Gate 5 Ready PR rows.`
          )}
        >${ui.reviewQueueExpanded ? 'Hide' : 'Expand'}</button>
      </div>
    </div>
    ${itemsHtml}
  `;

  bar.querySelectorAll('[data-stop-card]').forEach((el) => {
    el.addEventListener('click', (e) => e.stopPropagation());
  });
  bar.querySelectorAll('[data-toggle-review-queue]').forEach((btn) => {
    btn.addEventListener('click', () => {
      ui.reviewQueueExpanded = !ui.reviewQueueExpanded;
      renderReviewQueueBar();
      syncTooltipAtPointer();
    });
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
  if (pr.ciNotRequired) {
    return pr.localGateOnHead
      ? `<span class="pill pill-green" ${tipAttr(
          `No CI · Local Gate Passed on PR #${pr.number}`,
          `This repository declares "ci": "none". The local verify-gate passed on head commit ${pr.headOid}, which stands in for CI checks.`
        )}>No CI · local gate PASS</span>`
      : `<span class="pill pill-amber" ${tipAttr(
          `No CI · Local Gate Needed on PR #${pr.number}`,
          `This repository declares "ci": "none", and head commit ${pr.headOid} has no passing verify-gate receipt yet. Run coord_cli.py verify-gate on that commit.`
        )}>No CI · local gate needed</span>`;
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
      `Instruct Coordinator to run a delta-scoped cross-family Adversarial Review on head ${pr?.headOid || 'HEAD'} so ${ticketLabel(t)} can return to Gate 5.`
    )}>🔍 Send to Re-Review</button>`;
  } else if (includeActions && rl.cta === 'bounce_to_dev') {
    ctaHtml = `<button type="button" class="btn btn-warn btn-xs" data-bounce-dev="${t.issue}" data-pr-num="${pr?.number || ''}" data-head-oid="${esc(pr?.headOid || '')}" ${tipAttr(
      'Bounce PR to Developer',
      `Wake ${ticketDevHandle(t)} to fix the review findings on PR #${pr?.number || ''}, push a commit, and run delta adversarial re-review.`
    )}>↩ Bounce to Dev</button>`;
  } else if (includeActions && rl.cta === 'assess_bot_pr') {
    ctaHtml = `<button type="button" class="btn btn-warn btn-xs" data-assess-bot-pr="${t.issue}" data-pr-num="${pr?.number || t.issue}" ${tipAttr(
      'Run Full Bot PR Assessment',
      `Instruct Coordinator to run coord_cli.py assess-bot-pr on PR #${pr?.number || t.issue}, post findings, and auto-approve & merge if clean.`
    )}>🔍 Assess Bot PR</button>`;
  } else if (includeActions && rl.cta === 'approve_merge_bot_pr') {
    ctaHtml = `<button type="button" class="btn btn-success btn-xs" data-approve-bot-pr="${t.issue}" data-pr-num="${pr?.number || t.issue}" ${tipAttr(
      'Approve & Merge Bot PR',
      `Override concerns and instruct Coordinator / @pr-mgr to approve and squash-merge Bot PR #${pr?.number || t.issue}.`
    )}>✓ Approve &amp; Merge</button>`;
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
          ${renderIssueRefLink({ issue: t.issue, url: t.issueUrl, title: t.title, label: t.displayId || '', trackerIssues: t.trackerIssues })}
          ${
            t.isBotPr
              ? `<span class="pill pill-violet" ${tipAttr(
                  `Bot-Created PR${t.botAuthor ? ` (@${t.botAuthor})` : ''}`,
                  `Automated dependency or security PR authored by ${
                    t.botAuthor ? `@${t.botAuthor}` : 'a repository bot'
                  }. Coordinator assesses diff safety, semver impact, and gate status before auto-approving and merging (or escalating concerns).`
                )}>🤖 Bot PR</span>`
              : ''
          }
          ${renderEpicPill(t.epic)}
          ${
            t.fastTrack
              ? `<span class="pill pill-sky" ${tipAttr(
                  'Fast-Track Docs / Config Lane',
                  'Pure docs/config/chore change with no runtime behavior changes — skipped Gate 2 red-test audit.'
                )}>⚡ Fast-Track</span>`
              : ''
          }
          ${
            t.acCount > 0
              ? `<span class="pill mono" ${tipAttr(
                  'Acceptance Criteria Spec Trace',
                  `Gate 1 enumerated AC1..AC${t.acCount} for 1-to-1 verification in Gate 2.`
                )}>AC1..AC${esc(t.acCount)}</span>`
              : ''
          }
          ${
            t.paused
              ? `<span class="pill pill-amber" ${tipAttr(
                  'Ticket Paused by Operator',
                  `Coordinator will hold gate transitions on ${ticketLabel(t)} until you click Resume.`
                )}>PAUSED</span>`
              : ''
          }
        </div>
        <div class="worker-line">
          ${
            t.gate >= 1 && t.gate <= 5
              ? `<span
                  class="pill mono stage-timer stage-timer-${esc(t.stageTone || 'normal')}"
                  data-stage-clock="${t.issue}"
                  ${tipAttr(
                    `Time in Gate ${t.gate} (${t.batonLabel || 'active'})`,
                    `In Gate ${t.gate} for ${formatStageDuration(t.stageElapsedSec || 0)}. Active split — Dev: ${
                      Math.round(((t.subPhaseMs?.devMs || 0) / 60000) * 10) / 10
                    }m · verify-gate: ${
                      Math.round(((t.subPhaseMs?.verifyGateMs || 0) / 60000) * 10) / 10
                    }m · Reviewer: ${
                      Math.round(((t.subPhaseMs?.reviewerMs || 0) / 60000) * 10) / 10
                    }m · CI/Settle: ${
                      Math.round(((t.subPhaseMs?.ciSettleMs || 0) / 60000) * 10) / 10
                    }m.`
                  )}
                >⏱ ${esc(formatStageDuration(t.stageElapsedSec || 0))}</span>`
              : ''
          }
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
                >${pr.isDraft ? 'Draft' : 'PR'} #${esc(pr.number)} ↗</a>`
              : ''
          }
          ${prChecksBadge(pr)}
        </div>
      </div>

      <h3 class="card-title" ${tipAttr(
        `Inspect Ticket ${ticketLabel(t)}`,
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
              )}>s${esc(aw.steps)}</span>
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
                      t.subPhase.includes('Bounced') ||
                      t.subPhase.includes('Bot PR concerns') ||
                      t.subPhase === 'BOT_PR_CONCERNS_NEEDS_OPERATOR'
                        ? 'pill-red'
                        : t.subPhase.includes('Needs adv re-review') ||
                          t.subPhase.includes('Needs assessment') ||
                          t.subPhase === 'BOT_PR_NEEDS_ASSESSMENT' ||
                          t.subPhase.startsWith('DRY_RUN_') ||
                          t.subPhase === 'READY_FOR_MANUAL_MERGE'
                        ? 'pill-amber'
                        : t.subPhase.startsWith('⏳ Queued for gate slot') ||
                          t.subPhase.includes('Assessing bot PR') ||
                          t.subPhase === 'BOT_PR_ASSESSING'
                        ? 'pill-violet'
                        : t.subPhase.startsWith('⚙ Running local gate') || t.gate === 4
                        ? 'pill-sky'
                        : 'pill-green'
                    }" ${tipAttr('Current Sub-Stage', explainSubPhase(t.subPhase))}>${esc(t.subPhase)}</span>`
                  : ''
              }
              ${
                t.batonBucket === 'idle_handoff' && (t.batonElapsedSec || 0) >= 180
                  ? `<span
                      class="pill mono pill-amber"
                      data-baton-clock="${t.issue}"
                      ${tipAttr(
                        'Idle Handoff / Relay Wait',
                        `Zero ticket workers are currently running and no remote CI checks are pending (${formatStageDuration(
                          t.batonElapsedSec
                        )} waiting on Coordinator or reviewer wakeup).`
                      )}
                    >⚠ Idle handoff · ${esc(formatStageDuration(t.batonElapsedSec))}</span>`
                  : ''
              }
              ${
                lg?.badge
                  ? `<span class="pill mono ${lg.tripped ? 'pill-red' : lg.warn ? 'pill-amber' : ''}" ${tipAttr(
                      'Review Loop Circuit Breaker',
                      lgTipBody
                    )}>${esc(lg.badge)}</span>`
                  : ''
              }
              ${(t.bounceOrigins || [])
                .map(
                  (orig) =>
                    `<span class="pill pill-amber mono" ${tipAttr(
                      '5-Bucket Bounce Origin',
                      `Tagged ORIGIN: ${orig} — tracked in the board history file for Scorecard repeat-pitfall detection.`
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
              'Stop back-and-forth review rounds immediately: Coordinator decides once, routes non-P0 items to Nit Collector, and advances or escalates a single blocker.'
            )}>⏭ Break Loop</button>
          </div>
          <div class="bounce-detail">${esc(lg.reason || 'Reached hard iteration cap — stop review loop and decide once.')}</div>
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
                  <span style="color:var(--tone-green); font-weight:500;">${esc(formatSettleShortLabel(settleTotal))} Bot Settle</span>
                  <span class="mono" style="color:var(--tone-green); font-weight:600;">${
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
                ? ` · <span style="color:var(--tone-green)" ${tipAttr(
                    'Cross-Family Adversarial LGTM Verified',
                    `Opposite-family Adversarial Reviewer posted LGTM matching current head commit ${pr.headOid}.`
                  )}>Adv LGTM ✓ (${esc(pr.headOid)})</span>`
                : pr.pureMainMergeSinceAdvLgtm
                ? ` · <span style="color:var(--tone-green)" ${tipAttr(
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
                  )}>⚠ Shares files w/ PR ${pr.overlappingOpenPrs.map((o) => `#${esc(o.pr)}`).join(', ')}</span>`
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
          `Slide open the detailed inspector for ${ticketLabel(t)}: review status, worker transcripts, board timeline, branch files, and operator actions.`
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
                  t.paused ? `Resume Ticket ${ticketLabel(t)}` : `Pause Ticket ${ticketLabel(t)}`,
                  t.paused
                    ? `Lift the operator hold on ${ticketLabel(t)} and tell Coordinator to resume advancing gates.`
                    : `Hold gate transitions on ${ticketLabel(t)} while letting all other parallel tickets continue.`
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
  const stalePaused =
    data && !data.demo && !data.projectUnknown && Array.isArray(data.stalePausedIssues)
      ? data.stalePausedIssues
      : [];
  const stalePausedHtml =
    stalePaused.length > 0
      ? `
    <div class="review-queue-bar" data-stale-paused-bar="1">
      <div class="review-queue-head">
        <strong>Stale Paused Tickets (${stalePaused.length})</strong>
        <span style="color:var(--muted-foreground,#94a3b8); font-size:12px;">These paused entries have no card on the board. Clear them when no longer needed.</span>
      </div>
      <div class="up-next-list">
        ${stalePaused
          .map((item) => {
            const rawKey = String(item?.key ?? item?.issue ?? '');
            const label = String(item?.label || (item?.issue ? `#${item.issue}` : rawKey));
            const detail = item?.detail ? ` · ${String(item.detail)}` : '';
            return `
          <div class="up-next-row">
            <div class="worker-line" style="flex-wrap:wrap; gap:6px;">
              <span class="pill pill-amber">Stale pause</span>
              <span class="mono" style="font-weight:600">${esc(label)}</span>
              <span style="color:var(--muted-foreground,#94a3b8)">${esc(`No ticket on board (stale)${detail}`)}</span>
            </div>
            <button
              type="button"
              class="btn btn-secondary btn-xs"
              data-clear-stale-pause="${esc(rawKey)}"
              ${tipAttr(`Clear stale pause ${label}`, `Remove ${label} from this project's saved paused list.`)}
            >Clear</button>
          </div>
        `;
          })
          .join('')}
      </div>
    </div>
  `
      : '';
  const bindStaleClearButtons = () => {
    root.querySelectorAll('[data-clear-stale-pause]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const rawKey = btn.getAttribute('data-clear-stale-pause') || '';
        const issueNum = Number(rawKey);
        const payload =
          Number.isInteger(issueNum) && issueNum > 0 && String(issueNum) === rawKey.trim()
            ? { action: 'resume_ticket', issue: issueNum }
            : { action: 'resume_ticket', pauseKey: rawKey };
        postOperatorAction(payload, btn);
      });
    });
  };
  if (!data || !data.swarm) {
    root.innerHTML = `${stalePausedHtml}<div class="empty-gate">No active Coordinator swarm found yet. Run <strong>/coordinator</strong> in chat, or <button type="button" class="btn btn-secondary btn-xs" data-enter-demo="1">🎭 Preview Showcase Wave</button></div>`;
    root.querySelector('[data-enter-demo]')?.addEventListener('click', () => {
      document.getElementById('btn-demo-toggle')?.click();
    });
    bindStaleClearButtons();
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
    ${stalePausedHtml}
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
      postOperatorAction({ action: isPaused ? 'resume_ticket' : 'pause_ticket', issue }, btn);
    });
  });

  root.querySelectorAll('[data-rerun-adv]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const issue = Number(btn.getAttribute('data-rerun-adv'));
      const prNumber = Number(btn.getAttribute('data-pr-num')) || undefined;
      const headOid = btn.getAttribute('data-head-oid') || undefined;
      postOperatorAction({ action: 'rerun_adversarial', issue, prNumber, headOid }, btn);
    });
  });

  root.querySelectorAll('[data-bounce-dev]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const issue = Number(btn.getAttribute('data-bounce-dev'));
      const prNumber = Number(btn.getAttribute('data-pr-num')) || undefined;
      const headOid = btn.getAttribute('data-head-oid') || undefined;
      postOperatorAction({ action: 'bounce_to_dev', issue, prNumber, headOid }, btn);
    });
  });

  root.querySelectorAll('[data-assess-bot-pr]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const issue = Number(btn.getAttribute('data-assess-bot-pr'));
      const prNumber = Number(btn.getAttribute('data-pr-num')) || issue;
      postOperatorAction({ action: 'assess_bot_pr', issue, prNumber }, btn);
    });
  });

  root.querySelectorAll('[data-approve-bot-pr]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const issue = Number(btn.getAttribute('data-approve-bot-pr'));
      const prNumber = Number(btn.getAttribute('data-pr-num')) || issue;
      postOperatorAction({ action: 'approve_merge_bot_pr', issue, prNumber }, btn);
    });
  });

  root.querySelectorAll('[data-break-loop]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const issue = Number(btn.getAttribute('data-break-loop'));
      const prNumber = Number(btn.getAttribute('data-pr-num')) || undefined;
      postOperatorAction({ action: 'break_loop', issue, prNumber }, btn);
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

  bindStaleClearButtons();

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
  };

  // A time figure is a median with its p90 and sample size, for example "70m" over
  // "median · p90 86m · n=3". A figure with no samples shows a dash.
  const statOf = (st) => ({
    median: Number(st?.median || 0),
    p90: Number(st?.p90 || 0),
    n: Number(st?.n || 0),
  });
  const statValue = (st, unit = 'm') => (st.n > 0 ? `${st.median}${unit}` : '—');
  // `sample` names what was counted, so two figures over different samples are not read
  // as one: the headline tiles count merged tickets, the gate and step figures count
  // every finished step.
  const statSub = (st, unit = 'm', sample = 'merged tickets') =>
    `median · p90 ${st.p90}${unit} · n=${st.n} ${sample}`;
  const workingStat = statOf(k.workingMinutes);
  const pausedStat = statOf(k.pausedOrOfflineMinutes);
  const humanWaitStat = statOf(k.humanWaitMinutes);
  const workerStepStat = statOf(k.workerSteps);
  const activityWindow = Number(sc.activityWindowMinutes || 60);
  const escapeCounts = k.humanEscapes || null;
  // A rate with no sample is unknown: it shows as a dash, never as 0% or 100%.
  const pctText = (pct) => (typeof pct === 'number' ? `${pct}%` : '—');
  const sampleNote = (n) =>
    typeof n === 'number'
      ? ` <span style="color:var(--muted-foreground,#94a3b8)">(n=${n})</span>`
      : '';
  // Review rounds: the median, with the p90 and the number of tickets.
  const roundsCell = (r) =>
    r && Number(r.n) > 0
      ? `${r.median} <span style="color:var(--muted-foreground,#94a3b8)">(p90 ${r.p90}, n=${r.n})</span>`
      : '—';
  const ROUND_DEFINITION =
    'A review round is one verdict on record: a request for changes or a clean pass. A clean pass recorded twice in a row counts once. When a change request carries its own round number and it is higher than the count, the number is used. The figure is the median per ticket, with the p90 and the number of tickets.';
  const gate2Clean = k.gate2Clean || null;
  const gate4Clean = k.gate4Clean || null;
  const bouncedRate = k.bounced || null;
  const reviewsFromRecords = k.reviewSource !== 'history rows';
  // The escape rate is a number only when every escape record is classified. Until then
  // it is unknown: the tile shows a dash and the reason, never a figure or a colour that
  // would read as good or bad.
  const escapeRateKnown = typeof k.humanEscapeRatePct === 'number';
  const escapeRateReason = String(escapeCounts?.rateReason || '');

  if (k.trackedTickets === 0) {
    root.innerHTML = `
      <div class="score-panel">
        <h2>No Outcome Ledger History Yet (${esc(sc.repo?.repoSlug || 'local')})</h2>
        <p style="margin:0; color:var(--muted-foreground,#94a3b8)">
          As tickets move across Gates 1–6, Swarm Coordinator records deduplicated gate durations, model pairings, 5-bucket bounce origins, and human review escapes in <span class="mono">.agents/coordinator/runtime/board_ledger.jsonl</span>. Click <strong>🎭 Demo Mode</strong> above to explore a 14-ticket showcase scorecard.
        </p>
      </div>
    `;
    syncTooltipAtPointer();
    return;
  }

  // Worker gates share one scale. A person's review can take far longer, so its bar is
  // capped at full width.
  const maxGateMin = Math.max(
    1,
    ...(sc.gateCycleTimes || []).filter((g) => g.kind !== 'human').map((g) => g.medianMinutes || 0)
  );
  const maxOriginCount = Math.max(1, ...(sc.bounceOrigins || []).map((o) => o.count || 0));
  const webBase = sc.repo?.webBaseUrl || currentWebBaseUrl();
  const activeWindow = sc.window === 'last20' || ui.scorecardWindow === 'last20' ? 'last20' : 'all';
  const totalAllTime = Number(sc.totalTrackedAllTime ?? k.trackedTickets);

  // Per-item verdicts: every row in the panels below says what to do with it and why,
  // and the button that matches the verdict is the highlighted one.
  const recTone = {
    do: 'pill-green',
    blocked: 'pill-amber',
    analyze: 'pill-sky',
    watch: '',
    dont: 'pill-red',
    done: 'pill-green',
  };
  const recShort = {
    do: '✅ do',
    blocked: '🧹 compact first',
    analyze: '🔎 analyze',
    watch: '👀 watch',
    dont: "🛑 don't act",
    done: '✓ done',
  };
  const recSummary = sc.recommendationSummary || {};
  const recStatusBadge = (rec) => {
    if (!rec?.actionStatus) return '';
    if (rec.actionStatus === 'requested') {
      return '<span class="pill mono pill-amber">Requested · awaiting Coordinator</span>';
    }
    if (rec.actionStatus === 'acknowledged') {
      return '<span class="pill mono pill-sky">Acknowledged · in progress</span>';
    }
    if (rec.actionStatus === 'declined') {
      return `<span class="pill mono pill-red">Declined${
        rec.declinedReason ? `: ${esc(rec.declinedReason)}` : ''
      }</span>`;
    }
    if (rec.actionStatus === 'done' && rec.effect) {
      const effTone =
        rec.effect.status === 'did_not_move'
          ? 'pill-amber'
          : rec.effect.status === 'improved' || rec.effect.status === 'held_at_zero'
          ? 'pill-green'
          : '';
      return `<span class="pill mono ${effTone}">${esc(rec.effect.summary)}</span>`;
    }
    return '';
  };
  const recLine = (rec) =>
    rec
      ? `<div class="rec-line rec-${esc(rec.verdict)}"><span class="pill mono ${
          recTone[rec.verdict] || ''
        }">${esc(rec.label)}</span>${recStatusBadge(rec)}<span>${linkifyRepoRefs(
          rec.why || '',
          webBase
        )}</span></div>`
      : '';
  const recPills = (summary) =>
    summary
      ? Object.keys(recShort)
          .filter((key) => Number(summary[key] || 0) > 0)
          .map(
            (key) =>
              `<span class="pill mono ${recTone[key]}" data-rec-count="${key}">${summary[key]} ${esc(
                recShort[key]
              )}</span>`
          )
          .join('')
      : '';
  const btnCls = (rec, key, fallback) =>
    !rec
      ? fallback
      : rec.actionKey === key && (rec.verdict === 'do' || rec.verdict === 'blocked')
      ? 'btn-primary'
      : 'btn-secondary';
  // An item whose action is with the Coordinator, or finished, offers no button.
  const actionSettled = (rec) =>
    rec?.actionStatus === 'requested' ||
    rec?.actionStatus === 'acknowledged' ||
    rec?.actionStatus === 'done';
  const analyzeBtn = (rec, list, idx) =>
    rec?.actionKey === 'analyze_item' && !actionSettled(rec)
      ? `<button
          type="button"
          class="btn btn-primary btn-xs"
          data-analyze-item="${list}:${idx}"
          ${tipAttr(
            'Ask Coordinator to Analyze',
            'Ask the Coordinator to read the related tickets and PRs and report one of: a fast check, one area rule, or no common cause. Nothing is changed until you pick.'
          )}
        >${esc(rec.buttonLabel || '🔎 Ask Coordinator to Analyze')}</button>`
      : '';
  const pitCands = sc.pitfallCandidates || [];
  const pitBlips = sc.singlePrBlips || [];
  const latResolved = sc.latencyResolved || [];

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

  // Operator Action Brief: the few highest-value actions, each with the evidence, the
  // expected effect, and why the other option is worse. Always shown, so it needs no
  // expand state and survives poll refreshes.
  const health = sc.pitfallHealth || null;
  const pitfallsBloated = health?.status === 'bloated';
  const briefCards = Array.isArray(sc.operatorBrief) ? sc.operatorBrief : [];
  const tierTone = {
    deterministic_check: 'green',
    wave_config: 'sky',
    pitfall_rule: 'violet',
    do_not: 'red',
  };
  const healthPillHtml = health
    ? `<span class="pill mono ${pitfallsBloated ? 'pill-red' : 'pill-green'}" ${tipAttr(
        'review-pitfalls.md Budget',
        `${health.bulletCount} of ${health.maxBullets} bullets, ${Math.round(health.byteSize / 1024)} of ${Math.round(
          health.maxBytes / 1024
        )} KiB (about ${health.approxTokens} tokens in each worker prompt). ${
          health.untaggedBullets
        } bullet(s) have no [area:*] tag. ${
          pitfallsBloated
            ? 'Over budget: compact before adding rules.'
            : 'Within budget.'
        }`
      )}>📚 Pitfalls ${health.bulletCount}/${health.maxBullets} · ${
        pitfallsBloated ? 'over budget' : 'in budget'
      }</span>`
    : '';
  const gate2 = sc.gate2Churn || null;
  const gate2PillHtml =
    gate2 && gate2.evaluated > 0
      ? `<span class="pill mono ${gate2.detected ? 'pill-amber' : 'pill-green'}" ${tipAttr(
          'Gate 2 Clean Rate',
          `${gate2.evaluated - gate2.churned} of the ${gate2.evaluated} tickets that reached test review and left it had no change requested. Tickets still in test review and fast-track tickets are not counted.${
            gate2.topOriginLabel ? ` Most common finding: ${gate2.topOriginLabel}.` : ''
          }${
            gate2.rowsWithoutFinding > 0
              ? ` ${gate2.rowsWithoutFinding} of ${gate2.changeRequests} change requests on record name no finding.`
              : ''
          }`
        )}>🧪 Gate 2 clean ${gate2.gate2CleanPct}% (${gate2.evaluated - gate2.churned} of ${gate2.evaluated})</span>`
      : '';
  const coverage = sc.areaLabelCoverage || null;
  const coveragePillHtml = coverage?.needsLabels
    ? `<span class="pill mono pill-amber" ${tipAttr(
        'Area Labels Missing',
        `${coverage.unlabeled} of ${coverage.total} tickets have no area:* label and are grouped by a guess from their files. Run "${coverage.helper}" to see proposed labels.`
      )}>🏷 ${coverage.unlabeledPct}% unlabeled</span>`
    : '';
  // Open by default; the operator can fold it away and it stays folded across refreshes.
  const briefExpanded = ui.scorePanelsExpanded?.brief !== false;
  const briefDontCount = briefCards.filter((b) => b.tierKey === 'do_not').length;
  const briefSentCount = briefCards.filter((b) => b.tierKey !== 'do_not' && b.requested).length;
  const briefDoCount = briefCards.length - briefDontCount - briefSentCount;
  const briefHtml =
    briefCards.length || healthPillHtml || gate2PillHtml
      ? `
    <section id="score-panel-brief" class="score-panel operator-brief ${briefExpanded ? '' : 'is-collapsed'}">
      <div class="review-queue-head">
        <button
          type="button"
          class="up-next-toggle-btn"
          data-toggle-score-panel="brief"
          aria-expanded="${String(briefExpanded)}"
          ${tipAttr(
            'Operator Action Brief (Click to Expand / Collapse)',
            'The few highest-value actions for this window, each with the evidence, the expected effect, and why the alternative is worse.'
          )}
        >
          <span class="mono">${briefExpanded ? '▾' : '▸'}</span>
          <strong>🎯 Operator Action Brief (Do / Don't)</strong>
          ${
            briefExpanded
              ? `<span style="font-size:12px; color:var(--muted-foreground,#94a3b8)">${
                  briefCards.length
                    ? `Top ${briefCards.length} by expected effect`
                    : 'Nothing needs action in this window'
                }</span>`
              : `${
                  briefDoCount > 0
                    ? `<span class="pill mono pill-green" data-brief-count="do">${briefDoCount} to do</span>`
                    : ''
                }${
                  briefSentCount > 0
                    ? `<span class="pill mono" data-brief-count="sent">${briefSentCount} sent ✓</span>`
                    : ''
                }${
                  briefDontCount > 0
                    ? `<span class="pill mono pill-red" data-brief-count="dont">${briefDontCount} don't</span>`
                    : ''
                }${
                  briefCards.length === 0
                    ? `<span class="pill mono pill-green">nothing needs action ✓</span>`
                    : ''
                }`
          }
        </button>
        <div class="worker-line" style="flex-wrap:wrap; gap:6px;">
          ${healthPillHtml}${gate2PillHtml}${coveragePillHtml}
          ${
            briefCards.length
              ? `<button
            type="button"
            class="btn btn-secondary btn-xs"
            data-toggle-score-panel="brief"
            ${tipAttr(
              'Toggle Operator Action Brief',
              briefExpanded ? 'Collapse the brief cards.' : `Expand ${briefCards.length} brief card(s).`
            )}
          >${briefExpanded ? 'Hide' : 'Expand'}</button>`
              : ''
          }
        </div>
      </div>
      ${(briefExpanded ? briefCards : [])
        .map(
          (b, briefIdx) => `
        <div class="brief-card brief-${esc(tierTone[b.tierKey] || 'sky')}" data-brief-tier="${esc(b.tierKey)}">
          <div class="worker-line" style="flex-wrap:wrap; gap:6px;">
            <span class="pill mono">${b.rank}</span>
            <span class="pill mono brief-tier-pill">${esc(b.tierLabel)}</span>
            <strong>${esc(b.title)}</strong>
          </div>
          <div class="brief-row"><span class="brief-label">What We Saw</span><span>${linkifyRepoRefs(
            b.evidence,
            webBase
          )}</span></div>
          <div class="brief-row"><span class="brief-label">Recommended Action</span><span>${esc(b.action)}</span></div>
          <div class="brief-row"><span class="brief-label">Expected Impact</span><span>${esc(b.impact)}</span></div>
          <div class="brief-row"><span class="brief-label">Why Not the Alternative</span><span>${esc(b.risk)}</span></div>
          <div class="worker-line brief-actions" style="flex-wrap:wrap; gap:6px;">
            ${
              b.actionState?.state === 'done'
                ? `<span class="pill mono pill-green">Done ✓${
                    b.actionState.link ? ` · ${esc(b.actionState.link)}` : ''
                  }</span>`
                : b.actionState?.state === 'acknowledged'
                ? `<span class="pill mono pill-sky">Acknowledged · in progress</span>`
                : b.requested
                ? `<span class="pill mono pill-green">Sent to Coordinator ✓</span>`
                : b.actionKey === 'compact_pitfalls' || b.operatorAction?.action === 'compact_pitfalls'
                ? `${
                    b.actionState?.state === 'declined'
                      ? `<span class="pill mono pill-red">Declined${
                          b.actionState.reason ? `: ${esc(b.actionState.reason)}` : ''
                        }</span>`
                      : ''
                  }<button
                  type="button"
                  class="btn btn-primary btn-xs"
                  data-brief-action="compact_pitfalls"
                  ${tipAttr(
                    'Compact & Graduate Pitfalls',
                    'Ask the Coordinator to move checkable rules into tests or checks, delete one-off stories, tag what remains, and bring the file back under budget.'
                  )}
                >🧹 Compact & Graduate Pitfalls</button>`
                : b.operatorAction
                ? `${
                    b.actionState?.state === 'declined'
                      ? `<span class="pill mono pill-red">Declined${
                          b.actionState.reason ? `: ${esc(b.actionState.reason)}` : ''
                        }</span>`
                      : ''
                  }<button
                  type="button"
                  class="btn btn-primary btn-xs"
                  data-brief-card="${briefIdx}"
                  ${tipAttr(
                    b.buttonLabel || 'Send to Coordinator',
                    'Hand this recommended action to the Coordinator now. Nothing is sent until you click.'
                  )}
                >${esc(b.buttonLabel || '📨 Send to Coordinator')}</button>`
                : b.tierKey === 'do_not'
                ? `<span class="pill mono">No action needed</span>`
                : ''
            }
            ${
              b.panel
                ? `<button
                  type="button"
                  class="btn btn-secondary btn-xs"
                  data-brief-panel="${esc(b.panel)}"
                  ${tipAttr('Show the Items', 'Open the panel below that lists the items this card is about, each with its own recommendation.')}
                >Show items ▾</button>`
                : ''
            }
          </div>
        </div>
      `
        )
        .join('')}
    </section>
  `
      : '';

  // Escapes of one table row (a model family or a pairing), from the classified escape
  // records: "1 of 12 (8%)". While any record is unclassified the rate is unknown, so the
  // cell shows the count and a dash and takes no colour.
  const escapeCell = (row) => {
    const count = Number(row.humanEscapeCount || 0);
    if (typeof row.humanEscapePct !== 'number') return `${count} (—)`;
    return typeof row.humanEscapeMergedPrs === 'number'
      ? `${count} of ${row.humanEscapeMergedPrs} (${row.humanEscapePct}%)`
      : `${count} (${row.humanEscapePct}%)`;
  };
  const escapeTone = (row) =>
    typeof row.humanEscapePct !== 'number'
      ? 'inherit'
      : Number(row.humanEscapeCount || 0) > 0
      ? 'var(--tone-red)'
      : 'var(--tone-green)';
  // The area of a card. An area guessed from the changed files says so.
  const formatAreaLabel = (raw) => {
    const area = String(raw || '');
    return area.startsWith('inferred:') ? `${area.slice('inferred:'.length)} (inferred)` : area;
  };
  const areaPill = (c) => {
    const area = String(c.area || '');
    const memberAreas = Array.isArray(c.areas) ? c.areas : [];
    const crossPill =
      memberAreas.length >= 2
        ? `<span class="pill mono">AREAS: ${esc(memberAreas.join(', '))}</span>`
        : '';
    if (!c.areaInferred || !area.startsWith('inferred:')) {
      const tip =
        memberAreas.length >= 2 && c.areaProvenance
          ? ` ${tipAttr('Group Area', c.areaProvenance)}`
          : '';
      return `<span class="pill mono pill-amber"${tip}>${esc(area)}</span>${crossPill}`;
    }
    return `<span class="pill mono pill-amber" ${tipAttr(
      'Inferred Area',
      'These tickets carry no area:* label. The area is a guess from the files they changed, or from the title when no file is on record.'
    )}>${esc(formatAreaLabel(area))}</span>${crossPill}`;
  };
  // Why the pull requests of a card are listed together.
  const whyTogether = (c) => {
    const parts = [];
    if ((c.sharedFiles || []).length) parts.push(`they change the same files (${c.sharedFiles.join(', ')})`);
    if ((c.sharedWords || []).length) parts.push(`their findings share words (${c.sharedWords.join(', ')})`);
    const areaNote = Array.isArray(c.areas) && c.areas.length >= 2 ? ` across ${c.areas.join(', ')}` : '';
    return parts.length
      ? `Same cause${areaNote}, and ${parts.join(' and ')}.`
      : 'Same cause in the same area.';
  };
  const pitExpanded = Boolean(ui.scorePanelsExpanded?.pitfalls);
  const pitAreas = [...new Set((sc.pitfallCandidates || []).map((c) => c.area).filter(Boolean))].slice(
    0,
    3
  );
  const pitfallHtml =
    pitCands.length || pitBlips.length
    ? `
      <section id="score-panel-pitfalls" class="score-panel ${pitExpanded ? '' : 'is-collapsed'}">
        <div class="review-queue-head">
          <button
            type="button"
            class="up-next-toggle-btn"
            data-toggle-score-panel="pitfalls"
            aria-expanded="${String(pitExpanded)}"
            ${tipAttr(
              'Repeat-Pitfall Candidates (Click to Expand / Collapse)',
              'A card lists pull requests that were sent back for the same cause and that share changed files (across any area) or distinctive words in the same area. Its count is the number of pull requests listed. A rule is offered only when every pull request has a finding on record and the findings agree.'
            )}
          >
            <span class="mono">${pitExpanded ? '▾' : '▸'}</span>
            <strong>🔁 Repeat-Pitfall Candidates (${pitCands.length})</strong>
            ${recPills(recSummary.pitfalls)}
            ${pitAreas
              .map((ar) => `<span class="pill mono pill-amber">${esc(formatAreaLabel(ar))}</span>`)
              .join('')}
          </button>
          <div class="worker-line" style="flex-wrap:wrap; gap:6px;">
            ${
              pitExpanded
                ? `<span style="font-size:12px; color:var(--muted-foreground,#94a3b8)">2+ pull requests with the same cause that share files or finding words. A rule is offered only when their findings agree.</span>`
                : ''
            }
            <button
              type="button"
              class="btn btn-secondary btn-xs"
              data-toggle-score-panel="pitfalls"
              ${tipAttr(
                'Toggle Repeat-Pitfall Candidates',
                pitExpanded
                  ? 'Collapse repeat-pitfall cards.'
                  : `Expand ${pitCands.length} repeat-pitfall candidate(s).`
              )}
            >${pitExpanded ? 'Hide' : 'Expand'}</button>
          </div>
        </div>
        ${
          pitExpanded
            ? pitCands
                .map(
                  (c, idx) => `
          <div class="pitfall-card">
            ${recLine(c.rec)}
            <div class="review-queue-head">
              <div class="worker-line">
                ${areaPill(c)}
                <span class="pill mono">ORIGIN: ${esc(c.origin)}</span>
                <span style="font-weight:600">${c.prCount ?? c.count} pull request${
                  (c.prCount ?? c.count) === 1 ? '' : 's'
                } (${(c.prs || []).map((n) => linkifyRepoRefs(`PR #${n}`, webBase)).join(', ')})</span>
              </div>
              <div class="worker-line">
                ${analyzeBtn(c.rec, 'pitfallCandidates', idx)}
                ${
                  !c.suggestedRule || actionSettled(c.rec)
                    ? ''
                    : `<button
                  type="button"
                  class="btn btn-secondary btn-xs"
                  data-copy-pitfall="${idx}"
                  ${tipAttr('Copy Markdown Bullet', 'Copy this rule to the clipboard.')}
                >📋 Copy</button>
                ${
                  pitfallsBloated
                    ? `<button
                  type="button"
                  class="btn ${btnCls(c.rec, 'compact_pitfalls', 'btn-secondary')} btn-xs"
                  data-brief-action="compact_pitfalls"
                  ${tipAttr(
                    'Pitfalls File Over Budget',
                    `review-pitfalls.md has ${health.bulletCount} bullets (budget ${health.maxBullets}). Adding another rule is blocked until it is compacted.`
                  )}
                >🧹 Compact First</button>`
                    : `<button
                  type="button"
                  class="btn ${btnCls(c.rec, 'promote_pitfall', 'btn-secondary')} btn-xs"
                  data-promote-pitfall="${idx}"
                  ${tipAttr(
                    'Append to .agents/coordinator/review-pitfalls.md',
                    `Write this bullet under an [area:*] heading for "${c.area}" in .agents/coordinator/review-pitfalls.md.`
                  )}
                >Append Pitfall Rule</button>`
                }
                ${
                  c.lintable
                    ? `<button
                  type="button"
                  class="btn ${btnCls(c.rec, 'graduate_pitfall', 'btn-primary')} btn-xs"
                  data-graduate-pitfall="${idx}"
                  ${tipAttr(
                    'Graduate to Deterministic Check (verify-gate / repo lint)',
                    `A script can check this kind of finding (${c.checkLabel || 'named kind'}). Ask the Coordinator to turn it into an automated check so it is caught on every commit.`
                  )}
                >🛡 Graduate to Deterministic Check</button>`
                    : ''
                }`
                }
              </div>
            </div>
            ${
              c.suggestedRule
                ? `<div class="mono" style="font-size:12px; color:var(--foreground,#f1f5f9)">- **[${esc(c.origin)}]** ${esc(c.suggestedRule)}</div>`
                : `<div style="font-size:12px; color:var(--muted-foreground,#94a3b8)">No rule is offered: a rule is only written when every pull request has a finding on record and the findings agree.</div>`
            }
            <div class="brief-row"><span class="brief-label">Why Together</span><span>${esc(whyTogether(c))}</span></div>
            <div class="brief-row"><span class="brief-label">Findings</span><span>${(c.prFindings || [])
              .map(
                (f) =>
                  `${linkifyRepoRefs(`PR #${f.pr}`, webBase)}: ${
                    f.text ? esc(f.text) : 'finding not recorded'
                  }`
              )
              .join('<br/>')}</span></div>
          </div>
        `
                )
                .join('') +
              pitBlips
                .map(
                  (bl) => `
          <div class="pitfall-card">
            ${recLine(bl.rec)}
            <div class="worker-line" style="flex-wrap:wrap; gap:6px;">
              ${areaPill(bl)}
              <span class="pill mono">ORIGIN: ${esc(bl.origin)}</span>
              <span style="font-weight:600">1 PR (${(bl.prs || [])
                .map((n) => linkifyRepoRefs(`PR #${n}`, webBase))
                .join(', ')}) closing ${(bl.issues || [])
                .map((iss) => linkifyRepoRefs(`#${iss}`, webBase))
                .join(', ')}</span>
            </div>
          </div>
        `
                )
                .join('')
            : ''
        }
      </section>
    `
    : '';

  const escapesList = sc.humanEscapes || [];
  const ciFailuresList = sc.ciFailures || [];
  const ciExpanded = Boolean(ui.scorePanelsExpanded?.ciFailures);
  const unresolvedCiCount = ciFailuresList.filter((c) => !c.resolved).length;
  const resolvedCiCount = ciFailuresList.length - unresolvedCiCount;
  const ciFailuresHtml = ciFailuresList.length
    ? `
      <section id="score-panel-ciFailures" class="score-panel ${ciExpanded ? '' : 'is-collapsed'}">
        <div class="review-queue-head">
          <button
            type="button"
            class="up-next-toggle-btn"
            data-toggle-score-panel="ciFailures"
            aria-expanded="${String(ciExpanded)}"
            ${tipAttr(
              'Captured CI Failures & Flake Flywheel (Click to Expand / Collapse)',
              'Every red PR CI check captured via coord_cli.py record-ci-failure. Single transient infra hiccups are auto-cleared once; repeated signatures (>=2x) or local-vs-CI gate gaps stay unresolved until turned into a deterministic pre-push check, a pitfall rule, or a filed tracking issue.'
            )}
          >
            <span class="mono">${ciExpanded ? '▾' : '▸'}</span>
            <strong>🚨 CI Failure &amp; Flake Flywheel (${ciFailuresList.length})</strong>
            ${recPills(recSummary.ciFailures)}
            ${
              !recSummary.ciFailures && unresolvedCiCount > 0
                ? `<span class="pill mono pill-red">${unresolvedCiCount} unresolved</span>`
                : ''
            }
            ${
              !recSummary.ciFailures && resolvedCiCount > 0
                ? `<span class="pill mono pill-green">${resolvedCiCount} resolved ✓</span>`
                : ''
            }
          </button>
          <div class="worker-line" style="flex-wrap:wrap; gap:6px;">
            ${
              ciExpanded
                ? `<span style="font-size:12px; color:var(--muted-foreground,#94a3b8)">From <span class="mono">.agents/coordinator/runtime/ci_failures.jsonl</span></span>`
                : ''
            }
            <button
              type="button"
              class="btn btn-secondary btn-xs"
              data-toggle-score-panel="ciFailures"
              ${tipAttr(
                'Toggle CI Failure & Flake Flywheel',
                ciExpanded
                  ? 'Collapse CI failure entries.'
                  : `Expand ${ciFailuresList.length} captured CI failure record(s).`
              )}
            >${ciExpanded ? 'Hide' : 'Expand'}</button>
          </div>
        </div>
        ${
          ciExpanded
            ? ciFailuresList
                .map((cf, idx) => {
                  const prNum = Number(cf.pr || 0);
                  const issNum = Number(cf.issue || 0);
                  const occ = Number(cf.occurrences || 1);
                  const cat = String(cf.category || 'REPEATABLE_PITFALL');
                  const catPillCls =
                    cat === 'UNRELATED_REPO_BUG' || occ >= 2
                      ? 'pill-red'
                      : cat === 'LOCAL_CI_GAP'
                      ? 'pill-amber'
                      : cat === 'TRANSIENT_INFRA'
                      ? ''
                      : 'pill-violet';
                  return `
                    <div class="escape-card ${cf.resolved ? 'distilled' : ''}">
                      ${recLine(cf.rec)}
                      <div class="review-queue-head">
                        <div class="worker-line" style="flex-wrap:wrap; gap:6px;">
                          ${
                            prNum
                              ? `<a
                                  href="${esc(safeHref(`${webBase}/pull/${prNum}`))}"
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  class="pill mono inline-gh-link"
                                  data-stop-card="1"
                                  ${tipAttr(`Pull Request #${prNum}`, `Open PR #${prNum} on GitHub.`)}
                                >PR #${prNum} ↗</a>`
                              : ''
                          }
                          ${
                            issNum
                              ? renderIssueRefLink({
                                  issue: issNum,
                                  url: `${webBase}/issues/${issNum}`,
                                  title: cf.check_name || '',
                                })
                              : ''
                          }
                          <span class="pill mono ${catPillCls}">${esc(cat)}</span>
                          <span class="pill mono ${occ >= 2 ? 'pill-red' : ''}">${occ}x</span>
                          <span class="pill mono">${esc(cf.area || 'area:global')}</span>
                          <span class="mono" style="font-size:11.5px; color:var(--muted-foreground,#94a3b8)">${esc(
                            cf.signature || cf.check_name || ''
                          )}</span>
                        </div>
                        <div class="worker-line" style="gap:6px;">
                          ${
                            cf.resolved
                              ? `<span class="pill pill-green mono">Resolved (${esc(cf.resolution_kind || 'done')}${
                                  cf.resolution_ref ? `: ${esc(cf.resolution_ref)}` : ''
                                }) ✓</span>`
                              : actionSettled(cf.rec)
                              ? ''
                              : `
                                ${analyzeBtn(cf.rec, 'ciFailures', idx)}
                                <button
                                  type="button"
                                  class="btn ${btnCls(cf.rec, 'distill_ci_failure', 'btn-primary')} btn-xs"
                                  data-distill-ci-failure="${idx}"
                                  ${tipAttr(
                                    'Add Pre-Push Gate or Pitfall Rule',
                                    'Instruct Coordinator to add a deterministic path_gates / hygiene check or review-pitfalls.md rule and mark this CI failure resolved.'
                                  )}
                                >🛡 Add Gate / Pitfall</button>
                                <button
                                  type="button"
                                  class="btn ${btnCls(cf.rec, 'file_ci_issue', 'btn-secondary')} btn-xs"
                                  data-file-ci-issue="${idx}"
                                  ${tipAttr(
                                    'File Tracking Issue for Flake / Repo Bug',
                                    'Instruct Coordinator to file a GitHub issue with the captured signature and log snippet so workers stop fighting unrelated CI flakes.'
                                  )}
                                >🐛 File Issue</button>
                              `
                          }
                        </div>
                      </div>
                      <div style="font-weight:600; font-size:12px;">${esc(cf.check_name || 'CI Check')}</div>
                      ${
                        cf.log_snippet
                          ? `<div class="escape-comment mono" style="white-space:pre-wrap; font-size:11px;">${esc(
                              cf.log_snippet
                            )}</div>`
                          : ''
                      }
                    </div>
                  `;
                })
                .join('')
            : ''
        }
      </section>
    `
    : '';
  const escExpanded = Boolean(ui.scorePanelsExpanded?.humanEscapes);
  const undistilledEscCount = escapesList.filter((e) => !e.distilled).length;
  const distilledEscCount = escapesList.length - undistilledEscCount;
  const escapesHtml = escapesList.length
    ? `
      <section id="score-panel-humanEscapes" class="score-panel ${escExpanded ? '' : 'is-collapsed'}">
        <div class="review-queue-head">
          <button
            type="button"
            class="up-next-toggle-btn"
            data-toggle-score-panel="humanEscapes"
            aria-expanded="${String(escExpanded)}"
            ${tipAttr(
              'Captured Human Review Escapes (Click to Expand / Collapse)',
              'Concrete human reviewer findings caught in Gate 5 AFTER cross-family Adversarial Review posted LGTM — captured automatically on merge via coord_cli.py record-escape.'
            )}
          >
            <span class="mono">${escExpanded ? '▾' : '▸'}</span>
            <strong>🔬 Captured Human Review Escapes (${escapesList.length})</strong>
            ${recPills(recSummary.humanEscapes)}
            ${
              !recSummary.humanEscapes && undistilledEscCount > 0
                ? `<span class="pill mono pill-amber">${undistilledEscCount} undistilled</span>`
                : ''
            }
            ${
              !recSummary.humanEscapes && distilledEscCount > 0
                ? `<span class="pill mono pill-green">${distilledEscCount} distilled ✓</span>`
                : ''
            }
          </button>
          <div class="worker-line" style="flex-wrap:wrap; gap:6px;">
            ${
              escExpanded
                ? `<span style="font-size:12px; color:var(--muted-foreground,#94a3b8)">Captured substance from <span class="mono">.agents/coordinator/runtime/human_escapes.jsonl</span></span>`
                : ''
            }
            <button
              type="button"
              class="btn btn-secondary btn-xs"
              data-toggle-score-panel="humanEscapes"
              ${tipAttr(
                'Toggle Captured Human Review Escapes',
                escExpanded
                  ? 'Collapse human review escape entries.'
                  : `Expand ${escapesList.length} captured human review escape(s).`
              )}
            >${escExpanded ? 'Hide' : 'Expand'}</button>
          </div>
        </div>
        ${
          escExpanded
            ? escapesList
                .map((escItem, idx) => {
                  const prNum = Number(escItem.pr || 0);
                  const issNum = Number(escItem.issue || 0);
                  const comments = Array.isArray(escItem.reviewer_comments)
                    ? escItem.reviewer_comments
                    : [];
                  const fixFiles = Array.isArray(escItem.fix_files) ? escItem.fix_files : [];
                  return `
                    <div class="escape-card ${escItem.distilled ? 'distilled' : ''}">
                      ${recLine(escItem.rec)}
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
                          ${
                            escItem.classification === 'escape'
                              ? `<span class="pill mono pill-red" ${tipAttr(
                                  'Classified as an Escape',
                                  escItem.rule ? `Rule: ${escItem.rule}` : 'Counted in the escape rate.'
                                )}>escape</span>`
                              : `<span class="pill mono pill-amber" ${tipAttr(
                                  'Not Classified Yet',
                                  'Written by an older version with no classification, so it is not counted in the escape rate. Run "coord_cli.py escapes --reclassify" to classify it.'
                                )}>not classified</span>`
                          }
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
                              : actionSettled(escItem.rec)
                              ? ''
                              : `${analyzeBtn(escItem.rec, 'humanEscapes', idx)}<button
                                  type="button"
                                  class="btn ${btnCls(escItem.rec, 'distill_escape', 'btn-primary')} btn-xs"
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
                      ${
                        escItem.rule
                          ? `<div style="font-size:11.5px; color:var(--muted-foreground,#94a3b8)">Classified by rule: ${esc(escItem.rule)}</div>`
                          : ''
                      }
                      ${comments
                        .slice(0, 3)
                        .map(
                          (cm) => `
                        <div class="escape-comment">
                          <div class="mono" style="color:var(--muted-foreground,#94a3b8); margin-bottom:2px;">
                            @${esc(cm.author || 'reviewer')}${cm.path ? ` · ${esc(cm.path)}${cm.line ? `:${esc(cm.line)}` : ''}` : ''}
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
                .join('')
            : ''
        }
      </section>
    `
    : '';

  const forcedReady = k.forcedReady || {};
  const forcedReadyEvents = Array.isArray(sc.forcedReadyEvents) ? sc.forcedReadyEvents : [];
  const forcedPrs = Number(forcedReady.forcedPrs || 0);
  const readyPrs = Number(forcedReady.readyPrs || 0);
  const forcedEventsCount = Number(forcedReady.forcedEvents ?? forcedReadyEvents.length);
  const minForcedMerged = Number(forcedReady.minMergedPrs || 5);
  const forcedEsc = forcedReady.forcedEscapes || { escapes: 0, mergedPrs: 0, ratePct: null };
  const checkedEsc = forcedReady.checkedEscapes || { escapes: 0, mergedPrs: 0, ratePct: null };
  const noReadyRec = forcedReady.noReadyRecord || { escapes: 0, mergedPrs: 0 };
  const unmatchedCount = Number(forcedReady.unmatchedCount || 0);
  const noReadyNote =
    Number(noReadyRec.mergedPrs || 0) > 0
      ? `; no Ready record: ${Number(noReadyRec.escapes || 0)} of ${Number(noReadyRec.mergedPrs)}`
      : '';
  const unmatchedNote =
    unmatchedCount > 0 ? ` · ${unmatchedCount} could not be matched` : '';
  const readyGroupText = (label, grp) => {
    const eCount = Number(grp?.escapes || 0);
    const mCount = Number(grp?.mergedPrs || 0);
    if (typeof grp?.ratePct === 'number') {
      return `${label} ${grp.ratePct}% (${eCount} of ${mCount})`;
    }
    if (!escapeRateKnown) {
      return `${label} — (${eCount} of ${mCount})`;
    }
    return `${label} — (${eCount} of ${mCount}; too few for rate)`;
  };
  const forcedExpanded = Boolean(ui.scorePanelsExpanded?.forcedReady);
  const forcedReadyHtml = `
    <section id="score-panel-forcedReady" class="score-panel ${forcedExpanded ? '' : 'is-collapsed'}">
      <div class="review-queue-head">
        <button
          type="button"
          class="up-next-toggle-btn"
          data-toggle-score-panel="forcedReady"
          aria-expanded="${String(forcedExpanded)}"
          ${tipAttr(
            'Forced Ready Checks (Click to Expand / Collapse)',
            `Pull requests marked Ready with --force in this window (skipping the Ready check), with their time and reason. Escape rates are shown once a group reaches ${minForcedMerged} merged PRs.`
          )}
        >
          <span class="mono">${forcedExpanded ? '▾' : '▸'}</span>
          <strong>⚠ Forced Ready Checks (${
            forcedReadyEvents.length
              ? `${forcedPrs} of ${readyPrs} PRs · ${forcedReadyEvents.length} event${
                  forcedReadyEvents.length === 1 ? '' : 's'
                }`
              : 'none'
          })</strong>
        </button>
        <div class="worker-line" style="flex-wrap:wrap; gap:6px;">
          <span style="font-size:12px; color:var(--muted-foreground,#94a3b8)">${
            forcedReadyEvents.length
              ? `${forcedEventsCount} forced TAKEOVER event(s) in this window`
              : `0 of ${readyPrs} PRs forced in this window`
          }</span>
          <button
            type="button"
            class="btn btn-secondary btn-xs"
            data-toggle-score-panel="forcedReady"
            ${tipAttr(
              'Toggle Forced Ready Checks',
              forcedExpanded ? 'Collapse forced Ready events.' : 'Expand forced Ready events.'
            )}
          >${forcedExpanded ? 'Hide' : 'Expand'}</button>
        </div>
      </div>
      ${
        forcedExpanded
          ? forcedReadyEvents.length
            ? forcedReadyEvents
                .map((ev) => {
                  const prNum = Number(ev.pr || 0);
                  const issNum = Number(ev.issue || 0);
                  const prLink = prNum
                    ? `<a href="${esc(
                        safeHref(`${webBase}/pull/${prNum}`)
                      )}" target="_blank" rel="noopener noreferrer" class="pill mono inline-gh-link" data-stop-card="1">PR #${prNum} ↗</a>`
                    : '';
                  const issLink = issNum
                    ? renderIssueRefLink({
                        issue: issNum,
                        url: `${webBase}/issues/${issNum}`,
                        title: '',
                      })
                    : '';
                  return `
                    <div class="escape-card">
                      <div class="review-queue-head">
                        <div class="worker-line" style="flex-wrap:wrap; gap:6px;">
                          ${prLink}
                          ${issLink}
                          <span class="pill mono">${esc(ev.ts || '—')}</span>
                          ${ev.agent ? `<span class="pill mono">${esc(ev.agent)}</span>` : ''}
                        </div>
                      </div>
                      <div class="escape-comment" style="overflow-wrap:anywhere; white-space:pre-wrap;">${esc(
                        ev.reason || 'No reason recorded.'
                      )}</div>
                    </div>
                  `;
                })
                .join('')
            : `<div style="font-size:12px; color:var(--muted-foreground,#94a3b8); margin-top:6px;">No forced Ready checks in this window.</div>`
          : ''
      }
    </section>
  `;

  const gateOrder = k.gateOrder || {};
  const gateOrderViolations = Array.isArray(sc.gateOrderViolations)
    ? sc.gateOrderViolations
    : [];
  const gateOrderChecked = Number(gateOrder.checkedUnits || 0);
  const gateOrderViolCount = Number(
    gateOrder.violationUnits ?? gateOrderViolations.length
  );
  const gateOrderNoRecord = Number(gateOrder.noRecordUnits || 0);
  const gateOrderNoRecordNote =
    gateOrderNoRecord > 0 ? ` · ${gateOrderNoRecord} no record` : '';
  const gateOrderExpanded = Boolean(ui.scorePanelsExpanded?.gateOrder);
  const gateOrderHtml = `
    <section id="score-panel-gateOrder" class="score-panel ${gateOrderExpanded ? '' : 'is-collapsed'}">
      <div class="review-queue-head">
        <button
          type="button"
          class="up-next-toggle-btn"
          data-toggle-score-panel="gateOrder"
          aria-expanded="${String(gateOrderExpanded)}"
          ${tipAttr(
            'Gate Event Order (Click to Expand / Collapse)',
            'Merged units in this window whose recorded gate events were missing or out of order (checked against plan-first, tests-before-PR, adversarial-clean-before-takeover, and merged-last). Bot PRs are excluded and units with no transition events are counted apart as no record.'
          )}
        >
          <span class="mono">${gateOrderExpanded ? '▾' : '▸'}</span>
          <strong>Gate Event Order (${
            gateOrderViolCount > 0
              ? `${gateOrderViolCount} of ${gateOrderChecked} unit${gateOrderChecked === 1 ? '' : 's'}`
              : 'none'
          })</strong>
        </button>
        <div class="worker-line" style="flex-wrap:wrap; gap:6px;">
          <span style="font-size:12px; color:var(--muted-foreground,#94a3b8)">${gateOrderViolCount} of ${gateOrderChecked} merged unit${
    gateOrderChecked === 1 ? '' : 's'
  }${gateOrderNoRecordNote}</span>
          <button
            type="button"
            class="btn btn-secondary btn-xs"
            data-toggle-score-panel="gateOrder"
            ${tipAttr(
              'Toggle Gate Event Order',
              gateOrderExpanded
                ? 'Collapse gate event order violations.'
                : 'Expand gate event order violations.'
            )}
          >${gateOrderExpanded ? 'Hide' : 'Expand'}</button>
        </div>
      </div>
      ${
        gateOrderExpanded
          ? gateOrderViolations.length
            ? gateOrderViolations
                .map((item) => {
                  const prNum = Number(item.pr || 0);
                  const issues = Array.isArray(item.issues) ? item.issues : [];
                  const failedRules = Array.isArray(item.failedRules) ? item.failedRules : [];
                  const eventNames = Array.isArray(item.eventNames)
                    ? item.eventNames
                    : Array.isArray(item.events)
                    ? item.events.map((e) => e.event)
                    : [];
                  const prLink = prNum
                    ? `<a href="${esc(
                        safeHref(`${webBase}/pull/${prNum}`)
                      )}" target="_blank" rel="noopener noreferrer" class="pill mono inline-gh-link" data-stop-card="1">PR #${prNum} ↗</a>`
                    : '';
                  const issueLinks = issues
                    .map((iss) =>
                      renderIssueRefLink({
                        issue: Number(iss),
                        url: `${webBase}/issues/${Number(iss)}`,
                        title: '',
                      })
                    )
                    .join(' ');
                  const rulePills = failedRules
                    .map(
                      (r) =>
                        `<span class="pill mono pill-amber" ${tipAttr(
                          String(r.label || `Rule ${r.rule}`),
                          String(r.detail || '')
                        )}>${esc(r.label || `Rule ${r.rule}`)}</span>`
                    )
                    .join('');
                  const ruleDetails = failedRules
                    .map((r) => `${esc(r.label || `Rule ${r.rule}`)}: ${esc(r.detail || '')}`)
                    .join(' · ');
                  return `
                    <div class="escape-card">
                      <div class="review-queue-head">
                        <div class="worker-line" style="flex-wrap:wrap; gap:6px;">
                          ${prLink}
                          ${issueLinks}
                          ${rulePills}
                        </div>
                      </div>
                      ${
                        ruleDetails
                          ? `<div style="font-size:12px; margin-top:4px;">${ruleDetails}</div>`
                          : ''
                      }
                      <div class="escape-comment mono" style="overflow-wrap:anywhere; font-size:11.5px;">Events on record: ${
                        eventNames.length ? eventNames.map((n) => esc(n)).join(' → ') : 'none'
                      }</div>
                    </div>
                  `;
                })
                .join('')
            : `<div style="font-size:12px; color:var(--muted-foreground,#94a3b8); margin-top:6px;">No missing or out-of-order gate events in this window.${
                gateOrderNoRecord > 0
                  ? ` (${gateOrderNoRecord} merged unit${gateOrderNoRecord === 1 ? '' : 's'} with no transition record.)`
                  : ''
              }</div>`
          : ''
      }
    </section>
  `;

  const latSummary = sc.latencySummary || null;
  const latBottlenecks = Array.isArray(sc.latencyBottlenecks) ? sc.latencyBottlenecks : [];
  const latExpanded = Boolean(ui.scorePanelsExpanded?.latency);
  const openLatCount = latBottlenecks.filter((b) => !b.actioned).length;
  const actionedLatCount = latBottlenecks.length - openLatCount;
  const latBuckets = Array.isArray(latSummary?.buckets) ? latSummary.buckets : [];
  const latGateBucket = latBuckets.find((b) => b.key === 'verify_gate');
  const latSegClassMap = {
    dev: 'seg-dev',
    verify_gate: 'seg-gate',
    reviewer: 'seg-rev',
    ci_settle: 'seg-ci',
  };
  const latencyHtml =
    (latSummary && latSummary.sampleCount > 0) || latBottlenecks.length > 0
      ? `
      <section id="score-panel-latency" class="score-panel ${latExpanded ? '' : 'is-collapsed'}">
        <div class="review-queue-head">
          <button
            type="button"
            class="up-next-toggle-btn"
            data-toggle-score-panel="latency"
            aria-expanded="${String(latExpanded)}"
            ${tipAttr(
              'Stage Latency & Bottleneck Flywheel (Click to Expand / Collapse)',
              'Splits the working time of merged tickets into four kinds of work (dev, local verify-gate, review, CI and settle), built from the recorded events and gate receipts, and flags speedups that cost no quality, such as a path-scoped verify-gate or a Round-1 check for repeated Gate 4 findings.'
            )}
          >
            <span class="mono">${latExpanded ? '▾' : '▸'}</span>
            <strong>⚡ Stage Latency &amp; Bottleneck Flywheel (${latBottlenecks.length})</strong>
            ${
              recSummary.latency && latBottlenecks.length + latResolved.length > 0
                ? recPills(recSummary.latency)
                : openLatCount > 0
                ? `<span class="pill mono pill-amber">${openLatCount} actionable</span>`
                : latBottlenecks.length === 0
                ? `<span class="pill mono pill-green">0 bottlenecks ✓</span>`
                : ''
            }
            ${
              !recSummary.latency && actionedLatCount > 0
                ? `<span class="pill mono pill-green">${actionedLatCount} actioned ✓</span>`
                : ''
            }
            ${
              latGateBucket && latGateBucket.medianMinutes > 0
                ? `<span class="pill mono pill-violet">verify-gate median ${latGateBucket.medianMinutes}m</span>`
                : ''
            }
          </button>
          <div class="worker-line" style="flex-wrap:wrap; gap:6px;">
            ${
              latExpanded && latSummary?.sampleCount > 0
                ? `<span style="font-size:12px; color:var(--muted-foreground,#94a3b8)">Working time of ${latSummary.sampleCount} merged ticket(s), by kind of work</span>`
                : ''
            }
            <button
              type="button"
              class="btn btn-secondary btn-xs"
              data-toggle-score-panel="latency"
              ${tipAttr(
                'Toggle Stage Latency & Bottleneck Flywheel',
                latExpanded
                  ? 'Collapse stage latency breakdown and bottleneck proposals.'
                  : 'Expand the working-time breakdown and 1-click speedup proposals.'
              )}
            >${latExpanded ? 'Hide' : 'Expand'}</button>
          </div>
        </div>
        ${
          latExpanded
            ? `
          ${
            latSummary && latSummary.sampleCount > 0
              ? `
            <div class="waterfall-box" style="margin-top:8px;">
              <div class="waterfall-head">
                <strong>Where Working Time Goes</strong>
                <span class="mono" style="color:var(--muted-foreground,#94a3b8)">Working time per merged ticket: median ${Number(latSummary.totalMedianMinutes || 0)}m (p90 ${Number(latSummary.totalP90Minutes || 0)}m, n=${latSummary.sampleCount}; paused time and waiting for a person left out)</span>
              </div>
              <div class="waterfall-track">
                ${latBuckets
                  .filter((b) => b.sharePct > 0)
                  .map(
                    (b) =>
                      `<div class="waterfall-seg ${latSegClassMap[b.key] || 'seg-dev'}" style="width:${Math.max(
                        3,
                        b.sharePct
                      )}%" ${tipAttr(b.label, `Median ${b.medianMinutes}m per ticket (p90 ${b.p90Minutes}m, n=${b.sampleCount}); ${b.sharePct}% of all working time.`)}></div>`
                  )
                  .join('')}
              </div>
              <div class="waterfall-legend">
                ${latBuckets
                  .map(
                    (b) =>
                      `<span class="waterfall-legend-item"><span class="waterfall-dot ${
                        latSegClassMap[b.key] || 'seg-dev'
                      }"></span><span>${esc(b.label)}:</span><strong class="mono">${b.medianMinutes}m</strong><span class="mono" style="color:var(--muted-foreground,#94a3b8)">(p90 ${b.p90Minutes}m · ${b.sharePct}%)</span></span>`
                  )
                  .join('')}
              </div>
            </div>
          `
              : ''
          }
          ${latBottlenecks
            .map((b, idx) => {
              const btnLabel =
                b.action === 'propose_scoped_gate'
                  ? '⚡ Propose Scoped Gate'
                  : '🛡 Distill Round-1 Check';
              return `
                <div class="latency-card ${b.severity === 'red' ? 'severity-red' : ''} ${b.actioned ? 'actioned' : ''}">
                  ${recLine(b.rec)}
                  <div class="review-queue-head">
                    <div class="worker-line" style="flex-wrap:wrap; gap:6px;">
                      <span class="pill mono ${b.severity === 'red' ? 'pill-red' : 'pill-amber'}">${esc(b.kind)}</span>
                      ${b.prefix ? `<span class="pill mono pill-violet">${esc(b.prefix)}/**</span>` : ''}
                      ${b.area ? `<span class="pill mono">${esc(b.area)}</span>` : ''}
                      <span style="font-weight:600">${esc(b.title)}</span>
                      ${
                        (b.issues || []).length
                          ? `<span class="mono" style="color:var(--muted-foreground,#94a3b8)">(${b.issues
                              .map((iss) => linkifyRepoRefs(`#${iss}`, webBase))
                              .join(', ')})</span>`
                          : ''
                      }
                    </div>
                    <div class="worker-line">
                      ${
                        b.actioned
                          ? `<span class="pill mono pill-green">Actioned ✓</span>`
                          : actionSettled(b.rec)
                          ? ''
                          : `${analyzeBtn(b.rec, 'latencyBottlenecks', idx)}<button
                              type="button"
                              class="btn ${btnCls(b.rec, b.action, 'btn-primary')} btn-xs"
                              data-latency-action="${idx}"
                              ${tipAttr(btnLabel, b.recommendation || b.title)}
                            >${esc(btnLabel)}</button>`
                      }
                    </div>
                  </div>
                  <div style="font-size:12px; color:var(--muted-foreground,#94a3b8)">${esc(b.recommendation || '')}</div>
                </div>
              `;
            })
            .join('')}
          ${latResolved
            .map(
              (r) => `
                <div class="latency-card actioned">
                  ${recLine(r.rec)}
                  <div class="worker-line" style="flex-wrap:wrap; gap:6px;">
                    <span class="pill mono">${esc(r.kind)}</span>
                    <span class="pill mono pill-violet">${esc(r.prefix)}/**</span>
                    <span class="pill mono pill-green">verified fast ✓</span>
                  </div>
                </div>
              `
            )
            .join('')}
        `
            : ''
        }
      </section>
    `
      : '';

  const pairingHtml = (sc.byModelPairing || []).length
    ? `
      <section class="score-panel">
        <h2 ${tipAttr(
          'Cross-Family Builder × Adversarial Pairing Matrix',
          `How each builder family and reviewer family pairing does on first-pass clean rate, bounce rate, adversarial rounds and human review escapes. ${ROUND_DEFINITION}`
        )}>Cross-Family Pairing Matrix (<span class="mono">devFamily × advFamily</span>)</h2>
        <table class="score-table">
          <thead>
            <tr>
              <th>Dev → Adv Pairing</th>
              <th>Tickets</th>
              <th>1st-Pass Clean</th>
              <th>Bounce %</th>
              <th>Adv Rounds</th>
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
                <td class="mono" style="color:${
                  typeof p.cleanPassPct !== 'number'
                    ? 'inherit'
                    : p.cleanPassPct >= 70
                    ? 'var(--tone-green)'
                    : 'var(--tone-amber)'
                }">${pctText(p.cleanPassPct)}${sampleNote(p.cleanN)}</td>
                <td class="mono">${pctText(p.bouncePct)}</td>
                <td class="mono">${roundsCell(p.advRounds)}</td>
                <td class="mono" style="color:${escapeTone(p)}">${escapeCell(p)}</td>
              </tr>
            `
              )
              .join('')}
          </tbody>
        </table>
      </section>
    `
    : '';

  const actionEffects = Array.isArray(sc.actionEffects) ? sc.actionEffects : [];
  const effectsHtml = actionEffects.length
    ? `
      <section class="score-panel">
        <div class="review-queue-head">
          <h2 ${tipAttr(
            'Applied Fixes & Effect Check',
            'Compares the baseline measure stored when a fix was applied against later merged pull requests in the same area, surfacing fixes that did not move the measure.'
          )}>Applied Fixes &amp; Effect Check (${actionEffects.length})</h2>
        </div>
        <table class="score-table">
          <thead>
            <tr>
              <th>Action</th>
              <th>Area</th>
              <th>Measure</th>
              <th>Baseline</th>
              <th>After</th>
              <th>Outcome</th>
            </tr>
          </thead>
          <tbody>
            ${actionEffects
              .map((ef) => {
                const pillCls =
                  ef.status === 'did_not_move'
                    ? 'pill-amber'
                    : ef.status === 'improved' || ef.status === 'held_at_zero'
                    ? 'pill-green'
                    : '';
                const statusLabel =
                  ef.status === 'did_not_move'
                    ? 'Did not move'
                    : ef.status === 'improved'
                    ? 'Moved'
                    : ef.status === 'held_at_zero'
                    ? 'Stayed at 0'
                    : ef.status === 'no_baseline'
                    ? 'No baseline'
                    : `Waiting (${ef.laterMergedPrs}/${ef.requiredMergedPrs})`;
                return `
              <tr>
                <td class="mono">${esc(ef.action)}${ef.link ? ` · ${esc(ef.link)}` : ''}</td>
                <td class="mono">${esc(ef.area)}</td>
                <td>${esc(ef.label)}</td>
                <td class="mono">${
                  ef.baselineValue === null ? '—' : `${esc(ef.baselineValue)}${esc(ef.unit)}`
                }</td>
                <td class="mono">${
                  ef.afterValue === null ? '—' : `${esc(ef.afterValue)}${esc(ef.unit)}`
                }</td>
                <td><span class="pill mono ${pillCls}">${esc(statusLabel)}</span> <span style="font-size:11.5px; color:var(--muted-foreground,#94a3b8)">${esc(
                  ef.summary
                )}</span></td>
              </tr>`;
              })
              .join('')}
          </tbody>
        </table>
      </section>
    `
    : '';

  const formatTokens = (n) => Math.round(Number(n || 0)).toLocaleString('en-US');
  const tokensInfo = k.tokens || null;
  const tokensKnown = Boolean(tokensInfo && tokensInfo.known);
  const tokenPanelHtml = !tokensKnown
    ? `<div class="kpi-sub" data-token-use-unknown="1" style="margin:6px 2px 0;">Token use is not known.</div>`
    : (() => {
        const noRec = Number(tokensInfo.noRecordCount || 0);
        const noRecTxt = noRec > 0 ? ` · ${noRec} no record` : '';
        const roleRows = [
          ['Developer', tokensInfo.byRole?.developer],
          ['Test Reviewer', tokensInfo.byRole?.testReviewer],
          ['Code Reviewer', tokensInfo.byRole?.codeReviewer],
        ]
          .map(([label, r]) => {
            const n = Number(r?.unitCount || 0);
            const medUnc = n > 0 ? formatTokens(r.uncached?.median) : '—';
            const p90Unc = n > 0 ? formatTokens(r.uncached?.p90) : '—';
            const medCache = n > 0 ? formatTokens(r.cacheRead?.median) : '—';
            const p90Cache = n > 0 ? formatTokens(r.cacheRead?.p90) : '—';
            const totIn = n > 0 ? formatTokens(r.input_tokens) : '—';
            const totOut = n > 0 ? formatTokens(r.output_tokens) : '—';
            const totUnc = n > 0 ? formatTokens(r.uncached_tokens) : '—';
            const totCache = n > 0 ? formatTokens(r.cache_read_tokens) : '—';
            return `
              <tr>
                <td><strong>${esc(label)}</strong></td>
                <td class="mono">${n}</td>
                <td class="mono">${medUnc} <span style="color:var(--muted-foreground,#94a3b8)">(p90 ${p90Unc})</span></td>
                <td class="mono">${medCache} <span style="color:var(--muted-foreground,#94a3b8)">(p90 ${p90Cache})</span></td>
                <td class="mono">${totIn}</td>
                <td class="mono">${totOut}</td>
                <td class="mono">${totUnc}</td>
                <td class="mono">${totCache}</td>
              </tr>
            `;
          })
          .join('');
        const daemonRow = (label, d) => {
          if (!d || !d.known) {
            return `<tr><td><strong>${esc(label)}</strong></td><td class="mono" colspan="4" style="color:var(--muted-foreground,#94a3b8)">no record</td></tr>`;
          }
          return `
            <tr>
              <td><strong>${esc(label)}</strong></td>
              <td class="mono">${formatTokens(d.uncached_tokens)}</td>
              <td class="mono">${formatTokens(d.input_tokens)}</td>
              <td class="mono">${formatTokens(d.output_tokens)}</td>
              <td class="mono">${formatTokens(d.cache_read_tokens)}</td>
            </tr>
          `;
        };
        const recUnits = Number(tokensInfo.recordedUnitCount || 0);
        const totalsHeadHtml =
          recUnits > 0
            ? `<span style="font-size:11.5px; color:var(--muted-foreground,#94a3b8)">Totals: ${formatTokens(tokensInfo.totals?.input_tokens)} in · ${formatTokens(tokensInfo.totals?.output_tokens)} out · ${formatTokens(tokensInfo.totals?.uncached_tokens)} uncached · ${formatTokens(tokensInfo.totals?.cache_read_tokens)} cache read</span>`
            : '';
        return `
      <section id="score-panel-tokens" class="score-panel">
        <div class="review-queue-head">
          <h2 ${tipAttr(
            'Token Use per Merged Unit & Role',
            'Uncached tokens (input + output) and cache reads shown separately per merged unit (without double-counting bundled tickets). Missing records are excluded from medians/p90s and counted as "no record". Coordinator and PR Manager totals are shown apart.'
          )}>Token Use (${tokensInfo.recordedUnitCount} of ${tokensInfo.mergedUnitCount} merged units${noRecTxt})</h2>
          ${totalsHeadHtml}
        </div>
        <div id="score-token-roles">
          <table class="score-table">
            <thead>
              <tr>
                <th>Worker Role</th>
                <th>Units</th>
                <th>Uncached / Unit</th>
                <th>Cache Read / Unit</th>
                <th>Input Total</th>
                <th>Output Total</th>
                <th>Uncached Total</th>
                <th>Cache Read Total</th>
              </tr>
            </thead>
            <tbody>${roleRows}</tbody>
          </table>
        </div>
        <div id="score-token-daemons" style="margin-top:10px;">
          <p style="font-size:12px; font-weight:600; margin:0 0 4px; color:var(--muted-foreground,#94a3b8)">Standing Daemons (apart — all time, never spread over tickets)</p>
          <table class="score-table">
            <thead>
              <tr>
                <th>Daemon</th>
                <th>Uncached</th>
                <th>Input</th>
                <th>Output</th>
                <th>Cache Read</th>
              </tr>
            </thead>
            <tbody>
              ${daemonRow('Coordinator', tokensInfo.coordinator)}
              ${daemonRow('PR Manager (pr-mgr)', tokensInfo.prMgr)}
            </tbody>
          </table>
        </div>
      </section>
        `;
      })();
  const tokenKpiCardsHtml = tokensKnown
    ? (() => {
        const noRec = Number(tokensInfo.noRecordCount || 0);
        const noRecNote = noRec > 0 ? ` · ${noRec} no record` : '';
        const uN = Number(tokensInfo.uncached?.n || 0);
        const cN = Number(tokensInfo.cacheRead?.n || 0);
        return `
      <div class="kpi-card" ${tipAttr(
        'Uncached Tokens per Merged Unit',
        'Median and 90th percentile of (input_tokens + output_tokens) per merged unit in this window. Bundled tickets on one PR count once; missing records are excluded.'
      )}>
        <div class="telemetry-label">Uncached Tokens</div>
        <div class="kpi-value mono">${uN > 0 ? formatTokens(tokensInfo.uncached.median) : '—'}</div>
        <div class="kpi-sub">median · p90 ${uN > 0 ? formatTokens(tokensInfo.uncached.p90) : '—'} · n=${uN} merged units${noRecNote}</div>
      </div>
      <div class="kpi-card" ${tipAttr(
        'Cache Reads per Merged Unit',
        'Median and 90th percentile of cache_read_tokens per merged unit in this window, shown separately from uncached spend.'
      )}>
        <div class="telemetry-label">Cache Reads</div>
        <div class="kpi-value mono">${cN > 0 ? formatTokens(tokensInfo.cacheRead.median) : '—'}</div>
        <div class="kpi-sub">median · p90 ${cN > 0 ? formatTokens(tokensInfo.cacheRead.p90) : '—'} · n=${cN} merged units${noRecNote}</div>
      </div>
        `;
      })()
    : '';

  root.innerHTML = `
    ${windowHeaderHtml}

    ${briefHtml}
    ${effectsHtml}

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
        reviewsFromRecords
          ? 'Tickets that left Gate 4 with no change requested by the adversarial review, out of all tickets that reached Gate 4 and left it (a hand-over or a merge on record). Tickets still in the gate and fast-track tickets are not counted. "Bounced" is the share of the same tickets sent back after the hand-over. The Gate 2 figure counts tickets that left test review with no change requested. All three are read from the transition records.'
          : 'This project has no transition records, so these figures come from what the board counted on each history row: tickets at Gate 4 or later that passed adversarial review on Round 1 with no bounce.'
      )}>
        <div class="telemetry-label">1st-Pass Clean Rate</div>
        <div class="kpi-value mono" style="color:${
          typeof k.cleanPassRatePct !== 'number'
            ? 'inherit'
            : k.cleanPassRatePct >= 70
            ? 'var(--tone-green)'
            : 'var(--tone-amber)'
        }">${pctText(k.cleanPassRatePct)}</div>
        ${
          gate4Clean
            ? `<div class="kpi-sub">${gate4Clean.clean} of ${gate4Clean.n} ${
                reviewsFromRecords ? 'tickets that left Gate 4' : 'tickets at Gate 4 or later'
              }</div>
        <div class="kpi-sub">Bounced after hand-over: ${pctText(bouncedRate?.pct)} (${bouncedRate?.bounced ?? 0} of ${bouncedRate?.n ?? 0})</div>
        <div class="kpi-sub">Gate 2 clean: ${pctText(gate2Clean?.pct)} (${gate2Clean?.clean ?? 0} of ${gate2Clean?.n ?? 0})</div>`
            : `<div class="kpi-sub">Bounce rate: ${pctText(k.bounceRatePct)}</div>`
        }
      </div>

      <div class="kpi-card" ${tipAttr(
        'Human Review Escape Rate',
        `Merged pull requests where a person found a problem after the adversarial review passed, out of all merged pull requests in this window. Follow-up requests and reviews that were not escapes are counted on their own. Lower is better; the target is 10% or less.${
          escapeCounts
            ? ` In this window: ${escapeCounts.escapes} escapes, ${escapeCounts.followUps} follow-ups, ${escapeCounts.notEscapes} not an escape, ${escapeCounts.unclassified} not classified.${
                Number(escapeCounts.escapesNotMerged || 0) > 0
                  ? ` ${escapeCounts.escapesNotMerged} more escapes are on pull requests that are not merged, so they are not in the rate.`
                  : ''
              }${
                Number(escapeCounts.mergedWithoutRecord || 0) > 0
                  ? ` ${escapeCounts.mergedWithoutRecord} merged tickets have no merge event on record and are not in the rate.`
                  : ''
              }`
            : ''
        }${escapeRateKnown || !escapeRateReason ? '' : ` ${escapeRateReason}`}`
      )}>
        <div class="telemetry-label">Human Review Escape Rate</div>
        ${
          !escapeRateKnown
            ? `<div class="kpi-value mono" style="color:inherit">—</div>
        ${
          Number(escapeCounts?.unclassified || 0) > 0
            ? `<div class="kpi-sub"><span style="color:var(--tone-amber)">${Number(escapeCounts.unclassified)} not classified</span></div>`
            : ''
        }
        <div class="kpi-sub">${esc(escapeRateReason || 'There is no rate yet.')}</div>`
            : `<div class="kpi-value mono" style="color:${k.humanEscapeRatePct <= 15 ? 'var(--tone-green)' : 'var(--tone-red)'}">${k.humanEscapeRatePct}%</div>
        ${
          escapeCounts
            ? `<div class="kpi-sub">(${escapeCounts.escapes} of ${escapeCounts.mergedPrs} merged PRs)</div>
        ${
          escapeCounts.byCause && escapeCounts.escapes > 0
            ? `<div class="kpi-sub" ${tipAttr(
                'Escapes by Cause',
                'The cause the Coordinator set on each escape record when it handled it: a defect in the code, or a gap in the process. "Not set" means the record has no cause yet.'
              )}>${escapeCounts.escapes} of ${escapeCounts.mergedPrs} (${k.humanEscapeRatePct}%): ${
                escapeCounts.byCause.code
              } code, ${escapeCounts.byCause.process} process, ${escapeCounts.byCause.unset} not set</div>`
            : ''
        }
        <div class="kpi-sub">Follow-ups: ${escapeCounts.followUps}${
                Number(escapeCounts.escapesNotMerged || 0) > 0
                  ? ` · ${escapeCounts.escapesNotMerged} more on PRs not merged`
                  : ''
              }</div>`
            : `<div class="kpi-sub">Target: &lt;= 10% escape rate</div>`
        }`
        }
        <div class="kpi-sub" data-forced-ready-summary="1">${
          forcedPrs === 0
            ? `Forced Ready: none (0 of ${readyPrs} PRs)${unmatchedNote}`
            : `Forced Ready: ${forcedPrs} of ${readyPrs} PRs (${forcedEventsCount} event${
                forcedEventsCount === 1 ? '' : 's'
              })${unmatchedNote}`
        }</div>
        <div class="kpi-sub" data-forced-escape-split="1">By Ready check: ${readyGroupText(
          'forced',
          forcedEsc
        )}; ${readyGroupText('checked', checkedEsc)}${noReadyNote}</div>
      </div>

      <div class="kpi-card" ${tipAttr(
        'Working Time per Merged Ticket',
        `Worker time from the first recorded event to the merge: the median over merged tickets, with the p90 and the number of tickets measured. Built from the times in the transition records, gate receipts and board messages. A gap longer than ${activityWindow} minutes between two signs of activity is not working time; it is counted as paused or offline. Time waiting for a person is not included.`
      )}>
        <div class="telemetry-label">Working Time</div>
        <div class="kpi-value mono">${statValue(workingStat)}</div>
        <div class="kpi-sub">${statSub(workingStat)}</div>
      </div>

      <div class="kpi-card" ${tipAttr(
        'Paused or Offline per Merged Ticket',
        `Time inside worker steps with no sign of activity for more than ${activityWindow} minutes: nights, weekends, a stopped session. Median over the same merged tickets as Working Time, with the p90. It is never added to working time.`
      )}>
        <div class="telemetry-label">Paused or Offline</div>
        <div class="kpi-value mono">${statValue(pausedStat)}</div>
        <div class="kpi-sub">${statSub(pausedStat)}</div>
      </div>

      <div class="kpi-card" ${tipAttr(
        'Waiting for a Person per Merged Ticket',
        'Time from the hand-over to a person until the next recorded event (a merge or a bounce). Median over merged tickets that reached a person, with the p90. This is not worker time.'
      )}>
        <div class="telemetry-label">Waiting for a Person</div>
        <div class="kpi-value mono">${statValue(humanWaitStat)}</div>
        <div class="kpi-sub">${statSub(humanWaitStat)}</div>
      </div>

      <div class="kpi-card" ${tipAttr(
        'Worker Steps & 429 Quota Telemetry',
        'Worker tool steps per ticket (median, p90 and number of tickets) and 429 quota hits, kept in the board history file after the ticket workers are gone.'
      )}>
        <div class="telemetry-label">Worker Steps</div>
        <div class="kpi-value mono">${statValue(workerStepStat, '')}</div>
        <div class="kpi-sub">${statSub(workerStepStat, '', 'tickets')}</div>
        <div class="kpi-sub" style="color:${k.totalQuota429s > 0 ? 'var(--tone-amber)' : 'inherit'}">429 quota hits: ${k.totalQuota429s || 0}</div>
      </div>
      ${tokenKpiCardsHtml}
    </section>

    ${
      sc.humanEscapeNote
        ? `<div class="kpi-sub" style="color:var(--tone-amber); margin:6px 2px 0;">⚠ ${esc(sc.humanEscapeNote)}</div>`
        : ''
    }

    ${tokenPanelHtml}

    ${latencyHtml}
    ${ciFailuresHtml}
    ${escapesHtml}
    ${forcedReadyHtml}
    ${gateOrderHtml}
    ${pitfallHtml}
    ${pairingHtml}

    <div class="score-two-col">
      <section class="score-panel">
        <div class="review-queue-head">
          <h2 ${tipAttr(
            'Working Time per Gate',
            `Working minutes per ticket in each gate: the median, the p90 and the number of tickets. Every ticket with a finished step in the gate is counted, open tickets included, so the sample is not the same as the merged tickets of the headline tiles. Built from the recorded events; gaps longer than ${activityWindow} minutes count as paused or offline and are left out. Gate 5 is a person's review, so its figure is waiting time.`
          )}>Gate 1–5 Working-Time Breakdown</h2>
          <span style="font-size:11.5px; color:var(--muted-foreground,#94a3b8)">Median per ticket · p90 · n = tickets with a finished step in the gate, open tickets included</span>
        </div>
        ${(sc.gateCycleTimes || [])
          .map((g) => {
            const median = Number(g.medianMinutes || 0);
            const p90 = Number(g.p90Minutes || 0);
            const isHuman = g.kind === 'human';
            const widthPct = median > 0 ? Math.min(100, Math.max(4, Math.round((median / maxGateMin) * 100))) : 0;
            const tip =
              g.sampleCount > 0
                ? isHuman
                  ? `Median ${median} minutes waiting for a person per ticket (p90 ${p90}, n=${g.sampleCount}). This is waiting time, not worker time.`
                  : `Median ${median} working minutes per ticket in this gate (p90 ${p90}, n=${g.sampleCount}). Paused or offline time is left out.`
                : 'No time is measured for this gate: the records hold no event that starts it.';
            return `
              <div class="bar-row" ${tipAttr(g.label, tip)}>
                <div class="bar-meta">
                  <span>${esc(g.label)}${isHuman ? ' <span style="color:var(--muted-foreground,#94a3b8)">(waiting for a person)</span>' : ''}</span>
                  <span class="mono">${g.sampleCount > 0 ? `${median}m` : '—'} <span style="color:var(--muted-foreground,#94a3b8)">(${g.sampleCount > 0 ? `p90 ${p90}m, ` : ''}n=${g.sampleCount})</span></span>
                </div>
                <div class="progress-track">
                  <div class="progress-fill ${isHuman ? 'fill-warn' : 'fill-sky'}" style="width:${widthPct}%"></div>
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

    ${
      (sc.stepTimes || []).length
        ? `
    <section class="score-panel">
      <div class="review-queue-head">
        <h2 ${tipAttr(
          'Step Times',
          'Each step runs from one recorded event to the next. Median and p90 are over the working minutes of every finished step, on open tickets as well as merged ones, so n here is a count of steps and not of merged tickets. Paused or offline time is shown on its own and is never added to working time.'
        )}>Step Times</h2>
        <span style="font-size:11.5px; color:var(--muted-foreground,#94a3b8)">Every finished step, open tickets included · gaps longer than ${activityWindow} minutes between signs of activity count as paused or offline</span>
      </div>
      <table class="score-table">
        <thead>
          <tr>
            <th>Step</th>
            <th>Gate</th>
            <th>Median</th>
            <th>p90</th>
            <th>n</th>
            <th>Paused or offline</th>
          </tr>
        </thead>
        <tbody>
          ${sc.stepTimes
            .map(
              (st) => `
            <tr>
              <td>${esc(st.label)}${st.kind === 'human' ? ' <span style="color:var(--muted-foreground,#94a3b8)">(not worker time)</span>' : ''}</td>
              <td class="mono">${st.gate ? `G${st.gate}` : '—'}</td>
              <td class="mono">${st.sampleCount > 0 ? `${st.medianMinutes}m` : '—'}</td>
              <td class="mono">${st.sampleCount > 0 ? `${st.p90Minutes}m` : '—'}</td>
              <td class="mono">${st.sampleCount}</td>
              <td class="mono">${
                st.pausedCount > 0
                  ? `${st.pausedOrOfflineMinutes}m in ${st.pausedCount} of ${st.stepCount} step(s)`
                  : '—'
              }</td>
            </tr>
          `
            )
            .join('')}
        </tbody>
      </table>
    </section>
    `
        : ''
    }

    <div class="score-two-col">
      <section class="score-panel">
        <h2 ${tipAttr(
          'Developer Model Family Telemetry',
          `Gate 2 clean rate, Gate 4 clean rate, adversarial rounds and human review escape rate by builder model family. A clean rate counts only tickets that reached the gate and left it. ${ROUND_DEFINITION}`
        )}>By Developer Model Family</h2>
        <table class="score-table">
          <thead>
            <tr>
              <th>Model Family</th>
              <th>Tickets</th>
              <th>Gate 2 Clean</th>
              <th>Gate 4 Clean</th>
              <th>Adv Rounds</th>
              <th>Human Escape</th>
              <th>Median Tokens</th>
            </tr>
          </thead>
          <tbody>
            ${(sc.byModelFamily || [])
              .map(
                (f) => `
              <tr>
                <td><strong>${esc(f.family)}</strong></td>
                <td class="mono">${f.tickets} (${f.merged} merged)</td>
                <td class="mono">${pctText(f.gate2CleanPct)}${sampleNote(f.gate2N)}</td>
                <td class="mono">${pctText(f.gate4CleanPct)}${sampleNote(f.gate4N)}</td>
                <td class="mono">${roundsCell(f.advRounds)}</td>
                <td class="mono" style="color:${escapeTone(f)}">${escapeCell(f)}</td>
                <td class="mono">${
                  f.tokensKnown && typeof f.medianUncachedTokens === 'number'
                    ? `${formatTokens(f.medianUncachedTokens)} uncached · ${formatTokens(f.medianCacheReadTokens || 0)} cache`
                    : '—'
                }</td>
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
                <td><span class="pill mono">${esc(formatAreaLabel(a.area))}</span></td>
                <td class="mono">${a.tickets}</td>
                <td class="mono">${pctText(a.cleanPassPct)}${sampleNote(a.cleanN)}</td>
                <td class="mono">${pctText(a.bouncePct)}</td>
                <td class="mono" style="color:${a.humanEscapeCount > 0 ? 'var(--tone-red)' : 'inherit'}">${a.humanEscapeCount}</td>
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

  root.querySelectorAll('[data-toggle-score-panel]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.getAttribute('data-toggle-score-panel');
      if (!key) return;
      if (!ui.scorePanelsExpanded) {
        ui.scorePanelsExpanded = {
          latency: false,
          ciFailures: false,
          humanEscapes: false,
          pitfalls: false,
          forcedReady: false,
          gateOrder: false,
        };
      }
      // The brief starts open, so an unset value counts as expanded.
      const isOpen = key === 'brief' ? ui.scorePanelsExpanded.brief !== false : Boolean(ui.scorePanelsExpanded[key]);
      ui.scorePanelsExpanded[key] = !isOpen;
      renderScorecard();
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

  root.querySelectorAll('[data-brief-action]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const briefAction = btn.getAttribute('data-brief-action');
      if (briefAction) await postOperatorAction({ action: briefAction }, btn);
    });
  });

  root.querySelectorAll('[data-brief-card]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const card = sc.operatorBrief?.[Number(btn.getAttribute('data-brief-card'))];
      if (!card?.operatorAction) return;
      const ok = await postOperatorAction(card.operatorAction, btn);
      if (ok) {
        card.requested = true;
        renderScorecard();
      }
    });
  });

  root.querySelectorAll('[data-brief-panel]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.getAttribute('data-brief-panel');
      if (!key) return;
      ui.scorePanelsExpanded = { ...(ui.scorePanelsExpanded || {}), [key]: true };
      renderScorecard();
      document.getElementById(`score-panel-${key}`)?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    });
  });

  root.querySelectorAll('[data-analyze-item]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const [list, rawIdx] = String(btn.getAttribute('data-analyze-item') || '').split(':');
      const item = sc[list]?.[Number(rawIdx)];
      if (!item?.rec) return;
      const prNum = Number(item.pr || 0);
      const ok = await postOperatorAction(
        {
          action: 'analyze_item',
          key:
            list === 'humanEscapes'
              ? `escape:${prNum}`
              : String(item.key || item.id || item.signature || `pr:${prNum}`),
          title:
            list === 'pitfallCandidates'
              ? `Repeat ${item.origin} bounces in ${item.area}`
              : list === 'latencyBottlenecks'
              ? item.title
              : list === 'ciFailures'
              ? `CI failure on ${item.check_name || `PR #${prNum}`}`
              : `Human review catch on PR #${prNum}`,
          why: item.rec.why,
          ...(list === 'pitfallCandidates'
            ? {
                area: item.area || '',
                areas: Array.isArray(item.areas) ? item.areas : [],
                areaSource: item.areaSource || '',
                otherAreaLabels: Array.isArray(item.otherAreaLabels) ? item.otherAreaLabels : [],
                areaProvenance: item.areaProvenance || '',
                sharedFiles: Array.isArray(item.sharedFiles) ? item.sharedFiles : [],
                formedBySharedFiles: Boolean(item.formedBySharedFiles),
                findings: Array.isArray(item.prFindings)
                  ? item.prFindings.map((f) => ({ pr: f.pr, text: f.text || '' }))
                  : [],
              }
            : {}),
          issues: item.issues || (item.issue ? [item.issue] : []),
          prs: item.prs || (prNum ? [prNum] : []),
        },
        btn
      );
      if (ok) {
        item.rec = {
          ...item.rec,
          why: 'Analysis was requested from the Coordinator. Wait for its report before acting.',
          actionKey: '',
          requested: true,
          actionStatus: 'requested',
        };
        renderScorecard();
      }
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
      await postOperatorAction(
        {
          action: 'promote_pitfall',
          key: cand.key,
          area: cand.area,
          origin: cand.origin,
          ruleText: cand.suggestedRule,
          issues: cand.issues,
        },
        btn
      );
    });
  });

  root.querySelectorAll('[data-graduate-pitfall]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const idx = Number(btn.getAttribute('data-graduate-pitfall'));
      const cand = sc.pitfallCandidates?.[idx];
      if (!cand) return;
      await postOperatorAction(
        {
          action: 'graduate_pitfall',
          key: cand.key,
          area: cand.area,
          origin: cand.origin,
          issues: cand.issues,
        },
        btn
      );
    });
  });

  root.querySelectorAll('[data-distill-escape]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const idx = Number(btn.getAttribute('data-distill-escape'));
      const escItem = sc.humanEscapes?.[idx];
      if (!escItem) return;
      const firstBody = escItem.reviewer_comments?.[0]?.body || '';
      await postOperatorAction(
        {
          action: 'distill_escape',
          pr: escItem.pr,
          issue: escItem.issue,
          area: escItem.area,
          summary: firstBody,
        },
        btn
      );
    });
  });

  root.querySelectorAll('[data-distill-ci-failure]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const idx = Number(btn.getAttribute('data-distill-ci-failure'));
      const cf = sc.ciFailures?.[idx];
      if (!cf) return;
      await postOperatorAction(
        {
          action: 'distill_ci_failure',
          id: cf.id,
          pr: cf.pr,
          issue: cf.issue,
          area: cf.area,
          category: cf.category,
          signature: cf.signature,
        },
        btn
      );
    });
  });

  root.querySelectorAll('[data-file-ci-issue]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const idx = Number(btn.getAttribute('data-file-ci-issue'));
      const cf = sc.ciFailures?.[idx];
      if (!cf) return;
      await postOperatorAction(
        {
          action: 'file_ci_issue',
          id: cf.id,
          pr: cf.pr,
          issue: cf.issue,
          checkName: cf.check_name,
          signature: cf.signature,
          occurrences: cf.occurrences,
          summary: cf.log_snippet,
        },
        btn
      );
    });
  });

  root.querySelectorAll('[data-latency-action]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const idx = Number(btn.getAttribute('data-latency-action'));
      const b = sc.latencyBottlenecks?.[idx];
      if (!b) return;
      const ok = await postOperatorAction(
        {
          action: b.action,
          key: b.key,
          prefix: b.prefix,
          area: b.area,
          topOrigin: b.topOrigin,
          medianMinutes: b.medianMinutes,
          p90Minutes: b.p90Minutes,
          sampleCount: b.sampleCount,
          advRounds: b.advRounds,
          issues: b.issues,
        },
        btn
      );
      if (ok) {
        b.rec = { ...b.rec, requested: true, actionStatus: 'requested' };
        renderScorecard();
      }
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
        ${renderIssueRefLink({ issue: t.issue, url: t.issueUrl, title: t.title, stopCard: false, label: t.displayId || '', trackerIssues: t.trackerIssues })}
        ${
          t.isBotPr
            ? `<span class="pill pill-violet" ${tipAttr(
                `Bot-Created PR${t.botAuthor ? ` (@${t.botAuthor})` : ''}`,
                `Automated dependency or security PR authored by ${
                  t.botAuthor ? `@${t.botAuthor}` : 'a repository bot'
                }.`
              )}>🤖 Bot PR${t.botAuthor ? ` · @${esc(t.botAuthor)}` : ''}</span>`
            : ''
        }
        ${renderEpicPill(t.epic)}
        ${
          t.fastTrack
            ? `<span class="pill pill-sky">⚡ Fast-Track</span>`
            : ''
        }
        ${
          t.acCount > 0
            ? `<span class="pill mono">AC1..AC${esc(t.acCount)}</span>`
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
              >${t.pr.isDraft ? 'Draft' : 'Ready'} PR #${esc(t.pr.number)} ↗</a>`
            : ''
        }
        ${prChecksBadge(t.pr)}
        ${
          t.paused
            ? `<span class="pill pill-amber" ${tipAttr(
                'Ticket Paused by Operator',
                `Gate transitions on ${ticketLabel(t)} are paused until you click Resume Ticket.`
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
  const controlsSig = `${ui.demoMode}|${t.issue}|${t.paused}|${t.gate}|${t.isBotPr ? 1 : 0}|${t.botAssessmentStatus || ''}|${t.pr?.number || 0}|${t.pr?.isDraft}|${t.pr?.headOid || ''}|${t.reviewLoop?.kind || ''}|${t.loopGuard?.tripped ? 1 : 0}|${liveWorkers.map((w) => w.name).join(',')}|${models.length}`;
  const controlsEl = document.getElementById('drawer-controls');

  if (ui.controlsRenderedForKey !== controlsSig) {
    ui.controlsRenderedForKey = controlsSig;
    controlsEl.innerHTML = `
      <div style="font-size:12px; font-weight:600; color:var(--muted-foreground,#94a3b8); text-transform:uppercase;">Operator Controls · ${esc(ticketLabel(t))}</div>

      <div class="control-row">
        <button
          type="button"
          id="ctl-pause"
          class="btn ${t.paused ? 'btn-success' : 'btn-warn'} btn-xs"
          ${tipAttr(
            t.paused ? `Resume Ticket ${ticketLabel(t)}` : `Pause Ticket ${ticketLabel(t)}`,
            t.paused
              ? `Lift the operator hold on ${ticketLabel(t)} and resume gate transitions.`
              : `Hold gate transitions on ${ticketLabel(t)} while letting sibling tickets proceed.`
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
                  `Send review findings to ${ticketDevHandle(t)}, require verify-gate pass, and run delta adversarial re-review.`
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
                  'Stop back-and-forth review rounds immediately, log non-P0 items via append-nits, and either advance to the next gate or surface the single P0 decision.'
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
                  'Run 3 parallel read-only candidate plans (Minimal-Scope, Failure-Mode, Testability) + blind synthesis judge.'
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
        ${
          t.isBotPr && t.gate < 6
            ? `<button
                type="button"
                id="ctl-assess-bot-pr"
                class="btn ${t.botAssessmentStatus === 'needs_assessment' ? 'btn-warn' : 'btn-secondary'} btn-xs"
                ${tipAttr(
                  'Run Full Bot PR Assessment',
                  `Run coord_cli.py assess-bot-pr --pr ${t.pr?.number || t.issue} --run-gate --record --post --json to audit dependency changes, semver impact, and gates.`
                )}
              >🔍 Assess Bot PR</button>
              <button
                type="button"
                id="ctl-approve-bot-pr"
                class="btn btn-success btn-xs"
                ${tipAttr(
                  'Approve & Squash-Merge Bot PR',
                  `Instruct Coordinator / @pr-mgr to approve and squash-merge Bot PR #${t.pr?.number || t.issue} once CI checks pass.`
                )}
              >✓ Approve &amp; Merge Bot PR</button>`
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
          placeholder="Send instruction scoped to ${esc(ticketLabel(t))}…"
          autocomplete="off"
          ${tipAttr(
            `Scoped Directive for ${ticketLabel(t)}`,
            `Send an instruction tagged [${ticketLabel(t)}] directly to the Coordinator.`
          )}
        />
        <button
          type="submit"
          class="btn btn-primary btn-xs"
          ${tipAttr('Send Ticket Directive', `Dispatch this [${ticketLabel(t)}]-scoped instruction to Coordinator.`)}
        >Send to Coordinator</button>
      </form>
    `;

    document.getElementById('ctl-pause')?.addEventListener('click', (ev) => {
      postOperatorAction(
        { action: t.paused ? 'resume_ticket' : 'pause_ticket', issue: t.issue },
        ev.currentTarget
      );
    });
    document.getElementById('ctl-rerun-adv')?.addEventListener('click', (ev) => {
      postOperatorAction(
        {
          action: 'rerun_adversarial',
          issue: t.issue,
          prNumber: t.pr?.number,
          headOid: t.pr?.headOid,
        },
        ev.currentTarget
      );
    });
    document.getElementById('ctl-bounce-dev')?.addEventListener('click', (ev) => {
      postOperatorAction(
        {
          action: 'bounce_to_dev',
          issue: t.issue,
          prNumber: t.pr?.number,
          headOid: t.pr?.headOid,
        },
        ev.currentTarget
      );
    });
    document.getElementById('ctl-break-loop')?.addEventListener('click', (ev) => {
      postOperatorAction(
        {
          action: 'break_loop',
          issue: t.issue,
          prNumber: t.pr?.number,
        },
        ev.currentTarget
      );
    });
    document.getElementById('ctl-plan-of-3')?.addEventListener('click', (ev) => {
      postOperatorAction({ action: 'plan_of_3', issue: t.issue }, ev.currentTarget);
    });
    document.getElementById('ctl-ui-variants')?.addEventListener('click', (ev) => {
      postOperatorAction({ action: 'ui_variants', issue: t.issue }, ev.currentTarget);
    });
    document.getElementById('ctl-flip-ready')?.addEventListener('click', (ev) => {
      postOperatorAction(
        { action: 'flip_ready', issue: t.issue, prNumber: t.pr?.number },
        ev.currentTarget
      );
    });
    document.getElementById('ctl-assess-bot-pr')?.addEventListener('click', (ev) => {
      postOperatorAction(
        {
          action: 'assess_bot_pr',
          issue: t.issue,
          prNumber: t.pr?.number || t.issue,
        },
        ev.currentTarget
      );
    });
    document.getElementById('ctl-approve-bot-pr')?.addEventListener('click', (ev) => {
      postOperatorAction(
        {
          action: 'approve_merge_bot_pr',
          issue: t.issue,
          prNumber: t.pr?.number || t.issue,
        },
        ev.currentTarget
      );
    });
    document.getElementById('ctl-swap-btn')?.addEventListener('click', (ev) => {
      const worker = document.getElementById('ctl-swap-worker').value;
      const model = document.getElementById('ctl-swap-model').value;
      postOperatorAction({ action: 'swap_model', issue: t.issue, worker, model }, ev.currentTarget);
    });
    document.getElementById('ctl-ticket-directive')?.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const inp = document.getElementById('ctl-ticket-input');
      const text = inp.value.trim();
      if (!text) return;
      const ok = await postOperatorAction(
        { action: 'directive', issue: t.issue, text },
        ev.currentTarget
      );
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
    <div class="section-heading">PR Review &amp; Re-Review Loop (PR #${esc(pr.number)})</div>
    ${t.reviewLoop ? `<div style="margin-bottom:8px;">${renderReviewLoopBanner(t, false)}</div>` : ''}
    <div class="list-box">
      ${
        t.loopGuard
          ? `
      <div class="list-item">
        <strong>Loop Circuit Breaker:</strong>
        <span class="pill mono ${t.loopGuard.tripped ? 'pill-red' : t.loopGuard.warn ? 'pill-amber' : 'pill-green'}" style="margin-left:6px;" ${tipAttr(
          'Review Loop Caps',
          'Hard caps prevent endless review loops: max 2 Gate-2 red-test rounds, max 3 consecutive Draft adversarial rounds, and max 2 post-Ready bounce cycles.'
        )}>
          ${t.loopGuard.tripped ? esc(t.loopGuard.badge || 'TRIPPED') : 'Within Cap'}
        </span>
        <span class="mono" style="margin-left:6px; color:var(--muted-foreground,#94a3b8)">
          Tests ${t.loopGuard.testChangesRounds}/2 · Adv streak ${t.loopGuard.advFailureStreak}/${t.loopGuard.advStreakCap} (${t.loopGuard.advTotalRounds} total) · Bounces ${t.loopGuard.bounceCycles}/2
        </span>
        ${t.loopGuard.reason ? `<div style="margin-top:4px; color:var(--tone-red);">${esc(t.loopGuard.reason)}</div>` : ''}
      </div>`
          : ''
      }
      <div class="list-item">
        <strong>Adversarial Review Coverage:</strong>
        ${
          t.isBotPr
            ? t.botAssessmentStatus === 'approved'
              ? `<span class="pill pill-green mono" style="margin-left:6px;">🤖 Bot PR Assessed — LGTM (${esc(pr.headOid || 'HEAD')})</span>`
              : t.botAssessmentStatus === 'concerns'
              ? `<span class="pill pill-red mono" style="margin-left:6px;">⚠ Bot PR Concerns Raised</span>`
              : t.botAssessmentStatus === 'assessing'
              ? `<span class="pill pill-violet mono" style="margin-left:6px;">🤖 Assessing Bot PR…</span>`
              : `<span class="pill pill-amber mono" style="margin-left:6px;">🤖 Needs Bot PR Assessment</span>`
            : pr.advLgtmOnHead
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
        ${
          t.isBotPr && (t.botConcerns?.length || t.botAssessmentSummary)
            ? `<div style="margin-top:4px; color:var(--muted-foreground,#94a3b8);">${esc(
                t.botConcerns?.length ? t.botConcerns.join(' · ') : t.botAssessmentSummary
              )}</div>`
            : ''
        }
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
            ? `<div style="margin-top:4px; color:var(--tone-amber);">⚠ Shares files with open ${pr.overlappingOpenPrs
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
          <span class="mono" style="color:var(--muted-foreground,#94a3b8)">${esc(th.path)}:${esc(th.line ?? '?')}</span>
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
          <span class="mono" style="margin-left:4px;">${esc(th.path)}:${esc(th.line ?? '?')}</span>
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

    ${renderStageWaterfall(t)}

    ${prReviewSectionHtml}

    <div class="section-heading">Ticket Workers (${t.workers.length})</div>
    <div class="list-box">
      ${
        t.workers.length === 0
          ? `<div class="list-item" style="color:var(--muted-foreground,#94a3b8)">No dedicated swarm workers recorded for ${esc(ticketLabel(t))}.</div>`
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
                <span style="color:var(--muted-foreground,#94a3b8)">(${esc(w.state)} · ${esc(w.steps)} steps)</span>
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
                <span class="mono" style="color:var(--muted-foreground,#94a3b8)">#${esc(st.step)}</span>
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

    <div class="section-heading">Filtered [${esc(ticketLabel(t))}] Swarm Board Timeline</div>
    <div class="list-box">
      ${
        !t.events?.length
          ? `<div class="list-item" style="color:var(--muted-foreground,#94a3b8)">No board events for ${esc(ticketLabel(t))}.</div>`
          : [...t.events]
              .reverse()
              .map(
                (ev) => `
          <div class="list-item">
            <span class="mono" style="color:var(--muted-foreground,#94a3b8)">#${esc(ev.seq)} ${esc(ev.time)}</span>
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

// The footer line, as plain text. The board fills it in when it serves the page; each
// state answer repeats it, so the page follows the board process that is answering.
function renderPluginVersion(data) {
  const el = document.getElementById('plugin-version');
  const label = data?.plugin?.label;
  if (el && typeof label === 'string' && label) el.textContent = label;
}

async function pollState() {
  try {
    const qs = new URLSearchParams();
    if (ui.demoMode) {
      qs.set('demo', '1');
      if (ui.demoWalk) qs.set('demoStep', String(ui.demoStep));
    } else if (ui.selectedSwarmId) qs.set('swarmId', ui.selectedSwarmId);
    if (window.sidecar?.conversationId) qs.set('conversationId', window.sidecar.conversationId);
    if (ui.workspaceUri) qs.set('workspaceUri', ui.workspaceUri);
    if (ui.workspaceUris.length > 1) qs.set('workspaceUris', JSON.stringify(ui.workspaceUris));

    const res = await apiFetch(`/api/state?${qs.toString()}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    ui.lastData = data;
    // A swarm picked by hand that no longer exists: drop it from the address, so the next
    // refresh asks for this project's own board.
    if (data.requestedSwarmMissing && ui.selectedSwarmId && !ui.demoMode) {
      ui.selectedSwarmId = '';
      ui.userPinnedSwarm = false;
      syncUrlQuery();
    }
    document.getElementById('live-dot').className = 'pulse-dot working';
    renderPluginVersion(data);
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
    if (ui.demoMode) {
      qs.set('demo', '1');
      if (ui.demoWalk) qs.set('demoStep', String(ui.demoStep));
    } else if (ui.selectedSwarmId) qs.set('swarmId', ui.selectedSwarmId);
    if (ui.scorecardWindow === 'last20') qs.set('window', 'last20');
    if (window.sidecar?.conversationId) qs.set('conversationId', window.sidecar.conversationId);
    if (ui.workspaceUri) qs.set('workspaceUri', ui.workspaceUri);
    if (ui.workspaceUris.length > 1) qs.set('workspaceUris', JSON.stringify(ui.workspaceUris));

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
  // A redraw would replace the buttons held for an action that is still in flight.
  if (ui.inFlightActions?.size > 0) return;
  if (!(ui.demoMode && ui.demoWalk)) void pollState();
  if (ui.activeView === 'scorecard') {
    void pollScorecard();
  }
}, 2500);

if (ui.demoWalk) {
  setInterval(() => {
    if (!ui.demoMode || !ui.demoWalk || ui.inFlightActions?.size > 0) return;
    ui.demoStep = (ui.demoStep + 1) % 6;
    void pollState();
  }, 1600);
}

// Smooth 1s local tick on active Gate 1-5 stage clocks and Gate 5 bot-settle countdowns
setInterval(() => {
  if (!ui.lastData?.tickets) return;
  const actionInFlight = ui.inFlightActions?.size > 0;
  let settleTicked = false;
  for (const t of ui.lastData.tickets) {
    if (t.gate >= 1 && t.gate <= 5) {
      t.stageElapsedSec = Math.max(0, Number(t.stageElapsedSec || 0)) + 1;
      t.batonElapsedSec = Math.max(0, Number(t.batonElapsedSec || 0)) + 1;
      t.stageTone = computeClientStageTone(t.gate, t.stageElapsedSec, t.batonBucket);
      const cardClock = document.querySelector(`[data-stage-clock="${t.issue}"]`);
      if (cardClock) {
        cardClock.textContent = `⏱ ${formatStageDuration(t.stageElapsedSec)}`;
        cardClock.className = `pill mono stage-timer stage-timer-${t.stageTone}`;
      }
      const batonClock = document.querySelector(`[data-baton-clock="${t.issue}"]`);
      if (batonClock && t.batonBucket === 'idle_handoff') {
        batonClock.textContent = `⚠ Idle handoff · ${formatStageDuration(t.batonElapsedSec)}`;
      }
      const drawerClock = document.querySelector(`[data-drawer-stage-clock="${t.issue}"]`);
      if (drawerClock) {
        drawerClock.textContent = `⏱ Gate ${t.gate}: ${formatStageDuration(t.stageElapsedSec)}`;
        drawerClock.className = `pill mono stage-timer stage-timer-${t.stageTone}`;
      }
    }
    if (t.gate === 5 && t.pr && t.pr.settleActive && t.pr.settleRemaining > 0) {
      t.pr.settleRemaining -= 1;
      if (t.pr.settleRemaining === 0) {
        t.pr.settleActive = false;
        t.pr.ciSettled5m = true;
      }
      settleTicked = true;
    }
  }
  if (settleTicked) {
    for (const q of ui.lastData.reviewQueue || []) {
      if (q.settleActive && q.settleRemaining > 0) {
        q.settleRemaining -= 1;
        if (q.settleRemaining === 0) {
          q.settleActive = false;
          q.ciSettled5m = true;
        }
      }
    }
    if (!actionInFlight) {
      renderReviewQueueBar();
      renderKanban();
    }
  }
}, 1000);

if (typeof window.sidecar?.onWorkspaceChange === 'function') {
  window.sidecar.onWorkspaceChange((uris) => {
    // Every folder is kept and sent: with folders in more than one project the board
    // takes none of them. An empty list clears what was known.
    const list = Array.isArray(uris) ? uris.map((u) => String(u || '')).filter(Boolean) : [];
    const nextUri = list[0] || '';
    if (nextUri !== ui.workspaceUri || JSON.stringify(list) !== JSON.stringify(ui.workspaceUris)) {
      ui.workspaceUri = nextUri;
      ui.workspaceUris = list;
      if (!ui.userPinnedSwarm) {
        ui.selectedSwarmId = '';
        syncUrlQuery();
      }
      void pollAll();
    }
  });
}

applyActiveView();
void pollAll();
