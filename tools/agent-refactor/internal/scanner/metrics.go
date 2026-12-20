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

// AGENT_UNIT: File language classification, test-file detection, and skip/lockfile filtering.
package scanner

import (
	"path"
	"path/filepath"
	"slices"
	"strings"
)

var (
	langByExt = map[string]string{
		".go": "go", ".py": "python", ".ts": "typescript", ".tsx": "typescript",
		".js": "javascript", ".jsx": "javascript", ".swift": "swift", ".css": "css",
	}
	skippedDirs = map[string]bool{
		"node_modules": true, ".venv": true, "dist": true, "build": true, ".git": true,
	}
	lockfileNames = map[string]bool{
		"package-lock.json": true, "yarn.lock": true, "pnpm-lock.yaml": true, "go.sum": true,
		"Cargo.lock": true, "poetry.lock": true, "uv.lock": true, "Gemfile.lock": true,
		"composer.lock": true, "Podfile.lock": true, "Package.resolved": true,
	}
)

// ClassifyLanguage returns the canonical language name for a supported source file path, or "".
func ClassifyLanguage(relPath string) string {
	return langByExt[strings.ToLower(path.Ext(filepath.ToSlash(relPath)))]
}

// IsTestFile reports whether relPath matches language-specific test file or directory conventions.
func IsTestFile(relPath string) bool {
	p := filepath.ToSlash(relPath)
	base := path.Base(p)
	segs := strings.Split(path.Dir(p), "/")
	switch strings.ToLower(path.Ext(base)) {
	case ".go":
		return strings.HasSuffix(base, "_test.go")
	case ".py":
		return strings.HasPrefix(base, "test_") || strings.HasSuffix(base, "_test.py") || slices.Contains(segs, "tests")
	case ".ts", ".tsx", ".js", ".jsx":
		return strings.Contains(base, ".test.") || strings.Contains(base, ".spec.")
	case ".swift":
		return strings.HasSuffix(base, "Tests.swift") || slices.Contains(segs, "Tests")
	default:
		return false
	}
}

func isSkippedPath(rel string) bool {
	for _, seg := range strings.Split(path.Dir(filepath.ToSlash(rel)), "/") {
		if skippedDirs[seg] {
			return true
		}
	}
	return false
}

func isLockfile(rel string) bool {
	base := path.Base(filepath.ToSlash(rel))
	return lockfileNames[base] || strings.HasSuffix(base, ".lock")
}
