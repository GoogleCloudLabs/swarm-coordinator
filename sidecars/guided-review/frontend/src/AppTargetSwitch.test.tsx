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

// Issue #257 items 2-3: App landing card, error boundary, retry, and race-free target switching.
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import type { PanelModule, ReviewPanelProps } from './contracts/panel_contract';
import type { HeadsResponse, MeResponse, ReviewBundle } from './contracts/review_bundle';

const jsonResponse = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const HOSTED: MeResponse = { authenticated: true, login: 'alice', mode: 'hosted' };

function makeBundle(overrides: Partial<ReviewBundle> = {}): ReviewBundle {
  return {
    schema_version: '1', source: 'github', repo: 'acme/widget', pr_number: 42, base_ref: 'main', head_ref: 'feat/a', title: 'PR #42 Initial',
    summary: 'S', focus_guide: ['Inspect auth first.'],
    line_breakdown: { prod_added: 3, prod_deleted: 0, test_added: 0, test_deleted: 0, style_added: 0, style_deleted: 0, other_added: 0, other_deleted: 0 },
    files: [{ path: 'internal/core/auth.go', status: 'modified', additions: 3, deletions: 0, tier: 'must_read', patch: '@@ -1,1 +1,2 @@\n a\n+b' }],
    findings: [{ severity: 'high', title: 'Old', detail: 'resolved one', resolved: true }],
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

const targetPanel: PanelModule = {
  panelMeta: { id: 'target-probe', slot: 'section', order: 1 },
  default: (p: ReviewPanelProps) => <span data-testid="target-probe">{`${p.provider}|${p.repo}|${p.refName}|${p.bundle.title}`}</span>,
};

function switchTarget(repo: string, ref: string) {
  fireEvent.change(screen.getByLabelText(/Repository/i), { target: { value: repo } });
  fireEvent.change(screen.getByLabelText(/PR number or ref/i), { target: { value: ref } });
  fireEvent.submit(screen.getByTestId('target-switcher-form'));
}

beforeEach(() => { window.localStorage.clear(); window.history.replaceState({}, '', '/'); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('#257: hosted landing, error boundary, and retry', () => {
  it('shows a landing card explaining how to open a PR on hosted /', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => jsonResponse(HOSTED));
    render(<App panels={[]} />);
    const card = await screen.findByTestId('landing-card');
    expect(card).toHaveTextContent(/Open a pull request/i);
    expect(card).toHaveTextContent('/review/<owner>/<repo>/pull/<number>');
    expect(screen.queryByText(/Loading review/i)).not.toBeInTheDocument();
  });

  it('wraps the review workspace in an ErrorBoundary that keeps the header usable', async () => {
    window.history.replaceState({}, '', '/review/acme/widget/pull/42');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => (String(input).startsWith('/api/me') ? jsonResponse(HOSTED) : jsonResponse(makeBundle())));
    const broken: PanelModule = { panelMeta: { id: 'broken', slot: 'section', order: 1 }, default: () => { throw new Error('panel exploded'); } };
    render(<App panels={[broken]} />);
    const fallback = await screen.findByTestId('error-boundary-fallback');
    expect(within(fallback).getByRole('button', { name: /Reload/i })).toBeInTheDocument();
    expect(screen.getByTestId('target-switcher-form')).toBeInTheDocument();
  });

  it('shows a plain-language bundle error with a Retry button that reloads the same target', async () => {
    window.history.replaceState({}, '', '/review/acme/widget/pull/42');
    let fail = true;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (String(input).startsWith('/api/me')) return jsonResponse(HOSTED);
      if (fail) { fail = false; return jsonResponse({ error: 'upstream timeout' }, 502); }
      return jsonResponse(makeBundle({ title: 'PR #42 Recovered' }));
    });
    render(<App panels={[]} />);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/try again/i);
    expect(alert).toHaveTextContent('upstream timeout');
    fireEvent.click(within(alert).getByRole('button', { name: /Retry/i }));
    expect(await screen.findByText('PR #42 Recovered')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('#257: race-free target switching in App', () => {
  it('keeps panelProps paired with the loaded bundle until the next bundle finishes loading', async () => {
    window.history.replaceState({}, '', '/review/acme/widget/pull/42');
    const pending = deferred<Response>();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith('/api/me')) return jsonResponse(HOSTED);
      if (url.includes('repo=acme%2Fother')) return pending.promise;
      return jsonResponse(makeBundle());
    });
    render(<App panels={[targetPanel]} />);
    expect(await screen.findByTestId('target-probe')).toHaveTextContent('github|acme/widget|42|PR #42 Initial');

    switchTarget('acme/other', '99');
    expect(await screen.findByText(/Loading review/i)).toBeInTheDocument();
    expect(screen.getByTestId('target-probe')).toHaveTextContent('github|acme/widget|42|PR #42 Initial');

    await act(async () => { pending.resolve(jsonResponse(makeBundle({ repo: 'acme/other', pr_number: 99, head_ref: 'feat/b', title: 'PR #99 Switched' }))); });
    expect(await screen.findByText('PR #99 Switched')).toBeInTheDocument();
    expect(screen.getByTestId('target-probe')).toHaveTextContent('github|acme/other|99|PR #99 Switched');
  });

  it('passes an AbortController signal and cancels the superseded bundle fetch', async () => {
    window.history.replaceState({}, '', '/review/acme/widget/pull/42');
    const first = deferred<Response>();
    const signals: Array<AbortSignal | undefined> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.startsWith('/api/me')) return jsonResponse(HOSTED);
      signals.push(init?.signal ?? undefined);
      if (url.includes('repo=acme%2Fwidget')) return first.promise;
      return jsonResponse(makeBundle({ repo: 'acme/other', pr_number: 99, title: 'PR #99 Switched' }));
    });
    render(<App panels={[]} />);
    expect(await screen.findByText(/Loading review/i)).toBeInTheDocument();
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    expect(signals[0]).toBeInstanceOf(AbortSignal);
    // Let the header finish syncing its inputs to the in-flight target before typing a new one.
    expect(await screen.findByDisplayValue('acme/widget')).toBeInTheDocument();

    switchTarget('acme/other', '99');
    expect(await screen.findByText('PR #99 Switched')).toBeInTheDocument();
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);

    await act(async () => { first.resolve(jsonResponse(makeBundle({ title: 'PR #42 Stale' }))); });
    expect(screen.queryByText('PR #42 Stale')).not.toBeInTheDocument();
    expect(screen.getByText('PR #99 Switched')).toBeInTheDocument();
  });

  it('clears guide checks, search, tree, step, and resolved-findings UI state when the review changes', async () => {
    window.history.replaceState({}, '', '/local/preview/wave-1');
    const heads: HeadsResponse = { heads: ['preview/wave-1', 'preview/wave-2'], default_base: 'main', repo: 'acme/guided-review' };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith('/api/me')) return jsonResponse({ authenticated: true, login: 'local', mode: 'local' } satisfies MeResponse);
      if (url.startsWith('/api/heads')) return jsonResponse(heads);
      const wave2 = url.includes('ref=preview%2Fwave-2');
      return jsonResponse(makeBundle({ source: 'local', repo: 'acme/guided-review', head_ref: wave2 ? 'preview/wave-2' : 'preview/wave-1', title: wave2 ? 'Wave 2' : 'Wave 1' }));
    });
    render(<App panels={[]} />);
    expect(await screen.findByText('Wave 1')).toBeInTheDocument();

    const guide = screen.getByRole('checkbox', { name: /Inspect auth first/i });
    fireEvent.click(guide);
    expect(guide).toBeChecked();
    fireEvent.change(screen.getByLabelText('Search PR files and diffs'), { target: { value: 'verify' } });
    fireEvent.click(screen.getByTestId('tree-dir-internal/core'));
    expect(screen.getByTestId('tree-dir-internal/core')).toHaveAttribute('aria-expanded', 'false');
    const steps = () => within(screen.getByRole('navigation', { name: /Review steps/i }));
    fireEvent.click(steps().getByRole('button', { name: /Findings/i }));
    expect(steps().getByRole('button', { name: /Findings/i })).toHaveAttribute('aria-current', 'step');
    fireEvent.click(screen.getByRole('button', { name: /Show 1 resolved/i }));
    expect(screen.getByRole('button', { name: /Hide resolved/i })).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/Select branch/i), { target: { value: 'preview/wave-2' } });
    expect(await screen.findByText('Wave 2')).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: /Inspect auth first/i })).not.toBeChecked();
    expect(screen.getByLabelText('Search PR files and diffs')).toHaveValue('');
    expect(screen.getByTestId('tree-dir-internal/core')).toHaveAttribute('aria-expanded', 'true');
    expect(steps().getByRole('button', { name: /Focus Guide/i })).toHaveAttribute('aria-current', 'step');
    expect(steps().getByRole('button', { name: /Findings/i })).not.toHaveAttribute('aria-current');
    fireEvent.click(steps().getByRole('button', { name: /Findings/i }));
    expect(screen.getByRole('button', { name: /Show 1 resolved/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Hide resolved/i })).not.toBeInTheDocument();
  });
});
