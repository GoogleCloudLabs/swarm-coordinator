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
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BOARD_MAIN = path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs');
const WORKSTREAMS_MOD = path.join(REPO_ROOT, 'sidecars', 'board', 'lib', 'workstreams.mjs');
const METRICS_MOD = path.join(REPO_ROOT, 'sidecars', 'board', 'lib', 'scorecard_metrics.mjs');

const SLUG = 'acme-org/widget-api';
const REPO_INFO = {
  repoSlug: SLUG,
  webBaseUrl: 'https://github.com/acme-org/widget-api',
  mergedRetentionHours: 24,
  settleSeconds: 300,
};

function makeMember(n, extra = {}) {
  const id = String(n).padStart(12, '0');
  return {
    conversation_id: `bbbbbbbb-0000-4000-8000-${id}`,
    role: 'worker',
    model: 'claude-sonnet-high',
    killed: false,
    wake_mode: 'waiting',
    ...extra,
  };
}

function makeFixture({
  members = {},
  transitions = [],
  boardMsgs = [],
  issues = {},
  tombstones = {},
  prs = [],
  nowMs = Date.parse('2026-12-01T12:00:00Z'),
}) {
  return {
    nowMs,
    swarm: { id: 'swarm-phantom-brief-0001', isLocalBoard: false, title: 'Phantom Brief', members },
    repo: REPO_INFO,
    transitions,
    boardMsgs,
    issues,
    tombstones,
    prs,
    prsUpdatedAt: nowMs,
  };
}

function makeRepo(t, { withGit = true } = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'phantom-brief-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const repoDir = path.join(tmpDir, 'widget-api');
  const coordDir = path.join(repoDir, '.agents', 'coordinator');
  const runtimeDir = path.join(coordDir, 'runtime');
  fs.mkdirSync(runtimeDir, { recursive: true });
  if (withGit) {
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, '.git', 'config'),
      '[remote "origin"]\n\turl = https://github.com/acme-org/widget-api.git\n'
    );
  }
  fs.writeFileSync(path.join(coordDir, 'coordinator.json'), '{}\n');
  return { tmpDir, repoDir, coordDir, runtimeDir, ledgerPath: path.join(runtimeDir, 'board_ledger.jsonl') };
}

function makeRow(issue, extra = {}) {
  return {
    key: `${SLUG}#${issue}`,
    repoSlug: SLUG,
    issue,
    title: `Issue #${issue}`,
    gate: 4,
    merged: false,
    prNumber: 0,
    seenOnBoard: true,
    workerMaxSteps: { 'adv-rev-643': 12 },
    updatedAtMs: Date.parse('2026-12-01T10:00:00Z'),
    ...extra,
  };
}

function writeLedger(ledgerPath, rows) {
  const header = { ledgerFormat: 2, rows: rows.length, legacyImportedSlugs: [SLUG] };
  fs.writeFileSync(
    ledgerPath,
    [JSON.stringify(header), ...rows.map((r) => JSON.stringify(r))].join('\n') + '\n'
  );
}

