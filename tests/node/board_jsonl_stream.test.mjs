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
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const MAIN_MJS = path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs');
const DISCOVERY_MJS = path.join(REPO_ROOT, 'sidecars', 'board', 'lib', 'discovery.mjs');
const RUNTIME_MJS = path.join(REPO_ROOT, 'sidecars', 'board', 'lib', 'runtime.mjs');

const board = await import(MAIN_MJS);
const discovery = await import(DISCOVERY_MJS);
const runtime = await import(RUNTIME_MJS);

const {
  buildFullState,
  createConversationLookup,
  getDataWarnings,
  invalidateStateSnapshotCache,
  listSwarms,
  readHumanEscapes,
} = board;
const { fileCache, invalidateDiscoveryCaches, parseBoardJsonlFile } = discovery;
const { MAX_JSON_LINE_BYTES, clearDataWarning } = runtime;

let nextSeq = 1;
function uniqueId() {
  const n = nextSeq++;
  return `b0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

function tmpDir(t, prefix = 'coord-158-') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeGitProject(dir, slug) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['remote', 'add', 'origin', `https://code.example.test/${slug}.git`], {
    cwd: dir,
  });
  fs.mkdirSync(path.join(dir, '.agents', 'coordinator', 'runtime'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.agents', 'coordinator', 'coordinator.json'), '{}\n');
  return fs.realpathSync(dir);
}

function writeLargeBoardJsonl(boardPath, projDir, targetBytes = Math.floor(8.5 * 1024 * 1024)) {
  const pad = 'x'.repeat(16 * 1024);
  const now = '2026-12-04T12:00:00Z';
  const lines = [
    JSON.stringify({
      seq: 1,
      ts: now,
      agent: 'coordinator',
      kind: 'brief',
      text: `@dev-158 [#158] Stream board.jsonl\nWORKSPACE_PATH: ${projDir}`,
    }),
  ];
  let totalBytes = Buffer.byteLength(`${lines[0]}\n`, 'utf-8');
  let seq = 2;
  while (totalBytes < targetBytes) {
    const line = JSON.stringify({
      seq,
      ts: now,
      agent: 'dev-158',
      text: `Wave status #158 step ${seq} ${pad}`,
    });
    lines.push(line);
    totalBytes += Buffer.byteLength(`${line}\n`, 'utf-8');
    seq += 1;
  }
  lines.push(
    JSON.stringify({
      seq,
      ts: now,
      agent: 'dev-158',
      text: `@coordinator [done] #158 final message ${seq}`,
    })
  );
  fs.writeFileSync(boardPath, `${lines.join('\n')}\n`);
  return seq;
}

function emptyLookup() {
  return createConversationLookup({
    fetchMetadata: async () => {
      throw new Error('no host metadata in test');
    },
  });
}

test('AC1: >8 MiB board.jsonl parses all entries via parseBoardJsonlFile, listSwarms, and buildFullState without too_large warning', (t) => {
  const root = tmpDir(t);
  const projDir = makeGitProject(path.join(root, 'repo'), 'acme-org/large-board');
  const appData = path.join(root, 'appdata');
  const swarmId = uniqueId();
  const sdir = path.join(appData, 'brain', swarmId, '.system_generated', 'swarm');
  fs.mkdirSync(sdir, { recursive: true });
  fs.writeFileSync(
    path.join(sdir, 'members.json'),
    JSON.stringify({
      title: 'Large Board Swarm',
      members: {
        coordinator: { conversation_id: swarmId, role: 'coordinator', killed: false, wake_mode: 'working' },
        'dev-158': {
          conversation_id: uniqueId(),
          role: 'worker',
          killed: false,
          wake_mode: 'working',
        },
      },
    })
  );
  const boardPath = path.join(sdir, 'board.jsonl');
  t.after(() => clearDataWarning(boardPath));
  const totalCount = writeLargeBoardJsonl(boardPath, projDir);
  assert.ok(fs.statSync(boardPath).size > 8.5 * 1024 * 1024);

  const parsed = parseBoardJsonlFile(boardPath);
  assert.equal(parsed.length, totalCount);
  assert.equal(parsed[0].seq, 1);
  assert.equal(parsed.at(-1).seq, totalCount);
  assert.deepEqual(
    getDataWarnings(projDir).filter((w) => w.file === boardPath),
    []
  );

  invalidateDiscoveryCaches();
  const swarms = listSwarms('', projDir, { appDataDirs: [appData] });
  const found = swarms.find((s) => s.id === swarmId);
  assert.ok(found, 'swarm with >8 MiB board.jsonl must appear in listSwarms');
  assert.equal(found.repoRoot, projDir);
  assert.equal(found.isLive, true);

  invalidateStateSnapshotCache();
  const snap = buildFullState(
    { requestedSwarmId: swarmId, explicitRepoDir: projDir },
    null,
    { appDataDirs: [appData], convLookup: emptyLookup(), noRefresh: true }
  );
  assert.equal(snap.swarm?.id, swarmId);
  assert.equal(snap.swarm?.totalMessages, totalCount);
  assert.ok(snap.tickets.some((tk) => tk.issue === 158));
  assert.equal(
    snap.dataWarnings.some((w) => w.kind === 'too_large' && w.file === boardPath),
    false
  );
});

test('AC2: unchanged polls return cached messages without re-reading or storing raw board text in fileCache', (t) => {
  const root = tmpDir(t);
  const projDir = makeGitProject(path.join(root, 'repo'), 'acme-org/cache-board');
  const boardPath = path.join(root, 'board.jsonl');
  t.after(() => clearDataWarning(boardPath));
  const totalCount = writeLargeBoardJsonl(boardPath, projDir);

  const first = parseBoardJsonlFile(boardPath);
  assert.equal(first.length, totalCount);
  assert.equal(fileCache.has(boardPath), false, 'raw >8 MiB board.jsonl string must not be kept in fileCache');

  const smallPath = path.join(root, 'small-board.jsonl');
  t.after(() => clearDataWarning(smallPath));
  fs.writeFileSync(
    smallPath,
    `${JSON.stringify({ seq: 1, agent: 'coordinator', text: 'one' })}\n${JSON.stringify({ seq: 2, agent: 'dev-1', text: 'two' })}\n`
  );
  const smallFirst = parseBoardJsonlFile(smallPath);
  assert.equal(smallFirst.length, 2);
  assert.equal(fileCache.has(smallPath), false, 'parseBoardJsonlFile must not keep raw string in fileCache');

  const second = parseBoardJsonlFile(boardPath);
  assert.strictEqual(second, first, 'unchanged poll must return the cached message array');

  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    fs.chmodSync(boardPath, 0o000);
    t.after(() => {
      if (fs.existsSync(boardPath)) fs.chmodSync(boardPath, 0o644);
    });
    const zeroReadHit = parseBoardJsonlFile(boardPath);
    assert.strictEqual(zeroReadHit, first, 'unchanged metadata cache hit must not re-open/read file');
    assert.deepEqual(
      getDataWarnings(projDir).filter((w) => w.file === boardPath),
      []
    );
    fs.chmodSync(boardPath, 0o644);
  }
});

