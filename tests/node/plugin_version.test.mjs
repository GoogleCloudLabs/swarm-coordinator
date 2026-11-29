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

// The version line on the board: "Swarm Coordinator <number> (<commit id>)".
// The number comes from plugin.json. The commit id is the short id of the plugin's own
// checkout, left out when there is no git checkout, and followed by "modified" when the
// checkout has uncommitted changes. The page, the state answer and the CLI all agree.

import './_isolate.mjs';
import { readBoardUiSource } from './_board_ui_src.mjs';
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
const MANIFEST = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'plugin.json'), 'utf-8'));

const {
  PLUGIN_DISK_CHECK_TTL_MS,
  buildBoardHtml,
  buildFullState,
  createPluginUpdateChecker,
  getPluginVersion,
  readPluginVersion,
} = await import(
  path.join(BOARD_DIR, 'main.mjs')
);

function tempDir(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-version-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeManifest(dir, version = '9.8.7') {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'plugin.json'),
    JSON.stringify({ name: 'swarm-coordinator', title: 'Swarm Coordinator', version })
  );
}

function git(dir, ...args) {
  const res = spawnSync(
    'git',
    ['-C', dir, '-c', 'user.name=Dev User', '-c', 'user.email=dev@example.com',
      '-c', 'commit.gpgsign=false', ...args],
    { encoding: 'utf-8' }
  );
  assert.equal(res.status, 0, res.stderr);
  return res.stdout.trim();
}

function makeCheckout(dir) {
  writeManifest(dir);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'add', 'plugin.json');
  git(dir, 'commit', '-q', '-m', 'add manifest');
  return git(dir, 'rev-parse', '--short', 'HEAD');
}

function footerText(html) {
  const m = /<footer id="plugin-version"[^>]*>([^<]*)<\/footer>/.exec(html);
  assert.ok(m, 'expected a footer with id plugin-version');
  return m[1];
}

test('a folder with no git shows the number from plugin.json alone', (t) => {
  const dir = tempDir(t);
  writeManifest(dir, '9.8.7');
  assert.deepEqual(readPluginVersion(dir), {
    version: '9.8.7',
    commit: '',
    modified: false,
    label: 'Swarm Coordinator 9.8.7',
  });
  writeManifest(dir, '1.2.3');
  assert.equal(readPluginVersion(dir).label, 'Swarm Coordinator 1.2.3');
});

test('a git checkout shows its short commit id, and "modified" when it has changes', (t) => {
  const dir = tempDir(t);
  const short = makeCheckout(dir);
  assert.deepEqual(readPluginVersion(dir), {
    version: '9.8.7',
    commit: short,
    modified: false,
    label: `Swarm Coordinator 9.8.7 (${short})`,
  });
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'not tracked\n');
  assert.equal(readPluginVersion(dir).label, `Swarm Coordinator 9.8.7 (${short})`);
  writeManifest(dir, '9.8.8');
  assert.deepEqual(readPluginVersion(dir), {
    version: '9.8.8',
    commit: short,
    modified: true,
    label: `Swarm Coordinator 9.8.8 (${short} modified)`,
  });
});

test('only a text version counts, as on the command line', (t) => {
  const dir = tempDir(t);
  for (const text of [
    '{"version": 1.0}',
    '{"version": 4}',
    '{"version": null}',
    '{"version": ["0.4.0"]}',
    '{"version": "0.4.0", "weight": NaN}',
    '["0.4.0"]',
  ]) {
    fs.writeFileSync(path.join(dir, 'plugin.json'), text);
    assert.deepEqual(
      readPluginVersion(dir),
      { version: '', commit: '', modified: false, label: 'Swarm Coordinator (version unknown)' },
      text
    );
  }
});

test('a staged change counts as modified', (t) => {
  const dir = tempDir(t);
  const short = makeCheckout(dir);
  fs.writeFileSync(path.join(dir, 'added.txt'), 'new\n');
  git(dir, 'add', 'added.txt');
  assert.equal(readPluginVersion(dir).label, `Swarm Coordinator 9.8.7 (${short} modified)`);
});

test('the check for changes prints nothing, however many files changed', () => {
  // A listing of changed files can outgrow the buffer and read as "no changes".
  const src = fs.readFileSync(path.join(BOARD_DIR, 'lib', 'runtime.mjs'), 'utf-8');
  const fn = /export function readPluginVersion[\s\S]*?\n\}\n/.exec(src);
  assert.ok(fn);
  assert.match(fn[0], /'diff', '--quiet', 'HEAD'/);
  assert.ok(!fn[0].includes("'status'"));
});

