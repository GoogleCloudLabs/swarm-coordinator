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

// Import this first in every Node test file. The board resolves its data folder and the
// home folder when its module loads, so both must point at a temporary folder before
// that happens. With this in place no test reads or writes the real home folder.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-coord-test-'));
const home = path.join(root, 'home');
const dataDir = path.join(root, 'data');
fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(dataDir, { recursive: true });

process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = dataDir;
// Keep the CLI's shared per-host cache out of the home folder as well.
process.env.COORD_SHARED_CACHE_DIR = path.join(root, 'shared-cache');

// The board and the CLI call the code host's command-line tool while they refresh. Put a
// stand-in first on PATH that always fails, so no test reaches the network. Tests that
// need an answer from it pass their own function in.
const binDir = path.join(root, 'bin');
fs.mkdirSync(binDir, { recursive: true });
fs.writeFileSync(path.join(binDir, 'gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
process.env.PATH = `${binDir}${path.delimiter}${process.env.PATH || ''}`;

// Test repositories use made-up remote addresses. Allow git the local file transport
// only, so a fetch from one fails at once and never reaches the network.
process.env.GIT_ALLOW_PROTOCOL = 'file';
process.env.GIT_TERMINAL_PROMPT = '0';

// A linked git worktree has a main checkout, and the board answers "which project is this
// folder" for the worktree with that main checkout. A test that strays therefore writes
// into the main checkout, outside the folder the tests run in. When the tests run from a
// linked worktree, the main checkout's coordinator folder is listed now and again when the
// test file ends, and the file fails if anything there was added, changed or removed.
export function parentCheckoutOf(repoRoot) {
  try {
    const pointer = path.join(repoRoot, '.git');
    if (!fs.statSync(pointer).isFile()) return '';
    const m = /^gitdir:\s*(.+)$/im.exec(fs.readFileSync(pointer, 'utf-8'));
    if (!m) return '';
    const gitDir = path.resolve(repoRoot, m[1].trim());
    const marker = `${path.sep}.git${path.sep}worktrees${path.sep}`;
    const at = gitDir.lastIndexOf(marker);
    if (at <= 0) return '';
    const main = gitDir.slice(0, at);
    return main !== repoRoot && fs.statSync(main).isDirectory() ? main : '';
  } catch {
    return '';
  }
}

export function listCoordinatorFiles(checkout) {
  const base = path.join(checkout, '.agents', 'coordinator');
  const out = {};
  const walk = (dir) => {
    let names = [];
    try {
      names = fs.readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of names) {
      const p = path.join(dir, name);
      let st;
      try {
        st = fs.lstatSync(p);
      } catch {
        continue;
      }
      if (st.isDirectory()) walk(p);
      else out[path.relative(base, p).split(path.sep).join('/')] = `${st.size}:${st.mtimeMs}`;
    }
  };
  walk(base);
  return out;
}

export function changedFiles(before, after) {
  const lines = [];
  for (const rel of Object.keys(after)) {
    if (!(rel in before)) lines.push(`added: ${rel}`);
    else if (after[rel] !== before[rel]) lines.push(`changed: ${rel}`);
  }
  for (const rel of Object.keys(before)) if (!(rel in after)) lines.push(`removed: ${rel}`);
  return lines.sort();
}

const thisCheckout = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const mainCheckout = parentCheckoutOf(thisCheckout);
const mainBefore = mainCheckout ? listCoordinatorFiles(mainCheckout) : null;

process.on('exit', () => {
  if (mainCheckout) {
    const lines = changedFiles(mainBefore, listCoordinatorFiles(mainCheckout));
    if (lines.length > 0) {
      console.error(
        `A test wrote into the main checkout of this linked worktree (${mainCheckout}), ` +
          `or a board is running there. Tests must write to a temporary folder only:\n` +
          lines.map((line) => `  ${line}`).join('\n')
      );
      process.exitCode = 1;
    }
  }
  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch {
    // Nothing useful can be done at exit.
  }
});

// Operator actions refuse to run when the board cannot tell which project a snapshot
// belongs to. Tests that build a snapshot from a fixture with no project folder use this
// to place it in a made-up project under the temporary folder.
const projectDir = path.join(root, 'project');
export function inTestProject(snap) {
  fs.mkdirSync(path.join(projectDir, '.agents', 'coordinator', 'runtime'), { recursive: true });
  return { ...snap, activeRepoRoot: projectDir };
}

export const TEST_HOME = home;
export const TEST_DATA_DIR = dataDir;