test('AC3: incremental append reads new lines and commits trailing partial lines cleanly without duplication', (t) => {
  const root = tmpDir(t);
  const projDir = makeGitProject(path.join(root, 'repo'), 'acme-org/append-board');
  const boardPath = path.join(root, 'board.jsonl');
  t.after(() => clearDataWarning(boardPath));
  const totalCount = writeLargeBoardJsonl(boardPath, projDir);

  // Append a partial line without newline.
  fs.appendFileSync(boardPath, '{"seq":99998,"agent":"dev-158","text":"in-');
  const first = parseBoardJsonlFile(boardPath);
  assert.equal(first.length, totalCount);
  assert.equal(first.at(-1).seq, totalCount);

  // Complete the partial line and add another line.
  fs.appendFileSync(
    boardPath,
    'progress"}\n{"seq":99999,"agent":"coordinator","text":"complete"}\n'
  );
  const second = parseBoardJsonlFile(boardPath);
  assert.equal(second.length, totalCount + 2);
  assert.equal(second.at(-2).seq, 99998);
  assert.equal(second.at(-2).text, 'in-progress');
  assert.equal(second.at(-1).seq, 99999);
  assert.equal(second.at(-1).text, 'complete');

  // Final valid line written without trailing newline must not duplicate when newline + next line arrive.
  const noNlPath = path.join(root, 'no-trailing-nl.jsonl');
  t.after(() => clearDataWarning(noNlPath));
  fs.writeFileSync(
    noNlPath,
    `${JSON.stringify({ seq: 1, text: 'a' })}\n${JSON.stringify({ seq: 2, text: 'b' })}`
  );
  assert.deepEqual(
    parseBoardJsonlFile(noNlPath).map((m) => m.seq),
    [1, 2]
  );
  fs.appendFileSync(noNlPath, `\n${JSON.stringify({ seq: 3, text: 'c' })}\n`);
  assert.deepEqual(
    parseBoardJsonlFile(noNlPath).map((m) => m.seq),
    [1, 2, 3]
  );
});

