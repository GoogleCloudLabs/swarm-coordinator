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
import type { MeResponse, QAResponse, ReviewBundle } from '../contracts/review_bundle';

const PATH = 'internal/auth/verifier.go';
const OTHER = 'internal/auth/session.go';
const LEGACY = 'internal/auth/legacy.go';
// Two deletions around one unchanged row: old 10 (del), old 11 / new 10 (ctx), old 12 (del).
const LEGACY_PATCH = ['@@ -10,3 +10,1 @@', '-dropFirst()', ' keepMiddle()', '-dropLast()'].join('\n');
const PATCH = [
  '@@ -10,3 +10,5 @@ func Verify() {',
  ' ctx := load()',
  '-legacyCheck()',
  '+if token == "" {',
  '+  return errMissing',
  '+}  // end guard',
  ' return nil',
  '@@ -40,2 +42,3 @@',
  ' a := 1',
  '+b := 2',
  ' c := 3',
].join('\n');

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function makeBundle(): ReviewBundle {
  return {
    schema_version: '1',
    source: 'github',
    repo: 'acme/widget',
    pr_number: 42,
    base_ref: 'main',
    head_ref: 'feat/range',
    title: 'PR #42 Range Review',
    summary: 'Adds a missing token guard.',
    line_breakdown: {
      prod_added: 4, prod_deleted: 1, test_added: 0, test_deleted: 0,
      style_added: 0, style_deleted: 0, other_added: 0, other_deleted: 0,
    },
    files: [
      { path: PATH, status: 'modified', additions: 4, deletions: 1, tier: 'must_read', patch: PATCH },
      { path: OTHER, status: 'modified', additions: 4, deletions: 1, tier: 'must_read', patch: PATCH },
      { path: LEGACY, status: 'modified', additions: 0, deletions: 2, tier: 'must_read', patch: LEGACY_PATCH },
    ],
    findings: [],
  };
}

type FetchMock = { mock: { calls: Array<[RequestInfo | URL, RequestInit?]> } };

async function renderHostedReview(): Promise<FetchMock> {
  window.history.replaceState({}, '', '/review/acme/widget/pull/42');
  const me: MeResponse = { authenticated: true, login: 'alice', mode: 'hosted' };
  const qa: QAResponse = { answer: 'It guards empty tokens.' };
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input);
    if (url.startsWith('/api/me')) return jsonResponse(me);
    if (url.startsWith('/api/review/ask')) return jsonResponse(qa);
    if (url.startsWith('/api/review/submit')) return jsonResponse({ ok: true });
    return jsonResponse(makeBundle());
  });
  render(<App />);
  expect(await screen.findByText('PR #42 Range Review')).toBeInTheDocument();
  const toggle = screen.getByRole('button', { name: /Toggle diff for internal\/auth\/verifier\.go/i });
  if (toggle.getAttribute('aria-expanded') !== 'true') fireEvent.click(toggle);
  return fetchMock;
}

function submitCommentOnly() {
  fireEvent.click(screen.getByRole('button', { name: /Finish review/i }));
  fireEvent.click(within(screen.getByRole('dialog', { name: /Finish review/i })).getByRole('button', { name: /^Comment Only$/i }));
}

const lineBtn = (n: number, path = PATH) => screen.getByRole('button', { name: `Select line ${n} in ${path}` });
const leftBtn = (n: number) => screen.getByRole('button', { name: `Select deleted line ${n} in ${PATH}` });
const rowSelected = (path: string, id: string) => screen.queryByTestId(`diff-line-${path}-${id}`)?.getAttribute('data-selected');

function selectedRows(path = PATH): string[] {
  return ['left-11', '10', '11', '12', '13', '14', '42', '43', '44'].filter((id) => rowSelected(path, id) === 'true');
}

