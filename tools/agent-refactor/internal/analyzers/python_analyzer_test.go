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
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"

	_ "github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/analyzers"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/model"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/registry"
)

func mustPythonAnalyzer(t *testing.T) model.Analyzer {
	t.Helper()
	a, ok := registry.AnalyzerForExtension(".py")
	if !ok || a == nil {
		t.Fatalf("expected python analyzer to be auto-registered for .py, got ok=%v analyzer=%v", ok, a)
	}
	return a
}

// AC1: Auto-registration, canonical metadata, and line counting.
func TestPythonAnalyzerAutoRegistrationAndMetadata(t *testing.T) {
	if !slices.Contains(registry.Analyzers(), "python") {
		t.Fatalf("registry.Analyzers() = %v, want to contain %q", registry.Analyzers(), "python")
	}

	a := mustPythonAnalyzer(t)
	if a.Language() != "python" {
		t.Fatalf("Language() = %q, want %q", a.Language(), "python")
	}
	wantExt := []string{".py"}
	if !slices.Equal(a.Extensions(), wantExt) {
		t.Fatalf("Extensions() = %v, want %v", a.Extensions(), wantExt)
	}

	upper, ok := registry.AnalyzerForExtension(".PY")
	if !ok || upper == nil || upper.Language() != "python" {
		t.Fatalf("AnalyzerForExtension(.PY) = (%v, %v), want python analyzer", upper, ok)
	}

	got, err := a.Analyze("pkg/mod.py", []byte("x = 1\ny = 2\n"))
	if err != nil {
		t.Fatalf("Analyze returned error: %v", err)
	}
	if got.RelPath != "pkg/mod.py" || got.Language != "python" || got.LineCount != 2 {
		t.Fatalf("metadata = {RelPath:%q Language:%q LineCount:%d}, want {pkg/mod.py python 2}",
			got.RelPath, got.Language, got.LineCount)
	}

	noTrail, err := a.Analyze("one.py", []byte("x = 1"))
	if err != nil {
		t.Fatalf("Analyze single line error: %v", err)
	}
	if noTrail.LineCount != 1 {
		t.Fatalf("single line LineCount = %d, want 1", noTrail.LineCount)
	}

	crlf, err := a.Analyze("win.py", []byte("a = 1\r\nb = 2\r\nc = 3"))
	if err != nil {
		t.Fatalf("Analyze CRLF error: %v", err)
	}
	if crlf.LineCount != 3 {
		t.Fatalf("CRLF LineCount = %d, want 3", crlf.LineCount)
	}
}

// AC2: Import extraction across standard, aliased, comma, from, relative, and indented forms.
func TestPythonAnalyzerImports(t *testing.T) {
	a := mustPythonAnalyzer(t)
	src := strings.Join([]string{
		`"""Module docstring`,
		`import fake_doc_import`,
		`from fake.doc import Ignored`,
		`"""`,
		`# import commented_out`,
		`import os`,
		`import sys as system, json, pathlib.Path as P`,
		`from fastapi import FastAPI, Depends`,
		`from pkg.sub.mod import (`,
		`    Alpha,`,
		`    Beta,`,
		`)`,
		`from .local import helper`,
		`from ..parent import base`,
		`from . import sibling`,
		`import os`,
		`from fastapi import HTTPException`,
		`'''`,
		`import single_quoted_doc`,
		`'''`,
		`def load():`,
		`    import lazy_mod`,
		`    return lazy_mod`,
	}, "\n") + "\n"

	got, err := a.Analyze("app/imports.py", []byte(src))
	if err != nil {
		t.Fatalf("Analyze returned error: %v", err)
	}

	want := []string{
		"os",
		"sys",
		"json",
		"pathlib.Path",
		"fastapi",
		"pkg.sub.mod",
		".local",
		"..parent",
		".",
		"lazy_mod",
	}
	if !slices.Equal(got.Imports, want) {
		t.Fatalf("Imports = %v, want %v", got.Imports, want)
	}
}

