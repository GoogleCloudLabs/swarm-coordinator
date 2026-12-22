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

// AGENT_UNIT: Scrolls a cited diff line or file card into view while honoring prefers-reduced-motion.
import type { CommentSide } from '../contracts/review_bundle';

export function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && Boolean(window.matchMedia('(prefers-reduced-motion: reduce)')?.matches);
}

function findByTestId(testId: string): Element | null {
  for (const el of document.querySelectorAll('[data-testid]')) {
    if (el.getAttribute('data-testid') === testId) return el;
  }
  return null;
}

function findFileCard(path: string): Element | null {
  for (const el of document.querySelectorAll('[data-testid="file-diff-card"]')) {
    if (el.getAttribute('data-file-path') === path) return el;
  }
  return null;
}

function findTargetElement(path: string, line?: number, side?: CommentSide): Element | null {
  if (line !== undefined) {
    if (side === 'LEFT') {
      const left = findByTestId(`diff-line-${path}-left-${line}`);
      if (left) return left;
    } else {
      const right = findByTestId(`diff-line-${path}-${line}`);
      if (right) return right;
      if (!side) {
        const left = findByTestId(`diff-line-${path}-left-${line}`);
        if (left) return left;
      }
    }
  }
  return findFileCard(path);
}

/** Schedules a post-render scroll to the highlighted diff line or its file card. */
export function scrollToReviewTarget(path: string, line?: number, side?: CommentSide): void {
  if (typeof document === 'undefined') return;
  const run = () => {
    const target = findTargetElement(path, line, side);
    if (!target || typeof target.scrollIntoView !== 'function') return;
    const block: ScrollLogicalPosition = line !== undefined ? 'center' : 'start';
    target.scrollIntoView({ behavior: prefersReducedMotion() ? 'instant' : 'smooth', block });
  };
  if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
    window.requestAnimationFrame(run);
  } else {
    queueMicrotask(run);
  }
}
