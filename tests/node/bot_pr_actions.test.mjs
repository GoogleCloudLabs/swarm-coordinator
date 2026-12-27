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
import { readBoardUiSource } from './_board_ui_src.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BOARD_MAIN = path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs');
const BOARD_POLLERS = path.join(REPO_ROOT, 'sidecars', 'board', 'lib', 'pollers.mjs');

const { buildBoardHtml, buildFullState, executeOperatorAction } = await import(BOARD_MAIN);
const { getRepoCache } = await import(BOARD_POLLERS);

const FULL_SHA_1 = 'aaaa000000000000000000000000000000000495';
const FULL_SHA_2 = 'bbbb000000000000000000000000000000000497';
const DECOY_SHA = 'bbbb000999999999999999999999999999999999';
const NEWER_SHA = '9999000000000000000000000000000000000497';

function extractFn(src, name) {
  const sig = `function ${name}(`;
  const start = src.indexOf(sig);
  assert.ok(start >= 0, `Could not find function ${name} in UI source`);
  let parenDepth = 0;
  let bodyStart = -1;
  for (let i = start + sig.length - 1; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '(') parenDepth += 1;
    else if (ch === ')') parenDepth -= 1;
    else if (ch === '{' && parenDepth === 0) {
      bodyStart = i;
      break;
    }
  }
  assert.ok(bodyStart >= 0, `Expected body for ${name}`);
  let depth = 0;
  for (let i = bodyStart; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`Unterminated function ${name}`);
}

function makeBotPrSnap({
  repoRoot,
  autoMerge,
  dryRun = false,
  prNumber = 495,
  headOid = FULL_SHA_1,
  includeHeadOid = true,
  botAssessmentStatus = 'needs_assessment',
} = {}) {
  const prObj = {
    number: prNumber,
    url: `https://github.com/acme-org/widget-api/pull/${prNumber}`,
    isDraft: false,
    isBotPr: true,
    author: 'dependabot[bot]',
    botAssessmentStatus,
    branch: 'dependabot/pip/urllib3-2.2.3',
    ...(includeHeadOid
      ? {
          headOid: headOid.slice(0, 7),
          head_oid: headOid,
        }
      : { headOid: '' }),
    nextAction:
      botAssessmentStatus === 'concerns'
        ? 'BOT_PR_CONCERNS_NEEDS_OPERATOR'
        : 'BOT_PR_NEEDS_ASSESSMENT',
  };
  const repo = {
    repoRoot,
    ghCli: 'gh',
    repoSlug: 'acme-org/widget-api',
    webBaseUrl: 'https://github.com/acme-org/widget-api',
    dryRun,
  };
  if (autoMerge !== undefined) repo.autoMerge = autoMerge;
  return {
    activeRepoRoot: repoRoot,
    swarm: { id: '11111111-2222-3333-4444-555555555555', mode: 'swarm' },
    repo,
    tickets: [
      {
        issue: prNumber,
        title: `Bump dependency (#${prNumber})`,
        isPrBackedTicket: true,
        isBotPr: true,
        botAuthor: 'dependabot[bot]',
        botAssessmentStatus,
        gate: 4,
        workers: [],
        pr: prObj,
        reviewLoop:
          botAssessmentStatus === 'concerns'
            ? {
                kind: 'BOT_PR_CONCERNS',
                severity: 'red',
                headline: 'Bot PR Concerns Raised',
                detail: 'Major version bump requires operator review.',
                cta: 'approve_merge_bot_pr',
              }
            : {
                kind: 'BOT_PR_NEEDS_ASSESSMENT',
                severity: 'amber',
                headline: 'Bot PR Awaiting Assessment',
                detail: 'Queued for Coordinator bot-PR assessment.',
                cta: 'assess_bot_pr',
              },
      },
    ],
    upNext: { items: [] },
    daemons: [],
    workers: [],
  };
}

function withTempRepo(fn) {
  const rawRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-coord-botpr-'));
  const repoRoot = fs.realpathSync(rawRoot);
  return Promise.resolve()
    .then(() => fn(repoRoot))
    .finally(() => {
      fs.rmSync(repoRoot, { recursive: true, force: true });
    });
}

test('AC1 & AC2: assess_bot_pr with auto_merge: false (or omitted) sends assess-only instruction and ignores client autoMerge override', async () => {
  await withTempRepo(async (repoRoot) => {
    for (const autoMerge of [false, undefined]) {
      const delivered = [];
      const snap = makeBotPrSnap({ repoRoot, autoMerge, dryRun: false, prNumber: 495 });
      // Even if a request body attempts to pass autoMerge: true / dryRun: false, server settings win.
      const res = await executeOperatorAction(
        {
          action: 'assess_bot_pr',
          issue: 495,
          prNumber: 495,
          repoDir: repoRoot,
          autoMerge: true,
          dryRun: false,
        },
        { snap, sendToConversation: async (_cid, msg) => delivered.push(String(msg)) }
      );
      assert.equal(res.ok, true, `assess_bot_pr should succeed when autoMerge=${autoMerge}`);
      assert.doesNotMatch(res.message, /assess\s*&\s*merge/i);
      assert.match(res.message, /assess/i);
      assert.equal(delivered.length, 1);
      assert.match(delivered[0], /transition --issue 495 --event BOT_PR_ASSESSING/);
      assert.match(delivered[0], /assess-bot-pr --pr 495 --run-gate --record --post --json/);
      assert.match(delivered[0], /ASSESS_AGAIN_LATER.*exit code 3/);
      assert.doesNotMatch(delivered[0], /pr review\b[^\n]*--approve/);
      assert.doesNotMatch(delivered[0], /\bpr merge\b/);
    }
  });
});

