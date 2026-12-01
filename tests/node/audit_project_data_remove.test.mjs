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
// reportFingerprint, removeProjectData, runAuditCli, default process probe,
// exact byte-for-byte preservation, mid-window mutation seams, and failure recovery.

import { TEST_DATA_DIR, TEST_HOME } from './_isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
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
const SWARM_UNKNOWN = 'cccccccc-3333-4333-8333-333333333333';
const SWARM_GONE = 'dddddddd-4444-4444-8444-444444444444';
const OLD_SHARED_FILE = path.join(TEST_DATA_DIR, 'operator_state.json');

const sha256Buf = (buf) => createHash('sha256').update(buf).digest('hex');
const sha256File = (p) => sha256Buf(fs.readFileSync(p));

function snapshotTree(...dirs) {
  const out = {};
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    const stDir = fs.lstatSync(dir);
    out[dir] = ['dir', ''];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, ent.name);
      if (ent.isSymbolicLink()) {
        out[full] = ['symlink', fs.readlinkSync(full)];
      } else if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile()) {
        out[full] = ['file', `${sha256File(full)}:${fs.lstatSync(full).mode}`];
      }
    }
    void stDir;
  };
  dirs.forEach(walk);
  return out;
}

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
  const lines =
    msgs !== null
      ? msgs
      : repoDir
      ? [
          {
            seq: 1,
            ts: '2026-11-01T10:00:00Z',
            agent: 'coordinator',
            kind: 'brief',
            text: `Working in WORKSPACE_PATH: ${repoDir}`,
          },
        ]
      : [];
  fs.writeFileSync(path.join(sdir, 'board.jsonl'), lines.length ? `${lines.map((m) => JSON.stringify(m)).join('\n')}\n` : '');
  return path.join(TEST_HOME, '.gemini', 'host-app', 'brain', id);
}

const cleanProcesses = () => ({
  ok: true,
  processes: [
    {
      pid: process.pid,
      uid: typeof process.getuid === 'function' ? process.getuid() : 0,
      args: ['node', '--test'],
      cmdline: 'node --test',
      cwd: process.cwd(),
      env: { HOME: TEST_HOME, ANTIGRAVITY_EXECUTABLE_DATA_DIR: TEST_DATA_DIR },
    },
  ],
});
const fixedClock = (iso = '2026-11-28T01:00:00.000Z') => () => new Date(iso);

test('AC1/AC3/Condition4/Item10: default probe shape, clean fingerprint, cross-project/evidence/banner/mark fingerprint invalidation', () => {
  // Item 10: default process probe returns own process in exact expected shape without starting anything.
  const probe = board.detectRunningBoardProcesses();
  assert.equal(probe.ok, true);
  assert.equal(Array.isArray(probe.processes), true);
  const selfProc = probe.processes.find((p) => p.pid === process.pid);
  assert.ok(selfProc, 'default process probe must include current process.pid');
  assert.match(selfProc.cmdline, /audit_project_data_remove\.test\.mjs/);
  assert.equal(typeof selfProc.cwd, 'string');
  assert.equal(typeof selfProc.env, 'object');
  assert.notEqual(selfProc.env, null);
  assert.equal(typeof selfProc.env.HOME, 'string');
  assert.equal(selfProc.env.HOME.length > 0, true);

  const billing = makeProject('billing-fp', 'acme-org/billing-web');
  const orders = makeProject('orders-fp', 'acme-org/orders-api');
  const brt = path.join(billing, '.agents', 'coordinator', 'runtime');
  const ort = path.join(orders, '.agents', 'coordinator', 'runtime');

  // Item 8: clean project still produces a valid reportFingerprint.
  const cleanRep = board.auditProjectData(billing);
  assert.equal(cleanRep.ok, true);
  assert.equal(cleanRep.hasFindings, false);
  assert.match(cleanRep.reportFingerprint, /^[0-9a-f]{64}$/);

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
    JSON.stringify({ key: 'acme-org/billing-web#102', repoSlug: 'acme-org/billing-web', issue: 102, title: 'Unbacked' }),
  ].join('\n') + '\n';
  fs.writeFileSync(path.join(brt, 'board_ledger.jsonl'), ledgerText);
  fs.writeFileSync(path.join(ort, 'board_ledger.jsonl'), ledgerText);
  fs.writeFileSync(
    path.join(brt, 'operator_state.json'),
    JSON.stringify({
      pausedIssues: {},
      dismissedEscalations: {},
      promotedPitfalls: { 'latency:idle_handoff': true },
      scorecardActions: {},
    })
  );

  const repB1 = board.auditProjectData(billing);
  const repB2 = board.auditProjectData(billing);
  const repO = board.auditProjectData(orders);
  assert.equal(repB1.reportFingerprint, repB2.reportFingerprint);
  assert.notEqual(repB1.reportFingerprint, repO.reportFingerprint);

  // Condition 4: adding evidence for #102 changes fingerprint and invalidates repB1.
  fs.appendFileSync(
    path.join(brt, 'transitions.jsonl'),
    `${JSON.stringify({ seq: 2, ts: '2026-11-01T10:01:00Z', issue: 102, event: 'PLAN_APPROVED' })}\n`
  );
  const repAfterEv = board.auditProjectData(billing);
  assert.notEqual(repAfterEv.reportFingerprint, repB1.reportFingerprint);

  // Adding a banner changes fingerprint.
  fs.writeFileSync(
    path.join(brt, 'operator_state.json'),
    JSON.stringify({
      pausedIssues: {},
      dismissedEscalations: { [`${SWARM_GONE}:board:9`]: true },
      promotedPitfalls: { 'latency:idle_handoff': true },
      scorecardActions: {},
    })
  );
  const repAfterBanner = board.auditProjectData(billing);
  assert.notEqual(repAfterBanner.reportFingerprint, repAfterEv.reportFingerprint);

  // Changing old shared file (scorecardMarks) changes fingerprint.
  fs.writeFileSync(OLD_SHARED_FILE, JSON.stringify({ promotedPitfalls: { 'latency:idle_handoff': true } }));
  try {
    const repAfterOld = board.auditProjectData(billing);
    assert.notEqual(repAfterOld.reportFingerprint, repAfterBanner.reportFingerprint);

    const snapBefore = snapshotTree(work, path.dirname(TEST_HOME));
    // Missing / empty / whitespace / cross-project / stale fingerprints all refuse and touch nothing.
    for (const badFp of [undefined, '', '   ', 'not-hex', repO.reportFingerprint, repB1.reportFingerprint]) {
      const res = board.removeProjectData(billing, {
        reportFingerprint: badFp,
        processProbe: cleanProcesses,
      });
      assert.equal(res.ok, false);
      assert.equal(res.copies.length, 0);
      assert.deepEqual(snapshotTree(work, path.dirname(TEST_HOME)), snapBefore);
    }
  } finally {
    fs.rmSync(OLD_SHARED_FILE, { force: true });
  }
});

