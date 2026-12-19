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

func serveEmbeddedSPA(w http.ResponseWriter, r *http.Request) bool {
	fsys, ok := getEmbeddedDistFS()
	if !ok {
		return false
	}
	cleanRel := strings.TrimPrefix(path.Clean("/"+r.URL.Path), "/")
	if cleanRel != "" && cleanRel != "." && fs.ValidPath(cleanRel) {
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
