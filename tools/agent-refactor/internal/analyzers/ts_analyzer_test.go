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
	"slices"
	"strings"
	"sync"
	"testing"

	_ "github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/analyzers"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/model"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/registry"
)

func mustTSAnalyzer(t *testing.T) model.Analyzer {
	t.Helper()
	a, ok := registry.AnalyzerForExtension(".ts")
	if !ok || a == nil {
		t.Fatalf("registry.AnalyzerForExtension(.ts) returned ok=%v, analyzer=%v; want registered TSAnalyzer", ok, a)
	}
	return a
}

func findTSSymbol(t *testing.T, symbols []model.SymbolInfo, name string) model.SymbolInfo {
	t.Helper()
	for _, sym := range symbols {
		if sym.Name == name {
			return sym
		}
	}
	t.Fatalf("symbol %q not found in %+v", name, symbols)
	return model.SymbolInfo{}
}

func TestTSAutoRegistrationAndMetadata(t *testing.T) {
	if !slices.Contains(registry.Analyzers(), "typescript") {
		t.Fatalf("registry.Analyzers() = %v; want it to contain \"typescript\"", registry.Analyzers())
	}

	wantExts := []string{".ts", ".tsx", ".js", ".jsx"}
	for _, ext := range []string{".ts", ".tsx", ".js", ".jsx", ".TS", ".TSX", ".JS", ".JSX"} {
		a, ok := registry.AnalyzerForExtension(ext)
		if !ok || a == nil {
			t.Fatalf("registry.AnalyzerForExtension(%q) returned ok=%v; want true", ext, ok)
		}
		if a.Language() != "typescript" {
			t.Errorf("ext %q: Language() = %q; want \"typescript\"", ext, a.Language())
		}
		if !slices.Equal(a.Extensions(), wantExts) {
			t.Errorf("ext %q: Extensions() = %v; want %v", ext, a.Extensions(), wantExts)
		}
		if !strings.HasSuffix(fmt.Sprintf("%T", a), "TSAnalyzer") {
			t.Errorf("ext %q: concrete type = %T; want TSAnalyzer", ext, a)
		}
	}

	a := mustTSAnalyzer(t)
	got, err := a.Analyze("src/app.ts", []byte("const a = 1;\nconst b = 2;\n"))
	if err != nil {
		t.Fatalf("Analyze returned unexpected error: %v", err)
	}
	if got.RelPath != "src/app.ts" {
		t.Errorf("RelPath = %q; want \"src/app.ts\"", got.RelPath)
	}
	if got.Language != "typescript" {
		t.Errorf("Language = %q; want \"typescript\"", got.Language)
	}
	if got.LineCount != 2 {
		t.Errorf("LineCount = %d; want 2", got.LineCount)
	}

	crlf, err := a.Analyze("src/crlf.ts", []byte("const a = 1;\r\nconst b = 2;\r\nconst c = 3;"))
	if err != nil {
		t.Fatalf("Analyze CRLF returned error: %v", err)
	}
	if crlf.LineCount != 3 {
		t.Errorf("CRLF LineCount = %d; want 3", crlf.LineCount)
	}

	empty, err := a.Analyze("src/empty.ts", nil)
	if err != nil {
		t.Fatalf("Analyze empty returned error: %v", err)
	}
	if empty.LineCount != 0 {
		t.Errorf("empty LineCount = %d; want 0", empty.LineCount)
	}
}

func TestTSImports(t *testing.T) {
	a := mustTSAnalyzer(t)
	src := strings.Join([]string{
		`import React from 'react';`,
		`import axios, { AxiosError } from "axios";`,
		`import * as path from 'node:path';`,
		`import type { User } from './types';`,
		`import {`,
		`  formatDate,`,
		`  parseDate,`,
		`} from './utils/date';`,
		`import './styles.css';`,
		`import { useState } from 'react';`,
		`const fs = require('node:fs');`,
		`const cfg = require("./config");`,
		`// import ignoredLine from 'commented-line';`,
		`/*`,
		`import ignoredBlock from 'commented-block';`,
		`const nope = require('commented-req');`,
		`*/`,
	}, "\n")

	got, err := a.Analyze("src/imports.ts", []byte(src))
	if err != nil {
		t.Fatalf("Analyze returned error: %v", err)
	}
	want := []string{
		"react",
		"axios",
		"node:path",
		"./types",
		"./utils/date",
		"./styles.css",
		"node:fs",
		"./config",
	}
	if !slices.Equal(got.Imports, want) {
		t.Errorf("Imports = %v; want %v", got.Imports, want)
	}
}

