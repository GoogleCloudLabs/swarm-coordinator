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

// Issue #270: distinguish missing wave receipt measurements from numeric zero
// in wave_receipts.mjs and wave_review.mjs, and skip invalid cached PR numbers
// in both the PR matcher and available heads list.

import './_isolate.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

// Close git configuration so host SSH signing or user config cannot leak into temp repos.
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';

import {
  BOARD_DIR,
  bumpMtime,
  getJson,
  makeWaveRepo,
  runtimeDirOf,
  startTestServer,
  wsUri,
} from './_wave_review_fixture.mjs';

const boardMod = await import(pathToFileURL(path.join(BOARD_DIR, 'main.mjs')).href);
const serverMod = await import(pathToFileURL(path.join(BOARD_DIR, 'lib', 'server.mjs')).href);
const waveMod = await import(pathToFileURL(path.join(BOARD_DIR, 'lib', 'wave_review.mjs')).href);
const receiptsMod = await import(pathToFileURL(path.join(BOARD_DIR, 'lib', 'wave_receipts.mjs')).href);

const CLOSED_GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
};

const SHA1 = '0000000000000000000000000000000000000011';
const SHA2 = '0000000000000000000000000000000000000022';

function gitIn(dir, ...args) {
  return execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf-8',
    env: CLOSED_GIT_ENV,
  }).trim();
}

function writeGhMeta(dir, meta) {
  fs.writeFileSync(path.join(runtimeDirOf(dir), 'gh_meta_cache.json'), `${JSON.stringify(meta, null, 2)}\n`);
}

function makeReceiptRepo(t, rows, { withGit = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-wave-receipt-270-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repoDir = path.join(dir, 'widget-api');
  const rtDir = path.join(repoDir, '.agents', 'coordinator', 'runtime');
  fs.mkdirSync(rtDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, '.agents', 'coordinator', 'coordinator.json'), '{}\n');
  if (withGit) {
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, '.git', 'config'),
      '[remote "origin"]\n\turl = https://github.com/acme-org/widget-api.git\n'
    );
  }
  const file = path.join(rtDir, 'wave_receipts.jsonl');
  fs.writeFileSync(file, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
  return { repoDir, rtDir, file };
}

async function withServer(dir, fn) {
  const srv = await startTestServer(
    serverMod.createBoardRequestHandler({
      boundRepoRoot: dir,
      stateOpts: { noRefresh: true },
      sendToConversation: async () => ({ ok: true }),
    })
  );
  try {
    return await fn(srv.baseUrl);
  } finally {
    await srv.close();
  }
}

const INVALID_PR_CASES = [
  { label: 'boolean true', branch: 'feat/pr-true', row: { number: true } },
  { label: 'boolean false', branch: 'feat/pr-false', row: { number: false } },
  { label: 'null', branch: 'feat/pr-null', row: { number: null } },
  { label: 'undefined (absent)', branch: 'feat/pr-absent', row: {} },
  { label: 'empty string', branch: 'feat/pr-empty', row: { number: '' } },
  { label: 'whitespace string', branch: 'feat/pr-blank', row: { number: '   ' } },
  { label: 'zero', branch: 'feat/pr-zero', row: { number: 0 } },
  { label: 'negative integer', branch: 'feat/pr-neg', row: { number: -1 } },
  { label: 'non-integer float', branch: 'feat/pr-float', row: { number: 1.5 } },
  { label: 'string zero', branch: 'feat/pr-str-zero', row: { number: '0' } },
  { label: 'negative numeric string', branch: 'feat/pr-str-neg', row: { number: '-1' } },
  { label: 'float numeric string', branch: 'feat/pr-str-float', row: { number: '1.5' } },
  { label: 'trailing non-digit string', branch: 'feat/pr-str-trailing', row: { number: '42abc' } },
  { label: 'empty array', branch: 'feat/pr-empty-arr', row: { number: [] } },
  { label: 'single-element numeric array', branch: 'feat/pr-num-arr', row: { number: [77] } },
  { label: 'plain object', branch: 'feat/pr-obj', row: { number: {} } },
];

// ---------------------------------------------------------------------------
// AC1 & AC2: cached PR numbers in buildAvailableHeads and PR matcher
// ---------------------------------------------------------------------------

