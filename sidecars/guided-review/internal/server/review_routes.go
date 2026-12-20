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

// AGENT_UNIT: Auto-registered review API routes (/api/review, /api/review/submit, /api/heads) with per-user auth isolation.
package server

import (
	"cmp"
	"encoding/json"
	"io"
	"net/http"
	"strings"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/model"
	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/providers"
	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/registry"
)

const maxReviewSubmitBytes = 1 << 20

type submitReviewRequest struct {
	Provider string                `json:"provider"`
	Repo     string                `json:"repo"`
	Ref      string                `json:"ref"`
	Action   string                `json:"action"`
	Summary  string                `json:"summary"`
	Comments []model.ReviewComment `json:"comments"`
}

func init() {
	registry.RegisterRoute("review", func(mux *http.ServeMux) {
		mux.HandleFunc("GET /api/review", handleGetReview)
		mux.HandleFunc("POST /api/review/submit", handleSubmitReview)
		mux.HandleFunc("GET /api/heads", handleGetHeads)
	})
}

func handleGetReview(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	prov, token, repo, ok := resolveProviderAccess(w, r, q.Get("provider"), q.Get("repo"))
	if !ok {
		return
	}
	bundle, err := prov.GetBundle(r.Context(), token, repo, strings.TrimSpace(q.Get("ref")))
	if err != nil {
		writeProviderError(w, err, token)
		return
	}
	writeReviewJSON(w, http.StatusOK, bundle)
}

func handleSubmitReview(w http.ResponseWriter, r *http.Request) {
	var req submitReviewRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, maxReviewSubmitBytes)).Decode(&req); err != nil {
		writeReviewError(w, http.StatusBadRequest, "invalid JSON request body")
		return
	}
	q := r.URL.Query()
	rawProv := cmp.Or(strings.TrimSpace(req.Provider), strings.TrimSpace(q.Get("provider")))
	rawRepo := cmp.Or(strings.TrimSpace(req.Repo), strings.TrimSpace(q.Get("repo")))
	prov, token, repo, ok := resolveProviderAccess(w, r, rawProv, rawRepo)
	if !ok {
		return
	}
	action := strings.ToLower(strings.TrimSpace(req.Action))
	if action != "approve" && action != "request_changes" && action != "comment" && action != "request_fixes" {
		writeReviewError(w, http.StatusBadRequest, "invalid action; expected approve, request_changes, comment, or request_fixes")
		return
	}
	ref := cmp.Or(strings.TrimSpace(req.Ref), strings.TrimSpace(q.Get("ref")))
	decision := model.ReviewDecision{Action: action, Summary: req.Summary, Comments: req.Comments}
	if err := prov.SubmitDecision(r.Context(), token, repo, ref, decision); err != nil {
		writeProviderError(w, err, token)
		return
	}
	writeReviewJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func handleGetHeads(w http.ResponseWriter, r *http.Request) {
	if !IsLocalMode() {
		writeReviewError(w, http.StatusForbidden, "heads endpoint is only available in local mode")
		return
	}
	repo := cmp.Or(strings.TrimSpace(r.URL.Query().Get("repo")), LocalRepoPath())
	heads, err := providers.ListLocalHeads(r.Context(), repo)
	if err != nil {
		writeProviderError(w, err, "")
		return
	}
	if heads == nil {
		heads = []string{}
	}
	writeReviewJSON(w, http.StatusOK, map[string]any{"heads": heads, "default_base": "main", "repo": repo})
}

func resolveProviderAccess(w http.ResponseWriter, r *http.Request, rawProvider, rawRepo string) (model.ReviewProvider, string, string, bool) {
	provider := strings.ToLower(strings.TrimSpace(rawProvider))
	if provider == "" {
		provider = "github"
		if IsLocalMode() {
			provider = "local"
		}
	}
	if provider == "local" && !IsLocalMode() {
		writeReviewError(w, http.StatusForbidden, "local provider is disabled in hosted mode")
		return nil, "", "", false
	}
	prov, ok := registry.ProviderByName(provider)
	if !ok {
		writeReviewError(w, http.StatusBadRequest, "unsupported provider")
		return nil, "", "", false
	}
	repo := strings.TrimSpace(rawRepo)
	if provider == "local" {
		return prov, "", cmp.Or(repo, LocalRepoPath()), true
	}
	if sess, ok := ReadSessionFromRequest(r); ok && strings.TrimSpace(sess.Token) != "" {
		return prov, sess.Token, repo, true
	}
	writeReviewError(w, http.StatusUnauthorized, "authentication required")
	return nil, "", "", false
}

func writeProviderError(w http.ResponseWriter, err error, token string) {
	code := providers.StatusCode(err)
	if code <= 0 {
		code = http.StatusInternalServerError
		if strings.Contains(strings.ToLower(err.Error()), "invalid") {
			code = http.StatusBadRequest
		}
	}
	msg := strings.TrimSpace(err.Error())
	if token != "" {
		msg = strings.ReplaceAll(msg, token, "[redacted]")
	}
	writeReviewError(w, code, cmp.Or(msg, http.StatusText(code)))
}

func writeReviewError(w http.ResponseWriter, status int, msg string) {
	writeReviewJSON(w, status, map[string]string{"error": msg})
}

func writeReviewJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
