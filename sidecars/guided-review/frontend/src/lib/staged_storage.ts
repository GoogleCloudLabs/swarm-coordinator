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

// AGENT_UNIT: Per-(repo, ref) localStorage persistence for staged review comments.
import type { ReviewComment } from '../contracts/review_bundle';

export function stagedStorageKey(repo: string, ref: string): string {
  return `guidedReview:staged:${repo.trim()}::${ref.trim()}`;
}

function isComment(value: unknown): value is ReviewComment {
  if (!value || typeof value !== 'object') return false;
  const c = value as Record<string, unknown>;
  return typeof c.path === 'string' && typeof c.body === 'string' && (c.line === undefined || typeof c.line === 'number');
}

/** Saved staged comments for this repo and ref, without client ids; empty when nothing is saved. */
export function loadStagedComments(repo: string, ref: string): ReviewComment[] {
  if (!repo.trim() || !ref.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(stagedStorageKey(repo, ref)) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter(isComment) : [];
  } catch {
    return [];
  }
}

/** Saves the staged comments for this repo and ref (dropping client ids); an empty list removes the entry. */
export function saveStagedComments(repo: string, ref: string, comments: Array<ReviewComment & { id?: string }>): void {
  if (!repo.trim() || !ref.trim()) return;
  try {
    const key = stagedStorageKey(repo, ref);
    if (comments.length === 0) {
      window.localStorage.removeItem(key);
      return;
    }
    const clean = comments.map(({ id: _id, ...rest }) => rest);
    window.localStorage.setItem(key, JSON.stringify(clean));
  } catch {
    // Storage may be unavailable in restricted contexts; in-memory state still works.
  }
}
