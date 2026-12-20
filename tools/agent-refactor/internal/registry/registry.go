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

// Package registry provides thread-safe init() auto-discovery registries.
package registry

import (
	"slices"
	"strings"
	"sync"

	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/model"
)

var (
	mu        sync.RWMutex
	analyzers = map[string]model.Analyzer{}
	emitters  = map[string]model.Emitter{}
	commands  = map[string]model.Command{}
)

// RegisterAnalyzer registers a language analyzer plugin by canonical language name.
func RegisterAnalyzer(a model.Analyzer) {
	mu.Lock()
	defer mu.Unlock()
	analyzers[strings.ToLower(a.Language())] = a
}

// RegisterEmitter registers a backlog or config emitter plugin by format name.
func RegisterEmitter(e model.Emitter) {
	mu.Lock()
	defer mu.Unlock()
	emitters[strings.ToLower(e.Name())] = e
}

// RegisterCommand registers a CLI subcommand plugin by subcommand name.
func RegisterCommand(c model.Command) {
	mu.Lock()
	defer mu.Unlock()
	commands[strings.ToLower(c.Name())] = c
}

// Analyzers returns a sorted snapshot of registered language names.
func Analyzers() []string {
	mu.RLock()
	defer mu.RUnlock()
	keys := make([]string, 0, len(analyzers))
	for k := range analyzers {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	return keys
}

// AnalyzerForExtension looks up a registered analyzer matching a lowercase extension.
func AnalyzerForExtension(ext string) (model.Analyzer, bool) {
	mu.RLock()
	defer mu.RUnlock()
	target := strings.ToLower(ext)
	for _, name := range sortedAnalyzerKeysLocked() {
		a := analyzers[name]
		for _, candidate := range a.Extensions() {
			if strings.ToLower(candidate) == target {
				return a, true
			}
		}
	}
	return nil, false
}

func sortedAnalyzerKeysLocked() []string {
	keys := make([]string, 0, len(analyzers))
	for k := range analyzers {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	return keys
}

// EmitterByName returns a registered emitter by name.
func EmitterByName(name string) (model.Emitter, bool) {
	mu.RLock()
	defer mu.RUnlock()
	e, ok := emitters[strings.ToLower(name)]
	return e, ok
}

// Emitters returns a sorted snapshot of registered emitter names.
func Emitters() []string {
	mu.RLock()
	defer mu.RUnlock()
	keys := make([]string, 0, len(emitters))
	for k := range emitters {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	return keys
}

// CommandByName returns a registered CLI subcommand by name.
func CommandByName(name string) (model.Command, bool) {
	mu.RLock()
	defer mu.RUnlock()
	c, ok := commands[strings.ToLower(name)]
	return c, ok
}

// Commands returns all registered CLI subcommands sorted by name.
func Commands() []model.Command {
	mu.RLock()
	defer mu.RUnlock()
	keys := make([]string, 0, len(commands))
	for k := range commands {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	out := make([]model.Command, 0, len(keys))
	for _, k := range keys {
		out = append(out, commands[k])
	}
	return out
}
