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

// AGENT_UNIT: Auto-registered static SPA server with index.html fallback and path traversal protection.
package server

import (
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/registry"
)

const defaultDistDir = "frontend/dist"

var (
	distDirMu       sync.RWMutex
	distDirOverride string
)

func init() {
	registry.RegisterRoute("static_spa", func(mux *http.ServeMux) { mux.HandleFunc("GET /", handleStaticSPA) })
}

// SetDistDir overrides the static asset directory; empty resets to GUIDED_REVIEW_DIST_DIR or frontend/dist.
func SetDistDir(dir string) {
	distDirMu.Lock()
	distDirOverride = strings.TrimSpace(dir)
	distDirMu.Unlock()
}

func getDistDir() string {
	distDirMu.RLock()
	override := distDirOverride
	distDirMu.RUnlock()
	if override != "" {
		return override
	}
	if envDir := strings.TrimSpace(os.Getenv("GUIDED_REVIEW_DIST_DIR")); envDir != "" {
		return envDir
	}
	return defaultDistDir
}

func handleStaticSPA(w http.ResponseWriter, r *http.Request) {
	if isReservedPrefix(r.URL.Path) {
		writeReviewError(w, http.StatusNotFound, "not found")
		return
	}
	forceIndex := isGitHubPRPathAlias(r.URL.Path)
	if hasPathTraversal(r.URL.Path, r.URL.RawPath) || (!serveDiskSPA(w, r, forceIndex) && !serveEmbeddedSPA(w, r, forceIndex)) {
		http.NotFound(w, r)
	}
}

func serveDiskSPA(w http.ResponseWriter, r *http.Request, forceIndex bool) bool {
	absDist, err := resolveDistRoot(getDistDir())
	if err != nil {
		return false
	}
	realIndex, ok := resolveDiskFile(absDist, "index.html")
	if !ok {
		return false
	}
	cleanRel := strings.TrimPrefix(filepath.Clean("/"+r.URL.Path), "/")
	if !forceIndex && cleanRel != "" && cleanRel != "." && cleanRel != "index.html" {
		candidate := filepath.Join(absDist, filepath.FromSlash(cleanRel))
		if !isWithinDir(absDist, candidate) {
			http.NotFound(w, r)
			return true
		}
		if _, err := os.Lstat(candidate); err == nil {
			realTarget, err := filepath.EvalSymlinks(candidate)
			if err != nil || !isWithinDir(absDist, realTarget) {
				http.NotFound(w, r)
				return true
			}
			if info, err := os.Stat(realTarget); err == nil && !info.IsDir() && realTarget != realIndex {
				serveWithNoSniff(w, r, realTarget)
				return true
			}
		}
	}
	serveDiskIndex(w, r, realIndex)
	return true
}

func serveWithNoSniff(w http.ResponseWriter, r *http.Request, path string) {
	w.Header().Set("X-Content-Type-Options", "nosniff")
	http.ServeFile(w, r, path)
}

func resolveDiskFile(absDist, rel string) (string, bool) {
	realPath, err := filepath.EvalSymlinks(filepath.Join(absDist, rel))
	if err != nil || !isWithinDir(absDist, realPath) {
		return "", false
	}
	info, err := os.Stat(realPath)
	return realPath, err == nil && !info.IsDir()
}

func resolveDistRoot(dir string) (string, error) {
	absDist, err := filepath.Abs(dir)
	if err != nil {
		return "", err
	}
	if resolved, err := filepath.EvalSymlinks(absDist); err == nil {
		return resolved, nil
	}
	return absDist, nil
}

func isReservedPrefix(p string) bool {
	return p == "/api" || strings.HasPrefix(p, "/api/") || p == "/auth" || strings.HasPrefix(p, "/auth/")
}

func hasPathTraversal(path, rawPath string) bool {
	if strings.ContainsRune(path, '\x00') || strings.ContainsRune(rawPath, '\x00') ||
		strings.Contains(path, "\\") || strings.Contains(strings.ToLower(rawPath), "%5c") {
		return true
	}
	for _, seg := range strings.Split(strings.ToLower(path+"/"+rawPath), "/") {
		if seg == ".." || seg == "%2e%2e" || seg == ".%2e" || seg == "%2e." {
			return true
		}
	}
	return false
}

func isWithinDir(base, target string) bool {
	rel, err := filepath.Rel(base, target)
	if err != nil {
		return false
	}
	return rel == "." || (rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)))
}
