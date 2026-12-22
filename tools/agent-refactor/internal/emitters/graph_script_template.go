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

// AGENT_UNIT: Python 3 stdlib scripts/gen_graph.py template (CLI, walker, test matcher, and --check mode).
package emitters

func renderGraphScript() string {
	return graphScriptHeader + graphScriptParsers + graphScriptMain
}

const graphScriptHeader = `#!/usr/bin/env python3
# AGENT_UNIT: Generate and verify .agent/graph.json semantic map for Go, Python, TS/JS, and Swift.
from __future__ import annotations

import argparse, ast, json, os, re, sys
from pathlib import Path

SKIP_DIRS = {
    ".git", ".agent", ".agents", "node_modules", "vendor", "dist", "build",
    ".venv", "venv", "__pycache__", ".mypy_cache", ".pytest_cache", ".build", ".swiftpm",
}
EXT_LANG = {
    ".go": "go", ".py": "python", ".swift": "swift",
    ".ts": "typescript", ".tsx": "typescript",
    ".js": "javascript", ".jsx": "javascript", ".mjs": "javascript", ".cjs": "javascript",
}


def count_lines(text: str) -> int:
    if not text:
        return 0
    norm = text.replace("\r\n", "\n").replace("\r", "\n")
    return norm.count("\n") + (0 if norm.endswith("\n") else 1)


def extract_agent_unit(text: str) -> str:
    for line in text.splitlines()[:3]:
        if "AGENT_UNIT:" in line:
            val = line.split("AGENT_UNIT:", 1)[1].strip()
            return val[:-2].strip() if val.endswith("*/") else val
    return ""


def is_test_file(rel: str) -> bool:
    low, base = rel.lower(), rel.lower().rsplit("/", 1)[-1]
    if base.endswith(("_test.go", "_test.py", "tests.swift")) or (base.startswith("test_") and base.endswith(".py")):
        return True
    return ".test." in base or ".spec." in base or "/__tests__/" in f"/{low}" or low.startswith("tests/") or "/tests/" in low


def classify_role(rel: str, is_test: bool) -> str:
    if is_test:
        return "test"
    low, base = rel.lower(), rel.lower().rsplit("/", 1)[-1]
    if low.startswith("cmd/") or base in ("main.go", "main.py", "main.swift"):
        return "entrypoint"
    if low.startswith("scripts/"):
        return "script"
    for role, seg in (("emitter", "/emitters/"), ("analyzer", "/analyzers/"), ("command", "/commands/"), ("registry", "/registry/"), ("model", "/model/")):
        if seg in f"/{low}" or role in base or (role == "command" and base.endswith("_cmd.go")):
            return role
    return "module"
`

const graphScriptMain = `
def match_test_file(rel: str, is_test: bool, file_set: set[str], sorted_files: list[str]) -> str:
    if is_test:
        return ""
    parent = rel.rsplit("/", 1)[0] if "/" in rel else ""
    stem, ext = os.path.splitext(rel.rsplit("/", 1)[-1])
    ext_l = ext.lower()
    join = lambda n: f"{parent}/{n}" if parent else n
    cands: list[str] = []
    if ext_l == ".go":
        cands = [join(f"{stem}_test.go")]
    elif ext_l == ".py":
        cands = [join(f"test_{stem}.py"), join(f"{stem}_test.py"), f"tests/test_{stem}.py", f"tests/unit/test_{stem}.py"]
    elif ext_l in (".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"):
        for e in (ext_l, ".ts", ".tsx", ".js", ".jsx"):
            cands.extend([join(f"{stem}.test{e}"), join(f"{stem}.spec{e}"), join(f"__tests__/{stem}.test{e}"), join(f"__tests__/{stem}.spec{e}")])
    for cand in cands:
        if cand in file_set:
            return cand
    for f in sorted_files:
        fb = f.rsplit("/", 1)[-1]
        if (ext_l == ".py" and fb in (f"test_{stem}.py", f"{stem}_test.py")) or (ext_l == ".swift" and fb == f"{stem}Tests.swift"):
            return f
    return ""


def build_graph(root: Path) -> dict:
    files: list[str] = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(d for d in dirnames if d not in SKIP_DIRS)
        for fn in sorted(filenames):
            p = Path(dirpath, fn)
            if not p.is_symlink() and p.is_file() and os.path.splitext(fn)[1].lower() in EXT_LANG:
                files.append(p.relative_to(root).as_posix())
    files.sort()
    file_set, ctx, nodes = set(files), build_repo_context(root, files), []
    for rel in files:
        text = (root / rel).read_text(encoding="utf-8", errors="replace")
        lang, test_flag = EXT_LANG[os.path.splitext(rel)[1].lower()], is_test_file(rel)
        exports, imports, regs = analyze_file(lang, text, ctx)
        nodes.append({
            "file": rel, "agent_unit": extract_agent_unit(text), "role": classify_role(rel, test_flag),
            "lines": count_lines(text), "exports": sorted(set(exports)),
            "internal_imports": sorted(set(imports)), "registrations": sorted(set(regs)),
            "test_file": match_test_file(rel, test_flag, file_set, files),
        })
    return {"schema_version": 1, "nodes": nodes}


def render_graph(graph: dict, compact: bool) -> str:
    if not compact:
        return json.dumps(graph, indent=2) + "\n"
    nodes = graph.get("nodes") or []
    ver = graph.get("schema_version", 1)
    if not nodes:
        return f'{{"schema_version":{ver},"nodes":[]}}\n'
    lines = [f'{{"schema_version":{ver},"nodes":[']
    for i, node in enumerate(nodes):
        sep = "," if i + 1 < len(nodes) else ""
        lines.append(json.dumps(node, ensure_ascii=False, separators=(",", ":")) + sep)
    lines.append("]}")
    return "\n".join(lines) + "\n"


def main(argv: list[str] | None = None) -> int:
    default_root = Path(__file__).resolve().parent.parent if Path(__file__).resolve().parent.name == "scripts" else Path.cwd()
    ap = argparse.ArgumentParser(description="Generate or verify .agent/graph.json.")
    ap.add_argument("--root", default=str(default_root), help="Repository root directory")
    ap.add_argument("--out", default=".agent/graph.json", help="Output path relative to root")
    ap.add_argument("--compact", action="store_true", help="Emit compact 1-line-per-node JSON")
    ap.add_argument("--check", action="store_true", help="Exit non-zero if .agent/graph.json is missing or stale")
    args = ap.parse_args(argv)
    root = Path(args.root).resolve()
    out_path = Path(args.out) if Path(args.out).is_absolute() else (root / args.out)
    rendered = render_graph(build_graph(root), args.compact)
    if args.check:
        if not out_path.is_file() or out_path.read_text(encoding="utf-8", errors="replace") != rendered:
            flag = " --compact" if args.compact else ""
            print(f"ERROR: {out_path} is missing or stale; run python3 scripts/gen_graph.py{flag}", file=sys.stderr)
            return 1
        return 0
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(rendered, encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
`
