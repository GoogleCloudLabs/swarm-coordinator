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

// Board UI swarm selector, plugin/data notices, audit cleanup modal, and header rendering.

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

  const selectedObj = swarms.find((s) => s.id === activeSwarmId);
  const offerLiveRepo =
    (activeLive.length === 0 && activeArchived.length > 0) ||
    activeSwarmId === '__live_repo__' ||
    Boolean(selectedObj?.isArchived);
  const liveRepoChoice = `<option value="__live_repo__">Live repository (no active swarm)</option>`;
  // This project has no swarm of its own to show: an empty choice stands first, so the
  // list never picks another project's swarm by itself and there is a way back to it.
  const noneForProject = !activeSwarmId && !offerLiveRepo;
  const emptyChoice = `<option value="">No active swarm for this project</option>`;

  if (!ui.showAllSwarms) {
    const visible = [...activeLive];
    if (visible.length === 0 && activeArchived.length > 0) {
      visible.push(activeArchived[0]);
    }
    if (activeSwarmId && activeSwarmId !== '__live_repo__' && !visible.some((s) => s.id === activeSwarmId)) {
      if (selectedObj) visible.push(selectedObj);
    }
    const hiddenCount = Math.max(0, swarms.length - visible.length);
    const parts = visible.map((s) => renderOpt(s, s.matchesActiveRepo === false));
    if (offerLiveRepo) parts.unshift(liveRepoChoice);
    else if (noneForProject) parts.unshift(emptyChoice);
    if (hiddenCount > 0) {
      parts.push(
        `<option value="__show_all_swarms__">📂 Show archived / other repos (${hiddenCount})…</option>`
      );
    }
    return parts.join('');
  }

  const groups = [];
  if (offerLiveRepo) groups.push(liveRepoChoice);
  else if (noneForProject) groups.push(emptyChoice);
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
  const auditObj =
    !ui.demoMode && !data?.demo && data?.projectDataAudit?.hasFindings && data?.projectDataAudit?.line
      ? data.projectDataAudit
      : null;
  const auditId = auditObj?.noticeId ? String(auditObj.noticeId) : '';
  const auditDismissed =
    Boolean(auditObj?.dismissed) || (Boolean(auditId) && ui.closedNoticeIds.has(auditId));
  const auditLine = auditObj && !auditDismissed ? String(auditObj.line) : '';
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
    auditId,
  });
  noticeBox.classList.remove('hidden');
  if (shown === ui.noticesShown) return;
  ui.noticesShown = shown;
  const auditCmd =
    auditLine && auditObj?.command
      ? String(auditObj.command)
      : '';
  const auditHtml = auditLine
    ? `
    <div class="data-notice" data-audit-notice="1">
      <span class="pill">Notice</span>
      <span class="data-notice-text">${esc(auditLine)}</span>
      <button type="button" class="btn btn-secondary btn-xs data-notice-action" data-open-audit-cleanup="1">Review &amp; clean up…</button>
      ${
        auditId
          ? `<button type="button" class="data-notice-close" data-close-notice="${esc(
              auditId
            )}" aria-label="Close this notice" title="Close">×</button>`
          : ''
      }
      ${
        auditCmd
          ? `<details class="data-notice-details"><summary>Details</summary><div>CLI: ${esc(
              auditCmd
            )}</div></details>`
          : ''
      }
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

function truncateAuditRowTitle(text, maxLen = 80) {
  const cleaned = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned || cleaned.length <= maxLen) return cleaned;
  const slice = cleaned.slice(0, Math.max(1, maxLen - 1));
  const lastSpace = slice.lastIndexOf(' ');
  const cut = lastSpace >= Math.floor(maxLen * 0.6) ? slice.slice(0, lastSpace) : slice;
  return `${cut.replace(/[\s,.;:\-—–]+$/, '')}…`;
}

function formatAuditLastSeenLabel(ms) {
  const n = Number(ms || 0);
  if (!Number.isFinite(n) || n <= 0) return '';
  try {
    return `Last seen ${new Date(n).toISOString().slice(0, 10)}`;
  } catch {
    return '';
  }
}

