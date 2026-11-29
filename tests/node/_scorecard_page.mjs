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

// Test helper: runs the page's own renderScorecard() on a Scorecard answer and returns
// the HTML it writes. Nothing here touches the disk beyond reading app.js.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readBoardUiSource } from './_board_ui_src.mjs';

const BOARD_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'sidecars',
  'board'
);

const escHtml = (s) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

export function renderScorecardHtml(card, { slug = 'acme-org/widget-api', expanded = {} } = {}) {
  const appJs = readBoardUiSource(BOARD_DIR);
  const fnMatch = /function renderScorecard\(\)\s*\{[\s\S]*?\n\}/.exec(appJs);
  assert.ok(fnMatch, 'Expected renderScorecard in app.js');
  const root = { innerHTML: '', querySelectorAll: () => [] };
  const ui = {
    activeView: 'scorecard',
    scorecardWindow: 'all',
    scorePanelsExpanded: { latency: true, humanEscapes: true, ...expanded },
    lastScorecard: {
      repo: { repoSlug: slug, webBaseUrl: `https://github.com/${slug}` },
      ...card,
    },
  };
  const render = new Function(
    'document',
    'ui',
    'esc',
    'tipAttr',
    'safeHref',
    'currentWebBaseUrl',
    'linkifyRepoRefs',
    'renderIssueRefLink',
    'openFileInHost',
    'syncUrlQuery',
    'pollScorecard',
    'copyTextToClipboard',
    'showToast',
    'postOperatorAction',
    'syncTooltipAtPointer',
    `${fnMatch[0]}; return renderScorecard;`
  )(
    { getElementById: (id) => (id === 'scorecard-root' ? root : null) },
    ui,
    escHtml,
    (title, body) => `data-tip-title="${escHtml(title)}" data-tip="${escHtml(body)}"`,
    (u) => u || '#',
    () => `https://github.com/${slug}`,
    (txt) => txt,
    ({ issue }) => `#${issue}`,
    () => {},
    () => {},
    async () => {},
    async () => true,
    () => {},
    async () => true,
    () => {}
  );
  render();
  return root.innerHTML;
}
