#!/usr/bin/env python3
# Copyright 2026 Google LLC
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

"""Check that a test run left every file in the checkout as it was.

    checkout_guard.py snapshot --root <checkout> --out <file outside the checkout>
    ... run the test suites ...
    checkout_guard.py compare --root <checkout> --against <that file>

The listing holds every file with its size and modification time, including files that
git ignores: a test that writes `.agents/coordinator/` into the checkout does not show in
`git status`, because that folder is in `.gitignore`. Left out are git's own folder,
caches that tools rewrite on their own, and the local scratch folder.

`.agents/coordinator/runtime/` is left out only when it already existed at the snapshot.
A board pointed at this checkout keeps writing there while the tests run. A runtime
folder that the run itself creates is reported like any other new file.

When the checkout is a linked git worktree, the main checkout it belongs to is watched as
well. The board answers "which project is this folder" for a linked worktree with the main
checkout, so a test that strays writes there, outside the folder the check runs in. Only
`.agents/coordinator/` of the main checkout is listed, its runtime folder included: the
rest of that checkout is a developer's own work. A board that runs on the main checkout
writes there too; stop it during the check, or the check reports its writes.

Exit codes: 0 unchanged, 1 files were added, changed or removed, 2 usage or read error.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

# Folder and file names that are never listed, wherever they are.
LEFT_OUT = frozenset(
    {
        ".git",
        ".local",
        "__pycache__",
        ".ruff_cache",
        ".pytest_cache",
        ".mypy_cache",
        "node_modules",
        ".venv",
        "venv",
    }
)
LIVE_RUNTIME = ".agents/coordinator/runtime"
MAIN_WATCHED = ".agents/coordinator"


def list_files(root: Path) -> dict[str, list[int]]:
    """Every file under root as {relative path: [size, modification time in ns]}."""
    listing: dict[str, list[int]] = {}
    for folder, subfolders, files in os.walk(root):
        subfolders[:] = sorted(name for name in subfolders if name not in LEFT_OUT)
        for name in sorted(files):
            if name in LEFT_OUT:
                continue
            path = Path(folder) / name
            try:
                info = path.lstat()
            except OSError:
                continue
            listing[path.relative_to(root).as_posix()] = [info.st_size, info.st_mtime_ns]
    return listing


def main_checkout_of(root: Path) -> Path | None:
    """The main checkout a linked worktree belongs to, or None for any other folder."""
    pointer = root / ".git"
    try:
        if not pointer.is_file():
            return None
        text = pointer.read_text(encoding="utf-8", errors="replace").strip()
    except OSError:
        return None
    if not text.lower().startswith("gitdir:"):
        return None
    git_dir = Path(text[len("gitdir:") :].strip())
    if not git_dir.is_absolute():
        git_dir = root / git_dir
    parts = git_dir.resolve().parts
    for i in range(len(parts) - 1, 0, -1):
        if parts[i] == "worktrees" and parts[i - 1] == ".git":
            main = Path(*parts[: i - 1])
            return main if main.is_dir() and main != root else None
    return None


def list_main_checkout(main: Path) -> dict[str, list[int]]:
    """The coordinator folder of the main checkout, runtime folder included."""
    listing = list_files(main / MAIN_WATCHED)
    return {f"{MAIN_WATCHED}/{rel}": info for rel, info in listing.items()}


def snapshot(root: Path, out: Path) -> int:
    main = main_checkout_of(root)
    data = {
        "files": list_files(root),
        "live_runtime_present": (root / LIVE_RUNTIME).is_dir(),
        "main_checkout": str(main) if main else "",
        "main_files": list_main_checkout(main) if main else {},
    }
    try:
        out.write_text(json.dumps(data), encoding="utf-8")
    except OSError as exc:
        print(f"checkout_guard: cannot write the snapshot {out}: {exc}", file=sys.stderr)
        return 2
    print(f"checkout_guard: listed {len(data['files'])} files in {root}")
    if main:
        print(
            f"checkout_guard: linked worktree; also watching {MAIN_WATCHED}/ in the main checkout"
        )
        print(f"  {main}")
    return 0


def compare(root: Path, against: Path) -> int:
    try:
        data = json.loads(against.read_text(encoding="utf-8"))
        before: dict[str, list[int]] = data["files"]
        skip_runtime = bool(data["live_runtime_present"])
        if not isinstance(before, dict):
            raise TypeError("the file list is not a table of paths")
        main_text = data.get("main_checkout", "")
        main_before = data.get("main_files", {})
        if not isinstance(main_text, str) or not isinstance(main_before, dict):
            raise TypeError("the main checkout entry is not a path and a table of paths")
    except (OSError, ValueError, KeyError, TypeError) as exc:
        print(f"checkout_guard: cannot read the snapshot {against}: {exc}", file=sys.stderr)
        return 2
    after = list_files(root)

    def counts(rel: str) -> bool:
        return not (skip_runtime and rel.startswith(LIVE_RUNTIME + "/"))

    added = sorted(rel for rel in after if rel not in before and counts(rel))
    removed = sorted(rel for rel in before if rel not in after and counts(rel))
    changed = sorted(
        rel for rel in after if rel in before and after[rel] != before[rel] and counts(rel)
    )
    main_after = list_main_checkout(Path(main_text)) if main_text else {}
    main_added = sorted(rel for rel in main_after if rel not in main_before)
    main_removed = sorted(rel for rel in main_before if rel not in main_after)
    main_changed = sorted(
        rel for rel in main_after if rel in main_before and main_after[rel] != main_before[rel]
    )
    here = bool(added or removed or changed)
    there = bool(main_added or main_removed or main_changed)
    if not (here or there):
        print(f"checkout_guard: OK ({len(after)} files, none added, changed or removed)")
        if main_text:
            print(f"checkout_guard: OK (main checkout {main_text}, {MAIN_WATCHED}/ untouched)")
        return 0

    def show(groups: tuple[tuple[str, list[str]], ...]) -> None:
        for label, paths in groups:
            for rel in paths:
                # A file name that is not valid text is shown with escapes, not dropped.
                shown = rel.encode("utf-8", "backslashreplace").decode("utf-8")
                print(f"  {label}: {shown}")

    if here:
        print("checkout_guard: the test run changed files in the checkout.")
        print("Tests must write to a temporary folder only.")
        show((("added", added), ("changed", changed), ("removed", removed)))
    if there:
        print(f"checkout_guard: files changed in the main checkout {main_text}")
        print("of this linked worktree. A test wrote outside its temporary folder, or a board")
        print("is running on the main checkout.")
        show((("added", main_added), ("changed", main_changed), ("removed", main_removed)))
    return 1


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="command", required=True)
    take = sub.add_parser("snapshot", help="List the files before the test run")
    take.add_argument("--root", required=True)
    take.add_argument("--out", required=True, help="A file outside the checkout")
    check = sub.add_parser("compare", help="List the files again and report differences")
    check.add_argument("--root", required=True)
    check.add_argument("--against", required=True, help="The file written by snapshot")
    args = parser.parse_args(argv)
    root = Path(args.root).resolve()
    if not root.is_dir():
        print(f"checkout_guard: not a folder: {root}", file=sys.stderr)
        return 2
    if args.command == "snapshot":
        return snapshot(root, Path(args.out))
    return compare(root, Path(args.against))


if __name__ == "__main__":
    raise SystemExit(main())