// AC3: Top-level symbols with decorator-inclusive StartLine and indentation-tracked EndLine.
func TestPythonAnalyzerSymbolsAndIndentSpans(t *testing.T) {
	a := mustPythonAnalyzer(t)
	src := strings.Join([]string{
		`# line 1 header`,
		`@cache`,                            // 2
		`@trace("compute")`,                 // 3
		`def compute_total(items):`,         // 4
		`    total = 0`,                     // 5
		`    for item in items:`,            // 6
		`        total += item`,             // 7
		`    return total`,                  // 8
		``,                                  // 9
		`# trailing comment`,                // 10
		`async def fetch_record(id):`,       // 11
		`    """Fetch a record.`,            // 12
		`def fake_in_docstring():`,          // 13
		`    pass`,                          // 14
		`    """`,                           // 15
		`    def nested_helper():`,          // 16
		`        return id`,                 // 17
		``,                                  // 18
		`    return nested_helper()`,        // 19
		``,                                  // 20
		`class UserService:`,                // 21
		`    def __init__(self, db):`,       // 22
		`        self.db = db`,              // 23
		``,                                  // 24
		`    def get_user(self, uid):`,      // 25
		`        return self.db[uid]`,       // 26
		``,                                  // 27
		`def _internal_flag(): return True`, // 28
	}, "\n") + "\n"

	got, err := a.Analyze("app/service.py", []byte(src))
	if err != nil {
		t.Fatalf("Analyze returned error: %v", err)
	}

	type span struct {
		Name      string
		Kind      string
		StartLine int
		EndLine   int
	}
	var gotSpans []span
	for _, s := range got.Symbols {
		gotSpans = append(gotSpans, span{
			Name:      s.Name,
			Kind:      s.Kind,
			StartLine: s.StartLine,
			EndLine:   s.EndLine,
		})
	}
	wantSpans := []span{
		{Name: "compute_total", Kind: "function", StartLine: 2, EndLine: 8},
		{Name: "fetch_record", Kind: "async_function", StartLine: 11, EndLine: 19},
		{Name: "UserService", Kind: "class", StartLine: 21, EndLine: 26},
		{Name: "_internal_flag", Kind: "function", StartLine: 28, EndLine: 28},
	}
	if !reflect.DeepEqual(gotSpans, wantSpans) {
		t.Fatalf("Symbols spans = %+v, want %+v", gotSpans, wantSpans)
	}
}

// AC4: Deterministic ClusterHint derivation for routes, classes, and functions.
func TestPythonAnalyzerClusterHints(t *testing.T) {
	a := mustPythonAnalyzer(t)
	src := strings.Join([]string{
		`@router.get("/users/{user_id}")`,
		`async def get_user(user_id):`,
		`    return user_id`,
		``,
		`@app.get("/")`,
		`def index():`,
		`    return "ok"`,
		``,
		`class UserService:`,
		`    pass`,
		``,
		`def parse_imports(lines):`,
		`    return lines`,
		``,
		`def _validate_token(tok):`,
		`    return bool(tok)`,
		``,
		`def health():`,
		`    return True`,
	}, "\n") + "\n"

	got, err := a.Analyze("app/hints.py", []byte(src))
	if err != nil {
		t.Fatalf("Analyze returned error: %v", err)
	}

	hints := map[string]string{}
	for _, s := range got.Symbols {
		hints[s.Name] = s.ClusterHint
	}
	wantHints := map[string]string{
		"get_user":        "route:users",
		"index":           "route:root",
		"UserService":     "user",
		"parse_imports":   "parse",
		"_validate_token": "validate",
		"health":          "health",
	}
	if !reflect.DeepEqual(hints, wantHints) {
		t.Fatalf("ClusterHints = %v, want %v", hints, wantHints)
	}
}

