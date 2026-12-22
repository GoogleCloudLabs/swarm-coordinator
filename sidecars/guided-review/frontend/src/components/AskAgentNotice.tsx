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

// AGENT_UNIT: Shared Ask Agent offline status notice and Ctrl/Meta+Enter keyboard submit helper.
import type { KeyboardEvent } from 'react';
import type { QAMode } from '../contracts/review_bundle';

export interface AskAgentNoticeProps {
  mode: 'local' | 'hosted';
  qaMode?: QAMode;
}

/** True when the user pressed Ctrl+Enter or Cmd+Enter to submit a question. */
export function isAskSubmitShortcut(e: KeyboardEvent<HTMLTextAreaElement>): boolean {
  return (e.ctrlKey || e.metaKey) && e.key === 'Enter';
}

export function AskAgentNotice({ mode, qaMode = 'offline' }: AskAgentNoticeProps) {
  if (qaMode === 'gemini' || qaMode === 'vertex') return null;
  return (
    <div className="ask-agent-offline-notice" data-testid="ask-agent-offline-notice">
      {mode === 'local' ? (
        <>
          <strong>Offline fallback mode:</strong> Set <code>GEMINI_API_KEY</code> or Vertex AI (
          <code>GOOGLE_GENAI_USE_VERTEXAI=true</code> and <code>GOOGLE_CLOUD_PROJECT</code>) to enable live Q&amp;A.
        </>
      ) : (
        <>
          <strong>Offline fallback mode:</strong> Live Q&amp;A is not configured on this server; answers use deterministic
          diff summaries.
        </>
      )}
    </div>
  );
}
