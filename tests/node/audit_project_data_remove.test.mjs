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

// Failing behavioral tests (Gate 2) for audit-project-data removal step:
// reportFingerprint, removeProjectData ordering, board-up seams, byte-for-byte
// preservation, failure recovery, named marks, and named work lanes.

import { TEST_DATA_DIR, TEST_HOME } from './_isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const board = await import(path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs'));

const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coord-audit-remove-node-')));
process.on('exit', () => fs.rmSync(work, { recursive: true, force: true }));

const SWARM_ORDERS = 'aaaaaaaa-1111-4111-8111-111111111111';
const SWARM_BILLING = 'bbbbbbbb-2222-4222-8222-222222222222';
const SWARM_GONE = 'dddddddd-4444-4444-8444-444444444444';
const OLD_SHARED_FILE = path.join(TEST_DATA_DIR, 'operator_state.json');

const sha256File = (p) => createHash('sha256').update(fs.readFileSync(p)).digest('hex');

function makeProject(name, slug = `acme-org/${name}`) {
  const repoDir = path.join(work, `${name}-${Math.random().toString(16).slice(2, 8)}`);
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, '.git', 'config'),
    `[remote "origin"]\n\turl = https://github.com/${slug}.git\n`
  );
  fs.mkdirSync(path.join(repoDir, '.agents', 'coordinator', 'runtime'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, '.agents', 'coordinator', 'coordinator.json'), '{}');
  return repoDir;
}

function makeSwarm(id, repoDir, { members = null, msgs = null } = {}) {
  const sdir = path.join(TEST_HOME, '.gemini', 'host-app', 'brain', id, '.system_generated', 'swarm');
  fs.mkdirSync(sdir, { recursive: true });
  fs.writeFileSync(
    path.join(sdir, 'members.json'),
    JSON.stringify({
      title: 'Wave',
      members: members || {
        coordinator: { conversation_id: id, role: 'coordinator', killed: false },
        'dev-1': { conversation_id: '11111111-1111-4111-8111-111111111111', role: 'dev', killed: true },
      },
    })
  );
  const lines = msgs || [
    {
      seq: 1,
      ts: '2026-11-01T10:00:00Z',
      agent: 'coordinator',
      kind: 'brief',
      text: `Working in WORKSPACE_PATH: ${repoDir}`,
    },
  ];
  fs.writeFileSync(path.join(sdir, 'board.jsonl'), `${lines.map((m) => JSON.stringify(m)).join('\n')}\n`);
  return sdir;
}

function listRuntimeNames(repoDir) {
  const rt = path.join(repoDir, '.agents', 'coordinator', 'runtime');
  return fs.existsSync(rt) ? fs.readdirSync(rt).sort() : [];
}

const cleanProcesses = () => ({ ok: true, processes: [] });