function groupOptionalWorkLanes(report) {
  const lanes = new Map();
  for (const row of Array.isArray(report?.historyRows) ? report.historyRows : []) {
    if (row?.reasonCode !== 'unknown_work_lane') continue;
    const slug = String(row.workstreamSlug || '').trim();
    if (!slug) continue;
    const cur = lanes.get(slug) || { slug, rows: [], lastSeenAtMs: 0 };
    cur.rows.push(row);
    const seenMs = Number(row.lastSeenAtMs || 0);
    if (Number.isFinite(seenMs) && seenMs > cur.lastSeenAtMs) {
      cur.lastSeenAtMs = seenMs;
    }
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
        expectedFindingsFingerprint: rep.findingsFingerprint || '',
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
    : rep?.liveSwarmNote
    ? `<div class="audit-modal-note" data-audit-live-note="1">${esc(rep.liveSwarmNote)}</div>`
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
    const shortTitle = r.title ? truncateAuditRowTitle(r.title, 80) : '';
    const title = shortTitle ? ` [${shortTitle}]` : '';
    return `${label}${title} — ${r.reason || ''}`;
  };

  const formatLastSeenTag = (ms) => {
    const label = formatAuditLastSeenLabel(ms);
    return label ? `<span class="audit-modal-meta mono" data-audit-last-seen="1">${esc(label)}</span>` : '';
  };

  const introHtml = `<div class="audit-modal-intro" data-audit-intro="1">
    Cleanup only modifies local board history and preferences on this machine, after saving a verified backup copy beside each file. Git branches, commits, and GitHub issues or pull requests are never modified.
  </div>`;

  const autoRowsHtml = rep
    ? `<div class="audit-modal-section" data-audit-group="historyRows">
        <div class="audit-modal-section-title">
          <span>Unmatched history rows (${autoRows.length})</span>
          <span class="pill">Included</span>
        </div>
        <div class="audit-modal-section-sub">Saved ticket rows from another repository or with no matching local or GitHub evidence here.</div>
        ${
          autoRows.length === 0
            ? '<div class="audit-modal-sub">None</div>'
            : `<ul class="audit-modal-list">${autoRows
                .map(
                  (r) =>
                    `<li class="audit-modal-item"><span>${esc(formatRowText(r))}</span>${formatLastSeenTag(
                      r.lastSeenAtMs
                    )}</li>`
                )
                .join('')}</ul>`
        }
      </div>`
    : '';

  const allLanesSelected =
    workLanes.length > 0 && workLanes.every((lane) => auditModalState.selectedLanes.has(lane.slug));
  const lanesHtml =
    rep && workLanes.length > 0
      ? `<div class="audit-modal-section" data-audit-group="workLanes">
          <div class="audit-modal-section-title">
            <span>Unmatched non-issue work lanes (${workLanes.length})</span>
            <span class="audit-modal-section-actions">
              <button type="button" class="btn btn-secondary btn-xs" data-audit-toggle-all="workLanes">${
                allLanesSelected ? 'Clear' : 'Select all'
              }</button>
              <span class="pill">Optional</span>
            </span>
          </div>
          <div class="audit-modal-section-sub">Named work lanes without a linked issue number that do not appear in this project's swarm records.</div>
          <ul class="audit-modal-list">
            ${workLanes
              .map((lane) => {
                const checked = auditModalState.selectedLanes.has(lane.slug);
                const detail = lane.rows
                  .map((r) => truncateAuditRowTitle(r.title || r.key, 80))
                  .join(', ');
                return `<li class="audit-modal-item">
                  <label style="display:flex;align-items:flex-start;gap:8px;cursor:pointer;flex:1;">
                    <input type="checkbox" data-audit-lane="${esc(lane.slug)}" ${checked ? 'checked' : ''} />
                    <span><strong class="mono">${esc(lane.slug)}</strong> (${lane.rows.length} ${
                  lane.rows.length === 1 ? 'row' : 'rows'
                }${detail ? `: ${esc(detail)}` : ''})</span>
                  </label>
                  ${formatLastSeenTag(lane.lastSeenAtMs)}
                </li>`;
              })
              .join('')}
          </ul>
        </div>`
      : '';

  const bannersHtml = rep
    ? `<div class="audit-modal-section" data-audit-group="dismissedBanners">
        <div class="audit-modal-section-title">
          <span>Stale dismissed notices (${banners.length})</span>
          <span class="pill">Included</span>
        </div>
        <div class="audit-modal-section-sub">Closed notice records belonging to another project or an older swarm no longer on this machine.</div>
        ${
          banners.length === 0
            ? '<div class="audit-modal-sub">None</div>'
            : `<ul class="audit-modal-list">${banners
                .map(
                  (b) =>
                    `<li class="audit-modal-item"><span><span class="mono">${esc(b.key)}</span> — ${esc(
                      b.reason || ''
                    )}</span></li>`
                )
                .join('')}</ul>`
        }
      </div>`
    : '';

  const allMarksSelected =
    marks.length > 0 && marks.every((m) => auditModalState.selectedMarks.has(`${m.field}:${m.key}`));
  const marksHtml =
    rep && marks.length > 0
      ? `<div class="audit-modal-section" data-audit-group="scorecardMarks">
          <div class="audit-modal-section-title">
            <span>Legacy shared scorecard marks (${marks.length})</span>
            <span class="audit-modal-section-actions">
              <button type="button" class="btn btn-secondary btn-xs" data-audit-toggle-all="scorecardMarks">${
                allMarksSelected ? 'Clear' : 'Select all'
              }</button>
              <span class="pill">Optional</span>
            </span>
          </div>
          <div class="audit-modal-section-sub">Saved pitfall or action marks copied from an older shared state file.</div>
          <ul class="audit-modal-list">
            ${marks
              .map((m) => {
                const id = `${m.field}:${m.key}`;
                const checked = auditModalState.selectedMarks.has(id);
                return `<li class="audit-modal-item">
                  <label style="display:flex;align-items:flex-start;gap:8px;cursor:pointer;flex:1;">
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
            <span>Rows with a different repository name (${handRows.length})</span>
            <span class="pill pill-amber">Check by hand — never removed</span>
          </div>
          <div class="audit-modal-section-sub">Kept untouched because matching local or GitHub evidence exists in this project.</div>
          <ul class="audit-modal-list">
            ${handRows
              .map(
                (r) =>
                  `<li class="audit-modal-item"><span>${esc(formatRowText(r))}</span>${formatLastSeenTag(
                    r.lastSeenAtMs
                  )}</li>`
              )
              .join('')}
          </ul>
        </div>`
      : '';

  const confirmDisabled = !rep || count === 0 || Boolean(rep.liveSwarmActive) || auditModalState.submitting;
  const confirmLabel = auditModalState.submitting
    ? 'Removing (writing backups)…'
    : `Remove ${count} ${count === 1 ? 'item' : 'items'} (backup first)`;
  const emptySelectionHintHtml =
    rep && !rep.liveSwarmActive && !auditModalState.submitting && count === 0
      ? '<span class="audit-modal-footer-hint" data-audit-empty-hint="1">Select at least one optional item above to enable removal.</span>'
      : '';

  modal.innerHTML = `
    ${headerHtml}
    <div class="audit-modal-body">
      ${introHtml}
      ${liveBannerHtml}
      ${errorHtml}
      ${autoRowsHtml}
      ${lanesHtml}
      ${bannersHtml}
      ${marksHtml}
      ${handHtml}
    </div>
    <div class="audit-modal-footer">
      ${emptySelectionHintHtml}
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
  modal.querySelectorAll('[data-audit-toggle-all]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const group = btn.getAttribute('data-audit-toggle-all') || '';
      if (group === 'workLanes') {
        const allSelected =
          workLanes.length > 0 && workLanes.every((lane) => auditModalState.selectedLanes.has(lane.slug));
        if (allSelected) {
          auditModalState.selectedLanes.clear();
        } else {
          for (const lane of workLanes) auditModalState.selectedLanes.add(lane.slug);
        }
        renderAuditCleanupModal();
      } else if (group === 'scorecardMarks') {
        const allSelected =
          marks.length > 0 && marks.every((m) => auditModalState.selectedMarks.has(`${m.field}:${m.key}`));
        if (allSelected) {
          auditModalState.selectedMarks.clear();
        } else {
          for (const m of marks) auditModalState.selectedMarks.add(`${m.field}:${m.key}`);
        }
        renderAuditCleanupModal();
      }
    });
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
  const rawReason = String(data.swarm.retiredReason || 'This swarm run has finished.').trim();
  const reason = /[.!?…]$/.test(rawReason) ? rawReason : `${rawReason}.`;
  const prCount = Number(data.swarm.suppressedOpenPrCount || 0);
  const prNote =
    prCount > 0
      ? `Current open pull requests (${prCount}) are hidden so active repository work is not mixed into this archived run.`
      : 'Current repository pull requests are isolated from this archived run.';
  const liveId = String(data.swarm.liveReplacementSwarmId || '').trim();
  const liveTitle = String(data.swarm.liveReplacementTitle || 'Active Swarm').trim();
  const switchBtnHtml = liveId
    ? `<button type="button" class="btn btn-success btn-xs" data-switch-live-swarm="${esc(
        liveId
      )}">🟢 Switch to Live · ${esc(liveTitle)}</button>`
    : prCount > 0
    ? `<button type="button" class="btn btn-primary btn-xs" data-switch-live-swarm="__live_repo__">Show live repository</button>`
    : '';
  banner.classList.remove('hidden');
  banner.innerHTML = `
    <div class="archived-banner-text">
      <span class="pill pill-amber">Archived Swarm</span>
      <span><strong>${esc(data.swarm.title || 'Retired Swarm')}</strong> — ${esc(reason)} ${esc(prNote)}</span>
    </div>
    ${switchBtnHtml}
  `;
  banner.querySelector('[data-switch-live-swarm]')?.addEventListener('click', (e) => {
    const targetId = e.currentTarget.getAttribute('data-switch-live-swarm') || '';
    ui.selectedSwarmId = targetId;
    ui.userPinnedSwarm = targetId === '__live_repo__';
    syncUrlQuery();
    void pollAll();
  });
}

