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

// AGENT_UNIT: File noise filter predicates (whitespace-only, lockfiles, snapshots, generated, text/glob) and visual ordering.
import type { FileEntry, TicketMeta } from '../contracts/review_bundle';
import { parseUnifiedDiff } from './diff_parser';
import { groupByRiskTier, groupByTicket, groupByVirtualUnit, type ViewMode } from './file_grouping';

export interface FileFilterState {
  hideWhitespace: boolean;
  hideLockfiles: boolean;
  hideSnapshots: boolean;
  hideGenerated: boolean;
  query: string;
}

export const DEFAULT_FILE_FILTERS: FileFilterState = {
  hideWhitespace: false,
  hideLockfiles: false,
  hideSnapshots: false,
  hideGenerated: false,
  query: '',
};

const LOCKFILE_RE = /(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|go\.sum|Cargo\.lock|Gemfile\.lock|poetry\.lock|Pipfile\.lock|composer\.lock|uv\.lock|flake\.lock|Podfile\.lock|packages\.lock\.json)$/i;
const SNAPSHOT_RE = /(?:^|\/)__snapshots__\/|\.(?:snap|snapshot|golden|snap\.new)$/i;
const GENERATED_RE = /(?:^|\/)(?:\.agents?\/graph\.json|dist\/|build\/)|(?:\.(?:pb|gen)\.go|_gen\.go|\.generated\.[^/]+|\.g\.dart|\.min\.(?:js|css))$/i;

export function hasActiveFilters(f: FileFilterState): boolean {
  return Boolean(f.hideWhitespace || f.hideLockfiles || f.hideSnapshots || f.hideGenerated || f.query.trim());
}

export function isLockfile(path: string): boolean {
  return LOCKFILE_RE.test(path);
}

export function isSnapshotFile(path: string): boolean {
  return SNAPSHOT_RE.test(path);
}

export function isGeneratedFile(file: FileEntry): boolean {
  return file.tier === 'generated' || GENERATED_RE.test(file.path);
}

export function isWhitespaceOnlyPatch(patch?: string): boolean {
  if (!patch) return false;
  const hunks = parseUnifiedDiff(patch);
  const adds: string[] = [];
  const dels: string[] = [];
  let changed = 0;
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      if (line.type === 'add') {
        changed += 1;
        const stripped = line.text.slice(1).replace(/\s+/g, '');
        if (stripped) adds.push(stripped);
      } else if (line.type === 'del') {
        changed += 1;
        const stripped = line.text.slice(1).replace(/\s+/g, '');
        if (stripped) dels.push(stripped);
      }
    }
  }
  if (changed === 0 || adds.length !== dels.length) return false;
  return adds.every((val, idx) => val === dels[idx]);
}

function globToRegExp(pattern: string): RegExp {
  let out = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '*' && pattern[i + 1] === '*') {
      out += '.*';
      i += 1;
    } else if (ch === '*') {
      out += '[^/]*';
    } else if (ch === '?') {
      out += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return new RegExp(`^${out}$`, 'i');
}

export function matchesFileQuery(path: string, rawQuery: string): boolean {
  const q = rawQuery.trim();
  if (!q) return true;
  if (q.includes('*') || q.includes('?')) {
    const re = globToRegExp(q);
    if (re.test(path)) return true;
    if (!q.includes('/')) {
      const base = path.slice(path.lastIndexOf('/') + 1);
      return re.test(base);
    }
    return false;
  }
  return path.toLowerCase().includes(q.toLowerCase());
}

export function filterFiles(files: FileEntry[], filters: FileFilterState): { visible: FileEntry[]; hiddenCount: number } {
  if (!hasActiveFilters(filters)) return { visible: files, hiddenCount: 0 };
  const visible = files.filter((file) => {
    if (filters.hideLockfiles && isLockfile(file.path)) return false;
    if (filters.hideSnapshots && isSnapshotFile(file.path)) return false;
    if (filters.hideGenerated && isGeneratedFile(file)) return false;
    if (filters.hideWhitespace && isWhitespaceOnlyPatch(file.patch)) return false;
    return matchesFileQuery(file.path, filters.query);
  });
  return { visible, hiddenCount: files.length - visible.length };
}

export function orderedFilesForMode(files: FileEntry[], mode: ViewMode, tickets?: Record<string, TicketMeta>): FileEntry[] {
  if (mode === 'virtual') return groupByVirtualUnit(files).flatMap((g) => g.files);
  if (mode === 'ticket') return groupByTicket(files, tickets).flatMap((g) => g.files);
  const g = groupByRiskTier(files);
  return [...g.mustRead, ...g.skim, ...g.tests, ...g.styles, ...g.generated];
}
