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
import type { ReviewBundle } from '../contracts/review_bundle';
import { ExecutiveBrief } from './ExecutiveBrief';
import { FileChaptersView } from './FileChaptersView';
import { WalkthroughShell } from './WalkthroughShell';

afterEach(cleanup);

const sampleBundle: ReviewBundle = {
  schema_version: '1',
  source: 'local',
  repo: 'acme/guided-review',
  base_ref: 'main',
  head_ref: 'preview/wave-1',
  title: 'Wave 1: Focus Mode Shell',
  summary: 'Ports the calm 3-step Focus Mode walkthrough with strict risk tier separation.',
  focus_guide: [
    'Verify auth token isolation in internal/auth/session.go.',
    'Confirm test and style files stay collapsed by default.',
  ],
  line_breakdown: {
    prod_added: 60,
    prod_deleted: 10,
    test_added: 20,
    test_deleted: 0,
    style_added: 5,
    style_deleted: 0,
    other_added: 5,
    other_deleted: 0,
  },
  files: [
    {
      path: 'internal/auth/session.go',
      status: 'modified',
      additions: 40,
      deletions: 10,
      tier: 'must_read',
      virtual_unit: 'auth-session',
      ticket_id: '7',
      reasons: ['sensitive_path: auth'],
      patch: '@@ -12,2 +12,3 @@ func verify() {\n return nil\n+enforcePerUserToken()\n }',
    },
    {
      path: 'internal/ui/layout.go',
      status: 'modified',
      additions: 20,
      deletions: 0,
      tier: 'skim',
      virtual_unit: 'ui-layout',
      ticket_id: '8',
      patch: '@@ -1,1 +1,2 @@\n package ui\n+const Title = "Guided"',
    },
    {
      path: 'internal/auth/session_test.go',
      status: 'added',
      additions: 20,
      deletions: 0,
      tier: 'tests',
      virtual_unit: 'auth-session',
      ticket_id: '7',
      patch: '@@ -0,0 +1,2 @@\n+func TestSession(t *testing.T) {}',
    },
    {
      path: 'frontend/src/styles/app.css',
      status: 'modified',
      additions: 5,
      deletions: 0,
      tier: 'styles',
      patch: '@@ -1,1 +1,2 @@\n body {}\n+.focus {}',
    },
    {
      path: 'frontend/package-lock.json',
      status: 'modified',
      additions: 5,
      deletions: 0,
      tier: 'generated',
      patch: '@@ -1,1 +1,2 @@\n {}\n+// lock',
    },
  ],
  findings: [
    {
      severity: 'high',
      title: 'Check cookie SameSite attribute',
      detail: 'Ensure session cookie enforces Lax or Strict mode.',
      file: 'internal/auth/session.go',
      ticket_id: '7',
      resolved: false,
    },
  ],
};

describe('ExecutiveBrief (AC4)', () => {
  it('renders plain-English summary and 4-bucket LineBreakdown bar with percentages', () => {
    render(<ExecutiveBrief bundle={sampleBundle} />);
    expect(screen.getByText(sampleBundle.summary)).toBeInTheDocument();
    const breakdown = screen.getByTestId('line-breakdown');
    expect(within(breakdown).getByText(/Prod/i)).toBeInTheDocument();
    expect(within(breakdown).getByText(/70%/)).toBeInTheDocument();
    expect(within(breakdown).getByText(/Tests/i)).toBeInTheDocument();
    expect(within(breakdown).getByText(/20%/)).toBeInTheDocument();
    expect(within(breakdown).getByText(/Styles/i)).toBeInTheDocument();
    expect(within(breakdown).getByText(/Other/i)).toBeInTheDocument();
  });
});

