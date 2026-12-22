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

// Issues #228 & #237: offline notice, Ctrl/Meta+Enter, mode-aware draft label, citation scroll,
// header slide-over drawer, unified 2-tab inline card, handoffs, and wrapped citation pills.
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import type { ReviewPanelProps } from '../contracts/panel_contract';
import type { HeadsResponse, MeResponse, QAResponse, ReviewBundle } from '../contracts/review_bundle';
import AskAgentPanel from '../panels/AskAgent.panel';
import { DiffViewer } from './DiffViewer';
import { ReviewActionsContext } from '../lib/review_actions_context';

// @ts-expect-error -- node:fs has no bundled types in this package; Vitest runs these tests in Node.
import { readFileSync } from 'node:fs';

const cwd = (globalThis as unknown as { process: { cwd(): string } }).process.cwd();
const focusCss = readFileSync(`${cwd}/src/styles/focus_mode.css`, 'utf8');
const panelCss = readFileSync(`${cwd}/src/styles/review_panels.css`, 'utf8');

const AUTH_PATH = 'internal/core/auth.go';
const TEST_PATH = 'internal/core/auth_test.go';
const AUTH_PATCH = '@@ -5,2 +5,3 @@ func Auth() {\n ok := true\n+verifyToken()\n }';
const TEST_PATCH = '@@ -0,0 +1,2 @@\n+func TestAuth() {}\n+assertOK()';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function makeBundle(source: 'local' | 'github' = 'local'): ReviewBundle {
  return {
    schema_version: '1', source, repo: 'acme/widget', base_ref: 'main', head_ref: 'feat/ask',
    title: 'Ask Agent Upgrade', summary: 'Upgrades Ask Agent.',
    line_breakdown: { prod_added: 2, prod_deleted: 0, test_added: 2, test_deleted: 0, style_added: 0, style_deleted: 0, other_added: 0, other_deleted: 0 },
    files: [
      { path: AUTH_PATH, status: 'modified', additions: 1, deletions: 0, tier: 'must_read', patch: AUTH_PATCH },
      { path: TEST_PATH, status: 'added', additions: 2, deletions: 0, tier: 'tests', patch: TEST_PATCH },
    ],
    findings: [],
  };
}

function makeProps(overrides: Partial<ReviewPanelProps> = {}): ReviewPanelProps {
  return {
    bundle: makeBundle('local'), provider: 'local', repo: 'acme/widget', refName: 'feat/ask',
    mode: 'local', qaMode: 'offline', authenticated: true, activeFile: null, selectedLine: null,
    stagedComments: [], onStageComment: vi.fn(), onRemoveComment: vi.fn(), onUpdateComment: vi.fn(),
    onClearComments: vi.fn(), onJumpToFile: vi.fn(), onClearSelectedLine: vi.fn(), ...overrides,
  };
}

