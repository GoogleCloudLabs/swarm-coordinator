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

// Tests for Issue #70: detecting workers stuck in swarm_wait after background
// commands, exposing card/worker state, rendering the notice, and nudging.

import './_isolate.mjs';
import { readBoardUiSource } from './_board_ui_src.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const MAIN_MJS = path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs');

const { buildBoardHtml, buildFullState, executeOperatorAction, summarizeTranscriptSteps } =
  await import(MAIN_MJS);

const NOW_MS = Date.parse('2026-11-29T05:50:00Z');
const TASK_1 = '00000000-0000-0000-0000-000000000001/task-113';
const TASK_2 = '00000000-0000-0000-0000-000000000001/task-114';
const TASK_OTHER = '00000000-0000-0000-0000-000000000001/task-999';

function extractFn(src, name) {
  const sig = `function ${name}(`;
  const start = src.indexOf(sig);
  assert.ok(start >= 0, `Expected ${name} in board UI source`);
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

function makeStalledSummary() {
  return summarizeTranscriptSteps(
    [
      {
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [
          { name: 'run_command', args: { CommandLine: 'pytest -q', WaitMsBeforeAsync: 500 } },
        ],
      },
      {
        step_index: 5,
        type: 'GENERIC',
        status: 'RUNNING',
        content: `Tool is running as a background task with task id: ${TASK_1}`,
      },
      {
        step_index: 6,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'swarm_wait', args: { since: 40 } }],
      },
      {
        step_index: 7,
        type: 'GENERIC',
        status: 'DONE',
        content: 'Waiting for a message that calls on you by name, or on @all, posted after #40.',
      },
    ],
    NOW_MS
  );
}

function makeNormalWaitingSummary() {
  return summarizeTranscriptSteps(
    [
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [
          { name: 'post_message', args: { text: '[#71] @coordinator DRAFT_PR_OPEN #99' } },
          { name: 'swarm_wait', args: { since: 41 } },
        ],
      },
      {
        step_index: 3,
        type: 'GENERIC',
        status: 'DONE',
        content: '{"status":"posted","seq":42}',
      },
      {
        step_index: 4,
        type: 'GENERIC',
        status: 'DONE',
        content: 'Waiting for a message that calls on you by name, or on @all, posted after #41.',
      },
    ],
    NOW_MS
  );
}

function makeActiveWorkingSummary() {
  return summarizeTranscriptSteps(
    [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [
          { name: 'run_command', args: { CommandLine: 'node test.mjs', WaitMsBeforeAsync: 500 } },
        ],
      },
      {
        step_index: 2,
        type: 'GENERIC',
        status: 'RUNNING',
        content: `Tool is running as a background task with task id: ${TASK_1}`,
      },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'read_file', args: { Path: '/tmp/foo.mjs' } }],
      },
    ],
    NOW_MS
  );
}

