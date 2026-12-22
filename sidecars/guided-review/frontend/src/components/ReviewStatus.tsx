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
// AGENT_UNIT: Status area under the header: loading, auth prompt, retryable load error, and the hosted landing card.
import type { LoadStatus } from '../lib/use_review_loader';
import { ErrorNotice } from './ErrorNotice';

export interface ReviewStatusProps {
  status: LoadStatus;
  hasBundle: boolean;
  onRetry: () => void;
}

export function ReviewStatus({ status, hasBundle, onRetry }: ReviewStatusProps) {
  if (status.loading) return <div className="status-banner muted">Loading review…</div>;
  if (status.authRequired) {
    return (
      <section className="status-banner auth-prompt">
        <p>Authentication required to review this repository with your own OAuth permissions.</p>
      </section>
    );
  }
  if (status.error) return <ErrorNotice className="status-banner error-banner" message={status.error} onRetry={onRetry} />;
  if (hasBundle) return null;
  return (
    <section className="status-banner landing-card" data-testid="landing-card" aria-labelledby="landing-title">
      <h2 id="landing-title" className="section-heading">Open a pull request to review</h2>
      <p>
        Go to <code className="mono">/review/&lt;owner&gt;/&lt;repo&gt;/pull/&lt;number&gt;</code>, or enter a repository and a PR
        number or ref in the header above.
      </p>
      <p className="muted">Guided Review opens Must Read files first, then walks you through findings and tests.</p>
    </section>
  );
}
