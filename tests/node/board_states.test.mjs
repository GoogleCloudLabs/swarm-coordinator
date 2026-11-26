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

// States the CLI reports that the page must explain in plain words.

import './_isolate.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const APP_JS = fs.readFileSync(path.join(REPO_ROOT, 'sidecars', 'board', 'app.js'), 'utf-8');

function loadExplainSubPhase() {
  const start = APP_JS.indexOf('function explainSubPhase(sub) {');
  assert.ok(start >= 0, 'explainSubPhase not found in app.js');
  const end = APP_JS.indexOf('\n}\n', start);
  assert.ok(end > start);
  return new Function(`${APP_JS.slice(start, end + 2)}\nreturn explainSubPhase;`)();
}

test('the page explains a pull request whose data could not be read in full', () => {
  const explain = loadExplainSubPhase();
  const text = explain('WAITING_COMPLETE_DATA (review_threads,checks)');
  assert.match(text, /could not be read in full/);
  assert.match(text, /review_threads,checks/);
  assert.match(text, /not .*merge/i);
  // A known state keeps its own text, so the new branch did not shadow it.
  assert.match(explain('WAITING_CI'), /CI presubmit checks/);
});
