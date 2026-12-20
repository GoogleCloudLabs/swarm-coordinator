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

// AGENT_UNIT: Hosted GitHub ReviewProvider with strict per-user OAuth token requests and pagination.
package providers

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/model"
	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/registry"
)

const (
	maxResponseBytes   = 16 << 20
	maxPaginationPages = 50
)

var defaultGitHubHTTPClient = &http.Client{Timeout: 30 * time.Second}

func init() { registry.RegisterProvider(NewGitHubProvider(nil)) }

// GitHubProvider implements model.ReviewProvider using per-user GitHub OAuth tokens.
type GitHubProvider struct {
	httpClient *http.Client
}

// NewGitHubProvider constructs a GitHubProvider with an optional custom http.Client.
func NewGitHubProvider(client *http.Client) *GitHubProvider {
	return &GitHubProvider{httpClient: client}
}

// Name returns the registered provider name ("github").
func (p *GitHubProvider) Name() string { return "github" }

func (p *GitHubProvider) client() *http.Client {
	if p != nil && p.httpClient != nil {
		return p.httpClient
	}
	return defaultGitHubHTTPClient
}

// GetBundle fetches and classifies a GitHub pull request using the caller's OAuth token.
func (p *GitHubProvider) GetBundle(ctx context.Context, token, repo, ref string) (model.ReviewBundle, error) {
	tok, err := requireToken(token)
	if err != nil {
		return model.ReviewBundle{}, err
	}
	owner, name, prNum, err := parseRepoRef(repo, ref)
	if err != nil {
		return model.ReviewBundle{}, err
	}
	base := getGitHubAPIBase()
	prefix := fmt.Sprintf("%s/repos/%s/%s", base, owner, name)
	var pr ghPullRequest
	if _, err := p.doJSON(ctx, tok, http.MethodGet, fmt.Sprintf("%s/pulls/%d", prefix, prNum), nil, &pr); err != nil {
		return model.ReviewBundle{}, err
	}
	files, err := fetchPaginated[ghPullFile](ctx, p, tok, base, fmt.Sprintf("%s/pulls/%d/files?per_page=100", prefix, prNum))
	if err != nil {
		return model.ReviewBundle{}, err
	}
	comments, err := fetchPaginated[ghIssueComment](ctx, p, tok, base, fmt.Sprintf("%s/issues/%d/comments?per_page=100", prefix, prNum))
	if err != nil {
		return model.ReviewBundle{}, err
	}
	return buildGitHubBundle(owner+"/"+name, pr, files, comments), nil
}

func (p *GitHubProvider) doJSON(ctx context.Context, token, method, rawURL string, payload, out any) (http.Header, error) {
	var bodyReader io.Reader
	if payload != nil {
		encoded, err := json.Marshal(payload)
		if err != nil {
			return nil, fmt.Errorf("encode request: %w", err)
		}
		bodyReader = bytes.NewReader(encoded)
	}
	req, err := http.NewRequestWithContext(ctx, method, rawURL, bodyReader)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("X-GitHub-Api-Version", "2022-11-28")
	req.Header.Set("User-Agent", "guided-pr-review")
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := p.client().Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, parseGitHubError(resp, token)
	}
	if out != nil {
		if err := json.NewDecoder(io.LimitReader(resp.Body, maxResponseBytes)).Decode(out); err != nil {
			return nil, fmt.Errorf("decode github response: %w", err)
		}
	}
	return resp.Header, nil
}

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
		parsed, err := url.Parse(candidate)
		if err != nil || !strings.EqualFold(parsed.Scheme, baseParsed.Scheme) || !strings.EqualFold(parsed.Host, baseParsed.Host) {
			return "", &HTTPError{StatusCode: http.StatusBadGateway, Message: "refused off-origin pagination link"}
		}
		return candidate, nil
	}
	return "", nil
}
