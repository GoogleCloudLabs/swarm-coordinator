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

// AGENT_UNIT: By Risk Tier renderer enforcing strict Focus Code separation and collapsed low-risk file buckets.
import type { SelectedLine, StagedComment } from '../contracts/panel_contract';
import type { FileEntry } from '../contracts/review_bundle';
import type { ContextSource } from '../lib/context_gaps';
import type { DiffLayout } from '../lib/display_prefs';
import { groupByRiskTier } from '../lib/file_grouping';
import { FileDiffCard } from './FileDiffCard';

export interface RiskTierSectionProps {
  files: FileEntry[];
  diffLayout?: DiffLayout;
  contextSource?: ContextSource;
  expandedFiles: Record<string, boolean>;
  expandedBuckets: Record<string, boolean>;
  reviewedFiles: Record<string, boolean>;
  activeFile: string | null;
  selectedLine: SelectedLine | null;
  highlightedLine: number | null;
  stagedComments: StagedComment[];
  onToggleBucket: (bucket: string) => void;
  onToggleExpand: (path: string) => void;
  onToggleReviewed: (path: string, checked: boolean) => void;
  onSelectLine: (sel: SelectedLine) => void;
}

function pluralFiles(count: number): string {
  return `${count} ${count === 1 ? 'file' : 'files'}`;
}

export function RiskTierSection({
  files,
  diffLayout = 'unified',
  contextSource,
  expandedFiles,
  expandedBuckets,
  reviewedFiles,
  activeFile,
  selectedLine,
  highlightedLine,
  stagedComments,
  onToggleBucket,
  onToggleExpand,
  onToggleReviewed,
  onSelectLine,
}: RiskTierSectionProps) {
  const groups = groupByRiskTier(files);

  const renderCard = (file: FileEntry) => (
    <FileDiffCard
      key={file.path}
      file={file}
      diffLayout={diffLayout}
      contextSource={contextSource}
      expanded={Boolean(expandedFiles[file.path])}
      reviewed={Boolean(reviewedFiles[file.path])}
      isActive={activeFile === file.path}
      selectedLine={selectedLine}
      highlightedLine={highlightedLine}
      stagedComments={stagedComments}
      onToggleExpand={onToggleExpand}
      onToggleReviewed={onToggleReviewed}
      onSelectLine={onSelectLine}
    />
  );

  const collapsedSpecs: Array<{ key: 'tests' | 'styles' | 'generated'; title: string; list: FileEntry[] }> = [
    { key: 'tests', title: 'Tests', list: groups.tests },
    { key: 'styles', title: 'Styles', list: groups.styles },
    { key: 'generated', title: 'Generated', list: groups.generated },
  ];

  return (
    <div className="risk-tier-list" data-testid="risk-tier-section">
      <section className="tier-chapter tier-must_read" data-testid="tier-section-must_read">
        <div className="tier-chapter-head">
          <h3>Must Read</h3>
          <span className="muted">{pluralFiles(groups.mustRead.length)}</span>
        </div>
        {groups.mustRead.length > 0 ? (
          <div className="file-card-list">{groups.mustRead.map(renderCard)}</div>
        ) : (
          <p className="muted">No high-risk Focus Code files flagged in this review.</p>
        )}
      </section>

      {groups.skim.length > 0 ? (
        <section className="tier-chapter tier-skim" data-testid="tier-section-skim">
          <div className="tier-chapter-head">
            <h3>Skim</h3>
            <span className="muted">{pluralFiles(groups.skim.length)}</span>
          </div>
          <div className="file-card-list">{groups.skim.map(renderCard)}</div>
        </section>
      ) : null}

      {collapsedSpecs
        .filter((bucket) => bucket.list.length > 0)
        .map((bucket) => {
          const isOpen = Boolean(expandedBuckets[bucket.key]);
          return (
            <section
              key={bucket.key}
              className="tier-chapter tier-collapsed"
              data-testid={`tier-section-${bucket.key}`}
            >
              <div className="tier-chapter-head">
                <h3>{bucket.title}</h3>
                <button
                  type="button"
                  className="btn btn-secondary"
                  aria-expanded={isOpen}
                  onClick={() => onToggleBucket(bucket.key)}
                >
                  {isOpen
                    ? `Hide ${pluralFiles(bucket.list.length)} (${bucket.title})`
                    : `Show ${pluralFiles(bucket.list.length)} (${bucket.title})`}
                </button>
              </div>
              {isOpen ? <div className="file-card-list">{bucket.list.map(renderCard)}</div> : null}
            </section>
          );
        })}
    </div>
  );
}
