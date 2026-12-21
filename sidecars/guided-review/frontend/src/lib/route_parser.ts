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

// AGENT_UNIT: Parses Guided PR Review URL routes and query parameters into provider/repo/ref targets.
export interface ParsedReviewRoute {
  provider: 'local' | 'github' | null;
  repo: string;
  refName: string;
}

const REVIEW_PULL_PATH_RE = /^\/review\/([^/]+)\/([^/]+)\/pull\/([1-9][0-9]*)\/?$/;
const REVIEW_SHORT_PATH_RE = /^\/review\/([^/]+)\/([^/]+)\/([1-9][0-9]*)\/?$/;
const GITHUB_ALIAS_PATH_RE = /^\/([^/]+)\/([^/]+)\/pull\/([1-9][0-9]*)\/?$/;
const LOCAL_PATH_RE = /^\/local(?:\/(.*))?$/;
const RESERVED_ALIAS_OWNERS = new Set(['api', 'auth', 'local', 'review']);

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function toGitHubRoute(owner: string, name: string, prNumber: string): ParsedReviewRoute {
  return { provider: 'github', repo: `${safeDecode(owner)}/${safeDecode(name)}`, refName: prNumber };
}

export function parseReviewRoute(pathname: string, search = ''): ParsedReviewRoute {
  const params = new URLSearchParams(search);
  const queryRepo = (params.get('repo') ?? '').trim();
  const queryRef = (params.get('ref') ?? '').trim();

  const ghMatch = REVIEW_PULL_PATH_RE.exec(pathname) ?? REVIEW_SHORT_PATH_RE.exec(pathname);
  if (ghMatch) return toGitHubRoute(ghMatch[1], ghMatch[2], ghMatch[3]);

  const localMatch = LOCAL_PATH_RE.exec(pathname);
  if (localMatch) {
    const rawRef = (localMatch[1] ?? '').replace(/\/+$/, '');
    const refName = rawRef ? safeDecode(rawRef) : queryRef;
    return { provider: 'local', repo: queryRepo, refName };
  }

  const aliasMatch = GITHUB_ALIAS_PATH_RE.exec(pathname);
  if (aliasMatch && !RESERVED_ALIAS_OWNERS.has(aliasMatch[1].toLowerCase())) {
    return toGitHubRoute(aliasMatch[1], aliasMatch[2], aliasMatch[3]);
  }

  const rawProvider = (params.get('provider') ?? '').trim().toLowerCase();
  const provider = rawProvider === 'local' || rawProvider === 'github' ? rawProvider : null;
  return { provider, repo: queryRepo, refName: queryRef };
}

export function buildReviewPath(provider: 'local' | 'github', repo: string, refName: string): string {
  if (provider === 'github') {
    const parts = repo.trim().split('/');
    const cleanRef = refName.trim().replace(/^#/, '').replace(/^pull\//, '');
    if (parts.length === 2 && parts[0] && parts[1] && /^[1-9][0-9]*$/.test(cleanRef)) {
      return `/review/${encodeURIComponent(parts[0])}/${encodeURIComponent(parts[1])}/pull/${cleanRef}`;
    }
  }
  if (provider === 'local' && refName.trim()) {
    const encodedRef = refName
      .trim()
      .split('/')
      .map((seg) => encodeURIComponent(seg))
      .join('/');
    return `/local/${encodedRef}`;
  }
  return '/';
}
