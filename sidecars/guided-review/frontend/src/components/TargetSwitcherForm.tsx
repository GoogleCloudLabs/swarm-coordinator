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

// AGENT_UNIT: Header target-switcher form (branch/ref selector in local mode, repo/PR inputs in hosted mode).
import type { FormEvent } from 'react';

export interface TargetSwitcherFormProps {
  provider: 'local' | 'github';
  heads: string[];
  repoInput: string;
  refInput: string;
  onRepoChange: (value: string) => void;
  onRefChange: (value: string) => void;
  onSelectBranch: (branch: string) => void;
  onSubmit: (e: FormEvent) => void;
}

export function TargetSwitcherForm({
  provider, heads, repoInput, refInput, onRepoChange, onRefChange, onSelectBranch, onSubmit,
}: TargetSwitcherFormProps) {
  return (
    <form id="target-switcher-form" className="target-switcher" data-testid="target-switcher-form" onSubmit={onSubmit}>
      {provider === 'local' ? (
        <>
          {heads.length > 0 ? (
            <label className="field-inline">
              <span>Branch</span>
              <select
                aria-label="Select branch"
                className="input-compact mono"
                value={heads.includes(refInput) ? refInput : ''}
                onChange={(e) => { if (e.target.value) onSelectBranch(e.target.value); }}
              >
                {!heads.includes(refInput) ? <option value="">Custom ref</option> : null}
                {heads.map((h) => <option key={h} value={h}>{h}</option>)}
              </select>
            </label>
          ) : null}
          <label className="field-inline">
            <span>Ref</span>
            <input
              aria-label="Branch or ref"
              className="input-compact mono"
              type="text"
              placeholder="preview/wave-1"
              value={refInput}
              onChange={(e) => onRefChange(e.target.value)}
            />
          </label>
        </>
      ) : (
        <>
          <label className="field-inline">
            <span>Repo</span>
            <input
              aria-label="Repository"
              className="input-compact mono"
              type="text"
              placeholder="owner/repo"
              value={repoInput}
              onChange={(e) => onRepoChange(e.target.value)}
            />
          </label>
          <label className="field-inline">
            <span>PR</span>
            <input
              aria-label="PR number or ref"
              className="input-compact mono"
              type="text"
              placeholder="42"
              value={refInput}
              onChange={(e) => onRefChange(e.target.value)}
            />
          </label>
        </>
      )}
      <button type="submit" className="btn btn-secondary">Load</button>
    </form>
  );
}
