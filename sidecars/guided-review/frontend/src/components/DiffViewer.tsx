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

// AGENT_UNIT: Interactive unified/split diff renderer with collapsible moved blocks, raw-diff toggle, and line comments.
import { useMemo, useState } from 'react';
import type { SelectedLine, StagedComment } from '../contracts/panel_contract';
import type { MovedBlock } from '../contracts/review_bundle';
import { computeHunkGapBefore, type ContextSource } from '../lib/context_gaps';
import { parseUnifiedDiff } from '../lib/diff_parser';
import type { DiffLayout } from '../lib/display_prefs';
import { formatMovedRange, segmentHunkLines } from '../lib/moved_blocks';
import { ContextGapBar } from './ContextGapBar';
import { DiffLineRow } from './DiffLineRow';
import { SplitDiffHunk } from './SplitDiffViewer';

export interface DiffViewerProps {
  path: string;
  patch?: string;
  movedBlocks?: MovedBlock[];
  diffLayout?: DiffLayout;
  contextSource?: ContextSource;
  onLoadContext?: (startLine: number, endLine: number) => Promise<string[] | null>;
  selectedLine: SelectedLine | null;
  highlightedLine?: number | null;
  stagedComments: StagedComment[];
  onSelectLine: (sel: SelectedLine) => void;
}

export function DiffViewer({
  path, patch, movedBlocks, diffLayout = 'unified', contextSource, onLoadContext,
  selectedLine, highlightedLine, stagedComments, onSelectLine,
}: DiffViewerProps) {
  const [showRaw, setShowRaw] = useState(false);
  const [expandedMoves, setExpandedMoves] = useState<Record<string, boolean>>({});
  const hunks = useMemo(() => parseUnifiedDiff(patch), [patch]);
  const hasMoves = Boolean(movedBlocks && movedBlocks.length > 0);
  const commentsByKey = useMemo(() => {
    const map = new Map<string, StagedComment[]>();
    for (const comment of stagedComments) {
      if (comment.path !== path || !comment.line) continue;
      const key = `${comment.side ?? 'RIGHT'}:${comment.line}`;
      map.set(key, [...(map.get(key) ?? []), comment]);
    }
    return map;
  }, [stagedComments, path]);

  if (hunks.length === 0) {
    return <div className="diff-empty muted" data-testid="diff-viewer" data-layout={diffLayout}>No diff preview available for this file.</div>;
  }

  const useSplit = diffLayout === 'split';
  const shared = { path, hunks, selectedLine, highlightedLine, commentsByKey, onSelectLine };

  return (
    <div className={`diff-viewer diff-viewer-${diffLayout}`} data-testid="diff-viewer" data-layout={diffLayout}>
      {hasMoves ? (
        <div className="diff-toolbar" data-testid="diff-move-toolbar">
          <span className="muted">
            {movedBlocks!.length} moved {movedBlocks!.length === 1 ? 'block' : 'blocks'} detected
          </span>
          <button type="button" className="btn btn-secondary diff-raw-toggle" aria-pressed={showRaw} onClick={() => setShowRaw((p) => !p)}>
            {showRaw ? 'Collapse moved blocks' : 'Show raw diff'}
          </button>
        </div>
      ) : null}

      <div className="diff-hunks-body">
        {hunks.map((hunk, hunkIdx) => {
        const gap = computeHunkGapBefore(hunks, hunkIdx);
        const segments = showRaw
          ? hunk.lines.map((line, lineIdx) => ({ kind: 'line' as const, item: { line, lineIdx } }))
          : segmentHunkLines(hunk.lines, movedBlocks, hunkIdx);

        return (
          <div key={`${hunk.header}-${hunkIdx}`} className="diff-hunk">
            {gap ? (
              <ContextGapBar
                {...shared} gap={gap} hunkIdx={hunkIdx} useSplit={useSplit}
                contextSource={contextSource} onLoadContext={onLoadContext}
              />
            ) : null}
            {hunk.header ? (
              <div className="diff-line diff-line-hunk">
                <span className="diff-line-btn-gap" />
                <span className="diff-line-no mono" />
                <code className="mono diff-code">{hunk.header}</code>
              </div>
            ) : null}

            {useSplit && (!hasMoves || showRaw) ? (
              <SplitDiffHunk {...shared} hunkIdx={hunkIdx} lines={hunk.lines} />
            ) : segments.map((seg) => {
              if (seg.kind === 'line') {
                return useSplit ? (
                  <SplitDiffHunk key={`${hunkIdx}-${seg.item.lineIdx}`} {...shared} hunkIdx={hunkIdx} lines={[seg.item.line]} />
                ) : (
                  <DiffLineRow key={`${hunkIdx}-${seg.item.lineIdx}`} {...shared} hunkIdx={hunkIdx} line={seg.item.line} />
                );
              }
              const isOpen = Boolean(expandedMoves[seg.key]);
              const range = formatMovedRange(seg.block);
              return (
                <div key={seg.key} className="moved-block-group" data-testid={`moved-block-${seg.block.start_line}-${seg.block.end_line}`}>
                  <button
                    type="button"
                    className="moved-block-banner"
                    aria-expanded={isOpen}
                    onClick={() => setExpandedMoves((prev) => ({ ...prev, [seg.key]: !prev[seg.key] }))}
                  >
                    <span className="mono">Moved unchanged from {range} — {isOpen ? 'Collapse' : 'Expand'}</span>
                    <span className="muted">({seg.items.length} {seg.items.length === 1 ? 'line' : 'lines'})</span>
                  </button>
                  {isOpen ? (useSplit ? (
                    <SplitDiffHunk {...shared} hunkIdx={hunkIdx} lines={seg.items.map((i) => i.line)} moved />
                  ) : seg.items.map((item) => (
                    <DiffLineRow key={`${hunkIdx}-${item.lineIdx}`} {...shared} hunkIdx={hunkIdx} line={item.line} moved />
                  ))) : null}
                </div>
              );
            })}
          </div>
        );
      })}
      </div>
    </div>
  );
}