test('AC3: dry_run: true prevents approve and merge commands in assess_bot_pr and refuses approve_merge_bot_pr (ignoring client dryRun override)', async () => {
  await withTempRepo(async (repoRoot) => {
    const assessDelivered = [];
    const assessSnap = makeBotPrSnap({
      repoRoot,
      autoMerge: true,
      dryRun: true,
      prNumber: 495,
    });
    const resAssess = await executeOperatorAction(
      { action: 'assess_bot_pr', issue: 495, prNumber: 495, repoDir: repoRoot, dryRun: false },
      { snap: assessSnap, sendToConversation: async (_cid, msg) => assessDelivered.push(String(msg)) }
    );
    assert.equal(resAssess.ok, true);
    assert.doesNotMatch(resAssess.message, /assess\s*&\s*merge/i);
    assert.match(resAssess.message, /dry_run/i);
    assert.equal(assessDelivered.length, 1);
    assert.match(assessDelivered[0], /assess-bot-pr --pr 495/);
    assert.match(assessDelivered[0], /dry_run/i);
    assert.doesNotMatch(assessDelivered[0], /pr review\b[^\n]*--approve/);
    assert.doesNotMatch(assessDelivered[0], /\bpr merge\b/);

    const approveDelivered = [];
    const approveSnap = makeBotPrSnap({
      repoRoot,
      autoMerge: true,
      dryRun: true,
      prNumber: 497,
      headOid: FULL_SHA_2,
      botAssessmentStatus: 'concerns',
    });
    const resApprove = await executeOperatorAction(
      {
        action: 'approve_merge_bot_pr',
        issue: 497,
        prNumber: 497,
        headOid: FULL_SHA_2,
        repoDir: repoRoot,
        dryRun: false,
      },
      { snap: approveSnap, sendToConversation: async (_cid, msg) => approveDelivered.push(String(msg)) }
    );
    assert.equal(resApprove.ok, false);
    assert.equal(resApprove.dryRun, true);
    assert.match(resApprove.error || resApprove.message, /dry_run/i);
    assert.equal(approveDelivered.length, 0);
  });
});

test('AC4: assess_bot_pr with auto_merge: true and dry_run: false pins --match-head-commit and refuses missing head_oid', async () => {
  await withTempRepo(async (repoRoot) => {
    // 1. Missing head_oid must refuse rather than emitting an unpinned merge command.
    const missingDelivered = [];
    const missingSnap = makeBotPrSnap({
      repoRoot,
      autoMerge: true,
      dryRun: false,
      prNumber: 495,
      includeHeadOid: false,
    });
    const resMissing = await executeOperatorAction(
      { action: 'assess_bot_pr', issue: 495, prNumber: 495, repoDir: repoRoot },
      { snap: missingSnap, sendToConversation: async (_cid, msg) => missingDelivered.push(String(msg)) }
    );
    assert.equal(resMissing.ok, false);
    assert.match(resMissing.error || resMissing.message, /head/i);
    assert.equal(missingDelivered.length, 0);

    // 2. Full head_oid present -> approve + merge pinned with --match-head-commit.
    const delivered = [];
    const snap = makeBotPrSnap({
      repoRoot,
      autoMerge: true,
      dryRun: false,
      prNumber: 495,
      headOid: FULL_SHA_1,
    });
    const res = await executeOperatorAction(
      { action: 'assess_bot_pr', issue: 495, prNumber: 495, repoDir: repoRoot },
      { snap, sendToConversation: async (_cid, msg) => delivered.push(String(msg)) }
    );
    assert.equal(res.ok, true);
    assert.match(res.message, /assess\s*&\s*merge/i);
    assert.equal(delivered.length, 1);
    assert.match(delivered[0], /gh pr review 495 --approve/);
    assert.match(
      delivered[0],
      new RegExp(`gh pr merge 495 --squash --delete-branch --match-head-commit ${FULL_SHA_1}\\b`)
    );
    assert.match(delivered[0], /auto_merge/i);
    assert.match(delivered[0], /dry_run/i);
  });
});

