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
// AGENT_UNIT: Empty state shown in every grouping mode when active file filters hide all changed files.
export interface FilteredEmptyStateProps {
  hiddenCount: number;
  onResetFilters?: () => void;
}

export function FilteredEmptyState({ hiddenCount, onResetFilters }: FilteredEmptyStateProps) {
  return (
    <div className="filters-empty-state status-banner" data-testid="filters-empty-state">
      <p>All files hidden by active filters</p>
      <p className="muted">{hiddenCount} {hiddenCount === 1 ? 'file is' : 'files are'} filtered out.</p>
      {onResetFilters ? (
        <button type="button" className="btn btn-secondary" onClick={onResetFilters}>Reset filters</button>
      ) : null}
    </div>
  );
}