test('AC2/AC4/AC5/AC6/AC8/AC9/AC12/Item2/Item11/Item12/Item13: byte-for-byte keeping (invalid UTF-8, blank line, trailing newline present/absent, last line removed, exact removed list, same-second copies)', () => {
  const billing = makeProject('billing-exact', 'acme-org/billing-web');
  const orders = makeProject('orders-exact', 'acme-org/orders-api');
  const sOrders = makeSwarm(SWARM_ORDERS, orders);
  const sBilling = makeSwarm(SWARM_BILLING, billing);
  fs.writeFileSync(
    OLD_SHARED_FILE,
    JSON.stringify({
      pausedIssues: {},
      dismissedEscalations: {},
      promotedPitfalls: { 'latency:idle_handoff': true, 'shared-key': true },
      scorecardActions: { 'distill_ci_failure::73': { state: 'done' }, 'shared-key': { state: 'done' } },
    })
  );

  try {
    const rt = path.join(billing, '.agents', 'coordinator', 'runtime');
    fs.writeFileSync(
      path.join(rt, 'transitions.jsonl'),
      `${JSON.stringify({ seq: 1, ts: '2026-11-01T10:00:00Z', issue: 11, event: 'PLAN_APPROVED' })}\n`
    );

    // Ledger with non-empty legacyImportedSlugs, blank line, invalid UTF-8 byte in malformed line,
    // unknown fields, check-by-hand row, unnamed work lane, and last line removed (NO trailing newline).
    const headerBuf = Buffer.from('{"ledgerFormat":2,"rows":5,"legacyImportedSlugs":["acme-org/billing-web"]}\n');
    const keepEvBuf = Buffer.from('{"zExtra":"keep-me","issue":11,"repoSlug":"acme-org/billing-web","key":"acme-org/billing-web#11","title":"Evidenced"}\n');
    const blankBuf = Buffer.from('\n');
    const badUtf8Buf = Buffer.concat([Buffer.from('{bad-bytes-'), Buffer.from([0xff, 0xfe]), Buffer.from('\n')]);
    const dropForeignBuf = Buffer.from('{"key":"acme-org/orders-api#101","repoSlug":"acme-org/orders-api","issue":101,"title":"Foreign"}\n');
    const keepHandBuf = Buffer.from('{"customMeta":{"b":2,"a":1},"issue":11,"repoSlug":"acme-org/orders-api","key":"acme-org/orders-api#11","title":"Check by hand"}\n');
    const keepLaneBuf = Buffer.from('{"key":"acme-org/billing-web#9111111","repoSlug":"acme-org/billing-web","issue":9111111,"title":"Workstream nit-old","workerMaxSteps":{"dev-nit-old":3}}\n');
    const dropLastNoEvBuf = Buffer.from('{"key":"acme-org/billing-web#102","repoSlug":"acme-org/billing-web","issue":102,"title":"Drop last"}'); // NO trailing newline

    const origLedgerBuf = Buffer.concat([
      headerBuf,
      keepEvBuf,
      blankBuf,
      badUtf8Buf,
      dropForeignBuf,
      keepHandBuf,
      keepLaneBuf,
      dropLastNoEvBuf,
    ]);
    const ledgerPath = path.join(rt, 'board_ledger.jsonl');
    fs.writeFileSync(ledgerPath, origLedgerBuf);

    // State file with 4-space indent, custom top-level key order, unknown field, all 5 banner kinds,
    // and last banner in dismissedEscalations removed, NO trailing newline.
    const ownLocalBanner = `local-${path.basename(billing)}:board:2`;
    const origOpStr = [
      '{',
      '    "customTopField": { "z": 1, "a": 2 },',
      '    "pausedIssues": { "11": { "reason": "hold" } },',
      '    "dismissedEscalations": {',
      `        "${SWARM_BILLING}:board:1": true,`,
      `        "${ownLocalBanner}": true,`,
      `        "${SWARM_ORDERS}:err:dev-7:1": true,`,
      '        "local-orders-api:board:4": true,',
      '        "no-colon-banner": true,',
      `        "${SWARM_GONE}:board:9": true`,
      '    },',
      '    "promotedPitfalls": {',
      '        "latency:idle_handoff": true,',
      '        "shared-key": true,',
      '        "billing-only": true',
      '    },',
      '    "scorecardActions": {',
      '        "distill_ci_failure::73": { "state": "done" },',
      '        "shared-key": { "state": "done" }',
      '    }',
      '}',
    ].join('\n');
    const opPath = path.join(rt, 'operator_state.json');
    fs.writeFileSync(opPath, origOpStr);

    // Pre-create a sentinel file at the exact timestamped name to prove existing .bak files are NEVER overwritten!
    const sentinelBak = path.join(rt, 'board_ledger.jsonl.2026-11-28T01-00-00Z.bak');
    const sentinelBytes = Buffer.from('preexisting-backup-do-not-overwrite\n');
    fs.writeFileSync(sentinelBak, sentinelBytes);

    const ledgerHashBefore = sha256Buf(origLedgerBuf);
    const opHashBefore = sha256File(opPath);
    const rep1 = board.auditProjectData(billing);

    const res1 = board.removeProjectData(billing, {
      reportFingerprint: rep1.reportFingerprint,
      processProbe: cleanProcesses,
      now: fixedClock('2026-11-28T01:00:00.000Z'),
    });
    assert.equal(res1.ok, true, JSON.stringify(res1.errors));
    assert.equal(sha256File(sentinelBak), sha256Buf(sentinelBytes));
    assert.deepEqual(
      new Set(res1.copies.map((c) => c.original)),
      new Set([ledgerPath, opPath])
    );
    for (const c of res1.copies) {
      assert.equal(path.dirname(c.copy), rt);
      assert.match(path.basename(c.copy), /2026-11-28T01-00-00Z/);
      assert.equal(fs.existsSync(c.copy), true);
    }
    const ledgerCopy1 = res1.copies.find((c) => c.original === ledgerPath).copy;
    const opCopy1 = res1.copies.find((c) => c.original === opPath).copy;
    assert.notEqual(ledgerCopy1, sentinelBak);
    assert.equal(sha256File(ledgerCopy1), ledgerHashBefore);
    assert.equal(sha256File(opCopy1), opHashBefore);

    // Exact removed items & reasons check.
    assert.deepEqual(
      res1.removedItems.historyRows.map((r) => [r.key, r.reasonCode]),
      [
        ['acme-org/orders-api#101', 'another_project'],
        ['acme-org/billing-web#102', 'no_evidence'],
      ]
    );
    assert.deepEqual(
      res1.removedItems.dismissedBanners.map((b) => [b.key, b.reasonCode]),
      [
        [`${SWARM_ORDERS}:err:dev-7:1`, 'other_project_swarm'],
        [`${SWARM_GONE}:board:9`, 'unknown_swarm'],
        ['local-orders-api:board:4', 'other_project_swarm'],
        ['no-colon-banner', 'missing_owner'],
      ]
    );
    assert.deepEqual(res1.removedItems.scorecardMarks, []);
    assert.deepEqual(res1.removedItems.workLanes, []);

    // Exact byte-for-byte ledger result (notice trailing newline absent as in original when last line dropped!).
    const expectedHeader1 = Buffer.from('{"ledgerFormat":2,"rows":3,"legacyImportedSlugs":["acme-org/billing-web"]}\n');
    const expectedLedger1 = Buffer.concat([
      expectedHeader1,
      keepEvBuf,
      blankBuf,
      badUtf8Buf,
      keepHandBuf,
      Buffer.from('{"key":"acme-org/billing-web#9111111","repoSlug":"acme-org/billing-web","issue":9111111,"title":"Workstream nit-old","workerMaxSteps":{"dev-nit-old":3}}'),
    ]);
    assert.equal(Buffer.compare(fs.readFileSync(ledgerPath), expectedLedger1), 0);

    // Exact byte-for-byte state result.
    const expectedOp1 = [
      '{',
      '    "customTopField": { "z": 1, "a": 2 },',
      '    "pausedIssues": { "11": { "reason": "hold" } },',
      '    "dismissedEscalations": {',
      `        "${SWARM_BILLING}:board:1": true,`,
      `        "${ownLocalBanner}": true`,
      '    },',
      '    "promotedPitfalls": {',
      '        "latency:idle_handoff": true,',
      '        "shared-key": true,',
      '        "billing-only": true',
      '    },',
      '    "scorecardActions": {',
      '        "distill_ci_failure::73": { "state": "done" },',
      '        "shared-key": { "state": "done" }',
      '    }',
      '}',
    ].join('\n');
    assert.equal(fs.readFileSync(opPath, 'utf-8'), expectedOp1);

    // Item 16: Second run on fresh report changes nothing and makes NO copies; first fingerprint refused.
    const snapBefore2 = snapshotTree(work, path.dirname(TEST_HOME));
    const rep2 = board.auditProjectData(billing);
    const res2 = board.removeProjectData(billing, {
      reportFingerprint: rep2.reportFingerprint,
      processProbe: cleanProcesses,
      now: fixedClock('2026-11-28T01:00:00.000Z'),
    });
    assert.equal(res2.ok, true);
    assert.equal(res2.removed, false);
    assert.equal(res2.copies.length, 0);
    assert.deepEqual(snapshotTree(work, path.dirname(TEST_HOME)), snapBefore2);

    const resStale = board.removeProjectData(billing, {
      reportFingerprint: rep1.reportFingerprint,
      processProbe: cleanProcesses,
    });
    assert.equal(resStale.ok, false);
    assert.deepEqual(snapshotTree(work, path.dirname(TEST_HOME)), snapBefore2);

    // Same-second run with named marks + lane + also removing all remaining banners via fresh edit:
    // creates distinct .bak files and never overwrites ledgerCopy1 / opCopy1 / sentinelBak!
    const res3 = board.removeProjectData(billing, {
      reportFingerprint: rep2.reportFingerprint,
      removeMarks: [
        'promotedPitfalls:latency:idle_handoff',
        'scorecardActions:distill_ci_failure::73',
        'promotedPitfalls:shared-key',
      ],
      removeLanes: ['nit-old'],
      processProbe: cleanProcesses,
      now: fixedClock('2026-11-28T01:00:00.000Z'),
    });
    assert.equal(res3.ok, true, JSON.stringify(res3.errors));
    assert.equal(res3.copies.length, 2);
    assert.equal(sha256File(sentinelBak), sha256Buf(sentinelBytes));
    assert.equal(sha256File(ledgerCopy1), ledgerHashBefore);
    assert.equal(sha256File(opCopy1), opHashBefore);

    const expectedOp3 = [
      '{',
      '    "customTopField": { "z": 1, "a": 2 },',
      '    "pausedIssues": { "11": { "reason": "hold" } },',
      '    "dismissedEscalations": {',
      `        "${SWARM_BILLING}:board:1": true,`,
      `        "${ownLocalBanner}": true`,
      '    },',
      '    "promotedPitfalls": {',
      '        "billing-only": true',
      '    },',
      '    "scorecardActions": {',
      '        "shared-key": { "state": "done" }',
      '    }',
      '}',
    ].join('\n');
    assert.equal(fs.readFileSync(opPath, 'utf-8'), expectedOp3);

    // Exact final ledger with trailing newline preserved from keepHandBuf.
    const expectedLedger3 = Buffer.concat([
      Buffer.from('{"ledgerFormat":2,"rows":2,"legacyImportedSlugs":["acme-org/billing-web"]}\n'),
      keepEvBuf,
      blankBuf,
      badUtf8Buf,
      Buffer.from('{"customMeta":{"b":2,"a":1},"issue":11,"repoSlug":"acme-org/orders-api","key":"acme-org/orders-api#11","title":"Check by hand"}'),
    ]);
    assert.equal(Buffer.compare(fs.readFileSync(ledgerPath), expectedLedger3), 0);
  } finally {
    fs.rmSync(OLD_SHARED_FILE, { force: true });
    fs.rmSync(sOrders, { recursive: true, force: true });
    fs.rmSync(sBilling, { recursive: true, force: true });
  }
});

test('AC5/Item6/Item11: removing ALL banners leaves valid empty object and refuses ambiguous/invalid/unlisted mark or lane names', () => {
  const billing = makeProject('billing-names', 'acme-org/billing-web');
  const sBilling = makeSwarm(SWARM_BILLING, billing, {
    members: {
      coordinator: { conversation_id: SWARM_BILLING, role: 'coordinator', killed: false },
      'dev-nit-billing': { conversation_id: '22222222-2222-4222-8222-222222222222', role: 'dev', killed: true },
    },
    msgs: [
      { seq: 1, ts: '2026-11-01T10:00:00Z', agent: 'coordinator', kind: 'brief', text: `@dev-nit-billing WORKSPACE_PATH: ${billing}` },
    ],
  });
  fs.writeFileSync(
    OLD_SHARED_FILE,
    JSON.stringify({
      promotedPitfalls: { 'shared-key': true, 'unique-mark': true },
      scorecardActions: { 'shared-key': { state: 'done' } },
    })
  );

  try {
    const rt = path.join(billing, '.agents', 'coordinator', 'runtime');
    const ledgerPath = path.join(rt, 'board_ledger.jsonl');
    const opPath = path.join(rt, 'operator_state.json');
    fs.writeFileSync(
      ledgerPath,
      [
        JSON.stringify({ ledgerFormat: 2, rows: 3, legacyImportedSlugs: [] }),
        JSON.stringify({ key: 'acme-org/orders-api#9111111', repoSlug: 'acme-org/orders-api', issue: 9111111, title: 'Workstream nit-billing', workerMaxSteps: { 'dev-nit-billing': 3 } }),
        JSON.stringify({ key: 'acme-org/billing-web#9222222', repoSlug: 'acme-org/billing-web', issue: 9222222, title: 'Workstream nit-valid', workerMaxSteps: { 'dev-nit-valid': 2 } }),
        JSON.stringify({ key: 'acme-org/billing-web#9333333', repoSlug: 'acme-org/billing-web', issue: 9333333, title: 'Workstream nit-two', workerMaxSteps: { 'dev-nit-two': 4 } }),
      ].join('\n') + '\n'
    );
    fs.writeFileSync(
      opPath,
      [
        '{',
        '  "dismissedEscalations": {',
        `    "${SWARM_GONE}:board:1": true,`,
        `    "${SWARM_GONE}:board:2": true`,
        '  },',
        '  "promotedPitfalls": {',
        '    "shared-key": true,',
        '    "unique-mark": true,',
        '    "billing-only": true',
        '  },',
        '  "scorecardActions": {',
        '    "shared-key": { "state": "done" }',
        '  }',
        '}',
        '',
      ].join('\n')
    );

    const rep = board.auditProjectData(billing);
    const snapBefore = snapshotTree(work, path.dirname(TEST_HOME));

    const badRequests = [
      [{ removeLanes: ['nit-billing'] }, 'nit-billing'], // in check-by-hand group
      [{ removeLanes: ['nit-nowhere'] }, 'nit-nowhere'], // named nowhere
      [{ removeLanes: ['nit-valid', 'nit-nowhere'] }, 'nit-nowhere'], // one valid + one invalid
      [{ removeMarks: ['promotedPitfalls:billing-only'] }, 'billing-only'], // exists in file, not listed
      [{ removeMarks: ['shared-key'] }, 'shared-key'], // ambiguous bare key
      [{ removeMarks: ['unique-mark', 'billing-only'] }, 'billing-only'], // one valid + one invalid
    ];
    for (const [req, badName] of badRequests) {
      const r = board.removeProjectData(billing, {
        reportFingerprint: rep.reportFingerprint,
        processProbe: cleanProcesses,
        ...req,
      });
      assert.equal(r.ok, false);
      assert.equal(r.errors.length >= 1, true);
      assert.equal(r.errors[0].message.includes(badName), true, r.errors[0].message);
      assert.deepEqual(snapshotTree(work, path.dirname(TEST_HOME)), snapBefore);
    }

    // Remove all banners + two lanes + unique bare mark -> exact state text with empty dismissedEscalations {}.
    const ok = board.removeProjectData(billing, {
      reportFingerprint: rep.reportFingerprint,
      removeLanes: ['nit-valid', 'nit-two'],
      removeMarks: ['unique-mark'],
      processProbe: cleanProcesses,
      now: fixedClock(),
    });
    assert.equal(ok.ok, true, JSON.stringify(ok.errors));
    const expectedOp = [
      '{',
      '  "dismissedEscalations": {},',
      '  "promotedPitfalls": {',
      '    "shared-key": true,',
      '    "billing-only": true',
      '  },',
      '  "scorecardActions": {',
      '    "shared-key": { "state": "done" }',
      '  }',
      '}',
      '',
    ].join('\n');
    assert.equal(fs.readFileSync(opPath, 'utf-8'), expectedOp);
  } finally {
    fs.rmSync(OLD_SHARED_FILE, { force: true });
    fs.rmSync(sBilling, { recursive: true, force: true });
  }
});

