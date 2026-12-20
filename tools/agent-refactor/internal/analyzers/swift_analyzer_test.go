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
	"sync"
	"testing"

	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/analyzers"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/model"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/registry"
)

var _ model.Analyzer = analyzers.SwiftAnalyzer{}

// AC1: Auto-registration via init() and analyzer metadata.
func TestSwiftAnalyzerAutoRegistration(t *testing.T) {
	a, ok := registry.AnalyzerForExtension(".swift")
	if !ok {
		t.Fatal("expected registry.AnalyzerForExtension(\".swift\") to find SwiftAnalyzer")
	}
	if got := a.Language(); got != "swift" {
		t.Errorf("Language() = %q, want %q", got, "swift")
	}
	wantExt := []string{".swift"}
	if got := a.Extensions(); !reflect.DeepEqual(got, wantExt) {
		t.Errorf("Extensions() = %v, want %v", got, wantExt)
	}

	upper, ok := registry.AnalyzerForExtension(".SWIFT")
	if !ok || upper.Language() != "swift" {
		t.Fatalf("AnalyzerForExtension(\".SWIFT\") = (%v, %v), want swift analyzer", upper, ok)
	}

	if !slices.Contains(registry.Analyzers(), "swift") {
		t.Errorf("registry.Analyzers() = %v, want it to contain \"swift\"", registry.Analyzers())
	}
}

// AC2: Import extraction including attributes, access modifiers, kind-qualified imports, deduplication, and comment/string exclusion.
func TestSwiftAnalyzerImports(t *testing.T) {
	src := `// import CommentedOut
/* import BlockCommented
   /* import NestedBlockCommented */
   still in block comment: import StillCommented
*/
import Foundation
import SwiftUI
import Foundation.NSData
@testable import AppCore
@_exported import SharedKit
@preconcurrency public import Networking
import struct MyKit.Config
import func Darwin.C.sqrt
import Foundation

let fake1 = "import InString"
let fake2 = """
import InMultilineString
"""
let fake3 = #"import InRawString"#
`
	a := analyzers.SwiftAnalyzer{}
	got, err := a.Analyze("Sources/App/Imports.swift", []byte(src))
	if err != nil {
		t.Fatalf("Analyze() unexpected error: %v", err)
	}

	wantImports := []string{
		"Foundation",
		"SwiftUI",
		"Foundation.NSData",
		"AppCore",
		"SharedKit",
		"Networking",
		"MyKit.Config",
		"Darwin.C.sqrt",
	}
	if !reflect.DeepEqual(got.Imports, wantImports) {
		t.Errorf("Imports = %#v, want %#v", got.Imports, wantImports)
	}
}

// AC3: Export extraction for top-level public/open struct, class, enum, protocol, actor, and func only.
func TestSwiftAnalyzerExports(t *testing.T) {
	src := `import Foundation

public struct UserProfile {
    public struct NestedIgnored {}
    public func nestedMethodIgnored() {}
}

open class BaseController {
    open func nestedOpenIgnored() {}
}

public final class AuthService {}

public enum SessionState {
    case active
}

public protocol CacheProtocol {
    func clear()
}

public actor TokenStore {}

@MainActor
public func bootstrapApp() async {}

public extension UserProfile {
    public func extMethodIgnored() {}
}

struct ImplicitInternalStruct {}
internal class ExplicitInternalClass {}
fileprivate enum FilePrivateEnum {}
private actor PrivateActor {}
package func packageFunc() {}
func implicitInternalFunc() {}
`
	a := analyzers.SwiftAnalyzer{}
	got, err := a.Analyze("Sources/Core/Exports.swift", []byte(src))
	if err != nil {
		t.Fatalf("Analyze() unexpected error: %v", err)
	}

	wantExports := []string{
		"UserProfile",
		"BaseController",
		"AuthService",
		"SessionState",
		"CacheProtocol",
		"TokenStore",
		"bootstrapApp",
	}
	if !reflect.DeepEqual(got.Exports, wantExports) {
		t.Errorf("Exports = %#v, want %#v", got.Exports, wantExports)
	}
}

