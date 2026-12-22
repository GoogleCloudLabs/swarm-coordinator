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

// AGENT_UNIT: Compact Invariants & Gate Verdict status bar with plain labels and a View findings link to Step 3.
import type { ReviewBundle } from '../contracts/review_bundle';
import { gateLabel, statusTone, statusWord } from '../lib/display_labels';
import { triageFindings } from '../lib/findings_triage';
import { requestOpenStep } from '../lib/step_nav_bus';

export interface InvariantsStripProps {
  bundle: ReviewBundle;
}

export function InvariantsStrip({ bundle }: InvariantsStripProps) {
  const invariants = bundle.invariants;
  const signals = invariants?.signals ?? [];
  const verdict = invariants?.gate_verdict?.trim() ?? '';
  const allFindings = bundle.findings ?? [];
  const openTriaged = triageFindings(allFindings.filter((f) => !f.resolved));
  const resolvedCount = allFindings.filter((f) => Boolean(f.resolved)).length;

  if (!verdict && signals.length === 0 && allFindings.length === 0) {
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
            className={`pill invariant-badge invariant-${statusTone(verdict)}`}
            data-testid="gate-verdict-badge"
            title={`Gate verdict: ${verdict}`}
          >
            {gateLabel(verdict)}
          </span>
        ) : (
          <span
            className="pill invariant-badge invariant-unknown"
            data-testid="gate-verdict-badge"
            title="Gate verdict: not recorded"
          >
            Gate verdict: not recorded
          </span>
        )}
        {signals.map((sig) => (
          <span
            key={sig.id}
            className={`pill invariant-badge invariant-${statusTone(sig.status)}`}
            data-testid={`invariant-signal-${sig.id}`}
            title={sig.detail || `${sig.label}: ${sig.status}`}
          >
            {sig.label}: {statusWord(sig.status)}
          </span>
        ))}
        {allFindings.length > 0 ? (
          <div className="invariants-findings-summary">
            {openTriaged.map((g) => (
              <span
                key={g.bucket}
                className={`pill severity-${g.bucket}`}
                data-testid={`strip-severity-${g.bucket}`}
              >
                {g.label}: {g.findings.length}
              </span>
            ))}
            {resolvedCount > 0 ? (
              <span className="pill invariant-unknown" data-testid="strip-findings-resolved">
                {resolvedCount} resolved
              </span>
            ) : null}
            <button
              type="button"
              className="btn btn-secondary invariants-toggle"
              onClick={() => requestOpenStep('findings')}
            >
              View findings
            </button>
          </div>
        ) : null}
      </div>
    </section>
  );
}
