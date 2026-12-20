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

// AGENT_UNIT: Live HTTP client for POST /api/review/submit and POST /api/review/ask.
import type { QAResponse, ReviewComment } from '../contracts/review_bundle';
import { ApiError } from './review_api';

export interface SubmitReviewPayload {
  provider: 'local' | 'github';
  repo: string;
  ref: string;
  action: 'approve' | 'request_changes' | 'comment';
  summary: string;
  comments: ReviewComment[];
}

export interface AskAgentPayload {
  provider: 'local' | 'github';
  repo: string;
  ref: string;
  question: string;
  focus_path: string;
  selection: string;
}

async function postJSON<T>(url: string, body: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetch(url, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  const text = await res.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  if (!res.ok) {
    const errMsg =
      parsed && typeof parsed === 'object' && 'error' in parsed && typeof (parsed as { error: unknown }).error === 'string'
        ? (parsed as { error: string }).error
        : text.trim() || `HTTP ${res.status}`;
    throw new ApiError(res.status, errMsg);
  }
  return parsed as T;
}

export function submitReviewDecision(payload: SubmitReviewPayload, signal?: AbortSignal): Promise<{ ok: boolean }> {
  return postJSON<{ ok: boolean }>('/api/review/submit', payload, signal);
}

export function askReviewAgent(payload: AskAgentPayload, signal?: AbortSignal): Promise<QAResponse> {
  return postJSON<QAResponse>('/api/review/ask', payload, signal);
}