function buildStateFixture() {
  const swarmId = '11111111-1111-4111-8111-000000000001';
  const adv70Conv = '22222222-2222-4222-8222-000000000070';
  const dev70Conv = '22222222-2222-4222-8222-000000000071';
  const dev71Conv = '22222222-2222-4222-8222-000000000072';
  const dev72Conv = '22222222-2222-4222-8222-000000000073';

  const snap = buildFullState(
    {},
    {
      nowMs: NOW_MS,
      swarm: {
        id: swarmId,
        isLocalBoard: false,
        title: 'Wave 70',
        members: {
          coordinator: {
            conversation_id: swarmId,
            role: 'coordinator',
            model: 'pro-model',
            killed: false,
          },
          // dev-70 precedes adv-rev-70 so activeWorker selection is discriminating.
          'dev-70': {
            conversation_id: dev70Conv,
            role: 'dev',
            model: 'pro-model',
            killed: false,
            tr: makeNormalWaitingSummary(),
          },
          'adv-rev-70': {
            conversation_id: adv70Conv,
            role: 'adv-rev',
            model: 'other-model',
            killed: false,
            tr: makeStalledSummary(),
          },
          'dev-71': {
            conversation_id: dev71Conv,
            role: 'dev',
            model: 'pro-model',
            killed: false,
            tr: makeNormalWaitingSummary(),
          },
          'dev-72': {
            conversation_id: dev72Conv,
            role: 'dev',
            model: 'pro-model',
            killed: false,
            tr: makeActiveWorkingSummary(),
          },
        },
      },
      repo: {
        repoSlug: 'acme-org/widget-api',
        webBaseUrl: 'https://github.com/acme-org/widget-api',
        mergedRetentionHours: 24,
        settleSeconds: 300,
      },
      boardMsgs: [],
      transitions: [
        { seq: 1, ts: '2026-11-29T05:30:00Z', issue: 70, pr: 170, event: 'DRAFT_PR_OPEN', agent: 'dev-70' },
        { seq: 2, ts: '2026-11-29T05:31:00Z', issue: 71, pr: 171, event: 'DRAFT_PR_OPEN', agent: 'dev-71' },
        { seq: 3, ts: '2026-11-29T05:32:00Z', issue: 72, event: 'PLAN_APPROVED', agent: 'coordinator' },
      ],
      issues: {
        70: { number: 70, title: 'Fix wait deadlock', state: 'OPEN', labels: [] },
        71: { number: 71, title: 'Normal waiting ticket', state: 'OPEN', labels: [] },
        72: { number: 72, title: 'Normal working ticket', state: 'OPEN', labels: [] },
      },
      prs: [],
      prsUpdatedAt: NOW_MS,
    },
    { nowMs: NOW_MS }
  );

  return { snap, swarmId, adv70Conv };
}

test('transcript: flags swarm_wait after background run_command with <uuid>/task-<N> and unrelated board notice', () => {
  const tr = summarizeTranscriptSteps(
    [
      {
        step_index: 10,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'pytest -q', WaitMsBeforeAsync: 500 } }],
      },
      {
        step_index: 11,
        type: 'GENERIC',
        status: 'RUNNING',
        content: `Created At: 2026-11-29T05:40:00Z\nTool is running as a background task with task id: ${TASK_1}\n`,
      },
      {
        step_index: 12,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'read_file', args: { Path: '/tmp/repo/app.py' } }],
      },
      { step_index: 13, type: 'GENERIC', status: 'DONE', content: 'def run(): pass' },
      {
        step_index: 14,
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: '<SYSTEM_MESSAGE>[Message] sender=system content=[swarm] new board message #12</SYSTEM_MESSAGE>',
      },
      {
        step_index: 15,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'swarm_wait', args: { since: 12 } }],
      },
      {
        step_index: 16,
        type: 'GENERIC',
        status: 'DONE',
        content: 'Waiting for a message that calls on you by name, or on @all, posted after #12.',
      },
    ],
    NOW_MS
  );
  assert.equal(tr.runState, 'waiting');
  assert.equal(tr.parkedInSwarmWait, true);
  assert.equal(tr.swarmWaitBgStalled, true);
});

test('transcript: flags swarm_wait after run_command still at status RUNNING', () => {
  const tr = summarizeTranscriptSteps(
    [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test', WaitMsBeforeAsync: 500 } }],
      },
      { step_index: 2, type: 'TOOL_RESPONSE', status: 'RUNNING', content: 'running...' },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'swarm_wait', args: { since: 5 } }],
      },
      {
        step_index: 4,
        type: 'TOOL_RESPONSE',
        status: 'DONE',
        content: 'Waiting for any message posted after #5.',
      },
    ],
    NOW_MS
  );
  assert.equal(tr.swarmWaitBgStalled, true);
});

test('transcript: flags when first of two background tasks finishes but second stays pending', () => {
  const tr = summarizeTranscriptSteps(
    [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'pytest a', WaitMsBeforeAsync: 500 } }],
      },
      {
        step_index: 2,
        type: 'GENERIC',
        status: 'RUNNING',
        content: `Tool is running as a background task with task id: ${TASK_1}`,
      },
      {
        step_index: 3,
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: `<SYSTEM_MESSAGE>[Message] sender=${TASK_1} content=Task id "${TASK_1}" finished with result: ok</SYSTEM_MESSAGE>`,
      },
      {
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'pytest b', WaitMsBeforeAsync: 500 } }],
      },
      {
        step_index: 5,
        type: 'GENERIC',
        status: 'RUNNING',
        content: `Tool is running as a background task with task id: ${TASK_2}`,
      },
      {
        step_index: 6,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'swarm_wait', args: { since: 10 } }],
      },
      {
        step_index: 7,
        type: 'GENERIC',
        status: 'DONE',
        content: 'Waiting for a message that calls on you by name, or on @all, posted after #10.',
      },
    ],
    NOW_MS
  );
  assert.equal(tr.swarmWaitBgStalled, true);
});