// AC4: Top-level symbols (struct, class, enum, protocol, actor, extension, func), brace-tracked spans, comments/strings, and ClusterHint.
func TestSwiftAnalyzerSymbolsAndBraceTracking(t *testing.T) {
	src := `import Foundation

public struct OrderView {
    let label = "{ not a real brace }"
    let multi = """
    } still inside multiline string {
    """
    let raw = #" } raw brace { "#
    // } line comment brace
    /* outer /* } nested comment brace { */ } */
    struct NestedType {
        func nestedFunc() {}
    }
}

extension OrderView: Equatable {
    static func == (lhs: OrderView, rhs: OrderView) -> Bool { true }
}

open class BillingService {
    func charge() {}
}

enum LoadState {
    case idle
    case loading
}

public protocol DataPlugin {}

actor SessionStore {
    var count = 0
}

func ` + "`default`" + `() {
    let escaped = "\"}\"{"
    _ = escaped
}
`
	a := analyzers.SwiftAnalyzer{}
	got, err := a.Analyze("Sources/Orders/OrderView.swift", []byte(src))
	if err != nil {
		t.Fatalf("Analyze() unexpected error: %v", err)
	}

	wantSymbols := []model.SymbolInfo{
		{Name: "OrderView", Kind: "struct", StartLine: 3, EndLine: 14, ClusterHint: "ui"},
		{Name: "OrderView", Kind: "extension", StartLine: 16, EndLine: 18, ClusterHint: "ui"},
		{Name: "BillingService", Kind: "class", StartLine: 20, EndLine: 22, ClusterHint: "service"},
		{Name: "LoadState", Kind: "enum", StartLine: 24, EndLine: 27, ClusterHint: "model"},
		{Name: "DataPlugin", Kind: "protocol", StartLine: 29, EndLine: 29, ClusterHint: "plugin"},
		{Name: "SessionStore", Kind: "actor", StartLine: 31, EndLine: 33, ClusterHint: "service"},
		{Name: "default", Kind: "func", StartLine: 35, EndLine: 38, ClusterHint: "func"},
	}
	if !reflect.DeepEqual(got.Symbols, wantSymbols) {
		t.Errorf("Symbols mismatch:\n got: %#v\nwant: %#v", got.Symbols, wantSymbols)
	}

	// Verify struct + extension without a role suffix share the same non-empty ClusterHint.
	plainSrc := "struct Invoice {\n}\nextension Invoice: Sendable {\n}\n"
	plainGot, err := a.Analyze("Sources/Invoice.swift", []byte(plainSrc))
	if err != nil {
		t.Fatalf("Analyze(plain) unexpected error: %v", err)
	}
	if len(plainGot.Symbols) != 2 {
		t.Fatalf("plain Symbols len = %d, want 2: %#v", len(plainGot.Symbols), plainGot.Symbols)
	}
	if plainGot.Symbols[0].ClusterHint == "" || plainGot.Symbols[0].ClusterHint != plainGot.Symbols[1].ClusterHint {
		t.Errorf("expected struct and extension to share non-empty ClusterHint, got %q and %q",
			plainGot.Symbols[0].ClusterHint, plainGot.Symbols[1].ClusterHint)
	}
}

// AC5: HasAutoRegister detection (positive patterns and false-positive prevention in comments/strings).
func TestSwiftAnalyzerHasAutoRegister(t *testing.T) {
	cases := []struct {
		name string
		src  string
		want bool
	}{
		{
			name: "registry register call",
			src:  "func setup() {\n    PluginRegistry.shared.register(MyHandler())\n}\n",
			want: true,
		},
		{
			name: "registerPlugin helper call",
			src:  "let _ = registerPlugin(SwiftPlugin())\n",
			want: true,
		},
		{
			name: "static func register method",
			src:  "public struct FeatureModule {\n    public static func register() {}\n}\n",
			want: true,
		},
		{
			name: "protocol conformance to AnalyzerPlugin",
			src:  "public struct SwiftModule: AnalyzerPlugin {\n    let name = \"swift\"\n}\n",
			want: true,
		},
		{
			name: "protocol conformance to Registrable",
			src:  "final class RouteEntry: Registrable {}\n",
			want: true,
		},
		{
			name: "plain swift file without registration",
			src:  "import Foundation\npublic struct Point {\n    let x: Int\n    let y: Int\n}\n",
			want: false,
		},
		{
			name: "patterns only inside comments and strings",
			src: `// PluginRegistry.shared.register(Fake())
/* struct Fake: AnalyzerPlugin {
   static func register() {}
} */
let doc = "registerPlugin(Fake())"
let multi = """
Registry.register(Fake())
"""
let raw = #"class Fake: Registrable {}"#
`,
			want: false,
		},
	}

	a := analyzers.SwiftAnalyzer{}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := a.Analyze("Sources/Plugin.swift", []byte(tc.src))
			if err != nil {
				t.Fatalf("Analyze() unexpected error: %v", err)
			}
			if got.HasAutoRegister != tc.want {
				t.Errorf("HasAutoRegister = %v, want %v", got.HasAutoRegister, tc.want)
			}
		})
	}
}

