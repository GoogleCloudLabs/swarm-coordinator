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

// AGENT_UNIT: Per-(repo, head_ref) localStorage persistence for Mark Reviewed file state.
export function reviewedStorageKey(repo: string, headRef: string): string {
  return `guidedReview:reviewed:${repo.trim()}::${headRef.trim()}`;
}

export function loadReviewedFiles(repo: string, headRef: string): Record<string, boolean> {
  if (!repo.trim() || !headRef.trim()) return {};
  try {
    const raw = window.localStorage.getItem(reviewedStorageKey(repo, headRef));
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return {};
    const result: Record<string, boolean> = {};
    for (const entry of parsed) {
      if (typeof entry === 'string' && entry.length > 0) {
        result[entry] = true;
      }
    }
    return result;
  } catch {
    return {};
  }
}

export function saveReviewedFiles(
  repo: string,
  headRef: string,
  reviewed: Record<string, boolean>,
): void {
  if (!repo.trim() || !headRef.trim()) return;
  try {
    const paths = Object.keys(reviewed)
      .filter((path) => Boolean(reviewed[path]))
      .sort();
    window.localStorage.setItem(reviewedStorageKey(repo, headRef), JSON.stringify(paths));
  } catch {
    // Storage may be unavailable in restricted contexts; in-memory state still works.
  }
}

export function updateReviewedMap(
  prev: Record<string, boolean>,
  path: string,
  checked: boolean,
  repo: string,
  headRef: string,
): Record<string, boolean> {
  const next = { ...prev, [path]: checked };
  if (!checked) delete next[path];
  saveReviewedFiles(repo, headRef, next);
  return next;
}
