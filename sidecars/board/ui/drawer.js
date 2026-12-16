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

// Board UI slide-over ticket inspector drawer and version footer.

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

// "Why it's here": the card's activity with its full reason and the thing it waits on.
function renderActivityProvenance(t) {
  const a = t?.activity;
  if (!a || !a.state) return '';
  const ref = a.blockerRef && typeof a.blockerRef === 'object' ? a.blockerRef : null;
  const href = ref?.url ? safeHref(ref.url) : '#';
  const link = (text) =>
    href !== '#'
      ? `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer" class="mono">${esc(text)} ↗</a>`
      : `<span class="mono">${esc(text)}</span>`;
  const rows = [];
  if (ref) {
    if (ref.kind === 'file_lock') {
      rows.push(['Locked file', `<span class="mono">${esc(ref.path || '')}</span>`]);
      rows.push(['Held by', link(ref.ref || `#${ref.owner}`)]);
    } else if (ref.kind === 'gate_slot') {
      rows.push(['Gate slot', `Slot ${esc(ref.slot)} of ${esc(ref.maxSlots)}`]);
    } else if (ref.kind === 'gate_queue') {
      rows.push(['Gate queue', `Position ${esc(ref.position)} in the gate FIFO`]);
    } else if (ref.kind === 'checks') {
      const checks = Array.isArray(ref.checks) ? ref.checks : [];
      rows.push(['Pending checks', checks.map((c) => `<span class="pill mono">${esc(c)}</span>`).join(' ') || 'Not named']);
      if (ref.ref) rows.push(['Pull request', link(ref.ref)]);
    } else if (ref.kind === 'issue') {
      rows.push(['Depends on', link(ref.ref || `#${ref.number}`)]);
      if (Array.isArray(ref.all) && ref.all.length > 1) {
        rows.push(['All open blockers', esc(ref.all.map((n) => `#${n}`).join(', '))]);
      }
    } else if (ref.kind === 'pr') {
      rows.push(['Pull request', link(ref.ref || `PR #${ref.number}`)]);
    } else if (ref.kind === 'label') {
      rows.push(['Ready labels', esc((ref.labels || []).join(', '))]);
      if (href !== '#') rows.push(['Issue', link('Open issue')]);
    } else if (ref.kind === 'worker' || ref.kind === 'quota') {
      rows.push(['Worker', `<span class="mono">@${esc(ref.worker || '')}</span>${ref.model ? ` · ${esc(ref.model)}` : ''}`]);
    } else if (ref.kind === 'settle') {
      rows.push(['Settle time left', esc(formatStageDuration(ref.remainingSec))]);
    } else if (ref.kind === 'wave_lanes') {
      rows.push(['Wave lanes', esc(ref.lanes)]);
    } else if (ref.ref) {
      rows.push(['Source', esc(ref.ref)]);
    }
  }
  const tone = a.stalled ? 'stalled' : a.state;
  return `
    <div class="section-heading">Why it's here</div>
    <div class="list-box activity-provenance" data-activity-provenance="${esc(a.state)}">
      <div class="list-item activity-strip activity-tone-${esc(tone)}">
        <span class="activity-pill">${esc(a.label || a.state)}</span>
        <strong class="activity-reason">${esc(a.reason || '')}</strong>
        ${Number(a.elapsedSec) > 0 ? `<span class="activity-elapsed mono">${esc(formatStageDuration(a.elapsedSec))}</span>` : ''}
      </div>
      <div class="list-item">${esc(a.detail || a.reason || '')}</div>
      ${rows
        .map(
          ([k, v]) =>
            `<div class="list-item"><span style="color:var(--muted-foreground,#94a3b8)">${esc(k)}:</span> ${v}</div>`
        )
        .join('')}
      ${a.since ? `<div class="list-item mono" style="color:var(--muted-foreground,#94a3b8)">Since ${esc(a.since)}</div>` : ''}
    </div>
  `;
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
  const botDryRun = Boolean(ui.lastData?.repo?.dryRun);
  const botAutoMerge = Boolean(ui.lastData?.repo?.autoMerge) && !botDryRun;
  const controlsSig = `${ui.demoMode}|${t.issue}|${t.paused}|${t.gate}|${t.isBotPr ? 1 : 0}|${t.botAssessmentStatus || ''}|${t.pr?.number || 0}|${t.pr?.isDraft}|${t.pr?.headOid || ''}|${t.pr?.head_oid || ''}|${botAutoMerge ? 1 : 0}|${botDryRun ? 1 : 0}|${t.reviewLoop?.kind || ''}|${t.loopGuard?.tripped ? 1 : 0}|${liveWorkers.map((w) => w.name).join(',')}|${models.length}`;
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
                  botAutoMerge ? 'Assess & Merge Bot PR' : 'Run Full Bot PR Assessment',
                  botAutoMerge
                    ? `Run coord_cli.py assess-bot-pr --pr ${t.pr?.number || t.issue} --run-gate --record --post --json and approve & squash-merge (--match-head-commit) if clean.`
                    : botDryRun
                    ? `Run coord_cli.py assess-bot-pr --pr ${t.pr?.number || t.issue} --run-gate --record --post --json to audit dependency changes and gates (assess-only; dry_run: true holds approve/merge).`
                    : `Run coord_cli.py assess-bot-pr --pr ${t.pr?.number || t.issue} --run-gate --record --post --json to audit dependency changes and gates (assess-only; auto_merge: false holds approve/merge).`
                )}
              >${botAutoMerge ? '🔍 Assess &amp; Merge Bot PR' : '🔍 Assess Bot PR'}</button>
              <button
                type="button"
                id="ctl-approve-bot-pr"
                class="btn btn-success btn-xs"
                ${tipAttr(
                  'Approve & Squash-Merge Bot PR',
                  botDryRun
                    ? `Dry-run mode active (dry_run: true): approval and squash-merge for Bot PR #${t.pr?.number || t.issue} are held.`
                    : `Instruct Coordinator / @pr-mgr to approve and squash-merge Bot PR #${t.pr?.number || t.issue} (--match-head-commit ${t.pr?.head_oid || t.pr?.headOid || 'HEAD'}) once CI checks pass.`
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
          headOid: t.pr?.head_oid || t.pr?.headOid || undefined,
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
          headOid: t.pr?.head_oid || t.pr?.headOid || undefined,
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
          'Hard caps prevent endless review loops: max 3 Gate-2 red-test rounds, max 3 consecutive Draft adversarial rounds, and max 2 post-Ready bounce cycles.'
        )}>
          ${t.loopGuard.tripped ? esc(t.loopGuard.badge || 'TRIPPED') : 'Within Cap'}
        </span>
        <span class="mono" style="margin-left:6px; color:var(--muted-foreground,#94a3b8)">
          Tests ${t.loopGuard.testChangesRounds}/${t.loopGuard.testChangesCap || 3} · Adv streak ${t.loopGuard.advFailureStreak}/${t.loopGuard.advStreakCap} (${t.loopGuard.advTotalRounds} total) · Bounces ${t.loopGuard.bounceCycles}/2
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
      ${
        t.riskBand
          ? `<div class="list-item">
              <strong>Risk Band:</strong>
              <span class="pill ${
                t.riskBand.band === 'High'
                  ? 'pill-red'
                  : t.riskBand.band === 'Medium'
                  ? 'pill-amber'
                  : t.riskBand.band === 'Low'
                  ? 'pill-green'
                  : ''
              }" style="margin-left:6px;">Risk: ${esc(t.riskBand.band)}</span>
              ${
                t.riskBand.headOid
                  ? `<span class="mono" style="margin-left:6px; color:var(--muted-foreground,#94a3b8)">@ ${esc(String(t.riskBand.headOid).slice(0, 7))}</span>`
                  : ''
              }
              ${
                t.riskBand.reasons?.length
                  ? `<ul style="margin:6px 0 0 18px; padding:0;">${t.riskBand.reasons
                      .map((r) => `<li>${esc(r)}</li>`)
                      .join('')}</ul>`
                  : ''
              }
              ${
                t.riskBand.missingInputs?.length
                  ? `<div class="mono" style="margin-top:4px; font-size:11.5px; color:var(--tone-amber);">Missing inputs: ${esc(
                      t.riskBand.missingInputs.join(', ')
                    )}</div>`
                  : ''
              }
            </div>`
          : ''
      }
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

  const formatTokens = (n) => Math.round(Number(n || 0)).toLocaleString('en-US');
  const formatTokenRole = (role) =>
    role === 'developer'
      ? 'Developer'
      : role === 'test_reviewer'
      ? 'Test Reviewer'
      : role === 'code_reviewer'
      ? 'Adversarial Reviewer'
      : String(role || 'Worker');
  const tu = t.tokenUsage;
  const tokenWorkers = Array.isArray(tu?.workers) ? tu.workers : [];
  const tokenUseSectionHtml = `
    <div class="section-heading">Token Use</div>
    <div class="list-box">
      ${
        !tu || !tu.known
          ? `<div class="list-item" style="color:var(--muted-foreground,#94a3b8)">No token use recorded.</div>`
          : `
      <div class="list-item">
        <strong>Totals:</strong>
        <span class="mono" style="margin-left:6px;">${formatTokens(tu.uncached_tokens)} uncached (${formatTokens(tu.input_tokens)} in · ${formatTokens(tu.output_tokens)} out) · ${formatTokens(tu.cache_read_tokens)} cache read</span>
      </div>
      ${
        tu.bundled
          ? `<div class="list-item" style="color:var(--muted-foreground,#94a3b8)">Shared worker counts apply to the whole bundle run${
              Array.isArray(tu.bundleIssues) && tu.bundleIssues.length > 1
                ? ` (${tu.bundleIssues.map((n) => `#${esc(n)}`).join(', ')})`
                : ''
            }.</div>`
          : ''
      }
      ${tokenWorkers
        .map(
          (w) => `
        <div class="list-item" style="display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap;">
          <div class="worker-line">
            <strong class="mono">${esc(w.name)}</strong>
            <span style="color:var(--muted-foreground,#94a3b8)">${esc(formatTokenRole(w.role))}</span>
            ${w.model ? `<span class="pill">${esc(w.model)}</span>` : ''}
          </div>
          <div class="mono" style="color:var(--muted-foreground,#94a3b8); font-size:12px;">
            ${formatTokens(w.uncached_tokens)} uncached (${formatTokens(w.input_tokens)} in · ${formatTokens(w.output_tokens)} out) · ${formatTokens(w.cache_read_tokens)} cache read
          </div>
        </div>`
        )
        .join('')}
      `
      }
    </div>
  `;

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

    ${typeof renderActivityProvenance === 'function' ? renderActivityProvenance(t) : ''}

    ${renderStageWaterfall(t)}

    ${prReviewSectionHtml}

    ${tokenUseSectionHtml}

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
