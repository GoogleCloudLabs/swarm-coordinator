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

// AGENT_UNIT: Collapsed-by-default file diff card with Mark Reviewed toggle and expandable unified diff.
import type { SelectedLine, StagedComment } from '../contracts/panel_contract';
import type { FileEntry } from '../contracts/review_bundle';
import { DiffViewer } from './DiffViewer';

export interface FileDiffCardProps {
  file: FileEntry;
  expanded: boolean;
  reviewed: boolean;
  isActive: boolean;
  selectedLine: SelectedLine | null;
  highlightedLine?: number | null;
  stagedComments: StagedComment[];
  onToggleExpand: (path: string) => void;
  onToggleReviewed: (path: string, checked: boolean) => void;
  onSelectLine: (sel: SelectedLine) => void;
}

export function FileDiffCard({
  file,
  expanded,
  reviewed,
  isActive,
  selectedLine,
  highlightedLine,
  stagedComments,
  onToggleExpand,
  onToggleReviewed,
  onSelectLine,
}: FileDiffCardProps) {
  const fileCommentCount = stagedComments.filter((c) => c.path === file.path).length;

  return (
    <article
      className={`file-card${reviewed ? ' is-reviewed' : ''}${isActive ? ' is-active' : ''}`}
      data-testid="file-diff-card"
      data-file-path={file.path}
      data-reviewed={reviewed ? 'true' : 'false'}
    >
      <div className="file-card-header">
        <label className="mark-reviewed-label">
          <input
            type="checkbox"
            checked={reviewed}
            aria-label={`Mark ${file.path} reviewed`}
            onChange={(e) => onToggleReviewed(file.path, e.target.checked)}
          />
          <span>Reviewed</span>
        </label>

        <button
          type="button"
          className="file-card-toggle"
          data-testid="file-card-toggle"
          aria-expanded={expanded}
          aria-label={`Toggle diff for ${file.path}`}
          onClick={() => onToggleExpand(file.path)}
        >
          <span className="file-card-chevron" aria-hidden="true">
            {expanded ? '▾' : '▸'}
          </span>
          <span className="file-card-path mono">{file.path}</span>
          <span className="file-card-stats mono muted">
            +{file.additions}/-{file.deletions}
          </span>
          <span className={`pill tier-pill tier-${file.tier}`}>{file.tier.replace('_', ' ')}</span>
          {file.ticket_id ? <span className="pill mono">#{file.ticket_id}</span> : null}
          {file.virtual_unit ? <span className="pill mono">{file.virtual_unit}</span> : null}
          {fileCommentCount > 0 ? (
            <span className="pill comment-pill">{fileCommentCount} staged</span>
          ) : null}
        </button>
      </div>

      {file.reasons && file.reasons.length > 0 ? (
        <div className="file-card-reasons muted">Why flagged: {file.reasons.join(' · ')}</div>
      ) : null}

      {expanded ? (
        <div className="file-card-body">
          <DiffViewer
            path={file.path}
            patch={file.patch}
            selectedLine={selectedLine}
            highlightedLine={isActive ? highlightedLine : null}
            stagedComments={stagedComments}
            onSelectLine={onSelectLine}
          />
        </div>
      ) : null}
    </article>
  );
}
