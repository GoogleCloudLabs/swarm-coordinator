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

// Issue #245: Ask Agent kill switch hides the header drawer button and the inline Ask Agent tab.
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import type { ReviewPanelProps } from '../contracts/panel_contract';
import type { HeadsResponse, MeResponse, ReviewBundle } from '../contracts/review_bundle';
import AskAgentPanel from '../panels/AskAgent.panel';
import { openAskDrawerWith } from '../lib/ask_drawer_bus';
import { ReviewActionsContext } from '../lib/review_actions_context';
import { InlineComposer } from './InlineComposer';

const AUTH_PATH = 'internal/core/auth.go';
const AUTH_PATCH = '@@ -5,2 +5,3 @@ func Auth() {\n ok := true\n+verifyToken()\n }';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function makeBundle(): ReviewBundle {
  return {
    schema_version: '1', source: 'local', repo: 'acme/widget', base_ref: 'main', head_ref: 'feat/ask',
    title: 'Kill Switch PR', summary: 'Adds a kill switch.',
    line_breakdown: { prod_added: 1, prod_deleted: 0, test_added: 0, test_deleted: 0, style_added: 0, style_deleted: 0, other_added: 0, other_deleted: 0 },
    files: [{ path: AUTH_PATH, status: 'modified', additions: 1, deletions: 0, tier: 'must_read', patch: AUTH_PATCH }],
    findings: [],
  };
}

function makeProps(overrides: Partial<ReviewPanelProps> = {}): ReviewPanelProps {
  return {
    bundle: makeBundle(), provider: 'local', repo: 'acme/widget', refName: 'feat/ask',
    mode: 'local', qaMode: 'disabled', authenticated: true, activeFile: null, selectedLine: null,
    stagedComments: [], onStageComment: vi.fn(), onRemoveComment: vi.fn(), onUpdateComment: vi.fn(),
    onClearComments: vi.fn(), onJumpToFile: vi.fn(), onClearSelectedLine: vi.fn(), ...overrides,
  };
}

const askSelection = { path: AUTH_PATH, line: 6, side: 'RIGHT' as const, text: '+verifyToken()', intent: 'ask' as const };

beforeEach(() => { window.localStorage.clear(); window.history.replaceState({}, '', '/'); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('#245: Ask Agent kill switch (qa_mode "disabled")', () => {
  it('AskAgentPanel renders nothing when disabled, even when an inline handoff fires', () => {
    const { container } = render(<AskAgentPanel {...makeProps()} />);
    expect(container).toBeEmptyDOMElement();
    act(() => openAskDrawerWith({ question: 'q', response: { answer: 'a', citations: [] }, selection: askSelection }));
    expect(screen.queryByRole('dialog', { name: /Ask Agent/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Ask Agent$/i })).not.toBeInTheDocument();
  });

  it('AskAgentPanel still renders the header button when Ask Agent is enabled', () => {
    render(<AskAgentPanel {...makeProps({ qaMode: 'offline' })} />);
    expect(screen.getByRole('button', { name: /^Ask Agent$/i })).toBeInTheDocument();
  });

  it('InlineComposer hides the Ask Agent tab and renders only the comment form, even for an ask intent', () => {
    render(
      <ReviewActionsContext.Provider value={{ onStageComment: vi.fn(), onClearSelectedLine: vi.fn(), qaMode: 'disabled' }}>
        <InlineComposer selection={askSelection} />
      </ReviewActionsContext.Provider>,
    );
    const card = screen.getByTestId('inline-comment-box');
    expect(within(card).queryByRole('tab', { name: /^Ask Agent$/i })).not.toBeInTheDocument();
    expect(within(card).queryByLabelText(/Ask Agent about selected lines/i)).not.toBeInTheDocument();
    expect(within(card).getByLabelText(/Inline comment/i)).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: /Stage Comment/i })).toBeInTheDocument();
  });

  it('InlineComposer keeps both tabs when Ask Agent is enabled', () => {
    render(
      <ReviewActionsContext.Provider value={{ onStageComment: vi.fn(), onClearSelectedLine: vi.fn(), qaMode: 'gemini' }}>
        <InlineComposer selection={askSelection} />
      </ReviewActionsContext.Provider>,
    );
    expect(screen.getByRole('tab', { name: /^Ask Agent$/i })).toBeInTheDocument();
  });

  it('App with /api/me qa_mode "disabled" shows no Ask Agent entry points and never calls /api/review/ask', async () => {
    window.history.replaceState({}, '', '/local/feat/ask');
    const me = { authenticated: true, login: 'local', mode: 'local', qa_mode: 'disabled' } satisfies MeResponse;
    const heads: HeadsResponse = { heads: ['feat/ask'], default_base: 'main', repo: 'acme/widget' };
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith('/api/me')) return jsonResponse(me);
      if (url.startsWith('/api/heads')) return jsonResponse(heads);
      return jsonResponse(makeBundle());
    });

    render(<App />);
    expect(await screen.findByText('Kill Switch PR')).toBeInTheDocument();
    expect(within(screen.getByTestId('panel-slot-bar')).queryByRole('button', { name: /^Ask Agent$/i })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: `Select line 6 in ${AUTH_PATH}` }));
    const card = screen.getByTestId('inline-comment-box');
    expect(within(card).queryByRole('tab', { name: /^Ask Agent$/i })).not.toBeInTheDocument();
    expect(within(card).getByLabelText(/Inline comment/i)).toBeInTheDocument();
    expect(fetchSpy.mock.calls.some(([u]) => String(u).startsWith('/api/review/ask'))).toBe(false);
  });
});