test('AC1: buildAvailableHeads skips boolean, null, absent, blank, non-positive, float, and non-primitive PR numbers', async () => {
  const { dir } = makeWaveRepo({ name: 'heads-invalid-pr' });
  for (const c of INVALID_PR_CASES) {
    gitIn(dir, 'branch', c.branch, 'main');
  }
  gitIn(dir, 'branch', 'feat/pr-valid-58', 'main');

  writeGhMeta(dir, {
    open_prs: [
      ...INVALID_PR_CASES.map((c) => ({
        ...c.row,
        state: 'OPEN',
        title: `Invalid (${c.label})`,
        headRefName: c.branch,
        url: 'https://github.com/acme-org/heads-invalid-pr/pull/1',
      })),
      {
        number: 58,
        state: 'OPEN',
        title: 'Valid sentinel PR',
        headRefName: 'feat/pr-valid-58',
        url: 'https://github.com/acme-org/heads-invalid-pr/pull/58',
      },
    ],
  });

  const heads = await waveMod.buildAvailableHeads(dir);
  const prHeads = heads.filter((h) => h.kind === 'pr');
  assert.deepEqual(
    prHeads.map((h) => ({ pr: h.pr, ref: h.ref })),
    [{ pr: 58, ref: 'feat/pr-valid-58' }],
    `expected only sentinel PR #58, got ${JSON.stringify(prHeads)}`
  );
});

test('AC1: PR matcher via GET /api/wave-review ignores boolean true and other invalid PR numbers on matching branches', async () => {
  waveMod.clearWaveReviewCache();
  const { dir } = makeWaveRepo({
    name: 'matcher-invalid-pr',
    extraConfig: { guided_review_url: 'https://review.example.test' },
  });
  gitIn(dir, 'branch', 'feat/only-true-pr', 'preview/wave-1');

  writeGhMeta(dir, {
    open_prs: [
      {
        number: true,
        state: 'OPEN',
        title: 'Boolean true on feature branch',
        headRefName: 'feat/only-true-pr',
        url: 'https://github.com/acme-org/matcher-invalid-pr/pull/1',
      },
      ...INVALID_PR_CASES.map((c) => ({
        ...c.row,
        state: 'OPEN',
        title: `Invalid (${c.label}) on wave branch`,
        headRefName: 'preview/wave-1',
        url: 'https://github.com/acme-org/matcher-invalid-pr/pull/1',
      })),
    ],
  });

  await withServer(dir, async (base) => {
    const featRes = await getJson(base, '/api/wave-review', {
      workspaceUri: wsUri(dir),
      head: 'feat/only-true-pr',
    });
    assert.equal(featRes.status, 200, JSON.stringify(featRes.body));
    assert.equal(featRes.body.matchedPr, null, 'number: true must never match as PR #1');
    assert.equal(featRes.body.guidedReview?.prNumber, null);
    assert.equal(featRes.body.guidedReview?.source, 'configured_local');
    assert.deepEqual(
      featRes.body.availableHeads.filter((h) => h.kind === 'pr'),
      [],
      'availableHeads must not list PR #1 from number: true'
    );

    const waveRes = await getJson(base, '/api/wave-review', {
      workspaceUri: wsUri(dir),
      head: 'preview/wave-1',
    });
    assert.equal(waveRes.status, 200, JSON.stringify(waveRes.body));
    assert.equal(waveRes.body.matchedPr, null, 'invalid PR numbers on preview/wave-1 must be skipped');
    assert.equal(waveRes.body.guidedReview?.prNumber, null);
    assert.equal(waveRes.body.guidedReview?.source, 'configured_local');
  });
});