describe('FileChaptersView (AC6, AC7, AC8, AC9)', () => {
  const baseProps = {
    files: sampleBundle.files,
    mode: 'risk' as const,
    onModeChange: vi.fn(),
    expandedFiles: {},
    expandedBuckets: {},
    reviewedFiles: {},
    activeFile: null,
    selectedLine: null,
    highlightedLine: null,
    stagedComments: [],
    onToggleBucket: vi.fn(),
    onToggleExpand: vi.fn(),
    onToggleReviewed: vi.fn(),
    onSelectLine: vi.fn(),
  };

  it('shows Must Read first, keeps diffs collapsed by default, and hides Tests/Styles/Generated behind Show N files', () => {
    render(<FileChaptersView {...baseProps} />);
    const mustRead = screen.getByTestId('tier-section-must_read');
    expect(within(mustRead).getByText('internal/auth/session.go')).toBeInTheDocument();
    expect(within(mustRead).queryByText('internal/auth/session_test.go')).not.toBeInTheDocument();
    expect(within(mustRead).queryByText('frontend/src/styles/app.css')).not.toBeInTheDocument();
    expect(within(mustRead).queryByText('frontend/package-lock.json')).not.toBeInTheDocument();

    // Collapsed by default: diff content is hidden until expanded
    expect(screen.queryByText(/enforcePerUserToken/)).not.toBeInTheDocument();

    // Tests, Styles, Generated are behind "Show N files" toggles
    expect(screen.getByRole('button', { name: /Show 1 file.*Tests/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Show 1 file.*Styles/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Show 1 file.*Generated/i })).toBeInTheDocument();
  });

  it('renders unified diff when expanded and emits onSelectLine when clicking a diff line', () => {
    const onSelectLine = vi.fn();
    render(
      <FileChaptersView
        {...baseProps}
        expandedFiles={{ 'internal/auth/session.go': true }}
        onSelectLine={onSelectLine}
      />,
    );
    expect(screen.getByText(/enforcePerUserToken/)).toBeInTheDocument();
    const lineBtn = screen.getByRole('button', { name: /Select line 13 in internal\/auth\/session\.go/i });
    fireEvent.click(lineBtn);
    expect(onSelectLine).toHaveBeenCalledWith({
      path: 'internal/auth/session.go',
      line: 13,
      side: 'RIGHT',
      text: '+enforcePerUserToken()',
    });
  });

  it('distinguishes LEFT deleted lines from RIGHT added lines at identical line numbers', () => {
    const onSelectLine = vi.fn();
    const fileWithDeletion = {
      ...sampleBundle.files[0],
      patch: '@@ -12,2 +12,2 @@ func verify() {\n-legacyVerify()\n+enforcePerUserToken()\n return nil',
    };
    const stagedComments = [
      { id: 'c-left', path: 'internal/auth/session.go', line: 12, side: 'LEFT' as const, body: 'Why remove legacyVerify?' },
      { id: 'c-right', path: 'internal/auth/session.go', line: 12, side: 'RIGHT' as const, body: 'Check nil token here' },
    ];
    render(
      <FileChaptersView
        {...baseProps}
        files={[fileWithDeletion]}
        expandedFiles={{ 'internal/auth/session.go': true }}
        selectedLine={{ path: 'internal/auth/session.go', line: 12, side: 'LEFT' }}
        stagedComments={stagedComments}
        onSelectLine={onSelectLine}
      />,
    );

    const delLine = screen.getByTestId('diff-line-internal/auth/session.go-left-12');
    const addLine = screen.getByTestId('diff-line-internal/auth/session.go-12');
    expect(delLine).toHaveAttribute('data-selected', 'true');
    expect(addLine).toHaveAttribute('data-selected', 'false');

    const delRow = delLine.parentElement!;
    const addRow = addLine.parentElement!;
    expect(within(delRow).getByText('Why remove legacyVerify?')).toBeInTheDocument();
    expect(within(delRow).queryByText('Check nil token here')).not.toBeInTheDocument();
    expect(within(addRow).getByText('Check nil token here')).toBeInTheDocument();
    expect(within(addRow).queryByText('Why remove legacyVerify?')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Select deleted line 12 in internal\/auth\/session\.go/i }));
    expect(onSelectLine).toHaveBeenCalledWith({
      path: 'internal/auth/session.go',
      line: 12,
      side: 'LEFT',
      text: '-legacyVerify()',
    });

    fireEvent.click(screen.getByRole('button', { name: /Select line 12 in internal\/auth\/session\.go/i }));
    expect(onSelectLine).toHaveBeenCalledWith({
      path: 'internal/auth/session.go',
      line: 12,
      side: 'RIGHT',
      text: '+enforcePerUserToken()',
    });
  });

  it('switches between By Risk Tier, Virtual File, and By Ticket view modes', () => {
    const onModeChange = vi.fn();
    const { rerender } = render(<FileChaptersView {...baseProps} onModeChange={onModeChange} />);
    fireEvent.click(screen.getByRole('tab', { name: /Virtual File/i }));
    expect(onModeChange).toHaveBeenCalledWith('virtual');

    rerender(<FileChaptersView {...baseProps} mode="virtual" onModeChange={onModeChange} />);
    expect(screen.getByTestId('virtual-unit-auth-session')).toBeInTheDocument();
    expect(within(screen.getByTestId('virtual-unit-auth-session')).getByText('internal/auth/session.go')).toBeInTheDocument();

    rerender(<FileChaptersView {...baseProps} mode="ticket" onModeChange={onModeChange} />);
    expect(screen.getByTestId('ticket-group-7')).toBeInTheDocument();
    expect(screen.getByTestId('ticket-group-unlinked')).toBeInTheDocument();
  });

  it('invokes onToggleReviewed when checking Mark Reviewed on a file card', () => {
    const onToggleReviewed = vi.fn();
    render(<FileChaptersView {...baseProps} onToggleReviewed={onToggleReviewed} />);
    const checkbox = screen.getByLabelText(/Mark internal\/auth\/session\.go reviewed/i);
    fireEvent.click(checkbox);
    expect(onToggleReviewed).toHaveBeenCalledWith('internal/auth/session.go', true);
  });
});