// AC6: Metadata, line counting (empty, LF, CRLF, no trailing newline), multi-line headers, unclosed braces, and race safety.
func TestSwiftAnalyzerEdgeCasesAndConcurrency(t *testing.T) {
	a := analyzers.SwiftAnalyzer{}

	t.Run("empty input", func(t *testing.T) {
		got, err := a.Analyze("Sources/Empty.swift", nil)
		if err != nil {
			t.Fatalf("Analyze(nil) error: %v", err)
		}
		if got.RelPath != "Sources/Empty.swift" || got.Language != "swift" || got.LineCount != 0 {
			t.Errorf("empty metadata = %+v, want RelPath=Sources/Empty.swift Language=swift LineCount=0", got)
		}
		if len(got.Imports) != 0 || len(got.Exports) != 0 || len(got.Symbols) != 0 || got.HasAutoRegister {
			t.Errorf("expected empty analysis fields, got %+v", got)
		}
	})

	t.Run("line counts LF CRLF and no trailing newline", func(t *testing.T) {
		cases := []struct {
			name string
			src  string
			want int
		}{
			{"single line with LF", "import Foundation\n", 1},
			{"two lines without trailing LF", "import Foundation\nfunc a() {}", 2},
			{"CRLF lines", "import Foundation\r\npublic struct Foo {}\r\n", 2},
		}
		for _, tc := range cases {
			got, err := a.Analyze("Sources/Lines.swift", []byte(tc.src))
			if err != nil {
				t.Fatalf("%s: Analyze() error: %v", tc.name, err)
			}
			if got.LineCount != tc.want {
				t.Errorf("%s: LineCount = %d, want %d", tc.name, got.LineCount, tc.want)
			}
		}
	})

	t.Run("multiline declaration header", func(t *testing.T) {
		src := "@MainActor\npublic struct MultiHeader<T>:\n    Sendable,\n    Equatable\n{\n    let id: T\n}\n"
		got, err := a.Analyze("Sources/Multi.swift", []byte(src))
		if err != nil {
			t.Fatalf("Analyze() error: %v", err)
		}
		if !reflect.DeepEqual(got.Exports, []string{"MultiHeader"}) {
			t.Errorf("Exports = %v, want [MultiHeader]", got.Exports)
		}
		if len(got.Symbols) != 1 {
			t.Fatalf("Symbols = %#v, want 1 symbol", got.Symbols)
		}
		sym := got.Symbols[0]
		if sym.Name != "MultiHeader" || sym.Kind != "struct" || sym.StartLine != 2 || sym.EndLine != 7 {
			t.Errorf("Symbol = %+v, want MultiHeader struct lines 2..7", sym)
		}
	})

	t.Run("default closure param and string interpolation braces", func(t *testing.T) {
		src := `public func run(onDone: () -> Void = {}) {
    let msg = "val \(flag ? "{" : "}")"
    _ = msg
}
`
		got, err := a.Analyze("Sources/Closure.swift", []byte(src))
		if err != nil {
			t.Fatalf("Analyze() error: %v", err)
		}
		if len(got.Symbols) != 1 || got.Symbols[0].Name != "run" || got.Symbols[0].StartLine != 1 || got.Symbols[0].EndLine != 4 {
			t.Errorf("Symbols = %#v, want run lines 1..4", got.Symbols)
		}
	})

	t.Run("unclosed brace degrades gracefully", func(t *testing.T) {
		src := "public struct Broken {\n    func inner() {}\n"
		got, err := a.Analyze("Sources/Broken.swift", []byte(src))
		if err != nil {
			t.Fatalf("Analyze() error: %v", err)
		}
		if len(got.Symbols) != 1 || got.Symbols[0].Name != "Broken" || got.Symbols[0].StartLine != 1 || got.Symbols[0].EndLine != 2 {
			t.Errorf("Broken Symbols = %#v, want Broken lines 1..2", got.Symbols)
		}
	})

	t.Run("concurrent Analyze calls are race-free", func(t *testing.T) {
		src := []byte("import Foundation\npublic struct ConcurrentModel {\n    let id: Int\n}\n")
		var wg sync.WaitGroup
		const workers = 16
		results := make([]model.FileAnalysis, workers)
		errs := make([]error, workers)
		for i := range workers {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				results[idx], errs[idx] = a.Analyze("Sources/Concurrent.swift", src)
			}(i)
		}
		wg.Wait()
		for i := range workers {
			if errs[i] != nil {
				t.Fatalf("worker %d error: %v", i, errs[i])
			}
			if results[i].Language != "swift" || len(results[i].Exports) != 1 || results[i].Exports[0] != "ConcurrentModel" {
				t.Errorf("worker %d unexpected result: %+v", i, results[i])
			}
		}
	})
}
