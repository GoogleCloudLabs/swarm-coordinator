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

package scanner_test

import (
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/model"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/scanner"
)

func writeRefTestFile(t *testing.T, root, rel, content string) {
	t.Helper()
	full := filepath.Join(root, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		t.Fatalf("MkdirAll(%s): %v", rel, err)
	}
	if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
		t.Fatalf("WriteFile(%s): %v", rel, err)
	}
}

// AC1: Python literal path reads via full path, parent/base, pathlib /, os.path.join, and joinpath.
func TestFindTestFileRefsPythonLiteralReads(t *testing.T) {
	root := t.TempDir()
	testFiles := map[string]string{
		"tests/test_full_path.py": `from pathlib import Path
def test_client_contract():
    text = Path("dashboard/frontend/src/api/client.ts").read_text()
    assert "fetchModels" in text
`,
		"tests/test_open_parent_base.py": `def test_service_contract():
    with open("backend/service.py", "r") as fh:
        assert "def run" in fh.read()
`,
		"tests/test_pathlib_slash.py": `from pathlib import Path
FRONTEND = Path(__file__).parents[1] / "dashboard" / "frontend" / "src"
def test_api_routes():
    src = (FRONTEND / "api" / "client.ts").read_text()
    assert "/v1/models" in src
`,
		"tests/test_pathlib_single_quotes.py": `from pathlib import Path
def test_study_page():
    src = (ROOT / 'pages' / 'OrderBuilderPage.tsx').read_text()
    assert "StudyBuilder" in src
`,
		"tests/test_os_path_join.py": `import os
def test_join_client():
    p = os.path.join(REPO_ROOT, "dashboard", "frontend", "src", "api", "client.ts")
    assert os.path.exists(p)
`,
		"tests/test_joinpath.py": `from pathlib import Path
def test_joinpath_page():
    p = SRC_DIR.joinpath('pages', 'OrderBuilderPage.tsx')
    assert "export" in p.read_text()
`,
		"tests/test_multiline_join.py": `import os
def test_multiline_service():
    target = os.path.join(
        REPO_ROOT,
        "backend",
        "service.py",
    )
    assert open(target).read()
`,
	}

	var files []model.FileMetrics
	for rel, body := range testFiles {
		writeRefTestFile(t, root, rel, body)
		files = append(files, model.FileMetrics{RelPath: rel, Language: "python", IsTest: true})
	}

	hotspots := []string{
		"dashboard/frontend/src/api/client.ts",
		"dashboard/frontend/src/pages/OrderBuilderPage.tsx",
		"backend/service.py",
	}
	got := scanner.FindTestFileRefs(root, files, hotspots)

	wantClient := []string{
		"tests/test_full_path.py",
		"tests/test_os_path_join.py",
		"tests/test_pathlib_slash.py",
	}
	if !slices.Equal(got["dashboard/frontend/src/api/client.ts"], wantClient) {
		t.Errorf("client.ts refs = %v, want %v", got["dashboard/frontend/src/api/client.ts"], wantClient)
	}

	wantPage := []string{
		"tests/test_joinpath.py",
		"tests/test_pathlib_single_quotes.py",
	}
	if !slices.Equal(got["dashboard/frontend/src/pages/OrderBuilderPage.tsx"], wantPage) {
		t.Errorf("OrderBuilderPage.tsx refs = %v, want %v", got["dashboard/frontend/src/pages/OrderBuilderPage.tsx"], wantPage)
	}

	wantService := []string{
		"tests/test_multiline_join.py",
		"tests/test_open_parent_base.py",
	}
	if !slices.Equal(got["backend/service.py"], wantService) {
		t.Errorf("service.py refs = %v, want %v", got["backend/service.py"], wantService)
	}
}

