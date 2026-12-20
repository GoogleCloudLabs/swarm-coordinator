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

package analyzers_test

import (
	"fmt"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"

	_ "github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/analyzers"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/model"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/registry"
)

func mustGoAnalyzer(t *testing.T) model.Analyzer {
	t.Helper()
	a, ok := registry.AnalyzerForExtension(".go")
	if !ok || a == nil {
		t.Fatalf("expected .go analyzer to be auto-registered in registry")
	}
	return a
}

func TestGoAnalyzer_AutoRegistrationAndIdentity(t *testing.T) {
	a := mustGoAnalyzer(t)

	if got := a.Language(); got != "go" {
		t.Fatalf("Language() = %q, want %q", got, "go")
	}
	wantExt := []string{".go"}
	if got := a.Extensions(); !reflect.DeepEqual(got, wantExt) {
		t.Fatalf("Extensions() = %v, want %v", got, wantExt)
	}
	if !slices.Contains(registry.Analyzers(), "go") {
		t.Fatalf("registry.Analyzers() = %v, want it to contain %q", registry.Analyzers(), "go")
	}
	upper, ok := registry.AnalyzerForExtension(".GO")
	if !ok || upper == nil || upper.Language() != "go" {
		t.Fatalf("AnalyzerForExtension(.GO) = (%v, %v), want go analyzer", upper, ok)
	}
	if typeName := fmt.Sprintf("%T", a); !strings.Contains(typeName, "GoAnalyzer") {
		t.Fatalf("registered analyzer type = %q, want GoAnalyzer", typeName)
	}
}

func TestGoAnalyzer_ImportsAndMetadata(t *testing.T) {
	a := mustGoAnalyzer(t)

	src := strings.Join([]string{
		"package demo",
		"",
		`import "fmt"`,
		"",
		"import (",
		`	"net/http"`,
		`	s "strings"`,
		`	_ "embed"`,
		`	"fmt"`,
		")",
		"",
		"func Ping() { fmt.Println(s.TrimSpace(http.MethodGet)) }",
		"",
	}, "\n")

	got, err := a.Analyze("internal/demo/handler.go", []byte(src))
	if err != nil {
		t.Fatalf("Analyze returned unexpected error: %v", err)
	}
	if got.RelPath != "internal/demo/handler.go" {
		t.Errorf("RelPath = %q, want %q", got.RelPath, "internal/demo/handler.go")
	}
	if got.Language != "go" {
		t.Errorf("Language = %q, want %q", got.Language, "go")
	}
	if got.LineCount != 12 {
		t.Errorf("LineCount = %d, want 12", got.LineCount)
	}
	wantImports := []string{"fmt", "net/http", "strings", "embed"}
	if !reflect.DeepEqual(got.Imports, wantImports) {
		t.Errorf("Imports = %v, want %v", got.Imports, wantImports)
	}

	t.Run("line_count_without_trailing_newline_and_crlf", func(t *testing.T) {
		noNewline := "package p\n\nfunc A() {}"
		res, err := a.Analyze("a.go", []byte(noNewline))
		if err != nil {
			t.Fatalf("Analyze error: %v", err)
		}
		if res.LineCount != 3 {
			t.Errorf("LineCount(no trailing newline) = %d, want 3", res.LineCount)
		}

		crlf := "package p\r\n\r\nfunc B() {}\r\n"
		resCRLF, err := a.Analyze("b.go", []byte(crlf))
		if err != nil {
			t.Fatalf("Analyze error: %v", err)
		}
		if resCRLF.LineCount != 3 {
			t.Errorf("LineCount(CRLF) = %d, want 3", resCRLF.LineCount)
		}
	})
}

func TestGoAnalyzer_Exports(t *testing.T) {
	a := mustGoAnalyzer(t)

	src := `package sample

type Server struct{}

type config struct{}

type (
	Handler interface {
		Serve()
	}
	Alias = int
	hidden struct{}
)

func init() {}

func Serve() {}

func helper() {}

func (s *Server) Start() {}

func (s *Server) stop() {}

func (c config) Validate() bool { return true }
`

	got, err := a.Analyze("sample.go", []byte(src))
	if err != nil {
		t.Fatalf("Analyze returned error: %v", err)
	}
	wantExports := []string{"Server", "Handler", "Alias", "Serve", "Start", "Validate"}
	if !reflect.DeepEqual(got.Exports, wantExports) {
		t.Fatalf("Exports = %v, want %v", got.Exports, wantExports)
	}
}