test('AC1/AC3/AC4: reportFingerprint changes across projects, findings, kept-by-hand, and target bytes', () => {
  const billing = makeProject('billing-fp', 'acme-org/billing-web');
  const orders = makeProject('orders-fp', 'acme-org/orders-api');
  const brt = path.join(billing, '.agents', 'coordinator', 'runtime');
  const ort = path.join(orders, '.agents', 'coordinator', 'runtime');

  fs.writeFileSync(
    path.join(brt, 'transitions.jsonl'),
    `${JSON.stringify({ seq: 1, ts: '2026-11-01T10:00:00Z', issue: 11, event: 'PLAN_APPROVED' })}\n`
  );
  fs.writeFileSync(
    path.join(ort, 'transitions.jsonl'),
    `${JSON.stringify({ seq: 1, ts: '2026-11-01T10:00:00Z', issue: 11, event: 'PLAN_APPROVED' })}\n`
  );

  const ledgerText = [
    JSON.stringify({ ledgerFormat: 2, rows: 3, legacyImportedSlugs: [] }),
    JSON.stringify({ key: 'acme-org/billing-web#11', repoSlug: 'acme-org/billing-web', issue: 11, title: 'Evidenced' }),
    JSON.stringify({ key: 'acme-org/orders-api#11', repoSlug: 'acme-org/orders-api', issue: 11, title: 'Check by hand' }),
    JSON.stringify({ key: 'acme-org/orders-api#101', repoSlug: 'acme-org/orders-api', issue: 101, title: 'Foreign' }),
  ].join('\n') + '\n';
  fs.writeFileSync(path.join(brt, 'board_ledger.jsonl'), ledgerText);
  fs.writeFileSync(path.join(ort, 'board_ledger.jsonl'), ledgerText);

  const repB1 = board.auditProjectData(billing);
  const repB2 = board.auditProjectData(billing);
  const repO = board.auditProjectData(orders);

  assert.equal(typeof repB1.reportFingerprint, 'string');
  assert.match(repB1.reportFingerprint, /^[0-9a-f]{64}$/);
  assert.equal(repB1.reportFingerprint, repB2.reportFingerprint);
  assert.notEqual(repB1.reportFingerprint, repO.reportFingerprint);

  // Changing the "check by hand" row changes the fingerprint.
  const ledgerChangedHand = [
    JSON.stringify({ ledgerFormat: 2, rows: 3, legacyImportedSlugs: [] }),
    JSON.stringify({ key: 'acme-org/billing-web#11', repoSlug: 'acme-org/billing-web', issue: 11, title: 'Evidenced' }),
    JSON.stringify({ key: 'acme-org/orders-api#11', repoSlug: 'acme-org/orders-api', issue: 11, title: 'Edited hand' }),
    JSON.stringify({ key: 'acme-org/orders-api#101', repoSlug: 'acme-org/orders-api', issue: 101, title: 'Foreign' }),
  ].join('\n') + '\n';
  fs.writeFileSync(path.join(brt, 'board_ledger.jsonl'), ledgerChangedHand);
  const repB3 = board.auditProjectData(billing);
  assert.notEqual(repB3.reportFingerprint, repB1.reportFingerprint);

  // Using orders' fingerprint on billing is refused and leaves runtime untouched.
  const beforeRt = listRuntimeNames(billing);
  const res = board.removeProjectData(billing, {
    reportFingerprint: repO.reportFingerprint,
    processProbe: cleanProcesses,
  });
  assert.equal(res.ok, false);
  assert.match(res.errors[0].message, /fingerprint|changed|report/i);
  assert.deepEqual(listRuntimeNames(billing), beforeRt);
});