test('transcript: completion SYSTEM_MESSAGE for a different task id does not clear pending task', () => {
  const task12 = '00000000-0000-0000-0000-000000000001/task-12';
  const task120 = '00000000-0000-0000-0000-000000000001/task-120';
  const tr = summarizeTranscriptSteps(
    [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'pytest b', WaitMsBeforeAsync: 500 } }],
      },
      {
        step_index: 2,
        type: 'GENERIC',
        status: 'RUNNING',
        content: `Tool is running as a background task with task id: ${TASK_2}`,
      },
      {
        step_index: 3,
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: `<SYSTEM_MESSAGE>[Message] sender=${TASK_OTHER} content=Task id "${TASK_OTHER}" finished with result: ok</SYSTEM_MESSAGE>`,
      },
      {
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'swarm_wait', args: { since: 10 } }],
      },
      {
        step_index: 5,
        type: 'GENERIC',
        status: 'DONE',
        content: 'Waiting for a message that calls on you by name, or on @all, posted after #10.',
      },
    ],
    NOW_MS
  );
  assert.equal(tr.swarmWaitBgStalled, true);

  // Prefix collision: task-120 finishing must NOT clear pending task-12.
  const prefixTr = summarizeTranscriptSteps(
    [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'pytest c', WaitMsBeforeAsync: 500 } }],
      },
      {
        step_index: 2,
        type: 'GENERIC',
        status: 'RUNNING',
        content: `Tool is running as a background task with task id: ${task12}`,
      },
      {
        step_index: 3,
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: `<SYSTEM_MESSAGE>[Message] sender=${task120} content=Task id "${task120}" finished with result: ok</SYSTEM_MESSAGE>`,
      },
      {
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'swarm_wait', args: { since: 11 } }],
      },
      {
        step_index: 5,
        type: 'GENERIC',
        status: 'DONE',
        content: 'Waiting for a message that calls on you by name, or on @all, posted after #11.',
      },
    ],
    NOW_MS
  );
  assert.equal(prefixTr.swarmWaitBgStalled, true);
});

test('transcript: does NOT flag finished foreground command whose output quotes background task text', () => {
  const tr = summarizeTranscriptSteps(
    [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'grep -n "background task" transcript.jsonl' } }],
      },
      {
        step_index: 2,
        type: 'GENERIC',
        status: 'DONE',
        content: `Created At: 2026-11-29T05:40:00Z\nCompleted At: 2026-11-29T05:40:01Z\nCommand exited with code 0.\n\nCommand output:\n11:Tool is running as a background task with task id: ${TASK_1}`,
      },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'swarm_wait', args: { since: 12 } }],
      },
      {
        step_index: 4,
        type: 'GENERIC',
        status: 'DONE',
        content: 'Waiting for a message that calls on you by name, or on @all, posted after #12.',
      },
    ],
    NOW_MS
  );
  assert.equal(tr.parkedInSwarmWait, true);
  assert.equal(tr.swarmWaitBgStalled, false);
});

test('transcript: does NOT flag when post_message ran before swarm_wait', () => {
  const tr = summarizeTranscriptSteps(
    [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'pytest', WaitMsBeforeAsync: 500 } }],
      },
      {
        step_index: 2,
        type: 'GENERIC',
        status: 'RUNNING',
        content: `Tool is running as a background task with task id: ${TASK_1}`,
      },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'post_message', args: { text: '@coordinator ADV_REVIEW_CLEAN' } }],
      },
      { step_index: 4, type: 'GENERIC', status: 'DONE', content: '{"status":"posted","seq":20}' },
      {
        step_index: 5,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'swarm_wait', args: { since: 20 } }],
      },
      {
        step_index: 6,
        type: 'GENERIC',
        status: 'DONE',
        content: 'Waiting for a message that calls on you by name, or on @all, posted after #20.',
      },
    ],
    NOW_MS
  );
  assert.equal(tr.parkedInSwarmWait, true);
  assert.equal(tr.swarmWaitBgStalled, false);
});

