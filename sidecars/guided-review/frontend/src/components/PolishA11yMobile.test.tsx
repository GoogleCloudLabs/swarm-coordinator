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

// Issue #256 AC3 & AC4: Target sizes, native <dialog>, Escape & focus return, InlineComposer tabs,
// reduced motion, FileTreeSidebar disclosures, WCAG AA contrast, viewport clamping, and mobile layout.
import '@testing-library/jest-dom/vitest';
// @ts-expect-error -- node:fs has no bundled types in this package; Vitest runs these tests in Node.
import { readFileSync } from 'node:fs';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReviewPanelProps, SelectedLine } from '../contracts/panel_contract';
import type { FileEntry, ReviewBundle } from '../contracts/review_bundle';
import * as keyboardNav from '../lib/keyboard_nav';
import { ReviewActionsContext } from '../lib/review_actions_context';
import ReviewActionsPanel from '../panels/ReviewActions.panel';
import { DiffViewer } from './DiffViewer';
import { FileTreeSidebar } from './FileTreeSidebar';
import { FocusHeader } from './FocusHeader';
import { ShortcutLegendModal } from './ShortcutLegendModal';
import { TicketChaptersList } from './TicketChaptersList';
import { WalkthroughShell } from './WalkthroughShell';

vi.mock('../lib/keyboard_nav', async (importOriginal) => {
  const real = await importOriginal<typeof import('../lib/keyboard_nav')>();
  return { ...real, scrollToFileOrLine: vi.fn(real.scrollToFileOrLine) };
});

const FOCUS_CSS: string = readFileSync('src/styles/focus_mode.css', 'utf8');
const PANEL_CSS: string = readFileSync('src/styles/review_panels.css', 'utf8');
const SHORTCUT_MODAL_SRC: string = readFileSync('src/components/ShortcutLegendModal.tsx', 'utf8');

function baseBlocksFor(css: string, selector: string): string {
  const base = css.replace(/\/\*[\s\S]*?\*\//g, '').replace(/@media[^{]*\{[\s\S]*?\n\}/g, '');
  const parts: string[] = [];
  for (const m of base.matchAll(/([^{}@]+)\{([^{}]*)\}/g)) {
    const sels = m[1].split(',').map((s) => s.trim().replace(/\s+/g, ' '));
    if (sels.includes(selector)) parts.push(m[2]);
  }
  return parts.join('\n');
}

const FILES: FileEntry[] = [
  {
    path: 'internal/auth/session.go',
    status: 'modified',
    additions: 4,
    deletions: 1,
    tier: 'must_read',
    ticket_id: '256',
    patch: '@@ -1,2 +1,3 @@\n package auth\n+var x = 1\n-var old = 0',
  },
  {
    path: 'internal/auth/token.go',
    status: 'modified',
    additions: 2,
    deletions: 0,
    tier: 'skim',
    ticket_id: '256',
    patch: '@@ -1,1 +1,2 @@\n package auth\n+var y = 2',
  },
];

const BUNDLE: ReviewBundle = {
  schema_version: '1',
  source: 'local',
  repo: 'acme/widget',
  base_ref: 'main',
  head_ref: 'feat/polish',
  title: 'Polish PR',
  summary: 'Summary',
  focus_guide: ['Check auth.'],
  line_breakdown: { prod_added: 6, prod_deleted: 1, test_added: 0, test_deleted: 0, style_added: 0, style_deleted: 0, other_added: 0, other_deleted: 0 },
  files: FILES,
  findings: [],
};

function stubMatchMedia(matcher: (query: string) => boolean) {
  const orig = window.matchMedia;
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      matches: matcher(query),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }),
  });
  return () => {
    Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: orig });
  };
}

