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

// AGENT_UNIT: Auto-registered POST /api/review/ask HTTP handler with strict per-user provider permission gate.
package server

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/model"
	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/providers"
	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/qa"
	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/registry"
)

const maxQARequestBytes = 256 << 10

type qaAskPayload struct {
	Provider  string `json:"provider"`
	Repo      string `json:"repo"`
	Ref       string `json:"ref"`
	Question  string `json:"question"`
	FocusPath string `json:"focus_path"`
	Selection string `json:"selection"`
}

func init() {
	registry.RegisterRoute("qa", func(mux *http.ServeMux) {
		mux.HandleFunc("POST /api/review/ask", handleReviewAsk)
	})
}

func handleReviewAsk(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	var payload qaAskPayload
	if err := json.NewDecoder(io.LimitReader(r.Body, maxQARequestBytes)).Decode(&payload); err != nil {
		writeQAError(w, http.StatusBadRequest, "invalid JSON request body")
		return
	}

	q := r.URL.Query()
	provider := strings.ToLower(qaFirstNonEmpty(payload.Provider, q.Get("provider")))
	if provider == "" {
		if IsLocalMode() {
			provider = modeLocal
		} else {
			provider = "github"
		}
	}
	repo := qaFirstNonEmpty(payload.Repo, q.Get("repo"))
	ref := qaFirstNonEmpty(payload.Ref, q.Get("ref"))
	question := strings.TrimSpace(payload.Question)
	if question == "" {
		writeQAError(w, http.StatusBadRequest, "question is required")
		return
	}

	// Strict permission gate: never expose local git in Hosted mode.
	if provider == modeLocal && !IsLocalMode() {
		writeQAError(w, http.StatusForbidden, "local provider is disabled in hosted mode")
		return
	}

	prov, ok := registry.ProviderByName(provider)
	if !ok {
		writeQAError(w, http.StatusBadRequest, "unknown review provider")
		return
	}

	// Every non-local provider needs an allowed session, then a token from the caller's bucket.
	token := ""
	if provider == modeLocal {
		repo = qaFirstNonEmpty(repo, LocalRepoPath())
	} else {
		sess, ok := requireAllowedSession(w, r, repo, writeQAError)
		if !ok || !allowQARequest(w, sess.Login) {
			return
		}
		token = sess.Token
	}

	// Strict permission gate: verify caller can read the target bundle BEFORE invoking the Q&A model.
	bundle, err := prov.GetBundle(r.Context(), token, repo, ref)
	if err != nil {
		status := qaProviderStatus(provider, err)
		msg := err.Error()
		if token != "" {
			msg = strings.ReplaceAll(msg, token, "[redacted]")
		}
		writeQAError(w, status, msg)
		return
	}

	qaReq := model.QARequest{
		Question:  question,
		FocusPath: strings.TrimSpace(payload.FocusPath),
		Selection: payload.Selection,
	}
	resp, err := qa.Ask(r.Context(), bundle, qaReq)
	if err != nil {
		writeQAError(w, http.StatusBadGateway, "qa responder failed")
		return
	}

	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(resp)
}

func qaProviderStatus(provider string, err error) int {
	switch code := providers.StatusCode(err); code {
	case http.StatusBadRequest, http.StatusUnauthorized, http.StatusForbidden, http.StatusNotFound, http.StatusUnprocessableEntity, http.StatusTooManyRequests:
		return code
	}
	if provider == modeLocal {
		return http.StatusBadRequest
	}
	return http.StatusBadGateway
}

func qaFirstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if s := strings.TrimSpace(v); s != "" {
			return s
		}
	}
	return ""
}

func writeQAError(w http.ResponseWriter, status int, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": msg})
}
