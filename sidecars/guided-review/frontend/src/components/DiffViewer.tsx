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

// AGENT_UNIT: Interactive unified diff renderer with Shift-click ranges, inline composer, and staged comment indicators.
import { useMemo } from 'react';
import type { SelectedLine, StagedComment } from '../contracts/panel_contract';
import type { CommentSide } from '../contracts/review_bundle';
import { parseUnifiedDiff } from '../lib/diff_parser';
import { clickTarget, extendSelection, isRowSelected } from '../lib/line_selection';
import { InlineComposer } from './InlineComposer';
import { LineRangeActionBar } from './LineRangeActionBar';

export interface DiffViewerProps {
  path: string;
  patch?: string;
  selectedLine: SelectedLine | null;
  highlightedLine?: number | null;
  stagedComments: StagedComment[];
  onSelectLine: (sel: SelectedLine) => void;
}

export function DiffViewer({ path, patch, selectedLine, highlightedLine, stagedComments, onSelectLine }: DiffViewerProps) {
  const hunks = useMemo(() => parseUnifiedDiff(patch), [patch]);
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
    return (
      <div className="diff-empty muted" data-testid="diff-viewer">
        No diff preview available for this file.
      </div>
    );
  }

  return (
    <div className="diff-viewer" data-testid="diff-viewer">
      {hunks.map((hunk, hunkIdx) => (
        <div key={`${hunk.header}-${hunkIdx}`} className="diff-hunk">
          {hunk.header ? (
            <div className="diff-line diff-line-hunk">
              <span className="diff-line-btn-gap" />
              <span className="diff-line-no mono" />
              <code className="mono diff-code">{hunk.header}</code>
            </div>
          ) : null}

          {hunk.lines.map((line, lineIdx) => {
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
              <div key={`${hunkIdx}-${lineIdx}`} data-side={side}>
                <div
                  className={`diff-line diff-line-${line.type}${isSelected ? ' is-selected' : ''}${isHighlighted ? ' is-highlighted' : ''}`}
                  data-testid={lineTestId}
                  data-side={side}
                  data-selected={isSelected ? 'true' : 'false'}
                  data-highlighted={isHighlighted ? 'true' : 'false'}
                >
                  {target && targetLine ? (
                    <button
                      type="button"
                      className="diff-line-select"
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
                  <code className="mono diff-code">{line.text}</code>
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
          })}
        </div>
      ))}
    </div>
  );
}
