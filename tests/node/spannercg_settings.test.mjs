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

// Issue #208 on the board: the optional SpannerCG settings appear in the Settings panel
// with the same defaults and checks as the CLI.

import './_isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const board = await import(path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs'));
const { validateSettingsPayload, SETTINGS_SCHEMA, DEFAULT_COORDINATOR_CONFIG } = board;

const KEYS = ['code_graph_backend', 'spannercg_repo_id', 'spannercg_affected_tests'];

test('AC7: defaults keep SpannerCG off and the three settings sit in the gates section', () => {
  for (const key of KEYS) {
    assert.ok(Object.hasOwn(DEFAULT_COORDINATOR_CONFIG, key), `${key} needs a default`);
    assert.equal(SETTINGS_SCHEMA.fields[key]?.section, 'gates', `${key} belongs in gates`);
    assert.ok(SETTINGS_SCHEMA.fields[key]?.description, `${key} needs a description`);
  }
  assert.equal(DEFAULT_COORDINATOR_CONFIG.code_graph_backend, 'auto');
  assert.equal(DEFAULT_COORDINATOR_CONFIG.spannercg_repo_id, null);
  assert.equal(DEFAULT_COORDINATOR_CONFIG.spannercg_affected_tests, false);
  assert.deepEqual(SETTINGS_SCHEMA.fields.code_graph_backend.options, ['auto', 'static', 'spannercg']);
});

test('AC7: code_graph_backend accepts its three options only', () => {
  for (const [raw, want] of [
    ['auto', 'auto'],
    ['static', 'static'],
    ['  SpannerCG ', 'spannercg'],
  ]) {
    const res = validateSettingsPayload({ code_graph_backend: raw });
    assert.equal(res.ok, true, `expected ${JSON.stringify(raw)} to be accepted`);
    assert.equal(res.normalized.code_graph_backend, want);
  }
  for (const bad of ['neo4j', '', null, 7, ['spannercg']]) {
    const res = validateSettingsPayload({ code_graph_backend: bad });
    assert.equal(res.ok, false, `expected ${JSON.stringify(bad)} to be rejected`);
    assert.ok(res.errors.code_graph_backend);
  }
});

test('AC7: spannercg_repo_id is null or a trimmed string', () => {
  for (const [raw, want] of [
    [null, null],
    ['  acme/widget-api  ', 'acme/widget-api'],
    ['widget-api-main', 'widget-api-main'],
  ]) {
    const res = validateSettingsPayload({ spannercg_repo_id: raw });
    assert.equal(res.ok, true, `expected ${JSON.stringify(raw)} to be accepted`);
    assert.equal(res.normalized.spannercg_repo_id, want);
  }
  for (const bad of [42, true, ['widget'], 'acme\nwidget', 'acme\u0000widget']) {
    const res = validateSettingsPayload({ spannercg_repo_id: bad });
    assert.equal(res.ok, false, `expected ${JSON.stringify(bad)} to be rejected`);
    assert.ok(res.errors.spannercg_repo_id);
  }
});

test('AC7: spannercg_affected_tests is a boolean', () => {
  for (const good of [true, false]) {
    const res = validateSettingsPayload({ spannercg_affected_tests: good });
    assert.equal(res.ok, true);
    assert.equal(res.normalized.spannercg_affected_tests, good);
  }
  for (const bad of ['yes', 1, null, 'true']) {
    const res = validateSettingsPayload({ spannercg_affected_tests: bad });
    assert.equal(res.ok, false, `expected ${JSON.stringify(bad)} to be rejected`);
    assert.ok(res.errors.spannercg_affected_tests);
  }
});