test('AC5: approve_merge_bot_pr pins --match-head-commit, matches by PR number, never advances past operator-reviewed SHA, and refuses missing head_oid', async () => {
  await withTempRepo(async (repoRoot) => {
    // 1. Missing head_oid refuses cleanly under dry_run: false.
    const missingDelivered = [];
    const missingSnap = makeBotPrSnap({
      repoRoot,
      autoMerge: false,
      dryRun: false,
      prNumber: 497,
      includeHeadOid: false,
      botAssessmentStatus: 'concerns',
    });
    const resMissing = await executeOperatorAction(
      { action: 'approve_merge_bot_pr', issue: 497, prNumber: 497, repoDir: repoRoot },
      { snap: missingSnap, sendToConversation: async (_cid, msg) => missingDelivered.push(String(msg)) }
    );
    assert.equal(resMissing.ok, false);
    assert.match(resMissing.error || resMissing.message, /head/i);
    assert.equal(missingDelivered.length, 0);

    // 2. Works under auto_merge: false when dry_run: false and head_oid is provided.
    const delivered = [];
    const snap = makeBotPrSnap({
      repoRoot,
      autoMerge: false,
      dryRun: false,
      prNumber: 497,
      headOid: FULL_SHA_2,
      botAssessmentStatus: 'concerns',
    });
    const res = await executeOperatorAction(
      {
        action: 'approve_merge_bot_pr',
        issue: 497,
        prNumber: 497,
        headOid: FULL_SHA_2,
        repoDir: repoRoot,
      },
      { snap, sendToConversation: async (_cid, msg) => delivered.push(String(msg)) }
    );
    assert.equal(res.ok, true);
    assert.equal(delivered.length, 1);
    assert.match(delivered[0], /transition --issue 497 --event BOT_PR_APPROVED/);
    assert.match(delivered[0], /gh pr review 497 --approve/);
    assert.match(
      delivered[0],
      new RegExp(`gh pr merge 497 --squash --delete-branch --match-head-commit ${FULL_SHA_2}\\b`)
    );

    // 3. Matching short prefix expands by PR number (ignoring earlier decoy PR #999 with same 7-char prefix).
    const rc = getRepoCache(repoRoot);
    rc.prs.list = [
      { number: 999, head_oid: DECOY_SHA },
      { number: 497, head_oid: FULL_SHA_2 },
    ];
    const prefixSnap = makeBotPrSnap({
      repoRoot,
      autoMerge: false,
      dryRun: false,
      prNumber: 497,
      includeHeadOid: false,
      botAssessmentStatus: 'concerns',
    });
    prefixSnap.tickets[0].pr.headOid = FULL_SHA_2.slice(0, 7);
    const expandedDelivered = [];
    const resExpanded = await executeOperatorAction(
      {
        action: 'approve_merge_bot_pr',
        issue: 497,
        prNumber: 497,
        headOid: FULL_SHA_2.slice(0, 7),
        repoDir: repoRoot,
      },
      { snap: prefixSnap, sendToConversation: async (_cid, msg) => expandedDelivered.push(String(msg)) }
    );
    assert.equal(resExpanded.ok, true);
    assert.match(
      expandedDelivered[0],
      new RegExp(`--match-head-commit ${FULL_SHA_2}\\b`)
    );
    assert.doesNotMatch(expandedDelivered[0], new RegExp(DECOY_SHA));

    // 4. Operator-reviewed full SHA in body differs from moved card & cache (NEWER_SHA):
    //    must pin FULL_SHA_2 (never NEWER_SHA!).
    rc.prs.list = [{ number: 497, head_oid: NEWER_SHA }];
    const movedCardSnap = makeBotPrSnap({
      repoRoot,
      autoMerge: false,
      dryRun: false,
      prNumber: 497,
      headOid: NEWER_SHA,
      botAssessmentStatus: 'concerns',
    });
    const reviewedBodyDelivered = [];
    const resReviewedBody = await executeOperatorAction(
      {
        action: 'approve_merge_bot_pr',
        issue: 497,
        prNumber: 497,
        headOid: FULL_SHA_2,
        repoDir: repoRoot,
      },
      { snap: movedCardSnap, sendToConversation: async (_cid, msg) => reviewedBodyDelivered.push(String(msg)) }
    );
    assert.equal(resReviewedBody.ok, true);
    assert.match(
      reviewedBodyDelivered[0],
      new RegExp(`--match-head-commit ${FULL_SHA_2}\\b`)
    );
    assert.doesNotMatch(reviewedBodyDelivered[0], new RegExp(NEWER_SHA));

    // 5. Stale short prefix in body when BOTH card and cache moved to NEWER_SHA:
    //    must refuse unresolved short SHA (never emit --match-head-commit <short_sha> and never substitute NEWER_SHA).
    const stalePrefixDelivered = [];
    const resStalePrefix = await executeOperatorAction(
      {
        action: 'approve_merge_bot_pr',
        issue: 497,
        prNumber: 497,
        headOid: FULL_SHA_2.slice(0, 7),
        repoDir: repoRoot,
      },
      { snap: movedCardSnap, sendToConversation: async (_cid, msg) => stalePrefixDelivered.push(String(msg)) }
    );
    assert.equal(resStalePrefix.ok, false);
    assert.match(resStalePrefix.error || resStalePrefix.message, /40-character/i);
    assert.equal(stalePrefixDelivered.length, 0);
  });
});

