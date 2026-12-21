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

// Issue #231: folder-tree left nav + Diff Stats footer, hover + gutter trigger, syntax highlighting, context bars, split hatch bands.
import '@testing-library/jest-dom/vitest';
// @ts-expect-error -- node:fs has no bundled types in this package; Vitest runs these tests in Node.
import { readFileSync } from 'node:fs';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SelectedLine } from '../contracts/panel_contract';
import type { CommentSide, ReviewBundle } from '../contracts/review_bundle';
import { collapsedBucketForPath, initialExpandedFiles, type ViewMode } from '../lib/file_grouping';
import { ReviewActionsContext } from '../lib/review_actions_context';
import { detectLanguage, tokenizeLine, type SyntaxLanguage } from '../lib/syntax_highlight';
import { DiffViewer } from './DiffViewer';
import { WalkthroughShell } from './WalkthroughShell';

const FOCUS_CSS: string = readFileSync('src/styles/focus_mode.css', 'utf8');

function extractVars(block: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of block.matchAll(/(--[\w-]+)\s*:\s*(#[0-9a-fA-F]{6})/g)) out[m[1]] = m[2].toLowerCase();
  return out;
}
function lum(hex: string): number {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}
function contrast(a: string, b: string): number {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

const MULTI_HUNK_PATCH = [
  '@@ -3,3 +3,4 @@ func Verify() {',
  ' ctx := load()',
  '-legacyCheck()',
  '+if token == "" {',
  '+  return errMissing',
  '@@ -12,2 +13,3 @@ func Refresh() {',
  ' cur := current()',
  '+rotate(cur)',
].join('\n');

function makeBundle(): ReviewBundle {
  return {
    schema_version: '1',
    source: 'local',
    repo: 'acme/guided-review',
    base_ref: 'main',
    head_ref: 'feat/viewer',
    title: 'Viewer Upgrade Review',
    summary: 'Tests folder tree, Diff Stats footer, hover trigger, syntax highlighting, context bars, and split bands.',
    focus_guide: ['Review auth.go first.'],
    line_breakdown: { prod_added: 6, prod_deleted: 2, test_added: 2, test_deleted: 0, style_added: 1, style_deleted: 0, other_added: 0, other_deleted: 0 },
    files: [
      { path: 'internal/auth/verifier.go', status: 'modified', additions: 4, deletions: 1, tier: 'must_read', patch: MULTI_HUNK_PATCH },
      { path: 'internal/auth/session.go', status: 'modified', additions: 2, deletions: 1, tier: 'must_read', patch: '@@ -1,2 +1,3 @@\n package auth\n+var SessionTimeout = 30\n-var OldTimeout = 10' },
      { path: 'frontend/styles/theme.css', status: 'modified', additions: 1, deletions: 0, tier: 'styles', patch: '@@ -1,1 +1,2 @@\n .a { color: red; }\n+.b { padding: 8px; }' },
      { path: 'README.md', status: 'modified', additions: 2, deletions: 0, tier: 'skim', patch: '@@ -1,1 +1,2 @@\n # Title\n+Use `npm test` to verify.' },
    ],
    findings: [],
  };
}

function StatefulShell({ bundle }: { bundle: ReviewBundle }) {
  const [viewMode, setViewMode] = useState<ViewMode>('risk');
  const [openSteps, setOpenSteps] = useState<Record<string, boolean>>({ guide: true, focus: true, findings: false, tests: false });
  const [expandedFiles, setExpandedFiles] = useState<Record<string, boolean>>(() => initialExpandedFiles(bundle.files));
  const [expandedBuckets, setExpandedBuckets] = useState<Record<string, boolean>>({});
  const [reviewedFiles, setReviewedFiles] = useState<Record<string, boolean>>({});
  const [activeFile, setActiveFile] = useState<string | null>(null);
  const [selectedLine, setSelectedLine] = useState<SelectedLine | null>(null);
  const [highlightedLine, setHighlightedLine] = useState<number | null>(null);

  const onJumpToFile = (path: string, line?: number, side?: CommentSide) => {
    setOpenSteps((p) => ({ ...p, focus: true }));
    const bucket = collapsedBucketForPath(bundle.files, path);
    if (bucket) setExpandedBuckets((p) => ({ ...p, [bucket]: true }));
    setExpandedFiles((p) => ({ ...p, [path]: true }));
    setActiveFile(path);
    setSelectedLine(line !== undefined ? (side ? { path, line, side } : { path, line }) : null);
    setHighlightedLine(line ?? null);
  };

  return (
    <ReviewActionsContext.Provider value={{ onStageComment: vi.fn(), onClearSelectedLine: () => setSelectedLine(null) }}>
      <WalkthroughShell
        bundle={bundle}
        viewMode={viewMode}
        onViewModeChange={setViewMode}
        openSteps={openSteps}
        onToggleStep={(k, open) => setOpenSteps((p) => ({ ...p, [k]: open }))}
        expandedFiles={expandedFiles}
        expandedBuckets={expandedBuckets}
        reviewedFiles={reviewedFiles}
        activeFile={activeFile}
        selectedLine={selectedLine}
        highlightedLine={highlightedLine}
        stagedComments={[]}
        onToggleBucket={(b) => setExpandedBuckets((p) => ({ ...p, [b]: !p[b] }))}
        onToggleExpand={(p) => { setActiveFile(p); setExpandedFiles((prev) => ({ ...prev, [p]: !prev[p] })); }}
        onToggleReviewed={(p, checked) => setReviewedFiles((prev) => ({ ...prev, [p]: checked }))}
        onSelectLine={(s) => { setActiveFile(s.path); setSelectedLine(s); setHighlightedLine(s.line); }}
        onJumpToFile={onJumpToFile}
      />
    </ReviewActionsContext.Provider>
  );
}

beforeEach(() => { window.localStorage.clear(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('#231 Deliverable 1: Collapsible folder-tree left nav and Diff Stats footer', () => {
  it('groups files into collapsible folders, rolls up reviewed checkmarks, jumps on click, and shows Diff Stats', () => {
    render(<StatefulShell bundle={makeBundle()} />);

    const sidebar = screen.getByTestId('file-tree-sidebar');
    const authDir = within(sidebar).getByTestId('tree-dir-internal/auth');
    expect(authDir).toHaveAttribute('aria-expanded', 'true');
    expect(authDir).toHaveAttribute('data-folder-state', 'none');
    expect(authDir).toHaveTextContent('0/2');

    // Collapse and re-expand folder
    fireEvent.click(authDir);
    expect(authDir).toHaveAttribute('aria-expanded', 'false');
    expect(within(sidebar).queryByTestId('tree-file-internal/auth/verifier.go')).not.toBeInTheDocument();
    fireEvent.click(authDir);
    expect(within(sidebar).getByTestId('tree-file-internal/auth/verifier.go')).toBeInTheDocument();

    // Mark one file reviewed -> folder state becomes partial (1/2)
    fireEvent.click(within(sidebar).getByTestId('tree-check-internal/auth/verifier.go'));
    expect(within(sidebar).getByTestId('tree-file-internal/auth/verifier.go')).toHaveAttribute('data-reviewed', 'true');
    expect(authDir).toHaveAttribute('data-folder-state', 'partial');
    expect(authDir).toHaveTextContent('1/2');

    // Mark second file reviewed -> folder state rolls up to all (2/2)
    fireEvent.click(within(sidebar).getByTestId('tree-check-internal/auth/session.go'));
    expect(authDir).toHaveAttribute('data-folder-state', 'all');
    expect(authDir).toHaveTextContent('2/2');

    // Click collapsed style file in tree -> expands bucket & marks active
    fireEvent.click(within(within(sidebar).getByTestId('tree-file-frontend/styles/theme.css')).getByRole('button', { name: /^theme\.css/i }));
    expect(document.querySelector('[data-file-path="frontend/styles/theme.css"]')).toHaveClass('is-active');

    // Diff Stats footer shows Files, Additions, Deletions, Lines
    const footer = screen.getByTestId('diff-stats-footer');
    expect(within(footer).getByTestId('stat-files')).toHaveTextContent('4');
    expect(within(footer).getByTestId('stat-additions')).toHaveTextContent('+9');
    expect(within(footer).getByTestId('stat-deletions')).toHaveTextContent('-2');
    expect(within(footer).getByTestId('stat-lines')).toHaveTextContent('11');
  });
});

describe('#231 Deliverable 2: Dynamic hover + gutter comment trigger in Unified and Split views', () => {
  it('hides + at rest via CSS, reveals on hover/focus, and opens focused inline composer in Unified and Split views', () => {
    expect(FOCUS_CSS).toMatch(/\.diff-line-select\s*\{[^}]*opacity:\s*0/);
    expect(FOCUS_CSS).toMatch(/\.diff-line:hover\s+\.diff-line-select[^{]*\{[^}]*opacity:\s*1/);

    render(<StatefulShell bundle={makeBundle()} />);

    // Unified view: click + gutter button -> opens and focuses inline comment box
    const unifiedBtn = screen.getByRole('button', { name: 'Select line 4 in internal/auth/verifier.go' });
    expect(unifiedBtn).toHaveAttribute('data-gutter-trigger', 'true');
    fireEvent.click(unifiedBtn);
    const unifiedBox = screen.getByTestId('inline-comment-box');
    expect(within(unifiedBox).getByLabelText(/Inline comment/i)).toHaveFocus();

    // Switch to Split view: click + gutter button -> opens and focuses inline comment box
    fireEvent.click(screen.getByTestId('diff-layout-split'));
    const splitBtn = screen.getByRole('button', { name: 'Select line 5 in internal/auth/verifier.go' });
    expect(splitBtn).toHaveAttribute('data-gutter-trigger', 'true');
    fireEvent.click(splitBtn);
    const splitBox = screen.getByTestId('inline-comment-box');
    expect(within(splitBox).getByLabelText(/Inline comment/i)).toHaveFocus();
  });
});

describe('#231 Deliverable 3: Syntax highlighting, context gap bars, and split diagonal-hatched bands', () => {
  it('tokenizes all 9 required languages and preserves exact text content', () => {
    const cases: Array<{ path: string; lang: SyntaxLanguage; sample: string; expectKind: string }> = [
      { path: 'a.go', lang: 'go', sample: 'func Verify(n int) string { return "ok" } // note', expectKind: 'keyword' },
      { path: 'a.py', lang: 'python', sample: 'def check(x=42): return "ok" # comment', expectKind: 'keyword' },
      { path: 'a.tsx', lang: 'ts', sample: 'export const count: number = 7;', expectKind: 'keyword' },
      { path: 'a.json', lang: 'json', sample: '{"enabled": true, "count": 3}', expectKind: 'key' },
      { path: 'a.yaml', lang: 'yaml', sample: 'timeout: 30 # seconds', expectKind: 'key' },
      { path: 'a.css', lang: 'css', sample: '.card { padding: 12px; }', expectKind: 'key' },
      { path: 'README.md', lang: 'markdown', sample: 'Run `npm test` now', expectKind: 'string' },
      { path: 'run.sh', lang: 'shell', sample: 'export PORT=8080 # dev', expectKind: 'keyword' },
      { path: 'App.swift', lang: 'swift', sample: 'struct User { let age = 21 }', expectKind: 'keyword' },
    ];

    for (const c of cases) {
      expect(detectLanguage(c.path)).toBe(c.lang);
      const tokens = tokenizeLine(c.sample, c.lang);
      expect(tokens.map((t) => t.text).join('')).toBe(c.sample);
      expect(tokens.some((t) => t.kind === c.expectKind), `${c.lang} should emit ${c.expectKind}`).toBe(true);
    }
  });

  it('meets WCAG 2.2 AA (>= 4.5:1) for all syntax token colors in light and dark modes', () => {
    const light = extractVars(FOCUS_CSS.match(/:root\s*\{([^}]*)\}/)?.[1] ?? '');
    const dark = { ...light, ...extractVars(FOCUS_CSS.match(/prefers-color-scheme:\s*dark\)\s*\{\s*:root\s*\{([^}]*)\}/)?.[1] ?? '') };
    const tokens = ['--syn-keyword', '--syn-string', '--syn-comment', '--syn-number', '--syn-type', '--syn-key'];

    for (const [themeName, palette] of [['light', light], ['dark', dark]] as const) {
      for (const tok of tokens) {
        expect(palette[tok], `${themeName} ${tok}`).toBeDefined();
        expect(contrast(palette[tok], palette['--card']), `${themeName} ${tok} on --card`).toBeGreaterThanOrEqual(4.5);
        expect(contrast(palette[tok], palette['--bg']), `${themeName} ${tok} on --bg`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it('renders clickable N unmodified lines context bars with live expansion and diff-only fallback', async () => {
    const loader = vi.fn().mockResolvedValue(['line7()', 'line8()', 'line9()', 'line10()', 'line11()', 'line12()']);
    const { rerender } = render(
      <DiffViewer
        path="internal/auth/verifier.go"
        patch={MULTI_HUNK_PATCH}
        onLoadContext={loader}
        selectedLine={null}
        stagedComments={[]}
        onSelectLine={vi.fn()}
      />,
    );

    // Gap between hunk 0 (lines 3..6) and hunk 1 (starts at 13) -> 6 unmodified lines (7..12)
    const betweenBar = within(screen.getByTestId('context-gap-gap-between-0-1')).getByRole('button');
    expect(betweenBar).toHaveTextContent('6 unmodified lines');
    fireEvent.click(betweenBar);
    await waitFor(() => expect(loader).toHaveBeenCalledWith(7, 12));
    expect(screen.getByText('line7()')).toBeInTheDocument();
    expect(betweenBar).toHaveTextContent('Hide 6 unmodified lines');

    // Fallback when context is unavailable (no loader and non-local source)
    rerender(
      <DiffViewer
        path="internal/auth/verifier.go"
        patch={MULTI_HUNK_PATCH}
        selectedLine={null}
        stagedComments={[]}
        onSelectLine={vi.fn()}
      />,
    );
    const beforeBar = within(screen.getByTestId('context-gap-gap-before-0')).getByRole('button');
    expect(beforeBar).toHaveTextContent('2 unmodified lines');
    fireEvent.click(beforeBar);
    expect(await screen.findByTestId('context-gap-notice-gap-before-0')).toHaveTextContent(/Lines 1–2 unchanged/i);
  });

  it('renders diagonal-hatched blank alignment bands for inserted/deleted gaps in Split view', () => {
    expect(FOCUS_CSS).toMatch(/\.split-cell-empty\s*\{[^}]*repeating-linear-gradient\(-45deg/);
    render(
      <DiffViewer
        path="internal/auth/verifier.go"
        patch={MULTI_HUNK_PATCH}
        diffLayout="split"
        selectedLine={null}
        stagedComments={[]}
        onSelectLine={vi.fn()}
      />,
    );
    const bands = document.querySelectorAll('.split-cell-empty[data-empty-band="true"]');
    expect(bands.length).toBeGreaterThan(0);
  });
});