test('AC4: shrinking, inode rotation, same-size mtime change, and in-place larger replacement reset cache cleanly', (t) => {
  const root = tmpDir(t);
  const projDir = makeGitProject(path.join(root, 'repo'), 'acme-org/reset-board');
  const boardPath = path.join(root, 'board.jsonl');
  t.after(() => clearDataWarning(boardPath));

  // 1. Large >8 MiB file truncated down to 2 entries.
  const totalCount = writeLargeBoardJsonl(boardPath, projDir);
  assert.equal(parseBoardJsonlFile(boardPath).length, totalCount);
  fs.writeFileSync(
    boardPath,
    `${JSON.stringify({ seq: 10, text: 'reset-1' })}\n${JSON.stringify({ seq: 11, text: 'reset-2' })}\n`
  );
  assert.deepEqual(
    parseBoardJsonlFile(boardPath).map((m) => m.seq),
    [10, 11]
  );

  // 2. Atomic rename (inode change) with different entries.
  const rotatedTmp = path.join(root, 'board.jsonl.next');
  fs.writeFileSync(
    rotatedTmp,
    `${JSON.stringify({ seq: 20, text: 'rot-1' })}\n${JSON.stringify({ seq: 21, text: 'rot-2' })}\n${JSON.stringify({ seq: 22, text: 'rot-3' })}\n`
  );
  fs.renameSync(rotatedTmp, boardPath);
  assert.deepEqual(
    parseBoardJsonlFile(boardPath).map((m) => m.seq),
    [20, 21, 22]
  );

  // 3. Same size and same inode, different mtimeMs.
  const lineA = `${JSON.stringify({ seq: 30, agent: 'a', text: 'alpha' })}\n`;
  const lineB = `${JSON.stringify({ seq: 31, agent: 'b', text: 'bravo' })}\n`;
  assert.equal(Buffer.byteLength(lineA), Buffer.byteLength(lineB));
  const t0 = new Date('2026-12-04T12:00:00Z');
  const t1 = new Date('2026-12-04T12:00:10Z');
  fs.writeFileSync(boardPath, lineA);
  fs.utimesSync(boardPath, t0, t0);
  assert.deepEqual(
    parseBoardJsonlFile(boardPath).map((m) => m.seq),
    [30]
  );
  fs.writeFileSync(boardPath, lineB);
  fs.utimesSync(boardPath, t1, t1);
  assert.deepEqual(
    parseBoardJsonlFile(boardPath).map((m) => m.seq),
    [31]
  );

  // 4. In-place rewrite to a larger file with changed prefix (same inode).
  fs.writeFileSync(boardPath, `${JSON.stringify({ seq: 40, text: 'short' })}\n`);
  assert.deepEqual(
    parseBoardJsonlFile(boardPath).map((m) => m.seq),
    [40]
  );
  fs.writeFileSync(
    boardPath,
    `${JSON.stringify({ seq: 41, text: 'replaced with much longer first line' })}\n${JSON.stringify({ seq: 42, text: 'second' })}\n`
  );
  assert.deepEqual(
    parseBoardJsonlFile(boardPath).map((m) => m.seq),
    [41, 42]
  );
});