// AC2: TypeScript and JavaScript literal path reads via fs.readFileSync, path.resolve, and path.join.
func TestFindTestFileRefsTypeScriptAndJSLiteralReads(t *testing.T) {
	root := t.TempDir()
	testFiles := map[string]struct {
		lang string
		body string
	}{
		"frontend/tests/client_contract.test.ts": {
			lang: "typescript",
			body: `import fs from "fs";
test("client contract", () => {
  const src = fs.readFileSync("dashboard/frontend/src/api/client.ts", "utf8");
  expect(src).toContain("export");
});
`,
		},
		"frontend/tests/client_resolve.spec.ts": {
			lang: "typescript",
			body: `import path from "path";
import fs from "fs";
test("resolve client", () => {
  const file = path.resolve(__dirname, "..", "api", "client.ts");
  expect(fs.readFileSync(file, "utf8")).toBeTruthy();
});
`,
		},
		"frontend/tests/dashboard_join.test.js": {
			lang: "javascript",
			body: `const path = require("path");
test("join dashboard", () => {
  const p = path.join(root, 'pages', 'Dashboard.tsx');
  expect(p).toBeDefined();
});
`,
		},
		"frontend/tests/dashboard_rel.spec.jsx": {
			lang: "javascript",
			body: `import { readFileSync } from "fs";
test("relative parent/base read", () => {
  const body = readFileSync('../pages/Dashboard.tsx', 'utf8');
  expect(body).toContain("Dashboard");
});
`,
		},
	}

	var files []model.FileMetrics
	for rel, tc := range testFiles {
		writeRefTestFile(t, root, rel, tc.body)
		files = append(files, model.FileMetrics{RelPath: rel, Language: tc.lang, IsTest: true})
	}

	hotspots := []string{
		"dashboard/frontend/src/api/client.ts",
		"src/pages/Dashboard.tsx",
	}
	got := scanner.FindTestFileRefs(root, files, hotspots)

	wantClient := []string{
		"frontend/tests/client_contract.test.ts",
		"frontend/tests/client_resolve.spec.ts",
	}
	if !slices.Equal(got["dashboard/frontend/src/api/client.ts"], wantClient) {
		t.Errorf("client.ts refs = %v, want %v", got["dashboard/frontend/src/api/client.ts"], wantClient)
	}

	wantDash := []string{
		"frontend/tests/dashboard_join.test.js",
		"frontend/tests/dashboard_rel.spec.jsx",
	}
	if !slices.Equal(got["src/pages/Dashboard.tsx"], wantDash) {
		t.Errorf("Dashboard.tsx refs = %v, want %v", got["src/pages/Dashboard.tsx"], wantDash)
	}
}

// AC3: Go, Swift literal reads and root-level hotspots without a parent directory.
func TestFindTestFileRefsGoSwiftAndRootLevel(t *testing.T) {
	root := t.TempDir()
	testFiles := map[string]struct {
		lang string
		body string
	}{
		"internal/api/contract_test.go": {
			lang: "go",
			body: `package api_test
import "os"
func TestServerContract(t *testing.T) {
	raw, _ := os.ReadFile("internal/api/server.go")
	_ = raw
}
`,
		},
		"internal/api/join_test.go": {
			lang: "go",
			body: `package api_test
import "path/filepath"
func TestServerJoin(t *testing.T) {
	p := filepath.Join("..", "api", "server.go")
	_ = p
}
`,
		},
		"Tests/AppTests/CoordinatorContractTests.swift": {
			lang: "swift",
			body: `import XCTest
final class CoordinatorContractTests: XCTestCase {
    func testReadsCoordinator() throws {
        let src = try String(contentsOfFile: "Sources/App/Coordinator.swift")
        XCTAssertFalse(src.isEmpty)
    }
}
`,
		},
		"Tests/AppTests/CoordinatorRelTests.swift": {
			lang: "swift",
			body: `import XCTest
final class CoordinatorRelTests: XCTestCase {
    func testRelCoordinator() throws {
        let path = root + "/App/Coordinator.swift"
        _ = try String(contentsOfFile: path)
    }
}
`,
		},
		"tests/test_root_app.py": {
			lang: "python",
			body: `def test_root_file():
    src = open("app.py").read()
    assert "main" in src
`,
		},
		"tests/test_root_app_single.py": {
			lang: "python",
			body: `from pathlib import Path
def test_root_single_quote():
    src = Path('app.py').read_text()
    assert src
`,
		},
		"tests/test_root_app_comment_only.py": {
			lang: "python",
			body: `# "app.py" is referenced only in a comment
import app
`,
		},
	}

	var files []model.FileMetrics
	for rel, tc := range testFiles {
		writeRefTestFile(t, root, rel, tc.body)
		files = append(files, model.FileMetrics{RelPath: rel, Language: tc.lang, IsTest: true})
	}

	hotspots := []string{
		"internal/api/server.go",
		"Sources/App/Coordinator.swift",
		"app.py",
	}
	got := scanner.FindTestFileRefs(root, files, hotspots)

	wantGo := []string{"internal/api/contract_test.go", "internal/api/join_test.go"}
	if !slices.Equal(got["internal/api/server.go"], wantGo) {
		t.Errorf("server.go refs = %v, want %v", got["internal/api/server.go"], wantGo)
	}

	wantSwift := []string{
		"Tests/AppTests/CoordinatorContractTests.swift",
		"Tests/AppTests/CoordinatorRelTests.swift",
	}
	if !slices.Equal(got["Sources/App/Coordinator.swift"], wantSwift) {
		t.Errorf("Coordinator.swift refs = %v, want %v", got["Sources/App/Coordinator.swift"], wantSwift)
	}

	wantRoot := []string{"tests/test_root_app.py", "tests/test_root_app_single.py"}
	if !slices.Equal(got["app.py"], wantRoot) {
		t.Errorf("app.py refs = %v, want %v", got["app.py"], wantRoot)
	}
}

