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

// Shared test reader that concatenates the split browser scripts under sidecars/board/
// in exact index.html load order so source-scanning tests cover every UI script.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DEFAULT_BOARD_DIR = path.join(REPO_ROOT, 'sidecars', 'board');

export const BOARD_UI_FILES = [
  'ui/helpers.js',
  'ui/header.js',
  'ui/pipeline.js',
  'ui/scorecard.js',
  'ui/settings.js',
  'ui/drawer.js',
  'ui/wave_review.js',
  'app.js',
];

export function readBoardUiSource(boardDir = DEFAULT_BOARD_DIR) {
  return BOARD_UI_FILES.map((rel) => fs.readFileSync(path.join(boardDir, rel), 'utf-8')).join('\n');
}

export function readBoardBackendSource(boardDir = DEFAULT_BOARD_DIR) {
  const libDir = path.join(boardDir, 'lib');
  const libFiles = fs
    .readdirSync(libDir)
    .filter((f) => f.endsWith('.mjs'))
    .sort()
    .map((f) => path.join(libDir, f));
  return [path.join(boardDir, 'main.mjs'), ...libFiles]
    .map((p) => fs.readFileSync(p, 'utf-8'))
    .join('\n');
}
