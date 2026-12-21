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

import { beforeEach, describe, expect, it } from 'vitest';
import type { PanelModule } from '../contracts/panel_contract';
import type { FileEntry } from '../contracts/review_bundle';
import { parseUnifiedDiff } from './diff_parser';
import { groupByRiskTier, groupByTicket, groupByVirtualUnit } from './file_grouping';
import { panelsForSlot, sortPanelModules } from './panel_registry';
import { loadReviewedFiles, reviewedStorageKey, saveReviewedFiles } from './reviewed_storage';
import { parseReviewRoute } from './route_parser';

const sampleFiles: FileEntry[] = [
  {
    path: 'internal/auth/session.go',
    status: 'modified',
    additions: 45,
    deletions: 10,
    tier: 'must_read',
    virtual_unit: 'auth-session',
    ticket_id: '12',
    reasons: ['sensitive_path: auth'],
  },
  {
    path: 'internal/auth/handler.go',
    status: 'modified',
    additions: 20,
    deletions: 5,
    tier: 'skim',
    virtual_unit: 'auth-session',
    ticket_id: '12',
  },
  {
    path: 'internal/auth/session_test.go',
    status: 'added',
    additions: 80,
    deletions: 0,
    tier: 'tests',
    virtual_unit: 'auth-session',
    ticket_id: '12',
  },
  {
    path: 'frontend/src/styles/theme.css',
    status: 'modified',
    additions: 15,
    deletions: 2,
    tier: 'styles',
    ticket_id: '15',
  },
  {
    path: 'frontend/package-lock.json',
    status: 'modified',
    additions: 120,
    deletions: 10,
    tier: 'generated',
  },
];

describe('parseReviewRoute (AC2)', () => {
  it('parses GitHub PR review URLs into github provider, owner/repo, and PR number', () => {
    expect(parseReviewRoute('/review/acme/guided-review/pull/42')).toEqual({
      provider: 'github',
      repo: 'acme/guided-review',
      refName: '42',
    });
    expect(parseReviewRoute('/review/acme/guided-review/42')).toEqual({
      provider: 'github',
      repo: 'acme/guided-review',
      refName: '42',
    });
  });

  it('parses GitHub PR URL path alias /<owner>/<repo>/pull/<number> and ignores reserved prefixes', () => {
    expect(parseReviewRoute('/acme/guided-review/pull/42')).toEqual({
      provider: 'github',
      repo: 'acme/guided-review',
      refName: '42',
    });
    expect(parseReviewRoute('/acme/my.repo/pull/99/')).toEqual({
      provider: 'github',
      repo: 'acme/my.repo',
      refName: '99',
    });
    expect(parseReviewRoute('/api/repo/pull/42')).toEqual({
      provider: null,
      repo: '',
      refName: '',
    });
    expect(parseReviewRoute('/auth/repo/pull/42')).toEqual({
      provider: null,
      repo: '',
      refName: '',
    });
  });

  it('parses local review URLs and decodes branch names with slashes', () => {
    expect(parseReviewRoute('/local/preview/wave-2', '?repo=/tmp/demo')).toEqual({
      provider: 'local',
      repo: '/tmp/demo',
      refName: 'preview/wave-2',
    });
  });

  it('parses query-string targets on root path', () => {
    expect(parseReviewRoute('/', '?provider=github&repo=org/app&ref=99')).toEqual({
      provider: 'github',
      repo: 'org/app',
      refName: '99',
    });
  });
});

