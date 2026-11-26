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

"""Build the release tarball of one commit and stamp that commit's id into it.

    python3 scripts/build_tarball.py [--ref HEAD] [--out dist]

Writes `swarm-coordinator-v<version>-<short commit id>.tar.gz`. It holds the tracked
files of the commit under `swarm-coordinator/`, plus one file that is not tracked:
`BUILD_COMMIT`, with the short commit id on one line.

A copy unpacked from the tarball is not a git checkout. Without the stamp its version line
would read "Swarm Coordinator 0.4.0" for every build of that version. With it, the board
footer and `coord_cli.py --version` show "Swarm Coordinator 0.4.0 (abc1234)", the same
line as in the checkout the tarball was built from. In a git checkout the stamp is never
read: git stays the source there.

The tarball is built from the commit, not from the files on disk. Uncommitted changes
are left out, and the script says so. Building the same commit twice gives the same file.

Exit codes: 0 built, 2 nothing was built.
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import io
import json
import os
import subprocess
import sys
import tarfile
from pathlib import Path

NAME = "swarm-coordinator"
STAMP_FILE = "BUILD_COMMIT"
# Set by git while it runs a hook. Left in place they would point git at that repository.
_HOOK_GIT_ENV = ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_PREFIX")


class BuildError(Exception):
    """Nothing was built. The message says why."""


def _git(repo: Path, *args: str, text: bool = True) -> subprocess.CompletedProcess:
    env = {key: value for key, value in os.environ.items() if key not in _HOOK_GIT_ENV}
    try:
        return subprocess.run(
            ["git", "-C", str(repo), *args], capture_output=True, text=text, env=env, check=False
        )
    except OSError as exc:
        raise BuildError(f"git could not be run: {exc}") from exc


def _git_out(repo: Path, *args: str) -> str:
    res = _git(repo, *args)
    if res.returncode != 0:
        raise BuildError(f"git {' '.join(args)} failed: {res.stderr.strip() or 'no output'}")
    return res.stdout.strip()


def build(repo: Path, ref: str, out_dir: Path) -> Path:
    """Build the tarball of `ref` into `out_dir`. Returns the file written."""
    repo = repo.resolve()
    top = _git(repo, "rev-parse", "--show-toplevel")
    if top.returncode != 0 or Path(top.stdout.strip()).resolve() != repo:
        raise BuildError(f"not the top folder of a git checkout: {repo}")
    commit = _git_out(repo, "rev-parse", "--verify", "--quiet", f"{ref}^{{commit}}")
    short = _git_out(repo, "rev-parse", "--short", commit)
    commit_time = int(_git_out(repo, "show", "-s", "--format=%ct", commit))
    try:
        # The manifest of that commit, not the file on disk.
        manifest = json.loads(_git_out(repo, "show", f"{commit}:plugin.json"))
        version = manifest["version"].strip() if isinstance(manifest["version"], str) else ""
    except (ValueError, KeyError, TypeError) as exc:
        raise BuildError(f"plugin.json of {short} has no readable version: {exc}") from exc
    if not version or "/" in version or version.startswith("."):
        raise BuildError(f"plugin.json of {short} has no usable version")

    archive = _git(repo, "archive", "--format=tar", f"--prefix={NAME}/", commit, text=False)
    if archive.returncode != 0:
        raise BuildError(f"git archive failed: {archive.stderr.decode('utf-8', 'replace')}")

    if commit == _git_out(repo, "rev-parse", "HEAD") and (
        _git(repo, "diff", "--quiet", "HEAD", "--").returncode == 1
    ):
        print(
            "build_tarball: the checkout has uncommitted changes. They are not in the "
            f"tarball, which holds commit {short} as committed.",
            file=sys.stderr,
        )

    stamp = f"{short}\n".encode()
    packed = io.BytesIO()
    # A fixed time in the gzip header, so that one commit always gives the same file.
    with (
        gzip.GzipFile(filename="", mode="wb", fileobj=packed, mtime=commit_time) as zipped,
        tarfile.open(fileobj=io.BytesIO(archive.stdout), mode="r:") as source,
        tarfile.open(
            fileobj=zipped,
            mode="w",
            format=tarfile.PAX_FORMAT,
            pax_headers=dict(source.pax_headers),
        ) as target,
    ):
        for member in source.getmembers():
            if member.name == f"{NAME}/{STAMP_FILE}":
                # A stamp that was committed by mistake would be stale. Ours replaces it.
                continue
            target.addfile(member, source.extractfile(member) if member.isfile() else None)
        info = tarfile.TarInfo(f"{NAME}/{STAMP_FILE}")
        info.size = len(stamp)
        info.mtime = commit_time
        info.mode = 0o644
        info.uname = info.gname = "root"
        target.addfile(info, io.BytesIO(stamp))

    out_dir.mkdir(parents=True, exist_ok=True)
    final = out_dir / f"{NAME}-v{version}-{short}.tar.gz"
    partial = final.with_name(final.name + ".partial")
    try:
        partial.write_bytes(packed.getvalue())
        os.replace(partial, final)
    except OSError as exc:
        partial.unlink(missing_ok=True)
        raise BuildError(f"cannot write {final}: {exc}") from exc
    return final


def main(argv: list[str] | None = None) -> int:
    default_repo = Path(__file__).resolve().parents[1]
    parser = argparse.ArgumentParser(description=(__doc__ or "").splitlines()[0])
    parser.add_argument("--repo", default=str(default_repo), help="The plugin's git checkout")
    parser.add_argument("--ref", default="HEAD", help="The commit to build (default: HEAD)")
    parser.add_argument("--out", default=None, help="Folder to write into (default: <repo>/dist)")
    args = parser.parse_args(argv)
    repo = Path(args.repo)
    try:
        tarball = build(repo, args.ref, Path(args.out) if args.out else repo.resolve() / "dist")
    except BuildError as exc:
        print(f"build_tarball: {exc}", file=sys.stderr)
        return 2
    digest = hashlib.sha256(tarball.read_bytes()).hexdigest()
    print(tarball)
    print(f"sha256 {digest}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