beforeEach(() => { window.localStorage.clear(); window.history.replaceState({}, '', '/'); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('#228: offline notice, Ctrl/Meta+Enter, draft label, and citation scroll', () => {
  it('shows mode-appropriate offline notice when qaMode is offline and hides it for gemini/vertex', () => {
    const { rerender } = render(<AskAgentPanel {...makeProps({ mode: 'local', qaMode: 'offline' })} />);
    fireEvent.click(screen.getByRole('button', { name: /^Ask Agent$/i }));
    const localNotice = screen.getByTestId('ask-agent-offline-notice');
    expect(localNotice).toHaveTextContent(/GEMINI_API_KEY/);
    expect(localNotice).toHaveTextContent(/GOOGLE_GENAI_USE_VERTEXAI=true/);
    expect(localNotice).toHaveTextContent(/GOOGLE_CLOUD_PROJECT/);

    rerender(<AskAgentPanel {...makeProps({ mode: 'hosted', qaMode: 'offline' })} />);
    const hostedNotice = screen.getByTestId('ask-agent-offline-notice');
    expect(hostedNotice).toHaveTextContent(/not configured on this server/i);
    expect(hostedNotice).not.toHaveTextContent(/GEMINI_API_KEY/);

    rerender(<AskAgentPanel {...makeProps({ mode: 'local', qaMode: 'gemini' })} />);
    expect(screen.queryByTestId('ask-agent-offline-notice')).not.toBeInTheDocument();

    rerender(<AskAgentPanel {...makeProps({ mode: 'hosted', qaMode: 'vertex' })} />);
    expect(screen.queryByTestId('ask-agent-offline-notice')).not.toBeInTheDocument();
  });

  it('submits on Ctrl+Enter and Meta+Enter, ignores plain Enter, and labels draft button by mode', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      jsonResponse({ answer: 'Done.', draft_comment: 'Check edge case.' } satisfies QAResponse),
    );
    const { rerender } = render(<AskAgentPanel {...makeProps({ mode: 'local', qaMode: 'gemini' })} />);
    fireEvent.click(screen.getByRole('button', { name: /^Ask Agent$/i }));
    const textarea = screen.getByLabelText(/Ask about this PR/i);

    fireEvent.change(textarea, { target: { value: 'Line 1' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(fetchMock).not.toHaveBeenCalled();

    fireEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true });
    expect(await screen.findByRole('button', { name: /^Stage Draft Comment$/i })).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    rerender(<AskAgentPanel {...makeProps({ mode: 'hosted', qaMode: 'vertex' })} />);
    await waitFor(() => expect(screen.getByRole('button', { name: /^Ask$/i })).toBeEnabled());
    fireEvent.change(textarea, { target: { value: 'Line 2' } });
    fireEvent.keyDown(textarea, { key: 'Enter', metaKey: true });
    expect(await screen.findByRole('button', { name: /^Stage as GitHub Comment$/i })).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('scrolls cited diff line into view and uses instant scroll under prefers-reduced-motion: reduce', async () => {
    window.history.replaceState({}, '', '/local/feat/ask');
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    const matchMediaMock = vi.fn((query: string) => ({
      matches: query.includes('prefers-reduced-motion'), media: query, onchange: null,
      addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
    })) as unknown as typeof window.matchMedia;
    window.matchMedia = matchMediaMock;

    const me: MeResponse = { authenticated: true, login: 'local', mode: 'local', qa_mode: 'vertex' };
    const heads: HeadsResponse = { heads: ['feat/ask'], default_base: 'main', repo: 'acme/widget' };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith('/api/me')) return jsonResponse(me);
      if (url.startsWith('/api/heads')) return jsonResponse(heads);
      if (url === '/api/review/ask') {
        return jsonResponse({
          answer: 'See test line 2.',
          citations: [{ path: TEST_PATH, start_line: 2, end_line: 2 }],
        } satisfies QAResponse);
      }
      return jsonResponse(makeBundle('local'));
    });

    render(<App />);
    expect(await screen.findByText('Ask Agent Upgrade')).toBeInTheDocument();
    fireEvent.click(within(screen.getByTestId('panel-slot-bar')).getByRole('button', { name: /^Ask Agent$/i }));
    const dialog = screen.getByRole('dialog', { name: /Ask Agent/i });
    fireEvent.change(within(dialog).getByLabelText(/Ask about this PR/i), { target: { value: 'Where is TestAuth?' } });
    fireEvent.keyDown(within(dialog).getByLabelText(/Ask about this PR/i), { key: 'Enter', ctrlKey: true });

    const cite = await within(dialog).findByRole('button', { name: `${TEST_PATH}:2` });
    fireEvent.click(cite);

    await waitFor(() => expect(scrollIntoView).toHaveBeenCalledWith({ behavior: 'instant', block: 'center' }));
    expect(scrollIntoView.mock.contexts[0]).toBe(screen.getByTestId(`diff-line-${TEST_PATH}-2`));
  });
});