test('AC2/AC4/AC5/AC8/AC9/AC12: removes only removable rows & banners, keeps bytes/order/newline/unknowns/hand/marks/lanes', () => {
  const billing = makeProject('billing-exact', 'acme-org/billing-web');
  const orders = makeProject('orders-exact', 'acme-org/orders-api');
  makeSwarm(SWARM_ORDERS, orders);
  makeSwarm(SWARM_BILLING, billing);
  fs.writeFileSync(
    OLD_SHARED_FILE,
    JSON.stringify({
      pausedIssues: {},
      dismissedEscalations: {},
      promotedPitfalls: { 'latency:idle_handoff': true },
      scorecardActions: {},
    })
  );

  try {
    const rt = path.join(billing, '.agents', 'coordinator', 'runtime');
    fs.writeFileSync(
      path.join(rt, 'transitions.jsonl'),
      `${JSON.stringify({ seq: 1, ts: '2026-11-01T10:00:00Z', issue: 11, event: 'PLAN_APPROVED' })}\n`
    );

    // Deliberately non-standard key order, extra unknown fields, malformed line, and NO trailing newline.
    const headerLine = '{"ledgerFormat":2,"rows":5,"legacyImportedSlugs":[]}';
    const keepEvidenced = '{"zExtra":"keep-me","issue":11,"repoSlug":"acme-org/billing-web","key":"acme-org/billing-web#11","title":"Evidenced"}';
    const keepHand = '{"customMeta":{"b":2,"a":1},"issue":11,"repoSlug":"acme-org/orders-api","key":"acme-org/orders-api#11","title":"Check by hand"}';
    const keepLane = '{"key":"acme-org/billing-web#9111111","repoSlug":"acme-org/billing-web","issue":9111111,"title":"Workstream nit-old","workerMaxSteps":{"dev-nit-old":3}}';
    const malformedLine = '{broken json line kept verbatim';
    const dropForeign = '{"key":"acme-org/orders-api#101","repoSlug":"acme-org/orders-api","issue":101,"title":"Drop foreign"}';
    const dropNoEv = '{"key":"acme-org/billing-web#102","repoSlug":"acme-org/billing-web","issue":102,"title":"Drop unbacked"}';

    const origLedger = [
      headerLine,
      keepEvidenced,
      malformedLine,
      dropForeign,
      keepHand,
      dropNoEv,
      keepLane,
    ].join('\n'); // intentionally NO trailing newline
    const ledgerPath = path.join(rt, 'board_ledger.jsonl');
    fs.writeFileSync(ledgerPath, origLedger);

    // Deliberate custom 4-space indent, custom key order, unknown field, NO trailing newline.
    const origOpState = [
      '{',
      '    "customTopField": { "z": 1, "a": 2 },',
      '    "pausedIssues": { "11": { "reason": "hold" } },',
      '    "dismissedEscalations": {',
      `        "${SWARM_BILLING}:board:1": true,`,
      `        "${SWARM_ORDERS}:err:dev-7:1": true,`,
      `        "${SWARM_GONE}:board:9": true`,
      '    },',
      '    "promotedPitfalls": {',
      '        "latency:idle_handoff": true,',
      '        "billing-only": true',
      '    },',
      '    "scorecardActions": {}',
      '}',
    ].join('\n'); // intentionally NO trailing newline
    const opPath = path.join(rt, 'operator_state.json');
    fs.writeFileSync(opPath, origOpState);

    const ledgerHashBefore = sha256File(ledgerPath);
    const opHashBefore = sha256File(opPath);

    const report = board.auditProjectData(billing);
    assert.equal(report.ok, true);

    const res = board.removeProjectData(billing, {
      reportFingerprint: report.reportFingerprint,
      processProbe: cleanProcesses,
    });
    assert.equal(res.ok, true, JSON.stringify(res.errors));
    assert.equal(res.copies.length, 2);
    for (const c of res.copies) {
      assert.equal(path.dirname(c.copy), rt);
      assert.equal(fs.existsSync(c.copy), true);
      if (c.original === ledgerPath) assert.equal(sha256File(c.copy), ledgerHashBefore);
      if (c.original === opPath) assert.equal(sha256File(c.copy), opHashBefore);
    }

    // Ledger keeps exact raw bytes of every unremoved line, malformed line, order, and absence of trailing newline.
    const afterLedger = fs.readFileSync(ledgerPath, 'utf-8');
    assert.equal(afterLedger.endsWith('\n'), false);
    const afterLines = afterLedger.split('\n');
    assert.equal(afterLines.length, 5);
    assert.equal(JSON.parse(afterLines[0]).rows, 3);
    assert.equal(afterLines[1], keepEvidenced);
    assert.equal(afterLines[2], malformedLine);
    assert.equal(afterLines[3], keepHand);
    assert.equal(afterLines[4], keepLane);

    // Operator state keeps exact formatting, key order, unknown fields, own banners, unrequested marks, and no trailing newline.
    const afterOp = fs.readFileSync(opPath, 'utf-8');
    assert.equal(afterOp.endsWith('\n'), false);
    assert.equal(afterOp.includes('    "customTopField": { "z": 1, "a": 2 },'), true);
    assert.equal(afterOp.includes('    "pausedIssues": { "11": { "reason": "hold" } },'), true);
    assert.equal(afterOp.includes(`"${SWARM_BILLING}:board:1": true`), true);
    assert.equal(afterOp.includes(`"${SWARM_ORDERS}:err:dev-7:1"`), false);
    assert.equal(afterOp.includes(`"${SWARM_GONE}:board:9"`), false);
    assert.equal(afterOp.includes('"latency:idle_handoff": true'), true);
    assert.equal(afterOp.includes('"billing-only": true'), true);

    // Second run on fresh report removes nothing and makes NO second set of copies.
    const report2 = board.auditProjectData(billing);
    const res2 = board.removeProjectData(billing, {
      reportFingerprint: report2.reportFingerprint,
      processProbe: cleanProcesses,
    });
    assert.equal(res2.ok, true);
    assert.equal(res2.copies.length, 0);
    assert.equal(
      fs.readdirSync(rt).filter((n) => n.endsWith('.bak')).length,
      2
    );

    // Named mark + named lane remove only the named items.
    const res3 = board.removeProjectData(billing, {
      reportFingerprint: report2.reportFingerprint,
      removeMarks: ['promotedPitfalls:latency:idle_handoff'],
      removeLanes: ['nit-old'],
      processProbe: cleanProcesses,
    });
    assert.equal(res3.ok, true, JSON.stringify(res3.errors));
    assert.equal(res3.copies.length, 2);
    const afterOp3 = JSON.parse(fs.readFileSync(opPath, 'utf-8'));
    assert.equal('latency:idle_handoff' in afterOp3.promotedPitfalls, false);
    assert.equal(afterOp3.promotedPitfalls['billing-only'], true);
    assert.equal(fs.readFileSync(ledgerPath, 'utf-8').includes('nit-old'), false);
    assert.equal(fs.readFileSync(ledgerPath, 'utf-8').includes(keepEvidenced), true);
  } finally {
    fs.rmSync(OLD_SHARED_FILE, { force: true });
  }
});

