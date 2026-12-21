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

// AGENT_UNIT: Embedded frontend dist filesystem fallback with thread-safe test override and SPA serving.
package server

import (
	"io/fs"
	"net/http"
	"path"
	"strings"
	"sync"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/frontend"
)

var (
	embeddedFSMu       sync.RWMutex
	embeddedFSOverride fs.FS
)

// SetEmbeddedDistFS overrides the embedded SPA filesystem (pass nil to reset to frontend.DistFS).
func SetEmbeddedDistFS(fsys fs.FS) {
	embeddedFSMu.Lock()
	embeddedFSOverride = fsys
	embeddedFSMu.Unlock()
}

func getEmbeddedDistFS() (fs.FS, bool) {
	embeddedFSMu.RLock()
	override := embeddedFSOverride
	embeddedFSMu.RUnlock()
	if override != nil {
		return override, embeddedHasIndex(override)
	}
	sub, err := fs.Sub(frontend.DistFS, "dist")
	if err != nil {
		return nil, false
	}
	return sub, embeddedHasIndex(sub)
}

func embeddedHasIndex(fsys fs.FS) bool {
	if fsys == nil {
		return false
	}
	info, err := fs.Stat(fsys, "index.html")
	return err == nil && !info.IsDir()
}

// isGitHubPRPathAlias reports whether p matches /<owner>/<repo>/pull/<number> (excluding reserved prefixes).
func isGitHubPRPathAlias(p string) bool {
	parts := strings.Split(strings.Trim(p, "/"), "/")
	if len(parts) != 4 || parts[2] != "pull" {
		return false
	}
	owner, repo, num := parts[0], parts[1], parts[3]
	if owner == "" || repo == "" || num == "" || owner == "api" || owner == "auth" || owner == "local" || owner == "review" {
		return false
	}
	for i := 0; i < len(num); i++ {
		if num[i] < '0' || num[i] > '9' || (i == 0 && num[i] == '0') {
			return false
		}
	}
	return true
}

func serveEmbeddedSPA(w http.ResponseWriter, r *http.Request, forceIndex bool) bool {
	fsys, ok := getEmbeddedDistFS()
	if !ok {
		return false
	}
	cleanRel := strings.TrimPrefix(path.Clean("/"+r.URL.Path), "/")
	if !forceIndex && cleanRel != "" && cleanRel != "." && fs.ValidPath(cleanRel) {
		if info, err := fs.Stat(fsys, cleanRel); err == nil && !info.IsDir() {
			w.Header().Set("X-Content-Type-Options", "nosniff")
			http.ServeFileFS(w, r, fsys, cleanRel)
			return true
		}
	}
	w.Header().Set("X-Content-Type-Options", "nosniff")
	http.ServeFileFS(w, r, fsys, "index.html")
	return true
}
