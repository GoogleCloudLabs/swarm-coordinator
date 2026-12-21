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

// AGENT_UNIT: Same-origin Link header pagination for GitHub API collection endpoints.
package providers

import (
	"context"
	"net/http"
	"net/url"
	"strings"
)

func fetchPaginated[T any](ctx context.Context, p *GitHubProvider, token, apiBase, firstURL string) ([]T, error) {
	var all []T
	visited := map[string]bool{}
	for nextURL, n := firstURL, 0; nextURL != "" && n < maxPaginationPages && !visited[nextURL]; n++ {
		visited[nextURL] = true
		var page []T
		headers, err := p.doJSON(ctx, token, http.MethodGet, nextURL, nil, &page)
		if err != nil {
			return nil, err
		}
		all = append(all, page...)
		if nextURL, err = nextSameOriginLink(headers.Get("Link"), apiBase); err != nil {
			return nil, err
		}
	}
	return all, nil
}

func nextSameOriginLink(linkHeader, apiBase string) (string, error) {
	baseParsed, err := url.Parse(apiBase)
	if linkHeader == "" || err != nil {
		return "", err
	}
	for _, part := range strings.Split(linkHeader, ",") {
		start, end := strings.IndexByte(part, '<'), strings.IndexByte(part, '>')
		if !strings.Contains(part, `rel="next"`) || start < 0 || end <= start+1 {
			continue
		}
		candidate := strings.TrimSpace(part[start+1 : end])
		if parsed, err := url.Parse(candidate); err != nil || !strings.EqualFold(parsed.Scheme, baseParsed.Scheme) || !strings.EqualFold(parsed.Host, baseParsed.Host) {
			return "", &HTTPError{StatusCode: http.StatusBadGateway, Message: "refused off-origin pagination link"}
		}
		return candidate, nil
	}
	return "", nil
}
