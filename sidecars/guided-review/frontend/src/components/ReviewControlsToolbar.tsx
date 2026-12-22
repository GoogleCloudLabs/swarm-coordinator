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

// AGENT_UNIT: Combined power-reviewer controls bar (PR search, Unified/Split toggle, colorblind patterns, shortcuts, noise filters).
import { useState, type RefObject } from 'react';
import type { FileEntry } from '../contracts/review_bundle';
import type { DiffLayout } from '../lib/display_prefs';
import { DEFAULT_FILE_FILTERS, hasActiveFilters, type FileFilterState } from '../lib/file_filters';
import type { PrSearchMatch } from '../lib/pr_search';
import { NoiseFilterBar } from './NoiseFilterBar';
import { PrSearchBar } from './PrSearchBar';

export interface ReviewControlsToolbarProps {
  allFiles: FileEntry[];
  searchInputRef: RefObject<HTMLInputElement | null>;
  onSelectSearchMatch: (match: PrSearchMatch) => void;
  diffLayout: DiffLayout;
  effectiveDiffLayout: DiffLayout;
  isNarrowViewport: boolean;
  onDiffLayoutChange: (layout: DiffLayout) => void;
  colorblindPatterns: boolean;
  onColorblindPatternsChange: (enabled: boolean) => void;
  onOpenLegend: () => void;
  filters: FileFilterState;
  onFiltersChange: (next: FileFilterState) => void;
  hiddenCount: number;
}

export function ReviewControlsToolbar({
  allFiles, searchInputRef, onSelectSearchMatch,
  diffLayout, effectiveDiffLayout, isNarrowViewport, onDiffLayoutChange,
  colorblindPatterns, onColorblindPatternsChange, onOpenLegend,
  filters, onFiltersChange, hiddenCount,
}: ReviewControlsToolbarProps) {
  const [filtersOpen, setFiltersOpen] = useState(false);
  const filtersActive = hasActiveFilters(filters);
  const activeCount = [filters.hideWhitespace, filters.hideLockfiles, filters.hideSnapshots, filters.hideGenerated, Boolean(filters.query.trim())].filter(Boolean).length;

  return (
    <div className="review-controls-toolbar" data-testid="review-controls-toolbar">
      <div className="review-controls-row">
        <PrSearchBar files={allFiles} inputRef={searchInputRef} onSelectMatch={onSelectSearchMatch} />
        <div className="review-display-controls">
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
          <button
            type="button"
            className={`btn filter-chip${colorblindPatterns ? ' is-active' : ''}`}
            aria-pressed={colorblindPatterns}
            data-testid="colorblind-patterns-toggle"
            title="Switch diff highlights to blue and orange patterns with left accent bars for red-green accessibility"
            onClick={() => onColorblindPatternsChange(!colorblindPatterns)}
          >
            Colorblind mode
          </button>
          <button
            type="button"
            className={`btn filter-chip${filtersOpen || filtersActive ? ' is-active' : ''}`}
            aria-expanded={filtersOpen}
            aria-controls={filtersOpen ? 'step-noise-filters' : undefined}
            data-testid="filters-toggle"
            onClick={() => setFiltersOpen((v) => !v)}
          >
            {activeCount > 0 ? `Filters (${activeCount})` : 'Filters'}
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            aria-label="Keyboard shortcuts"
            data-testid="shortcut-legend-trigger"
            onClick={onOpenLegend}
          >
            ?
          </button>
        </div>
      </div>

      {!filtersOpen && hiddenCount > 0 ? (
        <div className="noise-filter-query-row">
          <span className="pill hidden-files-pill" data-testid="hidden-files-indicator" aria-live="polite">
            {hiddenCount} of {allFiles.length} {allFiles.length === 1 ? 'file' : 'files'} hidden
          </span>
          <button type="button" className="btn btn-secondary" data-testid="clear-noise-filters" onClick={() => onFiltersChange(DEFAULT_FILE_FILTERS)}>
            Reset filters
          </button>
        </div>
      ) : null}

      {filtersOpen ? (
        <div id="step-noise-filters">
          <NoiseFilterBar
            filters={filters}
            onChange={onFiltersChange}
            totalFiles={allFiles.length}
            hiddenCount={hiddenCount}
          />
        </div>
      ) : null}
    </div>
  );
}
