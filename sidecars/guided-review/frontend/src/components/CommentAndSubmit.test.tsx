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

// Issue #218: inline comment box under the selected line and a safe Finish review flow.
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import type { ReviewPanelProps, StagedComment } from '../contracts/panel_contract';
import type { MeResponse, ReviewBundle } from '../contracts/review_bundle';
import ReviewActionsPanel from '../panels/ReviewActions.panel';

// @ts-expect-error -- node:fs has no bundled types in this package; Vitest runs these tests in Node.
import { readFileSync } from 'node:fs';

const cwd = (globalThis as unknown as { process: { cwd(): string } }).process.cwd();
const readStyles = (name: string): string => readFileSync(`${cwd}/src/styles/${name}`, 'utf8');
const focusCss = readStyles('focus_mode.css');
const panelCss = readStyles('review_panels.css');

const AUTH = 'internal/core/auth.go';
const SESSION = 'internal/core/session.go';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function makeBundle(): ReviewBundle {
  return {
    schema_version: '1', source: 'local', repo: 'acme/widget', base_ref: 'main', head_ref: 'feat/auth',
    title: 'Auth hardening', summary: 'Hardens token checks.',
    line_breakdown: { prod_added: 3, prod_deleted: 0, test_added: 0, test_deleted: 0, style_added: 0, style_deleted: 0, other_added: 0, other_deleted: 0 },
    files: [
      { path: AUTH, status: 'modified', additions: 2, deletions: 0, tier: 'must_read', patch: '@@ -5,2 +5,4 @@\n ok := true\n+verifyToken()\n+checkExpiry()\n }' },
      { path: SESSION, status: 'modified', additions: 1, deletions: 0, tier: 'must_read', patch: '@@ -1,1 +1,2 @@\n a := 1\n+b := 2' },
    ],
    findings: [],
  };
}

/** When set, the next /api/review call fails once, like a transient server error on reload. */
let failNextReview = false;

function bundleFor(ref: string): ReviewBundle {
  return { ...makeBundle(), head_ref: ref, title: `Review ${ref}` };
}

/** Renders App on `ref`; /api/review answers with a bundle for whichever ref the request names. */
async function renderApp(ref = 'feat/auth') {
  window.history.replaceState({}, '', `/local/${ref}`);
  const me: MeResponse = { authenticated: true, login: 'local', mode: 'local' };
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input);
    if (url.startsWith('/api/me')) return jsonResponse(me);
    if (url.startsWith('/api/heads')) return jsonResponse({ heads: [], default_base: 'main', repo: 'acme/widget' });
    if (url.startsWith('/api/review/submit')) return jsonResponse({ ok: true });
    const asked = new URL(url, 'http://localhost').searchParams.get('ref') || ref;
    if (failNextReview) { failNextReview = false; return jsonResponse({ error: 'temporary 500' }, 500); }
    return jsonResponse(bundleFor(asked));
  });
  const view = render(<App />);
  expect(await screen.findByText(`Review ${ref}`)).toBeInTheDocument();
  return view;
}

async function loadRef(ref: string) {
  fireEvent.change(screen.getByLabelText('Branch or ref'), { target: { value: ref } });
  fireEvent.click(screen.getByRole('button', { name: /^Load$/ }));
  expect(await screen.findByText(`Review ${ref}`)).toBeInTheDocument();
}

/** Opens the auth.go diff if it is collapsed, so these tests do not depend on which diff starts open. */
function openAuthDiff() {
  const toggle = screen.getByRole('button', { name: `Toggle diff for ${AUTH}` });
  if (toggle.getAttribute('aria-expanded') !== 'true') fireEvent.click(toggle);
}

function stageOnLine6(body: string) {
  openAuthDiff();
  fireEvent.click(screen.getByRole('button', { name: `Select line 6 in ${AUTH}` }));
  fireEvent.change(screen.getByLabelText(/Inline comment/i), { target: { value: body } });
  fireEvent.click(screen.getByRole('button', { name: /Stage Comment/i }));
}

function baseProps(overrides: Partial<ReviewPanelProps> = {}): ReviewPanelProps {
  return {
    bundle: makeBundle(), provider: 'local', repo: 'acme/widget', refName: 'feat/auth', mode: 'local', authenticated: true,
    activeFile: null, selectedLine: null, stagedComments: [],
    onStageComment: vi.fn(), onRemoveComment: vi.fn(), onUpdateComment: vi.fn(), onClearComments: vi.fn(),
    onJumpToFile: vi.fn(), onClearSelectedLine: vi.fn(), ...overrides,
  };
}

