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

// AGENT_UNIT: Computes unmodified line gaps between diff hunks and optionally loads local context lines.
import type { DiffHunk, DiffLine } from './diff_parser';

export interface ContextSource {
  source: string;
  repo: string;
  ref: string;
}

export interface ContextGap {
  key: string;
  count: number;
  oldStart: number;
  newStart: number;
  newEnd: number;
}

export function computeHunkGapBefore(hunks: DiffHunk[], hunkIdx: number): ContextGap | null {
  const hunk = hunks[hunkIdx];
  if (!hunk || hunk.newStart <= 0) return null;

  if (hunkIdx === 0) {
    if (hunk.newStart <= 1) return null;
    const count = hunk.newStart - 1;
    const oldStart = Math.max(1, hunk.oldStart - count);
    return { key: `gap-before-0`, count, oldStart, newStart: 1, newEnd: hunk.newStart - 1 };
  }

  const prev = hunks[hunkIdx - 1];
  if (!prev || prev.newStart <= 0) return null;
  const prevEndNew = prev.newStart + Math.max(0, prev.newCount) - 1;
  const prevEndOld = prev.oldStart + Math.max(0, prev.oldCount) - 1;
  const count = hunk.newStart - prevEndNew - 1;
  if (count <= 0) return null;

  return {
    key: `gap-between-${hunkIdx - 1}-${hunkIdx}`,
    count,
    oldStart: prevEndOld + 1,
    newStart: prevEndNew + 1,
    newEnd: hunk.newStart - 1,
  };
}

export function buildExpandedContextLines(gap: ContextGap, rawLines: string[]): DiffLine[] {
  return rawLines.map((text, idx) => ({
    type: 'ctx',
    text: ` ${text}`,
    oldLine: gap.oldStart + idx,
    newLine: gap.newStart + idx,
  }));
}

export async function fetchFileContext(
  source: ContextSource | undefined,
  path: string,
  startLine: number,
  endLine: number,
): Promise<string[] | null> {
  if (!source || source.source !== 'local') return null;
  try {
    const params = new URLSearchParams({
      repo: source.repo,
      ref: source.ref,
      path,
      start: String(startLine),
      end: String(endLine),
    });
    const res = await fetch(`/api/review/context?${params.toString()}`);
    if (!res.ok) return null;
    const data = (await res.json()) as { lines?: unknown };
    if (!Array.isArray(data.lines)) return null;
    return data.lines.filter((l): l is string => typeof l === 'string');
  } catch {
    return null;
  }
}
