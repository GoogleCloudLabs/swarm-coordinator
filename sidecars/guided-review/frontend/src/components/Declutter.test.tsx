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

// Issue #257 item 1: declutter file rows, sidebars, findings, the inline composer, and dead CSS/exports.
import '@testing-library/jest-dom/vitest';
// @ts-expect-error -- node:fs has no bundled types in this package; Vitest runs these tests in Node.
import { existsSync, readFileSync } from 'node:fs';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FileEntry, ReviewBundle, ReviewFinding } from '../contracts/review_bundle';
import type { ViewMode } from '../lib/file_grouping';
import { ReviewActionsContext } from '../lib/review_actions_context';
import { ExecutiveBrief } from './ExecutiveBrief';
import { FileChaptersView } from './FileChaptersView';
import { FileTreeSidebar } from './FileTreeSidebar';
import { InlineComposer } from './InlineComposer';
import { TriagedFindings } from './TriagedFindings';

const FOCUS_CSS: string = readFileSync('src/styles/focus_mode.css', 'utf8');
const PANEL_CSS: string = readFileSync('src/styles/review_panels.css', 'utf8');
const ruleBody = (css: string, selector: string): string => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return css.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`))?.[1] ?? '';
};

const FILES: FileEntry[] = [
  { path: 'internal/core/auth.go', status: 'modified', additions: 30, deletions: 5, tier: 'must_read', virtual_unit: 'core-auth', ticket_id: '7', patch: '@@ -1,1 +1,2 @@\n a\n+b' },
  { path: 'docs/README.md', status: 'modified', additions: 2, deletions: 0, tier: 'skim', virtual_unit: 'docs', ticket_id: '7', patch: '@@ -1,1 +1,2 @@\n # T\n+x' },
];

function renderChapters(mode: ViewMode) {
  return render(
    <FileChaptersView files={FILES} mode={mode} onModeChange={vi.fn()} expandedFiles={{}} expandedBuckets={{}} reviewedFiles={{}}
      activeFile={null} selectedLine={null} highlightedLine={null} stagedComments={[]} onToggleBucket={vi.fn()}
      onToggleExpand={vi.fn()} onToggleReviewed={vi.fn()} onSelectLine={vi.fn()} />,
  );
}

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('#257: decluttered collapsed file rows', () => {
  it('visually hides the repeated Reviewed text while keeping the accessible checkbox label', () => {
    renderChapters('risk');
    const card = screen.getAllByTestId('file-diff-card')[0];
    const text = within(card).getByText('Reviewed');
    expect(text).toHaveClass('sr-only');
    expect(within(card).getByRole('checkbox', { name: /Mark internal\/core\/auth\.go reviewed/i })).toBeInTheDocument();
    expect(FOCUS_CSS).toMatch(/\.sr-only\s*\{[^}]*position:\s*absolute[^}]*\}/);
    expect(ruleBody(FOCUS_CSS, '.sr-only')).toMatch(/clip(-path)?:/);
  });

  it('tightens collapsed rows to a single ~52px line instead of wrapping pills onto a second row', () => {
    expect(ruleBody(FOCUS_CSS, '.file-card-toggle')).toMatch(/flex-wrap:\s*nowrap/);
    expect(ruleBody(FOCUS_CSS, '.file-card')).toMatch(/padding:\s*[4-6]px 12px/);
    const path = ruleBody(FOCUS_CSS, '.file-card-path');
    expect(path).toMatch(/text-overflow:\s*ellipsis/);
    expect(path).toMatch(/overflow:\s*hidden/);
    expect(path).toMatch(/white-space:\s*nowrap/);
  });

  it('omits the duplicate #ticket pill on file rows in By Ticket but keeps it in other modes', () => {
    renderChapters('ticket');
    for (const card of screen.getAllByTestId('file-diff-card')) expect(within(card).queryByText('#7')).not.toBeInTheDocument();
    cleanup();
    renderChapters('risk');
    expect(within(screen.getAllByTestId('file-diff-card')[0]).getByText('#7')).toBeInTheDocument();
  });

  it('styles skim tier pills in neutral gray rather than warning amber', () => {
    const body = ruleBody(FOCUS_CSS, '.tier-pill-skim');
    expect(body).not.toMatch(/tone-amber/);
    expect(body).toMatch(/color:\s*var\(--muted\)/);
  });
});

describe('#257: Executive Brief and sidebar duplication', () => {
  it('hides zero-count line breakdown entries from the legend and bar', () => {
    const bundle = {
      schema_version: '1', source: 'local', repo: 'acme/r', base_ref: 'main', head_ref: 'feat', title: 'T', summary: 'S', files: FILES,
      line_breakdown: { prod_added: 30, prod_deleted: 5, test_added: 2, test_deleted: 0, style_added: 0, style_deleted: 0, other_added: 0, other_deleted: 0 },
    } as ReviewBundle;
    render(<ExecutiveBrief bundle={bundle} />);
    const breakdown = screen.getByTestId('line-breakdown');
    expect(breakdown).toHaveTextContent('Prod · +30/-5');
    expect(breakdown).toHaveTextContent('Tests · +2/-0');
    expect(breakdown).not.toHaveTextContent(/Styles/);
    expect(breakdown).not.toHaveTextContent(/Other/);
    expect(breakdown.querySelector('[data-breakdown-bucket="styles"]')).toBeNull();
    expect(breakdown.querySelector('[data-breakdown-bucket="other"]')).toBeNull();
  });

  it('drops the duplicate Diff Stats card from the file tree sidebar', () => {
    render(<FileTreeSidebar files={FILES} reviewedFiles={{}} activeFile={null} onSelectFile={vi.fn()} onToggleReviewed={vi.fn()} />);
    expect(screen.queryByTestId('diff-stats-footer')).not.toBeInTheDocument();
    expect(screen.getByTestId('file-tree-sidebar')).not.toHaveTextContent(/Diff Stats/i);
    expect(existsSync('src/components/DiffStatsFooter.tsx')).toBe(false);
  });
});

describe('#257: findings print severity at bucket headers only', () => {
  it('keeps the severity pill in the bucket header and removes the repeated one from each finding', () => {
    const findings: ReviewFinding[] = [
      { severity: 'high', title: 'Token leak', detail: 'Logs token', file: 'a.go', line: 3, resolved: false },
      { severity: 'high', title: 'Missing check', detail: 'No expiry check', resolved: false },
    ];
    render(<TriagedFindings findings={findings} onJumpToFile={vi.fn()} />);
    const bucket = screen.getByTestId('findings-bucket-critical');
    expect(within(bucket).getByRole('heading', { level: 4 })).toHaveTextContent('Critical');
    const items = bucket.querySelectorAll('.finding-item');
    expect(items).toHaveLength(2);
    for (const item of items) {
      expect(item.querySelector('.severity-critical')).toBeNull();
      expect(item).not.toHaveTextContent('Critical');
    }
  });
});

describe('#257: InlineComposer shows the line location once', () => {
  function renderComposer() {
    return render(
      <ReviewActionsContext.Provider value={{ onStageComment: vi.fn(), onClearSelectedLine: vi.fn(), qaMode: 'offline', mode: 'local' }}>
        <InlineComposer selection={{ path: 'internal/core/auth.go', line: 6, text: '+verifyToken()' }} />
      </ReviewActionsContext.Provider>,
    );
  }

  it('uses only the scope chip for the location in the Comment tab', () => {
    renderComposer();
    const card = screen.getByTestId('inline-comment-box');
    expect(within(card).getAllByText(/internal\/core\/auth\.go:6/)).toHaveLength(1);
    expect(card.querySelector('.inline-composer-loc')).toHaveTextContent('internal/core/auth.go:6');
    expect(within(card).getByLabelText('Inline comment').getAttribute('placeholder') ?? '').not.toMatch(/auth\.go/);
  });

  it('uses the "Ask about this line…" placeholder and a location-free context summary in the Ask tab', () => {
    renderComposer();
    const card = screen.getByTestId('inline-comment-box');
    fireEvent.click(within(card).getByRole('tab', { name: /^Ask Agent$/i }));
    expect(within(card).getByLabelText(/Ask Agent about selected lines/i)).toHaveAttribute('placeholder', 'Ask about this line…');
    expect(within(card).getByTestId('inline-ask-context')).not.toHaveTextContent(/auth\.go/);
    expect(within(card).getAllByText(/internal\/core\/auth\.go:6/)).toHaveLength(1);
  });
});

describe('#257: gutter cue and dead code', () => {
  it('shows a faint resting cue on .diff-line-select and keeps full contrast on hover and selection', () => {
    const rest = ruleBody(FOCUS_CSS, '.diff-line-select');
    const opacity = Number(rest.match(/opacity:\s*([\d.]+)/)?.[1] ?? 'NaN');
    expect(opacity).toBeGreaterThan(0);
    expect(opacity).toBeLessThan(1);
    expect(FOCUS_CSS).toMatch(/\.diff-line:hover \.diff-line-select[^{]*\.diff-line\.is-selected \.diff-line-select[^{]*\{[^}]*opacity:\s*1/);
  });

  it('removes dead .invariants-findings-body CSS and the unused LineRangeActionBar component', () => {
    expect(FOCUS_CSS).not.toMatch(/\.invariants-findings-body/);
    expect(existsSync('src/components/LineRangeActionBar.tsx')).toBe(false);
    expect(PANEL_CSS).not.toMatch(/\.line-range-actions/);
    const modules = Object.keys(import.meta.glob('./*.tsx'));
    expect(modules).toContain('./LineRangeContext.tsx');
  });
});