beforeEach(() => { failNextReview = false; window.localStorage.clear(); window.history.replaceState({}, '', '/'); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('#218 AC1/AC2: comment box lives under the selected line', () => {
  it('renders the composer inside the diff, not in the header bar slot', async () => {
    await renderApp();
    openAuthDiff();
    fireEvent.click(screen.getByRole('button', { name: `Select line 6 in ${AUTH}` }));
    const box = screen.getByTestId('inline-comment-box');
    expect(box.closest('[data-testid="diff-viewer"]')).not.toBeNull();
    expect(within(screen.getByTestId('panel-slot-bar')).queryByLabelText(/Inline comment/i)).not.toBeInTheDocument();
    expect(within(screen.getByTestId('focus-header')).queryByLabelText(/Inline comment/i)).not.toBeInTheDocument();
  });

  it('stages from the inline composer and shows the comment at its line', async () => {
    await renderApp();
    openAuthDiff();
    fireEvent.click(screen.getByRole('button', { name: `Select line 6 in ${AUTH}` }));
    fireEvent.change(screen.getByLabelText(/Inline comment/i), { target: { value: '  Check nil  ' } });
    fireEvent.click(screen.getByRole('button', { name: /Stage Comment/i }));
    expect(screen.queryByLabelText(/Inline comment/i)).not.toBeInTheDocument();
    expect(within(screen.getByTestId('diff-viewer')).getByText('Check nil')).toBeInTheDocument();
    expect(within(screen.getByTestId('panel-slot-bar')).getByText(/1 staged/i)).toBeInTheDocument();
  });

  it('Escape closes the composer and clears the selection without staging', async () => {
    await renderApp();
    openAuthDiff();
    fireEvent.click(screen.getByRole('button', { name: `Select line 6 in ${AUTH}` }));
    const input = screen.getByLabelText(/Inline comment/i);
    fireEvent.change(input, { target: { value: 'draft' } });
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByLabelText(/Inline comment/i)).not.toBeInTheDocument();
    expect(screen.getByTestId(`diff-line-${AUTH}-6`)).toHaveAttribute('data-selected', 'false');
    expect(within(screen.getByTestId('panel-slot-bar')).queryByText(/staged/i)).not.toBeInTheDocument();
  });
});

describe('#218 AC3/AC4/AC7: staged comments are kept per repository and ref', () => {
  it('drops ref A comments from the header and diff on ref B and restores them on return', async () => {
    await renderApp('feat/a');
    stageOnLine6('note on ref A');
    const bar = () => screen.getByTestId('panel-slot-bar');
    expect(within(bar()).getByText(/1 staged/i)).toBeInTheDocument();
    expect(screen.getAllByText('note on ref A').length).toBeGreaterThan(0);
    await loadRef('feat/b');
    expect(within(bar()).queryByText(/staged/i)).not.toBeInTheDocument();
    expect(screen.queryByText('note on ref A')).not.toBeInTheDocument();
    await loadRef('feat/a');
    expect(within(bar()).getByText(/1 staged/i)).toBeInTheDocument();
    openAuthDiff();
    expect(within(screen.getByTestId('diff-viewer')).getByText('note on ref A')).toBeInTheDocument();
  });

  it('does not carry ref A comments to ref B after a failed reload of ref A unmounts the review panel', async () => {
    await renderApp('feat/a');
    stageOnLine6('leak check on ref A');
    failNextReview = true;
    fireEvent.click(screen.getByRole('button', { name: /^Load$/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/temporary 500/);
    await loadRef('feat/b');
    expect(within(screen.getByTestId('panel-slot-bar')).queryByText(/staged/i)).not.toBeInTheDocument();
    expect(screen.queryByText('leak check on ref A')).not.toBeInTheDocument();
    await loadRef('feat/a');
    expect(within(screen.getByTestId('panel-slot-bar')).getByText(/1 staged/i)).toBeInTheDocument();
  });

  it('restores staged comments after the App remounts (page refresh) on the same ref', async () => {
    const first = await renderApp('feat/a');
    stageOnLine6('survives refresh');
    first.unmount();
    vi.restoreAllMocks();
    await renderApp('feat/a');
    expect(within(screen.getByTestId('panel-slot-bar')).getByText(/1 staged/i)).toBeInTheDocument();
    expect(screen.getAllByText('survives refresh').length).toBeGreaterThan(0);
  });

  it('does not restore comments after they were submitted successfully', async () => {
    const first = await renderApp('feat/a');
    stageOnLine6('already posted');
    fireEvent.click(screen.getByRole('button', { name: /Finish review/i }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Comment Only$/i })); });
    expect(await screen.findByRole('status')).toHaveTextContent(/comment submitted/i);
    first.unmount();
    vi.restoreAllMocks();
    await renderApp('feat/a');
    expect(within(screen.getByTestId('panel-slot-bar')).queryByText(/staged/i)).not.toBeInTheDocument();
    expect(screen.queryByText('already posted')).not.toBeInTheDocument();
  });
});