test('AC1 & AC2: both buildAvailableHeads and PR matcher accept positive integers and numeric strings while skipping invalid rows', async () => {
  waveMod.clearWaveReviewCache();
  const { dir } = makeWaveRepo({
    name: 'pr-valid-strings',
    extraConfig: { guided_review_url: 'https://review.example.test' },
  });
  gitIn(dir, 'branch', 'feat/pr-int', 'preview/wave-1');
  gitIn(dir, 'branch', 'feat/pr-str', 'preview/wave-1');
  gitIn(dir, 'branch', 'feat/pr-padded', 'preview/wave-1');
  gitIn(dir, 'branch', 'feat/pr-dedup', 'preview/wave-1');
  gitIn(dir, 'branch', 'feat/pr-bad-bool', 'preview/wave-1');

  writeGhMeta(dir, {
    open_prs: [
      {
        number: true,
        state: 'OPEN',
        title: 'Bad bool PR',
        headRefName: 'feat/pr-bad-bool',
        url: 'https://github.com/acme-org/pr-valid-strings/pull/1',
      },
      {
        number: '   ',
        state: 'OPEN',
        title: 'Blank PR on str branch',
        headRefName: 'feat/pr-str',
        url: 'https://github.com/acme-org/pr-valid-strings/pull/2',
      },
      {
        number: '42',
        state: 'OPEN',
        title: 'Numeric string PR',
        headRefName: 'feat/pr-str',
        url: 'https://github.com/acme-org/pr-valid-strings/pull/42',
      },
      {
        number: ' 73 ',
        state: 'OPEN',
        title: 'Padded numeric string PR',
        headRefName: 'feat/pr-padded',
        url: 'https://github.com/acme-org/pr-valid-strings/pull/73',
      },
      {
        number: '84',
        state: 'OPEN',
        title: 'Dedup string PR',
        headRefName: 'feat/pr-dedup',
        url: 'https://github.com/acme-org/pr-valid-strings/pull/84',
      },
      {
        number: 19,
        state: 'OPEN',
        title: 'Positive integer PR',
        headRefName: 'feat/pr-int',
        url: 'https://github.com/acme-org/pr-valid-strings/pull/19',
      },
      {
        number: null,
        state: 'OPEN',
        title: 'Null PR on wave',
        headRefName: 'preview/wave-1',
        url: 'https://github.com/acme-org/pr-valid-strings/pull/3',
      },
      {
        number: '91',
        state: 'OPEN',
        title: 'Wave batch string PR',
        headRefName: 'preview/wave-1',
        url: 'https://github.com/acme-org/pr-valid-strings/pull/91',
      },
    ],
    open_prs_raw: [
      {
        number: 84,
        state: 'OPEN',
        title: 'Dedup integer PR in raw cache',
        headRefName: 'feat/pr-dedup',
        url: 'https://github.com/acme-org/pr-valid-strings/pull/84',
      },
    ],
  });

  const heads = await waveMod.buildAvailableHeads(dir);
  const prHeads = heads.filter((h) => h.kind === 'pr');
  assert.deepEqual(
    prHeads.map((h) => ({ pr: h.pr, type: typeof h.pr, ref: h.ref, title: h.title, label: h.label })),
    [
      {
        pr: 84,
        type: 'number',
        ref: 'feat/pr-dedup',
        title: 'Dedup string PR',
        label: 'PR #84 · feat/pr-dedup',
      },
      {
        pr: 73,
        type: 'number',
        ref: 'feat/pr-padded',
        title: 'Padded numeric string PR',
        label: 'PR #73 · feat/pr-padded',
      },
      {
        pr: 42,
        type: 'number',
        ref: 'feat/pr-str',
        title: 'Numeric string PR',
        label: 'PR #42 · feat/pr-str',
      },
      {
        pr: 19,
        type: 'number',
        ref: 'feat/pr-int',
        title: 'Positive integer PR',
        label: 'PR #19 · feat/pr-int',
      },
    ]
  );

  await withServer(dir, async (base) => {
    for (const [branch, expectedPr, expectedTitle] of [
      ['feat/pr-str', 42, 'Numeric string PR'],
      ['feat/pr-padded', 73, 'Padded numeric string PR'],
      ['feat/pr-dedup', 84, 'Dedup string PR'],
      ['feat/pr-int', 19, 'Positive integer PR'],
      ['preview/wave-1', 91, 'Wave batch string PR'],
    ]) {
      const res = await getJson(base, '/api/wave-review', { workspaceUri: wsUri(dir), head: branch });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.matchedPr?.pr, expectedPr, `expected matchedPr.pr=${expectedPr} for ${branch}`);
      assert.equal(typeof res.body.matchedPr?.pr, 'number');
      assert.equal(res.body.matchedPr?.title, expectedTitle, `expected matchedPr.title for ${branch}`);
      assert.equal(res.body.guidedReview?.prNumber, expectedPr);
      assert.equal(res.body.guidedReview?.source, 'configured_pr');
    }
  });
});

// ---------------------------------------------------------------------------
// AC3 & AC4: wave_receipts.mjs (readLatestWaveReceipt & buildFullState.waveGate)
// ---------------------------------------------------------------------------

