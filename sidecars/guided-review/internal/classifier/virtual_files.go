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

// AGENT_UNIT: Virtual File header parser, module grouper, and line-breakdown calculator.
package classifier

import (
	"path"
	"strings"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/model"
)

const agentUnitMarker = "AGENT_UNIT:"

var commentPrefixes = []string{"//", "#", "/*", "<!--", "--"}
var commentClosers = []string{"*/", "-->", "--}}", "#}", `"""`, `'''`}
var unitRoleSeparators = []string{" | ", " — ", " -- "}

// ParseAgentUnitHeader extracts unit and role metadata from an AGENT_UNIT comment header
// on line 1 (or line 2 immediately after a #! shebang).
func ParseAgentUnitHeader(content string) (unit string, role string) {
	if content == "" {
		return "", ""
	}
	clean := strings.TrimPrefix(content, "\xef\xbb\xbf")
	line1, rest, hasSecond := strings.Cut(clean, "\n")
	target := strings.TrimRight(line1, "\r")
	if strings.HasPrefix(target, "#!") {
		if !hasSecond {
			return "", ""
		}
		line2, _, _ := strings.Cut(rest, "\n")
		target = strings.TrimRight(line2, "\r")
	}

	trimmed := strings.TrimSpace(target)
	if !hasCommentPrefix(trimmed) {
		return "", ""
	}
	idx := strings.Index(trimmed, agentUnitMarker)
	if idx < 0 {
		return "", ""
	}
	body := strings.TrimSpace(trimmed[idx+len(agentUnitMarker):])
	for _, closer := range commentClosers {
		if strings.HasSuffix(body, closer) {
			body = strings.TrimSpace(strings.TrimSuffix(body, closer))
		}
	}
	if body == "" {
		return "", ""
	}
	for _, sep := range unitRoleSeparators {
		if left, right, ok := strings.Cut(body, sep); ok {
			left = strings.TrimSpace(left)
			right = strings.TrimSpace(right)
			if left != "" && right != "" {
				return left, right
			}
		}
	}
	return body, ""
}

// AssignVirtualUnit populates VirtualUnit and AgentRole from headers or directory grouping.
func AssignVirtualUnit(entry *model.FileEntry, content string) {
	if entry == nil {
		return
	}
	dir := directoryGroup(entry.Path)
	unit, role := ParseAgentUnitHeader(content)
	if unit != "" && role != "" {
		entry.VirtualUnit = unit
		entry.AgentRole = role
		return
	}
	if unit != "" {
		entry.VirtualUnit = dir
		entry.AgentRole = unit
		return
	}
	entry.VirtualUnit = dir
	entry.AgentRole = ""
}

// ComputeBreakdown sums additions and deletions across prod, test, style, and other buckets.
func ComputeBreakdown(files []model.FileEntry) model.LineBreakdown {
	var b model.LineBreakdown
	for _, f := range files {
		add, del := max(0, f.Additions), max(0, f.Deletions)
		switch f.Tier {
		case model.TierTests:
			b.TestAdded, b.TestDeleted = b.TestAdded+add, b.TestDeleted+del
		case model.TierStyles:
			b.StyleAdded, b.StyleDeleted = b.StyleAdded+add, b.StyleDeleted+del
		case model.TierGenerated:
			b.OtherAdded, b.OtherDeleted = b.OtherAdded+add, b.OtherDeleted+del
		default:
			p := normalizePath(f.Path)
			switch {
			case f.Tier == "" && isGeneratedOrLockfile(p):
				b.OtherAdded, b.OtherDeleted = b.OtherAdded+add, b.OtherDeleted+del
			case f.Tier == "" && isTestPath(p):
				b.TestAdded, b.TestDeleted = b.TestAdded+add, b.TestDeleted+del
			case f.Tier == "" && isStyleOrAsset(p):
				b.StyleAdded, b.StyleDeleted = b.StyleAdded+add, b.StyleDeleted+del
			case isSourceFile(p):
				b.ProdAdded, b.ProdDeleted = b.ProdAdded+add, b.ProdDeleted+del
			default:
				b.OtherAdded, b.OtherDeleted = b.OtherAdded+add, b.OtherDeleted+del
			}
		}
	}
	return b
}

func hasCommentPrefix(line string) bool {
	for _, prefix := range commentPrefixes {
		if strings.HasPrefix(line, prefix) {
			return true
		}
	}
	return false
}

func directoryGroup(rawPath string) string {
	p := normalizePath(rawPath)
	if p == "" {
		return "."
	}
	return path.Dir(p)
}