test('AC5/Ruling2: unknown or check-by-hand lane or mark is refused by name and leaves runtime clean', () => {
  const billing = makeProject('billing-bad-names', 'acme-org/billing-web');
  const orders = makeProject('orders-bad-names', 'acme-org/orders-api');
  makeSwarm(SWARM_BILLING, billing, {
    members: {
      coordinator: { conversation_id: SWARM_BILLING, role: 'coordinator', killed: false },
      'dev-nit-billing': { conversation_id: '22222222-2222-4222-8222-222222222222', role: 'dev', killed: true },
    },
    msgs: [
      {
        seq: 1,
        ts: '2026-11-01T10:00:00Z',
        agent: 'coordinator',
        kind: 'brief',
        text: `@dev-nit-billing WORKSPACE_PATH: ${billing}`,
      },
    ],
  });
  const rt = path.join(billing, '.agents', 'coordinator', 'runtime');
  fs.writeFileSync(
    path.join(rt, 'board_ledger.jsonl'),
    [
      JSON.stringify({ ledgerFormat: 2, rows: 1, legacyImportedSlugs: [] }),
      JSON.stringify({
        key: 'acme-org/orders-api#9111111',
        repoSlug: 'acme-org/orders-api',
        issue: 9111111,
        title: 'Workstream nit-billing',
        workerMaxSteps: { 'dev-nit-billing': 3 },
      }),
    ].join('\n') + '\n'
  );
  const report = board.auditProjectData(billing);
  assert.equal(report.nameDiffersWithEvidence.length, 1);
  const beforeRt = listRuntimeNames(billing);

  const badLaneRes = board.removeProjectData(billing, {
    reportFingerprint: report.reportFingerprint,
    removeLanes: ['nit-billing'],
    processProbe: cleanProcesses,
  });
  assert.equal(badLaneRes.ok, false);
  assert.match(badLaneRes.errors[0].message, /nit-billing/);
  assert.deepEqual(listRuntimeNames(billing), beforeRt);

  const badMarkRes = board.removeProjectData(billing, {
    reportFingerprint: report.reportFingerprint,
    removeMarks: ['promotedPitfalls:not-listed'],
    processProbe: cleanProcesses,
  });
  assert.equal(badMarkRes.ok, false);
  assert.match(badMarkRes.errors[0].message, /not-listed/);
  assert.deepEqual(listRuntimeNames(billing), beforeRt);
  assert.ok(orders);
});

