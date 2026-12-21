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

// AGENT_UNIT: File noise filter toolbar with quick toggles, text/glob path filter, and hidden-file count indicator.
import { DEFAULT_FILE_FILTERS, hasActiveFilters, type FileFilterState } from '../lib/file_filters';

export interface NoiseFilterBarProps {
  filters: FileFilterState;
  onChange: (next: FileFilterState) => void;
  totalFiles: number;
  hiddenCount: number;
}

const TOGGLES: Array<{ key: keyof Omit<FileFilterState, 'query'>; label: string }> = [
  { key: 'hideWhitespace', label: 'Hide whitespace-only' },
  { key: 'hideLockfiles', label: 'Hide lockfiles' },
  { key: 'hideSnapshots', label: 'Hide snapshots' },
  { key: 'hideGenerated', label: 'Hide generated' },
];

export function NoiseFilterBar({ filters, onChange, totalFiles, hiddenCount }: NoiseFilterBarProps) {
  const active = hasActiveFilters(filters);

  return (
    <div className="noise-filter-bar" data-testid="noise-filter-bar" role="region" aria-label="File noise filters">
      <div className="noise-filter-toggles">
        {TOGGLES.map((item) => {
          const pressed = filters[item.key];
          return (
            <button
              key={item.key}
              type="button"
              className={`btn filter-chip${pressed ? ' is-active' : ''}`}
              aria-pressed={pressed}
              data-testid={`filter-${item.key}`}
              onClick={() => onChange({ ...filters, [item.key]: !pressed })}
            >
              {item.label}
            </button>
          );
        })}
      </div>

      <div className="noise-filter-query-row">
        <input
          type="text"
          className="input-compact mono noise-filter-input"
          aria-label="Filter file paths"
          placeholder="Filter files (text or glob, e.g. src/**/*.ts)"
          value={filters.query}
          onChange={(e) => onChange({ ...filters, query: e.target.value })}
        />
        {hiddenCount > 0 ? (
          <span className="pill hidden-files-pill" data-testid="hidden-files-indicator" aria-live="polite">
            {hiddenCount} of {totalFiles} {totalFiles === 1 ? 'file' : 'files'} hidden
          </span>
        ) : null}
        {active ? (
          <button
            type="button"
            className="btn btn-secondary"
            data-testid="clear-noise-filters"
            onClick={() => onChange(DEFAULT_FILE_FILTERS)}
          >
            Reset filters
          </button>
        ) : null}
      </div>
    </div>
  );
}