func TestGoAnalyzer_SymbolsAndClusterHint(t *testing.T) {
	a := mustGoAnalyzer(t)

	src := strings.Join([]string{
		"package svc",                           // 1
		"",                                      // 2
		"type Server struct {",                  // 3
		"	addr string",                          // 4
		"}",                                     // 5
		"",                                      // 6
		"type (",                                // 7
		"	Store[T any] struct{}",                // 8
		"	Cache[K comparable, V any] struct{}",  // 9
		")",                                     // 10
		"",                                      // 11
		"func NewServer() *Server {",            // 12
		"	return &Server{}",                     // 13
		"}",                                     // 14
		"",                                      // 15
		"func (s Server) Addr() string {",       // 16
		"	return s.addr",                        // 17
		"}",                                     // 18
		"",                                      // 19
		"func (s *Server) Start() error {",      // 20
		"	return nil",                           // 21
		"}",                                     // 22
		"",                                      // 23
		"func (s *Store[T]) Get() T {",          // 24
		"	var zero T",                           // 25
		"	return zero",                          // 26
		"}",                                     // 27
		"",                                      // 28
		"func (c Cache[K, V]) Put(k K, v V) {}", // 29
		"",
	}, "\n")

	got, err := a.Analyze("svc.go", []byte(src))
	if err != nil {
		t.Fatalf("Analyze returned error: %v", err)
	}

	wantSymbols := []model.SymbolInfo{
		{Name: "Server", Kind: "type", StartLine: 3, EndLine: 5, ClusterHint: ""},
		{Name: "Store", Kind: "type", StartLine: 8, EndLine: 8, ClusterHint: ""},
		{Name: "Cache", Kind: "type", StartLine: 9, EndLine: 9, ClusterHint: ""},
		{Name: "NewServer", Kind: "func", StartLine: 12, EndLine: 14, ClusterHint: ""},
		{Name: "Addr", Kind: "method", StartLine: 16, EndLine: 18, ClusterHint: "Server"},
		{Name: "Start", Kind: "method", StartLine: 20, EndLine: 22, ClusterHint: "Server"},
		{Name: "Get", Kind: "method", StartLine: 24, EndLine: 27, ClusterHint: "Store"},
		{Name: "Put", Kind: "method", StartLine: 29, EndLine: 29, ClusterHint: "Cache"},
	}

	if !reflect.DeepEqual(got.Symbols, wantSymbols) {
		t.Fatalf("Symbols mismatch:\ngot:  %+v\nwant: %+v", got.Symbols, wantSymbols)
	}
}

func TestGoAnalyzer_Routes(t *testing.T) {
	a := mustGoAnalyzer(t)

	src := `package web

import "net/http"

func Mount(mux *http.ServeMux, dynamic string, h http.Handler, hf http.HandlerFunc) {
	http.HandleFunc("/healthz", hf)
	mux.Handle("/api/v1/users", h)
	HandleFunc("/direct", hf)
	Handle("/static/", h)
	mux.HandleFunc("/healthz", hf)
	mux.HandleFunc(dynamic, hf)
	mux.Other("/ignored", hf)
}
`

	got, err := a.Analyze("web.go", []byte(src))
	if err != nil {
		t.Fatalf("Analyze returned error: %v", err)
	}
	wantRoutes := []string{"/healthz", "/api/v1/users", "/direct", "/static/"}
	if !reflect.DeepEqual(got.Routes, wantRoutes) {
		t.Fatalf("Routes = %v, want %v", got.Routes, wantRoutes)
	}
}