test('AC7/AC10/Condition7: board-up seam refuses same-data-dir board, unknown process list, and live swarm, but ignores self, test runner, and other data dir', () => {
  const billing = makeProject('billing-boardup', 'acme-org/billing-web');
  const rt = path.join(billing, '.agents', 'coordinator', 'runtime');
  const ledgerPath = path.join(rt, 'board_ledger.jsonl');
  fs.writeFileSync(
    ledgerPath,
    [
      JSON.stringify({ ledgerFormat: 2, rows: 1, legacyImportedSlugs: [] }),
      JSON.stringify({ key: 'acme-org/orders-api#101', repoSlug: 'acme-org/orders-api', issue: 101 }),
    ].join('\n') + '\n'
  );
  const ledgerHash = sha256File(ledgerPath);
  const report = board.auditProjectData(billing);
  const beforeRt = listRuntimeNames(billing);

  // 1. Self PID, test runner, and board of another data folder do NOT block removal.
  const ignoredProcs = () => ({
    ok: true,
    processes: [
      { pid: process.pid, cmdline: `node ${REPO_ROOT}/sidecars/board/main.mjs`, env: { HOME: TEST_HOME, ANTIGRAVITY_EXECUTABLE_DATA_DIR: TEST_DATA_DIR } },
      { pid: 999901, cmdline: 'node --test tests/node/audit_project_data_remove.test.mjs', env: { HOME: TEST_HOME, ANTIGRAVITY_EXECUTABLE_DATA_DIR: TEST_DATA_DIR } },
      { pid: 999902, cmdline: `node ${REPO_ROOT}/sidecars/board/main.mjs --audit-project-data --repo-dir ${billing}`, env: { HOME: TEST_HOME, ANTIGRAVITY_EXECUTABLE_DATA_DIR: TEST_DATA_DIR } },
      { pid: 999903, cmdline: `node ${REPO_ROOT}/sidecars/board/main.mjs`, env: { HOME: '/tmp/other-home', ANTIGRAVITY_EXECUTABLE_DATA_DIR: '/tmp/other-data-dir' } },
    ],
  });

  // 2. Same data folder board sidecar refuses and leaves runtime untouched.
  const sameDataBoard = () => ({
    ok: true,
    processes: [
      {
        pid: 999904,
        cmdline: `node ${REPO_ROOT}/sidecars/board/main.mjs`,
        cwd: REPO_ROOT,
        env: { HOME: TEST_HOME, ANTIGRAVITY_EXECUTABLE_DATA_DIR: TEST_DATA_DIR },
      },
    ],
  });
  const resBoardUp = board.removeProjectData(billing, {
    reportFingerprint: report.reportFingerprint,
    processProbe: sameDataBoard,
  });
  assert.equal(resBoardUp.ok, false);
  assert.match(resBoardUp.errors[0].message, /board.*up|running/i);
  assert.equal(sha256File(ledgerPath), ledgerHash);
  assert.deepEqual(listRuntimeNames(billing), beforeRt);

  // 3. Unreadable process list refuses and leaves runtime untouched.
  const resProcErr = board.removeProjectData(billing, {
    reportFingerprint: report.reportFingerprint,
    processProbe: () => ({ ok: false, error: 'Cannot read /proc' }),
  });
  assert.equal(resProcErr.ok, false);
  assert.match(resProcErr.errors[0].message, /process|\/proc/i);
  assert.equal(sha256File(ledgerPath), ledgerHash);
  assert.deepEqual(listRuntimeNames(billing), beforeRt);

  // 4. Live native swarm on this project refuses the whole run, names the swarm, and says to run again when ended.
  makeSwarm(SWARM_BILLING, billing, {
    members: {
      coordinator: { conversation_id: SWARM_BILLING, role: 'coordinator', killed: false },
      'dev-42': { conversation_id: '33333333-3333-4333-8333-333333333333', role: 'dev', killed: false, wake_mode: 'working' },
    },
    msgs: [
      { seq: 1, ts: '2026-11-01T10:00:00Z', agent: 'coordinator', kind: 'brief', text: `[#42] @dev-42 WORKSPACE_PATH: ${billing}` },
    ],
  });
  const repWithSwarm = board.auditProjectData(billing);
  const resSwarmUp = board.removeProjectData(billing, {
    reportFingerprint: repWithSwarm.reportFingerprint,
    processProbe: ignoredProcs,
  });
  assert.equal(resSwarmUp.ok, false);
  assert.match(resSwarmUp.errors[0].message, new RegExp(SWARM_BILLING));
  assert.match(resSwarmUp.errors[0].message, /ended|finish|after/i);
  assert.equal(sha256File(ledgerPath), ledgerHash);
  assert.deepEqual(listRuntimeNames(billing), beforeRt);

  // Retire the swarm, then ignoredProcs allows removal to succeed.
  makeSwarm(SWARM_BILLING, billing, {
    members: {
      coordinator: { conversation_id: SWARM_BILLING, role: 'coordinator', killed: false },
      'dev-42': { conversation_id: '33333333-3333-4333-8333-333333333333', role: 'dev', killed: true },
    },
  });
  const repAfterRetire = board.auditProjectData(billing);
  const resOk = board.removeProjectData(billing, {
    reportFingerprint: repAfterRetire.reportFingerprint,
    processProbe: ignoredProcs,
  });
  assert.equal(resOk.ok, true, JSON.stringify(resOk.errors));
});

