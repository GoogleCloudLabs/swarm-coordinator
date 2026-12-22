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

// AGENT_UNIT: By-Ticket logical chapter renderer with ticket titles, links, Must Read -> Core -> Tests ordering, and per-chapter progress.
import type { ReactNode } from 'react';
import type { FileEntry, TicketMeta } from '../contracts/review_bundle';
import { groupByTicket } from '../lib/file_grouping';

export interface TicketChaptersListProps {
  files: FileEntry[];
  tickets?: Record<string, TicketMeta>;
  reviewedFiles: Record<string, boolean>;
  renderCard: (file: FileEntry) => ReactNode;
}

export function TicketChaptersList({ files, tickets, reviewedFiles, renderCard }: TicketChaptersListProps) {
  const groups = groupByTicket(files, tickets);

  return (
    <div className="ticket-group-list" data-testid="ticket-chapters-list">
      {groups.map((group) => {
        const reviewedCount = group.files.filter((f) => Boolean(reviewedFiles[f.path])).length;
        const complete = group.files.length > 0 && reviewedCount >= group.files.length;

        return (
          <section
            key={group.ticketId}
            className="tier-chapter"
            data-testid={`ticket-group-${group.ticketId}`}
          >
            <div className="tier-chapter-head">
              <div className="ticket-chapter-heading">
                <h3>
                  {group.url ? (
                    <a
                      className="btn btn-link"
                      href={group.url}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      {group.label}
                    </a>
                  ) : (
                    group.label
                  )}
                </h3>
                {group.title ? <span className="ticket-chapter-title">{group.title}</span> : null}
              </div>
              <div className="ticket-chapter-meta">
                <span
                  className={`pill ticket-chapter-progress${complete ? ' is-complete' : ''}`}
                  data-testid={`ticket-progress-${group.ticketId}`}
                >
                  {reviewedCount} / {group.files.length} reviewed
                </span>
                <span className="muted mono">
                  {group.files.length} {group.files.length === 1 ? 'file' : 'files'} · +{group.additions}/-{group.deletions}
                </span>
              </div>
            </div>
            <div className="file-card-list">{group.files.map(renderCard)}</div>
          </section>
        );
      })}
    </div>
  );
}
