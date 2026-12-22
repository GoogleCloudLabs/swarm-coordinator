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

// Issue #220: plain labels, heading order, scope pill, first Must Read diff, and one parse per patch.
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import type { ReviewPanelProps } from '../contracts/panel_contract';
import type { FileEntry, MeResponse, ReviewBundle } from '../contracts/review_bundle';
import * as diffParser from '../lib/diff_parser';
import AskAgentPanel from '../panels/AskAgent.panel';
import { DiffViewer } from './DiffViewer';
import { FileChaptersView } from './FileChaptersView';
import { FileDiffCard } from './FileDiffCard';

// @ts-expect-error -- node:fs has no bundled types in this package; Vitest runs these tests in Node.
import { readFileSync } from 'node:fs';

const cwd = (globalThis as unknown as { process: { cwd(): string } }).process.cwd();
const readStyles = (name: string): string => readFileSync(`${cwd}/src/styles/${name}`, 'utf8');
const focusCss = readStyles('focus_mode.css');
const panelCss = readStyles('review_panels.css');

vi.mock('../lib/diff_parser', async (importOriginal) => {
  const real = await importOriginal<typeof import('../lib/diff_parser')>();
  return { ...real, parseUnifiedDiff: vi.fn(real.parseUnifiedDiff) };
});

const CSS = `${focusCss}\n${panelCss}`;
const PATCH = '@@ -1,1 +1,2 @@\n a := 1\n+b := 2';

function card(file: Partial<FileEntry>) {
  const entry: FileEntry = { path: 'internal/core/auth.go', status: 'modified', additions: 1, deletions: 0, tier: 'skim', ...file };
  render(<FileDiffCard file={entry} expanded={false} reviewed={false} isActive={false} selectedLine={null} stagedComments={[]}
    onToggleExpand={vi.fn()} onToggleReviewed={vi.fn()} onSelectLine={vi.fn()} />);
}

