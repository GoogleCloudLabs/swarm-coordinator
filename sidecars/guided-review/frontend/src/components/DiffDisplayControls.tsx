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

// AGENT_UNIT: Segmented diff display controls for Unified/Split layout (with narrow fallback) and S/M/L code font size.
import type { CodeFontSize, DiffLayout } from '../lib/display_prefs';

export interface DiffDisplayControlsProps {
  diffLayout: DiffLayout;
  effectiveDiffLayout: DiffLayout;
  isNarrowViewport: boolean;
  onDiffLayoutChange: (layout: DiffLayout) => void;
  codeFontSize: CodeFontSize;
  onCodeFontSizeChange: (size: CodeFontSize) => void;
}

const FONT_SIZE_OPTIONS: ReadonlyArray<{ value: CodeFontSize; short: string; label: string }> = [
  { value: 'sm', short: 'S', label: 'Compact code font (11px)' },
  { value: 'md', short: 'M', label: 'Default code font (12px)' },
  { value: 'lg', short: 'L', label: 'Large code font (14px)' },
];

export function DiffDisplayControls({
  diffLayout, effectiveDiffLayout, isNarrowViewport, onDiffLayoutChange,
  codeFontSize, onCodeFontSizeChange,
}: DiffDisplayControlsProps) {
  return (
    <>
      <div className="diff-layout-toggle" role="group" aria-label="Diff layout" data-effective-layout={effectiveDiffLayout}>
        <button
          type="button"
          className={`mode-tab${diffLayout === 'unified' ? ' is-active' : ''}`}
          aria-pressed={diffLayout === 'unified'}
          data-testid="diff-layout-unified"
          onClick={() => onDiffLayoutChange('unified')}
        >
          Unified
        </button>
        <button
          type="button"
          className={`mode-tab${diffLayout === 'split' ? ' is-active' : ''}`}
          aria-pressed={diffLayout === 'split'}
          data-testid="diff-layout-split"
          title={isNarrowViewport ? 'Split view falls back to unified on narrow screens' : 'Side-by-side split diff'}
          onClick={() => onDiffLayoutChange('split')}
        >
          Split
        </button>
      </div>
      {diffLayout === 'split' && isNarrowViewport ? (
        <span className="muted narrow-fallback-note" data-testid="split-narrow-fallback">
          Unified on narrow viewport
        </span>
      ) : null}
      <div className="code-font-size-toggle" role="group" aria-label="Code font size" data-testid="code-font-size-toggle">
        {FONT_SIZE_OPTIONS.map((opt) => (
          <button
            key={opt.value}
            type="button"
            className={`mode-tab${codeFontSize === opt.value ? ' is-active' : ''}`}
            aria-pressed={codeFontSize === opt.value}
            aria-label={opt.label}
            title={opt.label}
            data-testid={`code-font-size-${opt.value}`}
            onClick={() => onCodeFontSizeChange(opt.value)}
          >
            {opt.short}
          </button>
        ))}
      </div>
    </>
  );
}
