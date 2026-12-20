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

// AGENT_UNIT: GitHub provider HTTP error types, API base config, and repo/PR ref validation.
package providers

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
)

const (
	defaultGitHubAPIBase = "https://api.github.com"
	maxErrorBodyBytes    = 64 << 10
)

var (
	apiBaseMu       sync.RWMutex
	apiBaseOverride string
)

// HTTPError represents an HTTP status error returned by or before calling GitHub APIs.
type HTTPError struct {
	StatusCode int
	Message    string
}

// Error implements the error interface without exposing caller credentials.
func (e *HTTPError) Error() string {
	if e == nil {
		return ""
	}
	if e.Message == "" {
		return fmt.Sprintf("github http %d", e.StatusCode)
	}
	return fmt.Sprintf("github http %d: %s", e.StatusCode, e.Message)
}

// StatusCode returns the HTTP status code wrapped in err, or 0 if none.
func StatusCode(err error) int {
	var he *HTTPError
	if errors.As(err, &he) && he != nil {
		return he.StatusCode
	}
	return 0
}

// SetGitHubAPIBase sets the GitHub REST API base URL; empty resets to env defaults.
func SetGitHubAPIBase(base string) {
	cleaned := strings.TrimRight(strings.TrimSpace(base), "/")
	apiBaseMu.Lock()
	apiBaseOverride = cleaned
	apiBaseMu.Unlock()
}

func getGitHubAPIBase() string {
	apiBaseMu.RLock()
	override := apiBaseOverride
	apiBaseMu.RUnlock()
	if override != "" {
		return override
	}
	if envBase := strings.TrimRight(strings.TrimSpace(os.Getenv("GITHUB_API_BASE")), "/"); envBase != "" {
		return envBase
	}
	host := strings.TrimRight(strings.TrimSpace(os.Getenv("GITHUB_HOST")), "/")
	lower := strings.ToLower(host)
	if host == "" || lower == "https://github.com" || lower == "http://github.com" || lower == "github.com" {
		return defaultGitHubAPIBase
	}
	if !strings.HasPrefix(lower, "http://") && !strings.HasPrefix(lower, "https://") {
		host = "https://" + host
	}
	return host + "/api/v3"
}

func requireToken(token string) (string, error) {
	trimmed := strings.TrimSpace(token)
	if trimmed == "" {
		return "", &HTTPError{StatusCode: http.StatusUnauthorized, Message: "authentication required"}
	}
	if strings.ContainsAny(trimmed, "\r\n") {
		return "", &HTTPError{StatusCode: http.StatusUnauthorized, Message: "invalid authentication token"}
	}
	return trimmed, nil
}

func parseRepoRef(repo, ref string) (string, string, int, error) {
	owner, name, ok := strings.Cut(strings.TrimSpace(repo), "/")
	if !ok || !isSafeRepoSegment(owner) || !isSafeRepoSegment(name) {
		return "", "", 0, &HTTPError{StatusCode: http.StatusBadRequest, Message: "invalid repository format; expected owner/repo"}
	}
	raw := strings.TrimPrefix(strings.TrimPrefix(strings.TrimSpace(ref), "pull/"), "#")
	prNum, err := strconv.Atoi(raw)
	if err != nil || prNum <= 0 || strings.TrimLeft(raw, "0123456789") != "" {
		return "", "", 0, &HTTPError{StatusCode: http.StatusBadRequest, Message: "invalid pull request ref"}
	}
	return owner, name, prNum, nil
}

func isSafeRepoSegment(seg string) bool {
	if seg == "" || seg == "." || seg == ".." {
		return false
	}
	for i := 0; i < len(seg); i++ {
		c := seg[i]
		ok := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.'
		if !ok {
			return false
		}
	}
	return true
}

func parseGitHubError(resp *http.Response, token string) error {
	body, _ := io.ReadAll(io.LimitReader(resp.Body, maxErrorBodyBytes))
	var payload struct {
		Message string `json:"message"`
	}
	msg := ""
	if json.Unmarshal(body, &payload) == nil {
		msg = strings.TrimSpace(payload.Message)
	}
	if msg == "" {
		msg = http.StatusText(resp.StatusCode)
	}
	if token != "" {
		msg = strings.ReplaceAll(msg, token, "[redacted]")
	}
	return &HTTPError{StatusCode: resp.StatusCode, Message: msg}
}
