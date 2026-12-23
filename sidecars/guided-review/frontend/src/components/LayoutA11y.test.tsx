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

// Issue #219: narrow-screen layout and WCAG 2.2 AA rules.
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReviewPanelProps } from '../contracts/panel_contract';
import type { FileEntry, ReviewBundle } from '../contracts/review_bundle';
import AskAgentPanel from '../panels/AskAgent.panel';
import { FileChaptersView } from './FileChaptersView';
import { WalkthroughShell } from './WalkthroughShell';

// @ts-expect-error -- node:fs has no bundled types in this package; Vitest runs these tests in Node.
import { readFileSync } from 'node:fs';

const cwd = (globalThis as unknown as { process: { cwd(): string } }).process.cwd();
const readStyles = (name: string): string => readFileSync(`${cwd}/src/styles/${name}`, 'utf8');
const focusCss = readStyles('focus_mode.css');
const panelCss = readStyles('review_panels.css');

const CSS = `${focusCss}\n${panelCss}`;
const FILES: FileEntry[] = [
  { path: 'internal/auth/session.go', status: 'modified', additions: 3, deletions: 1, tier: 'must_read', virtual_unit: 'auth', ticket_id: '7' },
];
const BUNDLE: ReviewBundle = {
  schema_version: '1', source: 'local', repo: 'acme/widget', base_ref: 'main', head_ref: 'feat/x', title: 'T', summary: 'S',
  focus_guide: ['Read session.go first.'],
  line_breakdown: { prod_added: 3, prod_deleted: 1, test_added: 0, test_deleted: 0, style_added: 0, style_deleted: 0, other_added: 0, other_deleted: 0 },
  files: FILES, findings: [],
};

function vars(block: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of block.matchAll(/(--[\w-]+)\s*:\s*(#[0-9a-fA-F]{6})/g)) out[m[1]] = m[2].toLowerCase();
  return out;
}
const LIGHT = vars(focusCss.match(/:root\s*\{([^}]*)\}/)?.[1] ?? '');
const DARK = { ...LIGHT, ...vars(focusCss.match(/prefers-color-scheme:\s*dark\)\s*\{\s*:root\s*\{([^}]*)\}/)?.[1] ?? '') };