describe('#237: header slide-over drawer, 2-tab inline card (Unified & Split), handoffs, and wrapped pills', () => {
  it('opens slide-over overlay dialog from header button and returns focus on Escape or Close', () => {
    render(<AskAgentPanel {...makeProps()} />);
    const trigger = screen.getByRole('button', { name: /^Ask Agent$/i });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveAttribute('aria-haspopup', 'dialog');

    fireEvent.click(trigger);
    const dialog = screen.getByRole('dialog', { name: /Ask Agent/i });
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: /Ask Agent/i })).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();

    fireEvent.click(trigger);
    fireEvent.click(within(screen.getByRole('dialog', { name: /Ask Agent/i })).getByRole('button', { name: /^Close$/i }));
    expect(screen.queryByRole('dialog', { name: /Ask Agent/i })).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('supports inline Ask Agent tab with Edit as comment and Open in PR drawer handoffs in App', async () => {
    window.history.replaceState({}, '', '/local/feat/ask');
    const me: MeResponse = { authenticated: true, login: 'local', mode: 'local', qa_mode: 'offline' };
    const heads: HeadsResponse = { heads: ['feat/ask'], default_base: 'main', repo: 'acme/widget' };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith('/api/me')) return jsonResponse(me);
      if (url.startsWith('/api/heads')) return jsonResponse(heads);
      if (url === '/api/review/ask') {
        return jsonResponse({
          answer: 'verifyToken checks signature.',
          citations: [{ path: AUTH_PATH, start_line: 6, end_line: 6 }],
          draft_comment: 'Add expiry check to verifyToken.',
        } satisfies QAResponse);
      }
      return jsonResponse(makeBundle('local'));
    });

    render(<App />);
    expect(await screen.findByText('Ask Agent Upgrade')).toBeInTheDocument();
    expect(screen.getByTestId('panel-slot-drawer')).toBeEmptyDOMElement();

    fireEvent.click(screen.getByRole('button', { name: `Select line 6 in ${AUTH_PATH}` }));
    const card = screen.getByTestId('inline-comment-box');
    fireEvent.click(within(card).getByRole('tab', { name: /^Ask Agent$/i }));
    expect(within(card).getByTestId('ask-agent-offline-notice')).toBeInTheDocument();
    expect(within(card).getByTestId('inline-ask-context')).toHaveTextContent(`Context: ${AUTH_PATH}:6 · 1 line`);

    const askInput = within(card).getByLabelText(/Ask Agent about selected lines/i);
    fireEvent.change(askInput, { target: { value: 'Does this check expiry?' } });
    fireEvent.keyDown(askInput, { key: 'Enter', ctrlKey: true });

    expect(await within(card).findByText('verifyToken checks signature.')).toBeInTheDocument();

    // Handoff 1: Open in PR drawer opens header slide-over dialog populated with question, answer, citations, context
    fireEvent.click(within(card).getByRole('button', { name: /Open in PR drawer/i }));
    const drawer = screen.getByRole('dialog', { name: /Ask Agent/i });
    expect(within(drawer).getByText('verifyToken checks signature.')).toBeInTheDocument();
    expect(within(drawer).getByTestId('ask-agent-context')).toHaveTextContent(`${AUTH_PATH}:6`);
    expect(within(drawer).getByLabelText(/Ask about this PR/i)).toHaveValue('Does this check expiry?');
    fireEvent.click(within(drawer).getByRole('button', { name: /^Close$/i }));

    // Handoff 2: Edit as comment switches inline card to Comment tab with pre-filled, focused textarea
    fireEvent.click(within(card).getByRole('button', { name: /Edit as comment/i }));
    const commentInput = within(card).getByLabelText(/Inline comment/i);
    expect(commentInput).toHaveValue('Add expiry check to verifyToken.');
    expect(commentInput).toHaveFocus();
    fireEvent.click(within(card).getByRole('button', { name: /Stage Comment/i }));
    expect(screen.getByText('Add expiry check to verifyToken.')).toBeInTheDocument();
  });

  it('renders the 2-tab inline card in Split diff mode too', () => {
    render(
      <ReviewActionsContext.Provider value={{ onStageComment: vi.fn(), onClearSelectedLine: vi.fn() }}>
        <DiffViewer
          path={AUTH_PATH} patch={AUTH_PATCH} diffLayout="split" stagedComments={[]} onSelectLine={vi.fn()}
          selectedLine={{ path: AUTH_PATH, line: 6, side: 'RIGHT', text: '+verifyToken()' }}
        />
      </ReviewActionsContext.Provider>,
    );
    const card = screen.getByTestId('inline-comment-box');
    expect(within(card).getByRole('tablist')).toBeInTheDocument();
    expect(within(card).getByRole('tab', { name: /^Comment$/i })).toBeInTheDocument();
    expect(within(card).getByRole('tab', { name: /^Ask Agent$/i })).toBeInTheDocument();
  });

  it('wraps long citation pills cleanly, hides empty drawer slot, and keeps coarse-pointer 44px floor', () => {
    expect(focusCss).toMatch(/\.panel-slot-drawer:empty[^{]*\{[^}]*display:\s*none/);
    expect(focusCss).toMatch(/\.panel-slot-bar\s*\{[^}]*display:\s*flex/);
    expect(panelCss).toMatch(/\.pill\.citation-pill\s*\{[^}]*max-width:\s*100%[^}]*white-space:\s*normal[^}]*overflow-wrap:\s*anywhere[^}]*text-align:\s*left/);
    expect(panelCss).toMatch(/\.ask-agent-drawer\.ask-agent-overlay\s*\{[^}]*position:\s*fixed[^}]*width:\s*min\(440px,\s*calc\(100vw - 24px\)\)/);
    expect(panelCss).toMatch(/@media \(pointer: coarse\)\s*\{[^}]*\.pill\.citation-pill[^}]*min-height:\s*44px/);
  });
});