test('AC7/AC10/AC11/Item3/Item9/Item18: board-up seam, cannot-tell refusals, live swarm protection of #42, other-project live swarm allowed, unreadable target files', () => {
  const billing = makeProject('billing-boardup', 'acme-org/billing-web');
  const orders = makeProject('orders-boardup', 'acme-org/orders-api');
  const rt = path.join(billing, '.agents', 'coordinator', 'runtime');
  const ledgerPath = path.join(rt, 'board_ledger.jsonl');
  const opPath = path.join(rt, 'operator_state.json');
  fs.writeFileSync(
    ledgerPath,
    [
      JSON.stringify({ ledgerFormat: 2, rows: 2, legacyImportedSlugs: [] }),
      JSON.stringify({ key: 'acme-org/orders-api#101', repoSlug: 'acme-org/orders-api', issue: 101 }),
      JSON.stringify({ key: 'acme-org/billing-web#42', repoSlug: 'acme-org/billing-web', issue: 42 }),
    ].join('\n') + '\n'
  );
  fs.writeFileSync(opPath, '{"dismissedEscalations":{}}\n');

  const sOrdersLive = makeSwarm(SWARM_ORDERS, orders, {
    members: {
      coordinator: { conversation_id: SWARM_ORDERS, role: 'coordinator', killed: false },
      'dev-99': { conversation_id: '55555555-5555-4555-8555-555555555555', role: 'dev', killed: false },
    },
  });
  let sUnknown = '';
  let sBillingLive = '';

  try {
    const rep = board.auditProjectData(billing);
    const snapBefore = snapshotTree(work, path.dirname(TEST_HOME));

    // Serving board from another install path with SAME data folder -> refuses.
    const sameDataOtherInstall = () => ({
      ok: true,
      processes: [
        {
          pid: 999904,
          uid: process.getuid(),
          cmdline: 'node /opt/other-install/sidecars/board/main.mjs',
          cwd: '/opt/other-install/sidecars/board',
          env: { HOME: TEST_HOME, ANTIGRAVITY_EXECUTABLE_DATA_DIR: TEST_DATA_DIR },
        },
      ],
    });
    const rSameData = board.removeProjectData(billing, {
      reportFingerprint: rep.reportFingerprint,
      processProbe: sameDataOtherInstall,
    });
    assert.equal(rSameData.ok, false);
    assert.match(rSameData.errors[0].message, /board sidecar.*running/i);
    assert.deepEqual(snapshotTree(work, path.dirname(TEST_HOME)), snapBefore);

    // Serving board of ANOTHER data folder that IS bound to this project -> refuses.
    const otherDataBound = () => ({
      ok: true,
      processes: [
        {
          pid: 999905,
          uid: process.getuid(),
          cmdline: `node ${REPO_ROOT}/sidecars/board/main.mjs`,
          cwd: billing,
          env: { HOME: '/tmp/other-home', ANTIGRAVITY_EXECUTABLE_DATA_DIR: '/tmp/other-data', COORDINATOR_TARGET_REPO: billing },
        },
      ],
    });
    const rOtherBound = board.removeProjectData(billing, {
      reportFingerprint: rep.reportFingerprint,
      processProbe: otherDataBound,
    });
    assert.equal(rOtherBound.ok, false);
    assert.deepEqual(snapshotTree(work, path.dirname(TEST_HOME)), snapBefore);

    // Process whose environ could not be read -> refuses.
    const rUnreadableEnv = board.removeProjectData(billing, {
      reportFingerprint: rep.reportFingerprint,
      processProbe: () => ({
        ok: true,
        processes: [
          {
            pid: 999906,
            uid: process.getuid(),
            cmdline: `node ${REPO_ROOT}/sidecars/board/main.mjs`,
            cwd: '',
            env: null,
            envError: 'EACCES',
          },
        ],
      }),
    });
    assert.equal(rUnreadableEnv.ok, false);
    assert.deepEqual(snapshotTree(work, path.dirname(TEST_HOME)), snapBefore);

    // Unreadable process list -> refuses.
    const rProcErr = board.removeProjectData(billing, {
      reportFingerprint: rep.reportFingerprint,
      processProbe: () => ({ ok: false, error: 'Cannot read /proc' }),
    });
    assert.equal(rProcErr.ok, false);
    assert.deepEqual(snapshotTree(work, path.dirname(TEST_HOME)), snapBefore);

    // Live swarm whose project is unknown -> refuses.
    sUnknown = makeSwarm(SWARM_UNKNOWN, '', {
      members: {
        coordinator: { conversation_id: SWARM_UNKNOWN, role: 'coordinator', killed: false },
        'dev-8': { conversation_id: '66666666-6666-4666-8666-666666666666', role: 'dev', killed: false },
      },
      msgs: [{ seq: 1, ts: '2026-11-01T10:00:00Z', agent: 'coordinator', text: 'Working without repo path' }],
    });
    const repUnk = board.auditProjectData(billing);
    const snapUnk = snapshotTree(work, path.dirname(TEST_HOME));
    const rUnk = board.removeProjectData(billing, {
      reportFingerprint: repUnk.reportFingerprint,
      processProbe: cleanProcesses,
    });
    assert.equal(rUnk.ok, false);
    assert.match(rUnk.errors[0].message, new RegExp(SWARM_UNKNOWN));
    assert.deepEqual(snapshotTree(work, path.dirname(TEST_HOME)), snapUnk);
    fs.rmSync(sUnknown, { recursive: true, force: true });
    sUnknown = '';

    // Live native swarm on billing with #42 named ONLY on its board: audit lists #42, removal refuses, #42 stays byte-identical.
    sBillingLive = makeSwarm(SWARM_BILLING, billing, {
      members: {
        coordinator: { conversation_id: SWARM_BILLING, role: 'coordinator', killed: false },
        'dev-42': { conversation_id: '77777777-7777-4777-8777-777777777777', role: 'dev', killed: false, wake_mode: 'working' },
      },
      msgs: [{ seq: 1, ts: '2026-11-01T10:00:00Z', agent: 'coordinator', kind: 'brief', text: `[#42] @dev-42 WORKSPACE_PATH: ${billing}` }],
    });
    const repLive = board.auditProjectData(billing);
    assert.equal(repLive.historyRows.some((r) => r.issue === 42), true);
    const snapLive = snapshotTree(work, path.dirname(TEST_HOME));
    const rLive = board.removeProjectData(billing, {
      reportFingerprint: repLive.reportFingerprint,
      processProbe: cleanProcesses,
    });
    assert.equal(rLive.ok, false);
    assert.match(rLive.errors[0].message, new RegExp(SWARM_BILLING));
    assert.match(rLive.errors[0].message, /run.*again.*when.*(?:ended|finished)/i);
    assert.deepEqual(snapshotTree(work, path.dirname(TEST_HOME)), snapLive);

    // Unreadable members.json on own swarm -> refuses.
    if (process.getuid() !== 0) {
      const mPath = path.join(sBillingLive, '.system_generated', 'swarm', 'members.json');
      fs.chmodSync(mPath, 0o000);
      try {
        const rMemErr = board.removeProjectData(billing, {
          reportFingerprint: repLive.reportFingerprint,
          processProbe: cleanProcesses,
        });
        assert.equal(rMemErr.ok, false);
      } finally {
        fs.chmodSync(mPath, 0o644);
      }
    }
    fs.rmSync(sBillingLive, { recursive: true, force: true });
    sBillingLive = '';

    // Live local board in project runtime -> refuses.
    fs.writeFileSync(path.join(rt, 'members.json'), JSON.stringify({ title: 'Local', members: { 'dev-5': { role: 'dev', killed: false } } }));
    fs.writeFileSync(path.join(rt, 'board.jsonl'), `${JSON.stringify({ seq: 1, time: '2026-11-01 10:00:00 UTC', agent: 'dev-5', text: '[#42] working' })}\n`);
    const repLocal = board.auditProjectData(billing);
    const snapLocal = snapshotTree(work, path.dirname(TEST_HOME));
    const rLocal = board.removeProjectData(billing, {
      reportFingerprint: repLocal.reportFingerprint,
      processProbe: cleanProcesses,
    });
    assert.equal(rLocal.ok, false);
    assert.match(rLocal.errors[0].message, /local-/);
    assert.match(rLocal.errors[0].message, /run.*again.*when.*(?:ended|finished)/i);
    assert.deepEqual(snapshotTree(work, path.dirname(TEST_HOME)), snapLocal);
    fs.rmSync(path.join(rt, 'members.json'));
    fs.rmSync(path.join(rt, 'board.jsonl'));

    // Control: one-shot CLI self, test runner, and another-data-folder unrelated board + live swarm on OTHER known project (orders-api) do NOT block!
    const ignoredProcs = () => ({
      ok: true,
      processes: [
        { pid: process.pid, uid: process.getuid(), cmdline: `node ${REPO_ROOT}/sidecars/board/main.mjs --audit-project-data --repo-dir ${billing}`, cwd: REPO_ROOT, env: { HOME: TEST_HOME, ANTIGRAVITY_EXECUTABLE_DATA_DIR: TEST_DATA_DIR } },
        { pid: 999901, uid: process.getuid(), cmdline: 'node --test tests/node/audit_project_data_remove.test.mjs', cwd: REPO_ROOT, env: { HOME: TEST_HOME, ANTIGRAVITY_EXECUTABLE_DATA_DIR: TEST_DATA_DIR } },
        { pid: 999903, uid: process.getuid(), cmdline: `node ${REPO_ROOT}/sidecars/board/main.mjs`, cwd: '/tmp/other-cwd', env: { HOME: '/tmp/other-home', ANTIGRAVITY_EXECUTABLE_DATA_DIR: '/tmp/other-data-dir' } },
      ],
    });
    const repCtrl = board.auditProjectData(billing);
    const rCtrl = board.removeProjectData(billing, {
      reportFingerprint: repCtrl.reportFingerprint,
      processProbe: ignoredProcs,
      now: fixedClock(),
    });
    assert.equal(rCtrl.ok, true, JSON.stringify(rCtrl.errors));
  } finally {
    if (sUnknown) fs.rmSync(sUnknown, { recursive: true, force: true });
    if (sBillingLive) fs.rmSync(sBillingLive, { recursive: true, force: true });
    fs.rmSync(sOrdersLive, { recursive: true, force: true });
  }
});

