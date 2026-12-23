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

// AGENT_UNIT: One-sentence Executive Brief distillers for local commit subjects and GitHub PR bodies.
package providers

import (
	"fmt"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"
)

var (
	conventionalPrefixRe = regexp.MustCompile(`^[a-z]+(\([^)]*\))?!?:\s+`)
	leadingTicketRe      = regexp.MustCompile(`^(\[#?\d+\]\s*)+`)
	trailingTicketRe     = regexp.MustCompile(`(\s*(\(\s*#\d+(\s*[,–—-]\s*#?\d+)*\s*\)|#\d+))+$`)
	htmlCommentRe        = regexp.MustCompile(`(?s)<!--.*?-->`)
	codeFenceRe          = regexp.MustCompile("(?s)```.*?(```|$)")
	imageRe              = regexp.MustCompile(`!\[[^\]]*\]\([^)]*\)`)
	linkRe               = regexp.MustCompile(`\[([^\]]*)\]\([^)]*\)`)
	emphasisRe           = regexp.MustCompile("\\*\\*|__|\\*|`")
	quoteMarkerRe        = regexp.MustCompile(`^(>\s*)+`)
	listMarkerRe         = regexp.MustCompile(`^([-*+]|\d+[.)])\s+`)
	headingLineRe        = regexp.MustCompile(`^#{1,6}(\s|$)`)
	ruleLineRe           = regexp.MustCompile(`^[-*_=]{3,}$`)
	closesLineRe         = regexp.MustCompile(`(?i)^(closes|fixes|resolves|part of|refs?)\s+#\d+`)
	summaryPrefixRe      = regexp.MustCompile(`(?i)^(summary|tl;?dr)\s*:\s*`)
	sentenceEndRe        = regexp.MustCompile(`[.!?](\s|$)`)
)

// commitHeadline turns commit subjects (newest first, as git log prints them) into one sentence led by the oldest.
func commitHeadline(subjects []string, baseRef, headRef string) string {
	var distinct []string
	seen := map[string]bool{}
	for i := len(subjects) - 1; i >= 0; i-- {
		s := cleanSubject(subjects[i])
		if key := strings.ToLower(s); s != "" && !seen[key] {
			seen[key] = true
			distinct = append(distinct, s)
		}
	}
	switch len(distinct) {
	case 0:
		return fmt.Sprintf("Reviewing changes on %s against %s.", headRef, baseRef)
	case 1:
		return asSentence(distinct[0])
	}
	more, noun := len(distinct)-1, "change"
	if more > 1 {
		noun = "changes"
	}
	return asSentence(fmt.Sprintf("%s, plus %d more %s", distinct[0], more, noun))
}

// prSummarySentence returns the first prose sentence of a PR body, or the cleaned PR title when the body has none.
func prSummarySentence(body, title string) string {
	if s := firstProseSentence(body); s != "" {
		return s
	}
	return asSentence(cleanSubject(title))
}

func firstProseSentence(body string) string {
	text := strings.ReplaceAll(body, "\r\n", "\n")
	text = codeFenceRe.ReplaceAllString(htmlCommentRe.ReplaceAllString(text, ""), "")
	var para []string
	for _, raw := range strings.Split(text, "\n") {
		line := quoteMarkerRe.ReplaceAllString(strings.TrimSpace(raw), "")
		isItem := listMarkerRe.MatchString(line)
		line = cleanInline(listMarkerRe.ReplaceAllString(line, ""))
		if line == "" || headingLineRe.MatchString(line) || strings.HasPrefix(line, "<") || strings.HasPrefix(line, "|") ||
			ruleLineRe.MatchString(line) || closesLineRe.MatchString(line) {
			if len(para) > 0 {
				break
			}
			continue
		}
		if len(para) == 0 {
			line = summaryPrefixRe.ReplaceAllString(line, "")
			if line == "" {
				continue
			}
		}
		para = append(para, line)
		if isItem {
			break
		}
	}
	joined := strings.Join(para, " ")
	if loc := sentenceEndRe.FindStringIndex(joined); loc != nil {
		joined = joined[:loc[0]+1]
	}
	return asSentence(joined)
}

func cleanInline(s string) string {
	s = linkRe.ReplaceAllString(imageRe.ReplaceAllString(s, ""), "$1")
	return strings.Join(strings.Fields(emphasisRe.ReplaceAllString(s, "")), " ")
}

func cleanSubject(s string) string {
	s = leadingTicketRe.ReplaceAllString(strings.TrimSpace(s), "")
	s = leadingTicketRe.ReplaceAllString(conventionalPrefixRe.ReplaceAllString(s, ""), "")
	s = strings.TrimSpace(trailingTicketRe.ReplaceAllString(s, ""))
	return strings.TrimRight(s, ".:;, ")
}

func asSentence(s string) string {
	s = strings.TrimRightFunc(strings.TrimSpace(s), func(r rune) bool { return r == ':' || unicode.IsSpace(r) })
	if s == "" {
		return ""
	}
	r, n := utf8.DecodeRuneInString(s)
	s = string(unicode.ToUpper(r)) + s[n:]
	if !strings.ContainsAny(s[len(s)-1:], ".!?") {
		s += "."
	}
	return s
}
