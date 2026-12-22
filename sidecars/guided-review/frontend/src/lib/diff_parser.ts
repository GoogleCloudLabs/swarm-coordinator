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

// AGENT_UNIT: Unified diff patch parser producing line-numbered hunks for interactive rendering.
export interface DiffLine {
  type: 'add' | 'del' | 'ctx' | 'meta';
  text: string;
  oldLine?: number;
  newLine?: number;
}

export interface DiffHunk {
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: DiffLine[];
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const RAW_GIT_HEADER_RE = /^(diff --git |index |--- |\+\+\+ )/;
const PREAMBLE_META_RE = /^(new file|deleted file|old mode|new mode|similarity|rename |Binary files )/;
const HUNK_META_RE = /^\\ /;

export function parseUnifiedDiff(patch: string | undefined): DiffHunk[] {
  if (!patch) return [];
  const rawLines = patch.split('\n');
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop();
  }
  const hunks: DiffHunk[] = [];
  let current: DiffHunk | null = null;
  let inHunk = false;
  let oldNum = 0;
  let newNum = 0;

  for (const line of rawLines) {
    const match = HUNK_RE.exec(line);
    if (match) {
      oldNum = Number(match[1]);
      newNum = Number(match[3]);
      current = {
        header: line,
        oldStart: oldNum,
        oldCount: match[2] === undefined ? 1 : Number(match[2]),
        newStart: newNum,
        newCount: match[4] === undefined ? 1 : Number(match[4]),
        lines: [],
      };
      hunks.push(current);
      inHunk = true;
      continue;
    }
    if (!inHunk) {
      if (RAW_GIT_HEADER_RE.test(line)) continue;
      if (!current) {
        current = { header: '', oldStart: 0, oldCount: 0, newStart: 0, newCount: 0, lines: [] };
        hunks.push(current);
      }
      if (PREAMBLE_META_RE.test(line)) {
        current.lines.push({ type: 'meta', text: line });
        continue;
      }
    }
    if (!current) {
      current = { header: '', oldStart: 0, oldCount: 0, newStart: 0, newCount: 0, lines: [] };
      hunks.push(current);
    }
    if (HUNK_META_RE.test(line)) {
      current.lines.push({ type: 'meta', text: line });
    } else if (line.startsWith('+')) {
      current.lines.push({ type: 'add', text: line, newLine: newNum });
      newNum += 1;
    } else if (line.startsWith('-')) {
      current.lines.push({ type: 'del', text: line, oldLine: oldNum });
      oldNum += 1;
    } else {
      current.lines.push({ type: 'ctx', text: line, oldLine: oldNum, newLine: newNum });
      oldNum += 1;
      newNum += 1;
    }
  }
  return hunks;
}
