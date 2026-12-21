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

// AGENT_UNIT: Compact Invariants & Gate Verdict summary strip with severity-triaged findings and clean degradation.
import { useState } from 'react';
import type { ReviewBundle } from '../contracts/review_bundle';
import { triageFindings } from '../lib/findings_triage';
import { TriagedFindings } from './TriagedFindings';

export interface InvariantsStripProps {
  bundle: ReviewBundle;
  onJumpToFile: (path: string, line?: number) => void;
}

function statusClass(status: string): string {
  const s = status.trim().toLowerCase();
  if (s === 'pass' || s === 'clean' || s === 'ok') return 'invariant-pass';
  if (s === 'warn' || s === 'warning' || s === 'risky') return 'invariant-warn';
  if (s === 'fail' || s === 'failed' || s === 'critical' || s === 'error') return 'invariant-fail';
  return 'invariant-unknown';
}

export function InvariantsStrip({ bundle, onJumpToFile }: InvariantsStripProps) {
  const [showFindings, setShowFindings] = useState(false);
  const invariants = bundle.invariants;
  const signals = invariants?.signals ?? [];
  const verdict = invariants?.gate_verdict?.trim() ?? '';
  const findings = bundle.findings ?? [];
  const triaged = triageFindings(findings);

  if (!verdict && signals.length === 0 && triaged.length === 0) {
    return null;
  }

  return (
    <section
      className="invariants-strip"
      data-testid="invariants-strip"
      aria-label="Invariants and Gate Verdict"
    >
      <div className="invariants-row">
        <span className="invariants-title">Invariants &amp; Gate Verdict</span>
        {verdict ? (
          <span
            className={`pill invariant-badge ${statusClass(verdict)}`}
            data-testid="gate-verdict-badge"
          >
            Gate: {verdict}
          </span>
        ) : null}
        {signals.map((sig) => (
          <span
            key={sig.id}
            className={`pill invariant-badge ${statusClass(sig.status)}`}
            data-testid={`invariant-signal-${sig.id}`}
            title={sig.detail || `${sig.label}: ${sig.status}`}
          >
            {sig.label}: {sig.status}
          </span>
        ))}
        {triaged.length > 0 ? (
          <div className="invariants-findings-summary">
            {triaged.map((g) => (
              <span
                key={g.bucket}
                className={`pill severity-${g.bucket}`}
                data-testid={`strip-severity-${g.bucket}`}
              >
                {g.label}: {g.findings.length}
              </span>
            ))}
            <button
              type="button"
              className="btn btn-secondary invariants-toggle"
              aria-expanded={showFindings}
              onClick={() => setShowFindings((prev) => !prev)}
            >
              {showFindings ? 'Hide findings' : 'Show findings'}
            </button>
          </div>
        ) : null}
      </div>
      {showFindings && triaged.length > 0 ? (
        <div className="invariants-findings-body">
          <TriagedFindings findings={findings} onJumpToFile={onJumpToFile} />
        </div>
      ) : null}
    </section>
  );
}