// AC4: Zero false positives on normal imports, re-exports, comments, non-test files, and partial substrings.
func TestFindTestFileRefsExcludesImportsCommentsNonTestsAndSubstrings(t *testing.T) {
	root := t.TempDir()
	fixtures := []struct {
		rel    string
		lang   string
		isTest bool
		body   string
	}{
		{
			rel:    "frontend/tests/normal_import.test.ts",
			lang:   "typescript",
			isTest: true,
			body: `import { fetchModels } from "../api/client.ts";
import {
  fetchRuns,
} from "../api/client.ts";
import type { Model } from 'dashboard/frontend/src/api/client.ts';
export { fetchModels } from '../api/client.ts';
const client = require("../api/client.ts");
const lazy = await import("../api/client.ts");
// fs.readFileSync("dashboard/frontend/src/api/client.ts")
/*
 * open("api/client.ts")
 dashboard/frontend/src/api/client.ts
 */
test("calls imported function", () => {
  expect(fetchModels).toBeDefined();
});
`,
		},
		{
			rel:    "tests/test_python_imports_and_comments.py",
			lang:   "python",
			isTest: true,
			body: `import backend.service
from backend.service import run
# open("backend/service.py")
# ROOT / "api" / "client.ts"
def test_run():
    assert callable(run)
`,
		},
		{
			rel:    "internal/api/normal_go_test.go",
			lang:   "go",
			isTest: true,
			body: `package api_test
import (
	"example.com/internal/api/server.go"
)
// os.ReadFile("internal/api/server.go")
/* os.ReadFile("internal/api/server.go") */
func TestNothing(t *testing.T) {}
`,
		},
		{
			rel:    "tests/test_substrings.py",
			lang:   "python",
			isTest: true,
			body: `def test_unrelated_paths():
    a = open("myapi/client.ts").read()
    b = open("api/client.tsx").read()
    c = open("other_backend/service.py").read()
    d = open("backend/service.pyc").read()
    assert a or b or c or d
`,
		},
		{
			rel:    "dashboard/frontend/src/other.ts",
			lang:   "typescript",
			isTest: false,
			body: `const raw = fs.readFileSync("dashboard/frontend/src/api/client.ts", "utf8");
`,
		},
		{
			rel:    "tests/test_real_contract.py",
			lang:   "python",
			isTest: true,
			body: `def test_real_read():
    data = open("api/client.ts").read()
    assert len(data) > 0
`,
		},
	}

	var files []model.FileMetrics
	for _, fx := range fixtures {
		writeRefTestFile(t, root, fx.rel, fx.body)
		files = append(files, model.FileMetrics{RelPath: fx.rel, Language: fx.lang, IsTest: fx.isTest})
	}

	hotspots := []string{
		"dashboard/frontend/src/api/client.ts",
		"backend/service.py",
		"internal/api/server.go",
	}
	got := scanner.FindTestFileRefs(root, files, hotspots)

	wantClient := []string{"tests/test_real_contract.py"}
	if !slices.Equal(got["dashboard/frontend/src/api/client.ts"], wantClient) {
		t.Errorf("client.ts refs = %v, want %v", got["dashboard/frontend/src/api/client.ts"], wantClient)
	}
	if refs := got["backend/service.py"]; len(refs) != 0 {
		t.Errorf("backend/service.py expected 0 refs, got %v", refs)
	}
	if refs := got["internal/api/server.go"]; len(refs) != 0 {
		t.Errorf("internal/api/server.go expected 0 refs, got %v", refs)
	}
}

