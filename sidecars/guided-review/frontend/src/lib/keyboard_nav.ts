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

// AGENT_UNIT: Pure keyboard navigation helpers (editable target guard, file/hunk stepping, DOM scroll-into-view).
import type { CommentSide, FileEntry } from '../contracts/review_bundle';
import { parseUnifiedDiff } from './diff_parser';
import { prefersReducedMotion } from './scroll_to_target';

export interface HunkTarget {
  path: string;
  hunkIdx: number;
  line: number;
  side: CommentSide;
}

const EDITABLE_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);

export function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as HTMLElement;
  if (el.tagName && EDITABLE_TAGS.has(el.tagName.toUpperCase())) return true;
  if (el.isContentEditable) return true;
  if (typeof el.getAttribute === 'function' && el.getAttribute('contenteditable') === 'true') return true;
  if (typeof el.closest === 'function' && el.closest('[contenteditable="true"]')) return true;
  return false;
}

export function collectHunkTargets(files: FileEntry[]): HunkTarget[] {
  const targets: HunkTarget[] = [];
  for (const file of files) {
    const hunks = parseUnifiedDiff(file.patch);
    hunks.forEach((hunk, hunkIdx) => {
      const firstChange = hunk.lines.find((l) => l.type === 'add' || l.type === 'del') ?? hunk.lines.find((l) => l.type === 'ctx');
      if (!firstChange) return;
      const side: CommentSide = firstChange.type === 'del' ? 'LEFT' : 'RIGHT';
      const line = firstChange.type === 'del' ? firstChange.oldLine : firstChange.newLine;
      if (line !== undefined) {
        targets.push({ path: file.path, hunkIdx, line, side });
      }
    });
  }
  return targets;
}

export function stepFilePath(files: FileEntry[], activeFile: string | null, dir: 1 | -1): string | null {
  if (files.length === 0) return null;
  const idx = activeFile ? files.findIndex((f) => f.path === activeFile) : -1;
  if (idx === -1) return dir === 1 ? files[0].path : files[files.length - 1].path;
  const next = (idx + dir + files.length) % files.length;
  return files[next].path;
}

export function stepHunkTarget(
  hunks: HunkTarget[],
  activeFile: string | null,
  highlightedLine: number | null,
  dir: 1 | -1,
): HunkTarget | null {
  if (hunks.length === 0) return null;
  let idx = -1;
  if (activeFile) {
    if (highlightedLine != null) {
      idx = hunks.findIndex((h) => h.path === activeFile && h.line === highlightedLine);
    }
    if (idx === -1) {
      idx = hunks.findIndex((h) => h.path === activeFile);
    }
  }
  if (idx === -1) return dir === 1 ? hunks[0] : hunks[hunks.length - 1];
  const next = (idx + dir + hunks.length) % hunks.length;
  return hunks[next];
}

export function scrollToFileOrLine(path: string, line?: number, side?: CommentSide): void {
  if (typeof document === 'undefined') return;
  const run = () => {
    const behavior: ScrollBehavior = prefersReducedMotion() ? 'instant' : 'smooth';
    if (line !== undefined) {
      const testId = side === 'LEFT' ? `diff-line-${path}-left-${line}` : `diff-line-${path}-${line}`;
      const lineEl = document.querySelector(`[data-testid="${CSS.escape ? CSS.escape(testId) : testId}"]`);
      if (lineEl) {
        lineEl.scrollIntoView?.({ behavior, block: 'center' });
        return;
      }
    }
    const cards = document.querySelectorAll<HTMLElement>('[data-file-path]');
    for (const card of cards) {
      if (card.dataset.filePath === path) {
        card.scrollIntoView?.({ behavior, block: 'start' });
        return;
      }
    }
  };
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(run);
  } else {
    run();
  }
}
