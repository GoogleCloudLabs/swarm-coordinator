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
// AGENT_UNIT: Virtual File chapter renderer grouping changed files by virtual unit with per-unit line totals.
import type { ReactNode } from 'react';
import type { FileEntry } from '../contracts/review_bundle';
import { unitTitle } from '../lib/display_labels';
import { groupByVirtualUnit } from '../lib/file_grouping';

export interface VirtualUnitListProps {
  files: FileEntry[];
  renderCard: (file: FileEntry) => ReactNode;
}

export function VirtualUnitList({ files, renderCard }: VirtualUnitListProps) {
  return (
    <div className="virtual-unit-list">
      {groupByVirtualUnit(files).map((group) => (
        <section key={group.unit} className="tier-chapter" data-testid={`virtual-unit-${group.unit}`}>
          <div className="tier-chapter-head">
            <h3>{unitTitle(group.unit)}</h3>
            <span className="muted mono">
              {group.files.length} {group.files.length === 1 ? 'file' : 'files'} · +{group.additions}/-{group.deletions}
            </span>
          </div>
          <div className="file-card-list">{group.files.map(renderCard)}</div>
        </section>
      ))}
    </div>
  );
}
