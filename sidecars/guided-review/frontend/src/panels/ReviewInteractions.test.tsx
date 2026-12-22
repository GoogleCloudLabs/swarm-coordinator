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
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import type { ReviewPanelProps, StagedComment } from '../contracts/panel_contract';
import type { HeadsResponse, MeResponse, QAResponse, ReviewBundle } from '../contracts/review_bundle';
import { DiffViewer } from '../components/DiffViewer';
import { ReviewActionsContext } from '../lib/review_actions_context';
import AskAgentPanel, { panelMeta as askAgentMeta } from './AskAgent.panel';
import ReviewActionsPanel, { panelMeta as reviewActionsMeta } from './ReviewActions.panel';

/** Opens the Finish review panel inside `scope` (the whole screen by default) and returns it. */
function openFinish(scope: HTMLElement = document.body): HTMLElement {
  const existing = within(scope).queryByRole('dialog', { name: /Finish review/i });
  if (existing) return existing;
  fireEvent.click(within(scope).getByRole('button', { name: /Finish review/i }));
  return within(scope).getByRole('dialog', { name: /Finish review/i });
}

const AUTH_PATCH = '@@ -5,2 +5,3 @@ func Auth() {\n ok := true\n+verifyToken()\n }';
const LEFT_PATCH = '@@ -5,2 +5,1 @@ func Auth() {\n-oldVerify()\n ok := true';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeBundle(overrides: Partial<ReviewBundle> = {}): ReviewBundle {
  return {
    schema_version: '1',
    source: 'github',
    repo: 'acme/widget',
    pr_number: 42,
    base_ref: 'main',
    head_ref: 'feat/auth-hardening',
    title: 'PR #42 Auth Hardening',
    summary: 'Hardens token verification.',
    focus_guide: ['Inspect internal/core/auth.go first.'],
    line_breakdown: {
      prod_added: 20,
      prod_deleted: 4,
      test_added: 12,
      test_deleted: 0,
      style_added: 0,
      style_deleted: 0,
      other_added: 0,
      other_deleted: 0,
    },
    files: [
      {
        path: 'internal/core/auth.go',
        status: 'modified',
        additions: 20,
        deletions: 4,
        tier: 'must_read',
        virtual_unit: 'core-auth',
        ticket_id: '8',
        patch: '@@ -5,2 +5,3 @@ func Auth() {\n ok := true\n+verifyToken()\n }',
      },
      {
        path: 'internal/core/auth_test.go',
        status: 'added',
        additions: 12,
        deletions: 0,
        tier: 'tests',
        virtual_unit: 'core-auth',
        ticket_id: '8',
        patch: '@@ -0,0 +1,2 @@\n+func TestAuth() {}\n+assertOK()',
      },
    ],
    findings: [],
    ...overrides,
  };
}

function makePanelProps(overrides: Partial<ReviewPanelProps> = {}): ReviewPanelProps {
  return {
    bundle: makeBundle(),
    provider: 'github',
    repo: 'acme/widget',
    refName: '42',
    mode: 'hosted',
    authenticated: true,
    activeFile: null,
    selectedLine: null,
    stagedComments: [],
    onStageComment: vi.fn(),
    onRemoveComment: vi.fn(),
    onUpdateComment: vi.fn(),
    onClearComments: vi.fn(),
    onJumpToFile: vi.fn(),
    onClearSelectedLine: vi.fn(),
    ...overrides,
  };
}

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState({}, '', '/');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('AC1: Panel auto-discovery and slot contracts', () => {
  it('auto-discovers AskAgent (bar, order 5) ahead of ReviewActions (bar, order 10) with an empty drawer slot', async () => {
    expect(reviewActionsMeta.slot).toBe('bar');
    expect(askAgentMeta.slot).toBe('bar');
    expect(askAgentMeta.order).toBeLessThan(reviewActionsMeta.order);

    window.history.replaceState({}, '', '/local/feat/auth-hardening');
    const me: MeResponse = { authenticated: true, login: 'local', mode: 'local', qa_mode: 'offline' };
    const heads: HeadsResponse = { heads: ['feat/auth-hardening'], default_base: 'main', repo: 'acme/widget' };

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith('/api/me')) return jsonResponse(me);
      if (url.startsWith('/api/heads')) return jsonResponse(heads);
      return jsonResponse(makeBundle({ source: 'local' }));
    });

    render(<App />);
    expect(await screen.findByText('PR #42 Auth Hardening')).toBeInTheDocument();

    const barSlot = screen.getByTestId('panel-slot-bar');
    const askBtn = within(barSlot).getByRole('button', { name: /^Ask Agent$/i });
    const finishBtn = within(barSlot).getByRole('button', { name: /Finish review/i });
    expect(askBtn).toHaveAttribute('aria-expanded', 'false');
    expect(askBtn.compareDocumentPosition(finishBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    const drawerSlot = screen.getByTestId('panel-slot-drawer');
    expect(drawerSlot).toBeEmptyDOMElement();

    const dialog = openFinish(barSlot);
    expect(within(dialog).getByRole('button', { name: /^Approve$/i })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: /^Request Changes$/i })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: /^Comment Only$/i })).toBeInTheDocument();
  });
});

