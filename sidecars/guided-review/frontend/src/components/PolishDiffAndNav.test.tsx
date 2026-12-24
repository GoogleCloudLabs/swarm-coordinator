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

// Issue #256 AC1 & AC2: Split view & diff polish, scroll-spy, status clarity, Ask Agent drawer, and copy polish.
import '@testing-library/jest-dom/vitest';
// @ts-expect-error -- node:fs has no bundled types in this package; Vitest runs these tests in Node.
import { readFileSync } from 'node:fs';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReviewPanelProps } from '../contracts/panel_contract';
import type { ReviewBundle } from '../contracts/review_bundle';
import { parseUnifiedDiff } from '../lib/diff_parser';
import { formatGuideItem } from '../lib/display_labels';
import * as stepNavBus from '../lib/step_nav_bus';
import AskAgentPanel from '../panels/AskAgent.panel';
import { DiffViewer } from './DiffViewer';
import { FocusHeader } from './FocusHeader';
import { InvariantsStrip } from './InvariantsStrip';
import { WalkthroughShell } from './WalkthroughShell';

vi.mock('../lib/step_nav_bus', async (importOriginal) => {
  const real = await importOriginal<typeof import('../lib/step_nav_bus')>();
  return { ...real, subscribeOpenStep: vi.fn(real.subscribeOpenStep) };
});

const FOCUS_CSS: string = readFileSync('src/styles/focus_mode.css', 'utf8');
const PANEL_CSS: string = readFileSync('src/styles/review_panels.css', 'utf8');

const DIFF_B_PREFIX = `${'b'}/`;
const RAW_GIT_PATCH = [
  `diff --git a/internal/core/auth.go ${DIFF_B_PREFIX}internal/core/auth.go`,
  'index 1234567..89abcdef 100644',
  '--- a/internal/core/auth.go',
  `+++ ${DIFF_B_PREFIX}internal/core/auth.go`,
  '@@ -1,3 +1,4 @@ package core',
  ' func verify() {',
  '--- divider',
  '+  return checkToken()',
  ' }',
].join('\n');

function makeBundle(overrides: Partial<ReviewBundle> = {}): ReviewBundle {
  return {
    schema_version: '1',
    source: 'local',
    repo: '/home/dev/swarm-coordinator',
    base_ref: 'HEAD~3',
    head_ref: 'HEAD',
    title: 'Local Review: HEAD (HEAD~3..HEAD)',
    summary: 'Polishes Guided PR Review.',
    focus_guide: ['Must Read: Inspect 1 high-risk file(s) first: auth.go.'],
    line_breakdown: {
      prod_added: 10, prod_deleted: 2, test_added: 5, test_deleted: 0,
      style_added: 0, style_deleted: 0, other_added: 0, other_deleted: 0,
    },
    files: [
      {
        path: 'sidecars/guided-review/internal/providers/local_transitions.go',
        status: 'modified', additions: 10, deletions: 2, tier: 'must_read', patch: RAW_GIT_PATCH,
      },
      {
        path: 'sidecars/guided-review/internal/providers/local_transitions_test.go',
        status: 'modified', additions: 5, deletions: 0, tier: 'tests', patch: '@@ -1,1 +1,2 @@\n package p\n+func TestX() {}',
      },
    ],
    invariants: {
      gate_verdict: '',
      signals: [{ id: 'line_cap', label: '150-line cap', status: 'pass', detail: 'ok' }],
    },
    findings: [
      { severity: 'high', title: 'CODE_BUG', detail: 'Check nil', file: 'a.go', line: 5, resolved: false },
      { severity: 'medium', title: 'SPEC', detail: 'Fixed earlier', file: 'a.go', line: 8, resolved: true },
      { severity: 'low', title: 'WEAK_TESTS', detail: 'Already done', file: 'b.go', resolved: true },
    ],
    ...overrides,
  };
}