test('AC13/Condition6: copy check failure, first write failure, and second write failure after first rename', () => {
  // (a) Copy hash check fails: copy stays on disk and is reported, both originals byte-identical, fresh re-run finishes cleanly.
  {
    const proj = makeProject('fail-copy', 'acme-org/billing-web');
    const rt = path.join(proj, '.agents', 'coordinator', 'runtime');
    const ledgerPath = path.join(rt, 'board_ledger.jsonl');
    const opPath = path.join(rt, 'operator_state.json');
    fs.writeFileSync(
      ledgerPath,
      [
        JSON.stringify({ ledgerFormat: 2, rows: 2, legacyImportedSlugs: [] }),
        JSON.stringify({ key: 'acme-org/billing-web#11', repoSlug: 'acme-org/billing-web', issue: 11 }),
        JSON.stringify({ key: 'acme-org/orders-api#101', repoSlug: 'acme-org/orders-api', issue: 101 }),
      ].join('\n') + '\n'
    );
    fs.writeFileSync(
      path.join(rt, 'transitions.jsonl'),
      `${JSON.stringify({ seq: 1, ts: '2026-11-01T10:00:00Z', issue: 11, event: 'PLAN_APPROVED' })}\n`
    );
    fs.writeFileSync(
      opPath,
      JSON.stringify({ dismissedEscalations: { [`${SWARM_GONE}:board:9`]: true } }, null, 2) + '\n'
    );
    const ledgerHash = sha256File(ledgerPath);
    const opHash = sha256File(opPath);
    const rep = board.auditProjectData(proj);

    const failRes = board.removeProjectData(proj, {
      reportFingerprint: rep.reportFingerprint,
      processProbe: cleanProcesses,
      ioHooks: {
        afterCopy(copyRec) {
          fs.appendFileSync(copyRec.copy, 'corrupt');
        },
      },
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.copies.length >= 1, true);
    for (const c of failRes.copies) assert.equal(fs.existsSync(c.copy), true);
    assert.equal(sha256File(ledgerPath), ledgerHash);
    assert.equal(sha256File(opPath), opHash);
    assert.equal(fs.readdirSync(rt).some((n) => n.includes('.tmp.')), false);

    const repRetry = board.auditProjectData(proj);
    const retryRes = board.removeProjectData(proj, {
      reportFingerprint: repRetry.reportFingerprint,
      processProbe: cleanProcesses,
    });
    assert.equal(retryRes.ok, true, JSON.stringify(retryRes.errors));
    assert.equal(fs.readFileSync(ledgerPath, 'utf-8').includes('billing-web#11'), true);
    assert.equal(fs.readFileSync(ledgerPath, 'utf-8').includes('orders-api#101'), false);
  }

  // (b) Write of first file fails: copies stay on disk, both originals byte-identical, no temp files, fresh re-run finishes cleanly.
  {
    const proj = makeProject('fail-write1', 'acme-org/billing-web');
    const rt = path.join(proj, '.agents', 'coordinator', 'runtime');
    const ledgerPath = path.join(rt, 'board_ledger.jsonl');
    const opPath = path.join(rt, 'operator_state.json');
    fs.writeFileSync(
      ledgerPath,
      [
        JSON.stringify({ ledgerFormat: 2, rows: 2, legacyImportedSlugs: [] }),
        JSON.stringify({ key: 'acme-org/billing-web#11', repoSlug: 'acme-org/billing-web', issue: 11 }),
        JSON.stringify({ key: 'acme-org/orders-api#101', repoSlug: 'acme-org/orders-api', issue: 101 }),
      ].join('\n') + '\n'
    );
    fs.writeFileSync(
      path.join(rt, 'transitions.jsonl'),
      `${JSON.stringify({ seq: 1, ts: '2026-11-01T10:00:00Z', issue: 11, event: 'PLAN_APPROVED' })}\n`
    );
    fs.writeFileSync(
      opPath,
      JSON.stringify({ dismissedEscalations: { [`${SWARM_GONE}:board:9`]: true } }, null, 2) + '\n'
    );
    const ledgerHash = sha256File(ledgerPath);
    const opHash = sha256File(opPath);
    const rep = board.auditProjectData(proj);

    const fail1 = board.removeProjectData(proj, {
      reportFingerprint: rep.reportFingerprint,
      processProbe: cleanProcesses,
      ioHooks: {
        beforeRename(targetPath) {
          if (targetPath === ledgerPath) throw new Error('simulated disk full on first write');
        },
      },
    });
    assert.equal(fail1.ok, false);
    assert.equal(fail1.copies.length, 2);
    for (const c of fail1.copies) assert.equal(fs.existsSync(c.copy), true);
    assert.equal(sha256File(ledgerPath), ledgerHash);
    assert.equal(sha256File(opPath), opHash);
    assert.equal(fs.readdirSync(rt).some((n) => n.includes('.tmp.')), false);

    const repRetry = board.auditProjectData(proj);
    const ok1 = board.removeProjectData(proj, {
      reportFingerprint: repRetry.reportFingerprint,
      processProbe: cleanProcesses,
    });
    assert.equal(ok1.ok, true, JSON.stringify(ok1.errors));
    assert.equal(fs.readFileSync(ledgerPath, 'utf-8').includes('billing-web#11'), true);
    assert.equal(fs.readFileSync(ledgerPath, 'utf-8').includes('orders-api#101'), false);
    assert.equal(fs.readFileSync(opPath, 'utf-8').includes(SWARM_GONE), false);
  }

  // (c) Write of second file fails AFTER first file has been renamed:
  // first file is updated, second file is untouched, both copies stay and are reported,
  // fresh re-run finishes second file without touching kept row or re-copying first file.
  {
    const proj = makeProject('fail-write2', 'acme-org/billing-web');
    const rt = path.join(proj, '.agents', 'coordinator', 'runtime');
    const ledgerPath = path.join(rt, 'board_ledger.jsonl');
    const opPath = path.join(rt, 'operator_state.json');
    fs.writeFileSync(
      ledgerPath,
      [
        JSON.stringify({ ledgerFormat: 2, rows: 2, legacyImportedSlugs: [] }),
        JSON.stringify({ key: 'acme-org/billing-web#11', repoSlug: 'acme-org/billing-web', issue: 11 }),
        JSON.stringify({ key: 'acme-org/orders-api#101', repoSlug: 'acme-org/orders-api', issue: 101 }),
      ].join('\n') + '\n'
    );
    fs.writeFileSync(
      path.join(rt, 'transitions.jsonl'),
      `${JSON.stringify({ seq: 1, ts: '2026-11-01T10:00:00Z', issue: 11, event: 'PLAN_APPROVED' })}\n`
    );
    fs.writeFileSync(
      opPath,
      JSON.stringify({ dismissedEscalations: { [`${SWARM_GONE}:board:9`]: true } }, null, 2) + '\n'
    );
    const opHash = sha256File(opPath);
    const rep = board.auditProjectData(proj);

    const fail2 = board.removeProjectData(proj, {
      reportFingerprint: rep.reportFingerprint,
      processProbe: cleanProcesses,
      ioHooks: {
        beforeRename(targetPath) {
          if (targetPath === opPath) throw new Error('simulated failure on second rename');
        },
      },
    });
    assert.equal(fail2.ok, false);
    assert.equal(fail2.copies.length, 2);
    for (const c of fail2.copies) assert.equal(fs.existsSync(c.copy), true);
    assert.equal(fs.readFileSync(ledgerPath, 'utf-8').includes('billing-web#11'), true);
    assert.equal(fs.readFileSync(ledgerPath, 'utf-8').includes('orders-api#101'), false);
    assert.equal(sha256File(opPath), opHash);
    assert.equal(fs.readdirSync(rt).some((n) => n.includes('.tmp.')), false);

    const repRetry = board.auditProjectData(proj);
    const ok2 = board.removeProjectData(proj, {
      reportFingerprint: repRetry.reportFingerprint,
      processProbe: cleanProcesses,
    });
    assert.equal(ok2.ok, true, JSON.stringify(ok2.errors));
    assert.equal(ok2.copies.length, 1);
    assert.equal(ok2.copies[0].original, opPath);
    assert.equal(fs.readFileSync(ledgerPath, 'utf-8').includes('billing-web#11'), true);
    assert.equal(fs.readFileSync(opPath, 'utf-8').includes(SWARM_GONE), false);
  }
});