// The latest verify-wave result: passed or failed, the wave branch and the short commit.
// Hidden until runtime/wave_receipts.jsonl holds a readable row.
function renderWaveGatePill(data) {
  const pill = document.getElementById('wave-gate-pill');
  if (!pill) return;
  const wave = data?.waveGate || null;
  if (!wave || (wave.status !== 'passed' && wave.status !== 'failed')) {
    pill.classList.add('hidden');
    return;
  }
  const passed = wave.status === 'passed';
  const shortSha = String(wave.headOid || '').slice(0, 7);
  const branch = String(wave.branch || '') || 'detached HEAD';
  pill.dataset.status = wave.status;
  pill.textContent = `🌊 Wave ${passed ? 'passed' : 'failed'} · ${branch}${shortSha ? ` · ${shortSha}` : ''}`;
  pill.classList.toggle('pill-green', passed);
  pill.classList.toggle('pill-red', !passed);
  const detail = [
    wave.ts ? `at ${wave.ts}` : '',
    typeof wave.durationSeconds === 'number' ? `in ${wave.durationSeconds}s` : '',
    wave.timedOut ? 'timed out' : typeof wave.exitCode === 'number' ? `exit ${wave.exitCode}` : '',
  ]
    .filter(Boolean)
    .join(', ');
  pill.setAttribute(
    'data-tip',
    `Latest verify-wave run on ${branch}${shortSha ? ` (${shortSha})` : ''} ${passed ? 'passed' : 'failed'}${
      detail ? ` ${detail}` : ''
    }. ${Number(wave.receiptCount || 0)} wave receipt(s) on record.`
  );
  pill.classList.remove('hidden');
}