// AC5: Sorted, deduplicated output and graceful degradation for empty root, empty hotspots, and unreadable files.
func TestFindTestFileRefsDeterminismDedupAndGracefulDegradation(t *testing.T) {
	root := t.TempDir()
	writeRefTestFile(t, root, "tests/test_z.py", `src = open("api/client.ts").read()
src2 = open("dashboard/frontend/src/api/client.ts").read()
`)
	writeRefTestFile(t, root, "tests/test_a.py", `src = open("api/client.ts").read()`)

	files := []model.FileMetrics{
		{RelPath: "tests/test_z.py", Language: "python", IsTest: true},
		{RelPath: "tests/test_missing.py", Language: "python", IsTest: true},
		{RelPath: "tests/test_a.py", Language: "python", IsTest: true},
		{RelPath: "tests/test_z.py", Language: "python", IsTest: true},
	}
	hotspots := []string{
		"dashboard/frontend/src/api/client.ts",
		"./dashboard/frontend/src/api/client.ts",
	}

	got := scanner.FindTestFileRefs(root, files, hotspots)
	want := []string{"tests/test_a.py", "tests/test_z.py"}
	if !slices.Equal(got["dashboard/frontend/src/api/client.ts"], want) {
		t.Fatalf("client.ts refs = %v, want %v", got["dashboard/frontend/src/api/client.ts"], want)
	}

	if empty := scanner.FindTestFileRefs("", files, hotspots); len(empty) != 0 {
		t.Errorf("empty repoRoot should return empty map, got %v", empty)
	}
	if empty := scanner.FindTestFileRefs(root, files, nil); len(empty) != 0 {
		t.Errorf("empty hotspots should return empty map, got %v", empty)
	}
}

// AC1: Python monkeypatch.setattr / delattr on module aliases, direct names, parent aliases, relative & local imports.
func TestFindTestFileRefsPythonMonkeypatchAliases(t *testing.T) {
	root := t.TempDir()
	testFiles := map[string]string{
		"tests/test_from_alias.py": `from sample_app.control_plane import order_state as ss_mod

def test_alias(monkeypatch):
    monkeypatch.setattr(ss_mod, "get_settings", lambda: {})
`,
		"tests/test_from_direct.py": `from sample_app.control_plane import order_state

def test_direct(monkeypatch):
    monkeypatch.setattr(order_state, "get_settings", lambda: {})
`,
		"tests/test_from_parens_multiline.py": `from sample_app.control_plane import (
    other_helper,
    order_state as ss,
)

def test_multiline(monkeypatch):
    monkeypatch.setattr(
        ss,
        "save",
        lambda *a: None,
    )
`,
		"tests/test_import_as.py": `import sample_app.control_plane.order_state as ss_mod

def test_delattr(monkeypatch):
    monkeypatch.delattr(ss_mod, "CACHE", raising=False)
`,
		"tests/test_import_dotted.py": `import sample_app.control_plane.order_state

def test_dotted(monkeypatch):
    monkeypatch.setattr(sample_app.control_plane.order_state, "get_settings", lambda: {})
`,
		"tests/test_parent_pkg_alias.py": `from sample_app import control_plane as cp

def test_parent_alias(monkeypatch):
    monkeypatch.setattr(cp.order_state, "get_settings", lambda: {})
`,
		"src/sample_app/control_plane/test_relative_dot.py": `from . import order_state as ss

def test_rel_dot(monkeypatch):
    monkeypatch.setattr(ss, "get_settings", lambda: {})
`,
		"src/sample_app/tests/test_relative_dotdot.py": `from ..control_plane import order_state as ss

def test_rel_dotdot(monkeypatch):
    monkeypatch.setattr(target=ss, name="get_settings", value=lambda: {})
`,
		"tests/test_local_import.py": `def test_local_scope(monkeypatch):
    from sample_app.control_plane import order_state as ss
    def fake_get():
        return {}
    monkeypatch.setattr(ss, "get_settings", fake_get)
`,
		"tests/test_root_and_init.py": `import app as app_mod
import service as svc
from sample_app import control_plane as cp_pkg

def test_targets(monkeypatch):
    monkeypatch.setattr(app_mod, "run", lambda: None)
    monkeypatch.setattr(svc, "serve", lambda: None)
    monkeypatch.setattr(cp_pkg, "get_client", lambda: None)
`,
	}

	var files []model.FileMetrics
	for rel, body := range testFiles {
		writeRefTestFile(t, root, rel, body)
		files = append(files, model.FileMetrics{RelPath: rel, Language: "python", IsTest: true})
	}

	hotspots := []string{
		"src/sample_app/control_plane/order_state.py",
		"src/sample_app/control_plane/__init__.py",
		"backend/service.py",
		"app.py",
	}
	got := scanner.FindTestFileRefs(root, files, hotspots)

	wantStudyState := []string{
		"src/sample_app/control_plane/test_relative_dot.py",
		"src/sample_app/tests/test_relative_dotdot.py",
		"tests/test_from_alias.py",
		"tests/test_from_direct.py",
		"tests/test_from_parens_multiline.py",
		"tests/test_import_as.py",
		"tests/test_import_dotted.py",
		"tests/test_local_import.py",
		"tests/test_parent_pkg_alias.py",
	}
	if !slices.Equal(got["src/sample_app/control_plane/order_state.py"], wantStudyState) {
		t.Errorf("order_state.py refs = %v, want %v", got["src/sample_app/control_plane/order_state.py"], wantStudyState)
	}

	wantRootInit := []string{"tests/test_root_and_init.py"}
	if !slices.Equal(got["src/sample_app/control_plane/__init__.py"], wantRootInit) {
		t.Errorf("control_plane/__init__.py refs = %v, want %v", got["src/sample_app/control_plane/__init__.py"], wantRootInit)
	}
	if !slices.Equal(got["backend/service.py"], wantRootInit) {
		t.Errorf("backend/service.py refs = %v, want %v", got["backend/service.py"], wantRootInit)
	}
	if !slices.Equal(got["app.py"], wantRootInit) {
		t.Errorf("app.py refs = %v, want %v", got["app.py"], wantRootInit)
	}
}

