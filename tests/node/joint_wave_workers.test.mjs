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
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { buildFullState, computeScorecard, executeOperatorAction } from '../../sidecars/board/main.mjs';
import { readLocalRepoMetadataSync } from '../../sidecars/board/lib/discovery.mjs';

const NOW = Date.parse('2026-11-20T12:00:00Z');
const SLUG = 'acme-org/widget-api';
const members = {
  'dev-42': {}, 'joint-rev-w7': { wake_mode: 'working' }, 'joint-fix-w7': {}, 'joint-rev-w6': { killed: true },
};
function boardState(swarm = {}, text = '@joint-rev-w7 Wave 7 covers tickets #42 and #43. Check their interaction.') {
  const issues = Object.fromEntries([7, 42, 43].map((number) => [number, { number, title: `Task ${number}`, state: 'OPEN' }]));
  return buildFullState({}, {
    swarm: { id: 'wave-joint-test', isLocalBoard: false, title: 'Joint check', members, ...swarm },
    repo: { repoSlug: SLUG, webBaseUrl: `https://github.com/${SLUG}` },
    issues,
    boardMsgs: [{ seq: 1, agent: 'coordinator', kind: 'brief', text }],
    prs: [], prsUpdatedAt: NOW, quotaPools: [],
  }, { nowMs: NOW });
}

test('the board lists only live joint workers by wave', () => {
  assert.deepEqual(boardState().waveWorkers?.map(({ name, wave, state }) => [name, wave, state]), [
    ['joint-rev-w7', 7, 'working'], ['joint-fix-w7', 7, 'waiting'],
  ]);
});

test('a joint brief does not make a bundle or attach a wave worker to a ticket', () => {
  const { tickets } = boardState();
  assert.deepEqual(tickets.map((t) => t.issue), [42]);
  assert.deepEqual(tickets[0].workers.map((w) => w.name), ['dev-42']);
});

test('a tag-first joint brief does not make ticket cards', () => {
  const swarm = { isLocalBoard: true, members: { 'joint-rev-w7': {} } };
  const { tickets } = boardState(swarm, '[#42] [#43] @joint-rev-w7 Check the interaction.');
  assert.deepEqual(tickets.map((t) => t.issue), []);
});

test('an archived swarm does not show unreaped joint workers as live', () => {
  assert.equal(boardState({ isArchived: true }).waveWorkers, undefined);
});

test('the board shows joint workers without opening quota details', () => {
  const source = readFileSync(new URL('../../sidecars/board/ui/helpers.js', import.meta.url), 'utf8');
  const strip = { innerHTML: '', querySelector: () => null, querySelectorAll: () => [] };
  const eventTarget = { addEventListener() {} };
  runInNewContext(`${source}\nrenderTelemetryStrip(state);`, {
    state: boardState(), URLSearchParams,
    window: { ...eventTarget, location: { search: '' } },
    document: { ...eventTarget, documentElement: eventTarget, getElementById: () => strip },
  });
  assert.match(strip.innerHTML, /Wave 7 joint review/);
  assert.match(strip.innerHTML, /Wave 7 joint fix/);
});

function tokenRecord(issue, workerTokenUsage) {
  return { issue, repoSlug: SLUG, gate: 6, merged: true, updatedAtMs: NOW, workerTokenUsage };
}

test('Scorecard accepts joint names in already attributed token records', () => {
  const entries = [['dev-42', 5], ['test-rev-42', 7], ['adv-rev-42', 11],
    ['joint-fix-w7', 13], ['joint-rev-w7', 17], ['joint-rev-wip', 99]];
  const usage = Object.fromEntries(entries.map(([name, input_tokens]) => [name, { input_tokens }]));
  const { byRole } = computeScorecard([tokenRecord(42, usage)]).kpis.tokens;
  assert.equal(byRole.developer.uncached_tokens, 18);
  assert.equal(byRole.testReviewer.uncached_tokens, 7);
  assert.equal(byRole.codeReviewer.uncached_tokens, 28);
});

test('a shared joint reviewer does not combine unrelated merged units', () => {
  const conversationId = 'joint-review-conversation';
  const usage = { [conversationId]: { name: 'joint-rev-w7', role: 'code_reviewer', conversationId, input_tokens: 17 } };
  const { tokens } = computeScorecard([42, 43].map((issue) => tokenRecord(issue, usage))).kpis;
  assert.equal(tokens.mergedUnitCount, 2);
  assert.equal(tokens.byRole.codeReviewer.unitCount, 2);
});


test('the board refuses a Fast-Drain batch in together mode', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'coord-wave-drain-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, '.agents', 'coordinator');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'coordinator.json'), JSON.stringify({
    auto_merge: true, overlapping_tickets: 'together',
  }));
  const result = await executeOperatorAction({ action: 'drain_ready_prs' }, {
    snap: { repo: readLocalRepoMetadataSync(root), swarm: { id: '01234567-abcd' } },
    sendToConversation: () => assert.fail('Must not send a batch merge instruction'),
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /one at a time/);
});
