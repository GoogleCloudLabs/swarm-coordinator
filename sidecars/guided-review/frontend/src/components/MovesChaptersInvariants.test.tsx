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
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FileEntry, ReviewBundle } from '../contracts/review_bundle';
import { groupByTicket } from '../lib/file_grouping';
import { triageFindings } from '../lib/findings_triage';
import { DiffViewer } from './DiffViewer';
import { FileChaptersView } from './FileChaptersView';
import { InvariantsStrip } from './InvariantsStrip';
import { TriagedFindings } from './TriagedFindings';

afterEach(cleanup);

describe('#223: Move detection collapsing and raw-diff toggle in DiffViewer', () => {
  const patch = [
    '@@ -0,0 +1,8 @@',
    '+movedLine1()',
    '+movedLine2()',
    '+movedLine3()',
    '+movedLine4()',
    '+movedLine5()',
    '+modifiedBehavior()',
    '+extraLine()',
  ].join('\n');

  const movedBlocks = [
    {
      start_line: 1,
      end_line: 5,
      source_path: 'internal/old.go',
      source_start_line: 40,
      source_end_line: 44,
      exact: true,
    },
  ];

  it('collapses pure moved blocks behind an expandable banner while keeping modified lines visible', () => {
    render(
      <DiffViewer
        path="internal/new.go"
        patch={patch}
        movedBlocks={movedBlocks}
        selectedLine={null}
        stagedComments={[]}
        onSelectLine={vi.fn()}
      />,
    );

    const banner = screen.getByRole('button', {
      name: /Moved unchanged from internal\/old\.go:40-44 — Expand/i,
    });
    expect(banner).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('+movedLine1()')).not.toBeInTheDocument();
    expect(screen.getByText('+modifiedBehavior()')).toBeInTheDocument();

    fireEvent.click(banner);
    expect(banner).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('+movedLine1()')).toBeInTheDocument();
    expect(screen.getByText('+movedLine5()')).toBeInTheDocument();
  });

  it('toggles full raw diff to reveal all moved lines without banners', () => {
    render(
      <DiffViewer
        path="internal/new.go"
        patch={patch}
        movedBlocks={movedBlocks}
        selectedLine={null}
        stagedComments={[]}
        onSelectLine={vi.fn()}
      />,
    );

    const rawToggle = screen.getByRole('button', { name: /Show raw diff/i });
    fireEvent.click(rawToggle);
    expect(rawToggle).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('+movedLine1()')).toBeInTheDocument();
    expect(screen.queryByText(/Moved unchanged from/i)).not.toBeInTheDocument();
  });
});

describe('#225: By-Ticket logical chapters ordering, metadata, and progress', () => {
  const files: FileEntry[] = [
    { path: 'pkg/foo_test.go', status: 'added', additions: 20, deletions: 0, tier: 'tests', ticket_id: '225' },
    { path: 'pkg/core.go', status: 'modified', additions: 10, deletions: 2, tier: 'skim', ticket_id: '225' },
    { path: 'pkg/auth.go', status: 'modified', additions: 30, deletions: 5, tier: 'must_read', ticket_id: '225' },
    { path: 'README.md', status: 'modified', additions: 4, deletions: 1, tier: 'skim' },
  ];

  it('orders files within each ticket chapter Must Read -> Core -> Tests and falls back to Unassigned / Shared', () => {
    const groups = groupByTicket(files, {
      '225': { id: '225', title: 'By-Ticket chapters', url: 'https://github.com/acme/demo/issues/225' },
    });
    expect(groups.map((g) => g.ticketId)).toEqual(['225', 'unlinked']);
    expect(groups[0].files.map((f) => f.path)).toEqual(['pkg/auth.go', 'pkg/core.go', 'pkg/foo_test.go']);
    expect(groups[0].title).toBe('By-Ticket chapters');
    expect(groups[1].label).toBe('Unassigned / Shared');
  });

  it('renders ticket title, link, and per-chapter reviewed progress in By Ticket mode', () => {
    render(
      <FileChaptersView
        files={files}
        tickets={{ '225': { id: '225', title: 'By-Ticket chapters', url: 'https://github.com/acme/demo/issues/225' } }}
        mode="ticket"
        onModeChange={vi.fn()}
        expandedFiles={{}}
        expandedBuckets={{}}
        reviewedFiles={{ 'pkg/auth.go': true }}
        activeFile={null}
        selectedLine={null}
        highlightedLine={null}
        stagedComments={[]}
        onToggleBucket={vi.fn()}
        onToggleExpand={vi.fn()}
        onToggleReviewed={vi.fn()}
        onSelectLine={vi.fn()}
      />,
    );

    const chapter = screen.getByTestId('ticket-group-225');
    expect(within(chapter).getByRole('link', { name: 'Ticket #225' })).toHaveAttribute(
      'href',
      'https://github.com/acme/demo/issues/225',
    );
    expect(within(chapter).getByText('By-Ticket chapters')).toBeInTheDocument();
    expect(within(chapter).getByTestId('ticket-progress-225')).toHaveTextContent('1 / 3 reviewed');

    const cards = within(chapter).getAllByTestId('file-diff-card');
    expect(cards.map((c) => c.getAttribute('data-file-path'))).toEqual([
      'pkg/auth.go',
      'pkg/core.go',
      'pkg/foo_test.go',
    ]);
    expect(within(screen.getByTestId('ticket-group-unlinked')).getByText('Unassigned / Shared')).toBeInTheDocument();
  });
});