// AC2: String-target patch / mock.patch / unittest.mock.patch / mocker.patch / patch.dict / monkeypatch.setattr string / patch.object.
func TestFindTestFileRefsPythonMockPatchAndPatchObject(t *testing.T) {
	root := t.TempDir()
	testFiles := map[string]string{
		"tests/test_patch_decorator.py": `from unittest.mock import patch

@patch("sample_app.control_plane.order_state.get_settings")
def test_dec(mock_get):
    assert mock_get is not None
`,
		"tests/test_mock_patch_ctx.py": `from unittest import mock

def test_ctx():
    with mock.patch("sample_app.control_plane.order_state.get_settings", return_value={}):
        pass
`,
		"tests/test_unittest_mock_patch.py": `import unittest.mock

@unittest.mock.patch('sample_app.control_plane.order_state.StateStore.save')
def test_class_method(mock_save):
    assert mock_save is not None
`,
		"tests/test_mocker_patch.py": `def test_mocker(mocker):
    mocker.patch(
        target="sample_app.control_plane.order_state.get_settings",
        return_value={},
    )
`,
		"tests/test_patch_dict.py": `from unittest.mock import patch

def test_dict():
    with patch.dict("sample_app.control_plane.order_state.CACHE", {"k": "v"}):
        pass
`,
		"tests/test_monkeypatch_str.py": `def test_str_targets(monkeypatch):
    monkeypatch.setattr("sample_app.control_plane.order_state.get_settings", lambda: {})
    monkeypatch.delattr("backend.service.TOKEN", raising=False)
`,
		"tests/test_patch_object.py": `from unittest import mock
from sample_app.control_plane import order_state as ss_mod

def test_patch_obj():
    with mock.patch.object(ss_mod, "get_settings", return_value={}):
        pass
`,
		"tests/test_mocker_patch_object.py": `from backend import service as svc

def test_mocker_obj(mocker):
    mocker.patch.object(svc, "serve")
`,
	}

	var files []model.FileMetrics
	for rel, body := range testFiles {
		writeRefTestFile(t, root, rel, body)
		files = append(files, model.FileMetrics{RelPath: rel, Language: "python", IsTest: true})
	}

	hotspots := []string{
		"src/sample_app/control_plane/order_state.py",
		"backend/service.py",
	}
	got := scanner.FindTestFileRefs(root, files, hotspots)

	wantStudyState := []string{
		"tests/test_mock_patch_ctx.py",
		"tests/test_mocker_patch.py",
		"tests/test_monkeypatch_str.py",
		"tests/test_patch_decorator.py",
		"tests/test_patch_dict.py",
		"tests/test_patch_object.py",
		"tests/test_unittest_mock_patch.py",
	}
	if !slices.Equal(got["src/sample_app/control_plane/order_state.py"], wantStudyState) {
		t.Errorf("order_state.py refs = %v, want %v", got["src/sample_app/control_plane/order_state.py"], wantStudyState)
	}

	wantService := []string{
		"tests/test_mocker_patch_object.py",
		"tests/test_monkeypatch_str.py",
	}
	if !slices.Equal(got["backend/service.py"], wantService) {
		t.Errorf("backend/service.py refs = %v, want %v", got["backend/service.py"], wantService)
	}
}

