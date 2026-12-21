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

// AGENT_UNIT: Pure grouping helpers for By Risk Tier (strict Focus Code), Virtual File, and By Ticket views.
import type { FileEntry, RiskTier } from '../contracts/review_bundle';

export type ViewMode = 'risk' | 'virtual' | 'ticket';

export interface RiskTierGroups {
  mustRead: FileEntry[];
  skim: FileEntry[];
  tests: FileEntry[];
  styles: FileEntry[];
  generated: FileEntry[];
}

export interface VirtualUnitGroup {
  unit: string;
  files: FileEntry[];
  additions: number;
  deletions: number;
}

export interface TicketGroup {
  ticketId: string;
  label: string;
  files: FileEntry[];
}

const TEST_PATH_RE = /(?:^|\/)(?:__tests__|tests?)\/|(?:\.(?:test|spec)\.[cm]?[jt]sx?|_test\.go|_test\.py)$/i;
const STYLE_PATH_RE = /\.(?:css|scss|sass|less|styl)$/i;
const GENERATED_PATH_RE = /(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|go\.sum)$|\.(?:pb|gen)\.go$|\.min\.(?:js|css)$/i;

export function effectiveTier(file: FileEntry): RiskTier {
  if (file.tier === 'tests' || TEST_PATH_RE.test(file.path)) return 'tests';
  if (file.tier === 'styles' || STYLE_PATH_RE.test(file.path)) return 'styles';
  if (file.tier === 'generated' || GENERATED_PATH_RE.test(file.path)) return 'generated';
  if (file.tier === 'must_read') return 'must_read';
  return 'skim';
}

export function collapsedBucketForPath(files: FileEntry[], path: string): 'tests' | 'styles' | 'generated' | null {
  const match = files.find((f) => f.path === path);
  if (!match) return null;
  const tier = effectiveTier(match);
  return tier === 'tests' || tier === 'styles' || tier === 'generated' ? tier : null;
}

/** Expanded-file map for a freshly loaded review: only the first Must Read file's diff starts open. */
export function initialExpandedFiles(files: FileEntry[]): Record<string, boolean> {
  const first = files.find((f) => effectiveTier(f) === 'must_read');
  return first ? { [first.path]: true } : {};
}

export function groupByRiskTier(files: FileEntry[]): RiskTierGroups {
  const groups: RiskTierGroups = {
    mustRead: [],
    skim: [],
    tests: [],
    styles: [],
    generated: [],
  };
  for (const file of files) {
    const tier = effectiveTier(file);
    if (tier === 'must_read') groups.mustRead.push(file);
    else if (tier === 'tests') groups.tests.push(file);
    else if (tier === 'styles') groups.styles.push(file);
    else if (tier === 'generated') groups.generated.push(file);
    else groups.skim.push(file);
  }
  return groups;
}

function directoryOf(path: string): string {
  const idx = path.lastIndexOf('/');
  return idx > 0 ? path.slice(0, idx) : '(root)';
}

export function groupByVirtualUnit(files: FileEntry[]): VirtualUnitGroup[] {
  const byUnit = new Map<string, VirtualUnitGroup>();
  for (const file of files) {
    const unit = file.virtual_unit?.trim() || directoryOf(file.path);
    const existing = byUnit.get(unit);
    if (existing) {
      existing.files.push(file);
      existing.additions += file.additions;
      existing.deletions += file.deletions;
    } else {
      byUnit.set(unit, {
        unit,
        files: [file],
        additions: file.additions,
        deletions: file.deletions,
      });
    }
  }
  return Array.from(byUnit.values());
}

export function groupByTicket(files: FileEntry[]): TicketGroup[] {
  const byTicket = new Map<string, FileEntry[]>();
  const unlinked: FileEntry[] = [];
  for (const file of files) {
    const raw = file.ticket_id?.trim().replace(/^#/, '') ?? '';
    if (!raw || raw.toLowerCase() === 'unlinked') {
      unlinked.push(file);
      continue;
    }
    const list = byTicket.get(raw);
    if (list) list.push(file);
    else byTicket.set(raw, [file]);
  }
  const out: TicketGroup[] = Array.from(byTicket.entries()).map(([ticketId, list]) => ({
    ticketId,
    label: `Ticket #${ticketId}`,
    files: list,
  }));
  if (unlinked.length > 0) {
    out.push({ ticketId: 'unlinked', label: 'Unlinked', files: unlinked });
  }
  return out;
}
