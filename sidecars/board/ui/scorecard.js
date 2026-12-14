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

// Board UI Continuous-Improvement Scorecard rendering.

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

  const riskBandsSummary = k.riskBands || null;
  const riskBandsMap = riskBandsSummary?.bands || {};
  const riskCalibration = riskBandsSummary?.calibration || {};
  const riskBandsExpanded = Boolean(ui.scorePanelsExpanded?.riskBands);
  const riskBandRows = [
    { key: 'Low', label: 'Low', pill: 'pill-green' },
    { key: 'Medium', label: 'Medium', pill: 'pill-amber' },
    { key: 'High', label: 'High', pill: 'pill-red' },
    { key: 'Unknown', label: 'Unknown', pill: '' },
    { key: 'noRecord', label: 'no record', pill: '' },
  ];
  const riskBandRateText = (grp) => {
    const eCount = Number(grp?.escapes || 0);
    const mCount = Number(grp?.mergedPrs || 0);
    const rate = typeof grp?.ratePct === 'number' ? `${grp.ratePct}%` : '—';
    return `${rate} (${eCount} of ${mCount})`;
  };
  const riskBandsHtml = riskBandsSummary
    ? `
    <section id="score-panel-riskBands" class="score-panel ${riskBandsExpanded ? '' : 'is-collapsed'}">
      <div class="review-queue-head">
        <button
          type="button"
          class="up-next-toggle-btn"
          data-toggle-score-panel="riskBands"
          aria-expanded="${String(riskBandsExpanded)}"
          ${tipAttr(
            'Escapes by Initial Risk Band (Click to Expand / Collapse)',
            'Evaluates merged PRs strictly by their first Ready-time risk band (is_initial_ready) and flags when High PRs do not escape more often than Low PRs.'
          )}
        >
          <span class="mono">${riskBandsExpanded ? '▾' : '▸'}</span>
          <strong>Escapes by Initial Risk Band</strong>
          ${
            riskCalibration.flagged
              ? `<span class="pill pill-red" style="margin-left:6px;">⚠ Check calibration</span>`
              : riskCalibration.status === 'calibrated'
              ? `<span class="pill pill-green" style="margin-left:6px;">Calibrated</span>`
              : `<span class="pill" style="margin-left:6px;">Not enough data</span>`
          }
        </button>
        <div class="worker-line" style="flex-wrap:wrap; gap:6px;">
          <span style="font-size:12px; color:var(--muted-foreground,#94a3b8)">
            Low ${esc(riskBandRateText(riskBandsMap.Low))} · Medium ${esc(riskBandRateText(riskBandsMap.Medium))} · High ${esc(riskBandRateText(riskBandsMap.High))}
          </span>
          <button
            type="button"
            class="btn btn-secondary btn-xs"
            data-toggle-score-panel="riskBands"
          >${riskBandsExpanded ? 'Hide' : 'Expand'}</button>
        </div>
      </div>
      ${
        riskCalibration.flagged
          ? `<div class="kpi-sub" style="color:var(--tone-red); margin-top:6px;">⚠ ${esc(riskCalibration.message)}</div>`
          : riskCalibration.message
          ? `<div class="kpi-sub" style="color:var(--muted-foreground,#94a3b8); margin-top:6px;">${esc(riskCalibration.message)}</div>`
          : ''
      }
      ${
        riskBandsExpanded
          ? `<div style="margin-top:8px;">
              <table class="score-table">
                <thead>
                  <tr><th>Initial Band</th><th>Merged PRs</th><th>Escapes</th><th>Escape Rate</th></tr>
                </thead>
                <tbody>
                  ${riskBandRows
                    .map((row) => {
                      const g = riskBandsMap[row.key] || { mergedPrs: 0, escapes: 0, ratePct: null };
                      const rateTxt =
                        typeof g.ratePct === 'number'
                          ? `${g.ratePct}% (${g.escapes} of ${g.mergedPrs})`
                          : `— (${g.escapes} of ${g.mergedPrs})`;
                      return `<tr><td><span class="pill ${row.pill}">${esc(row.label)}</span></td><td class="mono">${esc(g.mergedPrs)}</td><td class="mono">${esc(g.escapes)}</td><td class="mono">${esc(rateTxt)}</td></tr>`;
                    })
                    .join('')}
                </tbody>
              </table>
            </div>`
          : ''
      }
    </section>
  `
    : '';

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
  // Gate run time: passing verify-gate runs from runtime/gate_receipts.jsonl, per ticket in
  // the order each ticket first passed. With no passing run it says "no record", never 0s.
  const gd = k.gateDurations || null;
  const gdKnown = Boolean(gd && Number(gd.runs) > 0);
  const secsText = (v) => (typeof v === 'number' ? `${v}s` : '—');
  const gdBudgetText =
    gdKnown && typeof gd.budgetSeconds === 'number'
      ? ` · budget ${gd.budgetSeconds}s, ${Number(gd.overBudgetRuns || 0)} over budget`
      : '';
  const gdTrendText =
    gdKnown && gd.trend
      ? `Early tickets median ${secsText(gd.trend.earlyMedianSeconds)} → recent ${secsText(
          gd.trend.recentMedianSeconds
        )}${typeof gd.trend.ratio === 'number' ? ` (×${gd.trend.ratio})` : ''}`
      : 'Trend needs two tickets with a passing run.';
  const gdRows = gdKnown
    ? (gd.byTicket || [])
        .slice(-12)
        .map(
          (row) =>
            `<tr><td class="mono">#${Number(row.issue)}</td><td class="mono">${Number(
              row.runs || 0
            )}</td><td class="mono">${esc(secsText(row.medianSeconds))}</td></tr>`
        )
        .join('')
    : '';
  const gateDurationsPanelHtml = `
      <section id="score-panel-gate-durations" class="score-panel">
        <div class="review-queue-head">
          <h2 ${tipAttr(
            'Gate Run Time',
            'How long passing verify-gate runs took, from runtime/gate_receipts.jsonl. Failed and timed-out runs are left out. Set gate_budget_seconds to flag runs over a budget.'
          )}>Gate Run Time${gdKnown ? ` (n=${Number(gd.runs)} passing runs, ${Number(gd.tickets)} tickets)` : ''}</h2>
        </div>
        ${
          gdKnown
            ? `<p style="margin:0 0 6px 0">Median ${esc(secsText(gd.medianSeconds))} · min ${esc(
                secsText(gd.minSeconds)
              )} · max ${esc(secsText(gd.maxSeconds))}${esc(gdBudgetText)}</p>
        <p style="margin:0 0 6px 0; color:var(--muted-foreground,#94a3b8)">${esc(gdTrendText)}</p>
        <table class="score-table">
          <thead><tr><th>Ticket</th><th>Passing runs</th><th>Median</th></tr></thead>
          <tbody>${gdRows}</tbody>
        </table>`
            : `<p style="margin:0; color:var(--muted-foreground,#94a3b8)">Gate run time: no record. No passing verify-gate receipt yet.</p>`
        }
      </section>
  `;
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
    ${gateDurationsPanelHtml}

    ${latencyHtml}
    ${ciFailuresHtml}
    ${escapesHtml}
    ${forcedReadyHtml}
    ${riskBandsHtml}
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
          riskBands: false,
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
