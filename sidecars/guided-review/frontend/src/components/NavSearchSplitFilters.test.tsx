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

import '@testing-library/jest-dom/vitest';
// @ts-expect-error -- node:fs has no bundled types in this package; Vitest runs these tests in Node.
import { readFileSync } from 'node:fs';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SelectedLine } from '../contracts/panel_contract';
import type { CommentSide, ReviewBundle } from '../contracts/review_bundle';
import { COLORBLIND_PATTERNS_STORAGE_KEY, DIFF_LAYOUT_STORAGE_KEY } from '../lib/display_prefs';
import { isWhitespaceOnlyPatch, matchesFileQuery } from '../lib/file_filters';
import { collapsedBucketForPath, initialExpandedFiles, type ViewMode } from '../lib/file_grouping';
import { buildSplitRows } from '../lib/split_diff';
import { parseUnifiedDiff } from '../lib/diff_parser';
import { WalkthroughShell } from './WalkthroughShell';

const FOCUS_CSS: string = readFileSync('src/styles/focus_mode.css', 'utf8');

function makeTestBundle(): ReviewBundle {
  return {
    schema_version: '1',
    source: 'local',
    repo: 'acme/guided-review',
    base_ref: 'main',
    head_ref: 'feat/nav-ux',
    title: 'Nav & UX Review',
    summary: 'Tests keyboard navigation, search, split diff, noise filters, and colorblind patterns.',
    focus_guide: ['Inspect auth first.'],
    line_breakdown: { prod_added: 20, prod_deleted: 5, test_added: 10, test_deleted: 0, style_added: 0, style_deleted: 0, other_added: 50, other_deleted: 2 },
    files: [
      {
        path: 'src/core/auth.ts',
        status: 'modified',
        additions: 4,
        deletions: 2,
        tier: 'must_read',
        patch: [
          '@@ -1,3 +1,4 @@ export function auth() {',
          ' const ok = true;',
          '-return oldVerify();',
          '+return verifySession();',
          '+auditLog();',
          '@@ -20,2 +21,3 @@ export function refresh() {',
          ' const tok = read();',
          '+rotateToken(tok);',
        ].join('\n'),
      },
      {
        path: 'src/core/format.ts',
        status: 'modified',
        additions: 1,
        deletions: 1,
        tier: 'skim',
        patch: '@@ -1,2 +1,2 @@\n-  const x = 1;\n+    const x = 1;\n',
      },
      {
        path: 'src/core/auth.test.ts',
        status: 'added',
        additions: 3,
        deletions: 0,
        tier: 'tests',
        patch: '@@ -0,0 +1,2 @@\n+test("hiddenNeedleInCollapsedTest", () => {\n+  expect(true).toBe(true);',
      },
      {
        path: 'package-lock.json',
        status: 'modified',
        additions: 20,
        deletions: 2,
        tier: 'generated',
        patch: '@@ -1,2 +1,2 @@\n- "version": "1.0.0"\n+ "version": "1.0.1"',
      },
      {
        path: 'src/__snapshots__/auth.snap',
        status: 'modified',
        additions: 2,
        deletions: 1,
        tier: 'skim',
        patch: '@@ -1,2 +1,2 @@\n-old snap\n+new snap',
      },
      {
        path: '.agent/graph.json',
        status: 'modified',
        additions: 10,
        deletions: 1,
        tier: 'skim',
        patch: '@@ -1,2 +1,2 @@\n-{"nodes":1}\n+{"nodes":2}',
      },
    ],
    findings: [],
  };
}

