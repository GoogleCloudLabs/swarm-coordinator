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

// Every command the board asks the coordinator to run must be a command the CLI has, and
// no board action may ask the coordinator to go around the Ready check.

import './_isolate.mjs';
import { BOARD_UI_FILES, readBoardBackendSource } from './_board_ui_src.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BOARD_DIR = path.join(REPO_ROOT, 'sidecars', 'board');
const COORD_CLI = path.join(REPO_ROOT, 'skills', 'coordinator', 'scripts', 'coord_cli.py');

const { executeOperatorAction } = await import(path.join(BOARD_DIR, 'main.mjs'));

function cliSubcommands() {
  const res = spawnSync('python3', [COORD_CLI, '--help'], { encoding: 'utf-8' });
  assert.equal(res.status, 0, res.stderr);
  const choices = res.stdout.replace(/\s+/g, '').match(/\{([a-z0-9,-]+)\}/);
  assert.ok(choices, 'expected the CLI help to list its subcommands');
  return new Set(choices[1].split(','));
}

// A command is the CLI script, optional global options, then the subcommand. The
// subcommand must be followed by an option, punctuation or the end of a quoted span, which
// keeps ordinary sentences that mention the script out of the result.
const COMMAND_RE =
  /(?:coord_cli\.py|\$\{BUNDLED_COORD_CLI\})["'`\\]*((?:\s+--(?:repo-dir|config-file|repo|gh-cli)(?:=|\s+)\S+)*)\s+([a-z][a-z0-9-]*)(?=\s+--|\s+<|[`"'\\,.;:)]|\s*$)/gm;

function commandsIn(text) {
  const found = [];
  for (const m of text.matchAll(COMMAND_RE)) found.push(m[2]);
  return found;
}

const SUBCOMMANDS = cliSubcommands();

test('the command pattern finds real commands and skips prose', () => {
  assert.deepEqual(commandsIn('run `coord_cli.py label-areas --json` now'), ['label-areas']);
  assert.deepEqual(
    commandsIn('python3 "/x/coord_cli.py" --repo-dir "/tmp/r" transition --issue 4'),
    ['transition']
  );
  assert.deepEqual(commandsIn('log them via coord_cli.py append-nits, then post'), ['append-nits']);
  assert.deepEqual(commandsIn('coord_cli.py not found'), []);
  assert.deepEqual(commandsIn('Asks coord_cli.py which scoped gates skip a test'), []);
});

test('every command named in the board sources is a CLI subcommand', () => {
  const unknown = [];
  let total = 0;
  const libDir = path.join(BOARD_DIR, 'lib');
  const libFiles = fs
    .readdirSync(libDir)
    .filter((name) => name.endsWith('.mjs'))
    .sort()
    .map((name) => path.join('lib', name));
  assert.ok(libFiles.length > 0, 'expected sidecars/board/lib/*.mjs files');
  for (const file of ['main.mjs', ...libFiles, ...BOARD_UI_FILES, 'demo_fixtures.mjs', 'index.html']) {
    const text = fs.readFileSync(path.join(BOARD_DIR, file), 'utf-8');
    for (const name of commandsIn(text)) {
      total += 1;
      if (!SUBCOMMANDS.has(name)) unknown.push(`${file}: ${name}`);
    }
  }
  assert.ok(total >= 8, `expected to find the board's commands, found ${total}`);
  assert.deepEqual(unknown, []);
});

// The board also runs the CLI itself, with the arguments as a list.
const DIRECT_CALL_RE = /BUNDLED_COORD_CLI,\s*'--repo-dir',\s*[A-Za-z_.]+,\s*'([a-z][a-z0-9-]*)'/g;

test('every command the board runs directly is a CLI subcommand', () => {
  const libDir = path.join(BOARD_DIR, 'lib');
  const libFiles = fs
    .readdirSync(libDir)
    .filter((name) => name.endsWith('.mjs'))
    .sort()
    .map((name) => path.join('lib', name));
  assert.ok(libFiles.length > 0, 'expected sidecars/board/lib/*.mjs files');
  const names = [];
  for (const file of ['main.mjs', ...libFiles]) {
    const text = fs.readFileSync(path.join(BOARD_DIR, file), 'utf-8');
    for (const m of text.matchAll(DIRECT_CALL_RE)) names.push(m[1]);
  }
  assert.ok(names.length >= 6, `expected the board's direct CLI calls, found ${names.length}`);
  assert.deepEqual(
    names.filter((name) => !SUBCOMMANDS.has(name)),
    []
  );
});

// These two run local commands and reach the code host. They send the coordinator no
// message, and the direct-call test above covers the commands they run.
const ACTIONS_WITHOUT_MESSAGES = new Set(['refresh', 'sync_board']);

function boardActionNames() {
  const text = readBoardBackendSource(BOARD_DIR);
  const start = text.indexOf('async function executeOperatorActionInner(');
  assert.ok(start > 0);
  const names = new Set();
  for (const m of text.slice(start).matchAll(/action === '([a-z_]+)'/g)) names.add(m[1]);
  return [...names].sort();
}

async function sendAction(body) {
  const delivered = [];
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-coord-opcmd-repo-'));
  try {
    const result = await executeOperatorAction(
      { conversationId: '11111111-2222-3333-4444-555555555555', repoDir, ...body },
      {
        snap: {
          swarm: { id: '11111111-2222-3333-4444-555555555555', mode: 'swarm' },
          repo: { repoRoot: repoDir, ghCli: 'gh', slug: 'acme-org/widget-api' },
          tickets: [
            { issue: 7, pr: { number: 12 } },
            { issue: 31, pr: { number: 31 } },
          ],
          upNext: { items: [{ issue: 7 }, { issue: 8 }] },
          daemons: [],
          workers: [],
        },
        sendToConversation: async (_cid, msg) => delivered.push(String(msg)),
      }
    );
    return { result, delivered };
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
}

test('every command a board action sends to the coordinator is a CLI subcommand', async () => {
  const actions = boardActionNames();
  assert.ok(actions.length >= 30, `expected the full action list, found ${actions.length}`);
  const unknown = [];
  let sent = 0;
  for (const action of actions) {
    if (ACTIONS_WITHOUT_MESSAGES.has(action)) continue;
    const { delivered } = await sendAction({
      action,
      issue: 7,
      prNumber: 7,
      pr: 7,
      headOid: 'abc1234',
      key: 'area::CODE_BUG',
      area: 'api',
      origin: 'CODE_BUG',
      issues: [7, 8],
      worker: 'dev-7',
      model: 'model-a',
      text: 'operator note',
      prefix: 'src/api',
      branchSlug: 'dev-7-8',
      rule: 'check the caller',
    });
    for (const msg of delivered) {
      sent += 1;
      for (const name of commandsIn(msg)) {
        if (!SUBCOMMANDS.has(name)) unknown.push(`${action}: ${name}`);
      }
    }
  }
  assert.ok(sent >= 10, `expected board actions to send messages, saw ${sent}`);
  assert.deepEqual(unknown, []);
});

test('Flip Ready asks for promote-ready and never for a direct ready flip', async () => {
  const { result, delivered } = await sendAction({ action: 'flip_ready', issue: 7, prNumber: 12 });
  assert.equal(result.ok, true);
  assert.equal(delivered.length, 1);
  const msg = delivered[0];
  assert.match(msg, /promote-ready --pr 12\b/);
  assert.match(msg, /--issue 7\b/);
  assert.doesNotMatch(msg, /\bpr ready\b/);
  assert.match(msg, /blocker/i);
  assert.deepEqual(commandsIn(msg), ['promote-ready']);
});

test('bot pull request actions record their state with the transition command', async () => {
  const headOid = '0000000000000000000000000000000000000031';
  for (const action of ['assess_bot_pr', 'approve_merge_bot_pr']) {
    const { result, delivered } = await sendAction({ action, issue: 31, prNumber: 31, headOid });
    assert.equal(result.ok, true, action);
    assert.equal(delivered.length, 1, action);
    assert.doesNotMatch(delivered[0], /record-transition/, action);
    assert.match(delivered[0], /" transition --issue 31 --event BOT_PR_/, action);
    if (action === 'assess_bot_pr') {
      // Default auto_merge: false is assess-only (no approve or merge command).
      assert.doesNotMatch(delivered[0], /pr review\b[^\n]*--approve/);
      assert.doesNotMatch(delivered[0], /\bpr merge\b/);
    } else {
      assert.match(delivered[0], new RegExp(`--match-head-commit ${headOid}\\b`));
    }
  }
  // approve_merge_bot_pr without headOid must refuse rather than emitting an unpinned merge.
  const { result: missingRes, delivered: missingDelivered } = await sendAction({
    action: 'approve_merge_bot_pr',
    issue: 31,
    prNumber: 31,
  });
  assert.equal(missingRes.ok, false);
  assert.equal(missingDelivered.length, 0);

  // The assessment can answer "assess again later". The coordinator must be told what
  // that means, or the pull request would sit in the "assessing" state.
  const { delivered } = await sendAction({ action: 'assess_bot_pr', issue: 31, prNumber: 31 });
  assert.match(delivered[0], /ASSESS_AGAIN_LATER/);
  assert.match(delivered[0], /exit code 3/);
});
