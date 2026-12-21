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
 * Swarm Coordinator Frontend — DOM control wiring, polling loops, and startup
 */

// ---------------------------------------------------------------------------
// Top Bar & View Switcher Wiring
// ---------------------------------------------------------------------------

document.getElementById('tab-pipeline').addEventListener('click', () => {
  ui.activeView = 'pipeline';
  applyActiveView();
});

document.getElementById('tab-scorecard').addEventListener('click', () => {
  ui.activeView = 'scorecard';
  applyActiveView();
});

document.getElementById('tab-settings')?.addEventListener('click', () => {
  ui.activeView = 'settings';
  applyActiveView();
});

document.getElementById('tab-wave-review')?.addEventListener('click', () => {
  ui.activeView = 'wave-review';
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
syncDemoButtonState();

const hideEmptyEl = document.getElementById('hide-empty-gates');
hideEmptyEl.checked = ui.hideEmptyGates;
hideEmptyEl.addEventListener('change', () => {
  ui.hideEmptyGates = hideEmptyEl.checked;
  renderKanban();
});

const cardFilterBtns =
  typeof document.querySelectorAll === 'function' ? document.querySelectorAll('[data-card-filter]') : [];
function syncCardFilterButtons() {
  cardFilterBtns.forEach((btn) => {
    const on = btn.getAttribute('data-card-filter') === (ui.cardFilter || 'all');
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
}
cardFilterBtns.forEach((btn) => {
  btn.addEventListener('click', () => {
    ui.cardFilter = btn.getAttribute('data-card-filter') || 'all';
    syncCardFilterButtons();
    renderKanban();
  });
});
syncCardFilterButtons();

document.getElementById('btn-cross-model-toggle')?.addEventListener('click', async () => {
  const nextEnabled = !currentCrossFamilyEnabled();
  if (ui.demoMode) {
    ui.demoCrossFamily = nextEnabled;
    syncCrossModelButtonState();
    if (typeof syncSettingsCrossFamilyFromState === 'function') {
      syncSettingsCrossFamilyFromState();
    }
    void apiFetch('/api/action', {
      method: 'POST',
      body: JSON.stringify({ action: 'set_cross_family', enabled: nextEnabled, demo: true }),
    }).catch(() => {});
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

async function pollSettings() {
  try {
    const qs = new URLSearchParams();
    if (ui.demoMode) {
      qs.set('demo', '1');
    } else {
      const swarmId = ui.selectedSwarmId || ui.lastData?.swarm?.id || '';
      if (swarmId) qs.set('swarmId', swarmId);
    }
    if (window.sidecar?.conversationId) qs.set('conversationId', window.sidecar.conversationId);
    if (ui.workspaceUri) qs.set('workspaceUri', ui.workspaceUri);
    if (ui.workspaceUris.length > 1) qs.set('workspaceUris', JSON.stringify(ui.workspaceUris));

    const res = await apiFetch(`/api/settings?${qs.toString()}`);
    const payload = await res.json();
    ui.settingsPollErrorShown = false;
    if (!res.ok) {
      ui.lastSettings = {
        ok: false,
        projectUnknown: Boolean(payload?.projectUnknown),
        scopeConflict: Boolean(payload?.scopeConflict) || res.status === 403,
        status: res.status,
        error: payload?.error || `HTTP ${res.status}`,
      };
    } else {
      ui.lastSettings = payload;
    }
    if (typeof renderSettings === 'function') renderSettings();
  } catch (err) {
    if (!ui.settingsPollErrorShown) {
      ui.settingsPollErrorShown = true;
      showToast(`Settings poll error: ${err.message}`, true);
    }
  }
}

async function pollAll() {
  await pollState();
  if (ui.activeView === 'scorecard') {
    await pollScorecard();
  } else if (ui.activeView === 'settings') {
    await pollSettings();
  } else if (ui.activeView === 'wave-review') {
    await pollWaveReview({ force: true });
  }
}

setInterval(() => {
  // A redraw would replace the buttons held for an action that is still in flight.
  if (ui.inFlightActions?.size > 0 || ui.settingsDraft?.saving) return;
  if (!(ui.demoMode && ui.demoWalk)) void pollState();
  if (ui.activeView === 'scorecard') {
    void pollScorecard();
  } else if (ui.activeView === 'settings') {
    void pollSettings();
  } else if (ui.activeView === 'wave-review') {
    maybeRefreshWaveReview();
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
