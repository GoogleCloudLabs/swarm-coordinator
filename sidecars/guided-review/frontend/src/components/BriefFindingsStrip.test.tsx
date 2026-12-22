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
import { InvariantsStrip } from './InvariantsStrip';
import { TriagedFindings } from './TriagedFindings';
import { WalkthroughShell } from './WalkthroughShell';

const originalScrollIntoView = Element.prototype.scrollIntoView;
afterEach(() => {
  cleanup();
  Element.prototype.scrollIntoView = originalScrollIntoView;
});

const bundle: ReviewBundle = {
  schema_version: '1.0',
  source: 'local',
  repo: 'acme/guided-review',
  base_ref: 'main',
  head_ref: 'feat/scoped',
  title: 'Scoped review',
  summary: 'Scope local findings to the diff.',
  line_breakdown: {
    prod_added: 10, prod_deleted: 0, test_added: 0, test_deleted: 0,
    style_added: 0, style_deleted: 0, other_added: 0, other_deleted: 0,
  },
  files: [{ path: 'internal/auth.go', status: 'modified', additions: 10, deletions: 0, tier: 'must_read', patch: '@@ -1,1 +1,2 @@\n package auth\n+var x = 1' }],
  invariants: {
    gate_verdict: 'clean',
    signals: [{ id: 'line_cap', label: '150-line cap', status: 'pass', detail: 'All files <= 150 lines' }],
  },
  findings: [
    { severity: 'high', title: 'CODE_BUG', detail: 'Guard nil user', file: 'internal/auth.go', line: 42, ticket_id: '#7', resolved: false },
    { severity: 'low', title: 'WEAK_TESTS', detail: 'Assert concrete totals', ticket_id: '#7', resolved: true },
  ],
};

function renderShell(onToggleStep: (key: string, open: boolean) => void) {
  return (
    <WalkthroughShell
      bundle={bundle} viewMode="risk" onViewModeChange={vi.fn()}
      openSteps={{ guide: true, focus: false, findings: false, tests: false }} onToggleStep={onToggleStep}
      expandedFiles={{}} expandedBuckets={{}} reviewedFiles={{}} activeFile={null} selectedLine={null}
      highlightedLine={null} stagedComments={[]} onToggleBucket={vi.fn()} onToggleExpand={vi.fn()}
      onToggleReviewed={vi.fn()} onSelectLine={vi.fn()} onJumpToFile={vi.fn()}
    />
  );
}

describe('#243 AC4: top status strip never duplicates Step 3 findings', () => {
  it('renders no inline findings list and offers View findings instead of Show findings', () => {
    render(<InvariantsStrip bundle={bundle} />);
    const strip = screen.getByTestId('invariants-strip');
    expect(screen.queryByRole('button', { name: /Show findings/i })).toBeNull();
    fireEvent.click(within(strip).getByRole('button', { name: /View findings/i }));
    expect(within(strip).queryByTestId('triaged-findings')).toBeNull();
    expect(screen.queryByText('Guard nil user')).toBeNull();
  });

  it('View findings opens Step 3 and scrolls #step-findings into view', () => {
    const scrolled: Element[] = [];
    Element.prototype.scrollIntoView = function scrollSpy(this: Element) { scrolled.push(this); };
    const onToggleStep = vi.fn();
    const { rerender } = render(<><InvariantsStrip bundle={bundle} />{renderShell(onToggleStep)}</>);
    expect(screen.getAllByTestId('triaged-findings')).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: /View findings/i }));
    expect(onToggleStep).toHaveBeenCalledWith('findings', true);
    expect(scrolled).toContain(document.getElementById('step-findings'));
    expect(screen.getAllByTestId('triaged-findings')).toHaveLength(1);

    rerender(<InvariantsStrip bundle={bundle} />);
    onToggleStep.mockClear();
    fireEvent.click(screen.getByRole('button', { name: /View findings/i }));
    expect(onToggleStep).not.toHaveBeenCalled();
  });
});

describe('#243 AC5: plain-English labels and collapsed resolved findings', () => {
  it.each([
    ['clean', 'Checks passed'],
    ['pass', 'Checks passed'],
    ['fail', 'Checks failed'],
    ['warn', 'Checks need attention'],
  ])('gate verdict %s reads %s', (verdict, label) => {
    render(<InvariantsStrip bundle={{ ...bundle, invariants: { ...bundle.invariants!, gate_verdict: verdict } }} />);
    const badge = screen.getByTestId('gate-verdict-badge');
    expect(badge).toHaveTextContent(label);
    expect(badge).not.toHaveTextContent(/Gate:/);
  });

  it.each([
    ['pass', 'passed'],
    ['warn', 'needs attention'],
    ['fail', 'failed'],
  ])('shows signal status %s as %s', (status, word) => {
    const signals = [{ id: 'line_cap', label: '150-line cap', status, detail: '' }];
    render(<InvariantsStrip bundle={{ ...bundle, invariants: { gate_verdict: '', signals } }} />);
    expect(screen.getByTestId('invariant-signal-line_cap')).toHaveTextContent(`150-line cap: ${word}`);
  });

  it.each([
    ['SPEC', 'Spec gap'],
    ['PLAN', 'Plan gap'],
    ['INFRA', 'Build or CI issue'],
    ['Check cookie SameSite attribute', 'Check cookie SameSite attribute'],
  ])('labels finding title %s as %s', (title, label) => {
    render(<TriagedFindings findings={[{ severity: 'medium', title, detail: 'Some detail', resolved: false }]} onJumpToFile={vi.fn()} />);
    expect(screen.getByText(label)).toBeInTheDocument();
    if (title !== label) expect(screen.queryByText(title)).toBeNull();
  });

  it('labels CODE_BUG and WEAK_TESTS plainly and folds resolved findings behind a toggle', () => {
    render(<TriagedFindings findings={bundle.findings!} onJumpToFile={vi.fn()} />);
    expect(screen.getByText('Code issue')).toBeInTheDocument();
    expect(screen.getByText('Guard nil user')).toBeInTheDocument();
    expect(screen.queryByText('CODE_BUG')).toBeNull();
    expect(screen.queryByText('Assert concrete totals')).toBeNull();
    expect(screen.queryByTestId('findings-bucket-info')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Show 1 resolved' }));
    expect(screen.getByText('Test issue')).toBeInTheDocument();
    expect(screen.getByText('Assert concrete totals')).toBeInTheDocument();
    expect(screen.queryByText('WEAK_TESTS')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Hide resolved' }));
    expect(screen.queryByText('Assert concrete totals')).toBeNull();
    expect(screen.queryByTestId('findings-bucket-info')).toBeNull();
    expect(screen.getByRole('button', { name: 'Show 1 resolved' })).toBeInTheDocument();
  });

  it('renders no resolved toggle when every finding is open', () => {
    render(<TriagedFindings findings={[bundle.findings![0]]} onJumpToFile={vi.fn()} />);
    expect(screen.getByText('Guard nil user')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /resolved/i })).toBeNull();
  });

  it('keeps the resolved toggle when every finding is resolved', () => {
    const allResolved = bundle.findings!.map((f) => ({ ...f, resolved: true }));
    render(<TriagedFindings findings={allResolved} onJumpToFile={vi.fn()} />);
    expect(screen.queryByText('Guard nil user')).toBeNull();
    expect(screen.getByRole('button', { name: 'Show 2 resolved' })).toBeInTheDocument();
  });
});