function callsTo(fetchMock: FetchMock, path: string) {
  return fetchMock.mock.calls.filter(([url]) => String(url).startsWith(path));
}

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('AC9 & AC10: Shift-click multi-line selection and range action bar', () => {
  it('selects a contiguous same-side range with Shift-click and normalizes reversed ranges', async () => {
    await renderHostedReview();

    fireEvent.click(lineBtn(11));
    expect(selectedRows()).toEqual(['11']);
    expect(screen.getByRole('button', { name: 'Ask Agent about line 11' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Comment on line 11' })).toBeInTheDocument();

    fireEvent.click(lineBtn(13), { shiftKey: true });
    expect(selectedRows()).toEqual(['11', '12', '13']);
    expect(screen.getByRole('button', { name: 'Ask Agent about lines 11–13' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Comment on lines 11–13' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Ask Agent about line 11' })).not.toBeInTheDocument();

    fireEvent.click(lineBtn(14));
    fireEvent.click(lineBtn(10), { shiftKey: true });
    expect(selectedRows()).toEqual(['10', '11', '12', '13', '14']);
    expect(screen.getByRole('button', { name: 'Comment on lines 10–14' })).toBeInTheDocument();

    fireEvent.click(lineBtn(12));
    expect(selectedRows()).toEqual(['12']);
  });

  it('starts a fresh single-line selection when Shift-click crosses diff side or hunk', async () => {
    await renderHostedReview();

    fireEvent.click(lineBtn(12));
    fireEvent.click(leftBtn(11), { shiftKey: true });
    expect(selectedRows()).toEqual(['left-11']);
    expect(screen.getByRole('button', { name: 'Comment on line 11' })).toBeInTheDocument();

    fireEvent.click(lineBtn(13));
    fireEvent.click(lineBtn(43), { shiftKey: true });
    expect(selectedRows()).toEqual(['43']);
    expect(screen.getByRole('button', { name: 'Ask Agent about line 43' })).toBeInTheDocument();
  });

  it('keeps the plain-clicked anchor across consecutive Shift-clicks in both directions', async () => {
    await renderHostedReview();

    fireEvent.click(lineBtn(13));
    fireEvent.click(lineBtn(11), { shiftKey: true });
    expect(selectedRows()).toEqual(['11', '12', '13']);
    fireEvent.click(lineBtn(12), { shiftKey: true });
    expect(selectedRows()).toEqual(['12', '13']);
    expect(screen.getByRole('button', { name: 'Comment on lines 12–13' })).toBeInTheDocument();

    fireEvent.click(lineBtn(11));
    fireEvent.click(lineBtn(13), { shiftKey: true });
    fireEvent.click(lineBtn(12), { shiftKey: true });
    expect(selectedRows()).toEqual(['11', '12']);
    fireEvent.click(lineBtn(14), { shiftKey: true });
    expect(selectedRows()).toEqual(['11', '12', '13', '14']);
  });

  it('starts a fresh single-line selection when Shift-click lands in another file with the same line numbers', async () => {
    await renderHostedReview();
    fireEvent.click(screen.getByRole('button', { name: /Toggle diff for internal\/auth\/session\.go/i }));

    fireEvent.click(lineBtn(11));
    fireEvent.click(lineBtn(13, OTHER), { shiftKey: true });
    expect(selectedRows()).toEqual([]);
    expect(selectedRows(OTHER)).toEqual(['13']);
    expect(screen.getByRole('button', { name: 'Comment on line 13' })).toBeInTheDocument();
  });
});

describe('AC9, AC11 & AC12: deleted-side range spanning an unchanged row', () => {
  it('selects, asks about, and comments on every row of LEFT 10–12, including the unchanged middle row', async () => {
    const fetchMock = await renderHostedReview();
    fireEvent.click(screen.getByRole('button', { name: /Toggle diff for internal\/auth\/legacy\.go/i }));

    fireEvent.click(screen.getByRole('button', { name: `Select deleted line 10 in ${LEGACY}` }));
    fireEvent.click(screen.getByRole('button', { name: `Select deleted line 12 in ${LEGACY}` }), { shiftKey: true });
    expect(rowSelected(LEGACY, 'left-10')).toBe('true');
    expect(rowSelected(LEGACY, '10')).toBe('true'); // unchanged row: old 11, new 10
    expect(rowSelected(LEGACY, 'left-12')).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: 'Ask Agent about lines 10–12' }));
    const context = within(screen.getByTestId('ask-agent-drawer')).getByTestId('ask-agent-context');
    expect(context).toHaveTextContent(`${LEGACY}:10–12 (LEFT)`);
    for (const text of ['dropFirst()', 'keepMiddle()', 'dropLast()']) expect(context).toHaveTextContent(text);
    const input = within(screen.getByTestId('ask-agent-drawer')).getByLabelText(/Ask about this PR/i);
    fireEvent.change(input, { target: { value: 'Why drop both?' } });
    fireEvent.submit(input.closest('form') as HTMLFormElement);
    await waitFor(() => expect(callsTo(fetchMock, '/api/review/ask')).toHaveLength(1));
    const askBody = JSON.parse(String(callsTo(fetchMock, '/api/review/ask')[0][1]?.body));
    for (const text of ['dropFirst()', 'keepMiddle()', 'dropLast()']) expect(askBody.selection).toContain(text);

    fireEvent.click(screen.getByRole('button', { name: 'Comment on lines 10–12' }));
    const box = screen.getByTestId('inline-comment-box');
    fireEvent.change(within(box).getByLabelText(/Inline comment/i), { target: { value: 'Removed block' } });
    fireEvent.click(within(box).getByRole('button', { name: /Stage Comment/i }));
    submitCommentOnly();
    await waitFor(() => expect(callsTo(fetchMock, '/api/review/submit')).toHaveLength(1));
    const body = JSON.parse(String(callsTo(fetchMock, '/api/review/submit')[0][1]?.body));
    expect(body.comments).toEqual([
      { path: LEGACY, start_line: 10, start_side: 'LEFT', line: 12, side: 'LEFT', body: 'Removed block' },
    ]);
  });
});