test('AC3/AC13/Condition6/Item1/Item15: mid-window changes (ledger row, state, evidence) and failure recovery (copy check, write1, write2 after rename1)', () => {
  const makeFixture = (tag) => {
    const proj = makeProject(`fail-${tag}`, 'acme-org/billing-web');
    const rt = path.join(proj, '.agents', 'coordinator', 'runtime');
    const ledgerPath = path.join(rt, 'board_ledger.jsonl');
    const opPath = path.join(rt, 'operator_state.json');
    const trPath = path.join(rt, 'transitions.jsonl');
    const trLine1 = `${JSON.stringify({ seq: 1, ts: '2026-11-01T10:00:00Z', issue: 11, event: 'PLAN_APPROVED' })}\n`;
    const ledgerHead = '{"ledgerFormat":2,"rows":3,"legacyImportedSlugs":[]}\n';
    const ledgerKeep = '{"key":"acme-org/billing-web#11","repoSlug":"acme-org/billing-web","issue":11}\n';
    const ledgerDrop1 = '{"key":"acme-org/orders-api#101","repoSlug":"acme-org/orders-api","issue":101}\n';
    const ledgerDrop2 = '{"key":"acme-org/billing-web#102","repoSlug":"acme-org/billing-web","issue":102}\n';
    const opText = `{\n  "dismissedEscalations": {\n    "${SWARM_GONE}:board:9": true\n  }\n}\n`;
    fs.writeFileSync(trPath, trLine1);
    fs.writeFileSync(ledgerPath, ledgerHead + ledgerKeep + ledgerDrop1 + ledgerDrop2);
    fs.writeFileSync(opPath, opText);
    return { proj, rt, ledgerPath, opPath, trPath, ledgerHead, ledgerKeep, ledgerDrop1, ledgerDrop2, opText };
  };

  // Item 1: Mid-window mutations AFTER re-audit and BEFORE rename (via ioHooks.afterAudit):
  // (1a) append row to ledger, (1b) mutate operator_state.json, (1c) add transition evidence for #102.
  for (const kind of ['ledger', 'state', 'evidence']) {
    const f = makeFixture(`mid-${kind}`);
    const rep = board.auditProjectData(f.proj);
    let expectedLedgerMid = fs.readFileSync(f.ledgerPath);
    let expectedOpMid = fs.readFileSync(f.opPath);
    const res = board.removeProjectData(f.proj, {
      reportFingerprint: rep.reportFingerprint,
      processProbe: cleanProcesses,
      now: fixedClock(),
      ioHooks: {
        afterAudit() {
          if (kind === 'ledger') {
            const extra = '{"key":"acme-org/billing-web#77","repoSlug":"acme-org/billing-web","issue":77}\n';
            fs.appendFileSync(f.ledgerPath, extra);
            expectedLedgerMid = fs.readFileSync(f.ledgerPath);
          } else if (kind === 'state') {
            fs.writeFileSync(f.opPath, `{\n  "dismissedEscalations": {\n    "${SWARM_GONE}:board:9": true,\n    "${SWARM_GONE}:board:10": true\n  }\n}\n`);
            expectedOpMid = fs.readFileSync(f.opPath);
          } else {
            fs.appendFileSync(f.trPath, `${JSON.stringify({ seq: 2, ts: '2026-11-01T10:02:00Z', issue: 102, event: 'PLAN_APPROVED' })}\n`);
          }
        },
      },
    });
    assert.equal(res.ok, false);
    assert.equal(res.copies.length, 0);
    assert.equal(fs.readFileSync(f.ledgerPath).equals(expectedLedgerMid), true);
    assert.equal(fs.readFileSync(f.opPath).equals(expectedOpMid), true);
    assert.deepEqual(fs.readdirSync(f.rt).sort(), ['board_ledger.jsonl', 'operator_state.json', 'transitions.jsonl']);
  }

  // After-copy, before-rename original changes (via ioHooks.beforeRename):
  // (a) append a row to board_ledger.jsonl, (b) change operator_state.json.
  // Both must refuse, keep the changed bytes on disk (nothing removed from either file),
  // keep both copies on disk and report them, with exact folder listing.
  for (const kind of ['ledger', 'state']) {
    const f = makeFixture(`after-copy-${kind}`);
    const ledgerOrig = fs.readFileSync(f.ledgerPath);
    const opOrig = fs.readFileSync(f.opPath);
    const rep = board.auditProjectData(f.proj);
    let expectedLedgerAfter = ledgerOrig;
    let expectedOpAfter = opOrig;
    let mutated = false;
    const res = board.removeProjectData(f.proj, {
      reportFingerprint: rep.reportFingerprint,
      processProbe: cleanProcesses,
      now: fixedClock(),
      ioHooks: {
        beforeRename() {
          if (mutated) return;
          mutated = true;
          if (kind === 'ledger') {
            const extra = '{"key":"acme-org/billing-web#78","repoSlug":"acme-org/billing-web","issue":78}\n';
            fs.appendFileSync(f.ledgerPath, extra);
            expectedLedgerAfter = fs.readFileSync(f.ledgerPath);
          } else {
            fs.writeFileSync(f.opPath, `{\n  "dismissedEscalations": {\n    "${SWARM_GONE}:board:9": true,\n    "${SWARM_GONE}:board:11": true\n  }\n}\n`);
            expectedOpAfter = fs.readFileSync(f.opPath);
          }
        },
      },
    });
    assert.equal(res.ok, false);
    assert.match(res.errors[0].message, /changed|modified/i);
    assert.equal(res.copies.length, 2);
    const cLedger = res.copies.find((c) => c.original === f.ledgerPath).copy;
    const cOp = res.copies.find((c) => c.original === f.opPath).copy;
    assert.equal(sha256File(cLedger), sha256Buf(ledgerOrig));
    assert.equal(sha256File(cOp), sha256Buf(opOrig));
    assert.equal(fs.readFileSync(f.ledgerPath).equals(expectedLedgerAfter), true);
    assert.equal(fs.readFileSync(f.opPath).equals(expectedOpAfter), true);
    assert.deepEqual(
      fs.readdirSync(f.rt).sort(),
      ['board_ledger.jsonl', 'operator_state.json', 'runtime.lock', 'transitions.jsonl', path.basename(cLedger), path.basename(cOp)].sort()
    );
  }

  // Item 15(a): copy check failure.
  {
    const f = makeFixture('copy-chk');
    const ledgerOrig = fs.readFileSync(f.ledgerPath);
    const opOrig = fs.readFileSync(f.opPath);
    const rep = board.auditProjectData(f.proj);
    const r = board.removeProjectData(f.proj, {
      reportFingerprint: rep.reportFingerprint,
      processProbe: cleanProcesses,
      now: fixedClock(),
      ioHooks: {
        afterCopy(copyRec) {
          fs.appendFileSync(copyRec.copy, 'corrupted');
        },
      },
    });
    assert.equal(r.ok, false);
    assert.equal(r.copies.length, 1);
    assert.match(r.errors[0].message, new RegExp(path.basename(r.copies[0].copy).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.equal(fs.readFileSync(f.ledgerPath).equals(ledgerOrig), true);
    assert.equal(fs.readFileSync(f.opPath).equals(opOrig), true);
    assert.deepEqual(
      fs.readdirSync(f.rt).sort(),
      ['board_ledger.jsonl', 'operator_state.json', 'transitions.jsonl', path.basename(r.copies[0].copy)].sort()
    );

    const retry = board.removeProjectData(f.proj, {
      reportFingerprint: board.auditProjectData(f.proj).reportFingerprint,
      processProbe: cleanProcesses,
      now: fixedClock('2026-11-28T01:01:00.000Z'),
    });
    assert.equal(retry.ok, true, JSON.stringify(retry.errors));
    assert.equal(fs.readFileSync(f.ledgerPath, 'utf-8'), '{"ledgerFormat":2,"rows":1,"legacyImportedSlugs":[]}\n' + f.ledgerKeep);
    assert.equal(fs.readFileSync(f.opPath, 'utf-8'), '{\n  "dismissedEscalations": {}\n}\n');
  }

  // Item 15(b): first write fails -> 2 copies kept, exact dir listing, both originals byte-identical, fresh retry finishes cleanly & earlier copies still match pre-run hashes.
  {
    const f = makeFixture('write1');
    const ledgerOrig = fs.readFileSync(f.ledgerPath);
    const opOrig = fs.readFileSync(f.opPath);
    const rep = board.auditProjectData(f.proj);
    const r = board.removeProjectData(f.proj, {
      reportFingerprint: rep.reportFingerprint,
      processProbe: cleanProcesses,
      now: fixedClock(),
      ioHooks: {
        beforeRename(targetPath) {
          if (targetPath === f.ledgerPath) throw new Error('disk full on board_ledger.jsonl');
        },
      },
    });
    assert.equal(r.ok, false);
    assert.equal(r.copies.length, 2);
    assert.match(r.errors[0].message, /board_ledger\.jsonl/);
    assert.equal(fs.readFileSync(f.ledgerPath).equals(ledgerOrig), true);
    assert.equal(fs.readFileSync(f.opPath).equals(opOrig), true);
    assert.deepEqual(
      fs.readdirSync(f.rt).sort(),
      ['board_ledger.jsonl', 'operator_state.json', 'runtime.lock', 'transitions.jsonl', ...r.copies.map((c) => path.basename(c.copy))].sort()
    );
    const cLedger1 = r.copies.find((c) => c.original === f.ledgerPath).copy;
    const cOp1 = r.copies.find((c) => c.original === f.opPath).copy;
    assert.equal(sha256File(cLedger1), sha256Buf(ledgerOrig));
    assert.equal(sha256File(cOp1), sha256Buf(opOrig));

    const retry = board.removeProjectData(f.proj, {
      reportFingerprint: board.auditProjectData(f.proj).reportFingerprint,
      processProbe: cleanProcesses,
      now: fixedClock('2026-11-28T01:01:00.000Z'),
    });
    assert.equal(retry.ok, true, JSON.stringify(retry.errors));
    assert.equal(sha256File(cLedger1), sha256Buf(ledgerOrig));
    assert.equal(sha256File(cOp1), sha256Buf(opOrig));
    assert.equal(fs.readFileSync(f.ledgerPath, 'utf-8'), '{"ledgerFormat":2,"rows":1,"legacyImportedSlugs":[]}\n' + f.ledgerKeep);
    assert.equal(fs.readFileSync(f.opPath, 'utf-8'), '{\n  "dismissedEscalations": {}\n}\n');
  }

  // Item 15(c): second write fails AFTER first rename -> ledger updated, state untouched, exact dir listing, both copies kept and printed, fresh retry updates only state without re-copying ledger.
  {
    const f = makeFixture('write2');
    const ledgerOrig = fs.readFileSync(f.ledgerPath);
    const opOrig = fs.readFileSync(f.opPath);
    const rep = board.auditProjectData(f.proj);
    const r = board.removeProjectData(f.proj, {
      reportFingerprint: rep.reportFingerprint,
      processProbe: cleanProcesses,
      now: fixedClock(),
      ioHooks: {
        beforeRename(targetPath) {
          if (targetPath === f.opPath) throw new Error('disk full on operator_state.json');
        },
      },
    });
    assert.equal(r.ok, false);
    assert.equal(r.copies.length, 2);
    assert.match(r.errors[0].message, /operator_state\.json/);
    assert.deepEqual(
      fs.readdirSync(f.rt).sort(),
      ['board_ledger.jsonl', 'operator_state.json', 'runtime.lock', 'transitions.jsonl', ...r.copies.map((c) => path.basename(c.copy))].sort()
    );
    const cLedger1 = r.copies.find((c) => c.original === f.ledgerPath).copy;
    const cOp1 = r.copies.find((c) => c.original === f.opPath).copy;
    assert.equal(sha256File(cLedger1), sha256Buf(ledgerOrig));
    assert.equal(sha256File(cOp1), sha256Buf(opOrig));
    assert.equal(fs.readFileSync(f.ledgerPath, 'utf-8'), '{"ledgerFormat":2,"rows":1,"legacyImportedSlugs":[]}\n' + f.ledgerKeep);
    assert.equal(fs.readFileSync(f.opPath).equals(opOrig), true);

    const retry = board.removeProjectData(f.proj, {
      reportFingerprint: board.auditProjectData(f.proj).reportFingerprint,
      processProbe: cleanProcesses,
      now: fixedClock('2026-11-28T01:01:00.000Z'),
    });
    assert.equal(retry.ok, true, JSON.stringify(retry.errors));
    assert.equal(retry.copies.length, 1);
    assert.equal(retry.copies[0].original, f.opPath);
    assert.equal(sha256File(cLedger1), sha256Buf(ledgerOrig));
    assert.equal(sha256File(cOp1), sha256Buf(opOrig));
    assert.equal(fs.readFileSync(f.ledgerPath, 'utf-8'), '{"ledgerFormat":2,"rows":1,"legacyImportedSlugs":[]}\n' + f.ledgerKeep);
    assert.equal(fs.readFileSync(f.opPath, 'utf-8'), '{\n  "dismissedEscalations": {}\n}\n');
  }
});

test('B1-B5 regressions: host-binary/pytest-path/empty-proc/mid-board-up, keyless rows, leading blank line, raw non-UTF-8 bytes, symlink refusal, partial remove reporting', () => {
  // B1: non-node binaries (node_basic, nodejs), install path containing "pytest",
  // empty process list, empty procRoot, and board appearing after copy before rename.
  {
    const f = makeProject('b1-proc', 'acme-org/billing-web');
    const rt = path.join(f, '.agents', 'coordinator', 'runtime');
    fs.writeFileSync(
      path.join(rt, 'board_ledger.jsonl'),
      [
        JSON.stringify({ ledgerFormat: 2, rows: 1, legacyImportedSlugs: [] }),
        JSON.stringify({ key: 'acme-org/orders-api#101', repoSlug: 'acme-org/orders-api', issue: 101 }),
      ].join('\n') + '\n'
    );
    const rep = board.auditProjectData(f);
    const snap = snapshotTree(work, path.dirname(TEST_HOME));

    for (const proc of [
      {
        pid: 999910,
        uid: process.getuid(),
        args: ['/opt/host/node_basic', '--import=loader.mjs', 'main.mjs'],
        cmdline: '/opt/host/node_basic --import=loader.mjs main.mjs',
        cwd: '/opt/host/plugins/swarm-coordinator/sidecars/board',
        env: { HOME: TEST_HOME, ANTIGRAVITY_EXECUTABLE_DATA_DIR: TEST_DATA_DIR },
      },
      {
        pid: 999911,
        uid: process.getuid(),
        args: ['/usr/bin/nodejs', '/home/u/src/pytest/plugins/swarm-coordinator/sidecars/board/main.mjs'],
        cmdline: '/usr/bin/nodejs /home/u/src/pytest/plugins/swarm-coordinator/sidecars/board/main.mjs',
        cwd: f,
        env: { HOME: TEST_HOME, ANTIGRAVITY_EXECUTABLE_DATA_DIR: TEST_DATA_DIR },
      },
    ]) {
      const r = board.removeProjectData(f, {
        reportFingerprint: rep.reportFingerprint,
        processProbe: () => ({ ok: true, processes: [proc] }),
      });
      assert.equal(r.ok, false);
      assert.match(r.errors[0].message, /board sidecar/i);
      assert.match(r.errors[0].message, /host app|plugin/i);
      assert.deepEqual(snapshotTree(work, path.dirname(TEST_HOME)), snap);
    }

    const rEmpty = board.removeProjectData(f, {
      reportFingerprint: rep.reportFingerprint,
      processProbe: () => ({ ok: true, processes: [] }),
    });
    assert.equal(rEmpty.ok, false);
    assert.match(rEmpty.errors[0].message, /empty/i);
    assert.deepEqual(snapshotTree(work, path.dirname(TEST_HOME)), snap);

    const emptyProc = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-empty-proc-'));
    try {
      const rEmptyProcRoot = board.removeProjectData(f, {
        reportFingerprint: rep.reportFingerprint,
        procRoot: emptyProc,
      });
      assert.equal(rEmptyProcRoot.ok, false);
      assert.deepEqual(snapshotTree(work, path.dirname(TEST_HOME)), snap);
    } finally {
      fs.rmSync(emptyProc, { recursive: true, force: true });
    }

    // Second board check after copy and before rename catches a newly started board.
    let afterCopyDone = false;
    const origLedger = fs.readFileSync(path.join(rt, 'board_ledger.jsonl'));
    const rLateBoard = board.removeProjectData(f, {
      reportFingerprint: rep.reportFingerprint,
      now: fixedClock(),
      processProbe: () =>
        afterCopyDone
          ? {
              ok: true,
              processes: [
                {
                  pid: 999912,
                  uid: process.getuid(),
                  args: ['/opt/host/node_basic', 'main.mjs'],
                  cmdline: '/opt/host/node_basic main.mjs',
                  cwd: '/opt/host/plugins/swarm-coordinator/sidecars/board',
                  env: { HOME: TEST_HOME, ANTIGRAVITY_EXECUTABLE_DATA_DIR: TEST_DATA_DIR },
                },
              ],
            }
          : cleanProcesses(),
      ioHooks: {
        afterCopy() {
          afterCopyDone = true;
        },
      },
    });
    assert.equal(rLateBoard.ok, false);
    assert.equal(rLateBoard.copies.length, 1);
    assert.match(rLateBoard.errors[0].message, /board sidecar/i);
    assert.equal(fs.readFileSync(path.join(rt, 'board_ledger.jsonl')).equals(origLedger), true);
  }

  // B2: keyless row + leading blank line before ledger header.
  {
    const f = makeProject('b2-keyless', 'acme-org/billing-web');
    const rt = path.join(f, '.agents', 'coordinator', 'runtime');
    const ledgerPath = path.join(rt, 'board_ledger.jsonl');
    const keepLine = '{"key":"acme-org/orders-api#11","repoSlug":"acme-org/orders-api","issue":11}\n';
    const keylessDrop = '{"issue":777,"repoSlug":"acme-org/billing-web","title":"Keyless row"}\n';
    fs.writeFileSync(
      path.join(rt, 'transitions.jsonl'),
      `${JSON.stringify({ seq: 1, ts: '2026-11-01T10:00:00Z', issue: 11, event: 'PLAN_APPROVED' })}\n`
    );
    fs.writeFileSync(
      ledgerPath,
      '\n' +
        '{"ledgerFormat":2,"rows":2,"legacyImportedSlugs":[]}\n' +
        keepLine +
        keylessDrop
    );
    const rep1 = board.auditProjectData(f);
    assert.equal(rep1.historyRows.some((r) => r.issue === 777), true);
    const r1 = board.removeProjectData(f, {
      reportFingerprint: rep1.reportFingerprint,
      processProbe: cleanProcesses,
      now: fixedClock(),
    });
    assert.equal(r1.ok, true, JSON.stringify(r1.errors));
    assert.equal(
      fs.readFileSync(ledgerPath, 'utf-8'),
      '\n{"ledgerFormat":2,"rows":1,"legacyImportedSlugs":[]}\n' + keepLine
    );

    const rep2 = board.auditProjectData(f);
    assert.equal(rep2.historyRows.length, 0);
    const r2 = board.removeProjectData(f, {
      reportFingerprint: rep2.reportFingerprint,
      processProbe: cleanProcesses,
      now: fixedClock('2026-11-28T01:01:00.000Z'),
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.removed, false);
    assert.equal(r2.copies.length, 0);
  }

  // B3: raw non-UTF-8 byte 0xe9 inside kept pausedIssues reason stays exact 0xe9 byte!
  {
    const f = makeProject('b3-bytes', 'acme-org/billing-web');
    const rt = path.join(f, '.agents', 'coordinator', 'runtime');
    const opPath = path.join(rt, 'operator_state.json');
    const pre = Buffer.from(
      '{\n  "pausedIssues": { "11": { "reason": "caf'
    );
    const mid = Buffer.from([0xe9]);
    const post = Buffer.from(
      '" } },\n  "dismissedEscalations": {\n' +
        `    "${SWARM_GONE}:board:9": true\n` +
        '  }\n}\n'
    );
    fs.writeFileSync(opPath, Buffer.concat([pre, mid, post]));
    const rep = board.auditProjectData(f);
    const res = board.removeProjectData(f, {
      reportFingerprint: rep.reportFingerprint,
      processProbe: cleanProcesses,
      now: fixedClock(),
    });
    assert.equal(res.ok, true, JSON.stringify(res.errors));
    const expected = Buffer.concat([
      pre,
      mid,
      Buffer.from('" } },\n  "dismissedEscalations": {}\n}\n'),
    ]);
    assert.equal(Buffer.compare(fs.readFileSync(opPath), expected), 0);
  }

  // B4: symlinked ledger / operator_state outside runtime refuses without writing outside.
  {
    const f = makeProject('b4-symlink', 'acme-org/billing-web');
    const rt = path.join(f, '.agents', 'coordinator', 'runtime');
    const outsideTarget = path.join(work, 'outside-secret.jsonl');
    const outsideOrig =
      '{"ledgerFormat":2,"rows":1,"legacyImportedSlugs":[]}\n' +
      '{"key":"acme-org/orders-api#101","repoSlug":"acme-org/orders-api","issue":101}\n';
    fs.writeFileSync(outsideTarget, outsideOrig);
    fs.symlinkSync(outsideTarget, path.join(rt, 'board_ledger.jsonl'));
    const rep = board.auditProjectData(f);
    const res = board.removeProjectData(f, {
      reportFingerprint: rep.reportFingerprint,
      processProbe: cleanProcesses,
    });
    assert.equal(res.ok, false);
    assert.equal(res.copies.length, 0);
    assert.match(res.errors[0].message, /symlink/i);
    assert.equal(fs.readFileSync(outsideTarget, 'utf-8'), outsideOrig);
  }

  // B5: partial failure after first rename populates removedItems and unchangedFiles.
  {
    const f = makeProject('b5-partial', 'acme-org/billing-web');
    const rt = path.join(f, '.agents', 'coordinator', 'runtime');
    const ledgerPath = path.join(rt, 'board_ledger.jsonl');
    const opPath = path.join(rt, 'operator_state.json');
    fs.writeFileSync(
      ledgerPath,
      '{"ledgerFormat":2,"rows":1,"legacyImportedSlugs":[]}\n' +
        '{"key":"acme-org/orders-api#101","repoSlug":"acme-org/orders-api","issue":101}\n'
    );
    fs.writeFileSync(opPath, `{"dismissedEscalations":{"${SWARM_GONE}:board:9":true}}\n`);
    const rep = board.auditProjectData(f);
    const r = board.removeProjectData(f, {
      reportFingerprint: rep.reportFingerprint,
      processProbe: cleanProcesses,
      now: fixedClock(),
      ioHooks: {
        beforeRename(targetPath) {
          if (targetPath === opPath) throw new Error('disk full');
        },
      },
    });
    assert.equal(r.ok, false);
    assert.equal(r.removed, true);
    assert.deepEqual(
      r.removedItems.historyRows.map((x) => x.key),
      ['acme-org/orders-api#101']
    );
    assert.deepEqual(r.removedItems.dismissedBanners, []);
    assert.deepEqual(r.unchangedFiles, [opPath]);
  }
});

test('Round 2 regressions: B1 ps/missing-cwd/missing-env/every-field checks and B2 exact row identity (same-printed-key collision, identical lines, duplicate key rows)', () => {
  // B1: real ps fallback branch shape + every missing/unreadable process field refuses.
  {
    const psProbe = board.detectRunningBoardProcesses({ procRoot: path.join(work, 'missing-proc') });
    assert.equal(psProbe.ok, true);
    assert.equal(psProbe.processes.some((p) => p.pid === process.pid), true);
    const otherPs = psProbe.processes.find(
      (p) => p.pid !== process.pid && !p.cmdline.includes('main.mjs') && !/sidecars[\\/]board/.test(p.cmdline)
    );
    if (otherPs) {
      assert.equal(otherPs.cwd, '');
      assert.equal(otherPs.env, null);
      assert.equal(Array.isArray(otherPs.args), true);
    }

    const f = makeProject('b1-ps-fields', 'acme-org/billing-web');
    const rt = path.join(f, '.agents', 'coordinator', 'runtime');
    fs.writeFileSync(
      path.join(rt, 'board_ledger.jsonl'),
      '{"ledgerFormat":2,"rows":1,"legacyImportedSlugs":[]}\n' +
        '{"key":"acme-org/orders-api#101","repoSlug":"acme-org/orders-api","issue":101}\n'
    );
    const rep = board.auditProjectData(f);
    const snap = snapshotTree(work, path.dirname(TEST_HOME));

    const mustRefuseProcs = [
      // ps shape: relative main.mjs with no cwd and no env (both node_basic and node)
      { pid: 999920, uid: process.getuid(), args: ['/opt/host/node_basic', '--import=file:///opt/host/loader.js', 'main.mjs'], cmdline: '/opt/host/node_basic --import=file:///opt/host/loader.js main.mjs', cwd: '', env: null },
      { pid: 999921, uid: process.getuid(), args: ['node', 'main.mjs'], cmdline: 'node main.mjs', cwd: '', env: null },
      // ps shape: sidecars/board/main.mjs with no cwd and no env
      { pid: 999922, uid: process.getuid(), args: ['node', '/opt/other/sidecars/board/main.mjs'], cmdline: 'node /opt/other/sidecars/board/main.mjs', cwd: '', env: null },
      // relative main.mjs with no cwd even if env says another data folder
      { pid: 999923, uid: process.getuid(), args: ['node', 'main.mjs'], cmdline: 'node main.mjs', cwd: '', env: { HOME: '/tmp/other-h', ANTIGRAVITY_EXECUTABLE_DATA_DIR: '/tmp/other-d' } },
      // board path with readable cwd=/tmp/other-cwd but env: null
      { pid: 999924, uid: process.getuid(), args: ['node', '/opt/other/sidecars/board/main.mjs'], cmdline: 'node /opt/other/sidecars/board/main.mjs', cwd: '/tmp/other-cwd', env: null },
      // board path with readable cwd=/tmp/other-cwd and empty env: {} (missing HOME and ANTIGRAVITY_EXECUTABLE_DATA_DIR)
      { pid: 999925, uid: process.getuid(), args: ['node', '/opt/other/sidecars/board/main.mjs'], cmdline: 'node /opt/other/sidecars/board/main.mjs', cwd: '/tmp/other-cwd', env: {} },
      // board path with cwdError
      { pid: 999926, uid: process.getuid(), args: ['node', '/opt/other/sidecars/board/main.mjs'], cmdline: 'node /opt/other/sidecars/board/main.mjs', cwd: '', cwdError: 'EACCES', env: { HOME: '/tmp/other-h', ANTIGRAVITY_EXECUTABLE_DATA_DIR: '/tmp/other-d' } },
      // unrelated main.mjs token with cwdError
      { pid: 999927, uid: process.getuid(), args: ['node', 'main.mjs'], cmdline: 'node main.mjs', cwd: '', cwdError: 'EACCES', env: null },
      // cmdlineError
      { pid: 999928, uid: process.getuid(), args: [], cmdline: '', cmdlineError: 'EACCES', cwd: '', env: null },
      // empty cmdline with cwdError
      { pid: 999929, uid: process.getuid(), args: [], cmdline: '', cwd: '', cwdError: 'EACCES', env: null },
      // cmdline only (no args field) and args only (no cmdline field) with missing pid
      { pid: null, uid: process.getuid(), cmdline: 'node main.mjs', cwd: '', env: null },
      { pid: 999930, uid: process.getuid(), args: ['/opt/host/node_basic', 'main.mjs'], cwd: '', env: null },
    ];
    for (const proc of mustRefuseProcs) {
      const r = board.removeProjectData(f, {
        reportFingerprint: rep.reportFingerprint,
        processProbe: () => ({ ok: true, processes: [proc] }),
      });
      assert.equal(r.ok, false, `Expected refusal for proc ${JSON.stringify(proc)}`);
      assert.deepEqual(snapshotTree(work, path.dirname(TEST_HOME)), snap);
    }

    // Control: unrelated absolute main.mjs with readable cwd & other env is ignored.
    const rUnrelated = board.removeProjectData(f, {
      reportFingerprint: rep.reportFingerprint,
      now: fixedClock(),
      processProbe: () => ({
        ok: true,
        processes: [
          ...cleanProcesses().processes,
          {
            pid: 999931,
            uid: process.getuid(),
            args: ['node', '/opt/unrelated-tool/main.mjs'],
            cmdline: 'node /opt/unrelated-tool/main.mjs',
            cwd: '/opt/unrelated-tool',
            env: { HOME: '/tmp/other-h', ANTIGRAVITY_EXECUTABLE_DATA_DIR: '/tmp/other-d' },
          },
        ],
      }),
    });
    assert.equal(rUnrelated.ok, true, JSON.stringify(rUnrelated.errors));
  }

  // B2 case 1 (reviewer's repro): keyed evidenced row #11 whose key is acme-org/billing-web#555
  // + keyless unbacked row { issue: 555, repoSlug: "acme-org/billing-web" } that prints as acme-org/billing-web#555.
  // Only the keyless row is dropped; the keyed evidenced row stays byte-for-byte identical.
  {
    const f = makeProject('b2-collision', 'acme-org/billing-web');
    const rt = path.join(f, '.agents', 'coordinator', 'runtime');
    const ledgerPath = path.join(rt, 'board_ledger.jsonl');
    fs.writeFileSync(
      path.join(rt, 'transitions.jsonl'),
      `${JSON.stringify({ seq: 1, ts: '2026-11-01T10:00:00Z', issue: 11, event: 'PLAN_APPROVED' })}\n`
    );
    const keepCollisionLine =
      '{"key":"acme-org/billing-web#555","repoSlug":"acme-org/billing-web","issue":11,"title":"keep me"}\n';
    const dropKeylessLine =
      '{"issue":555,"repoSlug":"acme-org/billing-web","title":"keyless"}\n';
    fs.writeFileSync(
      ledgerPath,
      '{"ledgerFormat":2,"rows":2,"legacyImportedSlugs":[]}\n' + keepCollisionLine + dropKeylessLine
    );
    const rep1 = board.auditProjectData(f);
    assert.deepEqual(
      rep1.historyRows.map((r) => [r.key, r.issue]),
      [['acme-org/billing-web#555', 555]]
    );
    const res1 = board.removeProjectData(f, {
      reportFingerprint: rep1.reportFingerprint,
      processProbe: cleanProcesses,
      now: fixedClock(),
    });
    assert.equal(res1.ok, true, JSON.stringify(res1.errors));
    assert.deepEqual(
      res1.removedItems.historyRows.map((r) => [r.key, r.issue]),
      [['acme-org/billing-web#555', 555]]
    );
    assert.equal(
      fs.readFileSync(ledgerPath, 'utf-8'),
      '{"ledgerFormat":2,"rows":1,"legacyImportedSlugs":[]}\n' + keepCollisionLine
    );
    const rep2 = board.auditProjectData(f);
    assert.equal(rep2.hasFindings, false);
  }

  // B2 case 2: two rows with identical bytes where only one is listed -> only the listed line is dropped!
  {
    const f = makeProject('b2-identical', 'acme-org/billing-web');
    const rt = path.join(f, '.agents', 'coordinator', 'runtime');
    const ledgerPath = path.join(rt, 'board_ledger.jsonl');
    const dupLine = '{"key":"acme-org/orders-api#101","repoSlug":"acme-org/orders-api","issue":101}\n';
    fs.writeFileSync(
      ledgerPath,
      '{"ledgerFormat":2,"rows":2,"legacyImportedSlugs":[]}\n' + dupLine + dupLine
    );
    const rep1 = board.auditProjectData(f);
    assert.equal(rep1.historyRows.length, 1);
    const res1 = board.removeProjectData(f, {
      reportFingerprint: rep1.reportFingerprint,
      processProbe: cleanProcesses,
      now: fixedClock(),
    });
    assert.equal(res1.ok, true, JSON.stringify(res1.errors));
    assert.equal(
      fs.readFileSync(ledgerPath, 'utf-8'),
      '{"ledgerFormat":2,"rows":1,"legacyImportedSlugs":[]}\n' + dupLine
    );
  }

  // B2 case 3: listed row key appearing twice (older snapshot v1 + newer listed snapshot v2) -> only listed line v2 is dropped, v1 stays byte-for-byte!
  {
    const f = makeProject('b2-dup-key', 'acme-org/billing-web');
    const rt = path.join(f, '.agents', 'coordinator', 'runtime');
    const ledgerPath = path.join(rt, 'board_ledger.jsonl');
    const v1 = '{"key":"acme-org/orders-api#101","repoSlug":"acme-org/orders-api","issue":101,"title":"v1","updatedAtMs":100}\n';
    const v2 = '{"key":"acme-org/orders-api#101","repoSlug":"acme-org/orders-api","issue":101,"title":"v2","updatedAtMs":200}\n';
    fs.writeFileSync(
      ledgerPath,
      '{"ledgerFormat":2,"rows":1,"legacyImportedSlugs":[]}\n' + v1 + v2
    );
    const rep1 = board.auditProjectData(f);
    assert.equal(rep1.historyRows.length, 1);
    assert.equal(rep1.historyRows[0].title, 'v2');
    const res1 = board.removeProjectData(f, {
      reportFingerprint: rep1.reportFingerprint,
      processProbe: cleanProcesses,
      now: fixedClock(),
    });
    assert.equal(res1.ok, true, JSON.stringify(res1.errors));
    assert.equal(
      fs.readFileSync(ledgerPath, 'utf-8'),
      '{"ledgerFormat":2,"rows":1,"legacyImportedSlugs":[]}\n' + v1
    );
  }
});

function makeBeforePlanFixture(tag) {
  const f = makeProject(`seam-${tag}`, 'acme-org/billing-web');
  const rt = path.join(f, '.agents', 'coordinator', 'runtime');
  const ledgerPath = path.join(rt, 'board_ledger.jsonl');
  const opPath = path.join(rt, 'operator_state.json');
  const hdr = '{"ledgerFormat":2,"rows":2,"legacyImportedSlugs":[]}\n';
  const rowA = '{"key":"acme-org/orders-api#101","repoSlug":"acme-org/orders-api","issue":101,"title":"Row A"}\n';
  const rowB = '{"key":"acme-org/billing-web#102","repoSlug":"acme-org/billing-web","issue":102,"title":"Row B"}\n';
  const opOrig = `{\n  "dismissedEscalations": {\n    "${SWARM_GONE}:board:9": true\n  }\n}\n`;
  fs.writeFileSync(ledgerPath, hdr + rowA + rowB);
  fs.writeFileSync(opPath, opOrig);
  return { f, rt, ledgerPath, opPath, hdr, rowA, rowB, opOrig };
}

test('beforePlan (a): line-hash compare refuses byte change on listed line at same position', () => {
  const x = makeBeforePlanFixture('2a-bytes');
  const stBefore = fs.statSync(x.ledgerPath);
  const rep = board.auditProjectData(x.f);
  const changedRowA = '{"key":"acme-org/orders-api#101","repoSlug":"acme-org/orders-api","issue":101,"title":"Row X"}\n';
  const expectedLedger = Buffer.from(x.hdr + changedRowA + x.rowB);
  const res = board.removeProjectData(x.f, {
    reportFingerprint: rep.reportFingerprint,
    processProbe: cleanProcesses,
    now: fixedClock(),
    ioHooks: {
      beforePlan({ ledgerPath }) {
        fs.writeFileSync(ledgerPath, expectedLedger);
        fs.utimesSync(ledgerPath, stBefore.atime, stBefore.mtime);
      },
    },
  });
  assert.equal(res.ok, false);
  assert.equal(res.removed, false);
  assert.deepEqual(res.copies, []);
  assert.match(res.errors[0].message, /line 2 changed/i);
  assert.equal(fs.readFileSync(x.ledgerPath).equals(expectedLedger), true);
  assert.equal(fs.readFileSync(x.opPath, 'utf-8'), x.opOrig);
  assert.deepEqual(fs.readdirSync(x.rt).sort(), ['board_ledger.jsonl', 'operator_state.json']);
});

test('beforePlan (b): line-hash compare refuses inserted line above listed row that shifts positions', () => {
  const x = makeBeforePlanFixture('2b-shift');
  const rep = board.auditProjectData(x.f);
  const inserted = '{"key":"acme-org/billing-web#11","repoSlug":"acme-org/billing-web","issue":11,"title":"Inserted"}\n';
  const expectedLedger = Buffer.from(x.hdr + inserted + x.rowA + x.rowB);
  const res = board.removeProjectData(x.f, {
    reportFingerprint: rep.reportFingerprint,
    processProbe: cleanProcesses,
    now: fixedClock(),
    ioHooks: {
      beforePlan({ ledgerPath }) {
        fs.writeFileSync(ledgerPath, expectedLedger);
      },
    },
  });
  assert.equal(res.ok, false);
  assert.equal(res.removed, false);
  assert.deepEqual(res.copies, []);
  assert.match(res.errors[0].message, /line 2 changed/i);
  assert.equal(fs.readFileSync(x.ledgerPath).equals(expectedLedger), true);
  assert.equal(fs.readFileSync(x.opPath, 'utf-8'), x.opOrig);
  assert.deepEqual(fs.readdirSync(x.rt).sort(), ['board_ledger.jsonl', 'operator_state.json']);
});

test('beforePlan (c): drop-count check refuses when lines to drop differ from listed rows', () => {
  const x = makeBeforePlanFixture('2c-count');
  const rep = board.auditProjectData(x.f);
  const expectedLedger = Buffer.from(x.hdr + x.rowA);
  const res = board.removeProjectData(x.f, {
    reportFingerprint: rep.reportFingerprint,
    processProbe: cleanProcesses,
    now: fixedClock(),
    ioHooks: {
      beforePlan({ ledgerPath }) {
        fs.writeFileSync(ledgerPath, expectedLedger);
      },
    },
  });
  assert.equal(res.ok, false);
  assert.equal(res.removed, false);
  assert.deepEqual(res.copies, []);
  assert.match(res.errors[0].message, /distinct lines to drop \(1\) does not match listed rows \(2\)/i);
  assert.equal(fs.readFileSync(x.ledgerPath).equals(expectedLedger), true);
  assert.equal(fs.readFileSync(x.opPath, 'utf-8'), x.opOrig);
  assert.deepEqual(fs.readdirSync(x.rt).sort(), ['board_ledger.jsonl', 'operator_state.json']);
});

test('Issue #124 AC1: ps fallback runs lsof only for candidate board/main.mjs processes and blocks relative main.mjs board', () => {
  const missingProc = path.join(work, 'no-proc-124-ac1');
  const myUid = typeof process.getuid === 'function' ? process.getuid() : 0;

  const lsofPids = [];
  const unrelatedDir = path.join(work, 'unrelated-tool-124');
  fs.mkdirSync(unrelatedDir, { recursive: true });
  const execProbe = (cmd, args) => {
    if (cmd === 'ps') {
      return {
        status: 0,
        stdout: [
          `${process.pid} ${myUid} node --test tests/node/audit_project_data_remove.test.mjs`,
          `41001 ${myUid} /usr/bin/python3 -m http.server 8000`,
          `41002 ${myUid} /opt/host/node_basic --import=loader.mjs main.mjs`,
          `41003 ${myUid} node main.mjs`,
        ].join('\n'),
        stderr: '',
      };
    }
    if (cmd === 'lsof') {
      const pidIdx = args.indexOf('-p');
      const pid = pidIdx >= 0 ? Number(args[pidIdx + 1]) : -1;
      lsofPids.push(pid);
      assert.deepEqual(args, ['-a', '-p', String(pid), '-d', 'cwd', '-Fn']);
      if (pid === 41002) {
        return {
          status: 0,
          stdout: `p41002\nfcwd\nn${path.join(REPO_ROOT, 'sidecars', 'board')}\n`,
          stderr: '',
        };
      }
      if (pid === 41003) {
        return {
          status: 0,
          stdout: `p41003\nfcwd\nn${unrelatedDir}\n`,
          stderr: '',
        };
      }
    }
    throw new Error(`Unexpected command: ${cmd} ${JSON.stringify(args)}`);
  };

  const probe = board.detectRunningBoardProcesses({ procRoot: missingProc, execProbe });
  assert.equal(probe.ok, true);
  assert.deepEqual([...lsofPids].sort((a, b) => a - b), [41002, 41003]);
  const nonCandidate = probe.processes.find((p) => p.pid === 41001);
  const boardCandidate = probe.processes.find((p) => p.pid === 41002);
  const unrelatedCandidate = probe.processes.find((p) => p.pid === 41003);
  assert.equal(nonCandidate.cwd, '');
  assert.equal(nonCandidate.cwdError || '', '');
  assert.equal(boardCandidate.cwd, fs.realpathSync(path.join(REPO_ROOT, 'sidecars', 'board')));
  assert.equal(unrelatedCandidate.cwd, fs.realpathSync(unrelatedDir));

  // Blocking case: board running as relative `node main.mjs` with lsof cwd=sidecars/board refuses removal.
  const billing = makeProject('billing-124-ac1', 'acme-org/billing-web');
  const rt = path.join(billing, '.agents', 'coordinator', 'runtime');
  fs.writeFileSync(
    path.join(rt, 'board_ledger.jsonl'),
    [
      JSON.stringify({ ledgerFormat: 2, rows: 1, legacyImportedSlugs: [] }),
      JSON.stringify({ key: 'acme-org/orders-api#101', repoSlug: 'acme-org/orders-api', issue: 101 }),
    ].join('\n') + '\n'
  );
  const rep = board.auditProjectData(billing);
  const snap = snapshotTree(work, path.dirname(TEST_HOME));

  const rBoard = board.removeProjectData(billing, {
    reportFingerprint: rep.reportFingerprint,
    procRoot: missingProc,
    execProbe: (cmd, args) => {
      if (cmd === 'ps') {
        return {
          status: 0,
          stdout: [
            `${process.pid} ${myUid} node --test tests/node/audit_project_data_remove.test.mjs`,
            `41010 ${myUid} node main.mjs`,
          ].join('\n'),
          stderr: '',
        };
      }
      if (cmd === 'lsof') {
        assert.deepEqual(args, ['-a', '-p', '41010', '-d', 'cwd', '-Fn']);
        return {
          status: 0,
          stdout: `p41010\nfcwd\nn${path.join(REPO_ROOT, 'sidecars', 'board')}\n`,
          stderr: '',
        };
      }
      throw new Error(`Unexpected command: ${cmd}`);
    },
  });
  assert.equal(rBoard.ok, false);
  assert.match(rBoard.errors[0].message, /41010/);
  assert.doesNotMatch(rBoard.errors[0].message, /without a readable working folder/);
  assert.deepEqual(snapshotTree(work, path.dirname(TEST_HOME)), snap);
});

test('Issue #124 AC1 (real ps + lsof): spawns relative main.mjs child and resolves realpath cwd without execProbe', async (t) => {
  const hasLsof = spawnSync('lsof', ['-v'], { encoding: 'utf-8' });
  if (hasLsof.error?.code === 'ENOENT') {
    t.skip('lsof is not installed on PATH');
    return;
  }

  const missingProc = path.join(work, 'no-proc-124-real');
  const realChildDir = path.join(work, 'real-lsof-child-124');
  const aliasChildDir = path.join(work, 'alias-lsof-child-124');
  fs.mkdirSync(realChildDir, { recursive: true });
  fs.symlinkSync(realChildDir, aliasChildDir);
  fs.writeFileSync(
    path.join(realChildDir, 'main.mjs'),
    "process.stdout.write('ready\\n'); setInterval(() => {}, 1000);\n"
  );

  const child = spawn(process.execPath, ['main.mjs'], {
    cwd: aliasChildDir,
    stdio: ['ignore', 'pipe', 'ignore'],
  });

  try {
    await new Promise((resolveReady, rejectReady) => {
      const timer = setTimeout(() => rejectReady(new Error('child main.mjs did not become ready')), 5000);
      let buf = '';
      child.stdout.on('data', (chunk) => {
        buf += chunk.toString('utf-8');
        if (buf.includes('ready')) {
          clearTimeout(timer);
          resolveReady();
        }
      });
      child.once('error', (err) => {
        clearTimeout(timer);
        rejectReady(err);
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        rejectReady(new Error(`child exited early with code ${code}`));
      });
    });

    const probe = board.detectRunningBoardProcesses({ procRoot: missingProc });
    assert.equal(probe.ok, true, probe.error);
    const childRec = probe.processes.find((p) => p.pid === child.pid);
    assert.ok(childRec, `expected real ps+lsof probe to include child pid ${child.pid}`);
    assert.equal(childRec.cwdError || '', '');
    assert.equal(childRec.cwd, fs.realpathSync(aliasChildDir));
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await new Promise((done) => {
        const killTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // already exited
          }
          done();
        }, 2000);
        child.once('close', () => {
          clearTimeout(killTimer);
          done();
        });
      });
    }
  }
});

