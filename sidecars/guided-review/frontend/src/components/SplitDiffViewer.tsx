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

// AGENT_UNIT: Side-by-side split diff row renderer with line selection, highlights, inline composer, and staged comments.
import type { SelectedLine, StagedComment } from '../contracts/panel_contract';
import type { CommentSide } from '../contracts/review_bundle';
import type { DiffHunk, DiffLine } from '../lib/diff_parser';
import { extendSelection, isRowSelected } from '../lib/line_selection';
import { buildSplitRows } from '../lib/split_diff';
import { HighlightedCode } from './HighlightedCode';
import { InlineComposer } from './InlineComposer';
import { LineRangeActionBar } from './LineRangeActionBar';

export interface SplitDiffHunkProps {
  path: string;
  hunks: DiffHunk[];
  hunkIdx: number;
  lines: DiffLine[];
  moved?: boolean;
  selectedLine: SelectedLine | null;
  highlightedLine?: number | null;
  commentsByKey: Map<string, StagedComment[]>;
  onSelectLine: (sel: SelectedLine) => void;
}

interface CellProps {
  path: string;
  hunks: DiffHunk[];
  hunkIdx: number;
  side: CommentSide;
  line?: DiffLine;
  moved?: boolean;
  selectedLine: SelectedLine | null;
  highlightedLine?: number | null;
  onSelectLine: (sel: SelectedLine) => void;
}

function SplitCell({ path, hunks, hunkIdx, side, line, moved, selectedLine, highlightedLine, onSelectLine }: CellProps) {
  if (!line) return <div className="split-cell split-cell-empty" data-empty-band="true" aria-hidden="true" />;
  const lineNo = side === 'LEFT' ? line.oldLine : line.newLine;
  const lineForSide: DiffLine = line.type === 'ctx' ? { ...line, oldLine: side === 'LEFT' ? line.oldLine : undefined, newLine: side === 'RIGHT' ? line.newLine : undefined } : line;
  const isSelected = lineNo !== undefined && isRowSelected(selectedLine, path, lineForSide);
  const highlightSide = selectedLine && selectedLine.path === path && selectedLine.line === highlightedLine ? selectedLine.side : undefined;
  const isHighlighted = Boolean(lineNo !== undefined && highlightedLine != null && highlightedLine === lineNo && (!highlightSide || highlightSide === side));
  const testId = lineNo !== undefined ? (side === 'LEFT' ? `diff-line-${path}-left-${lineNo}` : `diff-line-${path}-${lineNo}`) : undefined;
  const label = side === 'LEFT' ? `Select deleted line ${lineNo} in ${path}` : `Select line ${lineNo} in ${path}`;

  return (
    <div
      className={`split-cell diff-line diff-line-${line.type}${moved ? ' diff-line-moved' : ''}${isSelected ? ' is-selected' : ''}${isHighlighted ? ' is-highlighted' : ''}`}
      data-testid={testId}
      data-side={side}
      data-selected={isSelected ? 'true' : 'false'}
      data-highlighted={isHighlighted ? 'true' : 'false'}
    >
      {lineNo !== undefined ? (
        <button
          type="button"
          className="diff-line-select"
          data-gutter-trigger="true"
          title="Add inline comment (Shift+click for multi-line range)"
          aria-label={label}
          onMouseDown={(e) => { if (e.shiftKey) e.preventDefault(); }}
          onClick={(e) =>
            onSelectLine(extendSelection(selectedLine, path, { hunk: hunkIdx, line: lineNo, side, text: line.text }, e.shiftKey, hunks))
          }
        >
          +
        </button>
      ) : (
        <span className="diff-line-btn-gap" />
      )}
      <span className="diff-line-no mono">{lineNo ?? ''}</span>
      <HighlightedCode path={path} text={line.text} />
    </div>
  );
}

export function SplitDiffHunk({
  path, hunks, hunkIdx, lines, moved, selectedLine, highlightedLine, commentsByKey, onSelectLine,
}: SplitDiffHunkProps) {
  const rows = buildSplitRows(lines, hunkIdx);

  return (
    <div className="split-diff-hunk" data-testid="split-diff-hunk">
      {rows.map((row) => {
        if (row.kind === 'meta' && row.meta) {
          return (
            <div key={row.key} className="diff-line diff-line-meta">
              <span className="diff-line-btn-gap" />
              <span className="diff-line-no mono" />
              <code className="mono diff-code">{row.meta.text}</code>
            </div>
          );
        }
        const leftLine = row.left?.oldLine;
        const rightLine = row.right?.newLine;
        const leftComments = leftLine ? commentsByKey.get(`LEFT:${leftLine}`) ?? [] : [];
        const rightComments = rightLine ? commentsByKey.get(`RIGHT:${rightLine}`) ?? [] : [];
        const allComments = [...leftComments, ...rightComments];
        const showActions = Boolean(
          selectedLine && selectedLine.path === path && (
            ((selectedLine.side ?? 'RIGHT') === 'LEFT' && leftLine === selectedLine.line) ||
            ((selectedLine.side ?? 'RIGHT') === 'RIGHT' && rightLine === selectedLine.line)
          ),
        );

        return (
          <div key={row.key} className="split-row-wrap">
            <div className="split-row">
              <SplitCell path={path} hunks={hunks} hunkIdx={hunkIdx} side="LEFT" line={row.left} moved={moved} selectedLine={selectedLine} highlightedLine={highlightedLine} onSelectLine={onSelectLine} />
              <SplitCell path={path} hunks={hunks} hunkIdx={hunkIdx} side="RIGHT" line={row.right} moved={moved} selectedLine={selectedLine} highlightedLine={highlightedLine} onSelectLine={onSelectLine} />
            </div>
            {showActions && selectedLine ? (
              <>
                <LineRangeActionBar selection={selectedLine} onSelectLine={onSelectLine} />
                <InlineComposer selection={selectedLine} />
              </>
            ) : null}
            {allComments.length > 0 ? (
              <ul className="diff-inline-comments">
                {allComments.map((c) => (
                  <li key={c.id} className="diff-inline-comment">
                    <span className="pill">Staged</span>
                    <span className="diff-inline-comment-body">{c.body}</span>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
