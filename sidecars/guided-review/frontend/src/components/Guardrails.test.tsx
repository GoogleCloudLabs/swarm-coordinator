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

// Issue #257 item 2: error boundaries, empty filter states, retryable API errors, and the Approve guardrail.
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useState, type ComponentType, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReviewPanelProps } from '../contracts/panel_contract';
import type { FileEntry, ReviewBundle } from '../contracts/review_bundle';
import type { ViewMode } from '../lib/file_grouping';
import { ApiError } from '../lib/review_api';
import { ReviewActionsContext } from '../lib/review_actions_context';
import AskAgentPanel from '../panels/AskAgent.panel';
import ReviewActionsPanel from '../panels/ReviewActions.panel';
import { FileChaptersView } from './FileChaptersView';
import { FinishReviewPanel, type FinishReviewPanelProps } from './FinishReviewPanel';
import { InlineComposer } from './InlineComposer';
import { WalkthroughShell } from './WalkthroughShell';

const jsonResponse = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const FILES: FileEntry[] = [
  { path: 'internal/core/auth.go', status: 'modified', additions: 3, deletions: 1, tier: 'must_read', ticket_id: '7', patch: '@@ -5,2 +5,3 @@\n ok := true\n+verifyToken()\n }' },
];

const BUNDLE: ReviewBundle = {
  schema_version: '1', source: 'github', repo: 'acme/widget', pr_number: 42, base_ref: 'main', head_ref: 'feat/auth', title: 'PR #42',
  summary: 'S', files: FILES, findings: [],
  line_breakdown: { prod_added: 3, prod_deleted: 1, test_added: 0, test_deleted: 0, style_added: 0, style_deleted: 0, other_added: 0, other_deleted: 0 },
};

// New #257 modules load lazily so one missing module fails only the tests that need it.
const load = (spec: string): Promise<Record<string, unknown>> => import(/* @vite-ignore */ spec);

