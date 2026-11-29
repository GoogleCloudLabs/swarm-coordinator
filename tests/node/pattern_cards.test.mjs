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
import { readBoardUiSource } from './_board_ui_src.mjs';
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
const demoFixtures = await import(path.join(BOARD_DIR, 'demo_fixtures.mjs'));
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
  assert.match(card.rec.why, /asked for changes/i);
  assert.match(card.rec.why, /not written down/i);
  assert.match(card.rec.why, /review comment/i);
  assert.doesNotMatch(card.rec.why, /no finding on record/i);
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
  assert.match(card.rec.why, /asked for changes/i);
  assert.match(card.rec.why, /not written down/i);
  assert.match(card.rec.why, /review comment/i);
  assert.doesNotMatch(card.rec.why, /no finding on record|no finding was recorded/i);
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
  assert.match(html, /PR #84: finding not recorded/);
  assert.doesNotMatch(html, /no finding on record/i);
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

// Runs the real renderScorecard() + click listener in sidecars/board/app.js and forwards
// any "Ask Coordinator to Analyze" action through real board.executeOperatorAction().
async function runRealAnalyzeFromCard(sc, { list = 'pitfallCandidates', cardIndex = 0, repoSlug = SLUG } = {}) {
  const appJs = readBoardUiSource(BOARD_DIR);
  const scMatch = /function renderScorecard\(\)\s*\{[\s\S]*?\n\}/.exec(appJs);
  const linkMatch = /function linkifyRepoRefs\([^)]*\)\s*\{[\s\S]*?\n\}/.exec(appJs);
  assert.ok(scMatch && linkMatch, 'Expected renderScorecard and linkifyRepoRefs in app.js');
  const escFn = (s) =>
    String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  const listeners = [];
  const root = {
    innerHTML: '',
    querySelectorAll(sel) {
      const attr = /^\[([a-z-]+)\]$/.exec(sel)?.[1];
      if (!attr) return [];
      return [...root.innerHTML.matchAll(new RegExp(`${attr}="([^"]*)"`, 'g'))].map((m) => ({
        getAttribute: (name) => (name === attr ? m[1] : null),
        addEventListener: (ev, cb) => listeners.push({ attr, value: m[1], ev, cb }),
      }));
    },
  };
  const ui = {
    activeView: 'scorecard',
    scorecardWindow: 'all',
    scorePanelsExpanded: { latency: true, ciFailures: true, humanEscapes: true, pitfalls: true },
    lastScorecard: {
      repo: { repoSlug, webBaseUrl: `https://github.com/${repoSlug}` },
      ...sc,
    },
  };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-analyze-ui-'));
  fs.mkdirSync(path.join(tmpDir, '.agents', 'coordinator'), { recursive: true });
  const prevDataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = path.join(tmpDir, 'data');
  const sentMsgs = [];
  const dispatchedPayloads = [];
  try {
    const ctx = {
      snap: {
        repo: { repoSlug, repoRoot: tmpDir, ghCli: 'gh' },
        swarm: { id: '11111111-2222-3333-4444-555555555555', mode: 'swarm' },
        tickets: [],
        daemons: [],
      },
      sendToConversation: (_convId, msg) => sentMsgs.push(msg),
    };
    const render = new Function(
      'document',
      'ui',
      'esc',
      'tipAttr',
      'safeHref',
      'currentWebBaseUrl',
      'renderIssueRefLink',
      'openFileInHost',
      'syncUrlQuery',
      'pollScorecard',
      'copyTextToClipboard',
      'showToast',
      'postOperatorAction',
      'syncTooltipAtPointer',
      `${linkMatch[0]}; ${scMatch[0]}; return renderScorecard;`
    )(
      { getElementById: (id) => (id === 'scorecard-root' ? root : null) },
      ui,
      escFn,
      (t, b) => `data-tip-title="${escFn(t)}" data-tip="${escFn(b)}"`,
      (u) => u || '#',
      () => `https://github.com/${repoSlug}`,
      ({ issue }) => `#${issue}`,
      () => {},
      () => {},
      async () => {},
      async () => true,
      () => {},
      async (payload) => {
        dispatchedPayloads.push(payload);
        const res = await board.executeOperatorAction(payload, ctx);
        return Boolean(res?.ok);
      },
      () => {}
    );
    render();
    const html = root.innerHTML;
    const btn = listeners.find(
      (l) => l.attr === 'data-analyze-item' && l.value === `${list}:${cardIndex}`
    );
    if (btn) await btn.cb();
    return { html, sentMsgs, dispatchedPayloads };
  } finally {
    if (prevDataDir === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevDataDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

test('two-label issues choose the label matching most changed files and carry area provenance into Needs Analysis', async () => {
  const { inferTicketFromSignals } = board;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-multi-area-'));
  try {
    const store = new LedgerStore({ ledgerPath: path.join(dir, 'ledger.jsonl') });
    // Ticket 1 has two labels (area:docs listed after area:cli, and area:cli sorts first),
    // while all changed files are docs -> must land in area:docs.
    const makeTicket = (issue, pr, labels, files) =>
      inferTicketFromSignals({
        issue,
        webBaseUrl: `https://github.com/${SLUG}`,
        ghIssue: { number: issue, title: `Ticket ${issue}`, state: 'CLOSED', labels },
        pr: { number: pr, title: `PR ${pr}`, is_draft: false, state: 'MERGED', changed_files: files },
        events: [],
        issueTransitions: [
          { seq: issue * 10 + 1, ts: at(1), issue, pr, event: 'ADV_CHANGES_NEEDED', origin: 'CODE_BUG', reason: 'Round 1' },
          { seq: issue * 10 + 2, ts: at(2), issue, pr, event: 'MERGED' },
        ],
        issueWorkers: [],
      });

    // Simulate Gate 1 before changed files exist, then Gate 6 with docs files: ledger updates area.
    const early = makeTicket(201, 601, ['area:cli', 'area:docs'], []);
    store.recordSnapshot({ repoSlug: SLUG, nowMs: T0, tickets: [early] });
    assert.equal(store.getTicketRecords({ repoSlug: SLUG }).find((r) => r.issue === 201).area, 'area:cli');

    const docsFiles = ['docs/triage.md', 'README.md'];
    const t201 = makeTicket(201, 601, ['area:cli', 'area:docs'], docsFiles);
    const t202 = makeTicket(202, 602, ['area:docs', 'area:cli'], ['docs/code-map.md', 'docs/triage.md']);
    assert.equal(t201.area, 'area:docs');
    assert.equal(t202.area, 'area:docs');
    store.recordSnapshot({ repoSlug: SLUG, nowMs: T0 + 60_000, tickets: [t201, t202] });

    const rows = store.getTicketRecords({ repoSlug: SLUG });
    const sc = computeScorecard(rows, {
      repoSlug: SLUG,
      transitions: [
        change(201, 601, 'Round 1'),
        change(202, 602, 'Round 1'),
      ],
    });
    assert.equal(sc.byArea.length, 1);
    assert.equal(sc.byArea[0].area, 'area:docs');
    assert.equal(sc.byArea[0].tickets, 2);
    assert.equal(sc.pitfallCandidates.length, 1);
    const card = sc.pitfallCandidates[0];
    assert.equal(card.area, 'area:docs');
    assert.equal(card.areaInferred, false);
    assert.equal(card.areaSource, 'changed_files');
    assert.deepEqual(card.otherAreaLabels, ['area:cli']);

    const { sentMsgs } = await runRealAnalyzeFromCard(sc);
    assert.equal(sentMsgs.length, 1);
    assert.match(sentMsgs[0], /area from issue labels, chosen by changed files/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('multi-area tie, no-match, folder-segment, single-label, zero-label, and multi-ticket PR edge cases', async () => {
  // 1. Folder-segment match: area:billing matches server/billing/refund.py even though inferAreaSlug -> server.
  const folderWinner = resolveRecordArea({
    area: 'area:alpha',
    areas: ['area:alpha', 'area:billing'],
    changedFiles: ['server/billing/refund.py'],
  });
  assert.equal(folderWinner, 'area:billing');

  // 2. Single-file inferAreaSlug match: area:frontend matches web/src/App.tsx / Button.tsx.
  const inferWinner = resolveRecordArea({
    area: 'area:alpha',
    areas: ['area:alpha', 'area:frontend'],
    changedFiles: ['components/Button.tsx'],
  });
  assert.equal(inferWinner, 'area:frontend');

  // 3. Tie & no-match: lexicographically first label wins, provenance says files did not decide + names other labels.
  for (const [label, files] of [
    ['tie', ['docs/a.md', 'cli/b.py']],
    ['no-match', ['scripts/check.sh']],
  ]) {
    const rows = [
      bounced(211, 711, files, { area: 'area:docs', areas: ['area:docs', 'area:cli'] }),
      bounced(212, 712, files, { area: 'area:docs', areas: ['area:docs', 'area:cli'] }),
    ];
    const sc = computeScorecard(rows, {
      repoSlug: SLUG,
      transitions: [change(211, 711, 'Round 1'), change(212, 712, 'Round 1')],
    });
    const card = sc.pitfallCandidates[0];
    assert.equal(card.area, 'area:cli', label);
    assert.equal(card.areaSource, 'tie_lexicographic', label);
    assert.deepEqual(card.otherAreaLabels, ['area:docs'], label);
    const { sentMsgs } = await runRealAnalyzeFromCard(sc);
    assert.match(sentMsgs[0], /area from issue labels \(files did not decide; other labels: area:docs\)/i, label);
  }

  // 4. Single-label issue keeps its label even when files sit elsewhere, and prompt says "area from issue label".
  {
    const rows = [
      bounced(221, 721, ['server/billing/refund.py'], { area: 'area:docs' }),
      bounced(222, 722, ['server/billing/refund.py'], { area: 'area:docs' }),
    ];
    const sc = computeScorecard(rows, {
      repoSlug: SLUG,
      transitions: [change(221, 721, 'Round 1'), change(222, 722, 'Round 1')],
    });
    assert.equal(sc.pitfallCandidates[0].area, 'area:docs');
    assert.equal(sc.pitfallCandidates[0].areaSource, 'issue_label');
    const { sentMsgs } = await runRealAnalyzeFromCard(sc);
    assert.match(sentMsgs[0], /area from issue label\b/i);
    assert.doesNotMatch(sentMsgs[0], /files did not decide|chosen by changed files/i);
  }

  // 5. Zero-label issue keeps inferred-from-files fallback and prompt says "area guessed from changed files",
  // and falls back to repo-wide when neither labels nor files give an area.
  {
    const rows = [
      bounced(231, 731, ['server/api/handler.py'], { area: 'unscoped' }),
      bounced(232, 732, ['server/api/handler.py'], { area: 'unscoped' }),
    ];
    const sc = computeScorecard(rows, {
      repoSlug: SLUG,
      transitions: [change(231, 731, 'Round 1'), change(232, 732, 'Round 1')],
    });
    assert.equal(sc.pitfallCandidates[0].area, 'inferred:server');
    assert.equal(sc.pitfallCandidates[0].areaSource, 'inferred');
    const { sentMsgs } = await runRealAnalyzeFromCard(sc);
    assert.match(sentMsgs[0], /area guessed from changed files/i);
  }
  {
    const rows = [
      bounced(233, 733, ['scripts/check.sh'], { area: 'unscoped' }),
      bounced(234, 734, ['scripts/check.sh'], { area: 'unscoped' }),
    ];
    const sc = computeScorecard(rows, {
      repoSlug: SLUG,
      transitions: [change(233, 733, 'Round 1'), change(234, 734, 'Round 1')],
    });
    const card = sc.pitfallCandidates[0];
    assert.equal(card.area, 'repo-wide');
    assert.equal(card.areaInferred, true);
    assert.equal(card.areaSource, 'repo_wide');
    const { sentMsgs } = await runRealAnalyzeFromCard(sc);
    assert.match(sentMsgs[0], /no area label or matching changed files \(repo-wide\)/i);
    assert.doesNotMatch(sentMsgs[0], /area from issue label/i);
  }

  // 6. Multi-ticket PR and mixed-member cluster edge cases:
  // (a) Compound PR closes one area:billing ticket and one area:docs ticket, all files in docs/ -> area:docs.
  // (b) Compound PR closes one multi-label [area:billing, area:docs] ticket and one [area:docs] ticket, files in server/billing/ -> area:billing.
  // (c) Mixed cluster where one PR has a single label (area:cli) and the other has two labels (area:docs, area:cli)
  //     with an unmatched file (scripts/check.sh -> tie_lexicographic), tested in both PR-number orders.
  {
    const rows = [
      bounced(241, 741, ['docs/triage.md'], { area: 'area:billing' }),
      bounced(242, 741, ['docs/triage.md'], { area: 'area:docs' }),
      bounced(243, 742, ['docs/triage.md'], { area: 'area:docs' }),
    ];
    const sc = computeScorecard(rows, {
      repoSlug: SLUG,
      transitions: [change(241, 741, 'Round 1'), change(243, 742, 'Round 1')],
    });
    assert.equal(sc.pitfallCandidates.length, 1);
    assert.equal(sc.pitfallCandidates[0].area, 'area:docs');
    assert.equal(sc.pitfallCandidates[0].areaSource, 'changed_files');
    assert.deepEqual(sc.pitfallCandidates[0].otherAreaLabels, ['area:billing']);
    const { sentMsgs } = await runRealAnalyzeFromCard(sc);
    assert.match(sentMsgs[0], /area from issue labels, chosen by changed files/i);
  }
  {
    const rows = [
      bounced(251, 751, ['server/billing/refund.py'], { area: 'area:docs', areas: ['area:billing', 'area:docs'] }),
      bounced(252, 751, ['server/billing/refund.py'], { area: 'area:docs' }),
      bounced(253, 752, ['server/billing/refund.py'], { area: 'area:billing' }),
    ];
    const sc = computeScorecard(rows, {
      repoSlug: SLUG,
      transitions: [change(251, 751, 'Round 1'), change(253, 752, 'Round 1')],
    });
    assert.equal(sc.pitfallCandidates.length, 1);
    assert.equal(sc.pitfallCandidates[0].area, 'area:billing');
    assert.equal(sc.pitfallCandidates[0].areaSource, 'changed_files');
    assert.deepEqual(sc.pitfallCandidates[0].otherAreaLabels, ['area:docs']);
  }
  for (const [label, multiPr, singlePr] of [
    ['multi-label first', 801, 802],
    ['single-label first', 804, 803],
  ]) {
    const rows = [
      bounced(255, multiPr, ['scripts/check.sh'], { area: 'area:docs', areas: ['area:docs', 'area:cli'] }),
      bounced(256, singlePr, ['scripts/check.sh'], { area: 'area:cli' }),
    ];
    const sc = computeScorecard(rows, {
      repoSlug: SLUG,
      transitions: [change(255, multiPr, 'Round 1'), change(256, singlePr, 'Round 1')],
    });
    assert.equal(sc.pitfallCandidates.length, 1, label);
    const card = sc.pitfallCandidates[0];
    assert.equal(card.area, 'area:cli', label);
    assert.equal(card.areaSource, 'tie_lexicographic', label);
    assert.deepEqual(card.otherAreaLabels, ['area:docs'], label);
    const { sentMsgs } = await runRealAnalyzeFromCard(sc);
    assert.match(sentMsgs[0], /area from issue labels \(files did not decide; other labels: area:docs\)/i, label);
  }
});

test('label-only change-request reasons say finding not recorded and explain review asked for changes', async () => {
  const rows = [bounced(261, 761, REFUND), bounced(262, 762, REFUND), bounced(263, 763, REFUND)];
  const transitions = [
    change(261, 761, 'Round 1'),
    change(262, 762, 'BOT_BLOCKER'),
    change(263, 763, '5 review threads'),
  ];
  const sc = computeScorecard(rows, { repoSlug: SLUG, transitions });
  const card = sc.pitfallCandidates[0];
  assert.doesNotMatch(card.rec.why, /no finding on record|no finding was recorded/i);
  assert.match(card.rec.why, /asked for changes/i);
  assert.match(card.rec.why, /not written down/i);
  assert.match(card.rec.why, /review comment/i);

  const { html, sentMsgs } = await runRealAnalyzeFromCard(sc);
  assert.match(html, /PR #761[^<]*<\/a>: finding not recorded/);
  assert.match(html, /PR #762[^<]*<\/a>: finding not recorded/);
  assert.match(html, /PR #763[^<]*<\/a>: finding not recorded/);
  assert.doesNotMatch(html, /no finding on record/i);
  assert.equal(sentMsgs.length, 1);
  assert.doesNotMatch(sentMsgs[0], /no finding on record/i);
  assert.match(sentMsgs[0], /asked for changes/i);
  assert.match(sentMsgs[0], /not written down/i);
  assert.match(sentMsgs[0], /review comment/i);
});

test('rows only in runtime/archive.jsonl carry their finding into the card and Needs Analysis prompt', async () => {
  const { buildRepoScorecard } = board;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-archive-findings-'));
  try {
    const runtimeDir = path.join(dir, '.agents', 'coordinator', 'runtime');
    fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
    fs.mkdirSync(runtimeDir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.git', 'config'),
      `[remote "origin"]\n\turl = https://github.com/${SLUG}.git\n`,
      'utf8'
    );
    // Only archive.jsonl exists; transitions.jsonl is absent.
    const archived = [
      {
        archive_kind: 'transition',
        seq: 1,
        ts: at(10),
        issue: 271,
        pr: 771,
        event: 'ADV_CHANGES_NEEDED',
        origin: 'CODE_BUG',
        reason: 'Round 1: Refund retry skips the idempotency key',
      },
      {
        archive_kind: 'transition',
        seq: 2,
        ts: at(20),
        issue: 272,
        pr: 772,
        event: 'ADV_CHANGES_NEEDED',
        origin: 'CODE_BUG',
        reason: 'Round 1: Ledger rounding loses a cent on split payments',
      },
    ];
    fs.writeFileSync(
      path.join(runtimeDir, 'archive.jsonl'),
      archived.map((r) => JSON.stringify(r)).join('\n') + '\n',
      'utf8'
    );

    const records = [bounced(271, 771, REFUND), bounced(272, 772, REFUND)];
    const sc = buildRepoScorecard({ repoRoot: dir, repoSlug: SLUG, records });
    assert.equal(sc.pitfallCandidates.length, 1);
    const card = sc.pitfallCandidates[0];
    assert.equal(card.rec.verdict, 'analyze');
    assert.deepEqual(
      card.prFindings.map((f) => [f.pr, f.text]),
      [
        [771, 'Refund retry skips the idempotency key'],
        [772, 'Ledger rounding loses a cent on split payments'],
      ]
    );

    const { html, sentMsgs } = await runRealAnalyzeFromCard(sc);
    assert.match(html, /PR #771[^<]*<\/a>: Refund retry skips the idempotency key/);
    assert.match(html, /PR #772[^<]*<\/a>: Ledger rounding loses a cent on split payments/);
    assert.equal(sentMsgs.length, 1);
    assert.match(sentMsgs[0], /Refund retry skips the idempotency key/);
    assert.match(sentMsgs[0], /Ledger rounding loses a cent on split payments/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Needs Analysis for ciFailures and humanEscapes omits Area source when no server-computed source exists', async () => {
  const sc = computeScorecard([bounced(281, 781, REFUND)], {
    repoSlug: SLUG,
    ciFailures: [
      { id: 'ci-1', repo_slug: SLUG, pr: 781, issue: 281, area: 'area:global', check_name: 'build', category: 'REPEATABLE_PITFALL', occurrences: 1 },
    ],
    humanEscapes: [
      { repo_slug: SLUG, pr: 782, issue: 282, area: 'area:cli', distilled: false, reviewer_comments: [] },
    ],
  });
  const ciRes = await runRealAnalyzeFromCard(sc, { list: 'ciFailures', cardIndex: 0 });
  assert.equal(ciRes.sentMsgs.length, 1);
  assert.doesNotMatch(ciRes.sentMsgs[0], /Area source:|area from issue label/i);
  assert.doesNotMatch(ciRes.sentMsgs[0], /Shared files:|needs no area tag|member areas/i);

  const escRes = await runRealAnalyzeFromCard(sc, { list: 'humanEscapes', cardIndex: 0 });
  assert.equal(escRes.sentMsgs.length, 1);
  assert.doesNotMatch(escRes.sentMsgs[0], /Area source:|area from issue label/i);
  assert.doesNotMatch(escRes.sentMsgs[0], /Shared files:|needs no area tag|member areas/i);

  // Even a direct API call with a bare area and no areaSource/areaProvenance must not claim "area from issue label".
  const direct = await runRealAnalyzeFromCard(
    {
      ...sc,
      pitfallCandidates: [
        {
          key: 'area:cli::CODE_BUG::pr:999',
          area: 'area:cli',
          origin: 'CODE_BUG',
          count: 2,
          prCount: 2,
          prs: [999, 1000],
          issues: [299, 300],
          prFindings: [],
          rec: { verdict: 'analyze', actionKey: 'analyze_item', why: 'Check PR #999.' },
        },
      ],
    },
    { list: 'pitfallCandidates', cardIndex: 0 }
  );
  assert.equal(direct.sentMsgs.length, 1);
  assert.doesNotMatch(direct.sentMsgs[0], /Area source:|area from issue label/i);
});

test('AC1: PRs with different area labels that share changed files (same cause) land in one group', () => {
  const rows = [
    bounced(301, 901, ['sidecars/board/main.mjs', 'sidecars/board/app.js'], { area: 'area:board' }),
    bounced(302, 902, ['sidecars/board/main.mjs'], { area: 'area:scorecard' }),
  ];
  const transitions = [change(301, 901, 'Round 1'), change(302, 902, 'Round 1')];
  const sc = computeScorecard(rows, { repoSlug: SLUG, transitions });
  assert.equal(sc.pitfallCandidates.length, 1);
  const card = sc.pitfallCandidates[0];
  assert.deepEqual(card.prs, [901, 902]);
  assert.equal(card.prCount, 2);
  assert.deepEqual(
    card.prFindings.map((f) => [f.pr, f.joinedBy]),
    [
      [901, 'first'],
      [902, 'files'],
    ]
  );
  assert.deepEqual(card.sharedFiles, ['sidecars/board/main.mjs']);

  // Different bounce causes sharing the same file must still stay apart.
  const diffCause = computeScorecard(
    [
      bounced(303, 903, ['sidecars/board/main.mjs'], { area: 'area:board', bounceOrigins: ['CODE_BUG'] }),
      bounced(304, 904, ['sidecars/board/main.mjs'], { area: 'area:scorecard', bounceOrigins: ['WEAK_TESTS'] }),
    ],
    {
      repoSlug: SLUG,
      transitions: [
        change(303, 903, 'Round 1', { origin: 'CODE_BUG' }),
        change(304, 904, 'Round 1', { origin: 'WEAK_TESTS' }),
      ],
    }
  );
  assert.deepEqual(diffCause.pitfallCandidates, []);

  // Less than 50% file overlap across areas must stay apart.
  const lowOverlap = computeScorecard(
    [
      bounced(305, 905, ['sidecars/board/main.mjs', 'sidecars/board/a.js', 'sidecars/board/b.js', 'sidecars/board/c.js'], { area: 'area:board' }),
      bounced(306, 906, ['sidecars/board/main.mjs', 'scripts/x.py', 'scripts/y.py', 'scripts/z.py'], { area: 'area:scorecard' }),
    ],
    { repoSlug: SLUG, transitions: [change(305, 905, 'Round 1'), change(306, 906, 'Round 1')] }
  );
  assert.deepEqual(lowOverlap.pitfallCandidates, []);

  // A 3rd PR in a 3rd area sharing files with the first joins; a 3rd PR in a different area
  // with only shared finding words does not join; a PR in the first's area sharing words joins.
  const thirdRows = [
    bounced(311, 911, ['sidecars/board/main.mjs'], { area: 'area:board' }),
    bounced(312, 912, ['sidecars/board/main.mjs'], { area: 'area:scorecard' }),
    bounced(313, 913, ['sidecars/board/main.mjs'], { area: 'area:cli' }),
    bounced(314, 914, ['scripts/scorecard_helper.py'], { area: 'area:scorecard' }),
    bounced(315, 915, ['scripts/other.py'], { area: 'area:board' }),
  ];
  const thirdSc = computeScorecard(thirdRows, {
    repoSlug: SLUG,
    transitions: [
      change(311, 911, 'Timeout waiting for lock on state write'),
      change(312, 912, 'Round 1'),
      change(313, 913, 'Round 1'),
      change(314, 914, 'Timeout waiting for lock on state write'),
      change(315, 915, 'Timeout waiting for lock on state write'),
    ],
  });
  assert.equal(thirdSc.pitfallCandidates.length, 1);
  assert.deepEqual(thirdSc.pitfallCandidates[0].prs, [911, 912, 913, 915]);
  assert.deepEqual(thirdSc.pitfallCandidates[0].areas, ['area:board', 'area:cli', 'area:scorecard']);
  assert.deepEqual(
    thirdSc.pitfallCandidates[0].prFindings.map((f) => [f.pr, f.joinedBy]),
    [
      [911, 'first'],
      [912, 'files'],
      [913, 'files'],
      [915, 'words'],
    ]
  );
});

test('AC2: PRs with different area labels that share only finding words stay apart', () => {
  const rows = [
    bounced(321, 921, ['sidecars/board/main.mjs'], { area: 'area:board' }),
    bounced(322, 922, ['scripts/scorecard_helper.py'], { area: 'area:scorecard' }),
  ];
  const transitions = [
    change(321, 921, 'Webhook retry drops idempotency key on replay'),
    change(322, 922, 'Replay webhook retry drops idempotency key'),
  ];
  const cross = computeScorecard(rows, { repoSlug: SLUG, transitions });
  assert.deepEqual(cross.pitfallCandidates, []);

  // With the same area, those shared finding words still group.
  const sameArea = computeScorecard(
    [rows[0], { ...rows[1], area: 'area:board' }],
    { repoSlug: SLUG, transitions }
  );
  assert.equal(sameArea.pitfallCandidates.length, 1);
  assert.deepEqual(sameArea.pitfallCandidates[0].prs, [921, 922]);
  assert.equal(sameArea.pitfallCandidates[0].prFindings[1].joinedBy, 'words');
  assert.equal(sameArea.pitfallCandidates[0].formedBySharedFiles, false);
});

test('AC3: cross-area group lists member areas, files under Decision 3 area, and names area provenance in Needs Analysis', async () => {
  // (a) Shared files match one member area label -> filed under that area.
  const filesDecide = computeScorecard(
    [
      bounced(331, 931, ['sidecars/board/main.mjs', 'sidecars/board/app.js'], { area: 'area:board' }),
      bounced(332, 932, ['sidecars/board/main.mjs'], { area: 'area:scorecard' }),
    ],
    { repoSlug: SLUG, transitions: [change(331, 931, 'Round 1'), change(332, 932, 'Round 1')] }
  );
  assert.equal(filesDecide.pitfallCandidates.length, 1);
  const decided = filesDecide.pitfallCandidates[0];
  assert.deepEqual(decided.areas, ['area:board', 'area:scorecard']);
  assert.equal(decided.area, 'area:board');
  assert.equal(decided.areaSource, 'shared_files');
  assert.deepEqual(decided.otherAreaLabels, ['area:scorecard']);
  assert.equal(decided.key, 'area:board::CODE_BUG::pr:931');

  const decidedUi = await runRealAnalyzeFromCard(filesDecide);
  assert.match(decidedUi.html, /<span class="pill mono pill-amber"[^>]*>area:board<\/span>/);
  assert.match(decidedUi.html, /AREAS: area:board, area:scorecard/);
  assert.equal(decidedUi.sentMsgs.length, 1);
  assert.match(
    decidedUi.sentMsgs[0],
    /Area source: area from shared files across member areas \(area:board, area:scorecard\)\./
  );

  // (b) Shared files match zero member area labels -> filed under area:global.
  // Also verifies Decision 3 considers ONLY files shared by 2+ members (single-PR files in
  // sidecars/board/ must not swing the choice to area:board).
  const zeroMatch = computeScorecard(
    [
      bounced(341, 941, ['scripts/check.sh', 'sidecars/board/a.js', 'sidecars/board/b.js'], { area: 'area:board' }),
      bounced(342, 942, ['scripts/check.sh'], { area: 'area:scorecard' }),
    ],
    { repoSlug: SLUG, transitions: [change(341, 941, 'Round 1'), change(342, 942, 'Round 1')] }
  );
  assert.equal(zeroMatch.pitfallCandidates.length, 1);
  const globalCard = zeroMatch.pitfallCandidates[0];
  assert.deepEqual(globalCard.sharedFiles, ['scripts/check.sh']);
  assert.deepEqual(globalCard.areas, ['area:board', 'area:scorecard']);
  assert.equal(globalCard.area, 'area:global');
  assert.equal(globalCard.areaSource, 'cross_area_global');
  assert.deepEqual(globalCard.otherAreaLabels, ['area:board', 'area:scorecard']);
  assert.equal(globalCard.key, 'area:global::CODE_BUG::pr:941');

  const globalUi = await runRealAnalyzeFromCard(zeroMatch);
  assert.match(globalUi.html, /<span class="pill mono pill-amber"[^>]*>area:global<\/span>/);
  assert.match(globalUi.html, /AREAS: area:board, area:scorecard/);
  assert.equal(globalUi.sentMsgs.length, 1);
  assert.match(
    globalUi.sentMsgs[0],
    /Area source: area:global \(shared files did not decide across member areas: area:board, area:scorecard\)\./
  );

  // (c) Shared files tie between two member area labels -> filed under area:global.
  const tied = computeScorecard(
    [
      bounced(351, 951, ['docs/board/spec.md'], { area: 'area:board' }),
      bounced(352, 952, ['docs/board/spec.md'], { area: 'area:docs' }),
    ],
    { repoSlug: SLUG, transitions: [change(351, 951, 'Round 1'), change(352, 952, 'Round 1')] }
  );
  assert.equal(tied.pitfallCandidates.length, 1);
  assert.deepEqual(tied.pitfallCandidates[0].areas, ['area:board', 'area:docs']);
  assert.equal(tied.pitfallCandidates[0].area, 'area:global');
  assert.equal(tied.pitfallCandidates[0].areaSource, 'cross_area_global');
  const tiedUi = await runRealAnalyzeFromCard(tied);
  assert.match(
    tiedUi.sentMsgs[0],
    /Area source: area:global \(shared files did not decide across member areas: area:board, area:docs\)\./
  );

  // (d) Mixed explicit + inferred cross-area cluster.
  const mixedDecided = computeScorecard(
    [
      bounced(361, 961, ['sidecars/board/main.mjs'], { area: 'area:board' }),
      bounced(362, 962, ['sidecars/board/main.mjs', 'server/a.py', 'server/b.py'], { area: 'unscoped' }),
    ],
    { repoSlug: SLUG, transitions: [change(361, 961, 'Round 1'), change(362, 962, 'Round 1')] }
  );
  assert.equal(mixedDecided.pitfallCandidates.length, 1);
  assert.deepEqual(mixedDecided.pitfallCandidates[0].areas, ['area:board', 'inferred:server']);
  assert.equal(mixedDecided.pitfallCandidates[0].area, 'area:board');
  assert.equal(mixedDecided.pitfallCandidates[0].areaSource, 'shared_files');

  const mixedGlobal = computeScorecard(
    [
      bounced(363, 963, ['scripts/check.sh'], { area: 'area:scorecard' }),
      bounced(364, 964, ['scripts/check.sh', 'server/a.py', 'server/b.py'], { area: 'unscoped' }),
    ],
    { repoSlug: SLUG, transitions: [change(363, 963, 'Round 1'), change(364, 964, 'Round 1')] }
  );
  assert.equal(mixedGlobal.pitfallCandidates.length, 1);
  assert.deepEqual(mixedGlobal.pitfallCandidates[0].areas, ['area:scorecard', 'inferred:server']);
  assert.equal(mixedGlobal.pitfallCandidates[0].area, 'area:global');
  assert.equal(mixedGlobal.pitfallCandidates[0].areaSource, 'cross_area_global');

  // (e) Direct API analyze_item without precomputed areaProvenance reconstructs the same text.
  const freshGlobal = computeScorecard(
    [
      bounced(341, 941, ['scripts/check.sh', 'sidecars/board/a.js', 'sidecars/board/b.js'], { area: 'area:board' }),
      bounced(342, 942, ['scripts/check.sh'], { area: 'area:scorecard' }),
    ],
    { repoSlug: SLUG, transitions: [change(341, 941, 'Round 1'), change(342, 942, 'Round 1')] }
  );
  const directApi = await runRealAnalyzeFromCard(
    {
      ...freshGlobal,
      pitfallCandidates: [
        {
          ...freshGlobal.pitfallCandidates[0],
          areaProvenance: '',
        },
      ],
    },
    { list: 'pitfallCandidates', cardIndex: 0 }
  );
  assert.equal(directApi.sentMsgs.length, 1);
  assert.match(
    directApi.sentMsgs[0],
    /Area source: area:global \(shared files did not decide across member areas: area:board, area:scorecard\)\./
  );
});

test('AC4: Needs Analysis prompt for a shared-file group asks for a script check first, then a written rule', async () => {
  const crossShared = computeScorecard(
    [
      bounced(371, 971, ['scripts/check.sh'], { area: 'area:board' }),
      bounced(372, 972, ['scripts/check.sh'], { area: 'area:scorecard' }),
    ],
    {
      repoSlug: SLUG,
      transitions: [
        change(371, 971, 'Missing null check on config loader'),
        change(372, 972, 'Round 1'),
      ],
    }
  );
  assert.equal(crossShared.pitfallCandidates[0].formedBySharedFiles, true);
  const res = await runRealAnalyzeFromCard(crossShared);
  assert.equal(res.dispatchedPayloads.length, 1);
  assert.equal(res.dispatchedPayloads[0].formedBySharedFiles, true);
  assert.deepEqual(res.dispatchedPayloads[0].sharedFiles, ['scripts/check.sh']);
  assert.equal(res.sentMsgs.length, 1);
  const msg = res.sentMsgs[0];
  assert.match(msg, /Shared files: scripts\/check\.sh\./);
  assert.match(msg, /needs no area tag/i);
  const scriptIdx = msg.indexOf('one fast script or lint check');
  const ruleIdx = msg.indexOf('written rule');
  assert.ok(scriptIdx > 0 && ruleIdx > scriptIdx, 'Expected script check before written rule');

  // Same-area shared-file group also gets the script-check-first prompt.
  const sameShared = computeScorecard(
    [bounced(375, 975, REFUND), bounced(376, 976, REFUND)],
    { repoSlug: SLUG, transitions: [change(375, 975, 'Round 1'), change(376, 976, 'Round 1')] }
  );
  assert.equal(sameShared.pitfallCandidates[0].formedBySharedFiles, true);
  const sameRes = await runRealAnalyzeFromCard(sameShared);
  assert.equal(sameRes.sentMsgs.length, 1);
  assert.match(sameRes.sentMsgs[0], /Shared files: .*server\/billing\/refund\.py/);
  assert.match(sameRes.sentMsgs[0], /needs no area tag/i);
  assert.ok(
    sameRes.sentMsgs[0].indexOf('one fast script or lint check') <
      sameRes.sentMsgs[0].indexOf('written rule')
  );

  // A group joined only by words (with < 50% incidental file overlap) must not trigger the shared-file prompt.
  const wordsOnlyExplicit = computeScorecard(
    [
      bounced(377, 977, ['server/a.py', 'server/b.py', 'server/c.py', 'server/d.py'], { area: 'area:billing' }),
      bounced(378, 978, ['server/a.py', 'web/x.tsx', 'web/y.tsx', 'web/z.tsx'], { area: 'area:billing' }),
    ],
    {
      repoSlug: SLUG,
      transitions: [
        change(377, 977, 'Retry drops idempotency key on checkout'),
        change(378, 978, 'Checkout retry drops idempotency key'),
      ],
    }
  );
  assert.equal(wordsOnlyExplicit.pitfallCandidates.length, 1);
  assert.equal(wordsOnlyExplicit.pitfallCandidates[0].formedBySharedFiles, false);
  assert.deepEqual(wordsOnlyExplicit.pitfallCandidates[0].sharedFiles, []);

  // A repo-wide word-only group (with < 50% incidental file overlap) goes through Needs Analysis
  // without claiming shared files or "needs no area tag".
  const wordsOnly = computeScorecard(
    [
      bounced(373, 973, ['a.txt', 'b.txt', 'c.txt', 'd.txt'], { area: 'repo-wide' }),
      bounced(374, 974, ['a.txt', 'x.txt', 'y.txt', 'z.txt'], { area: 'repo-wide' }),
    ],
    {
      repoSlug: SLUG,
      transitions: [
        change(373, 973, 'Retry drops idempotency key on checkout'),
        change(374, 974, 'Checkout retry drops idempotency key'),
      ],
    }
  );
  assert.equal(wordsOnly.pitfallCandidates.length, 1);
  assert.equal(wordsOnly.pitfallCandidates[0].area, 'repo-wide');
  assert.equal(wordsOnly.pitfallCandidates[0].formedBySharedFiles, false);
  assert.deepEqual(wordsOnly.pitfallCandidates[0].sharedFiles, []);
  const wordsRes = await runRealAnalyzeFromCard(wordsOnly);
  assert.equal(wordsRes.dispatchedPayloads.length, 1);
  assert.equal(wordsRes.dispatchedPayloads[0].formedBySharedFiles, false);
  assert.equal(wordsRes.sentMsgs.length, 1);
  assert.doesNotMatch(wordsRes.sentMsgs[0], /Shared files:|needs no area tag/i);
});

test('AC5: demo-data regression keeps analysis group count bounded and keeps rule/analysis groups whole', () => {
  const { DEMO_REPO_INFO, DEMO_LEDGER_RECORDS, DEMO_SCORECARD_EXTRAS } = demoFixtures;
  const sc = computeScorecard(DEMO_LEDGER_RECORDS, {
    ...DEMO_SCORECARD_EXTRAS,
    repoSlug: DEMO_REPO_INFO.repoSlug,
  });
  assert.equal(sc.pitfallCandidates.length, 2);
  const forAnalysis = sc.pitfallCandidates.filter((c) => c.rec?.actionKey === 'analyze_item');
  assert.equal(forAnalysis.length, 1);
  assert.deepEqual(forAnalysis[0].prs, [492, 494]);
  const ruleGroup = sc.pitfallCandidates.find((c) => c.key === 'area:ledger::CODE_BUG::pr:497');
  assert.ok(ruleGroup, 'Expected ledger rule group to stay present');
  assert.deepEqual(ruleGroup.prs, [497, 498]);
  assert.equal(ruleGroup.findingsAgree, true);
  assert.ok(ruleGroup.suggestedRule.length > 0);
  const crossArea = sc.pitfallCandidates.filter((c) => (c.areas || []).length >= 2);
  assert.equal(crossArea.length, 0);

  // Without a bloated pitfalls file, the ledger group stays ready to promote as one rule.
  const unbloated = computeScorecard(DEMO_LEDGER_RECORDS, {
    ...DEMO_SCORECARD_EXTRAS,
    pitfallsText: '',
    repoSlug: DEMO_REPO_INFO.repoSlug,
  });
  const promoteGroup = unbloated.pitfallCandidates.find((c) => c.key === 'area:ledger::CODE_BUG::pr:497');
  assert.equal(promoteGroup.rec?.actionKey, 'promote_pitfall');
  assert.deepEqual(promoteGroup.prs, [497, 498]);
});