func TestTSExports(t *testing.T) {
	a := mustTSAnalyzer(t)
	src := strings.Join([]string{
		`export function renderApp() {}`,
		`export async function fetchData() {}`,
		`export const API_URL = "https://example.com";`,
		`export let counter = 0;`,
		`export var legacyFlag = true;`,
		`export class AuthService {}`,
		`export abstract class BaseController {}`,
		`export interface UserRecord { id: string; }`,
		`export type UserID = string;`,
		`export default function MainPage() {}`,
		`export function parse(x: string): number;`,
		`export function parse(x: unknown): number { return 0; }`,
		`// export function ghostFn() {}`,
		`const fake = "export const notExported = 1";`,
	}, "\n")

	got, err := a.Analyze("src/exports.ts", []byte(src))
	if err != nil {
		t.Fatalf("Analyze returned error: %v", err)
	}
	want := []string{
		"renderApp",
		"fetchData",
		"API_URL",
		"counter",
		"legacyFlag",
		"AuthService",
		"BaseController",
		"UserRecord",
		"UserID",
		"MainPage",
		"parse",
	}
	if !slices.Equal(got.Exports, want) {
		t.Errorf("Exports = %v; want %v", got.Exports, want)
	}

	anon, err := a.Analyze("src/anon_default.ts", []byte("export default { enabled: true };\n"))
	if err != nil {
		t.Fatalf("Analyze anonymous default returned error: %v", err)
	}
	if !slices.Equal(anon.Exports, []string{"default"}) {
		t.Errorf("anonymous default Exports = %v; want [default]", anon.Exports)
	}

	defClass, err := a.Analyze("src/class_default.ts", []byte("export default class AppShell {}\n"))
	if err != nil {
		t.Fatalf("Analyze default class returned error: %v", err)
	}
	if !slices.Equal(defClass.Exports, []string{"AppShell"}) {
		t.Errorf("default class Exports = %v; want [AppShell]", defClass.Exports)
	}
}

