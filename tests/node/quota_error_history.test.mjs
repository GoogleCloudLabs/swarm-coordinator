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

// Acceptance tests for Issue #262: incremental full-transcript quota and capacity
// error counting, class splitting (429/503/other), conversation+step deduplication,
// partial-line and rotation recovery, backward compatibility, and cache bounds.

import './_isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const {
  readTranscriptQuotaErrors,
  readTranscriptTokenUsage,
  summarizeTranscript,
} = await import(path.join(REPO_ROOT, 'sidecars', 'board', 'lib', 'discovery.mjs'));
const { LedgerStore } = await import(path.join(REPO_ROOT, 'sidecars', 'board', 'lib', 'ledger.mjs'));

const SLUG = 'acme-org/widget-api';
const T0 = Date.parse('2026-12-23T04:00:00Z');

function makeTempDir(t, prefix = 'coord-quota-hist-') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeTranscript(appData, convId, lines, { trailingNewline = true } = {}) {
  const p = path.join(appData, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const text = lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n');
  fs.writeFileSync(p, trailingNewline ? `${text}\n` : text, 'utf-8');
  return p;
}

test('AC1 & AC2: counts error before 128 KiB tail, reads incrementally, and survives recovery and reaping', (t) => {
  const appData = makeTempDir(t);
  const convId = '11111111-1111-4111-8111-111111111111';
  const padding = 'x'.repeat(8000);
  const lines = [
    {
      step_index: 1,
      type: 'ERROR_MESSAGE',
      error: 'API error (attempt 1): HTTP 429 RESOURCE_EXHAUSTED',
      created_at: '2026-12-23T04:01:00Z',
    },
    { step_index: 2, type: 'PLANNER_RESPONSE', content: 'Recovered after retry', input_tokens: 100, output_tokens: 20, tool_calls: [] },
  ];
  for (let i = 3; i < 26; i++) {
    lines.push({ step_index: i, type: 'PLANNER_RESPONSE', content: `${i}:${padding}`, tool_calls: [] });
  }
  const p = writeTranscript(appData, convId, lines);
  assert.ok(fs.statSync(p).size > 150 * 1024, 'fixture must exceed 128 KiB tail');

  const tr1 = summarizeTranscript(appData, convId);
  assert.equal(tr1.quotaError, false, 'live tail quotaError stays false after recovery');
  assert.equal(tr1.quotaErrors.total, 1);
  assert.deepEqual(tr1.quotaErrors.byClass, { '429': 1, '503': 0, other: 0 });
  assert.equal(tr1.quotaErrors.steps.length, 1);
  assert.equal(tr1.quotaErrors.steps[0].retryAttempt, 1);
  assert.deepEqual(readTranscriptTokenUsage(p), {
    input_tokens: 100,
    output_tokens: 20,
    cache_read_tokens: 0,
    uncached_tokens: 120,
  });

  // Append a second 429 later and check incremental update without re-counting step 1.
  const line2 = JSON.stringify({
    step_index: 26,
    type: 'ERROR_MESSAGE',
    error: 'HTTP 429 exhausted your capacity',
    created_at: '2026-12-23T04:05:00Z',
  });
  fs.appendFileSync(p, `${line2}\n`, 'utf-8');
  const nextTime = new Date(Date.now() + 2000);
  fs.utimesSync(p, nextTime, nextTime);

  const tr2 = summarizeTranscript(appData, convId, { killed: true });
  assert.equal(tr2.quotaError, true);
  assert.equal(tr2.quotaErrors.total, 2);
  assert.deepEqual(tr2.quotaErrors.byClass, { '429': 2, '503': 0, other: 0 });

  // Cached killed transcript keeps historical count even if polled again.
  const trKilled = summarizeTranscript(appData, convId, { killed: true });
  assert.equal(trKilled.quotaErrors.total, 2);
});

test('AC3: classifies 429, 503, and other with numeric precedence and ignores tool stdout', (t) => {
  const appData = makeTempDir(t);
  const convId = '22222222-2222-4222-8222-222222222222';
  const p = writeTranscript(appData, convId, [
    { step_index: 0, type: 'ERROR_MESSAGE', error: 'HTTP 429: temporary UNAVAILABLE' },
    { step_index: 1, type: 'ERROR_MESSAGE', error: 'RESOURCE_EXHAUSTED: slow down' },
    { step_index: 2, type: 'ERROR_MESSAGE', error: 'HTTP 503: rate limit hint' },
    { step_index: 3, type: 'ERROR_MESSAGE', error: 'UNAVAILABLE: No capacity available' },
    { step_index: 4, type: 'ERROR_MESSAGE', error: 'quota bucket check failed' },
    { step_index: 5, type: 'RUN_COMMAND', status: 'ERROR', content: 'curl returned 429 RESOURCE_EXHAUSTED' },
    { step_index: 6, type: 'ERROR_MESSAGE', error: 'HTTP 400 invalid argument' },
  ]);

  const q = readTranscriptQuotaErrors(p);
  assert.equal(q.total, 5);
  assert.deepEqual(q.byClass, { '429': 2, '503': 2, other: 1 });
});

test('AC5: skips incomplete trailing JSON line until finished and resets on truncate or replace', (t) => {
  const appData = makeTempDir(t);
  const convId = '33333333-3333-4333-8333-333333333333';
  const full = JSON.stringify({ step_index: 1, type: 'ERROR_MESSAGE', error: 'HTTP 429' });
  const half = full.slice(0, 25);
  const p = writeTranscript(appData, convId, [half], { trailingNewline: false });

  const qPartial = readTranscriptQuotaErrors(p);
  assert.equal(qPartial.total, 0);

  fs.appendFileSync(p, full.slice(25), 'utf-8');
  const t1 = new Date(Date.now() + 2000);
  fs.utimesSync(p, t1, t1);
  const qNoNl = readTranscriptQuotaErrors(p);
  assert.equal(qNoNl.total, 1);

  fs.appendFileSync(p, '\n', 'utf-8');
  const t2 = new Date(Date.now() + 4000);
  fs.utimesSync(p, t2, t2);
  const qDone = readTranscriptQuotaErrors(p);
  assert.equal(qDone.total, 1, 'completing newline must not double-count');

  // Truncate and replace with a shorter file containing a single 503.
  writeTranscript(appData, convId, [{ step_index: 0, type: 'ERROR_MESSAGE', error: '503 overloaded' }]);
  const t3 = new Date(Date.now() + 6000);
  fs.utimesSync(p, t3, t3);
  const qReset = readTranscriptQuotaErrors(p);
  assert.equal(qReset.total, 1);
  assert.deepEqual(qReset.byClass, { '429': 0, '503': 1, other: 0 });

  // Duplicate step_index in the same transcript counts once; same-length prefix change resets.
  const sameA = JSON.stringify({ step_index: 7, type: 'ERROR_MESSAGE', error: 'HTTP 429 first ' });
  const sameB = JSON.stringify({ step_index: 7, type: 'ERROR_MESSAGE', error: 'HTTP 429 second' });
  const pDup = writeTranscript(appData, '55555555-5555-4555-8555-555555555555', [sameA, sameB]);
  assert.equal(readTranscriptQuotaErrors(pDup).total, 1);
  const replaced = JSON.stringify({ step_index: 8, type: 'ERROR_MESSAGE', error: 'HTTP 503 other1' });
  const padLine = JSON.stringify({ step_index: 9, type: 'PLANNER_RESPONSE', content: 'ok', tool_calls: [] });
  writeTranscript(appData, '55555555-5555-4555-8555-555555555555', [replaced, padLine, padLine]);
  const t4 = new Date(Date.now() + 8000);
  fs.utimesSync(pDup, t4, t4);
  const qRep = readTranscriptQuotaErrors(pDup);
  assert.equal(qRep.total, 1);
  assert.deepEqual(qRep.byClass, { '429': 0, '503': 1, other: 0 });
});

test('AC4 & AC6: ledger deduplicates by conversation and step, preserves legacy quota429Count and legacy rows', (t) => {
  const dir = makeTempDir(t);
  const ledgerPath = path.join(dir, 'board_ledger.jsonl');

  // Pre-seed a legacy row without workerQuotaErrors or quotaErrorsByClass.
  const legacyHeader = JSON.stringify({ ledgerFormat: 2, updatedAtMs: T0 });
  const legacyRow = JSON.stringify({
    key: `${SLUG}#10`,
    repoSlug: SLUG,
    issue: 10,
    title: 'Legacy ticket',
    gate: 6,
    merged: true,
    quota429Count: 1,
    workerQuota429: { 'dev-10': 1 },
    steps: 12,
    changedAtMs: T0,
  });
  fs.writeFileSync(ledgerPath, `${legacyHeader}\n${legacyRow}\n`, 'utf-8');

  const store = new LedgerStore({ ledgerPath, volatileFlushMs: 0 });
  const loadedLegacy = store.byKey.get(`${SLUG}#10`);
  assert.equal(loadedLegacy.quota429Count, 1);

  const ticket = {
    issue: 11,
    title: 'Sample task',
    gate: 2,
    merged: false,
    workers: [
      {
        name: 'dev-11',
        kind: 'dev',
        conversationId: 'conv-a',
        steps: 10,
        quotaError: false,
        quotaErrors: {
          total: 2,
          byClass: { '429': 2, '503': 0, other: 0 },
          seenSteps: { '1': '429', '4': '429' },
          steps: [
            { step: '1', class: '429', ts: '2026-12-23T04:01:00Z', retryAttempt: 1 },
            { step: '4', class: '429', ts: '2026-12-23T04:02:00Z', retryAttempt: 1 },
          ],
        },
      },
      {
        name: 'adv-rev-11',
        kind: 'adv-rev',
        conversationId: 'conv-b',
        steps: 5,
        quotaError: true,
        quotaErrors: {
          total: 1,
          byClass: { '429': 0, '503': 1, other: 0 },
          seenSteps: { '1': '503' },
          steps: [{ step: '1', class: '503', ts: '2026-12-23T04:03:00Z', retryAttempt: 0 }],
        },
      },
    ],
  };

  store.recordSnapshot({ repoSlug: SLUG, tickets: [ticket], nowMs: T0 + 1000 });
  // Poll again with the same events: must not double-count.
  store.recordSnapshot({ repoSlug: SLUG, tickets: [ticket], nowMs: T0 + 2000 });

  const reloaded = new LedgerStore({ ledgerPath, volatileFlushMs: 0 });
  const row = reloaded.byKey.get(`${SLUG}#11`);
  assert.equal(row.quota429Count, 3, 'legacy aggregate sums across all matched classes without capping at 1');
  assert.deepEqual(row.quotaErrorsByClass, { '429': 2, '503': 1, other: 0 });
  assert.equal(row.workerQuota429['dev-11'], 2);
  assert.equal(row.workerQuota429['adv-rev-11'], 1);
  assert.equal(Object.keys(row.workerQuotaErrors).length, 2);

  // Worker with missing conversationId then gaining one migrates without double-counting.
  reloaded.recordSnapshot({
    repoSlug: SLUG,
    nowMs: T0 + 2500,
    tickets: [
      {
        issue: 13,
        title: 'Migrate conv id',
        gate: 1,
        merged: false,
        workers: [
          {
            name: 'dev-13',
            kind: 'dev',
            steps: 3,
            quotaError: false,
            quotaErrors: {
              total: 1,
              byClass: { '429': 1, '503': 0, other: 0 },
              seenSteps: { '0': '429' },
              steps: [{ step: '0', class: '429', ts: '', retryAttempt: 0 }],
            },
          },
        ],
      },
    ],
  });
  reloaded.recordSnapshot({
    repoSlug: SLUG,
    nowMs: T0 + 2600,
    tickets: [
      {
        issue: 13,
        title: 'Migrate conv id',
        gate: 1,
        merged: false,
        workers: [
          {
            name: 'dev-13',
            kind: 'dev',
            conversationId: 'conv-13',
            steps: 4,
            quotaError: false,
            quotaErrors: {
              total: 1,
              byClass: { '429': 1, '503': 0, other: 0 },
              seenSteps: { '0': '429' },
              steps: [{ step: '0', class: '429', ts: '', retryAttempt: 0 }],
            },
          },
        ],
      },
    ],
  });
  const row13 = reloaded.byKey.get(`${SLUG}#13`);
  assert.equal(row13.quota429Count, 1);
  assert.deepEqual(Object.keys(row13.workerQuotaErrors), ['conv-13']);

  // Worker with only legacy boolean quotaError (no transcript quotaErrors) still counts as 1.
  reloaded.recordSnapshot({
    repoSlug: SLUG,
    nowMs: T0 + 3000,
    tickets: [
      {
        issue: 12,
        title: 'Legacy boolean only',
        gate: 1,
        merged: false,
        workers: [{ name: 'dev-12', kind: 'dev', steps: 2, quotaError: true }],
      },
    ],
  });
  assert.equal(reloaded.byKey.get(`${SLUG}#12`).quota429Count, 1);

  // readOnly store never creates a ledger file on disk.
  const roPath = path.join(dir, 'ro_ledger.jsonl');
  const roStore = new LedgerStore({ ledgerPath: roPath, readOnly: true, volatileFlushMs: 0 });
  roStore.recordSnapshot({ repoSlug: SLUG, tickets: [ticket], nowMs: T0 + 4000 });
  assert.equal(fs.existsSync(roPath), false);
});

test('AC7: missing transcript returns null and steps/seenSteps stay bounded', (t) => {
  const appData = makeTempDir(t);
  assert.equal(readTranscriptQuotaErrors(path.join(appData, 'missing.jsonl')), null);

  const convId = '44444444-4444-4444-8444-444444444444';
  const lines = [];
  for (let i = 0; i < 2100; i++) {
    lines.push({ step_index: i, type: 'ERROR_MESSAGE', error: 'HTTP 429' });
  }
  const p = writeTranscript(appData, convId, lines);
  const q = readTranscriptQuotaErrors(p);
  assert.equal(q.total, 2100);
  assert.equal(q.steps.length, 50);
  assert.equal(Object.keys(q.seenSteps).length, 2048);
  assert.equal(q.truncated, true);
});

test('AC3/AC6: tool ERROR 429 with structured total 0 does not trigger legacy fallback', (t) => {
  const dir = makeTempDir(t);
  const appData = makeTempDir(t);
  const convId = '55555555-5555-4555-8555-555555555555';
  writeTranscript(appData, convId, [
    {
      step_index: 0,
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ id: 'tc-1', name: 'run_command' }],
    },
    {
      step_index: 1,
      type: 'RUN_COMMAND',
      status: 'ERROR',
      content: 'HTTP 429 rate limit in curl output',
    },
  ]);
  const summary = summarizeTranscript(appData, convId);
  assert.equal(summary.quotaError, true, 'live UI quotaError flag stays true for tool output');
  assert.equal(summary.quotaErrors.total, 0, 'structured count ignores non-ERROR_MESSAGE steps');

  const ledgerPath = path.join(dir, 'ledger.jsonl');
  const store = new LedgerStore({ ledgerPath, volatileFlushMs: 0 });
  store.recordSnapshot({
    repoSlug: SLUG,
    nowMs: T0,
    tickets: [
      {
        issue: 20,
        title: 'Tool error only',
        gate: 2,
        merged: false,
        workers: [
          {
            name: 'dev-20',
            kind: 'dev',
            conversationId: convId,
            steps: 1,
            quotaError: summary.quotaError,
            quotaErrors: summary.quotaErrors,
          },
        ],
      },
    ],
  });
  const row = store.byKey.get(`${SLUG}#20`);
  assert.equal(row.quota429Count, 0);
  assert.equal(Object.hasOwn(row.workerQuota429, 'dev-20'), false);
  assert.equal(row.workerQuotaErrors, undefined);
  assert.equal(row.quotaErrorsByClass, undefined);
});

