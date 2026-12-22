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

// AGENT_UNIT: Executive Brief card with plain-English summary and visual 4-bucket LineBreakdown bar.
import type { LineBreakdown, ReviewBundle } from '../contracts/review_bundle';
import { effectiveTier } from '../lib/file_grouping';

export interface ExecutiveBriefProps {
  bundle: ReviewBundle;
}

interface BucketRow {
  key: 'prod' | 'tests' | 'styles' | 'other';
  label: string;
  added: number;
  deleted: number;
  total: number;
  pct: number;
}

function computeBuckets(lb: LineBreakdown): BucketRow[] {
  const raw: Array<Omit<BucketRow, 'total' | 'pct'>> = [
    { key: 'prod', label: 'Prod', added: lb.prod_added, deleted: lb.prod_deleted },
    { key: 'tests', label: 'Tests', added: lb.test_added, deleted: lb.test_deleted },
    { key: 'styles', label: 'Styles', added: lb.style_added, deleted: lb.style_deleted },
    { key: 'other', label: 'Other', added: lb.other_added, deleted: lb.other_deleted },
  ];
  const sum = raw.reduce((acc, item) => acc + item.added + item.deleted, 0);
  return raw.map((item) => {
    const total = item.added + item.deleted;
    const pct = sum > 0 ? Math.round((total / sum) * 100) : 0;
    return { ...item, total, pct };
  });
}

export function ExecutiveBrief({ bundle }: ExecutiveBriefProps) {
  const buckets = computeBuckets(bundle.line_breakdown);
  const shown = buckets.filter((b) => b.total > 0);
  const totalAdded = buckets.reduce((acc, b) => acc + b.added, 0);
  const totalDeleted = buckets.reduce((acc, b) => acc + b.deleted, 0);
  const mustReadCount = bundle.files.filter((f) => effectiveTier(f) === 'must_read').length;

  return (
    <section className="exec-brief" data-testid="executive-brief" aria-label="Executive Brief">
      <div className="exec-brief-head">
        <h2 className="section-heading">Executive Brief</h2>
        <span className="muted mono">
          {bundle.files.length} {bundle.files.length === 1 ? 'file' : 'files'} · +{totalAdded}/-{totalDeleted} · {mustReadCount} must-read
        </span>
      </div>

      <p className="exec-summary">
        {bundle.summary || `Reviewing ${bundle.files.length} changed ${bundle.files.length === 1 ? 'file' : 'files'} from ${bundle.head_ref}.`}
      </p>

      <div className="line-breakdown" data-testid="line-breakdown">
        <div
          className="breakdown-bar"
          role="img"
          aria-label={shown.map((b) => `${b.label} ${b.pct}%`).join(', ')}
        >
          {shown.map((b) => (
            <span
              key={b.key}
              className={`breakdown-seg breakdown-${b.key}`}
              data-breakdown-bucket={b.key}
              style={{ width: `${b.pct}%` }}
              title={`${b.label}: ${b.total} lines (${b.pct}%)`}
            />
          ))}
        </div>

        <ul className="breakdown-legend">
          {shown.map((b) => (
            <li key={b.key} className="breakdown-legend-item">
              <span className={`breakdown-swatch breakdown-${b.key}`} />
              <span>
                {b.label} · +{b.added}/-{b.deleted} ({b.pct}%)
              </span>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