function makeWalkthroughProps(bundle = makeBundle()) {
  return {
    bundle,
    viewMode: 'risk' as const,
    onViewModeChange: vi.fn(),
    openSteps: { guide: true, focus: true, findings: true },
    onToggleStep: vi.fn(),
    expandedFiles: {},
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

function makeAskProps(overrides: Partial<ReviewPanelProps> = {}): ReviewPanelProps {
  return {
    bundle: makeBundle(),
    provider: 'local',
    repo: '/home/dev/swarm-coordinator',
    refName: 'HEAD~3..HEAD',
    mode: 'local',
    qaMode: 'gemini',
    authenticated: true,
    activeFile: null,
    selectedLine: {
      path: 'sidecars/guided-review/internal/providers/local_transitions.go',
      line: 13,
      side: 'RIGHT',
      text: '+return ok',
    },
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
  vi.mocked(stepNavBus.subscribeOpenStep).mockClear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('#256 AC1: Split view polish, raw git header stripping, scroll margins, and Colorblind gutter stripes', () => {
  it('strips raw diff --git, index, ---, and +++ header lines from parsed hunks and Unified/Split diff bodies', () => {
    const hunks = parseUnifiedDiff(RAW_GIT_PATCH);
    expect(hunks).toHaveLength(1);
    expect(hunks[0].header).toMatch(/^@@ -1,3 \+1,4 @@/);
    const allTexts = hunks.flatMap((h) => h.lines.map((l) => l.text));
    expect(allTexts.some((t) => /^(diff --git |index |--- a\/|\+\+\+ b\/)/.test(t))).toBe(false);
    // A real deleted line starting with "-- " inside a hunk is preserved as a del line, not stripped as meta.
    expect(hunks[0].lines.some((l) => l.type === 'del' && l.text === '--- divider')).toBe(true);

    // New-file patch with "new file mode" before index/---/+++ still strips raw git headers cleanly.
    const newFilePatch = [
      `diff --git a/pkg/new.go ${DIFF_B_PREFIX}pkg/new.go`,
      'new file mode 100644',
      'index 0000000..1234567',
      '--- /dev/null',
      `+++ ${DIFF_B_PREFIX}pkg/new.go`,
      '@@ -0,0 +1,2 @@',
      '+package pkg',
      '+var Ok = true',
    ].join('\n');
    const newFileTexts = parseUnifiedDiff(newFilePatch).flatMap((h) => h.lines.map((l) => l.text));
    expect(newFileTexts.some((t) => /^(diff --git |index |--- |\+\+\+ )/.test(t))).toBe(false);
    expect(newFileTexts).toContain('+var Ok = true');

    for (const layout of ['unified', 'split'] as const) {
      const { container, unmount } = render(
        <DiffViewer
          path="internal/core/auth.go"
          patch={RAW_GIT_PATCH}
          diffLayout={layout}
          selectedLine={null}
          stagedComments={[]}
          onSelectLine={vi.fn()}
        />,
      );
      expect(container.textContent).not.toContain('diff --git');
      expect(container.textContent).not.toContain('index 1234567');
      expect(container.textContent).not.toContain('--- a/internal/core/auth.go');
      expect(container.textContent).not.toContain(`+++ ${DIFF_B_PREFIX}internal/core/auth.go`);
      expect(container.textContent).toContain('return checkToken()');
      unmount();
    }
  });

  it('removes per-row split-cell scrollbars, stretches diff-line tints across horizontal scroll, and clears sticky header', () => {
    const splitCell = FOCUS_CSS.match(/\.split-cell\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(splitCell).not.toMatch(/overflow-x:\s*auto/);
    expect(splitCell).toMatch(/white-space:\s*pre-wrap/);

    const diffLine = FOCUS_CSS.match(/\.diff-line\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(diffLine).toMatch(/min-width:\s*100%/);
    expect(diffLine).toMatch(/width:\s*max-content/);
    expect(diffLine).toMatch(/scroll-margin-top:\s*calc\(var\(--header-h,\s*88px\)\s*\+\s*12px\)/);

    // Multi-hunk unified diff wraps all hunks in one shared max-content track so narrower hunks span scrollWidth.
    const unifiedBody = FOCUS_CSS.match(/\.diff-viewer-unified\s+\.diff-hunks-body\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(unifiedBody).toMatch(/min-width:\s*100%/);
    expect(unifiedBody).toMatch(/width:\s*max-content/);
    const unifiedHunk = FOCUS_CSS.match(/\.diff-viewer-unified\s+\.diff-hunk\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(unifiedHunk).toMatch(/min-width:\s*100%/);
    expect(unifiedHunk).toMatch(/width:\s*auto/);
    const unifiedLine = FOCUS_CSS.match(/\.diff-viewer-unified\s+\.diff-line\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(unifiedLine).toMatch(/min-width:\s*100%/);
    expect(unifiedLine).toMatch(/width:\s*auto/);

    const fileCard = FOCUS_CSS.match(/\.file-card\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(fileCard).toMatch(/scroll-margin-top:\s*calc\(var\(--header-h,\s*88px\)\s*\+\s*12px\)/);
  });

  it('confines Colorblind diagonal stripes to the gutter/accent bar and mixes side hues on moved rows', () => {
    const addRule = FOCUS_CSS.match(/\[data-colorblind-patterns='true'\]\s+\.diff-line-add\s*\{([^}]*)\}/)?.[1] ?? '';
    const delRule = FOCUS_CSS.match(/\[data-colorblind-patterns='true'\]\s+\.diff-line-del\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(addRule).toMatch(/background-repeat:\s*no-repeat/);
    expect(addRule).toMatch(/background-size:/);
    expect(delRule).toMatch(/background-repeat:\s*no-repeat/);
    expect(delRule).toMatch(/background-size:/);

    expect(FOCUS_CSS).toMatch(/\[data-colorblind-patterns='true'\]\s+\.diff-line-add\.diff-line-moved\s*\{[^}]*var\(--cb-add-bg\)/);
    expect(FOCUS_CSS).toMatch(/\[data-colorblind-patterns='true'\]\s+\.diff-line-del\.diff-line-moved\s*\{[^}]*var\(--cb-del-bg\)/);
  });
});

describe('#256 AC2: Scroll-spy, subscribeOpenStep lifecycle, InvariantsStrip, AskAgent, Step 2 filters, and copy polish', () => {
  it('tracks active step via IntersectionObserver on scroll and only subscribes to subscribeOpenStep once', () => {
    let ioCallback: IntersectionObserverCallback | null = null;
    const disconnect = vi.fn();
    const observe = vi.fn();
    const origIO = globalThis.IntersectionObserver;

    class MockIO implements IntersectionObserver {
      readonly root = null;
      readonly rootMargin = '';
      readonly thresholds: ReadonlyArray<number> = [];
      constructor(cb: IntersectionObserverCallback) { ioCallback = cb; }
      observe = observe;
      unobserve = vi.fn();
      disconnect = disconnect;
      takeRecords = () => [];
    }
    globalThis.IntersectionObserver = MockIO as unknown as typeof IntersectionObserver;

    try {
      const props = makeWalkthroughProps();
      const { rerender, unmount } = render(<WalkthroughShell {...props} />);
      expect(stepNavBus.subscribeOpenStep).toHaveBeenCalledTimes(1);
      expect(observe).toHaveBeenCalled();

      // Re-rendering with new prop references must NOT tear down and re-subscribe subscribeOpenStep.
      rerender(<WalkthroughShell {...props} activeFile="sidecars/guided-review/internal/providers/local_transitions.go" />);
      expect(stepNavBus.subscribeOpenStep).toHaveBeenCalledTimes(1);

      const nav = screen.getByRole('navigation', { name: /Review steps/i });
      const stepGuide = document.getElementById('step-guide')!;
      const stepFindings = document.getElementById('step-findings')!;

      // Scroll down to Step 3
      act(() => {
        ioCallback?.([
          { target: stepGuide, isIntersecting: false } as unknown as IntersectionObserverEntry,
          { target: stepFindings, isIntersecting: true } as unknown as IntersectionObserverEntry,
        ], {} as IntersectionObserver);
      });
      expect(within(nav).getByRole('button', { name: /3 · Findings/i })).toHaveAttribute('aria-current', 'step');
      expect(within(nav).getByRole('button', { name: /1 · Focus Guide/i })).not.toHaveAttribute('aria-current');

      // Scroll back up to Step 1
      act(() => {
        ioCallback?.([
          { target: stepGuide, isIntersecting: true } as unknown as IntersectionObserverEntry,
          { target: stepFindings, isIntersecting: false } as unknown as IntersectionObserverEntry,
        ], {} as IntersectionObserver);
      });
      expect(within(nav).getByRole('button', { name: /1 · Focus Guide/i })).toHaveAttribute('aria-current', 'step');
      expect(within(nav).getByRole('button', { name: /3 · Findings/i })).not.toHaveAttribute('aria-current');

      unmount();
      expect(disconnect).toHaveBeenCalled();
    } finally {
      globalThis.IntersectionObserver = origIO;
    }
  });

  it('uses live --header-h geometry without off-by-one, tracks max scroll, and does not override click-initiated goToStep', () => {
    let ioCallback: IntersectionObserverCallback | null = null;
    const origIO = globalThis.IntersectionObserver;
    const origScroll = Element.prototype.scrollIntoView;
    const origRAF = window.requestAnimationFrame;
    const origScrollY = Object.getOwnPropertyDescriptor(window, 'scrollY');
    const origInnerH = Object.getOwnPropertyDescriptor(window, 'innerHeight');
    const origScrollH = Object.getOwnPropertyDescriptor(document.documentElement, 'scrollHeight');

    class MockIO implements IntersectionObserver {
      readonly root = null;
      readonly rootMargin = '';
      readonly thresholds: ReadonlyArray<number> = [];
      constructor(cb: IntersectionObserverCallback) { ioCallback = cb; }
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
      takeRecords = () => [];
    }
    globalThis.IntersectionObserver = MockIO as unknown as typeof IntersectionObserver;
    Element.prototype.scrollIntoView = vi.fn();
    let rafQueue: FrameRequestCallback[] = [];
    window.requestAnimationFrame = ((cb: FrameRequestCallback) => { rafQueue.push(cb); return rafQueue.length; }) as typeof window.requestAnimationFrame;
    document.documentElement.style.setProperty('--header-h', '98px');

    const rect = (top: number, bottom: number) => ({
      top, bottom, height: Math.max(0, bottom - top), left: 0, right: 1000, width: 1000, x: 0, y: top, toJSON: () => ({}),
    });
    const setScroll = (y: number, innerH = 900, docH = 3000) => {
      Object.defineProperty(window, 'scrollY', { configurable: true, value: y });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: innerH });
      Object.defineProperty(document.documentElement, 'scrollHeight', { configurable: true, value: docH });
    };

    try {
      setScroll(200);
      render(<WalkthroughShell {...makeWalkthroughProps()} />);
      const nav = screen.getByRole('navigation', { name: /Review steps/i });
      const guide = document.getElementById('step-guide')!;
      const focus = document.getElementById('step-focus')!;
      const findings = document.getElementById('step-findings')!;
      expect(document.getElementById('step-tests')).toBeNull();

      // Off-by-one case: Step 1 bottom sits at 98px while Step 2 top sits at header-h + 12 = 110px.
      vi.spyOn(guide, 'getBoundingClientRect').mockReturnValue(rect(-124, 98));
      vi.spyOn(focus, 'getBoundingClientRect').mockReturnValue(rect(110, 950));
      vi.spyOn(findings, 'getBoundingClientRect').mockReturnValue(rect(962, 1300));

      act(() => {
        window.dispatchEvent(new Event('scroll'));
        const pending = rafQueue; rafQueue = []; pending.forEach((cb) => cb(0));
      });
      expect(within(nav).getByRole('button', { name: /2 · Focus Code/i })).toHaveAttribute('aria-current', 'step');

      // Click Step 3 when max scroll puts Findings at top=672 (below activation line).
      setScroll(2100, 900, 3000);
      vi.spyOn(guide, 'getBoundingClientRect').mockReturnValue(rect(-1900, -1680));
      vi.spyOn(focus, 'getBoundingClientRect').mockReturnValue(rect(-1668, 660));
      vi.spyOn(findings, 'getBoundingClientRect').mockReturnValue(rect(672, 820));

      fireEvent.click(within(nav).getByRole('button', { name: /3 · Findings/i }));
      expect(within(nav).getByRole('button', { name: /3 · Findings/i })).toHaveAttribute('aria-current', 'step');

      // Observer & scrollend callbacks during/right after the click must NOT overwrite Step 3 back to Step 2.
      act(() => {
        ioCallback?.([{ target: focus, isIntersecting: true } as unknown as IntersectionObserverEntry], {} as IntersectionObserver);
        window.dispatchEvent(new Event('scrollend'));
        ioCallback?.([{ target: focus, isIntersecting: true } as unknown as IntersectionObserverEntry], {} as IntersectionObserver);
      });
      expect(within(nav).getByRole('button', { name: /3 · Findings/i })).toHaveAttribute('aria-current', 'step');

      // Once the user scrolls up (scrollY changes), scroll-spy resumes and highlights Step 1.
      setScroll(0, 900, 3000);
      vi.spyOn(guide, 'getBoundingClientRect').mockReturnValue(rect(120, 320));
      vi.spyOn(focus, 'getBoundingClientRect').mockReturnValue(rect(332, 1200));
      act(() => {
        window.dispatchEvent(new Event('scroll'));
        const pending = rafQueue; rafQueue = []; pending.forEach((cb) => cb(0));
      });
      expect(within(nav).getByRole('button', { name: /1 · Focus Guide/i })).toHaveAttribute('aria-current', 'step');

      // Manual scroll to max bottom highlights the last visible step (Step 3).
      setScroll(2100, 900, 3000);
      vi.spyOn(guide, 'getBoundingClientRect').mockReturnValue(rect(-1900, -1680));
      vi.spyOn(focus, 'getBoundingClientRect').mockReturnValue(rect(-1668, 660));
      vi.spyOn(findings, 'getBoundingClientRect').mockReturnValue(rect(672, 820));
      act(() => {
        window.dispatchEvent(new Event('scroll'));
        const pending = rafQueue; rafQueue = []; pending.forEach((cb) => cb(0));
      });
      expect(within(nav).getByRole('button', { name: /3 · Findings/i })).toHaveAttribute('aria-current', 'step');
    } finally {
      globalThis.IntersectionObserver = origIO;
      Element.prototype.scrollIntoView = origScroll;
      window.requestAnimationFrame = origRAF;
      document.documentElement.style.removeProperty('--header-h');
      if (origScrollY) Object.defineProperty(window, 'scrollY', origScrollY);
      if (origInnerH) Object.defineProperty(window, 'innerHeight', origInnerH);
      if (origScrollH) Object.defineProperty(document.documentElement, 'scrollHeight', origScrollH);
    }
  });

  it('splits open vs resolved counts in InvariantsStrip, shows muted pill for missing gate_verdict, and left-aligns at <= 900px', () => {
    render(<InvariantsStrip bundle={makeBundle()} />);
    const badge = screen.getByTestId('gate-verdict-badge');
    expect(badge).toHaveTextContent(/Gate verdict:\s*not recorded/i);
    expect(badge).toHaveClass('invariant-unknown');

    // Only the open high finding appears under severity; the 2 resolved findings show in a muted resolved pill.
    expect(screen.getByTestId('strip-severity-critical')).toHaveTextContent('Critical: 1');
    expect(screen.queryByTestId('strip-severity-risky')).not.toBeInTheDocument();
    expect(screen.queryByTestId('strip-severity-info')).not.toBeInTheDocument();
    const resolvedPill = screen.getByTestId('strip-findings-resolved');
    expect(resolvedPill).toHaveTextContent('2 resolved');
    expect(resolvedPill).toHaveClass('invariant-unknown');

    const narrow = FOCUS_CSS.match(/@media \(max-width: 900px\)\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
    expect(narrow).toMatch(/\.invariants-findings-summary\s*\{[^}]*margin-left:\s*0/);
  });

  it('renders Show/Hide resolved at button width via align-self: flex-start, removes dead Step 4 CSS, and updates README to 3-step', () => {
    render(<WalkthroughShell {...makeWalkthroughProps()} />);
    const resolvedToggle = screen.getByRole('button', { name: /Show 2 resolved/i });
    expect(resolvedToggle).toHaveClass('findings-resolved-toggle');
    expect(screen.queryByRole('button', { name: /Expand test diffs/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Hide test diffs/i })).not.toBeInTheDocument();

    expect(FOCUS_CSS).toMatch(/\.findings-resolved-toggle\s*\{[^}]*align-self:\s*flex-start/);
    expect(FOCUS_CSS).not.toMatch(/\.test-diffs-toggle\b/);
    expect(FOCUS_CSS).not.toMatch(/\.test-diff-block\b/);

    const readme = readFileSync('../README.md', 'utf8');
    expect(readme).toContain('3-step Focus Mode walkthrough');
    expect(readme).not.toMatch(/4-step\s+Focus Mode walkthrough/i);
  });

  it('truncates Ask Agent scope preserving filename, keeps heading nowrap, renders backdrop, and handles document Escape', () => {
    render(<AskAgentPanel {...makeAskProps()} />);
    const trigger = screen.getByRole('button', { name: /^Ask Agent$/i });
    fireEvent.click(trigger);

    const dialog = screen.getByRole('dialog', { name: /Ask Agent/i });
    expect(dialog).toHaveAttribute('aria-labelledby');
    const headingId = dialog.getAttribute('aria-labelledby')!;
    expect(document.getElementById(headingId)).toHaveTextContent('Ask Agent');
    expect(screen.getByTestId('ask-agent-backdrop')).toBeInTheDocument();

    const scope = screen.getByTestId('ask-agent-scope');
    expect(scope).toHaveTextContent(/…\/.*local_transitions\.go:13$/);
    expect(scope).toHaveAttribute('title', 'sidecars/guided-review/internal/providers/local_transitions.go:13');

    expect(PANEL_CSS).toMatch(/\.ask-agent-heading[^{]*\{[^}]*white-space:\s*nowrap|\.ask-agent-header\s+\.finish-review-title[^{]*\{[^}]*white-space:\s*nowrap/);

    // Move focus outside the drawer onto document.body and press Escape on document.
    (document.activeElement as HTMLElement | null)?.blur();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: /Ask Agent/i })).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('avoids competing search boxes in Step 2 by putting glob filter behind a collapsed Filters toggle', () => {
    render(<WalkthroughShell {...makeWalkthroughProps()} />);
    expect(screen.getByLabelText(/Search PR files and diffs/i)).toBeInTheDocument();
    expect(screen.queryByLabelText(/Filter file paths/i)).not.toBeInTheDocument();

    const filtersToggle = screen.getByRole('button', { name: /^Filters\b/i });
    expect(filtersToggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(filtersToggle);
    expect(filtersToggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByLabelText(/Filter file paths/i)).toBeInTheDocument();
  });

  it('polishes (s) singular/plural copy, repo root in place of ".", and trims duplicate HEAD from Local Review title', () => {
    expect(formatGuideItem('Must Read: Inspect 1 high-risk file(s) first: a.go.')).toBe('Must Read: Inspect 1 high-risk file first: a.go.');
    expect(formatGuideItem('Must Read: Inspect 3 high-risk file(s) first: a.go, b.go, c.go.')).toBe('Must Read: Inspect 3 high-risk files first: a.go, b.go, c.go.');
    expect(formatGuideItem('Core logic: Skim 1 production file(s) across ., internal/providers.')).toBe('Core logic: Skim 1 production file across repo root, internal/providers.');
    expect(formatGuideItem('Core logic: Skim 2 production file(s) across ..')).toBe('Core logic: Skim 2 production files across repo root.');
    expect(formatGuideItem('Tests and findings: Check test changes (+1/-0 lines) and 1 automated finding(s).')).toBe('Tests and findings: Check test changes (+1/-0 lines) and 1 automated finding.');
    expect(formatGuideItem('Tests and findings: Check test changes (+1/-0 lines) and 3 automated finding(s).')).toBe('Tests and findings: Check test changes (+1/-0 lines) and 3 automated findings.');

    render(
      <FocusHeader
        bundle={makeBundle({ title: 'Local Review: HEAD (HEAD~3..HEAD)', base_ref: 'HEAD~3', head_ref: 'HEAD' })}
        me={{ authenticated: true, login: 'local', mode: 'local' }}
        provider="local"
        repo="/home/dev/swarm-coordinator"
        refName="HEAD~3..HEAD"
        heads={['HEAD']}
        reviewedCount={0}
        totalFiles={2}
        onLoadTarget={vi.fn()}
        onLogout={vi.fn()}
      />,
    );
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Local Review: HEAD~3..HEAD');
  });
});
