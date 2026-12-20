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

// AGENT_UNIT: Path pattern matchers and classification predicates for Focus Code risk tiering.
package classifier

import (
	"path"
	"strings"
	"unicode"
)

var (
	generatedOrLockfilePatterns = []string{
		"**/uv.lock", "**/poetry.lock", "**/package-lock.json", "**/pnpm-lock.yaml",
		"**/yarn.lock", "**/Cargo.lock", "**/go.sum", "**/Gemfile.lock", "**/composer.lock",
		"**/*.min.js", "**/*.min.css", "**/generated/**", "**/*_pb2.py", "**/*.pb.go",
		"**/*.snap", "**/*.golden", "**/*_generated.*", "**/*.gen.go",
	}
	testPathPatterns = []string{
		"**/*_test.go", "**/*.test.*", "**/*.spec.*", "**/test_*.*", "**/*_test.*",
		"**/conftest.py", "**/*_fixture.*", "**/*.fixture.*", "**/tests/**", "**/test/**",
		"**/__tests__/**", "**/__mocks__/**", "**/fixtures/**", "**/__fixtures__/**", "**/testdata/**",
	}
	builtInSensitivePatterns = []string{
		"**/auth/**", "**/rbac/**", "**/permissions/**", "**/*auth*", "**/*acl*",
		"**/secrets/**", "**/*secret*", "**/*credential*", "**/*token*", "**/*.pem", "**/*.key",
		"**/migrations/**", "**/schema/**", "**/*.sql", "**/ddl/**",
		".github/workflows/**", ".gitlab-ci.yml", "Jenkinsfile", ".circleci/**",
		"**/terraform/**", "**/*.tf", "**/*.tfvars", "**/k8s/**", "**/helm/**",
		"Dockerfile*", "**/Dockerfile*", "docker-compose*.yml",
		".agents/coordinator/**", ".githooks/**", "scripts/check.sh",
	}
	styleAssetExts = map[string]bool{
		".css": true, ".scss": true, ".sass": true, ".less": true, ".styl": true,
		".svg": true, ".png": true, ".jpg": true, ".jpeg": true, ".webp": true,
		".gif": true, ".ico": true, ".ttf": true, ".eot": true, ".otf": true,
	}
	sourceExts = map[string]bool{
		".go": true, ".py": true, ".js": true, ".mjs": true, ".cjs": true, ".jsx": true,
		".ts": true, ".tsx": true, ".vue": true, ".svelte": true, ".rs": true, ".rb": true,
		".java": true, ".kt": true, ".c": true, ".cc": true, ".cpp": true, ".h": true,
		".hpp": true, ".cs": true, ".php": true, ".swift": true, ".scala": true,
		".sh": true, ".bash": true, ".sql": true,
	}
	concurrencyTokens = map[string]bool{
		"lock": true, "locks": true, "locking": true, "mutex": true, "mutexes": true,
		"thread": true, "threads": true, "threading": true, "async": true, "asyncio": true,
		"queue": true, "queues": true, "atomic": true, "atomics": true, "concurrency": true,
		"concurrent": true, "semaphore": true, "semaphores": true, "race": true, "races": true,
		"websocket": true, "websockets": true, "socket": true, "sockets": true,
	}
	stateTransitionTokens = map[string]bool{
		"transition": true, "transitions": true, "statemachine": true, "fsm": true,
	}
)

func normalizePath(raw string) string {
	p := strings.TrimSpace(strings.ReplaceAll(raw, "\\", "/"))
	for strings.HasPrefix(p, "./") {
		p = strings.TrimPrefix(p, "./")
	}
	if p == "" {
		return ""
	}
	if cleaned := path.Clean(p); cleaned != "." {
		return strings.TrimPrefix(cleaned, "/")
	}
	return ""
}

func matchPathPattern(pattern, target string) bool {
	pat, tgt := strings.ToLower(normalizePath(pattern)), strings.ToLower(normalizePath(target))
	if pat == "" || tgt == "" {
		return false
	}
	patSegs, pathSegs := strings.Split(pat, "/"), strings.Split(tgt, "/")
	dp := make([]bool, len(pathSegs)+1)
	dp[0] = true
	for _, seg := range patSegs {
		next := make([]bool, len(pathSegs)+1)
		if seg == "**" {
			for j := 0; j <= len(pathSegs); j++ {
				next[j] = dp[j] || (j > 0 && next[j-1])
			}
		} else {
			for j := 1; j <= len(pathSegs); j++ {
				if dp[j-1] {
					ok, err := path.Match(seg, pathSegs[j-1])
					next[j] = err == nil && ok
				}
			}
		}
		dp = next
	}
	return dp[len(pathSegs)]
}

func matchAnyPattern(target string, patterns []string) bool {
	for _, pattern := range patterns {
		if matchPathPattern(pattern, target) {
			return true
		}
	}
	return false
}

func pathTokens(p string) map[string]bool {
	tokens := make(map[string]bool)
	var cur []rune
	var prev rune
	flush := func() {
		if len(cur) > 0 {
			tokens[strings.ToLower(string(cur))] = true
			cur = cur[:0]
		}
	}
	for _, r := range p {
		if !unicode.IsLetter(r) && !unicode.IsDigit(r) {
			flush()
			prev = 0
			continue
		}
		if unicode.IsUpper(r) && (unicode.IsLower(prev) || unicode.IsDigit(prev)) {
			flush()
		}
		cur = append(cur, r)
		prev = r
	}
	flush()
	return tokens
}

func hasToken(tokens, set map[string]bool) bool {
	for tok := range tokens {
		if set[tok] {
			return true
		}
	}
	return false
}

func isGeneratedOrLockfile(p string) bool  { return matchAnyPattern(p, generatedOrLockfilePatterns) }
func isTestPath(p string) bool             { return matchAnyPattern(p, testPathPatterns) }
func isBuiltInSensitivePath(p string) bool { return matchAnyPattern(p, builtInSensitivePatterns) }
func isSourceFile(p string) bool           { return sourceExts[strings.ToLower(path.Ext(p))] }

func isStyleOrAsset(p string) bool {
	ext := strings.ToLower(path.Ext(p))
	return styleAssetExts[ext] || strings.HasPrefix(ext, ".woff")
}
