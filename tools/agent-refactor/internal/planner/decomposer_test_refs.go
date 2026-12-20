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

// AGENT_UNIT: Attaches contract-test literal path references onto Phase 3 slim-facade tickets.
package planner

import (
	"fmt"
	"path"
	"strings"

	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/model"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/scanner"
)

const contractTestsHeading = "## Contract Tests Reading This File Directly"

func decomposerAttachTestRefs(report model.ReadinessReport, hotspotPaths []string, tickets []model.RefactorTicket) {
	refsByHotspot := scanner.FindTestFileRefs(report.RepoRoot, report.Files, hotspotPaths)
	if len(refsByHotspot) == 0 {
		return
	}
	for i := range tickets {
		tk := &tickets[i]
		if tk.Phase != 3 || tk.Area != "slim-facade-and-lock" {
			continue
		}
		refs := refsByHotspot[tk.TargetFile]
		if len(refs) == 0 {
			continue
		}
		subDir := path.Dir(path.Clean(tk.TargetFile))
		tk.BodyMarkdown = formatContractTestsSection(tk.BodyMarkdown, tk.TargetFile, subDir, refs)
		tk.AcceptanceCriteria = append(tk.AcceptanceCriteria, formatContractTestsAC(tk.TargetFile, subDir, refs))
	}
}

func formatContractTestsSection(baseBody, target, subDir string, refs []string) string {
	var b strings.Builder
	b.WriteString(baseBody)
	b.WriteString("\n\n")
	b.WriteString(contractTestsHeading)
	b.WriteString("\n")
	fmt.Fprintf(&b, "The following test files reference `%s` directly by file path. Update them to scan the new submodule directory (`%s`) instead of reading the slimmed facade alone:\n", target, subDir)
	for _, ref := range refs {
		fmt.Fprintf(&b, "- `%s`\n", ref)
	}
	return strings.TrimRight(b.String(), "\n")
}

func formatContractTestsAC(target, subDir string, refs []string) string {
	quoted := make([]string, len(refs))
	for i, ref := range refs {
		quoted[i] = "`" + ref + "`"
	}
	return fmt.Sprintf("Update contract tests reading `%s` directly (%s) to scan the new submodule directory (`%s`)", target, strings.Join(quoted, ", "), subDir)
}