func TestTSSymbolsAndSpans(t *testing.T) {
	a := mustTSAnalyzer(t)
	tsxSrc := strings.Join([]string{
		`import React from 'react';`,   // 1
		``,                             // 2
		`export interface UserProps {`, // 3
		`  name: string;`,              // 4
		`}`,                            // 5
		``,                             // 6
		`export type UserID = string;`, // 7
		``,                             // 8
		`export function useUserSession(id: UserID) {`, // 9
		`  function innerHelper() {`,                   // 10
		`    return id;`,                               // 11
		`  }`,                                          // 12
		`  return innerHelper();`,                      // 13
		`}`,                                            // 14
		``,                                             // 15
		`export const UserCard = ({ name }: UserProps) => {`, // 16
		`  const braces = "{ not } a block";`,                // 17
		"  const tpl = `hello { ${name} }`;",                 // 18
		`  // } fake close comment`,                          // 19
		`  return <div>{name}</div>;`,                        // 20
		`};`,                                                 // 21
		``,                                                   // 22
		`export class UserStore {`,                           // 23
		`  load() {`,                                         // 24
		`    return [];`,                                     // 25
		`  }`,                                                // 26
		`}`,                                                  // 27
		``,                                                   // 28
		`function formatUserName(n: string) {`,               // 29
		`  return n.trim();`,                                 // 30
		`}`,                                                  // 31
		``,                                                   // 32
		`export const addNumbers = (a: number, b: number) => a + b;`, // 33
	}, "\n")

	got, err := a.Analyze("src/UserCard.tsx", []byte(tsxSrc))
	if err != nil {
		t.Fatalf("Analyze .tsx returned error: %v", err)
	}

	wantSymbols := []struct {
		name      string
		kind      string
		startLine int
		endLine   int
	}{
		{name: "UserProps", kind: "type", startLine: 3, endLine: 5},
		{name: "UserID", kind: "type", startLine: 7, endLine: 7},
		{name: "useUserSession", kind: "hook", startLine: 9, endLine: 14},
		{name: "UserCard", kind: "component", startLine: 16, endLine: 21},
		{name: "UserStore", kind: "class", startLine: 23, endLine: 27},
		{name: "formatUserName", kind: "function", startLine: 29, endLine: 31},
		{name: "addNumbers", kind: "function", startLine: 33, endLine: 33},
	}

	if len(got.Symbols) != len(wantSymbols) {
		t.Fatalf("len(Symbols) = %d (%+v); want %d (nested symbols must be excluded)", len(got.Symbols), got.Symbols, len(wantSymbols))
	}
	for _, want := range wantSymbols {
		sym := findTSSymbol(t, got.Symbols, want.name)
		if sym.Kind != want.kind || sym.StartLine != want.startLine || sym.EndLine != want.endLine {
			t.Errorf("symbol %q = {Kind:%q Start:%d End:%d}; want {Kind:%q Start:%d End:%d}",
				want.name, sym.Kind, sym.StartLine, sym.EndLine, want.kind, want.startLine, want.endLine)
		}
	}

	tsSrc := strings.Join([]string{
		`export function MakeConfig() {`,
		`  return { ok: true };`,
		`}`,
		`export const useFetchItems = () => {`,
		`  return [];`,
		`};`,
	}, "\n")
	tsGot, err := a.Analyze("src/config.ts", []byte(tsSrc))
	if err != nil {
		t.Fatalf("Analyze .ts returned error: %v", err)
	}
	if sym := findTSSymbol(t, tsGot.Symbols, "MakeConfig"); sym.Kind != "function" {
		t.Errorf("plain .ts MakeConfig Kind = %q; want \"function\"", sym.Kind)
	}
	if sym := findTSSymbol(t, tsGot.Symbols, "useFetchItems"); sym.Kind != "hook" {
		t.Errorf("useFetchItems Kind = %q; want \"hook\"", sym.Kind)
	}

	jsxGot, err := a.Analyze("src/Badge.jsx", []byte("export function ProfileBadge() {\n  return <span />;\n}\n"))
	if err != nil {
		t.Fatalf("Analyze .jsx returned error: %v", err)
	}
	if sym := findTSSymbol(t, jsxGot.Symbols, "ProfileBadge"); sym.Kind != "component" {
		t.Errorf("ProfileBadge Kind = %q; want \"component\"", sym.Kind)
	}
}

func TestTSMultilineArrowAndDestructuredParams(t *testing.T) {
	a := mustTSAnalyzer(t)
	src := strings.Join([]string{
		`export const UserCard = ({ name }: UserProps) => (`, // 1
		`  <div>{name}</div>`,                                // 2
		`);`,                                                 // 3
		``,                                                   // 4
		`export const Banner = (p: Props) => (`,              // 5
		`  <div>{p.title}</div>`,                             // 6
		`)`,                                                  // 7
		`export function afterBanner() {`,                    // 8
		`  return 1;`,                                        // 9
		`}`,                                                  // 10
		``,                                                   // 11
		`export const PlainBanner = (p: Props) => (`, // 12
		`  <div>Hello</div>`,                         // 13
		`)`,                                          // 14
		`export const nextHelper = () => 42`,         // 15
		``,                                           // 16
		`export function saveUser(`,                  // 17
		`  { id }: UserInput`,                        // 18
		`) {`,                                        // 19
		`  return id;`,                               // 20
		`}`,                                          // 21
		``,                                           // 22
		`export function transformUser(`,             // 23
		`  opts: {`,                                  // 24
		`    id: string;`,                            // 25
		`  }`,                                        // 26
		`): { ok: boolean } {`,                       // 27
		`  return { ok: Boolean(opts.id) };`,         // 28
		`}`,                                          // 29
		``,                                           // 30
		`export const TypedBanner: (p: Props) => JSX.Element = (p) => (`, // 31
		`  <span>{p.title}</span>`,                                       // 32
		`);`,                                                             // 33
		``,                                                               // 34
		`export const ActionButton = ({ onClick }: Props) => (`, // 35
		`  <button onClick={() => onClick()}>`,                  // 36
		`    Go`,                                                // 37
		`  </button>`,                                           // 38
		`);`,                                                    // 39
	}, "\n")

	got, err := a.Analyze("src/Multiline.tsx", []byte(src))
	if err != nil {
		t.Fatalf("Analyze returned error: %v", err)
	}

	wantSymbols := []struct {
		name      string
		kind      string
		startLine int
		endLine   int
	}{
		{name: "UserCard", kind: "component", startLine: 1, endLine: 3},
		{name: "Banner", kind: "component", startLine: 5, endLine: 7},
		{name: "afterBanner", kind: "function", startLine: 8, endLine: 10},
		{name: "PlainBanner", kind: "component", startLine: 12, endLine: 14},
		{name: "nextHelper", kind: "function", startLine: 15, endLine: 15},
		{name: "saveUser", kind: "function", startLine: 17, endLine: 21},
		{name: "transformUser", kind: "function", startLine: 23, endLine: 29},
		{name: "TypedBanner", kind: "component", startLine: 31, endLine: 33},
		{name: "ActionButton", kind: "component", startLine: 35, endLine: 39},
	}

	if len(got.Symbols) != len(wantSymbols) {
		t.Fatalf("len(Symbols) = %d (%+v); want %d", len(got.Symbols), got.Symbols, len(wantSymbols))
	}
	for _, want := range wantSymbols {
		sym := findTSSymbol(t, got.Symbols, want.name)
		if sym.Kind != want.kind || sym.StartLine != want.startLine || sym.EndLine != want.endLine {
			t.Errorf("symbol %q = {Kind:%q Start:%d End:%d}; want {Kind:%q Start:%d End:%d}",
				want.name, sym.Kind, sym.StartLine, sym.EndLine, want.kind, want.startLine, want.endLine)
		}
	}
}

