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

/** Last path segment for a filesystem path ("/home/dev/widget" -> "widget"); "." becomes "repo root". */
export function repoDisplayName(repo: string): string {
  const trimmed = repo.trim().replace(/\/+$/, '');
  if (trimmed === '.') return 'repo root';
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

/** Focus guide text with plain labels, proper singular/plural forms, and "repo root" instead of ".". */
export function formatGuideItem(item: string): string {
  return item
    .replace(/^Step\s+\d+\s*\(([^)]+)\):\s*/i, (_m, label: string) => `${label.replace(/-/g, ' ')}: `)
    .replace(/\brequest_changes\b/g, 'request changes')
    .replace(/\b(\d+)\s+((?:[a-z-]+\s+){0,3})([a-z]+)\(s\)/gi, (_m, count: string, mods: string, noun: string) =>
      `${count} ${mods}${Number(count) === 1 ? noun : `${noun}s`}`,
    )
    .replace(/\b([a-z]+)\(s\)/gi, '$1s')
    .replace(/\bacross\s+\.\.(?=$|\s)/g, 'across repo root.')
    .replace(/\bacross\s+\.(?=,|\s|$)/g, 'across repo root')
    .replace(/,\s*\.\.(?=$|\s)/g, ', repo root.')
    .replace(/,\s*\.(?=,|\s|$)/g, ', repo root');
}

/** Trims duplicate ref names like "Local Review: HEAD (HEAD~3..HEAD)" -> "Local Review: HEAD~3..HEAD". */
export function formatReviewTitle(title: string): string {
  const match = /^Local Review:\s+(\S+)\s+\(([^)]+)\)$/.exec(title.trim());
  if (!match) return title;
  const [, head, range] = match;
  if (range === head || range.endsWith(`..${head}`)) {
    return `Local Review: ${range}`;
  }
  return title;
}

/** Truncates a long path/scope from the start so the trailing filename and line anchor stay visible. */
export function truncateScopeLabel(label: string, maxLen = 34): string {
  if (label.length <= maxLen) return label;
  if (label.includes('/')) {
    const parts = label.split('/').filter(Boolean);
    const tail: string[] = [parts[parts.length - 1]];
    for (let i = parts.length - 2; i >= 0; i -= 1) {
      const candidate = `…/${parts[i]}/${tail.join('/')}`;
      if (candidate.length > maxLen) break;
      tail.unshift(parts[i]);
    }
    return `…/${tail.join('/')}`;
  }
  const keep = Math.max(4, Math.floor((maxLen - 1) / 2));
  return `${label.slice(0, keep)}…${label.slice(-keep)}`;
}