test('a stamped folder with no git shows the stamped commit', (t) => {
  const dir = tempDir(t);
  writeManifest(dir, '9.8.7');
  fs.writeFileSync(path.join(dir, 'BUILD_COMMIT'), 'abc1234\n');
  assert.deepEqual(readPluginVersion(dir), {
    version: '9.8.7',
    commit: 'abc1234',
    modified: false,
    label: 'Swarm Coordinator 9.8.7 (abc1234)',
  });
});

test('a git checkout ignores the stamp', (t) => {
  const dir = tempDir(t);
  const short = makeCheckout(dir);
  fs.writeFileSync(path.join(dir, 'BUILD_COMMIT'), 'abc1234\n');
  assert.notEqual(short, 'abc1234');
  assert.equal(readPluginVersion(dir).label, `Swarm Coordinator 9.8.7 (${short})`);
  // Git stays the source even when git cannot be run.
  const savedPath = process.env.PATH;
  process.env.PATH = path.join(dir, 'no-such-bin');
  try {
    assert.equal(readPluginVersion(dir).label, 'Swarm Coordinator 9.8.7');
  } finally {
    process.env.PATH = savedPath;
  }
});

test('a stamp that is not a commit id is ignored', (t) => {
  const dir = tempDir(t);
  writeManifest(dir, '9.8.7');
  for (const text of ['', 'main\n', 'abc1234 modified\n', '<b>abc1234</b>\n', 'ggggggg', 'ab\n']) {
    fs.writeFileSync(path.join(dir, 'BUILD_COMMIT'), text);
    assert.equal(readPluginVersion(dir).label, 'Swarm Coordinator 9.8.7', JSON.stringify(text));
  }
  fs.rmSync(path.join(dir, 'BUILD_COMMIT'));
  fs.mkdirSync(path.join(dir, 'BUILD_COMMIT'));
  assert.equal(readPluginVersion(dir).label, 'Swarm Coordinator 9.8.7');
});

test('a stamped folder inside another checkout uses the stamp', (t) => {
  const outer = tempDir(t);
  makeCheckout(outer);
  const inner = path.join(outer, 'vendor', 'plugin');
  writeManifest(inner, '9.8.7');
  fs.writeFileSync(path.join(inner, 'BUILD_COMMIT'), 'abc1234\n');
  assert.equal(readPluginVersion(inner).label, 'Swarm Coordinator 9.8.7 (abc1234)');
});

test('the command line and the board agree on a stamped folder', (t) => {
  const dir = tempDir(t);
  writeManifest(dir, '9.8.7');
  fs.writeFileSync(path.join(dir, 'BUILD_COMMIT'), 'abc1234\n');
  const res = spawnSync(
    'python3',
    ['-c', 'import sys, importlib.util as u\n'
      + 's = u.spec_from_file_location("c", sys.argv[1]); m = u.module_from_spec(s)\n'
      + 'sys.modules["c"] = m; s.loader.exec_module(m)\n'
      + 'from pathlib import Path; print(m.plugin_version_info(Path(sys.argv[2]))["label"])',
    COORD_CLI, dir],
    { encoding: 'utf-8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } }
  );
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout.trim(), readPluginVersion(dir).label);
});

test('a folder inside another checkout is not its own checkout', (t) => {
  const outer = tempDir(t);
  makeCheckout(outer);
  const inner = path.join(outer, 'vendor', 'plugin');
  writeManifest(inner, '9.8.7');
  assert.equal(readPluginVersion(inner).label, 'Swarm Coordinator 9.8.7');
});

test('a missing manifest or a failing git still gives a line', (t) => {
  const dir = tempDir(t);
  assert.equal(readPluginVersion(dir).label, 'Swarm Coordinator (version unknown)');
  const short = makeCheckout(dir);
  assert.equal(readPluginVersion(dir).commit, short);
  const savedPath = process.env.PATH;
  process.env.PATH = path.join(dir, 'no-such-bin');
  try {
    assert.equal(readPluginVersion(dir).label, 'Swarm Coordinator 9.8.7');
  } finally {
    process.env.PATH = savedPath;
  }
});

test('git settings left by a hook do not change the answer', (t) => {
  const dir = tempDir(t);
  const other = tempDir(t);
  const short = makeCheckout(dir);
  makeCheckout(other);
  fs.writeFileSync(path.join(other, 'extra.txt'), 'x\n');
  git(other, 'add', 'extra.txt');
  git(other, 'commit', '-q', '-m', 'second commit');
  process.env.GIT_DIR = path.join(other, '.git');
  process.env.GIT_WORK_TREE = other;
  try {
    assert.equal(readPluginVersion(dir).commit, short);
  } finally {
    delete process.env.GIT_DIR;
    delete process.env.GIT_WORK_TREE;
  }
});