test('AC3 & AC4 (#136): resolveBotPrHeadOid requires 40-char hex SHA, resolves matching prefixes, and rejects unresolved/mismatched/invalid/card-short SHAs', async () => {
  await withTempRepo(async (repoRoot) => {
    // 1. assess_bot_pr with auto_merge: true and dry_run: false
    const snapFull = makeBotPrSnap({
      repoRoot,
      autoMerge: true,
      dryRun: false,
      prNumber: 495,
      headOid: FULL_SHA_1,
    });
    for (const badHead of [
      'abcd123',
      'ffff000',
      'HEAD',
      'zzzz000000000000000000000000000000000495',
      `${FULL_SHA_1}0`,
      `${FULL_SHA_1} --admin`,
    ]) {
      const delivered = [];
      const res = await executeOperatorAction(
        { action: 'assess_bot_pr', issue: 495, prNumber: 495, headOid: badHead, repoDir: repoRoot },
        { snap: snapFull, sendToConversation: async (_cid, msg) => delivered.push(String(msg)) }
      );
      assert.equal(res.ok, false, `assess_bot_pr must refuse bad headOid ${badHead}`);
      assert.match(res.error || res.message, /40-character/i);
      assert.equal(delivered.length, 0);
    }

    // Matching short prefix against card full SHA resolves to FULL_SHA_1
    const matchedAssessDelivered = [];
    const resMatchedAssess = await executeOperatorAction(
      {
        action: 'assess_bot_pr',
        issue: 495,
        prNumber: 495,
        headOid: FULL_SHA_1.slice(0, 7),
        repoDir: repoRoot,
      },
      { snap: snapFull, sendToConversation: async (_cid, msg) => matchedAssessDelivered.push(String(msg)) }
    );
    assert.equal(resMatchedAssess.ok, true);
    assert.match(
      matchedAssessDelivered[0],
      new RegExp(`--match-head-commit ${FULL_SHA_1}\\b`)
    );

    // Card/cache holding only a short SHA (with or without matching body prefix) or 40 non-hex chars must be refused
    const shortCardSnap = makeBotPrSnap({
      repoRoot,
      autoMerge: true,
      dryRun: false,
      prNumber: 495,
      includeHeadOid: false,
    });
    shortCardSnap.tickets[0].pr.head_oid = 'aaaa00000000';
    shortCardSnap.tickets[0].pr.headOid = 'aaaa000';
    for (const bodyHead of [undefined, 'aaaa000']) {
      const shortCardDelivered = [];
      const resShortCardAssess = await executeOperatorAction(
        { action: 'assess_bot_pr', issue: 495, prNumber: 495, ...(bodyHead ? { headOid: bodyHead } : {}), repoDir: repoRoot },
        { snap: shortCardSnap, sendToConversation: async (_cid, msg) => shortCardDelivered.push(String(msg)) }
      );
      assert.equal(resShortCardAssess.ok, false, `assess_bot_pr must refuse card-short head_oid (body=${bodyHead})`);
      assert.match(resShortCardAssess.error || resShortCardAssess.message, /40-character/i);
      assert.equal(shortCardDelivered.length, 0);
    }

    const rc = getRepoCache(repoRoot);
    rc.prs.list = [{ number: 495, head_oid: 'aaaa00000000' }];
    const shortCacheSnap = makeBotPrSnap({
      repoRoot,
      autoMerge: true,
      dryRun: false,
      prNumber: 495,
      includeHeadOid: false,
    });
    const shortCacheDelivered = [];
    const resShortCacheAssess = await executeOperatorAction(
      { action: 'assess_bot_pr', issue: 495, prNumber: 495, headOid: 'aaaa000', repoDir: repoRoot },
      { snap: shortCacheSnap, sendToConversation: async (_cid, msg) => shortCacheDelivered.push(String(msg)) }
    );
    assert.equal(resShortCacheAssess.ok, false, 'assess_bot_pr must refuse short prefix matching only short cache head_oid');
    assert.match(resShortCacheAssess.error || resShortCacheAssess.message, /40-character/i);
    assert.equal(shortCacheDelivered.length, 0);

    const nonHexCardSnap = makeBotPrSnap({
      repoRoot,
      autoMerge: true,
      dryRun: false,
      prNumber: 495,
      headOid: 'zzzz000000000000000000000000000000000495',
    });
    const nonHexCardDelivered = [];
    const resNonHexCard = await executeOperatorAction(
      { action: 'assess_bot_pr', issue: 495, prNumber: 495, repoDir: repoRoot },
      { snap: nonHexCardSnap, sendToConversation: async (_cid, msg) => nonHexCardDelivered.push(String(msg)) }
    );
    assert.equal(resNonHexCard.ok, false);
    assert.match(resNonHexCard.error || resNonHexCard.message, /40-character/i);
    assert.equal(nonHexCardDelivered.length, 0);

    // Even in assess-only mode (auto_merge: false), explicit invalid/unresolved headOid is rejected
    const assessOnlySnap = makeBotPrSnap({
      repoRoot,
      autoMerge: false,
      dryRun: false,
      prNumber: 495,
      headOid: FULL_SHA_1,
    });
    const assessOnlyBadDelivered = [];
    const resAssessOnlyBad = await executeOperatorAction(
      { action: 'assess_bot_pr', issue: 495, prNumber: 495, headOid: 'ffff000', repoDir: repoRoot },
      { snap: assessOnlySnap, sendToConversation: async (_cid, msg) => assessOnlyBadDelivered.push(String(msg)) }
    );
    assert.equal(resAssessOnlyBad.ok, false);
    assert.match(resAssessOnlyBad.error || resAssessOnlyBad.message, /40-character/i);
    assert.equal(assessOnlyBadDelivered.length, 0);

    // 2. approve_merge_bot_pr with dry_run: false
    const approveSnap = makeBotPrSnap({
      repoRoot,
      autoMerge: false,
      dryRun: false,
      prNumber: 497,
      headOid: FULL_SHA_2,
      botAssessmentStatus: 'concerns',
    });
    for (const badHead of [
      'abcd123',
      'ffff000',
      'not-a-sha',
      'zzzz000000000000000000000000000000000497',
      `${FULL_SHA_2}0`,
      `${FULL_SHA_2} --admin`,
    ]) {
      const delivered = [];
      const res = await executeOperatorAction(
        { action: 'approve_merge_bot_pr', issue: 497, prNumber: 497, headOid: badHead, repoDir: repoRoot },
        { snap: approveSnap, sendToConversation: async (_cid, msg) => delivered.push(String(msg)) }
      );
      assert.equal(res.ok, false, `approve_merge_bot_pr must refuse bad headOid ${badHead}`);
      assert.match(res.error || res.message, /40-character/i);
      assert.equal(delivered.length, 0);
    }

    // Matching short prefix against card full SHA resolves to FULL_SHA_2
    const matchedApproveDelivered = [];
    const resMatchedApprove = await executeOperatorAction(
      {
        action: 'approve_merge_bot_pr',
        issue: 497,
        prNumber: 497,
        headOid: FULL_SHA_2.slice(0, 8),
        repoDir: repoRoot,
      },
      { snap: approveSnap, sendToConversation: async (_cid, msg) => matchedApproveDelivered.push(String(msg)) }
    );
    assert.equal(resMatchedApprove.ok, true);
    assert.match(
      matchedApproveDelivered[0],
      new RegExp(`--match-head-commit ${FULL_SHA_2}\\b`)
    );

    // Uppercase 40-char hex SHA resolves cleanly
    const upperSha = FULL_SHA_2.toUpperCase();
    const upperDelivered = [];
    const resUpper = await executeOperatorAction(
      {
        action: 'approve_merge_bot_pr',
        issue: 497,
        prNumber: 497,
        headOid: upperSha,
        repoDir: repoRoot,
      },
      { snap: approveSnap, sendToConversation: async (_cid, msg) => upperDelivered.push(String(msg)) }
    );
    assert.equal(resUpper.ok, true);
    assert.match(
      upperDelivered[0],
      new RegExp(`--match-head-commit ${FULL_SHA_2}\\b`, 'i')
    );

    // Card/cache holding only a short SHA (with or without matching body prefix) must be refused
    const shortApproveCardSnap = makeBotPrSnap({
      repoRoot,
      autoMerge: false,
      dryRun: false,
      prNumber: 497,
      includeHeadOid: false,
      botAssessmentStatus: 'concerns',
    });
    shortApproveCardSnap.tickets[0].pr.head_oid = 'bbbb00000000';
    shortApproveCardSnap.tickets[0].pr.headOid = 'bbbb000';
    for (const bodyHead of [undefined, 'bbbb000']) {
      const shortApproveDelivered = [];
      const resShortCardApprove = await executeOperatorAction(
        { action: 'approve_merge_bot_pr', issue: 497, prNumber: 497, ...(bodyHead ? { headOid: bodyHead } : {}), repoDir: repoRoot },
        { snap: shortApproveCardSnap, sendToConversation: async (_cid, msg) => shortApproveDelivered.push(String(msg)) }
      );
      assert.equal(resShortCardApprove.ok, false, `approve_merge_bot_pr must refuse card-short head_oid (body=${bodyHead})`);
      assert.match(resShortCardApprove.error || resShortCardApprove.message, /40-character/i);
      assert.equal(shortApproveDelivered.length, 0);
    }

    rc.prs.list = [{ number: 497, head_oid: 'bbbb00000000' }];
    const shortApproveCacheSnap = makeBotPrSnap({
      repoRoot,
      autoMerge: false,
      dryRun: false,
      prNumber: 497,
      includeHeadOid: false,
      botAssessmentStatus: 'concerns',
    });
    const shortApproveCacheDelivered = [];
    const resShortCacheApprove = await executeOperatorAction(
      { action: 'approve_merge_bot_pr', issue: 497, prNumber: 497, headOid: 'bbbb000', repoDir: repoRoot },
      { snap: shortApproveCacheSnap, sendToConversation: async (_cid, msg) => shortApproveCacheDelivered.push(String(msg)) }
    );
    assert.equal(resShortCacheApprove.ok, false, 'approve_merge_bot_pr must refuse short prefix matching only short cache head_oid');
    assert.match(resShortCacheApprove.error || resShortCacheApprove.message, /40-character/i);
    assert.equal(shortApproveCacheDelivered.length, 0);
  });
});