test('transcript: does NOT flag when post_message and swarm_wait are in the same final turn', () => {
  const tr = makeNormalWaitingSummary();
  const sameTurnAfterBg = summarizeTranscriptSteps(
    [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'pytest', WaitMsBeforeAsync: 500 } }],
      },
      {
        step_index: 2,
        type: 'GENERIC',
        status: 'RUNNING',
        content: `Tool is running as a background task with task id: ${TASK_1}`,
      },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [
          { name: 'post_message', args: { text: '@coordinator [done] Complete' } },
          { name: 'swarm_wait', args: { since: 21 } },
        ],
      },
      { step_index: 4, type: 'GENERIC', status: 'DONE', content: '{"status":"posted","seq":22}' },
      {
        step_index: 5,
        type: 'GENERIC',
        status: 'DONE',
        content: 'Waiting for a message that calls on you by name, or on @all, posted after #21.',
      },
    ],
    NOW_MS
  );
  assert.equal(tr.swarmWaitBgStalled, false);
  assert.equal(sameTurnAfterBg.parkedInSwarmWait, true);
  assert.equal(sameTurnAfterBg.swarmWaitBgStalled, false);
});

test('transcript: does NOT flag when coord_cli.py board --post ran after background task', () => {
  const tr = summarizeTranscriptSteps(
    [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'pytest', WaitMsBeforeAsync: 500 } }],
      },
      {
        step_index: 2,
        type: 'GENERIC',
        status: 'RUNNING',
        content: `Tool is running as a background task with task id: ${TASK_1}`,
      },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [
          {
            name: 'run_command',
            args: { CommandLine: 'python3 coord_cli.py board --post --issue 70 --message "done"' },
          },
        ],
      },
      { step_index: 4, type: 'GENERIC', status: 'DONE', content: '{"seq": 22}' },
      {
        step_index: 5,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'swarm_wait', args: { since: 22 } }],
      },
      {
        step_index: 6,
        type: 'GENERIC',
        status: 'DONE',
        content: 'Waiting for any message posted after #22.',
      },
    ],
    NOW_MS
  );
  assert.equal(tr.swarmWaitBgStalled, false);
});

test('transcript: does NOT flag schedule tool calls or IsDaemon run_command', () => {
  const schedTr = summarizeTranscriptSteps(
    [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [
          { name: 'schedule', args: { CronExpression: '*/5 * * * *', IsDaemon: true, Prompt: '[pr-mgr] tick' } },
        ],
      },
      {
        step_index: 2,
        type: 'GENERIC',
        status: 'RUNNING',
        content: `Tool is running as a background task with task id: ${TASK_1}`,
      },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'swarm_wait', args: { since: 25 } }],
      },
      {
        step_index: 4,
        type: 'GENERIC',
        status: 'DONE',
        content: 'Waiting for a message that calls on you by name, or on @all, posted after #25.',
      },
    ],
    NOW_MS
  );
  const daemonTr = summarizeTranscriptSteps(
    [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'node server.mjs', IsDaemon: true } }],
      },
      {
        step_index: 2,
        type: 'GENERIC',
        status: 'RUNNING',
        content: `Tool is running as a background task with task id: ${TASK_1}`,
      },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'swarm_wait', args: { since: 26 } }],
      },
      {
        step_index: 4,
        type: 'GENERIC',
        status: 'DONE',
        content: 'Waiting for a message that calls on you by name, or on @all, posted after #26.',
      },
    ],
    NOW_MS
  );
  assert.equal(schedTr.swarmWaitBgStalled, false);
  assert.equal(daemonTr.swarmWaitBgStalled, false);
});

