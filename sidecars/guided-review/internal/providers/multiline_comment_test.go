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

package providers_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/model"
	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/providers"
)

// multiLineComments mixes a valid range, a range with no explicit start side,
// degenerate ranges, and a single-line comment.
var multiLineComments = []model.ReviewComment{
	{Path: "internal/auth/verifier.go", StartLine: 11, StartSide: "right", Line: 13, Side: "RIGHT", Body: "Range note"},
	{Path: "internal/auth/verifier.go", StartLine: 20, Line: 24, Side: "LEFT", Body: "Deleted block"},
	{Path: "internal/auth/verifier.go", StartLine: 30, StartSide: "RIGHT", Line: 30, Side: "RIGHT", Body: "Same line"},
	{Path: "internal/auth/verifier.go", StartLine: 45, StartSide: "RIGHT", Line: 40, Side: "RIGHT", Body: "Backwards"},
	{Path: "internal/auth/verifier.go", Line: 50, Side: "RIGHT", Body: "Single"},
	{Path: "internal/auth/verifier.go", StartLine: -5, StartSide: "RIGHT", Line: 60, Side: "LEFT", Body: "Negative start"},
}

// wantRangeFields lists the start_line/start_side each comment above must carry (nil = keys absent).
var wantRangeFields = []map[string]any{
	{"start_line": float64(11), "start_side": "RIGHT"},
	{"start_line": float64(20), "start_side": "LEFT"},
	nil,
	nil,
	nil,
	nil,
}

func assertRangeFields(t *testing.T, where string, rows []map[string]any, lineKey string) {
	t.Helper()
	if len(rows) != len(wantRangeFields) {
		t.Fatalf("%s: got %d comment rows, want %d", where, len(rows), len(wantRangeFields))
	}
	wantLines := []float64{13, 24, 30, 40, 50, 60}
	wantSides := []string{"RIGHT", "LEFT", "RIGHT", "RIGHT", "RIGHT", "LEFT"}
	for i, row := range rows {
		if row[lineKey] != wantLines[i] || row["side"] != wantSides[i] {
			t.Fatalf("%s row %d %s/side = %v/%v, want %v/%v", where, i, lineKey, row[lineKey], row["side"], wantLines[i], wantSides[i])
		}
		got := map[string]any{}
		for _, k := range []string{"start_line", "start_side"} {
			if v, ok := row[k]; ok {
				got[k] = v
			}
		}
		want := wantRangeFields[i]
		if want == nil {
			want = map[string]any{}
		}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("%s row %d range fields = %v, want %v (row=%v)", where, i, got, want, row)
		}
	}
}

// AC7: GitHub writeback passes start_line/start_side for valid multi-line ranges only.
func TestMultiLineComment_GitHubWritebackSendsStartLine(t *testing.T) {
	var body struct {
		Comments []map[string]any `json:"comments"`
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Errorf("decode review payload: %v", err)
		}
		writeJSON(w, http.StatusOK, map[string]any{"id": 7})
	}))
	defer srv.Close()
	useTestAPIBase(t, srv.URL)

	p := providers.NewGitHubProvider(srv.Client())
	d := model.ReviewDecision{Action: "comment", Summary: "Range review", Comments: multiLineComments}
	if err := p.SubmitDecision(context.Background(), testTokenUserA, "octo/app", "12", d); err != nil {
		t.Fatalf("SubmitDecision: %v", err)
	}
	assertRangeFields(t, "github", body.Comments, "line")
}

// AC8: the local ledger records start_line/start_side on comment rows with the same rule.
func TestMultiLineComment_LocalLedgerRecordsStartLine(t *testing.T) {
	repo := initTestRepo(t, "main")
	runGit(t, repo, "checkout", "-b", "preview/wave-4")
	writeRepoFile(t, repo, "internal/auth/verifier.go", "package auth\n")
	commitAll(t, repo, "wave 4")

	p := &providers.LocalProvider{}
	d := model.ReviewDecision{Action: "comment", Comments: multiLineComments}
	if err := p.SubmitDecision(context.Background(), "", repo, "preview/wave-4", d); err != nil {
		t.Fatalf("SubmitDecision: %v", err)
	}
	raw, err := os.ReadFile(filepath.Join(repo, ".agents", "coordinator", "runtime", "wave_reviews.jsonl"))
	if err != nil {
		t.Fatalf("read ledger: %v", err)
	}
	var rows []map[string]any
	for _, line := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
		var row map[string]any
		if err := json.Unmarshal([]byte(line), &row); err != nil {
			t.Fatalf("ledger line %q: %v", line, err)
		}
		if row["action"] == "comment" && row["file"] != nil {
			rows = append(rows, row)
		}
	}
	assertRangeFields(t, "ledger", rows, "line")
}
