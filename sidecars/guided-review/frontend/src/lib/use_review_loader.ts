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
// AGENT_UNIT: Review bundle loader hook that cancels superseded fetches and pairs each loaded bundle with its own target.
import { useEffect, useRef, useState } from 'react';
import type { ReviewBundle } from '../contracts/review_bundle';
import { friendlyError } from './friendly_error';
import { ApiError, fetchReviewBundle } from './review_api';
import { buildReviewPath } from './route_parser';

export type ReviewProvider = 'local' | 'github';
export interface ReviewTarget { provider: ReviewProvider; repo: string; refName: string; }
/** A bundle plus the provider/repo/ref it was loaded for, so panels never mix an old bundle with a new ref. */
export interface LoadedReview extends ReviewTarget { bundle: ReviewBundle; }
export interface LoadStatus { loading: boolean; error: string; authRequired: boolean; }

export const IDLE_STATUS: LoadStatus = { loading: false, error: '', authRequired: false };

/** Key for per-review UI state; changing it remounts children so nothing leaks into the next review. */
export function reviewKey(bundle: ReviewBundle | null | undefined): string {
  return bundle ? `${bundle.repo}::${bundle.head_ref}` : '';
}

export function useReviewLoader(onLoaded: (data: ReviewBundle, repo: string) => void) {
  const [target, setTarget] = useState<ReviewTarget>({ provider: 'github', repo: '', refName: '' });
  const [loaded, setLoaded] = useState<LoadedReview | null>(null);
  const [status, setStatus] = useState<LoadStatus>({ ...IDLE_STATUS, loading: true });
  const inflight = useRef<AbortController | null>(null);
  const onLoadedRef = useRef(onLoaded);
  onLoadedRef.current = onLoaded;

  useEffect(() => () => {
    inflight.current?.abort();
    inflight.current = null;
  }, []);

  const load = async (provider: ReviewProvider, repo: string, refName: string, syncHistory = false) => {
    inflight.current?.abort();
    const ctrl = new AbortController();
    inflight.current = ctrl;
    setTarget({ provider, repo, refName });
    setStatus({ ...IDLE_STATUS, loading: true });
    if (syncHistory) {
      const nextUrl = buildReviewPath(provider, repo, refName);
      if (nextUrl !== '/') window.history.replaceState({}, '', nextUrl);
    }
    try {
      const data = await fetchReviewBundle(provider, repo, refName, ctrl.signal);
      if (inflight.current !== ctrl) return;
      const next: ReviewTarget = { provider, repo: data.repo || repo, refName: refName || data.head_ref };
      onLoadedRef.current(data, next.repo);
      setLoaded({ ...next, bundle: data });
      setTarget(next);
      setStatus(IDLE_STATUS);
    } catch (err) {
      if (inflight.current !== ctrl) return;
      setLoaded(null);
      setStatus({ loading: false, error: friendlyError(err), authRequired: err instanceof ApiError && err.status === 401 });
    }
  };

  const retry = () => void load(target.provider, target.repo, target.refName);
  return { target, setTarget, loaded, setLoaded, status, setStatus, load, retry };
}