test('AC1: brief bullet numbers (- #N:, * #N:, backticked) never create phantom cards or bundle refs', async () => {
  const { buildFullState, LedgerStore } = await import(BOARD_MAIN);
  const { extractBriefIssueRefs, extractBriefBundleIssues } = await import(WORKSTREAMS_MOD);

  const briefWithTag = [
    '@adv-rev-643 [#643] Adversarial review for PR #900',
    'Address these review comment IDs:',
    '- #398929: Null check missing in parser',
    '* #398930: Tighten regex boundary',
    '- `#398931`: Handle empty input',
    "* '#398932': Preserve order",
  ].join('\n');

  const briefWithoutTag = [
    '@adv-rev-643 Adversarial review for PR #900',
    '- #398929: Null check missing in parser',
    '* #398930: Tighten regex boundary',
    '- `#398931`: Handle empty input',
  ].join('\n');

  assert.deepEqual(extractBriefIssueRefs(briefWithTag), {
    explicitIssues: [643],
    phraseIssues: [],
  });
  assert.deepEqual(extractBriefBundleIssues(briefWithTag), [643]);
  assert.deepEqual(extractBriefIssueRefs(briefWithoutTag), {
    explicitIssues: [],
    phraseIssues: [],
  });
  assert.deepEqual(extractBriefBundleIssues(briefWithoutTag), []);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'phantom-bullets-'));
  try {
    for (const [label, briefText] of [
      ['with leading tag', briefWithTag],
      ['without leading tag', briefWithoutTag],
    ]) {
      const store = new LedgerStore({ ledgerPath: path.join(tmpDir, `${label.replace(/\s+/g, '-')}.jsonl`) });
      const snap = buildFullState(
        {},
        makeFixture({
          members: { 'adv-rev-643': makeMember(1, { role: 'adv-rev' }) },
          boardMsgs: [
            {
              seq: 1,
              time: '2026-12-01 11:00:00 UTC',
              agent: 'coordinator',
              kind: 'brief',
              text: briefText,
            },
          ],
          issues: {
            643: { number: 643, title: 'Fix parser edge case', state: 'OPEN', labels: [] },
          },
        }),
        { ledgerStore: store }
      );

      assert.deepEqual(
        snap.tickets.map((t) => t.issue),
        [643],
        `${label}: only #643 should get a board card`
      );
      assert.deepEqual(
        store.getTicketRecords({ repoSlug: SLUG }).map((r) => r.issue),
        [643],
        `${label}: ledger must not record phantom bullet issues`
      );
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AC2: phrase extraction skips review/dependency prose while preserving legitimate and 6-digit bundles', async () => {
  const { buildFullState } = await import(BOARD_MAIN);
  const { extractBriefIssueRefs, extractBriefBundleIssues } = await import(WORKSTREAMS_MOD);

  // Dependency and review-comment prose prefixes before phrase spans must be skipped.
  for (const prefix of [
    'Blocked by:',
    'Part of:',
    'Related:',
    'Related to',
    'review:',
    'comments:',
    'bot:',
    'addressing',
    'checking',
    'resolving',
    'threads:',
  ]) {
    const text = `@adv-rev-643 ${prefix} issues #398929 and #398930`;
    assert.deepEqual(
      extractBriefIssueRefs(text),
      { explicitIssues: [], phraseIssues: [] },
      `prefix "${prefix}" must suppress phrase issues`
    );
  }

  // Isolate single-tag non-bundle rule (without any review/dependency prefix).
  assert.deepEqual(extractBriefIssueRefs('@adv-rev-643 [#643] Verify issues #398929 and #398930'), {
    explicitIssues: [643],
    phraseIssues: [],
  });
  assert.deepEqual(extractBriefIssueRefs('@adv-rev-643 Verify issues #398929 and #398930'), {
    explicitIssues: [],
    phraseIssues: [398929, 398930],
  });

  // Legitimate Bundle: phrase with single [#N] tag is allowed.
  const taggedBundle = '@dev-300 [#300] Bundle: issues #300 and #301 on one PR';
  assert.deepEqual(extractBriefIssueRefs(taggedBundle), {
    explicitIssues: [300],
    phraseIssues: [300, 301],
  });
  assert.deepEqual(extractBriefBundleIssues(taggedBundle), [300, 301]);

  // Legitimate 6-digit bundles via [#A] [#B] and Closes #A, #B.
  const sixDigitTags = '@dev-123456 [#123456] [#123457] Implement shared config';
  assert.deepEqual(extractBriefIssueRefs(sixDigitTags), {
    explicitIssues: [123456, 123457],
    phraseIssues: [],
  });

  const sixDigitCloses = '@dev-123456 Implement shared config. Closes #123456, #123457.';
  assert.deepEqual(extractBriefIssueRefs(sixDigitCloses), {
    explicitIssues: [123456, 123457],
    phraseIssues: [],
  });

  // When repo catalog is non-empty, unbacked phraseIssues do NOT create phantom cards,
  // while backed phraseIssues (issuesMap, tombstonesMap, transitions, target worker numbers)
  // and explicit bundles ([#A] [#B], Closes #A, #B, Bundle:) keep working even for issues omitted from catalog.
  const snapWithCatalog = buildFullState(
    {},
    makeFixture({
      members: {
        'adv-rev-643': makeMember(1, { role: 'adv-rev' }),
        'dev-300': makeMember(2, { role: 'dev' }),
        'dev-123456': makeMember(3, { role: 'dev' }),
        'dev-310-311': makeMember(4, { role: 'dev' }),
        'dev-320': makeMember(5, { role: 'dev' }),
        'dev-330-331': makeMember(6, { role: 'dev' }),
      },
      transitions: [
        { seq: 1, ts: '2026-12-01T10:30:00Z', issue: 321, event: 'PLAN_APPROVED', agent: 'coordinator' },
      ],
      boardMsgs: [
        {
          seq: 1,
          time: '2026-12-01 11:00:00 UTC',
          agent: 'coordinator',
          kind: 'brief',
          text: '@adv-rev-643 Verify issues #398929 and #398930 in thread',
        },
        {
          seq: 2,
          time: '2026-12-01 11:01:00 UTC',
          agent: 'coordinator',
          kind: 'brief',
          text: '@dev-300 [#300] Bundle: issues #300 and #301 on one PR',
        },
        {
          seq: 3,
          time: '2026-12-01 11:02:00 UTC',
          agent: 'coordinator',
          kind: 'brief',
          text: sixDigitCloses,
        },
        {
          seq: 4,
          time: '2026-12-01 11:03:00 UTC',
          agent: 'coordinator',
          kind: 'brief',
          text: '@dev-310-311 [#310] [#311] Paired work',
        },
        {
          seq: 5,
          time: '2026-12-01 11:04:00 UTC',
          agent: 'coordinator',
          kind: 'brief',
          text: '@dev-320 Bundle: issues #320, #321 and #322',
        },
        {
          seq: 6,
          time: '2026-12-01 11:05:00 UTC',
          agent: 'coordinator',
          kind: 'brief',
          text: '@dev-330-331 Bundle: issues #330 and #331',
        },
      ],
      issues: {
        300: { number: 300, title: 'Bundle A', state: 'OPEN', labels: [] },
        301: { number: 301, title: 'Bundle B', state: 'OPEN', labels: [] },
        310: { number: 310, title: 'Paired A', state: 'OPEN', labels: [] },
        320: { number: 320, title: 'Bundle 320', state: 'OPEN', labels: [] },
        643: { number: 643, title: 'Real ticket', state: 'OPEN', labels: [] },
        123456: { number: 123456, title: 'Six-digit A', state: 'OPEN', labels: [] },
      },
      tombstones: {
        322: { issue: 322, closedAt: '2026-12-01T10:00:00Z' },
      },
    })
  );
  assert.deepEqual(
    snapWithCatalog.tickets.map((t) => t.issue).sort((a, b) => a - b),
    [300, 301, 310, 311, 320, 321, 322, 330, 331, 643, 123456, 123457]
  );
  // Prove transition backing and tombstone backing propagate dev-320 to 321 and 322,
  // and worker-number backing attaches dev-330-331 to both 330 and 331 with neither in catalog.
  for (const iss of [321, 322]) {
    const card = snapWithCatalog.tickets.find((t) => t.issue === iss);
    assert.ok(card.workers.some((w) => w.name === 'dev-320'), `#${iss} must carry dev-320`);
  }
  for (const iss of [330, 331]) {
    const card = snapWithCatalog.tickets.find((t) => t.issue === iss);
    assert.ok(card.workers.some((w) => w.name === 'dev-330-331'), `#${iss} must carry dev-330-331`);
  }

  // When repo catalog (issuesMap + tombstonesMap) is empty, legitimate phrase bundles still work.
  const snapEmptyCatalog = buildFullState(
    {},
    makeFixture({
      members: { 'dev-300': makeMember(1, { role: 'dev' }) },
      boardMsgs: [
        {
          seq: 1,
          time: '2026-12-01 11:00:00 UTC',
          agent: 'coordinator',
          kind: 'brief',
          text: '@dev-300 Bundle: issues #300 and #301 on one PR',
        },
      ],
    })
  );
  assert.deepEqual(
    snapEmptyCatalog.tickets.map((t) => t.issue).sort((a, b) => a - b),
    [300, 301]
  );
});