test('Issue #124 AC1 (non-blocking control): ps fallback allows unrelated relative main.mjs when lsof resolves non-board cwd', () => {
  const missingProc = path.join(work, 'no-proc-124-ctrl');
  const myUid = typeof process.getuid === 'function' ? process.getuid() : 0;
  const billing = makeProject('billing-124-ctrl', 'acme-org/billing-web');
  const rt = path.join(billing, '.agents', 'coordinator', 'runtime');
  fs.writeFileSync(
    path.join(rt, 'board_ledger.jsonl'),
    [
      JSON.stringify({ ledgerFormat: 2, rows: 1, legacyImportedSlugs: [] }),
      JSON.stringify({ key: 'acme-org/orders-api#101', repoSlug: 'acme-org/orders-api', issue: 101 }),
    ].join('\n') + '\n'
  );
  const rep = board.auditProjectData(billing);
  const unrelatedDir = path.join(work, 'unrelated-control-124');
  fs.mkdirSync(unrelatedDir, { recursive: true });
  const rOk = board.removeProjectData(billing, {
    reportFingerprint: rep.reportFingerprint,
    procRoot: missingProc,
    now: fixedClock(),
    execProbe: (cmd) => {
      if (cmd === 'ps') {
        return {
          status: 0,
          stdout: [
            `${process.pid} ${myUid} node --test tests/node/audit_project_data_remove.test.mjs`,
            `41014 ${myUid} node main.mjs`,
          ].join('\n'),
          stderr: '',
        };
      }
      if (cmd === 'lsof') {
        return {
          status: 0,
          stdout: `p41014\nfcwd\nn${unrelatedDir}\n`,
          stderr: '',
        };
      }
      throw new Error(`Unexpected command: ${cmd}`);
    },
  });
  assert.equal(rOk.ok, true, JSON.stringify(rOk.errors));
});