test('transcript: does NOT flag synchronous run_command or background task completed by real SYSTEM_MESSAGE', () => {
  const syncTr = summarizeTranscriptSteps(
    [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'pytest -q' } }],
      },
      { step_index: 2, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 0\n42 passed' },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'swarm_wait', args: { since: 30 } }],
      },
      { step_index: 4, type: 'GENERIC', status: 'DONE', content: 'Waiting for any message posted after #30.' },
    ],
    NOW_MS
  );
  // Real transcript keeps the background GENERIC step at status:'RUNNING' after completion;
  // the host appends a SYSTEM_MESSAGE with sender=<taskId> and `Task id "<taskId>" finished with result:`.
  const completedTr = summarizeTranscriptSteps(
    [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'pytest', WaitMsBeforeAsync: 500 } }],
      },
      {
        step_index: 2,
        type: 'GENERIC',
        status: 'RUNNING',
        content: `Tool is running as a background task with task id: ${TASK_1}`,
      },
      {
        step_index: 3,
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: `<SYSTEM_MESSAGE>[Message] sender=${TASK_1} priority=MESSAGE_PRIORITY_HIGH content=Task id "${TASK_1}" finished with result:\nCommand exited with code 0</SYSTEM_MESSAGE>`,
      },
      {
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'swarm_wait', args: { since: 31 } }],
      },
      {
        step_index: 5,
        type: 'GENERIC',
        status: 'DONE',
        content: 'Waiting for a message that calls on you by name, or on @all, posted after #31.',
      },
    ],
    NOW_MS
  );
  assert.equal(syncTr.swarmWaitBgStalled, false);
  assert.equal(completedTr.swarmWaitBgStalled, false);
});

test('transcript: does NOT flag active working worker or worker woken after swarm_wait', () => {
  const active = makeActiveWorkingSummary();
  const woken = summarizeTranscriptSteps(
    [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'pytest', WaitMsBeforeAsync: 500 } }],
      },
      {
        step_index: 2,
        type: 'GENERIC',
        status: 'RUNNING',
        content: `Tool is running as a background task with task id: ${TASK_1}`,
      },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'swarm_wait', args: { since: 32 } }],
      },
      {
        step_index: 4,
        type: 'GENERIC',
        status: 'DONE',
        content: 'Waiting for a message that calls on you by name, or on @all, posted after #32.',
      },
      {
        step_index: 5,
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: '[swarm] new board message #33',
      },
    ],
    NOW_MS
  );
  assert.equal(active.runState, 'working');
  assert.equal(active.swarmWaitBgStalled, false);
  assert.equal(woken.runState, 'working');
  assert.equal(woken.swarmWaitBgStalled, false);
});

test('buildFullState exposes swarmWaitBgStalled on both worker and ticket state', () => {
  const { snap } = buildStateFixture();
  const t70 = snap.tickets.find((t) => t.issue === 70);
  const t71 = snap.tickets.find((t) => t.issue === 71);
  const t72 = snap.tickets.find((t) => t.issue === 72);

  assert.equal(t70.swarmWaitBgStalled, true);
  assert.equal(t70.activeWorker?.name, 'adv-rev-70');
  assert.equal(t70.activeWorker?.swarmWaitBgStalled, true);
  assert.deepEqual(
    t70.swarmWaitStalledWorkers?.map((w) => w.name),
    ['adv-rev-70']
  );
  const wAdv70 = t70.workers.find((w) => w.name === 'adv-rev-70');
  const wDev70 = t70.workers.find((w) => w.name === 'dev-70');
  assert.equal(wAdv70?.swarmWaitBgStalled, true);
  assert.equal(wDev70?.swarmWaitBgStalled, false);

  assert.equal(t71.swarmWaitBgStalled, false);
  assert.equal(t71.activeWorker?.swarmWaitBgStalled, false);
  assert.deepEqual(t71.swarmWaitStalledWorkers, []);
  assert.equal(t71.workers.every((w) => w.swarmWaitBgStalled === false), true);

  assert.equal(t72.swarmWaitBgStalled, false);
  assert.equal(t72.activeWorker?.swarmWaitBgStalled, false);
  assert.equal(t72.workers.find((w) => w.name === 'dev-72')?.swarmWaitBgStalled, false);

  // Gate 5 ticket with pr-mgr daemon and a stuck worker surfaces the stuck worker ahead of pr-mgr.
  const gate5Snap = buildFullState(
    {},
    {
      nowMs: NOW_MS,
      swarm: {
        id: '11111111-1111-4111-8111-000000000009',
        isLocalBoard: false,
        title: 'Wave 70 Gate 5',
        members: {
          'pr-mgr': {
            conversation_id: '22222222-2222-4222-8222-000000000090',
            role: 'pr-mgr',
            model: 'flash-model',
            killed: false,
            tr: makeNormalWaitingSummary(),
          },
          'dev-75': {
            conversation_id: '22222222-2222-4222-8222-000000000075',
            role: 'dev',
            model: 'pro-model',
            killed: false,
            tr: makeStalledSummary(),
          },
        },
      },
      repo: {
        repoSlug: 'acme-org/widget-api',
        webBaseUrl: 'https://github.com/acme-org/widget-api',
        mergedRetentionHours: 24,
        settleSeconds: 300,
      },
      boardMsgs: [],
      transitions: [
        { seq: 1, ts: '2026-11-29T05:30:00Z', issue: 75, pr: 175, event: 'TAKEOVER', agent: 'coordinator' },
      ],
      issues: { 75: { number: 75, title: 'Gate 5 stuck dev', state: 'OPEN', labels: [] } },
      prs: [],
      prsUpdatedAt: NOW_MS,
    },
    { nowMs: NOW_MS }
  );
  const t75 = gate5Snap.tickets.find((t) => t.issue === 75);
  assert.equal(t75.gate, 5);
  assert.equal(t75.swarmWaitBgStalled, true);
  assert.equal(t75.activeWorker?.name, 'dev-75');
});