test('ledger quota maps safely handle prototype keys and array inputs', (t) => {
  const dir = makeTempDir(t);
  const ledgerPath = path.join(dir, 'ledger_proto.jsonl');
  const store = new LedgerStore({ ledgerPath, volatileFlushMs: 0 });
  const protoSeen = JSON.parse('{"__proto__":"429","1":"503"}');
  store.recordSnapshot({
    repoSlug: SLUG,
    nowMs: T0,
    tickets: [
      {
        issue: 21,
        title: 'Proto keys',
        gate: 1,
        merged: false,
        workers: [
          {
            name: 'constructor',
            kind: 'dev',
            conversationId: 'conv-ctor',
            steps: 1,
            quotaError: false,
            quotaErrors: { total: 0, byClass: { '429': 0, '503': 0, other: 0 }, seenSteps: {}, steps: [] },
          },
          {
            name: 'toString',
            kind: 'dev',
            conversationId: '__proto__',
            steps: 2,
            quotaError: true,
            quotaErrors: { total: 2, byClass: { '429': 1, '503': 1, other: 0 }, seenSteps: protoSeen, steps: [] },
          },
          {
            name: 'arr-worker',
            kind: 'dev',
            steps: 1,
            quotaError: false,
            quotaErrors: [],
          },
        ],
      },
    ],
  });
  const row = store.byKey.get(`${SLUG}#21`);
  assert.equal(Object.getPrototypeOf(row.workerQuotaErrors), Object.prototype);
  assert.equal(Object.getPrototypeOf(row.workerQuota429), Object.prototype);
  assert.equal(Object.hasOwn(row.workerQuotaErrors, 'conv-ctor'), false);
  assert.equal(Object.hasOwn(row.workerQuotaErrors, '__proto__'), true);
  assert.equal(Object.keys(row.workerQuotaErrors['__proto__'].seenSteps).length, 2);
  assert.equal(row.workerQuota429.toString, 2);
  assert.equal(row.quota429Count, 2);

  // Reload persisted JSONL and re-poll to confirm __proto__ round-trips cleanly.
  const reloaded = new LedgerStore({ ledgerPath, volatileFlushMs: 0 });
  reloaded.recordSnapshot({
    repoSlug: SLUG,
    nowMs: T0 + 1000,
    tickets: [{ issue: 21, title: 'Proto keys', gate: 1, merged: false, workers: [] }],
  });
  const row2 = reloaded.byKey.get(`${SLUG}#21`);
  assert.equal(Object.getPrototypeOf(row2.workerQuotaErrors), Object.prototype);
  assert.equal(row2.quota429Count, 2);
  assert.equal(row2.workerQuota429.toString, 2);
});