function hexVars(block: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of block.matchAll(/(--[\w-]+)\s*:\s*(#[0-9a-fA-F]{6})/g)) out[m[1]] = m[2].toLowerCase();
  return out;
}
function hexToRgb(hex: string): [number, number, number] {
  return [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
}
function mixHex(fgHex: string, pct: number, bgHex: string): string {
  const [r, g, b] = hexToRgb(fgHex);
  const [br, bg, bb] = hexToRgb(bgHex);
  const a = pct / 100;
  const ch = (f: number, bk: number) => Math.round(f * a + bk * (1 - a)).toString(16).padStart(2, '0');
  return `#${ch(r, br)}${ch(g, bg)}${ch(b, bb)}`;
}
function lum(hex: string): number {
  const c = hexToRgb(hex).map((v) => v / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}
function contrast(a: string, b: string): number {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

const origScrollIntoView = Element.prototype.scrollIntoView;
const origRAF = window.requestAnimationFrame;

beforeEach(() => {
  window.localStorage.clear();
  vi.mocked(keyboardNav.scrollToFileOrLine).mockClear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  Element.prototype.scrollIntoView = origScrollIntoView;
  window.requestAnimationFrame = origRAF;
});

describe('#256 AC3: Target sizes, native <dialog>, Escape + focus return, InlineComposer tabs, reduced motion, and FileTree disclosures', () => {
  it('enforces >= 24px target height on .inline-ask-context > summary, 44x44px coarse .file-tree-check, and .btn on TicketChaptersList links', () => {
    const askSummary = PANEL_CSS.match(/\.inline-ask-context\s*>\s*summary\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(askSummary).toMatch(/min-height:\s*(2[4-9]|[3-9]\d)px/);
    expect(askSummary).toMatch(/display:\s*flex/);
    expect(askSummary).toMatch(/align-items:\s*center/);

    const coarse = FOCUS_CSS.match(/@media \(pointer: coarse\)\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
    expect(coarse).toMatch(/\.file-tree-check[^{]*\{[^}]*min-width:\s*44px/);
    expect(coarse).toMatch(/\.file-tree-check[^{]*\{[^}]*flex-basis:\s*44px/);

    render(
      <TicketChaptersList
        files={FILES}
        tickets={{ '256': { id: '256', title: 'Polish PR', url: 'https://github.com/acme/widget/issues/256' } }}
        reviewedFiles={{}}
        renderCard={(f) => <div key={f.path}>{f.path}</div>}
      />,
    );
    const link = screen.getByRole('link', { name: 'Ticket #256' });
    expect(link).toHaveClass('btn', 'btn-link');
  });

  it('migrates ShortcutLegendModal to native <dialog>.showModal(), removes <div onClick>, and restores focus on close', () => {
    const showModalSpy = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
    const closeSpy = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
    const origShow = (HTMLDialogElement.prototype as unknown as { showModal?: unknown }).showModal;
    const origClose = (HTMLDialogElement.prototype as unknown as { close?: unknown }).close;
    (HTMLDialogElement.prototype as unknown as { showModal: typeof showModalSpy }).showModal = showModalSpy;
    (HTMLDialogElement.prototype as unknown as { close: typeof closeSpy }).close = closeSpy;

    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" data-testid="shortcut-legend-trigger" onClick={() => setOpen(true)}>?</button>
          <ShortcutLegendModal open={open} onClose={() => setOpen(false)} />
        </>
      );
    }

    try {
      render(<Harness />);
      const trigger = screen.getByTestId('shortcut-legend-trigger');
      trigger.focus();
      fireEvent.click(trigger);

      const modal = screen.getByTestId('shortcut-legend-modal');
      expect(modal.tagName).toBe('DIALOG');
      expect(showModalSpy).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId('shortcut-legend-backdrop')).not.toBeInTheDocument();
      expect(SHORTCUT_MODAL_SRC).not.toMatch(/<div[^>]*onClick/);

      // Native Escape fires 'cancel' on <dialog> and returns focus to the trigger.
      fireEvent(modal, new Event('cancel', { cancelable: true }));
      expect(screen.queryByTestId('shortcut-legend-modal')).not.toBeInTheDocument();
      expect(trigger).toHaveFocus();
    } finally {
      (HTMLDialogElement.prototype as unknown as { showModal?: unknown }).showModal = origShow;
      (HTMLDialogElement.prototype as unknown as { close?: unknown }).close = origClose;
    }
  });

  it('gives FinishReviewPanel aria-labelledby, document Escape handling, and trigger focus return on close', () => {
    const props: ReviewPanelProps = {
      bundle: BUNDLE,
      provider: 'local',
      repo: 'acme/widget',
      refName: 'feat/polish',
      mode: 'local',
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
    };

    render(<ReviewActionsPanel {...props} />);
    const trigger = screen.getByRole('button', { name: /Finish review/i });
    fireEvent.click(trigger);

    const dialog = screen.getByRole('dialog', { name: /Finish review/i });
    expect(dialog).toHaveAttribute('aria-labelledby');
    const titleId = dialog.getAttribute('aria-labelledby')!;
    expect(document.getElementById(titleId)).toHaveTextContent('Finish review');

    // Focus outside the panel and press Escape on document.
    (document.activeElement as HTMLElement | null)?.blur();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: /Finish review/i })).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();

    // Re-open and click Close -> focus returns to trigger.
    fireEvent.click(trigger);
    fireEvent.click(within(screen.getByRole('dialog', { name: /Finish review/i })).getByRole('button', { name: /^Close$/i }));
    expect(trigger).toHaveFocus();

    // When a native top-layer <dialog open> is open, Escape must not be intercepted by FinishReviewPanel.
    fireEvent.click(trigger);
    const topDialog = document.createElement('dialog');
    topDialog.setAttribute('open', '');
    document.body.appendChild(topDialog);
    try {
      const esc = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
      document.dispatchEvent(esc);
      expect(esc.defaultPrevented).toBe(false);
      expect(screen.getByRole('dialog', { name: /Finish review/i })).toBeInTheDocument();
    } finally {
      topDialog.remove();
    }
  });

  it('implements complete tablist/tabpanel keyboard support and cancel focus restoration on InlineComposer', () => {
    function DiffHarness() {
      const [selected, setSelected] = useState<SelectedLine | null>(null);
      return (
        <ReviewActionsContext.Provider value={{ onStageComment: vi.fn(), onClearSelectedLine: () => setSelected(null), qaMode: 'gemini' }}>
          <DiffViewer
            path={FILES[0].path}
            patch={FILES[0].patch}
            selectedLine={selected}
            stagedComments={[]}
            onSelectLine={setSelected}
          />
        </ReviewActionsContext.Provider>
      );
    }

    render(<DiffHarness />);
    const gutterBtn = screen.getByRole('button', { name: `Select line 2 in ${FILES[0].path}` });
    fireEvent.click(gutterBtn);

    const box = screen.getByTestId('inline-comment-box');
    const commentTab = within(box).getByRole('tab', { name: /^Comment$/i });
    const askTab = within(box).getByRole('tab', { name: /^Ask Agent$/i });
    const panel = within(box).getByRole('tabpanel');

    expect(commentTab.id).toBeTruthy();
    expect(askTab.id).toBeTruthy();
    expect(panel.id).toBeTruthy();
    expect(commentTab).toHaveAttribute('aria-controls', panel.id);
    expect(askTab).toHaveAttribute('aria-controls', panel.id);
    expect(panel).toHaveAttribute('aria-labelledby', commentTab.id);
    expect(commentTab).toHaveAttribute('tabindex', '0');
    expect(askTab).toHaveAttribute('tabindex', '-1');

    // ArrowRight activates and focuses Ask Agent tab; updates roving tabIndex & panel aria-labelledby.
    commentTab.focus();
    fireEvent.keyDown(commentTab, { key: 'ArrowRight' });
    expect(askTab).toHaveAttribute('aria-selected', 'true');
    expect(askTab).toHaveAttribute('tabindex', '0');
    expect(commentTab).toHaveAttribute('tabindex', '-1');
    expect(askTab).toHaveFocus();
    expect(within(box).getByRole('tabpanel')).toHaveAttribute('aria-labelledby', askTab.id);

    // ArrowLeft returns to Comment tab.
    fireEvent.keyDown(askTab, { key: 'ArrowLeft' });
    expect(commentTab).toHaveAttribute('aria-selected', 'true');
    expect(commentTab).toHaveFocus();

    // Cancel restores focus to the selected line's gutter trigger button.
    fireEvent.click(within(box).getByRole('button', { name: /^Cancel$/i }));
    expect(screen.queryByTestId('inline-comment-box')).not.toBeInTheDocument();
    expect(gutterBtn).toHaveFocus();
  });

  it('honors prefers-reduced-motion in WalkthroughShell and keyboard_nav and omits duplicate scrolls in use_review_controls', () => {
    const restoreMM = stubMatchMedia((q) => q.includes('prefers-reduced-motion'));
    const scrollSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollSpy;
    window.requestAnimationFrame = ((cb: FrameRequestCallback) => { cb(0); return 1; }) as typeof window.requestAnimationFrame;

    try {
      const onJumpToFile = vi.fn();
      render(
        <WalkthroughShell
          bundle={BUNDLE}
          viewMode="risk"
          onViewModeChange={vi.fn()}
          openSteps={{ guide: true, focus: true, findings: false, tests: false }}
          onToggleStep={vi.fn()}
          expandedFiles={{ [FILES[0].path]: true }}
          expandedBuckets={{}}
          reviewedFiles={{}}
          activeFile={null}
          selectedLine={null}
          highlightedLine={null}
          stagedComments={[]}
          onToggleBucket={vi.fn()}
          onToggleExpand={vi.fn()}
          onToggleReviewed={vi.fn()}
          onSelectLine={vi.fn()}
          onJumpToFile={onJumpToFile}
        />,
      );

      // Step outline click respects prefers-reduced-motion -> instant
      fireEvent.click(within(screen.getByRole('navigation', { name: /Review steps/i })).getByRole('button', { name: /3 · Findings/i }));
      expect(scrollSpy).toHaveBeenCalledWith({ behavior: 'instant', block: 'start' });

      // Direct keyboard_nav.scrollToFileOrLine respects prefers-reduced-motion -> instant
      scrollSpy.mockClear();
      keyboardNav.scrollToFileOrLine(FILES[0].path, 2, 'RIGHT');
      expect(scrollSpy).toHaveBeenCalledWith(expect.objectContaining({ behavior: 'instant' }));

      // Keyboard j/n navigation calls onJumpToFile without invoking a duplicate scrollToFileOrLine.
      vi.mocked(keyboardNav.scrollToFileOrLine).mockClear();
      fireEvent.keyDown(window, { key: 'j' });
      expect(onJumpToFile).toHaveBeenCalledWith(FILES[0].path, undefined, undefined);
      expect(keyboardNav.scrollToFileOrLine).not.toHaveBeenCalled();
    } finally {
      restoreMM();
    }
  });

  it('uses clean semantic nested disclosure lists instead of role="treeitem" in FileTreeSidebar', () => {
    render(
      <FileTreeSidebar
        files={FILES}
        reviewedFiles={{}}
        activeFile={FILES[0].path}
        onSelectFile={vi.fn()}
        onToggleReviewed={vi.fn()}
      />,
    );
    const sidebar = screen.getByTestId('file-tree-sidebar');
    expect(sidebar.querySelector('[role="tree"]')).toBeNull();
    expect(sidebar.querySelector('[role="group"]')).toBeNull();
    expect(sidebar.querySelector('[role="treeitem"]')).toBeNull();

    const dirBtn = within(sidebar).getByTestId('tree-dir-internal/auth');
    const controlsId = dirBtn.getAttribute('aria-controls');
    expect(controlsId).toBeTruthy();
    const nestedList = document.getElementById(controlsId!);
    expect(nestedList?.tagName).toBe('UL');
    expect(within(nestedList as HTMLElement).getByTestId(`tree-file-${FILES[0].path}`)).toBeInTheDocument();
  });
});

describe('#256 AC4: WCAG AA contrast on tinted surfaces, viewport clamping, upward bottom-sheet shadow, and compact mobile layout', () => {
  it('clears >= 4.5:1 WCAG AA contrast across light/dark diff tints, syntax tokens, file-tree active/hover tints, and placeholders', () => {
    const lightBlock = FOCUS_CSS.match(/:root\s*\{([^}]*)\}/)?.[1] ?? '';
    const darkBlock = FOCUS_CSS.match(/prefers-color-scheme:\s*dark\)\s*\{\s*:root\s*\{([^}]*)\}/)?.[1] ?? '';
    const LIGHT = hexVars(lightBlock);
    const DARK = { ...LIGHT, ...hexVars(darkBlock) };

    // Styled ::placeholder with opacity: 1 so browser default ~0.54 opacity never drops contrast below 4.5:1.
    expect(FOCUS_CSS).toMatch(/::placeholder\s*\{[^}]*color:\s*var\(--muted\)[^}]*opacity:\s*1|::placeholder\s*\{[^}]*opacity:\s*1[^}]*color:\s*var\(--muted\)/);

    const diffTokens = ['--fg', '--muted', '--accent-text', '--syn-keyword', '--syn-string', '--syn-comment', '--syn-number', '--syn-type', '--syn-key'];
    const treeTokens = ['--fg', '--muted', '--tone-green', '--tone-amber', '--tone-red'];

    const treeActivePct = (theme: 'light' | 'dark') => {
      if (theme === 'light') {
        const m = FOCUS_CSS.match(/--tree-active-bg:\s*color-mix\(in srgb,\s*var\(--primary\)\s+(\d+)%/);
        return m ? Number(m[1]) : 16;
      }
      return 16;
    };
    const treeHoverPct = (theme: 'light' | 'dark') => {
      if (theme === 'light') {
        const m = FOCUS_CSS.match(/--tree-hover-bg:\s*color-mix\(in srgb,\s*var\(--primary\)\s+(\d+)%/);
        return m ? Number(m[1]) : 10;
      }
      return 10;
    };

    for (const [theme, t] of [['light', LIGHT], ['dark', DARK]] as const) {
      const diffSurfs: Array<[string, string]> = [
        ['diff-add', mixHex(t['--tone-green'], 14, t['--card'])],
        ['diff-del', mixHex(t['--tone-red'], 14, t['--card'])],
        ['diff-selected', mixHex(t['--primary'], 16, t['--card'])],
      ];
      for (const [surfName, surfHex] of diffSurfs) {
        for (const tok of diffTokens) {
          expect(contrast(t[tok], surfHex), `${theme} ${tok} (${t[tok]}) on ${surfName} (${surfHex})`).toBeGreaterThanOrEqual(4.5);
        }
      }

      const treeSurfs: Array<[string, string]> = [
        ['tree-active', mixHex(t['--primary'], treeActivePct(theme), t['--card'])],
        ['tree-hover', mixHex(t['--primary'], treeHoverPct(theme), t['--card'])],
      ];
      for (const [surfName, surfHex] of treeSurfs) {
        for (const tok of treeTokens) {
          expect(contrast(t[tok], surfHex), `${theme} ${tok} (${t[tok]}) on ${surfName} (${surfHex})`).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });

  it('clamps .finish-review-panel to the viewport on desktop/mid-width and puts upward shadow on narrow bottom sheets', () => {
    const panelRule = baseBlocksFor(PANEL_CSS, '.finish-review-panel');
    expect(panelRule).toMatch(/position:\s*fixed/);

    const narrow = PANEL_CSS.match(/@media \(max-width: 900px\)\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
    expect(narrow).toMatch(/box-shadow:\s*0\s+-8px\s+24px/);
  });

  it('hides Branch/Ref behind a Change ref toggle and collapses FileTreeSidebar by default on narrow viewports (<= 900px)', () => {
    const restoreMM = stubMatchMedia((q) => q.includes('max-width: 900px'));
    try {
      render(
        <>
          <FocusHeader
            bundle={BUNDLE}
            me={{ authenticated: true, login: 'local', mode: 'local' }}
            provider="local"
            repo="acme/widget"
            refName="feat/polish"
            heads={['feat/polish', 'main']}
            reviewedCount={0}
            totalFiles={FILES.length}
            onLoadTarget={vi.fn()}
            onLogout={vi.fn()}
          />
          <FileTreeSidebar
            files={FILES}
            reviewedFiles={{}}
            activeFile={null}
            onSelectFile={vi.fn()}
            onToggleReviewed={vi.fn()}
          />
        </>,
      );

      // Header: Branch/Ref inputs start hidden behind "Change ref" toggle.
      const changeRefBtn = screen.getByRole('button', { name: /Change ref/i });
      expect(changeRefBtn).toHaveAttribute('aria-expanded', 'false');
      expect(screen.queryByTestId('target-switcher-form')).not.toBeInTheDocument();

      fireEvent.click(changeRefBtn);
      expect(changeRefBtn).toHaveAttribute('aria-expanded', 'true');
      expect(screen.getByTestId('target-switcher-form')).toBeInTheDocument();

      // FileTreeSidebar: starts collapsed below 900px and expands when toggled.
      const sidebar = screen.getByTestId('file-tree-sidebar');
      const treeToggle = within(sidebar).getByTestId('file-tree-toggle');
      expect(treeToggle).toHaveAttribute('aria-expanded', 'false');
      expect(within(sidebar).queryByTestId('tree-dir-internal/auth')).not.toBeInTheDocument();

      fireEvent.click(treeToggle);
      expect(treeToggle).toHaveAttribute('aria-expanded', 'true');
      expect(within(sidebar).getByTestId('tree-dir-internal/auth')).toBeInTheDocument();
    } finally {
      restoreMM();
    }
  });
});
