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

// AGENT_UNIT: Ask Agent request guards (ASK_AGENT_ENABLED kill switch, question length cap) and JSON error helpers.
package server

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"unicode/utf8"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/qa"
)

// maxQuestionChars caps Ask Agent questions (in characters, after trimming) before any provider or model call.
const maxQuestionChars = 2000

// rejectDisabledAsk writes 403 and returns true when ASK_AGENT_ENABLED turns Ask Agent off.
func rejectDisabledAsk(w http.ResponseWriter) bool {
	if qa.AskAgentEnabled() {
		return false
	}
	writeQAError(w, http.StatusForbidden, qa.ErrAskAgentDisabled.Error())
	return true
}

// validateQuestion trims raw and writes 400 when it is empty or longer than maxQuestionChars.
func validateQuestion(w http.ResponseWriter, raw string) (string, bool) {
	question := strings.TrimSpace(raw)
	switch {
	case question == "":
		writeQAError(w, http.StatusBadRequest, "question is required")
		return "", false
	case utf8.RuneCountInString(question) > maxQuestionChars:
		writeQAError(w, http.StatusBadRequest, fmt.Sprintf("question exceeds %d characters", maxQuestionChars))
		return "", false
	}
	return question, true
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