test('Issue #124 AC2: ps denial and lsof error/denial/missing-n-line fail closed without ignoring candidate processes', () => {
  const missingProc = path.join(work, 'no-proc-124-ac2');
  const myUid = typeof process.getuid === 'function' ? process.getuid() : 0;
  const billing = makeProject('billing-124-ac2', 'acme-org/billing-web');
  const rt = path.join(billing, '.agents', 'coordinator', 'runtime');
  fs.writeFileSync(
    path.join(rt, 'board_ledger.jsonl'),
    [
      JSON.stringify({ ledgerFormat: 2, rows: 1, legacyImportedSlugs: [] }),
      JSON.stringify({ key: 'acme-org/orders-api#101', repoSlug: 'acme-org/orders-api', issue: 101 }),
    ].join('\n') + '\n'
  );
  const rep = board.auditProjectData(billing);
  const snap = snapshotTree(work, path.dirname(TEST_HOME));

  // ps denial fails closed.
  {
    const execProbe = (cmd) => {
      assert.equal(cmd, 'ps');
      return { status: 1, stdout: '', stderr: 'ps: Operation not permitted' };
    };
    const probe = board.detectRunningBoardProcesses({ procRoot: missingProc, execProbe });
    assert.equal(probe.ok, false);
    const rPsFail = board.removeProjectData(billing, {
      reportFingerprint: rep.reportFingerprint,
      procRoot: missingProc,
      execProbe,
    });
    assert.equal(rPsFail.ok, false);
    assert.deepEqual(snapshotTree(work, path.dirname(TEST_HOME)), snap);
  }

  // lsof errors/denials/missing-n-line/exit-0 error strings/unresolvable paths fail closed with cwdError.
  for (const lsofResult of [
    { error: Object.assign(new Error('spawnSync lsof EACCES'), { code: 'EACCES' }), status: null, stdout: '', stderr: '' },
    { status: 1, stdout: '', stderr: 'lsof: Operation not permitted' },
    { status: 0, stdout: 'p41011\nfcwd\n', stderr: '' },
    { status: 0, stdout: 'p41011\nfcwd\nncwd|rtd info error: Operation not permitted\n', stderr: '' },
    { status: 0, stdout: 'p41011\nfcwd\nn/proc/41011/cwd (readlink: Permission denied)\n', stderr: '' },
    { status: 0, stdout: 'p41011\nfcwd\nn/no/such/dir-124\n', stderr: '' },
    { status: 0, stdout: 'p41011\nfcwd\nn/tmp/jos\\xc3\\xa9 dir\n', stderr: '' },
  ]) {
    const execProbe = (cmd) => {
      if (cmd === 'ps') {
        return {
          status: 0,
          stdout: [
            `${process.pid} ${myUid} node --test tests/node/audit_project_data_remove.test.mjs`,
            `41011 ${myUid} node main.mjs`,
          ].join('\n'),
          stderr: '',
        };
      }
      if (cmd === 'lsof') return lsofResult;
      throw new Error(`Unexpected command: ${cmd}`);
    };
    const probe = board.detectRunningBoardProcesses({ procRoot: missingProc, execProbe });
    assert.equal(probe.ok, true);
    const proc = probe.processes.find((p) => p.pid === 41011);
    assert.ok(proc, 'expected pid 41011 from injected ps');
    assert.equal(proc.cwd, '');
    assert.ok(proc.cwdError, `Expected cwdError for lsofResult=${JSON.stringify(lsofResult)}`);

    const rFail = board.removeProjectData(billing, {
      reportFingerprint: rep.reportFingerprint,
      procRoot: missingProc,
      execProbe,
    });
    assert.equal(rFail.ok, false);
    assert.match(rFail.errors[0].message, /41011/);
    assert.deepEqual(snapshotTree(work, path.dirname(TEST_HOME)), snap);
  }
});