describe('AC2 & AC3: Inline comment composer and staged comment management', () => {
  it('stages trimmed inline comment for selectedLine, rejects blank input, and supports Cancel (AC2)', () => {
    const onStageComment = vi.fn();
    const onClearSelectedLine = vi.fn();
    render(
      <ReviewActionsContext.Provider value={{ onStageComment, onClearSelectedLine }}>
        <DiffViewer
          path="internal/core/auth.go" patch={AUTH_PATCH} stagedComments={[]} onSelectLine={vi.fn()}
          selectedLine={{ path: 'internal/core/auth.go', line: 6, side: 'RIGHT', text: '+verifyToken()' }}
        />
      </ReviewActionsContext.Provider>,
    );

    expect(screen.getByTestId('inline-comment-box')).toHaveTextContent(/internal\/core\/auth\.go:6/);
    const input = screen.getByLabelText(/Inline comment/i);

    // Whitespace-only input must not stage
    fireEvent.change(input, { target: { value: '   ' } });
    fireEvent.click(screen.getByRole('button', { name: /Stage Comment/i }));
    expect(onStageComment).not.toHaveBeenCalled();

    // Valid body stages trimmed comment and clears selectedLine
    fireEvent.change(input, { target: { value: '  Validate token expiry before return  ' } });
    fireEvent.click(screen.getByRole('button', { name: /Stage Comment/i }));
    expect(onStageComment).toHaveBeenCalledWith({
      path: 'internal/core/auth.go',
      line: 6,
      side: 'RIGHT',
      body: 'Validate token expiry before return',
    });
    expect(onClearSelectedLine).toHaveBeenCalledTimes(1);

    // Cancel clears selectedLine without staging
    fireEvent.click(screen.getByRole('button', { name: /Cancel/i }));
    expect(onClearSelectedLine).toHaveBeenCalledTimes(2);
    expect(onStageComment).toHaveBeenCalledTimes(1);
  });

  it('lists pending staged comments with jump-to-line, inline edit, and remove controls (AC3)', () => {
    const stagedComments: StagedComment[] = [
      { id: 'c-1', path: 'internal/core/auth.go', line: 12, body: 'Check nil token' },
      { id: 'c-2', path: 'internal/core/session.go', line: 44, body: 'Avoid logging cookie' },
    ];
    const onJumpToFile = vi.fn();
    const onUpdateComment = vi.fn();
    const onRemoveComment = vi.fn();

    render(
      <ReviewActionsPanel
        {...makePanelProps({ stagedComments, onJumpToFile, onUpdateComment, onRemoveComment })}
      />,
    );
    openFinish();

    expect(screen.getByText('Check nil token')).toBeInTheDocument();
    expect(screen.getByText('Avoid logging cookie')).toBeInTheDocument();

    // Jump to file:line
    fireEvent.click(screen.getByRole('button', { name: /internal\/core\/auth\.go:12/i }));
    expect(onJumpToFile).toHaveBeenCalledWith('internal/core/auth.go', 12);

    // Inline edit on first comment
    const editButtons = screen.getAllByRole('button', { name: /^Edit$/i });
    fireEvent.click(editButtons[0]);
    const editInput = screen.getByLabelText(/Edit comment/i);
    expect(editInput).toHaveValue('Check nil token');

    // Blank edit is ignored
    fireEvent.change(editInput, { target: { value: '   ' } });
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    expect(onUpdateComment).not.toHaveBeenCalled();

    // Valid edit saves trimmed text
    fireEvent.change(editInput, { target: { value: '  Check nil and expired token  ' } });
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    expect(onUpdateComment).toHaveBeenCalledWith('c-1', 'Check nil and expired token');

    // Remove second comment
    const removeButtons = screen.getAllByRole('button', { name: /^Remove$/i });
    fireEvent.click(removeButtons[1]);
    expect(onRemoveComment).toHaveBeenCalledWith('c-2');
  });

  it('preserves LEFT side when staging, jumping, and submitting deleted-line comments and keeps line-less Ask Agent drafts clean', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({ ok: true }));
    const onStageComment = vi.fn();
    const onJumpToFile = vi.fn();
    const stagedComments: StagedComment[] = [
      { id: 'c-left', path: 'internal/core/auth.go', line: 5, side: 'LEFT', body: 'Keep legacy check' },
      { id: 'c-general', path: 'internal/core/auth.go', body: 'Document rotation policy' },
    ];

    const diff = render(
      <ReviewActionsContext.Provider value={{ onStageComment, onClearSelectedLine: vi.fn() }}>
        <DiffViewer
          path="internal/core/auth.go" patch={LEFT_PATCH} stagedComments={[]} onSelectLine={vi.fn()}
          selectedLine={{ path: 'internal/core/auth.go', line: 5, side: 'LEFT', text: '-oldVerify()' }}
        />
      </ReviewActionsContext.Provider>,
    );

    fireEvent.change(screen.getByLabelText(/Inline comment/i), { target: { value: 'Restore fallback' } });
    fireEvent.click(screen.getByRole('button', { name: /Stage Comment/i }));
    expect(onStageComment).toHaveBeenCalledWith({
      path: 'internal/core/auth.go',
      line: 5,
      side: 'LEFT',
      body: 'Restore fallback',
    });
    diff.unmount();

    render(<ReviewActionsPanel {...makePanelProps({ stagedComments, onJumpToFile })} />);
    openFinish();
    fireEvent.click(screen.getByRole('button', { name: /internal\/core\/auth\.go:5 \(LEFT\)/i }));
    expect(onJumpToFile).toHaveBeenCalledWith('internal/core/auth.go', 5, 'LEFT');

    fireEvent.click(screen.getByRole('button', { name: /^Comment Only$/i }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).comments).toEqual([
      { path: 'internal/core/auth.go', line: 5, side: 'LEFT', body: 'Keep legacy check' },
      { path: 'internal/core/auth.go', body: 'Document rotation policy' },
    ]);
  });
});

