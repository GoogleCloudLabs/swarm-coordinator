// AGENT_UNIT: Unified diff patch parser producing line-numbered hunks for interactive rendering.
export interface DiffLine {
  type: 'add' | 'del' | 'ctx' | 'meta';
  text: string;
  oldLine?: number;
  newLine?: number;
}

export interface DiffHunk {
  header: string;
  newStart: number;
  newCount: number;
  lines: DiffLine[];
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const META_RE = /^(diff --git |index |--- |\+\+\+ |new file|deleted file|similarity|rename |\\ )/;

export function parseUnifiedDiff(patch: string | undefined): DiffHunk[] {
  if (!patch) return [];
  const rawLines = patch.split('\n');
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop();
  }
  const hunks: DiffHunk[] = [];
  let current: DiffHunk | null = null;
  let oldNum = 0;
  let newNum = 0;

  for (const line of rawLines) {
    const match = HUNK_RE.exec(line);
    if (match) {
      oldNum = Number(match[1]);
      newNum = Number(match[3]);
      current = {
        header: line,
        newStart: newNum,
        newCount: match[4] === undefined ? 1 : Number(match[4]),
        lines: [],
      };
      hunks.push(current);
      continue;
    }
    if (!current) {
      current = { header: '', newStart: 0, newCount: 0, lines: [] };
      hunks.push(current);
    }
    if (META_RE.test(line)) {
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
