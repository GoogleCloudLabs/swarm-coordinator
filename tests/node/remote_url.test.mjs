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

// The board must read a git remote address the same way the CLI does. Both are tested
// against tests/fixtures/remote_urls.json.

import './_isolate.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const { parseGitRemoteUrl } = await import(path.join(REPO_ROOT, 'sidecars', 'board', 'main.mjs'));
const { cases } = JSON.parse(
  fs.readFileSync(path.join(REPO_ROOT, 'tests', 'fixtures', 'remote_urls.json'), 'utf-8')
);
const SECRET = 'not-a-real-secret';

test('the board parses every listed remote address form like the CLI', () => {
  assert.ok(cases.length >= 20);
  for (const c of cases) {
    const got = parseGitRemoteUrl(c.url);
    assert.deepEqual(
      { host: got.host, owner: got.owner, name: got.name },
      { host: c.host, owner: c.owner, name: c.name },
      c.url.replace(SECRET, '***')
    );
  }
});

test('the board drops a www. prefix from the remote host', () => {
  const got = parseGitRemoteUrl('https://www.github.com/acme-org/widget-api.git');
  assert.equal(got.host, 'github.com');
  assert.equal(got.ghRepoArg, 'acme-org/widget-api');
  assert.equal(got.webBaseUrl, 'https://github.com/acme-org/widget-api');
});

test('no parsed field carries credentials from the remote address', () => {
  for (const c of cases.filter((x) => x.url.includes(SECRET))) {
    const got = parseGitRemoteUrl(c.url);
    assert.ok(!JSON.stringify(got).includes(SECRET), JSON.stringify(got).replace(SECRET, '***'));
  }
});

test('an empty remote address still falls back to a local placeholder', () => {
  const got = parseGitRemoteUrl('', 'widget-api');
  assert.deepEqual(
    { host: got.host, owner: got.owner, name: got.name },
    { host: 'github.com', owner: 'local', name: 'widget-api' }
  );
});
