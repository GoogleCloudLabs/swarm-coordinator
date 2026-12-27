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

// Card activity: one plain answer per board card to "what is this card doing right now,
// and why". It reads only what the board already loaded (the card, its verify-gate queue
// entry, the cached pull request, the backlog command's dependency and file-lock data and
// the current escalation), so workers spend no tokens on it.
//
// Six states, checked in this order:
//   needs_you       the operator has to act (decision, manual merge, wave or human review)
//   running_checks  a verify-gate or verify-wave slot is running
//   queued          waiting in the gate FIFO, on a model quota floor, or on wave lanes
//   active          a dev-*, test-rev-* or adv-rev-* worker is working
//   running_checks  remote CI checks are pending
//   blocked         an open dependency, another ticket's file lock, or a missing ready label
//   parked          a healthy wait (bot settle, short handoff, pause) or a possible stall

export const ACTIVITY_STATES = Object.freeze([
  'needs_you',
  'active',
  'running_checks',
  'queued',
  'blocked',
  'parked',
]);

// Idle handoffs at or past this age count as a possible stall. It matches the card's
// existing "Idle handoff" warning pill.
export const ACTIVITY_STALL_SEC = 180;

const NEEDS_YOU_ACTIONS = Object.freeze({
  READY_FOR_MANUAL_MERGE: 'Ready for manual merge',
  AWAITING_WAVE_REVIEW: 'Awaiting wave review',
  WAITING_HUMAN_REVIEW: 'Awaiting human review',
  DRY_RUN_HOLD: 'Dry-run hold',
  DRY_RUN_NO_REVIEWER_PING: 'Awaiting human review',
  BOT_PR_CONCERNS_NEEDS_OPERATOR: 'Bot PR concerns',
});

const LABELS = Object.freeze({
  needs_you: 'Needs you',
  active: 'Active',
  running_checks: 'Running checks',
  queued: 'Queued',
  blocked: 'Blocked',
  parked: 'Parked',
});

const WORKER_ROLE_RE = /^(dev|test-rev|adv-rerev|adv-rev)-/i;

const BACKLOG_BUCKETS = [
  'dispatchable_ready',
  'soft_ready',
  'blocked',
  'in_flight_pr',
  'human_only',
  'teammate_lane',
  'not_ready',
];

function toInt(v) {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : 0;
}

function cleanBase(webBaseUrl) {
  return String(webBaseUrl || '').replace(/\/+$/, '');
}

function prUrl(base, n) {
  return base && n ? `${base}/pull/${n}` : '';
}

function issueUrl(base, n) {
  return base && n ? `${base}/issues/${n}` : '';
}

function baseName(p) {
  const parts = String(p || '').split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : String(p || '');
}

