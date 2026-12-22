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

// AGENT_UNIT: Deterministic offline Q&A responder fallback when GEMINI_API_KEY is unset.
package qa

import (
	"context"
	"fmt"
	"strings"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/model"
)

// OfflineResponder provides a deterministic grounded Q&A fallback when GEMINI_API_KEY is unset.
type OfflineResponder struct{}

// Ask returns a deterministic grounded answer derived from bundle and req.
func (OfflineResponder) Ask(_ context.Context, _ string, req model.QARequest, bundle model.ReviewBundle) (model.QAResponse, error) {
	ordered, q := prioritizeFiles(bundle.Files, req.FocusPath, req.Question), truncateUTF8(strings.TrimSpace(req.Question), 120)
	answer, draft := "Offline grounded summary", "Please clarify: "+q
	if title := strings.TrimSpace(bundle.Title); title != "" {
		answer += fmt.Sprintf(" for %q", title)
	}
	var cites []model.QACitation
	if len(ordered) > 0 {
		f, p := ordered[0], normalizePath(ordered[0].Path)
		s, e := extractPatchLineRange(f.Patch)
		cites = []model.QACitation{{Path: p, StartLine: s, EndLine: e}}
		answer += fmt.Sprintf(": primary relevant file is %s:%d-%d (%s, +%d/-%d).", p, s, e, f.Tier, f.Additions, f.Deletions)
		draft = fmt.Sprintf("Please verify %s:%d-%d regarding: %s", p, s, e, q)
	} else {
		answer += ": no changed files found in this review bundle."
	}
	if sum := strings.TrimSpace(bundle.Summary); sum != "" {
		answer += " PR summary: " + truncateUTF8(sum, 200)
	}
	out := model.QAResponse{Answer: answer, Citations: cites, DraftComment: draft}
	return out, nil
}
