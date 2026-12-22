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

// Board UI Project Settings view rendering, draft preservation, validation, and Cross-Model sync.

function formatSettingDraftValue(field) {
  const val = field?.value;
  if (field?.type === 'boolean') return Boolean(val);
  if (
    field?.type === 'string_array' ||
    field?.type === 'nullable_string_array' ||
    field?.type === 'int_array' ||
    field?.type === 'string_map' ||
    field?.type === 'nit_map' ||
    field?.type === 'model_tiers_map'
  ) {
    if (val === null || val === undefined) return '';
    return JSON.stringify(val, null, 2);
  }
  if (val === null || val === undefined) return '';
  return String(val);
}

function parseSettingDraftValue(field, rawDraft) {
  const type = field?.type;
  if (type === 'boolean') return { ok: true, value: Boolean(rawDraft) };
  if (type === 'enum') return { ok: true, value: String(rawDraft ?? '').trim() };
  if (type === 'number') {
    const trimmed = String(rawDraft ?? '').trim();
    if (!trimmed && field.nullable) return { ok: true, value: null };
    if (!trimmed) return { ok: false, error: 'Must be a valid number.' };
    if (!/^-?\d+(?:\.\d+)?$/.test(trimmed)) return { ok: true, value: trimmed };
    return { ok: true, value: Number(trimmed) };
  }
  if (type === 'max_parallel_gates') {
    const trimmed = String(rawDraft ?? '').trim();
    if (!trimmed) return { ok: true, value: null };
    if (trimmed.toLowerCase() === 'auto') return { ok: true, value: 'auto' };
    if (/^-?\d+$/.test(trimmed)) return { ok: true, value: Number(trimmed) };
    return { ok: true, value: trimmed };
  }
  if (type === 'string') return { ok: true, value: String(rawDraft ?? '') };
  if (type === 'nullable_string') {
    const trimmed = String(rawDraft ?? '').trim();
    return { ok: true, value: trimmed === '' ? null : String(rawDraft ?? '') };
  }
  if (type === 'path') {
    const trimmed = String(rawDraft ?? '').trim();
    if (field.nullable && trimmed === '') return { ok: true, value: null };
    return { ok: true, value: String(rawDraft ?? '') };
  }
  if (type === 'string_array' || type === 'nullable_string_array') {
    const trimmed = String(rawDraft ?? '').trim();
    if (field.nullable && (trimmed === '' || trimmed === 'null')) return { ok: true, value: null };
    if (trimmed === '') return { ok: true, value: [] };
    if (trimmed.startsWith('[')) {
      try {
        return { ok: true, value: JSON.parse(trimmed) };
      } catch {
        return { ok: false, error: 'Invalid JSON array syntax.' };
      }
    }
    return {
      ok: true,
      value: trimmed
        .split(/[\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean),
    };
  }
  if (type === 'int_array') {
    const trimmed = String(rawDraft ?? '').trim();
    if (trimmed === '') return { ok: true, value: [] };
    if (trimmed.startsWith('[')) {
      try {
        return { ok: true, value: JSON.parse(trimmed) };
      } catch {
        return { ok: false, error: 'Invalid JSON integer array syntax.' };
      }
    }
    return {
      ok: true,
      value: trimmed
        .split(/[\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => (/^-?\d+$/.test(s) ? Number(s) : s)),
    };
  }
  if (type === 'string_map' || type === 'nit_map' || type === 'model_tiers_map') {
    const trimmed = String(rawDraft ?? '').trim();
    try {
      return { ok: true, value: JSON.parse(trimmed || '{}') };
    } catch {
      return { ok: false, error: 'Invalid JSON object syntax.' };
    }
  }
  return { ok: true, value: rawDraft };
}

function syncSettingsCrossFamilyFromState(data = ui.lastData) {
  if (!ui.lastSettings || ui.lastSettings.ok === false || !Array.isArray(ui.lastSettings.fields)) {
    return;
  }
  if (
    !ui.demoMode &&
    data?.activeRepoRoot &&
    ui.lastSettings.repoRoot &&
    data.activeRepoRoot !== ui.lastSettings.repoRoot
  ) {
    return;
  }
  if (ui.settingsDraft?.dirtyKeys?.has('cross_family_review')) return;
  const enabled = ui.demoMode
    ? Boolean(ui.demoCrossFamily)
    : data?.repo?.crossFamilyReview !== false;
  const field = ui.lastSettings.fields.find((f) => f.key === 'cross_family_review');
  if (!field || field.value === enabled) return;
  field.value = enabled;
  if (ui.settingsDraft?.values) {
    ui.settingsDraft.values.cross_family_review = enabled;
  }
  if (ui.activeView === 'settings') renderSettings();
}

function applyCrossModelSyncFromSettings(payload) {
  const cfField = Array.isArray(payload?.fields)
    ? payload.fields.find((f) => f.key === 'cross_family_review')
    : null;
  if (!cfField) return;
  const enabled = Boolean(cfField.value);
  if (ui.demoMode) {
    ui.demoCrossFamily = enabled;
  }
  if (ui.lastData?.repo) {
    ui.lastData.repo.crossFamilyReview = enabled;
  }
  syncCrossModelButtonState(ui.lastData);
}

function settingsRequestScope() {
  return {
    swarmId: ui.selectedSwarmId || ui.lastData?.swarm?.id || '',
    conversationId: window.sidecar?.conversationId || '',
    workspaceUri: ui.workspaceUri || '',
    workspaceUris: Array.isArray(ui.workspaceUris) ? ui.workspaceUris : [],
    demo: Boolean(ui.demoMode),
  };
}

function renderSettingControlHtml(field, draftVal, disabled) {
  const key = field.key;
  const disAttr = disabled ? ' disabled' : '';
  if (field.type === 'boolean') {
    const checked = Boolean(draftVal);
    return `
      <label class="setting-toggle-label">
        <input type="checkbox" data-setting-input="${esc(key)}"${checked ? ' checked' : ''}${disAttr} />
        <span data-setting-toggle-text="${esc(key)}">${checked ? 'Enabled (true)' : 'Disabled (false)'}</span>
      </label>
    `;
  }
  if (field.type === 'enum') {
    const cur = String(draftVal ?? '');
    const opts = (field.options || [])
      .map(
        (opt) =>
          `<option value="${esc(opt)}"${cur === opt ? ' selected' : ''}>${esc(opt)}</option>`
      )
      .join('');
    return `<select class="select-compact setting-input-select" data-setting-input="${esc(key)}"${disAttr}>${opts}</select>`;
  }
  if (
    field.type === 'string_array' ||
    field.type === 'nullable_string_array' ||
    field.type === 'int_array' ||
    field.type === 'string_map' ||
    field.type === 'nit_map' ||
    field.type === 'model_tiers_map'
  ) {
    return `<textarea class="input-text mono setting-textarea" rows="3" data-setting-input="${esc(key)}"${disAttr}>${esc(
      String(draftVal ?? '')
    )}</textarea>`;
  }
  const placeholder =
    field.nullable || field.type === 'max_parallel_gates' ? 'null (default)' : '';
  return `<input type="text" class="input-text mono setting-input" data-setting-input="${esc(
    key
  )}" value="${esc(String(draftVal ?? ''))}" placeholder="${esc(placeholder)}"${disAttr} />`;
}

function settingsTargetNoteInnerHtml(saveTarget) {
  return saveTarget === 'repo'
    ? '⚠ Repo config edits tracked <span class="mono">.agents/coordinator/coordinator.json</span> (shared via git).'
    : 'Saves to gitignored <span class="mono">.agents/coordinator/coordinator.local.json</span> (keeps git clean).';
}

function settingsWarningsInnerHtml(warnings) {
  return (Array.isArray(warnings) ? warnings : [])
    .map((w) => `<div>⚠ ${esc(w.message || '')}</div>`)
    .join('');
}

function syncSettingsToolbarAndAlerts(
  root,
  data,
  draft,
  { controlsDisabled, localOverrideCount, dirtyCount, saveTarget }
) {
  root.querySelectorAll('[data-setting-target-opt]').forEach((optEl) => {
    const t = optEl.getAttribute('data-setting-target-opt');
    optEl.classList.toggle('is-active', t === saveTarget);
  });
  root.querySelectorAll('[data-setting-target]').forEach((radio) => {
    const t = radio.getAttribute('data-setting-target');
    radio.checked = t === saveTarget;
    radio.disabled = controlsDisabled;
  });

  const targetNoteEl = root.querySelector('[data-settings-target-note="1"]');
  if (targetNoteEl && targetNoteEl.getAttribute('data-settings-target-note-mode') !== saveTarget) {
    targetNoteEl.setAttribute('data-settings-target-note-mode', saveTarget);
    targetNoteEl.classList.toggle('is-repo', saveTarget === 'repo');
    targetNoteEl.innerHTML = settingsTargetNoteInnerHtml(saveTarget);
  }

  const resetAllBtn = root.querySelector('[data-settings-reset-all="1"]');
  if (resetAllBtn) {
    resetAllBtn.disabled = controlsDisabled || localOverrideCount === 0;
    resetAllBtn.textContent = `Reset all local (${localOverrideCount})`;
  }

  const saveBtn = root.querySelector('[data-settings-save="1"]');
  if (saveBtn) {
    saveBtn.disabled = controlsDisabled;
    saveBtn.textContent = draft.saving
      ? 'Saving…'
      : dirtyCount > 0
      ? `Save (${dirtyCount})`
      : 'Save Changes';
  }

  const warnings = Array.isArray(data.warnings) ? data.warnings : [];
  const warningsEl = root.querySelector('[data-settings-warnings="1"]');
  if (warningsEl) {
    const sig = JSON.stringify(warnings.map((w) => w?.message || ''));
    warningsEl.classList.toggle('hidden', warnings.length === 0);
    if (warningsEl.dataset?.warningsSig !== sig) {
      warningsEl.innerHTML = settingsWarningsInnerHtml(warnings);
      if (warningsEl.dataset) warningsEl.dataset.warningsSig = sig;
    }
  }

  const globalErrEl = root.querySelector('[data-settings-global-error="1"]');
  if (globalErrEl) {
    globalErrEl.classList.toggle('hidden', !draft.globalError);
    globalErrEl.textContent = draft.globalError || '';
  }
}

function patchSettingsView(root, data, draft, fields, { controlsDisabled, localOverrideCount, dirtyCount, saveTarget }) {
  syncSettingsToolbarAndAlerts(root, data, draft, {
    controlsDisabled,
    localOverrideCount,
    dirtyCount,
    saveTarget,
  });

  const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
  for (const field of fields) {
    const key = field.key;
    const isDirty = draft.dirtyKeys.has(key);
    const errMsg = draft.errors?.[key] || '';

    const rowEl = root.querySelector(`[data-setting-row="${key}"]`);
    if (rowEl) {
      rowEl.classList.toggle('is-dirty', isDirty);
      rowEl.classList.toggle('has-error', Boolean(errMsg));
    }

    const badgeEl = root.querySelector(`[data-setting-badge="${key}"]`);
    if (badgeEl) {
      badgeEl.className = `pill setting-source-badge is-${field.source}`;
      badgeEl.setAttribute('data-setting-source', field.source);
      badgeEl.textContent = field.source;
    }

    const inputEl = root.querySelector(`[data-setting-input="${key}"]`);
    if (inputEl) {
      inputEl.disabled = controlsDisabled;
      if (!isDirty && activeEl !== inputEl) {
        const val = Object.hasOwn(draft.values, key)
          ? draft.values[key]
          : formatSettingDraftValue(field);
        if (field.type === 'boolean') {
          const checked = Boolean(val);
          inputEl.checked = checked;
          const toggleTextEl = root.querySelector(`[data-setting-toggle-text="${key}"]`);
          if (toggleTextEl) {
            toggleTextEl.textContent = checked ? 'Enabled (true)' : 'Disabled (false)';
          }
        } else {
          inputEl.value = String(val ?? '');
        }
      }
    }

    const resetEl = root.querySelector(`[data-setting-reset="${key}"]`);
    if (resetEl) {
      resetEl.disabled = controlsDisabled || !field.hasLocalOverride;
    }

    const errEl = root.querySelector(`[data-setting-error="${key}"]`);
    if (errEl) {
      errEl.classList.toggle('hidden', !errMsg);
      errEl.textContent = errMsg;
    }
  }

  syncBoardInterfacePrefs(root);
}

function renderBoardInterfacePrefsHtml() {
  const showDemo = Boolean(ui.showDemoToggle);
  return `
    <section class="settings-section" data-settings-section="board-interface">
      <div class="settings-section-head">
        <h3>Board Interface</h3>
        <p>Local browser preferences for this board UI. Saved immediately on this machine.</p>
      </div>
      <div class="settings-rows">
        <div class="setting-row" data-ui-pref-row="showDemoToggle">
          <div class="setting-meta">
            <div class="setting-title-line">
              <span class="setting-label">Show Demo Mode switch in toolbar</span>
              <span class="pill setting-source-badge is-local">browser</span>
            </div>
            <div class="setting-desc">Display the Demo Mode button in the top toolbar. Turning this off exits Demo Mode if active; opening the board with ?demo=1 still works.</div>
          </div>
          <div class="setting-control-col">
            <div class="setting-control-row">
              <label class="setting-toggle">
                <input type="checkbox" data-ui-pref="showDemoToggle"${showDemo ? ' checked' : ''} />
                <span data-ui-pref-toggle-text="showDemoToggle">${showDemo ? 'Shown' : 'Hidden'}</span>
              </label>
            </div>
          </div>
        </div>
      </div>
    </section>
  `;
}

function syncBoardInterfacePrefs(root) {
  if (!root || typeof root.querySelector !== 'function') return;
  const chk = root.querySelector('[data-ui-pref="showDemoToggle"]');
  if (chk) chk.checked = Boolean(ui.showDemoToggle);
  const txt = root.querySelector('[data-ui-pref-toggle-text="showDemoToggle"]');
  if (txt) txt.textContent = ui.showDemoToggle ? 'Shown' : 'Hidden';
}

function wireBoardInterfacePrefs(root) {
  if (!root || typeof root.querySelector !== 'function') return;
  const chk = root.querySelector('[data-ui-pref="showDemoToggle"]');
  if (!chk) return;
  chk.addEventListener('change', (ev) => {
    const nextVal = Boolean(ev?.target?.checked ?? chk.checked);
    const res =
      typeof setShowDemoTogglePref === 'function'
        ? setShowDemoTogglePref(nextVal)
        : { showDemoToggle: nextVal, exitedDemo: false };
    syncBoardInterfacePrefs(root);
    if (typeof showToast === 'function') {
      showToast(
        res.exitedDemo
          ? 'Demo Mode switch hidden in toolbar. Exited Demo Mode.'
          : res.showDemoToggle
          ? 'Demo Mode switch shown in toolbar.'
          : 'Demo Mode switch hidden in toolbar.'
      );
    }
  });
}

function renderSettings() {
  const root = document.getElementById('settings-root');
  if (!root || ui.activeView !== 'settings') return;
  const data = ui.lastSettings;
  if (!data) {
    if (root.dataset) root.dataset.settingsScopeKey = '';
    root.innerHTML = `<div class="empty-gate">Loading project configuration…</div>`;
    return;
  }
  if (data.ok === false) {
    if (root.dataset) root.dataset.settingsScopeKey = '';
    const heading = data.projectUnknown
      ? 'Project Unknown'
      : 'Settings Unavailable for Active Scope';
    const fallbackMsg = data.projectUnknown
      ? 'Open the board from a workspace folder or active swarm to view settings.'
      : 'The active board swarm and open workspace resolve to different projects, so settings are read-only.';
    root.innerHTML = `
      <div class="score-panel" data-settings-refusal="1">
        <h2>${esc(heading)}</h2>
        <p style="margin:0; color:var(--muted-foreground,#94a3b8)">${esc(
          data.error || fallbackMsg
        )}</p>
      </div>
      <div class="settings-sections" data-settings-ui-prefs-only="1">${renderBoardInterfacePrefsHtml()}</div>
    `;
    wireBoardInterfacePrefs(root);
    return;
  }

  const draft = ui.settingsDraft || {
    target: 'local',
    values: {},
    dirtyKeys: new Set(),
    errors: {},
    saving: false,
    globalError: '',
    repoRoot: '',
    demoMode: false,
  };
  ui.settingsDraft = draft;

  const currentScopeKey = String(data.repoRoot || '');
  const currentDemo = Boolean(data.demo);
  if (draft.repoRoot !== currentScopeKey || draft.demoMode !== currentDemo) {
    draft.values = {};
    draft.dirtyKeys = new Set();
    draft.errors = {};
    draft.globalError = '';
    draft.repoRoot = currentScopeKey;
    draft.demoMode = currentDemo;
  }

  const fields = Array.isArray(data.fields) ? data.fields : [];
  const fieldsByKey = new Map(fields.map((f) => [f.key, f]));
  for (const field of fields) {
    if (!draft.dirtyKeys.has(field.key)) {
      draft.values[field.key] = formatSettingDraftValue(field);
    }
  }

  const initialized = Boolean(data.initialized);
  const saveTarget = draft.target === 'repo' ? 'repo' : 'local';
  const localOverrideCount = fields.filter((f) => f.hasLocalOverride).length;
  const dirtyCount = draft.dirtyKeys.size;
  const controlsDisabled = !initialized || Boolean(draft.saving);
  const scopeKey = JSON.stringify([
    currentScopeKey,
    currentDemo,
    initialized,
    String(data.paths?.repoConfig || ''),
    String(data.paths?.localConfig || ''),
    fields.map((f) => f.key),
  ]);

  const hasMountedForm = Boolean(
    root.querySelector && root.querySelector('[data-settings-sections="1"]')
  );
  if (hasMountedForm && root.dataset?.settingsScopeKey === scopeKey) {
    patchSettingsView(root, data, draft, fields, {
      controlsDisabled,
      localOverrideCount,
      dirtyCount,
      saveTarget,
    });
    syncTooltipAtPointer();
    return;
  }

  const warnings = Array.isArray(data.warnings) ? data.warnings : [];
  const warningsSig = JSON.stringify(warnings.map((w) => w?.message || ''));
  const warningsHtml = `<div class="settings-alert is-warn${
    warnings.length > 0 ? '' : ' hidden'
  }" data-settings-warnings="1">${settingsWarningsInnerHtml(warnings)}</div>`;

  const uninitBannerHtml = !initialized
    ? `<div class="settings-alert is-readonly">
        <strong>Read-only mode: project is not initialized yet.</strong>
        <span>Run <code class="mono">coord_cli.py init</code> in <span class="mono">${esc(
          data.repoRoot || '.'
        )}</span> to create <span class="mono">.agents/coordinator/</span> before editing settings.</span>
      </div>`
    : '';

  const globalErrHtml = `<div class="settings-alert is-error${
    draft.globalError ? '' : ' hidden'
  }" data-settings-global-error="1">${esc(draft.globalError || '')}</div>`;

  const targetWarningHtml = `<div class="settings-target-note${
    saveTarget === 'repo' ? ' is-repo' : ''
  }" data-settings-target-note="1" data-settings-target-note-mode="${esc(
    saveTarget
  )}">${settingsTargetNoteInnerHtml(saveTarget)}</div>`;

  const sectionsHtml = (data.sections || [])
    .map((section) => {
      const rowsHtml = (section.keys || [])
        .map((key) => {
          const field = fieldsByKey.get(key);
          if (!field) return '';
          const val = Object.hasOwn(draft.values, key)
            ? draft.values[key]
            : formatSettingDraftValue(field);
          const errMsg = draft.errors?.[key] || '';
          const isDirty = draft.dirtyKeys.has(key);
          const resetDisabled = controlsDisabled || !field.hasLocalOverride;
          return `
            <div class="setting-row${isDirty ? ' is-dirty' : ''}${errMsg ? ' has-error' : ''}" data-setting-row="${esc(key)}">
              <div class="setting-meta">
                <div class="setting-title-line">
                  <span class="setting-label">${esc(field.label || key)}</span>
                  <code class="setting-key mono">${esc(key)}</code>
                  <span class="pill setting-source-badge is-${esc(field.source)}" data-setting-badge="${esc(
            key
          )}" data-setting-source="${esc(field.source)}">${esc(field.source)}</span>
                </div>
                <div class="setting-desc">${esc(field.description || '')}</div>
              </div>
              <div class="setting-control-col">
                <div class="setting-control-row">
                  ${renderSettingControlHtml(field, val, controlsDisabled)}
                  <button
                    type="button"
                    class="btn btn-xs btn-secondary"
                    data-setting-reset="${esc(key)}"${resetDisabled ? ' disabled' : ''}
                    ${tipAttr('Reset Local Override', 'Remove this key from coordinator.local.json and fall back to coordinator.json or defaults.')}
                  >Reset</button>
                </div>
                <div class="setting-field-error${errMsg ? '' : ' hidden'}" data-setting-error="${esc(
            key
          )}">${esc(errMsg)}</div>
              </div>
            </div>
          `;
        })
        .join('');
      return `
        <section class="settings-section" data-settings-section="${esc(section.id)}">
          <div class="settings-section-head">
            <h3>${esc(section.title)}</h3>
            <p>${esc(section.description || '')}</p>
          </div>
          <div class="settings-rows">${rowsHtml}</div>
        </section>
      `;
    })
    .join('');

  root.innerHTML = `
    <div class="settings-header-panel">
      <div>
        <h2>Project Configuration${data.demo ? ' · Demo Mode' : ''}</h2>
        <div class="settings-paths mono">
          <span>Repo: ${esc(data.paths?.repoConfig || '')}</span>
          <span>Local: ${esc(data.paths?.localConfig || '')}</span>
        </div>
      </div>
      <div class="settings-toolbar">
        <div class="settings-target-group" role="radiogroup" aria-label="Save target">
          <label class="settings-target-opt${saveTarget === 'local' ? ' is-active' : ''}" data-setting-target-opt="local">
            <input type="radio" name="settings-save-target" value="local" data-setting-target="local"${
              saveTarget === 'local' ? ' checked' : ''
            }${controlsDisabled ? ' disabled' : ''} />
            <span>Local override</span>
          </label>
          <label class="settings-target-opt${saveTarget === 'repo' ? ' is-active' : ''}" data-setting-target-opt="repo">
            <input type="radio" name="settings-save-target" value="repo" data-setting-target="repo"${
              saveTarget === 'repo' ? ' checked' : ''
            }${controlsDisabled ? ' disabled' : ''} />
            <span>Repo config</span>
          </label>
        </div>
        <button
          type="button"
          class="btn btn-secondary"
          data-settings-reset-all="1"${controlsDisabled || localOverrideCount === 0 ? ' disabled' : ''}
        >Reset all local (${localOverrideCount})</button>
        <button
          type="button"
          class="btn btn-primary"
          data-settings-save="1"${controlsDisabled ? ' disabled' : ''}
        >${draft.saving ? 'Saving…' : dirtyCount > 0 ? `Save (${dirtyCount})` : 'Save Changes'}</button>
      </div>
    </div>
    ${targetWarningHtml}
    ${uninitBannerHtml}
    ${warningsHtml}
    ${globalErrHtml}
    <div class="settings-sections" data-settings-sections="1">${sectionsHtml}${renderBoardInterfacePrefsHtml()}</div>
  `;

  wireBoardInterfacePrefs(root);

  if (root.dataset) root.dataset.settingsScopeKey = scopeKey;
  const mountedWarningsEl = root.querySelector('[data-settings-warnings="1"]');
  if (mountedWarningsEl?.dataset) mountedWarningsEl.dataset.warningsSig = warningsSig;

  root.querySelectorAll('[data-setting-target]').forEach((radio) => {
    radio.addEventListener('change', (ev) => {
      const nextTarget =
        ev?.target?.getAttribute?.('data-setting-target') || radio.getAttribute('data-setting-target') || 'local';
      draft.target = nextTarget === 'repo' ? 'repo' : 'local';
      renderSettings();
    });
  });

  root.querySelectorAll('[data-setting-input]').forEach((inputEl) => {
    const key = inputEl.getAttribute('data-setting-input');
    const field = fieldsByKey.get(key);
    if (!key || !field) return;
    const onEdit = (ev) => {
      const targetEl = ev?.target || inputEl;
      const nextVal = field.type === 'boolean' ? Boolean(targetEl.checked) : targetEl.value;
      draft.values[key] = nextVal;
      draft.dirtyKeys.add(key);
      if (draft.errors && Object.hasOwn(draft.errors, key)) {
        delete draft.errors[key];
      }
      draft.globalError = '';
      if (field.type === 'boolean') {
        const toggleTextEl = root.querySelector(`[data-setting-toggle-text="${key}"]`);
        if (toggleTextEl) {
          toggleTextEl.textContent = nextVal ? 'Enabled (true)' : 'Disabled (false)';
        }
      }
      const rowEl = root.querySelector(`[data-setting-row="${key}"]`);
      if (rowEl) {
        rowEl.classList.add('is-dirty');
        rowEl.classList.remove('has-error');
      }
      const errEl = root.querySelector(`[data-setting-error="${key}"]`);
      if (errEl) {
        errEl.classList.add('hidden');
        errEl.textContent = '';
      }
      const latestData = ui.lastSettings || data;
      const latestFields = Array.isArray(latestData.fields) ? latestData.fields : fields;
      syncSettingsToolbarAndAlerts(root, latestData, draft, {
        controlsDisabled: !Boolean(latestData.initialized) || Boolean(draft.saving),
        localOverrideCount: latestFields.filter((f) => f.hasLocalOverride).length,
        dirtyCount: draft.dirtyKeys.size,
        saveTarget: draft.target === 'repo' ? 'repo' : 'local',
      });
    };
    inputEl.addEventListener('input', onEdit);
    inputEl.addEventListener('change', onEdit);
  });

  root.querySelectorAll('[data-setting-reset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.getAttribute('data-setting-reset');
      if (key) void submitSettingsMutation({ resetKeys: [key] });
    });
  });

  root.querySelector('[data-settings-reset-all]')?.addEventListener('click', () => {
    void submitSettingsMutation({ resetAllLocal: true });
  });

  root.querySelector('[data-settings-save]')?.addEventListener('click', () => {
    const updates = {};
    const clientErrors = {};
    for (const key of draft.dirtyKeys) {
      const field = fieldsByKey.get(key);
      if (!field) continue;
      const parsed = parseSettingDraftValue(field, draft.values[key]);
      if (!parsed.ok) clientErrors[key] = parsed.error;
      else updates[key] = parsed.value;
    }
    if (Object.keys(clientErrors).length > 0) {
      draft.errors = { ...draft.errors, ...clientErrors };
      draft.globalError = 'Fix highlighted JSON or numeric fields before saving.';
      renderSettings();
      return;
    }
    if (Object.keys(updates).length === 0) {
      showToast('No unsaved setting changes.');
      return;
    }
    void submitSettingsMutation({ target: saveTarget, updates });
  });

  syncTooltipAtPointer();
}

