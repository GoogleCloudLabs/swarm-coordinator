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

// AGENT_UNIT: PR-wide filename and diff-line search across all files in a ReviewBundle (including collapsed files).
import type { CommentSide, FileEntry } from '../contracts/review_bundle';
import { parseUnifiedDiff } from './diff_parser';

export interface PrSearchMatch {
  id: string;
  kind: 'file' | 'line';
  path: string;
  line?: number;
  side?: CommentSide;
  text: string;
}

export interface PrSearchResult {
  matches: PrSearchMatch[];
  total: number;
}

export function searchReviewFiles(files: FileEntry[], rawQuery: string, limit = 50): PrSearchResult {
  const needle = rawQuery.trim().toLowerCase();
  if (!needle) return { matches: [], total: 0 };

  const matches: PrSearchMatch[] = [];
  let total = 0;

  for (const file of files) {
    if (file.path.toLowerCase().includes(needle)) {
      total += 1;
      if (matches.length < limit) {
        matches.push({ id: `file:${file.path}`, kind: 'file', path: file.path, text: file.path });
      }
    }
    if (!file.patch) continue;
    const hunks = parseUnifiedDiff(file.patch);
    for (let h = 0; h < hunks.length; h += 1) {
      for (let i = 0; i < hunks[h].lines.length; i += 1) {
        const line = hunks[h].lines[i];
        if (line.type === 'meta') continue;
        if (!line.text.toLowerCase().includes(needle)) continue;
        total += 1;
        if (matches.length < limit) {
          const side: CommentSide = line.type === 'del' ? 'LEFT' : 'RIGHT';
          const lineNo = line.type === 'del' ? line.oldLine : line.newLine;
          matches.push({
            id: `line:${file.path}:${h}:${i}`,
            kind: 'line',
            path: file.path,
            line: lineNo,
            side,
            text: line.text,
          });
        }
      }
    }
  }
  return { matches, total };
}