test('pipeline.js renders stalled-wait notice with nudge button and click dispatches nudge_worker', () => {
  const { snap } = buildStateFixture();
  const t70 = snap.tickets.find((t) => t.issue === 70);
  const t71 = snap.tickets.find((t) => t.issue === 71);

  const bundledHtml = buildBoardHtml();
  const scriptMatch = /<script>\n([\s\S]*?)\n<\/script>/.exec(bundledHtml);
  assert.ok(scriptMatch, 'Expected bundled script in buildBoardHtml()');
  assert.doesNotThrow(() => new Function(scriptMatch[1]));

  const uiSrc = readBoardUiSource();
  const postedActions = [];
  const rootEl = {
    innerHTML: '',
    nudgeButtons: [],
    querySelector() {
      return null;
    },
    querySelectorAll(sel) {
      if (sel !== '[data-nudge-stalled-wait]') return [];
      const btns = [];
      const tagRe = /<button\b([^>]*data-nudge-stalled-wait="[^"]*"[^>]*)>/g;
      for (const m of this.innerHTML.matchAll(tagRe)) {
        const attrs = m[1];
        const getAttr = (k) => {
          const am = new RegExp(`${k}="([^"]*)"`).exec(attrs);
          return am ? am[1] : null;
        };
        const btn = {
          getAttribute: getAttr,
          addEventListener: (_ev, fn) => {
            btn._onClick = fn;
          },
        };
        btns.push(btn);
      }
      this.nudgeButtons = btns;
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
    postOperatorAction: (payload) => postedActions.push(payload),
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

  const card70Html = ctx.renderTicketCard(t70);
  const card71Html = ctx.renderTicketCard(t71);

  const noticeBoxMatch = /<div class="bounce-box[^"]*"[^>]*>[\s\S]*?data-nudge-stalled-wait="70"[\s\S]*?<\/div>\s*<\/div>/.exec(
    card70Html
  );
  assert.ok(noticeBoxMatch, 'Expected a dedicated stalled-wait notice box with nudge button on #70');
  assert.match(noticeBoxMatch[0], /adv-rev-70/);
  assert.match(noticeBoxMatch[0], /data-worker-name="adv-rev-70"/);
  assert.doesNotMatch(card71Html, /data-nudge-stalled-wait=/);

  ctx.renderKanban();
  assert.equal(rootEl.nudgeButtons.length, 1);
  rootEl.nudgeButtons[0]._onClick({ stopPropagation() {} });
  assert.equal(postedActions.length, 1);
  assert.equal(postedActions[0].action, 'nudge_worker');
  assert.equal(postedActions[0].issue, 70);
  assert.equal(postedActions[0].worker, 'adv-rev-70');
  assert.equal(postedActions[0].postToBoard, true);
});