// AC5: Exports from explicit __all__ (single, multiline, empty) or fallback to public top-level defs/classes.
func TestPythonAnalyzerExports(t *testing.T) {
	a := mustPythonAnalyzer(t)

	cases := []struct {
		name string
		src  string
		want []string
	}{
		{
			name: "default_without_dunder_all",
			src: strings.Join([]string{
				`def public_fn():`,
				`    pass`,
				`async def fetch_data():`,
				`    pass`,
				`class PublicModel:`,
				`    pass`,
				`def _private_fn():`,
				`    pass`,
				`class _Hidden:`,
				`    pass`,
				`def __dunder__():`,
				`    pass`,
			}, "\n"),
			want: []string{"public_fn", "fetch_data", "PublicModel"},
		},
		{
			name: "single_line_dunder_all",
			src: strings.Join([]string{
				`__all__ = ["PublicModel", 'custom_export']`,
				`def other_public():`,
				`    pass`,
				`class PublicModel:`,
				`    pass`,
			}, "\n"),
			want: []string{"PublicModel", "custom_export"},
		},
		{
			name: "multiline_tuple_dunder_all",
			src: strings.Join([]string{
				`__all__ = (`,
				`    "alpha",`,
				`    'beta',  # trailing comment`,
				`)`,
				`def ignored_fn():`,
				`    pass`,
			}, "\n"),
			want: []string{"alpha", "beta"},
		},
		{
			name: "explicit_empty_dunder_all",
			src: strings.Join([]string{
				`__all__ = []`,
				`def public_fn():`,
				`    pass`,
			}, "\n"),
			want: nil,
		},
		{
			name: "dunder_all_in_docstring_ignored",
			src: strings.Join([]string{
				`"""`,
				`__all__ = ["fake"]`,
				`"""`,
				`def real_fn():`,
				`    pass`,
			}, "\n"),
			want: []string{"real_fn"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := a.Analyze("pkg/"+tc.name+".py", []byte(tc.src))
			if err != nil {
				t.Fatalf("Analyze error: %v", err)
			}
			if len(tc.want) == 0 {
				if len(got.Exports) != 0 {
					t.Fatalf("Exports = %v, want empty", got.Exports)
				}
				return
			}
			if !slices.Equal(got.Exports, tc.want) {
				t.Fatalf("Exports = %v, want %v", got.Exports, tc.want)
			}
		})
	}
}

// AC6: FastAPI/Flask/Starlette route decorator extraction.
func TestPythonAnalyzerRoutes(t *testing.T) {
	a := mustPythonAnalyzer(t)
	src := strings.Join([]string{
		`# @app.get("/commented")`,
		`"""`,
		`@app.get("/in-docstring")`,
		`"""`,
		`@app.middleware("http")`,
		`async def log_requests(req, call_next):`,
		`    return await call_next(req)`,
		``,
		`@app.get("/users")`,
		`def list_users():`,
		`    return []`,
		``,
		`@router.post('/items/{item_id}', status_code=201)`,
		`async def create_item(item_id):`,
		`    return item_id`,
		``,
		`@app.put("/items/{item_id}")`,
		`def update_item(item_id):`,
		`    return item_id`,
		``,
		`@router.delete("/items/{item_id}")`,
		`def delete_item(item_id):`,
		`    return None`,
		``,
		`@router.patch("/users/me")`,
		`def patch_me():`,
		`    return {}`,
		``,
		`@bp.route("/health", methods=["GET"])`,
		`def health():`,
		`    return "ok"`,
		``,
		`@app.api_route("/legacy", methods=["GET", "POST"])`,
		`def legacy():`,
		`    return "old"`,
		``,
		`@app.websocket("/ws/chat")`,
		`async def chat_ws(ws):`,
		`    pass`,
		``,
		`@app.options("/cors")`,
		`def cors():`,
		`    pass`,
		``,
		`@app.head("/ping")`,
		`def ping():`,
		`    pass`,
	}, "\n") + "\n"

	got, err := a.Analyze("app/routes.py", []byte(src))
	if err != nil {
		t.Fatalf("Analyze returned error: %v", err)
	}

	want := []string{
		"GET /users",
		"POST /items/{item_id}",
		"PUT /items/{item_id}",
		"DELETE /items/{item_id}",
		"PATCH /users/me",
		"ROUTE /health",
		"API_ROUTE /legacy",
		"WEBSOCKET /ws/chat",
		"OPTIONS /cors",
		"HEAD /ping",
	}
	if !slices.Equal(got.Routes, want) {
		t.Fatalf("Routes = %v, want %v", got.Routes, want)
	}
}

