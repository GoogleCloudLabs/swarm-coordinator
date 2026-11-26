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


// Repeat-pattern cards. A card lists pull requests that were sent back for the same cause
// in the same area AND that share changed files or distinctive words in what was found.
// The card shows each pull request's own finding. Its count is the number of pull
// requests it lists. A rule is offered only when every pull request has a finding and the
// findings agree, and the rule is always quoted from a finding.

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
const { renderScorecardHtml } = await import('./_scorecard_page.mjs');
const { computeScorecard, resolveRecordArea, LedgerStore } = board;

const SLUG = 'acme-org/widget-api';
const T0 = Date.parse('2026-11-03T09:00:00Z');
const at = (minutes) => new Date(T0 + minutes * 60_000).toISOString().replace('.000Z', 'Z');

// A merged history row of a ticket whose pull request was sent back once.
function bounced(issue, pr, files = [], extra = {}) {
  return {
    key: `${SLUG}#${issue}`,
    repoSlug: SLUG,
    issue,
    title: `Ticket ${issue}`,
    gate: 6,
    merged: true,
    area: 'area:billing',
    prNumber: pr,
    bounceOrigins: ['CODE_BUG'],
    bounceCycles: 1,
    changedFiles: files,
    updatedAtMs: T0 + issue * 60_000,
    ...extra,
  };
}

let seq = 0;
// A change request on record for a pull request.
function change(issue, pr, reason, extra = {}) {
  seq += 1;
  return { seq, ts: at(seq), issue, pr, event: 'ADV_CHANGES_NEEDED', origin: 'CODE_BUG', reason, ...extra };
}

const REFUND = ['server/billing/refund.py', 'server/billing/ledger.py', 'server/billing/refund_api.py', 'tests/billing/test_refund.py'];