test('AC3: readLatestWaveReceipt returns null for absent, null, boolean, blank, and non-numeric fields while preserving zero and pass/fail verdicts', (t) => {
  const invalidValues = [
    { label: 'absent', omit: true },
    { label: 'null', value: null },
    { label: 'true', value: true },
    { label: 'false', value: false },
    { label: 'empty string', value: '' },
    { label: 'blank string', value: '   ' },
    { label: 'non-numeric string', value: 'not-a-number' },
    { label: 'Infinity string', value: 'Infinity' },
    { label: 'empty array', value: [] },
    { label: 'numeric array', value: [5] },
    { label: 'plain object', value: {} },
  ];

  for (const passed of [true, false]) {
    for (const c of invalidValues) {
      const row = {
        ts: '2026-12-01T10:00:00Z',
        branch: 'preview/wave-1',
        head_oid: SHA1,
        passed,
        timed_out: false,
      };
      if (!c.omit) {
        row.exit_code = c.value;
        row.duration_seconds = c.value;
      }
      const { repoDir } = makeReceiptRepo(t, [row]);
      const got = receiptsMod.readLatestWaveReceipt(repoDir);
      assert.ok(got, `expected receipt for ${c.label}`);
      assert.equal(got.passed, passed, `passed verdict must stay ${passed} for ${c.label}`);
      assert.equal(got.status, passed ? 'passed' : 'failed', `status must stay unchanged for ${c.label}`);
      assert.equal(got.exitCode, null, `exitCode must be null for ${c.label}, got ${JSON.stringify(got.exitCode)}`);
      assert.equal(
        got.durationSeconds,
        null,
        `durationSeconds must be null for ${c.label}, got ${JSON.stringify(got.durationSeconds)}`
      );
    }
  }

  // Board state integration check for the issue repro (`exit_code: null`, `duration_seconds: null`).
  const { repoDir: stateRepo } = makeReceiptRepo(
    t,
    [
      {
        ts: '2026-12-01T10:05:00Z',
        branch: 'preview/wave-2',
        head_oid: SHA2,
        passed: false,
        exit_code: null,
        duration_seconds: null,
        timed_out: false,
      },
    ],
    { withGit: true }
  );
  const snap = boardMod.buildFullState({ explicitRepoDir: stateRepo }, null, { noRefresh: true });
  assert.equal(snap.waveGate?.passed, false);
  assert.equal(snap.waveGate?.status, 'failed');
  assert.equal(snap.waveGate?.exitCode, null);
  assert.equal(snap.waveGate?.durationSeconds, null);

  // Numeric zero (0, "0", "-0") and finite numbers (including negative exit codes and floats) are preserved.
  const validCases = [
    { row: { passed: true, exit_code: 0, duration_seconds: 0 }, exitCode: 0, durationSeconds: 0 },
    { row: { passed: true, exit_code: '0', duration_seconds: '0' }, exitCode: 0, durationSeconds: 0 },
    { row: { passed: true, exit_code: '-0', duration_seconds: '-0' }, exitCode: 0, durationSeconds: 0 },
    { row: { passed: false, exit_code: -15, duration_seconds: 18.75 }, exitCode: -15, durationSeconds: 18.75 },
    { row: { passed: false, exit_code: '2', duration_seconds: '42.5' }, exitCode: 2, durationSeconds: 42.5 },
  ];
  for (const vc of validCases) {
    const { repoDir } = makeReceiptRepo(t, [
      { ts: '2026-12-01T10:10:00Z', branch: 'preview/wave-3', head_oid: SHA1, timed_out: false, ...vc.row },
    ]);
    const got = receiptsMod.readLatestWaveReceipt(repoDir);
    assert.equal(got.passed, vc.row.passed);
    assert.equal(got.status, vc.row.passed ? 'passed' : 'failed');
    assert.ok(
      Object.is(got.exitCode, vc.exitCode),
      `expected exitCode=${vc.exitCode} (exact +0 if zero), got ${Object.is(got.exitCode, -0) ? '-0' : got.exitCode}`
    );
    assert.ok(
      Object.is(got.durationSeconds, vc.durationSeconds),
      `expected durationSeconds=${vc.durationSeconds}, got ${Object.is(got.durationSeconds, -0) ? '-0' : got.durationSeconds}`
    );
  }
});

