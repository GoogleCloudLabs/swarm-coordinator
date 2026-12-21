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

// AGENT_UNIT: Pure helpers that turn bundle identifiers into plain reviewer-facing labels.

/** "#209" for "209", "#209", or "##209". */
export function ticketLabel(id: string): string {
  return `#${id.trim().replace(/^#+/, '')}`;
}

/** Virtual group title: the unit name, or "Repository root" for "." or an empty unit. */
export function unitTitle(unit: string): string {
  const trimmed = unit.trim();
  return trimmed === '' || trimmed === '.' || trimmed === '(root)' ? 'Repository root' : trimmed;
}

/** True when a unit pill adds information: not "." and not just a prefix of the file's own path. */
export function showUnitPill(unit: string | undefined, path: string): boolean {
  const trimmed = unit?.trim() ?? '';
  if (!trimmed || trimmed === '.') return false;
  return !(path === trimmed || path.startsWith(`${trimmed.replace(/\/+$/, '')}/`));
}

/** Last path segment for a filesystem path ("/home/dev/widget" -> "widget"); other repo names pass through. */
export function repoDisplayName(repo: string): string {
  const trimmed = repo.trim().replace(/\/+$/, '');
  if (!trimmed.startsWith('/')) return trimmed;
  return trimmed.slice(trimmed.lastIndexOf('/') + 1) || trimmed;
}

/** Focus guide text without "Step N (Label):" prefixes or raw action tokens, for bundles made before the plain labels. */
export function formatGuideItem(item: string): string {
  return item
    .replace(/^Step\s+\d+\s*\(([^)]+)\):\s*/i, (_m, label: string) => `${label.replace(/-/g, ' ')}: `)
    .replace(/\brequest_changes\b/g, 'request changes');
}
