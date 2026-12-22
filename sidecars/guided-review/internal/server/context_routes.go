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

// AGENT_UNIT: Auto-registered /api/review/context route serving unmodified diff context lines in local mode.
package server

import (
	"cmp"
	"net/http"
	"strconv"
	"strings"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/providers"
	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/registry"
)

func init() {
	registry.RegisterRoute("context", func(mux *http.ServeMux) {
		mux.HandleFunc("GET /api/review/context", handleGetFileContext)
	})
}

func handleGetFileContext(w http.ResponseWriter, r *http.Request) {
	if !IsLocalMode() {
		writeReviewError(w, http.StatusNotImplemented, "context expansion is only available in local mode")
		return
	}
	q := r.URL.Query()
	startLine, errStart := strconv.Atoi(strings.TrimSpace(q.Get("start")))
	endLine, errEnd := strconv.Atoi(strings.TrimSpace(q.Get("end")))
	if errStart != nil || errEnd != nil || startLine < 1 || endLine < startLine {
		writeReviewError(w, http.StatusBadRequest, "invalid start/end line parameters")
		return
	}
	repo := cmp.Or(strings.TrimSpace(q.Get("repo")), LocalRepoPath())
	ref := strings.TrimSpace(q.Get("ref"))
	filePath := strings.TrimSpace(q.Get("path"))
	lines, err := providers.ReadLocalFileContext(r.Context(), repo, ref, filePath, startLine, endLine)
	if err != nil {
		writeProviderError(w, err, "")
		return
	}
	writeReviewJSON(w, http.StatusOK, map[string]any{
		"path":  filePath,
		"start": startLine,
		"lines": lines,
	})
}