function StatefulWalkthrough({ bundle }: { bundle: ReviewBundle }) {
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
  );
}

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('#224 keyboard navigation and shortcut legend', () => {
  it('supports j/k file stepping, n/p hunk stepping, v mark-reviewed, and ? shortcut legend', () => {
    render(<StatefulWalkthrough bundle={makeTestBundle()} />);

    // j selects first file (src/core/auth.ts), second j moves to src/core/format.ts
    fireEvent.keyDown(window, { key: 'j' });
    expect(document.querySelector('[data-file-path="src/core/auth.ts"]')).toHaveClass('is-active');
    fireEvent.keyDown(window, { key: 'j' });
    expect(document.querySelector('[data-file-path="src/core/format.ts"]')).toHaveClass('is-active');

    // k steps back to src/core/auth.ts
    fireEvent.keyDown(window, { key: 'k' });
    expect(document.querySelector('[data-file-path="src/core/auth.ts"]')).toHaveClass('is-active');

    // v toggles reviewed on current active file
    fireEvent.keyDown(window, { key: 'v' });
    expect(document.querySelector('[data-file-path="src/core/auth.ts"]')).toHaveAttribute('data-reviewed', 'true');
    fireEvent.keyDown(window, { key: 'v' });
    expect(document.querySelector('[data-file-path="src/core/auth.ts"]')).toHaveAttribute('data-reviewed', 'false');

    // n jumps to next hunk (line 22 in src/core/auth.ts), p jumps back to first hunk
    fireEvent.keyDown(window, { key: 'n' });
    expect(screen.getByTestId('diff-line-src/core/auth.ts-22')).toHaveAttribute('data-highlighted', 'true');
    fireEvent.keyDown(window, { key: 'p' });
    expect(screen.getByTestId('diff-line-src/core/auth.ts-left-2')).toHaveAttribute('data-highlighted', 'true');

    // ? opens shortcut legend modal and Escape closes it
    fireEvent.keyDown(window, { key: '?' });
    expect(screen.getByTestId('shortcut-legend-modal')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('shortcut-legend-modal')).not.toBeInTheDocument();
  });

  it('ignores single-key shortcuts when focus is in an input, textarea, select, or contentEditable', () => {
    render(
      <div>
        <StatefulWalkthrough bundle={makeTestBundle()} />
        <textarea aria-label="notes" />
        <select aria-label="picker"><option>a</option></select>
        <div contentEditable="true" data-testid="editable-box" />
      </div>,
    );

    const searchInput = screen.getByLabelText(/Search PR files and diffs/i);
    const textarea = screen.getByLabelText('notes');
    const select = screen.getByLabelText('picker');
    const editable = screen.getByTestId('editable-box');

    for (const el of [searchInput, textarea, select, editable]) {
      fireEvent.keyDown(el, { key: '?' });
      expect(screen.queryByTestId('shortcut-legend-modal')).not.toBeInTheDocument();
      fireEvent.keyDown(el, { key: 'j' });
      expect(document.querySelector('[data-file-path="src/core/auth.ts"]')).not.toHaveClass('is-active');
    }
  });
});

describe('#224 PR-wide search', () => {
  it('focuses on / and Ctrl+Shift+F, finds matches in collapsed files, and expands/highlights on select', () => {
    render(<StatefulWalkthrough bundle={makeTestBundle()} />);

    const input = screen.getByLabelText(/Search PR files and diffs/i);
    fireEvent.keyDown(window, { key: '/' });
    expect(document.activeElement).toBe(input);

    input.blur();
    fireEvent.keyDown(window, { key: 'F', ctrlKey: true, shiftKey: true });
    expect(document.activeElement).toBe(input);

    // Search for a token inside a collapsed Tests bucket file
    expect(screen.queryByText(/hiddenNeedleInCollapsedTest/)).not.toBeInTheDocument();
    fireEvent.change(input, { target: { value: 'hiddenNeedleInCollapsedTest' } });
    const results = screen.getByTestId('pr-search-results');
    expect(screen.getByTestId('pr-search-count')).toHaveTextContent('1 match');
    fireEvent.click(within(results).getByRole('option'));

    expect(screen.getByTestId('diff-line-src/core/auth.test.ts-1')).toHaveAttribute('data-highlighted', 'true');
  });
});

describe('#224 Split vs Unified diff view', () => {
  it('aligns del/add pairs side-by-side and persists split preference in localStorage', () => {
    const hunks = parseUnifiedDiff('@@ -1,3 +1,4 @@\n ctx\n-oldA\n+newA\n+newB\n end');
    const rows = buildSplitRows(hunks[0].lines, 0);
    expect(rows).toHaveLength(4);
    expect(rows[1].left?.text).toBe('-oldA');
    expect(rows[1].right?.text).toBe('+newA');
    expect(rows[2].left).toBeUndefined();
    expect(rows[2].right?.text).toBe('+newB');

    render(<StatefulWalkthrough bundle={makeTestBundle()} />);
    expect(screen.getByTestId('diff-viewer')).toHaveAttribute('data-layout', 'unified');

    fireEvent.click(screen.getByTestId('diff-layout-split'));
    expect(screen.getByTestId('diff-viewer')).toHaveAttribute('data-layout', 'split');
    expect(screen.getAllByTestId('split-diff-hunk').length).toBeGreaterThan(0);
    expect(window.localStorage.getItem(DIFF_LAYOUT_STORAGE_KEY)).toBe('split');
  });

  it('automatically falls back to unified rendering on narrow viewports', () => {
    const origMatchMedia = window.matchMedia;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: (query: string) => ({
        matches: query.includes('max-width: 959px'),
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }),
    });
    try {
      render(<StatefulWalkthrough bundle={makeTestBundle()} />);
      fireEvent.click(screen.getByTestId('diff-layout-split'));
      expect(screen.getByTestId('split-narrow-fallback')).toBeInTheDocument();
      expect(screen.getByTestId('diff-viewer')).toHaveAttribute('data-layout', 'unified');
    } finally {
      Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: origMatchMedia });
    }
  });
});