describe('AC11: Ask Agent about a selected range', () => {
  it('opens and focuses the Ask Agent drawer with path, range, and selected lines as grounded context', async () => {
    const fetchMock = await renderHostedReview();
    const drawer = screen.getByTestId('ask-agent-drawer');
    fireEvent.click(within(drawer).getByRole('button', { name: /Hide Ask Agent/i }));
    expect(within(drawer).queryByLabelText(/Ask about this PR/i)).not.toBeInTheDocument();

    fireEvent.click(lineBtn(11));
    fireEvent.click(lineBtn(13), { shiftKey: true });
    fireEvent.click(screen.getByRole('button', { name: 'Ask Agent about lines 11–13' }));

    const input = within(drawer).getByLabelText(/Ask about this PR/i);
    expect(input).toHaveFocus();
    const context = within(drawer).getByTestId('ask-agent-context');
    expect(context).toHaveTextContent(PATH);
    expect(context).toHaveTextContent('11–13');
    expect(context).toHaveTextContent('if token == "" {');
    expect(context).toHaveTextContent('return errMissing');
    expect(context).toHaveTextContent('end guard');
    expect(context).not.toHaveTextContent('ctx := load()');
    expect(context).not.toHaveTextContent('return nil');
    expect(context).not.toHaveTextContent('legacyCheck()');

    fireEvent.change(input, { target: { value: 'Why is this guard needed?' } });
    fireEvent.submit(input.closest('form') as HTMLFormElement);
    await waitFor(() => expect(callsTo(fetchMock, '/api/review/ask')).toHaveLength(1));
    const [, askInit] = callsTo(fetchMock, '/api/review/ask')[0];
    expect(askInit?.method).toBe('POST');
    const body = JSON.parse(String(askInit?.body));
    expect(body.focus_path).toBe(PATH);
    expect(body.question).toBe('Why is this guard needed?');
    expect(body.selection).toContain('11');
    expect(body.selection).toContain('13');
    expect(body.selection).toContain('if token == "" {');
    expect(body.selection).toContain('return errMissing');
    expect(body.selection).toContain('end guard');
    expect(body.selection).not.toContain('ctx := load()');
    expect(body.selection).not.toContain('return nil');
    expect(body.selection).not.toContain('legacyCheck()');
  });
});

describe('AC12: Multi-line review comment submission', () => {
  it('stages a comment on lines 11–13 and submits start_line + line to /api/review/submit', async () => {
    const fetchMock = await renderHostedReview();

    fireEvent.click(lineBtn(13));
    fireEvent.click(lineBtn(11), { shiftKey: true });
    fireEvent.click(screen.getByRole('button', { name: 'Comment on lines 11–13' }));

    const box = screen.getByTestId('inline-comment-box');
    const textarea = within(box).getByLabelText(/Inline comment/i);
    expect(textarea).toHaveFocus();
    expect(box).toHaveTextContent(`${PATH}:11–13`);

    fireEvent.change(textarea, { target: { value: '  Return a typed error here.  ' } });
    fireEvent.click(within(box).getByRole('button', { name: /Stage Comment/i }));
    expect(screen.getByText('Return a typed error here.')).toBeInTheDocument();

    submitCommentOnly();
    await waitFor(() => expect(callsTo(fetchMock, '/api/review/submit')).toHaveLength(1));
    const [, submitInit] = callsTo(fetchMock, '/api/review/submit')[0];
    expect(submitInit?.method).toBe('POST');
    const body = JSON.parse(String(submitInit?.body));
    expect(body.comments).toEqual([
      { path: PATH, start_line: 11, start_side: 'RIGHT', line: 13, side: 'RIGHT', body: 'Return a typed error here.' },
    ]);
  });

  it('keeps single-line comments free of start_line', async () => {
    const fetchMock = await renderHostedReview();

    fireEvent.click(lineBtn(12));
    fireEvent.click(screen.getByRole('button', { name: 'Comment on line 12' }));
    const box = screen.getByTestId('inline-comment-box');
    fireEvent.change(within(box).getByLabelText(/Inline comment/i), { target: { value: 'Single note' } });
    fireEvent.click(within(box).getByRole('button', { name: /Stage Comment/i }));

    submitCommentOnly();
    await waitFor(() => expect(callsTo(fetchMock, '/api/review/submit')).toHaveLength(1));
    const [, submitInit] = callsTo(fetchMock, '/api/review/submit')[0];
    expect(submitInit?.method).toBe('POST');
    const body = JSON.parse(String(submitInit?.body));
    expect(body.comments).toEqual([{ path: PATH, line: 12, side: 'RIGHT', body: 'Single note' }]);
  });
});
