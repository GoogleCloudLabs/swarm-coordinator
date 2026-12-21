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

// AGENT_UNIT: By-Ticket logical chapter grouper with Must Read -> Core -> Tests ordering and metadata enrichment.
import type { FileEntry, RiskTier, TicketMeta } from '../contracts/review_bundle';
import { effectiveTier } from './file_grouping';

export interface TicketGroup {
  ticketId: string;
  label: string;
  title?: string;
  url?: string;
  additions: number;
  deletions: number;
  files: FileEntry[];
}

const CHAPTER_TIER_ORDER: Record<RiskTier, number> = {
  must_read: 0,
  skim: 1,
  tests: 2,
  styles: 3,
  generated: 4,
};

function sortChapterFiles(files: FileEntry[]): FileEntry[] {
  return [...files].sort((a, b) => CHAPTER_TIER_ORDER[effectiveTier(a)] - CHAPTER_TIER_ORDER[effectiveTier(b)]);
}

function buildTicketGroup(ticketId: string, label: string, files: FileEntry[], meta?: TicketMeta): TicketGroup {
  const ordered = sortChapterFiles(files);
  return {
    ticketId,
    label,
    title: meta?.title?.trim() || undefined,
    url: meta?.url?.trim() || undefined,
    additions: ordered.reduce((acc, f) => acc + f.additions, 0),
    deletions: ordered.reduce((acc, f) => acc + f.deletions, 0),
    files: ordered,
  };
}

export function groupByTicket(files: FileEntry[], tickets?: Record<string, TicketMeta>): TicketGroup[] {
  const byTicket = new Map<string, FileEntry[]>();
  const unlinked: FileEntry[] = [];
  for (const file of files) {
    const raw = file.ticket_id?.trim().replace(/^#+/, '') ?? '';
    if (!raw || raw.toLowerCase() === 'unlinked') {
      unlinked.push(file);
      continue;
    }
    const list = byTicket.get(raw);
    if (list) list.push(file);
    else byTicket.set(raw, [file]);
  }
  const out: TicketGroup[] = Array.from(byTicket.entries()).map(([ticketId, list]) => {
    const meta = tickets?.[ticketId] ?? tickets?.[`#${ticketId}`];
    return buildTicketGroup(ticketId, `Ticket #${ticketId}`, list, meta);
  });
  if (unlinked.length > 0) {
    out.push(buildTicketGroup('unlinked', 'Unassigned / Shared', unlinked));
  }
  return out;
}