async function submitSettingsMutation({
  target = 'local',
  updates = {},
  resetKeys = [],
  resetAllLocal = false,
} = {}) {
  const draft = ui.settingsDraft;
  if (!draft || draft.saving) return false;
  draft.saving = true;
  draft.globalError = '';
  renderSettings();

  try {
    const res = await apiFetch('/api/settings', {
      method: 'POST',
      body: JSON.stringify({
        ...settingsRequestScope(),
        target,
        updates,
        resetKeys,
        resetAllLocal,
      }),
    });
    const out = await res.json();
    if (!res.ok || out.ok === false) {
      draft.errors = out.errors && typeof out.errors === 'object' ? { ...out.errors } : {};
      draft.globalError = out.error || `Settings update failed (${res.status}).`;
      showToast(draft.globalError, true);
      return false;
    }

    ui.lastSettings = out;
    if (resetAllLocal) {
      draft.dirtyKeys.clear();
      draft.errors = {};
    } else {
      for (const k of [...Object.keys(updates), ...resetKeys]) {
        draft.dirtyKeys.delete(k);
        if (draft.errors) delete draft.errors[k];
      }
    }
    draft.globalError = '';
    applyCrossModelSyncFromSettings(out);
    showToast(out.message || 'Settings saved.');
    if (typeof pollAll === 'function') await pollAll();
    return true;
  } catch (err) {
    draft.globalError = `Settings save error: ${err?.message || err}`;
    showToast(draft.globalError, true);
    return false;
  } finally {
    draft.saving = false;
    renderSettings();
  }
}
