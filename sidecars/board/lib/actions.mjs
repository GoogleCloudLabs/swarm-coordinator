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

// Operator UI action delivery, local board fallback, and Scorecard action tracking.

import { execFile, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';

import {
  ID_RE,
  OPERATOR_ACTION_DEDUP_MS,
  demoOperatorState,
  demoSettingsState,
  ensureCoordinatorGitignore,
  loadOperatorState,
  runtimeStateDir,
  saveOperatorState,
  withProjectStoreLock,
  writeFileAtomicSync,
} from './runtime.mjs';
import { fileCache, oneLine, readLocalRepoMetadataSync } from './discovery.mjs';
import {
  BUNDLED_COORD_CLI,
  getRepoCache,
  refreshBacklog,
  refreshIssues,
  refreshMergedPrs,
  refreshPrs,
  refreshQuota,
  refreshRepoInfo,
  refreshRepoInfoFromDisk,
  refreshWorktrees,
} from './pollers.mjs';
import { normalizeAreaScope, resolveScorecardActionItemKey } from './scorecard_metrics.mjs';
import {
  PITFALL_MAX_BULLETS,
  PITFALL_MAX_BYTES,
  PITFALL_TARGET_BYTES,
  auditPitfallsText,
  describeAreaProvenance,
  pitfallSectionHeading,
  promotePitfallRule,
} from './scorecard_insights.mjs';
import {
  BEST_OF_PLAN_WORKFLOW,
  LOOP_RULING_TITLE,
  UI_VARIANTS_WORKFLOW,
  relabelWorkstreamRefs,
} from './workstreams.mjs';
import { buildFullState, invalidateStateSnapshotCache, workspaceOfRequest } from './state.mjs';

const FALLBACK_PY_LOCKED_APPEND = `
import errno, fcntl, json, os, sys, tempfile, time
from collections import Counter
from pathlib import Path

payload = json.loads(sys.stdin.read())
runtime_dir = Path(payload["runtimeDir"])
entry_tpl = payload["entry"]
timeout_s = max(0.05, float(payload.get("timeoutMs", 5000)) / 1000.0)

def safe_seq_int(val):
    if isinstance(val, bool) or val is None:
        return 0
    if isinstance(val, int):
        return val if val > 0 else 0
    if isinstance(val, float):
        return int(val) if val.is_integer() and val > 0 else 0
    if isinstance(val, str):
        s = val.strip()
        if not s.isdigit():
            return 0
        parsed = int(s)
        return parsed if parsed > 0 else 0
    return 0

def archive_matches_stream(obj, stream):
    kind = obj.get("archive_kind")
    if kind is not None:
        return str(kind) == ("board" if stream == "board" else "transition")
    if stream == "transitions":
        return "event" in obj
    return "text" in obj and "event" not in obj

def max_seq_in_jsonl(path, stream=None):
    if not path.is_file():
        return 0
    max_seq = 0
    with path.open("r", encoding="utf-8") as fh:
        for ln in fh:
            if not ln.strip():
                continue
            try:
                obj = json.loads(ln)
            except (ValueError, json.JSONDecodeError):
                continue
            if not isinstance(obj, dict):
                continue
            if stream is not None and not archive_matches_stream(obj, stream):
                continue
            max_seq = max(max_seq, safe_seq_int(obj.get("seq")))
    return max_seq

def read_seq_state(seq_path):
    state = {"board": 0, "transitions": 0}
    if not seq_path.is_file():
        return state
    try:
        raw = json.loads(seq_path.read_text(encoding="utf-8"))
    except (OSError, ValueError, json.JSONDecodeError):
        return state
    if not isinstance(raw, dict):
        return state
    return {
        "board": safe_seq_int(raw.get("board")),
        "transitions": safe_seq_int(raw.get("transitions")),
    }

def atomic_write_text(target_path, content):
    target_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            dir=target_path.parent,
            prefix=f".{target_path.name}.",
            suffix=".tmp",
            delete=False,
        ) as tmp_fh:
            tmp_path = Path(tmp_fh.name)
            tmp_fh.write(content)
            tmp_fh.flush()
            os.fsync(tmp_fh.fileno())
        os.replace(tmp_path, target_path)
        tmp_path = None
    finally:
        if tmp_path is not None and tmp_path.exists():
            tmp_path.unlink(missing_ok=True)

def archive_row_identity(obj):
    kind = obj.get("archive_kind")
    if kind is not None:
        norm_kind = str(kind)
    elif "event" in obj:
        norm_kind = "transition"
    elif "text" in obj:
        norm_kind = "board"
    else:
        return None
    seq = safe_seq_int(obj.get("seq"))
    payload = {k: v for k, v in obj.items() if k not in ("archive_kind", "archived_at")}
    return (norm_kind, seq, json.dumps(payload, sort_keys=True, separators=(",", ":")))

def file_needs_leading_newline(path):
    if not path.is_file() or path.stat().st_size == 0:
        return False
    with path.open("rb") as fh:
        fh.seek(-1, os.SEEK_END)
        return fh.read(1) != b"\\n"

def filter_expired_jsonl_lines(path, expired_issues):
    if not path.is_file():
        return [], False
    kept = []
    changed = False
    for raw_ln in path.read_text(encoding="utf-8").splitlines():
        if not raw_ln.strip():
            continue
        try:
            obj = json.loads(raw_ln)
        except (ValueError, json.JSONDecodeError):
            kept.append(raw_ln)
            continue
        if isinstance(obj, dict) and int(obj.get("issue") or 0) in expired_issues:
            changed = True
        else:
            kept.append(raw_ln)
    return kept, changed

def finish_pending_compaction_journal(rt_dir):
    journal_path = rt_dir / "compaction_journal.json"
    if not journal_path.is_file():
        return
    try:
        journal = json.loads(journal_path.read_text(encoding="utf-8"))
    except (OSError, ValueError, json.JSONDecodeError):
        sys.exit(2)
    if not isinstance(journal, dict):
        sys.exit(2)
    arch_path = rt_dir / "archive.jsonl"
    tr_path = rt_dir / "transitions.jsonl"
    bd_path = rt_dir / "board.jsonl"
    sq_path = rt_dir / "seq_state.json"
    expired_issues = {int(i) for i in (journal.get("expired_issues") or []) if int(i) > 0}
    archived_rows = [r for r in (journal.get("archived_rows") or []) if isinstance(r, dict)]
    raw_target = journal.get("target_seq")
    target_seq = raw_target if isinstance(raw_target, dict) else {}

    existing_counts = Counter()
    if arch_path.is_file():
        for ln in arch_path.read_text(encoding="utf-8", errors="replace").splitlines():
            if not ln.strip():
                continue
            try:
                ex_obj = json.loads(ln)
            except (ValueError, json.JSONDecodeError):
                continue
            if not isinstance(ex_obj, dict):
                continue
            ident = archive_row_identity(ex_obj)
            if ident is not None:
                existing_counts[ident] += 1

    seen_journal = Counter()
    missing_lines = []
    for row in archived_rows:
        ident = archive_row_identity(row)
        if ident is not None:
            seen_journal[ident] += 1
            if seen_journal[ident] <= existing_counts[ident]:
                continue
        missing_lines.append(json.dumps(row))

    if missing_lines:
        needs_nl = file_needs_leading_newline(arch_path)
        with arch_path.open("a", encoding="utf-8") as arch_fh:
            if needs_nl:
                arch_fh.write("\\n")
            arch_fh.write("\\n".join(missing_lines) + "\\n")
            arch_fh.flush()
            os.fsync(arch_fh.fileno())

    kept_tr, tr_changed = filter_expired_jsonl_lines(tr_path, expired_issues)
    if tr_changed:
        atomic_write_text(tr_path, ("\\n".join(kept_tr) + "\\n") if kept_tr else "")
    if bd_path.is_file():
        kept_bd, bd_changed = filter_expired_jsonl_lines(bd_path, expired_issues)
        if bd_changed:
            atomic_write_text(bd_path, ("\\n".join(kept_bd) + "\\n") if kept_bd else "")

    prev_sq = read_seq_state(sq_path)
    desired_sq = {
        "board": max(
            prev_sq["board"],
            safe_seq_int(target_seq.get("board")),
            max_seq_in_jsonl(bd_path),
            max_seq_in_jsonl(arch_path, stream="board"),
        ),
        "transitions": max(
            prev_sq["transitions"],
            safe_seq_int(target_seq.get("transitions")),
            max_seq_in_jsonl(tr_path),
            max_seq_in_jsonl(arch_path, stream="transitions"),
        ),
    }
    if not sq_path.is_file() or prev_sq != desired_sq:
        atomic_write_text(sq_path, json.dumps(desired_sq, indent=2) + "\\n")
    journal_path.unlink(missing_ok=True)

runtime_dir.mkdir(parents=True, exist_ok=True)
lock_path = runtime_dir / "runtime.lock"
board_path = runtime_dir / "board.jsonl"
archive_path = runtime_dir / "archive.jsonl"
seq_path = runtime_dir / "seq_state.json"

deadline = time.monotonic() + timeout_s
with lock_path.open("a+", encoding="utf-8") as lock_fh:
    while True:
        try:
            fcntl.flock(lock_fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            break
        except BlockingIOError:
            if time.monotonic() >= deadline:
                sys.exit(2)
            time.sleep(0.015)
        except OSError as exc:
            if exc.errno in (errno.EACCES, errno.EAGAIN, errno.EWOULDBLOCK):
                if time.monotonic() >= deadline:
                    sys.exit(2)
                time.sleep(0.015)
            else:
                raise
    try:
        finish_pending_compaction_journal(runtime_dir)
        state = read_seq_state(seq_path)
        current_max = max(
            state["board"],
            max_seq_in_jsonl(board_path),
            max_seq_in_jsonl(archive_path, stream="board"),
        )
        next_seq = current_max + 1
        next_state = {"board": next_seq, "transitions": state["transitions"]}
        entry = {
            "seq": next_seq,
            "time": entry_tpl["time"],
            "agent": entry_tpl["agent"],
            "kind": entry_tpl["kind"],
            "channel": entry_tpl["channel"],
            "issue": entry_tpl["issue"],
            "mentions": entry_tpl["mentions"],
            "text": entry_tpl["text"],
        }
        needs_bd_nl = file_needs_leading_newline(board_path)
        with board_path.open("a", encoding="utf-8") as fh:
            if needs_bd_nl:
                fh.write("\\n")
            fh.write(json.dumps(entry) + "\\n")
            fh.flush()
            os.fsync(fh.fileno())
        atomic_write_text(seq_path, json.dumps(next_state, indent=2) + "\\n")
    finally:
        fcntl.flock(lock_fh.fileno(), fcntl.LOCK_UN)
`;

export function appendLocalBoardDirective(
  repoRoot,
  { issue = null, text = '', kind = 'directive', preserveMentions = false } = {}
) {
  if (!repoRoot || !text) return Promise.resolve(false);
  const formatted = relabelWorkstreamRefs(
    preserveMentions
      ? issue && !text.includes(`[#${issue}]`)
        ? `[#${issue}] ${text}`
        : text
      : issue && !text.includes(`[#${issue}]`)
      ? `[#${issue}] @coordinator ${text}`
      : text.includes('@coordinator')
      ? text
      : `@coordinator ${text}`
  );

  if (existsSync(BUNDLED_COORD_CLI)) {
    const args = [
      BUNDLED_COORD_CLI,
      '--repo-dir',
      repoRoot,
      'board',
      '--post',
      '--author',
      'operator-ui',
      '--kind',
      kind,
      '--message',
      formatted,
      '--json',
    ];
    if (issue) args.push('--issue', String(issue));
    return new Promise((resolvePromise) => {
      execFile('python3', args, { cwd: repoRoot, timeout: 8000 }, (err) => {
        if (!err) {
          resolvePromise(true);
          return;
        }
        resolvePromise(appendLocalBoardFallbackSync(repoRoot, { issue, text: formatted, kind }));
      });
    });
  }
  return Promise.resolve(appendLocalBoardFallbackSync(repoRoot, { issue, text: formatted, kind }));
}

export function appendLocalBoardFallbackSync(
  repoRoot,
  { issue = null, text = '', kind = 'directive' } = {}
) {
  try {
    if (!runtimeStateDir(repoRoot)) return false;
    const runtimeDir = join(repoRoot, '.agents', 'coordinator', 'runtime');
    mkdirSync(runtimeDir, { recursive: true });
    const nowIso = new Date().toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
    const parsedMentions = [
      ...new Set([...String(text).matchAll(/@([A-Za-z0-9_-]+)/g)].map((m) => m[1])),
    ];
    const entryTemplate = {
      time: nowIso,
      agent: 'operator-ui',
      kind: kind || 'directive',
      channel: 'main',
      issue: issue || null,
      mentions: parsedMentions.length > 0 ? parsedMentions : ['coordinator'],
      text,
    };

    const rawTimeout = Number(process.env.COORD_FALLBACK_LOCK_TIMEOUT_MS);
    const lockTimeoutMs =
      Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.min(rawTimeout, 30_000) : 5000;

    // Coordinate via Python fcntl.flock on runtime.lock across the entire critical section.
    // Fail closed when python3 is absent or runtime.lock cannot be acquired.
    const pyRes = spawnSync('python3', ['-c', FALLBACK_PY_LOCKED_APPEND], {
      input: JSON.stringify({ runtimeDir, entry: entryTemplate, timeoutMs: lockTimeoutMs }),
      encoding: 'utf-8',
      timeout: lockTimeoutMs + 3000,
    });
    return Boolean(!pyRes.error && pyRes.status === 0);
  } catch {
    return false;
  }
}

export async function executeOperatorAction(
  body,
  opts = {}
) {
  invalidateStateSnapshotCache();
  try {
    // Workstream cards post their internal number; messages that leave the sidecar name
    // the lane by its slug instead.
    const send = opts.sendToConversation;
    const wrappedOpts =
      typeof send === 'function'
        ? {
            ...opts,
            sendToConversation: (...args) =>
              send(...args.map((a) => (typeof a === 'string' ? relabelWorkstreamRefs(a) : a))),
          }
        : opts;
    const result = await executeOperatorActionInner(body, wrappedOpts);
    if (result && typeof result.message === 'string') {
      result.message = relabelWorkstreamRefs(result.message);
    }
    return result;
  } catch (err) {
    if (err instanceof OperatorDeliveryError) return { ok: false, error: err.message };
    throw err;
  } finally {
    invalidateStateSnapshotCache();
  }
}

// Words for a median time carried by an operator action: the figure, then its p90 and
// sample size when the action sent them.
function describeMedianMinutes(body, fallback) {
  const median = Number(body?.medianMinutes || 0);
  const p90 = Number(body?.p90Minutes || 0);
  const n = Number(body?.sampleCount || 0);
  if (!(median > 0)) return { figure: fallback, spread: '' };
  return { figure: `${median}m`, spread: p90 > 0 && n > 0 ? ` (p90 ${p90}m, n=${n})` : '' };
}

const SCORECARD_TRACKED_ACTIONS = new Set([
  'apply_brief_card',
  'analyze_item',
  'compact_pitfalls',
  'promote_pitfall',
  'graduate_pitfall',
  'propose_scoped_gate',
  'distill_latency_churn',
  'distill_escape',
  'distill_ci_failure',
  'file_ci_issue',
]);


function buildInitialActionBaseline(action, body) {
  const area = normalizeAreaScope(body?.area || '');
  const prefix = String(body?.prefix || '').trim();
  if (action === 'propose_scoped_gate') {
    return {
      metric: 'verify_gate_median_minutes',
      label: 'Local verify-gate median',
      unit: 'm',
      direction: 'lower',
      ...(area ? { area } : {}),
      ...(prefix ? { prefix } : {}),
    };
  }
  if (action === 'distill_latency_churn') {
    return {
      metric: 'adv_rounds_median',
      label: 'Gate 4 adversarial rounds',
      unit: ' rounds',
      direction: 'lower',
      ...(area ? { area } : {}),
    };
  }
  if (action === 'distill_escape') {
    return {
      metric: 'area_escape_rate_pct',
      label: 'Human escape rate',
      unit: '%',
      direction: 'lower',
      ...(area ? { area } : {}),
    };
  }
  if (action === 'distill_ci_failure' || action === 'file_ci_issue') {
    return {
      metric: 'area_ci_failure_rate_pct',
      label: 'CI failure rate',
      unit: '%',
      direction: 'lower',
      ...(area ? { area } : {}),
    };
  }
  if (action === 'promote_pitfall' || action === 'graduate_pitfall') {
    return {
      metric: 'area_bounce_rate_pct',
      label: 'Gate 4 bounce rate',
      unit: '%',
      direction: 'lower',
      ...(area ? { area } : {}),
    };
  }
  return null;
}

function recordScorecardActionRequest(
  stateObj,
  {
    repoRoot = '',
    isDemo = false,
    action = '',
    itemKey = '',
    area = '',
    baseline = null,
    nowMs = Date.now(),
    dedupWindowMs = OPERATOR_ACTION_DEDUP_MS,
  } = {}
) {
  const cleanKey = String(itemKey || action).trim();
  const slotId = `${action}::${cleanKey}`;
  if (!stateObj.scorecardActions || typeof stateObj.scorecardActions !== 'object') {
    stateObj.scorecardActions = {};
  }
  const existing = stateObj.scorecardActions[slotId];
  if (existing && typeof existing === 'object' && existing.state === 'done') {
    return {
      ok: false,
      alreadyDone: true,
      id: slotId,
      state: 'done',
      error: `Already done${existing.link ? ` (${existing.link})` : ''}. Its record is kept; send a directive if more work is needed.`,
    };
  }
  const winMs = Number.isFinite(Number(dedupWindowMs)) && Number(dedupWindowMs) >= 0
    ? Number(dedupWindowMs)
    : OPERATOR_ACTION_DEDUP_MS;
  if (
    existing &&
    typeof existing === 'object' &&
    Number(existing.requestedAtMs || 0) > 0 &&
    nowMs - Number(existing.requestedAtMs) < winMs
  ) {
    const retrySec = Math.max(1, Math.ceil((winMs - (nowMs - Number(existing.requestedAtMs))) / 1000));
    return {
      ok: false,
      duplicate: true,
      id: slotId,
      state: String(existing.state || 'requested'),
      retryAfterSeconds: retrySec,
      error: `Already ${existing.state || 'requested'} moments ago; wait ${retrySec}s before sending a duplicate request.`,
    };
  }
  const nowIso = new Date(nowMs).toISOString();
  const normArea = normalizeAreaScope(area);
  const record = {
    id: slotId,
    action,
    key: cleanKey,
    area: normArea || String(area || ''),
    state: 'requested',
    requestedAt: nowIso,
    requestedAtMs: nowMs,
    updatedAt: nowIso,
    updatedAtMs: nowMs,
    acknowledgedAt: '',
    completedAt: '',
    declinedAt: '',
    link: '',
    reason: '',
    ...(baseline ? { baseline } : {}),
  };
  stateObj.scorecardActions[slotId] = record;
  if (!isDemo && repoRoot) {
    saveOperatorState(repoRoot, stateObj);
  }
  return { ok: true, id: slotId, record, previous: existing || null };
}

const FOLLOWUP_PRESETS = new Map([
  [
    'pros_cons',
    'Provide a concise pros and cons breakdown for each option on this decision, plus your recommended option and why.',
  ],
]);

function clearEscalationFollowup(stateObj, key) {
  if (
    !key ||
    !stateObj?.escalationFollowups ||
    typeof stateObj.escalationFollowups !== 'object'
  ) {
    return false;
  }
  let removed = false;
  if (Object.hasOwn(stateObj.escalationFollowups, key)) {
    delete stateObj.escalationFollowups[key];
    removed = true;
  }
  const plannerMatch = /^(.*:planner:)(\d+)$/.exec(key);
  if (plannerMatch) {
    const [, prefix, idxStr] = plannerMatch;
    const curIdx = Number(idxStr);
    for (const k of Object.keys(stateObj.escalationFollowups)) {
      if (!k.startsWith(prefix)) continue;
      const kIdx = Number(k.slice(prefix.length) || -1);
      if (kIdx >= 0 && kIdx <= curIdx) {
        delete stateObj.escalationFollowups[k];
        removed = true;
      }
    }
  }
  if (Object.keys(stateObj.escalationFollowups).length === 0) {
    delete stateObj.escalationFollowups;
  }
  return removed;
}

function appendEscalationFollowupEntry(stateObj, escKey, nextEntry, resolvedFollowups = null) {
  if (!stateObj.escalationFollowups || typeof stateObj.escalationFollowups !== 'object') {
    stateObj.escalationFollowups = {};
  }
  const prev = Object.hasOwn(stateObj.escalationFollowups, escKey)
    ? stateObj.escalationFollowups[escKey]
    : null;
  if (prev && typeof prev === 'object' && !Array.isArray(prev) && prev.question) {
    const prevHistory = Array.isArray(prev.history) ? prev.history : [];
    const { history: _ignored, ...prevWithoutHistory } = prev;
    const allPrev = [...prevHistory, prevWithoutHistory].map((item) => {
      if (!item || item.answer || !Array.isArray(resolvedFollowups)) return item;
      const match = resolvedFollowups.find(
        (r) => r && r.answer && r.question === item.question && r.requestedAtMs === item.requestedAtMs
      );
      return match
        ? { ...item, answer: match.answer, answeredAt: match.answeredAt || '', source: match.source || 'Coordinator' }
        : item;
    });
    stateObj.escalationFollowups[escKey] = {
      ...nextEntry,
      history: allPrev,
    };
  } else {
    stateObj.escalationFollowups[escKey] = nextEntry;
  }
}

class OperatorDeliveryError extends Error {}

async function executeOperatorActionInner(
  body,
  {
    snap: explicitSnap = null,
    fallbackConvId = '',
    sendToConversation = null,
    nowMs: rawNowMs = null,
    dedupWindowMs = OPERATOR_ACTION_DEDUP_MS,
    appDataDirs = null,
    noRefresh = false,
    convLookup = undefined,
  } = {}
) {
  const action = String(body?.action || '');
  const swarmId = String(body?.swarmId || '');
  const currentConvId = String(body?.conversationId || fallbackConvId || '');
  const issue = body?.issue ? Number(body.issue) : null;
  const isDemo = Boolean(body?.demo);
  const evalNowMs =
    typeof rawNowMs === 'number' && Number.isFinite(rawNowMs) && rawNowMs > 0
      ? rawNowMs
      : Date.now();

  if (isDemo) {
    if (SCORECARD_TRACKED_ACTIONS.has(action)) {
      const itemKey = resolveScorecardActionItemKey(action, body);
      if (action === 'apply_brief_card' && (!itemKey || !String(body?.text || '').trim())) {
        return { ok: false, demo: true, error: 'Missing Scorecard card or action text' };
      }
      if (action === 'analyze_item' && !itemKey) {
        return { ok: false, demo: true, error: 'Missing Scorecard item key' };
      }
      const req = recordScorecardActionRequest(demoOperatorState, {
        isDemo: true,
        action,
        itemKey: itemKey || action,
        area: String(body?.area || ''),
        baseline: buildInitialActionBaseline(action, body),
        nowMs: evalNowMs,
        dedupWindowMs,
      });
      if (!req.ok) return { ...req, demo: true };
      const demoMsg =
        action === 'analyze_item'
          ? '[Demo Mode] Simulated asking the Coordinator to analyze this item and report back.'
          : action === 'compact_pitfalls'
          ? '[Demo Mode] Simulated asking the Coordinator to compact review-pitfalls.md.'
          : action === 'apply_brief_card'
          ? '[Demo Mode] Simulated sending this recommendation to the Coordinator.'
          : action === 'propose_scoped_gate'
          ? `[Demo Mode] Simulated proposing path-scoped fast delta gate for "${body?.prefix || 'subsystem'}" in coordinator.json.`
          : action === 'distill_latency_churn'
          ? `[Demo Mode] Simulated distilling recurring Gate 4 churn in ${body?.area || 'domain'} into a Round-1 pre-flight check.`
          : action === 'graduate_pitfall'
          ? '[Demo Mode] Simulated graduating repeat catch into a deterministic verify-gate / lint check.'
          : action === 'promote_pitfall'
          ? '[Demo Mode] Simulated asking the Coordinator to add a scoped rule via coord_cli.py pitfalls --add.'
          : `[Demo Mode] Simulated requesting "${action}" from the Coordinator.`;
      return {
        ok: true,
        demo: true,
        id: req.id,
        state: 'requested',
        message: demoMsg,
      };
    }
    if (action === 'pause_ticket' && issue) {
      demoOperatorState.pausedIssues[String(issue)] = true;
      return { ok: true, demo: true, message: `[Demo Mode] Paused #${issue}.` };
    }
    if (action === 'resume_ticket' && issue) {
      delete demoOperatorState.pausedIssues[String(issue)];
      return { ok: true, demo: true, message: `[Demo Mode] Resumed #${issue}.` };
    }
    if (action === 'dismiss_escalation') {
      const key = String(body?.key || '');
      if (key) {
        demoOperatorState.dismissedEscalations[key] = true;
        clearEscalationFollowup(demoOperatorState, key);
        invalidateStateSnapshotCache();
      }
      return { ok: true, demo: true, message: '[Demo Mode] Escalation banner dismissed.' };
    }
    if (action === 'escalation_followup') {
      const escKey = String(body?.escalationKey || body?.key || '').trim();
      const presetKey = String(body?.preset || '').trim();
      const rawText = String(body?.text || '').trim();
      if (presetKey && !FOLLOWUP_PRESETS.has(presetKey) && !rawText) {
        return { ok: false, demo: true, error: 'Unknown follow-up preset' };
      }
      const question = rawText || (presetKey ? FOLLOWUP_PRESETS.get(presetKey) : '');
      if (!escKey || !question) {
        return { ok: false, demo: true, error: 'Follow-up question and escalationKey are required' };
      }
      const nowIso = new Date(evalNowMs).toISOString();
      const demoFollowup = {
        question,
        requestedAt: nowIso,
        requestedAtMs: evalNowMs,
        answer:
          '[Demo Mode] Simulated Coordinator reply: Option A keeps ledger invariants strict; Option B minimizes caller migration.',
        answeredAt: nowIso,
        source: 'Coordinator',
        pending: false,
      };
      appendEscalationFollowupEntry(demoOperatorState, escKey, demoFollowup);
      invalidateStateSnapshotCache();
      return {
        ok: true,
        demo: true,
        followup: demoFollowup,
        message: '[Demo Mode] Simulated follow-up sent to Coordinator.',
      };
    }
    if (action === 'directive') {
      const escKey = String(body?.escalationKey || '').trim();
      if (escKey) {
        demoOperatorState.dismissedEscalations[escKey] = true;
        clearEscalationFollowup(demoOperatorState, escKey);
        invalidateStateSnapshotCache();
      }
    }
    if (action === 'set_cross_family') {
      const enabled = Boolean(body?.enabled);
      demoSettingsState.local.cross_family_review = enabled;
      invalidateStateSnapshotCache();
      return {
        ok: true,
        demo: true,
        enabled,
        message: enabled
          ? '[Demo Mode] Cross-model review enforcement enabled.'
          : '[Demo Mode] Cross-model review enforcement overridden (single-family allowed).',
      };
    }
    if (action === 'nudge_worker') {
      const worker = String(body?.worker || '').trim().replace(/^@+/, '');
      return {
        ok: true,
        demo: true,
        message: worker
          ? `[Demo Mode] Posted a board nudge mentioning @${worker}.`
          : '[Demo Mode] Nudged worker conversation.',
      };
    }
    return {
      ok: true,
      demo: true,
      message: `[Demo Mode] Simulated "${action}"${issue ? ` on #${issue}` : ''}. Switch off Demo Mode to control live swarms.`,
    };
  }

  const { dir: explicitRepoDir, multiProject: explicitMultiProject } = workspaceOfRequest(body);
  const stateOpts = {};
  if (Array.isArray(appDataDirs)) stateOpts.appDataDirs = appDataDirs;
  if (noRefresh) stateOpts.noRefresh = true;
  if (convLookup !== undefined) stateOpts.convLookup = convLookup;
  const stateArgs = { requestedSwarmId: swarmId, currentConvId, explicitRepoDir, explicitMultiProject };
  const snap =
    explicitSnap ||
    (Object.keys(stateOpts).length > 0
      ? buildFullState(stateArgs, null, stateOpts)
      : buildFullState(stateArgs));
  // The action lands in the project of the answer it was sent from: the swarm's own
  // project, or the conversation's when there is no swarm. A state handed in without one
  // (a fixture) may name the folder the page sent. With no project nothing is changed:
  // the plugin's folder and the folder the board runs in are never a fallback.
  const repoRoot =
    snap.activeRepoRoot || snap.repo?.repoRoot || (explicitSnap ? explicitRepoDir : '') || '';
  if (!repoRoot) {
    const refusal =
      'The board does not know which project this action is for, so it changed nothing and sent nothing. Open the board from a chat in the project, or pick its swarm, and try again.';
    return { ok: false, projectUnknown: true, error: refusal, message: refusal };
  }
  const repoInfo = snap.repo || readLocalRepoMetadataSync(repoRoot);
  return await withProjectStoreLock(repoRoot, async () => {
  // This project's saved operator state, read fresh so another board's changes are kept.
  const operatorState = loadOperatorState(repoRoot);

  if (action === 'set_cross_family') {
    const enabled = Boolean(body?.enabled);
    // The board never sets a project up. That is `coord_cli.py init`'s job.
    if (!runtimeStateDir(repoRoot)) {
      return {
        ok: false,
        error:
          'This project is not set up for the Coordinator yet, so nothing was changed. Run `coord_cli.py init` in it first.',
      };
    }
    const coordDir = join(repoRoot, '.agents', 'coordinator');
    ensureCoordinatorGitignore(repoRoot);

    const localCfgPath =
      (process.env.COORDINATOR_LOCAL_CONFIG_PATH || '').trim() ||
      join(coordDir, 'coordinator.local.json');
    let localObj = {};
    if (existsSync(localCfgPath)) {
      try {
        localObj = JSON.parse(readFileSync(localCfgPath, 'utf-8')) || {};
      } catch {
        localObj = {};
      }
    }
    localObj.cross_family_review = enabled;
    writeFileAtomicSync(localCfgPath, `${JSON.stringify(localObj, null, 2)}\n`);
    fileCache.delete(localCfgPath);
    refreshRepoInfoFromDisk(repoRoot);

    const policyNote = enabled
      ? 'Cross-Model Review set to ON (cross_family_review: true in coordinator.local.json) — use opposite vendor families for Gate 2 and Gate 4 reviews when quota >= floor.'
      : 'Cross-Model Review overridden to OFF (cross_family_review: false in coordinator.local.json) — operator quota/deadline override active; same-family frontier reviews allowed.';
    // The note goes on the project's own board file only when that board is what is shown.
    // Writing it for a project with no swarm would start a local board there.
    if (snap.swarm?.mode === 'local-board') {
      await appendLocalBoardDirective(repoRoot, {
        text: `@coordinator [POLICY] ${policyNote}`,
        kind: 'directive',
      });
    }

    const targetConv =
      snap.swarm?.mode === 'swarm' && ID_RE.test(snap.swarm.id)
        ? snap.swarm.id
        : snap.swarm?.mode === 'local-board' && ID_RE.test(currentConvId)
        ? currentConvId
        : '';
    if (targetConv && typeof sendToConversation === 'function') {
      try {
        await sendToConversation(targetConv, `[Operator Policy Update] ${policyNote}`);
      } catch {
        // board + coordinator.local.json already updated
      }
    }
    return {
      ok: true,
      enabled,
      message: enabled
        ? 'Cross-Model Review ON (saved to .agents/coordinator/coordinator.local.json).'
        : 'Cross-Model Review OFF — quota/deadline override active (saved to coordinator.local.json).',
    };
  }

  if (action === 'refresh') {
    getRepoCache(repoRoot).viewOnly = false;
    // Decided now for the whole refresh, the chained backlog step included: a page view
    // that comes in meanwhile does not switch its saving off.
    const actionViewOnly = !runtimeStateDir(repoRoot);
    await refreshRepoInfo(repoRoot, true);
    await Promise.all([
      refreshQuota(true),
      refreshPrs(repoRoot, true).then(() =>
        refreshBacklog(repoRoot, true, { reuseFreshPrCache: true, viewOnly: actionViewOnly })
      ),
      refreshMergedPrs(repoRoot, true),
      refreshWorktrees(repoRoot, true),
      refreshIssues(repoRoot, true),
    ]);
    return {
      ok: true,
      message: `Refreshed PRs, backlog, issues, quota pools, and worktrees for ${repoInfo.repoSlug}.`,
    };
  }

  if (action === 'dismiss_escalation') {
    const key = String(body?.key || '');
    if (key) {
      operatorState.dismissedEscalations[key] = true;
      clearEscalationFollowup(operatorState, key);
      saveOperatorState(repoRoot, operatorState);
    }
    return { ok: true, message: 'Escalation banner dismissed.' };
  }

  if (action === 'sync_board') {
    if (!existsSync(BUNDLED_COORD_CLI)) return { ok: false, error: 'coord_cli.py not found' };
    return await new Promise((resolvePromise) => {
      execFile(
        'python3',
        [BUNDLED_COORD_CLI, '--repo-dir', repoRoot, 'sync-board', '--apply'],
        { cwd: repoRoot, timeout: 25000 },
        (err, stdout, stderr) => {
          if (err) {
            resolvePromise({ ok: false, error: stderr?.trim() || err.message });
          } else {
            resolvePromise({
              ok: true,
              message: oneLine(stdout.trim() || 'Projects V2 board synced.', 160),
            });
          }
        }
      );
    });
  }

  const isLocalBoard = snap.swarm?.mode === 'local-board';
  const swarmConvId =
    snap.swarm && !isLocalBoard && ID_RE.test(String(snap.swarm.id || ''))
      ? String(snap.swarm.id)
      : '';
  const hasSwarm = Boolean(isLocalBoard || swarmConvId);
  const targetConvId =
    swarmConvId || (isLocalBoard && ID_RE.test(currentConvId) ? currentConvId : '');

  const hasOwnPause = (k) =>
    Boolean(
      k &&
        operatorState.pausedIssues &&
        typeof operatorState.pausedIssues === 'object' &&
        Object.hasOwn(operatorState.pausedIssues, k) &&
        operatorState.pausedIssues[k]
    );
  const rawPauseKey =
    body?.pauseKey !== undefined ? String(body.pauseKey) : issue ? String(issue) : '';
  const matchedPauseKey =
    issue && hasOwnPause(String(issue))
      ? String(issue)
      : rawPauseKey && hasOwnPause(rawPauseKey)
      ? rawPauseKey
      : '';

  const cardByIssue = new Map();
  const cardByPr = new Map();
  for (const t of Array.isArray(snap.tickets) ? snap.tickets : []) {
    const issNum = Number(t?.issue || 0);
    const prNum = Number(t?.pr?.number || 0);
    if (Number.isInteger(issNum) && issNum > 0) cardByIssue.set(issNum, t);
    if (Number.isInteger(prNum) && prNum > 0) cardByPr.set(prNum, t);
  }
  const ticketCardSet = new Set(cardByIssue.keys());
  const backlogSet = new Set();
  for (const it of Array.isArray(snap.upNext?.items) ? snap.upNext.items : []) {
    const n = Number(it?.issue || 0);
    if (n > 0) backlogSet.add(n);
  }
  for (const n of Array.isArray(snap.upNext?.disjointReadyIds) ? snap.upNext.disjointReadyIds : []) {
    if (Number(n) > 0) backlogSet.add(Number(n));
  }
  for (const n of Array.isArray(snap.upNext?.waveDispatchIds) ? snap.upNext.waveDispatchIds : []) {
    if (Number(n) > 0) backlogSet.add(Number(n));
  }
  for (const bc of Array.isArray(snap.upNext?.bundleCandidates) ? snap.upNext.bundleCandidates : []) {
    for (const n of Array.isArray(bc?.issues) ? bc.issues : []) {
      if (Number(n) > 0) backlogSet.add(Number(n));
    }
  }

  const refuseMissingTicket = (issNum) => {
    const msg = issNum
      ? `Ticket #${issNum} is not on this project's board. Nothing was changed and nothing was sent.`
      : "That ticket is not on this project's board. Nothing was changed and nothing was sent.";
    return { ok: false, missingTicket: true, error: msg, message: msg };
  };

  if (action === 'resume_ticket' && !hasSwarm) {
    if (!matchedPauseKey) {
      return refuseMissingTicket(issue);
    }
    delete operatorState.pausedIssues[matchedPauseKey];
    saveOperatorState(repoRoot, operatorState);
    const label = issue ? `#${issue}` : matchedPauseKey;
    return {
      ok: true,
      message: `Cleared pause for ${label} (no active swarm to notify).`,
    };
  }

  if (!hasSwarm) {
    const noSwarmMsg =
      'There is no active swarm for this project, so there is no Coordinator to notify. Nothing was changed and nothing was sent.';
    return { ok: false, noSwarm: true, error: noSwarmMsg, message: noSwarmMsg };
  }

  let pitfallPrecheck = null;
  if (action === 'promote_pitfall') {
    const area = String(body?.area || 'repo-wide');
    const origin = String(body?.origin || 'CODE_BUG');
    const ruleText = String(body?.ruleText || '').trim();
    const issues = Array.isArray(body?.issues) ? body.issues.map((n) => Number(n)).filter(Boolean) : [];
    pitfallPrecheck = promotePitfallRule({
      repoRoot,
      pitfallsPath: repoInfo.pitfallsPath || '',
      area,
      origin,
      ruleText,
      issues,
    });
    // An over-budget file refuses new rules immediately; the board never edits the file.
    if (!pitfallPrecheck.ok) return pitfallPrecheck;
  }

  if (action === 'nudge_worker') {
    const workerConvId = String(body?.workerConvId || '');
    const text = String(body?.text || '').trim();
    const wantsBoardNudge = Boolean(body?.postToBoard) || (!ID_RE.test(workerConvId) && body?.worker !== undefined);
    if (!wantsBoardNudge) {
      if (!ID_RE.test(workerConvId) || !text) {
        return { ok: false, error: 'Invalid worker or message' };
      }
      if (typeof sendToConversation === 'function') {
        sendToConversation(workerConvId, text);
      }
      return { ok: true, message: 'Sent message directly to worker conversation.' };
    }
    if (issue > 0 && !ticketCardSet.has(issue)) {
      return refuseMissingTicket(issue);
    }
    const card = issue > 0 ? cardByIssue.get(issue) : null;
    const rawWorker =
      body?.worker !== undefined
        ? String(body.worker).trim().replace(/^@+/, '')
        : String(card?.swarmWaitStalledWorkers?.[0]?.name || card?.activeWorker?.name || '').trim();
    if (!/^[a-z0-9][a-z0-9_-]{0,23}$/i.test(rawWorker)) {
      return { ok: false, error: 'Invalid worker name for board nudge' };
    }
    const wakeText =
      issue > 0
        ? `[#${issue}] @${rawWorker} Wake up: check your background command result and post your update on the board.`
        : `@${rawWorker} Wake up: check your background command result and post your update on the board.`;
    if (isLocalBoard) {
      const posted = await appendLocalBoardDirective(repoRoot, {
        issue: issue || null,
        text: wakeText,
        kind: 'directive',
        preserveMentions: true,
      });
      if (targetConvId && typeof sendToConversation === 'function') {
        try {
          await sendToConversation(targetConvId, `[Operator UI] ${wakeText}`);
        } catch {
          // local board entry already written
        }
      }
      if (!posted) {
        return { ok: false, error: 'Failed to post wake-up nudge to local board.' };
      }
      return { ok: true, message: `Posted wake-up nudge mentioning @${rawWorker} on the board.` };
    }
    if (!targetConvId) {
      return { ok: false, error: 'No active Coordinator swarm or conversation selected.' };
    }
    if (typeof sendToConversation === 'function') {
      await sendToConversation(
        targetConvId,
        `[Operator UI${issue > 0 ? ` · #${issue}` : ''}] @${rawWorker} is stuck in swarm_wait after a background command. Post on the board mentioning @${rawWorker} to wake it: ${wakeText}`
      );
      if (ID_RE.test(workerConvId) && workerConvId !== targetConvId) {
        try {
          await sendToConversation(workerConvId, wakeText);
        } catch {
          // coordinator board wakeup already delivered
        }
      }
    }
    return { ok: true, message: `Posted wake-up nudge mentioning @${rawWorker} on the board.` };
  }

  if (!isLocalBoard && !targetConvId) {
    return {
      ok: false,
      error: 'No active Coordinator swarm or conversation selected.',
    };
  }

  // The request most recently recorded by this call. When its message cannot be
  // delivered the record is taken back, so the operator can send it again at once.
  let lastRequest = null;
  const undoLastRequest = () => {
    if (!lastRequest) return;
    const { id, previous } = lastRequest;
    lastRequest = null;
    if (previous) operatorState.scorecardActions[id] = previous;
    else delete operatorState.scorecardActions[id];
    saveOperatorState(repoRoot, operatorState, { ownActions: [id] });
  };

  async function deliverCoordinatorMessage(
    msg,
    { directConvId = '', boardIssue = issue } = {}
  ) {
    let posted = false;
    if (isLocalBoard) {
      posted = Boolean(
        await appendLocalBoardDirective(repoRoot, { issue: boardIssue, text: msg, kind: 'directive' })
      );
    }
    const dest = directConvId && ID_RE.test(directConvId) ? directConvId : targetConvId;
    if (dest && typeof sendToConversation === 'function') {
      try {
        await sendToConversation(dest, msg);
      } catch (err) {
        if (!posted) {
          undoLastRequest();
          throw new OperatorDeliveryError(
            `The message could not be delivered (${err?.message || err}). Nothing was recorded; try again.`
          );
        }
      }
      return { wokeConversation: true };
    }
    if (isLocalBoard && !posted) {
      undoLastRequest();
      throw new OperatorDeliveryError(
        'The message could not be written to the local board. Nothing was recorded; try again.'
      );
    }
    return { wokeConversation: false };
  }

  const reportOutcomeHint = (slotId, defaultLink = '') =>
    `Acknowledge with \`python3 "${BUNDLED_COORD_CLI}" --repo-dir "${repoRoot}" operator-action --id "${slotId}" --state acknowledged\`, then report completion with \`--state done --link "${defaultLink || '<PR-or-file-link>'}"\` or decline with \`--state declined --reason "<why>"\`.`;

  if (action === 'promote_pitfall') {
    const area = String(body?.area || 'repo-wide');
    const origin = String(body?.origin || 'CODE_BUG');
    const ruleText = oneLine(String(body?.ruleText || '').trim(), 240);
    const issues = Array.isArray(body?.issues) ? body.issues.map((n) => Number(n)).filter(Boolean) : [];
    const effKey = String(body?.key || `${area}::${origin}`).trim();
    const req = recordScorecardActionRequest(operatorState, {
      repoRoot,
      action,
      itemKey: effKey,
      area,
      baseline: buildInitialActionBaseline(action, body),
      nowMs: evalNowMs,
      dedupWindowMs,
    });
    if (!req.ok) return req;
    lastRequest = req;
    const areaSlug = pitfallPrecheck?.areaSlug || pitfallSectionHeading(area).slug;
    const areaTag = pitfallPrecheck?.areaTag || `[area:${areaSlug}]`;
    const issueTxt = issues.length ? ` (seen on ${issues.map((n) => `#${n}`).join(', ')})` : '';
    await deliverCoordinatorMessage(
      `[Operator UI · Promote Pitfall Rule] Area "${area}" has recurring ${origin} catches${issueTxt}${
        ruleText ? ` (pattern: "${ruleText}")` : ''
      }. Distill one concise single-line invariant (do not copy raw review prose or write a catch-all) via \`python3 "${BUNDLED_COORD_CLI}" --repo-dir "${repoRoot}" pitfalls --area "${areaSlug}" --origin "${origin}" --add "<one-line checkable rule>"\`. ${reportOutcomeHint(
        req.id,
        '.agents/coordinator/review-pitfalls.md'
      )}`
    );
    return {
      ok: true,
      id: req.id,
      state: 'requested',
      path: pitfallPrecheck?.path || '',
      pitfallHealth: pitfallPrecheck?.pitfallHealth || null,
      message: `Requested Coordinator to distill a ${areaTag} [${origin}] bullet via coord_cli.py pitfalls --add.`,
    };
  }

  if (action === 'compact_pitfalls') {
    const req = recordScorecardActionRequest(operatorState, {
      repoRoot,
      action,
      itemKey: resolveScorecardActionItemKey(action, body),
      nowMs: evalNowMs,
      dedupWindowMs,
    });
    if (!req.ok) return req;
    lastRequest = req;
    const envPitfalls = (process.env.COORDINATOR_PITFALLS_PATH || '').trim();
    const filePath =
      repoInfo.pitfallsPath ||
      envPitfalls ||
      join(repoRoot, '.agents', 'coordinator', 'review-pitfalls.md');
    let health = null;
    try {
      health = auditPitfallsText(existsSync(filePath) ? readFileSync(filePath, 'utf-8') : '');
    } catch {
      health = null;
    }
    const sizeTxt = health
      ? `${health.bulletCount} bullets and ${Math.round(health.byteSize / 1024)} KiB (${health.untaggedBullets} without an [area:*] tag)`
      : 'more bullets than its budget allows';
    await deliverCoordinatorMessage(
      `[Operator UI · Compact & Graduate Pitfalls] review-pitfalls.md has ${sizeTxt}; the budget is ${PITFALL_MAX_BULLETS} bullets and ${Math.round(
        PITFALL_MAX_BYTES / 1024
      )} KiB. Compact it in one PR: (1) move every item a script can check into a test, lint rule, or verify-gate check, and delete the bullet; (2) delete one-off PR stories that a unit test already covers; (3) merge bullets that say the same thing; (4) give every remaining bullet or its heading an [area:<slug>] tag. Finish under ${PITFALL_MAX_BULLETS} bullets and ${Math.round(
        PITFALL_TARGET_BYTES / 1024
      )} KiB, and confirm with \`python3 "${BUNDLED_COORD_CLI}" --repo-dir "${repoRoot}" pitfalls --audit --json\`. ${reportOutcomeHint(
        req.id,
        '.agents/coordinator/review-pitfalls.md'
      )}`
    );
    return {
      ok: true,
      id: req.id,
      state: 'requested',
      pitfallHealth: health,
      message: 'Requested Coordinator to compact review-pitfalls.md and graduate checkable rules.',
    };
  }

  if (action === 'apply_brief_card') {
    const cardId = String(body?.cardId || '').trim();
    const title = oneLine(String(body?.title || ''), 200);
    const text = String(body?.text || '').trim();
    const evidence = oneLine(String(body?.evidence || ''), 600);
    if (!cardId || !text) return { ok: false, error: 'Missing Scorecard card or action text' };
    const req = recordScorecardActionRequest(operatorState, {
      repoRoot,
      action,
      itemKey: cardId,
      area: String(body?.area || ''),
      baseline: buildInitialActionBaseline(action, body),
      nowMs: evalNowMs,
      dedupWindowMs,
    });
    if (!req.ok) return req;
    lastRequest = req;
    await deliverCoordinatorMessage(
      `[Operator UI · Scorecard Action] ${title}${title.endsWith('.') ? '' : '.'}${
        evidence ? ` What was seen: ${evidence}` : ''
      } Do this: ${text} Report back with what changed. ${reportOutcomeHint(req.id)}`
    );
    return {
      ok: true,
      id: req.id,
      state: 'requested',
      message: 'Sent this Scorecard recommendation to the Coordinator.',
    };
  }

  if (action === 'analyze_item') {
    const key = String(body?.key || '').trim();
    const title = oneLine(String(body?.title || 'Scorecard item'), 200);
    const why = oneLine(String(body?.why || ''), 500);
    const bodyAreas = (Array.isArray(body?.areas) ? body.areas : [])
      .map((a) => oneLine(String(a || ''), 80))
      .filter(Boolean)
      .slice(0, 12);
    const sharedFiles = (Array.isArray(body?.sharedFiles) ? body.sharedFiles : [])
      .map((f) => oneLine(String(f || ''), 160))
      .filter(Boolean)
      .slice(0, 8);
    const formedBySharedFiles =
      body?.formedBySharedFiles !== undefined
        ? Boolean(body.formedBySharedFiles) && sharedFiles.length > 0
        : sharedFiles.length > 0;
    const areaProv = oneLine(
      String(
        body?.areaProvenance ||
          (body?.areaSource
            ? describeAreaProvenance({
                area: String(body?.area || ''),
                areaSource: String(body?.areaSource || ''),
                otherAreaLabels: Array.isArray(body?.otherAreaLabels) ? body.otherAreaLabels : [],
                areas: bodyAreas,
              })
            : '')
      ),
      200
    );
    const provTxt =
      areaProv && !title.includes(areaProv) && !why.includes(areaProv)
        ? ` Area source: ${areaProv}.`
        : '';
    const sharedFilesTxt =
      formedBySharedFiles && sharedFiles.length ? ` Shared files: ${sharedFiles.join(', ')}.` : '';
    const findingParts = (Array.isArray(body?.findings) ? body.findings : [])
      .map((f) => {
        const prNum = Number(f?.pr || 0);
        const txt = oneLine(String(f?.text || ''), 160);
        if (!prNum) return '';
        return `PR #${prNum}: ${txt || 'finding not recorded'}`;
      })
      .filter(Boolean)
      .slice(0, 8);
    const findingsTxt = findingParts.length ? ` Recorded findings: ${findingParts.join('; ')}.` : '';
    const nums = (list) => (Array.isArray(list) ? list.map((n) => Number(n)).filter(Boolean) : []);
    const refs = [
      ...nums(body?.prs).map((n) => `PR #${n}`),
      ...nums(body?.issues).map((n) => `#${n}`),
    ].slice(0, 12);
    if (!key) return { ok: false, error: 'Missing Scorecard item key' };
    const req = recordScorecardActionRequest(operatorState, {
      repoRoot,
      action,
      itemKey: key,
      area: String(body?.area || ''),
      nowMs: evalNowMs,
      dedupWindowMs,
    });
    if (!req.ok) return req;
    lastRequest = req;
    const replyInstruction = formedBySharedFiles
      ? 'and look for a script check first: reply with (a) one fast script or lint check that would have caught it (a check needs no area tag), then only if a script cannot check it (b) one short [area:<slug>] written rule, or (c) no common cause, leave it.'
      : 'and reply with exactly one of: (a) one fast script or lint check that would have caught it, (b) one short [area:<slug>] rule, or (c) no common cause, leave it.';
    await deliverCoordinatorMessage(
      `[Operator UI · Scorecard · Needs Analysis] ${title}.${provTxt}${sharedFilesTxt}${why ? ` ${why}` : ''}${findingsTxt}${
        refs.length ? ` Read ${refs.join(', ')}` : ' Read the related tickets and PRs'
      } (review comments, bounce reasons, and the fix commits) ${replyInstruction} Do not change any files yet; wait for the operator to pick. ${reportOutcomeHint(
        req.id
      )}`
    );
    return {
      ok: true,
      id: req.id,
      state: 'requested',
      message: `Asked the Coordinator to analyze "${title}" and report back.`,
    };
  }

  if (action === 'revive') {
    const msg = isLocalBoard
      ? `[Operator UI] Read pending local board updates via python3 "${BUNDLED_COORD_CLI}" --repo-dir "${repoRoot}" board --read --json, inspect active worktrees/subagents, and continue ticket gates.`
      : '[Operator UI] Check swarm{action:"status"} now, revive @monitor, @pr-mgr, or any stopped workers after restart, and continue active ticket gates.';
    await deliverCoordinatorMessage(msg);
    return { ok: true, message: 'Sent revive & status check pulse to Coordinator.' };
  }

  if (action === 'escalation_followup') {
    const escKey = String(body?.escalationKey || body?.key || snap.escalation?.key || '').trim();
    const presetKey = String(body?.preset || '').trim();
    const rawText = String(body?.text || '').trim();
    if (presetKey && !FOLLOWUP_PRESETS.has(presetKey) && !rawText) {
      return { ok: false, error: 'Unknown follow-up preset' };
    }
    const question = rawText || (presetKey ? FOLLOWUP_PRESETS.get(presetKey) : '');
    if (!escKey || !question) {
      return { ok: false, error: 'Follow-up question and escalationKey are required' };
    }
    if (!snap.escalation || snap.escalation.key !== escKey) {
      return { ok: false, error: 'Escalation is no longer active' };
    }
    const escIssue = issue > 0 ? issue : Number(snap.escalation?.issue || 0) || 0;
    const directiveIssue = escIssue > 0 && ticketCardSet.has(escIssue) ? escIssue : 0;
    const prefix = directiveIssue
      ? `[Operator UI · #${directiveIssue} · Follow-up]`
      : '[Operator UI · Follow-up]';
    const { wokeConversation } = await deliverCoordinatorMessage(`${prefix} ${question}`, {
      boardIssue: directiveIssue || null,
    });
    const coordDaemon = (snap.daemons || []).find((d) => d?.name === 'coordinator');
    const nowIso = new Date(evalNowMs).toISOString();
    const entry = {
      question,
      requestedAt: nowIso,
      requestedAtMs: evalNowMs,
      baselinePlannerStepIdx:
        typeof coordDaemon?.plannerStepIdx === 'number' ? coordDaemon.plannerStepIdx : -1,
      baselineBoardSeq: Number(snap.swarm?.latestBoardSeq || 0),
    };
    if (escKey.includes(':planner:') && snap.escalation?.key === escKey) {
      entry.baseEscalation = {
        key: snap.escalation.key,
        kind: snap.escalation.kind,
        issue: snap.escalation.issue,
        headline: snap.escalation.headline || '',
        source: snap.escalation.source || 'Coordinator',
        summary: snap.escalation.summary || '',
        context: snap.escalation.context || '',
        remainingBlocker: snap.escalation.remainingBlocker || '',
        options: Array.isArray(snap.escalation.options) ? snap.escalation.options : [],
        recommendation: snap.escalation.recommendation || '',
        recommendedOptionId: snap.escalation.recommendedOptionId || '',
        fullText: snap.escalation.fullText || '',
        conversationId: snap.escalation.conversationId || '',
        text: snap.escalation.text || '',
      };
    }
    appendEscalationFollowupEntry(operatorState, escKey, entry, snap.escalation?.followups);
    saveOperatorState(repoRoot, operatorState);
    invalidateStateSnapshotCache();
    return {
      ok: true,
      followup: { ...entry, answer: '', answeredAt: '', source: 'Coordinator', pending: true },
      message: wokeConversation
        ? `Sent follow-up question to Coordinator${directiveIssue ? ` for #${directiveIssue}` : ''}.`
        : `Recorded follow-up question on local board${directiveIssue ? ` for #${directiveIssue}` : ''}.`,
    };
  }

  if (action === 'directive') {
    const escKey = String(body?.escalationKey || '').trim();
    const isActiveEscalationReply = Boolean(escKey && snap.escalation?.key === escKey);
    if (issue > 0 && !ticketCardSet.has(issue) && !isActiveEscalationReply) {
      return refuseMissingTicket(issue);
    }
    const text = String(body?.text || '').trim();
    if (!text) return { ok: false, error: 'Directive text cannot be empty' };
    const directiveIssue = issue > 0 && ticketCardSet.has(issue) ? issue : 0;
    const prefix = directiveIssue ? `[Operator UI · #${directiveIssue}]` : '[Operator UI]';
    const { wokeConversation } = await deliverCoordinatorMessage(`${prefix} ${text}`, {
      boardIssue: directiveIssue || null,
    });
    // The banner is dismissed only once the reply has left.
    if (escKey) {
      operatorState.dismissedEscalations[escKey] = true;
      clearEscalationFollowup(operatorState, escKey);
      saveOperatorState(repoRoot, operatorState);
    }
    return {
      ok: true,
      message: wokeConversation
        ? `Sent directive to Coordinator${directiveIssue ? ` for #${directiveIssue}` : ''}.`
        : `Recorded directive on local board${directiveIssue ? ` for #${directiveIssue}` : ''}.`,
    };
  }

  if (action === 'pause_ticket' && issue) {
    if (!ticketCardSet.has(issue)) return refuseMissingTicket(issue);
    operatorState.pausedIssues[String(issue)] = true;
    saveOperatorState(repoRoot, operatorState);
    await deliverCoordinatorMessage(
      `[Operator UI · #${issue}] Hold/pause any further gate dispatches or transitions on #${issue} until I resume it; keep all other tickets moving normally.`
    );
    return { ok: true, message: `Paused #${issue} and notified Coordinator.` };
  }

  if (action === 'resume_ticket') {
    if ((!issue || !ticketCardSet.has(issue)) && !matchedPauseKey) {
      return refuseMissingTicket(issue);
    }
    const keyToClear = matchedPauseKey || String(issue);
    delete operatorState.pausedIssues[keyToClear];
    saveOperatorState(repoRoot, operatorState);
    const label = issue ? `#${issue}` : keyToClear;
    await deliverCoordinatorMessage(
      `[Operator UI · ${label}] Resume normal gate progression on ${label}.`,
      { boardIssue: issue > 0 ? issue : null }
    );
    return { ok: true, message: `Resumed ${label} and notified Coordinator.` };
  }

  if (action === 'rerun_adversarial' && issue) {
    if (!ticketCardSet.has(issue)) return refuseMissingTicket(issue);
    const prNum = body?.prNumber ? ` (PR #${Number(body.prNumber)})` : '';
    const headInfo = body?.headOid ? ` on current head ${String(body.headOid)}` : '';
    await deliverCoordinatorMessage(
      `[Operator UI · #${issue}] Dispatch a fresh tier-safe cross-family adversarial review pass on #${issue}${prNum}${headInfo}, post the round verdict (` +
        '`### Adversarial Review — Round <K> (<sha>) — LGTM` or blocking issues with `ORIGIN: ...`) on the PR, and only hand back to @pr-mgr once LGTM is recorded on head.'
    );
    return { ok: true, message: `Requested fresh adversarial re-review on #${issue}${prNum}.` };
  }

  if (action === 'bounce_to_dev' && issue) {
    if (!ticketCardSet.has(issue)) return refuseMissingTicket(issue);
    const prNum = body?.prNumber ? `PR #${Number(body.prNumber)}` : `issue #${issue}`;
    const headInfo = body?.headOid ? ` (head ${String(body.headOid)})` : '';
    await deliverCoordinatorMessage(
      `[Operator UI · #${issue}] ${prNum}${headInfo} has requested changes / unresolved review findings. Bounce it back through the loop: wake @dev-${issue} to fix the findings and run verify-gate, then run a fresh cross-family adversarial re-review on the new SHA before returning ${prNum} to @pr-mgr.`
    );
    return { ok: true, message: `Bounced #${issue} (${prNum}) back to dev + re-review loop.` };
  }

  if (action === 'plan_of_3' && issue) {
    if (!ticketCardSet.has(issue)) return refuseMissingTicket(issue);
    await deliverCoordinatorMessage(
      `[Operator UI · #${issue} · Plan-of-3] Run Gate 1 read-only Best-of-3 architecture planning on #${issue}: if run_workflow is available, call run_workflow(ScriptPath="${BEST_OF_PLAN_WORKFLOW}", Args={"issue": ${issue}, "repo_dir": "${repoRoot}", "model": "pro"}, Description="Gate 1 Plan-of-3 for #${issue}"); otherwise dispatch 3 parallel read-only invoke_subagent planners (minimal-diff, concurrency/security, testability) and synthesize the winning AC1..ACk plan for dev-${issue}.`
    );
    return { ok: true, message: `Dispatched Gate 1 Plan-of-3 workflow for #${issue}.` };
  }

  if (action === 'ui_variants' && issue) {
    if (!ticketCardSet.has(issue)) return refuseMissingTicket(issue);
    await deliverCoordinatorMessage(
      `[Operator UI · #${issue} · UI Prototype-of-3] Run the 3-variant UI prototype flow on #${issue}: if run_workflow is available, call run_workflow(ScriptPath="${UI_VARIANTS_WORKFLOW}", Args={"issue": ${issue}, "repo_dir": "${repoRoot}", "model": "pro"}, Description="3-Variant UI Prototype for #${issue}"); otherwise use invoke_subagent in an isolated worktree to push ?variant=A|B|C onto throwaway branch prototype/${issue}-variants and show me the 3 options before full TDD.`
    );
    return { ok: true, message: `Dispatched 3-Variant UI Prototype workflow for #${issue}.` };
  }

  if (action === 'break_loop' && issue) {
    if (!ticketCardSet.has(issue)) return refuseMissingTicket(issue);
    const prNum = body?.prNumber ? ` (PR #${Number(body.prNumber)})` : '';
    await deliverCoordinatorMessage(
      `[Operator UI · #${issue} · Break Review Loop] Stop any further worker-to-worker review rounds on #${issue}${prNum}. Inspect the current diff once yourself: log any non-P0/stylistic residual items via coord_cli.py append-nits, post the loop ruling comment titled "${LOOP_RULING_TITLE}" as SKILL.md section 5 describes, and advance #${issue}${prNum} cleanly (or ask me in chat only if a true P0/spec blocker remains).`
    );
    return { ok: true, message: `Triggered loop circuit-breaker override on #${issue}${prNum}.` };
  }

  if (action === 'drain_ready_prs') {
    if (repoInfo.overlappingTickets === 'together') {
      return { ok: false, error: 'Together waves merge one at a time. Ask the coordinator to advance the next gated ticket.' };
    }
    const ready = (snap.tickets || []).filter((t) => t.pr?.nextAction === 'READY_TO_MERGE');
    const prMgrMember = snap.daemons?.find((d) => d.name.startsWith('pr-mgr'));
    const listTxt = ready.length
      ? ready.map((t) => `PR #${t.pr.number} (#${t.issue})`).join(', ')
      : 'all READY_TO_MERGE PRs';
    if (!isLocalBoard && prMgrMember?.conversationId && ID_RE.test(prMgrMember.conversationId)) {
      await deliverCoordinatorMessage(
        `[Operator UI · Fast-Drain Merge] Wake immediately and execute the READY_TO_MERGE Fast-Drain Batch Protocol across ${listTxt} in a single loop (merge disjoint non-shared-contract PRs first, shared-contract PRs last, skip scratch trial-merge gates whenever needs_trial_merge_gate == false, and immediately notify @coordinator if any sibling turns DIRTY).`,
        { directConvId: prMgrMember.conversationId }
      );
      return { ok: true, message: `Woke @pr-mgr to batch-drain ${listTxt} now.` };
    }
    await deliverCoordinatorMessage(
      `[Operator UI · Fast-Drain Merge] Batch-drain ${listTxt} in one turn (disjoint leaf PRs first, shared-contract PRs last, skipping scratch trial-merge gates where needs_trial_merge_gate == false).`
    );
    return { ok: true, message: `Requested Coordinator to batch-drain ${listTxt} now.` };
  }

  if (action === 'rereview_all_bounced') {
    const pending = (snap.tickets || []).filter((t) => t.reviewLoop?.kind === 'NEEDS_ADV_REREVIEW');
    if (pending.length === 0) {
      return { ok: true, message: 'No PRs currently awaiting post-bounce adversarial re-review.' };
    }
    const listTxt = pending
      .map(
        (t) =>
          `#${t.issue} (PR #${t.pr?.number}, head ${t.pr?.headOid}, last adv review ${t.pr?.lastAdvReviewOid || 'none'})`
      )
      .join('; ');
    await deliverCoordinatorMessage(
      `[Operator UI · Batch Re-Review] The following Ready PRs received post-bounce fix commits without a cross-family Adversarial Review LGTM on their current head SHA: ${listTxt}. Dispatch tier-safe cross-family adv-rev passes on each new head SHA and record LGTM comments on the PRs before @pr-mgr merges or resolves threads.`
    );
    return {
      ok: true,
      message: `Dispatched cross-family re-review request for ${pending.length} bounced PR(s).`,
    };
  }

  if (action === 'swap_model') {
    if (issue > 0 && !ticketCardSet.has(issue)) return refuseMissingTicket(issue);
    const worker = String(body?.worker || '').trim();
    const model = String(body?.model || '').trim();
    if (!worker || !model) return { ok: false, error: 'Select both worker and target model' };
    const scope = issue ? ` · #${issue}` : '';
    const swapMsg = isLocalBoard
      ? `[Operator UI${scope}] Route worker "${worker}" onto model "${model}" for its next invoke_subagent turn and record the model assignment on the local board.`
      : `[Operator UI${scope}] Switch worker "${worker}" to model "${model}" via swarm{action:"model", name:"${worker}", model:"${model}"} and have @${worker} resume its current task.`;
    await deliverCoordinatorMessage(swapMsg);
    return { ok: true, message: `Requested Coordinator to switch @${worker} → ${model}.` };
  }

  if (action === 'flip_ready' && issue) {
    if (!ticketCardSet.has(issue)) return refuseMissingTicket(issue);
    const prNumber = Number(body?.prNumber || 0);
    if (!prNumber) return { ok: false, error: 'No PR number linked yet' };
    // The board never asks for a direct flip. `promote-ready` re-reads live state, refuses
    // with named blockers when the PR is not ready, and records TAKEOVER when it is.
    await deliverCoordinatorMessage(
      `[Operator UI · #${issue}] Run the Ready check on PR #${prNumber}: \`python3 "${BUNDLED_COORD_CLI}" --repo-dir "${repoRoot}" promote-ready --pr ${prNumber} --issue ${issue} --json\`. If it exits non-zero, report each blocker it lists and fix or route them; do not mark PR #${prNumber} ready by any other means. If it succeeds it has marked the PR ready and recorded TAKEOVER, so then post TAKEOVER PR #${prNumber} to @pr-mgr.`
    );
    return {
      ok: true,
      message: `Requested Coordinator to run the Ready check (promote-ready) on PR #${prNumber}.`,
    };
  }

  const findBotCard = (issNum, prNum) => {
    const targetCard = issNum > 0 ? cardByIssue.get(issNum) : cardByPr.get(prNum);
    if (!targetCard) return null;
    const cardPr = Number(targetCard?.pr?.number || 0);
    const cardIssue = Number(targetCard?.issue || 0);
    const matches = cardPr > 0 ? cardPr === prNum : cardIssue === prNum;
    return matches ? targetCard : null;
  };

  const FULL_COMMIT_SHA_RE = /^[0-9a-f]{40}$/i;
  const SHORT_HEX_PREFIX_RE = /^[0-9a-f]{4,39}$/i;

  const resolveBotPrHeadOid = (prNum, targetCard) => {
    const bodyHead = String(body?.head_oid || body?.headOid || '').trim();
    const cardHeadFull = String(targetCard?.pr?.head_oid || '').trim();
    const cardHeadShort = String(targetCard?.pr?.headOid || '').trim();
    const cachedPrs = getRepoCache(repoRoot)?.prs;
    const prList = Array.isArray(cachedPrs?.list)
      ? cachedPrs.list
      : Array.isArray(cachedPrs?.data)
      ? cachedPrs.data
      : [];
    const cachedPr = prList.find((p) => Number(p?.number || 0) === prNum) || null;
    const cacheHead = String(cachedPr?.head_oid || cachedPr?.headOid || '').trim();
    const fullCandidates = [cardHeadFull, cacheHead, cardHeadShort].filter((cand) =>
      FULL_COMMIT_SHA_RE.test(cand)
    );
    if (bodyHead) {
      if (FULL_COMMIT_SHA_RE.test(bodyHead)) return bodyHead;
      if (SHORT_HEX_PREFIX_RE.test(bodyHead)) {
        const bodyLower = bodyHead.toLowerCase();
        const match = fullCandidates.find((cand) => cand.toLowerCase().startsWith(bodyLower));
        if (match) return match;
      }
      return '';
    }
    return fullCandidates[0] || '';
  };

  const inspectBotPrHold = (prNum, targetCard) => {
    const cachedPrs = getRepoCache(repoRoot)?.prs;
    const prList = Array.isArray(cachedPrs?.list)
      ? cachedPrs.list
      : Array.isArray(cachedPrs?.data)
      ? cachedPrs.data
      : [];
    const cachedPr = prList.find((p) => Number(p?.number || 0) === prNum) || null;
    const cardPr = targetCard?.pr || {};
    const actions = [String(cardPr.nextAction || '').trim(), String(cachedPr?.next_action || '').trim()];
    const humanHold =
      Boolean(cardPr.humanReviewHold || cachedPr?.human_review_hold) ||
      actions.some((a) => a === 'WAITING_HUMAN_REVIEW' || a === 'AWAITING_WAVE_REVIEW');
    const hasChangesRequested =
      Boolean((cardPr.changesRequestedBy?.length || 0) > 0 || (cachedPr?.changes_requested_by?.length || 0) > 0) ||
      String(cardPr.reviewDecision || cachedPr?.review_decision || '').toUpperCase() === 'CHANGES_REQUESTED' ||
      actions.some((a) => a.startsWith('CHANGES_REQUESTED') || a.startsWith('WAITING_REREVIEW'));
    const holdReason = String(
      cardPr.humanReviewHoldReason || cachedPr?.human_review_hold_reason || ''
    ).trim();
    return { humanHold, hasChangesRequested, holdReason };
  };

  if (action === 'assess_bot_pr') {
    const prNumber = Number(body?.prNumber || body?.pr || issue || 0);
    if (!prNumber) return { ok: false, error: 'Missing PR number for assess_bot_pr' };
    const targetCard = findBotCard(issue, prNumber);
    if (!targetCard) return refuseMissingTicket(issue || prNumber);
    const ghCli = repoInfo.ghCli || 'gh';
    const dryRun = Boolean(repoInfo.dryRun);
    const autoMerge = Boolean(repoInfo.autoMerge);
    const bodyHead = String(body?.head_oid || body?.headOid || '').trim();
    const headOid = resolveBotPrHeadOid(prNumber, targetCard);
    if (bodyHead && !headOid) {
      const msg = `Invalid or unresolved PR head commit SHA "${bodyHead}" for Bot PR #${prNumber}; a full 40-character hexadecimal SHA is required.`;
      return { ok: false, error: msg, message: msg };
    }
    const { humanHold, hasChangesRequested, holdReason: labelHoldReason } = inspectBotPrHold(
      prNumber,
      targetCard
    );
    if (dryRun || !autoMerge || humanHold || hasChangesRequested) {
      const holdReason = dryRun
        ? 'dry_run is true (no approval or merge permitted)'
        : hasChangesRequested
        ? 'a trusted reviewer requested changes (CHANGES_REQUESTED holds merge)'
        : humanHold
        ? `human review hold is active (${labelHoldReason || 'WAITING_HUMAN_REVIEW'})`
        : 'auto_merge is false (default; manual approval/merge required)';
      const headHint = headOid ? ` (head ${headOid})` : '';
      await deliverCoordinatorMessage(
        `[Operator UI · PR #${prNumber} · Bot PR Assessment] Record BOT_PR_ASSESSING via \`python3 "${BUNDLED_COORD_CLI}" --repo-dir "${repoRoot}" transition --issue ${prNumber} --event BOT_PR_ASSESSING --pr ${prNumber} --agent coordinator\` and run a full bot-PR assessment via \`python3 "${BUNDLED_COORD_CLI}" --repo-dir "${repoRoot}" assess-bot-pr --pr ${prNumber} --run-gate --record --post --json\`. If it answers ASSESS_AGAIN_LATER (exit code 3), part of the PR could not be read and nothing was recorded: run the same command again in a few minutes. If concerns are found, escalate to the operator with [NEEDS_DECISION]. This is an assess-only request because ${holdReason}: report the findings and readiness${headHint} to the operator without approving or merging the PR.`
      );
      return {
        ok: true,
        message: dryRun
          ? `Requested Coordinator to assess Bot PR #${prNumber} (assess-only; dry_run enabled).`
          : hasChangesRequested
          ? `Requested Coordinator to assess Bot PR #${prNumber} (assess-only; CHANGES_REQUESTED hold active).`
          : humanHold
          ? `Requested Coordinator to assess Bot PR #${prNumber} (assess-only; human review hold active).`
          : `Requested Coordinator to assess Bot PR #${prNumber} (assess-only; auto_merge disabled).`,
      };
    }
    if (!headOid) {
      const msg = `Missing or short PR head commit SHA (head_oid) for Bot PR #${prNumber}; a full 40-character hexadecimal SHA is required before emitting an unpinned merge command.`;
      return { ok: false, error: msg, message: msg };
    }
    await deliverCoordinatorMessage(
      `[Operator UI · PR #${prNumber} · Bot PR Assessment & Merge] Guardrails: auto_merge is true and dry_run is false (pinned head ${headOid}). Record BOT_PR_ASSESSING via \`python3 "${BUNDLED_COORD_CLI}" --repo-dir "${repoRoot}" transition --issue ${prNumber} --event BOT_PR_ASSESSING --pr ${prNumber} --agent coordinator\` and run a full bot-PR assessment via \`python3 "${BUNDLED_COORD_CLI}" --repo-dir "${repoRoot}" assess-bot-pr --pr ${prNumber} --run-gate --record --post --json\`. If it answers ASSESS_AGAIN_LATER (exit code 3), part of the PR could not be read and nothing was recorded: run the same command again in a few minutes. If concerns are found, escalate to the operator with [NEEDS_DECISION]. If clean (verdict LGTM and recommended_action == APPROVE_AND_MERGE), re-check live state with \`python3 "${BUNDLED_COORD_CLI}" --repo-dir "${repoRoot}" prs --no-cache --json\` immediately before merging and only when \`next_action == "BOT_PR_READY_FOR_SELF_APPROVE_AND_MERGE"\` at head ${headOid} approve (\`${ghCli} pr review ${prNumber} --approve\`) and squash-merge (\`${ghCli} pr merge ${prNumber} --squash --delete-branch --match-head-commit ${headOid}\`), then record MERGED.`
    );
    return {
      ok: true,
      message: `Requested Coordinator to assess & merge Bot PR #${prNumber}.`,
    };
  }

  if (action === 'approve_merge_bot_pr') {
    const prNumber = Number(body?.prNumber || body?.pr || issue || 0);
    if (!prNumber) return { ok: false, error: 'Missing PR number for approve_merge_bot_pr' };
    const targetCard = findBotCard(issue, prNumber);
    if (!targetCard) return refuseMissingTicket(issue || prNumber);
    if (Boolean(repoInfo.dryRun)) {
      const msg = `Dry-run mode active (dry_run: true): holding Bot PR #${prNumber} without approving or merging.`;
      return { ok: false, dryRun: true, error: msg, message: msg };
    }
    const { humanHold, hasChangesRequested, holdReason: labelHoldReason } = inspectBotPrHold(
      prNumber,
      targetCard
    );
    if (hasChangesRequested || humanHold) {
      const why = hasChangesRequested
        ? 'a trusted reviewer requested changes (CHANGES_REQUESTED)'
        : `human review hold is active (${labelHoldReason || 'WAITING_HUMAN_REVIEW'})`;
      const msg = `Holding Bot PR #${prNumber} without approving or merging because ${why}.`;
      return { ok: false, error: msg, message: msg };
    }
    const bodyHead = String(body?.head_oid || body?.headOid || '').trim();
    const headOid = resolveBotPrHeadOid(prNumber, targetCard);
    if (!headOid) {
      const msg = bodyHead
        ? `Invalid or unresolved reviewed head commit SHA "${bodyHead}" for Bot PR #${prNumber}; a full 40-character hexadecimal SHA is required.`
        : `Missing or short reviewed head commit SHA (head_oid) for Bot PR #${prNumber}; a full 40-character hexadecimal SHA is required before emitting an unpinned merge command.`;
      return { ok: false, error: msg, message: msg };
    }
    const ghCli = repoInfo.ghCli || 'gh';
    await deliverCoordinatorMessage(
      `[Operator UI · PR #${prNumber} · Operator Approved Bot PR] Operator reviewed and approved Bot PR #${prNumber} at head ${headOid}. Record \`python3 "${BUNDLED_COORD_CLI}" --repo-dir "${repoRoot}" transition --issue ${prNumber} --event BOT_PR_APPROVED --pr ${prNumber} --head ${headOid} --agent operator --reason "Operator approved bot PR for merge"\`, verify live state with \`python3 "${BUNDLED_COORD_CLI}" --repo-dir "${repoRoot}" prs --no-cache --json\` confirming \`next_action == "BOT_PR_READY_FOR_SELF_APPROVE_AND_MERGE"\` at head ${headOid} (aborting if held or if CHANGES_REQUESTED is active), then approve (\`${ghCli} pr review ${prNumber} --approve\`), squash-merge (\`${ghCli} pr merge ${prNumber} --squash --delete-branch --match-head-commit ${headOid}\`), and record \`MERGED\`.`
    );
    return {
      ok: true,
      message: `Requested Coordinator to approve & squash-merge Bot PR #${prNumber}.`,
    };
  }

  if (action === 'graduate_pitfall') {
    const area = String(body?.area || 'repo-wide');
    const origin = String(body?.origin || 'CODE_BUG');
    const effKey = String(body?.key || `${area}::${origin}`).trim();
    const issues = Array.isArray(body?.issues) ? body.issues.map((n) => Number(n)).filter(Boolean) : [];
    const issueTxt = issues.length ? ` (seen on ${issues.map((n) => `#${n}`).join(', ')})` : '';
    const req = recordScorecardActionRequest(operatorState, {
      repoRoot,
      action,
      itemKey: effKey,
      area,
      baseline: buildInitialActionBaseline(action, body),
      nowMs: evalNowMs,
      dedupWindowMs,
    });
    if (!req.ok) return req;
    lastRequest = req;
    await deliverCoordinatorMessage(
      `[Operator UI · Graduate Pitfall] Area "${area}" has recurring ${origin} catches${issueTxt}. Graduate this pattern into a deterministic automated check (repository hygiene test, linter rule, or verify-gate check) so CI catches it mechanically rather than relying on prose review checklists. ${reportOutcomeHint(
        req.id
      )}`
    );
    return {
      ok: true,
      id: req.id,
      state: 'requested',
      message: `Requested Coordinator to graduate ${area} [${origin}] into a deterministic check.`,
    };
  }

  if (action === 'distill_escape') {
    const prNumber = Number(body?.pr || body?.prNumber || 0);
    if (!prNumber) return { ok: false, error: 'Missing PR number for distill_escape' };
    const area = String(body?.area || 'unscoped');
    const summary = String(body?.summary || '').trim();
    const req = recordScorecardActionRequest(operatorState, {
      repoRoot,
      action,
      itemKey: `escape:${prNumber}`,
      area,
      baseline: buildInitialActionBaseline(action, body),
      nowMs: evalNowMs,
      dedupWindowMs,
    });
    if (!req.ok) return req;
    lastRequest = req;
    const issueTxt = issue ? ` (#${issue}, ${area})` : ` (${area})`;
    const summaryTxt = summary ? ` Reviewer finding: "${oneLine(summary, 220)}".` : '';
    await deliverCoordinatorMessage(
      `[Operator UI · Distill Human Escape · PR #${prNumber}] Inspect captured escape on PR #${prNumber}${issueTxt} via \`python3 "${BUNDLED_COORD_CLI}" --repo-dir "${repoRoot}" escapes --undistilled --json\`.${summaryTxt} Automate a deterministic hygiene/lint check where feasible or add a concise [${area}] bullet via \`coord_cli.py pitfalls --add\`, then run \`python3 "${BUNDLED_COORD_CLI}" --repo-dir "${repoRoot}" escapes --mark-distilled ${prNumber} --cause code\` (or \`--cause process\` when the escape was about the process rather than the code). ${reportOutcomeHint(
        req.id
      )}`
    );
    return {
      ok: true,
      id: req.id,
      state: 'requested',
      message: `Requested Coordinator to distill human escape from PR #${prNumber}.`,
    };
  }

  if (action === 'distill_ci_failure') {
    const recId = String(body?.id || body?.pr || '').trim();
    const prNumber = Number(body?.pr || body?.prNumber || 0);
    if (!recId) return { ok: false, error: 'Missing CI failure id or PR number' };
    const area = String(body?.area || 'area:global');
    const category = String(body?.category || 'LOCAL_CI_GAP');
    const sig = String(body?.signature || '').trim();
    const resKind = category === 'LOCAL_CI_GAP' ? 'gate_check' : 'pitfall';
    const req = recordScorecardActionRequest(operatorState, {
      repoRoot,
      action,
      itemKey: recId,
      area,
      baseline: buildInitialActionBaseline(action, body),
      nowMs: evalNowMs,
      dedupWindowMs,
    });
    if (!req.ok) return req;
    lastRequest = req;
    await deliverCoordinatorMessage(
      `[Operator UI · Distill CI Failure · PR #${prNumber || recId}] Inspect captured CI failure "${recId}" (${category}${sig ? `, sig=${sig}` : ''}) via \`python3 "${BUNDLED_COORD_CLI}" --repo-dir "${repoRoot}" ci-failures --undistilled --json\`. Add a deterministic pre-push check (in .agents/coordinator/coordinator.json path_gates / gate_command or repo hygiene) or a concise [${area}] rule via \`coord_cli.py pitfalls --add\` so workers stop repeating it, then run \`python3 "${BUNDLED_COORD_CLI}" --repo-dir "${repoRoot}" ci-failures --mark-resolved "${recId}" --resolution-kind ${resKind} --resolution-ref "${area}"\`. ${reportOutcomeHint(
        req.id
      )}`
    );
    return {
      ok: true,
      id: req.id,
      state: 'requested',
      message: `Requested Coordinator to distill CI failure (${sig || recId}) into a gate check / pitfall.`,
    };
  }

  if (action === 'file_ci_issue') {
    const recId = String(body?.id || body?.pr || '').trim();
    const prNumber = Number(body?.pr || body?.prNumber || 0);
    if (!recId) return { ok: false, error: 'Missing CI failure id or PR number' };
    const ghCli = snap?.repo?.ghCli || 'gh';
    const checkName = String(body?.checkName || 'CI check');
    const sig = String(body?.signature || '').trim();
    const occ = Number(body?.occurrences || 1);
    const summary = oneLine(String(body?.summary || ''), 200);
    const req = recordScorecardActionRequest(operatorState, {
      repoRoot,
      action,
      itemKey: recId,
      area: String(body?.area || ''),
      baseline: buildInitialActionBaseline(action, body),
      nowMs: evalNowMs,
      dedupWindowMs,
    });
    if (!req.ok) return req;
    lastRequest = req;
    await deliverCoordinatorMessage(
      `[Operator UI · File CI Flake / Bug Issue · PR #${prNumber || recId}] Captured CI failure "${recId}" on check "${checkName}"${sig ? ` (sig=${sig}, ${occ}x)` : ''}${summary ? `: "${summary}"` : ''}. File a concise tracking issue via \`${ghCli} issue create\` with the failing job, signature, and repro snippet so workers stop burning turns on an unrelated/flaky CI failure, then mark it resolved via \`python3 "${BUNDLED_COORD_CLI}" --repo-dir "${repoRoot}" ci-failures --mark-resolved "${recId}" --resolution-kind issue --resolution-ref "#<NEW_ISSUE>"\`. ${reportOutcomeHint(
        req.id
      )}`
    );
    return {
      ok: true,
      id: req.id,
      state: 'requested',
      message: `Requested Coordinator to file a tracking issue for CI failure (${sig || checkName}).`,
    };
  }

  if (action === 'dispatch_issue' && issue) {
    if (!backlogSet.has(issue) && !ticketCardSet.has(issue)) {
      const msg = `Ticket #${issue} is not in this project's backlog or board. Nothing was sent.`;
      return { ok: false, missingTicket: true, error: msg, message: msg };
    }
    await deliverCoordinatorMessage(
      `[Operator UI · #${issue} · Gate 0 Dispatch] Dispatch issue #${issue} into Gate 1 now: verify zero file-lock overlap against open PRs via coord_cli.py backlog --json, route onto a healthy model pool, and spawn dev-${issue}.`
    );
    return { ok: true, message: `Requested Coordinator to dispatch #${issue} into Gate 1.` };
  }

  if (action === 'dispatch_bundle') {
    const ids = [
      ...new Set(
        (Array.isArray(body?.issues) ? body.issues : [])
          .map((n) => Number(n))
          .filter((n) => Number.isInteger(n) && n > 0)
      ),
    ].sort((a, b) => a - b);
    if (ids.length < 2 || ids.length > 3) {
      return { ok: false, error: 'A bundle dispatch needs 2 or 3 issue numbers.' };
    }
    const missingIds = ids.filter((id) => !backlogSet.has(id) && !ticketCardSet.has(id));
    if (missingIds.length > 0) {
      const msg = `Ticket(s) ${missingIds.map((n) => `#${n}`).join(', ')} are not in this project's backlog or board. Nothing was sent.`;
      return { ok: false, missingTicket: true, error: msg, message: msg };
    }
    // The worker handle is always rebuilt from the issue numbers.
    const branchSlug = `dev-${ids.join('-')}`;
    const closesClause = ids.map((n) => `Closes #${n}`).join(', ');
    const listTxt = ids.map((n) => `#${n}`).join(', ');
    const candidate = (snap.upNext?.bundleCandidates || []).find(
      (bc) => bc.issues.length === ids.length && bc.issues.every((n) => ids.includes(n))
    );
    const filesTxt = candidate?.sharedFiles?.length
      ? ` They all edit ${candidate.sharedFiles.slice(0, 6).join(', ')}${
          candidate.overlapSource === 'shared_contract'
            ? " (the repo's shared core files, inferred for tickets that name no file)"
            : ''
        }.`
      : '';
    await deliverCoordinatorMessage(
      `[Operator UI · Gate 0 Bundle · ${branchSlug}] Dispatch ${listTxt} into Gate 1 now as ONE compound worker \`${branchSlug}\` on a single branch and a single PR (${closesClause}).${filesTxt} Re-check file locks against open PRs via coord_cli.py backlog --json, route the worker onto a healthy model pool, and do not start another bundle that edits the same files until this one merges.`
    );
    return {
      ok: true,
      message: `Requested Coordinator to dispatch bundle ${branchSlug} (${closesClause}).`,
    };
  }

  if (action === 'dispatch_wave') {
    const rawIds = Array.isArray(body?.issues)
      ? body.issues.map((n) => Number(n)).filter(Boolean)
      : snap.upNext?.waveDispatchIds || snap.upNext?.disjointReadyIds || [];
    if (Array.isArray(body?.issues)) {
      const missingIds = rawIds.filter((id) => !backlogSet.has(id) && !ticketCardSet.has(id));
      if (missingIds.length > 0) {
        const msg = `Ticket(s) ${missingIds.map((n) => `#${n}`).join(', ')} are not in this project's backlog or board. Nothing was sent.`;
        return { ok: false, missingTicket: true, error: msg, message: msg };
      }
    }
    if (!rawIds.length) {
      return { ok: true, message: 'No disjoint ready issues currently queued in Gate 0.' };
    }
    const listTxt = rawIds.map((n) => `#${n}`).join(', ');
    await deliverCoordinatorMessage(
      `[Operator UI · Gate 0 Disjoint Wave] Dispatch the next disjoint ready wave into Gate 1 now (${listTxt}): confirm non-overlapping ASSIGNED_FILES against in_flight_files and active sibling plans, apply the 15% cross-family quota reserve rule, and launch dev workers.`
    );
    return {
      ok: true,
      message: `Requested Coordinator to dispatch disjoint wave (${listTxt}).`,
    };
  }

  if (action === 'propose_scoped_gate') {
    const prefix = String(body?.prefix || 'subsystem').trim();
    const effKey = String(body?.key || `latency:scoped_gate:${prefix}`).trim();
    const timeTxt = describeMedianMinutes(body, 'several minutes');
    const rawIds = Array.isArray(body?.issues)
      ? body.issues.map((n) => Number(n)).filter(Boolean)
      : [];
    const issueTxt = rawIds.length ? ` (measured across ${rawIds.map((n) => `#${n}`).join(', ')})` : '';
    const req = recordScorecardActionRequest(operatorState, {
      repoRoot,
      action,
      itemKey: effKey,
      area: String(body?.area || ''),
      baseline: buildInitialActionBaseline(action, body),
      nowMs: evalNowMs,
      dedupWindowMs,
    });
    if (!req.ok) return req;
    lastRequest = req;
    await deliverCoordinatorMessage(
      `[Operator UI · Stage Latency Flywheel · Scoped Gate Proposal] Narrow PRs touching only "${prefix}/**"${issueTxt} are taking a median of ${timeTxt.figure} per local verify-gate run${timeTxt.spread}. Inspect .github/workflows and .agents/coordinator/coordinator.json (gate_command + path_gates) via \`python3 "${BUNDLED_COORD_CLI}" --repo-dir "${repoRoot}" audit-ci-parity --json\`, and post a structured [NEEDS_DECISION] proposal showing how to scope local verify-gate for pure "${prefix}/**" diffs without reducing CI parity or test coverage on shared/backend paths. Do not weaken coordinator.json until I approve the proposal. ${reportOutcomeHint(
        req.id,
        '.agents/coordinator/coordinator.json'
      )}`
    );
    return {
      ok: true,
      id: req.id,
      state: 'requested',
      message: `Requested Coordinator to draft a zero-regression scoped gate proposal for "${prefix}/**".`,
    };
  }

  if (action === 'distill_latency_churn') {
    const area = String(body?.area || 'repo-wide').trim();
    const effKey = String(body?.key || `latency:gate4_churn:${area}`).trim();
    const topOrigin = String(body?.topOrigin || 'CODE_BUG').trim();
    const rounds = body?.advRounds && typeof body.advRounds === 'object' ? body.advRounds : {};
    const roundsTxt =
      Number(rounds.median) > 0
        ? `a median of ${Number(rounds.median)} Gate 4 adversarial rounds${
            Number(rounds.n) > 0 ? ` (p90 ${Number(rounds.p90)}, n=${Number(rounds.n)})` : ''
          }`
        : 'several Gate 4 adversarial rounds';
    const rawIds = Array.isArray(body?.issues)
      ? body.issues.map((n) => Number(n)).filter(Boolean)
      : [];
    const issueTxt = rawIds.length ? ` (${rawIds.map((n) => `#${n}`).join(', ')})` : '';
    const req = recordScorecardActionRequest(operatorState, {
      repoRoot,
      action,
      itemKey: effKey,
      area,
      baseline: buildInitialActionBaseline(action, body),
      nowMs: evalNowMs,
      dedupWindowMs,
    });
    if (!req.ok) return req;
    lastRequest = req;
    await deliverCoordinatorMessage(
      `[Operator UI · Stage Latency Flywheel · Gate 4 Churn] Area "${area}"${issueTxt} takes ${roundsTxt} (top origin: ${topOrigin}). Inspect the Round-1 blocking review comments on those PRs and add either a deterministic pre-push hygiene check or a concise [${area}] bullet via \`coord_cli.py pitfalls --add\` so future tickets pass Gate 4 on Round 1. ${reportOutcomeHint(
        req.id
      )}`
    );
    return {
      ok: true,
      id: req.id,
      state: 'requested',
      message: `Requested Coordinator to distill Round-1 Gate 4 blockers for ${area}.`,
    };
  }

  return { ok: false, error: `Unknown action: ${action}` };
  });
}
