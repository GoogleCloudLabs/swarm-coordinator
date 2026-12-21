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

// AGENT_UNIT: Pure helper grouping unified diff hunk lines into normal rows and collapsible moved-block segments.
import type { MovedBlock } from '../contracts/review_bundle';
import type { DiffLine } from './diff_parser';

export interface IndexedDiffLine {
  line: DiffLine;
  lineIdx: number;
}

export type HunkSegment =
  | { kind: 'line'; item: IndexedDiffLine }
  | { kind: 'moved'; key: string; block: MovedBlock; items: IndexedDiffLine[] };

function findMovedBlock(line: DiffLine, blocks: MovedBlock[]): MovedBlock | undefined {
  if (line.type !== 'add' || line.newLine === undefined) return undefined;
  return blocks.find((b) => line.newLine! >= b.start_line && line.newLine! <= b.end_line);
}

/** Splits a hunk's lines into normal rows and contiguous moved-block segments. */
export function segmentHunkLines(
  lines: DiffLine[],
  movedBlocks: MovedBlock[] | undefined,
  hunkIdx: number,
): HunkSegment[] {
  if (!movedBlocks || movedBlocks.length === 0) {
    return lines.map((line, lineIdx) => ({ kind: 'line', item: { line, lineIdx } }));
  }

  const out: HunkSegment[] = [];
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const line = lines[lineIdx];
    const block = findMovedBlock(line, movedBlocks);
    if (!block) {
      out.push({ kind: 'line', item: { line, lineIdx } });
      continue;
    }
    const prev = out[out.length - 1];
    if (prev && prev.kind === 'moved' && prev.block === block) {
      prev.items.push({ line, lineIdx });
    } else {
      out.push({
        kind: 'moved',
        key: `${hunkIdx}:${block.start_line}-${block.end_line}:${lineIdx}`,
        block,
        items: [{ line, lineIdx }],
      });
    }
  }
  return out;
}

export function formatMovedRange(block: MovedBlock): string {
  return `${block.source_path}:${block.source_start_line}-${block.source_end_line}`;
}