test('AC3: isPhantomBriefRow enforces all six classification guards', async () => {
  const { isPhantomBriefRow } = await import(METRICS_MOD);

  // Base phantom row: returns true.
  assert.equal(isPhantomBriefRow(makeRow(398929)), true);
  assert.equal(isPhantomBriefRow(makeRow(398929, { seenOnBoard: false })), false);

  // Also detects worker names from workerQuota429 and workerTokenUsage.
  assert.equal(
    isPhantomBriefRow(
      makeRow(398930, {
        workerMaxSteps: {},
        workerQuota429: { 'adv-rev-643': 1 },
      })
    ),
    true
  );
  assert.equal(
    isPhantomBriefRow(
      makeRow(398931, {
        workerMaxSteps: {},
        workerTokenUsage: { 'conv-1': { name: 'adv-rev-643', input_tokens: 100 } },
      })
    ),
    true
  );

  // Guard 1: synthetic 9xxxxxx workstreams are never touched.
  assert.equal(isPhantomBriefRow(makeRow(9_000_123)), false);
  assert.equal(isPhantomBriefRow(makeRow(0)), false);

  // Guard 2: merged or Gate 6 rows are never dropped.
  assert.equal(isPhantomBriefRow(makeRow(398929, { merged: true })), false);
  assert.equal(isPhantomBriefRow(makeRow(398929, { gate: 6 })), false);

  // Guard 3: PR number rules.
  assert.equal(isPhantomBriefRow(makeRow(398929, { prNumber: 900 })), false);
  const prOwners = new Map([
    [900, new Set([643])],
    [901, new Set([398929])],
    [902, new Set()],
  ]);
  assert.equal(isPhantomBriefRow(makeRow(398929, { prNumber: 900 }), null, { knownPrOwners: prOwners }), true);
  assert.equal(isPhantomBriefRow(makeRow(398929, { prNumber: 901 }), null, { knownPrOwners: prOwners }), false);
  assert.equal(isPhantomBriefRow(makeRow(398929, { prNumber: 902 }), null, { knownPrOwners: prOwners }), false);

  // Guard 4: real ticket titles are never dropped.
  assert.equal(isPhantomBriefRow(makeRow(398929, { title: 'Add phantom brief test' })), false);

  // Guard 5: empty workers, unnumbered workstream worker, or worker containing issue across all three sources.
  assert.equal(isPhantomBriefRow(makeRow(398929, { workerMaxSteps: {} })), false);
  assert.equal(
    isPhantomBriefRow(makeRow(398929, { workerMaxSteps: { 'dev-nit-analyst': 5 } })),
    false
  );
  assert.equal(
    isPhantomBriefRow(makeRow(398929, { workerMaxSteps: { 'dev-643': 5, 'dev-398929': 3 } })),
    false
  );
  assert.equal(
    isPhantomBriefRow(makeRow(398929, { workerQuota429: { 'dev-398929': 1 } })),
    false
  );
  assert.equal(
    isPhantomBriefRow(
      makeRow(398929, {
        workerTokenUsage: { 'conv-2': { name: 'dev-398929', input_tokens: 50 } },
      })
    ),
    false
  );
  assert.equal(
    isPhantomBriefRow(makeRow(301, { workerMaxSteps: { 'dev-300-301': 8 } })),
    false
  );

  // Guard 6: own evidence preserves the row.
  assert.equal(isPhantomBriefRow(makeRow(398929), new Set([398929])), false);
});