test('AC5: blank, malformed, non-object, non-numeric-seq, and >MAX_JSON_LINE_BYTES lines are skipped across chunk edges', (t) => {
  const root = tmpDir(t);
  const boardPath = path.join(root, 'mixed-board.jsonl');
  t.after(() => clearDataWarning(boardPath));

  const bigLine = JSON.stringify({ seq: 99, text: 'z'.repeat(MAX_JSON_LINE_BYTES + 128) });
  // Build valid lines after bigLine totaling >2.5 MiB so multiple 256 KiB and 1 MiB chunk edges are crossed.
  const makePostBigLines = (startSeq, chunkCount = 7) => {
    const out = [];
    const pad = 'p'.repeat(400 * 1024);
    for (let i = 0; i < chunkCount; i++) {
      out.push(
        JSON.stringify({
          seq: startSeq + i,
          text: `${pad}☕${pad.slice(0, 1024)}-${startSeq + i}`,
        })
      );
    }
    return out;
  };
  const postInitial = makePostBigLines(4, 7);
  const initialPrefixLines = [
    '',
    '   ',
    JSON.stringify({ seq: 1, text: 'Añadir café ☕ 数据库' }),
    '{"seq": 2, broken json',
    '[1, 2, 3]',
    '"just-a-string"',
    JSON.stringify({ seq: '3', text: 'string-seq-ignored' }),
    JSON.stringify({ text: 'missing-seq-ignored' }),
    bigLine,
  ];
  const prefixBytes = Buffer.byteLength(`${initialPrefixLines.join('\n')}\n`, 'utf-8');
  let offset = prefixBytes;
  let crossed1MiB = false;
  for (const l of postInitial) {
    const lineBytes = Buffer.byteLength(`${l}\n`, 'utf-8');
    if (Math.floor(offset / (1024 * 1024)) !== Math.floor((offset + lineBytes - 1) / (1024 * 1024))) {
      crossed1MiB = true;
    }
    offset += lineBytes;
  }
  assert.ok(crossed1MiB, 'initial post-oversize valid lines must span a 1 MiB boundary');

  fs.writeFileSync(boardPath, `${[...initialPrefixLines, ...postInitial].join('\n')}\n`);
  const parsedInitial = parseBoardJsonlFile(boardPath);
  assert.deepEqual(
    parsedInitial.map((m) => m.seq),
    [1, 4, 5, 6, 7, 8, 9, 10]
  );
  assert.equal(parsedInitial[0].text, 'Añadir café ☕ 数据库');
  assert.ok(parsedInitial[1].text.includes('☕'));

  // Exercise the incremental append path with another >MAX_JSON_LINE_BYTES line + >2.5 MiB valid lines crossing chunks.
  const preAppendSize = fs.statSync(boardPath).size;
  const postAppend = makePostBigLines(11, 7);
  const appendPrefix = ['', '{"bad":', bigLine];
  let relOffset = Buffer.byteLength(`${appendPrefix.join('\n')}\n`, 'utf-8');
  let appendCrossed1MiB = false;
  let absCrossed1MiB = false;
  for (const l of postAppend) {
    const lineBytes = Buffer.byteLength(`${l}\n`, 'utf-8');
    if (Math.floor(relOffset / (1024 * 1024)) !== Math.floor((relOffset + lineBytes - 1) / (1024 * 1024))) {
      appendCrossed1MiB = true;
    }
    const absStart = preAppendSize + relOffset;
    if (Math.floor(absStart / (1024 * 1024)) !== Math.floor((absStart + lineBytes - 1) / (1024 * 1024))) {
      absCrossed1MiB = true;
    }
    relOffset += lineBytes;
  }
  assert.ok(appendCrossed1MiB, 'appended post-oversize valid lines must span a 1 MiB boundary from append start');
  assert.ok(absCrossed1MiB, 'appended post-oversize valid lines must span a 1 MiB boundary from file start');

  fs.appendFileSync(boardPath, `${[...appendPrefix, ...postAppend].join('\n')}\n`);
  assert.deepEqual(
    parseBoardJsonlFile(boardPath).map((m) => m.seq),
    [1, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17]
  );
});

