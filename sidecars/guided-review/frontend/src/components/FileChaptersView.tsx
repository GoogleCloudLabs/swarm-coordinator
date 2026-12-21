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

// AGENT_UNIT: View mode switcher and chapter renderer supporting By Risk Tier, Virtual File, and By Ticket modes.
import { useRef, type KeyboardEvent } from 'react';
import type { SelectedLine, StagedComment } from '../contracts/panel_contract';
import type { FileEntry } from '../contracts/review_bundle';
import { unitTitle } from '../lib/display_labels';
import { groupByTicket, groupByVirtualUnit, type ViewMode } from '../lib/file_grouping';
import { FileDiffCard } from './FileDiffCard';
import { RiskTierSection } from './RiskTierSection';

export interface FileChaptersViewProps {
  files: FileEntry[];
  mode: ViewMode;
  onModeChange: (mode: ViewMode) => void;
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

const VIEW_MODES: Array<{ key: ViewMode; label: string }> = [
  { key: 'risk', label: 'By Risk Tier' },
  { key: 'virtual', label: 'Virtual File' },
  { key: 'ticket', label: 'By Ticket' },
];

export function FileChaptersView(props: FileChaptersViewProps) {
  const {
    files, mode, onModeChange, expandedFiles, reviewedFiles, activeFile, selectedLine, highlightedLine, stagedComments,
    onToggleExpand, onToggleReviewed, onSelectLine,
  } = props;
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  // Tabs keyboard pattern: arrows wrap, Home and End jump, and moving focus also selects the tab.
  const handleTabKey = (e: KeyboardEvent<HTMLButtonElement>) => {
    const current = VIEW_MODES.findIndex((m) => m.key === mode);
    const last = VIEW_MODES.length - 1;
    const next = { ArrowRight: current === last ? 0 : current + 1, ArrowLeft: current === 0 ? last : current - 1, Home: 0, End: last }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    onModeChange(VIEW_MODES[next].key);
    tabRefs.current[next]?.focus();
  };

  const renderCard = (file: FileEntry) => (
    <FileDiffCard
      key={file.path}
      file={file}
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

  return (
    <section className="chapters-view" data-testid="file-chapters-view">
      <div className="view-mode-tabs" role="tablist" aria-label="Review view mode">
        {VIEW_MODES.map((item, idx) => (
          <button
            key={item.key}
            ref={(el) => { tabRefs.current[idx] = el; }}
            type="button"
            role="tab"
            id={`view-tab-${item.key}`}
            aria-selected={mode === item.key}
            aria-controls="view-mode-panel"
            tabIndex={mode === item.key ? 0 : -1}
            className={`mode-tab${mode === item.key ? ' is-active' : ''}`}
            onClick={() => onModeChange(item.key)}
            onKeyDown={handleTabKey}
          >
            {item.label}
          </button>
        ))}
      </div>

      <div role="tabpanel" id="view-mode-panel" aria-labelledby={`view-tab-${mode}`} className="view-mode-panel">
      {mode === 'risk' ? <RiskTierSection {...props} /> : null}

      {mode === 'virtual' ? (
        <div className="virtual-unit-list">
          {groupByVirtualUnit(files).map((group) => (
            <section
              key={group.unit}
              className="tier-chapter"
              data-testid={`virtual-unit-${group.unit}`}
            >
              <div className="tier-chapter-head">
                <h3>{unitTitle(group.unit)}</h3>
                <span className="muted mono">
                  {group.files.length} {group.files.length === 1 ? 'file' : 'files'} · +{group.additions}/-
                  {group.deletions}
                </span>
              </div>
              <div className="file-card-list">{group.files.map(renderCard)}</div>
            </section>
          ))}
        </div>
      ) : null}

      {mode === 'ticket' ? (
        <div className="ticket-group-list">
          {groupByTicket(files).map((group) => (
            <section
              key={group.ticketId}
              className="tier-chapter"
              data-testid={`ticket-group-${group.ticketId}`}
            >
              <div className="tier-chapter-head">
                <h3>{group.label}</h3>
                <span className="muted">
                  {group.files.length} {group.files.length === 1 ? 'file' : 'files'}
                </span>
              </div>
              <div className="file-card-list">{group.files.map(renderCard)}</div>
            </section>
          ))}
        </div>
      ) : null}
      </div>
    </section>
  );
}