// AC7: HasAutoRegister detection for @register_* and pkgutil.iter_modules.
func TestPythonAnalyzerAutoRegister(t *testing.T) {
	a := mustPythonAnalyzer(t)

	cases := []struct {
		name string
		src  string
		want bool
	}{
		{
			name: "register_decorator_bare",
			src:  "@register_plugin\nclass MyPlugin:\n    pass\n",
			want: true,
		},
		{
			name: "register_decorator_called",
			src:  "@register_analyzer(\"python\")\ndef analyze():\n    pass\n",
			want: true,
		},
		{
			name: "pkgutil_iter_modules",
			src:  "import pkgutil\nfor info in pkgutil.iter_modules(['plugins']):\n    pass\n",
			want: true,
		},
		{
			name: "plain_module",
			src:  "def hello():\n    return 'world'\n",
			want: false,
		},
		{
			name: "only_in_comments_and_docstrings",
			src: strings.Join([]string{
				`# @register_plugin`,
				`# pkgutil.iter_modules(path)`,
				`"""`,
				`@register_route("/x")`,
				`pkgutil.iter_modules(path)`,
				`"""`,
				`def regular():`,
				`    return 1`,
			}, "\n"),
			want: false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := a.Analyze("plugins/"+tc.name+".py", []byte(tc.src))
			if err != nil {
				t.Fatalf("Analyze error: %v", err)
			}
			if got.HasAutoRegister != tc.want {
				t.Fatalf("HasAutoRegister = %v, want %v", got.HasAutoRegister, tc.want)
			}
		})
	}
}

// AC8: Edge cases (empty, comment/docstring-only, CRLF, single-line defs) and concurrent race safety.
func TestPythonAnalyzerEdgeCasesAndConcurrency(t *testing.T) {
	a := mustPythonAnalyzer(t)

	empty, err := a.Analyze("empty.py", []byte(""))
	if err != nil {
		t.Fatalf("Analyze empty error: %v", err)
	}
	if empty.LineCount != 0 || len(empty.Imports) != 0 || len(empty.Exports) != 0 ||
		len(empty.Symbols) != 0 || len(empty.Routes) != 0 || empty.HasAutoRegister {
		t.Fatalf("empty file analysis = %+v, want zero metadata", empty)
	}

	docsOnly, err := a.Analyze("docs.py", []byte("# comment\n\"\"\"\ndef nope(): pass\n\"\"\"\n"))
	if err != nil {
		t.Fatalf("Analyze docsOnly error: %v", err)
	}
	if docsOnly.LineCount != 4 || len(docsOnly.Symbols) != 0 || len(docsOnly.Exports) != 0 {
		t.Fatalf("docsOnly = %+v, want LineCount=4 and no symbols/exports", docsOnly)
	}

	crlfSrc := "import os\r\n__all__ = [\"go\"]\r\n@app.get(\"/ok\")\r\ndef go(): return 1\r\nclass Empty: pass\r\n"
	crlfGot, err := a.Analyze("crlf.py", []byte(crlfSrc))
	if err != nil {
		t.Fatalf("Analyze CRLF error: %v", err)
	}
	if crlfGot.LineCount != 5 || !slices.Equal(crlfGot.Imports, []string{"os"}) ||
		!slices.Equal(crlfGot.Exports, []string{"go"}) || !slices.Equal(crlfGot.Routes, []string{"GET /ok"}) ||
		len(crlfGot.Symbols) != 2 || crlfGot.Symbols[1].StartLine != 5 || crlfGot.Symbols[1].EndLine != 5 {
		t.Fatalf("unexpected CRLF analysis: %+v", crlfGot)
	}

	// Concurrent execution check under -race.
	var wg sync.WaitGroup
	errs := make(chan string, 16)
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			res, runErr := a.Analyze("crlf.py", []byte(crlfSrc))
			if runErr != nil {
				errs <- runErr.Error()
				return
			}
			if !reflect.DeepEqual(res, crlfGot) {
				errs <- "non-deterministic concurrent result"
			}
		}()
	}
	wg.Wait()
	close(errs)
	for msg := range errs {
		t.Fatalf("concurrent Analyze failure: %s", msg)
	}
}