describe('#226: Invariants strip and severity-triaged findings', () => {
  const baseBundle: ReviewBundle = {
    schema_version: '1.0',
    source: 'local',
    repo: 'acme/demo',
    base_ref: 'main',
    head_ref: 'feat/test',
    title: 'Test PR',
    summary: 'Summary',
    line_breakdown: {
      prod_added: 10, prod_deleted: 0, test_added: 0, test_deleted: 0,
      style_added: 0, style_deleted: 0, other_added: 0, other_deleted: 0,
    },
    files: [{ path: 'internal/auth.go', status: 'modified', additions: 10, deletions: 0, tier: 'must_read' }],
  };

  it('degrades cleanly with no empty placeholder box when no invariants or findings exist', () => {
    const { container } = render(<InvariantsStrip bundle={baseBundle} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('renders gate verdict, invariant signals, and severity-triaged findings with jump links', () => {
    const onJumpToFile = vi.fn();
    const bundle: ReviewBundle = {
      ...baseBundle,
      invariants: {
        gate_verdict: 'pass',
        signals: [
          { id: 'line_cap', label: '150-line cap', status: 'pass', detail: 'All files <= 150 lines' },
          { id: 'adv_review', label: 'Adversarial review', status: 'warn', detail: '1 risky note' },
        ],
      },
      findings: [
        { severity: 'low', title: 'Add docstring', detail: 'Optional doc', file: 'internal/auth.go', resolved: false },
        { severity: 'high', title: 'Missing nil check', detail: 'Guard nil user', file: 'internal/auth.go', line: 42, resolved: false },
        { severity: 'medium', title: 'Retry backoff', detail: 'Consider jitter', file: 'internal/auth.go', resolved: true },
      ],
    };

    expect(triageFindings(bundle.findings).map((g) => g.bucket)).toEqual(['critical', 'risky', 'info']);

    render(<InvariantsStrip bundle={bundle} />);
    expect(screen.getByTestId('gate-verdict-badge')).toHaveTextContent('Checks passed');
    expect(screen.getByTestId('invariant-signal-line_cap')).toHaveTextContent('150-line cap: passed');
    expect(screen.getByTestId('invariant-signal-adv_review')).toHaveTextContent('Adversarial review: needs attention');
    expect(screen.getByTestId('strip-severity-critical')).toHaveTextContent('Critical: 1');
    expect(screen.queryByTestId('strip-severity-risky')).toBeNull();
    expect(screen.getByTestId('strip-severity-info')).toHaveTextContent('Info: 1');
    expect(screen.getByTestId('strip-findings-resolved')).toHaveTextContent('1 resolved');

    expect(screen.getByRole('button', { name: /View findings/i })).toBeInTheDocument();
    expect(screen.queryByTestId('triaged-findings')).toBeNull();

    cleanup();
    render(<TriagedFindings findings={bundle.findings!} onJumpToFile={onJumpToFile} />);
    const critBucket = screen.getByTestId('findings-bucket-critical');
    fireEvent.click(within(critBucket).getByRole('button', { name: /Jump to internal\/auth\.go:42/i }));
    expect(onJumpToFile).toHaveBeenCalledWith('internal/auth.go', 42);
  });
});