test('AC6: missing board.jsonl stays silent; unreadable directory, symlink loop, and broken symlink warn and clear on recovery', (t) => {
  const root = tmpDir(t);
  const projDir = makeGitProject(path.join(root, 'repo'), 'acme-org/warn-board');
  const boardPath = path.join(root, 'board.jsonl');
  t.after(() => clearDataWarning(boardPath));

  // Missing path: silent [].
  assert.deepEqual(parseBoardJsonlFile(boardPath), []);
  assert.deepEqual(
    getDataWarnings(projDir).filter((w) => w.file === boardPath),
    []
  );

  // Directory at boardPath: [] + unreadable warning.
  fs.mkdirSync(boardPath);
  fs.writeFileSync(path.join(boardPath, 'x'), 'x');
  assert.deepEqual(parseBoardJsonlFile(boardPath), []);
  let warnings = getDataWarnings(projDir).filter((w) => w.file === boardPath);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].kind, 'unreadable');
  assert.match(warnings[0].message, /board\.jsonl/);

  // Readable >8 MiB file restores entries and clears warning.
  fs.rmSync(boardPath, { recursive: true });
  const totalCount = writeLargeBoardJsonl(boardPath, projDir);
  assert.equal(parseBoardJsonlFile(boardPath).length, totalCount);
  assert.deepEqual(
    getDataWarnings(projDir).filter((w) => w.file === boardPath),
    []
  );

  // Symlink loop after valid cache: must not return stale entries and must raise unreadable warning.
  fs.rmSync(boardPath);
  fs.symlinkSync(boardPath, boardPath);
  assert.deepEqual(parseBoardJsonlFile(boardPath), []);
  warnings = getDataWarnings(projDir).filter((w) => w.file === boardPath);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].kind, 'unreadable');

  // Recover, then replace with a dangling broken symlink.
  fs.rmSync(boardPath);
  fs.writeFileSync(boardPath, `${JSON.stringify({ seq: 1, text: 'ok' })}\n`);
  assert.equal(parseBoardJsonlFile(boardPath).length, 1);
  assert.deepEqual(
    getDataWarnings(projDir).filter((w) => w.file === boardPath),
    []
  );

  fs.rmSync(boardPath);
  fs.symlinkSync(path.join(root, 'does-not-exist.jsonl'), boardPath);
  assert.deepEqual(parseBoardJsonlFile(boardPath), []);
  warnings = getDataWarnings(projDir).filter((w) => w.file === boardPath);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].kind, 'unreadable');

  // Remove broken symlink: missing path clears warning cleanly.
  fs.rmSync(boardPath);
  assert.deepEqual(parseBoardJsonlFile(boardPath), []);
  assert.deepEqual(
    getDataWarnings(projDir).filter((w) => w.file === boardPath),
    []
  );

  // Valid cached parse followed by file deletion must return [] (never stale cache) with no warning.
  fs.writeFileSync(boardPath, `${JSON.stringify({ seq: 77, text: 'before-delete' })}\n`);
  assert.deepEqual(
    parseBoardJsonlFile(boardPath).map((m) => m.seq),
    [77]
  );
  fs.rmSync(boardPath);
  assert.deepEqual(parseBoardJsonlFile(boardPath), []);
  assert.deepEqual(
    getDataWarnings(projDir).filter((w) => w.file === boardPath),
    []
  );
});