describe('file grouping helpers (AC6, AC7)', () => {
  it('enforces strict Focus Code separation in groupByRiskTier', () => {
    const groups = groupByRiskTier(sampleFiles);
    expect(groups.mustRead.map((f) => f.path)).toEqual(['internal/auth/session.go']);
    expect(groups.skim.map((f) => f.path)).toEqual(['internal/auth/handler.go']);
    expect(groups.tests.map((f) => f.path)).toEqual(['internal/auth/session_test.go']);
    expect(groups.styles.map((f) => f.path)).toEqual(['frontend/src/styles/theme.css']);
    expect(groups.generated.map((f) => f.path)).toEqual(['frontend/package-lock.json']);
  });

  it('never admits test, style, or generated files into mustRead even if mislabeled', () => {
    const mislabeled: FileEntry[] = [
      { path: 'pkg/foo_test.go', status: 'modified', additions: 30, deletions: 0, tier: 'must_read' },
      { path: 'web/app.css', status: 'modified', additions: 20, deletions: 0, tier: 'must_read' },
      { path: 'web/package-lock.json', status: 'modified', additions: 50, deletions: 0, tier: 'must_read' },
    ];
    const groups = groupByRiskTier(mislabeled);
    expect(groups.mustRead).toEqual([]);
    expect(groups.tests.map((f) => f.path)).toEqual(['pkg/foo_test.go']);
    expect(groups.styles.map((f) => f.path)).toEqual(['web/app.css']);
    expect(groups.generated.map((f) => f.path)).toEqual(['web/package-lock.json']);
  });

  it('groups files by virtual_unit with directory fallback in Virtual File mode', () => {
    const groups = groupByVirtualUnit(sampleFiles);
    const authUnit = groups.find((g) => g.unit === 'auth-session');
    expect(authUnit?.files.map((f) => f.path)).toEqual([
      'internal/auth/session.go',
      'internal/auth/handler.go',
      'internal/auth/session_test.go',
    ]);
    expect(authUnit?.additions).toBe(145);
    expect(authUnit?.deletions).toBe(15);
    expect(groups.some((g) => g.unit === 'frontend/src/styles')).toBe(true);
  });

  it('groups files by ticket_id and places untagged files in unlinked last', () => {
    const groups = groupByTicket(sampleFiles);
    expect(groups.map((g) => g.ticketId)).toEqual(['12', '15', 'unlinked']);
    expect(groups[0].files).toHaveLength(3);
    expect(groups[2].files.map((f) => f.path)).toEqual(['frontend/package-lock.json']);
  });
});

describe('parseUnifiedDiff (AC8)', () => {
  it('parses hunks and tracks old/new line numbers across add, del, and context rows', () => {
    const patch = [
      '@@ -10,3 +10,4 @@ func check() {',
      ' ctxLine()',
      '-oldLine()',
      '+newLineA()',
      '+newLineB()',
      ' endLine()',
    ].join('\n');
    const hunks = parseUnifiedDiff(patch);
    expect(hunks).toHaveLength(1);
    expect(hunks[0].newStart).toBe(10);
    expect(hunks[0].lines).toEqual([
      { type: 'ctx', text: ' ctxLine()', oldLine: 10, newLine: 10 },
      { type: 'del', text: '-oldLine()', oldLine: 11 },
      { type: 'add', text: '+newLineA()', newLine: 11 },
      { type: 'add', text: '+newLineB()', newLine: 12 },
      { type: 'ctx', text: ' endLine()', oldLine: 12, newLine: 13 },
    ]);
  });
});

describe('reviewed_storage (AC9)', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('persists reviewed file paths keyed by (repo, head_ref) and isolates different refs', () => {
    saveReviewedFiles('acme/app', 'feat/a', { 'a.go': true, 'b.go': false });
    saveReviewedFiles('acme/app', 'feat/b', { 'c.go': true });

    expect(window.localStorage.getItem(reviewedStorageKey('acme/app', 'feat/a'))).toBeTruthy();
    expect(loadReviewedFiles('acme/app', 'feat/a')).toEqual({ 'a.go': true });
    expect(loadReviewedFiles('acme/app', 'feat/b')).toEqual({ 'c.go': true });
    expect(loadReviewedFiles('acme/app', 'feat/other')).toEqual({});
  });
});

describe('panel_registry (AC10)', () => {
  it('sorts panels by panelMeta.order ascending and filters by slot', () => {
    const Dummy = () => null;
    const mods: Record<string, PanelModule> = {
      './panels/B.panel.tsx': { panelMeta: { id: 'b', slot: 'drawer', order: 20 }, default: Dummy },
      './panels/A.panel.tsx': { panelMeta: { id: 'a', slot: 'bar', order: 5 }, default: Dummy },
      './panels/C.panel.tsx': { panelMeta: { id: 'c', slot: 'drawer', order: 10 }, default: Dummy },
    };
    const sorted = sortPanelModules(mods);
    expect(sorted.map((m) => m.panelMeta.id)).toEqual(['a', 'c', 'b']);
    expect(panelsForSlot(sorted, 'drawer').map((m) => m.panelMeta.id)).toEqual(['c', 'b']);
    expect(panelsForSlot(sorted, 'bar').map((m) => m.panelMeta.id)).toEqual(['a']);
  });
});