test('AC4: dropPhantomBriefRows and buildFullState prune seenOnBoard phantom rows while preserving valid rows', async (t) => {
  const { buildFullState, LedgerStore } = await import(BOARD_MAIN);
  const { repoDir, coordDir, runtimeDir, ledgerPath } = makeRepo(t);

  // Local evidence sources: transition (#643), archive (#701), gate_receipt (#702),
  // human_escape (#703 matching slug, #704 foreign slug), gh_meta_cache (#705, #706 tombstone),
  // and tickets markdown (#707).
  fs.writeFileSync(
    path.join(runtimeDir, 'transitions.jsonl'),
    JSON.stringify({ seq: 1, ts: '2026-12-01T09:00:00Z', issue: 643, event: 'PLAN_APPROVED' }) + '\n'
  );
  fs.writeFileSync(
    path.join(runtimeDir, 'archive.jsonl'),
    JSON.stringify({ archive_kind: 'transition', seq: 1, ts: '2026-11-30T09:00:00Z', issue: 701, event: 'MERGED' }) + '\n'
  );
  fs.writeFileSync(
    path.join(runtimeDir, 'gate_receipts.jsonl'),
    JSON.stringify({ ts: '2026-12-01T09:05:00Z', issue: 702, head_oid: 'abc1234', passed: true }) + '\n'
  );
  fs.writeFileSync(
    path.join(runtimeDir, 'human_escapes.jsonl'),
    [
      { repo_slug: SLUG, pr: 803, issue: 703, ts: '2026-12-01T09:10:00Z', classification: 'not_escape' },
      { repo_slug: 'other/repo', pr: 804, issue: 704, ts: '2026-12-01T09:10:00Z', classification: 'not_escape' },
    ]
      .map((x) => JSON.stringify(x))
      .join('\n') + '\n'
  );
  fs.writeFileSync(
    path.join(runtimeDir, 'gh_meta_cache.json'),
    JSON.stringify({
      issues: { 705: { number: 705, title: 'Issue #705', state: 'OPEN', labels: [] } },
      tombstones: { 706: { issue: 706, closedAt: '2026-12-01T09:00:00Z' } },
      open_prs: [],
      merged_prs: {},
    }) + '\n'
  );
  fs.mkdirSync(path.join(coordDir, 'tickets'), { recursive: true });
  fs.writeFileSync(path.join(coordDir, 'tickets', '707.md'), '# Ticket 707\n');

  const rows = [
    makeRow(398929), // phantom seenOnBoard: true -> DROP
    makeRow(398930, { prNumber: 900 }), // phantom attached to PR #900 owned by 643 -> DROP
    makeRow(704), // foreign human_escape slug only -> DROP
    makeRow(643, { workerMaxSteps: { 'dev-643': 10 } }), // own worker + transition -> KEEP
    makeRow(701), // archive evidence -> KEEP
    makeRow(702), // gate_receipts evidence -> KEEP
    makeRow(703), // matching human_escapes evidence -> KEEP
    makeRow(705), // gh_meta_cache issue -> KEEP
    makeRow(706), // gh_meta_cache tombstone -> KEEP
    makeRow(707), // tickets/707.md -> KEEP
    makeRow(708, { merged: true, gate: 6 }), // closed/merged -> KEEP
    makeRow(709, { title: 'Real ticket title' }), // real title -> KEEP
    makeRow(710), // live issuesMap entry (not in disk gh_meta_cache.json) -> KEEP via boardEvidence issuesMap leg
    makeRow(461, { workerMaxSteps: { 'dev-462': 10 } }), // live bundle sibling (dev-462 Closes #461, #462; zero disk evidence) -> KEEP via boardEvidence callback
    makeRow(9_000_421, { title: 'Workstream nit-analyst', workerMaxSteps: { 'adv-rev-643': 5 } }), // 9xxxxxx -> KEEP
  ];
  writeLedger(ledgerPath, rows);

  // _flush() / recordSnapshot() must NEVER drop phantom brief rows on its own.
  const store = new LedgerStore({ repoRoot: repoDir });
  store.recordSnapshot({
    repoSlug: SLUG,
    nowMs: Date.parse('2026-12-01T11:30:00Z'),
    tickets: [{ issue: 643, title: 'Fix parser edge case', gate: 3, workers: [{ name: 'dev-643', kind: 'dev', steps: 10 }] }],
  });
  assert.ok(
    store.getTicketRecords({ repoSlug: SLUG }).some((r) => r.issue === 398929),
    'recordSnapshot/_flush must not call dropPhantomBriefRows'
  );

  // buildFullState invokes dropPhantomBriefRows alongside dropCopyNumberRows.
  const nowMs = Date.parse('2026-12-01T12:00:00Z');
  buildFullState(
    {},
    makeFixture({
      nowMs,
      members: {
        'dev-643': makeMember(1, { role: 'dev' }),
        'adv-rev-643': makeMember(2, { role: 'adv-rev' }),
        'dev-462': makeMember(3, { role: 'dev' }),
      },
      prs: [
        {
          number: 900,
          title: 'Fix parser',
          head_branch: 'fix/643',
          head_oid: 'def900',
          is_draft: true,
          closing_issues: [643],
          pending_checks: [],
          failing_checks: [],
        },
      ],
      issues: {
        643: { number: 643, title: 'Fix parser edge case', state: 'OPEN', labels: [] },
        710: { number: 710, title: 'Live catalog issue', state: 'OPEN', labels: [] },
      },
      boardMsgs: [
        {
          seq: 1,
          time: '2026-12-01 11:00:00 UTC',
          agent: 'coordinator',
          kind: 'brief',
          text: '@adv-rev-643 [#643] Review PR #900\n- #398929: Check null\n- #398930: Check bounds',
        },
        {
          seq: 2,
          time: '2026-12-01 11:01:00 UTC',
          agent: 'coordinator',
          kind: 'brief',
          text: '@dev-462 [#462] Implement sibling fix. Closes #461, #462.',
        },
      ],
    }),
    { nowMs, ledgerStore: store }
  );

  const onDiskRecords = new LedgerStore({ ledgerPath, readOnly: true }).getTicketRecords({
    repoSlug: SLUG,
  });
  const keptOnDisk = onDiskRecords.map((r) => r.issue).sort((a, b) => a - b);
  assert.deepEqual(keptOnDisk, [461, 462, 643, 701, 702, 703, 705, 706, 707, 708, 709, 710, 9_000_421]);
  const row461 = onDiskRecords.find((r) => r.issue === 461);
  assert.equal(row461?.workerMaxSteps?.['dev-462'], 10, 'row 461 must be kept rather than recreated');
});

