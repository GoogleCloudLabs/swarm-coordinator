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

// AGENT_UNIT: Hosted-mode allowlist parsing, normalization, and user/org/repo matching.
package server

import (
	"slices"
	"strconv"
	"strings"
)

const defaultQARateLimitPerMin = 20

// parseAccessList splits a comma-separated env value into normalized entries.
func parseAccessList(raw string) []string {
	return normalizeAccessList(strings.Split(raw, ","))
}

// normalizeAccessList trims and lowercases entries and drops blanks; nil means unrestricted.
func normalizeAccessList(in []string) []string {
	var out []string
	for _, v := range in {
		if s := strings.ToLower(strings.TrimSpace(v)); s != "" && !slices.Contains(out, s) {
			out = append(out, s)
		}
	}
	return out
}

// parseQARateLimit reads QA_RATE_LIMIT_PER_MIN; anything but a positive integer yields the default.
func parseQARateLimit(raw string) int {
	n, err := strconv.Atoi(strings.TrimSpace(raw))
	if err != nil || n <= 0 {
		return defaultQARateLimitPerMin
	}
	return n
}

// normalizeAccessConfig is the single normalizer every config path goes through.
func normalizeAccessConfig(cfg OAuthConfig) OAuthConfig {
	cfg.AllowedGitHubUsers = normalizeAccessList(cfg.AllowedGitHubUsers)
	cfg.AllowedGitHubOrgs = normalizeAccessList(cfg.AllowedGitHubOrgs)
	cfg.AllowedRepos = normalizeAccessList(cfg.AllowedRepos)
	if cfg.QARateLimitPerMin <= 0 {
		cfg.QARateLimitPerMin = defaultQARateLimitPerMin
	}
	return cfg
}

// userAllowed reports whether sess passes the user/org allowlists (a union of both lists).
func (c OAuthConfig) userAllowed(sess SessionData) bool {
	if len(c.AllowedGitHubUsers) == 0 && len(c.AllowedGitHubOrgs) == 0 {
		return true
	}
	if slices.Contains(c.AllowedGitHubUsers, strings.ToLower(strings.TrimSpace(sess.Login))) {
		return true
	}
	return len(matchedOrgs(c.AllowedGitHubOrgs, sess.Orgs)) > 0
}

// matchedOrgs returns the members of orgs that appear in allowed, compared case-insensitively.
func matchedOrgs(allowed, orgs []string) []string {
	var out []string
	for _, o := range normalizeAccessList(orgs) {
		if slices.Contains(allowed, o) {
			out = append(out, o)
		}
	}
	return out
}

// repoAllowed reports whether repo matches an owner/repo or owner/* allowlist entry.
// Malformed repos and malformed entries never match, so a bad value fails closed.
func (c OAuthConfig) repoAllowed(repo string) bool {
	if len(c.AllowedRepos) == 0 {
		return true
	}
	owner, name, ok := splitOwnerRepo(strings.ToLower(strings.TrimSpace(repo)))
	if !ok || name == "*" {
		return false
	}
	for _, pattern := range c.AllowedRepos {
		pOwner, pName, ok := splitOwnerRepo(pattern)
		if ok && pOwner == owner && (pName == "*" || pName == name) {
			return true
		}
	}
	return false
}

func splitOwnerRepo(s string) (string, string, bool) {
	owner, name, ok := strings.Cut(s, "/")
	if !ok || owner == "" || name == "" || owner == "*" || strings.Contains(name, "/") {
		return "", "", false
	}
	return owner, name, true
}
