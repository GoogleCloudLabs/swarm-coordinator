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
import { App } from './App';
import type { PanelModule, ReviewPanelProps } from './contracts/panel_contract';
import type { HeadsResponse, MeResponse, ReviewBundle } from './contracts/review_bundle';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeBundle(overrides: Partial<ReviewBundle> = {}): ReviewBundle {
  return {
    schema_version: '1',
    source: 'local',
    repo: 'acme/guided-review',
    base_ref: 'main',
    head_ref: 'preview/wave-1',
    title: 'Wave 1 Guided Review',
    summary: 'Adds Focus Mode review shell.',
    focus_guide: ['Inspect core auth file first.'],
    line_breakdown: {
      prod_added: 30,
      prod_deleted: 5,
      test_added: 15,
      test_deleted: 0,
      style_added: 5,
      style_deleted: 0,
      other_added: 0,
      other_deleted: 0,
    },
    files: [
      {
        path: 'internal/core/auth.go',
        status: 'modified',
        additions: 30,
        deletions: 5,
        tier: 'must_read',
        virtual_unit: 'core-auth',
        ticket_id: '7',
        patch: '@@ -5,2 +5,3 @@ func Auth() {\n ok := true\n+verifyToken()\n }',
      },
      {
        path: 'internal/core/auth_test.go',
        status: 'added',
        additions: 15,
        deletions: 0,
        tier: 'tests',
        virtual_unit: 'core-auth',
        ticket_id: '7',
        patch: '@@ -0,0 +1,2 @@\n+func TestAuth() {}\n+assertOK()',
      },
    ],
    findings: [],
    ...overrides,
  };
}