beforeEach(() => { window.localStorage.clear(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('#257: ErrorBoundary', () => {
  it('catches render errors and shows a fallback card with a reload action', async () => {
    const { ErrorBoundary } = (await load('./ErrorBoundary')) as {
      ErrorBoundary: ComponentType<{ children: ReactNode; onReload?: () => void; resetKey?: string }>;
    };
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const Boom = (): ReactNode => { throw new Error('kaboom'); };
    const onReload = vi.fn();
    render(<ErrorBoundary onReload={onReload}><Boom /></ErrorBoundary>);
    const fallback = screen.getByTestId('error-boundary-fallback');
    expect(fallback).toHaveAttribute('role', 'alert');
    expect(fallback).toHaveTextContent(/Something went wrong/i);
    fireEvent.click(within(fallback).getByRole('button', { name: /Reload/i }));
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it('renders children untouched and clears the fallback when resetKey changes', async () => {
    const { ErrorBoundary } = (await load('./ErrorBoundary')) as {
      ErrorBoundary: ComponentType<{ children: ReactNode; onReload?: () => void; resetKey?: string }>;
    };
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const Maybe = ({ fail }: { fail: boolean }): ReactNode => { if (fail) throw new Error('bad'); return <p>Healthy review</p>; };
    const { rerender } = render(<ErrorBoundary resetKey="a::1"><Maybe fail /></ErrorBoundary>);
    expect(screen.getByTestId('error-boundary-fallback')).toBeInTheDocument();
    rerender(<ErrorBoundary resetKey="b::2"><Maybe fail={false} /></ErrorBoundary>);
    expect(screen.queryByTestId('error-boundary-fallback')).not.toBeInTheDocument();
    expect(screen.getByText('Healthy review')).toBeInTheDocument();
  });
});

describe('#257: empty filter results', () => {
  const modes: ViewMode[] = ['risk', 'virtual', 'ticket'];
  for (const mode of modes) {
    it(`offers Reset filters when active filters hide every file in ${mode} mode`, () => {
      const onResetFilters = vi.fn();
      const props = {
        files: [] as FileEntry[], mode, onModeChange: vi.fn(), expandedFiles: {}, expandedBuckets: {}, reviewedFiles: {}, activeFile: null,
        selectedLine: null, highlightedLine: null, stagedComments: [], onToggleBucket: vi.fn(), onToggleExpand: vi.fn(),
        onToggleReviewed: vi.fn(), onSelectLine: vi.fn(), hiddenCount: 2, onResetFilters,
      };
      render(<FileChaptersView {...props} />);
      const empty = within(screen.getByRole('tabpanel')).getByTestId('filters-empty-state');
      expect(empty).toHaveTextContent('All files hidden by active filters');
      fireEvent.click(within(empty).getByRole('button', { name: 'Reset filters' }));
      expect(onResetFilters).toHaveBeenCalledTimes(1);
    });
  }

  it('does not label a genuinely empty PR as filtered', () => {
    render(
      <FileChaptersView files={[]} {...{ hiddenCount: 0, onResetFilters: vi.fn() }} mode="virtual" onModeChange={vi.fn()} expandedFiles={{}} expandedBuckets={{}} reviewedFiles={{}}
        activeFile={null} selectedLine={null} highlightedLine={null} stagedComments={[]} onToggleBucket={vi.fn()}
        onToggleExpand={vi.fn()} onToggleReviewed={vi.fn()} onSelectLine={vi.fn()} />,
    );
    expect(screen.queryByTestId('filters-empty-state')).not.toBeInTheDocument();
  });
});

describe('#257: empty filter wiring through WalkthroughShell', () => {
  function Shell() {
    const [viewMode, setViewMode] = useState<ViewMode>('risk');
    return (
      <WalkthroughShell bundle={BUNDLE} viewMode={viewMode} onViewModeChange={setViewMode} openSteps={{ guide: true, focus: true, findings: false, tests: false }}
        onToggleStep={vi.fn()} expandedFiles={{}} expandedBuckets={{}} reviewedFiles={{}} activeFile={null} selectedLine={null} highlightedLine={null}
        stagedComments={[]} onToggleBucket={vi.fn()} onToggleExpand={vi.fn()} onToggleReviewed={vi.fn()} onSelectLine={vi.fn()} onJumpToFile={vi.fn()} />
    );
  }

  for (const tab of ['Virtual File', 'By Ticket']) {
    it(`shows the empty state and restores files with Reset filters in ${tab}`, () => {
      render(<Shell />);
      fireEvent.click(screen.getByRole('tab', { name: tab }));
      expect(within(screen.getByRole('tabpanel')).getAllByTestId('file-diff-card')).toHaveLength(1);
      fireEvent.click(screen.getByTestId('filters-toggle'));
      fireEvent.change(screen.getByLabelText('Filter file paths'), { target: { value: 'zzz-no-such-file' } });
      const panel = screen.getByRole('tabpanel');
      expect(within(panel).queryAllByTestId('file-diff-card')).toHaveLength(0);
      const empty = within(panel).getByTestId('filters-empty-state');
      expect(empty).toHaveTextContent('All files hidden by active filters');
      fireEvent.click(within(empty).getByRole('button', { name: 'Reset filters' }));
      expect(within(screen.getByRole('tabpanel')).queryByTestId('filters-empty-state')).not.toBeInTheDocument();
      expect(within(screen.getByRole('tabpanel')).getAllByTestId('file-diff-card')).toHaveLength(1);
      expect(screen.getByLabelText('Filter file paths')).toHaveValue('');
    });
  }
});

describe('#257: plain-language API errors with retry', () => {
  it('translates API and network failures into plain language that keeps the server detail', async () => {
    const { friendlyError } = (await load('../lib/friendly_error')) as { friendlyError: (err: unknown) => string };
    expect(friendlyError(new TypeError('Failed to fetch'))).toMatch(/couldn.t reach the server/i);
    expect(friendlyError(new ApiError(502, 'bad gateway'))).toMatch(/try again/i);
    expect(friendlyError(new ApiError(502, 'bad gateway'))).toContain('bad gateway');
    expect(friendlyError(new ApiError(404, 'not found'))).toMatch(/check the repository/i);
    expect(friendlyError(new ApiError(401, 'no session'))).toMatch(/sign in/i);
    expect(friendlyError(new ApiError(422, 'PR is already merged'))).toContain('PR is already merged');
  });

  it('renders panel-feedback-err with a Retry button', async () => {
    const { ErrorNotice } = (await load('./ErrorNotice')) as { ErrorNotice: ComponentType<{ message: string; onRetry?: () => void }> };
    const onRetry = vi.fn();
    render(<ErrorNotice message="The server had a problem." onRetry={onRetry} />);
    const alert = screen.getByRole('alert');
    expect(alert).toHaveClass('panel-feedback-err');
    fireEvent.click(within(alert).getByRole('button', { name: /Retry/i }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('retries a failed inline Ask Agent question', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ error: 'qa backend down' }, 503))
      .mockResolvedValueOnce(jsonResponse({ answer: 'Recovered answer' }));
    render(
      <ReviewActionsContext.Provider value={{ onStageComment: vi.fn(), onClearSelectedLine: vi.fn(), qaMode: 'gemini', mode: 'hosted', provider: 'github', repo: 'acme/widget', refName: '42' }}>
        <InlineComposer selection={{ path: 'internal/core/auth.go', line: 6, text: '+verifyToken()', intent: 'ask' }} />
      </ReviewActionsContext.Provider>,
    );
    const card = screen.getByTestId('inline-comment-box');
    fireEvent.change(within(card).getByLabelText(/Ask Agent about selected lines/i), { target: { value: 'Is expiry checked?' } });
    fireEvent.click(within(card).getByRole('button', { name: /^Ask$/i }));
    const alert = await within(card).findByRole('alert');
    expect(alert).toHaveClass('panel-feedback-err');
    expect(alert).toHaveTextContent('qa backend down');
    expect(alert).toHaveTextContent(/try again/i);
    fireEvent.click(within(alert).getByRole('button', { name: /Retry/i }));
    expect(await within(card).findByText('Recovered answer')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('retries a failed PR drawer Ask Agent question', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ error: 'qa responder failed' }, 502))
      .mockResolvedValueOnce(jsonResponse({ answer: 'Drawer recovered' }));
    const props: ReviewPanelProps = {
      bundle: BUNDLE, provider: 'github', repo: 'acme/widget', refName: '42', mode: 'hosted', qaMode: 'gemini', authenticated: true,
      activeFile: null, selectedLine: null, stagedComments: [], onStageComment: vi.fn(), onRemoveComment: vi.fn(), onUpdateComment: vi.fn(),
      onClearComments: vi.fn(), onJumpToFile: vi.fn(), onClearSelectedLine: vi.fn(),
    };
    render(<AskAgentPanel {...props} />);
    const toggle = screen.getByRole('button', { name: /Ask Agent/i });
    if (toggle.getAttribute('aria-expanded') !== 'true') fireEvent.click(toggle);
    fireEvent.change(screen.getByLabelText(/Ask about this PR/i), { target: { value: 'Where are tests?' } });
    fireEvent.click(screen.getByRole('button', { name: /^Ask$/i }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('qa responder failed');
    expect(alert).toHaveTextContent(/try again/i);
    fireEvent.click(within(alert).getByRole('button', { name: /Retry/i }));
    expect(await screen.findByText('Drawer recovered')).toBeInTheDocument();
  });
});

describe('#257: ReviewActionsPanel submit retry', () => {
  it('shows a plain-language submit error and Retry re-submits the same decision', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ error: 'gateway down' }, 502))
      .mockResolvedValueOnce(jsonResponse({ ok: true }));
    const props: ReviewPanelProps = {
      bundle: BUNDLE, provider: 'github', repo: 'acme/widget', refName: '42', mode: 'hosted', authenticated: true, activeFile: null,
      selectedLine: null, stagedComments: [], onStageComment: vi.fn(), onRemoveComment: vi.fn(), onUpdateComment: vi.fn(),
      onClearComments: vi.fn(), onJumpToFile: vi.fn(), onClearSelectedLine: vi.fn(),
    };
    render(<ReviewActionsPanel {...props} />);
    fireEvent.click(screen.getByRole('button', { name: /Finish review/i }));
    fireEvent.change(screen.getByLabelText(/Review summary/i), { target: { value: 'Please split this.' } });
    fireEvent.click(screen.getByRole('button', { name: /^Request Changes$/i }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveClass('panel-feedback-err');
    expect(alert).toHaveTextContent(/try again/i);
    expect(alert).toHaveTextContent('gateway down');
    fireEvent.click(within(alert).getByRole('button', { name: /Retry/i }));
    expect(await screen.findByRole('status')).toHaveTextContent(/Request changes submitted/i);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const bodies = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
    expect(bodies[1]).toEqual(bodies[0]);
    expect(bodies[1]).toMatchObject({ action: 'request_changes', summary: 'Please split this.' });
  });
});

describe('#257: FinishReviewPanel guardrails', () => {
  function renderFinish(overrides: Partial<FinishReviewPanelProps & { onRetry: () => void }> = {}) {
    const props = {
      summary: '', onSummaryChange: vi.fn(), stagedComments: [], unreadMustRead: 2, totalMustRead: 3, submitting: null, error: '',
      onDecision: vi.fn(), onClose: vi.fn(), onUpdateComment: vi.fn(), onRemoveComment: vi.fn(), onJumpToFile: vi.fn(), ...overrides,
    };
    render(<FinishReviewPanel {...props} />);
    return props;
  }

  it('asks for inline confirmation before approving with unreviewed Must Read files', () => {
    const props = renderFinish();
    fireEvent.click(screen.getByRole('button', { name: /^Approve$/i }));
    expect(props.onDecision).not.toHaveBeenCalled();
    const confirm = screen.getByTestId('approve-confirm');
    expect(confirm).toHaveTextContent(/2 Must Read files/i);
    fireEvent.click(within(confirm).getByRole('button', { name: /Keep reviewing/i }));
    expect(screen.queryByTestId('approve-confirm')).not.toBeInTheDocument();
    expect(props.onDecision).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /^Approve$/i }));
    fireEvent.click(within(screen.getByTestId('approve-confirm')).getByRole('button', { name: /Approve anyway/i }));
    expect(props.onDecision).toHaveBeenCalledWith('approve');
  });

  it('approves straight away when every Must Read file is reviewed, and never gates other decisions', () => {
    const props = renderFinish({ unreadMustRead: 0 });
    fireEvent.click(screen.getByRole('button', { name: /^Approve$/i }));
    expect(props.onDecision).toHaveBeenCalledWith('approve');
    cleanup();
    const gated = renderFinish();
    fireEvent.click(screen.getByRole('button', { name: /^Request Changes$/i }));
    expect(gated.onDecision).toHaveBeenCalledWith('request_changes');
    expect(screen.queryByTestId('approve-confirm')).not.toBeInTheDocument();
  });

  it('offers Retry on a failed submit', () => {
    const onRetry = vi.fn();
    renderFinish({ error: 'The server had a problem. Details: temporary 500', onRetry });
    const alert = screen.getByRole('alert');
    expect(alert).toHaveClass('panel-feedback-err');
    fireEvent.click(within(alert).getByRole('button', { name: /Retry/i }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});
