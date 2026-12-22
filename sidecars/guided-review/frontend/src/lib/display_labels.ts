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

const FINDING_LABELS: Record<string, string> = {
  CODE_BUG: 'Code issue', WEAK_TESTS: 'Test issue', SPEC: 'Spec gap', PLAN: 'Plan gap', INFRA: 'Build or CI issue',
};

/** Plain label for a raw coordinator finding origin ("CODE_BUG" -> "Code issue"); other titles pass through. */
export function findingLabel(title: string): string {
  return FINDING_LABELS[title.trim()] ?? title;
}

export type StatusTone = 'pass' | 'warn' | 'fail' | 'unknown';

/** Normalizes gate and signal statuses (pass/clean/ok, warn/risky, fail/error) into one tone. */
export function statusTone(status: string): StatusTone {
  const s = status.trim().toLowerCase();
  if (s === 'pass' || s === 'passed' || s === 'clean' || s === 'ok') return 'pass';
  if (s === 'warn' || s === 'warning' || s === 'risky') return 'warn';
  if (s === 'fail' || s === 'failed' || s === 'critical' || s === 'error') return 'fail';
  return 'unknown';
}

const STATUS_WORDS: Record<StatusTone, string> = { pass: 'passed', warn: 'needs attention', fail: 'failed', unknown: '' };

/** Signal status in plain words ("pass" -> "passed"); unknown statuses pass through. */
export function statusWord(status: string): string {
  return STATUS_WORDS[statusTone(status)] || status;
}

/** Gate verdict as a plain badge ("clean" -> "Checks passed"). */
export function gateLabel(verdict: string): string {
  const tone = statusTone(verdict);
  if (tone === 'pass') return 'Checks passed';
  if (tone === 'fail') return 'Checks failed';
  return tone === 'warn' ? 'Checks need attention' : `Checks: ${verdict}`;
}

/** Focus guide text without "Step N (Label):" prefixes or raw action tokens, for bundles made before the plain labels. */
export function formatGuideItem(item: string): string {
  return item
    .replace(/^Step\s+\d+\s*\(([^)]+)\):\s*/i, (_m, label: string) => `${label.replace(/-/g, ' ')}: `)
    .replace(/\brequest_changes\b/g, 'request changes');
}
