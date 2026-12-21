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

package providers

import (
	"strings"
	"testing"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/model"
)

// Issue #220 AC5: the fallback focus guide uses plain labels, not "Step N" prefixes or raw action tokens.
func TestBuildFallbackGuideUsesPlainLabels(t *testing.T) {
	br := model.LineBreakdown{TestAdded: 12, TestDeleted: 3}
	cases := []struct {
		name     string
		mustRead []string
	}{
		{name: "with must-read files", mustRead: []string{"internal/auth/session.go", "internal/auth/token.go"}},
		{name: "without must-read files", mustRead: nil},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			guide := buildFallbackGuide("feat/x", tc.mustRead, 5, map[string]bool{"internal/auth": true}, br, 2)
			if len(guide) != 4 {
				t.Fatalf("guide has %d items, want 4: %q", len(guide), guide)
			}
			wantPrefixes := []string{"Must Read: ", "Core logic: ", "Tests and findings: ", "Sign-off: "}
			for i, item := range guide {
				if strings.HasPrefix(item, "Step ") {
					t.Errorf("item %d keeps a step number: %q", i, item)
				}
				if strings.Contains(item, "request_changes") {
					t.Errorf("item %d shows the raw request_changes token: %q", i, item)
				}
				if !strings.HasPrefix(item, wantPrefixes[i]) {
					t.Errorf("item %d = %q, want prefix %q", i, item, wantPrefixes[i])
				}
			}
			if !strings.Contains(guide[3], "approve, request changes, or comment on feat/x") {
				t.Errorf("sign-off item = %q, want plain decision wording for feat/x", guide[3])
			}
		})
	}
}