func TestTSClusterHints(t *testing.T) {
	a := mustTSAnalyzer(t)
	src := strings.Join([]string{
		`export function useAuthToken() { return ""; }`,
		`export interface UserProps { id: string; }`,
		`export const UserProfile = ({ id }: UserProps) => <div>{id}</div>;`,
		`export function formatDate(d: Date) { return d.toISOString(); }`,
		`export class OrderService {}`,
	}, "\n")

	got, err := a.Analyze("src/clusters.tsx", []byte(src))
	if err != nil {
		t.Fatalf("Analyze returned error: %v", err)
	}

	wantHints := map[string]string{
		"useAuthToken": "auth",
		"UserProps":    "user",
		"UserProfile":  "user",
		"formatDate":   "format",
		"OrderService": "order",
	}
	for name, wantHint := range wantHints {
		sym := findTSSymbol(t, got.Symbols, name)
		if sym.ClusterHint != wantHint {
			t.Errorf("symbol %q ClusterHint = %q; want %q", name, sym.ClusterHint, wantHint)
		}
	}
}

func TestTSRoutes(t *testing.T) {
	a := mustTSAnalyzer(t)
	src := strings.Join([]string{
		`export function AppRoutes() {`,
		`  return (`,
		`    <Routes>`,
		`      <Route path="/dashboard" element={<Dashboard />} />`,
		`      <Route exact path='/users/:id' component={UserPage} />`,
		`      <Route path="/dashboard" element={<Dashboard />} />`,
		`      // <Route path="/commented-route" />`,
		`      /* <Route path="/block-commented-route" /> */`,
		`    </Routes>`,
		`  );`,
		`}`,
		`app.get("/api/users", listUsers);`,
		`router.post('/api/users', createUser);`,
		`hono.delete("/api/users/:id", deleteUser);`,
		`app.put('/api/items/:id', updateItem);`,
		`app.patch("/api/items/:id", patchItem);`,
		`app.get("/api/users", duplicateHandler);`,
		`// app.get("/api/hidden", noop);`,
	}, "\n")

	got, err := a.Analyze("src/routes.tsx", []byte(src))
	if err != nil {
		t.Fatalf("Analyze returned error: %v", err)
	}
	want := []string{
		"/dashboard",
		"/users/:id",
		"GET /api/users",
		"POST /api/users",
		"DELETE /api/users/:id",
		"PUT /api/items/:id",
		"PATCH /api/items/:id",
	}
	if !slices.Equal(got.Routes, want) {
		t.Errorf("Routes = %v; want %v", got.Routes, want)
	}
}