describe('AC4 & AC5: Live review decision submission and error preservation', () => {
  it('submits Approve, Request Changes, and Comment Only to POST /api/review/submit and clears staged comments (AC4)', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({ ok: true }));
    const onClearComments = vi.fn();
    const stagedComments: StagedComment[] = [
      { id: 'c-1', path: 'internal/core/auth.go', line: 6, body: 'Tighten check' },
    ];

    render(<ReviewActionsPanel {...makePanelProps({ stagedComments, onClearComments })} />);

    openFinish();
    fireEvent.change(screen.getByLabelText(/Review summary/i), { target: { value: 'Looks solid overall.' } });
    fireEvent.click(screen.getByRole('button', { name: /^Approve$/i }));
    fireEvent.click(screen.getByRole('button', { name: /Approve anyway/i }));

    await waitFor(() => {
      expect(onClearComments).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByRole('status')).toHaveTextContent(/approve|submitted/i);
    openFinish();
    const summaryInput = screen.getByLabelText(/Review summary/i);
    expect(summaryInput).toHaveValue('');

    const [firstUrl, firstInit] = fetchMock.mock.calls[0];
    expect(firstUrl).toBe('/api/review/submit');
    expect(firstInit?.method).toBe('POST');
    expect(firstInit?.credentials).toBe('same-origin');
    const firstBody = JSON.parse(String(firstInit?.body));
    expect(firstBody).toEqual({
      provider: 'github',
      repo: 'acme/widget',
      ref: '42',
      action: 'approve',
      summary: 'Looks solid overall.',
      comments: [{ path: 'internal/core/auth.go', line: 6, body: 'Tighten check' }],
    });
    expect('id' in firstBody.comments[0]).toBe(false);

    // Request Changes
    openFinish();
    await waitFor(() => expect(screen.getByRole('button', { name: /^Request Changes$/i })).toBeEnabled());
    fetchMock.mockResolvedValueOnce(jsonResponse({ ok: true }));
    fireEvent.change(screen.getByLabelText(/Review summary/i), { target: { value: 'Please add expiry check.' } });
    fireEvent.click(screen.getByRole('button', { name: /^Request Changes$/i }));
    expect(await screen.findByRole('status')).toHaveTextContent(/request changes submitted/i);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body)).action).toBe('request_changes');

    // Comment Only
    openFinish();
    await waitFor(() => expect(screen.getByRole('button', { name: /^Comment Only$/i })).toBeEnabled());
    fetchMock.mockResolvedValueOnce(jsonResponse({ ok: true }));
    fireEvent.change(screen.getByLabelText(/Review summary/i), { target: { value: 'Leaving a quick note.' } });
    fireEvent.click(screen.getByRole('button', { name: /^Comment Only$/i }));
    expect(await screen.findByRole('status')).toHaveTextContent(/comment submitted/i);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(JSON.parse(String(fetchMock.mock.calls[2][1]?.body)).action).toBe('comment');
  });

  it('displays server error alert and preserves staged comments and summary when submit fails (AC5)', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({ error: 'PR is already merged' }, 422));
    const onClearComments = vi.fn();
    const stagedComments: StagedComment[] = [
      { id: 'c-1', path: 'internal/core/auth.go', line: 6, body: 'Keep this comment' },
    ];

    render(<ReviewActionsPanel {...makePanelProps({ stagedComments, onClearComments })} />);

    openFinish();
    const summaryInput = screen.getByLabelText(/Review summary/i);
    fireEvent.change(summaryInput, { target: { value: 'Needs rework' } });
    fireEvent.click(screen.getByRole('button', { name: /^Request Changes$/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent('PR is already merged');
    expect(onClearComments).not.toHaveBeenCalled();
    expect(summaryInput).toHaveValue('Needs rework');
    expect(screen.getByText('Keep this comment')).toBeInTheDocument();
  });
});