func TestGoAnalyzer_HasAutoRegister(t *testing.T) {
	a := mustGoAnalyzer(t)

	cases := []struct {
		name string
		src  string
		want bool
	}{
		{
			name: "init_calls_selector_Register",
			src:  "package p\nfunc init() { registry.RegisterAnalyzer(nil) }\n",
			want: true,
		},
		{
			name: "init_calls_direct_Register",
			src:  "package p\nfunc init() { RegisterPlugin() }\n",
			want: true,
		},
		{
			name: "init_calls_selector_Handle",
			src:  "package p\nfunc init() { http.HandleFunc(\"/metrics\", nil) }\n",
			want: true,
		},
		{
			name: "init_calls_direct_Handle",
			src:  "package p\nfunc init() { Handle(\"/pprof\", nil) }\n",
			want: true,
		},
		{
			name: "init_without_register_or_handle",
			src:  "package p\nfunc init() { setupDefaults() }\n",
			want: false,
		},
		{
			name: "non_init_calls_Register",
			src:  "package p\nfunc Setup() { registry.RegisterAnalyzer(nil) }\n",
			want: false,
		},
		{
			name: "no_init_function",
			src:  "package p\nfunc Run() {}\n",
			want: false,
		},
		{
			name: "second_init_registers",
			src:  "package p\nfunc init() { noop() }\nfunc init() { registry.RegisterEmitter(nil) }\n",
			want: true,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := a.Analyze(tc.name+".go", []byte(tc.src))
			if err != nil {
				t.Fatalf("Analyze returned error: %v", err)
			}
			if got.HasAutoRegister != tc.want {
				t.Errorf("HasAutoRegister = %v, want %v", got.HasAutoRegister, tc.want)
			}
		})
	}
}

func TestGoAnalyzer_SyntaxErrorsAndEmptyInput(t *testing.T) {
	a := mustGoAnalyzer(t)

	t.Run("empty_input", func(t *testing.T) {
		got, err := a.Analyze("empty.go", nil)
		if err != nil {
			t.Fatalf("Analyze(nil) error: %v", err)
		}
		if got.RelPath != "empty.go" || got.Language != "go" || got.LineCount != 0 {
			t.Errorf("unexpected empty analysis: %+v", got)
		}
		if got.HasAutoRegister || len(got.Imports) != 0 || len(got.Exports) != 0 || len(got.Symbols) != 0 || len(got.Routes) != 0 {
			t.Errorf("expected empty metadata for empty input, got %+v", got)
		}
	})

	t.Run("partial_metadata_before_syntax_error", func(t *testing.T) {
		src := strings.Join([]string{
			"package broken",
			"",
			`import "fmt"`,
			"",
			"type Good struct{}",
			"",
			"func GoodFn() { fmt.Println() }",
			"",
			"func Broken( { {{{",
			"",
		}, "\n")

		got, err := a.Analyze("broken.go", []byte(src))
		if err != nil {
			t.Fatalf("Analyze should handle syntax errors gracefully, got err: %v", err)
		}
		if got.RelPath != "broken.go" || got.Language != "go" {
			t.Errorf("metadata = (%q, %q), want (broken.go, go)", got.RelPath, got.Language)
		}
		if got.LineCount != 9 {
			t.Errorf("LineCount = %d, want 9", got.LineCount)
		}
		if !slices.Contains(got.Imports, "fmt") {
			t.Errorf("expected partial Imports to include fmt, got %v", got.Imports)
		}
		if !slices.Contains(got.Exports, "Good") || !slices.Contains(got.Exports, "GoodFn") {
			t.Errorf("expected partial Exports to include Good and GoodFn, got %v", got.Exports)
		}
	})

	t.Run("completely_invalid_syntax", func(t *testing.T) {
		src := "not valid go code\n@@@###\n"
		got, err := a.Analyze("garbage.go", []byte(src))
		if err != nil {
			t.Fatalf("Analyze should not error on invalid syntax, got: %v", err)
		}
		if got.RelPath != "garbage.go" || got.Language != "go" || got.LineCount != 2 {
			t.Errorf("unexpected analysis on invalid syntax: %+v", got)
		}
	})
}

func TestGoAnalyzer_ConcurrentAnalyze(t *testing.T) {
	a := mustGoAnalyzer(t)

	src := "package p\nimport \"fmt\"\nfunc Exported() { fmt.Println() }\n"
	var wg sync.WaitGroup
	errs := make(chan string, 16)

	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			path := fmt.Sprintf("f%d.go", idx)
			got, err := a.Analyze(path, []byte(src))
			if err != nil {
				errs <- fmt.Sprintf("Analyze(%s) error: %v", path, err)
				return
			}
			if got.RelPath != path || got.LineCount != 3 || !slices.Contains(got.Exports, "Exported") {
				errs <- fmt.Sprintf("Analyze(%s) unexpected result: %+v", path, got)
			}
		}(i)
	}
	wg.Wait()
	close(errs)

	for msg := range errs {
		t.Error(msg)
	}
}
