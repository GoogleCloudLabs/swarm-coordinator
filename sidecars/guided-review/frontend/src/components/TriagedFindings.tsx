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

// AGENT_UNIT: Severity-triaged automated findings renderer grouped by Critical, Risky, and Info with file/line jump links.
import type { ReviewFinding } from '../contracts/review_bundle';
import { triageFindings } from '../lib/findings_triage';

export interface TriagedFindingsProps {
  findings: ReviewFinding[];
  onJumpToFile: (path: string, line?: number) => void;
}

export function TriagedFindings({ findings, onJumpToFile }: TriagedFindingsProps) {
  const groups = triageFindings(findings);
  if (groups.length === 0) {
    return <p className="muted">No automated findings recorded for this review.</p>;
  }

  return (
    <div className="triaged-findings" data-testid="triaged-findings">
      {groups.map((group) => (
        <section
          key={group.bucket}
          className="finding-bucket"
          data-testid={`findings-bucket-${group.bucket}`}
        >
          <h4 className={`finding-bucket-head severity-${group.bucket}`}>
            <span>{group.label}</span>
            <span className={`pill severity-${group.bucket}`}>{group.findings.length}</span>
          </h4>
          <ul className="findings-list">
            {group.findings.map((f, idx) => {
              const loc = f.file ? (f.line ? `${f.file}:${f.line}` : f.file) : '';
              return (
                <li key={`${group.bucket}-${f.title}-${idx}`} className="finding-item">
                  <span className={`pill severity-${group.bucket}`}>{group.label}</span>
                  <span className={`pill${f.resolved ? ' finding-resolved' : ''}`}>
                    {f.resolved ? 'resolved' : 'open'}
                  </span>
                  <strong>{f.title}</strong>
                  <span className="muted">{f.detail}</span>
                  {f.file ? (
                    <button
                      type="button"
                      className="btn btn-link mono"
                      aria-label={`Jump to ${loc}`}
                      onClick={() => (f.line ? onJumpToFile(f.file!, f.line) : onJumpToFile(f.file!))}
                    >
                      {loc}
                    </button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}
