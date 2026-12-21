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
import type { DiffHunk, DiffLine } from './diff_parser';

/** A clicked diff row: its hunk index, commentable line number, and diff side. */
export interface ClickedLine {
  hunk: number;
  line: number;
  side: CommentSide;
  text: string;
}

/** Side and line a click on row `l` targets: deleted rows on LEFT, other rows on RIGHT; null for meta rows. */
export function clickTarget(l: DiffLine): { side: CommentSide; line: number } | null {
  if (l.type === 'meta') return null;
  const line = l.type === 'del' ? l.oldLine : (l.newLine ?? l.oldLine);
  return line ? { side: l.type === 'del' ? 'LEFT' : 'RIGHT', line } : null;
}

/** Row `l`'s line number on `side`. Unchanged rows exist on both sides, so a LEFT range spans them by old number. */
export function sideNumber(l: DiffLine, side: CommentSide): number | undefined {
  if (l.type === 'meta') return undefined;
  if (side === 'LEFT') return l.type === 'add' ? undefined : l.oldLine;
  return l.type === 'del' ? undefined : (l.newLine ?? l.oldLine);
}

/** First line of the selection; equals `line` for a single-line selection. */
export function rangeStart(sel: SelectedLine): number {
  return sel.startLine && sel.startLine < sel.line ? sel.startLine : sel.line;
}

/**
 * Builds the selection for a click on `clicked`. Shift-click grows a range from the last plain-clicked
 * line (the anchor) when it is in the same file, side, and hunk; anything else selects one line.
 * The range covers every row numbered on that side, so it is always contiguous.
 */
export function extendSelection(
  prev: SelectedLine | null, path: string, clicked: ClickedLine, shift: boolean, hunks: DiffHunk[],
): SelectedLine {
  const single: SelectedLine = { path, line: clicked.line, side: clicked.side, text: clicked.text };
  if (!shift || !prev || prev.path !== path || (prev.side ?? 'RIGHT') !== clicked.side) return single;
  const anchor = prev.anchorLine ?? prev.line;
  const rows = hunks[clicked.hunk]?.lines ?? [];
  if (anchor === clicked.line || !rows.some((l) => sideNumber(l, clicked.side) === anchor)) return single;
  const lo = Math.min(anchor, clicked.line);
  const hi = Math.max(anchor, clicked.line);
  const text = rows
    .filter((l) => {
      const n = sideNumber(l, clicked.side);
      return n !== undefined && n >= lo && n <= hi;
    })
    .map((l) => l.text)
    .join('\n');
  return { path, startLine: lo, line: hi, anchorLine: anchor, side: clicked.side, text };
}

/** True when diff row `l` of `path` falls inside the selection on the selection's side. */
export function isRowSelected(sel: SelectedLine | null, path: string, l: DiffLine): boolean {
  if (!sel || sel.path !== path) return false;
  const n = sideNumber(l, sel.side ?? 'RIGHT');
  return n !== undefined && n >= rangeStart(sel) && n <= sel.line;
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
