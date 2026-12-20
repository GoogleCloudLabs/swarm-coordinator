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

// AGENT_UNIT: Co-located atomic capsule scaffold emitter plugin (init auto-registered as "capsule").
package emitters

import (
	"cmp"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/model"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/registry"
)

var _ model.Emitter = CapsuleEmitter{}

func init() { registry.RegisterEmitter(CapsuleEmitter{}) }

var capsuleLangAliases = map[string]string{
	"go": "go", "golang": "go",
	"python": "python", "py": "python",
	"typescript": "typescript", "ts": "typescript", "tsx": "typescript",
	"javascript": "typescript", "js": "typescript", "jsx": "typescript",
	"swift": "swift",
}

var capsuleExtLangs = map[string]string{
	".go": "go", ".py": "python", ".swift": "swift",
	".ts": "typescript", ".tsx": "typescript", ".js": "typescript",
	".jsx": "typescript", ".mjs": "typescript", ".cjs": "typescript",
}

// CapsuleEmitter scaffolds co-located atomic capsule docs and hermetic test scripts.
type CapsuleEmitter struct{}

// Name returns the canonical format name for the capsule emitter.
func (CapsuleEmitter) Name() string { return "capsule" }

// Emit writes .agents/refactor/CAPSULES.md, scripts/test_capsule.sh, and (for Go) scripts/gen_capsule_imports.sh.
func (CapsuleEmitter) Emit(plan model.MigrationPlan, outDir string) ([]string, error) {
	root, err := ensureOutDir(outDir)
	if err != nil {
		return nil, err
	}

	langs := detectCapsuleLanguages(plan)
	written := make([]string, 0, 3)

	docPath := filepath.Join(root, ".agents", "refactor", "CAPSULES.md")
	if err := writeCapsuleFile(docPath, renderCapsulesMarkdown(plan, langs), 0o644); err != nil {
		return nil, err
	}
	written = append(written, docPath)

	testScriptPath := filepath.Join(root, "scripts", "test_capsule.sh")
	if err := writeCapsuleFile(testScriptPath, renderTestCapsuleScript(langs), 0o755); err != nil {
		return nil, err
	}
	written = append(written, testScriptPath)

	if slices.Contains(langs, "go") {
		genPath := filepath.Join(root, "scripts", "gen_capsule_imports.sh")
		if err := writeCapsuleFile(genPath, renderGoCapsuleImportsScript(), 0o755); err != nil {
			return nil, err
		}
		written = append(written, genPath)
	}
	return written, nil
}

func writeCapsuleFile(path, content string, perm os.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return fmt.Errorf("create parent dir for %s: %w", path, err)
	}
	if err := os.WriteFile(path, []byte(content), perm); err != nil {
		return fmt.Errorf("write %s: %w", path, err)
	}
	if err := os.Chmod(path, perm); err != nil {
		return fmt.Errorf("chmod %s: %w", path, err)
	}
	return nil
}

func detectCapsuleLanguages(plan model.MigrationPlan) []string {
	counts := countFileLanguages(plan.Readiness.Files, true)
	if len(counts) == 0 {
		counts = countFileLanguages(plan.Readiness.Files, false)
	}
	if len(counts) == 0 {
		counts = countFallbackLanguages(plan)
	}
	langs := make([]string, 0, len(counts))
	for lang := range counts {
		langs = append(langs, lang)
	}
	slices.SortFunc(langs, func(a, b string) int {
		if c := cmp.Compare(counts[b], counts[a]); c != 0 {
			return c
		}
		return cmp.Compare(a, b)
	})
	return langs
}

func countFileLanguages(files []model.FileMetrics, prodOnly bool) map[string]int {
	counts := make(map[string]int)
	for _, f := range files {
		if prodOnly && f.IsTest {
			continue
		}
		lang := capsuleLangAliases[strings.ToLower(strings.TrimSpace(f.Language))]
		if lang == "" && f.Analysis != nil {
			lang = capsuleLangAliases[strings.ToLower(strings.TrimSpace(f.Analysis.Language))]
		}
		if lang == "" {
			lang = capsuleExtLangs[strings.ToLower(filepath.Ext(strings.TrimSpace(f.RelPath)))]
		}
		if lang != "" {
			counts[lang]++
		}
	}
	return counts
}

func countFallbackLanguages(plan model.MigrationPlan) map[string]int {
	counts := make(map[string]int)
	addPath := func(p string) {
		if lang := capsuleExtLangs[strings.ToLower(filepath.Ext(strings.TrimSpace(p)))]; lang != "" {
			counts[lang]++
		}
	}
	for _, h := range plan.Readiness.Hotspots {
		addPath(h.RelPath)
	}
	for _, tk := range plan.Tickets {
		addPath(tk.TargetFile)
		for _, f := range tk.AssignedFiles {
			addPath(f)
		}
	}
	for p := range plan.RatchetCeilings {
		addPath(p)
	}
	return counts
}
