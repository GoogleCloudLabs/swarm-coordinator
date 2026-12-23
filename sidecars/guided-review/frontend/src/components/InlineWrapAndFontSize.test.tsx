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

// Issue #261: Wrap inline Ask Agent responses & staged comments to visible diff width and add code font size control.
import '@testing-library/jest-dom/vitest';
// @ts-expect-error -- node:fs has no bundled types in this package; Vitest runs these tests in Node.
import { readFileSync } from 'node:fs';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReviewBundle } from '../contracts/review_bundle';
import * as displayPrefs from '../lib/display_prefs';
import { ReviewActionsContext, type ReviewActions } from '../lib/review_actions_context';
import { DiffViewer } from './DiffViewer';
import { WalkthroughShell } from './WalkthroughShell';

type CodeFontSize = 'sm' | 'md' | 'lg';
const prefs = displayPrefs as typeof displayPrefs & {
  CODE_FONT_SIZE_STORAGE_KEY?: string;
  loadCodeFontSize?: () => CodeFontSize;
  saveCodeFontSize?: (size: CodeFontSize) => void;
};

const cwd = (globalThis as unknown as { process: { cwd(): string } }).process.cwd();
const FOCUS_CSS = readFileSync(`${cwd}/src/styles/focus_mode.css`, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const PANEL_CSS = readFileSync(`${cwd}/src/styles/review_panels.css`, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const ALL_CSS = `${FOCUS_CSS}\n${PANEL_CSS}`;

function splitTopLevelBlocks(css: string): { base: string; media: Array<{ query: string; body: string }> } {
  let base = '';
  const media: Array<{ query: string; body: string }> = [];
  let i = 0;
  while (i < css.length) {
    if (css.startsWith('@media', i)) {
      const open = css.indexOf('{', i);
      if (open === -1) break;
      const query = css.slice(i + 6, open).trim().replace(/\s+/g, ' ');
      let depth = 1;
      let j = open + 1;
      while (j < css.length && depth > 0) {
        if (css[j] === '{') depth += 1;
        else if (css[j] === '}') depth -= 1;
        j += 1;
      }
      media.push({ query, body: css.slice(open + 1, j - 1) });
      i = j;
    } else {
      base += css[i];
      i += 1;
    }
  }
  return { base, media };
}

function normSelector(sel: string): string {
  return sel.trim().replace(/\s+/g, ' ').replace(/"/g, "'");
}

function declarationsFor(css: string, targetSelector: string): Map<string, string> {
  const want = normSelector(targetSelector);
  const decls = new Map<string, string>();
  for (const match of css.matchAll(/([^{}@]+)\{([^{}]*)\}/g)) {
    const selectors = match[1].split(',').map(normSelector);
    if (!selectors.includes(want)) continue;
    for (const part of match[2].split(';')) {
      const colon = part.indexOf(':');
      if (colon === -1) continue;
      const prop = part.slice(0, colon).trim().toLowerCase();
      const val = part.slice(colon + 1).trim().replace(/\s+/g, ' ');
      if (prop && val) decls.set(prop, val);
    }
  }
  return decls;
}

const focusBlocks = splitTopLevelBlocks(FOCUS_CSS);
const allBlocks = splitTopLevelBlocks(ALL_CSS);
const narrowFocusCss = focusBlocks.media.filter((m) => m.query === '(max-width: 900px)').map((m) => m.body).join('\n');
const coarseAllCss = allBlocks.media.filter((m) => m.query === '(pointer: coarse)').map((m) => m.body).join('\n');

const SAMPLE_PATCH = [
  '@@ -1,2 +1,3 @@ package sample',
  ' func greet() {',
  '+  return "a_very_long_unbroken_identifier_for_horizontal_scrolling_verification_0000000000000001"',
  ' }',
].join('\n');

function makeBundle(): ReviewBundle {
  return {
    schema_version: '1',
    source: 'local',
    repo: 'acme/widget',
    base_ref: 'main',
    head_ref: 'feat/261',
    title: 'Sample PR',
    summary: 'Checks inline wrap and code font size.',
    focus_guide: ['Inspect sample.go'],
    line_breakdown: {
      prod_added: 1, prod_deleted: 0, test_added: 0, test_deleted: 0,
      style_added: 0, style_deleted: 0, other_added: 0, other_deleted: 0,
    },
    files: [
      { path: 'pkg/sample.go', status: 'modified', additions: 1, deletions: 0, tier: 'must_read', patch: SAMPLE_PATCH },
    ],
    findings: [],
  };
}

function makeWalkthroughProps() {
  return {
    bundle: makeBundle(),
    viewMode: 'risk' as const,
    onViewModeChange: vi.fn(),
    openSteps: { guide: false, focus: true, findings: false, tests: false },
    onToggleStep: vi.fn(),
    expandedFiles: { 'pkg/sample.go': true },
    expandedBuckets: {},
    reviewedFiles: {},
    activeFile: null,
    selectedLine: null,
    highlightedLine: null,
    stagedComments: [],
    onToggleBucket: vi.fn(),
    onToggleExpand: vi.fn(),
    onToggleReviewed: vi.fn(),
    onSelectLine: vi.fn(),
    onJumpToFile: vi.fn(),
  };
}

const ACTIONS: ReviewActions = {
  qaMode: 'gemini',
  mode: 'local',
  provider: 'local',
  repo: 'acme/widget',
  refName: 'feat/261',
  onStageComment: vi.fn(),
  onClearSelectedLine: vi.fn(),
  onJumpToFile: vi.fn(),
};

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('#261 AC1: Unified diff clamps and pins inline composer & staged comments to visible width', () => {
  it('declares container-type: inline-size on .diff-viewer and preserves horizontal scroll on .diff-hunks-body', () => {
    const viewer = declarationsFor(focusBlocks.base, '.diff-viewer');
    expect(viewer.get('container-type')).toBe('inline-size');
    expect(viewer.get('overflow-x')).toBe('auto');

    const hunksBody = declarationsFor(focusBlocks.base, '.diff-viewer-unified .diff-hunks-body');
    expect(hunksBody.get('min-width')).toBe('100%');
    expect(hunksBody.get('width')).toBe('max-content');
  });

  it('sticks and bounds rendered .inline-composer and .diff-inline-comments inside .diff-viewer-unified on desktop and mobile', () => {
    const { container } = render(
      <ReviewActionsContext.Provider value={ACTIONS}>
        <DiffViewer
          path="pkg/sample.go"
          patch={SAMPLE_PATCH}
          diffLayout="unified"
          selectedLine={{ path: 'pkg/sample.go', line: 2, side: 'RIGHT', text: '+return' }}
          stagedComments={[{ id: 'c1', path: 'pkg/sample.go', line: 2, side: 'RIGHT', body: 'Check wrapping.' }]}
          onSelectLine={vi.fn()}
        />
      </ReviewActionsContext.Provider>,
    );
    expect(container.querySelector('.diff-viewer.diff-viewer-unified .inline-composer')).not.toBeNull();
    expect(container.querySelector('.diff-viewer.diff-viewer-unified .diff-inline-comments .diff-inline-comment-body')).not.toBeNull();

    for (const sel of ['.diff-viewer-unified .inline-composer', '.diff-viewer-unified .diff-inline-comments']) {
      const desktop = declarationsFor(focusBlocks.base, sel);
      expect(desktop.get('position'), `${sel} desktop position`).toBe('sticky');
      expect(desktop.get('left'), `${sel} desktop left`).toBe('72px');
      expect(desktop.get('width'), `${sel} desktop width`).toBe('calc(100cqi - 80px)');
      expect(desktop.get('max-width'), `${sel} desktop max-width`).toBe('calc(100cqi - 80px)');
      expect(desktop.get('margin-left'), `${sel} desktop margin-left`).toBe('72px');
      expect(desktop.get('margin-right'), `${sel} desktop margin-right`).toBe('8px');

      const mobile = declarationsFor(narrowFocusCss, sel);
      expect(mobile.get('left'), `${sel} mobile left`).toBe('8px');
      expect(mobile.get('width'), `${sel} mobile width`).toBe('calc(100cqi - 16px)');
      expect(mobile.get('max-width'), `${sel} mobile max-width`).toBe('calc(100cqi - 16px)');
      expect(mobile.get('margin-left'), `${sel} mobile margin-left`).toBe('8px');
      expect(mobile.get('margin-right'), `${sel} mobile margin-right`).toBe('8px');
    }
  });
});

describe('#261 AC2: Inline prose wraps cleanly and Split view stays bounded', () => {
  it('enforces min-width: 0, max-width: 100%, and overflow-wrap: anywhere on inline prose and composer containers', () => {
    for (const sel of ['.inline-composer', '.ask-agent-answer', '.ask-agent-draft-text', '.diff-inline-comment-body']) {
      const decls = declarationsFor(allBlocks.base, sel);
      expect(decls.get('min-width'), `${sel} min-width`).toBe('0');
      expect(decls.get('max-width'), `${sel} max-width`).toBe('100%');
      expect(decls.get('overflow-wrap'), `${sel} overflow-wrap`).toBe('anywhere');
    }
    expect(declarationsFor(allBlocks.base, '.ask-agent-answer').get('white-space')).toBe('pre-wrap');
    expect(declarationsFor(allBlocks.base, ".inline-composer > [role='tabpanel']").get('min-width')).toBe('0');
    expect(declarationsFor(allBlocks.base, '.diff-inline-comment').get('min-width')).toBe('0');
    expect(declarationsFor(allBlocks.base, '.split-row-wrap').get('min-width')).toBe('0');
  });

  it('bounds inline composer and staged comments to max-width: 100% in Split view without max-content expansion', () => {
    expect(declarationsFor(allBlocks.base, '.diff-viewer-split .inline-composer').get('max-width')).toBe('100%');
    expect(declarationsFor(allBlocks.base, '.diff-viewer-split .diff-inline-comments').get('max-width')).toBe('100%');
    expect(declarationsFor(focusBlocks.base, '.diff-viewer-split .diff-hunks-body').get('width')).not.toBe('max-content');
  });
});

describe('#261 AC3: Persisted CodeFontSize preference helpers in display_prefs', () => {
  it('exports CODE_FONT_SIZE_STORAGE_KEY, defaults to md, saves/loads valid sizes, and falls back on invalid values', () => {
    expect(prefs.CODE_FONT_SIZE_STORAGE_KEY).toBe('guided_review_code_font_size');
    expect(prefs.loadCodeFontSize).toBeTypeOf('function');
    expect(prefs.saveCodeFontSize).toBeTypeOf('function');

    const load = prefs.loadCodeFontSize!;
    const save = prefs.saveCodeFontSize!;

    expect(load()).toBe('md');

    for (const size of ['sm', 'md', 'lg'] as const) {
      save(size);
      expect(window.localStorage.getItem('guided_review_code_font_size')).toBe(size);
      expect(load()).toBe(size);
    }

    for (const bad of ['', 'xs', 'xl', 'large', 'MD', '12px', 'null']) {
      window.localStorage.setItem('guided_review_code_font_size', bad);
      expect(load(), `invalid value ${JSON.stringify(bad)}`).toBe('md');
    }
  });

  it('returns md when localStorage.getItem throws and ignores errors when localStorage.setItem throws', () => {
    expect(prefs.loadCodeFontSize).toBeTypeOf('function');
    expect(prefs.saveCodeFontSize).toBeTypeOf('function');

    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage blocked');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota exceeded');
    });

    expect(prefs.loadCodeFontSize!()).toBe('md');
    expect(() => prefs.saveCodeFontSize!('lg')).not.toThrow();
  });
});