function makeTestPanel(id: string, slot: 'bar' | 'drawer' | 'section', order: number): PanelModule {
  function TestPanel(props: ReviewPanelProps) {
    return (
      <div data-testid={`panel-${id}`} data-order={order} data-slot={slot}>
        <span data-testid={`panel-${id}-sel`}>
          {props.selectedLine ? `${props.selectedLine.path}:${props.selectedLine.line}` : 'none'}
        </span>
        <span data-testid={`panel-${id}-count`}>{props.stagedComments.length}</span>
        <span data-testid={`panel-${id}-first-body`}>{props.stagedComments[0]?.body ?? ''}</span>
        <button
          type="button"
          onClick={() => props.onStageComment({ path: 'internal/core/auth.go', line: 6, body: 'Tighten check' })}
        >
          Stage {id}
        </button>
        <button
          type="button"
          onClick={() => {
            const first = props.stagedComments[0];
            if (first) props.onUpdateComment(first.id, 'Updated body');
          }}
        >
          Update {id}
        </button>
        <button
          type="button"
          onClick={() => {
            const first = props.stagedComments[0];
            if (first) props.onRemoveComment(first.id);
          }}
        >
          Remove {id}
        </button>
        <button type="button" onClick={() => props.onClearSelectedLine()}>
          ClearSel {id}
        </button>
        <button type="button" onClick={() => props.onJumpToFile('internal/core/auth_test.go', 2)}>
          JumpTest {id}
        </button>
        <button type="button" onClick={() => props.onClearComments()}>
          Clear {id}
        </button>
      </div>
    );
  }
  return { panelMeta: { id, slot, order }, default: TestPanel };
}

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState({}, '', '/');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('App live API, routing, auth, Mark Reviewed persistence, and panels (AC2, AC3, AC9, AC10)', () => {
  it('loads local mode heads and bundle, persists Mark Reviewed per (repo, head_ref), and resets on head switch', async () => {
    window.history.replaceState({}, '', '/local/preview/wave-1');
    const me: MeResponse = { authenticated: true, login: 'local', mode: 'local' };
    const heads: HeadsResponse = {
      heads: ['preview/wave-1', 'preview/wave-2'],
      default_base: 'main',
      repo: 'acme/guided-review',
    };
    const wave1 = makeBundle({ head_ref: 'preview/wave-1', title: 'Wave 1 Title' });
    const wave2 = makeBundle({ head_ref: 'preview/wave-2', title: 'Wave 2 Title' });

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith('/api/me')) return jsonResponse(me);
      if (url.startsWith('/api/heads')) return jsonResponse(heads);
      if (url.includes('ref=preview%2Fwave-2')) return jsonResponse(wave2);
      return jsonResponse(wave1);
    });

    render(<App panels={[]} />);

    expect(await screen.findByText('Wave 1 Title')).toBeInTheDocument();
    expect(screen.getByText(/Local Mode/i)).toBeInTheDocument();
    expect(screen.getByTestId('review-progress')).toHaveTextContent('Reviewed 0 / 2');

    // Mark file reviewed -> updates progress and persists in localStorage
    const checkbox = screen.getByLabelText(/Mark internal\/core\/auth\.go reviewed/i);
    fireEvent.click(checkbox);
    expect(screen.getByTestId('review-progress')).toHaveTextContent('Reviewed 1 / 2');

    // Switch head via local heads dropdown -> fetches wave-2 and resets progress for new head_ref
    const headSelect = screen.getByLabelText(/Select branch/i);
    fireEvent.change(headSelect, { target: { value: 'preview/wave-2' } });
    expect(await screen.findByText('Wave 2 Title')).toBeInTheDocument();
    expect(screen.getByTestId('review-progress')).toHaveTextContent('Reviewed 0 / 2');

    // Switch back to wave-1 -> restores persisted reviewed state
    fireEvent.change(headSelect, { target: { value: 'preview/wave-1' } });
    expect(await screen.findByText('Wave 1 Title')).toBeInTheDocument();
    expect(screen.getByTestId('review-progress')).toHaveTextContent('Reviewed 1 / 2');
    expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/api/heads'), expect.any(Object));
  });

  it('parses /review/<owner>/<repo>/pull/<pr_number>, shows GitHub auth controls, and handles logout', async () => {
    window.history.replaceState({}, '', '/review/acme/widget/pull/42');
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.startsWith('/api/me')) {
        return jsonResponse({ authenticated: true, login: 'alice', mode: 'hosted' } satisfies MeResponse);
      }
      if (url === '/auth/logout' && init?.method === 'POST') {
        return jsonResponse({ authenticated: false, login: '', mode: 'hosted' } satisfies MeResponse);
      }
      if (url.includes('provider=github') && url.includes('repo=acme%2Fwidget') && url.includes('ref=42')) {
        return jsonResponse(makeBundle({ source: 'github', repo: 'acme/widget', pr_number: 42, title: 'PR #42 Auth' }));
      }
      return jsonResponse({ error: 'unexpected url' }, 404);
    });

    render(<App panels={[]} />);

    expect(await screen.findByText('PR #42 Auth')).toBeInTheDocument();
    expect(screen.getByText('@alice')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Logout/i }));
    await waitFor(() => {
      expect(screen.getByRole('link', { name: /Sign in with GitHub/i })).toHaveAttribute(
        'href',
        '/auth/login?next=%2Freview%2Facme%2Fwidget%2Fpull%2F42',
      );
    });
    expect(fetchMock).toHaveBeenCalledWith('/auth/logout', expect.objectContaining({ method: 'POST' }));
  });

  it('shows Sign in with GitHub prompt on 401 in hosted mode', async () => {
    window.history.replaceState({}, '', '/review/acme/private/pull/9');
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith('/api/me')) {
        return jsonResponse({ authenticated: false, login: '', mode: 'hosted' } satisfies MeResponse);
      }
      return jsonResponse({ error: 'authentication required' }, 401);
    });

    render(<App panels={[]} />);

    expect(await screen.findByText(/Sign in with GitHub/i)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Sign in with GitHub/i })).toHaveAttribute(
      'href',
      '/auth/login?next=%2Freview%2Facme%2Fprivate%2Fpull%2F9',
    );
  });

  it('preserves pathname, search, and hash in Sign in with GitHub link and uses plain /auth/login on root or /auth paths', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith('/api/me')) {
        return jsonResponse({ authenticated: false, login: '', mode: 'hosted' } satisfies MeResponse);
      }
      return jsonResponse({ error: 'authentication required' }, 401);
    });

    // 1. Deep link with search + hash
    window.history.replaceState({}, '', '/review/acme/private/pr/13?view=risk#file-auth');
    const deepRender = render(<App panels={[]} />);
    expect(await screen.findByRole('link', { name: /Sign in with GitHub/i })).toHaveAttribute(
      'href',
      `/auth/login?next=${encodeURIComponent('/review/acme/private/pr/13?view=risk#file-auth')}`,
    );

    // Hash change updates the login href dynamically
    window.history.replaceState({}, '', '/review/acme/private/pr/13?view=risk#line-42');
    fireEvent(window, new HashChangeEvent('hashchange'));
    await waitFor(() => {
      expect(screen.getByRole('link', { name: /Sign in with GitHub/i })).toHaveAttribute(
        'href',
        `/auth/login?next=${encodeURIComponent('/review/acme/private/pr/13?view=risk#line-42')}`,
      );
    });
    deepRender.unmount();

    // 2. Root route uses plain /auth/login
    window.history.replaceState({}, '', '/');
    const rootRender = render(<App panels={[]} />);
    expect(await screen.findByRole('link', { name: /Sign in with GitHub/i })).toHaveAttribute('href', '/auth/login');
    rootRender.unmount();

    // 3. /auth/ path safely falls back to plain /auth/login
    window.history.replaceState({}, '', '/auth/login');
    render(<App panels={[]} />);
    expect(await screen.findByRole('link', { name: /Sign in with GitHub/i })).toHaveAttribute('href', '/auth/login');
  });

  it('renders panels sorted by panelMeta.order, syncs selectedLine and stagedComments, and handles onJumpToFile', async () => {
    window.history.replaceState({}, '', '/local/preview/wave-1');
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith('/api/me')) return jsonResponse({ authenticated: true, login: 'local', mode: 'local' });
      if (url.startsWith('/api/heads')) return jsonResponse({ heads: ['preview/wave-1'], default_base: 'main', repo: 'acme/guided-review' });
      return jsonResponse(makeBundle());
    });

    const panels = [
      makeTestPanel('second', 'drawer', 20),
      makeTestPanel('first', 'drawer', 5),
      makeTestPanel('actions', 'bar', 1),
    ];

    render(<App panels={panels} />);
    expect(await screen.findByText('Wave 1 Guided Review')).toBeInTheDocument();

    // Panels sorted by order within drawer slot
    const drawer = screen.getByTestId('panel-slot-drawer');
    const drawerPanels = within(drawer).getAllByTestId(/^panel-(first|second)$/);
    expect(drawerPanels.map((el) => el.getAttribute('data-testid'))).toEqual(['panel-first', 'panel-second']);

    // The first Must Read diff (auth.go) opens on load (#220); click line 6 -> updates selectedLine in panels
    expect(screen.getByRole('button', { name: /Toggle diff for internal\/core\/auth\.go/i })).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(screen.getByRole('button', { name: /Select line 6 in internal\/core\/auth\.go/i }));
    expect(screen.getByTestId('panel-first-sel')).toHaveTextContent('internal/core/auth.go:6');

    // Stage, update, remove, and clear comments through live contract
    fireEvent.click(screen.getByRole('button', { name: 'Stage actions' }));
    expect(screen.getByTestId('panel-first-count')).toHaveTextContent('1');
    expect(screen.getByTestId('panel-first-first-body')).toHaveTextContent('Tighten check');
    fireEvent.click(screen.getByRole('button', { name: 'Update actions' }));
    expect(screen.getByTestId('panel-first-first-body')).toHaveTextContent('Updated body');
    fireEvent.click(screen.getByRole('button', { name: 'Remove actions' }));
    expect(screen.getByTestId('panel-first-count')).toHaveTextContent('0');
    fireEvent.click(screen.getByRole('button', { name: 'Stage actions' }));
    fireEvent.click(screen.getByRole('button', { name: 'Clear actions' }));
    expect(screen.getByTestId('panel-first-count')).toHaveTextContent('0');
    fireEvent.click(screen.getByRole('button', { name: 'ClearSel first' }));
    expect(screen.getByTestId('panel-first-sel')).toHaveTextContent('none');

    // onJumpToFile on a file inside a collapsed Tests bucket expands bucket + file diff + highlights target line
    expect(screen.queryByText(/assertOK/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'JumpTest first' }));
    expect(await screen.findByText(/assertOK/)).toBeInTheDocument();
    expect(screen.getByTestId('diff-line-internal/core/auth_test.go-2')).toHaveAttribute('data-highlighted', 'true');
  });

  it('allows switching repo/PR target via header switcher in hosted mode', async () => {
    window.history.replaceState({}, '', '/review/acme/widget/pull/42');
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith('/api/me')) {
        return jsonResponse({ authenticated: true, login: 'alice', mode: 'hosted' } satisfies MeResponse);
      }
      if (url.includes('repo=acme%2Fother') && url.includes('ref=99')) {
        return jsonResponse(makeBundle({ source: 'github', repo: 'acme/other', pr_number: 99, title: 'PR #99 Switched' }));
      }
      return jsonResponse(makeBundle({ source: 'github', repo: 'acme/widget', pr_number: 42, title: 'PR #42 Initial' }));
    });

    render(<App panels={[]} />);
    expect(await screen.findByText('PR #42 Initial')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/Repository/i), { target: { value: 'acme/other' } });
    fireEvent.change(screen.getByLabelText(/PR number or ref/i), { target: { value: '99' } });
    fireEvent.submit(screen.getByTestId('target-switcher-form'));

    expect(await screen.findByText('PR #99 Switched')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('provider=github&repo=acme%2Fother&ref=99'),
      expect.any(Object),
    );
  });

  it('loads GitHub PR via /<owner>/<repo>/pull/<number> alias identically to /review/ route', async () => {
    window.history.replaceState({}, '', '/acme/widget/pull/42');
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith('/api/me')) {
        return jsonResponse({ authenticated: true, login: 'alice', mode: 'hosted' } satisfies MeResponse);
      }
      if (url.includes('provider=github') && url.includes('repo=acme%2Fwidget') && url.includes('ref=42')) {
        return jsonResponse(makeBundle({ source: 'github', repo: 'acme/widget', pr_number: 42, title: 'PR #42 Alias Loaded' }));
      }
      return jsonResponse({ error: 'unexpected url' }, 404);
    });

    render(<App panels={[]} />);

    expect(await screen.findByText('PR #42 Alias Loaded')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('provider=github&repo=acme%2Fwidget&ref=42'),
      expect.any(Object),
    );
  });
});
