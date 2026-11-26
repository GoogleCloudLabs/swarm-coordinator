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


// Model families. A model name is put in a family by its vendor first and by a tier or
// model word only when it names no vendor. An inherited or automatic model setting says
// nothing about the model that ran, so its family is unknown. A history row keeps the
// family it first knew.

import './_isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BOARD_DIR = path.join(REPO_ROOT, 'sidecars', 'board');
const board = await import(path.join(BOARD_DIR, 'main.mjs'));
const { classifyModelFamily, resolveModelFamily, coarseModelFamily, LedgerStore, computeScorecard } = board;

const SLUG = 'acme-org/widget-api';
const T0 = Date.parse('2026-11-03T09:00:00Z');

test('a name holding a vendor and a tier word resolves by its vendor', () => {
  const cases = [
    // [name, family, coarse family]
    ['gpt-9-pro', 'OpenAI', 'OpenAI'],
    ['openai-o3-pro-high', 'OpenAI', 'OpenAI'],
    ['gpt-9-flash', 'OpenAI', 'OpenAI'],
    ['GPT 9 Ultra', 'OpenAI', 'OpenAI'],
    ['claude-flash-3', 'Claude', 'Claude'],
    ['anthropic-pro-tier', 'Claude', 'Claude'],
    ['gemini-9-pro-high', 'Gemini Pro', 'Gemini'],
    ['gemini-9-flash', 'Gemini Flash', 'Gemini'],
    ['google-ultra-2', 'Gemini Pro', 'Gemini'],
    ['gemini-9-opus-tuned', 'Gemini Pro', 'Gemini'],
  ];
  for (const [name, family, coarse] of cases) {
    assert.equal(classifyModelFamily(name).family, family, name);
    assert.equal(resolveModelFamily(name), family, name);
    assert.equal(coarseModelFamily(name), coarse, name);
  }
});

test('a name with no vendor word resolves by its model or tier word', () => {
  const cases = [
    ['opus-9-high', 'Claude', 'anthropic'],
    ['sonnet-9', 'Claude', 'anthropic'],
    ['haiku-9', 'Claude', 'anthropic'],
    ['flash-next', 'Gemini Flash', 'google'],
    ['9.1-pro-high', 'Gemini Pro', 'google'],
    ['ultra-2', 'Gemini Pro', 'google'],
  ];
  for (const [name, family, vendor] of cases) {
    const got = classifyModelFamily(name);
    assert.deepEqual([got.family, got.vendor], [family, vendor], name);
  }
  // "pro" inside another word is not a tier word.
  for (const name of ['provider-x', 'prototype-7', 'zephyr-l-high']) {
    const got = classifyModelFamily(name);
    assert.equal(got.vendor, 'other', name);
    assert.equal(got.family, name, name);
    assert.equal(coarseModelFamily(name), name, name);
  }
});

test('an inherited or automatic model setting is unknown, never a guess', () => {
  // The catalog lists the host default under a family; that is the host's guess.
  const catalog = [
    { slug: 'auto', label: 'Host Default (auto)', family: 'Gemini Pro' },
    { slug: 'zephyr-l-high', label: 'Zephyr L', family: 'Gemini Pro' },
  ];
  for (const name of ['auto', 'AUTO', 'automatic', 'inherit', 'Inherited', 'default', 'unknown', '', null, undefined, 'Host Default (auto)']) {
    for (const models of [null, [], catalog]) {
      assert.equal(resolveModelFamily(name, models), 'Unknown', `resolve ${JSON.stringify(name)}`);
      assert.equal(coarseModelFamily(name, models), 'Unknown', `coarse ${JSON.stringify(name)}`);
    }
  }
  // A real name is still looked up in the catalog.
  assert.equal(resolveModelFamily('zephyr-l-high', catalog), 'Gemini Pro');
  assert.equal(coarseModelFamily('zephyr-l-high', catalog), 'Gemini');
});