describe('AC6, AC7, AC8: Ask Agent Q&A drawer, citations, and one-click draft staging', () => {
  it('toggles drawer, blocks blank questions, sends scoped POST /api/review/ask, and shows API errors (AC6)', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse({ answer: 'verifyToken validates the JWT signature and expiry.' } satisfies QAResponse),
    );

    render(
      <AskAgentPanel
        {...makePanelProps({
          activeFile: 'internal/core/auth.go',
          selectedLine: { path: 'internal/core/auth.go', line: 6, text: '+verifyToken()' },
        })}
      />,
    );

    // Drawer toggle open/close
    const toggleBtn = screen.getByRole('button', { name: /Ask Agent/i });
    const initialExpanded = toggleBtn.getAttribute('aria-expanded');
    fireEvent.click(toggleBtn);
    expect(toggleBtn.getAttribute('aria-expanded')).not.toBe(initialExpanded);
    if (toggleBtn.getAttribute('aria-expanded') === 'false') {
      fireEvent.click(toggleBtn);
    }
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'true');

    // Blank question is blocked
    const questionInput = screen.getByLabelText(/Ask about this PR/i);
    fireEvent.change(questionInput, { target: { value: '   ' } });
    fireEvent.click(screen.getByRole('button', { name: /^Ask$/i }));
    expect(fetchMock).not.toHaveBeenCalled();

    // Scoped live request
    fireEvent.change(questionInput, { target: { value: 'Does verifyToken check expiration?' } });
    fireEvent.click(screen.getByRole('button', { name: /^Ask$/i }));

    expect(await screen.findByText('verifyToken validates the JWT signature and expiry.')).toBeInTheDocument();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/review/ask');
    expect(init?.method).toBe('POST');
    expect(init?.credentials).toBe('same-origin');
    expect(JSON.parse(String(init?.body))).toEqual({
      provider: 'github',
      repo: 'acme/widget',
      ref: '42',
      question: 'Does verifyToken check expiration?',
      focus_path: 'internal/core/auth.go',
      selection: '+verifyToken()',
    });

    // API failure renders role="alert"
    await waitFor(() => expect(screen.getByRole('button', { name: /^Ask$/i })).toBeEnabled());
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'qa responder failed' }, 502));
    fireEvent.change(questionInput, { target: { value: 'Any edge cases?' } });
    fireEvent.click(screen.getByRole('button', { name: /^Ask$/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent('qa responder failed');
  });

  it('renders clickable file:line citation pills calling onJumpToFile(path, start_line) (AC7)', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse({
        answer: 'See both auth implementation and unit test.',
        citations: [
          { path: 'internal/core/auth.go', start_line: 6, end_line: 6 },
          { path: 'internal/core/auth_test.go', start_line: 2, end_line: 5 },
        ],
      } satisfies QAResponse),
    );
    const onJumpToFile = vi.fn();

    render(<AskAgentPanel {...makePanelProps({ onJumpToFile })} />);
    const toggleBtn = screen.getByRole('button', { name: /Ask Agent/i });
    if (toggleBtn.getAttribute('aria-expanded') === 'false') fireEvent.click(toggleBtn);

    fireEvent.change(screen.getByLabelText(/Ask about this PR/i), { target: { value: 'Where is auth tested?' } });
    fireEvent.click(screen.getByRole('button', { name: /^Ask$/i }));

    const authPill = await screen.findByRole('button', { name: /internal\/core\/auth\.go:6/i });
    const testPill = screen.getByRole('button', { name: /internal\/core\/auth_test\.go:2-5/i });

    fireEvent.click(authPill);
    expect(onJumpToFile).toHaveBeenCalledWith('internal/core/auth.go', 6);

    fireEvent.click(testPill);
    expect(onJumpToFile).toHaveBeenCalledWith('internal/core/auth_test.go', 2);
  });

  it('offers one-click Stage as GitHub Comment when draft_comment is non-empty and hides it when absent (AC8)', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    const onStageComment = vi.fn();

    // Case 1: draft_comment + citation -> anchors to first citation
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        answer: 'Expiry check is missing.',
        citations: [{ path: 'internal/core/auth.go', start_line: 6, end_line: 6 }],
        draft_comment: 'Please enforce token expiry here.',
      } satisfies QAResponse),
    );

    const { rerender } = render(<AskAgentPanel {...makePanelProps({ onStageComment })} />);
    const toggleBtn = screen.getByRole('button', { name: /Ask Agent/i });
    if (toggleBtn.getAttribute('aria-expanded') === 'false') fireEvent.click(toggleBtn);

    const input = screen.getByLabelText(/Ask about this PR/i);
    fireEvent.change(input, { target: { value: 'Draft a review comment' } });
    fireEvent.click(screen.getByRole('button', { name: /^Ask$/i }));

    const stageBtn = await screen.findByRole('button', { name: /Stage as GitHub Comment/i });
    fireEvent.click(stageBtn);
    expect(onStageComment).toHaveBeenCalledWith({
      path: 'internal/core/auth.go',
      line: 6,
      body: 'Please enforce token expiry here.',
    });
    expect(screen.getByRole('status')).toHaveTextContent(/staged/i);

    // Case 2: draft_comment with no citations -> falls back to selectedLine (and clears stale response while loading)
    rerender(
      <AskAgentPanel
        {...makePanelProps({
          onStageComment,
          selectedLine: { path: 'internal/core/session.go', line: 18 },
        })}
      />,
    );
    await waitFor(() => expect(screen.getByRole('button', { name: /^Ask$/i })).toBeEnabled());
    let resolveSecond!: (res: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => { resolveSecond = resolve; }));
    fireEvent.change(input, { target: { value: 'Check cookie security' } });
    fireEvent.click(screen.getByRole('button', { name: /^Ask$/i }));
    expect(screen.queryByRole('button', { name: /Stage as GitHub Comment/i })).not.toBeInTheDocument();
    resolveSecond(
      jsonResponse({
        answer: 'Cookie flag looks weak.',
        draft_comment: 'Set HttpOnly on session cookie.',
      } satisfies QAResponse),
    );
    expect(await screen.findByText('Cookie flag looks weak.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Stage as GitHub Comment/i }));
    expect(onStageComment).toHaveBeenCalledWith({
      path: 'internal/core/session.go',
      line: 18,
      body: 'Set HttpOnly on session cookie.',
    });

    // Case 3: no draft_comment -> button not rendered
    await waitFor(() => expect(screen.getByRole('button', { name: /^Ask$/i })).toBeEnabled());
    fetchMock.mockResolvedValueOnce(jsonResponse({ answer: 'No changes needed.' } satisfies QAResponse));
    fireEvent.change(input, { target: { value: 'Anything else?' } });
    fireEvent.click(screen.getByRole('button', { name: /^Ask$/i }));
    expect(await screen.findByText('No changes needed.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Stage as GitHub Comment/i })).not.toBeInTheDocument();

    // Case 4: deleted-line LEFT selection preserves side; unanchored draft omits line and side
    rerender(
      <AskAgentPanel
        {...makePanelProps({
          onStageComment,
          selectedLine: { path: 'internal/core/session.go', line: 9, side: 'LEFT', text: '-oldCheck()' },
        })}
      />,
    );
    await waitFor(() => expect(screen.getByRole('button', { name: /^Ask$/i })).toBeEnabled());
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        answer: 'Deleting oldCheck may break legacy clients.',
        draft_comment: 'Keep oldCheck behind a flag.',
      } satisfies QAResponse),
    );
    fireEvent.change(input, { target: { value: 'Is deleting oldCheck safe?' } });
    fireEvent.click(screen.getByRole('button', { name: /^Ask$/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Stage as GitHub Comment/i }));
    expect(onStageComment).toHaveBeenCalledWith({
      path: 'internal/core/session.go',
      line: 9,
      side: 'LEFT',
      body: 'Keep oldCheck behind a flag.',
    });

    rerender(<AskAgentPanel {...makePanelProps({ onStageComment, activeFile: 'internal/core/auth.go', selectedLine: null })} />);
    await waitFor(() => expect(screen.getByRole('button', { name: /^Ask$/i })).toBeEnabled());
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        answer: 'File-level doc missing.',
        draft_comment: 'Add package overview comment.',
      } satisfies QAResponse),
    );
    fireEvent.change(input, { target: { value: 'Any docs needed?' } });
    fireEvent.click(screen.getByRole('button', { name: /^Ask$/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Stage as GitHub Comment/i }));
    expect(onStageComment).toHaveBeenCalledWith({
      path: 'internal/core/auth.go',
      body: 'Add package overview comment.',
    });
  });
});

