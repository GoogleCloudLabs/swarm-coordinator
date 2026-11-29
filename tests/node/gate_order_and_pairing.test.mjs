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

// Gate-order reporting (#19) and reviewed-only Cross-Family Pairing Matrix (#61)
// on the Scorecard JSON, CLI output, and rendered page.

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
const { computeScorecard, runScorecardCli } = board;

const SLUG = 'acme-org/widget-api';
const T0 = Date.parse('2026-11-05T09:00:00Z');
const at = (minutes) => new Date(T0 + minutes * 60_000).toISOString().replace('.000Z', 'Z');

function visibleText(html) {
  return String(html || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function gateOrderPanelHtml(html) {
  const m = /<section id="score-panel-gateOrder"[\s\S]*?<\/section>/.exec(html);
  assert.ok(m, 'expected #score-panel-gateOrder on the Scorecard page');
  return m[0];
}

function pairingMatrixHtml(html) {
  const m =
    /<section class="score-panel">\s*<h2[^>]*>Cross-Family Pairing Matrix[\s\S]*?<\/section>/.exec(
      html
    );
  return m ? m[0] : '';
}

function ledgerRow(
  issue,
  {
    pr = issue + 1000,
    merged = true,
    gate = merged ? 6 : 5,
    fastTrack = false,
    devModel = 'claude-sonnet-4-6',
    devFamily = 'Claude',
    advModel = 'gemini-2.5-pro',
    advFamily = 'Gemini Pro',
    advRounds = 1,
    updatedAtMs = T0 + issue * 60_000,
    ...extra
  } = {}
) {
  return {
    key: `${SLUG}#${issue}`,
    repoSlug: SLUG,
    issue,
    prNumber: pr,
    title: `Ticket ${issue}`,
    area: 'area:api',
    gate,
    merged,
    fastTrack,
    devModel,
    devFamily,
    advModel,
    advFamily,
    advRounds,
    updatedAtMs,
    ...extra,
  };
}

let seqCounter = 0;
function trRow(issue, event, minutes, extra = {}) {
  return {
    seq: ++seqCounter,
    ts: at(minutes),
    issue,
    pr: extra.pr === undefined ? 1000 + issue : extra.pr,
    event,
    ...extra,
  };
}

function cleanUnitTransitions(issue, baseMin = 0, { pr = 1000 + issue, includeTakeover = true } = {}) {
  const rows = [
    trRow(issue, 'PLAN_APPROVED', baseMin, { pr: null }),
    trRow(issue, 'RED_TESTS_READY', baseMin + 5, { pr: null }),
    trRow(issue, 'TESTS_APPROVED', baseMin + 10, { pr: null }),
    trRow(issue, 'DRAFT_PR_OPEN', baseMin + 20, { pr }),
    trRow(issue, 'ADV_REVIEW_CLEAN', baseMin + 30, { pr }),
  ];
  if (includeTakeover) rows.push(trRow(issue, 'TAKEOVER', baseMin + 35, { pr }));
  rows.push(trRow(issue, 'MERGED', baseMin + 45, { pr }));
  return rows;
}

function makeTempProject(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coord-gate-order-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const gitDir = path.join(dir, '.git');
  const cfgDir = path.join(dir, '.agents', 'coordinator');
  const runtimeDir = path.join(cfgDir, 'runtime');
  fs.mkdirSync(gitDir, { recursive: true });
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.writeFileSync(
    path.join(gitDir, 'config'),
    `[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = https://github.com/${SLUG}.git\n`
  );
  fs.writeFileSync(
    path.join(cfgDir, 'coordinator.json'),
    JSON.stringify({ base_branch: 'main' })
  );
  fs.writeFileSync(
    path.join(runtimeDir, 'escape_sweep.json'),
    JSON.stringify({ swept_at: '2026-11-05T15:00:00Z', repo_slug: SLUG })
  );
  return { dir, runtimeDir };
}

test('AC1 & AC10: gateOrder KPI counts checked/violating units in all vs last20 windows and shows none when clean', (t) => {
  const { dir, runtimeDir } = makeTempProject(t);
  // 22 merged tickets: #1 and #2 are oldest updatedAtMs (outside last20) and both violate rules;
  // #21 and #22 are inside last20 and violate rules; #3..#20 are clean.
  const ledger = Array.from({ length: 22 }, (_, i) => {
    const issue = i + 1;
    let updatedAtMs = T0 + issue * 60_000;
    if (issue === 1) updatedAtMs = T0 + 1000;
    if (issue === 2) updatedAtMs = T0 + 2000;
    return ledgerRow(issue, { updatedAtMs });
  });
  const transitions = [
    // #1 (outside last20): missing PLAN_APPROVED (Rule 1)
    trRow(1, 'TESTS_APPROVED', 10, { pr: null }),
    trRow(1, 'DRAFT_PR_OPEN', 20, { pr: 1001 }),
    trRow(1, 'ADV_REVIEW_CLEAN', 30, { pr: 1001 }),
    trRow(1, 'TAKEOVER', 35, { pr: 1001 }),
    trRow(1, 'MERGED', 40, { pr: 1001 }),
    // #2 (outside last20): DRAFT_PR_OPEN before TESTS_APPROVED (Rule 2)
    trRow(2, 'PLAN_APPROVED', 50, { pr: null }),
    trRow(2, 'DRAFT_PR_OPEN', 60, { pr: 1002 }),
    trRow(2, 'TESTS_APPROVED', 70, { pr: 1002 }),
    trRow(2, 'ADV_REVIEW_CLEAN', 80, { pr: 1002 }),
    trRow(2, 'MERGED', 90, { pr: 1002 }),
  ];
  for (let i = 3; i <= 20; i += 1) {
    transitions.push(...cleanUnitTransitions(i, i * 100));
  }
  // #21 (inside last20): non-forced TAKEOVER before ADV_REVIEW_CLEAN (Rule 3)
  transitions.push(
    trRow(21, 'PLAN_APPROVED', 2100, { pr: null }),
    trRow(21, 'TESTS_APPROVED', 2110, { pr: null }),
    trRow(21, 'DRAFT_PR_OPEN', 2120, { pr: 1021 }),
    trRow(21, 'TAKEOVER', 2130, { pr: 1021 }),
    trRow(21, 'MERGED', 2140, { pr: 1021 })
  );
  // #22 (inside last20): event after MERGED without REOPENED (Rule 4)
  transitions.push(
    ...cleanUnitTransitions(22, 2200),
    trRow(22, 'ADV_REVIEW_CLEAN', 2250, { pr: 1022 })
  );

  fs.writeFileSync(
    path.join(runtimeDir, 'board_ledger.jsonl'),
    ledger.map((r) => JSON.stringify(r)).join('\n') + '\n'
  );
  fs.writeFileSync(
    path.join(runtimeDir, 'transitions.jsonl'),
    transitions.map((tr) => JSON.stringify(tr)).join('\n') + '\n'
  );

  const allCard = runScorecardCli({ repoDir: dir, window: 'all', full: true });
  assert.deepEqual(allCard.kpis.gateOrder, {
    checkedUnits: 22,
    violationUnits: 4,
    cleanUnits: 18,
    noRecordUnits: 0,
    botPrExcluded: 0,
    totalMergedUnits: 22,
  });
  assert.equal(allCard.gateOrderViolations.length, 4);

  const last20Card = runScorecardCli({ repoDir: dir, window: 'last20', full: true });
  assert.deepEqual(last20Card.kpis.gateOrder, {
    checkedUnits: 20,
    violationUnits: 2,
    cleanUnits: 18,
    noRecordUnits: 0,
    botPrExcluded: 0,
    totalMergedUnits: 20,
  });
  assert.deepEqual(
    last20Card.gateOrderViolations.map((v) => v.primaryIssue).sort((a, b) => a - b),
    [21, 22]
  );

  const last20Panel = visibleText(
    gateOrderPanelHtml(renderScorecardHtml(last20Card, { slug: SLUG, expanded: { gateOrder: true } }))
  );
  assert.match(last20Panel, /2 of 20/);

  // AC10: 0 violations still renders the panel visibly saying "none" (never hidden).
  const cleanSc = computeScorecard([ledgerRow(50), ledgerRow(51)], {
    repoSlug: SLUG,
    transitions: [...cleanUnitTransitions(50, 0), ...cleanUnitTransitions(51, 100)],
  });
  assert.equal(cleanSc.kpis.gateOrder.checkedUnits, 2);
  assert.equal(cleanSc.kpis.gateOrder.violationUnits, 0);
  assert.deepEqual(cleanSc.gateOrderViolations, []);
  const cleanPanelHtml = gateOrderPanelHtml(
    renderScorecardHtml(cleanSc, { slug: SLUG, expanded: { gateOrder: false } })
  );
  const cleanOpenTag = /^<section[^>]*>/.exec(cleanPanelHtml)?.[0] || '';
  assert.doesNotMatch(cleanOpenTag, /\bhidden\b|display\s*:\s*none/i);
  const cleanPanel = visibleText(cleanPanelHtml);
  assert.match(cleanPanel, /none/i);
  assert.match(cleanPanel, /0 of 2/);
});

test('AC2: each violating unit lists issues, failed rules, events on record, HTML-escapes values, and handles edge cases', () => {
  const records = [
    ledgerRow(101), // Rule 1: DRAFT_PR_OPEN came before PLAN_APPROVED
    ledgerRow(102), // Rule 2: LOCAL_PRE_PR_READY without TESTS_APPROVED
    ledgerRow(103), // Rule 3: forced TAKEOVER, bounce, then non-forced TAKEOVER without ADV_REVIEW_CLEAN
    ledgerRow(104), // Valid: forced TAKEOVER, bounce, ADV_REVIEW_CLEAN, then non-forced TAKEOVER
    ledgerRow(105), // Valid: REOPENED after MERGED starts clean Cycle 2
    ledgerRow(106), // Rule 4 & Rule 1 in Cycle 2: REOPENED after MERGED, then Cycle 2 missing PLAN_APPROVED and has event after MERGED
    ledgerRow(107), // Valid: ADV_REVIEW_CLEAN before DRAFT_PR_OPEN (after PLAN_APPROVED & TESTS_APPROVED)
    ledgerRow(108), // Rule 2: LOCAL_PRE_PR_READY recorded BEFORE a later TESTS_APPROVED
    ledgerRow(109), // Valid: REOPENED followed by pre-PR rework event only (in progress)
    ledgerRow(110), // Valid: REOPENED followed by new open PR (not merged yet)
    ledgerRow(111, { pr: 0 }), // Valid: local_branch REOPENED followed by in-progress PLAN_APPROVED
  ];
  const transitions = [
    // 101: DRAFT_PR_OPEN before PLAN_APPROVED -> Rule 1 + Rule 2 (DRAFT_PR_OPEN before TESTS_APPROVED); includes unsafe event name to verify HTML escaping
    trRow(101, 'DRAFT_PR_OPEN', 0, { pr: 1101 }),
    trRow(101, 'NOTE<img src=x>&"q"', 2, { pr: 1101 }),
    trRow(101, 'PLAN_APPROVED', 5, { pr: 1101 }),
    trRow(101, 'TESTS_APPROVED', 10, { pr: 1101 }),
    trRow(101, 'ADV_REVIEW_CLEAN', 20, { pr: 1101 }),
    trRow(101, 'MERGED', 30, { pr: 1101 }),
    // 102: LOCAL_PRE_PR_READY without TESTS_APPROVED -> Rule 2
    trRow(102, 'PLAN_APPROVED', 100, { pr: null }),
    trRow(102, 'LOCAL_PRE_PR_READY', 110, { pr: 1102 }),
    trRow(102, 'ADV_REVIEW_CLEAN', 120, { pr: 1102 }),
    trRow(102, 'MERGED', 130, { pr: 1102 }),
    // 103: forced TAKEOVER then later non-forced TAKEOVER with NO ADV_REVIEW_CLEAN -> Rule 3
    trRow(103, 'PLAN_APPROVED', 200, { pr: null }),
    trRow(103, 'TESTS_APPROVED', 210, { pr: null }),
    trRow(103, 'DRAFT_PR_OPEN', 220, { pr: 1103 }),
    trRow(103, 'TAKEOVER', 230, { pr: 1103, forced: true, reason: 'ci slow' }),
    trRow(103, 'BOUNCE', 240, { pr: 1103, origin: 'CODE_BUG', reason: 'Null check missing in handler' }),
    trRow(103, 'BOUNCE_FIXED', 250, { pr: 1103 }),
    trRow(103, 'TAKEOVER', 260, { pr: 1103 }),
    trRow(103, 'MERGED', 270, { pr: 1103 }),
    // 104: forced TAKEOVER, bounce, ADV_REVIEW_CLEAN, non-forced TAKEOVER -> VALID
    trRow(104, 'PLAN_APPROVED', 300, { pr: null }),
    trRow(104, 'TESTS_APPROVED', 310, { pr: null }),
    trRow(104, 'DRAFT_PR_OPEN', 320, { pr: 1104 }),
    trRow(104, 'TAKEOVER', 330, { pr: 1104, forced: true, reason: 'manual override' }),
    trRow(104, 'BOUNCE', 340, { pr: 1104, origin: 'CODE_BUG', reason: 'Fix edge case in router' }),
    trRow(104, 'BOUNCE_FIXED', 350, { pr: 1104 }),
    trRow(104, 'ADV_REVIEW_CLEAN', 360, { pr: 1104 }),
    trRow(104, 'TAKEOVER', 370, { pr: 1104 }),
    trRow(104, 'MERGED', 380, { pr: 1104 }),
    // 105: REOPENED after MERGED followed by valid Cycle 2 -> VALID
    ...cleanUnitTransitions(105, 400),
    trRow(105, 'REOPENED', 460, { pr: 1105 }),
    ...cleanUnitTransitions(105, 470),
    // 106: REOPENED after MERGED, Cycle 2 missing PLAN_APPROVED (Rule 1) and trailing TAKEOVER after MERGED (Rule 4)
    ...cleanUnitTransitions(106, 600),
    trRow(106, 'REOPENED', 660, { pr: 1106 }),
    trRow(106, 'TESTS_APPROVED', 670, { pr: null }),
    trRow(106, 'DRAFT_PR_OPEN', 680, { pr: 1106 }),
    trRow(106, 'ADV_REVIEW_CLEAN', 690, { pr: 1106 }),
    trRow(106, 'MERGED', 700, { pr: 1106 }),
    trRow(106, 'TAKEOVER', 710, { pr: 1106 }),
    // 107: ADV_REVIEW_CLEAN before DRAFT_PR_OPEN (after PLAN_APPROVED & TESTS_APPROVED) -> VALID
    trRow(107, 'PLAN_APPROVED', 800, { pr: null }),
    trRow(107, 'TESTS_APPROVED', 810, { pr: null }),
    trRow(107, 'ADV_REVIEW_CLEAN', 820, { pr: null }),
    trRow(107, 'DRAFT_PR_OPEN', 830, { pr: 1107 }),
    trRow(107, 'TAKEOVER', 840, { pr: 1107 }),
    trRow(107, 'MERGED', 850, { pr: 1107 }),
    // 108: LOCAL_PRE_PR_READY before a later TESTS_APPROVED -> Rule 2
    trRow(108, 'PLAN_APPROVED', 900, { pr: null }),
    trRow(108, 'LOCAL_PRE_PR_READY', 910, { pr: 1108 }),
    trRow(108, 'TESTS_APPROVED', 920, { pr: 1108 }),
    trRow(108, 'ADV_REVIEW_CLEAN', 930, { pr: 1108 }),
    trRow(108, 'MERGED', 940, { pr: 1108 }),
    // 109: clean first cycle on PR 1109, then REOPENED followed by pre-PR PLAN_APPROVED only -> VALID
    ...cleanUnitTransitions(109, 1000, { pr: 1109 }),
    trRow(109, 'REOPENED', 1050, { pr: 1109 }),
    trRow(109, 'PLAN_APPROVED', 1060, { pr: null }),
    // 110: clean first cycle on PR 1110, then REOPENED followed by a new still-open PR 2110 -> VALID
    ...cleanUnitTransitions(110, 1100, { pr: 1110 }),
    trRow(110, 'REOPENED', 1150, { pr: 1110 }),
    trRow(110, 'PLAN_APPROVED', 1160, { pr: null }),
    trRow(110, 'TESTS_APPROVED', 1170, { pr: null }),
    trRow(110, 'DRAFT_PR_OPEN', 1180, { pr: 2110 }),
    // 111: local_branch (no PR) clean first cycle, then REOPENED followed by in-progress PLAN_APPROVED -> VALID
    ...cleanUnitTransitions(111, 1200, { pr: null, includeTakeover: false }),
    trRow(111, 'REOPENED', 1250, { pr: null }),
    trRow(111, 'PLAN_APPROVED', 1260, { pr: null }),
  ];

  const sc = computeScorecard(records, { repoSlug: SLUG, transitions });
  assert.equal(sc.kpis.gateOrder.checkedUnits, 11);
  assert.equal(sc.kpis.gateOrder.violationUnits, 5);
  assert.equal(sc.kpis.gateOrder.cleanUnits, 6);
  const byIssue = new Map(sc.gateOrderViolations.map((v) => [v.primaryIssue, v]));
  assert.deepEqual([...byIssue.keys()].sort((a, b) => a - b), [101, 102, 103, 106, 108]);
  assert.deepEqual(
    byIssue.get(101).failedRules.map((r) => r.rule),
    [1, 2]
  );
  assert.deepEqual(byIssue.get(101).eventNames, [
    'DRAFT_PR_OPEN',
    'NOTE<img src=x>&"q"',
    'PLAN_APPROVED',
    'TESTS_APPROVED',
    'ADV_REVIEW_CLEAN',
    'MERGED',
  ]);
  assert.deepEqual(
    byIssue.get(102).failedRules.map((r) => r.rule),
    [2]
  );
  assert.deepEqual(
    byIssue.get(103).failedRules.map((r) => r.rule),
    [3]
  );
  assert.deepEqual(
    byIssue.get(106).failedRules.map((r) => r.rule),
    [1, 4]
  );
  assert.deepEqual(
    byIssue.get(108).failedRules.map((r) => r.rule),
    [2]
  );

  const panelHtml = gateOrderPanelHtml(
    renderScorecardHtml(sc, { slug: SLUG, expanded: { gateOrder: true } })
  );
  assert.ok(!panelHtml.includes('<img src=x>'), 'raw HTML must not appear');
  assert.ok(panelHtml.includes('&lt;img src=x&gt;&amp;&quot;q&quot;'), 'escaped event text must appear');
  const panelText = visibleText(panelHtml);
  assert.match(panelText, /5 of 11/);
  assert.match(panelText, /PR #1101/);
  assert.match(panelText, /Rule 1/);
  assert.match(panelText, /Rule 2/);
  assert.match(panelText, /DRAFT_PR_OPEN/);
  assert.match(panelText, /LOCAL_PRE_PR_READY/);
});

test('AC3, AC4, AC5, AC6, AC7: bundles, bot PRs, fast-track, forced takeover, and no-record units', () => {
  const records = [
    // Bundle A (#201 primary + #202 secondary, PR #2000): valid split events -> 1 checked unit, 0 violations, 0 noRecord.
    ledgerRow(201, { pr: 2000 }),
    ledgerRow(202, { pr: 2000 }),
    // Bundle B (#203 primary + #204 secondary, PR #2001): missing TESTS_APPROVED -> 1 violating unit listing [203, 204].
    ledgerRow(203, { pr: 2001 }),
    ledgerRow(204, { pr: 2001 }),
    // Bot PR (#205, PR #2002): BOT_PR_ASSESSING + BOT_PR_APPROVED + MERGED -> excluded from denominator & violations.
    ledgerRow(205, { pr: 2002, devModel: '', devFamily: 'Unknown', advModel: '', advFamily: 'Unknown' }),
    // Fast-track (#206, PR #2003): FAST_TRACK_APPROVED with no test events -> valid (AC5).
    ledgerRow(206, { pr: 2003, fastTrack: true }),
    // Forced TAKEOVER (#207, PR #2004): no ADV_REVIEW_CLEAN, TAKEOVER has forced: true -> valid under Rule 3 (AC6).
    ledgerRow(207, { pr: 2004 }),
    // No transition events at all (#208 single PR #2005, and #209+#210 bundle PR #2006) -> 2 noRecordUnits (AC7).
    ledgerRow(208, { pr: 2005 }),
    ledgerRow(209, { pr: 2006 }),
    ledgerRow(210, { pr: 2006 }),
    // Bundle C (#211 primary + #212 secondary, PR #2007): #212 has ZERO transitions of its own while #211 carries the whole stream -> 1 clean checked unit, NOT noRecord (AC3).
    ledgerRow(211, { pr: 2007 }),
    ledgerRow(212, { pr: 2007 }),
  ];

  const transitions = [
    // Bundle A (#201 + #202 on PR 2000): early events on #201 (pr: null), review on #202 (pr: 2000), MERGED on both #201 and #202.
    trRow(201, 'PLAN_APPROVED', 0, { pr: null }),
    trRow(201, 'TESTS_APPROVED', 10, { pr: null }),
    trRow(201, 'DRAFT_PR_OPEN', 20, { pr: 2000 }),
    trRow(202, 'ADV_REVIEW_CLEAN', 30, { pr: 2000 }),
    trRow(201, 'TAKEOVER', 35, { pr: 2000 }),
    trRow(201, 'MERGED', 40, { pr: 2000 }),
    trRow(202, 'MERGED', 41, { pr: 2000 }),
    // Bundle B (#203 + #204 on PR 2001): missing TESTS_APPROVED.
    trRow(203, 'PLAN_APPROVED', 100, { pr: null }),
    trRow(203, 'DRAFT_PR_OPEN', 110, { pr: 2001 }),
    trRow(204, 'ADV_REVIEW_CLEAN', 120, { pr: 2001 }),
    trRow(203, 'MERGED', 130, { pr: 2001 }),
    // Bot PR #2002.
    trRow(205, 'BOT_PR_ASSESSING', 200, { pr: 2002 }),
    trRow(205, 'BOT_PR_APPROVED', 210, { pr: 2002 }),
    trRow(205, 'MERGED', 220, { pr: 2002 }),
    // Fast-track #206 on PR 2003 (no test events).
    trRow(206, 'FAST_TRACK_APPROVED', 300, { pr: null }),
    trRow(206, 'DRAFT_PR_OPEN', 310, { pr: 2003 }),
    trRow(206, 'ADV_REVIEW_CLEAN', 320, { pr: 2003 }),
    trRow(206, 'TAKEOVER', 330, { pr: 2003 }),
    trRow(206, 'MERGED', 340, { pr: 2003 }),
    // Forced TAKEOVER #207 on PR 2004 (no ADV_REVIEW_CLEAN).
    trRow(207, 'PLAN_APPROVED', 400, { pr: null }),
    trRow(207, 'TESTS_APPROVED', 410, { pr: null }),
    trRow(207, 'DRAFT_PR_OPEN', 420, { pr: 2004 }),
    trRow(207, 'TAKEOVER', 430, { pr: 2004, forced: true, reason: 'code host slow' }),
    trRow(207, 'MERGED', 440, { pr: 2004 }),
    // Bundle C (#211 carries the entire clean stream for PR 2007; #212 has zero transitions).
    ...cleanUnitTransitions(211, 500, { pr: 2007 }),
  ];

  const sc = computeScorecard(records, { repoSlug: SLUG, transitions });
  assert.deepEqual(sc.kpis.gateOrder, {
    checkedUnits: 5, // Bundle A, Bundle B, Fast-track #206, Forced #207, Bundle C (Bot PR #205 excluded!)
    violationUnits: 1, // Only Bundle B
    cleanUnits: 4,
    noRecordUnits: 2, // #208 (PR 2005) and #209+#210 bundle (PR 2006); #202 and #212 are NOT noRecord!
    botPrExcluded: 1,
    totalMergedUnits: 7,
  });
  // AC6: #207's forced TAKEOVER still counts under forcedReady (#4).
  assert.equal(sc.kpis.forcedReady.forcedPrs, 1);
  assert.deepEqual(
    sc.forcedReadyEvents.map((e) => e.pr),
    [2004]
  );
  assert.equal(sc.gateOrderViolations.length, 1);
  assert.deepEqual(sc.gateOrderViolations[0].issues, [203, 204]);
  assert.equal(sc.gateOrderViolations[0].pr, 2001);
  assert.deepEqual(
    sc.gateOrderViolations[0].failedRules.map((r) => r.rule),
    [2]
  );

  const panelText = visibleText(
    gateOrderPanelHtml(renderScorecardHtml(sc, { slug: SLUG, expanded: { gateOrder: true } }))
  );
  assert.match(panelText, /1 of 5/);
  assert.match(panelText, /2 no record/);
  assert.match(panelText, /#203/);
  assert.match(panelText, /#204/);
});

test('AC12..AC16: Cross-Family Pairing Matrix leaves out unreviewed PRs and fast-tracks while keeping reviewed unmapped pairs', () => {
  // Path 1: transition-records path.
  const records = [
    // Hand-written PR: no devModel, no advModel, only MERGED -> EXCLUDED (AC12)
    ledgerRow(301, { devModel: '', devFamily: 'Unknown', advModel: '', advFamily: 'Unknown', advRounds: 0 }),
    // Hand-written PR with DRAFT_PR_OPEN + MERGED, no models and no ADV_* review events -> EXCLUDED (AC12)
    ledgerRow(302, { devModel: '', devFamily: 'Unknown', advModel: '', advFamily: 'Unknown', advRounds: 0 }),
    // Fast-tracked ticket that skipped Gate 4 review (even if advModel was populated) -> EXCLUDED (AC13)
    ledgerRow(303, { fastTrack: true, devModel: 'gemini-2.5-flash', devFamily: 'Gemini Flash', advModel: 'claude-sonnet-4-6', advFamily: 'Claude', advRounds: 0 }),
    // Reviewed ticket with unrecognized advModel ('auto' / 'Unknown') -> KEPT as Gemini -> Unknown (AC14)
    ledgerRow(304, { devModel: 'gemini-2.5-pro', devFamily: 'Gemini Pro', advModel: 'auto', advFamily: 'Unknown', advRounds: 1 }),
    // Normal reviewed tickets -> KEPT as Claude -> Gemini (2 tickets)
    ledgerRow(305, { devModel: 'claude-sonnet-4-6', devFamily: 'Claude', advModel: 'gemini-2.5-pro', advFamily: 'Gemini Pro', advRounds: 1 }),
    ledgerRow(306, { devModel: 'claude-opus-4-6', devFamily: 'Claude', advModel: 'gemini-2.5-pro', advFamily: 'Gemini Pro', advRounds: 2 }),
    // Non-fast-track row with known models (OpenAI -> Claude) and NO ADV_* transitions -> EXCLUDED
    ledgerRow(307, { devModel: 'gpt-5', devFamily: 'OpenAI', advModel: 'claude-sonnet-4-6', advFamily: 'Claude', advRounds: 0 }),
    // Row with blank devModel/advModel but real ADV_CHANGES_NEEDED + ADV_REVIEW_CLEAN -> KEPT as Unknown -> Unknown
    ledgerRow(308, { devModel: '', devFamily: 'Unknown', advModel: '', advFamily: 'Unknown', advRounds: 2 }),
  ];

  const transitions = [
    trRow(301, 'MERGED', 0),
    trRow(302, 'DRAFT_PR_OPEN', 10),
    trRow(302, 'MERGED', 20),
    trRow(303, 'FAST_TRACK_APPROVED', 30, { pr: null }),
    trRow(303, 'DRAFT_PR_OPEN', 35),
    trRow(303, 'MERGED', 40),
    // 304 went through Gate 4 adversarial review
    ...cleanUnitTransitions(304, 50),
    ...cleanUnitTransitions(305, 100),
    // 306 had ADV_CHANGES_NEEDED + ADV_REVIEW_CLEAN
    trRow(306, 'PLAN_APPROVED', 150, { pr: null }),
    trRow(306, 'TESTS_APPROVED', 160, { pr: null }),
    trRow(306, 'DRAFT_PR_OPEN', 170),
    trRow(306, 'ADV_CHANGES_NEEDED', 180, { round: 1, origin: 'CODE_BUG', reason: 'Fix timeout guard on retry loop.' }),
    trRow(306, 'ADV_REVIEW_CLEAN', 190),
    trRow(306, 'TAKEOVER', 195),
    trRow(306, 'MERGED', 200),
    // 307 has known models on row, non-fast-track, NO ADV_* transitions (only PLAN_APPROVED, TAKEOVER forced, MERGED)
    trRow(307, 'PLAN_APPROVED', 210, { pr: null }),
    trRow(307, 'TAKEOVER', 220, { forced: true, reason: 'manual merge' }),
    trRow(307, 'MERGED', 230),
    // 308 has blank models on row, but went through real Gate 4 review
    trRow(308, 'PLAN_APPROVED', 240, { pr: null }),
    trRow(308, 'TESTS_APPROVED', 250, { pr: null }),
    trRow(308, 'DRAFT_PR_OPEN', 260),
    trRow(308, 'ADV_CHANGES_NEEDED', 270, { round: 1, origin: 'SPEC', reason: 'Handle missing header on retry.' }),
    trRow(308, 'ADV_REVIEW_CLEAN', 280),
    trRow(308, 'MERGED', 290),
  ];

  const scRecords = computeScorecard(records, { repoSlug: SLUG, transitions });
  assert.deepEqual(
    scRecords.byModelPairing.map((p) => [p.pairKey, p.tickets]),
    [
      ['Claude → Gemini', 2],
      ['Gemini → Unknown', 1],
      ['Unknown → Unknown', 1],
    ]
  );

  const matrixHtml = pairingMatrixHtml(renderScorecardHtml(scRecords, { slug: SLUG }));
  assert.ok(matrixHtml, 'expected Cross-Family Pairing Matrix table');
  const matrixText = visibleText(matrixHtml);
  assert.doesNotMatch(matrixText, /OpenAI → Claude/);
  assert.doesNotMatch(matrixText, /Gemini → Claude/);
  assert.match(matrixText, /Claude → Gemini\s+2 \(2 merged\)/);
  assert.match(matrixText, /Gemini → Unknown\s+1 \(1 merged\)/);
  assert.match(matrixText, /Unknown → Unknown\s+1 \(1 merged\)/);

  // Path 2: no-transitions fallback path (transitions: []).
  const fallbackRows = [
    // Hand-written PR: no advModel/advFamily, advRounds 0 -> EXCLUDED
    ledgerRow(401, { devModel: '', devFamily: 'Unknown', advModel: '', advFamily: 'Unknown', advRounds: 0 }),
    // Known devModel with advFamily Unknown and advRounds 0 -> EXCLUDED
    ledgerRow(405, { devModel: 'claude-sonnet-4-6', devFamily: 'Claude', advModel: '', advFamily: 'Unknown', advRounds: 0 }),
    // Fast-tracked row (even with advFamily set) -> EXCLUDED
    ledgerRow(402, { fastTrack: true, devModel: 'gemini-2.5-flash', devFamily: 'Gemini Flash', advModel: 'claude-sonnet-4-6', advFamily: 'Claude', advRounds: 1 }),
    // Reviewed row with unmapped reviewer (advFamily Unknown, advRounds: 2 > 0) -> KEPT as Gemini -> Unknown
    ledgerRow(403, { devModel: 'gemini-2.5-pro', devFamily: 'Gemini Pro', advModel: '', advFamily: 'Unknown', advRounds: 2 }),
    // Normal reviewed rows -> KEPT
    ledgerRow(404, { devModel: 'claude-sonnet-4-6', devFamily: 'Claude', advModel: 'gemini-2.5-pro', advFamily: 'Gemini Pro', advRounds: 1 }),
  ];
  const scFallback = computeScorecard(fallbackRows, { repoSlug: SLUG, transitions: [] });
  assert.deepEqual(
    scFallback.byModelPairing.map((p) => [p.pairKey, p.tickets]),
    [
      ['Gemini → Unknown', 1],
      ['Claude → Gemini', 1],
    ]
  );

  // When every ticket is unreviewed, byModelPairing is empty and the Matrix section is absent on both JSON and page (AC16).
  const onlyUnreviewed = computeScorecard([records[0], records[2], records[6]], {
    repoSlug: SLUG,
    transitions: [
      trRow(301, 'MERGED', 0),
      trRow(303, 'FAST_TRACK_APPROVED', 10, { pr: null }),
      trRow(303, 'MERGED', 20),
      trRow(307, 'PLAN_APPROVED', 30, { pr: null }),
      trRow(307, 'MERGED', 40),
    ],
  });
  assert.deepEqual(onlyUnreviewed.byModelPairing, []);
  assert.equal(pairingMatrixHtml(renderScorecardHtml(onlyUnreviewed, { slug: SLUG })), '');
});
