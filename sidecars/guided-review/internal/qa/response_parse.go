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

// AGENT_UNIT: Gemini candidate decoding (thought filtering, finishReason) and JSON/plain-text answer parsing with truncated-JSON salvage.
package qa

import (
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/model"
)

const (
	finishMaxTokens = "MAX_TOKENS"
	// truncatedNote is appended to an answer salvaged from cut-off model output.
	truncatedNote = "(Answer cut off before the model finished. Try a narrower question.)"
	// incompleteMessage replaces model output that holds no usable answer text.
	incompleteMessage = "The model did not return a complete answer. Try a narrower question."
	maxEscapeTrim     = 12
)

var (
	answerKeyRe       = regexp.MustCompile(`"answer"\s*:\s*"`)
	rawControlEscaper = strings.NewReplacer("\n", `\n`, "\r", `\r`, "\t", `\t`)
)

// extractGeminiText joins the non-thought text parts of the first candidate and returns its finishReason.
func extractGeminiText(raw []byte) (string, string, error) {
	var decoded struct {
		Candidates []struct {
			Content struct {
				Parts []struct {
					Text    string `json:"text"`
					Thought bool   `json:"thought"`
				} `json:"parts"`
			} `json:"content"`
			FinishReason string `json:"finishReason"`
		} `json:"candidates"`
	}
	if err := json.Unmarshal(raw, &decoded); err != nil {
		return "", "", fmt.Errorf("decode gemini response: %w", err)
	}
	var parts []string
	finish := ""
	if len(decoded.Candidates) > 0 {
		finish = decoded.Candidates[0].FinishReason
		for _, p := range decoded.Candidates[0].Content.Parts {
			if t := strings.TrimSpace(p.Text); t != "" && !p.Thought {
				parts = append(parts, t)
			}
		}
	}
	if len(parts) == 0 && finish != finishMaxTokens {
		return "", finish, errors.New("gemini returned empty response")
	}
	return strings.Join(parts, "\n"), finish, nil
}

// ParseStructuredResponse parses a JSON or plain-text model output into a grounded QAResponse.
func ParseStructuredResponse(raw string, bundle model.ReviewBundle) model.QAResponse {
	return parseModelOutput(raw, "", bundle)
}

// parseModelOutput never copies raw JSON syntax into Answer: complete JSON is decoded, cut-off JSON is
// salvaged (or replaced with incompleteMessage), and plain prose passes through.
func parseModelOutput(raw, finishReason string, bundle model.ReviewBundle) model.QAResponse {
	cutOff := finishReason == finishMaxTokens
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		if cutOff {
			return model.QAResponse{Answer: incompleteMessage}
		}
		return model.QAResponse{}
	}
	body := stripCodeFence(trimmed)
	var parsed model.QAResponse
	if json.Unmarshal([]byte(body), &parsed) == nil && strings.TrimSpace(parsed.Answer) != "" {
		parsed.Answer, parsed.DraftComment = strings.TrimSpace(parsed.Answer), strings.TrimSpace(parsed.DraftComment)
		if parsed.Citations = normalizeCitations(parsed.Citations, bundle); len(parsed.Citations) == 0 {
			parsed.Citations = ParseCitations(parsed.Answer, bundle)
		}
		return parsed
	}
	if strings.HasPrefix(body, "{") || strings.HasPrefix(body, "```") {
		answer := salvageAnswer(body)
		if answer == "" {
			return model.QAResponse{Answer: incompleteMessage}
		}
		return model.QAResponse{Answer: answer + "\n\n" + truncatedNote, Citations: ParseCitations(answer, bundle)}
	}
	resp := model.QAResponse{Answer: trimmed, Citations: ParseCitations(trimmed, bundle)}
	if cutOff {
		resp.Answer += "\n\n" + truncatedNote
	}
	return resp
}

// salvageAnswer decodes the (possibly unterminated) "answer" string value from partial JSON.
func salvageAnswer(body string) string {
	loc := answerKeyRe.FindStringIndex(body)
	if loc == nil {
		return ""
	}
	rest := body[loc[1]:]
	end, escaped := len(rest), false
scan:
	for i := 0; i < len(rest); i++ {
		switch {
		case escaped:
			escaped = false
		case rest[i] == '\\':
			escaped = true
		case rest[i] == '"':
			end = i
			break scan
		}
	}
	value := rawControlEscaper.Replace(rest[:end])
	for trim := 0; trim <= maxEscapeTrim && trim <= len(value); trim++ {
		var out string
		if json.Unmarshal([]byte(`"`+value[:len(value)-trim]+`"`), &out) == nil {
			return strings.TrimSpace(out)
		}
	}
	return ""
}

func stripCodeFence(s string) string {
	if strings.HasPrefix(s, "```") {
		if _, rest, ok := strings.Cut(s, "\n"); ok {
			return strings.TrimSpace(strings.TrimSuffix(strings.TrimSpace(rest), "```"))
		}
	}
	return s
}
