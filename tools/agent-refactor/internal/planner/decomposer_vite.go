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

// AGENT_UNIT: Inspects nearest vite.config.ts / vitest.config.ts test.include and attaches Phase 0 colocated .test.tsx AC.
package planner

import (
	"fmt"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strings"

	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/model"
)

type decomposerViteConfig struct {
	exists, hasInclude, hasDefaults bool
	patterns                        []string
}

func decomposerAttachViteTestInclude(report model.ReadinessReport, tickets []model.RefactorTicket) {
	root := strings.TrimSpace(report.RepoRoot)
	if root == "" {
		return
	}
	norm := func(s string) string { return path.Clean(strings.ReplaceAll(strings.TrimSpace(s), "\\", "/")) }
	p2Tests, cache := make(map[string][]string), make(map[string]decomposerViteConfig)
	for _, tk := range tickets {
		for _, af := range tk.AssignedFiles {
			if c := norm(af); tk.Phase == 2 && strings.HasSuffix(strings.ToLower(c), ".test.tsx") {
				p2Tests[norm(tk.TargetFile)] = append(p2Tests[norm(tk.TargetFile)], c)
			}
		}
	}
	for i := range tickets {
		tk, target := &tickets[i], norm(tickets[i].TargetFile)
		if tk.Phase != 0 || tk.Area != "characterization" || target == "." || strings.HasPrefix(target, "/") || strings.HasPrefix(target, "..") || !strings.EqualFold(path.Ext(target), ".tsx") {
			continue
		}
		cfgRel, cfg, ok := decomposerFindViteConfig(root, target, cache)
		if !ok || !cfg.hasInclude || cfg.hasDefaults {
			continue
		}
		prefix, ext := strings.TrimPrefix(path.Dir(cfgRel)+"/", "./"), path.Ext(target)
		charPath := decomposerFormatPath(target, "%s.characterization.test"+ext, false)
		if len(tk.AssignedFiles) > 0 && strings.TrimSpace(tk.AssignedFiles[0]) != "" {
			charPath = norm(tk.AssignedFiles[0])
		}
		tests := append([]string{charPath}, p2Tests[target]...)
		if len(tests) == 1 {
			tests = append(tests, decomposerFormatPath(target, "%s.leaf.test"+ext, false))
		}
		if !decomposerViteCovers(cfg.patterns, prefix, tests) {
			glob := "**/*.test.tsx"
			if top, _, hasDir := strings.Cut(strings.TrimPrefix(target, prefix), "/"); hasDir && top != "" && top != "." {
				glob = top + "/**/*.test.tsx"
			}
			tk.AcceptanceCriteria = append(tk.AcceptanceCriteria, fmt.Sprintf("Add `%q` to `test.include` in `%s` so colocated `*.test.tsx` characterization and leaf tests execute under `vitest`", glob, cfgRel))
		}
	}
}

func decomposerFindViteConfig(root, target string, cache map[string]decomposerViteConfig) (string, decomposerViteConfig, bool) {
	for dir := path.Dir(target); ; dir = path.Dir(dir) {
		fbRel, fbCfg := "", decomposerViteConfig{}
		for _, name := range []string{"vitest.config.ts", "vite.config.ts"} {
			cfgRel := strings.TrimPrefix(path.Join(dir, name), "./")
			cfg, cached := cache[cfgRel]
			if !cached {
				if data, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(cfgRel))); err == nil {
					cfg = decomposerParseViteTestInclude(string(data))
					cfg.exists = true
				}
				cache[cfgRel] = cfg
			}
			if cfg.exists && cfg.hasInclude {
				return cfgRel, cfg, true
			} else if cfg.exists && fbRel == "" {
				fbRel, fbCfg = cfgRel, cfg
			}
		}
		if fbRel != "" {
			return fbRel, fbCfg, true
		}
		if dir == "." || dir == "" || dir == "/" || path.Dir(dir) == dir {
			return "", decomposerViteConfig{}, false
		}
	}
}

func decomposerViteCovers(patterns []string, prefix string, paths []string) bool {
	var res []*regexp.Regexp
	for _, raw := range patterns {
		if pat := strings.TrimPrefix(strings.TrimPrefix(strings.ReplaceAll(strings.TrimSpace(raw), "\\", "/"), "./"), "/"); pat != "" && !strings.HasPrefix(pat, "!") {
			if expr, _, ok := decomposerGlobExpr(pat, 0, 0); ok {
				if re, err := regexp.Compile("^" + expr + "$"); err == nil {
					res = append(res, re)
				}
			}
		}
	}
	return len(paths) > 0 && !slices.ContainsFunc(paths, func(p string) bool {
		rel := strings.TrimPrefix(strings.TrimPrefix(p, "./"), prefix)
		return !slices.ContainsFunc(res, func(re *regexp.Regexp) bool { return re.MatchString(rel) })
	})
}

func decomposerGlobExpr(s string, stop, sep byte) (string, int, bool) {
	var b strings.Builder
	for i := 0; i < len(s); {
		if stop != 0 && s[i] == stop {
			return b.String(), i, true
		}
		tok, step := regexp.QuoteMeta(s[i:i+1]), 1
		switch {
		case sep != 0 && s[i] == sep:
			tok = "|"
		case strings.HasPrefix(s[i:], "**/"):
			tok, step = "(?:.*/)?", 3
		case strings.HasPrefix(s[i:], "/**") && (i+3 == len(s) || (stop != 0 && s[i+3] == stop) || (sep != 0 && s[i+3] == sep)):
			tok, step = "(?:/.*)?", 3
		case strings.HasPrefix(s[i:], "**"):
			tok, step = ".*", 2
		case s[i] == '{' || (i+1 < len(s) && s[i+1] == '(' && strings.ContainsRune("?+*@!", rune(s[i]))):
			c, q, off, gp := byte('}'), byte(0), 1, byte(',')
			if s[i] != '{' {
				c, q, off, gp = ')', s[i], 2, '|'
			}
			sub, end, ok := decomposerGlobExpr(s[i+off:], c, gp)
			if !ok || q == '!' {
				return "", 0, false
			}
			tok, step = "(?:"+sub+")"+strings.Trim(string(q), "\x00@"), off+end+1
		case s[i] == '*':
			tok = "[^/]*"
		case s[i] == '?':
			tok = "[^/]"
		case s[i] == '[':
			end := strings.IndexByte(s[i+1:], ']')
			if end <= 0 {
				return "", 0, false
			}
			tok, step = strings.Replace(s[i:i+2+end], "[!", "[^/", 1), 2+end
		}
		b.WriteString(tok)
		i += step
	}
	return b.String(), len(s), stop == 0
}
