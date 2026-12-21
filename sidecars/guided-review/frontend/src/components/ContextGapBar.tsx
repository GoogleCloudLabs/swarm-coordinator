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

// AGENT_UNIT: Clickable N-unmodified-lines context bar between diff hunks with live expansion or fallback notice.
import { useState } from 'react';
import type { SelectedLine, StagedComment } from '../contracts/panel_contract';
import {
  buildExpandedContextLines,
  fetchFileContext,
  type ContextGap,
  type ContextSource,
} from '../lib/context_gaps';
import type { DiffHunk, DiffLine } from '../lib/diff_parser';
import { DiffLineRow } from './DiffLineRow';
import { SplitDiffHunk } from './SplitDiffViewer';

export interface ContextGapBarProps {
  gap: ContextGap;
  path: string;
  hunks: DiffHunk[];
  hunkIdx: number;
  useSplit: boolean;
  contextSource?: ContextSource;
  onLoadContext?: (startLine: number, endLine: number) => Promise<string[] | null>;
  selectedLine: SelectedLine | null;
  highlightedLine?: number | null;
  commentsByKey: Map<string, StagedComment[]>;
  onSelectLine: (sel: SelectedLine) => void;
}

export function ContextGapBar({
  gap, path, hunks, hunkIdx, useSplit, contextSource, onLoadContext,
  selectedLine, highlightedLine, commentsByKey, onSelectLine,
}: ContextGapBarProps) {
  const [expanded, setExpanded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadedLines, setLoadedLines] = useState<DiffLine[] | null>(null);
  const [unavailable, setUnavailable] = useState(false);

  const plural = gap.count === 1 ? 'unmodified line' : 'unmodified lines';

  const handleToggle = async () => {
    if (expanded) {
      setExpanded(false);
      return;
    }
    if (loadedLines) {
      setExpanded(true);
      return;
    }
    setLoading(true);
    try {
      const raw = onLoadContext
        ? await onLoadContext(gap.newStart, gap.newEnd)
        : await fetchFileContext(contextSource, path, gap.newStart, gap.newEnd);
      if (raw && raw.length > 0) {
        setLoadedLines(buildExpandedContextLines(gap, raw));
        setUnavailable(false);
      } else {
        setUnavailable(true);
      }
      setExpanded(true);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="context-gap-group" data-testid={`context-gap-${gap.key}`}>
      <button
        type="button"
        className="context-gap-bar"
        aria-expanded={expanded}
        disabled={loading}
        onClick={() => { void handleToggle(); }}
      >
        <span className="context-gap-icon" aria-hidden="true">{expanded ? '▾' : '↕'}</span>
        <span className="mono">
          {loading
            ? `Loading ${gap.count} ${plural}…`
            : expanded
              ? `Hide ${gap.count} ${plural}`
              : `${gap.count} ${plural}`}
        </span>
        <span className="muted mono context-gap-range">lines {gap.newStart}–{gap.newEnd}</span>
      </button>

      {expanded && loadedLines && loadedLines.length > 0 ? (
        useSplit ? (
          <SplitDiffHunk
            path={path} hunks={hunks} hunkIdx={hunkIdx} lines={loadedLines}
            selectedLine={selectedLine} highlightedLine={highlightedLine}
            commentsByKey={commentsByKey} onSelectLine={onSelectLine}
          />
        ) : (
          loadedLines.map((line, idx) => (
            <DiffLineRow
              key={`${gap.key}-ctx-${idx}`} path={path} hunks={hunks} hunkIdx={hunkIdx} line={line}
              selectedLine={selectedLine} highlightedLine={highlightedLine}
              commentsByKey={commentsByKey} onSelectLine={onSelectLine}
            />
          ))
        )
      ) : null}

      {expanded && unavailable ? (
        <div className="context-gap-unavailable muted mono" data-testid={`context-gap-notice-${gap.key}`}>
          Lines {gap.newStart}–{gap.newEnd} unchanged (full file context unavailable in diff-only view)
        </div>
      ) : null}
    </div>
  );
}
