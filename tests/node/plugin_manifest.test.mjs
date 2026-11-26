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

import './_isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');

test('plugin.json defines valid Apache-2.0 plugin metadata and existing logo', () => {
  const manifestPath = path.join(REPO_ROOT, 'plugin.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  // Only fields that hosts read: a strict host warns about any other.
  assert.equal(manifest.schemaVersion, undefined);
  assert.equal(manifest.title, undefined);
  assert.equal(manifest.name, 'swarm-coordinator');
  assert.equal(manifest.license, 'Apache-2.0');
  assert.ok(manifest.displayName && manifest.displayName.length > 0);
  assert.ok(manifest.description && manifest.description.length > 0);

  const logoPath = path.join(REPO_ROOT, manifest.logo);
  assert.ok(fs.existsSync(logoPath), `Expected logo file at ${logoPath}`);
});

test('skills/coordinator bundles valid SKILL.md, role playbooks, templates, and scripts', () => {
  const skillMdPath = path.join(REPO_ROOT, 'skills', 'coordinator', 'SKILL.md');
  assert.ok(fs.existsSync(skillMdPath), `Missing ${skillMdPath}`);
  const skillMd = fs.readFileSync(skillMdPath, 'utf8');
  assert.match(skillMd, /^---\nname:\s*coordinator\ndescription:\s*>-\n\s+Use when /);

  const expectedPaths = [
    'skills/coordinator/scripts/coord_cli.py',
    'skills/coordinator/scripts/best_of_plan_workflow.py',
    'skills/coordinator/scripts/ui_variants_workflow.py',
    'skills/coordinator/templates/coordinator.example.json',
    'skills/coordinator/templates/review-pitfalls.starter.md',
    'skills/coordinator/references/role-developer.md',
    'skills/coordinator/references/role-test-reviewer.md',
    'skills/coordinator/references/role-adversarial-reviewer.md',
    'skills/coordinator/references/role-pr-manager.md',
  ];
  for (const rel of expectedPaths) {
    const abs = path.join(REPO_ROOT, rel);
    assert.ok(fs.existsSync(abs), `Expected Phase 2 deliverable at ${rel}`);
  }
});

test('coordinator playbooks codify zero-quality-loss Gate 4 speedups (parallel CI+review, direct @adv-rev wakeup, receipt-aware tests)', () => {
  const skillMd = fs.readFileSync(
    path.join(REPO_ROOT, 'skills', 'coordinator', 'SKILL.md'),
    'utf8'
  );
  const devMd = fs.readFileSync(
    path.join(REPO_ROOT, 'skills', 'coordinator', 'references', 'role-developer.md'),
    'utf8'
  );
  const advMd = fs.readFileSync(
    path.join(REPO_ROOT, 'skills', 'coordinator', 'references', 'role-adversarial-reviewer.md'),
    'utf8'
  );

  assert.match(skillMd, /pending_checks/);
  assert.match(skillMd, /@adv-rev-<N>\s+@coordinator/);
  assert.match(devMd, /@adv-rev-<N>\s+@coordinator/);
  assert.match(advMd, /head_gate_receipt/);
});