describe('#261 AC4: Step 2 S/M/L code font size toggle updates WalkthroughShell and persists', () => {
  it('renders S/M/L segmented control beside Unified | Split with accessible labels and tooltips', () => {
    render(<WalkthroughShell {...makeWalkthroughProps()} />);

    const shell = screen.getByTestId('walkthrough-shell');
    expect(shell).toHaveAttribute('data-code-font-size', 'md');

    const toolbar = screen.getByTestId('review-controls-toolbar');
    const displayControls = toolbar.querySelector('.review-display-controls');
    expect(displayControls).not.toBeNull();

    const layoutGroup = within(displayControls as HTMLElement).getByRole('group', { name: 'Diff layout' });
    const fontGroup = within(displayControls as HTMLElement).getByTestId('code-font-size-toggle');
    expect(fontGroup).toHaveAttribute('role', 'group');
    expect(fontGroup).toHaveAttribute('aria-label', 'Code font size');
    expect(layoutGroup.compareDocumentPosition(fontGroup) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    const sm = within(fontGroup).getByTestId('code-font-size-sm');
    const md = within(fontGroup).getByTestId('code-font-size-md');
    const lg = within(fontGroup).getByTestId('code-font-size-lg');

    expect(sm).toHaveTextContent('S');
    expect(sm).toHaveAttribute('aria-label', 'Compact code font (11px)');
    expect(sm).toHaveAttribute('title', 'Compact code font (11px)');
    expect(sm).toHaveAttribute('aria-pressed', 'false');

    expect(md).toHaveTextContent('M');
    expect(md).toHaveAttribute('aria-label', 'Default code font (12px)');
    expect(md).toHaveAttribute('title', 'Default code font (12px)');
    expect(md).toHaveAttribute('aria-pressed', 'true');

    expect(lg).toHaveTextContent('L');
    expect(lg).toHaveAttribute('aria-label', 'Large code font (14px)');
    expect(lg).toHaveAttribute('title', 'Large code font (14px)');
    expect(lg).toHaveAttribute('aria-pressed', 'false');
  });

  it('toggles data-code-font-size on click, persists to localStorage, and restores across remounts', () => {
    const first = render(<WalkthroughShell {...makeWalkthroughProps()} />);
    const shell = screen.getByTestId('walkthrough-shell');

    fireEvent.click(screen.getByTestId('code-font-size-sm'));
    expect(shell).toHaveAttribute('data-code-font-size', 'sm');
    expect(screen.getByTestId('code-font-size-sm')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('code-font-size-md')).toHaveAttribute('aria-pressed', 'false');
    expect(window.localStorage.getItem('guided_review_code_font_size')).toBe('sm');

    fireEvent.click(screen.getByTestId('code-font-size-lg'));
    expect(shell).toHaveAttribute('data-code-font-size', 'lg');
    expect(screen.getByTestId('code-font-size-lg')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('code-font-size-sm')).toHaveAttribute('aria-pressed', 'false');
    expect(window.localStorage.getItem('guided_review_code_font_size')).toBe('lg');

    // Unmount and remount to confirm saved preference is restored.
    first.unmount();
    const second = render(<WalkthroughShell {...makeWalkthroughProps()} />);
    expect(screen.getByTestId('walkthrough-shell')).toHaveAttribute('data-code-font-size', 'lg');
    expect(screen.getByTestId('code-font-size-lg')).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(screen.getByTestId('code-font-size-md'));
    expect(screen.getByTestId('walkthrough-shell')).toHaveAttribute('data-code-font-size', 'md');
    expect(window.localStorage.getItem('guided_review_code_font_size')).toBe('md');
    second.unmount();

    // Corrupt storage falls back to md on remount.
    window.localStorage.setItem('guided_review_code_font_size', 'giant');
    render(<WalkthroughShell {...makeWalkthroughProps()} />);
    expect(screen.getByTestId('walkthrough-shell')).toHaveAttribute('data-code-font-size', 'md');
    expect(screen.getByTestId('code-font-size-md')).toHaveAttribute('aria-pressed', 'true');
  });

  it('keeps Unified | Split layout switching functional beside the font size toggle', () => {
    render(<WalkthroughShell {...makeWalkthroughProps()} />);
    fireEvent.click(screen.getByTestId('code-font-size-sm'));
    fireEvent.click(screen.getByTestId('diff-layout-split'));
    expect(screen.getByTestId('walkthrough-shell')).toHaveAttribute('data-code-font-size', 'sm');
    expect(screen.getByTestId('diff-viewer')).toHaveAttribute('data-layout', 'split');
  });
});

describe('#261 AC5: CSS custom properties scale diff typography and preserve touch target floors', () => {
  it('defines --code-font-size and --code-line-height defaults and sm/md/lg overrides', () => {
    const root = declarationsFor(focusBlocks.base, ':root');
    expect(root.get('--code-font-size')).toBe('12px');
    expect(root.get('--code-line-height')).toBe('20px');

    const expected: Record<CodeFontSize, { font: string; line: string }> = {
      sm: { font: '11px', line: '18px' },
      md: { font: '12px', line: '20px' },
      lg: { font: '14px', line: '24px' },
    };
    for (const [size, tokens] of Object.entries(expected)) {
      const decls = declarationsFor(focusBlocks.base, `[data-code-font-size='${size}']`);
      expect(decls.get('--code-font-size'), `${size} font`).toBe(tokens.font);
      expect(decls.get('--code-line-height'), `${size} line-height`).toBe(tokens.line);
    }
  });

  it('applies code sizing tokens to .diff-line, .diff-line .mono, .split-cell-empty, and .line-range-snippet', () => {
    const diffLine = declarationsFor(focusBlocks.base, '.diff-line');
    expect(diffLine.get('font-size')).toBe('var(--code-font-size, 12px)');
    expect(diffLine.get('line-height')).toBe('var(--code-line-height, 20px)');

    const diffMono = declarationsFor(focusBlocks.base, '.diff-line .mono');
    expect(['inherit', 'var(--code-font-size, 12px)']).toContain(diffMono.get('font-size'));
    expect(['inherit', 'var(--code-line-height, 20px)']).toContain(diffMono.get('line-height'));

    const splitEmpty = declarationsFor(focusBlocks.base, '.split-cell-empty');
    expect(splitEmpty.get('min-height')).toBe('var(--code-line-height, 20px)');

    for (const sel of ['.line-range-snippet', '.line-range-snippet.mono']) {
      const snippet = declarationsFor(allBlocks.base, sel);
      expect(snippet.get('font-size'), `${sel} font-size`).toBe('var(--code-font-size, 12px)');
      expect(snippet.get('line-height'), `${sel} line-height`).toBe('var(--code-line-height, 20px)');
    }
  });

  it('keeps 24px default desktop .diff-line-select, aligns compact sm rows to 18px, and restores 44px on coarse pointers', () => {
    const selectBase = declarationsFor(focusBlocks.base, '.diff-line-select');
    expect(selectBase.get('min-width')).toBe('24px');
    expect(selectBase.get('min-height')).toBe('24px');

    const selectSm = declarationsFor(focusBlocks.base, "[data-code-font-size='sm'] .diff-line-select");
    expect(selectSm.get('min-height')).toBe('18px');

    const selectCoarse = declarationsFor(coarseAllCss, '.diff-line-select');
    expect(selectCoarse.get('min-width')).toBe('44px');
    expect(selectCoarse.get('min-height')).toBe('44px');

    const selectSmCoarse = declarationsFor(coarseAllCss, "[data-code-font-size='sm'] .diff-line-select");
    expect(selectSmCoarse.get('min-width')).toBe('44px');
    expect(selectSmCoarse.get('min-height')).toBe('44px');
    expect(['auto', '44px']).toContain(selectSmCoarse.get('height') ?? 'auto');

    const fontTabCoarse = declarationsFor(coarseAllCss, '.code-font-size-toggle .mode-tab');
    expect(fontTabCoarse.get('min-width')).toBe('44px');
  });
});