test('AC4: dropPhantomBriefRows fails closed on corrupt/unreadable runtime files or zero evidence', async (t) => {
  const { LedgerStore } = await import(BOARD_MAIN);

  // 0. Positive control on uncorrupted fixture: drops 398929 and keeps 643.
  {
    const { repoDir, runtimeDir, ledgerPath } = makeRepo(t);
    fs.writeFileSync(
      path.join(runtimeDir, 'transitions.jsonl'),
      JSON.stringify({ seq: 1, ts: '2026-12-01T09:00:00Z', issue: 643, event: 'PLAN_APPROVED' }) + '\n'
    );
    writeLedger(ledgerPath, [makeRow(398929), makeRow(643, { workerMaxSteps: { 'dev-643': 5 } })]);
    const store = new LedgerStore({ repoRoot: repoDir });
    assert.equal(store.dropPhantomBriefRows((n) => n === 643, SLUG), 1);
    assert.deepEqual(
      store.getTicketRecords({ repoSlug: SLUG }).map((r) => r.issue),
      [643]
    );
  }

  // 1. Zero evidence + no boardEvidence callback -> untouched.
  {
    const { repoDir, ledgerPath } = makeRepo(t);
    writeLedger(ledgerPath, [makeRow(398929)]);
    const store = new LedgerStore({ repoRoot: repoDir });
    assert.equal(store.dropPhantomBriefRows(null, SLUG), 0);
    assert.deepEqual(
      store.getTicketRecords({ repoSlug: SLUG }).map((r) => r.issue),
      [398929]
    );
  }

  // 2. Corrupt JSON in runtime files -> untouched even with boardEvidence.
  for (const [corruptFile, content] of [
    ['gh_meta_cache.json', '{corrupt-json'],
    ['transitions.jsonl', '{"issue":643,"event":"PLAN_APPROVED"}\n{broken\n'],
    ['archive.jsonl', '{broken\n'],
    ['gate_receipts.jsonl', '{broken\n'],
    ['human_escapes.jsonl', '{broken\n'],
  ]) {
    const { repoDir, runtimeDir, ledgerPath } = makeRepo(t);
    fs.writeFileSync(
      path.join(runtimeDir, 'transitions.jsonl'),
      JSON.stringify({ seq: 1, ts: '2026-12-01T09:00:00Z', issue: 643, event: 'PLAN_APPROVED' }) + '\n'
    );
    fs.writeFileSync(path.join(runtimeDir, corruptFile), content);
    writeLedger(ledgerPath, [makeRow(398929), makeRow(643, { workerMaxSteps: { 'dev-643': 5 } })]);
    const store = new LedgerStore({ repoRoot: repoDir });
    assert.equal(
      store.dropPhantomBriefRows((n) => n === 643, SLUG),
      0,
      `corrupt ${corruptFile} must leave all rows untouched`
    );
    assert.deepEqual(
      store.getTicketRecords({ repoSlug: SLUG }).map((r) => r.issue).sort((a, b) => a - b),
      [643, 398929]
    );
  }

  // 3. Unreadable file or unreadable tickets/ directory (chmod 000 when running non-root) -> untouched.
  if (typeof process.getuid === 'function' && process.getuid() !== 0) {
    const { repoDir, runtimeDir, ledgerPath } = makeRepo(t);
    const transPath = path.join(runtimeDir, 'transitions.jsonl');
    fs.writeFileSync(
      transPath,
      JSON.stringify({ seq: 1, ts: '2026-12-01T09:00:00Z', issue: 643, event: 'PLAN_APPROVED' }) + '\n'
    );
    writeLedger(ledgerPath, [makeRow(398929), makeRow(643, { workerMaxSteps: { 'dev-643': 5 } })]);
    const store = new LedgerStore({ repoRoot: repoDir });
    fs.chmodSync(transPath, 0o000);
    try {
      assert.equal(store.dropPhantomBriefRows((n) => n === 643, SLUG), 0);
      assert.deepEqual(
        store.getTicketRecords({ repoSlug: SLUG }).map((r) => r.issue).sort((a, b) => a - b),
        [643, 398929]
      );
    } finally {
      fs.chmodSync(transPath, 0o644);
    }

    const { repoDir: repo2, coordDir: coord2, runtimeDir: rt2, ledgerPath: lp2 } = makeRepo(t);
    fs.writeFileSync(
      path.join(rt2, 'transitions.jsonl'),
      JSON.stringify({ seq: 1, ts: '2026-12-01T09:00:00Z', issue: 643, event: 'PLAN_APPROVED' }) + '\n'
    );
    const ticketsDir2 = path.join(coord2, 'tickets');
    fs.mkdirSync(ticketsDir2, { recursive: true });
    fs.writeFileSync(path.join(ticketsDir2, '643.md'), '# 643\n');
    writeLedger(lp2, [makeRow(398929), makeRow(643, { workerMaxSteps: { 'dev-643': 5 } })]);
    const store2 = new LedgerStore({ repoRoot: repo2 });
    fs.chmodSync(ticketsDir2, 0o000);
    try {
      assert.equal(store2.dropPhantomBriefRows((n) => n === 643, SLUG), 0);
      assert.deepEqual(
        store2.getTicketRecords({ repoSlug: SLUG }).map((r) => r.issue).sort((a, b) => a - b),
        [643, 398929]
      );
    } finally {
      fs.chmodSync(ticketsDir2, 0o755);
    }
  }
});

test('AC4: computeScorecard filters phantom brief rows when transitions exist', async () => {
  const { computeScorecard } = await import(BOARD_MAIN);

  const records = [
    makeRow(643, {
      title: 'Fix parser edge case',
      gate: 6,
      merged: true,
      prNumber: 900,
      workerMaxSteps: { 'dev-643': 10 },
    }),
    makeRow(644), // phantom-shaped row WITH its own transition -> must stay counted
    makeRow(398929),
    makeRow(398930),
  ];
  const transitions = [
    { seq: 1, ts: '2026-12-01T10:00:00Z', issue: 643, pr: 900, event: 'MERGED', agent: 'pr-mgr' },
    { seq: 2, ts: '2026-12-01T10:05:00Z', issue: 644, event: 'PLAN_APPROVED', agent: 'coordinator' },
  ];

  const withTransitions = computeScorecard(records, { repoSlug: SLUG, transitions });
  assert.equal(withTransitions.kpis.trackedTickets, 2);
  assert.equal(withTransitions.totalTrackedAllTime, 2);

  const withoutTransitions = computeScorecard(records, { repoSlug: SLUG, transitions: [] });
  assert.equal(withoutTransitions.kpis.trackedTickets, 4);
});

