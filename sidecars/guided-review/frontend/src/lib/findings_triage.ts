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

// AGENT_UNIT: Pure severity normalizer and grouper for Critical, Risky, and Info automated review findings.
import type { ReviewFinding } from '../contracts/review_bundle';

export type FindingBucket = 'critical' | 'risky' | 'info';

export interface TriagedFindingGroup {
  bucket: FindingBucket;
  label: string;
  findings: ReviewFinding[];
}

const BUCKET_META: Array<{ bucket: FindingBucket; label: string }> = [
  { bucket: 'critical', label: 'Critical' },
  { bucket: 'risky', label: 'Risky' },
  { bucket: 'info', label: 'Info' },
];

export function normalizeFindingSeverity(raw: string | undefined): FindingBucket {
  const s = (raw ?? '').trim().toLowerCase();
  if (s === 'critical' || s === 'high' || s === 'error' || s === 'blocker') return 'critical';
  if (s === 'risky' || s === 'medium' || s === 'warn' || s === 'warning') return 'risky';
  return 'info';
}

export function triageFindings(findings: ReviewFinding[] | undefined): TriagedFindingGroup[] {
  if (!findings || findings.length === 0) return [];
  const byBucket: Record<FindingBucket, ReviewFinding[]> = { critical: [], risky: [], info: [] };
  for (const finding of findings) {
    byBucket[normalizeFindingSeverity(finding.severity)].push(finding);
  }
  return BUCKET_META
    .filter(({ bucket }) => byBucket[bucket].length > 0)
    .map(({ bucket, label }) => ({ bucket, label, findings: byBucket[bucket] }));
}
