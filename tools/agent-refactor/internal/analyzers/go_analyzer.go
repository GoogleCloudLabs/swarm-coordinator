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

// AGENT_UNIT: Go AST language analyzer plugin (go/parser + go/ast, init auto-registered).
package analyzers

import (
	"go/ast"
	"go/parser"
	"go/token"
	"strconv"
	"strings"

	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/model"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/registry"
)

var _ model.Analyzer = GoAnalyzer{}

func init() {
	registry.RegisterAnalyzer(GoAnalyzer{})
}

// GoAnalyzer extracts structural metadata from Go source files using go/parser and go/ast.
type GoAnalyzer struct{}

// Language returns the canonical language identifier for Go.
func (GoAnalyzer) Language() string {
	return "go"
}

// Extensions returns the supported Go file extensions.
func (GoAnalyzer) Extensions() []string {
	return []string{".go"}
}

// Analyze parses Go source and extracts imports, exports, symbols, routes, and auto-registration signals.
func (GoAnalyzer) Analyze(relPath string, src []byte) (model.FileAnalysis, error) {
	analysis := model.FileAnalysis{
		RelPath:   relPath,
		Language:  "go",
		LineCount: goCountLines(src),
	}
	if len(src) == 0 {
		return analysis, nil
	}

	fset := token.NewFileSet()
	file, _ := parser.ParseFile(fset, relPath, src, parser.SkipObjectResolution)
	if file == nil {
		return analysis, nil
	}

	analysis.Imports = goExtractImports(file)
	goExtractDecls(fset, file, &analysis)
	analysis.Routes = goExtractRoutes(file)
	return analysis, nil
}

func goExtractImports(file *ast.File) []string {
	var imports []string
	for _, imp := range file.Imports {
		if imp == nil || imp.Path == nil {
			continue
		}
		path, err := strconv.Unquote(imp.Path.Value)
		if err != nil {
			path = strings.Trim(imp.Path.Value, "\"`")
		}
		imports = goAppendUnique(imports, path)
	}
	return imports
}

func goExtractDecls(fset *token.FileSet, file *ast.File, out *model.FileAnalysis) {
	for _, decl := range file.Decls {
		switch d := decl.(type) {
		case *ast.GenDecl:
			if d.Tok != token.TYPE {
				continue
			}
			for _, spec := range d.Specs {
				ts, ok := spec.(*ast.TypeSpec)
				if !ok || ts.Name == nil {
					continue
				}
				name := ts.Name.Name
				if ast.IsExported(name) {
					out.Exports = goAppendUnique(out.Exports, name)
				}
				sym := model.SymbolInfo{
					Name:      name,
					Kind:      "type",
					StartLine: fset.Position(ts.Pos()).Line,
					EndLine:   fset.Position(ts.End()).Line,
				}
				out.Symbols = append(out.Symbols, sym)
			}
		case *ast.FuncDecl:
			if d.Name == nil {
				continue
			}
			name := d.Name.Name
			if ast.IsExported(name) {
				out.Exports = goAppendUnique(out.Exports, name)
			}
			kind := "func"
			clusterHint := ""
			if d.Recv != nil && len(d.Recv.List) > 0 {
				kind = "method"
				clusterHint = goReceiverTypeName(d.Recv)
			} else if name == "init" && !out.HasAutoRegister {
				out.HasAutoRegister = goInitAutoRegisters(d.Body)
			}
			sym := model.SymbolInfo{
				Name:        name,
				Kind:        kind,
				StartLine:   fset.Position(d.Pos()).Line,
				EndLine:     fset.Position(d.End()).Line,
				ClusterHint: clusterHint,
			}
			out.Symbols = append(out.Symbols, sym)
		}
	}
}
