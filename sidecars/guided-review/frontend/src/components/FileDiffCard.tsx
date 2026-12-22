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
import type { ContextSource } from '../lib/context_gaps';
import { showUnitPill, ticketLabel } from '../lib/display_labels';
import type { DiffLayout } from '../lib/display_prefs';
import { DiffViewer } from './DiffViewer';

export interface FileDiffCardProps {
  file: FileEntry;
  expanded: boolean;
  reviewed: boolean;
  isActive: boolean;
  /** Hide the per-file ticket pill when the surrounding chapter already names the ticket (By Ticket). */
  hideTicket?: boolean;
  diffLayout?: DiffLayout;
  contextSource?: ContextSource;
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
  hideTicket = false,
  diffLayout = 'unified',
  contextSource,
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
          <span className="sr-only">Reviewed</span>
        </label>

        <button
          type="button"
          className="file-card-toggle"
          data-testid="file-card-toggle"
          aria-expanded={expanded}
          aria-label={`Toggle diff for ${file.path}`}
          onClick={() => onToggleExpand(file.path)}
        >
          <svg className="file-card-chevron" aria-hidden="true" viewBox="0 0 16 16" width="16" height="16">
            <path d="M6 4l4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          <span className="file-card-path mono" title={file.path}>{file.path}</span>
          <span className="file-card-stats mono muted">
            +{file.additions}/-{file.deletions}
          </span>
          <span className={`pill tier-pill tier-pill-${file.tier}`}>{file.tier.replace('_', ' ')}</span>
          {file.ticket_id && !hideTicket ? <span className="pill mono">{ticketLabel(file.ticket_id)}</span> : null}
          {showUnitPill(file.virtual_unit, file.path) ? <span className="pill mono">{file.virtual_unit}</span> : null}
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
            movedBlocks={file.moved_blocks}
            diffLayout={diffLayout}
            contextSource={contextSource}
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
