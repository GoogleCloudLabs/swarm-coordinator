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

// AGENT_UNIT: Compact Diff Stats summary footer shown at the bottom of the file-tree sidebar.
import type { DiffStats } from '../lib/file_tree';

export interface DiffStatsFooterProps {
  stats: DiffStats;
}

export function DiffStatsFooter({ stats }: DiffStatsFooterProps) {
  return (
    <footer className="diff-stats-footer" data-testid="diff-stats-footer" aria-label="Diff Stats">
      <div className="diff-stats-title">Diff Stats</div>
      <dl className="diff-stats-grid mono">
        <div className="diff-stat-item"><dt>Files</dt><dd data-testid="stat-files">{stats.files}</dd></div>
        <div className="diff-stat-item"><dt>Additions</dt><dd className="delta-add" data-testid="stat-additions">+{stats.additions}</dd></div>
        <div className="diff-stat-item"><dt>Deletions</dt><dd className="delta-del" data-testid="stat-deletions">-{stats.deletions}</dd></div>
        <div className="diff-stat-item"><dt>Lines</dt><dd data-testid="stat-lines">{stats.lines}</dd></div>
      </dl>
    </footer>
  );
}