test('a pull request joins a card only when it shares changed files or distinctive words', () => {
  const rows = [
    bounced(1, 11, REFUND),
    // Changes one file, and the first pull request changes it too.
    bounced(2, 12, ['server/billing/refund.py']),
    // Same area and cause, but other files and another finding.
    bounced(3, 13, ['server/billing/invoice_pdf.py']),
    // Other files, but the finding uses the same words.
    bounced(4, 14, ['web/src/RefundButton.tsx']),
    // Shares one file of four: too little to say it is the same code.
    bounced(6, 16, ['server/billing/refund.py', 'server/billing/tax.py', 'server/billing/plans.py', 'server/billing/coupons.py']),
  ];
  const transitions = [
    change(1, 11, 'Refund retry skips the idempotency key'),
    change(3, 13, 'Invoice footer shows the wrong currency'),
    change(4, 14, 'Round 2: the retry path drops the idempotency key on refund'),
  ];
  const sc = computeScorecard(rows, { repoSlug: SLUG, transitions });
  assert.equal(sc.pitfallCandidates.length, 1);
  const card = sc.pitfallCandidates[0];
  assert.equal(card.key, 'area:billing::CODE_BUG::pr:11');
  assert.deepEqual(card.prs, [11, 12, 14]);
  assert.deepEqual(card.issues, [1, 2, 4]);
  assert.deepEqual([card.count, card.prCount], [3, 3]);
  // Each pull request with its own finding, and how it came to be on the card.
  assert.deepEqual(
    card.prFindings.map((f) => [f.pr, f.text, f.joinedBy]),
    [
      [11, 'Refund retry skips the idempotency key', 'first'],
      [12, '', 'files'],
      [14, 'the retry path drops the idempotency key on refund', 'words'],
    ]
  );
  assert.deepEqual(card.sharedFiles, ['server/billing/refund.py']);
  assert.ok(card.sharedWords.includes('idempotency') && card.sharedWords.includes('retry'));
  // One pull request has no finding, so nothing says the three are one problem.
  assert.equal(card.findingsAgree, false);
  assert.equal(card.suggestedRule, '');
  assert.equal(card.rec.verdict, 'analyze');
  assert.match(card.rec.why, /PR #12/);
  assert.match(card.rec.why, /no finding/);
  assert.equal(sc.operatorBrief.some((c) => c.candidateKey === card.key), false);
});

test('findings that agree give one rule, quoted from the latest finding', () => {
  const rows = [bounced(21, 21, REFUND), bounced(22, 22, REFUND.slice(0, 2))];
  const transitions = [
    change(21, 21, 'Round 1: Refund retry skips the idempotency key'),
    change(22, 22, 'Retry of a refund reuses no idempotency key'),
  ];
  const sc = computeScorecard(rows, { repoSlug: SLUG, transitions });
  const card = sc.pitfallCandidates[0];
  assert.deepEqual(card.prs, [21, 22]);
  assert.equal(card.findingsAgree, true);
  assert.equal(card.prFindings[1].joinedBy, 'files and words');
  assert.equal(
    card.suggestedRule,
    'In area:billing: Retry of a refund reuses no idempotency key (seen in PR #21, PR #22).'
  );
  assert.deepEqual(
    card.evidence.map((e) => [e.ref, e.text]),
    [
      ['PR #21', 'Refund retry skips the idempotency key'],
      ['PR #22', 'Retry of a refund reuses no idempotency key'],
    ]
  );
  assert.equal(card.rec.verdict, 'do');
  assert.equal(card.rec.actionKey, 'promote_pitfall');
  assert.match(card.rec.why, /\[area:billing\] bullet/);
  const brief = sc.operatorBrief.find((c) => c.candidateKey === card.key);
  assert.ok(brief, 'a card with a rule is in the brief');
  assert.equal(brief.operatorAction.ruleText, card.suggestedRule);

  // Findings that differ: the same files, two different problems. No rule.
  const differ = computeScorecard(rows, {
    repoSlug: SLUG,
    transitions: [
      change(21, 21, 'Refund retry skips the idempotency key'),
      change(22, 22, 'Ledger rounding loses a cent on split payments'),
    ],
  });
  const split = differ.pitfallCandidates[0];
  assert.deepEqual(split.prs, [21, 22]);
  assert.equal(split.findingsAgree, false);
  assert.equal(split.suggestedRule, '');
  assert.equal(split.rec.verdict, 'analyze');
  assert.match(split.rec.why, /findings differ/);
  assert.equal(differ.operatorBrief.some((c) => c.candidateKey === split.key), false);
});

test('two long findings that share only a couple of everyday words do not agree', () => {
  const rows = [bounced(25, 25, REFUND), bounced(26, 26, REFUND)];
  const transitions = [
    change(25, 25, 'The export job queries the study table once per target, so a large study takes minutes'),
    change(26, 26, 'Good guard on the missing study, but the target picker still shows archived entries after a reload'),
  ];
  const card = computeScorecard(rows, { repoSlug: SLUG, transitions }).pitfallCandidates[0];
  // The same files put them on one card, but the findings are two different problems.
  assert.deepEqual(card.prs, [25, 26]);
  assert.equal(card.prFindings[1].joinedBy, 'files');
  assert.equal(card.findingsAgree, false);
  assert.equal(card.suggestedRule, '');
  assert.equal(card.rec.verdict, 'analyze');
  // With other files they would not be on one card at all.
  const apart = computeScorecard([rows[0], bounced(26, 26, ['web/src/Picker.tsx'])], { repoSlug: SLUG, transitions });
  assert.deepEqual(apart.pitfallCandidates, []);
});

test('a round label, a cause name or an empty reason is never offered as a rule', () => {
  const rows = [bounced(31, 31, REFUND), bounced(32, 32, REFUND), bounced(33, 33, REFUND)];
  const transitions = [
    change(31, 31, 'Round 1'),
    change(32, 32, 'BOT_BLOCKER', { event: 'BOUNCE' }),
    change(33, 33, ''),
    change(33, 33, 'Round 2 (also WEAK_TESTS)'),
  ];
  const sc = computeScorecard(rows, { repoSlug: SLUG, transitions });
  assert.equal(sc.pitfallCandidates.length, 1);
  const card = sc.pitfallCandidates[0];
  assert.deepEqual(card.prs, [31, 32, 33]);
  assert.deepEqual(card.prFindings.map((f) => f.text), ['', '', '']);
  assert.deepEqual(card.evidence, []);
  assert.equal(card.evidenceBased, false);
  assert.equal(card.suggestedRule, '');
  assert.equal(card.lintable, false);
  assert.equal(card.rec.verdict, 'analyze');
  assert.match(card.rec.why, /no finding was recorded/);
  assert.doesNotMatch(JSON.stringify(card), /Round 1|Round 2|BOT_BLOCKER/);
  assert.doesNotMatch(JSON.stringify(sc.operatorBrief), /Round 1|Round 2|BOT_BLOCKER/);
  // With no rows at all for the cause there is no generic rule text either.
  const none = computeScorecard(rows, { repoSlug: SLUG });
  assert.equal(none.pitfallCandidates[0].suggestedRule, '');
});

test('the count is the number of pull requests, and equals the pull requests listed', () => {
  const rows = [
    // One pull request that closes three tickets.
    bounced(41, 41, REFUND),
    bounced(42, 41, REFUND),
    bounced(43, 41, REFUND),
    bounced(44, 44, REFUND),
    // The row holds no pull request number, but the ticket's records name one.
    bounced(45, 0, REFUND),
    // No pull request on record anywhere: it cannot be listed, so it is not counted.
    bounced(47, 0, REFUND),
  ];
  const transitions = [change(45, 46, 'Round 1')];
  const sc = computeScorecard(rows, { repoSlug: SLUG, transitions });
  assert.equal(sc.pitfallCandidates.length, 1);
  const card = sc.pitfallCandidates[0];
  assert.deepEqual(card.prs, [41, 44, 46]);
  assert.deepEqual(card.issues, [41, 42, 43, 44, 45]);
  assert.equal(card.count, 3);
  assert.equal(card.prCount, card.prs.length);
  assert.equal(card.prFindings.length, card.prs.length);
  assert.deepEqual(card.prFindings[0].issues, [41, 42, 43]);

  // One pull request alone is one event, however many tickets it closes.
  const one = computeScorecard(rows.slice(0, 3), { repoSlug: SLUG });
  assert.deepEqual(one.pitfallCandidates, []);
  assert.equal(one.singlePrBlips.length, 1);
  assert.deepEqual(one.singlePrBlips[0].prs, [41]);
  assert.deepEqual(one.singlePrBlips[0].issues, [41, 42, 43]);
  assert.equal(one.singlePrBlips[0].rec.verdict, 'dont');
});

test('only the named kinds of finding are called script-checkable', () => {
  const { SCRIPT_CHECKABLE_FINDINGS, scriptCheckableKind } = board;
  assert.ok(Array.isArray(SCRIPT_CHECKABLE_FINDINGS) && SCRIPT_CHECKABLE_FINDINGS.length >= 4);
  for (const entry of SCRIPT_CHECKABLE_FINDINGS) {
    assert.match(entry.kind, /^[a-z_]+$/);
    assert.ok(entry.label.length > 5, entry.kind);
    assert.ok(entry.words instanceof RegExp, entry.kind);
  }
  assert.equal(scriptCheckableKind('The lockfile was not updated'), 'lockfile');
  assert.equal(scriptCheckableKind('ruff reports an unsorted import block'), 'lint_format');
  assert.equal(scriptCheckableKind('mypy fails on the new handler'), 'type_check');
  assert.equal(scriptCheckableKind('Unused import left in billing/api.py'), 'unused_code');
  // Words the old check accepted that say nothing about what a script could test.
  for (const text of [
    'Config naming in the import wizard confuses new users',
    'The catalog page formats prices without a currency',
    'Environment banner hides the logout button',
    '',
    null,
  ]) {
    assert.equal(scriptCheckableKind(text), '', JSON.stringify(text));
  }

  const infra = { bounceOrigins: ['INFRA'] };
  const rows = [bounced(51, 51, REFUND, infra), bounced(52, 52, REFUND, infra)];
  // The cause alone (CI or tooling) does not make a finding script-checkable.
  const judgment = computeScorecard(rows, {
    repoSlug: SLUG,
    transitions: [
      change(51, 51, 'Deploy job timed out waiting for the runner', { origin: 'INFRA' }),
      change(52, 52, 'Deploy job timed out waiting for a runner slot', { origin: 'INFRA' }),
    ],
  }).pitfallCandidates[0];
  assert.equal(judgment.findingsAgree, true);
  assert.equal(judgment.lintable, false);
  assert.equal(judgment.checkKind, '');
  assert.equal(judgment.rec.actionKey, 'promote_pitfall');

  const sc = computeScorecard(rows, {
    repoSlug: SLUG,
    transitions: [
      change(51, 51, 'uv.lock was not regenerated after the dependency bump', { origin: 'INFRA' }),
      change(52, 52, 'Lockfile uv.lock not regenerated after a dependency change', { origin: 'INFRA' }),
    ],
  });
  const checkable = sc.pitfallCandidates[0];
  assert.equal(checkable.findingsAgree, true);
  assert.equal(checkable.lintable, true);
  assert.equal(checkable.checkKind, 'lockfile');
  assert.equal(checkable.rec.verdict, 'do');
  assert.equal(checkable.rec.actionKey, 'graduate_pitfall');
  assert.match(checkable.rec.why, /a script can check it/);
  assert.equal(sc.operatorBrief.find((c) => c.candidateKey === checkable.key).tierKey, 'deterministic_check');

  // Findings of a checkable kind that do not agree stay "needs analysis".
  const mixed = computeScorecard(rows, {
    repoSlug: SLUG,
    transitions: [
      change(51, 51, 'uv.lock was not regenerated after the dependency bump', { origin: 'INFRA' }),
      change(52, 52, 'Deploy job timed out waiting for a runner slot', { origin: 'INFRA' }),
    ],
  }).pitfallCandidates[0];
  assert.equal(mixed.lintable, false);
  assert.equal(mixed.rec.verdict, 'analyze');
});

test('an epic label is not an area; with no area label the area is inferred and marked so', () => {
  assert.equal(resolveRecordArea({ area: 'area:billing', changedFiles: ['docs/a.md'] }), 'area:billing');
  assert.equal(resolveRecordArea({ area: 'epic:checkout', changedFiles: ['docs/a.md'] }), 'inferred:docs');
  assert.equal(resolveRecordArea({ area: 'E#4', changedFiles: ['server/api/handler.py'] }), 'inferred:server');
  assert.equal(resolveRecordArea({ area: 'epic:checkout' }), 'unscoped');
  assert.equal(resolveRecordArea({ area: 'E#4' }, 'repo-wide'), 'repo-wide');

  const API = ['server/api/handler.py', 'server/api/routes.py'];
  const rows = [
    bounced(61, 61, API, { area: 'epic:checkout' }),
    bounced(62, 62, API, { area: 'E#4' }),
    bounced(63, 63, API, { area: 'unscoped' }),
  ];
  const transitions = [
    change(61, 61, 'Handler returns 500 when the cart is empty'),
    change(62, 62, 'Empty cart makes the handler return 500'),
    change(63, 63, 'Handler answers 500 for an empty cart'),
  ];
  const sc = computeScorecard(rows, { repoSlug: SLUG, transitions });
  assert.equal(sc.pitfallCandidates.length, 1);
  const card = sc.pitfallCandidates[0];
  assert.equal(card.area, 'inferred:server');
  assert.equal(card.areaInferred, true);
  assert.deepEqual(card.prs, [61, 62, 63]);
  assert.match(card.rec.why, /\[area:server\] bullet/);
  assert.deepEqual(sc.byArea.map((a) => a.area), ['inferred:server']);
  assert.doesNotMatch(JSON.stringify(sc), /epic:checkout|E#4/);
  // A labelled area is not marked as inferred.
  const labelled = computeScorecard(
    rows.map((r) => ({ ...r, area: 'area:api' })),
    { repoSlug: SLUG, transitions }
  ).pitfallCandidates[0];
  assert.deepEqual([labelled.area, labelled.areaInferred], ['area:api', false]);

  // The history row saves an area label only; an epic label is not saved as the area.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-pattern-area-'));
  try {
    const store = new LedgerStore({ ledgerPath: path.join(dir, 'ledger.jsonl') });
    const snap = (epic) => {
      store.recordSnapshot({ repoSlug: SLUG, nowMs: T0, tickets: [{ issue: 70, title: 'Ticket 70', gate: 3, epic }] });
      return store.getTicketRecords({ repoSlug: SLUG }).find((r) => r.issue === 70).area;
    };
    assert.equal(snap('epic:checkout'), 'unscoped');
    assert.equal(snap('area:billing'), 'area:billing');
    assert.equal(snap('epic:checkout'), 'area:billing');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the page shows each pull request with its finding, the inferred area, and a rule only when there is one', () => {
  const API = ['server/api/handler.py', 'server/api/routes.py'];
  const rows = [
    bounced(81, 81, API, { area: 'unscoped' }),
    bounced(82, 82, API, { area: 'unscoped' }),
    bounced(83, 83, REFUND),
    bounced(84, 84, REFUND),
  ];
  const transitions = [
    change(81, 81, 'Handler returns 500 when the cart is empty'),
    change(82, 82, 'Empty cart makes the handler return 500'),
    change(83, 83, 'Refund retry skips the idempotency key'),
    change(84, 84, 'Round 1'),
  ];
  const sc = computeScorecard(rows, { repoSlug: SLUG, transitions });
  assert.equal(sc.pitfallCandidates.length, 2);
  const html = renderScorecardHtml(sc, { expanded: { pitfalls: true } });
  // The card with a rule.
  assert.match(html, /server \(inferred\)/);
  assert.match(html, /2 pull requests/);
  assert.match(html, /PR #81: Handler returns 500 when the cart is empty/);
  assert.match(html, /PR #82: Empty cart makes the handler return 500/);
  assert.match(html, /In inferred:server: Empty cart makes the handler return 500 \(seen in PR #81, PR #82\)\./);
  // The card with no rule: each pull request is still listed, and nothing is offered.
  assert.match(html, /PR #83: Refund retry skips the idempotency key/);
  assert.match(html, /PR #84: no finding on record/);
  assert.match(html, /No rule is offered/);
  assert.equal((html.match(/data-promote-pitfall=/g) || []).length, 1);
  assert.equal((html.match(/data-copy-pitfall=/g) || []).length, 1);
  assert.equal((html.match(/data-graduate-pitfall=/g) || []).length, 0);
  assert.doesNotMatch(html, /Round 1|undefined|NaN/);
});

test('a finding on an earlier shared pull request is never copied onto later pull requests of the same tracker issues', () => {
  // Issues 127 and 132 are long-lived nit trackers. Earlier, PR #440 touched both and bounced
  // once; later, clean PRs #564 (on 127) and #557 (on 132) merged and replaced prNumber on the rows.
  const rows = [
    bounced(127, 564, ['web/src/PageA.tsx'], { area: 'area:dashboard' }),
    bounced(132, 557, ['web/src/PageB.tsx'], { area: 'area:dashboard' }),
  ];
  const transitions = [
    change(127, 440, 'Catalog alias false positives on model names and catalog_dir not plumbed'),
    change(132, 440, 'Catalog alias false positives on model names and catalog_dir not plumbed'),
    { seq: 900, ts: at(900), issue: 127, pr: 564, event: 'MERGED' },
    { seq: 901, ts: at(901), issue: 132, pr: 557, event: 'MERGED' },
  ];
  const sc = computeScorecard(rows, { repoSlug: SLUG, transitions });
  // Only ONE pull request (#440) actually bounced with that finding, so there is no repeat pattern.
  assert.deepEqual(sc.pitfallCandidates, []);
});

test('Gate 2 TESTS_CHANGES_NEEDED causes never leak into bounceOrigins or Gate 4/5 pitfall cards', () => {
  const { inferTicketFromSignals, findingText } = board;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-gate2-noleak-'));
  try {
    const store = new LedgerStore({ ledgerPath: path.join(dir, 'ledger.jsonl') });
    const transitions = [];
    const tickets = [];
    for (const [issue, pr] of [[101, 501], [102, 502]]) {
      const issueTr = [
        { seq: issue * 10 + 1, ts: at(1), issue, event: 'RED_TESTS_READY' },
        {
          seq: issue * 10 + 2,
          ts: at(2),
          issue,
          event: 'TESTS_CHANGES_NEEDED',
          round: 1,
          origin: 'WEAK_TESTS',
          test_category: 'WEAK_ASSERTION',
          reason: 'Assertion passes even when the handler skips validation.',
        },
        { seq: issue * 10 + 3, ts: at(3), issue, event: 'TESTS_APPROVED', round: 2 },
        { seq: issue * 10 + 4, ts: at(4), issue, pr, event: 'DRAFT_PR_OPEN' },
        { seq: issue * 10 + 5, ts: at(5), issue, pr, event: 'ADV_REVIEW_CLEAN', round: 1 },
        { seq: issue * 10 + 6, ts: at(6), issue, pr, event: 'TAKEOVER' },
        { seq: issue * 10 + 7, ts: at(7), issue, pr, event: 'MERGED' },
      ];
      transitions.push(...issueTr);
      const inferred = inferTicketFromSignals({
        issue,
        webBaseUrl: 'https://github.com/acme-org/widget-api',
        ghIssue: { number: issue, title: `Ticket ${issue}`, state: 'CLOSED', labels: ['area:billing'] },
        pr: { number: pr, title: `PR ${pr}`, is_draft: false, state: 'MERGED', changed_files: ['server/billing/api.py'] },
        events: [
          {
            seq: issue * 10 + 2,
            agent: `test-rev-${issue}`,
            kind: 'post',
            event: 'TESTS_CHANGES_NEEDED',
            rawText: `[#${issue}] TESTS_CHANGES_NEEDED ORIGIN:WEAK_TESTS`,
            text: 'TESTS_CHANGES_NEEDED ORIGIN:WEAK_TESTS',
          },
        ],
        issueTransitions: issueTr,
        issueWorkers: [],
      });
      assert.deepEqual(inferred.bounceOrigins, [], 'Gate 2 cause must not enter Gate 4/5 bounceOrigins');
      tickets.push({ ...inferred, prNumber: pr, changedFiles: ['server/billing/api.py'] });
    }
    store.recordSnapshot({ repoSlug: SLUG, nowMs: T0, tickets });
    const rows = store.getTicketRecords({ repoSlug: SLUG });
    const sc = computeScorecard(rows, { repoSlug: SLUG, transitions });
    assert.equal(sc.kpis.gate4Clean.pct, 100);
    assert.equal(sc.kpis.bounced.pct, 0);
    assert.deepEqual(sc.pitfallCandidates, [], 'clean Gate 4/5 PRs must not form a pitfall card from Gate 2 churn');

    // Non-Latin findings in Cyrillic and CJK scripts count as findings just like in Python.
    assert.ok(findingText('Round 1: Цикл повтора теряет последний элемент при полной очереди'));
    assert.ok(findingText('Round 1: 重试循环在队列满时丢失最后一项'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