test('AC5.1 (#151): body bullets, checklists, numbered items, second paragraphs, and fenced blocks with Closes never create phantom cards or ledger rows', async () => {
  const { buildFullState, LedgerStore } = await import(BOARD_MAIN);
  const { extractBriefIssueRefs, extractBriefBundleIssues } = await import(WORKSTREAMS_MOD);

  const checklistBrief = [
    '@test-rev-149 [#149] Audit regression tests for PR #910',
    '',
    'Acceptance checklist:',
    '- [ ] Verify fixture Closes #461, #462 stays ignored',
    '- [x] Confirm Closes #463 in checklist does not leak',
  ].join('\n');

  const bodyVariants = [
    ['bullet -', '@test-rev-149 [#149] Review PR #910\n- Closes #461, #462'],
    ['bullet *', '@test-rev-149 [#149] Review PR #910\n* Closes #464'],
    ['bullet •', '@test-rev-149 [#149] Review PR #910\n• Closes #475'],
    ['numbered dot', '@test-rev-149 [#149] Review PR #910\n1. Check Closes #465, #466'],
    ['numbered paren', '@test-rev-149 [#149] Review PR #910\n2) Verify Closes #467'],
    ['second paragraph', '@dev-149 [#149] Implement fix\n\nSecond paragraph mentions Closes #468, #469.'],
    ['heading', '@dev-149 [#149] Implement fix\n### Notes\nCloses #470'],
    ['blockquote', '@dev-149 [#149] Implement fix\n> Quoted: Closes #471'],
    ['backtick fence', '@dev-149 [#149] Implement fix\n```\nCloses #472, #473\n```'],
    ['tilde fence', '@dev-149 [#149] Implement fix\n~~~\nCloses #474\n~~~'],
    ['CRLF checklist', '@test-rev-149 [#149] Review PR #910\r\n- [ ] Closes #461, #462'],
    ['CR second paragraph', '@test-rev-149 [#149] Review PR #910\r\rCloses #461, #462'],
  ];

  assert.deepEqual(extractBriefIssueRefs(checklistBrief), {
    explicitIssues: [149],
    phraseIssues: [],
  });
  assert.deepEqual(extractBriefBundleIssues(checklistBrief), [149]);

  for (const [label, text] of bodyVariants) {
    assert.deepEqual(
      extractBriefIssueRefs(text),
      { explicitIssues: [149], phraseIssues: [] },
      `${label}: body Closes must not enter explicitIssues`
    );
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'phantom-closes-body-'));
  try {
    const store = new LedgerStore({ ledgerPath: path.join(tmpDir, 'ledger.jsonl') });
    const snap = buildFullState(
      {},
      makeFixture({
        members: { 'test-rev-149': makeMember(11, { role: 'test-rev' }) },
        boardMsgs: [
          {
            seq: 1,
            time: '2026-12-01 11:00:00 UTC',
            agent: 'coordinator',
            kind: 'brief',
            text: checklistBrief,
          },
        ],
        issues: {
          149: { number: 149, title: 'Restrict brief Closes scanning', state: 'OPEN', labels: [] },
        },
      }),
      { ledgerStore: store }
    );

    assert.deepEqual(
      snap.tickets.map((t) => t.issue),
      [149],
      'checklist Closes #461, #462 must not create phantom cards'
    );
    assert.deepEqual(
      store.getTicketRecords({ repoSlug: SLUG }).map((r) => r.issue),
      [149],
      'checklist Closes #461, #462 must not write phantom ledger rows'
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AC5.2 (#151): valid header Closes briefs stay intact across backticked, two-line, long line-1, 6-digit, and unmatched-quote headers', async () => {
  const { buildFullState } = await import(BOARD_MAIN);
  const { extractBriefIssueRefs } = await import(WORKSTREAMS_MOD);

  // Line-1 backticked bundle clause (both standalone and with Bundle label)
  assert.deepEqual(
    extractBriefIssueRefs('@dev-462 Implement sibling fix (`Closes #461, Closes #462`).'),
    { explicitIssues: [461, 462], phraseIssues: [] }
  );
  assert.deepEqual(
    extractBriefIssueRefs('@dev-462 Own Bundle 4B (`Closes #461, Closes #462`): implement glossary.')
      .explicitIssues,
    [461, 462]
  );

  // Two-line continuation header under 480 chars total
  const twoLine = '@dev-461 [#461] Implement paired fix\nCloses #461, #462.';
  assert.deepEqual(extractBriefIssueRefs(twoLine), {
    explicitIssues: [461, 462],
    phraseIssues: [],
  });

  // Continuation boundary at 480 chars must never split a #<digits> token (#461234 straddles 480)
  const pad480 = 'b'.repeat(480 - '@dev-461 [#461] \nCloses '.length - 3);
  const split480 = `@dev-461 [#461] ${pad480}\nCloses #461234`;
  assert.deepEqual(extractBriefIssueRefs(split480), {
    explicitIssues: [461],
    phraseIssues: [],
  });

  // When line 0 is already >= 480 chars, continuation lines must not be appended
  const line0At485 = `@dev-461 [#461] ${'b'.repeat(485 - '@dev-461 [#461] '.length)}\nCloses #462, #463.`;
  assert.deepEqual(extractBriefIssueRefs(line0At485), {
    explicitIssues: [461],
    phraseIssues: [],
  });

  // Long line 1 between 480 and 1,000 chars stays active, while >1,000 chars is trimmed safely
  const long700 = `@dev-461 [#461] ${'x'.repeat(680)} Closes #461, #462.`;
  assert.deepEqual(extractBriefIssueRefs(long700), {
    explicitIssues: [461, 462],
    phraseIssues: [],
  });
  const past1000 = `@dev-461 [#461] ${'x'.repeat(1005)} Closes #462, #463.`;
  assert.deepEqual(extractBriefIssueRefs(past1000), {
    explicitIssues: [461],
    phraseIssues: [],
  });
  // #462999 straddles index 1000 (16 + 973 + 8 = 997 -> '#46' before 1000, '2999' at >= 1000)
  const split1000 = `@dev-461 [#461] ${'x'.repeat(973)} Closes #462999`;
  assert.deepEqual(extractBriefIssueRefs(split1000), {
    explicitIssues: [461],
    phraseIssues: [],
  });

  // 6-digit Closes
  assert.deepEqual(
    extractBriefIssueRefs('@dev-123456 Implement shared config. Closes #123456, #123457.'),
    { explicitIssues: [123456, 123457], phraseIssues: [] }
  );

  // Unmatched double quotes ahead of Closes and Closes "#461"
  assert.deepEqual(
    extractBriefIssueRefs('@dev-461 [#461] Fix 5" screen layout. Closes #461, #462.'),
    { explicitIssues: [461, 462], phraseIssues: [] }
  );
  assert.deepEqual(
    extractBriefIssueRefs('@dev-461 [#461] Fix layout. Closes "#461", "#462".'),
    { explicitIssues: [461, 462], phraseIssues: [] }
  );

  // End-to-end card creation for two-line continuation bundle
  const snap = buildFullState(
    {},
    makeFixture({
      members: { 'dev-461': makeMember(12, { role: 'dev' }) },
      boardMsgs: [
        {
          seq: 1,
          time: '2026-12-01 11:00:00 UTC',
          agent: 'coordinator',
          kind: 'brief',
          text: twoLine,
        },
      ],
      issues: {
        461: { number: 461, title: 'Bundle part 1', state: 'OPEN', labels: [] },
      },
    })
  );
  assert.deepEqual(
    snap.tickets.map((t) => t.issue).sort((a, b) => a - b),
    [461, 462]
  );
});

test('AC5.3 (#151): header skips negated, example/dependency, and double-quoted Closes while preserving unrelated line-1 negation', async () => {
  const { buildFullState } = await import(BOARD_MAIN);
  const { extractBriefIssueRefs } = await import(WORKSTREAMS_MOD);

  for (const [label, text] of [
    ['do NOT use', '@dev-151 [#151] do NOT use Closes #461, #462 in commit messages'],
    ['NEVER write', '@dev-151 [#151] NEVER write Closes #461 in PR title'],
    ["don't emit", "@dev-151 [#151] don't emit Closes #461 here"],
    ['chained do NOT use', '@dev-151 [#151] do NOT use Closes #461 or Closes #462'],
    ['chained backticked', '@dev-151 [#151] do NOT use `Closes #461` or `Closes #462`'],
    ['fixture prefix', '@dev-151 [#151] fixture Closes #461, #462'],
    ['example: prefix', '@dev-151 [#151] example: Closes #461, #462'],
    ['e.g. prefix', '@dev-151 [#151] e.g. Closes #461, #462'],
    ['like prefix', '@dev-151 [#151] like "Closes #461, #462"'],
    ['matched double quotes', '@dev-151 [#151] Fix "non-header Closes #461, #462 clauses" in briefs'],
  ]) {
    assert.deepEqual(
      extractBriefIssueRefs(text),
      { explicitIssues: [151], phraseIssues: [] },
      `${label} must skip phantom header Closes`
    );
  }

  // Unrelated negation elsewhere on line 1 still creates all bundle cards
  const unrelatedNegation =
    '@dev-461 [#461] Avoid touching prod config. Closes #461, #462.';
  assert.deepEqual(extractBriefIssueRefs(unrelatedNegation), {
    explicitIssues: [461, 462],
    phraseIssues: [],
  });
  const snap = buildFullState(
    {},
    makeFixture({
      members: { 'dev-461': makeMember(13, { role: 'dev' }) },
      boardMsgs: [
        {
          seq: 1,
          time: '2026-12-01 11:00:00 UTC',
          agent: 'coordinator',
          kind: 'brief',
          text: unrelatedNegation,
        },
      ],
      issues: {
        461: { number: 461, title: 'Bundle part 1', state: 'OPEN', labels: [] },
      },
    })
  );
  assert.deepEqual(
    snap.tickets.map((t) => t.issue).sort((a, b) => a - b),
    [461, 462]
  );
});

test('AC5.4 (#151): resolveBriefEntryIssues gates unbacked foreign Closes on numbered workers while retaining bundles, backed reviewers, empty catalogs, and unnumbered workers', async () => {
  const { buildFullState, LedgerStore } = await import(BOARD_MAIN);
  const { resolveBriefEntryIssues } = await import(WORKSTREAMS_MOD);

  const catalogIssues = {
    151: { number: 151, title: 'Brief Closes guard', state: 'OPEN', labels: [] },
    452: { number: 452, title: 'Diagnostics', state: 'CLOSED', labels: [] },
    462: { number: 462, title: 'Bundle 462', state: 'OPEN', labels: [] },
  };
  const catalogTombstones = {
    453: { issue: 453, closedAt: '2026-12-01T10:00:00Z' },
  };

  // Overlapping single-named bundle worker retains uncached sibling #461
  const dev462Entry = {
    kind: 'brief',
    briefTargetWorker: 'dev-462',
    briefTagIssues: [462],
    briefClosesIssues: [461, 462],
    briefExplicitIssues: [462, 461],
    briefPhraseIssues: [],
  };
  assert.deepEqual(
    resolveBriefEntryIssues(dev462Entry, {
      issuesMap: catalogIssues,
      tombstonesMap: catalogTombstones,
    }),
    [462, 461]
  );

  // Non-excluded enforcement on new-shape entries (skipTrackerIssues and isKnownPrNotIssue)
  assert.deepEqual(
    resolveBriefEntryIssues(dev462Entry, {
      issuesMap: catalogIssues,
      tombstonesMap: catalogTombstones,
      skipTrackerIssues: new Set([461]),
    }),
    [462]
  );
  assert.deepEqual(
    resolveBriefEntryIssues(dev462Entry, {
      issuesMap: catalogIssues,
      tombstonesMap: catalogTombstones,
      isKnownPrNotIssue: (n) => n === 461,
    }),
    [462]
  );

  // briefTagIssues overlap leg without targetNums overlap retains uncached sibling #463
  assert.deepEqual(
    resolveBriefEntryIssues(
      {
        kind: 'brief',
        briefTargetWorker: 'adv-rev-900',
        briefTagIssues: [461],
        briefClosesIssues: [461, 463],
        briefExplicitIssues: [461, 463],
        briefPhraseIssues: [],
      },
      { issuesMap: catalogIssues, tombstonesMap: catalogTombstones }
    ),
    [461, 463]
  );

  // Backed PR-numbered reviewer retains catalog/tombstone/transition-backed Closes refs
  assert.deepEqual(
    resolveBriefEntryIssues(
      {
        kind: 'brief',
        briefTargetWorker: 'adv-rev-472-r3',
        briefTagIssues: [],
        briefClosesIssues: [452, 453, 454],
        briefExplicitIssues: [452, 453, 454],
        briefPhraseIssues: [],
      },
      {
        issuesMap: catalogIssues,
        tombstonesMap: catalogTombstones,
        transitionIssues: new Set([454]),
      }
    ),
    [452, 453, 454]
  );

  // Numbered worker with non-empty catalog drops unbacked foreign line-1 Closes refs
  assert.deepEqual(
    resolveBriefEntryIssues(
      {
        kind: 'brief',
        briefTargetWorker: 'dev-151',
        briefTagIssues: [151],
        briefClosesIssues: [999151],
        briefExplicitIssues: [151, 999151],
        briefPhraseIssues: [],
      },
      { issuesMap: catalogIssues, tombstonesMap: catalogTombstones }
    ),
    [151]
  );
  assert.deepEqual(
    resolveBriefEntryIssues(
      {
        kind: 'brief',
        briefTargetWorker: 'adv-rev-472',
        briefTagIssues: [],
        briefClosesIssues: [999472],
        briefExplicitIssues: [999472],
        briefPhraseIssues: [],
      },
      { issuesMap: catalogIssues, tombstonesMap: catalogTombstones }
    ),
    []
  );
  // Per-number backing filter retains backed #452 while dropping unbacked #999472
  assert.deepEqual(
    resolveBriefEntryIssues(
      {
        kind: 'brief',
        briefTargetWorker: 'adv-rev-472',
        briefTagIssues: [],
        briefClosesIssues: [452, 999472],
        briefExplicitIssues: [452, 999472],
        briefPhraseIssues: [],
      },
      { issuesMap: catalogIssues, tombstonesMap: catalogTombstones }
    ),
    [452]
  );

  // Empty catalog retains Closes refs even on numbered worker
  assert.deepEqual(
    resolveBriefEntryIssues(
      {
        kind: 'brief',
        briefTargetWorker: 'dev-151',
        briefTagIssues: [151],
        briefClosesIssues: [999151],
        briefExplicitIssues: [151, 999151],
        briefPhraseIssues: [],
      },
      { issuesMap: {}, tombstonesMap: {} }
    ),
    [151, 999151]
  );

  // Unnumbered workstream worker retains Closes refs even with loaded catalog
  assert.deepEqual(
    resolveBriefEntryIssues(
      {
        kind: 'brief',
        briefTargetWorker: 'dev-nit-analyst',
        briefTagIssues: [],
        briefClosesIssues: [999151],
        briefExplicitIssues: [999151],
        briefPhraseIssues: [],
      },
      { issuesMap: catalogIssues, tombstonesMap: catalogTombstones }
    ),
    [999151]
  );

  // Fallback for legacy entries supplying only briefExplicitIssues / briefBundleIssues
  assert.deepEqual(
    resolveBriefEntryIssues(
      {
        kind: 'brief',
        briefTargetWorker: 'dev-151',
        briefExplicitIssues: [151, 999151],
        briefPhraseIssues: [],
      },
      { issuesMap: catalogIssues, tombstonesMap: catalogTombstones }
    ),
    [151, 999151]
  );

  // End-to-end AC3 storage verification via buildFullState + LedgerStore
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'phantom-ac3-e2e-'));
  try {
    const store = new LedgerStore({ ledgerPath: path.join(tmpDir, 'ledger.jsonl') });
    const snap = buildFullState(
      {},
      makeFixture({
        members: { 'dev-151': makeMember(14, { role: 'dev' }) },
        boardMsgs: [
          {
            seq: 1,
            time: '2026-12-01 11:00:00 UTC',
            agent: 'coordinator',
            kind: 'brief',
            text: '@dev-151 [#151] Implement guard. Closes #999151.',
          },
        ],
        issues: {
          151: { number: 151, title: 'Brief Closes guard', state: 'OPEN', labels: [] },
        },
      }),
      { ledgerStore: store }
    );
    assert.deepEqual(
      snap.tickets.map((t) => t.issue),
      [151]
    );
    assert.deepEqual(
      store.getTicketRecords({ repoSlug: SLUG }).map((r) => r.issue),
      [151]
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AC5.5 (#151): archived-swarm buildFullState + LedgerStore startup cleanup drops checklist-sourced seenOnBoard phantom rows while keeping primary and live bundle sibling rows', async (t) => {
  const { buildFullState, LedgerStore } = await import(BOARD_MAIN);
  const { repoDir, runtimeDir, ledgerPath } = makeRepo(t);

  fs.writeFileSync(
    path.join(runtimeDir, 'transitions.jsonl'),
    JSON.stringify({ seq: 1, ts: '2026-12-01T09:00:00Z', issue: 149, event: 'PLAN_APPROVED' }) + '\n'
  );
  fs.writeFileSync(
    path.join(runtimeDir, 'gh_meta_cache.json'),
    JSON.stringify({
      issues: {
        149: { number: 149, title: 'Catalog gate for brief refs', state: 'OPEN', labels: [] },
        712: { number: 712, title: 'Live bundle primary', state: 'OPEN', labels: [] },
      },
      tombstones: {},
      open_prs: [],
      merged_prs: {},
    }) + '\n'
  );

  writeLedger(ledgerPath, [
    makeRow(149, { workerMaxSteps: { 'dev-149': 10, 'test-rev-149': 8 } }),
    makeRow(461, { workerMaxSteps: { 'test-rev-149': 8 } }),
    makeRow(462, { workerMaxSteps: { 'test-rev-149': 8 } }),
    makeRow(711, { workerMaxSteps: { 'dev-712': 6 } }),
    makeRow(712, { workerMaxSteps: { 'dev-712': 6 } }),
  ]);

  const store = new LedgerStore({ repoRoot: repoDir });
  const nowMs = Date.parse('2026-12-01T12:00:00Z');
  const snap = buildFullState(
    {},
    {
      nowMs,
      swarm: {
        id: 'swarm-archived-phantom-151',
        isLocalBoard: false,
        isArchived: true,
        isLive: false,
        title: 'Archived 151 Cleanup',
        members: {
          'dev-149': makeMember(1, { role: 'dev', killed: true }),
          'test-rev-149': makeMember(2, { role: 'test-rev', killed: true }),
          'dev-712': makeMember(3, { role: 'dev', killed: true }),
        },
      },
      repo: REPO_INFO,
      transitions: [{ seq: 1, ts: '2026-12-01T09:00:00Z', issue: 149, event: 'PLAN_APPROVED' }],
      boardMsgs: [
        {
          seq: 1,
          time: '2026-12-01 09:00:00 UTC',
          agent: 'coordinator',
          kind: 'brief',
          text: '@dev-149 [#149] Fix phantom brief cards.',
        },
        {
          seq: 2,
          time: '2026-12-01 09:30:00 UTC',
          agent: 'coordinator',
          kind: 'brief',
          text: '@test-rev-149 [#149] Audit tests for PR #910\n- [ ] Verify fixture Closes #461, #462',
        },
        {
          seq: 3,
          time: '2026-12-01 10:00:00 UTC',
          agent: 'coordinator',
          kind: 'brief',
          text: '@dev-712 [#712] Own bundle (`Closes #711, #712`).',
        },
      ],
      issues: {
        149: { number: 149, title: 'Catalog gate for brief refs', state: 'OPEN', labels: [] },
        712: { number: 712, title: 'Live bundle primary', state: 'OPEN', labels: [] },
      },
      tombstones: {},
      prs: [],
      prsUpdatedAt: nowMs,
    },
    { nowMs, ledgerStore: store }
  );

  assert.deepEqual(
    snap.tickets.map((ticket) => ticket.issue).sort((a, b) => a - b),
    [149, 711, 712]
  );

  const onDiskRecords = new LedgerStore({ ledgerPath, readOnly: true }).getTicketRecords({
    repoSlug: SLUG,
  });
  assert.deepEqual(
    onDiskRecords.map((r) => r.issue).sort((a, b) => a - b),
    [149, 711, 712]
  );
  assert.equal(onDiskRecords.find((r) => r.issue === 711)?.workerMaxSteps?.['dev-712'], 6);
});