// Short duration for a chip: 45s, 12m, 1h 5m.
export function formatActivityDuration(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

// Countdown rounds up so "3m left" never reads as already done.
function formatCountdown(sec) {
  const s = Math.max(0, Math.ceil(Number(sec) || 0));
  if (s < 60) return `${s}s`;
  return formatActivityDuration(Math.ceil(s / 60) * 60);
}

function checkNames(rawPr) {
  const list = Array.isArray(rawPr?.pending_checks) ? rawPr.pending_checks : [];
  return list
    .map((c) => (c && typeof c === 'object' ? c.name || c.context || '' : c))
    .map((c) => String(c || '').trim())
    .filter(Boolean);
}

// Indexes the backlog command's output by issue number: open dependencies, files the
// ticket names that another ticket or pull request holds, and issues without a ready label.
export function buildActivityIndex(backlog = null) {
  const index = {
    byIssue: new Map(),
    notReady: new Set(),
    readyLabels: [],
    // Keyed by file path from the backlog: no prototype, so a path such as `constructor`
    // or `__proto__` is just a key.
    activeEditFiles: Object.create(null),
  };
  if (!backlog || typeof backlog !== 'object') return index;
  index.readyLabels = Array.isArray(backlog.ready_labels)
    ? backlog.ready_labels.map((l) => String(l || '').trim()).filter(Boolean)
    : [];
  const editFiles =
    backlog.active_edit_files && typeof backlog.active_edit_files === 'object'
      ? backlog.active_edit_files
      : {};
  for (const [path, holders] of Object.entries(editFiles)) {
    const owners = (Array.isArray(holders) ? holders : [holders]).map(toInt).filter(Boolean);
    if (owners.length) index.activeEditFiles[path] = owners;
  }
  for (const bucket of BACKLOG_BUCKETS) {
    for (const row of Array.isArray(backlog[bucket]) ? backlog[bucket] : []) {
      const issue = toInt(row?.number);
      if (!issue) continue;
      if (bucket === 'not_ready') index.notReady.add(issue);
      const entry = index.byIssue.get(issue) || { openBlockers: [], locks: [] };
      for (const b of Array.isArray(row?.open_blockers) ? row.open_blockers : []) {
        const n = toInt(b);
        if (n && n !== issue && !entry.openBlockers.includes(n)) entry.openBlockers.push(n);
      }
      const mentioned = Array.isArray(row?.mentioned_active_edit_files)
        ? row.mentioned_active_edit_files
        : Array.isArray(row?.mentioned_locked_files)
        ? row.mentioned_locked_files
        : [];
      for (const m of mentioned) {
        const path = String(m?.path || '').trim();
        if (!path || entry.locks.some((l) => l.path === path)) continue;
        const fromRow = Array.isArray(m?.prs) ? m.prs.map(toInt).filter(Boolean) : [];
        const held = Object.hasOwn(index.activeEditFiles, path) ? index.activeEditFiles[path] : [];
        const owners = fromRow.length ? fromRow : Array.isArray(held) ? held : [];
        entry.locks.push({ path, owners });
      }
      index.byIssue.set(issue, entry);
    }
  }
  return index;
}

function makeActivity(state, reason, opts, nowMs) {
  const sinceMs = Number(opts.sinceMs) > 0 ? Number(opts.sinceMs) : nowMs;
  const stalled = Boolean(opts.stalled);
  return {
    state,
    label: opts.label || LABELS[state],
    reason,
    detail: opts.detail || reason,
    since: new Date(Math.min(sinceMs, nowMs)).toISOString(),
    elapsedSec: Math.max(0, Math.floor((nowMs - sinceMs) / 1000)),
    blockerRef: opts.blockerRef || null,
    healthyWait: state === 'parked' ? !stalled : false,
    stalled: state === 'parked' ? stalled : false,
    terminal: Boolean(opts.terminal),
  };
}

function prRef(base, pr) {
  const number = toInt(pr?.number);
  if (!number) return null;
  return { kind: 'pr', number, ref: `PR #${number}`, url: pr.url || prUrl(base, number) };
}

function workerReason(name) {
  const role = (WORKER_ROLE_RE.exec(name)?.[1] || '').toLowerCase();
  if (role === 'test-rev') return `${name} reviewing tests`;
  if (role === 'adv-rev' || role === 'adv-rerev') return `${name} reviewing`;
  return `${name} coding`;
}

function pickWorkingWorker(ticket) {
  const isWorking = (w) => w && !w.killed && w.state === 'working' && WORKER_ROLE_RE.test(String(w.name || ''));
  if (isWorking(ticket.activeWorker)) return ticket.activeWorker;
  const workers = Array.isArray(ticket.workers) ? ticket.workers : [];
  for (const role of ['adv-rerev', 'adv-rev', 'test-rev', 'dev']) {
    const hit = workers.find((w) => isWorking(w) && String(w.name).toLowerCase().startsWith(`${role}-`));
    if (hit) return hit;
  }
  return null;
}

// The activity of one card. `ticket` is a card from inferTicketFromSignals; the other
// inputs are optional, so a card the demo built by hand still gets an answer.
export function deriveCardActivity({
  ticket,
  gateQueueEntry = null,
  rawPr = null,
  index = null,
  escalation = null,
  nowMs = Date.now(),
  webBaseUrl = '',
  stallSec = ACTIVITY_STALL_SEC,
} = {}) {
  const t = ticket || {};
  const now = Number(nowMs) > 0 ? Number(nowMs) : Date.now();
  const base = cleanBase(webBaseUrl);
  const issue = toInt(t.issue);
  const pr = t.pr || null;
  const batonSec = Math.max(0, Number(t.batonElapsedSec) || 0);
  const batonSinceMs = batonSec > 0 ? now - batonSec * 1000 : Number(t.stageEnteredAtMs) || now;
  const stageSinceMs = Number(t.stageEnteredAtMs) || batonSinceMs;
  const make = (state, reason, opts = {}) => makeActivity(state, reason, opts, now);

  // Merged cards stay on the board for a while; they are finished, not waiting.
  if (Number(t.gate) === 6 || t.terminal) {
    const merged = toInt(t.mergedPr);
    return make('parked', merged ? `Merged as PR #${merged}` : 'Merged', {
      label: 'Merged',
      detail: merged ? `Merged as PR #${merged}.` : 'Merged.',
      sinceMs: Number(t.mergedAtMs) || now,
      blockerRef: merged ? { kind: 'pr', number: merged, ref: `PR #${merged}`, url: prUrl(base, merged) } : null,
      terminal: true,
    });
  }

  // 1. The operator has to act.
  if (escalation && issue && toInt(escalation.issue) === issue) {
    const isDecision = escalation.kind === 'decision';
    const summary = String(escalation.summary || escalation.question || '').trim();
    const reason = isDecision ? 'Decision needed' : escalation.kind === 'loop_cap' ? 'Loop cap tripped' : 'Needs operator';
    return make('needs_you', reason, {
      detail: summary || (isDecision ? 'The coordinator is waiting on your decision.' : 'An escalation names this card.'),
      sinceMs: batonSinceMs,
      blockerRef: {
        kind: isDecision ? 'decision' : 'escalation',
        ref: String(escalation.source || 'Coordinator'),
        key: String(escalation.key || ''),
      },
    });
  }
  const action = String(pr?.nextAction || '').trim() || String(t.subPhase || '').trim();
  if (Object.hasOwn(NEEDS_YOU_ACTIONS, action)) {
    const ref = prRef(base, pr);
    const holdReason = String(
      rawPr?.human_review_hold_reason ||
        pr?.human_review_hold_reason ||
        pr?.humanReviewHoldReason ||
        ''
    ).trim();
    const detail =
      holdReason && (action === 'WAITING_HUMAN_REVIEW' || action === 'AWAITING_WAVE_REVIEW')
        ? `${NEEDS_YOU_ACTIONS[action]}${ref ? ` on ${ref.ref}` : ''}: ${holdReason} (${action}).`
        : `${NEEDS_YOU_ACTIONS[action]}${ref ? ` on ${ref.ref}` : ''} (${action}).`;
    return make('needs_you', NEEDS_YOU_ACTIONS[action], {
      detail,
      sinceMs: batonSinceMs,
      blockerRef: ref || { kind: 'human', ref: action },
    });
  }
  if (t.isBotPr && t.botAssessmentStatus === 'concerns') {
    return make('needs_you', 'Bot PR concerns', {
      detail: String(t.botAssessmentSummary || 'The bot PR assessment raised concerns for you to review.'),
      sinceMs: batonSinceMs,
      blockerRef: prRef(base, pr) || { kind: 'human', ref: 'BOT_PR_CONCERNS' },
    });
  }
  if (t.loopGuard?.tripped) {
    return make('needs_you', String(t.loopGuard.badge || 'Loop cap tripped').replace(/^\W+\s*/, ''), {
      detail: String(t.loopGuard.reason || 'The review loop hit its cap; decide once to continue.'),
      sinceMs: batonSinceMs,
      blockerRef: { kind: 'loop_cap', ref: String(t.loopGuard.badge || '') },
    });
  }
  if (t.paused) {
    return make('parked', 'Paused by operator', {
      detail: 'You paused this ticket; gate transitions are on hold until you resume it.',
      sinceMs: batonSinceMs,
      blockerRef: { kind: 'pause' },
    });
  }

  // 2. A local verify-gate or verify-wave slot.
  const gq = gateQueueEntry && typeof gateQueueEntry === 'object' ? gateQueueEntry : null;
  const isWave = String(gq?.kind || '').toLowerCase() === 'verify-wave';
  if (gq && gq.state === 'running') {
    const sinceMs = Number(gq.startedAtMs) || Number(gq.enqueuedAtMs) || batonSinceMs;
    if (isWave) {
      return make('running_checks', 'verify-wave running', {
        detail: 'The wave integration gate (verify-wave) is running.',
        sinceMs,
        blockerRef: { kind: 'verify_wave' },
      });
    }
    const slot = Math.max(1, (Number(gq.slot) || 0) + 1);
    const maxSlots = Math.max(slot, Number(gq.maxParallelGates) || 1);
    return make('running_checks', `verify-gate slot ${slot}/${maxSlots}`, {
      detail: `verify-gate is running in slot ${slot} of ${maxSlots} (gate_queue.json).`,
      sinceMs,
      blockerRef: { kind: 'gate_slot', slot, maxSlots },
    });
  }
  const queuedPos =
    gq && gq.state === 'queued'
      ? Math.max(1, Number(gq.position) || 1)
      : !gq && t.batonBucket === 'verify_gate_queue'
      ? Math.max(1, Number(/#(\d+) in line/.exec(String(t.subPhase || ''))?.[1]) || 1)
      : 0;
  if (queuedPos) {
    const what = isWave ? 'verify-wave' : 'verify-gate';
    return make('queued', `Gate FIFO #${queuedPos}`, {
      detail: `${what} is waiting for a free slot: position ${queuedPos} in the gate FIFO (gate_queue.json).`,
      sinceMs: Number(gq?.enqueuedAtMs) || batonSinceMs,
      blockerRef: { kind: 'gate_queue', position: queuedPos },
    });
  }

  // 3. A worker is coding or reviewing.
  const worker = pickWorkingWorker(t);
  if (worker) {
    return make('active', workerReason(String(worker.name)), {
      detail: `@${worker.name} is working${worker.activity && worker.activity !== 'Idle' ? `: ${worker.activity}` : '.'}`,
      sinceMs: batonSinceMs,
      blockerRef: { kind: 'worker', worker: String(worker.name), model: String(worker.model || '') },
    });
  }

  // 4. Remote CI.
  const names = checkNames(rawPr);
  const pendingCount = names.length || Math.max(0, Number(pr?.pendingCount) || 0);
  if (pendingCount > 0 && pr && !pr.isStub) {
    const ref = prRef(base, pr);
    return make('running_checks', `CI: ${pendingCount} pending`, {
      detail: `Waiting on ${pendingCount} pending CI check${pendingCount === 1 ? '' : 's'}${
        ref ? ` on ${ref.ref}` : ''
      }${names.length ? `: ${names.join(', ')}` : ''}.`,
      sinceMs: batonSinceMs,
      blockerRef: { ...(ref || { kind: 'checks' }), kind: 'checks', checks: names },
    });
  }

  // 5. A model quota floor stopped the worker.
  const workers = Array.isArray(t.workers) ? t.workers : [];
  const quotaWorker = [t.activeWorker, ...workers].find((w) => w && !w.killed && w.quotaError);
  if (quotaWorker) {
    return make('queued', 'Model quota floor', {
      detail: `@${quotaWorker.name} stopped on a model quota or capacity error${
        quotaWorker.errorReason ? `: ${quotaWorker.errorReason}` : ''
      }. It resumes when the pool refills or the model is switched.`,
      sinceMs: batonSinceMs,
      blockerRef: { kind: 'quota', worker: String(quotaWorker.name), model: String(quotaWorker.model || '') },
    });
  }

  // 6. Blocked on something outside this card.
  if (t.localPrePrReady && t.batonBucket === 'human_wait') {
    const parent = toInt(t.preStageParentPr);
    return make('blocked', parent ? `Waiting on PR #${parent}` : 'Waiting on parent merge', {
      detail: parent
        ? `Pre-staged locally; waits for parent PR #${parent} to merge before opening its own PR.`
        : 'Pre-staged locally; waits for its parent PR to merge.',
      sinceMs: stageSinceMs,
      blockerRef: parent
        ? { kind: 'pr', number: parent, ref: `PR #${parent}`, url: prUrl(base, parent) }
        : { kind: 'pr', ref: 'parent PR' },
    });
  }
  const entry = index?.byIssue?.get(issue) || null;
  const ownNums = new Set([issue, toInt(pr?.number)].filter(Boolean));
  if (entry?.openBlockers?.length) {
    const [first, ...rest] = entry.openBlockers;
    return make('blocked', `Waiting on #${first}${rest.length ? ` +${rest.length}` : ''}`, {
      detail: `Depends on open issue${entry.openBlockers.length === 1 ? '' : 's'} ${entry.openBlockers
        .map((n) => `#${n}`)
        .join(', ')}.`,
      sinceMs: stageSinceMs,
      blockerRef: { kind: 'issue', number: first, ref: `#${first}`, url: issueUrl(base, first), all: entry.openBlockers },
    });
  }
  for (const lock of entry?.locks || []) {
    const owner = lock.owners.find((o) => !ownNums.has(o));
    if (!owner) continue;
    return make('blocked', `File lock: ${baseName(lock.path)} (#${owner})`, {
      detail: `Held back by a file lock: ${lock.path} is being edited by PR #${owner}.`,
      sinceMs: stageSinceMs,
      blockerRef: { kind: 'file_lock', path: lock.path, owner, ref: `#${owner}`, url: prUrl(base, owner) },
    });
  }
  if (index?.notReady?.has(issue)) {
    const labels = index.readyLabels.length ? index.readyLabels : ['ready'];
    return make('blocked', `Missing label: ${labels[0]}`, {
      detail: `The issue has none of the ready labels (${labels.join(', ')}), so the backlog does not count it as ready.`,
      sinceMs: stageSinceMs,
      blockerRef: { kind: 'label', labels, url: issueUrl(base, issue) },
    });
  }

  // 7. Parked: a healthy wait or a possible stall.
  if (pr && pr.settleActive && Number(pr.settleRemaining) > 0) {
    const remainingSec = Number(pr.settleRemaining);
    return make('parked', `Bot settle ${formatCountdown(remainingSec)} left`, {
      detail: `CI is green; review bots get ${formatCountdown(remainingSec)} more to post before merge.`,
      sinceMs: batonSinceMs,
      blockerRef: { kind: 'settle', remainingSec, ...(prRef(base, pr) ? { url: prRef(base, pr).url } : {}) },
    });
  }
  const stuck = workers.find((w) => w && !w.killed && (w.state === 'stalled' || w.swarmWaitBgStalled));
  if (stuck) {
    return make('parked', `${stuck.name} stalled`, {
      label: 'Stalled',
      stalled: true,
      detail: stuck.swarmWaitBgStalled
        ? `@${stuck.name} called swarm_wait after starting a background command and may not wake.`
        : `@${stuck.name} stopped writing to its transcript while marked working.`,
      sinceMs: batonSinceMs,
      blockerRef: { kind: 'worker', worker: String(stuck.name) },
    });
  }
  const errored = workers.find((w) => w && !w.killed && w.state === 'error');
  if (errored) {
    return make('parked', `${errored.name} error`, {
      label: 'Stalled',
      stalled: true,
      detail: `@${errored.name} halted on an error${errored.errorReason ? `: ${errored.errorReason}` : '.'}`,
      sinceMs: batonSinceMs,
      blockerRef: { kind: 'worker', worker: String(errored.name) },
    });
  }
  const action5 = String(pr?.nextAction || '');
  const readyToMerge = action5 === 'READY_TO_MERGE' || action5 === 'BOT_PR_READY_FOR_SELF_APPROVE_AND_MERGE';
  // pr-mgr sleeps between its polls, which leaves a merge-ready PR with nobody on the
  // baton. That is the normal wait for the next merge pass, not a stall.
  if (readyToMerge && pr && !pr.isStub) {
    return make('parked', 'Ready to merge', {
      detail: 'Approved and settled; waiting for the next pr-mgr merge pass.',
      sinceMs: batonSinceMs,
      blockerRef: prRef(base, pr),
    });
  }
  if (t.batonBucket === 'idle_handoff') {
    const limit = Number(stallSec) > 0 ? Number(stallSec) : ACTIVITY_STALL_SEC;
    if (batonSec >= limit) {
      return make('parked', `Idle ${formatActivityDuration(batonSec)}`, {
        label: 'Stalled',
        stalled: true,
        detail: `No worker is running and there is no active gate, CI or dependency blocker; idle for ${formatActivityDuration(
          batonSec
        )}.`,
        sinceMs: batonSinceMs,
        blockerRef: null,
      });
    }
    return make('parked', `Handoff ${formatActivityDuration(batonSec)}`, {
      detail: 'Between workers: waiting for the coordinator or the next reviewer to pick it up.',
      sinceMs: batonSinceMs,
      blockerRef: null,
    });
  }
  const waitReason = readyToMerge
    ? 'Ready to merge'
    : pr?.isStub
    ? 'PR status unavailable'
    : t.batonBucket === 'ci_settle'
    ? 'pr-mgr draining'
    : 'Waiting';
  return make('parked', waitReason, {
    detail: String(t.batonLabel || waitReason).replace(/^[^\w@#]+/, '') || waitReason,
    sinceMs: batonSinceMs,
    blockerRef: prRef(base, pr),
  });
}

// Gives every card without an activity one (the demo builds its cards by hand).
export function annotateCardActivities(tickets = [], { nowMs = Date.now(), webBaseUrl = '', escalation = null } = {}) {
  for (const t of Array.isArray(tickets) ? tickets : []) {
    if (t && typeof t === 'object' && !t.activity) {
      t.activity = deriveCardActivity({ ticket: t, nowMs, webBaseUrl, escalation });
    }
  }
  return tickets;
}

// The escalation is settled only after every card is built. needs_you outranks every
// other state, so the card it names can be re-derived from the card alone.
export function applyEscalationActivity(tickets = [], escalation = null, { nowMs = Date.now(), webBaseUrl = '' } = {}) {
  const target = toInt(escalation?.issue);
  if (!target) return tickets;
  for (const t of Array.isArray(tickets) ? tickets : []) {
    if (toInt(t?.issue) === target && Number(t.gate) !== 6) {
      t.activity = deriveCardActivity({ ticket: t, escalation, nowMs, webBaseUrl });
    }
  }
  return tickets;
}

// Up Next rows have no card yet; they get an activity only when something holds them back.
export function annotateUpNextActivity(upNext, index = null, { nowMs = Date.now(), webBaseUrl = '' } = {}) {
  if (!upNext || !Array.isArray(upNext.items)) return upNext;
  const base = cleanBase(webBaseUrl);
  const deferred = new Set(Array.isArray(upNext.waveDeferredIds) ? upNext.waveDeferredIds : []);
  const lanes = Math.max(0, Number(upNext.recommendedWaveLanes) || 0);
  for (const item of upNext.items) {
    const issue = toInt(item?.issue);
    if (!issue) continue;
    const entry = index?.byIssue?.get(issue) || null;
    const blockers = [
      ...new Set([...(Array.isArray(item.openBlockers) ? item.openBlockers : []), ...(entry?.openBlockers || [])]),
    ]
      .map(toInt)
      .filter((n) => n && n !== issue);
    const make = (state, reason, opts) => makeActivity(state, reason, opts, nowMs);
    if (blockers.length) {
      const [first, ...rest] = blockers;
      item.activity = make('blocked', `Waiting on #${first}${rest.length ? ` +${rest.length}` : ''}`, {
        detail: `Depends on open issue${blockers.length === 1 ? '' : 's'} ${blockers.map((n) => `#${n}`).join(', ')}.`,
        blockerRef: { kind: 'issue', number: first, ref: `#${first}`, url: issueUrl(base, first), all: blockers },
      });
      continue;
    }
    const lock = (entry?.locks || []).find((l) => l.owners.some((o) => o !== issue));
    if (lock) {
      const owner = lock.owners.find((o) => o !== issue);
      item.activity = make('blocked', `File lock: ${baseName(lock.path)} (#${owner})`, {
        detail: `Held back by a file lock: ${lock.path} is being edited by PR #${owner}.`,
        blockerRef: { kind: 'file_lock', path: lock.path, owner, ref: `#${owner}`, url: prUrl(base, owner) },
      });
      continue;
    }
    if (deferred.has(issue)) {
      item.activity = make('queued', `Wave lane cap (${lanes} lane${lanes === 1 ? '' : 's'})`, {
        detail: `Ready, but this host runs ${lanes} wave lane${lanes === 1 ? '' : 's'} at a time; it waits for a free lane.`,
        blockerRef: { kind: 'wave_lanes', lanes },
      });
    }
  }
  return upNext;
}