test('AC4: readLatestWaveReceipt handles mixed receipts with one valid field and one missing field in both directions', (t) => {
  const cases = [
    {
      name: 'valid exit_code=0, null duration_seconds (passed: true)',
      row: { passed: true, exit_code: 0, duration_seconds: null },
      expected: { passed: true, status: 'passed', exitCode: 0, durationSeconds: null },
    },
    {
      name: 'valid exit_code=0, absent duration_seconds (passed: true)',
      row: { passed: true, exit_code: 0 },
      expected: { passed: true, status: 'passed', exitCode: 0, durationSeconds: null },
    },
    {
      name: 'valid exit_code=2, blank duration_seconds (passed: false)',
      row: { passed: false, exit_code: 2, duration_seconds: '   ' },
      expected: { passed: false, status: 'failed', exitCode: 2, durationSeconds: null },
    },
    {
      name: 'null exit_code, valid duration_seconds=27.5 (passed: false)',
      row: { passed: false, exit_code: null, duration_seconds: 27.5 },
      expected: { passed: false, status: 'failed', exitCode: null, durationSeconds: 27.5 },
    },
    {
      name: 'boolean true exit_code, valid duration_seconds=0 (passed: true)',
      row: { passed: true, exit_code: true, duration_seconds: 0 },
      expected: { passed: true, status: 'passed', exitCode: null, durationSeconds: 0 },
    },
    {
      name: 'absent exit_code, valid duration_seconds=14.25 (passed: true)',
      row: { passed: true, duration_seconds: 14.25 },
      expected: { passed: true, status: 'passed', exitCode: null, durationSeconds: 14.25 },
    },
  ];

  for (const c of cases) {
    const { repoDir } = makeReceiptRepo(t, [
      { ts: '2026-12-01T11:00:00Z', branch: 'preview/wave-4', head_oid: SHA1, timed_out: false, ...c.row },
    ]);
    const got = receiptsMod.readLatestWaveReceipt(repoDir);
    assert.equal(got.passed, c.expected.passed, c.name);
    assert.equal(got.status, c.expected.status, c.name);
    assert.ok(Object.is(got.exitCode, c.expected.exitCode), `${c.name}: exitCode=${got.exitCode}`);
    assert.ok(
      Object.is(got.durationSeconds, c.expected.durationSeconds),
      `${c.name}: durationSeconds=${got.durationSeconds}`
    );
  }
});

// ---------------------------------------------------------------------------
// AC3 & AC4: wave_review.mjs strip.verifyWave duration_seconds & verdict
// ---------------------------------------------------------------------------

