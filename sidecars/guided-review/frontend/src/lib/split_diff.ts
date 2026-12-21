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

// AGENT_UNIT: Side-by-side split diff alignment builder pairing deleted and added runs into aligned left/right rows.
import type { DiffLine } from './diff_parser';

export interface SplitDiffRow {
  kind: 'pair' | 'meta';
  key: string;
  left?: DiffLine;
  right?: DiffLine;
  meta?: DiffLine;
}

export function buildSplitRows(lines: DiffLine[], hunkIdx: number): SplitDiffRow[] {
  const rows: SplitDiffRow[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (line.type === 'meta') {
      rows.push({ kind: 'meta', key: `s-${hunkIdx}-${i}`, meta: line });
      i += 1;
      continue;
    }
    if (line.type === 'ctx') {
      rows.push({ kind: 'pair', key: `s-${hunkIdx}-${i}`, left: line, right: line });
      i += 1;
      continue;
    }
    const dels: DiffLine[] = [];
    while (i < lines.length && lines[i].type === 'del') {
      dels.push(lines[i]);
      i += 1;
    }
    const adds: DiffLine[] = [];
    while (i < lines.length && lines[i].type === 'add') {
      adds.push(lines[i]);
      i += 1;
    }
    const count = Math.max(dels.length, adds.length);
    for (let k = 0; k < count; k += 1) {
      rows.push({
        kind: 'pair',
        key: `s-${hunkIdx}-${rows.length}-${k}`,
        left: dels[k],
        right: adds[k],
      });
    }
  }
  return rows;
}