describe('#224 File noise filters', () => {
  it('detects whitespace-only patches and supports plain text and glob matching', () => {
    expect(isWhitespaceOnlyPatch('@@ -1,2 +1,2 @@\n-  foo()\n+    foo()\n')).toBe(true);
    expect(isWhitespaceOnlyPatch('@@ -1,2 +1,2 @@\n-  foo()\n+  bar()\n')).toBe(false);
    expect(matchesFileQuery('src/core/auth.ts', 'auth')).toBe(true);
    expect(matchesFileQuery('src/core/auth.ts', 'src/**/*.ts')).toBe(true);
    expect(matchesFileQuery('src/core/auth.ts', '*.go')).toBe(false);
  });

  it('hides whitespace-only, lockfiles, snapshots, generated files, and glob mismatches with hidden-count indicator', () => {
    render(<StatefulWalkthrough bundle={makeTestBundle()} />);

    fireEvent.click(screen.getByTestId('filters-toggle'));
    fireEvent.click(screen.getByTestId('filter-hideWhitespace'));
    expect(document.querySelector('[data-file-path="src/core/format.ts"]')).toBeNull();
    expect(screen.getByTestId('hidden-files-indicator')).toHaveTextContent('1 of 6 files hidden');

    fireEvent.click(screen.getByTestId('filter-hideLockfiles'));
    fireEvent.click(screen.getByTestId('filter-hideSnapshots'));
    fireEvent.click(screen.getByTestId('filter-hideGenerated'));
    expect(document.querySelector('[data-file-path=".agent/graph.json"]')).toBeNull();
    expect(document.querySelector('[data-file-path="src/__snapshots__/auth.snap"]')).toBeNull();
    expect(screen.getByTestId('hidden-files-indicator')).toHaveTextContent('4 of 6 files hidden');

    fireEvent.click(screen.getByTestId('clear-noise-filters'));
    expect(screen.queryByTestId('hidden-files-indicator')).not.toBeInTheDocument();

    const pathFilter = screen.getByLabelText(/Filter file paths/i);
    fireEvent.change(pathFilter, { target: { value: 'src/core/*.ts' } });
    expect(document.querySelector('[data-file-path="src/core/auth.ts"]')).not.toBeNull();
    expect(document.querySelector('[data-file-path=".agent/graph.json"]')).toBeNull();
    expect(screen.getByTestId('hidden-files-indicator')).toHaveTextContent('3 of 6 files hidden');
  });
});