func TestTSAutoRegisterDetection(t *testing.T) {
	a := mustTSAnalyzer(t)
	cases := []struct {
		name string
		src  string
		want bool
	}{
		{
			name: "import.meta.glob",
			src:  `const panels = import.meta.glob('./panels/*.tsx', { eager: true });`,
			want: true,
		},
		{
			name: "registerPanel",
			src:  `registerPanel('metrics', MetricsPanel);`,
			want: true,
		},
		{
			name: "registerPlugin",
			src:  `export const init = () => registerPlugin(myPlugin);`,
			want: true,
		},
		{
			name: "line comment ignored",
			src:  `// registerPlugin(fakePlugin);`,
			want: false,
		},
		{
			name: "block comment ignored",
			src:  `/* import.meta.glob('./panels/*.tsx') */`,
			want: false,
		},
		{
			name: "string literal ignored",
			src:  `const help = "call registerPanel or import.meta.glob";`,
			want: false,
		},
		{
			name: "plain file",
			src:  `export function hello() { return "world"; }`,
			want: false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := a.Analyze("src/plugin.ts", []byte(tc.src))
			if err != nil {
				t.Fatalf("Analyze returned error: %v", err)
			}
			if got.HasAutoRegister != tc.want {
				t.Errorf("HasAutoRegister = %v; want %v", got.HasAutoRegister, tc.want)
			}
		})
	}
}

func TestTSEdgeCasesAndConcurrency(t *testing.T) {
	a := mustTSAnalyzer(t)

	for _, tc := range []struct {
		name string
		src  string
	}{
		{name: "empty", src: ""},
		{name: "whitespace", src: "   \n\t\n"},
		{name: "comments only", src: "// line comment\n/* block\ncomment */\n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := a.Analyze("src/edge.ts", []byte(tc.src))
			if err != nil {
				t.Fatalf("Analyze returned error: %v", err)
			}
			if len(got.Imports) != 0 || len(got.Exports) != 0 || len(got.Symbols) != 0 || len(got.Routes) != 0 || got.HasAutoRegister {
				t.Errorf("expected empty analysis, got %+v", got)
			}
		})
	}

	t.Run("unclosed brace does not panic", func(t *testing.T) {
		got, err := a.Analyze("src/broken.ts", []byte("export function broken() {\n  const x = 1;\n"))
		if err != nil {
			t.Fatalf("Analyze returned error: %v", err)
		}
		sym := findTSSymbol(t, got.Symbols, "broken")
		if sym.StartLine != 1 || sym.EndLine != 2 {
			t.Errorf("broken span = [%d, %d]; want [1, 2]", sym.StartLine, sym.EndLine)
		}
	})

	t.Run("crlf preservation", func(t *testing.T) {
		src := "import a from 'a';\r\nexport function run() {\r\n  return 1;\r\n}\r\n"
		got, err := a.Analyze("src/win.ts", []byte(src))
		if err != nil {
			t.Fatalf("Analyze returned error: %v", err)
		}
		if got.LineCount != 4 {
			t.Errorf("LineCount = %d; want 4", got.LineCount)
		}
		if !slices.Equal(got.Imports, []string{"a"}) {
			t.Errorf("Imports = %v; want [a]", got.Imports)
		}
		if !slices.Equal(got.Exports, []string{"run"}) {
			t.Errorf("Exports = %v; want [run]", got.Exports)
		}
		sym := findTSSymbol(t, got.Symbols, "run")
		if sym.StartLine != 2 || sym.EndLine != 4 {
			t.Errorf("run span = [%d, %d]; want [2, 4]", sym.StartLine, sym.EndLine)
		}
	})

	t.Run("concurrent analyze race free", func(t *testing.T) {
		src := []byte("import React from 'react';\nexport const App = () => <div />;\napp.get('/health', ok);\nregisterPanel('app', App);\n")
		const workers = 16
		results := make([]model.FileAnalysis, workers)
		errs := make([]error, workers)
		var wg sync.WaitGroup
		for i := 0; i < workers; i++ {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				results[idx], errs[idx] = a.Analyze("src/App.tsx", src)
			}(i)
		}
		wg.Wait()
		for i := 0; i < workers; i++ {
			if errs[i] != nil {
				t.Fatalf("worker %d returned error: %v", i, errs[i])
			}
			if !results[i].HasAutoRegister || len(results[i].Symbols) != 1 || len(results[i].Routes) != 1 {
				t.Fatalf("worker %d returned unexpected analysis: %+v", i, results[i])
			}
		}
	})
}