function withStore(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-families-'));
  try {
    return fn(new LedgerStore({ ledgerPath: path.join(dir, 'ledger.jsonl') }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// One snapshot of ticket 5 with the given workers; returns its saved row.
function snap(store, minute, workers, catalogModels = []) {
  store.recordSnapshot({
    repoSlug: SLUG,
    nowMs: T0 + minute * 60_000,
    catalogModels,
    tickets: [{ issue: 5, title: 'Ticket 5', gate: 4, workers }],
  });
  return store.getTicketRecords({ repoSlug: SLUG }).find((r) => r.issue === 5);
}
const dev = (model, modelFamily) => ({ kind: 'dev', name: 'dev-5', model, modelFamily });
const adv = (model, modelFamily) => ({ kind: 'adv-rev', name: 'adv-rev-5', model, modelFamily });

test('a history row keeps the family it first knew, and the model that gave it', () => {
  withStore((store) => {
    let row = snap(store, 0, [dev('opus-9-high', 'Claude'), adv('gemini-9-pro-high', 'Gemini Pro')]);
    assert.deepEqual([row.devFamily, row.devModel], ['Claude', 'opus-9-high']);
    assert.deepEqual([row.advFamily, row.advModel], ['Gemini Pro', 'gemini-9-pro-high']);

    // The worker is later seen on an automatic setting: nothing is lost.
    row = snap(store, 10, [dev('auto', 'Unknown'), adv('inherit', 'Unknown')]);
    assert.deepEqual([row.devFamily, row.devModel], ['Claude', 'opus-9-high']);
    assert.deepEqual([row.advFamily, row.advModel], ['Gemini Pro', 'gemini-9-pro-high']);

    // A later worker on another model does not rewrite what was first known.
    row = snap(store, 20, [dev('gemini-9-flash', 'Gemini Flash'), adv('opus-9-high', 'Claude')]);
    assert.deepEqual([row.devFamily, row.devModel], ['Claude', 'opus-9-high']);
    assert.deepEqual([row.advFamily, row.advModel], ['Gemini Pro', 'gemini-9-pro-high']);

    // No worker on the card at all.
    row = snap(store, 30, []);
    assert.deepEqual([row.devFamily, row.advFamily], ['Claude', 'Gemini Pro']);
  });
});

test('a row that knew no family takes the first one that becomes known', () => {
  withStore((store) => {
    let row = snap(store, 0, [dev('auto', 'Unknown')]);
    assert.equal(row.devFamily, 'Unknown');
    assert.equal(row.advFamily, 'Unknown');
    row = snap(store, 10, [dev('gemini-9-pro-high', 'Gemini Pro'), adv('auto')]);
    assert.deepEqual([row.devFamily, row.devModel], ['Gemini Pro', 'gemini-9-pro-high']);
    assert.equal(row.advFamily, 'Unknown');
    row = snap(store, 20, [dev('opus-9-high', 'Claude'), adv('opus-9-high')]);
    assert.deepEqual([row.devFamily, row.devModel], ['Gemini Pro', 'gemini-9-pro-high']);
    assert.deepEqual([row.advFamily, row.advModel], ['Claude', 'opus-9-high']);
  });
});

test('a row saved under a raw model name takes its family once the catalog knows the name', () => {
  withStore((store) => {
    // The catalog was not loaded yet: the row holds the raw name.
    let row = snap(store, 0, [dev('zephyr-l-high', 'zephyr-l-high')]);
    assert.equal(row.devFamily, 'zephyr-l-high');
    const catalog = [{ slug: 'zephyr-l-high', label: 'Zephyr L', family: 'Gemini Pro' }];
    row = snap(store, 10, [dev('zephyr-l-high', 'Gemini Pro')], catalog);
    assert.deepEqual([row.devFamily, row.devModel], ['Gemini Pro', 'zephyr-l-high']);
    // And keeps it when the catalog is missing again.
    row = snap(store, 20, [dev('zephyr-l-high', 'zephyr-l-high')]);
    assert.equal(row.devFamily, 'Gemini Pro');
  });
});

function row(issue, extra = {}) {
  return {
    key: `${SLUG}#${issue}`,
    repoSlug: SLUG,
    issue,
    title: `Ticket ${issue}`,
    gate: 6,
    merged: true,
    prNumber: 1000 + issue,
    updatedAtMs: T0 + issue * 60_000,
    ...extra,
  };
}

test('the Scorecard groups rows saved under an automatic setting as unknown and resolves raw names', () => {
  const catalog = [
    { slug: 'auto', label: 'Host Default (auto)', family: 'Gemini Pro' },
    { slug: 'zephyr-l-high', label: 'Zephyr L', family: 'Gemini Pro' },
  ];
  const rows = [
    row(1, { devFamily: 'auto', devModel: 'auto', advFamily: 'auto', advModel: 'auto' }),
    row(2, { devFamily: 'Unknown', devModel: '', advFamily: 'Unknown', advModel: '' }),
    row(3, { devFamily: 'inherit', devModel: 'inherit', advFamily: 'Claude', advModel: 'opus-9-high' }),
    // Saved before the catalog knew the name.
    row(4, { devFamily: 'zephyr-l-high', devModel: 'zephyr-l-high', advFamily: 'Claude', advModel: 'opus-9-high' }),
    row(5, { devFamily: 'Gemini Pro', devModel: 'zephyr-l-high', advFamily: 'Claude', advModel: 'opus-9-high' }),
    // A stored family that says nothing, with a model that does.
    row(6, { devFamily: 'Unknown', devModel: 'opus-9-high', advFamily: '', advModel: 'gemini-9-pro-high' }),
  ];
  const sc = computeScorecard(rows, { repoSlug: SLUG, catalogModels: catalog });
  assert.deepEqual(
    Object.fromEntries(sc.byModelFamily.map((f) => [f.family, f.tickets])),
    { Unknown: 3, 'Gemini Pro': 2, Claude: 1 }
  );
  assert.deepEqual(
    Object.fromEntries(sc.byModelPairing.map((p) => [`${p.devFamily} > ${p.advFamily}`, p.tickets])),
    { 'Unknown > Unknown': 2, 'Unknown > Claude': 1, 'Gemini > Claude': 2, 'Claude > Gemini': 1 }
  );
  // Without a catalog the raw name stays a family of its own; it is not guessed.
  const bare = computeScorecard(rows, { repoSlug: SLUG });
  assert.deepEqual(
    Object.fromEntries(bare.byModelFamily.map((f) => [f.family, f.tickets])),
    { Unknown: 3, 'zephyr-l-high': 1, 'Gemini Pro': 1, Claude: 1 }
  );
});
