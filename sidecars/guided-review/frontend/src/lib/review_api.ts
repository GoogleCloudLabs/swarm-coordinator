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

// AGENT_UNIT: Live HTTP client for /api/me, /api/heads, /api/review, /auth/logout, and initial session bootstrap.
import type { HeadsResponse, MeResponse, ReviewBundle } from '../contracts/review_bundle';
import type { ParsedReviewRoute } from './route_parser';

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface InitialSessionResult {
  me: MeResponse;
  provider: 'local' | 'github';
  heads: string[];
  repo: string;
  refName: string;
  shouldLoad: boolean;
}

async function readJSON<T>(res: Response): Promise<T> {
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

export async function fetchMe(signal?: AbortSignal): Promise<MeResponse> {
  const res = await fetch('/api/me', { credentials: 'same-origin', signal });
  return readJSON<MeResponse>(res);
}

export async function fetchHeads(repo = '', signal?: AbortSignal): Promise<HeadsResponse> {
  const qs = new URLSearchParams();
  if (repo.trim()) qs.set('repo', repo.trim());
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  const res = await fetch(`/api/heads${suffix}`, { credentials: 'same-origin', signal });
  return readJSON<HeadsResponse>(res);
}

export async function fetchReviewBundle(
  provider: 'local' | 'github',
  repo: string,
  refName: string,
  signal?: AbortSignal,
): Promise<ReviewBundle> {
  const qs = new URLSearchParams();
  qs.set('provider', provider);
  if (repo.trim()) qs.set('repo', repo.trim());
  if (refName.trim()) qs.set('ref', refName.trim());
  const res = await fetch(`/api/review?${qs.toString()}`, { credentials: 'same-origin', signal });
  return readJSON<ReviewBundle>(res);
}

export async function logoutSession(): Promise<MeResponse> {
  const res = await fetch('/auth/logout', { method: 'POST', credentials: 'same-origin' });
  return readJSON<MeResponse>(res);
}

export async function bootstrapSession(parsed: ParsedReviewRoute): Promise<InitialSessionResult> {
  const me = await fetchMe();
  const provider: 'local' | 'github' = parsed.provider ?? (me.mode === 'local' ? 'local' : 'github');
  if (provider === 'local') {
    let heads: string[] = [];
    let repo = parsed.repo;
    let refName = parsed.refName;
    try {
      const h = await fetchHeads(parsed.repo);
      heads = h.heads;
      repo = repo || h.repo;
      refName = refName || h.heads[0] || '';
    } catch {
      // Heads list is optional when local repo has no branches yet.
    }
    return { me, provider, heads, repo, refName, shouldLoad: true };
  }
  return {
    me,
    provider,
    heads: [],
    repo: parsed.repo,
    refName: parsed.refName,
    shouldLoad: Boolean(parsed.repo && parsed.refName),
  };
}