test('AC3 & AC4: wave_review.mjs strip.verifyWave returns null for missing/null/boolean/blank/non-numeric duration_seconds, keeps 0 as 0, and leaves passed verdict alone', async () => {
  const { dir, headSha } = makeWaveRepo({ name: 'strip-receipt-fields' });
  const receiptFile = path.join(runtimeDirOf(dir), 'wave_receipts.jsonl');
  const api = serverMod.createBoardApiHandlers({
    boundRepoRoot: dir,
    stateOpts: { noRefresh: true },
  });

  const cases = [
    {
      name: 'null exit_code and null duration_seconds (passed: true)',
      row: { passed: true, exit_code: null, duration_seconds: null },
      expectedDuration: null,
      expectedPassed: true,
    },
    {
      name: 'absent duration_seconds with valid exit_code=0 (mixed, passed: true)',
      row: { passed: true, exit_code: 0, output_tail: '5 passed in 1.0s\n' },
      expectedDuration: null,
      expectedPassed: true,
      expectedTests: { passed: 5, failed: 0, skipped: 0 },
    },
    {
      name: 'boolean false duration_seconds (passed: false)',
      row: { passed: false, exit_code: 1, duration_seconds: false },
      expectedDuration: null,
      expectedPassed: false,
    },
    {
      name: 'boolean true duration_seconds (passed: false)',
      row: { passed: false, exit_code: 1, duration_seconds: true },
      expectedDuration: null,
      expectedPassed: false,
    },
    {
      name: 'empty string duration_seconds (passed: true)',
      row: { passed: true, exit_code: 0, duration_seconds: '' },
      expectedDuration: null,
      expectedPassed: true,
    },
    {
      name: 'blank string duration_seconds (passed: true)',
      row: { passed: true, exit_code: 0, duration_seconds: '   ' },
      expectedDuration: null,
      expectedPassed: true,
    },
    {
      name: 'non-numeric string duration_seconds (passed: true)',
      row: { passed: true, exit_code: 0, duration_seconds: 'not-a-number' },
      expectedDuration: null,
      expectedPassed: true,
    },
    {
      name: 'Infinity string duration_seconds (passed: false)',
      row: { passed: false, exit_code: 1, duration_seconds: 'Infinity' },
      expectedDuration: null,
      expectedPassed: false,
    },
    {
      name: 'empty array duration_seconds (passed: true)',
      row: { passed: true, exit_code: 0, duration_seconds: [] },
      expectedDuration: null,
      expectedPassed: true,
    },
    {
      name: 'numeric array duration_seconds (passed: true)',
      row: { passed: true, exit_code: 0, duration_seconds: [5] },
      expectedDuration: null,
      expectedPassed: true,
    },
    {
      name: 'plain object duration_seconds (passed: false)',
      row: { passed: false, exit_code: 1, duration_seconds: {} },
      expectedDuration: null,
      expectedPassed: false,
    },
    {
      name: 'numeric zero duration_seconds (passed: true)',
      row: { passed: true, exit_code: 0, duration_seconds: 0 },
      expectedDuration: 0,
      expectedPassed: true,
    },
    {
      name: 'numeric string "0" duration_seconds (passed: false)',
      row: { passed: false, exit_code: 1, duration_seconds: '0' },
      expectedDuration: 0,
      expectedPassed: false,
    },
    {
      name: 'negative zero string "-0" duration_seconds normalizes to +0',
      row: { passed: true, exit_code: 0, duration_seconds: '-0' },
      expectedDuration: 0,
      expectedPassed: true,
    },
    {
      name: 'missing exit_code with valid duration_seconds=19.5 (mixed, passed: false)',
      row: { passed: false, exit_code: null, duration_seconds: 19.5 },
      expectedDuration: 19.5,
      expectedPassed: false,
    },
  ];

  // Exercise the public JS API directly so Object.is checks real JS values without JSON.stringify masking.
  for (let i = 0; i < cases.length; i += 1) {
    const c = cases[i];
    waveMod.clearWaveReviewCache();
    const record = {
      ts: '2026-12-01T12:00:00Z',
      branch: 'preview/wave-1',
      head_oid: headSha,
      timed_out: false,
      ...c.row,
    };
    fs.writeFileSync(receiptFile, `${JSON.stringify(record)}\n`);
    bumpMtime(receiptFile, i + 1);

    const res = await api.getWaveReview({
      workspaceUri: wsUri(dir),
      head: 'preview/wave-1',
    });
    assert.equal(res.status, 200, `${c.name}: ${JSON.stringify(res.body)}`);
    const vw = res.body.strip?.verifyWave;
    assert.ok(vw, `${c.name}: expected strip.verifyWave`);
    assert.equal(vw.passed, c.expectedPassed, `${c.name}: passed verdict must stay ${c.expectedPassed}`);
    assert.ok(
      Object.is(vw.durationSeconds, c.expectedDuration),
      `${c.name}: expected durationSeconds=${c.expectedDuration}, got ${Object.is(vw.durationSeconds, -0) ? '-0' : JSON.stringify(vw.durationSeconds)}`
    );
    if (c.expectedTests) {
      assert.deepEqual(vw.tests, c.expectedTests, `${c.name}: tests counts preserved`);
    }
  }

  // Also cover the HTTP GET /api/wave-review route for the repro null-receipt payload.
  waveMod.clearWaveReviewCache();
  fs.writeFileSync(
    receiptFile,
    `${JSON.stringify({
      ts: '2026-12-01T12:30:00Z',
      branch: 'preview/wave-1',
      head_oid: headSha,
      passed: true,
      exit_code: null,
      duration_seconds: null,
      timed_out: false,
    })}\n`
  );
  bumpMtime(receiptFile, cases.length + 2);
  await withServer(dir, async (base) => {
    const res = await getJson(base, '/api/wave-review', {
      workspaceUri: wsUri(dir),
      head: 'preview/wave-1',
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.strip?.verifyWave?.passed, true);
    assert.equal(res.body.strip?.verifyWave?.durationSeconds, null);
  });
});
