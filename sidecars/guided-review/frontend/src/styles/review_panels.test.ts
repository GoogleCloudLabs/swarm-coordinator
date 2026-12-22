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

// Issue #242 AC4: Overlay panels must contain scroll chaining so scrolling inside
// the Ask Agent slide-over or Finish review popover does not scroll the diff underneath.
import { describe, expect, it } from 'vitest';

// @ts-expect-error -- node:fs has no bundled types in this package; Vitest runs these tests in Node.
import { readFileSync } from 'node:fs';

const cwd = (globalThis as unknown as { process: { cwd(): string } }).process.cwd();
const rawCss = readFileSync(`${cwd}/src/styles/review_panels.css`, 'utf8');
const strippedCss = rawCss.replace(/\/\*[\s\S]*?\*\//g, '');
const baseCss = strippedCss.replace(/@media[^{]*\{[\s\S]*?\n\}/g, '');

function ruleBlocksForSelector(css: string, selector: string): string[] {
  const blocks: string[] = [];
  for (const match of css.matchAll(/([^{}@]+)\{([^{}]*)\}/g)) {
    const selectors = match[1].split(',').map((s) => s.trim().replace(/\s+/g, ' '));
    if (selectors.includes(selector)) {
      blocks.push(match[2]);
    }
  }
  return blocks;
}

describe('#242 AC4: overlay panels contain overscroll', () => {
  it('declares overscroll-behavior: contain on base .ask-agent-drawer.ask-agent-overlay rule', () => {
    const blocks = ruleBlocksForSelector(baseCss, '.ask-agent-drawer.ask-agent-overlay');
    expect(blocks.length).toBeGreaterThan(0);
    const combined = blocks.join('\n');
    expect(combined).toMatch(/overflow-y:\s*auto\s*;/);
    expect(combined).toMatch(/overscroll-behavior:\s*contain\s*;/);
  });

  it('declares overscroll-behavior: contain on base .finish-review-panel rule', () => {
    const blocks = ruleBlocksForSelector(baseCss, '.finish-review-panel');
    expect(blocks.length).toBeGreaterThan(0);
    const combined = blocks.join('\n');
    expect(combined).toMatch(/overflow-y:\s*auto\s*;/);
    expect(combined).toMatch(/overscroll-behavior:\s*contain\s*;/);
  });

  it('does not override overscroll-behavior away from contain in narrow-viewport media rules', () => {
    const media = strippedCss.match(/@media\s*\(max-width:\s*900px\)\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
    expect(media).not.toMatch(/overscroll-behavior\s*:(?!\s*contain\b)/);
  });
});
