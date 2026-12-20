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

// AGENT_UNIT: Shared deterministic formatting, sanitization, and file-writing helpers for emitters.
package emitters

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"

	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/model"
)

func ensureOutDir(outDir string) (string, error) {
	trimmed := strings.TrimSpace(outDir)
	if trimmed == "" {
		return "", fmt.Errorf("output directory must not be empty")
	}
	clean := filepath.Clean(trimmed)
	if err := os.MkdirAll(clean, 0o755); err != nil {
		return "", fmt.Errorf("create output directory %q: %w", clean, err)
	}
	info, err := os.Stat(clean)
	if err != nil || !info.IsDir() {
		return "", fmt.Errorf("output path %q is not a directory", clean)
	}
	return clean, nil
}

func writeJSONFile(path string, v any) error {
	data, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal %s: %w", filepath.Base(path), err)
	}
	if err := os.WriteFile(path, append(data, '\n'), 0o644); err != nil {
		return fmt.Errorf("write %s: %w", path, err)
	}
	return nil
}

func sortedUniqueStrings(items []string) []string {
	out := make([]string, 0, len(items))
	for _, raw := range items {
		if trimmed := strings.TrimSpace(raw); trimmed != "" {
			out = append(out, trimmed)
		}
	}
	slices.Sort(out)
	return slices.Compact(out)
}

func sanitizeASCII(text string, lower, allowUnderscore bool, maxLen int) string {
	var b strings.Builder
	prevDash := false
	for i := 0; i < len(text); i++ {
		c := text[i]
		if lower && c >= 'A' && c <= 'Z' {
			c += 'a' - 'A'
		}
		isAlphaNum := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
		if isAlphaNum || (allowUnderscore && c == '_') {
			b.WriteByte(c)
			prevDash = false
		} else if !prevDash && b.Len() > 0 {
			b.WriteByte('-')
			prevDash = true
		}
		if maxLen > 0 && b.Len() >= maxLen {
			break
		}
	}
	return strings.Trim(b.String(), "-")
}

func sanitizeTicketID(id string, fallbackIdx int) string {
	if cleaned := sanitizeASCII(id, false, true, 0); cleaned != "" {
		return cleaned
	}
	return fmt.Sprintf("ticket-%03d", fallbackIdx+1)
}

func slugify(text string, maxLen int) string {
	if slug := sanitizeASCII(text, true, false, maxLen); slug != "" {
		return slug
	}
	return "ticket"
}

func yamlQuoted(s string) string {
	single := strings.ReplaceAll(strings.ReplaceAll(s, "\r", " "), "\n", " ")
	return strconv.Quote(single)
}

func yamlScalar(s string) string {
	if s == "" || strings.Contains(s, "..") {
		return yamlQuoted(s)
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		ok := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.'
		if !ok {
			return yamlQuoted(s)
		}
	}
	return s
}

func yamlStringList(items []string) string {
	if len(items) == 0 {
		return "[]"
	}
	parts := make([]string, len(items))
	for i, item := range items {
		parts[i] = yamlQuoted(item)
	}
	return "[" + strings.Join(parts, ", ") + "]"
}

func writeTicketMarkdownSections(b *strings.Builder, tk model.RefactorTicket) {
	if tk.TargetFile != "" {
		fmt.Fprintf(b, "\n## Target File\n\n- `%s`\n", tk.TargetFile)
	}
	b.WriteString("\n## Assigned Files\n\n")
	if len(tk.AssignedFiles) == 0 {
		b.WriteString("- None\n")
	} else {
		for _, f := range tk.AssignedFiles {
			fmt.Fprintf(b, "- `%s`\n", f)
		}
	}
	b.WriteString("\n## Acceptance Criteria\n\n")
	if len(tk.AcceptanceCriteria) == 0 {
		b.WriteString("- [ ] Verify tests pass under `-race`\n")
	} else {
		for _, ac := range tk.AcceptanceCriteria {
			fmt.Fprintf(b, "- [ ] %s\n", ac)
		}
	}
}
