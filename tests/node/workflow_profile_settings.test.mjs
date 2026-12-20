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

// Issue #177 on the board: the workflow profile, review surface and structural gate
// settings appear in the Settings panel with the same defaults and checks as the CLI.

import './_isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const board = await import(path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs'));
const { validateSettingsPayload, SETTINGS_SCHEMA, DEFAULT_COORDINATOR_CONFIG } = board;

test('AC1: defaults and sections carry the six workflow settings', () => {
  assert.equal(DEFAULT_COORDINATOR_CONFIG.workflow_profile, 'traditional');
  assert.equal(DEFAULT_COORDINATOR_CONFIG.review_surface, 'github');
  assert.deepEqual(DEFAULT_COORDINATOR_CONFIG.protected_wiring_files, []);
  assert.equal(DEFAULT_COORDINATOR_CONFIG.max_unit_lines, null);
  assert.equal(DEFAULT_COORDINATOR_CONFIG.forbid_barrel_files, false);
  assert.equal(DEFAULT_COORDINATOR_CONFIG.require_agent_unit_headers, false);
  for (const key of ['workflow_profile', 'review_surface']) {
    assert.equal(SETTINGS_SCHEMA.fields[key]?.section, 'delivery', `${key} belongs in delivery`);
  }
  for (const key of [
    'protected_wiring_files',
    'max_unit_lines',
    'forbid_barrel_files',
    'require_agent_unit_headers',
  ]) {
    assert.equal(SETTINGS_SCHEMA.fields[key]?.section, 'gates', `${key} belongs in gates`);
  }
  assert.deepEqual(SETTINGS_SCHEMA.fields.workflow_profile.options, ['traditional', 'agent_optimized']);
  assert.deepEqual(SETTINGS_SCHEMA.fields.review_surface.options, ['github', 'coordinator_ui']);
});

test('AC3: workflow_profile and review_surface accept their options only', () => {
  const ok = validateSettingsPayload({ workflow_profile: ' Agent_Optimized ', review_surface: 'COORDINATOR_UI' });
  assert.equal(ok.ok, true);
  assert.equal(ok.normalized.workflow_profile, 'agent_optimized');
  assert.equal(ok.normalized.review_surface, 'coordinator_ui');
  for (const bad of ['turbo', '', null, 3]) {
    assert.equal(validateSettingsPayload({ workflow_profile: bad }).ok, false, JSON.stringify(bad));
    assert.equal(validateSettingsPayload({ review_surface: bad }).ok, false, JSON.stringify(bad));
  }
});

test('AC3: max_unit_lines accepts null or a positive integer', () => {
  for (const good of [null, 1, 150]) {
    const res = validateSettingsPayload({ max_unit_lines: good });
    assert.equal(res.ok, true, `expected ${JSON.stringify(good)} to be accepted`);
    assert.equal(res.normalized.max_unit_lines, good);
  }
  for (const bad of [0, -1, 1.5, '150', true]) {
    const res = validateSettingsPayload({ max_unit_lines: bad });
    assert.equal(res.ok, false, `expected ${JSON.stringify(bad)} to be rejected`);
    assert.ok(res.errors.max_unit_lines);
  }
});

test('AC3: protected_wiring_files is a list of paths and the flags are booleans', () => {
  const ok = validateSettingsPayload({
    protected_wiring_files: ['src/main.py', 'src/wiring/**'],
    forbid_barrel_files: true,
    require_agent_unit_headers: true,
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.normalized.protected_wiring_files, ['src/main.py', 'src/wiring/**']);
  assert.equal(validateSettingsPayload({ protected_wiring_files: 7 }).ok, false);
  for (const key of ['forbid_barrel_files', 'require_agent_unit_headers']) {
    assert.equal(validateSettingsPayload({ [key]: 'yes' }).ok, false, key);
  }
});

test('Level-2 agent-opt, unattended, and quota fallback settings carry defaults, sections, and validation parity', () => {
  assert.equal(DEFAULT_COORDINATOR_CONFIG.semantic_graph_path, '.agent/graph.json');
  assert.equal(DEFAULT_COORDINATOR_CONFIG.semantic_graph_check_cmd, null);
  assert.equal(DEFAULT_COORDINATOR_CONFIG.capsule_test_cmd, null);
  assert.equal(DEFAULT_COORDINATOR_CONFIG.unattended, false);
  assert.deepEqual(DEFAULT_COORDINATOR_CONFIG.quota_fallback_models, []);
  assert.equal(DEFAULT_COORDINATOR_CONFIG.quota_threshold_pct, null);

  for (const key of ['semantic_graph_path', 'semantic_graph_check_cmd', 'capsule_test_cmd']) {
    assert.equal(SETTINGS_SCHEMA.fields[key]?.section, 'gates', `${key} belongs in gates`);
  }
  for (const key of ['unattended', 'quota_fallback_models', 'quota_threshold_pct']) {
    assert.equal(SETTINGS_SCHEMA.fields[key]?.section, 'delivery', `${key} belongs in delivery`);
  }

  const ok = validateSettingsPayload({
    semantic_graph_path: './.agent/graph.index.json',
    semantic_graph_check_cmd: 'python3 scripts/check_graph.py',
    capsule_test_cmd: 'pytest {capsule}',
    unattended: true,
    quota_fallback_models: ['gemini-2.5-pro', 'claude-sonnet-4'],
    quota_threshold_pct: 20,
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.normalized.semantic_graph_path, '.agent/graph.index.json');
  assert.equal(ok.normalized.semantic_graph_check_cmd, 'python3 scripts/check_graph.py');
  assert.equal(ok.normalized.capsule_test_cmd, 'pytest {capsule}');
  assert.equal(ok.normalized.unattended, true);
  assert.deepEqual(ok.normalized.quota_fallback_models, ['gemini-2.5-pro', 'claude-sonnet-4']);
  assert.equal(ok.normalized.quota_threshold_pct, 20);

  for (const badPath of ['', '  ', null, '/abs/graph.json', '~/graph.json', '../graph.json', '.agent/dir/', 'a\\b.json']) {
    const res = validateSettingsPayload({ semantic_graph_path: badPath });
    assert.equal(res.ok, false, `expected semantic_graph_path=${JSON.stringify(badPath)} to be rejected`);
  }
  for (const badThreshold of [0, -5, 101, 15.5, '20', true]) {
    const res = validateSettingsPayload({ quota_threshold_pct: badThreshold });
    assert.equal(res.ok, false, `expected quota_threshold_pct=${JSON.stringify(badThreshold)} to be rejected`);
  }
  assert.equal(validateSettingsPayload({ quota_threshold_pct: null }).ok, true);
  assert.equal(validateSettingsPayload({ unattended: 'true' }).ok, false);
  assert.equal(validateSettingsPayload({ quota_fallback_models: 'gemini-2.5-pro' }).ok, false);
  assert.equal(validateSettingsPayload({ quota_fallback_models: [''] }).ok, false);
});
