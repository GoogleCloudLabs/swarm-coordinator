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

// AGENT_UNIT: Python 3 stdlib scripts/gen_graph.py language parsers for Go, Python, TS/JS, and Swift.
package emitters

const graphScriptParsers = `
def read_go_module(root: Path) -> str:
    gomod = root / "go.mod"
    if not gomod.is_file():
        return ""
    for line in gomod.read_text(encoding="utf-8", errors="replace").splitlines():
        parts = line.split()
        if len(parts) >= 2 and parts[0] == "module":
            return parts[1].strip('"')
    return ""


def build_repo_context(root: Path, files: list[str]) -> dict:
    py_roots: set[str] = set()
    swift_targets: set[str] = set()
    for rel in files:
        parts = rel.split("/")
        if rel.endswith(".py") and len(parts) > 1:
            py_roots.add(parts[0])
            if parts[0] == "src" and len(parts) > 2:
                py_roots.add(parts[1])
        if rel.endswith(".swift") and len(parts) >= 3 and parts[0] == "Sources":
            swift_targets.add(parts[1])
    return {"go_module": read_go_module(root), "py_roots": py_roots, "swift_targets": swift_targets}


_C_TOKEN_RE = re.compile(r'"""[\s\S]*?"""|\x60[^\x60]*\x60|"(?:\\.|[^"\\\n])*"|\'(?:\\.|[^\'\\\n])*\'|//[^\n]*|/\*[\s\S]*?\*/')


def mask_c_code(text: str, mask_quotes: bool) -> str:
    def _repl(m: re.Match) -> str:
        tok = m.group(0)
        if tok.startswith("//"):
            return ""
        if tok.startswith("/*"):
            return "\n" * tok.count("\n") if "\n" in tok else " "
        if tok.startswith('"""') or tok[0] == chr(96):
            return '""' + ("\n" * tok.count("\n"))
        if mask_quotes:
            return tok[0] + tok[0]
        return tok
    return _C_TOKEN_RE.sub(_repl, text)


def parse_go(text: str, ctx: dict) -> tuple[list[str], list[str], list[str]]:
    no_comments = mask_c_code(text, False)
    code = mask_c_code(text, True)
    go_mod = ctx["go_module"]
    imports: list[str] = []
    for m in re.finditer(r'^\s*import\s+(?:[A-Za-z0-9_.]+\s+)?"([^"]+)"', no_comments, re.M):
        imports.append(m.group(1))
    for blk in re.finditer(r'^\s*import\s*\(([\s\S]*?)\)', no_comments, re.M):
        for m in re.finditer(r'"([^"]+)"', blk.group(1)):
            imports.append(m.group(1))
    internal = [
        imp for imp in imports
        if (go_mod and (imp == go_mod or imp.startswith(go_mod + "/"))) or imp.startswith(("./", "../"))
    ]
    exports = re.findall(r'^\s*func\s+(?:\([^)]*\)\s*)?([A-Z][A-Za-z0-9_]*)\b', code, re.M)
    exports += re.findall(r'^\s*type\s+([A-Z][A-Za-z0-9_]*)\b', code, re.M)
    exports += re.findall(r'^\s*(?:const|var)\s+([A-Z][A-Za-z0-9_]*)\b', code, re.M)
    calls = re.sub(r'^\s*func\s+(?:\([^)]*\)\s*)?[A-Za-z0-9_]+\s*\([^)\n]*\)', '', code, flags=re.M)
    regs = re.findall(r'\b(?:[A-Za-z0-9_]+\.)?Register[A-Za-z0-9_]*\([^)\n]*\)', calls)
    regs += re.findall(r'\b(?:[A-Za-z0-9_]+\.)?Handle(?:Func)?\([^)\n]*\)', calls)
    return exports, internal, regs


def parse_python(text: str, ctx: dict) -> tuple[list[str], list[str], list[str]]:
    py_roots = ctx["py_roots"]
    exports, internal, regs = [], [], []
    try:
        tree = ast.parse(text)
    except SyntaxError:
        return exports, internal, regs
    dunder_all: list[str] | None = None
    for node in tree.body:
        if isinstance(node, ast.Assign):
            for t in node.targets:
                if isinstance(t, ast.Name) and t.id == "__all__" and isinstance(node.value, (ast.List, ast.Tuple, ast.Set)):
                    dunder_all = [el.value for el in node.value.elts if isinstance(el, ast.Constant) and isinstance(el.value, str)]
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            if not node.name.startswith("_"):
                exports.append(node.name)
            for dec in node.decorator_list:
                d_str = ast.unparse(dec) if hasattr(ast, "unparse") else ""
                if re.search(r'\b(?:route|get|post|put|delete|patch|register\w*)\b', d_str):
                    regs.append("@" + d_str)
    if dunder_all is not None:
        exports = dunder_all
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                if alias.name.split(".", 1)[0] in py_roots:
                    internal.append(alias.name)
        elif isinstance(node, ast.ImportFrom):
            mod = node.module or ""
            if node.level > 0:
                internal.append("." * node.level + mod)
            elif mod and mod.split(".", 1)[0] in py_roots:
                internal.append(mod)
        elif isinstance(node, ast.Call):
            fn = ast.unparse(node.func) if hasattr(ast, "unparse") else ""
            if re.search(r'(?:^|\.)register[A-Za-z0-9_]*$|pkgutil\.iter_modules$', fn):
                regs.append(fn)
    return exports, internal, regs


def parse_ts_js(text: str, _ctx: dict) -> tuple[list[str], list[str], list[str]]:
    no_comments = mask_c_code(text, False)
    code = mask_c_code(text, True)
    imports = re.findall(r'(?:from|import)\s+[\'"]([^\'"]+)[\'"]', no_comments)
    imports += re.findall(r'\brequire\s*\(\s*[\'"]([^\'"]+)[\'"]\s*\)', no_comments)
    internal = [imp for imp in imports if imp.startswith(("./", "../", "@/", "~/"))]
    exports = re.findall(r'^\s*export\s+(?:default\s+)?(?:async\s+|abstract\s+)?(?:function\*?|const|let|var|class|interface|type|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)', code, re.M)
    exports += re.findall(r'^\s*exports\.([A-Za-z_$][A-Za-z0-9_$]*)\s*=', code, re.M)
    for grp in re.findall(r'^\s*export\s+(?:type\s+)?\{([^}]+)\}', code, re.M):
        for part in grp.split(","):
            item = re.sub(r'^type\s+', '', part.strip())
            name = item.split(" as ")[-1].strip()
            if name:
                exports.append(name)
    regs = re.findall(r'\b(?:register[A-Z][A-Za-z0-9_]*|import\.meta\.glob)\([^)\n]*\)', code)
    regs += re.findall(r'\b[A-Za-z_$][A-Za-z0-9_$]*\.(?:get|post|put|delete|patch|use|all)\(\s*[\'"][^\'"]+[\'"][^)\n]*\)', no_comments)
    regs += re.findall(r'<Route\b[^>]*path=[\'"][^\'"]+[\'"]', no_comments)
    return exports, internal, regs


def parse_swift(text: str, ctx: dict) -> tuple[list[str], list[str], list[str]]:
    code = mask_c_code(text, True)
    targets = ctx["swift_targets"]
    imports = re.findall(r'^\s*(?:@[A-Za-z_][A-Za-z0-9_]*\s+)*(?:(?:public|internal|package|fileprivate|private)\s+)?import\s+(?:(?:typealias|struct|class|enum|protocol|let|var|func)\s+)?([A-Za-z_][A-Za-z0-9_.]*)', code, re.M)
    internal = [imp for imp in imports if imp.split(".", 1)[0] in targets]
    exports = re.findall(r'^\s*(?:@[A-Za-z_][A-Za-z0-9_]*(?:\([^)]*\))?\s+)*(?:public|open)\s+(?:(?:final|indirect|nonisolated|distributed|convenience|required|override|mutating|async|static)\s+)*(?:struct|class|enum|protocol|actor|func|typealias|let|var)\s+([A-Za-z_][A-Za-z0-9_]*)', code, re.M)
    regs = re.findall(r'\b[A-Za-z0-9_]*Registry(?:\.[A-Za-z0-9_]+)*\.register\([^)\n]*\)', code)
    regs += re.findall(r'\bregister(?:Plugin|Analyzer|Emitter|Command|Handler|Module)\([^)\n]*\)', code)
    return exports, internal, regs


def analyze_file(lang: str, text: str, ctx: dict) -> tuple[list[str], list[str], list[str]]:
    return {"go": parse_go, "python": parse_python, "typescript": parse_ts_js, "javascript": parse_ts_js, "swift": parse_swift}.get(lang, lambda _t, _c: ([], [], []))(text, ctx)
`
