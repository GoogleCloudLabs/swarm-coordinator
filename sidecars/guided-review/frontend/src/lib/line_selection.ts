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

// AGENT_UNIT: Pure multi-line diff selection helpers: Shift-click ranges, labels, Q&A context, range comments.
import type { SelectedLine } from '../contracts/panel_contract';
import type { CommentSide, ReviewComment } from '../contracts/review_bundle';
import type { DiffHunk } from './diff_parser';

/** One clickable diff row: its hunk index, commentable line number, and diff side. */
export interface SelectableLine {
  hunk: number;
  line: number;
  side: CommentSide;
  text: string;
}

/** Lists every clickable row the way DiffViewer numbers them (deleted rows on LEFT, others on RIGHT). */
export function selectableLines(hunks: DiffHunk[]): SelectableLine[] {
  const out: SelectableLine[] = [];
  hunks.forEach((hunk, idx) => {
    for (const l of hunk.lines) {
      if (l.type === 'meta') continue;
      const line = l.type === 'del' ? l.oldLine : (l.newLine ?? l.oldLine);
      if (line) out.push({ hunk: idx, line, side: l.type === 'del' ? 'LEFT' : 'RIGHT', text: l.text });
    }
  });
  return out;
}

/** First line of the selection; equals `line` for a single-line selection. */
export function rangeStart(sel: SelectedLine): number {
  return sel.startLine && sel.startLine < sel.line ? sel.startLine : sel.line;
}

/**
 * Builds the selection for a click on `clicked`. Shift-click extends from the previous
 * selection when it is in the same file, side, and hunk; anything else selects one line.
 */
export function extendSelection(
  prev: SelectedLine | null, path: string, clicked: SelectableLine, shift: boolean, all: SelectableLine[],
): SelectedLine {
  const single: SelectedLine = { path, line: clicked.line, side: clicked.side, text: clicked.text };
  if (!shift || !prev || prev.path !== path || (prev.side ?? 'RIGHT') !== clicked.side) return single;
  const anchorLine = rangeStart(prev);
  const anchor = all.find((l) => l.side === clicked.side && l.line === anchorLine);
  if (!anchor || anchor.hunk !== clicked.hunk || anchorLine === clicked.line) return single;
  const lo = Math.min(anchorLine, clicked.line);
  const hi = Math.max(anchorLine, clicked.line);
  const text = all
    .filter((l) => l.hunk === clicked.hunk && l.side === clicked.side && l.line >= lo && l.line <= hi)
    .map((l) => l.text)
    .join('\n');
  return { path, startLine: lo, line: hi, side: clicked.side, text };
}

/** True when `line` on `side` of `path` falls inside the selection. */
export function isLineSelected(sel: SelectedLine | null, path: string, line: number, side: CommentSide): boolean {
  return Boolean(sel && sel.path === path && (sel.side ?? 'RIGHT') === side && line >= rangeStart(sel) && line <= sel.line);
}

/** "line 12" or "lines 11–13". */
export function rangeLabel(sel: SelectedLine): string {
  const lo = rangeStart(sel);
  return lo === sel.line ? `line ${sel.line}` : `lines ${lo}–${sel.line}`;
}

function formatLocation(path: string, start: number | undefined, line: number, side?: CommentSide): string {
  const span = start && start < line ? `${start}–${line}` : `${line}`;
  return `${path}:${span}${side === 'LEFT' ? ' (LEFT)' : ''}`;
}

/** "path:12", "path:11–13", or "path:11–13 (LEFT)". */
export function locationLabel(sel: SelectedLine): string {
  return formatLocation(sel.path, sel.startLine, sel.line, sel.side);
}

/** Location label for a staged comment; comments without a line show only the path. */
export function commentLocation(c: ReviewComment): string {
  return c.line != null ? formatLocation(c.path, c.start_line, c.line, c.side) : c.path;
}

/** Grounded Q&A selection text: a range carries its location header plus the selected diff lines. */
export function selectionContext(sel: SelectedLine | null): string {
  if (!sel) return '';
  if (rangeStart(sel) === sel.line) return sel.text?.trim() ? sel.text : `Line ${sel.line}`;
  return `${locationLabel(sel)}\n${sel.text ?? ''}`;
}

/** Review comment for the selection; ranges add start_line/start_side for GitHub multi-line comments. */
export function rangeComment(sel: SelectedLine, body: string): ReviewComment {
  const start = rangeStart(sel);
  const side = sel.side ? { side: sel.side } : {};
  const range = start < sel.line ? { start_line: start, ...(sel.side ? { start_side: sel.side } : {}) } : {};
  return { path: sel.path, ...range, line: sel.line, ...side, body };
}
