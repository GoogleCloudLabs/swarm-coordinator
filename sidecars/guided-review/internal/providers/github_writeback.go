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

// AGENT_UNIT: Native GitHub pull request review submission (approve, request changes, inline comments).
package providers

import (
	"cmp"
	"context"
	"fmt"
	"net/http"
	"strings"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/model"
)

type ghReviewComment struct {
	Path      string `json:"path"`
	StartLine int    `json:"start_line,omitempty"`
	StartSide string `json:"start_side,omitempty"`
	Line      int    `json:"line,omitempty"`
	Side      string `json:"side,omitempty"`
	Body      string `json:"body"`
}

type ghReviewRequest struct {
	Body     string            `json:"body"`
	Event    string            `json:"event"`
	Comments []ghReviewComment `json:"comments,omitempty"`
}

// SubmitDecision posts a pull request review using the caller's own GitHub OAuth token.
func (p *GitHubProvider) SubmitDecision(ctx context.Context, token, repo, ref string, d model.ReviewDecision) error {
	tok, err := requireToken(token)
	if err != nil {
		return err
	}
	owner, name, prNum, err := parseRepoRef(repo, ref)
	if err != nil {
		return err
	}
	event, err := mapReviewEvent(d.Action)
	if err != nil {
		return err
	}

	reqBody := ghReviewRequest{
		Body:  d.Summary,
		Event: event,
	}
	if len(d.Comments) > 0 {
		comments := make([]ghReviewComment, 0, len(d.Comments))
		var folded []string
		for _, c := range d.Comments {
			path := strings.TrimSpace(c.Path)
			if c.Line > 0 && path != "" {
				gc := ghReviewComment{Path: path, Line: c.Line, Side: normalizeCommentSide(c.Side), Body: c.Body}
				gc.StartLine, gc.StartSide = commentRange(c)
				comments = append(comments, gc)
				continue
			}
			if note := formatBodyComment(path, c.Body); note != "" {
				folded = append(folded, note)
			}
		}
		if len(comments) > 0 {
			reqBody.Comments = comments
		}
		if len(folded) > 0 {
			reqBody.Body = appendReviewNotes(reqBody.Body, folded)
		}
	}

	reviewURL := fmt.Sprintf("%s/repos/%s/%s/pulls/%d/reviews", getGitHubAPIBase(), owner, name, prNum)
	_, err = p.doJSON(ctx, tok, http.MethodPost, reviewURL, reqBody, nil)
	return err
}

func mapReviewEvent(action string) (string, error) {
	switch strings.ToLower(strings.TrimSpace(action)) {
	case "approve":
		return "APPROVE", nil
	case "request_changes":
		return "REQUEST_CHANGES", nil
	case "comment":
		return "COMMENT", nil
	default:
		err := &HTTPError{StatusCode: http.StatusBadRequest, Message: "invalid review action"}
		return "", err
	}
}

func normalizeCommentSide(raw string) string {
	switch strings.ToUpper(strings.TrimSpace(raw)) {
	case "LEFT":
		return "LEFT"
	case "RIGHT":
		return "RIGHT"
	default:
		return ""
	}
}

func commentSideForLine(line int, raw string) string {
	if line <= 0 {
		return ""
	}
	return normalizeCommentSide(raw)
}

// commentRange returns start_line/start_side for a valid multi-line range (0 < start < line).
// The start side defaults to the end side, matching GitHub's own default.
func commentRange(c model.ReviewComment) (int, string) {
	if c.StartLine <= 0 || c.Line <= 0 || c.StartLine >= c.Line {
		return 0, ""
	}
	return c.StartLine, cmp.Or(normalizeCommentSide(c.StartSide), normalizeCommentSide(c.Side))
}

func formatBodyComment(path, body string) string {
	trimmed := strings.TrimSpace(body)
	if trimmed == "" {
		return ""
	}
	if path != "" {
		return fmt.Sprintf("`%s`: %s", path, trimmed)
	}
	return trimmed
}

func appendReviewNotes(summary string, notes []string) string {
	joined := strings.Join(notes, "\n\n")
	if base := strings.TrimSpace(summary); base != "" {
		return base + "\n\n" + joined
	}
	return joined
}
