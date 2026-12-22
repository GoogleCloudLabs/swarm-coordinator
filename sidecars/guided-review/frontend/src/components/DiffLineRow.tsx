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

// AGENT_UNIT: Single interactive diff line row with selection, inline composer, and staged comment list.
import type { SelectedLine, StagedComment } from '../contracts/panel_contract';
import type { CommentSide } from '../contracts/review_bundle';
import type { DiffHunk, DiffLine } from '../lib/diff_parser';
import { clickTarget, extendSelection, isRowSelected } from '../lib/line_selection';
import { HighlightedCode } from './HighlightedCode';
import { InlineComposer } from './InlineComposer';
import { LineRangeActionBar } from './LineRangeActionBar';

export interface DiffLineRowProps {
  path: string;
  hunks: DiffHunk[];
  hunkIdx: number;
  line: DiffLine;
  moved?: boolean;
  selectedLine: SelectedLine | null;
  highlightedLine?: number | null;
  commentsByKey: Map<string, StagedComment[]>;
  onSelectLine: (sel: SelectedLine) => void;
}

export function DiffLineRow({
  path, hunks, hunkIdx, line, moved, selectedLine, highlightedLine, commentsByKey, onSelectLine,
}: DiffLineRowProps) {
  const target = clickTarget(line);
  const side: CommentSide = target?.side ?? 'RIGHT';
  const targetLine = target?.line;
  const isSelected = isRowSelected(selectedLine, path, line);
  const showActions = Boolean(
    isSelected && selectedLine && targetLine === selectedLine.line && side === (selectedLine.side ?? 'RIGHT'),
  );
  const highlightSide =
    selectedLine && selectedLine.path === path && selectedLine.line === highlightedLine ? selectedLine.side : undefined;
  const isHighlighted = Boolean(
    target && highlightedLine != null && highlightedLine === targetLine && (!highlightSide || highlightSide === side),
  );
  const commentLine = line.type === 'del' ? line.oldLine : line.newLine;
  const lineComments = commentLine ? commentsByKey.get(`${side}:${commentLine}`) ?? [] : [];
  const lineTestId = targetLine
    ? side === 'LEFT' ? `diff-line-${path}-left-${targetLine}` : `diff-line-${path}-${targetLine}`
    : undefined;
  const selectLabel =
    side === 'LEFT' ? `Select deleted line ${targetLine} in ${path}` : `Select line ${targetLine} in ${path}`;

  return (
    <div data-side={side}>
      <div
        className={`diff-line diff-line-${line.type}${moved ? ' diff-line-moved' : ''}${isSelected ? ' is-selected' : ''}${isHighlighted ? ' is-highlighted' : ''}`}
        data-testid={lineTestId}
        data-side={side}
        data-selected={isSelected ? 'true' : 'false'}
        data-highlighted={isHighlighted ? 'true' : 'false'}
      >
        {target && targetLine ? (
          <button
            type="button"
            className="diff-line-select"
            data-gutter-trigger="true"
            title="Add inline comment (Shift+click for multi-line range)"
            aria-label={selectLabel}
            onMouseDown={(e) => { if (e.shiftKey) e.preventDefault(); }}
            onClick={(e) =>
              onSelectLine(extendSelection(selectedLine, path, { hunk: hunkIdx, line: targetLine, side, text: line.text }, e.shiftKey, hunks))
            }
          >
            +
          </button>
        ) : (
          <span className="diff-line-btn-gap" />
        )}
        <span className="diff-line-no mono">{targetLine ?? ''}</span>
        <HighlightedCode path={path} text={line.text} />
      </div>
      {showActions && selectedLine ? (
        <>
          <LineRangeActionBar selection={selectedLine} onSelectLine={onSelectLine} />
          <InlineComposer selection={selectedLine} />
        </>
      ) : null}
      {lineComments.length > 0 ? (
        <ul className="diff-inline-comments">
          {lineComments.map((c) => (
            <li key={c.id} className="diff-inline-comment">
              <span className="pill">Staged</span>
              <span className="diff-inline-comment-body">{c.body}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