describe('#218 AC5/AC6: Finish review panel', () => {
  it('opens a panel with summary, staged comments, and the three decisions without growing the header', () => {
    const stagedComments: StagedComment[] = [{ id: 'c-1', path: AUTH, line: 6, body: 'Tighten check' }];
    render(<ReviewActionsPanel {...baseProps({ stagedComments })} />);
    expect(screen.queryByRole('button', { name: /^Approve$/i })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Finish review/i }));
    const dialog = screen.getByRole('dialog', { name: /Finish review/i });
    expect(within(dialog).getByLabelText(/Review summary/i)).toBeInTheDocument();
    expect(within(dialog).getByText('Tighten check')).toBeInTheDocument();
    for (const name of [/^Approve$/i, /^Request Changes$/i, /^Comment Only$/i]) {
      expect(within(dialog).getByRole('button', { name })).toBeInTheDocument();
    }
    expect(panelCss).toMatch(/\.finish-review-panel\s*\{[^}]*position:\s*(?:absolute|fixed)/);
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: /Finish review/i })).not.toBeInTheDocument();
  });

  it('names how many Must Read files are not marked reviewed', () => {
    window.localStorage.setItem('guidedReview:reviewed:acme/widget::feat/auth', JSON.stringify([AUTH]));
    render(<ReviewActionsPanel {...baseProps()} />);
    fireEvent.click(screen.getByRole('button', { name: /Finish review/i }));
    expect(screen.getByRole('dialog', { name: /Finish review/i })).toHaveTextContent(/1 of 2 Must Read files not marked reviewed/i);
  });

  it('shows no warning once every Must Read file is reviewed', () => {
    window.localStorage.setItem('guidedReview:reviewed:acme/widget::feat/auth', JSON.stringify([AUTH, SESSION]));
    render(<ReviewActionsPanel {...baseProps()} />);
    fireEvent.click(screen.getByRole('button', { name: /Finish review/i }));
    expect(screen.getByRole('dialog', { name: /Finish review/i })).not.toHaveTextContent(/not marked reviewed/i);
  });

  it('closes the panel and reports the decision in the header row after a successful submit', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({ ok: true }));
    const onClearComments = vi.fn();
    render(<ReviewActionsPanel {...baseProps({ onClearComments })} />);
    fireEvent.click(screen.getByRole('button', { name: /Finish review/i }));
    fireEvent.click(screen.getByRole('button', { name: /^Approve$/i }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Approve anyway/i })); });
    await waitFor(() => expect(onClearComments).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(/approve submitted/i);
  });
});

describe('#218 AC8: decision colors survive stylesheet order', () => {
  it('scopes Approve and Request Changes colors above the generic .btn rule', () => {
    expect(focusCss + panelCss).toMatch(/\.btn\.btn-approve\s*\{[^}]*color:\s*var\(--tone-green\)/);
    expect(focusCss + panelCss).toMatch(/\.btn\.btn-request-changes\s*\{[^}]*color:\s*var\(--tone-red\)/);
    expect(focusCss + panelCss).toMatch(/\.btn\.btn-approve\s*\{[^}]*border-color:\s*var\(--tone-green\)/);
    expect(focusCss + panelCss).toMatch(/\.btn\.btn-request-changes\s*\{[^}]*border-color:\s*var\(--tone-red\)/);
  });
});