function hexVar(name: string, block: string): string {
  return block.match(new RegExp(`${name}\\s*:\\s*(#[0-9a-fA-F]{6})`))?.[1] ?? '';
}
function ratio(a: string, b: string): number {
  const lum = (hex: string) => {
    const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  };
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

beforeEach(() => { window.localStorage.clear(); window.history.replaceState({}, '', '/'); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('#220 AC1/AC3: ticket and directory pills', () => {
  it('shows one # for ticket ids with or without a leading #', () => {
    card({ ticket_id: '#209' });
    expect(screen.getByText('#209')).toBeInTheDocument();
    expect(screen.queryByText('##209')).not.toBeInTheDocument();
    cleanup();
    card({ ticket_id: '209' });
    expect(screen.getByText('#209')).toBeInTheDocument();
  });
  it('hides a "." unit pill and a unit pill that repeats the file folder, but keeps a named unit', () => {
    card({ path: 'README.md', virtual_unit: '.' });
    expect(screen.queryByText('.')).not.toBeInTheDocument();
    cleanup();
    card({ path: 'internal/core/auth.go', virtual_unit: 'internal/core' });
    expect(screen.queryByText('internal/core')).not.toBeInTheDocument();
    cleanup();
    card({ path: 'internal/core/auth.go', virtual_unit: 'core-auth' });
    expect(screen.getByText('core-auth')).toBeInTheDocument();
  });
});

describe('#220 AC2: virtual group titles', () => {
  it('shows unit names with no AGENT_UNIT banner and names "." Repository root', () => {
    const files: FileEntry[] = [
      { path: 'README.md', status: 'modified', additions: 1, deletions: 0, tier: 'skim', virtual_unit: '.' },
      { path: 'internal/core/auth.go', status: 'modified', additions: 1, deletions: 0, tier: 'skim', virtual_unit: 'core-auth' },
    ];
    render(<FileChaptersView files={files} mode="virtual" onModeChange={vi.fn()} expandedFiles={{}} expandedBuckets={{}} reviewedFiles={{}}
      activeFile={null} selectedLine={null} highlightedLine={null} stagedComments={[]} onToggleBucket={vi.fn()}
      onToggleExpand={vi.fn()} onToggleReviewed={vi.fn()} onSelectLine={vi.fn()} />);
    expect(document.body.textContent).not.toMatch(/AGENT_UNIT|===/);
    expect(screen.getByRole('heading', { name: 'Repository root' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'core-auth' })).toBeInTheDocument();
  });
});

describe('#220 AC4/AC6/AC8: stylesheet rules', () => {
  it('has no 4px side stripes anywhere', () => {
    expect(CSS).not.toMatch(/border-(left|right):\s*[2-9]px/);
  });
  it('orders heading sizes page title > section heading > tier heading', () => {
    const size = (sel: string) => Number(CSS.match(new RegExp(`${sel}\\s*\\{[^}]*font-size:\\s*([\\d.]+)rem`))?.[1] ?? 0);
    const title = size('\\.focus-title');
    const section = size('\\.section-heading');
    const tier = size('\\.tier-chapter-head h3');
    expect(tier).toBeGreaterThan(0);
    expect(title).toBeGreaterThan(section);
    expect(section).toBeGreaterThan(tier);
  });
  it('gives high, medium, and low findings different colors that meet 4.5:1 on the card in both themes', () => {
    const colorOf = (sev: string) => CSS.match(new RegExp(`\\.severity-${sev}\\s*\\{[^}]*color:\\s*var\\((--[\\w-]+)\\)`))?.[1] ?? '';
    const tokens = ['high', 'medium', 'low'].map(colorOf);
    expect(new Set(tokens).size).toBe(3);
    const light = focusCss.match(/:root\s*\{([^}]*)\}/)?.[1] ?? '';
    const dark = focusCss.match(/prefers-color-scheme:\s*dark\)\s*\{\s*:root\s*\{([^}]*)\}/)?.[1] ?? '';
    for (const block of [light, dark]) {
      const cardColor = hexVar('--card', block);
      for (const tok of tokens) expect(ratio(hexVar(tok, block) || hexVar(tok, light), cardColor)).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe('#220 AC7: Ask Agent scope pill', () => {
  it('shows the repository name and ref in local mode instead of a /-rooted path, with the full text on hover', () => {
    const props: ReviewPanelProps = {
      bundle: { schema_version: '1', source: 'local', repo: '/home/dev/projects/widget', base_ref: 'HEAD~3', head_ref: 'HEAD', title: 'T', summary: '',
        line_breakdown: { prod_added: 0, prod_deleted: 0, test_added: 0, test_deleted: 0, style_added: 0, style_deleted: 0, other_added: 0, other_deleted: 0 },
        files: [], findings: [] },
      provider: 'local', repo: '/home/dev/projects/widget', refName: 'HEAD~3..HEAD', mode: 'local', authenticated: true,
      activeFile: null, selectedLine: null, stagedComments: [], onStageComment: vi.fn(), onRemoveComment: vi.fn(),
      onUpdateComment: vi.fn(), onClearComments: vi.fn(), onJumpToFile: vi.fn(), onClearSelectedLine: vi.fn(),
    };
    render(<AskAgentPanel {...props} />);
    fireEvent.click(screen.getByRole('button', { name: /^Ask Agent$/i }));
    const pill = screen.getByTestId('ask-agent-scope');
    expect(pill).toHaveTextContent('widget · HEAD~3..HEAD');
    expect(pill.textContent).not.toMatch(/^\//);
    expect(pill).toHaveAttribute('title', 'widget · HEAD~3..HEAD');
    expect(CSS).toMatch(/\.ask-agent-scope\s*\{[^}]*display:\s*(inline-)?block[^}]*text-overflow:\s*ellipsis|\.ask-agent-scope\s*\{[^}]*text-overflow:\s*ellipsis[^}]*display:\s*(inline-)?block/);
  });
});

describe('#220 AC9: first Must Read diff is open on load', () => {
  it('expands only the first Must Read file', async () => {
    window.history.replaceState({}, '', '/local/feat/x');
    const me: MeResponse = { authenticated: true, login: 'local', mode: 'local' };
    const bundle: ReviewBundle = {
      schema_version: '1', source: 'local', repo: 'acme/widget', base_ref: 'main', head_ref: 'feat/x', title: 'Load test', summary: '',
      line_breakdown: { prod_added: 3, prod_deleted: 0, test_added: 0, test_deleted: 0, style_added: 0, style_deleted: 0, other_added: 0, other_deleted: 0 },
      files: [
        { path: 'docs/a.md', status: 'modified', additions: 1, deletions: 0, tier: 'skim', patch: PATCH },
        { path: 'internal/a.go', status: 'modified', additions: 1, deletions: 0, tier: 'must_read', patch: PATCH },
        { path: 'internal/b.go', status: 'modified', additions: 1, deletions: 0, tier: 'must_read', patch: PATCH },
      ],
      findings: [],
    };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      const body = url.startsWith('/api/me') ? me : url.startsWith('/api/heads') ? { heads: [], default_base: 'main', repo: 'acme/widget' } : bundle;
      return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    render(<App />);
    expect(await screen.findByText('Load test')).toBeInTheDocument();
    const toggle = (p: string) => screen.getByRole('button', { name: `Toggle diff for ${p}` });
    expect(toggle('internal/a.go')).toHaveAttribute('aria-expanded', 'true');
    expect(toggle('internal/b.go')).toHaveAttribute('aria-expanded', 'false');
    expect(toggle('docs/a.md')).toHaveAttribute('aria-expanded', 'false');
    const card = screen.getAllByTestId('file-diff-card').find((el) => el.getAttribute('data-file-path') === 'internal/a.go');
    expect(within(card as HTMLElement).getByTestId('diff-viewer')).toBeInTheDocument();
  });
});

describe('#220 AC10: one parse per patch', () => {
  it('does not parse the patch again when only unrelated props change', () => {
    const parse = vi.mocked(diffParser.parseUnifiedDiff);
    parse.mockClear();
    const { rerender } = render(<DiffViewer path="a.go" patch={PATCH} selectedLine={null} stagedComments={[]} onSelectLine={vi.fn()} />);
    rerender(<DiffViewer path="a.go" patch={PATCH} selectedLine={null} stagedComments={[]} onSelectLine={vi.fn()} />);
    rerender(<DiffViewer path="a.go" patch={PATCH} selectedLine={{ path: 'a.go', line: 2 }} stagedComments={[]} onSelectLine={vi.fn()} />);
    expect(parse).toHaveBeenCalledTimes(1);
    rerender(<DiffViewer path="a.go" patch={`${PATCH}\n+c := 3`} selectedLine={null} stagedComments={[]} onSelectLine={vi.fn()} />);
    expect(parse).toHaveBeenCalledTimes(2);
  });
});