test('AC1 & AC7: buildFullState reads coordinator.json auto_merge/dry_run and exposes full head_oid for Bot PR actions', async () => {
  await withTempRepo(async (repoRoot) => {
    execFileSync('git', ['init', '-q'], { cwd: repoRoot });
    execFileSync('git', ['remote', 'add', 'origin', 'https://code.example.test/acme-org/widget-api.git'], {
      cwd: repoRoot,
    });
    const coordDir = path.join(repoRoot, '.agents', 'coordinator');
    const rtDir = path.join(coordDir, 'runtime');
    fs.mkdirSync(rtDir, { recursive: true });
    fs.writeFileSync(
      path.join(coordDir, 'coordinator.json'),
      JSON.stringify({
        repo_slug: 'acme-org/widget-api',
        auto_merge: true,
        dry_run: false,
      }),
      'utf-8'
    );
    fs.writeFileSync(
      path.join(rtDir, 'gh_meta_cache.json'),
      JSON.stringify({
        issues: {},
        merged_prs: {},
        open_prs: [
          {
            number: 495,
            title: 'Bump urllib3 from 2.2.2 to 2.2.3',
            url: 'https://github.com/acme-org/widget-api/pull/495',
            is_draft: false,
            is_bot_pr: true,
            author: 'dependabot[bot]',
            bot_assessment_status: 'needs_assessment',
            head_branch: 'dependabot/pip/urllib3-2.2.3',
            head_oid: FULL_SHA_1,
            merge_state_status: 'CLEAN',
            passing_checks_count: 2,
            pending_checks: [],
            failing_checks: [],
            ci_settled_5m: true,
            settle_seconds_remaining: 0,
            closing_issues: [],
            related_issues: [],
            next_action: 'BOT_PR_NEEDS_ASSESSMENT',
          },
        ],
        tombstones: {},
      }),
      'utf-8'
    );
    fs.writeFileSync(
      path.join(rtDir, 'board.jsonl'),
      `${JSON.stringify({ seq: 1, ts: '2026-11-14T17:00:00Z', agent: 'coordinator', text: 'start' })}\n`,
      'utf-8'
    );

    const rc = getRepoCache(repoRoot);
    assert.equal(rc.info.data.autoMerge, true);
    assert.equal(rc.info.data.dryRun, false);

    const snap = buildFullState({ explicitRepoDir: repoRoot }, null, { noRefresh: true });
    assert.equal(snap.swarm?.mode, 'local-board');
    const card495 = snap.tickets.find((t) => t.issue === 495);
    assert.ok(card495, 'Expected bot PR #495 from gh_meta_cache.json');
    assert.equal(card495.pr?.head_oid, FULL_SHA_1);

    const delivered = [];
    const res = await executeOperatorAction(
      { action: 'assess_bot_pr', issue: 495, prNumber: 495, repoDir: repoRoot },
      { snap, sendToConversation: async (_cid, msg) => delivered.push(String(msg)) }
    );
    assert.equal(res.ok, true);
    assert.match(res.message, /assess\s*&\s*merge/i);
    const boardLines = fs
      .readFileSync(path.join(rtDir, 'board.jsonl'), 'utf-8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    const latestDirective = boardLines.at(-1)?.text || '';
    assert.match(
      latestDirective,
      new RegExp(`--match-head-commit ${FULL_SHA_1}\\b`)
    );
  });
});

test('AC6: pipeline.js and drawer.js reflect autoMerge/dryRun in labels/tooltips and pass headOid in payloads', () => {
  const bundledHtml = buildBoardHtml();
  const scriptMatch = /<script>\n([\s\S]*?)\n<\/script>/.exec(bundledHtml);
  assert.ok(scriptMatch, 'Expected bundled script in buildBoardHtml()');
  assert.doesNotThrow(() => new Function(scriptMatch[1]));

  const uiSrc = readBoardUiSource();
  const norm = (v) => JSON.parse(JSON.stringify(v));

  function runPipeline({ autoMerge, dryRun, cta }) {
    const snap = makeBotPrSnap({
      repoRoot: '/tmp/ui-test-repo',
      autoMerge,
      dryRun,
      prNumber: 495,
      headOid: FULL_SHA_1,
      botAssessmentStatus: cta === 'approve_merge_bot_pr' ? 'concerns' : 'needs_assessment',
    });
    const ticket = snap.tickets[0];
    const posted = [];
    const attrSelector =
      cta === 'approve_merge_bot_pr' ? '[data-approve-bot-pr]' : '[data-assess-bot-pr]';
    const attrName =
      cta === 'approve_merge_bot_pr' ? 'data-approve-bot-pr' : 'data-assess-bot-pr';
    const rootEl = {
      innerHTML: '',
      matchedBtns: [],
      querySelector() {
        return null;
      },
      querySelectorAll(sel) {
        if (sel !== attrSelector) return [];
        const btns = [];
        const tagRe = new RegExp(`<button\\b([^>]*${attrName}="[^"]*"[^>]*)>`, 'g');
        for (const m of this.innerHTML.matchAll(tagRe)) {
          const attrs = m[1];
          const btn = {
            getAttribute: (k) => {
              const am = new RegExp(`${k}="([^"]*)"`).exec(attrs);
              return am ? am[1] : null;
            },
            addEventListener: (_ev, fn) => {
              btn._onClick = fn;
            },
          };
          btns.push(btn);
        }
        this.matchedBtns = btns;
        return btns;
      },
    };
    const ctx = vm.createContext({
      document: { getElementById: (id) => (id === 'kanban-root' ? rootEl : null) },
      ui: {
        activeView: 'pipeline',
        lastData: snap,
        demoMode: false,
        hideEmptyGates: false,
        showAllMerged: false,
      },
      syncTooltipAtPointer: () => {},
      getGatesForRepo: () => [
        { id: 1, short: '1. Plan', title: '1. Plan', hint: '' },
        { id: 2, short: '2. Red', title: '2. Red', hint: '' },
        { id: 3, short: '3. Build', title: '3. Build', hint: '' },
        { id: 4, short: '4. Adv', title: '4. Adv', hint: '' },
        { id: 5, short: '5. Ready', title: '5. Ready', hint: '' },
        { id: 6, short: '6. Merged', title: '6. Merged', hint: '' },
      ],
      formatStageDuration: (s) => `${s}s`,
      formatSettleShortLabel: (s) => `${s}s`,
      formatClock: (s) => `${s}s`,
      postOperatorAction: (payload) => posted.push(norm(payload)),
    });
    vm.runInContext(
      [
        extractFn(uiSrc, 'esc'),
        extractFn(uiSrc, 'tipAttr'),
        extractFn(uiSrc, 'safeHref'),
        extractFn(uiSrc, 'isFileUrl'),
        extractFn(uiSrc, 'ticketLabel'),
        extractFn(uiSrc, 'ticketDevHandle'),
        extractFn(uiSrc, 'renderIssueRefLink'),
        extractFn(uiSrc, 'currentWebBaseUrl'),
        extractFn(uiSrc, 'renderEpicPill'),
        extractFn(uiSrc, 'explainWorkerRole'),
        extractFn(uiSrc, 'explainWorkerState'),
        extractFn(uiSrc, 'explainSubPhase'),
        extractFn(uiSrc, 'prChecksBadge'),
        extractFn(uiSrc, 'renderReviewLoopBanner'),
        extractFn(uiSrc, 'renderTicketCard'),
        extractFn(uiSrc, 'renderKanban'),
        'this.renderTicketCard = renderTicketCard; this.renderKanban = renderKanban;',
      ].join('\n'),
      ctx
    );
    const cardHtml = ctx.renderTicketCard(ticket);
    ctx.renderKanban();
    const btns = rootEl.matchedBtns;
    assert.equal(btns.length, 1);
    btns[0]._onClick({ stopPropagation: () => {} });
    return { cardHtml, posted };
  }

  const pAssessOff = runPipeline({ autoMerge: false, dryRun: false, cta: 'assess_bot_pr' });
  assert.match(pAssessOff.cardHtml, /Assess Bot PR/);
  assert.doesNotMatch(pAssessOff.cardHtml, /Assess &amp; Merge Bot PR/);
  assert.doesNotMatch(pAssessOff.cardHtml, /auto-approve &amp; merge if clean/i);
  assert.deepEqual(pAssessOff.posted[0], {
    action: 'assess_bot_pr',
    issue: 495,
    prNumber: 495,
    headOid: FULL_SHA_1,
  });

  const pAssessOn = runPipeline({ autoMerge: true, dryRun: false, cta: 'assess_bot_pr' });
  assert.match(pAssessOn.cardHtml, /Assess &amp; Merge Bot PR/);
  assert.deepEqual(pAssessOn.posted[0], {
    action: 'assess_bot_pr',
    issue: 495,
    prNumber: 495,
    headOid: FULL_SHA_1,
  });

  const pAssessDry = runPipeline({ autoMerge: true, dryRun: true, cta: 'assess_bot_pr' });
  assert.match(pAssessDry.cardHtml, /Assess Bot PR/);
  assert.doesNotMatch(pAssessDry.cardHtml, /Assess &amp; Merge Bot PR/);
  assert.match(pAssessDry.cardHtml, /dry_run/i);

  const pApproveDry = runPipeline({ autoMerge: true, dryRun: true, cta: 'approve_merge_bot_pr' });
  assert.match(pApproveDry.cardHtml, /dry_run/i);
  assert.deepEqual(pApproveDry.posted[0], {
    action: 'approve_merge_bot_pr',
    issue: 495,
    prNumber: 495,
    headOid: FULL_SHA_1,
  });

  // Drawer rendering & click payloads
  function runDrawer({ autoMerge, dryRun, existingKey = '' }) {
    const snap = makeBotPrSnap({
      repoRoot: '/tmp/ui-test-repo',
      autoMerge,
      dryRun,
      prNumber: 495,
      headOid: FULL_SHA_1,
      botAssessmentStatus: 'needs_assessment',
    });
    snap.tickets[0].workers = [];
    const posted = [];
    const elems = new Map();
    const makeEl = (id) => {
      const obj = {
        id,
        innerHTML: '',
        value: '',
        _listeners: {},
        classList: { add: () => {}, remove: () => {} },
        addEventListener(ev, fn) {
          this._listeners[ev] = fn;
        },
        querySelectorAll() {
          return [];
        },
      };
      elems.set(id, obj);
      return obj;
    };
    const controlsEl = makeEl('drawer-controls');
    makeEl('drawer-header');
    makeEl('drawer-live-body');
    const uiObj = {
      drawerIssue: 495,
      controlsRenderedForKey: existingKey,
      drawerTranscriptWorker: '',
      demoMode: false,
      lastData: snap,
    };
    const ctx = vm.createContext({
      document: {
        getElementById(id) {
          if (elems.has(id)) return elems.get(id);
          if (id === 'btn-close-drawer') return makeEl('btn-close-drawer');
          if (id === 'ctl-assess-bot-pr' || id === 'ctl-approve-bot-pr') {
            if (controlsEl.innerHTML.includes(`id="${id}"`)) return makeEl(id);
            return null;
          }
          return null;
        },
      },
      ui: uiObj,
      postOperatorAction: (payload) => posted.push(norm(payload)),
      closeDrawer: () => {},
      renderStageWaterfall: () => '',
      syncTooltipAtPointer: () => {},
      renderTooltipForTarget: () => {},
      openFileInHost: () => {},
      openConversationInHost: () => {},
      linkifyRepoRefs: (s) => s,
      explainWorkerRole: () => '',
      explainWorkerState: () => '',
      getGatesForRepo: () => [
        { id: 1, short: '1', title: '1', hint: '' },
        { id: 2, short: '2', title: '2', hint: '' },
        { id: 3, short: '3', title: '3', hint: '' },
        { id: 4, short: '4', title: '4', hint: '' },
        { id: 5, short: '5', title: '5', hint: '' },
        { id: 6, short: '6', title: '6', hint: '' },
      ],
      formatClock: (s) => `${s}s`,
      formatNumber: (n) => String(n),
      renderStepEventsHtml: () => '',
      renderTimelineHtml: () => '',
    });
    vm.runInContext(
      [
        extractFn(uiSrc, 'esc'),
        extractFn(uiSrc, 'tipAttr'),
        extractFn(uiSrc, 'safeHref'),
        extractFn(uiSrc, 'isFileUrl'),
        extractFn(uiSrc, 'ticketLabel'),
        extractFn(uiSrc, 'ticketDevHandle'),
        extractFn(uiSrc, 'renderIssueRefLink'),
        extractFn(uiSrc, 'currentWebBaseUrl'),
        extractFn(uiSrc, 'renderEpicPill'),
        extractFn(uiSrc, 'prChecksBadge'),
        extractFn(uiSrc, 'renderReviewLoopBanner'),
        extractFn(uiSrc, 'renderDrawer'),
        'this.renderDrawer = renderDrawer;',
      ].join('\n'),
      ctx
    );
    ctx.renderDrawer();
    const assessBtn = elems.get('ctl-assess-bot-pr');
    const approveBtn = elems.get('ctl-approve-bot-pr');
    assert.ok(assessBtn && approveBtn, 'Expected bot PR control buttons in drawer');
    assessBtn._listeners.click({ currentTarget: assessBtn });
    approveBtn._listeners.click({ currentTarget: approveBtn });
    return {
      controlsHtml: controlsEl.innerHTML,
      controlsSig: uiObj.controlsRenderedForKey,
      posted,
    };
  }

  const dOff = runDrawer({ autoMerge: false, dryRun: false });
  assert.match(dOff.controlsHtml, /Assess Bot PR/);
  assert.doesNotMatch(dOff.controlsHtml, /Assess &amp; Merge Bot PR/);
  assert.deepEqual(dOff.posted, [
    { action: 'assess_bot_pr', issue: 495, prNumber: 495, headOid: FULL_SHA_1 },
    { action: 'approve_merge_bot_pr', issue: 495, prNumber: 495, headOid: FULL_SHA_1 },
  ]);

  const dOn = runDrawer({ autoMerge: true, dryRun: false, existingKey: dOff.controlsSig });
  assert.notEqual(dOn.controlsSig, dOff.controlsSig, 'controlsSig must change when autoMerge changes');
  assert.match(dOn.controlsHtml, /Assess &amp; Merge Bot PR/);

  const dDry = runDrawer({ autoMerge: true, dryRun: true, existingKey: dOn.controlsSig });
  assert.notEqual(dDry.controlsSig, dOn.controlsSig, 'controlsSig must change when dryRun changes');
  assert.match(dDry.controlsHtml, /Assess Bot PR/);
  assert.doesNotMatch(dDry.controlsHtml, /Assess &amp; Merge Bot PR/);
  assert.match(dDry.controlsHtml, /dry_run/i);
});

test('B5 (#290): assess_bot_pr and approve_merge_bot_pr respect human_review_hold and CHANGES_REQUESTED and require uncached prs --no-cache check', async () => {
  await withTempRepo(async (repoRoot) => {
    // 1. assess_bot_pr with auto_merge: true on a clean unheld bot PR requires uncached prs check.
    const cleanDelivered = [];
    const cleanSnap = makeBotPrSnap({
      repoRoot,
      autoMerge: true,
      dryRun: false,
      prNumber: 495,
      headOid: FULL_SHA_1,
    });
    const cleanRes = await executeOperatorAction(
      { action: 'assess_bot_pr', issue: 495, prNumber: 495, repoDir: repoRoot },
      { snap: cleanSnap, sendToConversation: async (_cid, msg) => cleanDelivered.push(String(msg)) }
    );
    assert.equal(cleanRes.ok, true);
    assert.match(cleanDelivered[0], /prs --no-cache --json/);
    assert.match(cleanDelivered[0], /BOT_PR_READY_FOR_SELF_APPROVE_AND_MERGE/);

    // 2. assess_bot_pr with humanReviewHold stays assess-only even when auto_merge: true.
    const heldDelivered = [];
    const heldSnap = makeBotPrSnap({
      repoRoot,
      autoMerge: true,
      dryRun: false,
      prNumber: 495,
      headOid: FULL_SHA_1,
    });
    heldSnap.tickets[0].pr.humanReviewHold = true;
    heldSnap.tickets[0].pr.humanReviewHoldReason = "label 'needs-human-review' on PR #495";
    heldSnap.tickets[0].pr.nextAction = 'WAITING_HUMAN_REVIEW';
    const heldRes = await executeOperatorAction(
      { action: 'assess_bot_pr', issue: 495, prNumber: 495, repoDir: repoRoot },
      { snap: heldSnap, sendToConversation: async (_cid, msg) => heldDelivered.push(String(msg)) }
    );
    assert.equal(heldRes.ok, true);
    assert.match(heldRes.message, /assess-only/i);
    assert.doesNotMatch(heldDelivered[0], /pr review\b[^\n]*--approve/);
    assert.doesNotMatch(heldDelivered[0], /\bpr merge\b/);

    // 3. approve_merge_bot_pr refuses when humanReviewHold or CHANGES_REQUESTED is active.
    const refusedDelivered = [];
    const refusedHold = await executeOperatorAction(
      { action: 'approve_merge_bot_pr', issue: 495, prNumber: 495, headOid: FULL_SHA_1, repoDir: repoRoot },
      { snap: heldSnap, sendToConversation: async (_cid, msg) => refusedDelivered.push(String(msg)) }
    );
    assert.equal(refusedHold.ok, false);
    assert.match(refusedHold.error || '', /needs-human-review|human review hold/i);
    assert.equal(refusedDelivered.length, 0);

    const crSnap = makeBotPrSnap({
      repoRoot,
      autoMerge: true,
      dryRun: false,
      prNumber: 497,
      headOid: FULL_SHA_2,
      botAssessmentStatus: 'concerns',
    });
    crSnap.tickets[0].pr.changesRequestedBy = [{ login: 'reviewer-a' }];
    const refusedCr = await executeOperatorAction(
      { action: 'approve_merge_bot_pr', issue: 497, prNumber: 497, headOid: FULL_SHA_2, repoDir: repoRoot },
      { snap: crSnap, sendToConversation: async (_cid, msg) => refusedDelivered.push(String(msg)) }
    );
    assert.equal(refusedCr.ok, false);
    assert.match(refusedCr.error || '', /CHANGES_REQUESTED/i);
    assert.equal(refusedDelivered.length, 0);

    // 4. Successful operator approve_merge_bot_pr emits --head <headOid> on BOT_PR_APPROVED
    // and requires an uncached prs --no-cache check before approving/merging.
    const approvedDelivered = [];
    const okApproveSnap = makeBotPrSnap({
      repoRoot,
      autoMerge: true,
      dryRun: false,
      prNumber: 497,
      headOid: FULL_SHA_2,
      botAssessmentStatus: 'concerns',
    });
    const okApproveRes = await executeOperatorAction(
      { action: 'approve_merge_bot_pr', issue: 497, prNumber: 497, headOid: FULL_SHA_2, repoDir: repoRoot },
      { snap: okApproveSnap, sendToConversation: async (_cid, msg) => approvedDelivered.push(String(msg)) }
    );
    assert.equal(okApproveRes.ok, true);
    assert.equal(approvedDelivered.length, 1);
    assert.match(
      approvedDelivered[0],
      new RegExp(`transition --issue 497 --event BOT_PR_APPROVED --pr 497 --head ${FULL_SHA_2}\\b`)
    );
    assert.match(approvedDelivered[0], /prs --no-cache --json/);
    assert.match(approvedDelivered[0], /BOT_PR_READY_FOR_SELF_APPROVE_AND_MERGE/);
  });
});
