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

// Board UI Gate 0 Up Next, Gate 5 Review Queue, ticket cards, and Kanban rendering.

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
    const isDryRun = Boolean(ui.lastData?.repo?.dryRun);
    const canAutoMerge = Boolean(ui.lastData?.repo?.autoMerge) && !isDryRun;
    const assessLabel = canAutoMerge ? '🔍 Assess &amp; Merge Bot PR' : '🔍 Assess Bot PR';
    const assessTip = canAutoMerge
      ? `Instruct Coordinator to run coord_cli.py assess-bot-pr on PR #${pr?.number || t.issue}, post findings, and approve & squash-merge (--match-head-commit) if clean.`
      : isDryRun
      ? `Instruct Coordinator to run coord_cli.py assess-bot-pr on PR #${pr?.number || t.issue} and post findings (assess-only; dry_run: true holds approve/merge).`
      : `Instruct Coordinator to run coord_cli.py assess-bot-pr on PR #${pr?.number || t.issue} and post findings (assess-only; auto_merge: false holds approve/merge).`;
    ctaHtml = `<button type="button" class="btn btn-warn btn-xs" data-assess-bot-pr="${t.issue}" data-pr-num="${pr?.number || t.issue}" data-head-oid="${esc(pr?.head_oid || pr?.headOid || '')}" ${tipAttr(
      canAutoMerge ? 'Assess & Merge Bot PR' : 'Run Full Bot PR Assessment',
      assessTip
    )}>${assessLabel}</button>`;
  } else if (includeActions && rl.cta === 'approve_merge_bot_pr') {
    const isDryRun = Boolean(ui.lastData?.repo?.dryRun);
    const approveTip = isDryRun
      ? `Dry-run mode active (dry_run: true): approval and squash-merge for Bot PR #${pr?.number || t.issue} are held.`
      : `Override concerns and instruct Coordinator / @pr-mgr to approve and squash-merge Bot PR #${pr?.number || t.issue} (--match-head-commit ${pr?.head_oid || pr?.headOid || 'HEAD'}).`;
    ctaHtml = `<button type="button" class="btn btn-success btn-xs" data-approve-bot-pr="${t.issue}" data-pr-num="${pr?.number || t.issue}" data-head-oid="${esc(pr?.head_oid || pr?.headOid || '')}" ${tipAttr(
      'Approve & Merge Bot PR',
      approveTip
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

// One line under the card title: status pill, reason chip and time in this state.
function renderCardActivityStrip(t) {
  const a = t?.activity;
  const states = ['needs_you', 'active', 'running_checks', 'queued', 'blocked', 'parked'];
  if (!a || !states.includes(a.state)) return '';
  const tone = a.stalled ? 'stalled' : a.state;
  const elapsed = Number(a.elapsedSec) > 0 ? formatStageDuration(a.elapsedSec) : '';
  return `<div class="activity-strip activity-tone-${tone}" data-activity-state="${a.state}" ${tipAttr(
    `${a.label || a.state}${a.reason ? `: ${a.reason}` : ''}`,
    a.detail || a.reason || ''
  )}>
      <span class="activity-pill">${esc(a.label || a.state)}</span>
      ${a.reason ? `<span class="activity-reason">${esc(a.reason)}</span>` : ''}
      ${elapsed ? `<span class="activity-elapsed mono">${esc(elapsed)}</span>` : ''}
    </div>`;
}

// Board filter: Active = working or running checks; Waiting = queued, blocked or parked
// (merged cards excluded); Needs You = needs_you. Cards without activity show under All.
function cardMatchesActivityFilter(t, filter) {
  const f = filter || 'all';
  if (f === 'all') return true;
  const a = t?.activity;
  if (!a || !a.state) return false;
  if (f === 'active') return a.state === 'active' || a.state === 'running_checks';
  if (f === 'waiting') {
    return !a.terminal && (a.state === 'queued' || a.state === 'blocked' || a.state === 'parked');
  }
  if (f === 'needs_you') return a.state === 'needs_you';
  return true;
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
    : t.swarmWaitBgStalled && t.gate < 6
    ? 'bounced-amber'
    : '';

  const lgTipBody = lg
    ? `${lg.reason ? lg.reason + ' · ' : ''}Budgets used — Gate 2 Red-Test rounds: ${lg.testChangesRounds}/${lg.testChangesCap || 3} · Gate 4 Adv failure streak: ${lg.advFailureStreak}/${lg.advStreakCap} (${lg.advTotalRounds} total rounds) · Post-Ready bounces: ${lg.bounceCycles}/2.`
    : '';

  const activityStates = ['needs_you', 'active', 'running_checks', 'queued', 'blocked', 'parked'];
  const activityCls = activityStates.includes(t.activity?.state)
    ? ` activity-${t.activity.state}${t.activity.stalled ? ' activity-stalled' : ''}`
    : '';

  return `
    <article class="ticket-card ${cardAccent}${activityCls}" data-open-issue="${t.issue}">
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
                    `Time in Gate ${t.gate} (${
                      pr?.isStub && t.batonBucket === 'idle_handoff'
                        ? 'PR status unavailable'
                        : t.batonLabel || 'active'
                    })`,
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
          ${
            t.riskBand
              ? `<span class="pill ${
                  t.riskBand.band === 'High'
                    ? 'pill-red'
                    : t.riskBand.band === 'Medium'
                    ? 'pill-amber'
                    : t.riskBand.band === 'Low'
                    ? 'pill-green'
                    : ''
                }" ${tipAttr(
                  `Risk Band: ${t.riskBand.band}`,
                  `${(t.riskBand.reasons || []).join(' ')}${
                    t.riskBand.missingInputs?.length
                      ? ` Missing: ${t.riskBand.missingInputs.join(', ')}.`
                      : ''
                  }`
                )}>Risk: ${esc(t.riskBand.band)}</span>`
              : ''
          }
        </div>
      </div>

      <h3 class="card-title" ${tipAttr(
        `Inspect Ticket ${ticketLabel(t)}`,
        `Click anywhere on this card to open the Peek & Operator Controls drawer (live worker transcript tail, PR threads, timeline, and branch files).`
      )}>${esc(t.title)}</h3>

      ${typeof renderCardActivityStrip === 'function' ? renderCardActivityStrip(t) : ''}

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
                  : aw.swarmWaitBgStalled
                  ? `<span class="pill pill-amber" ${tipAttr(
                      'Stuck in swarm_wait',
                      explainWorkerState(aw.state, false, '', true)
                    )}>⏳ Stuck in swarm_wait</span>`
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
                t.batonBucket === 'idle_handoff' && !pr?.isStub && (t.batonElapsedSec || 0) >= 180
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
        t.gate < 6 && t.swarmWaitBgStalled
          ? (Array.isArray(t.swarmWaitStalledWorkers) && t.swarmWaitStalledWorkers.length > 0
              ? t.swarmWaitStalledWorkers
              : aw?.swarmWaitBgStalled
              ? [aw]
              : []
            )
              .map(
                (sw) => `
        <div class="bounce-box bounce-amber" ${tipAttr(
          'Stuck in swarm_wait After Background Command',
          `@${sw.name} started a background command and called swarm_wait without posting on the board, so the command finishing may not wake it.`
        )}>
          <div class="bounce-headline">
            <span>⏳ @${esc(sw.name)} is stuck in swarm_wait after a background command</span>
            <button
              type="button"
              class="btn btn-warn btn-xs"
              data-nudge-stalled-wait="${t.issue}"
              data-worker-name="${esc(sw.name)}"
              data-worker-conv="${esc(sw.conversationId || '')}"
              data-stop-card="1"
              ${tipAttr(
                `Nudge @${sw.name}`,
                `Post a wake-up message mentioning @${sw.name} on the board so it checks its background command output.`
              )}
            >Nudge @${esc(sw.name)}</button>
          </div>
          <div class="bounce-detail">This worker started a background command and called swarm_wait without posting on the board, so completion may not wake it.</div>
        </div>
      `
              )
              .join('')
          : ''
      }

      ${
        t.gate === 5 && pr && !pr.isStub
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
          : t.gate === 5 && pr?.isStub
          ? `<div class="settle-box" style="font-size:12px; color:var(--muted-foreground,#94a3b8)">Live PR telemetry unavailable (snapshot)</div>`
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
  const cardFilter = ui.cardFilter || 'all';
  const hasActivityFilter = typeof cardMatchesActivityFilter === 'function';
  if (hasActivityFilter) {
    for (const f of ['all', 'active', 'waiting', 'needs_you']) {
      const countEl = document.getElementById(`card-filter-count-${f}`);
      if (countEl) countEl.textContent = String(tickets.filter((t) => cardMatchesActivityFilter(t, f)).length);
    }
  }
  const expiredMergedCount = Number(data.swarm?.expiredMergedCount || 0);
  const retentionHours = Number(data.swarm?.mergedRetentionHours ?? data.repo?.mergedRetentionHours ?? 24);

  const activeGates = getGatesForRepo(data.repo?.settleSeconds);
  let cols = activeGates.map((g) => {
    const items = tickets.filter(
      (t) => t.gate === g.id && (!hasActivityFilter || cardMatchesActivityFilter(t, cardFilter))
    );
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
      const headOid = btn.getAttribute('data-head-oid') || undefined;
      postOperatorAction({ action: 'assess_bot_pr', issue, prNumber, headOid }, btn);
    });
  });

  root.querySelectorAll('[data-approve-bot-pr]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const issue = Number(btn.getAttribute('data-approve-bot-pr'));
      const prNumber = Number(btn.getAttribute('data-pr-num')) || issue;
      const headOid = btn.getAttribute('data-head-oid') || undefined;
      postOperatorAction({ action: 'approve_merge_bot_pr', issue, prNumber, headOid }, btn);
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

  root.querySelectorAll('[data-nudge-stalled-wait]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const issue = Number(btn.getAttribute('data-nudge-stalled-wait'));
      const worker = btn.getAttribute('data-worker-name') || '';
      const workerConvId = btn.getAttribute('data-worker-conv') || '';
      postOperatorAction(
        { action: 'nudge_worker', issue, worker, workerConvId, postToBoard: true },
        btn
      );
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