// AC3: Unified TestRefIndex merges literal path reads and Python monkeypatch refs with deduplication and sorted order.
func TestFindTestFileRefsPythonUnifiedIndexDedupAndSort(t *testing.T) {
	root := t.TempDir()
	testFiles := map[string]string{
		"tests/test_z_patch.py": `from unittest.mock import patch
@patch("sample_app.control_plane.order_state.get_settings")
def test_z(m):
    pass
`,
		"tests/test_m_monkeypatch.py": `from sample_app.control_plane import order_state as ss
def test_m(monkeypatch):
    monkeypatch.setattr(ss, "get_settings", lambda: {})
`,
		"tests/test_b_both.py": `from pathlib import Path
from unittest.mock import patch
from sample_app.control_plane import order_state as ss

def test_both(monkeypatch):
    src = Path("control_plane/order_state.py").read_text()
    monkeypatch.setattr(ss, "get_settings", lambda: {})
    with patch("sample_app.control_plane.order_state.save"):
        assert src
`,
		"tests/test_a_literal.py": `def test_a():
    assert open("src/sample_app/control_plane/order_state.py").read()
`,
	}

	var files []model.FileMetrics
	for rel, body := range testFiles {
		writeRefTestFile(t, root, rel, body)
		files = append(files, model.FileMetrics{RelPath: rel, Language: "python", IsTest: true})
	}

	hotspots := []string{"src/sample_app/control_plane/order_state.py"}
	got := scanner.FindTestFileRefs(root, files, hotspots)

	want := []string{
		"tests/test_a_literal.py",
		"tests/test_b_both.py",
		"tests/test_m_monkeypatch.py",
		"tests/test_z_patch.py",
	}
	if !slices.Equal(got["src/sample_app/control_plane/order_state.py"], want) {
		t.Errorf("unified order_state.py refs = %v, want %v", got["src/sample_app/control_plane/order_state.py"], want)
	}
}