describe('WalkthroughShell (AC5)', () => {
  it('renders 3-step outline without Step 4 even with legacy openSteps.tests, plus Focus Guide and Findings jump', () => {
    const onJumpToFile = vi.fn();
    const { container } = render(
      <WalkthroughShell
        bundle={sampleBundle}
        viewMode="risk"
        onViewModeChange={vi.fn()}
        openSteps={{ guide: true, focus: true, findings: true, tests: true }}
        onToggleStep={vi.fn()}
        expandedFiles={{}}
        expandedBuckets={{}}
        reviewedFiles={{}}
        activeFile={null}
        selectedLine={null}
        highlightedLine={null}
        stagedComments={[]}
        onToggleBucket={vi.fn()}
        onToggleExpand={vi.fn()}
        onToggleReviewed={vi.fn()}
        onSelectLine={vi.fn()}
        onJumpToFile={onJumpToFile}
      />,
    );
    const nav = screen.getByRole('navigation', { name: /Review steps/i });
    const expectedSteps = [
      { key: 'guide', nav: /1 · Focus Guide/i, title: /Step 1 · Focus Guide/i },
      { key: 'focus', nav: /2 · Focus Code/i, title: /Step 2 · Focus Code & Chapters/i },
      { key: 'findings', nav: /3 · Findings/i, title: /Step 3 · Automated Findings/i },
    ];
    expect(within(nav).getAllByRole('button')).toHaveLength(expectedSteps.length);
    expect(container.querySelectorAll('.step-card')).toHaveLength(expectedSteps.length);
    for (const step of expectedSteps) {
      expect(within(nav).getByRole('button', { name: step.nav })).toBeInTheDocument();
      const card = document.getElementById(`step-${step.key}`);
      expect(card).not.toBeNull();
      expect(within(card!).getByText(step.title)).toBeInTheDocument();
    }

    expect(screen.queryByRole('button', { name: /4 · Tests & Verification/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/4 · Tests & Verification/i)).not.toBeInTheDocument();
    expect(document.getElementById('step-tests')).toBeNull();
    expect(screen.queryByRole('button', { name: /Expand test diffs/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Hide test diffs/i })).not.toBeInTheDocument();

    expect(screen.getByText('Verify auth token isolation in internal/auth/session.go.')).toBeInTheDocument();
    expect(screen.getByText('Check cookie SameSite attribute')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Jump to internal\/auth\/session\.go/i }));
    expect(onJumpToFile).toHaveBeenCalledWith('internal/auth/session.go');
  });

  it('keeps test files reachable via Step 2 Tests bucket, Virtual File/By Ticket views, and file-tree/search jumps', () => {
    const onToggleBucket = vi.fn();
    const onToggleExpand = vi.fn();
    const onToggleReviewed = vi.fn();
    const onJumpToFile = vi.fn();
    const baseShellProps = {
      bundle: sampleBundle,
      viewMode: 'risk' as const,
      onViewModeChange: vi.fn(),
      openSteps: { guide: true, focus: true, findings: false },
      onToggleStep: vi.fn(),
      expandedFiles: {},
      expandedBuckets: {},
      reviewedFiles: { 'internal/auth/session.go': true },
      activeFile: null,
      selectedLine: null,
      highlightedLine: null,
      stagedComments: [],
      onToggleBucket,
      onToggleExpand,
      onToggleReviewed,
      onSelectLine: vi.fn(),
      onJumpToFile,
    };

    const { rerender } = render(<WalkthroughShell {...baseShellProps} />);

    const testsSection = screen.getByTestId('tier-section-tests');
    const showBtn = within(testsSection).getByRole('button', { name: /Show 1 file \(Tests\)/i });
    expect(showBtn).toHaveAttribute('aria-expanded', 'false');
    expect(within(testsSection).queryByText('internal/auth/session_test.go')).not.toBeInTheDocument();
    fireEvent.click(showBtn);
    expect(onToggleBucket).toHaveBeenCalledWith('tests');

    rerender(<WalkthroughShell {...baseShellProps} expandedBuckets={{ tests: true }} />);
    const hideBtn = within(screen.getByTestId('tier-section-tests')).getByRole('button', { name: /Hide 1 file \(Tests\)/i });
    expect(hideBtn).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(hideBtn);
    expect(onToggleBucket).toHaveBeenCalledTimes(2);
    expect(onToggleBucket).toHaveBeenLastCalledWith('tests');

    const openTestsSection = screen.getByTestId('tier-section-tests');
    expect(within(openTestsSection).getByText('internal/auth/session_test.go')).toBeInTheDocument();
    expect(within(openTestsSection).queryByText(/TestSession/)).not.toBeInTheDocument();
    fireEvent.click(within(openTestsSection).getByRole('button', { name: /internal\/auth\/session_test\.go/i }));
    expect(onToggleExpand).toHaveBeenCalledWith('internal/auth/session_test.go');
    fireEvent.click(within(openTestsSection).getByLabelText(/Mark internal\/auth\/session_test\.go reviewed/i));
    expect(onToggleReviewed).toHaveBeenCalledWith('internal/auth/session_test.go', true);

    rerender(
      <WalkthroughShell
        {...baseShellProps}
        expandedBuckets={{ tests: true }}
        expandedFiles={{ 'internal/auth/session_test.go': true }}
      />,
    );
    expect(within(screen.getByTestId('tier-section-tests')).getByText(/TestSession/)).toBeInTheDocument();

    for (const viewCase of [
      { mode: 'virtual' as const, testId: 'virtual-unit-auth-session' },
      { mode: 'ticket' as const, testId: 'ticket-group-7' },
    ]) {
      rerender(<WalkthroughShell {...baseShellProps} viewMode={viewCase.mode} />);
      expect(within(screen.getByTestId(viewCase.testId)).getByText('internal/auth/session_test.go')).toBeInTheDocument();
    }

    rerender(<WalkthroughShell {...baseShellProps} viewMode="risk" />);
    const treeLeaf = screen.getByTestId('tree-file-internal/auth/session_test.go');
    fireEvent.click(within(treeLeaf).getByRole('button', { name: /^session_test\.go/i }));
    expect(onJumpToFile).toHaveBeenCalledWith('internal/auth/session_test.go', undefined, undefined);

    const searchInput = screen.getByLabelText(/Search PR files and diffs/i);
    fireEvent.change(searchInput, { target: { value: 'TestSession' } });
    fireEvent.click(screen.getByRole('option', { name: /internal\/auth\/session_test\.go:1/i }));
    expect(onJumpToFile).toHaveBeenCalledWith('internal/auth/session_test.go', 1, 'RIGHT');

    expect(screen.queryByRole('button', { name: /Expand test diffs/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Hide test diffs/i })).not.toBeInTheDocument();
  });
});