test('Issue #124 AC3: /var vs /private/var symlinked data dir and lsof cwd normalize via safeRealpath', () => {
  const missingProc = path.join(work, 'no-proc-124-ac3');
  const myUid = typeof process.getuid === 'function' ? process.getuid() : 0;
  const billing = makeProject('billing-124-ac3', 'acme-org/billing-web');
  const rt = path.join(billing, '.agents', 'coordinator', 'runtime');
  fs.writeFileSync(
    path.join(rt, 'board_ledger.jsonl'),
    [
      JSON.stringify({ ledgerFormat: 2, rows: 1, legacyImportedSlugs: [] }),
      JSON.stringify({ key: 'acme-org/orders-api#101', repoSlug: 'acme-org/orders-api', issue: 101 }),
    ].join('\n') + '\n'
  );
  const rep = board.auditProjectData(billing);

  const privateBase = path.join(work, 'private-var-124');
  const varAlias = path.join(work, 'var-alias-124');
  const realData = path.join(privateBase, 'data');
  const aliasData = path.join(varAlias, 'data');
  const realBoardAlias = path.join(varAlias, 'board-link');
  fs.mkdirSync(realData, { recursive: true });
  fs.symlinkSync(privateBase, varAlias);
  fs.symlinkSync(path.join(REPO_ROOT, 'sidecars', 'board'), realBoardAlias);

  const prevDataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  try {
    // Direction 1: current process uses symlink alias, board process uses realpath.
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = aliasData;
    const repAlias = board.auditProjectData(billing);
    const rAlias = board.removeProjectData(billing, {
      reportFingerprint: repAlias.reportFingerprint,
      now: fixedClock(),
      processProbe: () => ({
        ok: true,
        processes: [
          ...cleanProcesses().processes,
          {
            pid: 41013,
            uid: myUid,
            args: ['node', '/opt/other/sidecars/board/main.mjs'],
            cmdline: 'node /opt/other/sidecars/board/main.mjs',
            cwd: '/opt/other/sidecars/board',
            env: { HOME: '/tmp/other-home-124', ANTIGRAVITY_EXECUTABLE_DATA_DIR: realData },
          },
        ],
      }),
    });
    assert.equal(rAlias.ok, false);
    assert.match(rAlias.errors[0].message, /41013/);

    // Direction 2: current process uses realpath, board process uses symlink alias.
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = realData;
    const repReal = board.auditProjectData(billing);
    const rReal = board.removeProjectData(billing, {
      reportFingerprint: repReal.reportFingerprint,
      now: fixedClock(),
      processProbe: () => ({
        ok: true,
        processes: [
          ...cleanProcesses().processes,
          {
            pid: 41015,
            uid: myUid,
            args: ['node', '/opt/other/sidecars/board/main.mjs'],
            cmdline: 'node /opt/other/sidecars/board/main.mjs',
            cwd: '/opt/other/sidecars/board',
            env: { HOME: '/tmp/other-home-124', ANTIGRAVITY_EXECUTABLE_DATA_DIR: aliasData },
          },
        ],
      }),
    });
    assert.equal(rReal.ok, false);
    assert.match(rReal.errors[0].message, /41015/);
  } finally {
    if (prevDataDir === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevDataDir;
  }

  const probeAlias = board.detectRunningBoardProcesses({
    procRoot: missingProc,
    execProbe: (cmd) => {
      if (cmd === 'ps') {
        return {
          status: 0,
          stdout: [
            `${process.pid} ${myUid} node --test`,
            `41012 ${myUid} node main.mjs`,
          ].join('\n'),
          stderr: '',
        };
      }
      return {
        status: 0,
        stdout: `p41012\nfcwd\nn${realBoardAlias}\n`,
        stderr: '',
      };
    },
  });
  assert.equal(probeAlias.ok, true);
  assert.equal(
    probeAlias.processes.find((p) => p.pid === 41012).cwd,
    fs.realpathSync(path.join(REPO_ROOT, 'sidecars', 'board'))
  );
});