function renderHeader(data) {
  syncDemoButtonState();
  syncCrossModelButtonState(data);
  if (typeof syncSettingsCrossFamilyFromState === 'function') {
    syncSettingsCrossFamilyFromState(data);
  }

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

  renderWaveGatePill(data);

  const select = document.getElementById('swarm-select');
  const swarms = data.swarms || [];
  const activeSelectId = data.swarm?.id || (data.liveRepoMode ? '__live_repo__' : '');
  const desiredOptions =
    `${ui.demoMode ? 'demo' : 'live'}:${ui.showAllSwarms ? 'all' : 'scoped'}:${activeSelectId}::` +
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
    select.innerHTML = buildSwarmSelectHtml(swarms, activeSelectId, Boolean(data.demo));
  }
  if (activeSelectId && select.value !== activeSelectId) {
    select.value = activeSelectId;
  }
  if (!activeSelectId && !ui.showAllSwarms && select.value !== '') {
    select.value = '';
  }
  // There is nothing to revive when no swarm is shown (or in Live repository mode).
  document.getElementById('btn-revive').disabled = !data.demo && (!data.swarm || Boolean(data.swarm.isLiveRepoView));

  renderArchivedSwarmBanner(data);
  renderPluginUpdateNotice(data);
  renderDataWarnings(data);

  const sub = document.getElementById('header-subtitle');
  const rerevBtn = document.getElementById('btn-rereview-bounced');
  const drainBtn = document.getElementById('btn-drain-ready');

  if (!data.swarm) {
    sub.textContent = data.projectUnknown
      ? 'The board does not know which project this is, so it shows nothing and saves nothing. Open it from a chat in a project, or pick a swarm from the list.'
      : ui.showDemoToggle
      ? 'No active swarm for this project yet. Start /coordinator or click 🎭 Demo Mode to preview.'
      : 'No active swarm for this project yet. Start /coordinator to begin.';
    rerevBtn.classList.add('hidden');
    drainBtn?.classList.add('hidden');
  } else if (data.swarm.isLiveRepoView) {
    const wt = data.worktrees || { active: 0, safeToRemove: 0, dirty: 0 };
    const readyMerge = data.swarm.readyToMergeCount || 0;
    const readySuffix = readyMerge > 0 ? ` · 🚀 ${readyMerge} READY TO MERGE` : '';
    sub.textContent = `Live repository · ${data.tickets.length} open ${
      data.tickets.length === 1 ? 'PR' : 'PRs'
    } · No active swarm · ${wt.active} active clones (${wt.safeToRemove} orphan)${readySuffix}`;
    rerevBtn.classList.add('hidden');
    drainBtn?.classList.toggle('hidden', Boolean(data.demo) || readyMerge === 0);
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
  const escFollowupSig = (items) =>
    Array.isArray(items) && items.length > 0
      ? items
          .map(
            (f) =>
              `${f?.question || ''}\u0000${f?.pending ? '1' : '0'}\u0000${f?.answer || ''}\u0000${f?.answeredAt || ''}`
          )
          .join('\u0001')
      : '';
  const formatEscalationLines = (text) =>
    String(text || '')
      .split(/\r?\n/)
      .map((line) => linkifyRepoRefs(line))
      .join('<br>');
  const renderEscalationContextHtml = (rawCtx) => {
    const ctx = String(rawCtx || '').trim();
    if (!ctx) return '';
    const ctxLines = ctx.split(/\r?\n/);
    const bodyHtml = `<div class="esc-context-text">${formatEscalationLines(ctx)}</div>`;
    if (ctx.length <= 280 && ctxLines.length <= 4) {
      return `
        <div class="esc-section">
          <div class="esc-field-label">Context</div>
          ${bodyHtml}
        </div>
      `;
    }
    return `
      <div class="esc-section">
        <details class="esc-context-details">
          <summary class="esc-context-summary">Context (${ctxLines.length} lines — click to expand)</summary>
          ${bodyHtml}
        </details>
      </div>
    `;
  };
  const renderEscalationFollowupThreadHtml = (items) => {
    const list = Array.isArray(items) ? items : [];
    if (list.length === 0) return '';
    return `
      <div class="esc-field-label">Follow-up Q&amp;A</div>
      <div class="esc-followup-list">
        ${list
          .map((item) => {
            const q = String(item?.question || '').trim();
            const ans = String(item?.answer || '').trim();
            const isPending = Boolean(item?.pending) || !ans;
            const reqTime = item?.requestedAt ? esc(String(item.requestedAt)) : '';
            const ansTime = item?.answeredAt ? esc(String(item.answeredAt)) : '';
            const srcLabel = esc(String(item?.source || 'Coordinator'));
            return `
              <div class="esc-followup-item">
                <div class="esc-followup-q">
                  <span class="esc-followup-role">You</span>
                  ${reqTime ? `<span class="esc-followup-time">${reqTime}</span>` : ''}
                  <div class="esc-followup-text">${linkifyRepoRefs(q)}</div>
                </div>
                ${
                  isPending
                    ? `<div class="esc-followup-pending">⏳ Waiting for Coordinator reply…</div>`
                    : `<div class="esc-followup-a">
                        <span class="esc-followup-role is-coord">${srcLabel}</span>
                        ${ansTime ? `<span class="esc-followup-time">${ansTime}</span>` : ''}
                        <div class="esc-followup-text">${formatEscalationLines(ans)}</div>
                      </div>`
                }
              </div>
            `;
          })
          .join('')}
      </div>
    `;
  };

  const escBox = document.getElementById('escalation-container');
  const rawEscKey = data.escalation?.key || '';
  const escKey = rawEscKey && !ui.locallyDismissedKeys.has(rawEscKey) ? rawEscKey : '';
  const followupSig = escKey ? escFollowupSig(data.escalation?.followups) : '';
  if (!escKey) {
    escBox.classList.add('hidden');
    escBox.innerHTML = '';
    ui.lastEscalationKey = '';
    ui.lastEscalationFollowupSig = '';
  } else if (ui.lastEscalationKey === escKey) {
    if (ui.lastEscalationFollowupSig !== followupSig) {
      ui.lastEscalationFollowupSig = followupSig;
      const threadEl = document.getElementById('esc-followup-thread');
      if (threadEl) {
        const hasFollowups =
          Array.isArray(data.escalation?.followups) && data.escalation.followups.length > 0;
        threadEl.innerHTML = renderEscalationFollowupThreadHtml(data.escalation?.followups);
        threadEl.classList.toggle('hidden', !hasFollowups);
      }
    }
  } else {
    ui.lastEscalationKey = escKey;
    ui.lastEscalationFollowupSig = followupSig;
    escBox.classList.remove('hidden');
    const escData = data.escalation;
    const isRuntimeErr = escData.kind === 'runtime_error';
    const isLoopCap = escData.kind === 'loop_cap';
    const escConvId = String(escData.conversationId || '').trim();
    const loopSource = String(escData.source || '')
      .replace(/^Loop\s+Circuit\s+Breaker(?:\s*[·:—–-]\s*|\s+)?/i, '')
      .trim();
    const escTitle = isRuntimeErr
      ? `🚨 AGENT HALTED ON ERROR · ${esc(escData.source)}`
      : isLoopCap
      ? loopSource
        ? `🛑 LOOP CIRCUIT BREAKER · ${esc(loopSource)}`
        : '🛑 LOOP CIRCUIT BREAKER'
      : `⚠ NEEDS DECISION · ${esc(escData.source)}`;
    const escHint = isRuntimeErr
      ? 'An orchestrator or worker turn aborted on a runtime or 429/503 model capacity error instead of parking cleanly. Automatic API retries still in flight are not reported here.'
      : 'Surfaced when a ticket hits a real product/architecture fork, protected-resource guardrail, or review loop cap.';

    const summaryText = escData.summary || escData.text || '';
    const contextHtml = renderEscalationContextHtml(escData.context || '');
    const remainingBlocker = String(escData.remainingBlocker || '').trim();
    const roundHistory = Array.isArray(escData.roundHistory) ? escData.roundHistory : [];
    const fullText = escData.fullText || summaryText;
    const options = Array.isArray(escData.options) ? escData.options : [];
    const decisionType = escData.decisionType || (options.length >= 2 ? 'choice' : 'open');
    const isConfirmMode = !isRuntimeErr && decisionType === 'confirm' && options.length === 0;
    const showProsConsBtn = !isRuntimeErr && options.length >= 2;
    const followups = Array.isArray(escData.followups) ? escData.followups : [];
    const recommendation = String(escData.recommendation || '').trim();
    const recOptId = escData.recommendedOptionId || '';
    const recOpt = recOptId ? options.find((o) => o.id === recOptId) || null : null;
    const isExpanded = ui.expandedEscalationKey === escKey;
    const headlineHtml = escData.headline
      ? `<span class="esc-headline-pill">${linkifyRepoRefs(escData.headline)}</span>`
      : '';

    const blockerHtml = remainingBlocker
      ? `
          <div class="esc-section">
            <div class="esc-field-label">Remaining blocker</div>
            <div class="esc-blocker-text">${linkifyRepoRefs(remainingBlocker)}</div>
          </div>
        `
      : '';

    const roundHistoryHtml =
      roundHistory.length > 0
        ? `
          <div class="esc-section">
            <div class="esc-field-label">Round History</div>
            <div class="esc-round-history">
              ${roundHistory
                .map((r) => {
                  const rNum = Number(r?.round || 0);
                  const ev = String(r?.event || '').toUpperCase();
                  const prefix = rNum > 0 ? `Round ${rNum}` : ev === 'BOUNCE' ? 'Bounce' : 'Round';
                  const origTag = r?.origin ? ` [${r.origin}]` : '';
                  const reasonTxt = String(r?.reason || '').trim();
                  const line = `${prefix}${origTag}${reasonTxt ? `: ${reasonTxt}` : ''}`;
                  return `<div class="esc-round-item">${linkifyRepoRefs(line)}</div>`;
                })
                .join('')}
            </div>
          </div>
        `
        : '';

    const confirmHtml = isConfirmMode
      ? `
          <div class="esc-section">
            <div class="esc-field-label">Confirm</div>
            <div class="esc-confirm-actions">
              <button type="button" id="btn-esc-confirm-yes" class="btn btn-primary btn-xs esc-confirm-btn" ${tipAttr(
                'Confirm Yes',
                'Send "Yes, proceed." to the Coordinator and clear this decision card.'
              )}>Yes, proceed</button>
              <button type="button" id="btn-esc-confirm-no" class="btn btn-secondary btn-xs esc-confirm-btn" ${tipAttr(
                'Decline',
                'Send "No, do not proceed." to the Coordinator and clear this decision card.'
              )}>No</button>
            </div>
          </div>
        `
      : '';

    const optionsHtml =
      !isConfirmMode && options.length > 0
        ? `
          <div class="esc-section">
            <div class="esc-field-label">Options <span class="esc-field-hint">(click to pre-fill reply)</span></div>
            <div class="esc-options-list">
              ${options
                .map((opt, idx) => {
                  const isRec = recOptId && opt.id === recOptId;
                  const pros = Array.isArray(opt.pros) ? opt.pros.filter(Boolean) : [];
                  const cons = Array.isArray(opt.cons) ? opt.cons.filter(Boolean) : [];
                  const tradeoffsHtml =
                    pros.length > 0 || cons.length > 0
                      ? `
                        <div class="esc-option-tradeoffs">
                          ${
                            pros.length > 0
                              ? `<div class="esc-option-pros"><span class="esc-tradeoff-tag is-pro">Pros</span> ${pros
                                  .map((p) => linkifyRepoRefs(p))
                                  .join(' · ')}</div>`
                              : ''
                          }
                          ${
                            cons.length > 0
                              ? `<div class="esc-option-cons"><span class="esc-tradeoff-tag is-con">Cons</span> ${cons
                                  .map((c) => linkifyRepoRefs(c))
                                  .join(' · ')}</div>`
                              : ''
                          }
                        </div>
                      `
                      : '';
                  return `
                    <button type="button" class="esc-option-btn${isRec ? ' is-recommended' : ''}" data-esc-opt-idx="${idx}" ${tipAttr(
                      `Select Option ${opt.id}`,
                      'Click to load this option into the decision input below (edit if needed, or press Send Decision).'
                    )}>
                      <div class="esc-option-main">
                        <span class="esc-option-text">${linkifyRepoRefs(opt.label)}</span>
                        ${tradeoffsHtml}
                      </div>
                      ${isRec ? `<span class="esc-rec-pill">★ Recommended</span>` : ''}
                    </button>
                  `;
                })
                .join('')}
            </div>
          </div>
        `
        : '';

    const recApproveReply = recOpt ? recOpt.replyText || recOpt.label || '' : '';

    const recommendationHtml = recommendation
      ? `
          <div class="esc-rec-box">
            <div class="esc-rec-copy">
              <span class="esc-field-label">★ Recommendation</span>
              <span class="esc-rec-text">${linkifyRepoRefs(recommendation)}</span>
            </div>
            ${
              recOpt
                ? `<button type="button" id="btn-approve-rec" class="btn btn-xs btn-primary" ${tipAttr(
                    'Approve Recommendation in 1 Click',
                    `Immediately send: "${recApproveReply}"`
                  )}>✓ Approve Recommended</button>`
                : ''
            }
          </div>
        `
      : '';

    const followupThreadHtml = `
      <div id="esc-followup-thread" class="esc-followup-thread${followups.length ? '' : ' hidden'}">
        ${renderEscalationFollowupThreadHtml(followups)}
      </div>
    `;

    const followupControlsHtml = !isRuntimeErr
      ? `
          <button type="button" id="btn-esc-followup" class="btn btn-secondary btn-xs" ${tipAttr(
            'Ask Follow-up Question',
            'Send the text in the input box as a clarifying question without dismissing this escalation card.'
          )}>Ask Follow-up</button>
          ${
            showProsConsBtn
              ? `<button type="button" id="btn-esc-pros-cons" class="btn btn-secondary btn-xs" ${tipAttr(
                  'Request Pros & Cons',
                  'Ask the Coordinator for an option-by-option pros and cons breakdown without dismissing this card.'
                )}>Request pros &amp; cons</button>`
              : ''
          }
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
          ${contextHtml}
          ${blockerHtml}
          ${roundHistoryHtml}
          ${confirmHtml}
          ${optionsHtml}
          ${recommendationHtml}
          ${followupThreadHtml}
          <div id="esc-fulltext-panel" class="esc-fulltext-panel${isExpanded ? '' : ' hidden'}">
            <div class="esc-field-label">Full Message</div>
            <pre class="esc-fulltext-pre">${linkifyRepoRefs(fullText)}</pre>
          </div>
        </div>
        <form id="esc-reply-form" class="control-row">
          <input id="esc-reply-input" type="text" class="input-text" placeholder="${
            isRuntimeErr
              ? 'Optional recovery note (or click Wake Coordinator to resume)…'
              : isConfirmMode
              ? 'Type custom instructions, or ask a follow-up question…'
              : options.length > 0
              ? 'Click an option above, type a decision, or ask a follow-up question…'
              : 'Type a decision, or ask a follow-up question…'
          }" autocomplete="off" />
          <button type="submit" class="btn btn-primary btn-xs" ${tipAttr(
            isRuntimeErr ? 'Wake Coordinator' : 'Send Decision',
            isRuntimeErr
              ? 'Wake the Coordinator to recover the halted turn or switch fallback model pools.'
              : 'Send your answer to the Coordinator and clear this escalation banner.'
          )}>${isRuntimeErr ? 'Wake Coordinator' : 'Send Decision'}</button>
          ${followupControlsHtml}
        </form>
      </div>
    `;
    escBox.querySelectorAll('[data-stop-card]').forEach((el) => {
      el.addEventListener('click', (e) => e.stopPropagation());
    });
    escBox.querySelectorAll('[data-esc-opt-idx]').forEach((btn) => {
      btn.addEventListener('click', (ev) => {
        if (ev?.target instanceof Element && ev.target.closest('a')) return;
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
      ui.lastEscalationFollowupSig = '';
    };
    const approveBtnEl = document.getElementById('btn-approve-rec');
    const bannerControls = () =>
      [
        document.getElementById('btn-approve-rec'),
        document.getElementById('btn-esc-confirm-yes'),
        document.getElementById('btn-esc-confirm-no'),
        document.getElementById('btn-dismiss-esc'),
        document.getElementById('btn-esc-followup'),
        document.getElementById('btn-esc-pros-cons'),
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
      if (ev?.currentTarget) {
        ev.currentTarget.textContent = nowHidden ? '▾ Show full message' : '▴ Hide full message';
      }
    });
    document.getElementById('btn-open-esc-chat')?.addEventListener('click', () => {
      openConversationInHost(escConvId);
    });
    const dismissBtnEl = document.getElementById('btn-dismiss-esc');
    dismissBtnEl?.addEventListener('click', async () => {
      const ok = await postOperatorAction(
        { action: 'dismiss_escalation', key: escKey },
        bannerControls()
      );
      if (ok) clearEscalationAfterSuccess();
    });
    document.getElementById('btn-esc-followup')?.addEventListener('click', async () => {
      const inputEl = document.getElementById('esc-reply-input');
      const val = String(inputEl?.value || '').trim();
      if (!val) {
        inputEl?.focus?.();
        return;
      }
      const ok = await postOperatorAction(
        {
          action: 'escalation_followup',
          issue: bannerIssue,
          text: val,
          escalationKey: escKey,
        },
        bannerControls()
      );
      if (ok && inputEl) {
        inputEl.value = '';
      }
    });
    if (isConfirmMode) {
      document.getElementById('btn-esc-confirm-yes')?.addEventListener('click', async () => {
        const ok = await postOperatorAction(
          {
            action: 'directive',
            issue: bannerIssue,
            text: 'Yes, proceed.',
            escalationKey: escKey,
          },
          bannerControls()
        );
        if (ok) clearEscalationAfterSuccess();
      });
      document.getElementById('btn-esc-confirm-no')?.addEventListener('click', async () => {
        const ok = await postOperatorAction(
          {
            action: 'directive',
            issue: bannerIssue,
            text: 'No, do not proceed.',
            escalationKey: escKey,
          },
          bannerControls()
        );
        if (ok) clearEscalationAfterSuccess();
      });
    }
    if (showProsConsBtn) {
      document.getElementById('btn-esc-pros-cons')?.addEventListener('click', async () => {
        await postOperatorAction(
          {
            action: 'escalation_followup',
            issue: bannerIssue,
            preset: 'pros_cons',
            escalationKey: escKey,
          },
          bannerControls()
        );
      });
    }
    const replyFormEl = document.getElementById('esc-reply-form');
    replyFormEl?.addEventListener('submit', async (ev) => {
      ev?.preventDefault?.();
      const inputEl = document.getElementById('esc-reply-input');
      const rawVal = String(inputEl?.value || '').trim();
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
        if (inputEl) inputEl.value = '';
        clearEscalationAfterSuccess();
      }
    });
  }
  syncTooltipAtPointer();
}

// ---------------------------------------------------------------------------
// Gate 0 · Up Next Collapsible Backlog Queue
// ---------------------------------------------------------------------------

