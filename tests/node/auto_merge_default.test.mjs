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

// Behavioral tests for autoMerge defaulting to false in discovery.mjs and pollers.mjs.

import './_isolate.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DISCOVERY_PATH = path.join(REPO_ROOT, 'sidecars', 'board', 'lib', 'discovery.mjs');
const POLLERS_PATH = path.join(REPO_ROOT, 'sidecars', 'board', 'lib', 'pollers.mjs');

const { readLocalRepoMetadataSync } = await import(pathToFileURL(DISCOVERY_PATH).href);
const { getRepoCache, refreshRepoInfo } = await import(pathToFileURL(POLLERS_PATH).href);

function makeTempRepo(configObj = null, localConfigObj = null) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coord-automerge-node-')));
  const repoDir = path.join(tmp, 'repo');
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, '.git', 'config'),
    '[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = https://github.com/acme-org/widget-api.git\n',
    'utf-8'
  );
  const coordDir = path.join(repoDir, '.agents', 'coordinator');
  fs.mkdirSync(path.join(coordDir, 'runtime'), { recursive: true });
  if (configObj !== null) {
    fs.writeFileSync(
      path.join(coordDir, 'coordinator.json'),
      JSON.stringify(configObj, null, 2),
      'utf-8'
    );
  }
  if (localConfigObj !== null) {
    fs.writeFileSync(
      path.join(coordDir, 'coordinator.local.json'),
      JSON.stringify(localConfigObj, null, 2),
      'utf-8'
    );
  }
  return { tmp, repoDir };
}

test('AC4: discovery and refreshRepoInfo default autoMerge to false when omitted', async () => {
  const unconfigured = makeTempRepo(null);
  const omitted = makeTempRepo({ base_branch: 'main', settle_seconds: 0 });
  const omittedInfo = makeTempRepo({ base_branch: 'main', settle_seconds: 0 });
  const fakeBin = path.join(omittedInfo.tmp, 'bin');
  const prevPath = process.env.PATH || '';

  try {
    assert.equal(readLocalRepoMetadataSync(unconfigured.repoDir).autoMerge, false);
    assert.equal(readLocalRepoMetadataSync(omitted.repoDir).autoMerge, false);

    await refreshRepoInfo(omitted.repoDir, true);
    assert.equal(getRepoCache(omitted.repoDir).info.data.autoMerge, false);

    // Also verify pollers.mjs fallback when info --json omits auto_merge and cache has none.
    const rc = getRepoCache(omittedInfo.repoDir);
    delete rc.info.data.autoMerge;
    fs.mkdirSync(fakeBin, { recursive: true });
    const fakePy = path.join(fakeBin, 'python3');
    fs.writeFileSync(
      fakePy,
      `#!/bin/sh\nprintf '%s\\n' '{"repo_root":"${omittedInfo.repoDir}","base_branch":"main"}'\n`,
      { mode: 0o755 }
    );
    process.env.PATH = `${fakeBin}${path.delimiter}${prevPath}`;
    await refreshRepoInfo(omittedInfo.repoDir, true);
    assert.equal(rc.info.data.autoMerge, false);
  } finally {
    process.env.PATH = prevPath;
    fs.rmSync(unconfigured.tmp, { recursive: true, force: true });
    fs.rmSync(omitted.tmp, { recursive: true, force: true });
    fs.rmSync(omittedInfo.tmp, { recursive: true, force: true });
  }
});

test('AC4: explicit auto_merge true in coordinator.json or coordinator.local.json enables autoMerge', async () => {
  const projectOptIn = makeTempRepo({ base_branch: 'main', auto_merge: true });
  const localOptIn = makeTempRepo({ base_branch: 'main', auto_merge: false }, { auto_merge: true });
  const localOptOut = makeTempRepo({ base_branch: 'main', auto_merge: true }, { auto_merge: false });

  try {
    assert.equal(readLocalRepoMetadataSync(projectOptIn.repoDir).autoMerge, true);
    await refreshRepoInfo(projectOptIn.repoDir, true);
    assert.equal(getRepoCache(projectOptIn.repoDir).info.data.autoMerge, true);

    assert.equal(readLocalRepoMetadataSync(localOptIn.repoDir).autoMerge, true);
    await refreshRepoInfo(localOptIn.repoDir, true);
    assert.equal(getRepoCache(localOptIn.repoDir).info.data.autoMerge, true);

    assert.equal(readLocalRepoMetadataSync(localOptOut.repoDir).autoMerge, false);
    await refreshRepoInfo(localOptOut.repoDir, true);
    assert.equal(getRepoCache(localOptOut.repoDir).info.data.autoMerge, false);
  } finally {
    fs.rmSync(projectOptIn.tmp, { recursive: true, force: true });
    fs.rmSync(localOptIn.tmp, { recursive: true, force: true });
    fs.rmSync(localOptOut.tmp, { recursive: true, force: true });
  }
});