// AC4: Zero false positives on unrelated packages, substring names, submodule vs __init__.py, comments, docstrings, HTTP patch, scope isolation, non-tests, and non-Python hotspots.
func TestFindTestFileRefsPythonMonkeypatchZeroFalsePositives(t *testing.T) {
	root := t.TempDir()
	fixtures := []struct {
		rel    string
		lang   string
		isTest bool
		body   string
	}{
		{
			rel:    "tests/test_unrelated_pkg_same_leaf.py",
			lang:   "python",
			isTest: true,
			body: `from other_pkg.control_plane import order_state as ss_mod
from unittest import mock

def test_other(monkeypatch):
    monkeypatch.setattr(ss_mod, "get_settings", lambda: {})
    with mock.patch("other_pkg.control_plane.order_state.get_settings"):
        pass
`,
		},
		{
			rel:    "tests/test_substring_module.py",
			lang:   "python",
			isTest: true,
			body: `from sample_app.control_plane import order_state_helper as ssh
from unittest.mock import patch

def test_substrings(monkeypatch):
    monkeypatch.setattr(ssh, "get_settings", lambda: {})
    with patch("sample_app.control_plane.order_state_helper.get_settings"):
        pass
    with patch("sample_app.control_plane.my_order_state.get_settings"):
        pass
`,
		},
		{
			rel:    "tests/test_submodule_not_init.py",
			lang:   "python",
			isTest: true,
			body: `from unittest import mock

def test_submodule_patch():
    with mock.patch("sample_app.control_plane.order_state.get_settings"):
        pass
`,
		},
		{
			rel:    "tests/test_import_only_no_patch.py",
			lang:   "python",
			isTest: true,
			body: `from sample_app.control_plane import order_state as ss_mod
from other_pkg import helper as h

def test_no_patch_on_target(monkeypatch):
    monkeypatch.setattr(h, "x", 1)
    assert ss_mod is not None
`,
		},
		{
			rel:    "tests/test_comments_and_docstrings.py",
			lang:   "python",
			isTest: true,
			body: `"""Example usage:
monkeypatch.setattr(ss_mod, "get_settings", lambda: {})
patch("sample_app.control_plane.order_state.get_settings")
"""
from sample_app.control_plane import order_state as ss_mod

def test_commented(monkeypatch):
    '''
    monkeypatch.setattr(ss_mod, "get_settings", lambda: {})
    '''
    # monkeypatch.setattr(ss_mod, "get_settings", lambda: {})
    x = 1  # mock.patch("sample_app.control_plane.order_state.get_settings")
    assert x == 1
`,
		},
		{
			rel:    "tests/test_http_client_patch.py",
			lang:   "python",
			isTest: true,
			body: `def test_http_patch(client, router):
    client.patch("/api/order_state.get_settings")
    router.patch("sample_app.control_plane.order_state.get_settings")
`,
		},
		{
			rel:    "tests/test_scope_isolation.py",
			lang:   "python",
			isTest: true,
			body: `def test_one():
    from sample_app.control_plane import order_state as mod
    assert mod is not None

def test_two(monkeypatch):
    from other_pkg import unrelated as mod
    monkeypatch.setattr(mod, "get_settings", lambda: None)

class TestClassScope:
    def test_method_one(self):
        from sample_app.control_plane import order_state as m
        assert m is not None

    def test_method_two(self, monkeypatch):
        from other_pkg import unrelated as m
        monkeypatch.setattr(m, "get_settings", lambda: None)
`,
		},
		{
			rel:    "src/sample_app/control_plane/non_test_helper.py",
			lang:   "python",
			isTest: false,
			body: `from sample_app.control_plane import order_state as ss_mod

def patch_it(monkeypatch):
    monkeypatch.setattr(ss_mod, "get_settings", lambda: {})
`,
		},
		{
			rel:    "tests/test_ts_hotspot.py",
			lang:   "python",
			isTest: true,
			body: `from api import client as c
from unittest.mock import patch

def test_not_python_hotspot(monkeypatch):
    monkeypatch.setattr(c, "fetch", lambda: None)
    with patch("api.client.fetch"):
        pass
`,
		},
		{
			rel:    "tests/test_positive_control.py",
			lang:   "python",
			isTest: true,
			body: `from sample_app.control_plane import order_state as ss_mod

def test_real_monkeypatch(monkeypatch):
    monkeypatch.setattr(ss_mod, "get_settings", lambda: {})
`,
		},
	}

	var files []model.FileMetrics
	for _, fx := range fixtures {
		writeRefTestFile(t, root, fx.rel, fx.body)
		files = append(files, model.FileMetrics{RelPath: fx.rel, Language: fx.lang, IsTest: fx.isTest})
	}

	hotspots := []string{
		"src/sample_app/control_plane/order_state.py",
		"src/sample_app/control_plane/__init__.py",
		"dashboard/frontend/src/api/client.ts",
	}
	got := scanner.FindTestFileRefs(root, files, hotspots)

	wantStudyState := []string{
		"tests/test_positive_control.py",
		"tests/test_submodule_not_init.py",
	}
	if !slices.Equal(got["src/sample_app/control_plane/order_state.py"], wantStudyState) {
		t.Errorf("order_state.py refs = %v, want %v", got["src/sample_app/control_plane/order_state.py"], wantStudyState)
	}
	if refs := got["src/sample_app/control_plane/__init__.py"]; len(refs) != 0 {
		t.Errorf("control_plane/__init__.py expected 0 refs, got %v", refs)
	}
	if refs := got["dashboard/frontend/src/api/client.ts"]; len(refs) != 0 {
		t.Errorf("client.ts expected 0 refs, got %v", refs)
	}
}