test('AC7: readCached preserves its default 8 MiB too_large warning for other runtime files', (t) => {
  const root = tmpDir(t);
  const projDir = makeGitProject(path.join(root, 'repo'), 'acme-org/escapes-cap');
  const escapesPath = path.join(projDir, '.agents', 'coordinator', 'runtime', 'human_escapes.jsonl');
  t.after(() => clearDataWarning(escapesPath));
  const row = `${JSON.stringify({ pr: 5, repo_slug: 'acme-org/escapes-cap', ts: '2026-12-04T12:00:00Z' })}\n`;
  fs.writeFileSync(escapesPath, row + ' '.repeat(8 * 1024 * 1024));
  assert.deepEqual(readHumanEscapes(projDir, 'acme-org/escapes-cap'), []);
  const warnings = getDataWarnings(projDir).filter((w) => w.file === escapesPath);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].kind, 'too_large');
  assert.match(warnings[0].message, /8 MiB/);
});

test('B1 regression: file growth between stat and read on full read never duplicates seqs', (t) => {
  const root = tmpDir(t);
  const realStatSync = fs.statSync;
  const realFstatSync = fs.fstatSync;
  t.after(() => {
    fs.statSync = realStatSync;
    fs.fstatSync = realFstatSync;
    syncBuiltinESMExports();
  });

  // Scenario A: complete lines grow right after statSync returns (before open/read), then another append.
  const boardA = path.join(root, 'race-complete.jsonl');
  t.after(() => clearDataWarning(boardA));
  fs.writeFileSync(
    boardA,
    [1, 2, 3].map((seq) => JSON.stringify({ seq, text: `msg-${seq}` })).join('\n') + '\n'
  );
  let hookedA = false;
  fs.statSync = function patchedStatSync(p, opts) {
    const res = realStatSync.call(this, p, opts);
    if (!hookedA && p === boardA) {
      hookedA = true;
      fs.appendFileSync(boardA, `${JSON.stringify({ seq: 4, text: 'msg-4' })}\n`);
    }
    return res;
  };
  syncBuiltinESMExports();
  const call1A = parseBoardJsonlFile(boardA).map((m) => m.seq);
  fs.statSync = realStatSync;
  syncBuiltinESMExports();
  assert.ok(hookedA);
  assert.ok(call1A.length >= 3);
  fs.appendFileSync(boardA, `${JSON.stringify({ seq: 5, text: 'msg-5' })}\n`);
  assert.deepEqual(
    parseBoardJsonlFile(boardA).map((m) => m.seq),
    [1, 2, 3, 4, 5]
  );

  // Scenario B: torn tail grows right after fstatSync returns (during bounded full read), then another append.
  const boardB = path.join(root, 'race-torn.jsonl');
  t.after(() => clearDataWarning(boardB));
  fs.writeFileSync(boardB, `${JSON.stringify({ seq: 10, text: 'msg-10' })}\n{"seq":11,"text":"ha`);
  let hookedB = false;
  fs.fstatSync = function patchedFstatSync(fd, opts) {
    const res = realFstatSync.call(this, fd, opts);
    if (!hookedB && res.isFile()) {
      hookedB = true;
      fs.appendFileSync(boardB, `lf"}\n${JSON.stringify({ seq: 12, text: 'msg-12' })}\n`);
    }
    return res;
  };
  syncBuiltinESMExports();
  const call1B = parseBoardJsonlFile(boardB).map((m) => m.seq);
  fs.fstatSync = realFstatSync;
  syncBuiltinESMExports();
  assert.ok(hookedB);
  assert.deepEqual(call1B, [10]);
  fs.appendFileSync(boardB, `${JSON.stringify({ seq: 13, text: 'msg-13' })}\n`);
  assert.deepEqual(
    parseBoardJsonlFile(boardB).map((m) => m.seq),
    [10, 11, 12, 13]
  );
});