test('the page footer shows the line, with the number from plugin.json', () => {
  const info = getPluginVersion();
  assert.equal(info.version, MANIFEST.version);
  assert.ok(info.label.startsWith(`Swarm Coordinator ${MANIFEST.version}`), info.label);
  assert.equal(footerText(buildBoardHtml()), info.label);
  assert.equal(
    footerText(buildBoardHtml({ pluginVersion: { label: 'Swarm Coordinator 9.8.7 (abc1234)' } })),
    'Swarm Coordinator 9.8.7 (abc1234)'
  );
});

test('the version is read once and kept', () => {
  assert.equal(getPluginVersion(), getPluginVersion());
});

test('the footer text is escaped before it goes into the page', () => {
  const html = buildBoardHtml({
    pluginVersion: { label: 'Swarm <img src=x onerror=alert(1)> & "9.8.7" \'x\'' },
  });
  assert.equal(
    footerText(html),
    'Swarm &lt;img src=x onerror=alert(1)&gt; &amp; &quot;9.8.7&quot; &#39;x&#39;'
  );
  assert.ok(!html.includes('<img src=x onerror=alert(1)>'));
});

test('the footer is a visible text label that stays on screen', () => {
  const html = fs.readFileSync(path.join(BOARD_DIR, 'index.html'), 'utf-8');
  const tag = /<footer id="plugin-version"[^>]*>/.exec(html);
  assert.ok(tag, 'index.html must hold the footer element');
  assert.match(tag[0], /class="plugin-version"/);
  assert.match(tag[0], /aria-label="Plugin version"/);
  assert.ok(!/\bhidden\b/.test(tag[0]), 'the footer must not start hidden');

  const css = fs.readFileSync(path.join(BOARD_DIR, 'styles.css'), 'utf-8');
  const rule = /\.plugin-version\s*\{([^}]*)\}/.exec(css);
  assert.ok(rule, 'styles.css must style .plugin-version');
  assert.match(rule[1], /position:\s*fixed/);
  assert.match(rule[1], /bottom:\s*0/);
  // Readable in a plain browser tab: colours fall back when the host sets no theme.
  assert.match(rule[1], /color:\s*var\(--[a-z-]+,\s*#[0-9a-f]{3,8}\)/i);
  assert.match(rule[1], /background:\s*var\(--[a-z-]+,\s*#[0-9a-f]{3,8}\)/i);
  // Readable in a narrow pane: the line wraps, it is not cut off.
  assert.match(rule[1], /overflow-wrap:\s*anywhere/);
  assert.ok(!/white-space:\s*nowrap|text-overflow/.test(rule[1]));
  // Above the ticket drawer, so that an open drawer does not cover it.
  const footerZ = Number(/z-index:\s*(\d+)/.exec(rule[1])?.[1] || 0);
  const drawerZ = Number(/\.peek-drawer\s*\{[^}]*z-index:\s*(\d+)/.exec(css)?.[1] || 0);
  assert.ok(footerZ > drawerZ, `footer z-index ${footerZ} must be above the drawer ${drawerZ}`);
});

test('the page updates the footer from the state answer as plain text', () => {
  const js = readBoardUiSource(BOARD_DIR);
  const fn = /function renderPluginVersion\(data\) \{([\s\S]*?)\n\}/.exec(js);
  assert.ok(fn, 'app.js must define renderPluginVersion(data)');
  assert.match(fn[1], /getElementById\('plugin-version'\)/);
  assert.match(fn[1], /\.textContent\s*=/);
  assert.ok(!/innerHTML/.test(fn[1]), 'the footer must never be set as HTML');
  assert.match(js, /renderPluginVersion\(data\);/);
});

test('the state answer carries the same values, in demo mode too', () => {
  const info = getPluginVersion();
  const state = buildFullState({ demo: true });
  assert.deepEqual(state.plugin, {
    version: info.version,
    commit: info.commit,
    modified: info.modified,
    label: info.label,
  });
  assert.equal(state.plugin.version, MANIFEST.version);
});

test('the command line prints the same line as the board', () => {
  const res = spawnSync('python3', [COORD_CLI, '--version'], { encoding: 'utf-8' });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout, `${readPluginVersion(REPO_ROOT).label}\n`);
});

test('when the commit on disk moves past the start commit, the board raises a restart notice', (t) => {
  const dir = tempDir(t);
  const startShort = makeCheckout(dir);
  const startInfo = readPluginVersion(dir);
  const check = createPluginUpdateChecker({ rootDir: dir, startInfo, ttlMs: 60_000 });

  // Same commit at start (even with tracked local edits): no notice.
  fs.writeFileSync(path.join(dir, 'plugin.json'), `${fs.readFileSync(path.join(dir, 'plugin.json'), 'utf-8')}\n`);
  assert.deepEqual(check(1_000), {
    updatedOnDisk: false,
    runningCommit: startShort,
    diskCommit: startShort,
    message: '',
  });

  // Pull/advance on disk to a new commit: still cached inside the minute window, then noticed.
  git(dir, 'add', 'plugin.json');
  git(dir, 'commit', '-q', '-m', 'second commit');
  const nextShort = git(dir, 'rev-parse', '--short', 'HEAD');
  assert.notEqual(nextShort, startShort);

  assert.equal(check(30_000).updatedOnDisk, false, 'disk is checked from time to time, not every poll');
  assert.deepEqual(check(61_001), {
    updatedOnDisk: true,
    runningCommit: startShort,
    diskCommit: nextShort,
    message: 'The plugin was updated on disk. Restart the board.',
  });

  // Resetting disk back to the running commit clears the notice on the next check.
  git(dir, 'reset', '-q', '--hard', 'HEAD~1');
  assert.equal(check(122_002).updatedOnDisk, false);
});

test('stamped tarball installs detect a replaced BUILD_COMMIT and plain folders never false-alarm', (t) => {
  const stamped = tempDir(t);
  writeManifest(stamped, '0.5.0');
  fs.writeFileSync(path.join(stamped, 'BUILD_COMMIT'), '204bfe3\n');
  const startInfo = readPluginVersion(stamped);
  let reads = 0;
  const check = createPluginUpdateChecker({
    rootDir: stamped,
    startInfo,
    ttlMs: PLUGIN_DISK_CHECK_TTL_MS,
    readDisk: (root) => {
      reads += 1;
      return readPluginVersion(root);
    },
  });

  assert.equal(check(0).updatedOnDisk, false);
  assert.equal(reads, 1);
  fs.writeFileSync(path.join(stamped, 'BUILD_COMMIT'), 'b907ac6\n');
  assert.equal(check(10_000).updatedOnDisk, false);
  assert.equal(reads, 1, 'cached within TTL');
  const updated = check(PLUGIN_DISK_CHECK_TTL_MS + 1);
  assert.equal(reads, 2);
  assert.equal(updated.updatedOnDisk, true);
  assert.equal(updated.message, 'The plugin was updated on disk. Restart the board.');

  // If a disk read transiently returns no commit (or the install never had one), never false-alarm.
  const transientEmpty = createPluginUpdateChecker({
    rootDir: stamped,
    startInfo,
    ttlMs: 1_000,
    readDisk: () => ({ version: '0.5.0', commit: '', modified: false, label: 'Swarm Coordinator 0.5.0' }),
  });
  assert.equal(transientEmpty(5_000).updatedOnDisk, false);

  const plain = tempDir(t);
  writeManifest(plain, '0.5.0');
  const plainCheck = createPluginUpdateChecker({
    rootDir: plain,
    startInfo: readPluginVersion(plain),
    ttlMs: 1_000,
  });
  assert.equal(plainCheck(5_000).updatedOnDisk, false);
});

test('the state answer and page render the plain plugin-update notice safely', () => {
  const state = buildFullState({ demo: true });
  assert.equal(state.pluginUpdate.updatedOnDisk, false);
  assert.equal(state.pluginUpdate.message, '');

  const html = fs.readFileSync(path.join(BOARD_DIR, 'index.html'), 'utf-8');
  assert.match(html, /<div id="plugin-update-banner"[^>]*class="[^"]*hidden[^"]*"/);

  const js = readBoardUiSource(BOARD_DIR);
  const fn = /function renderPluginUpdateNotice\(data\) \{([\s\S]*?)\n\}/.exec(js);
  assert.ok(fn, 'app.js must define renderPluginUpdateNotice(data)');
  assert.match(fn[1], /getElementById\('plugin-update-banner'\)/);
  assert.match(fn[1], /\.textContent\s*=/);
  assert.ok(!/innerHTML/.test(fn[1]), 'the notice must be rendered as plain text');
  assert.match(fn[1], /The plugin was updated on disk\. Restart the board\./);
  assert.match(js, /renderPluginUpdateNotice\(data\);/);
});