describe('AC9: Target reset and end-to-end App auto-discovered interaction flow', () => {
  it('clears stale Q&A answers and review status feedback when PR target changes', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (String(input) === '/api/review/submit') return jsonResponse({ ok: true });
      return jsonResponse({ answer: 'Old PR answer' } satisfies QAResponse);
    });

    const props = makePanelProps({ refName: '42' });
    const { rerender } = render(
      <>
        <ReviewActionsPanel {...props} />
        <AskAgentPanel {...props} />
      </>,
    );

    openFinish();
    fireEvent.click(screen.getByRole('button', { name: /^Approve$/i }));
    fireEvent.click(screen.getByRole('button', { name: /Approve anyway/i }));
    expect(await screen.findByRole('status')).toBeInTheDocument();

    const toggleBtn = screen.getByRole('button', { name: /Ask Agent/i });
    if (toggleBtn.getAttribute('aria-expanded') === 'false') fireEvent.click(toggleBtn);
    fireEvent.change(screen.getByLabelText(/Ask about this PR/i), { target: { value: 'Explain PR 42' } });
    fireEvent.click(screen.getByRole('button', { name: /^Ask$/i }));
    expect(await screen.findByText('Old PR answer')).toBeInTheDocument();

    const nextProps = makePanelProps({ refName: '99' });
    rerender(
      <>
        <ReviewActionsPanel {...nextProps} />
        <AskAgentPanel {...nextProps} />
      </>,
    );

    expect(screen.queryByText('Old PR answer')).not.toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('runs full App flow: click diff line -> stage/edit -> submit -> ask agent -> jump via citation -> stage draft', async () => {
    window.history.replaceState({}, '', '/local/feat/auth-hardening');
    const me: MeResponse = { authenticated: true, login: 'local', mode: 'local' };
    const heads: HeadsResponse = { heads: ['feat/auth-hardening'], default_base: 'main', repo: 'acme/widget' };

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.startsWith('/api/me')) return jsonResponse(me);
      if (url.startsWith('/api/heads')) return jsonResponse(heads);
      if (url === '/api/review/submit' && init?.method === 'POST') return jsonResponse({ ok: true });
      if (url === '/api/review/ask' && init?.method === 'POST') {
        return jsonResponse({
          answer: 'The assertion lives in auth_test.go line 2.',
          citations: [{ path: 'internal/core/auth_test.go', start_line: 2, end_line: 2 }],
          draft_comment: 'Add expiry assertion to TestAuth.',
        } satisfies QAResponse);
      }
      return jsonResponse(makeBundle({ source: 'local' }));
    });

    render(<App />);
    expect(await screen.findByText('PR #42 Auth Hardening')).toBeInTheDocument();

    // 1. The first Must Read diff (auth.go) is already open; click line 6 -> inline comment box under the line
    expect(screen.getByRole('button', { name: /Toggle diff for internal\/core\/auth\.go/i })).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(screen.getByRole('button', { name: /Select line 6 in internal\/core\/auth\.go/i }));

    fireEvent.change(screen.getByLabelText(/Inline comment/i), { target: { value: 'Check nil' } });
    fireEvent.click(screen.getByRole('button', { name: /Stage Comment/i }));

    // 2. Edit staged comment in the Finish review panel and submit Request Changes
    const barSlot = screen.getByTestId('panel-slot-bar');
    const dialog = openFinish(barSlot);
    fireEvent.click(within(dialog).getByRole('button', { name: /^Edit$/i }));
    fireEvent.change(within(dialog).getByLabelText(/Edit comment/i), { target: { value: 'Check nil and expiry' } });
    fireEvent.click(within(dialog).getByRole('button', { name: /^Save$/i }));

    fireEvent.change(within(dialog).getByLabelText(/Review summary/i), { target: { value: 'Fix auth check' } });
    fireEvent.click(within(dialog).getByRole('button', { name: /^Request Changes$/i }));

    await waitFor(() => {
      expect(within(barSlot).getByRole('status')).toHaveTextContent(/request changes|submitted/i);
    });
    const submitCall = fetchMock.mock.calls.find(([url]) => url === '/api/review/submit');
    expect(submitCall).toBeDefined();
    expect(JSON.parse(String(submitCall?.[1]?.body))).toEqual({
      provider: 'local',
      repo: 'acme/widget',
      ref: 'feat/auth-hardening',
      action: 'request_changes',
      summary: 'Fix auth check',
      comments: [{ path: 'internal/core/auth.go', line: 6, side: 'RIGHT', body: 'Check nil and expiry' }],
    });

    // 3. Ask Agent (header slide-over drawer) -> click citation pill -> expands collapsed Tests bucket & highlights line 2
    const toggleBtn = within(barSlot).getByRole('button', { name: /^Ask Agent$/i });
    if (toggleBtn.getAttribute('aria-expanded') === 'false') fireEvent.click(toggleBtn);
    const drawerDialog = screen.getByRole('dialog', { name: /Ask Agent/i });

    fireEvent.change(within(drawerDialog).getByLabelText(/Ask about this PR/i), { target: { value: 'Where are tests?' } });
    fireEvent.click(within(drawerDialog).getByRole('button', { name: /^Ask$/i }));

    const citationBtn = await within(drawerDialog).findByRole('button', { name: /internal\/core\/auth_test\.go:2/i });
    expect(screen.queryByText(/assertOK/)).not.toBeInTheDocument();
    fireEvent.click(citationBtn);

    expect(await screen.findByText(/assertOK/)).toBeInTheDocument();
    expect(screen.getByTestId('diff-line-internal/core/auth_test.go-2')).toHaveAttribute('data-highlighted', 'true');

    // 4. One-click Stage Draft Comment (Local Mode) -> appears in pending comments in the Finish review panel
    fireEvent.click(within(drawerDialog).getByRole('button', { name: /Stage Draft Comment/i }));
    expect(within(barSlot).getByText(/1 staged/i)).toBeInTheDocument();
    expect(within(openFinish(barSlot)).getByText('Add expiry assertion to TestAuth.')).toBeInTheDocument();
  });
});