test('actions.mjs nudge_worker posts board wake-up mentioning worker and enforces guards', async () => {
  const { snap, swarmId, adv70Conv } = buildStateFixture();
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-wait-nudge-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: repoDir });
    fs.mkdirSync(path.join(repoDir, '.agents', 'coordinator', 'runtime'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, '.agents', 'coordinator', 'coordinator.json'), '{}\n');

    const swarmSnap = {
      ...snap,
      activeRepoRoot: repoDir,
      repo: { ...snap.repo, repoRoot: repoDir },
    };

    // 1. Native swarm mode sends coordinator board-post request mentioning @adv-rev-70
    const swarmSent = [];
    const swarmRes = await executeOperatorAction(
      { action: 'nudge_worker', issue: 70, worker: 'adv-rev-70', workerConvId: adv70Conv, postToBoard: true },
      { snap: swarmSnap, sendToConversation: (convId, msg) => swarmSent.push({ convId, msg }) }
    );
    assert.equal(swarmRes.ok, true, swarmRes.error || swarmRes.message);
    assert.ok(
      swarmSent.some((m) => m.convId === swarmId && /@adv-rev-70\b/.test(m.msg)),
      'Swarm mode nudge must notify coordinator to mention @adv-rev-70 on the board'
    );

    // 2. Local-board mode appends a wake-up message mentioning @adv-rev-70 to board.jsonl
    const localSnap = {
      ...swarmSnap,
      swarm: { ...swarmSnap.swarm, id: 'local-widget-api', mode: 'local-board' },
    };
    const localRes = await executeOperatorAction(
      { action: 'nudge_worker', issue: 70, worker: 'adv-rev-70', postToBoard: true },
      { snap: localSnap }
    );
    assert.equal(localRes.ok, true, localRes.error || localRes.message);
    const boardPath = path.join(repoDir, '.agents', 'coordinator', 'runtime', 'board.jsonl');
    assert.equal(fs.existsSync(boardPath), true);
    const entries = fs
      .readFileSync(boardPath, 'utf-8')
      .trim()
      .split('\n')
      .map((ln) => JSON.parse(ln));
    const nudgeEntry = entries.find((e) => /@adv-rev-70\b/.test(e.text || ''));
    assert.ok(nudgeEntry, 'Expected wake-up message mentioning @adv-rev-70 on board.jsonl');
    assert.ok(Array.isArray(nudgeEntry.mentions) && nudgeEntry.mentions.includes('adv-rev-70'));

    // 3. Invalid worker name is rejected by worker validation without sending or appending
    const sentBeforeBad = [];
    const beforeBoardBytes = fs.readFileSync(boardPath, 'utf-8');
    const badWorkerRes = await executeOperatorAction(
      { action: 'nudge_worker', issue: 70, worker: 'bad worker \n @all', postToBoard: true },
      { snap: localSnap, sendToConversation: (cid, msg) => sentBeforeBad.push({ cid, msg }) }
    );
    assert.equal(badWorkerRes.ok, false);
    assert.match(badWorkerRes.error || '', /worker/i);
    assert.equal(sentBeforeBad.length, 0);
    assert.equal(fs.readFileSync(boardPath, 'utf-8'), beforeBoardBytes);

    // 4. Missing ticket is refused with missingTicket=true without sending
    const missingSent = [];
    const missingRes = await executeOperatorAction(
      { action: 'nudge_worker', issue: 9999, worker: 'adv-rev-9999', postToBoard: true },
      { snap: swarmSnap, sendToConversation: (cid, msg) => missingSent.push({ cid, msg }) }
    );
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.missingTicket, true);
    assert.equal(missingSent.length, 0);

    // 5. Direct workerConvId + text call remains backward compatible
    const directSent = [];
    const directRes = await executeOperatorAction(
      { action: 'nudge_worker', workerConvId: adv70Conv, text: 'status?' },
      { snap: swarmSnap, sendToConversation: (convId, msg) => directSent.push({ convId, msg }) }
    );
    assert.equal(directRes.ok, true);
    assert.deepEqual(directSent, [{ convId: adv70Conv, msg: 'status?' }]);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});