function lum(hex: string): number {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}
function ratio(a: string, b: string): number {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('#219 AC1/AC2: narrow layout never scrolls sideways', () => {
  it('stretches stacked columns, lets children shrink, wraps paths, and keeps inputs inside their box', () => {
    const narrow = CSS.match(/@media \(max-width: 900px\)\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
    expect(narrow).toMatch(/align-items:\s*stretch/);
    expect(CSS).toMatch(/\.review-main[^{]*\{[^}]*min-width:\s*0/);
    expect(CSS).toMatch(/\.file-card-path[^{]*\{[^}]*overflow-wrap:\s*anywhere/);
    expect(CSS).toMatch(/\.input-compact[^{]*\{[^}]*max-width:\s*100%/);
    expect(narrow).toMatch(/\.focus-header\s*\{[^}]*position:\s*static/);
  });
  it('stacks the Ask Agent panel above the review, full width and not sticky, below 1280px', () => {
    const mid = CSS.match(/@media \(max-width: 1279px\)\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
    expect(mid).toMatch(/\.review-workspace\s*\{[^}]*flex-direction:\s*column/);
    const drawer = mid.match(/\.panel-slot-drawer\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(drawer).toMatch(/order:\s*-1/);
    expect(drawer).toMatch(/width:\s*100%/);
    expect(drawer).toMatch(/position:\s*static/);
  });
});

describe('#219 AC3: Ask Agent starts collapsed below 1280px', () => {
  const props = (): ReviewPanelProps => ({
    bundle: BUNDLE, provider: 'local', repo: 'acme/widget', refName: 'feat/x', mode: 'local', authenticated: true,
    activeFile: null, selectedLine: null, stagedComments: [], onStageComment: vi.fn(), onRemoveComment: vi.fn(),
    onUpdateComment: vi.fn(), onClearComments: vi.fn(), onJumpToFile: vi.fn(), onClearSelectedLine: vi.fn(),
  });
  const stubWidth = (wide: boolean) => vi.spyOn(window, 'matchMedia').mockImplementation((q: string) => ({
    matches: wide && q.includes('1280'), media: q, onchange: null, addListener: vi.fn(), removeListener: vi.fn(),
    addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
  }) as unknown as MediaQueryList);

  it('is collapsed on a narrow viewport', () => {
    window.matchMedia ??= (() => null) as unknown as typeof window.matchMedia;
    stubWidth(false);
    render(<AskAgentPanel {...props()} />);
    expect(screen.getByRole('button', { name: /^Ask Agent$/i })).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByLabelText(/Ask about this PR/i)).not.toBeInTheDocument();
  });

  it('also starts closed on a wide viewport so the diff keeps full width (#237)', () => {
    window.matchMedia ??= (() => null) as unknown as typeof window.matchMedia;
    stubWidth(true);
    render(<AskAgentPanel {...props()} />);
    expect(screen.getByRole('button', { name: /^Ask Agent$/i })).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('dialog', { name: /Ask Agent/i })).not.toBeInTheDocument();
  });
});

describe('#219 AC4: color pairs meet 4.5:1 in light and dark', () => {
  const pairs: Array<[string, string]> = [
    ['--fg', '--card'], ['--muted', '--card'], ['--muted', '--bg'], ['--accent-text', '--card'], ['--primary-fg', '--primary'],
    ['--tone-green', '--card'], ['--tone-amber', '--card'], ['--tone-red', '--card'], ['--tone-purple', '--card'],
  ];
  for (const [theme, t] of [['light', LIGHT], ['dark', DARK]] as const) {
    for (const [fg, bg] of pairs) {
      it(`${theme}: ${fg} on ${bg}`, () => {
        expect(t[fg], `${fg} defined`).toBeDefined();
        expect(t[bg], `${bg} defined`).toBeDefined();
        expect(ratio(t[fg], t[bg])).toBeGreaterThanOrEqual(4.5);
      });
    }
  }
  it('uses --accent-text for progress text and the line select button', () => {
    expect(CSS).toMatch(/\.review-progress\s*\{[^}]*color:\s*var\(--accent-text\)/);
    expect(CSS).toMatch(/\.diff-line-select\s*\{[^}]*color:\s*var\(--accent-text\)/);
  });
  for (const [theme, t] of [['light', LIGHT], ['dark', DARK]] as const) {
    it(`${theme}: --focus-ring is defined and reaches 3:1 on --card and --bg`, () => {
      expect(t['--focus-ring']).toBeDefined();
      expect(ratio(t['--focus-ring'], t['--card'])).toBeGreaterThanOrEqual(3);
      expect(ratio(t['--focus-ring'], t['--bg'])).toBeGreaterThanOrEqual(3);
    });
  }
  it('defines dark values for every status tone', () => {
    const dark = focusCss.match(/prefers-color-scheme:\s*dark\)\s*\{\s*:root\s*\{([^}]*)\}/)?.[1] ?? '';
    for (const tone of ['--tone-green', '--tone-amber', '--tone-red', '--tone-purple']) expect(dark).toContain(tone);
  });
});

describe('#219 AC5/AC6/AC9: focus ring, target sizes, text floor, reduced motion', () => {
  it('draws a 2px focus-visible ring', () => {
    expect(CSS).toMatch(/:focus-visible[^{]*\{[^}]*outline:\s*2px solid var\(--focus-ring\)/);
  });
  it('sizes checkboxes, line select, and buttons to at least 24px, and 44px on coarse pointers', () => {
    expect(CSS).toMatch(/input\[type='checkbox'\][^{]*\{[^}]*width:\s*24px;[^}]*height:\s*24px/);
    expect(CSS).toMatch(/\.diff-line-select[^{]*\{[^}]*min-height:\s*24px/);
    expect(CSS).toMatch(/\.diff-line-select[^{]*\{[^}]*(min-)?width:\s*(2[4-9]|[3-9]\d)px/);
    expect(CSS).not.toMatch(/\.diff-line-select[^{]*\{[^}]*(?<!min-)width:\s*(1\d|2[0-3]|\d)px/);
    expect(CSS).toMatch(/\.btn[^{]*\{[^}]*min-height:\s*(3[2-9]|[4-9]\d)px/);
    const coarseBlocks = [...CSS.matchAll(/@media \(pointer: coarse\)\s*\{([\s\S]*?)\n\}/g)].map((m) => m[1]).join('\n');
    const coarseRules = [...coarseBlocks.matchAll(/([^{}]+)\{([^}]*)\}/g)].map((m) => ({ sel: m[1].split(',').map((s) => s.trim()), body: m[2] }));
    const coarseMin = (selector: string) => coarseRules.some((r) => r.sel.includes(selector) && /min-height:\s*(4[4-9]|[5-9]\d)px/.test(r.body));
    for (const selector of ['.btn', '.mark-reviewed-label', '.guide-item-label', '.diff-line-select', '.input-compact']) {
      expect(coarseMin(selector), `${selector} is at least 44px tall on a coarse pointer`).toBe(true);
    }
  });
  it('keeps mono text in rem units with no em compounding and diff text at 12px or more', () => {
    expect(CSS).not.toMatch(/\.mono\s*\{[^}]*font-size:\s*[\d.]+em/);
    const diff = CSS.match(/\.diff-line\s*\{([^}]*)\}/)?.[1] ?? '';
    const parseFontPx = (raw: string): number => {
      const px = raw.match(/^([\d.]+)px$/);
      if (px) return Number(px[1]);
      const rem = raw.match(/^([\d.]+)rem$/);
      return rem ? Number(rem[1]) * 16 : 0;
    };
    const rootBlock = focusCss.match(/:root\s*\{([^}]*)\}/)?.[1] ?? '';
    const diffFont = diff.match(/font-size:\s*([^;]+)/)?.[1]?.trim() ?? '';
    const varMatch = diffFont.match(/^var\(\s*(--[\w-]+)\s*(?:,\s*([^)]+))?\)$/);
    const resolvedFont = varMatch
      ? rootBlock.match(new RegExp(`${varMatch[1]}\\s*:\\s*([^;]+)`))?.[1]?.trim() ?? ''
      : diffFont;
    expect(parseFontPx(resolvedFont)).toBeGreaterThanOrEqual(12);
    if (varMatch?.[2]) {
      expect(parseFontPx(varMatch[2].trim())).toBeGreaterThanOrEqual(12);
    }
    const mono = CSS.match(/\.mono\s*\{([^}]*)\}/)?.[1] ?? '';
    const monoRem = Number(mono.match(/font-size:\s*([\d.]+)rem/)?.[1] ?? 0);
    expect(monoRem * 16).toBeGreaterThanOrEqual(12);
  });
  it('turns off transitions under prefers-reduced-motion and never animates width', () => {
    const reduce = CSS.match(/@media \(prefers-reduced-motion: reduce\)\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
    expect(reduce).toMatch(/transition:\s*none/);
    expect(reduce).toMatch(/animation:\s*none/);
    expect(CSS).not.toMatch(/transition:\s*width/);
  });
});

describe('#219 AC7: view mode tabs follow the tabs keyboard pattern', () => {
  function renderTabs(mode: 'risk' | 'virtual' | 'ticket', onModeChange = vi.fn()) {
    render(
      <FileChaptersView files={FILES} mode={mode} onModeChange={onModeChange} expandedFiles={{}} expandedBuckets={{}} reviewedFiles={{}}
        activeFile={null} selectedLine={null} highlightedLine={null} stagedComments={[]} onToggleBucket={vi.fn()}
        onToggleExpand={vi.fn()} onToggleReviewed={vi.fn()} onSelectLine={vi.fn()} />,
    );
    return onModeChange;
  }
  it('keeps only the selected tab in the tab order and labels the panel by it', () => {
    renderTabs('virtual');
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map((t) => t.getAttribute('tabindex'))).toEqual(['-1', '0', '-1']);
    const panel = screen.getByRole('tabpanel');
    expect(tabs[1].id).toBeTruthy();
    expect(panel.id).toBeTruthy();
    expect(panel).toHaveAttribute('aria-labelledby', tabs[1].id);
    expect(tabs[1]).toHaveAttribute('aria-controls', panel.id);
  });
  it('moves with ArrowRight, ArrowLeft, Home, and End', () => {
    const onModeChange = renderTabs('risk');
    const tabs = screen.getAllByRole('tab');
    fireEvent.keyDown(tabs[0], { key: 'ArrowRight' });
    expect(onModeChange).toHaveBeenLastCalledWith('virtual');
    expect(tabs[1]).toHaveFocus();
    fireEvent.keyDown(tabs[0], { key: 'ArrowLeft' });
    expect(onModeChange).toHaveBeenLastCalledWith('ticket');
    fireEvent.keyDown(tabs[0], { key: 'End' });
    expect(onModeChange).toHaveBeenLastCalledWith('ticket');
    fireEvent.keyDown(tabs[0], { key: 'Home' });
    expect(onModeChange).toHaveBeenLastCalledWith('risk');
  });
});

describe('#219 AC8: step list scrolls to the step and marks it current', () => {
  it('opens and scrolls to the clicked step and sets aria-current on it', () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    const onToggleStep = vi.fn();
    render(
      <WalkthroughShell bundle={BUNDLE} viewMode="risk" onViewModeChange={vi.fn()} openSteps={{ guide: true, focus: true, findings: false, tests: false }}
        onToggleStep={onToggleStep} expandedFiles={{}} expandedBuckets={{}} reviewedFiles={{}} activeFile={null} selectedLine={null}
        highlightedLine={null} stagedComments={[]} onToggleBucket={vi.fn()} onToggleExpand={vi.fn()} onToggleReviewed={vi.fn()}
        onSelectLine={vi.fn()} onJumpToFile={vi.fn()} />,
    );
    const nav = screen.getByRole('navigation', { name: /Review steps/i });
    const findings = within(nav).getByRole('button', { name: /Findings/i });
    fireEvent.click(findings);
    expect(onToggleStep).toHaveBeenCalledWith('findings', true);
    expect(scroll).toHaveBeenCalledTimes(1);
    expect(scroll.mock.contexts[0]).toBe(document.getElementById('step-findings'));
    expect(findings).toHaveAttribute('aria-current', 'step');
    expect(within(nav).getByRole('button', { name: /Focus Guide/i })).not.toHaveAttribute('aria-current');
    expect(CSS).toMatch(/\.step-card\s*\{[^}]*scroll-margin-top:/);
  });
});

describe('#244 Colorblind mode diff palette contrast and hue separation', () => {
  const lightBlock = focusCss.match(/:root\s*\{([^}]*)\}/)?.[1] ?? '';
  const darkBlock = focusCss.match(/prefers-color-scheme:\s*dark\)\s*\{\s*:root\s*\{([^}]*)\}/)?.[1] ?? '';

  function hexToRgb(hex: string): [number, number, number] {
    return [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
  }
  function parseRgba(block: string, varName: string): [number, number, number, number] | null {
    const escaped = varName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = block.match(new RegExp(`${escaped}\\s*:\\s*rgba\\(\\s*(\\d+)\\s*,\\s*(\\d+)\\s*,\\s*(\\d+)\\s*,\\s*([\\d.]+)\\s*\\)`));
    return m ? [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])] : null;
  }
  function blendHex(rgba: [number, number, number, number], bgHex: string): string {
    const [br, bg, bb] = hexToRgb(bgHex);
    const [r, g, b, a] = rgba;
    const ch = (f: number, bk: number) => Math.round(f * a + bk * (1 - a)).toString(16).padStart(2, '0');
    return `#${ch(r, br)}${ch(g, bg)}${ch(b, bb)}`;
  }

  const cbTokenRule = focusCss.match(/\[data-colorblind-patterns='true'\]\s+\.diff-line\s*\{([^}]*)\}/)?.[1] ?? '';
  const cbTextOverrides: Array<[string, string]> = [
    ['--muted', '--cb-muted'],
    ['--accent-text', '--cb-accent-text'],
    ['--syn-keyword', '--cb-syn-keyword'],
    ['--syn-string', '--cb-syn-string'],
    ['--syn-comment', '--cb-syn-comment'],
    ['--syn-number', '--cb-syn-number'],
    ['--syn-type', '--cb-syn-type'],
    ['--syn-key', '--cb-syn-key'],
  ];

  for (const [theme, t, block, minAlpha] of [
    ['light', LIGHT, lightBlock, 0.22],
    ['dark', DARK, darkBlock, 0.24],
  ] as const) {
    it(`${theme}: defines distinct blue/orange base fills and higher-contrast stripes with >= 4.5:1 contrast for every diff text token`, () => {
      for (const token of [
        '--cb-add-bg', '--cb-del-bg', '--cb-add-border', '--cb-del-border', '--cb-add-stripe', '--cb-del-stripe',
        ...cbTextOverrides.map(([, cbVar]) => cbVar),
      ]) {
        expect(block, `${theme} block defines ${token}`).toContain(`${token}:`);
      }

      // Resolve effective diff-row text tokens under [data-colorblind-patterns='true']
      const effectiveTokens: Record<string, string> = { '--fg': t['--fg'] };
      for (const [baseVar, cbVar] of cbTextOverrides) {
        const mapped = cbTokenRule.includes(`${baseVar}: var(${cbVar})`);
        effectiveTokens[baseVar] = mapped ? t[cbVar] : t[baseVar];
        expect(effectiveTokens[baseVar], `${theme} ${baseVar} resolved`).toBeDefined();
      }

      const addBg = t['--cb-add-bg'];
      const delBg = t['--cb-del-bg'];
      const addBorder = t['--cb-add-border'];
      const delBorder = t['--cb-del-border'];
      expect(addBg).toBeDefined();
      expect(delBg).toBeDefined();
      expect(addBorder).toBeDefined();
      expect(delBorder).toBeDefined();

      // Blue dominant for additions (B > G and B > R), orange hue for deletions (R > G > B)
      const [ar, ag, ab] = hexToRgb(addBg);
      const [dr, dg, db] = hexToRgb(delBg);
      expect(ab).toBeGreaterThan(ag);
      expect(ab).toBeGreaterThan(ar);
      expect(dr).toBeGreaterThan(dg);
      expect(dg).toBeGreaterThan(db);

      // Distinct from theme's default green/red diff fills (14% tone blended into --card) and from each other
      const defaultAddFill = blendHex([...hexToRgb(t['--tone-green']), 0.14], t['--card']);
      const defaultDelFill = blendHex([...hexToRgb(t['--tone-red']), 0.14], t['--card']);
      expect(addBg).not.toBe(defaultAddFill);
      expect(delBg).not.toBe(defaultDelFill);
      expect(addBg).not.toBe(t['--tone-green']);
      expect(delBg).not.toBe(t['--tone-red']);
      expect(addBg).not.toBe(delBg);

      const addStripe = parseRgba(block, '--cb-add-stripe');
      const delStripe = parseRgba(block, '--cb-del-stripe');
      expect(addStripe, `${theme} --cb-add-stripe rgba`).not.toBeNull();
      expect(delStripe, `${theme} --cb-del-stripe rgba`).not.toBeNull();
      expect(addStripe![2]).toBeGreaterThan(addStripe![1]);
      expect(addStripe![2]).toBeGreaterThan(addStripe![0]);
      expect(delStripe![0]).toBeGreaterThan(delStripe![1]);
      expect(delStripe![1]).toBeGreaterThan(delStripe![2]);
      expect(addStripe![3]).toBeGreaterThanOrEqual(minAlpha);
      expect(delStripe![3]).toBeGreaterThanOrEqual(minAlpha);

      // WCAG 2.2 AA (>= 4.5:1) for every text token in a diff row on base fills, stripes, selected, and moved surfaces
      const selBg = blendHex([...hexToRgb(t['--primary']), 0.16], t['--card']);
      const movedBg = blendHex([...hexToRgb(t['--primary']), 0.06], t['--card']);
      const surfaces: Array<[string, string]> = [
        ['add-base', addBg],
        ['add-stripe', blendHex(addStripe!, addBg)],
        ['del-base', delBg],
        ['del-stripe', blendHex(delStripe!, delBg)],
        ['selected-base', selBg],
        ['selected-add-stripe', blendHex(addStripe!, selBg)],
        ['selected-del-stripe', blendHex(delStripe!, selBg)],
        ['moved-base', movedBg],
        ['moved-add-stripe', blendHex(addStripe!, movedBg)],
        ['moved-del-stripe', blendHex(delStripe!, movedBg)],
      ];
      for (const [surfaceName, surfaceHex] of surfaces) {
        for (const [tokenName, fgHex] of Object.entries(effectiveTokens)) {
          expect(ratio(fgHex, surfaceHex), `${theme}: ${tokenName} (${fgHex}) on ${surfaceName} (${surfaceHex})`).toBeGreaterThanOrEqual(4.5);
        }
      }

      // >= 3:1 non-text contrast for 4px left accent bars against card surface
      expect(ratio(addBorder, t['--card'])).toBeGreaterThanOrEqual(3);
      expect(ratio(delBorder, t['--card'])).toBeGreaterThanOrEqual(3);
    });
  }
});