describe('#227/#244 Colorblind mode toggle and diff patterns', () => {
  it('renders Colorblind mode button with descriptive tooltip, toggles aria-pressed, and persists across reloads', () => {
    const first = render(<StatefulWalkthrough bundle={makeTestBundle()} />);
    expect(screen.getByTestId('walkthrough-shell')).toHaveAttribute('data-colorblind-patterns', 'false');
    expect(screen.queryByRole('button', { name: 'Diff patterns' })).not.toBeInTheDocument();

    const toggle = screen.getByRole('button', { name: 'Colorblind mode' });
    expect(toggle).toHaveAttribute('data-testid', 'colorblind-patterns-toggle');
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    const tooltip = toggle.getAttribute('title') ?? '';
    expect(tooltip).toMatch(/blue/i);
    expect(tooltip).toMatch(/orange/i);
    expect(tooltip).toMatch(/accent/i);
    expect(tooltip).toMatch(/red-green|accessibility/i);

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('walkthrough-shell')).toHaveAttribute('data-colorblind-patterns', 'true');
    expect(window.localStorage.getItem(COLORBLIND_PATTERNS_STORAGE_KEY)).toBe('true');
    first.unmount();

    // Reload restores persisted enabled preference
    const second = render(<StatefulWalkthrough bundle={makeTestBundle()} />);
    const restored = screen.getByRole('button', { name: 'Colorblind mode' });
    expect(restored).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('walkthrough-shell')).toHaveAttribute('data-colorblind-patterns', 'true');

    // Toggling off updates aria-pressed, DOM attribute, and persisted storage
    fireEvent.click(restored);
    expect(restored).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByTestId('walkthrough-shell')).toHaveAttribute('data-colorblind-patterns', 'false');
    expect(window.localStorage.getItem(COLORBLIND_PATTERNS_STORAGE_KEY)).toBe('false');
    second.unmount();

    render(<StatefulWalkthrough bundle={makeTestBundle()} />);
    expect(screen.getByRole('button', { name: 'Colorblind mode' })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByTestId('walkthrough-shell')).toHaveAttribute('data-colorblind-patterns', 'false');
  });

  it('replaces green/red fills with blue/orange backgrounds, diagonal stripes, and 4px left accent bars', () => {
    const addRule = FOCUS_CSS.match(/\[data-colorblind-patterns='true'\]\s+\.diff-line-add\s*\{([^}]*)\}/)?.[1] ?? '';
    const delRule = FOCUS_CSS.match(/\[data-colorblind-patterns='true'\]\s+\.diff-line-del\s*\{([^}]*)\}/)?.[1] ?? '';

    expect(addRule).toMatch(/background-color:\s*var\(--cb-add-bg\)/);
    expect(addRule).toMatch(/background-image:\s*repeating-linear-gradient\(\s*45deg/);
    expect(addRule).toContain('var(--cb-add-stripe)');
    expect(addRule).toMatch(/box-shadow:\s*inset\s+4px\s+0\s+0\s+var\(--cb-add-border\)/);

    expect(delRule).toMatch(/background-color:\s*var\(--cb-del-bg\)/);
    expect(delRule).toMatch(/background-image:\s*repeating-linear-gradient\(\s*-45deg/);
    expect(delRule).toContain('var(--cb-del-stripe)');
    expect(delRule).toMatch(/box-shadow:\s*inset\s+4px\s+0\s+0\s+var\(--cb-del-border\)/);
  });

  it('omits duplicate + and − prefixes from .diff-line-no::before', () => {
    expect(FOCUS_CSS).not.toMatch(/\.diff-line-no::before/);
  });

  it('preserves distinct selected, highlighted, and moved diff-line states after colorblind rules', () => {
    const addIdx = FOCUS_CSS.search(/\[data-colorblind-patterns='true'\]\s+\.diff-line-add\s*\{/);
    const delIdx = FOCUS_CSS.search(/\[data-colorblind-patterns='true'\]\s+\.diff-line-del\s*\{/);
    const movedMatch = FOCUS_CSS.match(/\[data-colorblind-patterns='true'\]\s+\.diff-line\.diff-line-moved\s*\{([^}]*)\}/);
    const selMatch = FOCUS_CSS.match(/\[data-colorblind-patterns='true'\]\s+\.diff-line\.is-selected,\s*\[data-colorblind-patterns='true'\]\s+\.diff-line\.is-highlighted\s*\{([^}]*)\}/);
    const addSelMatch = FOCUS_CSS.match(/\[data-colorblind-patterns='true'\]\s+\.diff-line-add\.is-selected,\s*\[data-colorblind-patterns='true'\]\s+\.diff-line-add\.is-highlighted\s*\{([^}]*)\}/);
    const delSelMatch = FOCUS_CSS.match(/\[data-colorblind-patterns='true'\]\s+\.diff-line-del\.is-selected,\s*\[data-colorblind-patterns='true'\]\s+\.diff-line-del\.is-highlighted\s*\{([^}]*)\}/);

    expect(addIdx).toBeGreaterThan(-1);
    expect(delIdx).toBeGreaterThan(-1);
    expect(movedMatch, 'moved override exists').not.toBeNull();
    expect(selMatch, 'selected/highlighted override exists').not.toBeNull();
    expect(addSelMatch, 'selected/highlighted add shadow override exists').not.toBeNull();
    expect(delSelMatch, 'selected/highlighted del shadow override exists').not.toBeNull();

    // Overrides must appear after the plain colorblind add/del rules in source order, with selection after moved
    expect(movedMatch!.index!).toBeGreaterThan(Math.max(addIdx, delIdx));
    expect(selMatch!.index!).toBeGreaterThan(movedMatch!.index!);
    expect(addSelMatch!.index!).toBeGreaterThan(selMatch!.index!);
    expect(delSelMatch!.index!).toBeGreaterThan(selMatch!.index!);

    // Moved and selected rows get distinct background fills and selection preserves both 4px accent bar and 1px outline
    expect(movedMatch![1]).toMatch(/background-color:\s*color-mix\(in srgb,\s*var\(--primary\)\s+6%,\s*var\(--card\)\)/);
    expect(selMatch![1]).toMatch(/background-color:\s*color-mix\(in srgb,\s*var\(--primary\)\s+16%,\s*var\(--card\)\)/);
    expect(selMatch![1]).toMatch(/box-shadow:\s*inset\s+0\s+0\s+0\s+1px\s+var\(--accent-text\)/);
    expect(addSelMatch![1]).toMatch(/box-shadow:\s*inset\s+4px\s+0\s+0\s+var\(--cb-add-border\),\s*inset\s+0\s+0\s+0\s+1px\s+var\(--accent-text\)/);
    expect(delSelMatch![1]).toMatch(/box-shadow:\s*inset\s+4px\s+0\s+0\s+var\(--cb-del-border\),\s*inset\s+0\s+0\s+0\s+1px\s+var\(--accent-text\)/);
  });
});
