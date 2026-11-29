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

"""Portable stdlib CLI for Swarm Coordinator backlog, PR, worktree, gate, and board ops."""

from __future__ import annotations

import argparse
import contextlib
import fcntl
import hashlib
import json
import os
import re
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unicodedata
from collections.abc import Callable, Iterator
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from fnmatch import fnmatchcase
from pathlib import Path
from typing import Any
from urllib import request as urllib_request
from urllib.parse import urlparse

UTC = timezone.utc
SCRIPT_DIR = Path(__file__).resolve().parent
TEMPLATES_DIR = SCRIPT_DIR.parent / "templates"
DEFAULT_CONFIG_REL = Path(".agents") / "coordinator" / "coordinator.json"
DEFAULT_LOCAL_CONFIG_REL = Path(".agents") / "coordinator" / "coordinator.local.json"
DEFAULT_PITFALLS_REL = Path(".agents") / "coordinator" / "review-pitfalls.md"
DEFAULT_RUNTIME_REL = Path(".agents") / "coordinator" / "runtime"
DEFAULT_TICKETS_REL = Path(".agents") / "coordinator" / "tickets"

BOUNCE_ORIGIN_BUCKETS = ("SPEC", "PLAN", "WEAK_TESTS", "CODE_BUG", "INFRA")
ORIGIN_TAG_RE = re.compile(
    r"\bORIGIN\s*:\s*(SPEC|PLAN|WEAK_TESTS|CODE_BUG|INFRA)\b",
    re.IGNORECASE,
)

DEFAULT_CONFIG: dict[str, Any] = {
    "gh_cli": "gh",
    "backlog_source": "auto",
    "tickets_dir": ".agents/coordinator/tickets",
    "backlog_command": None,
    "delivery_mode": "github_pr",
    "base_branch": "main",
    "gate_command": None,
    "gate_timeout_seconds": 900,
    "scoped_gates": {},
    "path_gates": {},
    "max_parallel_gates": None,
    "project_id": None,
    "owner_login": None,
    "default_reviewers": [],
    "teammate_logins": [],
    "tracker_issue_numbers": [],
    "settle_seconds": 300,
    "ci": "auto",
    "dry_run": False,
    "auto_merge": True,
    "cross_family_review": True,
    "min_cross_family_quota_pct": 15,
    "merged_retention_hours": 24,
    "worktree_root": None,
    "worktree_prune_min_age_minutes": 30,
    "shared_contract_patterns": [
        "pyproject.toml",
        "uv.lock",
        "poetry.lock",
        "requirements*.txt",
        "package.json",
        "package-lock.json",
        "pnpm-lock.yaml",
        "yarn.lock",
        "Cargo.toml",
        "Cargo.lock",
        "go.mod",
        "go.sum",
        "migrations/**",
        "schema/**",
    ],
    "test_file_globs": [
        "tests/**",
        "test/**",
        "**/test_*.py",
        "**/*_test.py",
        "**/*_test.go",
        "**/*.test.*",
        "**/*.spec.*",
    ],
    "fast_track_globs": [
        "**/*.md",
        "docs/**",
        "LICENSE",
        ".gitignore",
        ".agents/**",
    ],
    "nit_collector_issues": {"default": None},
    "ready_labels": [],
    "human_only_labels": ["ready-for-human", "human-only"],
    "epic_labels": ["epic", "nit-collector"],
    "bot_logins": [
        "github-actions",
        "github-actions[bot]",
        "dependabot[bot]",
        "renovate[bot]",
        "code-review",
        "code-review[bot]",
    ],
    "ignored_check_names": [],
    "protected_resources_note": (
        "Never mutate production databases, cloud state, or release tags without explicit "
        "operator approval in chat."
    ),
}


@dataclass(frozen=True)
class RemoteRepoInfo:
    host: str
    owner: str
    name: str

    @property
    def repo_slug(self) -> str:
        return f"{self.owner}/{self.name}"

    @property
    def web_base_url(self) -> str:
        return f"https://{self.host}/{self.owner}/{self.name}"

    @property
    def gh_repo_arg(self) -> str:
        if self.host.lower() == "github.com":
            return self.repo_slug
        return f"{self.host}/{self.owner}/{self.name}"


def _utc_now() -> datetime:
    return datetime.now(UTC)


def parse_iso_timestamp(ts: str | None) -> datetime | None:
    if not ts:
        return None
    return datetime.fromisoformat(ts.replace("Z", "+00:00")).astimezone(UTC)


def matches_path_pattern(rel_path: str, pattern: str) -> bool:
    """Match a POSIX relative path against exact, `dir/**`, `**/glob`, or fnmatch patterns."""
    norm_path = rel_path.strip().lstrip("./")
    norm_pat = pattern.strip().lstrip("./")
    if not norm_path or not norm_pat:
        return False
    if norm_path == norm_pat:
        return True
    if norm_pat.endswith("/**"):
        prefix = norm_pat[:-3].rstrip("/")
        if norm_path == prefix or norm_path.startswith(f"{prefix}/"):
            return True
    if norm_pat.endswith("/"):
        prefix = norm_pat.rstrip("/")
        if norm_path == prefix or norm_path.startswith(f"{prefix}/"):
            return True
    if norm_pat.startswith("**/"):
        tail = norm_pat[3:]
        if matches_path_pattern(norm_path, tail):
            return True
    return fnmatchcase(norm_path, norm_pat)


def matches_any_pattern(rel_path: str, patterns: list[str] | tuple[str, ...]) -> bool:
    return any(matches_path_pattern(rel_path, pat) for pat in patterns)


_URL_CREDENTIALS_RE = re.compile(r"(://)[^/\s]*@")
_WWW_PREFIX_RE = re.compile(r"^www\.", re.IGNORECASE)


def redact_remote_url(remote_url: str) -> str:
    """A remote address that is safe to print: any user name or token in it is removed."""
    return _URL_CREDENTIALS_RE.sub(r"\1***@", remote_url.strip())


def _split_git_remote_url(remote_url: str) -> tuple[str, str]:
    """(host as written, path) for an HTTPS, SSH URL, or SCP-style git remote address."""
    raw = remote_url.strip()
    host = ""
    path_part = ""
    if "://" in raw:
        parsed = urlparse(raw)
        host = (parsed.hostname or "").strip()
        path_part = parsed.path or ""
    else:
        scp_match = re.match(r"^(?:[^@/\s]+@)?([A-Za-z0-9.-]+):(.+)$", raw)
        if scp_match:
            host = scp_match.group(1)
            path_part = scp_match.group(2)
        elif raw.count("/") == 1 and not raw.startswith("/"):
            host = "github.com"
            path_part = raw
    return host, path_part


def parse_git_remote_url(remote_url: str) -> RemoteRepoInfo:
    """Parse HTTPS, SSH URL, or SCP-style git remote URL into host/owner/name.

    A leading "www." is dropped from the host: the code host's API and CLI are reached at
    the bare host name, so keeping it makes every call fail.
    """
    raw = remote_url.strip()
    if not raw:
        raise ValueError("Empty git remote URL")

    host, path_part = _split_git_remote_url(raw)
    host = _WWW_PREFIX_RE.sub("", host)

    cleaned = path_part.strip().strip("/")
    if cleaned.endswith(".git"):
        cleaned = cleaned[:-4]
    segments = [seg for seg in cleaned.split("/") if seg]
    if not host or len(segments) < 2:
        # The address may carry a token, so only the redacted form is shown.
        raise ValueError(f"Unsupported git remote URL format: {redact_remote_url(raw)!r}")

    owner = segments[-2]
    name = segments[-1]
    return RemoteRepoInfo(host=host, owner=owner, name=name)


def remote_host_notice(remote_url: str) -> str | None:
    """One line to show when the host in a remote address was changed, else None."""
    written_host, _ = _split_git_remote_url(remote_url)
    bare_host = _WWW_PREFIX_RE.sub("", written_host)
    if not written_host or bare_host == written_host:
        return None
    return (
        f"notice: git remote host '{written_host}' is read as '{bare_host}' "
        "(the 'www.' prefix is dropped because the code host's API does not answer on it)."
    )


_REMOTE_NOTICES_SHOWN: set[str] = set()


def _show_remote_host_notice(remote_url: str) -> None:
    """Print the host notice once per process, to stderr, never with credentials."""
    notice = remote_host_notice(remote_url)
    if notice and notice not in _REMOTE_NOTICES_SHOWN:
        _REMOTE_NOTICES_SHOWN.add(notice)
        print(notice, file=sys.stderr)


def discover_worktree_root(start_dir: Path | None = None) -> Path:
    """The checkout that contains start_dir (or cwd).

    Inside a linked worktree this is the linked worktree's own folder. Use it for "the
    code I am standing in", such as the folder a gate runs in.
    """
    target = (start_dir or Path.cwd()).resolve()
    proc = subprocess.run(
        ["git", "-C", str(target), "rev-parse", "--show-toplevel"],
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode == 0 and proc.stdout.strip():
        return Path(proc.stdout.strip()).resolve()
    return target


def discover_repo_root(start_dir: Path | None = None) -> Path:
    """The main checkout of the repository that contains start_dir (or cwd).

    Config, gate receipts and transitions live under the main checkout. Inside a linked
    worktree this resolves to that main checkout, so a command run from a worker's
    worktree reads and writes the same files as the coordinator. A separate clone has no
    such link and still needs --repo-dir.
    """
    target = (start_dir or Path.cwd()).resolve()
    proc = subprocess.run(
        ["git", "-C", str(target), "rev-parse", "--show-toplevel", "--git-common-dir"],
        capture_output=True,
        text=True,
        check=False,
    )
    lines = [ln.strip() for ln in proc.stdout.splitlines() if ln.strip()]
    if proc.returncode != 0 or not lines:
        return target
    toplevel = Path(lines[0]).resolve()
    if len(lines) < 2:
        return toplevel
    common_dir = Path(lines[1])
    if not common_dir.is_absolute():
        common_dir = target / common_dir
    common_dir = common_dir.resolve()
    main_checkout = common_dir.parent
    if common_dir.name != ".git" or main_checkout == toplevel or not main_checkout.is_dir():
        return toplevel
    # A bare repository kept in `project/.git` with its worktrees beside it has no main
    # checkout. The parent folder is then not a work tree and must not be used as one.
    inside = subprocess.run(
        ["git", "-C", str(main_checkout), "rev-parse", "--is-inside-work-tree"],
        capture_output=True,
        text=True,
        check=False,
    )
    if inside.returncode == 0 and inside.stdout.strip() == "true":
        return main_checkout
    return toplevel


def _try_git_origin(repo_root: Path) -> RemoteRepoInfo | None:
    if not repo_root.exists():
        return None
    proc = subprocess.run(
        ["git", "-C", str(repo_root), "remote", "get-url", "origin"],
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0 or not proc.stdout.strip():
        return None
    try:
        info = parse_git_remote_url(proc.stdout.strip())
    except ValueError:
        return None
    _show_remote_host_notice(proc.stdout.strip())
    return info


def discover_remote_repo(repo_root: Path, explicit_repo: str | None = None) -> RemoteRepoInfo:
    """Resolve RemoteRepoInfo from --repo override or git remote `origin`."""
    if explicit_repo:
        raw = explicit_repo.strip()
        parts = [p for p in raw.split("/") if p]
        if len(parts) == 2 and "://" not in raw and ":" not in raw:
            origin_info = _try_git_origin(repo_root)
            host = origin_info.host if origin_info else "github.com"
            return RemoteRepoInfo(host=host, owner=parts[0], name=parts[1])
        if len(parts) == 3 and "://" not in raw and ":" not in raw:
            return RemoteRepoInfo(host=parts[0], owner=parts[1], name=parts[2])
        info = parse_git_remote_url(raw)
        _show_remote_host_notice(raw)
        return info

    origin_info = _try_git_origin(repo_root)
    if origin_info is not None:
        return origin_info
    return RemoteRepoInfo(host="github.com", owner="local", name=repo_root.name)


def detect_default_gate_command(repo_root: Path) -> str:
    """Infer a sensible default test/check command when coordinator.json omits gate_command."""
    check_sh = repo_root / "scripts" / "check.sh"
    if check_sh.is_file():
        return "./scripts/check.sh"

    pyproject = repo_root / "pyproject.toml"
    if pyproject.is_file():
        content = pyproject.read_text(encoding="utf-8", errors="replace")
        if re.search(r"\bpytest\b", content):
            return "python3 -m pytest"
        return "python3 -m unittest discover"

    pkg_json = repo_root / "package.json"
    if pkg_json.is_file():
        try:
            pkg = json.loads(pkg_json.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            pkg = {}
        scripts = pkg.get("scripts") if isinstance(pkg, dict) else {}
        if isinstance(scripts, dict) and scripts.get("test"):
            return "npm test"

    if (repo_root / "Cargo.toml").is_file():
        return "cargo test"

    if (repo_root / "go.mod").is_file():
        return "go test ./..."

    makefile = repo_root / "Makefile"
    if makefile.is_file():
        mk_text = makefile.read_text(encoding="utf-8", errors="replace")
        if re.search(r"(?m)^test\s*:", mk_text):
            return "make test"

    return "python3 -m unittest discover"


def resolve_config_path(repo_root: Path, explicit_config: str | Path | None = None) -> Path:
    """Resolve coordinator.json with precedence: --config-file > COORDINATOR_CONFIG_PATH > repo."""
    if explicit_config is not None and str(explicit_config).strip():
        candidate = Path(str(explicit_config).strip()).expanduser().resolve()
        if not candidate.is_file():
            raise SystemExit(f"Coordinator config file not found: {candidate}")
        return candidate
    env_cfg = os.environ.get("COORDINATOR_CONFIG_PATH", "").strip()
    if env_cfg:
        env_candidate = Path(env_cfg).expanduser().resolve()
        if env_candidate.is_file():
            return env_candidate
    return (repo_root / DEFAULT_CONFIG_REL).resolve()


def resolve_pitfalls_path(repo_root: Path, explicit_pitfalls: str | Path | None = None) -> Path:
    """Resolve review-pitfalls.md with precedence: explicit > COORDINATOR_PITFALLS_PATH > repo."""
    if explicit_pitfalls is not None and str(explicit_pitfalls).strip():
        return Path(str(explicit_pitfalls).strip()).expanduser().resolve()
    env_pitfalls = os.environ.get("COORDINATOR_PITFALLS_PATH", "").strip()
    if env_pitfalls:
        env_candidate = Path(env_pitfalls).expanduser().resolve()
        if env_candidate.is_file():
            return env_candidate
    return (repo_root / DEFAULT_PITFALLS_REL).resolve()


def config_files_in_use(repo_root: Path, explicit_config: str | Path | None = None) -> list[str]:
    """The settings files `load_coordinator_config` reads for this call, in merge order."""
    files: list[str] = []
    cfg_path = resolve_config_path(repo_root, explicit_config)
    if cfg_path.is_file():
        files.append(str(cfg_path))
    if explicit_config is None or os.environ.get("COORDINATOR_LOCAL_CONFIG_PATH", "").strip():
        local_path = resolve_local_config_path(repo_root)
        if local_path.is_file() and local_path != cfg_path:
            files.append(str(local_path))
    return files


def resolve_local_config_path(repo_root: Path) -> Path:
    """Resolve optional gitignored coordinator.local.json (env > repo)."""
    env_local = os.environ.get("COORDINATOR_LOCAL_CONFIG_PATH", "").strip()
    if env_local:
        return Path(env_local).expanduser().resolve()
    return (repo_root / DEFAULT_LOCAL_CONFIG_REL).resolve()


def resolve_tickets_dir(repo_root: Path, cfg: dict[str, Any]) -> Path:
    raw = str(cfg.get("tickets_dir") or DEFAULT_TICKETS_REL.as_posix()).strip()
    p = Path(raw).expanduser()
    return p.resolve() if p.is_absolute() else (repo_root / p).resolve()


def resolve_backlog_source(repo_root: Path, cfg: dict[str, Any]) -> str:
    raw = str(cfg.get("backlog_source") or "auto").strip().lower()
    if raw in {"github", "local", "command"}:
        return raw
    if cfg.get("backlog_command"):
        return "command"
    tdir = resolve_tickets_dir(repo_root, cfg)
    if tdir.is_dir() and any(
        p.is_file() and p.name.lower() != "readme.md" for p in sorted(tdir.glob("*.md"))
    ):
        return "local"
    return "github"


_CI_OFF_VALUES = {"none", "off", "no", "false", "disabled"}


def _ci_required(cfg: dict[str, Any]) -> bool:
    """False when the repository declares it has no CI at all.

    Set `"ci": "none"` (or `"ci_required": false`) in coordinator.json for a repo with no
    status checks. A PR with no checks is then not held waiting for CI; the passing local
    verify-gate receipt on its head commit is the evidence instead.
    """
    if cfg.get("ci_required") is False:
        return False
    return str(cfg.get("ci") or "auto").strip().lower() not in _CI_OFF_VALUES


def _resolve_settle_seconds(cfg: dict[str, Any]) -> int:
    raw_val = cfg.get("settle_seconds")
    if raw_val is None or raw_val == "":
        return 300
    return max(0, int(raw_val))


def _parse_linux_meminfo_gb(meminfo_text: str) -> tuple[float | None, float | None]:
    kv_kb: dict[str, int] = {}
    for raw_line in meminfo_text.splitlines():
        if ":" not in raw_line:
            continue
        key, rest = raw_line.split(":", 1)
        parts = rest.strip().split()
        if not parts:
            continue
        try:
            kv_kb[key.strip()] = int(parts[0])
        except ValueError:
            continue
    total_kb = kv_kb.get("MemTotal")
    if not total_kb or total_kb <= 0:
        return None, None
    avail_kb = kv_kb.get("MemAvailable")
    if avail_kb is None or avail_kb <= 0:
        free_sum = kv_kb.get("MemFree", 0) + kv_kb.get("Buffers", 0) + kv_kb.get("Cached", 0)
        avail_kb = free_sum if free_sum > 0 else total_kb
    total_gb = round(total_kb / (1024.0 * 1024.0), 2)
    avail_gb = round(min(float(total_kb), float(avail_kb)) / (1024.0 * 1024.0), 2)
    return total_gb, avail_gb


def _parse_macos_vm_stat_avail_gb(vm_stat_text: str, default_page_size: int = 4096) -> float | None:
    page_size = default_page_size
    m_hdr = re.search(r"page size of\s+(\d+)\s+bytes", vm_stat_text, re.IGNORECASE)
    if m_hdr:
        try:
            parsed_ps = int(m_hdr.group(1))
            if parsed_ps > 0:
                page_size = parsed_ps
        except ValueError:
            pass
    pages_total = 0
    found_any = False
    for label in ("Pages free", "Pages inactive", "Pages speculative"):
        m_line = re.search(rf"(?im)^{re.escape(label)}\s*:\s*(\d+)\.?", vm_stat_text)
        if m_line:
            pages_total += int(m_line.group(1))
            found_any = True
    if not found_any or pages_total <= 0:
        return None
    return round((pages_total * page_size) / (1024.0**3), 2)


def detect_host_capacity(
    *,
    meminfo_path: Path | None = None,
    platform_name: str | None = None,
) -> dict[str, Any]:
    """Detect cross-platform CPU count, usable CPUs, total/available GiB RAM, and 1m load."""
    cpu_count = os.cpu_count() or 4
    env_cpus = os.environ.get("COORD_HOST_CPUS", "").strip()
    if env_cpus:
        try:
            parsed_cpus = int(env_cpus)
            if parsed_cpus > 0:
                cpu_count = parsed_cpus
        except ValueError:
            pass
    cpu_count = max(1, int(cpu_count))
    usable_cpus = max(2, cpu_count - max(2, cpu_count // 7))

    total_ram_gb: float | None = None
    available_ram_gb: float | None = None

    env_ram = os.environ.get("COORD_HOST_RAM_GB", "").strip()
    if env_ram:
        try:
            parsed_ram = float(env_ram)
            if parsed_ram > 0:
                total_ram_gb = round(parsed_ram, 2)
                available_ram_gb = total_ram_gb
        except ValueError:
            pass
    env_avail_ram = os.environ.get("COORD_HOST_AVAIL_RAM_GB", "").strip()
    if env_avail_ram and total_ram_gb is not None:
        try:
            parsed_avail = float(env_avail_ram)
            if parsed_avail > 0:
                available_ram_gb = round(min(total_ram_gb, parsed_avail), 2)
        except ValueError:
            pass

    plat = (platform_name or sys.platform).lower()
    if total_ram_gb is None:
        target_meminfo = meminfo_path if meminfo_path is not None else Path("/proc/meminfo")
        if plat != "darwin" and target_meminfo.is_file():
            try:
                total_ram_gb, available_ram_gb = _parse_linux_meminfo_gb(
                    target_meminfo.read_text(encoding="utf-8", errors="replace")
                )
            except OSError:
                pass

    if total_ram_gb is None and plat == "darwin":
        try:
            sysctl_proc = subprocess.run(
                ["sysctl", "-n", "hw.memsize"],
                capture_output=True,
                text=True,
                timeout=3,
                check=False,
            )
            if sysctl_proc.returncode == 0 and sysctl_proc.stdout.strip():
                mem_bytes = int(sysctl_proc.stdout.strip())
                if mem_bytes > 0:
                    total_ram_gb = round(mem_bytes / (1024.0**3), 2)
        except (OSError, subprocess.SubprocessError, ValueError):
            pass

        if total_ram_gb is not None:
            default_ps = 4096
            try:
                sc_ps = int(os.sysconf("SC_PAGE_SIZE"))
                if sc_ps > 0:
                    default_ps = sc_ps
            except (AttributeError, OSError, ValueError):
                pass
            try:
                vm_proc = subprocess.run(
                    ["vm_stat"],
                    capture_output=True,
                    text=True,
                    timeout=3,
                    check=False,
                )
                if vm_proc.returncode == 0 and vm_proc.stdout:
                    parsed_vm_avail = _parse_macos_vm_stat_avail_gb(
                        vm_proc.stdout, default_page_size=default_ps
                    )
                    if parsed_vm_avail is not None:
                        available_ram_gb = round(min(total_ram_gb, parsed_vm_avail), 2)
            except (OSError, subprocess.SubprocessError):
                pass

    if total_ram_gb is None:
        try:
            page_size = int(os.sysconf("SC_PAGE_SIZE"))
            phys_pages = int(os.sysconf("SC_PHYS_PAGES"))
            if page_size > 0 and phys_pages > 0:
                total_ram_gb = round((page_size * phys_pages) / (1024.0**3), 2)
                try:
                    avail_pages = int(os.sysconf("SC_AVPHYS_PAGES"))
                    if avail_pages > 0:
                        available_ram_gb = round(
                            min(total_ram_gb, (page_size * avail_pages) / (1024.0**3)), 2
                        )
                except (AttributeError, OSError, ValueError):
                    pass
        except (AttributeError, OSError, ValueError):
            pass

    if total_ram_gb is None or total_ram_gb <= 0:
        total_ram_gb = 16.0
    if available_ram_gb is None or available_ram_gb <= 0:
        available_ram_gb = total_ram_gb

    try:
        load_1m = round(float(os.getloadavg()[0]), 2)
    except (AttributeError, OSError):
        load_1m = 0.0

    return {
        "cpu_count": cpu_count,
        "usable_cpus": usable_cpus,
        "total_ram_gb": total_ram_gb,
        "available_ram_gb": available_ram_gb,
        "load_1m": load_1m,
    }


def _parse_max_parallel_gates_arg(raw: str) -> int | str:
    cleaned = str(raw or "").strip()
    if cleaned == "" or cleaned.lower() == "auto":
        return "auto"
    try:
        parsed = int(cleaned)
    except ValueError as exc:
        raise argparse.ArgumentTypeError(
            f"Expected a positive integer or 'auto', got {raw!r}"
        ) from exc
    if parsed <= 0:
        raise argparse.ArgumentTypeError(f"Expected a positive integer or 'auto', got {raw!r}")
    return parsed


GATE_SLOT_CPUS = 4
GATE_SLOT_RAM_GB = 10
GATE_RAM_RESERVE_GB = 6.0
MAX_AUTO_PARALLEL_GATES = 8
MAX_AUTO_WAVE_LANES = 12
LOW_AVAILABLE_RAM_GB = 6.0


def _compute_auto_max_parallel_gates(host_capacity: dict[str, Any]) -> int:
    """Local gate slots: 4 usable CPUs and 10 GiB RAM (above a 6 GiB reserve) each, max 8."""
    usable_cpus = max(2, int(host_capacity.get("usable_cpus") or 2))
    total_ram_gb = max(0.0, float(host_capacity.get("total_ram_gb") or 16.0))
    cpu_slots = max(1, usable_cpus // GATE_SLOT_CPUS)
    ram_slots = max(1, int(max(0.0, total_ram_gb - GATE_RAM_RESERVE_GB) // GATE_SLOT_RAM_GB))
    gates = max(1, min(MAX_AUTO_PARALLEL_GATES, cpu_slots, ram_slots))
    # Live memory pressure guard. macOS is left alone: its "available" figure runs low in
    # normal use because the file cache fills free memory.
    avail = host_capacity.get("available_ram_gb")
    plat = str(host_capacity.get("platform") or sys.platform).lower()
    if (
        plat != "darwin"
        and isinstance(avail, (int, float))
        and not isinstance(avail, bool)
        and 0 < float(avail) < LOW_AVAILABLE_RAM_GB
    ):
        gates = max(1, min(gates, int(float(avail) // 3)))
    return gates


def _compute_auto_wave_lanes(max_parallel_gates: int, host_capacity: dict[str, Any]) -> int:
    """Concurrent worker lanes for a wave.

    Workers spend most of their time waiting on remote model calls and CI, and local
    builds already queue through the gate slots, so lanes scale past the gate count. RAM
    still bounds them because every lane holds a worktree and language tooling.
    """
    total_ram_gb = max(0.0, float(host_capacity.get("total_ram_gb") or 16.0))
    ram_wave_cap = max(2, int(max(0.0, total_ram_gb - 4.0) // 4))
    return max(2, min(MAX_AUTO_WAVE_LANES, ram_wave_cap, max(3, int(max_parallel_gates) * 2 + 2)))


def _resolve_recommended_wave_lanes_with_source(
    cfg: dict[str, Any],
    max_parallel_gates: int,
    *,
    host_capacity: dict[str, Any] | None = None,
) -> tuple[int, str]:
    """Resolve wave lanes from COORD_MAX_WAVE_LANES, `max_wave_lanes` config, or host size."""
    cap = host_capacity if host_capacity is not None else detect_host_capacity()
    auto_lanes = _compute_auto_wave_lanes(max_parallel_gates, cap)

    env_raw = os.environ.get("COORD_MAX_WAVE_LANES", "").strip()
    if env_raw:
        if env_raw.lower() == "auto":
            return auto_lanes, "auto"
        try:
            parsed_env = int(env_raw)
            if parsed_env > 0:
                return parsed_env, "env"
        except ValueError:
            pass

    cfg_raw = cfg.get("max_wave_lanes")
    if cfg_raw is not None and not isinstance(cfg_raw, bool):
        cfg_str = str(cfg_raw).strip()
        if cfg_str != "" and cfg_str.lower() != "auto":
            try:
                parsed_cfg = int(cfg_raw)
                if parsed_cfg > 0:
                    return parsed_cfg, "config"
            except (TypeError, ValueError):
                pass

    return auto_lanes, "auto"


def _resolve_max_parallel_gates_with_source(
    cfg: dict[str, Any],
    explicit_val: int | str | None = None,
    *,
    host_capacity: dict[str, Any] | None = None,
) -> tuple[int, str]:
    cap = host_capacity if host_capacity is not None else detect_host_capacity()
    auto_gates = _compute_auto_max_parallel_gates(cap)

    if explicit_val is not None:
        exp_str = str(explicit_val).strip()
        if exp_str == "" or exp_str.lower() == "auto":
            return auto_gates, "auto"
        try:
            parsed_exp = int(explicit_val)
            if parsed_exp > 0:
                return parsed_exp, "cli"
        except (TypeError, ValueError):
            pass

    env_raw = os.environ.get("COORD_MAX_PARALLEL_GATES", "").strip()
    if env_raw:
        if env_raw.lower() == "auto":
            return auto_gates, "auto"
        try:
            parsed_env = int(env_raw)
            if parsed_env > 0:
                return parsed_env, "env"
        except ValueError:
            pass

    cfg_raw = cfg.get("max_parallel_gates")
    if cfg_raw is not None:
        cfg_str = str(cfg_raw).strip()
        if cfg_str != "" and cfg_str.lower() != "auto":
            try:
                parsed_cfg = int(cfg_raw)
                if parsed_cfg > 0:
                    return parsed_cfg, "config"
            except (TypeError, ValueError):
                pass

    return auto_gates, "auto"


def _resolve_max_parallel_gates(
    cfg: dict[str, Any],
    explicit_val: int | str | None = None,
    *,
    host_capacity: dict[str, Any] | None = None,
) -> int:
    return _resolve_max_parallel_gates_with_source(cfg, explicit_val, host_capacity=host_capacity)[
        0
    ]


def _configured_base_branch(cfg: dict[str, Any]) -> str:
    """Configured main branch name, defaulting to 'main' when unset or blank."""
    return str(cfg.get("base_branch") or "").strip() or "main"


def _merge_config_layer(merged: dict[str, Any], layer: dict[str, Any]) -> None:
    for key, val in layer.items():
        if key == "bot_logins" and isinstance(val, list):
            merged["bot_logins"] = sorted(set(merged["bot_logins"]) | {str(x) for x in val})
        elif key in {"scoped_gates", "path_gates"} and isinstance(val, dict):
            existing = merged.get(key)
            merged[key] = (
                {}
                if not val
                else ({**existing, **val} if isinstance(existing, dict) else dict(val))
            )
        else:
            merged[key] = val


def load_coordinator_config(
    repo_root: Path,
    explicit_config: str | Path | None = None,
) -> dict[str, Any]:
    """Load coordinator.json + optional coordinator.local.json merged over DEFAULT_CONFIG."""
    merged = json.loads(json.dumps(DEFAULT_CONFIG))
    cfg_path = resolve_config_path(repo_root, explicit_config)
    if cfg_path.is_file():
        user_cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
        if isinstance(user_cfg, dict):
            _merge_config_layer(merged, user_cfg)

    if explicit_config is None or os.environ.get("COORDINATOR_LOCAL_CONFIG_PATH", "").strip():
        local_path = resolve_local_config_path(repo_root)
        if local_path.is_file() and local_path != cfg_path:
            local_cfg = json.loads(local_path.read_text(encoding="utf-8"))
            if isinstance(local_cfg, dict):
                _merge_config_layer(merged, local_cfg)

    if not merged.get("gate_command"):
        merged["gate_command"] = detect_default_gate_command(repo_root)
    merged["base_branch"] = _configured_base_branch(merged)
    return merged


_load_config = load_coordinator_config


def _read_config_layer(path: Path) -> dict[str, Any]:
    """One config file as a dict. A file that is missing or cannot be read gives {}."""
    try:
        layer = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return layer if isinstance(layer, dict) else {}


def load_config_layers_leniently(repo_root: Path) -> dict[str, Any]:
    """The settings as `load_coordinator_config` gives them, but a file that cannot be read
    is left out and the other one still counts. `init` uses this: it must not stop, or
    warn about a setting that is in fact filled, because one of the two files is broken.
    """
    merged = json.loads(json.dumps(DEFAULT_CONFIG))
    for path in (resolve_config_path(repo_root), resolve_local_config_path(repo_root)):
        _merge_config_layer(merged, _read_config_layer(path))
    return merged


def resolve_gh_cli(explicit_cli: str | None, config: dict[str, Any]) -> str:
    """Resolve GitHub CLI executable with precedence: flag > env > config > 'gh'."""
    if explicit_cli and explicit_cli.strip():
        return explicit_cli.strip()
    env_cli = os.environ.get("COORDINATOR_GH_CLI", "").strip()
    if env_cli:
        return env_cli
    cfg_cli = str(config.get("gh_cli") or "").strip()
    if cfg_cli:
        return cfg_cli
    return "gh"


def _gh_env() -> dict[str, str]:
    env = dict(os.environ)
    if not env.get("XDG_CACHE_HOME"):
        cache_dir = Path(tempfile.gettempdir()) / f"gh_cache_{os.getuid()}"
        cache_dir.mkdir(parents=True, exist_ok=True)
        env["XDG_CACHE_HOME"] = str(cache_dir)
    else:
        Path(env["XDG_CACHE_HOME"]).mkdir(parents=True, exist_ok=True)
    return env


class GraphQLRateLimitError(RuntimeError):
    """Raised when GitHub or GHES GraphQL quota is exhausted."""


def _is_graphql_rate_limit_error(msg: str) -> bool:
    lower = (msg or "").lower()
    return (
        "api rate limit" in lower
        or "rate_limited" in lower
        or "secondary rate limit" in lower
        or "graphql rate limit" in lower
    )


def run_gh_cli(
    gh_cli: str,
    gh_args: list[str],
    *,
    retries: int = 4,
    cwd: Path | None = None,
    timeout: float | None = None,
) -> str:
    cmd = [gh_cli, *gh_args]
    env = _gh_env()
    run_cwd = str(cwd) if cwd and cwd.exists() else tempfile.gettempdir()
    is_gql_call = "graphql" in gh_args
    last_err = ""
    for attempt in range(retries):
        try:
            proc = subprocess.run(
                cmd, capture_output=True, text=True, env=env, cwd=run_cwd, timeout=timeout
            )
        except subprocess.TimeoutExpired:
            # A call with a time limit is one the caller can do without. It is not tried again.
            raise RuntimeError(
                f"{gh_cli} command timed out after {timeout}s ({' '.join(gh_args[:4])})"
            ) from None
        out = proc.stdout.strip()
        if proc.returncode == 0 and not out.startswith("<!DOCTYPE html"):
            return proc.stdout
        last_err = proc.stderr.strip() or out[:300]
        if is_gql_call and _is_graphql_rate_limit_error(f"{last_err}\n{out[:600]}"):
            raise GraphQLRateLimitError(
                f"{gh_cli} GraphQL rate limit exceeded ({' '.join(gh_args[:4])}): {last_err}"
            )
        # Real `gh api graphql` exits 1 when the GraphQL payload holds `errors` (such as a
        # missing pull request), printing the JSON body on stdout. Return that JSON directly
        # so `gql()` can inspect `errors` without discarding stdout or retrying a permanent 404.
        if is_gql_call and out.startswith("{"):
            try:
                parsed_err = json.loads(out)
            except json.JSONDecodeError:
                parsed_err = None
            if isinstance(parsed_err, dict) and isinstance(parsed_err.get("errors"), list):
                return proc.stdout
        if is_gql_call and _says_pull_request_is_gone(last_err):
            break
        if attempt + 1 < retries:
            time.sleep(0.6 * (attempt + 1))
    raise RuntimeError(f"{gh_cli} command failed ({' '.join(gh_args[:4])}): {last_err}")


def gh_rest_json(
    gh_cli: str,
    endpoint: str,
    *,
    host: str = "github.com",
    retries: int = 2,
    timeout: float | None = None,
) -> Any:
    api_args = ["api"]
    if host and host.lower() != "github.com":
        api_args += ["--hostname", host]
    api_args.append(endpoint)
    raw = run_gh_cli(gh_cli, api_args, retries=retries, timeout=timeout)
    return json.loads(raw)


# The label a new project in a public repository starts with, and the line to add by hand.
DEFAULT_READY_LABEL = "ready-for-agent"
READY_LABELS_LINE = f'"ready_labels": ["{DEFAULT_READY_LABEL}"]'
REPO_VISIBILITY_TIMEOUT_SECONDS = 10.0


def normalized_label_names(cfg: dict[str, Any], key: str) -> list[str]:
    """One label-list setting as trimmed lower-case names, each once."""
    raw = cfg.get(key)
    if isinstance(raw, str):
        raw = [raw]
    if not isinstance(raw, (list, tuple)):
        return []
    names: list[str] = []
    for item in raw:
        name = str(item).strip().lower() if isinstance(item, str) else ""
        if name and name not in names:
            names.append(name)
    return names


def normalized_ready_labels(cfg: dict[str, Any]) -> list[str]:
    """The `ready_labels` setting as lower-case names, each once. Empty means "off"."""
    return normalized_label_names(cfg, "ready_labels")


def repo_visibility(
    remote: RemoteRepoInfo,
    gh_cli: str,
    *,
    timeout: float = REPO_VISIBILITY_TIMEOUT_SECONDS,
) -> str:
    """Ask the code host once whether the repository is public.

    Returns "public", "private" or "unknown". The question has a time limit and is not
    asked again when it fails. Callers treat "unknown" as public: the warning is printed,
    and a new project starts with a ready label.
    """
    if remote.host.lower() == "github.com" and remote.owner == "local":
        # The stand-in for a project that has no remote yet: there is nobody to ask.
        return "unknown"
    try:
        data = gh_rest_json(
            gh_cli,
            f"repos/{remote.owner}/{remote.name}",
            host=remote.host,
            retries=1,
            timeout=timeout,
        )
    except Exception:  # noqa: BLE001 - no answer of any kind is "unknown"
        return "unknown"
    private = data.get("private") if isinstance(data, dict) else None
    if private is True:
        return "private"
    if private is False:
        return "public"
    return "unknown"


def ready_labels_warning(visibility: str) -> str | None:
    """The one-line warning for a repository that is not known to be private."""
    if visibility == "private":
        return None
    lead = (
        "This repository is public"
        if visibility == "public"
        else "The code host did not say whether this repository is public, so it is treated "
        "as public,"
    )
    return (
        f"{lead} and ready_labels is empty: any open issue can be given to an agent. "
        f"To take only issues marked ready, add {READY_LABELS_LINE} to "
        f"{DEFAULT_CONFIG_REL.as_posix()}."
    )


def not_ready_note(count: int, ready_labels: list[str]) -> str:
    """One line: how many open issues wait for a ready label, and which label that is."""
    subject = "1 open issue is" if count == 1 else f"{count} open issues are"
    if len(ready_labels) == 1:
        how = f"the label: {ready_labels[0]}"
    else:
        how = f"one of the labels: {', '.join(ready_labels)}"
    return f"{subject} not marked ready. An issue becomes ready with {how}."


def gql(
    query: str,
    *,
    gh_cli: str = "gh",
    host: str = "github.com",
    **variables: Any,
) -> dict[str, Any]:
    api_args = ["api"]
    if host and host.lower() != "github.com":
        api_args += ["--hostname", host]
    api_args += ["graphql", "-f", f"query={query}"]
    for k, v in variables.items():
        if v is None:
            continue
        if isinstance(v, int):
            api_args += ["-F", f"{k}={v}"]
        else:
            api_args += ["-f", f"{k}={v}"]
    last_err = ""
    for attempt in range(4):
        raw = run_gh_cli(gh_cli, api_args, retries=2)
        try:
            data = json.loads(raw)
        except json.JSONDecodeError as exc:
            last_err = f"invalid JSON: {exc}"
            time.sleep(0.5 * (attempt + 1))
            continue
        if "errors" not in data:
            return data
        last_err = json.dumps(data["errors"])
        if _is_graphql_rate_limit_error(last_err):
            raise GraphQLRateLimitError(f"GraphQL rate limit exceeded: {last_err}")
        if _says_pull_request_is_gone(f"GraphQL failed: {last_err}"):
            raise RuntimeError(f"GraphQL failed: {last_err}")
        time.sleep(0.5 * (attempt + 1))
    raise RuntimeError(f"GraphQL failed: {last_err}")


_GENERIC_TITLE_RE = re.compile(r"^(?:Issue|PR)\s*#\d+\s*$", re.IGNORECASE)
_TIMESTAMP_TITLE_RE = re.compile(r"^\d{1,4}:\d{2}(?::\d{2})?Z?\b", re.IGNORECASE)


def _is_real_title(title: str | None) -> bool:
    cleaned = (title or "").strip()
    if not cleaned:
        return False
    if _GENERIC_TITLE_RE.match(cleaned) or _TIMESTAMP_TITLE_RE.match(cleaned):
        return False
    return True


def _view_only() -> bool:
    """True when the board is only looking at this project.

    The board sets COORD_VIEW_ONLY=1 for a project that has no swarm selected or is not set
    up. Nothing is then saved in the project's folder: no cache file, no CI failure record,
    no runtime folder, and nothing is fetched into its git folder.
    """
    return os.environ.get("COORD_VIEW_ONLY", "").strip() == "1"


def _gh_meta_cache_paths(repo_root: Path, *, ensure_dir: bool = False) -> tuple[Path, Path]:
    runtime_dir = (repo_root / DEFAULT_RUNTIME_REL).resolve()
    if ensure_dir and not _view_only():
        runtime_dir.mkdir(parents=True, exist_ok=True)
        gitignore = runtime_dir / ".gitignore"
        if not gitignore.exists():
            gitignore.write_text("*\n", encoding="utf-8")
    return runtime_dir / "gh_meta_cache.json", runtime_dir / "gh_meta_cache.lock"


DEFAULT_PRS_SNAPSHOT_TTL_SECONDS = 30
DEFAULT_PR_COMMIT_SETS_TTL_SECONDS = 60
DEFAULT_GRAPHQL_COOLDOWN_FALLBACK_SECONDS = 120
DEFAULT_GRAPHQL_MIN_REMAINING = 1000
DEFAULT_RATE_LIMIT_PROBE_TTL_SECONDS = 60


def _remote_cache_key(remote: RemoteRepoInfo) -> str:
    return f"{remote.host.lower()}/{remote.owner.lower()}/{remote.name.lower()}"


def _host_cache_slug(host: str) -> str:
    cleaned = re.sub(r"[^a-z0-9._-]+", "_", (host or "github.com").strip().lower()).strip("_.")
    return cleaned or "github.com"


def _is_inside_temp_dir(path: Path | None) -> bool:
    if path is None:
        return False
    try:
        rp = path.resolve()
    except OSError:
        return False
    candidates = [Path(tempfile.gettempdir()), Path("/tmp"), Path("/private/tmp")]
    for root in candidates:
        try:
            rr = root.resolve()
            if rp == rr or rr in rp.parents:
                return True
        except OSError:
            continue
    return False


def _shared_quota_cache_paths(
    host: str,
    *,
    repo_root: Path | None = None,
    ensure_dir: bool = False,
) -> tuple[Path, Path] | None:
    env_dir = os.environ.get("COORD_SHARED_CACHE_DIR")
    if env_dir is not None:
        stripped = env_dir.strip()
        if not stripped or stripped.lower() == "none":
            return None
        base_dir = Path(stripped).expanduser().resolve()
    else:
        # Without a repository there is no caller that owns the per-host cache, so
        # library-style calls (and unit tests) never read the developer's real home cache.
        if repo_root is None or _is_inside_temp_dir(repo_root):
            return None
        base_dir = (Path.home() / ".cache" / "swarm-coordinator").resolve()
    if ensure_dir:
        try:
            base_dir.mkdir(parents=True, exist_ok=True)
        except OSError:
            return None
    slug = _host_cache_slug(host)
    return base_dir / f"gh_quota_{slug}.json", base_dir / f"gh_quota_{slug}.lock"


def read_shared_quota_cache(host: str, *, repo_root: Path | None = None) -> dict[str, Any]:
    paths = _shared_quota_cache_paths(host, repo_root=repo_root, ensure_dir=False)
    empty: dict[str, Any] = {
        "host": (host or "github.com").lower(),
        "cooldown_until": None,
        "cooldown_reason": None,
        "remaining": None,
        "limit": None,
        "reset_at": None,
        "updated_at": None,
    }
    if paths is None:
        return empty
    cache_path, _ = paths
    if not cache_path.is_file():
        return empty
    try:
        raw = json.loads(cache_path.read_text(encoding="utf-8"))
        if not isinstance(raw, dict):
            return empty
        return {
            "host": str(raw.get("host") or empty["host"]),
            "cooldown_until": raw.get("cooldown_until"),
            "cooldown_reason": raw.get("cooldown_reason"),
            "remaining": raw.get("remaining"),
            "limit": raw.get("limit"),
            "reset_at": raw.get("reset_at"),
            "updated_at": raw.get("updated_at"),
        }
    except (OSError, ValueError, TypeError):
        return empty


def update_shared_quota_cache(
    host: str,
    *,
    repo_root: Path | None = None,
    cooldown_until: float | None = None,
    cooldown_reason: str | None = None,
    clear_cooldown: bool = False,
    remaining: int | None = None,
    limit: int | None = None,
    reset_at: float | None = None,
    updated_at: float | None = None,
) -> dict[str, Any]:
    paths = _shared_quota_cache_paths(host, repo_root=repo_root, ensure_dir=True)
    if paths is None:
        return read_shared_quota_cache(host, repo_root=repo_root)
    cache_path, lock_path = paths
    try:
        with lock_path.open("a+", encoding="utf-8") as lfh:
            fcntl.flock(lfh.fileno(), fcntl.LOCK_EX)
            try:
                cur = read_shared_quota_cache(host, repo_root=repo_root)
                if clear_cooldown:
                    cur["cooldown_until"] = None
                    cur["cooldown_reason"] = None
                else:
                    if cooldown_until is not None:
                        cur["cooldown_until"] = float(cooldown_until)
                    if cooldown_reason is not None:
                        cur["cooldown_reason"] = str(cooldown_reason)
                if remaining is not None:
                    cur["remaining"] = int(remaining)
                if limit is not None:
                    cur["limit"] = int(limit)
                if reset_at is not None:
                    cur["reset_at"] = float(reset_at)
                cur["updated_at"] = float(updated_at if updated_at is not None else time.time())
                tmp_path = cache_path.with_name(f".{cache_path.name}.tmp.{os.getpid()}")
                tmp_path.write_text(json.dumps(cur, indent=2) + "\n", encoding="utf-8")
                os.replace(tmp_path, cache_path)
                return cur
            finally:
                fcntl.flock(lfh.fileno(), fcntl.LOCK_UN)
    except OSError:
        return read_shared_quota_cache(host, repo_root=repo_root)


def _resolve_graphql_min_remaining(
    cfg: dict[str, Any] | None = None,
    *,
    limit: int | None = None,
) -> int:
    explicit = False
    raw: Any = os.environ.get("COORD_GRAPHQL_MIN_REMAINING")
    if raw is not None and str(raw).strip() != "":
        explicit = True
    elif isinstance(cfg, dict) and cfg.get("graphql_min_remaining") is not None:
        raw = cfg.get("graphql_min_remaining")
        explicit = True
    else:
        raw = DEFAULT_GRAPHQL_MIN_REMAINING
    try:
        floor = max(0, int(raw))
    except (TypeError, ValueError):
        floor = DEFAULT_GRAPHQL_MIN_REMAINING
        explicit = False
    if not explicit and isinstance(limit, int) and limit > 0 and limit < floor * 2:
        floor = min(floor, max(100, limit // 5))
    return floor


def read_gh_meta_cache(repo_root: Path) -> dict[str, Any]:
    cache_path, _ = _gh_meta_cache_paths(repo_root, ensure_dir=False)
    empty: dict[str, Any] = {
        "issues": {},
        "merged_prs": {},
        "open_prs": [],
        "open_prs_raw": [],
        "open_prs_raw_fetched_at": None,
        "open_prs_raw_remote": None,
        "open_prs_raw_warning": None,
        "pr_commit_sets": None,
        "pr_commit_sets_fetched_at": None,
        "pr_commit_sets_remote": None,
        "graphql_cooldown_until": None,
        "graphql_cooldown_reason": None,
        "graphql_remaining": None,
        "graphql_limit": None,
        "graphql_reset_at": None,
        "graphql_updated_at": None,
        "tombstones": {},
        "ready_for_review_events": {},
        "last_good_sync_utc": None,
        "sync_warning": None,
    }
    if not cache_path.is_file():
        return empty
    try:
        raw = json.loads(cache_path.read_text(encoding="utf-8"))
        if not isinstance(raw, dict):
            return empty
        return {
            "issues": dict(raw["issues"]) if isinstance(raw.get("issues"), dict) else {},
            "merged_prs": (
                dict(raw["merged_prs"]) if isinstance(raw.get("merged_prs"), dict) else {}
            ),
            "open_prs": list(raw["open_prs"]) if isinstance(raw.get("open_prs"), list) else [],
            "open_prs_raw": (
                list(raw["open_prs_raw"]) if isinstance(raw.get("open_prs_raw"), list) else []
            ),
            "open_prs_raw_fetched_at": raw.get("open_prs_raw_fetched_at"),
            "open_prs_raw_remote": raw.get("open_prs_raw_remote"),
            "open_prs_raw_warning": raw.get("open_prs_raw_warning"),
            "pr_commit_sets": (
                dict(raw["pr_commit_sets"]) if isinstance(raw.get("pr_commit_sets"), dict) else None
            ),
            "pr_commit_sets_fetched_at": raw.get("pr_commit_sets_fetched_at"),
            "pr_commit_sets_remote": raw.get("pr_commit_sets_remote"),
            "graphql_cooldown_until": raw.get("graphql_cooldown_until"),
            "graphql_cooldown_reason": raw.get("graphql_cooldown_reason"),
            "graphql_remaining": raw.get("graphql_remaining"),
            "graphql_limit": raw.get("graphql_limit"),
            "graphql_reset_at": raw.get("graphql_reset_at"),
            "graphql_updated_at": raw.get("graphql_updated_at"),
            "tombstones": (
                dict(raw["tombstones"]) if isinstance(raw.get("tombstones"), dict) else {}
            ),
            "ready_for_review_events": (
                dict(raw["ready_for_review_events"])
                if isinstance(raw.get("ready_for_review_events"), dict)
                else {}
            ),
            "last_good_sync_utc": raw.get("last_good_sync_utc"),
            "sync_warning": raw.get("sync_warning"),
        }
    except (OSError, ValueError, TypeError):
        return empty


def update_gh_meta_cache(
    repo_root: Path,
    *,
    issues: dict[str, dict[str, Any]] | None = None,
    merged_prs: dict[str, dict[str, Any]] | None = None,
    open_prs: list[dict[str, Any]] | None = None,
    open_prs_raw: list[dict[str, Any]] | None = None,
    open_prs_raw_fetched_at: float | None = None,
    open_prs_raw_remote: str | None = None,
    open_prs_raw_warning: str | None = None,
    update_open_prs_raw_warning: bool = False,
    pr_commit_sets: dict[str, Any] | None = None,
    pr_commit_sets_fetched_at: float | None = None,
    pr_commit_sets_remote: str | None = None,
    graphql_cooldown_until: float | None = None,
    graphql_cooldown_reason: str | None = None,
    graphql_remaining: int | None = None,
    graphql_limit: int | None = None,
    graphql_reset_at: float | None = None,
    graphql_updated_at: float | None = None,
    clear_graphql_cooldown: bool = False,
    tombstones: dict[str, dict[str, Any]] | None = None,
    ready_for_review_events: dict[str, dict[str, Any]] | None = None,
    sync_ok: bool | None = None,
    sync_warning: str | None = None,
    clear_warning: bool = False,
) -> dict[str, Any]:
    if _view_only():
        return read_gh_meta_cache(repo_root)
    plugin_checkout_root = SCRIPT_DIR.parents[2].resolve()
    if (
        repo_root.resolve() == plugin_checkout_root
        and not (repo_root / ".agents" / "coordinator").exists()
    ):
        return read_gh_meta_cache(repo_root)

    cache_path, lock_path = _gh_meta_cache_paths(repo_root, ensure_dir=True)
    with lock_path.open("a+", encoding="utf-8") as lfh:
        fcntl.flock(lfh.fileno(), fcntl.LOCK_EX)
        try:
            cur = read_gh_meta_cache(repo_root)
            if issues:
                merged_issues = dict(cur["issues"])
                for k, inc in issues.items():
                    if not isinstance(inc, dict):
                        continue
                    ks = str(k)
                    prev = merged_issues.get(ks)
                    next_row = dict(prev) if isinstance(prev, dict) else {}
                    next_row.update(inc)
                    if (
                        isinstance(prev, dict)
                        and _is_real_title(str(prev.get("title") or ""))
                        and not _is_real_title(str(inc.get("title") or ""))
                    ):
                        next_row["title"] = prev["title"]
                    merged_issues[ks] = next_row
                cur["issues"] = merged_issues

            if merged_prs:
                next_mprs = dict(cur["merged_prs"])
                for k, mp in merged_prs.items():
                    if isinstance(mp, dict):
                        next_mprs[str(k)] = dict(mp)
                cur["merged_prs"] = next_mprs

            if open_prs is not None:
                cur["open_prs"] = list(open_prs)

            if open_prs_raw is not None:
                cur["open_prs_raw"] = list(open_prs_raw)
            if open_prs_raw_fetched_at is not None:
                cur["open_prs_raw_fetched_at"] = float(open_prs_raw_fetched_at)
            if open_prs_raw_remote is not None:
                cur["open_prs_raw_remote"] = str(open_prs_raw_remote)
            if update_open_prs_raw_warning:
                cur["open_prs_raw_warning"] = open_prs_raw_warning

            if pr_commit_sets is not None:
                cur["pr_commit_sets"] = dict(pr_commit_sets)
            if pr_commit_sets_fetched_at is not None:
                cur["pr_commit_sets_fetched_at"] = float(pr_commit_sets_fetched_at)
            if pr_commit_sets_remote is not None:
                cur["pr_commit_sets_remote"] = str(pr_commit_sets_remote)

            if clear_graphql_cooldown:
                cur["graphql_cooldown_until"] = None
                cur["graphql_cooldown_reason"] = None
            else:
                if graphql_cooldown_until is not None:
                    cur["graphql_cooldown_until"] = float(graphql_cooldown_until)
                if graphql_cooldown_reason is not None:
                    cur["graphql_cooldown_reason"] = str(graphql_cooldown_reason)
            if graphql_remaining is not None:
                cur["graphql_remaining"] = int(graphql_remaining)
            if graphql_limit is not None:
                cur["graphql_limit"] = int(graphql_limit)
            if graphql_reset_at is not None:
                cur["graphql_reset_at"] = float(graphql_reset_at)
            if graphql_updated_at is not None:
                cur["graphql_updated_at"] = float(graphql_updated_at)

            if tombstones:
                next_tombs = dict(cur["tombstones"])
                for k, tb in tombstones.items():
                    if isinstance(tb, dict):
                        next_tombs[str(k)] = dict(tb)
                cur["tombstones"] = next_tombs

            if ready_for_review_events:
                next_ready = dict(cur["ready_for_review_events"])
                for k, ev in ready_for_review_events.items():
                    if isinstance(ev, dict):
                        next_ready[str(k)] = dict(ev)
                cur["ready_for_review_events"] = next_ready

            if sync_ok:
                cur["last_good_sync_utc"] = _utc_now().strftime("%Y-%m-%dT%H:%M:%SZ")
            if clear_warning:
                cur["sync_warning"] = None
            elif sync_warning is not None:
                cur["sync_warning"] = sync_warning

            tmp_path = cache_path.with_name(f".gh_meta_cache.json.tmp.{os.getpid()}")
            tmp_path.write_text(json.dumps(cur, indent=2) + "\n", encoding="utf-8")
            os.replace(tmp_path, cache_path)
            return cur
        finally:
            fcntl.flock(lfh.fileno(), fcntl.LOCK_UN)


def _coerce_epoch_float(raw_val: Any) -> float:
    if isinstance(raw_val, (int, float)):
        return float(raw_val)
    if isinstance(raw_val, str) and raw_val.strip():
        try:
            return float(raw_val)
        except ValueError:
            dt = parse_iso_timestamp(raw_val)
            if dt is not None:
                return dt.timestamp()
    return 0.0


def _get_graphql_cooldown_state(
    repo_root: Path | None,
    *,
    host: str = "github.com",
    now_ts: float | None = None,
) -> dict[str, Any]:
    now = time.time() if now_ts is None else float(now_ts)
    candidates: list[dict[str, Any]] = []
    if repo_root is not None:
        repo_meta = read_gh_meta_cache(repo_root)
        candidates.append(
            {
                "until": _coerce_epoch_float(repo_meta.get("graphql_cooldown_until")),
                "reason": str(repo_meta.get("graphql_cooldown_reason") or "rate_limit"),
                "remaining": repo_meta.get("graphql_remaining"),
                "limit": repo_meta.get("graphql_limit"),
                "reset_at": _coerce_epoch_float(repo_meta.get("graphql_reset_at")),
                "updated_at": _coerce_epoch_float(repo_meta.get("graphql_updated_at")),
            }
        )
    shared = read_shared_quota_cache(host, repo_root=repo_root)
    candidates.append(
        {
            "until": _coerce_epoch_float(shared.get("cooldown_until")),
            "reason": str(shared.get("cooldown_reason") or "rate_limit"),
            "remaining": shared.get("remaining"),
            "limit": shared.get("limit"),
            "reset_at": _coerce_epoch_float(shared.get("reset_at")),
            "updated_at": _coerce_epoch_float(shared.get("updated_at")),
        }
    )

    active_candidates = [c for c in candidates if c["until"] > now]
    if active_candidates:
        best = max(active_candidates, key=lambda c: c["until"])
        return {
            "active": True,
            "until": best["until"],
            "reason": best["reason"],
            "remaining": best["remaining"],
            "limit": best["limit"],
            "reset_at": best["reset_at"] or best["until"],
            "updated_at": best["updated_at"],
        }

    freshest = max(candidates, key=lambda c: c["updated_at"])
    sample_expired = (freshest["until"] > 0 and freshest["until"] <= now) or (
        freshest["reset_at"] > 0 and freshest["reset_at"] <= now
    )
    return {
        "active": False,
        "until": 0.0,
        "reason": "",
        "remaining": freshest["remaining"],
        "limit": freshest["limit"],
        "reset_at": freshest["reset_at"],
        "updated_at": freshest["updated_at"],
        "sample_expired": sample_expired,
    }


def _get_graphql_cooldown_until(repo_root: Path | None, *, host: str = "github.com") -> float:
    return float(_get_graphql_cooldown_state(repo_root, host=host)["until"])


def _is_graphql_cooldown_active(
    repo_root: Path | None,
    *,
    host: str = "github.com",
    now_ts: float | None = None,
) -> bool:
    return bool(_get_graphql_cooldown_state(repo_root, host=host, now_ts=now_ts)["active"])


def _format_graphql_fallback_warning(
    state: dict[str, Any],
    *,
    now_ts: float | None = None,
) -> str:
    now = time.time() if now_ts is None else float(now_ts)
    until = float(state.get("until") or 0.0)
    reason = str(state.get("reason") or "rate_limit")
    remaining = state.get("remaining")
    limit = state.get("limit")

    eta_suffix = ""
    if until > now:
        reset_dt = datetime.fromtimestamp(until, tz=UTC)
        rem_sec = max(1, int(round(until - now)))
        if rem_sec >= 90:
            eta_human = f"{(rem_sec + 59) // 60}m"
        else:
            eta_human = f"{rem_sec}s"
        eta_suffix = f" until {reset_dt.strftime('%H:%M UTC')} (resets in {eta_human})"

    if reason == "low_budget" and isinstance(remaining, int):
        lim_str = f"/{limit}" if isinstance(limit, int) and limit > 0 else ""
        return f"GraphQL paused at {remaining}{lim_str} remaining — live via REST{eta_suffix}"
    return f"GraphQL rate limit cooldown active — live via REST{eta_suffix}"


def _merge_board_warnings(*warnings: str | None) -> str | None:
    parts: list[str] = []
    seen_norm: set[str] = set()
    has_gql_fallback = False
    for raw in warnings:
        if not raw:
            continue
        for seg in str(raw).split(";"):
            cleaned = seg.strip()
            if not cleaned:
                continue
            low = cleaned.lower()
            is_gql_seg = any(
                k in low
                for k in (
                    "graphql rate limit",
                    "graphql budget low",
                    "graphql paused",
                    "using rest fallback",
                    "live via rest",
                    "served open prs via rest fallback",
                    "served open issues via rest fallback",
                    "skipped projects v2 board fetch",
                )
            )
            if is_gql_seg:
                if has_gql_fallback:
                    # Prefer the richer message containing a reset ETA if we see one later.
                    if "resets in" in low:
                        for idx, existing in enumerate(parts):
                            ex_low = existing.lower()
                            if (
                                "graphql rate limit" in ex_low
                                or "graphql budget low" in ex_low
                                or "graphql paused" in ex_low
                            ) and "resets in" not in ex_low:
                                parts[idx] = cleaned
                                break
                    continue
                has_gql_fallback = True
            if low in seen_norm:
                continue
            seen_norm.add(low)
            parts.append(cleaned)
    return "; ".join(parts) if parts else None


def _persist_graphql_quota_state(
    repo_root: Path | None,
    *,
    host: str,
    cooldown_until: float | None = None,
    cooldown_reason: str | None = None,
    clear_cooldown: bool = False,
    remaining: int | None = None,
    limit: int | None = None,
    reset_at: float | None = None,
    now_ts: float | None = None,
) -> None:
    now = time.time() if now_ts is None else float(now_ts)
    update_shared_quota_cache(
        host,
        repo_root=repo_root,
        cooldown_until=cooldown_until,
        cooldown_reason=cooldown_reason,
        clear_cooldown=clear_cooldown,
        remaining=remaining,
        limit=limit,
        reset_at=reset_at,
        updated_at=now,
    )
    if repo_root is not None:
        update_gh_meta_cache(
            repo_root,
            graphql_cooldown_until=cooldown_until,
            graphql_cooldown_reason=cooldown_reason,
            clear_graphql_cooldown=clear_cooldown,
            graphql_remaining=remaining,
            graphql_limit=limit,
            graphql_reset_at=reset_at,
            graphql_updated_at=now,
        )


def _record_graphql_cooldown(
    repo_root: Path | None,
    remote: RemoteRepoInfo,
    *,
    gh_cli: str,
    reason: str = "rate_limit",
    now_ts: float | None = None,
) -> dict[str, Any]:
    now = time.time() if now_ts is None else float(now_ts)
    cooldown_until = now + DEFAULT_GRAPHQL_COOLDOWN_FALLBACK_SECONDS
    remaining: int | None = 0 if reason == "rate_limit" else None
    limit: int | None = None
    try:
        rl = gh_rest_json(gh_cli, "rate_limit", host=remote.host)
        if isinstance(rl, dict):
            resources = rl.get("resources")
            gql_res = resources.get("graphql") if isinstance(resources, dict) else None
            if isinstance(gql_res, dict):
                reset = gql_res.get("reset")
                if isinstance(reset, (int, float)) and float(reset) > now:
                    cooldown_until = min(float(reset), now + 3700.0)
                if isinstance(gql_res.get("remaining"), int):
                    remaining = int(gql_res["remaining"])
                if isinstance(gql_res.get("limit"), int):
                    limit = int(gql_res["limit"])
    except Exception:
        pass
    _persist_graphql_quota_state(
        repo_root,
        host=remote.host,
        cooldown_until=cooldown_until,
        cooldown_reason=reason,
        remaining=remaining,
        limit=limit,
        reset_at=cooldown_until,
        now_ts=now,
    )
    return {
        "active": True,
        "until": cooldown_until,
        "reason": reason,
        "remaining": remaining,
        "limit": limit,
        "reset_at": cooldown_until,
        "updated_at": now,
    }


def _observe_graphql_rate_limit(
    resp: Any,
    *,
    host: str,
    repo_root: Path | None = None,
    min_remaining: int | None = None,
    now_ts: float | None = None,
) -> dict[str, Any] | None:
    if not isinstance(resp, dict):
        return None
    data = resp.get("data")
    rl = data.get("rateLimit") if isinstance(data, dict) else None
    if not isinstance(rl, dict):
        return None
    rem_raw = rl.get("remaining")
    if not isinstance(rem_raw, int):
        return None
    now = time.time() if now_ts is None else float(now_ts)
    lim_raw = rl.get("limit")
    limit = int(lim_raw) if isinstance(lim_raw, int) else None
    reset_ts = _coerce_epoch_float(rl.get("resetAt"))
    if reset_ts <= now:
        reset_ts = now + DEFAULT_GRAPHQL_COOLDOWN_FALLBACK_SECONDS
    else:
        reset_ts = min(reset_ts, now + 3700.0)
    floor = (
        int(min_remaining)
        if min_remaining is not None
        else _resolve_graphql_min_remaining(None, limit=limit)
    )
    if rem_raw < floor:
        reason = "rate_limit" if rem_raw <= 0 else "low_budget"
        _persist_graphql_quota_state(
            repo_root,
            host=host,
            cooldown_until=reset_ts,
            cooldown_reason=reason,
            remaining=rem_raw,
            limit=limit,
            reset_at=reset_ts,
            now_ts=now,
        )
        return {
            "active": True,
            "until": reset_ts,
            "reason": reason,
            "remaining": rem_raw,
            "limit": limit,
            "reset_at": reset_ts,
            "updated_at": now,
        }
    _persist_graphql_quota_state(
        repo_root,
        host=host,
        clear_cooldown=True,
        remaining=rem_raw,
        limit=limit,
        reset_at=reset_ts,
        now_ts=now,
    )
    return {
        "active": False,
        "until": 0.0,
        "reason": "",
        "remaining": rem_raw,
        "limit": limit,
        "reset_at": reset_ts,
        "updated_at": now,
    }


def _probe_graphql_budget_if_needed(
    repo_root: Path | None,
    remote: RemoteRepoInfo,
    *,
    gh_cli: str,
    min_remaining: int | None = None,
    now_ts: float | None = None,
) -> dict[str, Any]:
    now = time.time() if now_ts is None else float(now_ts)
    state = _get_graphql_cooldown_state(repo_root, host=remote.host, now_ts=now)
    if state["active"]:
        return state

    # Check if we already have a fresh sample (<60s old) from the current quota window.
    updated_at = float(state.get("updated_at") or 0.0)
    if (
        not state.get("sample_expired")
        and updated_at > 0
        and (now - updated_at) <= DEFAULT_RATE_LIMIT_PROBE_TTL_SECONDS
    ):
        rem = state.get("remaining")
        lim = state.get("limit")
        if isinstance(rem, int):
            floor = (
                int(min_remaining)
                if min_remaining is not None
                else _resolve_graphql_min_remaining(
                    None, limit=lim if isinstance(lim, int) else None
                )
            )
            if rem < floor:
                reset_ts = float(state.get("reset_at") or 0.0)
                if reset_ts <= now:
                    reset_ts = now + DEFAULT_GRAPHQL_COOLDOWN_FALLBACK_SECONDS
                reason = "rate_limit" if rem <= 0 else "low_budget"
                _persist_graphql_quota_state(
                    repo_root,
                    host=remote.host,
                    cooldown_until=reset_ts,
                    cooldown_reason=reason,
                    remaining=rem,
                    limit=lim if isinstance(lim, int) else None,
                    reset_at=reset_ts,
                    now_ts=now,
                )
                return {
                    "active": True,
                    "until": reset_ts,
                    "reason": reason,
                    "remaining": rem,
                    "limit": lim,
                    "reset_at": reset_ts,
                    "updated_at": now,
                }
        return state

    # Free REST /rate_limit probe (counts 0 against REST & 0 against GraphQL) when sample is stale.
    if repo_root is None:
        return state
    try:
        rl = gh_rest_json(gh_cli, "rate_limit", host=remote.host)
        if not isinstance(rl, dict):
            return state
        resources = rl.get("resources")
        gql_res = resources.get("graphql") if isinstance(resources, dict) else None
        if not isinstance(gql_res, dict) or not isinstance(gql_res.get("remaining"), int):
            return state
        rem = int(gql_res["remaining"])
        lim = int(gql_res["limit"]) if isinstance(gql_res.get("limit"), int) else None
        reset_raw = gql_res.get("reset")
        reset_ts = (
            min(float(reset_raw), now + 3700.0)
            if isinstance(reset_raw, (int, float)) and float(reset_raw) > now
            else now + DEFAULT_GRAPHQL_COOLDOWN_FALLBACK_SECONDS
        )
        floor = (
            int(min_remaining)
            if min_remaining is not None
            else _resolve_graphql_min_remaining(None, limit=lim)
        )
        if rem < floor:
            reason = "rate_limit" if rem <= 0 else "low_budget"
            _persist_graphql_quota_state(
                repo_root,
                host=remote.host,
                cooldown_until=reset_ts,
                cooldown_reason=reason,
                remaining=rem,
                limit=lim,
                reset_at=reset_ts,
                now_ts=now,
            )
            return {
                "active": True,
                "until": reset_ts,
                "reason": reason,
                "remaining": rem,
                "limit": lim,
                "reset_at": reset_ts,
                "updated_at": now,
            }
        _persist_graphql_quota_state(
            repo_root,
            host=remote.host,
            clear_cooldown=True,
            remaining=rem,
            limit=lim,
            reset_at=reset_ts,
            now_ts=now,
        )
        return {
            "active": False,
            "until": 0.0,
            "reason": "",
            "remaining": rem,
            "limit": lim,
            "reset_at": reset_ts,
            "updated_at": now,
        }
    except Exception:
        return state


def estimate_graphql_query_cost(query: str) -> int:
    """Estimate GitHub GraphQL static point cost: round(sum(max_nested_requests) / 100)."""
    # Strip GraphQL comments before parsing brace hierarchy.
    cleaned = "\n".join(line.split("#", 1)[0] for line in query.splitlines())
    total_requests = 0
    stack: list[int] = [1]
    i = 0
    n = len(cleaned)
    while i < n:
        ch = cleaned[i]
        if ch == "{":
            # Look backward for the nearest field signature preceding this '{'.
            prefix = cleaned[:i].rstrip()
            # Extract trailing (...) argument list if present right before '{'.
            limit_val: int | None = None
            if prefix.endswith(")"):
                depth = 0
                j = len(prefix) - 1
                while j >= 0:
                    if prefix[j] == ")":
                        depth += 1
                    elif prefix[j] == "(":
                        depth -= 1
                        if depth == 0:
                            break
                    j -= 1
                if j >= 0:
                    arg_str = prefix[j + 1 : -1]
                    m_lim = re.search(r"\b(?:first|last)\s*:\s*(\d+)\b", arg_str)
                    if m_lim:
                        limit_val = int(m_lim.group(1))
            parent_mult = stack[-1]
            if limit_val is not None:
                total_requests += parent_mult
                stack.append(parent_mult * limit_val)
            else:
                stack.append(parent_mult)
        elif ch == "}":
            if len(stack) > 1:
                stack.pop()
        i += 1
    if total_requests <= 0:
        return 1
    return max(1, int(round(total_requests / 100.0)))


def _nit_tracker_numbers(config: dict[str, Any]) -> set[int]:
    nums: set[int] = set()
    nit_map = config.get("nit_collector_issues")
    if isinstance(nit_map, dict):
        for val in nit_map.values():
            if isinstance(val, int) and val > 0:
                nums.add(val)
    extra = config.get("tracker_issue_numbers")
    if isinstance(extra, list):
        for val in extra:
            if isinstance(val, int) and val > 0:
                nums.add(val)
    return nums


def _is_bot_login(
    login: str,
    bot_logins: set[str],
    *,
    author_type: str = "",
    head_branch: str = "",
) -> bool:
    if author_type and author_type.strip().lower() == "bot":
        return True
    if head_branch:
        norm_branch = head_branch.strip().lower()
        if norm_branch.startswith(("dependabot/", "renovate/", "snyk-fix-", "snyk-upgrade-")):
            return True
    if not login:
        return False
    norm_login = login.strip().lower()
    bare_login = norm_login.removeprefix("app/").removesuffix("[bot]")
    norm_bots = {b.strip().lower() for b in bot_logins if b} | {
        b.strip().lower().removeprefix("app/").removesuffix("[bot]") for b in bot_logins if b
    }
    return (
        login in bot_logins
        or norm_login in norm_bots
        or (bool(bare_login) and bare_login in norm_bots)
        or norm_login.endswith("[bot]")
        or norm_login.startswith("app/")
    )


def extract_pr_issue_refs(
    title: str,
    body: str,
    branch: str,
    nit_tracker_numbers: set[int] | None = None,
) -> tuple[set[int], set[int]]:
    """Return (closing_refs, closing_or_related_or_branch_refs)."""
    skip_nums = nit_tracker_numbers or set()
    text = f"{title}\n{body}"
    closing: set[int] = set()
    related: set[int] = set()
    for m in re.finditer(r"(?i)\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#(\d+)\b", text):
        closing.add(int(m.group(1)))
    for m in re.finditer(r"(?i)\b(?:part\s+of|refs?|addresses)\s+#(\d+)\b", text):
        num = int(m.group(1))
        if num not in skip_nums:
            related.add(num)
    for m in re.finditer(r"\(#(\d+(?:\s*,\s*#\d+)*)\)", title):
        for n_str in re.findall(r"#(\d+)", m.group(1)):
            num = int(n_str)
            if num not in skip_nums:
                related.add(num)
    m_branch = re.match(r"^(?:feat|fix|chore|refactor|test|docs)/(\d+)(?:[-/]|$)", branch)
    if m_branch:
        num = int(m_branch.group(1))
        if num not in skip_nums:
            related.add(num)
    return closing, closing | related


def extract_text_blockers(body: str) -> set[int]:
    """Parse '## Blocked by' sections and inline 'Blocked by/on #N' lines."""
    if not body:
        return set()
    nums: set[int] = set()
    m = re.search(r"(?ims)^##\s+Blocked\s+by\s*$\s*(.+?)(?=^##\s+|\Z)", body)
    if m and not re.search(r"(?i)\bnone\b", m.group(1)):
        nums.update(int(x) for x in re.findall(r"#(\d+)", m.group(1)))
    for m_inline in re.finditer(
        r"(?im)(?:^|\b)blocked\s+(?:by|on)\s*:?\s*((?:#\d+(?:\s*(?:,|and|\+|/)\s*)?)+)",
        body,
    ):
        nums.update(int(x) for x in re.findall(r"#(\d+)", m_inline.group(1)))
    return nums


_BOARD_MAP_FIELD_QUERY = (
    "query($p:ID!){ rateLimit{limit remaining resetAt}"
    ' node(id:$p){ ... on ProjectV2 { field(name:"Status"){'
    " ... on ProjectV2SingleSelectField { id options{id name} } } } } }"
)

_SYNC_BOARD_OPEN_PRS_QUERY = (
    "query($o:String!,$r:String!){ rateLimit{limit remaining resetAt}"
    " repository(owner:$o,name:$r){"
    " pullRequests(states:[OPEN],first:100){"
    " nodes{ number title body headRefName isDraft } } } }"
)

_BOARD_MAP_ITEMS_QUERY_LITE = (
    "query($p:ID!,$after:String){ rateLimit{limit remaining resetAt}"
    " node(id:$p){ ... on ProjectV2 { items(first:100, after:$after){"
    " pageInfo{hasNextPage endCursor} nodes{ id"
    ' fieldValueByName(name:"Status"){'
    " ... on ProjectV2ItemFieldSingleSelectValue { name } }"
    " content{ ... on Issue { number state } } } } } } }"
)

_BOARD_MAP_ITEMS_QUERY_FULL = (
    "query($p:ID!,$after:String){ rateLimit{limit remaining resetAt}"
    " node(id:$p){ ... on ProjectV2 { items(first:100, after:$after){"
    " pageInfo{hasNextPage endCursor} nodes{ id"
    ' fieldValueByName(name:"Status"){'
    " ... on ProjectV2ItemFieldSingleSelectValue { name } }"
    " content{ ... on Issue { number state title body"
    " blockedBy(first:15){nodes{number state}}"
    " closedByPullRequestsReferences(first:5, includeClosedPrs:false){"
    " nodes{ number state } } } } } } } } }"
)


def fetch_board_map(
    project_id: str | None,
    *,
    gh_cli: str = "gh",
    host: str = "github.com",
    include_relations: bool = False,
    repo_root: Path | None = None,
    min_remaining: int | None = None,
    remote: RemoteRepoInfo | None = None,
) -> tuple[str, dict[str, str], dict[int, dict[str, Any]]]:
    if not project_id:
        return "", {}, {}

    # Callers that pass `remote` get the budget check here; a paused budget raises
    # GraphQLRateLimitError before any GraphQL point is spent.
    if remote is not None:
        budget_state = _probe_graphql_budget_if_needed(
            repo_root, remote, gh_cli=gh_cli, min_remaining=min_remaining
        )
        if budget_state["active"]:
            raise GraphQLRateLimitError(_format_graphql_fallback_warning(budget_state))

    field_resp = gql(
        _BOARD_MAP_FIELD_QUERY,
        gh_cli=gh_cli,
        host=host,
        p=project_id,
    )
    _observe_graphql_rate_limit(
        field_resp, host=host, repo_root=repo_root, min_remaining=min_remaining
    )
    field = field_resp["data"]["node"]["field"]
    options = {o["name"]: o["id"] for o in field["options"]}

    query = _BOARD_MAP_ITEMS_QUERY_FULL if include_relations else _BOARD_MAP_ITEMS_QUERY_LITE
    by_num: dict[int, dict[str, Any]] = {}
    cursor: str | None = None
    while True:
        resp = gql(
            query,
            gh_cli=gh_cli,
            host=host,
            p=project_id,
            after=cursor,
        )
        _observe_graphql_rate_limit(
            resp, host=host, repo_root=repo_root, min_remaining=min_remaining
        )
        d = resp["data"]["node"]["items"]
        for node in d["nodes"]:
            content = node.get("content")
            if content and "number" in content:
                by_num[content["number"]] = {
                    "item_id": node["id"],
                    "status": (node.get("fieldValueByName") or {}).get("name"),
                    "content": content,
                }
        if not d["pageInfo"]["hasNextPage"]:
            break
        cursor = d["pageInfo"]["endCursor"]
    return field["id"], options, by_num


def detect_default_branch(repo_root: Path) -> str:
    proc = subprocess.run(
        ["git", "-C", str(repo_root), "symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode == 0 and "/" in proc.stdout.strip():
        return proc.stdout.strip().split("/", 1)[1]
    return "main"


def _runtime_context(
    args: argparse.Namespace,
) -> tuple[Path, dict[str, Any], RemoteRepoInfo, str, str | None]:
    raw_dir = getattr(args, "sub_repo_dir", None) or getattr(args, "repo_dir", None)
    repo_root = discover_repo_root(Path(raw_dir).resolve() if raw_dir else None)
    explicit_cfg = getattr(args, "sub_config_file", None) or getattr(args, "config_file", None)
    cfg = load_coordinator_config(repo_root, explicit_cfg)
    raw_repo = getattr(args, "sub_repo", None) or getattr(args, "repo", None)
    remote = discover_remote_repo(repo_root, raw_repo)
    gh_cli = resolve_gh_cli(getattr(args, "gh_cli", None), cfg)
    project_id = getattr(args, "project_id", None) or cfg.get("project_id") or None
    return repo_root, cfg, remote, gh_cli, project_id


def cmd_init(args: argparse.Namespace) -> int:
    # The project to set up: `init --repo <folder>` or `--repo-dir <folder>`, before or
    # after the subcommand. With neither, the current folder. The two may be given
    # together only when they name the same folder.
    sub_dir = getattr(args, "sub_repo_dir", None)
    raw_dir = sub_dir if sub_dir is not None else getattr(args, "repo_dir", None)
    for option, value in (("--repo", args.repo), ("--repo-dir", raw_dir)):
        if value is not None and not str(value).strip():
            # An empty value must not fall back to the current folder.
            print(f"init: {option} was given an empty folder name.", file=sys.stderr)
            return 2
    by_repo = Path(args.repo).resolve() if args.repo else None
    by_repo_dir = Path(raw_dir).resolve() if raw_dir else None
    for folder in (by_repo, by_repo_dir):
        if folder is not None and folder.exists() and not folder.is_dir():
            print(f"init: not a folder: {folder}", file=sys.stderr)
            return 2
    if by_repo is not None and by_repo_dir is not None and by_repo != by_repo_dir:
        print(
            "init: --repo and --repo-dir name different folders "
            f"({by_repo} and {by_repo_dir}). Pass one of them.",
            file=sys.stderr,
        )
        return 2
    repo_root = discover_repo_root(by_repo or by_repo_dir)
    coord_dir = repo_root / ".agents" / "coordinator"
    runtime_dir = repo_root / DEFAULT_RUNTIME_REL
    coord_dir.mkdir(parents=True, exist_ok=True)
    runtime_dir.mkdir(parents=True, exist_ok=True)

    created: list[str] = []
    skipped: list[str] = []

    coord_gitignore = coord_dir / ".gitignore"
    required_ignores = ("coordinator.local.json", "runtime/", "nit-backlog.md")
    desired_coord_ignore = "\n".join(required_ignores) + "\n"
    if args.force or not coord_gitignore.exists():
        coord_gitignore.write_text(desired_coord_ignore, encoding="utf-8")
        created.append(coord_gitignore.relative_to(repo_root).as_posix())
    else:
        existing_ignore = coord_gitignore.read_text(encoding="utf-8", errors="replace")
        existing_lines = {ln.strip() for ln in existing_ignore.splitlines() if ln.strip()}
        missing_ignores = [item for item in required_ignores if item not in existing_lines]
        if missing_ignores:
            suffix = "" if existing_ignore.endswith("\n") or not existing_ignore else "\n"
            coord_gitignore.write_text(
                f"{existing_ignore}{suffix}" + "\n".join(missing_ignores) + "\n",
                encoding="utf-8",
            )
            created.append(coord_gitignore.relative_to(repo_root).as_posix())

    runtime_gitignore = runtime_dir / ".gitignore"
    if args.force or not runtime_gitignore.exists():
        runtime_gitignore.write_text("*\n", encoding="utf-8")
        created.append(runtime_gitignore.relative_to(repo_root).as_posix())

    if getattr(args, "local_tickets", False):
        tickets_dir = repo_root / DEFAULT_TICKETS_REL
        if not tickets_dir.exists():
            tickets_dir.mkdir(parents=True, exist_ok=True)
            created.append(tickets_dir.relative_to(repo_root).as_posix())

    cfg_path = repo_root / DEFAULT_CONFIG_REL
    remote = discover_remote_repo(repo_root)
    # A project that already has its config file was set up earlier. `ready_labels` is
    # never changed there, not even by --force, which rewrites the rest of the file.
    set_up_earlier = cfg_path.exists()
    kept_ready_labels: Any = []
    if set_up_earlier and args.force:
        try:
            old_cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            old_cfg = None
        if isinstance(old_cfg, dict) and "ready_labels" in old_cfg:
            kept_ready_labels = old_cfg["ready_labels"]
    visibility: str | None = None
    ready_labels_set = False
    starter_cfg: dict[str, Any] | None = None
    if args.force or not cfg_path.exists():
        template_cfg_path = TEMPLATES_DIR / "coordinator.example.json"
        if template_cfg_path.is_file():
            starter_cfg = json.loads(template_cfg_path.read_text(encoding="utf-8"))
        else:
            starter_cfg = json.loads(json.dumps(DEFAULT_CONFIG))
        starter_cfg["gate_command"] = detect_default_gate_command(repo_root)
        starter_cfg["base_branch"] = detect_default_branch(repo_root)
        if set_up_earlier:
            starter_cfg["ready_labels"] = kept_ready_labels
        else:
            # A new project: on a public repository anyone can file an issue, so only
            # issues that carry the ready label are dispatched. No answer counts as public.
            # The machine's own file may name the code host command to use.
            local_layer = _read_config_layer(resolve_local_config_path(repo_root))
            visibility = repo_visibility(
                remote,
                resolve_gh_cli(getattr(args, "gh_cli", None), {**starter_cfg, **local_layer}),
            )
            ready_labels_set = visibility != "private"
            starter_cfg["ready_labels"] = [DEFAULT_READY_LABEL] if ready_labels_set else []
        cfg_path.write_text(json.dumps(starter_cfg, indent=2) + "\n", encoding="utf-8")
        created.append(cfg_path.relative_to(repo_root).as_posix())
    else:
        skipped.append(cfg_path.relative_to(repo_root).as_posix())

    pitfalls_path = repo_root / DEFAULT_PITFALLS_REL
    if args.force or not pitfalls_path.exists():
        starter_md_path = TEMPLATES_DIR / "review-pitfalls.starter.md"
        if starter_md_path.is_file():
            starter_md = starter_md_path.read_text(encoding="utf-8")
        else:
            starter_md = "# Repository Review Pitfalls\n"
        pitfalls_path.write_text(starter_md, encoding="utf-8")
        created.append(pitfalls_path.relative_to(repo_root).as_posix())
    else:
        skipped.append(pitfalls_path.relative_to(repo_root).as_posix())

    # The setting as the commands will read it, the local file included. A file that
    # cannot be read is left out; the other one still counts.
    effective_cfg = load_config_layers_leniently(repo_root)
    ready_labels = normalized_ready_labels(effective_cfg)
    ready_warning: str | None = None
    if set_up_earlier and not ready_labels:
        visibility = repo_visibility(
            remote, resolve_gh_cli(getattr(args, "gh_cli", None), effective_cfg)
        )
        ready_warning = ready_labels_warning(visibility)

    # A project with no merged pull requests on record has nothing to sweep for escapes:
    # every merge from now on is watched as it happens. Note that here, so the Scorecard
    # never withholds the escape rate of such a project. A project that already has merges
    # gets no file: it must be swept once (`escapes --reclassify --all-merged`). A file
    # that is already there is never replaced, not even with --force.
    sweep_path = runtime_dir / ESCAPE_SWEEP_FILE
    if not sweep_path.exists() and project_has_no_merges_on_record(repo_root):
        # With no remote yet, the project's address is a stand-in. The file then names
        # no project, so it still holds once the real address is set.
        stand_in = RemoteRepoInfo(host="github.com", owner="local", name=repo_root.name)
        slug = "" if remote == stand_in else remote.repo_slug
        write_escape_sweep_file(sweep_path, slug, 0, written_by="init")
        created.append(sweep_path.relative_to(repo_root).as_posix())

    payload = {
        "repo_root": str(repo_root),
        "repo_slug": remote.repo_slug,
        "web_base_url": remote.web_base_url,
        "created": created,
        "skipped": skipped,
        "repo_visibility": visibility,
        "ready_labels": ready_labels,
        "ready_labels_set": ready_labels_set,
        "ready_labels_warning": ready_warning,
    }
    if ready_warning:
        print(f"WARNING (ready_labels): {ready_warning}", file=sys.stderr)
    if args.json:
        print(json.dumps(payload, indent=2))
    else:
        print(f"Initialized Swarm Coordinator in {repo_root} ({remote.repo_slug})")
        for rel in created:
            print(f"  created: {rel}")
        for rel in skipped:
            print(f"  kept existing: {rel}")
        if ready_labels_set:
            why = (
                "the repository is public"
                if visibility == "public"
                else "the code host did not say whether the repository is public, so it is "
                "treated as public"
            )
            print(
                f"  set {READY_LABELS_LINE}: {why}. Only issues that carry this label are "
                "dispatched."
            )
    return 0


def cmd_info(args: argparse.Namespace) -> int:
    repo_root, cfg, remote, gh_cli, project_id = _runtime_context(args)
    explicit_cfg = getattr(args, "sub_config_file", None) or getattr(args, "config_file", None)
    cfg_path = resolve_config_path(repo_root, explicit_cfg)
    local_cfg_path = resolve_local_config_path(repo_root)
    pitfalls_path = resolve_pitfalls_path(repo_root)
    tickets_dir = resolve_tickets_dir(repo_root, cfg)
    cap = detect_host_capacity()
    max_parallel_gates, mpg_source = _resolve_max_parallel_gates_with_source(cfg, host_capacity=cap)
    recommended_wave_lanes, lanes_source = _resolve_recommended_wave_lanes_with_source(
        cfg, max_parallel_gates, host_capacity=cap
    )
    host_capacity = {
        **cap,
        "max_parallel_gates": max_parallel_gates,
        "max_parallel_gates_source": mpg_source,
        "recommended_wave_lanes": recommended_wave_lanes,
        "recommended_wave_lanes_source": lanes_source,
    }
    payload = {
        "repo_root": str(repo_root),
        "host": remote.host,
        "owner": remote.owner,
        "name": remote.name,
        "repo_slug": remote.repo_slug,
        "gh_repo_arg": remote.gh_repo_arg,
        "web_base_url": remote.web_base_url,
        "gh_cli": gh_cli,
        "backlog_source": resolve_backlog_source(repo_root, cfg),
        "configured_backlog_source": str(cfg.get("backlog_source") or "auto"),
        "tickets_dir": str(tickets_dir),
        "delivery_mode": str(cfg.get("delivery_mode") or "github_pr"),
        "base_branch": cfg["base_branch"],
        "gate_command": cfg["gate_command"],
        "scoped_gates": dict(cfg.get("scoped_gates") or {}),
        "max_parallel_gates": max_parallel_gates,
        "host_capacity": host_capacity,
        "project_id": project_id,
        "owner_login": cfg.get("owner_login"),
        "default_reviewers": list(cfg.get("default_reviewers") or []),
        "teammate_logins": list(cfg.get("teammate_logins") or []),
        "bot_logins": list(cfg.get("bot_logins") or []),
        "shared_contract_patterns": list(cfg.get("shared_contract_patterns") or []),
        "fast_track_globs": list(cfg.get("fast_track_globs") or []),
        "nit_collector_issues": dict(cfg.get("nit_collector_issues") or {}),
        "tracker_issue_numbers": list(cfg.get("tracker_issue_numbers") or []),
        "settle_seconds": _resolve_settle_seconds(cfg),
        "ci": "auto" if _ci_required(cfg) else "none",
        "ci_required": _ci_required(cfg),
        "dry_run": bool(cfg.get("dry_run", False)),
        "auto_merge": bool(cfg.get("auto_merge", True)),
        "cross_family_review": bool(cfg.get("cross_family_review", True)),
        "min_cross_family_quota_pct": int(cfg.get("min_cross_family_quota_pct", 15)),
        "merged_retention_hours": float(cfg.get("merged_retention_hours", 24)),
        "config_path": str(cfg_path) if cfg_path.is_file() else None,
        "local_config_path": str(local_cfg_path) if local_cfg_path.is_file() else None,
        "pitfalls_path": str(pitfalls_path) if pitfalls_path.is_file() else None,
    }
    if args.json:
        print(json.dumps(payload, indent=2))
    else:
        for k, v in payload.items():
            print(f"{k}: {v}")
    return 0


def _coerce_ticket_int(val: Any) -> int | None:
    if isinstance(val, int) and val > 0:
        return val
    raw = str(val or "").strip()
    if not raw:
        return None
    if raw.isdigit():
        return int(raw)
    m = re.search(r"(\d+)\s*$", raw)
    return int(m.group(1)) if m else None


def _parse_int_refs_from_text(text: str) -> list[int]:
    if not text or re.search(r"(?i)\bnone\b", text):
        return []
    nums = [int(x) for x in re.findall(r"(?:#|\b0*)(\d+)\b", text)]
    return sorted({n for n in nums if n > 0})


def parse_markdown_ticket_file(path: Path) -> dict[str, Any] | None:
    """Parse a local Markdown ticket file (Matt Pocock local-ticket-template or frontmatter)."""
    raw = path.read_text(encoding="utf-8", errors="replace")
    meta: dict[str, str] = {}
    body_text = raw
    if raw.startswith("---\n"):
        end_idx = raw.find("\n---\n", 4)
        if end_idx != -1:
            fm_block = raw[4:end_idx]
            body_text = raw[end_idx + 5 :]
            for ln in fm_block.splitlines():
                if ":" in ln:
                    k, v = ln.split(":", 1)
                    meta[k.strip().lower()] = v.strip().strip("'\"")

    number: int | None = _coerce_ticket_int(meta.get("number") or meta.get("id"))
    title = meta.get("title") or ""
    h_match = re.search(r"(?m)^#\s+(?:(?:#|0*)(\d+)\s*[:.\-—]\s*)?(.+?)\s*$", body_text)
    if h_match:
        if number is None and h_match.group(1):
            number = int(h_match.group(1))
        if not title:
            title = h_match.group(2).strip()
    if number is None:
        fn_match = re.match(r"^0*(\d+)(?:[-_.]|$)", path.stem)
        if fn_match:
            number = int(fn_match.group(1))
    if number is None or number <= 0:
        return None
    if not title:
        title = path.stem

    def _extract_field(field_name: str) -> str:
        pat = rf"(?im)^\*\*{re.escape(field_name)}\s*:\*\*\s*(.+?)\s*$"
        m_field = re.search(pat, body_text)
        if m_field:
            return m_field.group(1).strip()
        return meta.get(field_name.lower().replace(" ", "_"), "")

    raw_status = (_extract_field("Status") or "ready-for-agent").strip().lower()
    raw_labels = _extract_field("Labels")
    labels = [
        x.strip().strip("[]'\"")
        for x in re.split(r"[,\s]+", raw_labels)
        if x.strip().strip("[]'\"")
    ]
    raw_blocked = _extract_field("Blocked by")
    blocked_nums = set(_parse_int_refs_from_text(raw_blocked))
    blocked_nums.update(extract_text_blockers(body_text))
    blocked_nums.discard(number)

    raw_parent = _extract_field("Parent")
    parent_nums = _parse_int_refs_from_text(raw_parent)
    if not parent_nums:
        m_sec_parent = re.search(r"(?ims)^##\s+Parent\s*$\s*(.+?)(?=^##\s+|\Z)", body_text)
        if m_sec_parent:
            parent_nums = _parse_int_refs_from_text(m_sec_parent.group(1))
    epic_num = parent_nums[0] if parent_nums else None

    state = "OPEN"
    board_status: str | None = "Ready"
    if raw_status in {"done", "closed", "merged", "complete", "completed"}:
        state = "CLOSED"
        board_status = "Done"
    elif raw_status in {"in-progress", "in_progress", "working", "active"}:
        board_status = "In progress"
    elif raw_status in {"in-review", "in_review", "review"}:
        board_status = "In review"
    elif raw_status == "blocked":
        board_status = "Blocked"
    elif raw_status in {"human-only", "ready-for-human"} and "ready-for-human" not in {
        lbl.strip().lower() for lbl in labels
    }:
        labels.append("ready-for-human")

    return {
        "number": number,
        "title": title,
        "body": body_text.strip(),
        "state": state,
        "board_status": board_status,
        "raw_status": raw_status,
        "labels": labels,
        "assignees": [],
        "epic": epic_num,
        "milestone": meta.get("milestone"),
        "blocked_by": sorted(blocked_nums),
        "url": path.resolve().as_uri(),
        "path": str(path.resolve()),
    }


def load_local_markdown_tickets(repo_root: Path, cfg: dict[str, Any]) -> list[dict[str, Any]]:
    tdir = resolve_tickets_dir(repo_root, cfg)
    if not tdir.is_dir():
        return []
    items: list[dict[str, Any]] = []
    for p in sorted(tdir.glob("*.md")):
        if p.name.lower() == "readme.md" or not p.is_file():
            continue
        parsed = parse_markdown_ticket_file(p)
        if parsed is not None:
            items.append(parsed)
    items.sort(key=lambda x: x["number"])
    return items


def set_local_ticket_state(path: Path, new_status: str) -> dict[str, Any]:
    raw = path.read_text(encoding="utf-8", errors="replace")
    pat = re.compile(r"(?im)^(\*\*Status\s*:\*\*\s*)(.+?)\s*$")
    if pat.search(raw):
        updated = pat.sub(rf"\g<1>{new_status}", raw, count=1)
    elif raw.startswith("---\n") and (end_idx := raw.find("\n---\n", 4)) != -1:
        fm_block = raw[4:end_idx]
        rest = raw[end_idx:]
        fm_status_pat = re.compile(r"(?im)^(\s*status\s*:\s*)(.*)$")
        if fm_status_pat.search(fm_block):
            new_fm = fm_status_pat.sub(rf"\g<1>{new_status}", fm_block, count=1)
        else:
            new_fm = f"{fm_block}\nstatus: {new_status}" if fm_block else f"status: {new_status}"
        updated = f"---\n{new_fm}{rest}"
    else:
        lines = raw.splitlines()
        insert_at = 1 if lines and lines[0].startswith("#") else 0
        lines.insert(insert_at, f"\n**Status:** {new_status}")
        updated = "\n".join(lines) + ("\n" if raw.endswith("\n") else "")
    tmp_path = path.with_suffix(f"{path.suffix}.tmp")
    tmp_path.write_text(updated, encoding="utf-8")
    tmp_path.replace(path)
    parsed = parse_markdown_ticket_file(path)
    assert parsed is not None
    return parsed


def load_command_tickets(repo_root: Path, cfg: dict[str, Any]) -> list[dict[str, Any]]:
    raw_cmd = cfg.get("backlog_command")
    if not raw_cmd:
        return []
    argv = [str(x) for x in raw_cmd] if isinstance(raw_cmd, list) else shlex.split(str(raw_cmd))
    proc = subprocess.run(
        argv,
        cwd=str(repo_root),
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    if proc.returncode != 0:
        err = proc.stderr.strip() or proc.stdout.strip()[:200]
        raise RuntimeError(f"backlog_command failed ({proc.returncode}): {err}")
    parsed = json.loads(proc.stdout)
    raw_items = (
        parsed
        if isinstance(parsed, list)
        else (parsed.get("tickets") or parsed.get("issues") or [])
        if isinstance(parsed, dict)
        else []
    )
    out: list[dict[str, Any]] = []
    for item in raw_items:
        if not isinstance(item, dict):
            continue
        num = _coerce_ticket_int(item.get("number") or item.get("id") or item.get("key"))
        if num is None:
            continue
        raw_state = str(item.get("state") or item.get("status") or "open").strip().lower()
        state = (
            "CLOSED"
            if raw_state in {"closed", "done", "merged", "resolved", "complete", "completed"}
            else "OPEN"
        )
        board_status: str | None = None
        if raw_state in {"in-progress", "in_progress", "in progress", "working"}:
            board_status = "In progress"
        elif raw_state == "blocked":
            board_status = "Blocked"
        raw_blk = item.get("blocked_by") or item.get("open_blockers") or []
        blk_nums = sorted(
            {n for n in (_coerce_ticket_int(b) for b in raw_blk) if n is not None and n != num}
        )
        body = str(item.get("body") or item.get("description") or "")
        blk_nums = sorted(set(blk_nums) | (extract_text_blockers(body) - {num}))
        out.append(
            {
                "number": num,
                "external_id": str(item.get("key") or item.get("id") or num),
                "title": str(item.get("title") or item.get("summary") or f"Ticket #{num}"),
                "body": body,
                "state": state,
                "board_status": board_status,
                "labels": [str(x) for x in (item.get("labels") or [])],
                "assignees": [str(x) for x in (item.get("assignees") or [])],
                "epic": _coerce_ticket_int(item.get("epic") or item.get("parent")),
                "milestone": item.get("milestone"),
                "blocked_by": blk_nums,
                "url": str(item.get("url") or ""),
            }
        )
    out.sort(key=lambda x: x["number"])
    return out


def collect_local_worktree_locks(
    repo_root: Path,
    base_branch: str = "main",
) -> tuple[dict[int, list[int]], dict[str, list[int]]]:
    """Scan active git worktrees to compute offline in-flight ticket branches and locked files."""
    wt_related: dict[int, list[int]] = {}
    wt_files: dict[str, list[int]] = {}
    proc = subprocess.run(
        ["git", "-C", str(repo_root), "worktree", "list", "--porcelain"],
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        return wt_related, wt_files

    entries: list[dict[str, str]] = []
    cur: dict[str, str] = {}
    for ln in proc.stdout.splitlines():
        if not ln.strip():
            if cur:
                entries.append(cur)
                cur = {}
            continue
        if ln.startswith("worktree "):
            cur["path"] = ln.split(" ", 1)[1].strip()
        elif ln.startswith("branch "):
            cur["branch"] = ln.split(" ", 1)[1].strip()
    if cur:
        entries.append(cur)

    has_origin_base = (
        subprocess.run(
            ["git", "-C", str(repo_root), "rev-parse", "--verify", f"origin/{base_branch}"],
            capture_output=True,
            check=False,
        ).returncode
        == 0
    )
    base_ref = f"origin/{base_branch}" if has_origin_base else base_branch

    for ent in entries:
        wt_path = Path(ent.get("path") or "").resolve()
        if not wt_path.exists() or wt_path == repo_root.resolve():
            continue
        branch = ent.get("branch", "")
        if branch.startswith("refs/heads/"):
            branch = branch[len("refs/heads/") :]
        m_br = re.match(r"^(?:feat|fix|chore|refactor|test|docs)/(\d+)(?:[-/]|$)", branch)
        if not m_br:
            continue
        issue_num = int(m_br.group(1))
        wt_related.setdefault(issue_num, []).append(issue_num)
        diff_committed = subprocess.run(
            ["git", "-C", str(wt_path), "diff", "--name-only", f"{base_ref}...HEAD"],
            capture_output=True,
            text=True,
            check=False,
        )
        diff_working = subprocess.run(
            ["git", "-C", str(wt_path), "diff", "--name-only", "HEAD"],
            capture_output=True,
            text=True,
            check=False,
        )
        for chunk in (diff_committed.stdout, diff_working.stdout):
            for fp in chunk.splitlines():
                clean_fp = fp.strip()
                if clean_fp:
                    wt_files.setdefault(clean_fp, []).append(issue_num)
    for fp in wt_files:
        wt_files[fp] = sorted(set(wt_files[fp]))
    return wt_related, wt_files


def cmd_backlog(args: argparse.Namespace) -> int:
    repo_root, cfg, remote, gh_cli, project_id = _runtime_context(args)
    backlog_source = resolve_backlog_source(repo_root, cfg)
    base_branch = _configured_base_branch(cfg)
    nit_nums = _nit_tracker_numbers(cfg)
    epic_labels = set(normalized_label_names(cfg, "epic_labels"))
    human_labels = set(normalized_label_names(cfg, "human_only_labels"))
    teammate_logins = {str(x) for x in (cfg.get("teammate_logins") or [])}
    owner_login = str(cfg.get("owner_login") or "").strip()
    # Only issues from the code host are tested for a ready label. Local ticket files and
    # the command source are sorted as they always were.
    ready_labels = normalized_ready_labels(cfg) if backlog_source == "github" else []
    ready_label_set = set(ready_labels)
    not_ready: list[dict[str, Any]] = []

    board_warning: str | None = None
    board_by_num: dict[int, dict[str, Any]] = {}
    pr_related_map: dict[int, list[int]] = {}
    in_flight_files: dict[str, list[int]] = {}
    active_edit_files: dict[str, list[int]] = {}
    settled_review_files: dict[str, dict[str, Any]] = {}
    enriched_pr_by_num: dict[int, dict[str, Any]] = {}
    normalized_issues: list[dict[str, Any]] = []

    if backlog_source in {"local", "command"}:
        raw_tickets = (
            load_local_markdown_tickets(repo_root, cfg)
            if backlog_source == "local"
            else load_command_tickets(repo_root, cfg)
        )
        wt_related, wt_files = collect_local_worktree_locks(repo_root, base_branch=base_branch)
        for num, refs in wt_related.items():
            pr_related_map.setdefault(num, []).extend(refs)
        for fp, refs in wt_files.items():
            sorted_refs = sorted(set(refs))
            in_flight_files[fp] = sorted_refs
            active_edit_files[fp] = sorted_refs

        open_tickets = [t for t in raw_tickets if t.get("state") == "OPEN"]
        open_issue_nums = {t["number"] for t in open_tickets}
        for t in open_tickets:
            num = t["number"]
            if t.get("board_status") in {"In progress", "In review"}:
                pr_related_map.setdefault(num, []).append(num)
            normalized_issues.append(
                {
                    "number": num,
                    "title": t["title"],
                    "body": t.get("body") or "",
                    "board_status": t.get("board_status"),
                    "milestone": t.get("milestone"),
                    "epic": t.get("epic"),
                    "labels": list(t.get("labels") or []),
                    "assignees": list(t.get("assignees") or []),
                    "open_blockers": sorted(
                        b for b in (t.get("blocked_by") or []) if b in open_issue_nums
                    ),
                    "url": str(t.get("url") or ""),
                }
            )
    else:
        use_cache = not bool(getattr(args, "no_cache", False) or getattr(args, "force", False))
        min_remaining = _resolve_graphql_min_remaining(cfg)
        if project_id:
            budget_state = _probe_graphql_budget_if_needed(
                repo_root,
                remote,
                gh_cli=gh_cli,
                min_remaining=min_remaining,
            )
            if budget_state["active"]:
                board_warning = _merge_board_warnings(
                    board_warning, _format_graphql_fallback_warning(budget_state)
                )
                board_by_num = {}
            else:
                try:
                    _, _, board_by_num = fetch_board_map(
                        project_id,
                        gh_cli=gh_cli,
                        host=remote.host,
                        include_relations=False,
                        repo_root=repo_root,
                        min_remaining=min_remaining,
                    )
                except RuntimeError as exc:
                    if isinstance(exc, GraphQLRateLimitError) or _is_graphql_rate_limit_error(
                        str(exc)
                    ):
                        cd_state = _record_graphql_cooldown(repo_root, remote, gh_cli=gh_cli)
                        board_warning = _merge_board_warnings(
                            board_warning, _format_graphql_fallback_warning(cd_state)
                        )
                    else:
                        board_warning = _merge_board_warnings(board_warning, str(exc))
                    board_by_num = {}

        open_prs, prs_rest_warning = _fetch_open_prs_with_fallback(
            remote,
            gh_cli=gh_cli,
            repo_root=repo_root,
            use_cache=use_cache,
            min_remaining=min_remaining,
        )
        if prs_rest_warning:
            board_warning = _merge_board_warnings(board_warning, prs_rest_warning)

        now = _utc_now()
        bot_logins = {str(x) for x in (cfg.get("bot_logins") or [])}
        configured_reviewers = [
            str(x).strip() for x in (cfg.get("default_reviewers") or []) if str(x).strip()
        ]
        ignored_checks = {str(x) for x in (cfg.get("ignored_check_names") or [])}
        shared_patterns = [str(x) for x in (cfg.get("shared_contract_patterns") or [])]
        dry_run = bool(cfg.get("dry_run", False))
        auto_merge = bool(cfg.get("auto_merge", True))
        settle_target = _resolve_settle_seconds(cfg)
        gate_receipt_map = _read_gate_receipt_map(repo_root)
        verified_gate_shas = set(gate_receipt_map.keys())
        bot_pr_transitions = _read_bot_pr_transition_map(repo_root)
        existing_ci_ids: set[str] = set()

        for pr in open_prs:
            enriched = _enrich_open_pr_node(
                pr,
                repo_root=repo_root,
                repo_dir=repo_root,
                remote=remote,
                gh_cli=gh_cli,
                now=now,
                bot_logins=bot_logins,
                configured_reviewers=configured_reviewers,
                ignored_checks=ignored_checks,
                shared_patterns=shared_patterns,
                nit_nums=nit_nums,
                base_branch=base_branch,
                dry_run=dry_run,
                auto_merge=auto_merge,
                settle_target=settle_target,
                gate_receipt_map=gate_receipt_map,
                verified_gate_shas=verified_gate_shas,
                existing_ci_ids=existing_ci_ids,
                allow_ci_ingest=False,
                bot_pr_transitions=bot_pr_transitions,
                ci_required=_ci_required(cfg),
            )
            pr_num = int(enriched["number"])
            enriched_pr_by_num[pr_num] = enriched
            for num in enriched["related_issues"]:
                pr_related_map.setdefault(num, []).append(pr_num)
            for fpath in enriched["changed_files"]:
                in_flight_files.setdefault(fpath, []).append(pr_num)
        for fpath in sorted(in_flight_files):
            sorted_prs = sorted(set(in_flight_files[fpath]))
            in_flight_files[fpath] = sorted_prs
            single_pr = enriched_pr_by_num.get(sorted_prs[0]) if len(sorted_prs) == 1 else None
            if single_pr is not None and _is_settled_gate5_review_pr(single_pr):
                settled_review_files[fpath] = {
                    "pr": int(single_pr["number"]),
                    "head_branch": str(single_pr["head_branch"]),
                    "head_oid": str(single_pr["head_oid"]),
                }
            else:
                active_edit_files[fpath] = sorted_prs

        issues: list[dict[str, Any]] = []
        issues_rest_warning: str | None = None
        issues_budget_state = _probe_graphql_budget_if_needed(
            repo_root,
            remote,
            gh_cli=gh_cli,
            min_remaining=min_remaining,
        )
        rest_issues_resolved = False
        rest_issues_partial: list[dict[str, Any]] | None = None
        try:
            rest_nodes, has_dep_summary = _fetch_open_issues_via_rest_with_meta(
                remote, gh_cli=gh_cli
            )
            if has_dep_summary or not rest_nodes or issues_budget_state["active"]:
                issues = rest_nodes
                rest_issues_resolved = True
                if issues_budget_state["active"]:
                    issues_rest_warning = _format_graphql_fallback_warning(issues_budget_state)
                    board_warning = _merge_board_warnings(board_warning, issues_rest_warning)
            else:
                rest_issues_partial = rest_nodes
        except Exception:
            if issues_budget_state["active"]:
                raise

        if not rest_issues_resolved:
            try:
                cursor: str | None = None
                while True:
                    after = f', after:"{cursor}"' if cursor else ""
                    resp = gql(
                        f"query($o:String!,$r:String!){{ rateLimit{{limit remaining resetAt}}"
                        f" repository(owner:$o,name:$r){{"
                        f" issues(states:[OPEN],first:100{after},"
                        "orderBy:{field:CREATED_AT,direction:ASC}){"
                        " pageInfo{hasNextPage endCursor}"
                        " nodes{ id number title body milestone{title}"
                        " assignees(first:10){nodes{login}}"
                        " labels(first:20){nodes{name}}"
                        " parent{number title} blockedBy(first:20){nodes{number state}} } } } }",
                        gh_cli=gh_cli,
                        host=remote.host,
                        o=remote.owner,
                        r=remote.name,
                    )
                    _observe_graphql_rate_limit(
                        resp,
                        host=remote.host,
                        repo_root=repo_root,
                        min_remaining=min_remaining,
                    )
                    d = resp["data"]["repository"]["issues"]
                    issues.extend(d["nodes"])
                    if not d["pageInfo"]["hasNextPage"]:
                        break
                    cursor = d["pageInfo"]["endCursor"]
            except RuntimeError as exc:
                if not isinstance(exc, GraphQLRateLimitError) and not _is_graphql_rate_limit_error(
                    str(exc)
                ):
                    raise
                cd_state = _record_graphql_cooldown(repo_root, remote, gh_cli=gh_cli)
                issues = (
                    rest_issues_partial
                    if rest_issues_partial is not None
                    else _fetch_open_issues_via_rest(remote, gh_cli=gh_cli)
                )
                issues_rest_warning = _format_graphql_fallback_warning(cd_state)
                board_warning = _merge_board_warnings(board_warning, issues_rest_warning)

        open_issue_nums = {i["number"] for i in issues}
        cache_issues_patch: dict[str, dict[str, Any]] = {}
        for iss in issues:
            num = iss["number"]
            native_open_blockers = {
                b["number"] for b in iss["blockedBy"]["nodes"] if b["state"] == "OPEN"
            }
            text_open_blockers = {
                b for b in extract_text_blockers(iss.get("body") or "") if b in open_issue_nums
            }
            parent = iss.get("parent")
            lbl_names = [lbl["name"] for lbl in iss["labels"]["nodes"]]
            url_str = f"{remote.web_base_url}/issues/{num}"
            normalized_issues.append(
                {
                    "number": num,
                    "title": iss["title"],
                    "body": iss.get("body") or "",
                    "board_status": (board_by_num.get(num) or {}).get("status"),
                    "milestone": (iss.get("milestone") or {}).get("title"),
                    "epic": parent["number"] if parent else None,
                    "labels": lbl_names,
                    "assignees": [a["login"] for a in iss["assignees"]["nodes"]],
                    "open_blockers": sorted(native_open_blockers | text_open_blockers),
                    "url": url_str,
                }
            )
            cache_issues_patch[str(num)] = {
                "number": num,
                "title": iss["title"],
                "state": "OPEN",
                "labels": lbl_names,
                "url": url_str,
                "closedAt": "",
            }

        fallback_warn = _merge_board_warnings(prs_rest_warning, issues_rest_warning)
        update_gh_meta_cache(
            repo_root,
            issues=cache_issues_patch,
            open_prs=list(enriched_pr_by_num.values()),
            sync_ok=True,
            sync_warning=fallback_warn,
            clear_warning=fallback_warn is None,
        )

    tracked_repo_files = _list_tracked_repo_files(repo_root)
    tracked_repo_set = frozenset(tracked_repo_files)
    shared_code_surface = _infer_shared_code_surface(cfg, tracked_repo_files)
    raw_mentioned_by_num: dict[int, list[str]] = {
        iss["number"]: _extract_mentioned_files(
            f"{iss['title']}\n{iss.get('body') or ''}", tracked_repo_set
        )
        for iss in normalized_issues
    }
    known_repo_paths: set[str] = (
        set(in_flight_files.keys())
        | {p for plist in raw_mentioned_by_num.values() for p in plist}
        | set(tracked_repo_files)
    )

    classified: dict[str, Any] = {
        "repo_slug": remote.repo_slug,
        "web_base_url": remote.web_base_url,
        "backlog_source": backlog_source,
        "board_warning": board_warning,
        "dispatchable_ready": [],
        "soft_ready": [],
        "in_flight_pr": [],
        "blocked": [],
        "human_only": [],
        "teammate_lane": [],
        "epics_and_trackers": [],
        "in_flight_files": in_flight_files,
        "active_edit_files": active_edit_files,
        "settled_review_files": settled_review_files,
        "bundle_candidates": [],
    }

    for iss in normalized_issues:
        num = iss["number"]
        labels = iss["labels"]
        lower_labels = {str(lbl).strip().lower() for lbl in labels if str(lbl).strip()}
        assignees = iss["assignees"]
        assignee_set = set(assignees)
        open_blockers = iss["open_blockers"]
        unbuilt_blockers = [b for b in open_blockers if b not in pr_related_map]
        board_status = iss["board_status"]
        linked_prs = sorted(set(pr_related_map.get(num, [])))

        record: dict[str, Any] = {
            "number": num,
            "title": iss["title"],
            "board_status": board_status,
            "milestone": iss["milestone"],
            "epic": iss["epic"],
            "labels": labels,
            "assignees": assignees,
            "open_blockers": open_blockers,
            "linked_open_prs": linked_prs,
        }
        if iss.get("url"):
            record["url"] = iss["url"]

        is_teammate_owned = bool(
            teammate_logins
            and (assignee_set & teammate_logins)
            and (not owner_login or owner_login not in assignee_set)
        )
        full_text = f"{iss['title']}\n{iss.get('body') or ''}"
        if (lower_labels & epic_labels) or num in nit_nums:
            classified["epics_and_trackers"].append(record)
        elif lower_labels & human_labels:
            classified["human_only"].append(record)
        elif is_teammate_owned:
            classified["teammate_lane"].append(record)
        elif linked_prs:
            classified["in_flight_pr"].append(record)
        elif ready_label_set and not (lower_labels & ready_label_set):
            # No ready label: not dispatched, not bundled, and not listed as blocked either.
            not_ready.append(record)
        elif board_status == "Blocked" and not open_blockers:
            classified["blocked"].append(record)
        elif not open_blockers:
            record["blocker_open_prs"] = []
            record["mentioned_files"] = _canonicalize_mentioned_files(
                raw_mentioned_by_num.get(num, []), known_repo_paths
            )
            # Locks are matched against files the ticket means to edit. Files it only tells
            # the worker to read, and scripts it only runs, do not lock the ticket.
            record["mentioned_locked_files"] = find_edit_target_locked_files(
                full_text, in_flight_files
            )
            record["mentioned_active_edit_files"] = find_edit_target_locked_files(
                full_text, active_edit_files
            )
            record["mentioned_settled_review_files"] = find_edit_target_settled_files(
                full_text, settled_review_files
            )
            # mentioned_files lists every file the ticket names. code_overlap_files and
            # doc_overlap_files keep only the edit targets, and non_code_ticket records the
            # text-aware verdict so bundling does not have to re-read the ticket body.
            overlap_split = split_code_and_reference_files(
                record["mentioned_files"], cfg, text=full_text
            )
            record["code_overlap_files"] = overlap_split["code"]
            record["doc_overlap_files"] = overlap_split["docs"]
            record["non_code_ticket"] = _is_non_code_ticket(
                record,
                overlap_split,
                text=full_text,
                tracked_repo_files=tracked_repo_files,
                shared_surface=shared_code_surface,
            )
            record["depends_on_refs"] = [n for n in _extract_dependency_refs(full_text) if n != num]
            classified["dispatchable_ready"].append(record)
        elif not unbuilt_blockers:
            record["blocker_open_prs"] = sorted(
                {p for blk in open_blockers for p in pr_related_map.get(blk, [])}
            )
            record["mentioned_files"] = _canonicalize_mentioned_files(
                raw_mentioned_by_num.get(num, []), known_repo_paths
            )
            record["mentioned_locked_files"] = find_edit_target_locked_files(
                full_text, in_flight_files
            )
            record["mentioned_active_edit_files"] = find_edit_target_locked_files(
                full_text, active_edit_files
            )
            record["mentioned_settled_review_files"] = find_edit_target_settled_files(
                full_text, settled_review_files
            )
            classified["soft_ready"].append(record)
        else:
            classified["blocked"].append(record)

    classified["bundle_candidates"] = _compute_bundle_candidates(
        classified["dispatchable_ready"],
        cfg=cfg,
        tracked_repo_files=tracked_repo_files,
        active_edit_files=active_edit_files,
    )

    _compact_expired_runtime_records(repo_root, cfg)

    # The new keys appear only when they have something to say, so that a project with the
    # setting empty gets the output it always got.
    if ready_labels:
        classified["ready_labels"] = ready_labels
        classified["not_ready"] = not_ready
        if not_ready:
            classified["not_ready_note"] = not_ready_note(len(not_ready), ready_labels)
    elif backlog_source == "github":
        # Setting empty: on a public repository any open issue can reach an agent. The code
        # host is asked once; no answer counts as public.
        warning = ready_labels_warning(repo_visibility(remote, gh_cli))
        if warning:
            classified["ready_labels_warning"] = warning
            print(f"WARNING (ready_labels): {warning}", file=sys.stderr)

    if args.json:
        print(json.dumps(classified, indent=2))
        return 0

    if board_warning:
        print(f"WARNING (board fallback): {board_warning}", file=sys.stderr)
    for bucket in (
        "dispatchable_ready",
        "soft_ready",
        "in_flight_pr",
        "blocked",
        "human_only",
        "teammate_lane",
    ):
        rows = classified[bucket]
        print(f"\n=== {bucket.upper()} ({len(rows)}) ===")
        for r in rows:
            blk = f" blockers={r['open_blockers']}" if r["open_blockers"] else ""
            prs_str = f" prs={r['linked_open_prs']}" if r["linked_open_prs"] else ""
            epic = f" E#{r['epic']}" if r["epic"] else ""
            who = f" @{','.join(r['assignees'])}" if r["assignees"] else ""
            area = ",".join(lbl for lbl in r["labels"] if lbl.startswith("area:"))
            status_col = r["board_status"] or "-"
            print(
                f"  #{r['number']:<4} [{status_col:<11}]{epic}{who}"
                f" ({area or '-'}): {r['title']}{blk}{prs_str}"
            )

    if not_ready:
        print(f"\n=== NOT_READY ({len(not_ready)}) ===")
        for r in not_ready:
            area = ",".join(lbl for lbl in r["labels"] if lbl.startswith("area:"))
            print(f"  #{r['number']:<4} ({area or '-'}): {r['title']}")
        print(f"  {classified['not_ready_note']}")

    if classified["bundle_candidates"]:
        print(f"\n=== BUNDLE_CANDIDATES ({len(classified['bundle_candidates'])}) ===")
        for bc in classified["bundle_candidates"]:
            print(
                f"  [{bc['area']}] {bc['branch_slug']} ({bc['closes_clause']})"
                f" -> shared={bc['shared_files']}"
            )

    if active_edit_files:
        print(f"\n=== ACTIVE_EDIT_FILE_LOCKS ({len(active_edit_files)} files — hard lock) ===")
        for fpath, pr_nums in sorted(
            active_edit_files.items(), key=lambda kv: (-len(kv[1]), kv[0])
        ):
            tag = " [OVERLAP!]" if len(pr_nums) > 1 else ""
            print(f"  {fpath} -> PRs {pr_nums}{tag}")

    if settled_review_files:
        cnt = len(settled_review_files)
        print(f"\n=== SETTLED_REVIEW_FILES ({cnt} files — depth-1 pre-stage ok) ===")
        for fpath, info in sorted(settled_review_files.items()):
            print(f"  {fpath} -> PR #{info['pr']} ({info['head_branch']} @ {info['head_oid'][:7]})")
    return 0


def cmd_ticket(args: argparse.Namespace) -> int:
    repo_root, cfg, remote, gh_cli, project_id = _runtime_context(args)
    backlog_source = resolve_backlog_source(repo_root, cfg)
    issue_num = int(args.issue)
    set_state = getattr(args, "set_state", None)

    if backlog_source == "local":
        tickets = load_local_markdown_tickets(repo_root, cfg)
        match = next((t for t in tickets if t["number"] == issue_num), None)
        if match is None:
            print(f"Ticket #{issue_num} not found in local tickets directory.", file=sys.stderr)
            return 1
        if set_state:
            status_map = {
                "open": "ready-for-agent",
                "in-progress": "in-progress",
                "done": "done",
            }
            match = set_local_ticket_state(Path(match["path"]), status_map[set_state])
        payload = {"backlog_source": "local", **match}
    elif backlog_source == "command":
        if set_state:
            print(
                "Error: --set-state is not supported directly for read-only command adapters.",
                file=sys.stderr,
            )
            return 1
        tickets = load_command_tickets(repo_root, cfg)
        match = next((t for t in tickets if t["number"] == issue_num), None)
        if match is None:
            print(f"Ticket #{issue_num} not found in backlog_command output.", file=sys.stderr)
            return 1
        payload = {"backlog_source": "command", **match}
    else:
        if set_state == "done":
            run_gh_cli(
                gh_cli,
                ["issue", "close", str(issue_num), "-R", remote.gh_repo_arg],
            )
        elif set_state == "open":
            run_gh_cli(
                gh_cli,
                ["issue", "reopen", str(issue_num), "-R", remote.gh_repo_arg],
            )
        if set_state and project_id:
            status_label = {
                "open": "Ready",
                "in-progress": "In progress",
                "done": "Done",
            }[set_state]
            try:
                ns = argparse.Namespace(
                    repo=getattr(args, "repo", None),
                    repo_dir=str(repo_root),
                    config_file=getattr(args, "config_file", None),
                    sub_config_file=getattr(args, "sub_config_file", None),
                    project_id=project_id,
                    gh_cli=gh_cli,
                    issue=issue_num,
                    status=status_label,
                )
                cmd_set_status(ns)
            except Exception:
                pass
        iss: dict[str, Any] | None = None
        rest_err: Exception | None = None
        try:
            rest_iss = gh_rest_json(
                gh_cli,
                f"repos/{remote.owner}/{remote.name}/issues/{issue_num}",
                host=remote.host,
            )
            if isinstance(rest_iss, dict) and "pull_request" not in rest_iss:
                blocked_by_nodes = (
                    _fetch_rest_issue_blocked_by(remote, issue_num, gh_cli=gh_cli)
                    if _rest_issue_has_open_blockers(rest_iss)
                    else []
                )
                iss = _normalize_rest_issue_to_gql_node(
                    rest_iss, remote, blocked_by_nodes=blocked_by_nodes
                )
        except Exception as exc:
            rest_err = exc

        if iss is None and rest_err is not None:
            min_remaining = _resolve_graphql_min_remaining(cfg)
            budget_state = _probe_graphql_budget_if_needed(
                repo_root,
                remote,
                gh_cli=gh_cli,
                min_remaining=min_remaining,
            )
            if not budget_state["active"]:
                try:
                    resp = gql(
                        """
                        query($o:String!, $r:String!, $i:Int!) {
                          rateLimit { limit remaining resetAt }
                          repository(owner: $o, name: $r) {
                            issue(number: $i) {
                              number
                              title
                              body
                              state
                              url
                              milestone { title }
                              parent { number }
                              assignees(first: 10) { nodes { login } }
                              labels(first: 25) { nodes { name } }
                              blockedBy(first: 20) { nodes { number state } }
                            }
                          }
                        }
                        """,
                        gh_cli=gh_cli,
                        host=remote.host,
                        o=remote.owner,
                        r=remote.name,
                        i=issue_num,
                    )
                    _observe_graphql_rate_limit(
                        resp,
                        host=remote.host,
                        repo_root=repo_root,
                        min_remaining=min_remaining,
                    )
                    iss = ((resp.get("data") or {}).get("repository") or {}).get("issue")
                except RuntimeError as exc:
                    if isinstance(exc, GraphQLRateLimitError) or _is_graphql_rate_limit_error(
                        str(exc)
                    ):
                        _record_graphql_cooldown(repo_root, remote, gh_cli=gh_cli)
                    else:
                        raise
        if not iss:
            print(f"Ticket #{issue_num} not found in {remote.repo_slug}.", file=sys.stderr)
            return 1
        native_blk = {
            b["number"]
            for b in ((iss.get("blockedBy") or {}).get("nodes") or [])
            if b.get("state") == "OPEN"
        }
        text_blk = extract_text_blockers(iss.get("body") or "")
        payload = {
            "backlog_source": "github",
            "number": iss["number"],
            "title": iss["title"],
            "body": iss.get("body") or "",
            "state": iss.get("state") or "OPEN",
            "labels": [n["name"] for n in ((iss.get("labels") or {}).get("nodes") or [])],
            "assignees": [n["login"] for n in ((iss.get("assignees") or {}).get("nodes") or [])],
            "epic": (iss.get("parent") or {}).get("number"),
            "milestone": (iss.get("milestone") or {}).get("title"),
            "blocked_by": sorted((native_blk | text_blk) - {iss["number"]}),
            "url": iss.get("url") or f"{remote.web_base_url}/issues/{iss['number']}",
        }

    if args.json:
        print(json.dumps(payload, indent=2))
    else:
        print(f"# #{payload['number']}: {payload['title']} [{payload['state']}]")
        if payload.get("labels"):
            print(f"Labels: {', '.join(payload['labels'])}")
        if payload.get("blocked_by"):
            print(f"Blocked by: {payload['blocked_by']}")
        if payload.get("url"):
            print(f"URL: {payload['url']}")
        print(f"\n{payload.get('body') or ''}".rstrip())
    return 0


_TOP_LEVEL_FILE_EXTS: frozenset[str] = frozenset(
    {
        "py",
        "mjs",
        "cjs",
        "js",
        "ts",
        "tsx",
        "jsx",
        "json",
        "toml",
        "yaml",
        "yml",
        "md",
        "sql",
        "sh",
        "go",
        "rs",
        "tf",
        "css",
        "html",
        "proto",
        "example",
        "contract",
    }
)


_TRACKED_FILES_CACHE: dict[str, tuple[float, list[str]]] = {}
_TRACKED_FILES_LIMIT = 60000


def _list_tracked_repo_files(repo_root: Path | None) -> list[str]:
    """Return repo-relative paths tracked by git, or [] outside a git repository."""
    if repo_root is None:
        return []
    key = str(repo_root)
    try:
        stamp = (repo_root / ".git" / "index").stat().st_mtime
    except OSError:
        stamp = -1.0
    cached = _TRACKED_FILES_CACHE.get(key)
    if cached is not None and stamp >= 0 and cached[0] == stamp:
        return cached[1]
    try:
        proc = subprocess.run(
            ["git", "-C", key, "ls-files", "-z"],
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return []
    if proc.returncode != 0:
        return []
    files = [p for p in proc.stdout.split("\0") if p][:_TRACKED_FILES_LIMIT]
    _TRACKED_FILES_CACHE[key] = (stamp, files)
    return files


def _extract_mentioned_files(
    text: str, known_repo_paths: set[str] | frozenset[str] | None = None
) -> list[str]:
    """Extract normalized repo-relative file paths mentioned in ticket title/body.

    `known_repo_paths` (tracked files) lets exact tokens such as `app.contract` or
    `Makefile` count even when their extension is not on the static list.
    """
    if not text:
        return []
    known = known_repo_paths or frozenset()
    cleaned = re.sub(r"(?:https?|file)://\S+", " ", text)
    found: set[str] = set()
    for raw in re.findall(r"[A-Za-z0-9_./-]+", cleaned):
        tok = raw.strip().lstrip("./").rstrip(".,:;)")
        if not tok or tok.startswith("/") or ".." in tok.split("/") or "//" in tok:
            continue
        if tok in known:
            found.add(tok)
        elif "/" in tok:
            leaf = tok.rsplit("/", 1)[-1]
            if re.search(r"\.[A-Za-z][A-Za-z0-9]{0,7}$", leaf):
                found.add(tok)
        elif "." in tok:
            stem, ext = tok.rsplit(".", 1)
            if len(stem) >= 2 and ext.lower() in _TOP_LEVEL_FILE_EXTS:
                found.add(tok)
    return sorted(found)


# The backlog resolves every ready ticket against one shared path set, so the leaf-name
# index for that set is built once and reused.
_LEAF_INDEX_CACHE: tuple[set[str], dict[str, list[str]]] | None = None


def _canonicalize_mentioned_files(raw_paths: list[str], known_paths: set[str]) -> list[str]:
    """Resolve unambiguous slash-suffix file references against full repo-relative paths."""
    global _LEAF_INDEX_CACHE
    if _LEAF_INDEX_CACHE is not None and _LEAF_INDEX_CACHE[0] is known_paths:
        by_leaf = _LEAF_INDEX_CACHE[1]
    else:
        by_leaf = {}
        for kp in known_paths:
            by_leaf.setdefault(kp.rsplit("/", 1)[-1], []).append(kp)
        _LEAF_INDEX_CACHE = (known_paths, by_leaf)
    out: set[str] = set()
    for p in raw_paths:
        if "/" in p:
            longer = [
                kp
                for kp in by_leaf.get(p.rsplit("/", 1)[-1], [])
                if kp != p and kp.endswith(f"/{p}")
            ]
            if len(longer) == 1:
                out.add(longer[0])
                continue
        out.add(p)
    return sorted(out)


def _find_mentioned_locked_files(
    text: str, in_flight_files: dict[str, list[int]]
) -> list[dict[str, Any]]:
    """Deterministically match repo-relative file tokens in issue text against in_flight_files."""
    if not text or not in_flight_files:
        return []
    raw_tokens = re.findall(r"[A-Za-z0-9_./-]+", text)
    exact_tokens: set[str] = set()
    slash_suffix_tokens: set[str] = set()
    dir_prefix_tokens: set[str] = set()
    for raw in raw_tokens:
        tok = raw.strip().lstrip("./").rstrip(".,:;)")
        if not tok:
            continue
        exact_tokens.add(tok)
        if tok.endswith("/") and len(tok) >= 4:
            dir_prefix_tokens.add(tok)
        elif "/" in tok and len(tok) >= 5:
            slash_suffix_tokens.add(tok)

    matched: list[dict[str, Any]] = []
    for locked_path in sorted(in_flight_files):
        if (
            locked_path in exact_tokens
            or any(locked_path.endswith(f"/{st}") for st in slash_suffix_tokens)
            or any(locked_path.startswith(dp) for dp in dir_prefix_tokens)
        ):
            matched.append({"path": locked_path, "prs": sorted(set(in_flight_files[locked_path]))})
    return matched


def _find_mentioned_settled_files(
    text: str, settled_review_files: dict[str, dict[str, Any]]
) -> list[dict[str, Any]]:
    """Match repo-relative file tokens in issue text against settled_review_files."""
    if not text or not settled_review_files:
        return []
    as_pr_list = {p: [int(info["pr"])] for p, info in settled_review_files.items()}
    hits = _find_mentioned_locked_files(text, as_pr_list)
    return [{"path": h["path"], **settled_review_files[h["path"]]} for h in hits]


# Files that tickets link to as instructions or background, not as edit targets.
_REFERENCE_DOC_BASENAMES: frozenset[str] = frozenset(
    {
        "agents.md",
        "claude.md",
        "gemini.md",
        "glossary.md",
        "readme.md",
        "contributing.md",
        "code_of_conduct.md",
        "security.md",
        "changelog.md",
    }
)
_MANIFEST_BASENAMES: frozenset[str] = frozenset(
    {
        "package.json",
        "package-lock.json",
        "pnpm-lock.yaml",
        "yarn.lock",
        "pyproject.toml",
        "uv.lock",
        "poetry.lock",
        "cargo.toml",
        "cargo.lock",
        "go.mod",
        "go.sum",
        "tsconfig.json",
        "makefile",
    }
)
_SOURCE_FILE_EXTS: frozenset[str] = frozenset(
    {
        "py",
        "mjs",
        "cjs",
        "js",
        "ts",
        "tsx",
        "jsx",
        "go",
        "rs",
        "sql",
        "css",
        "html",
        "proto",
        "contract",
        "java",
        "kt",
        "swift",
        "rb",
        "php",
        "c",
        "cc",
        "cpp",
        "h",
        "cs",
        "vue",
        "svelte",
    }
)
_NON_CODE_TICKET_LABEL_RE = re.compile(
    r"(?:^|[^a-z])(?:spike|research|documentation|docs?)(?:$|[^a-z])", re.IGNORECASE
)
_INVOKED_SCRIPT_RE = re.compile(
    r"(?:\b(?:node|deno|bun|tsx|npx|python3?|bash|sh|uv\s+run)\s+(?:\./)?|(?<![\w/])\./)"
    r"([A-Za-z0-9_./-]+\.[A-Za-z0-9]{1,8})"
)
_DEPENDS_ON_REF_RE = re.compile(
    r"(?:depends\s+on|blocked\s+(?:by|on)|requires|after|builds\s+on|follow[- ]?up\s+to|"
    r"prerequisite(?:s)?\s*:?)\s+((?:#\d+(?:\s*(?:,|and|\+|/)\s*)?)+)",
    re.IGNORECASE,
)
MAX_INFERRED_SHARED_FILES = 8


def _extract_invoked_script_files(text: str) -> list[str]:
    """Files a ticket runs as a command (`node exact.mjs test`); tools, not edit targets."""
    return sorted({m.group(1).lstrip("./") for m in _INVOKED_SCRIPT_RE.finditer(text or "")})


def _extract_dependency_refs(text: str) -> list[int]:
    nums: set[int] = set()
    for m in _DEPENDS_ON_REF_RE.finditer(text or ""):
        nums.update(int(x) for x in re.findall(r"#(\d+)", m.group(1)))
    return sorted(nums)


def _classify_overlap_file(
    path: str,
    cfg: dict[str, Any] | None = None,
    *,
    invoked: set[str] | frozenset[str] = frozenset(),
) -> str:
    """Return 'code', 'docs' (a documentation edit target), or 'reference' (ignored)."""
    conf = cfg or {}
    norm = path.strip().lstrip("./")
    base = norm.rsplit("/", 1)[-1].lower()
    if (
        base in _REFERENCE_DOC_BASENAMES
        or base.startswith("license")
        or norm.startswith(".agents/")
    ):
        return "reference"
    if norm in invoked or matches_any_pattern(
        norm, _config_str_list(conf, "bundle_reference_globs")
    ):
        return "reference"
    fast_track = _config_str_list(conf, "fast_track_globs") or list(
        DEFAULT_CONFIG.get("fast_track_globs") or []
    )
    if norm.startswith("docs/") or base.endswith((".md", ".mdx", ".rst")):
        return "docs"
    if matches_any_pattern(norm, fast_track):
        return "docs"
    return "code"


def _config_str_list(cfg: dict[str, Any], key: str) -> list[str]:
    raw = cfg.get(key)
    return [str(x) for x in raw] if isinstance(raw, list) else []


_READ_ONLY_VERB_RE = re.compile(
    r"^(?:please\s+)?(?:read|see(?:\s+also)?|consult|refer(?:ring)?\s+to|cf\.)\s", re.IGNORECASE
)
_READ_ONLY_LABEL_RE = re.compile(
    r"^(?:background|references?|(?:further|related|required)\s+reading|see\s+also)\s*:",
    re.IGNORECASE,
)
_READ_FIRST_RE = re.compile(r"\b(?:first|before)\b", re.IGNORECASE)
_PATH_LIKE_RE = re.compile(r"`|[A-Za-z0-9_-]+/[A-Za-z0-9_.-]|\.[A-Za-z]{1,8}\b")


def _is_read_only_sentence(sentence: str) -> bool:
    """True for a reading directive: "Read `x.md` first.", "See docs/y.md", "References: ..."."""
    clean = sentence.strip().lstrip("*_").strip()
    if _READ_ONLY_LABEL_RE.match(clean):
        return True
    if not _READ_ONLY_VERB_RE.match(clean) or not _PATH_LIKE_RE.search(clean):
        return False
    # "Read" needs "first" or "before" so a feature named "Read receipts" is left alone.
    return not clean.lower().startswith(("read", "please read")) or bool(
        _READ_FIRST_RE.search(clean)
    )


_READ_ONLY_HEADING_RE = re.compile(
    r"^#{1,6}\s*(?:background|references?|further\s+reading|related\s+reading|"
    r"required\s+reading|reading|see\s+also)\b",
    re.IGNORECASE,
)
_READ_ONLY_PAREN_RE = re.compile(r"\((?:see|cf\.?|refer\s+to|ref\.?)\b[^()\n]*\)", re.IGNORECASE)
_SENTENCE_SPLIT_RE = re.compile(r"(?<=[.!?])\s+(?=[A-Z`*\[#-])")
_LINE_LEAD_RE = re.compile(r"^\s*(?:>\s*)*(?:[-*+]\s+|\d+[.)]\s+)?(?:\[[ xX]\]\s*)?(?:\*\*|__)?\s*")
_DOC_EDIT_VERB_RE = re.compile(
    r"\b(?:add(?:s|ed|ing)?|updat(?:e|es|ed|ing)|extend(?:s|ed|ing)?|edit(?:s|ed|ing)?|"
    r"writ(?:e|es|ing)|document(?:s|ed|ing)?|amend(?:s|ed|ing)?|revis(?:e|es|ed|ing)|"
    r"rewrit(?:e|es|ing)|chang(?:e|es|ed|ing)|modif(?:y|ies|ied|ying)|creat(?:e|es|ed|ing)|"
    r"append(?:s|ed|ing)?|fix(?:es|ed|ing)?|remov(?:e|es|ed|ing)|renam(?:e|es|ed|ing)|"
    r"gains?|record(?:s|ed|ing)?)\b",
    re.IGNORECASE,
)


def _strip_invocations(text: str) -> str:
    """Drop command invocations such as `bun exact.mjs verify`, with their backticks."""

    def drop_span(match: re.Match[str]) -> str:
        return " " if _INVOKED_SCRIPT_RE.search(match.group(0)) else match.group(0)

    without_spans = re.sub(r"`[^`\n]*`", drop_span, text)
    return _INVOKED_SCRIPT_RE.sub(" ", without_spans)


def edit_intent_text(text: str) -> str:
    """Return ticket text with read-only reading directives and command invocations removed.

    What is left is the text that can name an edit target. A file that is cited in a
    "Read ... first" footer and also named in the body of the ticket stays, because only the
    read-only span is removed, not every mention of the file.
    """
    if not text:
        return ""

    # Parentheses that hold a command are a doc hint, e.g. (`bun tool.mjs docs x`; `docs/y.md`).
    def drop_command_paren(match: re.Match[str]) -> str:
        return " " if _INVOKED_SCRIPT_RE.search(match.group(0)) else match.group(0)

    cleaned = re.sub(r"\([^()\n]*\)", drop_command_paren, text)
    cleaned = _READ_ONLY_PAREN_RE.sub(" ", cleaned)

    kept_lines: list[str] = []
    in_read_only_section = False
    for line_idx, line in enumerate(cleaned.split("\n")):
        stripped = line.strip()
        if line_idx == 0:
            # The first line is the title: the subject of the ticket, never a reading list.
            kept_lines.append(line)
            continue
        if stripped.startswith("#"):
            in_read_only_section = bool(_READ_ONLY_HEADING_RE.match(stripped))
            if in_read_only_section:
                continue
        if in_read_only_section:
            continue
        lead = _LINE_LEAD_RE.match(line)
        prefix = lead.group(0) if lead else ""
        body = line[len(prefix) :]
        kept = [
            sentence
            for sentence in _SENTENCE_SPLIT_RE.split(body)
            if not _is_read_only_sentence(sentence)
        ]
        kept_lines.append(prefix + " ".join(kept))
    return _strip_invocations("\n".join(kept_lines))


def _path_tokens(text: str) -> set[str]:
    out: set[str] = set()
    for raw in re.findall(r"[A-Za-z0-9_./-]+", text or ""):
        tok = raw.strip().lstrip("./").rstrip(".,:;)")
        if tok:
            out.add(tok)
    return out


def _path_named_in(path: str, tokens: set[str]) -> bool:
    if path in tokens:
        return True
    return any("/" in tok and path.endswith(f"/{tok}") for tok in tokens)


def _reference_docs_with_edit_intent(edit_text: str) -> set[str]:
    """Instruction and glossary files (lowercase basenames) that the ticket means to edit.

    A bare mention such as "follow AGENTS.md" is not an edit. The file counts when it is in
    the title, or follows an edit verb in the same sentence ("Add Session Fork to GLOSSARY.md").
    """
    found: set[str] = set()
    lines = (edit_text or "").split("\n")
    for idx, line in enumerate(lines):
        for sentence in _SENTENCE_SPLIT_RE.split(line):
            for tok in _path_tokens(sentence):
                base = tok.rsplit("/", 1)[-1].lower()
                if base not in _REFERENCE_DOC_BASENAMES:
                    continue
                before = sentence[: sentence.find(tok)]
                if idx == 0 or _DOC_EDIT_VERB_RE.search(before):
                    found.add(base)
    return found


def find_edit_target_locked_files(
    text: str, in_flight_files: dict[str, list[int]]
) -> list[dict[str, Any]]:
    """Match files a ticket means to edit against files locked by open PRs.

    Reading directives ("Read `docs/x.md` first") and command invocations are ignored, so
    an open docs PR does not lock every ticket that links to that doc as background.
    """
    if not text or not in_flight_files:
        return []
    intent = edit_intent_text(text)
    edited_reference_docs = _reference_docs_with_edit_intent(intent)
    hits = _find_mentioned_locked_files(intent, in_flight_files)
    return [
        h
        for h in hits
        if h["path"].rsplit("/", 1)[-1].lower() not in _REFERENCE_DOC_BASENAMES
        or h["path"].rsplit("/", 1)[-1].lower() in edited_reference_docs
    ]


def find_edit_target_settled_files(
    text: str, settled_review_files: dict[str, dict[str, Any]]
) -> list[dict[str, Any]]:
    if not text or not settled_review_files:
        return []
    as_pr_list = {p: [int(info["pr"])] for p, info in settled_review_files.items()}
    hits = find_edit_target_locked_files(text, as_pr_list)
    return [{"path": h["path"], **settled_review_files[h["path"]]} for h in hits]


def split_code_and_reference_files(
    files: list[str],
    cfg: dict[str, Any] | None = None,
    *,
    text: str = "",
) -> dict[str, list[str]]:
    """Split mentioned files into code/test edit targets, docs targets, and reference links.

    With the ticket `text`, a file named only in a reading directive or a command invocation
    is a reference, and an instruction or glossary file the ticket means to edit is a docs
    target. Without text the split falls back to file names alone.
    """
    out: dict[str, list[str]] = {"code": [], "docs": [], "reference": []}
    if not text:
        for path in files:
            out[_classify_overlap_file(path, cfg)].append(path)
        return out
    intent = edit_intent_text(text)
    intent_tokens = _path_tokens(intent)
    edited_reference_docs = _reference_docs_with_edit_intent(intent)
    for path in files:
        base = path.rsplit("/", 1)[-1].lower()
        if base in _REFERENCE_DOC_BASENAMES:
            out["docs" if base in edited_reference_docs else "reference"].append(path)
        elif not _path_named_in(path, intent_tokens):
            out["reference"].append(path)
        else:
            out[_classify_overlap_file(path, cfg)].append(path)
    return out


_NON_CODE_TITLE_RE = re.compile(
    r"^\s*(?:spike|research(?:\s+note)?|docs?|documentation)\s*[:\u2013\u2014-]", re.IGNORECASE
)
_NON_CODE_PROSE_RE = re.compile(
    r"no\s+production\s+code|the\s+note\s+is\s+the\s+deliverable|\bdocs?[- ]only\b|"
    r"\bdocumentation[- ]only\b",
    re.IGNORECASE,
)
_CODE_VERIFICATION_RE = re.compile(r"\bverif(?:y|ies|ied)\b|\btests?\b|\btype-?checks?\b", re.I)
_DOC_DELIVERABLE_RE = re.compile(
    r"\b(?:update|add|extend|write|document|revise|amend|create)\b[^.\n]{0,120}"
    r"\.(?:md|mdx|rst)\b|`docs/[^`\n]*`\s+gains\b",
    re.IGNORECASE,
)
_DOC_CREATE_VERB_RE = re.compile(r"\b(?:create|add|write|new|draft|start)\b", re.IGNORECASE)


def _is_non_code_ticket(
    rec: dict[str, Any],
    split: dict[str, list[str]],
    *,
    text: str = "",
    tracked_repo_files: list[str] | None = None,
    shared_surface: list[str] | None = None,
) -> bool:
    """Spikes, research, and docs-only tickets stay out of code bundles."""
    for lbl in rec.get("labels") or []:
        if _NON_CODE_TICKET_LABEL_RE.search(str(lbl)):
            return True
    if _NON_CODE_TITLE_RE.match(str(rec.get("title") or "")):
        return True
    if text and _NON_CODE_PROSE_RE.search(text):
        return True
    if split["code"] or not split["docs"]:
        return False

    docs = list(split["docs"])
    if tracked_repo_files:
        # A doc path that is not in the repo is an outside reference (a framework recipe,
        # for example) unless the ticket says to create it.
        tracked = set(tracked_repo_files)
        intent = edit_intent_text(text) if text else ""

        def says_to_create(path: str) -> bool:
            for sentence in _SENTENCE_SPLIT_RE.split(intent.replace("\n", " \n ")):
                pos = sentence.find(path)
                if pos >= 0 and _DOC_CREATE_VERB_RE.search(sentence[:pos]):
                    return True
            return False

        docs = [d for d in docs if d in tracked or says_to_create(d)]
        if not docs:
            return False
    if (
        shared_surface
        and text
        and _CODE_VERIFICATION_RE.search(text)
        and not _DOC_DELIVERABLE_RE.search(edit_intent_text(text))
    ):
        # A compact app whose ticket asks for a verified build and names no doc to write is
        # a code slice that happens to cite docs.
        return False
    return True


def _infer_shared_code_surface(
    cfg: dict[str, Any] | None, tracked_repo_files: list[str] | None
) -> list[str]:
    """Core code files that every feature slice in a compact app is expected to touch.

    Uses the concrete (non-wildcard) entries of `shared_contract_patterns` that are code
    files, or, failing that, every source file of a repo that has at most eight of them.
    """
    conf = cfg or {}
    tracked = list(tracked_repo_files or [])
    tracked_set = set(tracked)
    test_globs = _config_str_list(conf, "test_file_globs") or list(
        DEFAULT_CONFIG.get("test_file_globs") or []
    )

    def is_core_code(path: str) -> bool:
        base = path.rsplit("/", 1)[-1].lower()
        if base in _MANIFEST_BASENAMES or base.startswith("."):
            return False
        if _classify_overlap_file(path, conf) != "code":
            return False
        return not matches_any_pattern(path, test_globs)

    surface: list[str] = []
    for pat in _config_str_list(conf, "shared_contract_patterns"):
        if any(ch in pat for ch in "*?["):
            continue
        norm = pat.strip().lstrip("./")
        if norm and is_core_code(norm) and (not tracked_set or norm in tracked_set):
            surface.append(norm)
    if surface:
        return sorted(set(surface))[:MAX_INFERRED_SHARED_FILES]

    sources = [
        p
        for p in tracked
        if "." in p.rsplit("/", 1)[-1]
        and p.rsplit(".", 1)[-1].lower() in _SOURCE_FILE_EXTS
        and is_core_code(p)
    ]
    if 0 < len(sources) <= MAX_INFERRED_SHARED_FILES:
        return sorted(sources)
    return []


def _bundle_group_keys(rec: dict[str, Any]) -> list[str]:
    areas = sorted(str(lbl) for lbl in (rec.get("labels") or []) if str(lbl).startswith("area:"))
    if areas:
        return areas
    epic = rec.get("epic")
    if isinstance(epic, int) and epic > 0:
        return [f"epic:#{epic}"]
    milestone = str(rec.get("milestone") or "").strip()
    if milestone:
        return [f"milestone:{milestone}"]
    return ["shared-app"]


def _compute_bundle_candidates(
    dispatchable_ready: list[dict[str, Any]],
    *,
    cfg: dict[str, Any] | None = None,
    tracked_repo_files: list[str] | None = None,
    active_edit_files: dict[str, list[int]] | None = None,
) -> list[dict[str, Any]]:
    """Group 2-3 ready code tickets that will edit the same files into one compound worker.

    Tickets are grouped by `area:*` label, else parent epic, else milestone, else one
    shared bucket, and bundled when their code files overlap. A feature ticket that names
    no code file inherits the repo's compact shared code surface when one exists. Spikes,
    research, and docs-only tickets are never bundled, and links to instruction or glossary
    files never count as overlap.
    """
    shared_surface = _infer_shared_code_surface(cfg, tracked_repo_files)
    file_sets: dict[int, set[str]] = {}
    inferred_nums: set[int] = set()
    item_by_num: dict[int, dict[str, Any]] = {}
    depends: dict[int, set[int]] = {}
    by_key: dict[str, list[int]] = {}

    for rec in dispatchable_ready:
        num = int(rec["number"])
        raw_files = [str(f) for f in (rec.get("mentioned_files") or [])]
        # Records from `backlog` carry the text-aware split and verdict. Records built by
        # hand may carry a `body` instead, or only file names.
        body = str(rec.get("body") or "")
        rec_text = f"{rec.get('title') or ''}\n{body}" if body else ""
        split = split_code_and_reference_files(raw_files, cfg, text=rec_text)
        if isinstance(rec.get("code_overlap_files"), list):
            split["code"] = [str(f) for f in rec["code_overlap_files"]]
        if isinstance(rec.get("doc_overlap_files"), list):
            split["docs"] = [str(f) for f in rec["doc_overlap_files"]]
        if isinstance(rec.get("non_code_ticket"), bool):
            non_code = rec["non_code_ticket"]
        else:
            non_code = _is_non_code_ticket(
                rec,
                split,
                text=rec_text,
                tracked_repo_files=tracked_repo_files,
                shared_surface=shared_surface,
            )
        if non_code:
            continue
        code_files = set(split["code"])
        if not code_files:
            if not shared_surface:
                continue
            code_files = set(shared_surface)
            inferred_nums.add(num)
        file_sets[num] = code_files
        item_by_num[num] = rec
        depends[num] = {
            int(n)
            for n in [*(rec.get("open_blockers") or []), *(rec.get("depends_on_refs") or [])]
            if isinstance(n, int) or str(n).isdigit()
        }
        for key in _bundle_group_keys(rec):
            by_key.setdefault(key, []).append(num)

    def related(a: int, b: int) -> bool:
        return b in depends.get(a, set()) or a in depends.get(b, set())

    seen_issue_tuples: set[tuple[int, ...]] = set()
    candidates: list[dict[str, Any]] = []
    overlap_group = 0

    for area in sorted(by_key):
        nums = sorted(set(by_key[area]))
        if len(nums) < 2:
            continue

        # Connected components by overlapping code files
        visited: set[int] = set()
        for root_num in nums:
            if root_num in visited:
                continue
            comp: list[int] = []
            queue = [root_num]
            visited.add(root_num)
            while queue:
                cur = queue.pop(0)
                comp.append(cur)
                for other in nums:
                    if other not in visited and (file_sets[cur] & file_sets[other]):
                        visited.add(other)
                        queue.append(other)
            if len(comp) < 2:
                continue
            overlap_group += 1
            remaining = sorted(comp)
            while len(remaining) >= 2:
                target_k = 2 if len(remaining) in {2, 4} else 3
                group = [remaining[0]]
                while len(group) < target_k:
                    group_files = set().union(*(file_sets[g] for g in group))
                    best_num: int | None = None
                    best_overlap = 0
                    for cand_num in remaining:
                        if cand_num in group or any(related(cand_num, g) for g in group):
                            continue
                        ov = len(group_files & file_sets[cand_num])
                        if ov > best_overlap:
                            best_overlap = ov
                            best_num = cand_num
                    if best_num is None:
                        break
                    group.append(best_num)
                for g in group:
                    remaining.remove(g)
                if len(group) < 2:
                    continue
                sorted_group = tuple(sorted(group))
                if sorted_group in seen_issue_tuples:
                    continue
                seen_issue_tuples.add(sorted_group)
                all_files = sorted(set().union(*(file_sets[g] for g in sorted_group)))
                shared_files = sorted(
                    f for f in all_files if sum(1 for g in sorted_group if f in file_sets[g]) >= 2
                )
                # Tickets on the inferred shared files never typed those paths, so an open
                # PR editing them is found by comparing the bundle's files, not ticket text.
                active_overlaps = sorted(
                    {
                        m["path"]
                        for g in sorted_group
                        for m in (item_by_num[g].get("mentioned_active_edit_files") or [])
                    }
                    | (set(all_files) & set(active_edit_files or {}))
                )
                inferred_members = [g for g in sorted_group if g in inferred_nums]
                candidates.append(
                    {
                        "area": area,
                        "issues": list(sorted_group),
                        "shared_files": shared_files,
                        "all_mentioned_files": all_files,
                        "active_edit_overlaps": active_overlaps,
                        "branch_slug": "dev-" + "-".join(str(g) for g in sorted_group),
                        "closes_clause": ", ".join(f"Closes #{g}" for g in sorted_group),
                        "overlap_source": "shared_contract" if inferred_members else "explicit",
                        "inferred_shared_files": list(shared_surface) if inferred_members else [],
                        "inferred_issues": inferred_members,
                        # Bundles with the same overlap_group edit the same files and must
                        # merge one after another, not in the same wave.
                        "overlap_group": overlap_group,
                    }
                )

    candidates.sort(key=lambda c: (c["issues"][0], c["area"]))
    return candidates


def inspect_main_relation(
    repo_dir: Path,
    head_oid: str,
    changed_files: list[str],
    changed_files_truncated: bool,
    *,
    base_branch: str = "main",
    shared_patterns: list[str] | tuple[str, ...] = (),
) -> dict[str, Any]:
    """Compute base-branch relation, overlaps, and whether a scratch trial merge is needed."""
    info: dict[str, Any] = {
        "contains_origin_main": None,
        "merge_base_oid": None,
        "main_advanced_files": [],
        "overlapping_files_with_main": [],
        "shared_contract_advanced_on_main": [],
        "needs_trial_merge_gate": True,
    }
    if not head_oid or not repo_dir.exists():
        return info
    has_commit = subprocess.run(
        ["git", "-C", str(repo_dir), "cat-file", "-e", f"{head_oid}^{{commit}}"],
        capture_output=True,
    )
    if has_commit.returncode != 0:
        return info
    base_ref = f"origin/{base_branch}"
    anc = subprocess.run(
        ["git", "-C", str(repo_dir), "merge-base", "--is-ancestor", base_ref, head_oid],
        capture_output=True,
    )
    contains_main = anc.returncode == 0
    info["contains_origin_main"] = contains_main
    if contains_main:
        info["needs_trial_merge_gate"] = False
        return info

    mb = subprocess.run(
        ["git", "-C", str(repo_dir), "merge-base", base_ref, head_oid],
        capture_output=True,
        text=True,
    )
    if mb.returncode != 0 or not mb.stdout.strip():
        return info
    mb_oid = mb.stdout.strip()
    info["merge_base_oid"] = mb_oid[:7]

    diff_res = subprocess.run(
        ["git", "-C", str(repo_dir), "diff", "--name-only", f"{mb_oid}..{base_ref}"],
        capture_output=True,
        text=True,
    )
    if diff_res.returncode != 0:
        return info
    main_adv = sorted({ln.strip() for ln in diff_res.stdout.splitlines() if ln.strip()})
    overlaps = sorted(set(changed_files) & set(main_adv))
    shared_hit = sorted(p for p in main_adv if matches_any_pattern(p, shared_patterns))
    info["main_advanced_files"] = main_adv
    info["overlapping_files_with_main"] = overlaps
    info["shared_contract_advanced_on_main"] = shared_hit
    info["needs_trial_merge_gate"] = bool(changed_files_truncated or overlaps or shared_hit)
    return info


_MERGE_CHECK_MIN_GIT = (2, 38)
_GIT_VERSION_CACHE: list[tuple[int, ...] | None] = []
_OLD_GIT_NOTICE_SHOWN: set[str] = set()


def _git_version() -> tuple[int, ...] | None:
    """The installed git version as a tuple of numbers, or None when it cannot be read."""
    if not _GIT_VERSION_CACHE:
        version: tuple[int, ...] | None = None
        try:
            proc = subprocess.run(["git", "--version"], capture_output=True, text=True)
            found = re.search(r"(\d+)\.(\d+)(?:\.(\d+))?", proc.stdout or "")
            if proc.returncode == 0 and found:
                version = tuple(int(part) for part in found.groups() if part is not None)
        except OSError:
            version = None
        _GIT_VERSION_CACHE.append(version)
    return _GIT_VERSION_CACHE[0]


def _git_too_old_for_merge_check() -> bool:
    """True, with one warning per run, when git cannot do the automatic-merge comparison."""
    version = _git_version()
    if version is None or version[:2] >= _MERGE_CHECK_MIN_GIT:
        return False
    shown = ".".join(str(part) for part in version)
    if shown not in _OLD_GIT_NOTICE_SHOWN:
        _OLD_GIT_NOTICE_SHOWN.add(shown)
        print(
            f"warning: git {shown} is too old for the merge check, which needs git 2.38 or "
            "newer. Until git is upgraded, every merge of the base branch into a pull "
            "request needs a new adversarial review.",
            file=sys.stderr,
        )
    return True


def is_pure_main_merge_since_adv_lgtm(
    repo_dir: Path,
    last_adv_short_oid: str | None,
    head_oid: str,
    changed_files: list[str],
    *,
    base_branch: str = "main",
) -> bool:
    """Return True if commits after last_adv_short_oid only merge origin/<base> forward.

    Every commit made since the review must either come from the base branch or be a merge
    commit that is exactly what git produces by itself for its two parents. A hand edit in
    the merge commit is new code that nobody reviewed. So is a conflict that a person
    settled, including by taking one side whole: that choice can drop a change the base
    branch made. Both need a new review. `changed_files` is kept for callers; it no longer
    widens what a merge commit may change. Needs `git merge-tree --write-tree` (git 2.38);
    with an older git the answer is False and one warning is printed.
    """
    if not last_adv_short_oid or not repo_dir.exists():
        return False
    rev = subprocess.run(
        ["git", "-C", str(repo_dir), "rev-parse", "--verify", f"{last_adv_short_oid}^{{commit}}"],
        capture_output=True,
        text=True,
    )
    if rev.returncode != 0 or not rev.stdout.strip():
        return False
    adv_oid = rev.stdout.strip()
    if adv_oid == head_oid:
        return True
    is_anc = subprocess.run(
        ["git", "-C", str(repo_dir), "merge-base", "--is-ancestor", adv_oid, head_oid],
        capture_output=True,
    )
    if is_anc.returncode != 0:
        return False
    base_ref = f"origin/{base_branch}"
    non_merges = subprocess.run(
        [
            "git",
            "-C",
            str(repo_dir),
            "rev-list",
            "--no-merges",
            f"{adv_oid}..{head_oid}",
            f"^{base_ref}",
        ],
        capture_output=True,
        text=True,
    )
    if non_merges.returncode != 0 or non_merges.stdout.strip():
        return False
    merges = subprocess.run(
        [
            "git",
            "-C",
            str(repo_dir),
            "rev-list",
            "--merges",
            "--parents",
            f"{adv_oid}..{head_oid}",
            f"^{base_ref}",
        ],
        capture_output=True,
        text=True,
    )
    merge_rows = [ln.split() for ln in merges.stdout.splitlines() if ln.strip()]
    if merges.returncode != 0 or not merge_rows:
        return False
    if _git_too_old_for_merge_check():
        return False
    for row in merge_rows:
        if len(row) != 3:
            return False  # a merge of more than two parents is never judged pure
        m_oid, parent_one, parent_two = row
        auto = subprocess.run(
            ["git", "-C", str(repo_dir), "merge-tree", "--write-tree", parent_one, parent_two],
            capture_output=True,
            text=True,
        )
        # Exit 0 means git merged the two parents with no conflict; its first output line
        # is the tree it produced. Anything else (a conflict, or an older git) is not pure.
        if auto.returncode != 0 or not auto.stdout.strip():
            return False
        actual = subprocess.run(
            ["git", "-C", str(repo_dir), "rev-parse", "--verify", f"{m_oid}^{{tree}}"],
            capture_output=True,
            text=True,
        )
        if actual.returncode != 0 or actual.stdout.strip() != auto.stdout.split()[0]:
            return False
    return True


_REST_EPIC_HINT_RE = re.compile(
    r"\b(?:Parent\s*:\s*Epic|Part\s+of)\s+#(\d+)\b",
    re.IGNORECASE,
)

_REST_MERGEABLE_STATE_MAP: dict[str, str] = {
    "clean": "CLEAN",
    "dirty": "DIRTY",
    "blocked": "BLOCKED",
    "behind": "BEHIND",
    "unstable": "UNSTABLE",
    "has_hooks": "HAS_HOOKS",
    "draft": "DRAFT",
}


_REST_PARENT_ISSUE_URL_RE = re.compile(r"/issues/(\d+)(?:[/?#]|$)")


def _rest_issue_has_open_blockers(raw: dict[str, Any]) -> bool:
    summary = raw.get("issue_dependencies_summary")
    if not isinstance(summary, dict):
        return False
    try:
        return int(summary.get("blocked_by") or 0) > 0
    except (TypeError, ValueError):
        return False


def _fetch_rest_issue_blocked_by(
    remote: RemoteRepoInfo,
    issue_num: int,
    *,
    gh_cli: str,
) -> list[dict[str, Any]]:
    endpoint = (
        f"repos/{remote.owner}/{remote.name}/issues/{issue_num}/dependencies/blocked_by"
        "?per_page=100"
    )
    try:
        deps = gh_rest_json(gh_cli, endpoint, host=remote.host)
    except Exception:
        return []
    if not isinstance(deps, list):
        return []
    out: list[dict[str, Any]] = []
    for b in deps:
        if not isinstance(b, dict):
            continue
        b_num = int(b.get("number") or 0)
        if b_num > 0:
            out.append({"number": b_num, "state": str(b.get("state") or "open").upper()})
    return out


def _normalize_rest_issue_to_gql_node(
    raw: dict[str, Any],
    remote: RemoteRepoInfo,
    *,
    blocked_by_nodes: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    num = int(raw.get("number") or 0)
    body = str(raw.get("body") or "")
    epic_match = _REST_EPIC_HINT_RE.search(body)
    parent_node: dict[str, Any] | None = (
        {"number": int(epic_match.group(1)), "title": ""} if epic_match else None
    )
    if parent_node is None:
        parent_url = str(raw.get("parent_issue_url") or "")
        parent_url_match = _REST_PARENT_ISSUE_URL_RE.search(parent_url)
        if parent_url_match:
            parent_num = int(parent_url_match.group(1))
            if parent_num > 0 and parent_num != num:
                parent_node = {"number": parent_num, "title": ""}
    raw_labels = raw.get("labels") or []
    label_nodes = [
        {"name": str(lbl.get("name") if isinstance(lbl, dict) else lbl)}
        for lbl in raw_labels
        if (lbl.get("name") if isinstance(lbl, dict) else lbl)
    ]
    raw_assignees = raw.get("assignees") or []
    assignee_nodes = [
        {"login": str(a.get("login"))}
        for a in raw_assignees
        if isinstance(a, dict) and a.get("login")
    ]
    milestone_obj = raw.get("milestone")
    return {
        "id": str(raw.get("node_id") or f"rest-issue-{num}"),
        "number": num,
        "title": str(raw.get("title") or f"Issue #{num}"),
        "body": body,
        "state": str(raw.get("state") or "open").upper(),
        "url": str(raw.get("html_url") or f"{remote.web_base_url}/issues/{num}"),
        "milestone": (
            {"title": str(milestone_obj.get("title"))}
            if isinstance(milestone_obj, dict) and milestone_obj.get("title")
            else None
        ),
        "assignees": {"nodes": assignee_nodes},
        "labels": {"nodes": label_nodes},
        "parent": parent_node,
        "blockedBy": {"nodes": list(blocked_by_nodes or [])},
    }


def _fetch_open_issues_via_rest_with_meta(
    remote: RemoteRepoInfo,
    *,
    gh_cli: str,
) -> tuple[list[dict[str, Any]], bool]:
    raw_items: list[dict[str, Any]] = []
    for page in range(1, 11):
        endpoint = (
            f"repos/{remote.owner}/{remote.name}/issues"
            f"?state=open&sort=created&direction=asc&per_page=100&page={page}"
        )
        batch = gh_rest_json(gh_cli, endpoint, host=remote.host)
        if not isinstance(batch, list):
            if page == 1:
                raise RuntimeError("Unexpected non-list REST issues payload")
            break
        if not batch:
            break
        for item in batch:
            if not isinstance(item, dict) or "pull_request" in item:
                continue
            if int(item.get("number") or 0) > 0:
                raw_items.append(item)
        if len(batch) < 100:
            break

    has_dep_summary = any(
        isinstance(it.get("issue_dependencies_summary"), dict) for it in raw_items
    )
    blocked_nums = [int(it["number"]) for it in raw_items if _rest_issue_has_open_blockers(it)]
    deps_by_issue: dict[int, list[dict[str, Any]]] = {}
    if blocked_nums:
        max_workers = min(6, len(blocked_nums))
        with ThreadPoolExecutor(max_workers=max_workers) as pool:
            futures = {
                pool.submit(_fetch_rest_issue_blocked_by, remote, n, gh_cli=gh_cli): n
                for n in blocked_nums
            }
            for fut, num in futures.items():
                try:
                    deps_by_issue[num] = fut.result()
                except Exception:
                    deps_by_issue[num] = []

    nodes = [
        _normalize_rest_issue_to_gql_node(
            item,
            remote,
            blocked_by_nodes=deps_by_issue.get(int(item["number"])),
        )
        for item in raw_items
    ]
    return nodes, has_dep_summary


def _fetch_open_issues_via_rest(
    remote: RemoteRepoInfo,
    *,
    gh_cli: str,
) -> list[dict[str, Any]]:
    nodes, _ = _fetch_open_issues_via_rest_with_meta(remote, gh_cli=gh_cli)
    return nodes


def _derive_rest_review_decision(reviews: list[dict[str, Any]]) -> str:
    latest_by_author: dict[str, str] = {}
    for rev in reviews:
        if not isinstance(rev, dict):
            continue
        author = str((rev.get("user") or {}).get("login") or "")
        state = str(rev.get("state") or "").upper()
        if not author or author.endswith("[bot]"):
            continue
        if state in {"APPROVED", "CHANGES_REQUESTED", "DISMISSED"}:
            latest_by_author[author] = state
    states = set(latest_by_author.values())
    if "CHANGES_REQUESTED" in states:
        return "CHANGES_REQUESTED"
    if "APPROVED" in states:
        return "APPROVED"
    return ""


_REST_PAGE_SIZE = 100
_REST_MAX_PAGES = 30

# Names used in a pull request node's `fetchGaps` list. Each one says that part of the
# pull request could not be read in full, so nothing may be concluded from its absence.
FETCH_GAP_REVIEW_THREADS = "review_threads"
FETCH_GAP_CHECKS = "checks"
FETCH_GAP_COMMENTS = "comments"
FETCH_GAP_REVIEWS = "reviews"
FETCH_GAP_DETAILS = "details"


def _note_fetch_gap(node: dict[str, Any], gap: str) -> None:
    gaps = node.setdefault("fetchGaps", [])
    if gap not in gaps:
        gaps.append(gap)


def _rest_list_all_pages(
    gh_cli: str, remote: RemoteRepoInfo, endpoint: str
) -> tuple[list[dict[str, Any]], bool]:
    """Read every page of a REST list.

    The flag is False when a page failed or the page limit was reached, so that a caller
    can tell "there are none" from "could not be read".
    """
    sep = "&" if "?" in endpoint else "?"
    items: list[dict[str, Any]] = []
    for page in range(1, _REST_MAX_PAGES + 1):
        try:
            raw = gh_rest_json(
                gh_cli,
                f"{endpoint}{sep}per_page={_REST_PAGE_SIZE}&page={page}",
                host=remote.host,
            )
        except Exception:
            return items, False
        if not isinstance(raw, list):
            return items, False
        items.extend(x for x in raw if isinstance(x, dict))
        if len(raw) < _REST_PAGE_SIZE:
            return items, True
    return items, False


def _rest_comment_to_node(c: dict[str, Any]) -> dict[str, Any]:
    return {
        "databaseId": c.get("id"),
        "author": {"login": str((c.get("user") or {}).get("login") or "")},
        "createdAt": c.get("created_at"),
        "body": str(c.get("body") or ""),
    }


def _rest_review_to_node(r: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": str(r.get("node_id") or r.get("id") or ""),
        "databaseId": r.get("id"),
        "state": str(r.get("state") or "").upper(),
        "submittedAt": r.get("submitted_at"),
        "author": {"login": str((r.get("user") or {}).get("login") or "")},
        "commit": {"oid": str(r.get("commit_id") or "")},
        "body": str(r.get("body") or ""),
    }


def _mark_truncated_connections(node: dict[str, Any]) -> dict[str, Any]:
    """Record which lists of a rich-query node were cut off by the page size."""
    threads = node.get("reviewThreads") or {}
    if (threads.get("pageInfo") or {}).get("hasNextPage"):
        _note_fetch_gap(node, FETCH_GAP_REVIEW_THREADS)
    for commit_node in (node.get("commits") or {}).get("nodes") or []:
        rollup = (commit_node.get("commit") or {}).get("statusCheckRollup") or {}
        if ((rollup.get("contexts") or {}).get("pageInfo") or {}).get("hasNextPage"):
            _note_fetch_gap(node, FETCH_GAP_CHECKS)
    return node


def _safe_parse_iso_timestamp(ts: Any) -> datetime | None:
    if not isinstance(ts, str) or not ts.strip():
        return None
    try:
        return parse_iso_timestamp(ts.strip())
    except ValueError:
        return None


def _parse_numeric_check_id(raw_id: Any) -> int | None:
    if isinstance(raw_id, bool) or raw_id is None:
        return None
    if isinstance(raw_id, int):
        return raw_id
    if isinstance(raw_id, str):
        s = raw_id.strip()
        if s.isdigit():
            return int(s)
    return None


def _check_context_kind_and_name(ctx: dict[str, Any]) -> tuple[str, str]:
    raw_type = str(ctx.get("__typename") or "").strip()
    if raw_type == "StatusContext" or (not raw_type and "context" in ctx and "name" not in ctx):
        return "StatusContext", str(ctx.get("context") or "status")
    return "CheckRun", str(ctx.get("name") or "check")


def _check_run_workflow_name(ctx: dict[str, Any]) -> str:
    wf = str(ctx.get("workflowName") or ctx.get("workflow_name") or "").strip()
    if wf:
        return wf
    suite = ctx.get("checkSuite") or ctx.get("check_suite")
    if isinstance(suite, dict):
        wrun = suite.get("workflowRun") or suite.get("workflow_run")
        if isinstance(wrun, dict):
            wobj = wrun.get("workflow")
            if isinstance(wobj, dict):
                wf = str(wobj.get("name") or "").strip()
                if wf:
                    return wf
    return ""


def _check_run_suite_scope(ctx: dict[str, Any]) -> tuple[str, str]:
    """Scope CheckRun grouping by workflow name (or check suite id when workflow is unknown)."""
    wf = _check_run_workflow_name(ctx)
    if wf:
        return "wf", wf
    raw_suite_id = ctx.get("check_suite_id")
    if raw_suite_id is None:
        suite = ctx.get("checkSuite") or ctx.get("check_suite")
        if isinstance(suite, dict):
            raw_suite_id = (
                suite.get("id") if suite.get("id") is not None else suite.get("databaseId")
            )
    suite_id = _parse_numeric_check_id(raw_suite_id)
    if suite_id is not None:
        return "suite", str(suite_id)
    if isinstance(raw_suite_id, str) and raw_suite_id.strip():
        return "suite", raw_suite_id.strip()
    return "unknown", ""


def _needs_suite_workflow_lookup(runs: list[dict[str, Any]]) -> bool:
    counts: dict[str, int] = {}
    for cr in runs:
        if isinstance(cr, dict):
            cname = str(cr.get("name") or "check")
            counts[cname] = counts.get(cname, 0) + 1
    for cr in runs:
        if not isinstance(cr, dict):
            continue
        cname = str(cr.get("name") or "check")
        if counts.get(cname, 0) < 2 or _check_run_workflow_name(cr):
            continue
        suite = cr.get("check_suite") or cr.get("checkSuite")
        raw_sid = cr.get("check_suite_id")
        if raw_sid is None and isinstance(suite, dict):
            raw_sid = suite.get("id") if suite.get("id") is not None else suite.get("databaseId")
        if _parse_numeric_check_id(raw_sid) is not None:
            return True
    return False


def _suite_workflows_from_actions_runs(resp: Any) -> dict[int, str]:
    suite_workflows: dict[int, str] = {}
    if not isinstance(resp, dict):
        return suite_workflows
    for wr in resp.get("workflow_runs") or []:
        if not isinstance(wr, dict):
            continue
        sid = _parse_numeric_check_id(wr.get("check_suite_id"))
        if sid is None:
            continue
        wf_id = _parse_numeric_check_id(wr.get("workflow_id"))
        wf_name = str(wr.get("name") or "").strip()
        if wf_id is not None:
            suite_workflows[sid] = f"id:{wf_id}"
        elif wf_name:
            suite_workflows[sid] = wf_name
    return suite_workflows


def _apply_rest_suite_workflows(
    runs: list[dict[str, Any]], suite_workflows: dict[int, str]
) -> list[dict[str, Any]]:
    enriched: list[dict[str, Any]] = []
    for cr in runs:
        if not isinstance(cr, dict):
            continue
        suite = cr.get("check_suite") or cr.get("checkSuite")
        raw_sid = cr.get("check_suite_id")
        if raw_sid is None and isinstance(suite, dict):
            raw_sid = suite.get("id") if suite.get("id") is not None else suite.get("databaseId")
        sid = _parse_numeric_check_id(raw_sid)
        wf_existing = _check_run_workflow_name(cr)
        wf_resolved = wf_existing or (suite_workflows.get(sid, "") if sid is not None else "")
        if wf_resolved or sid is not None:
            copy_cr = dict(cr)
            if wf_resolved and not wf_existing:
                copy_cr["workflowName"] = wf_resolved
            if sid is not None and copy_cr.get("check_suite_id") is None:
                copy_cr["check_suite_id"] = sid
            enriched.append(copy_cr)
        else:
            enriched.append(cr)
    return enriched


def deduplicate_check_contexts(
    contexts: list[dict[str, Any]] | tuple[dict[str, Any], ...],
) -> list[dict[str, Any]]:
    """Keep only the newest run or status per workflow+check name across GraphQL, REST, and CLI."""
    winners: dict[
        tuple[str, tuple[str, str], str], tuple[tuple[Any, ...], int, dict[str, Any]]
    ] = {}
    for idx, ctx in enumerate(contexts):
        if not isinstance(ctx, dict):
            continue
        kind, cname = _check_context_kind_and_name(ctx)
        if kind == "StatusContext":
            scope = ("", "")
            state = str(ctx.get("state") or "").upper()
            is_incomplete = state == "PENDING"
            primary_dt = _safe_parse_iso_timestamp(
                ctx.get("createdAt") or ctx.get("updated_at") or ctx.get("created_at")
            )
            completed_dt = None
        else:
            scope = _check_run_suite_scope(ctx)
            status = str(ctx.get("status") or "").upper()
            is_incomplete = status != "COMPLETED"
            started_dt = _safe_parse_iso_timestamp(ctx.get("startedAt") or ctx.get("started_at"))
            completed_dt = _safe_parse_iso_timestamp(
                ctx.get("completedAt") or ctx.get("completed_at")
            )
            primary_dt = started_dt or completed_dt
        raw_id = ctx.get("databaseId") if ctx.get("databaseId") is not None else ctx.get("id")
        numeric_id = _parse_numeric_check_id(raw_id)
        active_untimestamped = (
            1 if (is_incomplete and primary_dt is None and completed_dt is None) else 0
        )
        rank = (
            active_untimestamped,
            1 if primary_dt is not None else 0,
            primary_dt.timestamp() if primary_dt is not None else 0.0,
            1 if numeric_id is not None else 0,
            numeric_id if numeric_id is not None else 0,
            1 if is_incomplete else 0,
            1 if completed_dt is not None else 0,
            completed_dt.timestamp() if completed_dt is not None else 0.0,
            idx,
        )
        key = (kind, scope, cname)
        prev = winners.get(key)
        if prev is None or rank > prev[0]:
            winners[key] = (rank, idx, ctx)
    return [item[2] for item in sorted(winners.values(), key=lambda entry: entry[1])]


def _rest_check_contexts(
    gh_cli: str, remote: RemoteRepoInfo, head_sha: str
) -> tuple[list[dict[str, Any]], bool]:
    """Every check run and commit status on a commit, over REST, in rich-query shape.

    The flag is False when any call failed or a list could not be read to its end. The
    caller must then treat the check results as unknown, never as "no failures".
    """
    base_ep = f"repos/{remote.owner}/{remote.name}"
    raw_runs: list[dict[str, Any]] = []
    nodes: list[dict[str, Any]] = []
    complete = True
    seen_runs = 0
    for page in range(1, _REST_MAX_PAGES + 1):
        try:
            resp = gh_rest_json(
                gh_cli,
                f"{base_ep}/commits/{head_sha}/check-runs?per_page={_REST_PAGE_SIZE}&page={page}",
                host=remote.host,
            )
        except Exception:
            complete = False
            break
        if not isinstance(resp, dict):
            complete = False
            break
        runs = [cr for cr in (resp.get("check_runs") or []) if isinstance(cr, dict)]
        raw_runs.extend(runs)
        seen_runs += len(runs)
        try:
            total_runs = int(resp.get("total_count") or seen_runs)
        except (TypeError, ValueError):
            total_runs = seen_runs
        if seen_runs >= total_runs or not runs:
            if seen_runs < total_runs:
                complete = False
            break
    else:
        complete = False

    suite_workflows: dict[int, str] = {}
    if _needs_suite_workflow_lookup(raw_runs):
        try:
            runs_resp = gh_rest_json(
                gh_cli,
                f"{base_ep}/actions/runs?head_sha={head_sha}&per_page={_REST_PAGE_SIZE}",
                host=remote.host,
            )
            suite_workflows = _suite_workflows_from_actions_runs(runs_resp)
        except Exception:
            suite_workflows = {}

    for cr in _apply_rest_suite_workflows(raw_runs, suite_workflows):
        item: dict[str, Any] = {
            "__typename": "CheckRun",
            "name": cr.get("name") or "check",
            "status": str(cr.get("status") or "").upper(),
            "conclusion": str(cr.get("conclusion") or "").upper(),
            "startedAt": cr.get("started_at"),
            "completedAt": cr.get("completed_at"),
        }
        if cr.get("id") is not None:
            item["id"] = cr.get("id")
        wf_name = _check_run_workflow_name(cr)
        if wf_name:
            item["workflowName"] = wf_name
        if cr.get("check_suite_id") is not None:
            item["check_suite_id"] = cr.get("check_suite_id")
        nodes.append(item)

    try:
        status_resp = gh_rest_json(
            gh_cli,
            f"{base_ep}/commits/{head_sha}/status?per_page={_REST_PAGE_SIZE}",
            host=remote.host,
        )
    except Exception:
        status_resp = None
    if not isinstance(status_resp, dict):
        complete = False
    else:
        statuses = [st for st in (status_resp.get("statuses") or []) if isinstance(st, dict)]
        for st in statuses:
            item_st: dict[str, Any] = {
                "__typename": "StatusContext",
                "context": st.get("context") or "status",
                "state": str(st.get("state") or "").upper(),
                "createdAt": st.get("updated_at") or st.get("created_at"),
            }
            if st.get("id") is not None:
                item_st["id"] = st.get("id")
            nodes.append(item_st)
        try:
            if int(status_resp.get("total_count") or len(statuses)) > len(statuses):
                complete = False
        except (TypeError, ValueError):
            pass
    return deduplicate_check_contexts(nodes), complete


_REVIEW_THREADS_PAGE_QUERY = """
query($o:String!, $r:String!, $pr:Int!, $after:String) {
  repository(owner: $o, name: $r) {
    pullRequest(number: $pr) {
      reviewThreads(first: 50, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          isResolved
          isOutdated
          path
          line
          comments(first: 10) {
            nodes { databaseId author { login } body createdAt }
          }
        }
      }
    }
  }
}
"""
_REVIEW_THREADS_MAX_PAGES = 20


def _fetch_all_review_threads(
    remote: RemoteRepoInfo, pr_num: int, *, gh_cli: str
) -> list[dict[str, Any]] | None:
    """Every review thread of one pull request, or None when they could not all be read.

    One small query per 50 threads. Used when the wide query cut the list off, and when a
    Ready check needs the resolved state that REST does not carry.
    """
    threads: list[dict[str, Any]] = []
    cursor: str | None = None
    try:
        for _ in range(_REVIEW_THREADS_MAX_PAGES):
            resp = gql(
                _REVIEW_THREADS_PAGE_QUERY,
                gh_cli=gh_cli,
                host=remote.host,
                o=remote.owner,
                r=remote.name,
                pr=int(pr_num),
                after=cursor,
            )
            conn = resp["data"]["repository"]["pullRequest"]["reviewThreads"]
            threads.extend(t for t in (conn.get("nodes") or []) if isinstance(t, dict))
            page_info = conn.get("pageInfo") or {}
            if not page_info.get("hasNextPage"):
                return threads
            cursor = str(page_info.get("endCursor") or "")
            if not cursor:
                return None
    except Exception:
        return None
    return None


def _fill_review_threads(node: dict[str, Any], remote: RemoteRepoInfo, *, gh_cli: str) -> bool:
    """Replace a node's review threads with the full list. False when that failed."""
    num = int(node.get("number") or 0)
    threads = _fetch_all_review_threads(remote, num, gh_cli=gh_cli) if num > 0 else None
    if threads is None:
        return False
    node["reviewThreads"] = {"pageInfo": {"hasNextPage": False}, "nodes": threads}
    node["fetchGaps"] = [g for g in (node.get("fetchGaps") or []) if g != FETCH_GAP_REVIEW_THREADS]
    return True


def _fill_base_branch(node: dict[str, Any], remote: RemoteRepoInfo, *, gh_cli: str) -> bool:
    """Read one pull request's base branch from the code host when it is missing."""
    num = int(node.get("number") or 0)
    if num <= 0:
        return False
    try:
        detail = gh_rest_json(
            gh_cli,
            f"repos/{remote.owner}/{remote.name}/pulls/{num}",
            host=remote.host,
            retries=1,
        )
    except Exception:
        return False
    if not isinstance(detail, dict):
        return False
    base_ref = str((detail.get("base") or {}).get("ref") or "").strip()
    if not base_ref:
        return False
    node["baseRefName"] = base_ref
    return True


def _complete_rich_pr_node(
    node: dict[str, Any], remote: RemoteRepoInfo, *, gh_cli: str
) -> dict[str, Any]:
    """Top up a rich-query node so that nothing on the pull request is left unread.

    The rich query asks for a bounded number of comments, reviews, review threads and
    checks to keep its cost low. When the pull request has more, the rest are read with a
    follow-up call. Anything that still could not be read is recorded in `fetchGaps`.
    """
    num = int(node.get("number") or 0)
    if num <= 0:
        return _mark_truncated_connections(node)
    base_ep = f"repos/{remote.owner}/{remote.name}"

    if ((node.get("reviewThreads") or {}).get("pageInfo") or {}).get("hasNextPage"):
        if not _fill_review_threads(node, remote, gh_cli=gh_cli):
            _note_fetch_gap(node, FETCH_GAP_REVIEW_THREADS)

    head_sha = str(node.get("headRefOid") or "")
    for commit_node in (node.get("commits") or {}).get("nodes") or []:
        rollup = (commit_node.get("commit") or {}).get("statusCheckRollup") or {}
        if not ((rollup.get("contexts") or {}).get("pageInfo") or {}).get("hasNextPage"):
            continue
        contexts, complete = (
            _rest_check_contexts(gh_cli, remote, head_sha) if head_sha else ([], False)
        )
        if complete:
            rollup["contexts"] = {"pageInfo": {"hasNextPage": False}, "nodes": contexts}
        else:
            _note_fetch_gap(node, FETCH_GAP_CHECKS)

    for key, endpoint, gap, convert in (
        ("comments", f"{base_ep}/issues/{num}/comments", FETCH_GAP_COMMENTS, _rest_comment_to_node),
        ("reviews", f"{base_ep}/pulls/{num}/reviews", FETCH_GAP_REVIEWS, _rest_review_to_node),
    ):
        conn = node.get(key) or {}
        have = len(conn.get("nodes") or [])
        try:
            total = int(conn.get("totalCount") or 0)
        except (TypeError, ValueError):
            total = 0
        if total <= have:
            continue
        items, complete = _rest_list_all_pages(gh_cli, remote, endpoint)
        if complete:
            node[key] = {"totalCount": len(items), "nodes": [convert(x) for x in items]}
        else:
            _note_fetch_gap(node, gap)
    return node


def _build_single_open_pr_node_via_rest(
    pr_summary: dict[str, Any],
    remote: RemoteRepoInfo,
    *,
    gh_cli: str,
) -> dict[str, Any]:
    num = int(pr_summary["number"])
    base_ep = f"repos/{remote.owner}/{remote.name}"
    gaps: list[str] = []
    try:
        detail = gh_rest_json(gh_cli, f"{base_ep}/pulls/{num}", host=remote.host)
        if not isinstance(detail, dict):
            detail = pr_summary
            gaps.append(FETCH_GAP_DETAILS)
    except Exception:
        detail = pr_summary
        gaps.append(FETCH_GAP_DETAILS)

    head_obj = detail.get("head") or pr_summary.get("head") or {}
    base_obj = detail.get("base") or pr_summary.get("base") or {}
    head_sha = str(head_obj.get("sha") or "")
    head_ref = str(head_obj.get("ref") or "")
    base_ref = str(base_obj.get("ref") or "")

    def _try_rest(ep: str) -> tuple[Any, bool]:
        """(value, ok). ok is False when the call failed, so empty is never assumed."""
        try:
            return gh_rest_json(gh_cli, ep, host=remote.host), True
        except Exception:
            return None, False

    reviews_list, reviews_ok = _rest_list_all_pages(
        gh_cli, remote, f"{base_ep}/pulls/{num}/reviews"
    )
    comments_list, comments_ok = _rest_list_all_pages(
        gh_cli, remote, f"{base_ep}/issues/{num}/comments"
    )
    files_raw, _ = _try_rest(f"{base_ep}/pulls/{num}/files?per_page=100")
    if not reviews_ok:
        gaps.append(FETCH_GAP_REVIEWS)
    if not comments_ok:
        gaps.append(FETCH_GAP_COMMENTS)

    # REST lists review comments but not whether their threads are resolved. With no
    # review comments there are no threads. With any, the resolved state is unknown.
    review_comments, review_comments_ok = _rest_list_all_pages(
        gh_cli, remote, f"{base_ep}/pulls/{num}/comments"
    )
    if not review_comments_ok or review_comments:
        gaps.append(FETCH_GAP_REVIEW_THREADS)

    committed_date = str(detail.get("updated_at") or pr_summary.get("updated_at") or "")
    rollup_nodes: list[dict[str, Any]] = []
    if head_sha:
        commit_info, _ = _try_rest(f"{base_ep}/commits/{head_sha}")
        if isinstance(commit_info, dict):
            c_inner = commit_info.get("commit") or {}
            c_date = (c_inner.get("committer") or {}).get("date") or (
                c_inner.get("author") or {}
            ).get("date")
            if c_date:
                committed_date = str(c_date)

        rollup_nodes, checks_complete = _rest_check_contexts(gh_cli, remote, head_sha)
        if not checks_complete:
            gaps.append(FETCH_GAP_CHECKS)

    review_nodes = [_rest_review_to_node(r) for r in reviews_list]
    comment_nodes = [_rest_comment_to_node(c) for c in comments_list]

    files_list = files_raw if isinstance(files_raw, list) else []
    file_nodes = [
        {"path": str(f.get("filename"))}
        for f in files_list
        if isinstance(f, dict) and f.get("filename")
    ]

    raw_mergeable_state = str(detail.get("mergeable_state") or "").lower()
    merge_state_status = _REST_MERGEABLE_STATE_MAP.get(raw_mergeable_state, "UNKNOWN")
    req_revs = [
        {"requestedReviewer": {"login": str(u.get("login"))}}
        for u in (detail.get("requested_reviewers") or [])
        if isinstance(u, dict) and u.get("login")
    ]
    assignees = [
        {"login": str(u.get("login"))}
        for u in (detail.get("assignees") or [])
        if isinstance(u, dict) and u.get("login")
    ]

    return {
        "number": num,
        "title": str(detail.get("title") or pr_summary.get("title") or ""),
        "body": str(detail.get("body") or pr_summary.get("body") or ""),
        "url": str(
            detail.get("html_url")
            or pr_summary.get("html_url")
            or f"{remote.web_base_url}/pull/{num}"
        ),
        "isDraft": bool(detail.get("draft", pr_summary.get("draft", False))),
        "reviewDecision": _derive_rest_review_decision(reviews_list),
        "mergeStateStatus": merge_state_status,
        "mergeable": {True: "MERGEABLE", False: "CONFLICTING"}.get(
            detail.get("mergeable"), "UNKNOWN"
        ),
        "baseRefName": base_ref,
        "headRefName": head_ref,
        "headRefOid": head_sha,
        "author": {
            "__typename": str(
                ((detail.get("user") or pr_summary.get("user")) or {}).get("type") or ""
            ),
            "login": str(((detail.get("user") or pr_summary.get("user")) or {}).get("login") or ""),
        },
        "assignees": {"nodes": assignees},
        "reviewRequests": {"nodes": req_revs},
        "commits": {
            "nodes": [
                {
                    "commit": {
                        "oid": head_sha,
                        "committedDate": committed_date,
                        "statusCheckRollup": {
                            "state": "PENDING",
                            "contexts": {"nodes": rollup_nodes},
                        },
                    }
                }
            ]
            if head_sha
            else []
        },
        "reviewThreads": {"nodes": []},
        "reviewCommentCount": len(review_comments),
        "reviews": {"totalCount": len(review_nodes), "nodes": review_nodes},
        "comments": {"totalCount": len(comment_nodes), "nodes": comment_nodes},
        "files": {
            "pageInfo": {"hasNextPage": len(file_nodes) >= 100},
            "nodes": file_nodes,
        },
        "fetchSource": "rest",
        "fetchGaps": sorted(set(gaps)),
    }


def _fetch_open_prs_via_rest(
    remote: RemoteRepoInfo,
    *,
    gh_cli: str,
    preloaded_raw_list: list[dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    if preloaded_raw_list is None:
        endpoint = (
            f"repos/{remote.owner}/{remote.name}/pulls"
            "?state=open&sort=updated&direction=desc&per_page=50"
        )
        raw_list = gh_rest_json(gh_cli, endpoint, host=remote.host)
    else:
        raw_list = preloaded_raw_list
    if not isinstance(raw_list, list) or not raw_list:
        return []
    valid = [p for p in raw_list if isinstance(p, dict) and int(p.get("number") or 0) > 0]
    if not valid:
        return []
    max_workers = min(6, len(valid))
    with ThreadPoolExecutor(max_workers=max_workers) as pool:
        return list(
            pool.map(
                lambda item: _build_single_open_pr_node_via_rest(item, remote, gh_cli=gh_cli),
                valid,
            )
        )


def _fetch_open_prs_with_fallback(
    remote: RemoteRepoInfo,
    *,
    gh_cli: str,
    repo_root: Path | None = None,
    use_cache: bool = True,
    ttl_seconds: float = DEFAULT_PRS_SNAPSHOT_TTL_SECONDS,
    min_remaining: int | None = None,
) -> tuple[list[dict[str, Any]], str | None]:
    remote_key = _remote_cache_key(remote)
    now_ts = time.time()
    if repo_root is not None and use_cache and ttl_seconds > 0:
        meta = read_gh_meta_cache(repo_root)
        fetched_at = meta.get("open_prs_raw_fetched_at")
        cached_remote = meta.get("open_prs_raw_remote")
        if (
            isinstance(fetched_at, (int, float))
            and (now_ts - float(fetched_at)) <= float(ttl_seconds)
            and (not cached_remote or cached_remote == remote_key)
        ):
            cached_nodes = meta.get("open_prs_raw")
            if isinstance(cached_nodes, list):
                cached_warn = meta.get("open_prs_raw_warning")
                return list(cached_nodes), (str(cached_warn) if cached_warn else None)

    def _persist_snapshot(
        nodes: list[dict[str, Any]],
        warning: str | None,
        *,
        clear_cooldown: bool = False,
    ) -> None:
        if repo_root is not None:
            update_gh_meta_cache(
                repo_root,
                open_prs_raw=nodes,
                open_prs_raw_fetched_at=time.time(),
                open_prs_raw_remote=remote_key,
                open_prs_raw_warning=warning,
                update_open_prs_raw_warning=True,
                clear_graphql_cooldown=clear_cooldown,
            )

    # REST-first check: listing open PRs via REST costs 0 GraphQL points.
    # When 0 PRs are open, short-circuit immediately without touching GraphQL.
    preloaded_open: list[dict[str, Any]] | None = None
    if repo_root is not None:
        try:
            rest_ep = (
                f"repos/{remote.owner}/{remote.name}/pulls"
                "?state=open&sort=updated&direction=desc&per_page=50"
            )
            probe_list = gh_rest_json(gh_cli, rest_ep, host=remote.host)
            if isinstance(probe_list, list):
                preloaded_open = [
                    p for p in probe_list if isinstance(p, dict) and int(p.get("number") or 0) > 0
                ]
                if not preloaded_open:
                    _persist_snapshot([], None)
                    return [], None
        except Exception:
            preloaded_open = None

    budget_state = _probe_graphql_budget_if_needed(
        repo_root,
        remote,
        gh_cli=gh_cli,
        min_remaining=min_remaining,
        now_ts=now_ts,
    )
    if budget_state["active"]:
        rest_nodes = _fetch_open_prs_via_rest(
            remote, gh_cli=gh_cli, preloaded_raw_list=preloaded_open
        )
        warn_msg = _format_graphql_fallback_warning(budget_state, now_ts=now_ts)
        _persist_snapshot(rest_nodes, warn_msg)
        return rest_nodes, warn_msg

    try:
        nodes: list[dict[str, Any]] = []
        cursor: str | None = None
        for _ in range(20):
            resp = gql(
                _OPEN_PRS_GQL_QUERY,
                gh_cli=gh_cli,
                host=remote.host,
                o=remote.owner,
                r=remote.name,
                after=cursor,
            )
            _observe_graphql_rate_limit(
                resp,
                host=remote.host,
                repo_root=repo_root,
                min_remaining=min_remaining,
            )
            pr_conn = resp["data"]["repository"]["pullRequests"]
            page_nodes = pr_conn.get("nodes") or []
            nodes.extend(page_nodes)
            page_info = pr_conn.get("pageInfo") or {}
            if not page_info.get("hasNextPage") or not page_info.get("endCursor"):
                break
            cursor = str(page_info["endCursor"])
        nodes = [_complete_rich_pr_node(n, remote, gh_cli=gh_cli) for n in nodes]
        post_state = _get_graphql_cooldown_state(repo_root, host=remote.host)
        _persist_snapshot(nodes, None, clear_cooldown=not post_state["active"])
        return nodes, None
    except RuntimeError as exc:
        if not isinstance(exc, GraphQLRateLimitError) and not _is_graphql_rate_limit_error(
            str(exc)
        ):
            raise
        cd_state = _record_graphql_cooldown(repo_root, remote, gh_cli=gh_cli)
        rest_nodes = _fetch_open_prs_via_rest(
            remote, gh_cli=gh_cli, preloaded_raw_list=preloaded_open
        )
        warn_msg = _format_graphql_fallback_warning(cd_state)
        _persist_snapshot(rest_nodes, warn_msg)
        return rest_nodes, warn_msg


_OPEN_PRS_GQL_QUERY = """
query($o:String!, $r:String!, $after:String) {
  rateLimit { limit remaining resetAt }
  repository(owner: $o, name: $r) {
    pullRequests(
      states: [OPEN],
      first: 25,
      after: $after,
      orderBy: {field: UPDATED_AT, direction: DESC}
    ) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number
        title
        body
        url
        isDraft
        reviewDecision
        mergeStateStatus
        mergeable
        baseRefName
        headRefName
        headRefOid
        author { __typename login }
        assignees(first: 10) { nodes { login } }
        reviewRequests(first: 15) {
          nodes { requestedReviewer { ... on User { login } } }
        }
        commits(last: 1) {
          nodes {
            commit {
              oid
              committedDate
              statusCheckRollup {
                state
                contexts(first: 50) {
                  pageInfo { hasNextPage }
                  nodes {
                    __typename
                    ... on CheckRun {
                      databaseId
                      name
                      status
                      conclusion
                      startedAt
                      completedAt
                      checkSuite { workflowRun { workflow { name } } }
                    }
                    ... on StatusContext { context state createdAt }
                  }
                }
              }
            }
          }
        }
        reviewThreads(first: 30) {
          pageInfo { hasNextPage }
          nodes {
            id
            isResolved
            isOutdated
            path
            line
            comments(first: 10) {
              nodes { databaseId author { login } body createdAt pullRequestReview { state } }
            }
          }
        }
        reviews(last: 20) {
          totalCount
          nodes {
            id
            databaseId
            state
            submittedAt
            author { login }
            commit { oid }
            body
          }
        }
        comments(last: 25) {
          totalCount
          nodes {
            databaseId
            author { login }
            createdAt
            body
          }
        }
        files(first: 60) {
          pageInfo { hasNextPage }
          nodes { path }
        }
      }
    }
  }
}
"""


def _is_settled_gate5_review_pr(pr_row: dict[str, Any]) -> bool:
    """Return True when an open PR is a settled Gate 5 PR awaiting human review/merge."""
    if pr_row.get("is_draft"):
        return False
    if not pr_row.get("ci_settled_5m"):
        return False
    if not pr_row.get("effective_adv_lgtm"):
        return False
    action = str(pr_row.get("next_action") or "")
    return action in {
        "WAITING_HUMAN_REVIEW",
        "READY_FOR_MANUAL_MERGE",
        "DRY_RUN_HOLD",
        "DRY_RUN_NO_REVIEWER_PING",
        "NEEDS_REVIEWER_REQUEST",
    } or action.startswith("WAITING_REREVIEW")


def _read_bot_pr_transition_map(repo_root: Path) -> dict[int, dict[str, Any]]:
    """Read latest BOT_PR_* transitions indexed by PR/issue number."""
    by_key: dict[int, dict[str, Any]] = {}
    rt_dir = (repo_root / DEFAULT_RUNTIME_REL).resolve()
    for fname in ("archive.jsonl", "transitions.jsonl"):
        fpath = rt_dir / fname
        if not fpath.is_file():
            continue
        for ln in fpath.read_text(encoding="utf-8", errors="replace").splitlines():
            if not ln.strip():
                continue
            try:
                row = json.loads(ln)
            except json.JSONDecodeError:
                continue
            # The archive also holds board messages. `archive_kind` is the field the
            # archive writer sets; `record_type` is accepted for files written by hand.
            if fname == "archive.jsonl":
                kind = str(row.get("archive_kind") or row.get("record_type") or "")
                if kind != "transition":
                    continue
            ev = str(row.get("event") or "").strip().upper()
            raw_pr = row.get("pr")
            raw_issue = row.get("issue")
            keys: list[int] = []
            if isinstance(raw_pr, int) and raw_pr > 0:
                keys.append(raw_pr)
            if isinstance(raw_issue, int) and raw_issue > 0 and raw_issue not in keys:
                keys.append(raw_issue)
            if not keys:
                continue
            if ev == "REOPENED":
                for k in keys:
                    by_key.pop(k, None)
                continue
            if ev not in {"BOT_PR_ASSESSING", "BOT_PR_APPROVED", "BOT_PR_CONCERNS"}:
                continue
            rec = {
                "event": ev,
                "head_oid": str(row.get("head_oid") or "").strip(),
                "reason": str(row.get("reason") or "").strip(),
                "ts": str(row.get("ts") or ""),
                "agent": str(row.get("agent") or "coordinator"),
                "seq": int(row.get("seq") or 0),
            }
            for k in keys:
                by_key[k] = rec
    return by_key


# ---------------------------------------------------------------------------
# Review verdict comments
#
# One parser for every place that reads a verdict out of a pull request comment. The
# principle: a rejection is easy to recognise and an approval is hard.
#
# Quoted lines and code blocks are never read. A comment is a review when it has a review
# heading or the reviewer's marker line. It is an approval only when the approval word
# stands in a verdict position: the end of the title, a Verdict line, or a line of its
# own. A heading with nothing clear under it is UNCLEAR, which is never approval. A
# comment that is not a review can still reject, through a Verdict line with a rejection
# word or the plugin's own "changes needed" event word. It can never approve.
# ---------------------------------------------------------------------------

VERDICT_LGTM = "LGTM"
VERDICT_CHANGES_NEEDED = "CHANGES_NEEDED"
VERDICT_UNCLEAR = "UNCLEAR"

_VERDICT_HEADER_LINES = 8
# A review title longer than this never approves. Real titles are far shorter, and the
# search for a verdict in a title takes time that grows with the square of its length.
_MAX_TITLE_LENGTH = 400
_NOT_APPROVED = (
    r"\b(?:NOT|NO|NEVER|NON)[_\s-]+(?:YET[_\s-]+)?(?:AN?[_\s-]+)?LGTM\b"
    r"|\bLGTM[_\s-]+(?:IS[_\s-]+)?(?:WITHHELD|PENDING|BLOCKED|DENIED|NOT[_\s-]+GRANTED)\b"
)
_ADV_REJECT_EVENT = r"\bADV_(?:REVIEW_)?CHANGES_NEEDED\b"
_ADV_REJECT_CORE = (
    r"\bCHANGES[_\s-]+(?:NEEDED|REQUESTED|REQUIRED)\b"
    r"|\bREQUEST(?:S|ED|ING)?[_\s-]+CHANGES\b|" + _NOT_APPROVED
)
_ADV_REJECT_MORE = (
    r"\bNEEDS?[_\s-]+CHANGES\b|(?<!NOT\s)(?<!NEVER\s)\bREJECT(?:ED)?\b"
    r"|\bNOT[_\s-]+APPROVED\b|\bBLOCKED\b|" + _ADV_REJECT_EVENT
)
# The review's name with up to three words inside it, as in "Adversarial Security Review",
# "Adversarial Security & Privacy Review" or "Adversarial Re-Review". The name ends at the
# first "Review".
_ADV_NAME = r"Adversarial\s+(?P<inner>(?:[\w&/+-]+,?\s+){0,3}?(?:\w+-)?)Review\b"
_VERDICT_KINDS: dict[str, dict[str, re.Pattern[str]]] = {
    "adversarial": {
        # A Markdown heading that holds the review's name opens a review, whatever words
        # come before the name. Up to three words may sit inside the name, as in
        # "Adversarial Security Review". The name ends at the first "Review".
        "name": re.compile(r"\b" + _ADV_NAME, re.IGNORECASE),
        # A line that is bold, or the plain first line, counts only when it starts with
        # the name, so "Addressed adversarial review findings" is not a review.
        "heading": re.compile(r"^[#*_\s]*(?:Gate\s+\d+\s+)?Adversarial\s+Review\b", re.IGNORECASE),
        # The same kind of line with words inside the name. It can reject, never approve:
        # a sentence may well start "Adversarial input is covered by review tests".
        "heading_wide": re.compile(r"^[#*_\s]*(?:Gate\s+\d+\s+)?" + _ADV_NAME, re.IGNORECASE),
        "approve": re.compile(r"LGTM", re.IGNORECASE),
        # The plugin's own event word for an approval. Status notes are written in this
        # word, so it is held tighter than LGTM: it approves only in the review that
        # opens the comment. See `_parse_review_section`.
        "approve_event": re.compile(r"ADV_REVIEW_CLEAN", re.IGNORECASE),
        # Words that may stand beside the approval word: after it, after a slash, or in
        # the bracket that follows it. LOOP_RESOLVED never approves when it stands alone.
        "beside": re.compile(r"LGTM|ADV_REVIEW_CLEAN|LOOP_RESOLVED", re.IGNORECASE),
        "reject": re.compile(_ADV_REJECT_CORE + "|" + _ADV_REJECT_MORE, re.IGNORECASE),
        # The rejection words read anywhere in a title and in a review's prose.
        "reject_core": re.compile(_ADV_REJECT_CORE, re.IGNORECASE),
        # More rejection words. These count only in a verdict position: after the
        # review's name on the title, and on a Verdict line. "Rejected-items recheck"
        # before the name, or "the earlier round was rejected" in prose, rejects nothing.
        "reject_more": re.compile(_ADV_REJECT_MORE, re.IGNORECASE),
        # In a comment that is not a review, this word in the author's own prose rejects.
        "event_reject": re.compile(_ADV_REJECT_EVENT, re.IGNORECASE),
        # The reviewer's marker line. It opens a review and names the reviewed commit.
        "marker": re.compile(r"^<!--\s*adv-rev\s+head:\s*([0-9a-f]{7,40})\s*-->$", re.IGNORECASE),
        "section": re.compile(r"^[^A-Za-z0-9]*Blocking\s+Issues\b", re.IGNORECASE),
        # The same section under its other names, but only as a label: a Markdown heading
        # or a bold label at the start of a line whose words are Blocking, Blocker or
        # Blockers, alone or followed by issues, findings or items. "### Non-blocking",
        # "Blocking 1 is fixed." and "B1 (blocking): ..." are not such labels.
        "section_label": re.compile(
            r"^(?:#{1,6}\s+[*_`]*|(?:[-+*]\s+)?(?:\*\*|__))"
            r"(?:Blocking|Blockers?)(?:\s+(?:issues|findings|items))?"
            r"(?=[*_`]*\s*(?:$|[:(\[\u2014\u2013-]))",
            re.IGNORECASE,
        ),
    },
    "bot_pr": {
        "name": re.compile(r"\bBot\s+PR\s+Assessment\b", re.IGNORECASE),
        "heading": re.compile(r"^[#*_\s]*Bot\s+PR\s+Assessment\b", re.IGNORECASE),
        "approve": re.compile(r"LGTM|APPROVE_AND_MERGE", re.IGNORECASE),
        "reject": re.compile(
            r"\bRAISE_CONCERNS\b|\bCONCERNS\b|\bHOLD\b|\bCHANGES[_\s-]+NEEDED\b|" + _NOT_APPROVED,
            re.IGNORECASE,
        ),
        "section": re.compile(r"^[^A-Za-z0-9]*Blocking\s+(?:Issues|Concerns)\b", re.IGNORECASE),
    },
}
# A tick or thumbs-up may stand beside the approval word. A cross may not.
_APPROVAL_MARKS = "\u2705\u2714\u2611\U0001f44d\U0001f389\U0001f680\U0001f7e2\ufe0f\u200d"
_VERDICT_FIELD_RE = re.compile(
    r"^\s*(?:(?:[-+*]|\d+[.)])\s+)?[\s*_`|#]*(?:Verdict|Recommended\s+action)\b(.*)$",
    re.IGNORECASE,
)
# What may stand before the approval word on a Verdict line or a line of its own: a list
# mark, then table bars, emphasis marks, a colon, a tick, or a dash set off by a space.
# Not "~~", "[ ]", "!", a cross, or a dash stuck to the word as in "-LGTM".
_VALUE_LEAD = (
    r"\s*(?:(?:[-+*]|\d+[.)])\s+)?(?:[\s:*_`|=" + _APPROVAL_MARKS + r"]|[-\u2013\u2014](?=\s))*"
)
# What may stand after it besides the allowed bracket and "on <commit>": emphasis marks,
# plain punctuation, and a tick or thumbs-up.
_ENDING_FILLER_RE = re.compile(r"^[\s*_`.!,;:|\u2013\u2014\-" + _APPROVAL_MARKS + r"]+")
_REPLY_HEADING_RE = re.compile(
    r"\bre:|\b(?:response|responses|respond|responding|reply|replies|replying|answer"
    r"|answering|addressed|addressing|acknowledg\w*|ack)\b",
    re.IGNORECASE,
)
# Words that say nothing when they stand between the review's name and the verdict.
# Anything else there, outside brackets, stops the title from approving: a list of
# refusals and conditions ("cannot give", "awaiting fixes", "subject to CI") can never be
# complete, so the title is held to this short list instead. A name that is not on it
# belongs in brackets or before the review's name.
_NEUTRAL_TITLE_WORDS = frozenset(
    (
        "round delta re review rereview pass final initial first second third post bounce "
        "gate pr pull request of for on at head commit sha local pre staging ready the a and "
        "verdict result summary run follow up iteration cycle by branch model cross family "
        "security code loop_resolved"
    ).split()
)
# A line under the title that states the reviewed commit, as in "Commit: `abc1234`" or
# "- Head SHA: abc1234". A commit id inside an ordinary sentence is not such a line.
_COMMIT_LABEL_LINE_RE = re.compile(
    r"^\s*(?:[-+*]\s+)?[\s*_`]*(?:reviewed\s+)?(?:head\s+)?(?:commit|sha|head)"
    r"(?:\s+(?:sha|id|oid))?[\s*_`:=]*`?([0-9a-f]{7,40})`?[\s*_`.]*$",
    re.IGNORECASE,
)
_TITLE_ROUND_RE = re.compile(r"\bround\s*#?\d+|\br\d+\b", re.IGNORECASE)
_VERDICT_NEGATED_FINDING_RE = re.compile(
    r"\b(?:no|zero|0|without)\s+(?:further\s+|more\s+|open\s+|remaining\s+)?"
    r"(?:changes[_\s-]+(?:needed|requested|required)|blocking\s+(?:issues|concerns)|concerns)\b"
    r"|\bblocking\s+(?:issues|concerns)[\W_]{0,8}(?:none|0|n/a|nil)(?![A-Za-z0-9])"
    # "none of the items ...", "none fixed", "none were addressed" do not say there are none.
    r"(?![\W_]*\s(?:of\b|(?:(?:were|was|are|is|have\s+been|has\s+been|got)\s+)?"
    r"(?:fixed|addressed|resolved|closed|handled|done)\b))",
    re.IGNORECASE,
)
# "none", "0", "n/a" or "nil" straight after a blocker label, on the same line or the next.
_SECTION_NONE_RE = re.compile(
    r"^[\W_]{0,10}(?:none|0|n/a|nil)(?![A-Za-z0-9])"
    r"(?![\W_]*\s(?:of\b|(?:(?:were|was|are|is|have\s+been|has\s+been|got)\s+)?"
    r"(?:fixed|addressed|resolved|closed|handled|done)\b))",
    re.IGNORECASE,
)
_VERDICT_SHA_RE = re.compile(r"\b([0-9a-f]{7,40})\b", re.IGNORECASE)
_MARKDOWN_HEADING_RE = re.compile(r"^#{1,6}\s")
# What may stand in a bracket after the approval word: a commit id, a round number
# ("round 2", "round 2/3", "round 2 of 3") or a nit count, alone or in a comma-separated
# list. Anything else is a condition or a caveat.
_APPROVAL_BRACKET_ITEM_RE = re.compile(
    r"(?:(?:head|commit|sha)\s*[:@]?\s*)?`?[0-9a-f]{7,40}`?"
    r"|(?:round|r)\s*#?\d+(?:\s*(?:/|of)\s*\d+)?"
    r"|(?:\d+|no|zero)\s+(?:non-?blocking\s+)?nits?(?:\s+(?:logged|deferred|filed|noted))?",
    re.IGNORECASE,
)
# "on abc1234", "at commit abc1234", "@ abc1234".
_APPROVAL_ON_COMMIT_RE = re.compile(
    r"(?:(?:on|at)\s+|@\s*)(?:(?:head|commit|sha)\s+)?`?[0-9a-f]{7,40}`?(?![0-9A-Za-z_])",
    re.IGNORECASE,
)
# A Verdict line as the first line of a comment that is not a review. Only the plain
# label counts here, not "Final Verdict" or "The verdict".
# A line wrapped in backticks is code and a table row is a table, so neither counts.
_FIRST_VERDICT_LINE_RE = re.compile(
    r"^\s*(?:(?:[-+*]|\d+[.)])\s+)?[\s*_#]*Verdict\b(.*)$", re.IGNORECASE
)
# Words that say a comment belongs to another kind of review. "Verdict: LGTM @ abc1234"
# does not say whose verdict it is, so a comment that holds one of these is not read
# as an adversarial approval.
_OTHER_REVIEW_WORDS_RE = re.compile(
    r"\bTESTS?[_\s]+(?:APPROVED|CHANGES[_\s]+NEEDED)\b|\bRED_TESTS_READY\b"
    r"|\bPLAN_APPROVED\b|\bFAST_TRACK_APPROVED\b|\bBOT_PR_[A-Z_]+"
    r"|\btest[-_\s]*rev(?:iew(?:er|s)?)?\b|\btest[-\s]+(?:expert|audit)\b"
    r"|\bGate\s+2\b|\bBot\s+PR\s+Assessment\b",
    re.IGNORECASE,
)
_FENCE_RE = re.compile(r"^ {0,3}(`{3,}|~{3,})")
# A Verdict line in a comment that is not a review: any marks, then the word "Verdict".
# Up to two words may come first, as in "Final Verdict" or "Round 2 verdict".
_LOOSE_VERDICT_LINE_RE = re.compile(
    r"^[^A-Za-z0-9]*(?:[\w-]+\s+){0,2}Verdict\b(.*)$", re.IGNORECASE
)
# "Not an Adversarial Review", "No Adversarial Review yet": the words right before the
# name say this is not one.
_NEGATED_LEAD_RE = re.compile(r"\b(?:not|no|non|never)\s+(?:an?\s+|the\s+)?$", re.IGNORECASE)
# In a comment that is not a review, a Verdict line that withholds the clean event word.
_LOOSE_NOT_CLEAN_RE = re.compile(
    r"\b(?:NOT|NO|NEVER)[_\s-]+(?:YET[_\s-]+)?ADV_REVIEW_CLEAN\b", re.IGNORECASE
)
# A line that states a commit, in any layout: "Commit: abc1234", "| Head | abc1234 |".
_COMMIT_STATEMENT_RE = re.compile(
    r"^[\s|*_`>+-]*(?:\d+[.)]\s*)?[\s*_`]*"
    r"(?:(?:reviewed\s+)?(?:head\s+)?(?:commit|sha|head|revision|rev)|reviewed)\b",
    re.IGNORECASE,
)


def strip_quotes_and_code(text: str) -> list[str]:
    """Return the lines of a Markdown comment that the author wrote as their own prose.

    Dropped: block quotes, fenced code blocks, indented code blocks and blank lines.
    White space inside a kept line is collapsed to single spaces.
    """
    kept: list[str] = []
    fence: str | None = None
    for raw_line in (text or "").replace("\r\n", "\n").split("\n"):
        fence_match = _FENCE_RE.match(raw_line)
        if fence is not None:
            if (
                fence_match
                and fence_match.group(1)[0] == fence[0]
                and len(fence_match.group(1)) >= len(fence)
            ):
                fence = None
            continue
        if fence_match:
            fence = fence_match.group(1)
            continue
        if raw_line.startswith(("    ", "\t")):
            continue
        # Runs of spaces and tabs become one space. The patterns below are then quick on
        # any line, however much white space a comment holds.
        stripped = " ".join(raw_line.split())
        if not stripped or stripped.startswith(">"):
            continue
        kept.append(stripped)
    return kept


def _ids_in(text: str) -> list[str]:
    """Commit-id-looking tokens in a text, as lower-case 7-character ids, in order."""
    ids: list[str] = []
    for found in _VERDICT_SHA_RE.findall(text or ""):
        short = found[:7].lower()
        if short not in ids:
            ids.append(short)
    return ids


def _approval_ending_span(tail: str, beside: re.Pattern[str] | None = None) -> int:
    """How far the allowed endings after the approval word reach into `tail`.

    The count stops after the last allowed ending: a bracket that holds only a commit
    id, a round number or a nit count, "on <commit id>", or one of the `beside` words.
    Punctuation between them is passed over, but not counted at the end.
    """
    word_re = (
        re.compile(r"/?[\s*_`]*(?:" + beside.pattern + r")(?![0-9A-Za-z_])", re.IGNORECASE)
        if beside is not None
        else None
    )

    def item_ok(item: str) -> bool:
        if _APPROVAL_BRACKET_ITEM_RE.fullmatch(item):
            return True
        return beside is not None and bool(
            re.fullmatch(r"[*_`]*(?:" + beside.pattern + r")[*_`]*", item, re.IGNORECASE)
        )

    # Walk over the allowed endings. `done` is where the last one stopped.
    done = 0
    while True:
        filler = _ENDING_FILLER_RE.match(tail[done:])
        at = done + (filler.end() if filler else 0)
        rest = tail[at:]
        if not rest:
            break
        if rest.startswith("("):
            close = rest.find(")")
            if close < 0:
                break
            items = [item.strip() for item in re.split(r"[,;]", rest[1:close]) if item.strip()]
            if not items or not all(item_ok(i) for i in items):
                break
            done = at + close + 1
            continue
        on_commit = _APPROVAL_ON_COMMIT_RE.match(rest)
        if on_commit is not None:
            done = at + on_commit.end()
            continue
        word = word_re.match(rest) if word_re is not None else None
        if word is None:
            break
        done = at + word.end()
    return done


def _approval_ending_ok(tail: str, beside: re.Pattern[str] | None = None) -> bool:
    """True when nothing but harmless endings follow the approval word.

    Allowed, in any order: emphasis marks, plain punctuation and a tick, a bracket that
    holds only a commit id, a round number or a nit count, and "on <commit id>". Any other
    word or symbol is a condition, a caveat or a strike-out, as in
    "(once the null check is added)", "?" or "~~", and is not an approval.

    `beside` lists the review kind's own words that may also follow, bare, after a slash
    or as a bracket item: "LGTM / LOOP_RESOLVED", "LGTM (ADV_REVIEW_CLEAN)".
    """
    rest = tail[_approval_ending_span(tail, beside) :]
    return not _ENDING_FILLER_RE.sub("", rest)


def _value_approves(
    value: str, token: re.Pattern[str], beside: re.Pattern[str] | None = None
) -> bool:
    """True when a verdict value is the approval word followed only by allowed endings.

    Before the word only a list mark, table bars, emphasis marks, a colon or a dash may
    stand. A strike-out, an unticked box, "!" or a cross before it is not an approval.
    One rule for a `Verdict:` line and a line of its own; the title uses the same ending.
    """
    opening = re.match(
        "^" + _VALUE_LEAD + "(?:" + token.pattern + r")(?![0-9A-Za-z_])", value, re.IGNORECASE
    )
    return opening is not None and _approval_ending_ok(value[opening.end() :], beside)


def _approving_prefix_end(
    value: str, token: re.Pattern[str], beside: re.Pattern[str] | None = None
) -> int | None:
    """Where the approval word and its allowed endings stop in a verdict value.

    None when the value does not open with the approval word. `_value_approves` is true
    exactly when only punctuation follows that point.
    """
    opening = re.match(
        "^" + _VALUE_LEAD + "(?:" + token.pattern + r")(?![0-9A-Za-z_])", value, re.IGNORECASE
    )
    if opening is None:
        return None
    return opening.end() + _approval_ending_span(value[opening.end() :], beside)


def _title_middle_is_neutral(middle: str) -> bool:
    """True when the words between the review's name and its verdict say nothing.

    Brackets are skipped and "no blocking issues" is read as the clean result it is.
    Numbers, commit ids and names that hold a digit (a worker, a branch) are fine,
    and so are the words in `_NEUTRAL_TITLE_WORDS`. Any other word, as in
    "cannot give — LGTM" or "awaiting fixes — LGTM", stops the title from approving.
    """
    return _words_are_neutral(re.sub(r"\([^)]*\)", " ", middle))


def _words_are_neutral(text: str) -> bool:
    """True when every word of a text is a plain one. Brackets are not skipped here."""
    text = _VERDICT_NEGATED_FINDING_RE.sub(" ", text)
    for token in text.split():
        core = token.strip("*_`.,;:!|#\u2014\u2013-" + _APPROVAL_MARKS)
        if not core or any(ch.isdigit() for ch in core):
            continue
        parts = [part for part in re.split(r"[-']", core) if part]
        if not all(part.lower() in _NEUTRAL_TITLE_WORDS for part in parts):
            return False
    return True


# What may follow the commit on a Verdict line that opens a comment with no heading: a
# tail in a bracket, or after a dash or a comma.
_VERDICT_TAIL_START_RE = re.compile(r"^[\s*_`]*(?:$|[(,\u2014\u2013-])")
# The only characters such a tail may hold. A question mark, a strike-out, a square
# bracket, an arrow or a cross is never part of a plain tail.
_VERDICT_TAIL_CHARS_RE = re.compile(r"^[\w\s().,;:#/'*`\u2014\u2013-]*$")


# The label words a part of a tail may hold before its number or commit id.
_VERDICT_TAIL_WORDS = frozenset(
    (
        "round delta head commit sha pr gate iteration cycle bounce post final initial "
        "of on at the and"
    ).split()
)
assert _VERDICT_TAIL_WORDS <= _NEUTRAL_TITLE_WORDS
# The few parts that need no number.
_VERDICT_TAIL_BARE_PARTS = frozenset({"final", "initial", "delta", "final pass", "post bounce"})
# A number in a tail: "2", "2/3", "#12", "R2". And a commit id or a range of two.
_TAIL_NUMBER_RE = re.compile(r"^(?:#?\d+(?:[/.]\d+)*|r\d+)$", re.IGNORECASE)
_TAIL_COMMITS_RE = re.compile(r"^[0-9a-f]{7,40}(?:\.{2,3}[0-9a-f]{7,40})?$", re.IGNORECASE)


def _tail_names_commit(tail: str) -> str | None:
    """The commit a tail names with "head <id>" or "commit <id>", as a 7-character id."""
    text = tail.replace("`", "")
    named = re.search(
        r"\b(?:head|commit)\s+([0-9a-f]{7,40})(?![0-9A-Za-z_])(?!\.\.)", text, re.IGNORECASE
    )
    return named.group(1)[:7].lower() if named else None


def _tail_value(token: str) -> bool:
    """True for a number, a commit id or a range of two commit ids."""
    return bool(_TAIL_COMMITS_RE.match(token) or _TAIL_NUMBER_RE.match(token))


def _verdict_tail_is_neutral(tail: str) -> bool:
    """True when the text after the commit on a Verdict line says nothing more.

    "(Round 2, delta def5678..abc1234)" and "— Round 2, head abc1234" say nothing more.
    The tail is split at commas, dashes and brackets. Each part must name a round, a
    delta, a commit, a pull request or a gate and end in its number, commit id or range
    of commit ids: "Round 2", "delta def5678..abc1234", "head abc1234", "PR #12". A few
    parts need no number, such as "final".

    A list of plain words alone cannot do this job: "re-run the gate first" and
    "re-review the final commit" are made of words a review title may hold. So are
    refused: "once CI passes", "(Round 2, B1 still open)", "— not final", "(2 P0s)".
    """
    if not _VERDICT_TAIL_START_RE.match(tail) or not _VERDICT_TAIL_CHARS_RE.match(tail):
        return False
    text = _VERDICT_NEGATED_FINDING_RE.sub(" ", tail.replace("`", ""))
    for part in re.split(r"[(),;\u2014\u2013]|\s-\s|^\s*-\s", text):
        tokens = [token.strip("*_.:#") for token in part.split()]
        tokens = [token for token in tokens if token]
        if not tokens or " ".join(tokens).lower().replace("-", " ") in _VERDICT_TAIL_BARE_PARTS:
            continue

        if not _tail_value(tokens[-1]):
            return False
        for token in tokens[:-1]:
            if _tail_value(token):
                continue
            if not all(word in _VERDICT_TAIL_WORDS for word in token.lower().split("-") if word):
                return False
    return True


def _approval_words(rules: dict[str, re.Pattern[str]], with_event: bool) -> str:
    """The approval word, plus the plugin's event word where that may approve."""
    event = rules.get("approve_event")
    if with_event and event is not None:
        return rules["approve"].pattern + "|" + event.pattern
    return rules["approve"].pattern


def _title_rest_is_neutral(title: str, rules: dict[str, re.Pattern[str]]) -> bool:
    """True when a review title says nothing beyond its name, round and commit."""
    name = rules["name"].search(title)
    if name is None:
        return True
    inner = name.groupdict().get("inner") or ""
    return _title_middle_is_neutral(f"{inner} {title[name.end() :]}")


def _title_approves(
    title: str, rules: dict[str, re.Pattern[str]], with_event: bool = False
) -> bool:
    """True when a review title ends in `<dash or colon> <approval word> <allowed ending>`.

    The word anywhere else in the title, as in "fixes needed before LGTM", is no verdict.
    Words that sit inside the review's name, as in "Adversarial Security Review", are held
    to the same short list as the words between the name and the verdict.
    """
    name = rules["name"].search(title)
    if name is None or len(title) > _MAX_TITLE_LENGTH:
        return False
    inner = name.groupdict().get("inner") or ""
    separator = re.compile(
        r"(?:(?<=\s)-{1,3}|[\u2014\u2013:])[\s*_`"
        + _APPROVAL_MARKS
        + r"]*(?:"
        + _approval_words(rules, with_event)
        + r")(?![0-9A-Za-z_])",
        re.IGNORECASE,
    )
    for found in separator.finditer(title, name.end()):
        if _approval_ending_ok(
            title[found.end() :], rules.get("beside")
        ) and _title_middle_is_neutral(f"{inner} {title[name.end() : found.start()]}"):
            return True
    return False


def _review_title_kind(line: str, idx: int, rules: dict[str, re.Pattern[str]]) -> str | None:
    """What kind of review title a line is: "review", "reply", "plain", "weak", or None.

    review: a Markdown heading that names the review, whatever words come before the
            name, or a bold line that starts with the name. May approve or reject.
    reply:  such a heading whose leading words mark it as an answer to a review
            ("Response to ...", "Addressed ..."). Counts only when it rejects.
    weak:   a line that is a review title only when it rejects, and is otherwise an
            ordinary line: a heading that says it is not a review ("Not an ..."), and
            the comment's first line when it holds the name with words inside it or,
            in bold, with words before it ("Adversarial Security Review: ...",
            "**Cross-Family Adversarial Review — ...**").
    plain:  the comment's first line, unmarked, starting with the name. May reject, so
            that a rejection written without Markdown is seen, but can never approve.
    """
    if _MARKDOWN_HEADING_RE.match(line):
        name = rules["name"].search(line)
        if name is None:
            return None
        lead = line[: name.start()]
        if _NEGATED_LEAD_RE.search(lead):
            return "weak"
        return "reply" if _REPLY_HEADING_RE.search(lead) else "review"
    marked = line.startswith(("**", "__"))
    if rules["heading"].match(line):
        if marked:
            return "review"
        if idx == 0:
            return "plain"
        return None
    if idx == 0:
        wide = rules.get("heading_wide")
        if wide is not None and wide.match(line):
            return "weak"
        if marked and rules["name"].search(line):
            return "weak"
    return None


def _other_review_heading(line: str, rules: dict[str, re.Pattern[str]]) -> bool:
    """True for a Markdown heading that names another kind of review.

    Its text ends in "review", "audit" or "assessment", and a bracket or a number may
    follow: "## Spec review", "## Standards review (round 2)", "### Security audit 2". It
    is not a title of this kind of review. A heading that only mentions a review inside
    a bracket, as in "### 2. Legacy target kinds (review 12345)", is not one.
    """
    if not _MARKDOWN_HEADING_RE.match(line) or rules["name"].search(line):
        return False
    text = line.lstrip("#").strip().rstrip(" *_`:.")
    text = re.sub(r"\s*(?:\([^)]*\)|\[[^\]]*\])$", "", text).rstrip(" *_`:.")
    text = re.sub(r"\s+#?\d+$", "", text).rstrip(" *_`:.")
    last = re.search(r"([A-Za-z]+)$", text)
    return bool(last and last.group(1).lower() in ("review", "audit", "assessment"))


def _parse_review_section(
    window: list[str],
    may_approve: bool,
    rules: dict[str, re.Pattern[str]],
    opening: bool = False,
    read_prose: bool = True,
    first_title: bool = True,
) -> dict[str, Any]:
    """Read one review: its title line and every line under it, to the section's end.

    `window` holds the title and all lines up to the next review title or the end of the
    comment. The first lines under the title are the header. What is read where:

    - A rejection anywhere wins: a Verdict line with a rejection word, or a "Blocking
      Issues" section that is not negated.
    - An approving Verdict line anywhere approves.
    - A bare approval word on a line of its own counts in the header, and as the last
      line of the section. Nowhere else: in the middle of a long body it may be a note
      about one part or about an earlier round.
    - A Verdict line that neither approves nor rejects withholds approval in the header.
      Below the header it is ignored.
    - For approvals the review ends at a heading that names another kind of review,
      such as "## Spec review". An approving line under it is ignored.
    - A blocker section rejects under its other names too: a heading or bold label
      "Blockers", "Blocking", "Blocker", "Blocking findings", "Blocking items".
    - Rejection words in prose, and lines that state the commit, are read in the header
      only. Such prose decides when there is no approval, and also when every approval
      stands below the header.

    `opening` says the review opens the comment: its title is the comment's first line,
    the marker line aside. Only there may the plugin's event word approve, and on a line
    below the title only when the title says nothing beyond its name, round and commit.
    Anywhere else the event word agrees with an approval but does not make one: a status
    note such as "**Adversarial Review:** ADV_REVIEW_CLEAN (abc1234)" is written in it.

    With `read_prose` off, a rejection word in the prose under the title does not count:
    only the title, a Verdict line or a "Blocking Issues" section can reject.
    """
    title = window[0]
    reject_line: str | None = None
    hedged_line: str | None = None
    field_lines: list[str] = []
    event = rules.get("approve_event")
    beside = rules.get("beside")
    event_on_title = event is not None and opening
    event_on_line = event_on_title and _title_rest_is_neutral(title, rules)

    def approval(value: str) -> str | None:
        """ "yes" for an approval, "agrees" for the event word where it may not approve."""
        if _value_approves(value, rules["approve"], beside):
            return "yes"
        if event is not None and _value_approves(value, event, beside):
            return "yes" if event_on_line else "agrees"
        return None

    approve_lines: list[str] = []
    name = rules["name"].search(title)
    if name is not None and not _title_middle_is_neutral(name.groupdict().get("inner") or ""):
        # "Adversarial Self-Review", "Adversarial not yet a Review": no approval at all.
        may_approve = False
    if _title_rejects(title, rules, first_title):
        reject_line = title
    elif _title_approves(title, rules, event_on_title):
        approve_lines.append(title)

    rest = window[1:]
    header = window[: 1 + _VERDICT_HEADER_LINES]
    value_expected = False
    late_approvals = 0
    # For approvals the review ends at a heading that names another kind of review, such
    # as "## Spec review". A verdict under it is that review's. Rejections are still read
    # to the end.
    approvals_end = len(rest)
    if event is not None:
        approvals_end = next(
            (i for i, text in enumerate(rest) if _other_review_heading(text, rules)), len(rest)
        )
    for idx, line in enumerate(rest):
        may_approve_here = idx < approvals_end
        in_header = idx < _VERDICT_HEADER_LINES
        # The last line of the whole review. A bare word just above another review's
        # heading is not it.
        is_last = idx == len(rest) - 1
        field = _VERDICT_FIELD_RE.match(line)
        if field and not re.search(r"\w", field.group(1)):
            # "## Verdict" alone is a heading. The line after it is the verdict, and is
            # held to the same rule as a value on the Verdict line itself.
            value_expected = True
            continue
        if value_expected and _MARKDOWN_HEADING_RE.match(line) and rules["name"].search(line):
            # A sub-heading that names the review is not the value of "## Verdict".
            value_expected = False
        raw_value = field.group(1) if field else (line if value_expected else None)
        value_expected = False
        if raw_value is not None:
            value = _VERDICT_NEGATED_FINDING_RE.sub(" ", raw_value)
            approves = approval(raw_value)
            if approves and not may_approve_here:
                # An approving line under another review's heading. Not ours.
                continue
            if approves == "yes":
                approve_lines.append(line)
                late_approvals += 0 if in_header else 1
            elif approves == "agrees":
                pass
            elif rules["reject"].search(value):
                reject_line = reject_line or line
            elif in_header:
                # "LGTM once CI is green", "cannot give LGTM", "~~LGTM~~": a verdict line
                # that is not the approval word with an allowed ending withholds approval.
                hedged_line = hedged_line or line
            else:
                # Below the header such a line is ignored. It is not a verdict.
                continue
            field_lines.append(line)
            continue
        if may_approve_here and (in_header or is_last) and approval(line) == "yes":
            approve_lines.append(line)
            late_approvals += 0 if in_header else 1
            continue
        label = rules.get("section_label")
        labelled_section = label.match(line) if label is not None else None
        if rules["section"].match(line) or labelled_section:
            following = rest[idx + 1] if idx + 1 < len(rest) else ""
            # The heading line or the line under it says there are none: "none", "nil",
            # "n/a" or "0" right after the heading, or "no blocking issues". Other
            # wordings, such as "No issues found.", are not taken for it: a line that
            # only opens that way may go on to list an issue.
            says_none = _VERDICT_NEGATED_FINDING_RE.search(f"{line} {following}")
            if labelled_section and not says_none:
                # The same words for "none", right after the label.
                after_label = f"{line[labelled_section.end() :]} {following}"
                says_none = _SECTION_NONE_RE.match(after_label)
            if not says_none:
                reject_line = reject_line or line

    approve_line = approve_lines[0] if approve_lines else None
    prose = _VERDICT_NEGATED_FINDING_RE.sub(" ", "\n".join(header)[:400])
    prose_rejects = read_prose and bool(rules.get("reject_core", rules["reject"]).search(prose))
    # Every approval was found below the header. Rejection words in the header's prose
    # then still decide, as they did when the lines below were not read at all.
    only_late = bool(approve_lines) and late_approvals == len(approve_lines)
    if reject_line is not None:
        verdict, read_line = VERDICT_CHANGES_NEEDED, reject_line
    elif only_late and prose_rejects:
        verdict, read_line = VERDICT_CHANGES_NEEDED, title
    elif approve_line is not None and may_approve and hedged_line is None:
        verdict, read_line = VERDICT_LGTM, approve_line
    elif prose_rejects:
        verdict, read_line = VERDICT_CHANGES_NEEDED, title
    else:
        verdict, read_line = VERDICT_UNCLEAR, hedged_line or title

    if verdict == VERDICT_LGTM:
        # An approval covers the commit named on its own line, else on the title. Only
        # when neither names one are the lines under the title used, and then only lines
        # that state the commit, such as "Commit: `abc1234`", and only when they agree. A
        # commit id in a sentence, as in "def5678 was pushed afterwards", approves nothing.
        # Of several approving lines the first decides. When neither it nor the title
        # names a commit, a later approving line that names one is used.
        shas = (
            _ids_in(read_line)
            or _ids_in(title)
            or next((ids for line in approve_lines if (ids := _ids_in(line))), [])
        )
        labelled: list[str] = []
        for line in header[1:]:
            label = _COMMIT_LABEL_LINE_RE.match(line)
            if label and label.group(1)[:7].lower() not in labelled:
                labelled.append(label.group(1)[:7].lower())
        # What a marker line is checked against: the ids on the approval line or the
        # title, and the labelled lines.
        line_ids = list(shas)
        if not shas:
            shas = labelled if len(labelled) == 1 else []
    else:
        # For the record only. A review that is not an approval always counts against
        # the head commit, whatever ids it mentions.
        shas = _ids_in(title)
        line_ids = []
        labelled = []
    # A title that carries a round number or a commit id, or a title or Verdict line
    # that holds the approval word even hedged, is a review in its own right. A second
    # title with none of these is taken to be a sub-heading.
    attempted = bool(
        field_lines
        or rules["approve"].search(title)
        or (event is not None and event.search(title))
        or _TITLE_ROUND_RE.search(title)
        or _ids_in(title)
    )
    return {
        "verdict": verdict,
        "shas": shas,
        "line": read_line,
        "attempted": attempted,
        "line_ids": line_ids,
        "labelled": labelled,
    }


def parse_review_sections(body: str, kind: str = "adversarial") -> list[dict[str, Any]]:
    """Every review found in one comment, in the order written. Empty when there is none.

    A comment normally holds one review. When it holds several review titles, each is
    read with the lines under it, so a "Round 2 — Changes Needed" below a "Round 1 — LGTM"
    is not lost. A later title that makes no attempt at a verdict is a sub-heading and is
    skipped; one with a hedged approval is kept, and reads as unclear.
    Who posted the comment does not matter: in a single-login setup every worker posts
    under the same name.

    The reviewer's marker line, `<!-- adv-rev head:<commit id> -->`, also opens a review.
    It names the reviewed commit: an approval that names no commit takes the marker's, and
    an approval that names a different one is unclear.

    A comment with no review heading and no marker approves in one shape only, a first
    line that is a Verdict line with the event word ADV_REVIEW_CLEAN and the commit on it:
    see `_verdict_line_opening`.
    Otherwise it can still reject, and only reject: see `_loose_rejection`.
    """
    rules = _VERDICT_KINDS[kind]
    marker_re = rules.get("marker")
    marker_ids: list[str] = []
    marker_line = ""
    marker_at = 0
    own_lines: list[str] = []
    for line in strip_quotes_and_code(body):
        marker = marker_re.match(line) if marker_re is not None else None
        if marker is None:
            own_lines.append(line)
            continue
        if not marker_ids:
            marker_line, marker_at = line, len(own_lines)
        if (short := marker.group(1)[:7].lower()) not in marker_ids:
            marker_ids.append(short)
    candidates = [
        (idx, title_kind)
        for idx, line in enumerate(own_lines)
        if (title_kind := _review_title_kind(line, idx, rules)) is not None
    ]
    # Settle which lines are review titles. A weak title counts only when it rejects,
    # and a line that does not count is an ordinary line of the review above it.
    #
    # A heading with words inside the name is a full review only as the comment's first
    # line, and only when those words are plain ones. Otherwise it is weak, and its prose
    # is not read for rejection words: "Changes requested in round 1 are all fixed" under
    # such a sub-heading rejects nothing.
    #
    # A later heading with the plain name and no round number, commit id or verdict on
    # it is a sub-heading. It is weak too, so "LGTM" under it cannot open an approving
    # review below "Round 2 — CHANGES NEEDED". Its prose is read, as it always was.
    titles: list[tuple[int, str, bool]] = []
    rejecting_above = False
    for pos, (idx, title_kind) in enumerate(candidates):
        read_prose = False
        end = candidates[pos + 1][0] if pos + 1 < len(candidates) else len(own_lines)
        # An unmarked first-line title can never approve, so it is not a review that a
        # later heading could be a sub-heading of, unless it rejects. The same holds for
        # a reply heading: a sub-heading under "Response to ... — CHANGES NEEDED" must
        # not open an approving review of its own.
        review_above = rejecting_above or any(kind == "review" for _, kind, _ in titles)
        if title_kind in ("reply", "plain"):
            probe = _parse_review_section(own_lines[idx:end], False, rules)
            rejecting_above = rejecting_above or probe["verdict"] == VERDICT_CHANGES_NEEDED
        if title_kind == "review":
            name = rules["name"].search(own_lines[idx])
            inner = (name.groupdict().get("inner") or "").strip() if name else ""
            if inner and (idx != 0 or review_above or not _title_middle_is_neutral(inner)):
                title_kind = "weak"
            elif review_above and not _title_says_review(own_lines[idx], rules):
                title_kind, read_prose = "weak", True
        if title_kind == "weak":
            window = own_lines[idx:end]
            # Read it as the review it would be. Only a rejection makes it one; an
            # approval under it belongs to the review above and is read there.
            section = _parse_review_section(
                window, True, rules, read_prose=read_prose, first_title=not review_above
            )
            if section["verdict"] != VERDICT_CHANGES_NEEDED:
                continue
            title_kind = "reply"
            rejecting_above = True
        titles.append((idx, title_kind, not review_above))
    sections: list[dict[str, Any]] = []
    for pos, (idx, title_kind, first_title) in enumerate(titles):
        end = titles[pos + 1][0] if pos + 1 < len(titles) else len(own_lines)
        window = own_lines[idx:end]
        # Under a marker line the comment is a review whatever its title looks like, so
        # a title written without Markdown may approve too.
        may_approve = title_kind == "review" or (title_kind == "plain" and bool(marker_ids))
        section = _parse_review_section(
            window, may_approve, rules, opening=idx == 0, first_title=first_title
        )
        if title_kind == "reply" and section["verdict"] != VERDICT_CHANGES_NEEDED:
            continue
        if sections and section["verdict"] == VERDICT_UNCLEAR and not section["attempted"]:
            continue
        sections.append(section)
    if marker_ids and not candidates:
        # No line that could be a review title: the marker line stands in for it, with
        # the lines under it. A reply heading stays a reply, marker or not, and a first
        # line such as "Adversarial Self-Review" stays what it is.
        window = [marker_line, *own_lines[marker_at:]]
        sections.append(_parse_review_section(window, True, rules, opening=True))
    if marker_ids and sections:
        for section in sections:
            _apply_marker(section, marker_ids, own_lines)
        return sections
    if not sections:
        # A rejection anywhere in the comment comes first.
        loose = _loose_rejection(own_lines, rules)
        if loose is not None:
            return [loose]
        if not marker_ids and not candidates:
            opened = _verdict_line_opening(own_lines, rules)
            if opened is not None:
                return [opened]
    return sections


def _verdict_line_opening(
    own_lines: list[str], rules: dict[str, re.Pattern[str]]
) -> dict[str, Any] | None:
    """A comment with no review heading and no marker that opens with a Verdict line.

    It is an approval only when that first line holds the plugin's event word
    ADV_REVIEW_CLEAN, alone or beside LGTM, followed only by an allowed ending, and names
    the commit on that same line:
    "**Verdict: LGTM (ADV_REVIEW_CLEAN)** at abc1234", "Verdict: ADV_REVIEW_CLEAN @ abc1234".

    "Verdict: LGTM @ abc1234" is not a review. Without the event word the line does not
    say whose verdict it is: a spec review, a security review, a pre-merge note, a
    developer's self-check, a person or a code-review bot may open a comment the same
    way, and none of them may stand in for the adversarial review. The event word is the
    rule. The list of other roles' words is only a second check, for a comment that
    carries the event word and still names another kind of review.

    With no commit on the line, with a condition after the word, or lower down in the
    comment, it approves nothing.

    Words may follow the commit when they say nothing more, in a bracket or after a dash
    or a comma: "... at abc1234 (Round 2, delta def5678..abc1234)",
    "... at abc1234 — Round 2, head abc1234". They are held to the neutral words of the
    review title, so "once CI passes", "(Round 2, B1 still open)" and "— not final"
    approve nothing. The approved commit is always the first one on the line.

    The commit may also be named in that tail, with "head <id>" or "commit <id>", when no
    "at", "@" or "on" came first: "... — Round 2, head abc1234".

    The caller has already looked for a rejecting Verdict line and the rejection event
    word anywhere in the comment. A line below that names the review and rejects makes
    the comment a rejection too. The lines under the Verdict line are also read as under
    a review title, so "Blocking Issues" makes it a rejection. Anything unclear leaves
    the comment what it was before: not a review.
    """
    event = rules.get("approve_event")
    if event is None or not own_lines:
        return None
    first = _FIRST_VERDICT_LINE_RE.match(own_lines[0])
    if first is None or not _ids_in(own_lines[0]):
        return None
    line = own_lines[0]
    value = first.group(1)
    beside = rules.get("beside")

    def approves(text: str) -> bool:
        # The event word is the verdict itself, or it stands beside the approval word in
        # a place the usual ending rule allows: after a slash or in the bracket.
        by_event = _value_approves(text, event, beside)
        return by_event or (
            _value_approves(text, rules["approve"], beside) and bool(event.search(text))
        )

    # The commit that counts is the first one on the line.
    commit = _ids_in(line)[0]
    strict_line = line
    if not approves(value):
        # Not the bare form. Words may follow the commit when they say nothing more:
        # "... at abc1234 (Round 2, delta def5678..abc1234)". The commit is then the one
        # straight after "at", "@" or "on". Another id in the tail, such as the start of
        # a range, never becomes the approved commit.
        at = _APPROVAL_ON_COMMIT_RE.search(value)
        if (
            at is not None
            and _ids_in(at.group(0)) == [commit]
            and approves(value[: at.end()])
            and _verdict_tail_is_neutral(value[at.end() :])
        ):
            cut = at.end()
        else:
            # No "at", "@" or "on" before the commit. The verdict stops where its
            # allowed endings stop, and the tail names the commit with "head <id>" or
            # "commit <id>": "... — Round 2, head abc1234". That commit must be the
            # first one on the line.
            ends = [
                end
                for token in (event, rules["approve"])
                if (end := _approving_prefix_end(value, token, beside)) is not None
                and approves(value[:end])
            ]
            if not ends:
                return None
            cut = max(ends)
            tail = value[cut:]
            if not _verdict_tail_is_neutral(tail) or _tail_names_commit(tail) != commit:
                return None
        strict_line = line[: first.start(1) + cut]
    # A rejection in the comment wins. The caller has looked for a rejecting Verdict line
    # and the rejection event word. A line lower down that names the review and rejects,
    # such as "**Adversarial Security Review — CHANGES NEEDED**", is no review title
    # where it stands, but under an approving Verdict line it is read as the rejection.
    for lower in own_lines[1:]:
        if _review_title_kind(lower, 0, rules) is None:
            continue
        below = _parse_review_section([lower], False, rules)
        if below["verdict"] == VERDICT_CHANGES_NEEDED:
            return below
    if any(_OTHER_REVIEW_WORDS_RE.search(line) for line in own_lines):
        return None
    # The Verdict line stands in for the title and is read as the first line under it,
    # without its tail. The rest of the comment follows.
    window = [strict_line, strict_line, *own_lines[1:]]
    section = _parse_review_section(window, True, rules, opening=True, read_prose=False)
    if section["verdict"] == VERDICT_UNCLEAR:
        return None
    if section["verdict"] == VERDICT_LGTM:
        section["line"] = line
        section["shas"] = [commit]
        section["line_ids"] = [commit]
    return section


def _title_rejects(title: str, rules: dict[str, re.Pattern[str]], first_title: bool = True) -> bool:
    """True when a review title holds a rejection word where one counts.

    The newer rejection words count only after the review's name, and only on the first
    review title of a comment: a sub-heading such as "Adversarial Review of the rejected
    approach" under an approval rejects nothing.
    """
    clean = _VERDICT_NEGATED_FINDING_RE.sub(" ", title)
    more = rules.get("reject_more")
    if more is None:
        return bool(rules["reject"].search(clean))
    if rules["reject_core"].search(clean):
        return True
    if not first_title:
        return False
    name = rules["name"].search(clean)
    return bool(more.search(clean[name.start() if name else 0 :]))


def _title_says_review(title: str, rules: dict[str, re.Pattern[str]]) -> bool:
    """True when a title carries a round number, a commit id or a verdict word."""
    event = rules.get("approve_event")
    return bool(
        _TITLE_ROUND_RE.search(title)
        or _ids_in(title)
        or rules["approve"].search(title)
        or (event is not None and event.search(title))
        or _title_rejects(title, rules, first_title=False)
    )


def _apply_marker(section: dict[str, Any], marker_ids: list[str], own_lines: list[str]) -> None:
    """Hold an approval to the commit named by the comment's marker line.

    An approval that names no commit takes the marker's commit. The verdict is unclear
    when the approval line or the title names commits and the marker's is not among
    them, when any line of the comment states another commit ("Commit: def5678",
    "| Head | def5678 |"), or when the comment holds two different markers. A range on
    the title that includes the marker's commit, as in "delta def5678..abc1234", is fine.
    """
    if section["verdict"] != VERDICT_LGTM:
        return
    marker = marker_ids[0]
    line_ids = section.get("line_ids") or []
    states_another = any(
        _COMMIT_STATEMENT_RE.match(line) and (ids := _ids_in(line)) and marker not in ids
        for line in own_lines
    )
    if (
        len(marker_ids) > 1
        or (line_ids and marker not in line_ids)
        or any(commit != marker for commit in section.get("labelled") or [])
        or states_another
    ):
        section["verdict"] = VERDICT_UNCLEAR
        section["line"] = f"{section['line']} [marker line names {' and '.join(marker_ids)}]"
        return
    section["shas"] = [marker_ids[0]]


def _loose_rejection(
    own_lines: list[str], rules: dict[str, re.Pattern[str]]
) -> dict[str, Any] | None:
    """A rejection in a comment that is not a review. None when there is none.

    Two shapes count, in the author's own prose only, never in quoted text or code:
    a Verdict line, bold or plain, that holds a rejection word, as in
    "**Verdict: CHANGES NEEDED** — head abc1234", "Final Verdict: REJECTED" or
    "Verdict: NOT ADV_REVIEW_CLEAN", with the value on the next line when the Verdict line
    holds none; and the plugin's own event word ADV_CHANGES_NEEDED or
    ADV_REVIEW_CHANGES_NEEDED anywhere in a line.

    The result is marked `loose`. It counts against the head commit like any rejection,
    but not as a review round: the reviewer's hand-off line often stands beside the
    review comment itself, and counting both would reach the fix-round limit early.
    These shapes can never approve.
    """
    event_reject = rules.get("event_reject")
    if event_reject is None:
        return None
    for idx, line in enumerate(own_lines):
        field = _LOOSE_VERDICT_LINE_RE.match(line)
        rejects = False
        if field:
            value = field.group(1)
            if not re.search(r"\w", value) and idx + 1 < len(own_lines):
                # "## Verdict" alone: the line after it is the verdict.
                value = line = own_lines[idx + 1]
            value = _VERDICT_NEGATED_FINDING_RE.sub(" ", value)
            rejects = bool(rules["reject"].search(value) or _LOOSE_NOT_CLEAN_RE.search(value))
        if rejects or event_reject.search(line):
            return {
                "verdict": VERDICT_CHANGES_NEEDED,
                "shas": [],
                "line": line,
                "attempted": True,
                "loose": True,
            }
    return None


def parse_review_verdict(body: str, kind: str = "adversarial") -> dict[str, Any] | None:
    """Read one comment. None when it is not a review comment of this kind.

    Otherwise `{"verdict": LGTM | CHANGES_NEEDED | UNCLEAR, "shas": [...], "line": str}`,
    where `shas` are the commits the verdict names and `line` is the line it was read
    from. For a comment that holds several reviews this is the first rejection, or else
    the last review; `parse_review_sections` returns them all.

    A review approves only under a heading, a bold title or the reviewer's marker line,
    and only when the title, a `Verdict:` line or a line of its own holds the approval
    word followed by nothing but an allowed ending. A rejection word on the title or on a
    `Verdict:` line, or a "Blocking Issues" section, makes it a rejection whatever else
    it says. Everything else is UNCLEAR.

    A comment that is not a review is still returned as a rejection, marked `loose`, when
    its own prose holds a Verdict line with a rejection word or the plugin's
    "changes needed" event word. It is returned as an approval only when its first line
    is a Verdict line that holds ADV_REVIEW_CLEAN and names the commit.
    """
    sections = parse_review_sections(body, kind)
    if not sections:
        return None
    for section in sections:
        if section["verdict"] == VERDICT_CHANGES_NEEDED:
            return section
    return sections[-1]


def parse_adversarial_verdict(body: str) -> dict[str, Any] | None:
    return parse_review_verdict(body, "adversarial")


def _comment_time(comment: dict[str, Any]) -> datetime | None:
    try:
        return parse_iso_timestamp(comment.get("createdAt") or comment.get("created_at"))
    except (TypeError, ValueError):
        return None


def _verdict_comments_in_order(
    comments: list[dict[str, Any]], kind: str
) -> list[tuple[dict[str, Any], dict[str, Any], datetime | None]]:
    """Reviews of one kind, oldest first, as (comment, parsed verdict, time).

    A comment that holds several reviews yields one entry for each, in the order written.
    """
    found: list[tuple[int, int, dict[str, Any], dict[str, Any], datetime | None]] = []
    for idx, cm in enumerate(comments):
        if not isinstance(cm, dict):
            continue
        when = _comment_time(cm)
        for part, parsed in enumerate(parse_review_sections(str(cm.get("body") or ""), kind)):
            found.append((idx, part, cm, parsed, when))
    if found and all(item[4] is not None for item in found):
        found.sort(key=lambda item: (item[4], item[0], item[1]))
    return [(cm, parsed, when) for _, _, cm, parsed, when in found]


def _verdict_commit_for_head(shas: list[str], head_oid: str) -> str | None:
    """The commit a verdict names: the one matching head when present, else the last one."""
    matching = [s for s in shas if head_oid and head_oid.startswith(s)]
    if matching:
        return matching[0]
    return shas[-1] if shas else None


def summarize_adversarial_reviews(comments: list[dict[str, Any]], head_oid: str) -> dict[str, Any]:
    """Fold every adversarial review comment on a pull request into one summary.

    The newest review decides `adv_lgtm_on_head`. An approval counts for the head commit
    only when it names that commit. A review that is not an approval always counts
    against the head commit, whatever ids it mentions: guessing which commit a rejection
    is "really" about is how rejections get lost. An approval that names no commit never
    counts and changes nothing. `carry_over_oid` is the commit named by the latest
    approval, kept only while no later review that is not an approval followed it.
    """
    summary: dict[str, Any] = {
        "had_prior_adv_review": False,
        "had_prior_adv_lgtm": False,
        "adv_review_rounds": 0,
        "adv_consecutive_failures": 0,
        "last_adv_review_oid": None,
        "last_adv_review_verdict": None,
        "adv_lgtm_on_head": False,
        "head_verdict": None,
        "verdict_issue": None,
        "carry_over_oid": None,
        "first_adv_lgtm_dt": None,
        "adv_lgtm_short_oids": [],
        "adv_bounce_origins": [],
    }
    head = (head_oid or "").lower()
    head_line = ""
    unnamed_approval_line: str | None = None
    for cm, parsed, when in _verdict_comments_in_order(comments, "adversarial"):
        verdict = parsed["verdict"]
        named = bool(parsed["shas"])
        c_sha = _verdict_commit_for_head(parsed["shas"], head)
        # A rejection read from a comment that is not a review counts against the head
        # commit, but not as a review round.
        counts_as_round = not parsed.get("loose")
        summary["had_prior_adv_review"] = True
        if counts_as_round:
            summary["adv_review_rounds"] += 1
        if verdict == VERDICT_LGTM and not named:
            unnamed_approval_line = str(parsed.get("line") or "")
            continue
        unnamed_approval_line = None
        if verdict == VERDICT_LGTM:
            summary["had_prior_adv_lgtm"] = True
            summary["adv_consecutive_failures"] = 0
            summary["carry_over_oid"] = c_sha
            first_dt = summary["first_adv_lgtm_dt"]
            if when and (first_dt is None or when < first_dt):
                summary["first_adv_lgtm_dt"] = when
            if c_sha and c_sha not in summary["adv_lgtm_short_oids"]:
                summary["adv_lgtm_short_oids"].append(c_sha)
        else:
            summary["carry_over_oid"] = None
            if verdict == VERDICT_CHANGES_NEEDED:
                if counts_as_round:
                    summary["adv_consecutive_failures"] += 1
                for orig_match in ORIGIN_TAG_RE.finditer(str(cm.get("body") or "")[:600]):
                    bucket = orig_match.group(1).upper()
                    if (
                        bucket in BOUNCE_ORIGIN_BUCKETS
                        and bucket not in summary["adv_bounce_origins"]
                    ):
                        summary["adv_bounce_origins"].append(bucket)
        if c_sha:
            summary["last_adv_review_oid"] = c_sha
        summary["last_adv_review_verdict"] = verdict
        names_head = bool(c_sha and head and head.startswith(c_sha))
        if verdict != VERDICT_LGTM:
            summary["head_verdict"] = verdict
            head_line = str(parsed.get("line") or "")
        elif names_head:
            summary["head_verdict"] = VERDICT_LGTM
            head_line = str(parsed.get("line") or "")
        else:
            # The newest review approves some other commit. It says nothing about head.
            summary["head_verdict"] = None
            head_line = ""
    summary["adv_lgtm_on_head"] = summary["head_verdict"] == VERDICT_LGTM
    # When head is not approved, say whether a review comment was there but unreadable.
    if not summary["adv_lgtm_on_head"]:
        if unnamed_approval_line is not None:
            summary["verdict_issue"] = {"kind": "no_commit", "line": unnamed_approval_line}
        elif summary["head_verdict"] == VERDICT_UNCLEAR:
            summary["verdict_issue"] = {"kind": "unclear", "line": head_line}
    return summary


def _has_reply_after(
    pr: dict[str, Any],
    reviewer: str,
    since: datetime | None,
    bot_logins: set[str],
) -> bool:
    """True when someone other than the reviewer wrote on the pull request after `since`.

    Review verdict comments and bot comments are not replies to the reviewer.
    """
    if since is None:
        return False

    def _counts(author: str, when: datetime | None, body: str) -> bool:
        if not author or author == reviewer or _is_bot_login(author, bot_logins):
            return False
        if when is None or when <= since:
            return False
        for kind in _VERDICT_KINDS:
            parsed = parse_review_verdict(body, kind)
            if parsed is not None and not parsed.get("loose"):
                return False
        return True

    for cm in (pr.get("comments") or {}).get("nodes") or []:
        if _counts(
            str((cm.get("author") or {}).get("login") or ""),
            _comment_time(cm),
            str(cm.get("body") or ""),
        ):
            return True
    for th in (pr.get("reviewThreads") or {}).get("nodes") or []:
        for cm in (th.get("comments") or {}).get("nodes") or []:
            if _counts(
                str((cm.get("author") or {}).get("login") or ""),
                _comment_time(cm),
                str(cm.get("body") or ""),
            ):
                return True
    return False


def _enrich_open_pr_node(
    pr: dict[str, Any],
    *,
    repo_root: Path,
    repo_dir: Path,
    remote: RemoteRepoInfo,
    gh_cli: str,
    now: datetime,
    bot_logins: set[str],
    configured_reviewers: list[str],
    ignored_checks: set[str],
    shared_patterns: list[str],
    nit_nums: set[int],
    base_branch: str,
    dry_run: bool,
    auto_merge: bool,
    settle_target: int,
    gate_receipt_map: dict[str, dict[str, Any]],
    verified_gate_shas: set[str],
    existing_ci_ids: set[str],
    allow_ci_ingest: bool,
    bot_pr_transitions: dict[int, dict[str, Any]] | None = None,
    ready_at_map: dict[int, datetime] | None = None,
    owner_login: str = "",
    workers_share_owner_login: bool | None = None,
    ci_required: bool = True,
) -> dict[str, Any]:
    head_oid = str(pr.get("headRefOid") or "")
    author_obj = pr.get("author") or {}
    author_login = str(author_obj.get("login") or "")
    author_type = str(author_obj.get("__typename") or author_obj.get("type") or "")
    is_draft = bool(pr.get("isDraft"))
    head_branch = str(pr.get("headRefName") or "")
    is_bot_pr = _is_bot_login(
        author_login,
        bot_logins,
        author_type=author_type,
        head_branch=head_branch,
    )
    base_ref_name = str(pr.get("baseRefName") or "").strip()

    commit_nodes = (pr.get("commits") or {}).get("nodes") or []
    commit_obj = (commit_nodes[0].get("commit") or {}) if commit_nodes else {}
    committed_dt = parse_iso_timestamp(commit_obj.get("committedDate"))
    rollup = commit_obj.get("statusCheckRollup") or {}
    contexts = (rollup.get("contexts") or {}).get("nodes") or []

    pending_checks: list[str] = []
    failing_checks: list[str] = []
    passing_checks: list[str] = []
    signal_times: list[datetime] = [committed_dt] if committed_dt else []

    for ctx in deduplicate_check_contexts(contexts):
        tname, cname = _check_context_kind_and_name(ctx)
        if tname == "CheckRun":
            status = (ctx.get("status") or "").upper()
            concl = (ctx.get("conclusion") or "").upper()
            if cname in ignored_checks:
                continue
            comp_dt = _safe_parse_iso_timestamp(
                ctx.get("completedAt")
            ) or _safe_parse_iso_timestamp(ctx.get("startedAt"))
            if comp_dt:
                signal_times.append(comp_dt)
            if status != "COMPLETED":
                pending_checks.append(cname)
            elif concl in {"SUCCESS", "NEUTRAL", "SKIPPED"}:
                passing_checks.append(cname)
            else:
                failing_checks.append(f"{cname}:{concl}")
        elif tname == "StatusContext":
            state = (ctx.get("state") or "").upper()
            if cname in ignored_checks:
                continue
            c_dt = _safe_parse_iso_timestamp(ctx.get("createdAt"))
            if c_dt:
                signal_times.append(c_dt)
            if state == "PENDING":
                pending_checks.append(cname)
            elif state == "SUCCESS":
                passing_checks.append(cname)
            else:
                failing_checks.append(f"{cname}:{state}")

    # Parts of the pull request that could not be read in full. A failed call for check
    # results is "unknown": it is never read as "no failures" or as "this repo has no CI".
    data_gaps = sorted({str(g) for g in (pr.get("fetchGaps") or []) if str(g)})
    checks_unknown = FETCH_GAP_CHECKS in data_gaps

    active_contexts_present = bool(passing_checks or pending_checks or failing_checks)
    # A repo that declares it has no CI has no check to wait for. If a check does show up
    # on a PR there, it is handled like any other check.
    ci_not_required = not ci_required and not active_contexts_present and not checks_unknown
    local_gate_on_head = bool(head_oid and head_oid in verified_gate_shas)
    ci_checks_complete = (
        (active_contexts_present and not pending_checks) or ci_not_required
    ) and not checks_unknown
    all_ci_green = ci_checks_complete and not failing_checks

    # Review bots start when a PR is marked ready, so the settle window is measured from the
    # later of "CI finished" and "marked ready". Without this, CI that finished while the PR
    # was still a Draft would make the window look over the moment the PR flips to Ready.
    ready_for_review_dt: datetime | None = None
    if not is_draft:
        if ready_at_map is None:
            ready_at_map = _read_takeover_times(repo_root)
        ready_for_review_dt = ready_at_map.get(int(pr.get("number") or 0))
        if (
            ready_for_review_dt is None
            and all_ci_green
            and settle_target > 0
            and not ci_not_required
        ):
            ready_for_review_dt = _fetch_ready_for_review_at(
                repo_root, remote, gh_cli, int(pr.get("number") or 0), head_oid
            )
        if ready_for_review_dt is not None:
            signal_times.append(ready_for_review_dt)

    latest_signal = max(signal_times) if signal_times else None
    elapsed_since_signal = (
        max(0, int((now - latest_signal).total_seconds())) if latest_signal else 0
    )
    settle_remaining = max(0, settle_target - elapsed_since_signal) if all_ci_green else None
    if ci_not_required:
        # The settle window waits for bots that react to CI; with no CI there is none.
        settle_remaining = 0
    ci_settled = all_ci_green and settle_remaining == 0

    unresolved_bot_threads: list[dict[str, Any]] = []
    unresolved_human_threads: list[dict[str, Any]] = []
    for th in (pr.get("reviewThreads") or {}).get("nodes") or []:
        if th.get("isResolved"):
            continue
        comments = (th.get("comments") or {}).get("nodes") or []
        if not comments:
            continue
        first = comments[0]
        last = comments[-1]
        c_author = (first.get("author") or {}).get("login") or ""
        entry = {
            "thread_id": th.get("id"),
            "first_comment_db_id": first.get("databaseId"),
            "author": c_author,
            "last_reply_author": (last.get("author") or {}).get("login") or "",
            "is_outdated": th.get("isOutdated"),
            "path": th.get("path"),
            "line": th.get("line"),
            "snippet": " ".join((first.get("body") or "").split())[:180],
        }
        if _is_bot_login(c_author, bot_logins):
            unresolved_bot_threads.append(entry)
        else:
            unresolved_human_threads.append(entry)

    bot_body_inline_reviews: list[dict[str, Any]] = []
    for rev in (pr.get("reviews") or {}).get("nodes") or []:
        r_author = (rev.get("author") or {}).get("login") or ""
        r_body = rev.get("body") or ""
        r_oid = (rev.get("commit") or {}).get("oid")
        if _is_bot_login(r_author, bot_logins) and (
            "Inline Comments" in r_body or "🔴" in r_body or "🟠" in r_body
        ):
            if head_oid and r_oid == head_oid:
                bot_body_inline_reviews.append(
                    {
                        "review_db_id": rev.get("databaseId"),
                        "submitted_at": rev.get("submittedAt"),
                        "commit_oid": r_oid,
                        "snippet": " ".join(r_body.split())[:220],
                    }
                )

    requested_reviewers = [
        (n.get("requestedReviewer") or {}).get("login")
        for n in ((pr.get("reviewRequests") or {}).get("nodes") or [])
        if (n.get("requestedReviewer") or {}).get("login")
    ]
    closing_issues, related_issues = extract_pr_issue_refs(
        pr.get("title") or "",
        pr.get("body") or "",
        head_branch,
        nit_nums,
    )
    if failing_checks and allow_ci_ingest and not is_bot_pr and head_oid:
        missing_ci_capture = False
        for raw_chk in failing_checks:
            cname_only = raw_chk.rsplit(":", 1)[0] if ":" in raw_chk else raw_chk
            chk_slug = re.sub(r"[^a-z0-9]+", "-", cname_only.lower()).strip("-")
            if f"{pr['number']}:{head_oid[:7]}:{chk_slug}" not in existing_ci_ids:
                missing_ci_capture = True
                break
        if missing_ci_capture:
            try:
                inferred_issue = min(closing_issues) if closing_issues else None
                ingested = _ingest_pr_ci_failures(
                    repo_root,
                    remote,
                    int(pr["number"]),
                    gh_cli=gh_cli,
                    issue_num=inferred_issue,
                )
                for rec in ingested.get("recorded") or []:
                    rec_id = str(rec.get("id") or "")
                    if rec_id:
                        existing_ci_ids.add(rec_id)
            except Exception:
                pass
    files_conn = pr.get("files") or {}
    changed_files = sorted({n["path"] for n in (files_conn.get("nodes") or []) if n.get("path")})
    changed_files_truncated = bool((files_conn.get("pageInfo") or {}).get("hasNextPage"))
    main_rel = inspect_main_relation(
        repo_dir,
        head_oid,
        changed_files,
        changed_files_truncated,
        base_branch=base_branch,
        shared_patterns=shared_patterns,
    )
    contains_main = main_rel["contains_origin_main"]

    adv = summarize_adversarial_reviews(
        list((pr.get("comments") or {}).get("nodes") or []), head_oid
    )
    had_prior_adv_review = bool(adv["had_prior_adv_review"])
    had_prior_adv_lgtm = bool(adv["had_prior_adv_lgtm"])
    adv_review_rounds = int(adv["adv_review_rounds"])
    adv_consecutive_failures = int(adv["adv_consecutive_failures"])
    last_adv_review_oid: str | None = adv["last_adv_review_oid"]
    last_adv_review_verdict: str | None = adv["last_adv_review_verdict"]
    adv_lgtm_on_head = bool(adv["adv_lgtm_on_head"])
    first_adv_lgtm_dt: datetime | None = adv["first_adv_lgtm_dt"]
    adv_lgtm_short_oids: set[str] = set(adv["adv_lgtm_short_oids"])
    adv_bounce_origins: list[str] = list(adv["adv_bounce_origins"])
    adv_head_verdict: str | None = adv["head_verdict"]
    adv_verdict_issue: dict[str, str] | None = adv["verdict_issue"]

    latest_human_review: dict[str, dict[str, Any]] = {}
    human_escape_set: set[str] = set()
    for rev in (pr.get("reviews") or {}).get("nodes") or []:
        r_author = (rev.get("author") or {}).get("login") or ""
        if not r_author or r_author == author_login or _is_bot_login(r_author, bot_logins):
            continue
        r_state = (rev.get("state") or "").upper()
        if r_state in {"APPROVED", "CHANGES_REQUESTED", "DISMISSED"}:
            latest_human_review[r_author] = rev
        if r_state == "CHANGES_REQUESTED" and had_prior_adv_lgtm:
            rev_dt = parse_iso_timestamp(rev.get("submittedAt"))
            rev_short = ((rev.get("commit") or {}).get("oid") or "")[:7]
            if (
                (rev_short and rev_short in adv_lgtm_short_oids)
                or (rev_dt and first_adv_lgtm_dt and rev_dt >= first_adv_lgtm_dt)
                or (first_adv_lgtm_dt is None)
            ):
                human_escape_set.add(r_author)

    approved_by: list[str] = []
    changes_requested_by: list[dict[str, Any]] = []
    for login, rev in sorted(latest_human_review.items()):
        r_state = (rev.get("state") or "").upper()
        if r_state == "APPROVED":
            approved_by.append(login)
        elif r_state == "CHANGES_REQUESTED":
            rev_dt = parse_iso_timestamp(rev.get("submittedAt"))
            rev_oid = (rev.get("commit") or {}).get("oid") or ""
            is_descendant = False
            if head_oid and rev_oid and rev_oid[:7] != head_oid[:7]:
                res = subprocess.run(
                    ["git", "-C", str(repo_dir), "merge-base", "--is-ancestor", rev_oid, head_oid],
                    capture_output=True,
                )
                if res.returncode == 0:
                    is_descendant = True
            fix_pushed_since = bool(
                head_oid
                and rev_oid[:7] != head_oid[:7]
                and (
                    (committed_dt and rev_dt and committed_dt > rev_dt)
                    or (is_descendant and latest_signal and rev_dt and latest_signal > rev_dt)
                    or (is_descendant and adv_lgtm_on_head)
                )
            )
            changes_requested_by.append(
                {
                    "login": login,
                    "submitted_at": rev.get("submittedAt"),
                    "commit_oid": rev_oid[:7] if rev_oid else None,
                    "re_requested": login in requested_reviewers,
                    "fix_pushed_since": fix_pushed_since,
                    "replied_since": _has_reply_after(pr, login, rev_dt, bot_logins),
                    "snippet": " ".join((rev.get("body") or "").split())[:200],
                }
            )

    needs_human_changes_fix = any(not d["fix_pushed_since"] for d in changes_requested_by)
    reviewers_needing_rerequest = [
        d["login"] for d in changes_requested_by if d["fix_pushed_since"] and not d["re_requested"]
    ]
    waiting_rerequested_reviewers = [
        d["login"] for d in changes_requested_by if d["fix_pushed_since"] and d["re_requested"]
    ]

    adv_loop_cap = 2 if (not is_draft and had_prior_adv_lgtm) else 3
    adv_loop_cap_exceeded = bool(adv_consecutive_failures >= adv_loop_cap)

    # Carry-over starts from the commit that the latest approval itself named, and only
    # while no later review comment of any kind followed that approval.
    carry_over_oid: str | None = adv["carry_over_oid"]
    pure_main_merge_since_adv_lgtm = bool(
        not adv_lgtm_on_head
        and carry_over_oid
        and not head_oid.startswith(carry_over_oid)
        and not any(d["fix_pushed_since"] for d in changes_requested_by)
        and head_oid
        and is_pure_main_merge_since_adv_lgtm(
            repo_dir,
            carry_over_oid,
            head_oid,
            changed_files,
            base_branch=base_branch,
        )
    )
    effective_adv_lgtm = adv_lgtm_on_head or pure_main_merge_since_adv_lgtm

    needs_adv_rereview = bool(
        not is_draft
        and not is_bot_pr
        and (had_prior_adv_review or any(d["fix_pushed_since"] for d in changes_requested_by))
        and not effective_adv_lgtm
    )

    merge_state = pr.get("mergeStateStatus") or "UNKNOWN"
    # The merge state of every draft reads DRAFT, so a conflict on a draft shows only in
    # the separate `mergeable` field (MERGEABLE, CONFLICTING or UNKNOWN).
    mergeable = str(pr.get("mergeable") or "").upper()
    has_conflict = merge_state == "DIRTY" or mergeable == "CONFLICTING"
    review_decision = pr.get("reviewDecision") or ""
    needs_trial_merge_gate = bool(main_rel["needs_trial_merge_gate"])
    merge_fast_path = bool(not has_conflict and not needs_trial_merge_gate)
    touches_shared_contract = any(matches_any_pattern(p, shared_patterns) for p in changed_files)
    # Feedback a person left after the Ready flip that led to more work counts as a human
    # escape even without a formal "changes requested" review (see the helper for why).
    head_headline = str(commit_obj.get("messageHeadline") or commit_obj.get("message") or "")
    human_feedback = detect_post_ready_human_feedback(
        pr,
        author_login=author_login,
        owner_login=owner_login,
        bot_logins=bot_logins,
        ready_at=ready_for_review_dt if (not is_draft and not is_bot_pr) else None,
        head_committed_at=committed_dt,
        head_is_merge_sync=bool(
            pure_main_merge_since_adv_lgtm or re.match(r"Merge\s+(?:branch|remote)", head_headline)
        ),
        workers_share_owner_login=workers_share_owner_login,
        head_oid=head_oid,
    )
    # Only an escape marks the pull request. A follow-up (a commit after an approval) is
    # recorded with its own classification and kept out of the escape figures.
    if human_feedback["detected"]:
        human_escape_set.update(human_feedback["reviewers"])
    human_escape_reviewers = sorted(human_escape_set)
    human_escape = bool(human_escape_reviewers)
    human_escape_recorded = False
    if human_feedback["classification"] != "none" and allow_ci_ingest:
        try:
            human_escape_recorded = auto_record_human_escape(
                repo_root,
                remote.repo_slug,
                pr_num=int(pr.get("number") or 0),
                issue_num=min(closing_issues) if closing_issues else None,
                title=str(pr.get("title") or ""),
                area=(
                    f"inferred:{infer_area_slug(changed_files, str(pr.get('title') or ''))}"
                    if infer_area_slug(changed_files, str(pr.get("title") or ""))
                    else "unscoped"
                ),
                head_oid=head_oid,
                adv_lgtm_oid=str(last_adv_review_oid or ""),
                reviewers=human_feedback["reviewers"],
                comments=human_feedback["comments"],
                fix_files=changed_files,
                detection=human_feedback["detection"],
                classification=human_feedback["classification"],
                rule=human_feedback["rule"],
                evidence=human_feedback["evidence"],
                extras=escape_record_extras(
                    human_feedback,
                    read_agent_approvals(repo_root).get(int(pr.get("number") or 0)),
                ),
            )
        except OSError:
            human_escape_recorded = False

    bot_assessment_status = "needs_assessment" if is_bot_pr else "not_applicable"
    bot_assessed_on_head = False
    bot_assessment_summary = ""
    bot_concerns: list[str] = []

    if is_bot_pr:
        bot_comments = list((pr.get("comments") or {}).get("nodes") or [])
        for cm, parsed, _when in _verdict_comments_in_order(bot_comments, "bot_pr"):
            c_sha = _verdict_commit_for_head(parsed["shas"], head_oid)
            if c_sha and head_oid and not head_oid.startswith(c_sha):
                continue
            c_body = str(cm.get("body") or "")
            summary_line = " ".join(c_body.splitlines()[:4]).strip()[:240]
            if parsed["verdict"] == VERDICT_CHANGES_NEEDED:
                bot_assessment_status = "concerns"
                bot_assessed_on_head = True
                bot_assessment_summary = summary_line
                bot_concerns = [summary_line]
            elif parsed["verdict"] == VERDICT_LGTM:
                bot_assessment_status = "approved"
                bot_assessed_on_head = True
                bot_assessment_summary = summary_line
                bot_concerns = []
            else:
                # An assessment comment with no clear verdict is not an approval.
                bot_assessment_status = "needs_assessment"
                bot_assessed_on_head = False
                bot_assessment_summary = summary_line
                bot_concerns = []

        if bot_pr_transitions:
            pr_num_int = int(pr["number"])
            btr = bot_pr_transitions.get(pr_num_int)
            if btr is None:
                for iss_id in sorted(closing_issues):
                    if iss_id in bot_pr_transitions:
                        btr = bot_pr_transitions[iss_id]
                        break
            if btr is not None:
                btr_sha = str(btr.get("head_oid") or "").strip()
                sha_ok = (
                    not btr_sha
                    or not head_oid
                    or head_oid.startswith(btr_sha[:7])
                    or btr_sha.startswith(head_oid[:7])
                )
                if sha_ok:
                    ev_name = btr["event"]
                    reason_txt = str(btr.get("reason") or "").strip()
                    if ev_name == "BOT_PR_CONCERNS":
                        bot_assessment_status = "concerns"
                        bot_assessed_on_head = True
                        if reason_txt:
                            bot_assessment_summary = reason_txt
                            bot_concerns = [reason_txt]
                    elif ev_name == "BOT_PR_APPROVED":
                        bot_assessment_status = "approved"
                        bot_assessed_on_head = True
                        if reason_txt:
                            bot_assessment_summary = reason_txt
                        bot_concerns = []
                    elif ev_name == "BOT_PR_ASSESSING":
                        bot_assessment_status = "assessing"
                        bot_assessed_on_head = False
                        if reason_txt:
                            bot_assessment_summary = reason_txt

        if bot_assessment_status == "needs_assessment" and (
            adv_lgtm_on_head or review_decision == "APPROVED" or bool(approved_by)
        ):
            bot_assessment_status = "approved"
            bot_assessed_on_head = True
            if not bot_assessment_summary:
                bot_assessment_summary = (
                    f"Approved by {', '.join(approved_by)}"
                    if approved_by
                    else "Approved on current HEAD"
                )

    if adv_loop_cap_exceeded:
        next_action = f"ADV_LOOP_CAP_REACHED ({adv_consecutive_failures}/{adv_loop_cap})"
    elif is_draft:
        next_action = "DRAFT_FAILING_CI" if failing_checks else "DRAFT_INTERNAL_LOOP"
    elif has_conflict:
        next_action = "CONFLICTING_NEEDS_MAIN_MERGE"
    elif base_ref_name and base_ref_name != base_branch:
        next_action = "STACKED_BASE_WAIT_OR_RETARGET"
    elif needs_human_changes_fix:
        next_action = "CHANGES_REQUESTED_NEEDS_FIX"
    elif unresolved_human_threads:
        next_action = "UNRESOLVED_HUMAN_THREADS"
    elif failing_checks:
        next_action = "FAILING_CI"
    elif unresolved_bot_threads or bot_body_inline_reviews:
        next_action = "UNRESOLVED_BOT_THREADS"
    elif is_bot_pr and bot_assessment_status == "concerns":
        next_action = "BOT_PR_CONCERNS_NEEDS_OPERATOR"
    elif is_bot_pr and bot_assessment_status == "assessing":
        next_action = "BOT_PR_ASSESSING"
    elif is_bot_pr and not bot_assessed_on_head:
        next_action = "BOT_PR_NEEDS_ASSESSMENT"
    elif needs_adv_rereview:
        next_action = "BOUNCE_FIX_NEEDS_ADV_REREVIEW"
    elif data_gaps:
        # Nothing past this point may call the pull request ready or mergeable.
        next_action = f"WAITING_COMPLETE_DATA ({','.join(data_gaps)})"
    elif not base_ref_name:
        next_action = "WAITING_COMPLETE_DATA (base_branch)"
    elif pending_checks or (not active_contexts_present and not ci_not_required):
        next_action = "WAITING_CI"
    elif ci_not_required and not local_gate_on_head:
        # With no CI, the local gate is the only proof this commit was tested.
        next_action = "WAITING_LOCAL_GATE"
    elif settle_remaining and settle_remaining > 0:
        next_action = f"WAITING_5M_BOT_SETTLE ({settle_remaining}s left)"
    elif reviewers_needing_rerequest:
        rereq_str = ",".join(reviewers_needing_rerequest)
        next_action = f"CHANGES_REQUESTED_NEEDS_REREQUEST ({rereq_str})"
    elif (
        (
            review_decision == "APPROVED"
            or (
                not configured_reviewers
                and not requested_reviewers
                and review_decision == ""
                and effective_adv_lgtm
                and not is_bot_pr
            )
        )
        and merge_state in {"CLEAN", "HAS_HOOKS"}
        and ci_settled
    ):
        if dry_run:
            next_action = "DRY_RUN_HOLD"
        elif not auto_merge:
            next_action = "READY_FOR_MANUAL_MERGE"
        else:
            next_action = "READY_TO_MERGE"
    elif is_bot_pr and ci_settled and merge_state in {"BLOCKED", "CLEAN", "HAS_HOOKS", "UNKNOWN"}:
        if dry_run:
            next_action = "DRY_RUN_HOLD"
        elif not auto_merge:
            next_action = "READY_FOR_MANUAL_MERGE"
        else:
            next_action = "BOT_PR_READY_FOR_SELF_APPROVE_AND_MERGE"
    elif configured_reviewers and not requested_reviewers and review_decision != "APPROVED":
        next_action = "DRY_RUN_NO_REVIEWER_PING" if dry_run else "NEEDS_REVIEWER_REQUEST"
    elif waiting_rerequested_reviewers:
        wait_str = ",".join(waiting_rerequested_reviewers)
        next_action = f"WAITING_REREVIEW ({wait_str})"
    else:
        next_action = "WAITING_HUMAN_REVIEW"

    return {
        "number": pr["number"],
        "title": pr.get("title") or "",
        "url": pr.get("url") or f"{remote.web_base_url}/pull/{pr['number']}",
        "author": author_login,
        "is_bot_pr": is_bot_pr,
        "bot_assessment_status": bot_assessment_status,
        "bot_assessed_on_head": bot_assessed_on_head,
        "bot_assessment_summary": bot_assessment_summary,
        "bot_concerns": bot_concerns,
        "is_draft": is_draft,
        "head_branch": head_branch,
        "base_branch": base_ref_name,
        "configured_base_branch": base_branch,
        "data_gaps": data_gaps,
        "checks_unknown": checks_unknown,
        "review_comment_count": pr.get("reviewCommentCount"),
        "head_oid": head_oid,
        "verified_local_gate_on_head": local_gate_on_head,
        "ci_required": ci_required,
        "ci_not_required": ci_not_required,
        "head_gate_receipt": gate_receipt_map.get(head_oid) if head_oid else None,
        "contains_origin_main": contains_main,
        "merge_base_oid": main_rel["merge_base_oid"],
        "changed_files": changed_files,
        "changed_files_truncated": changed_files_truncated,
        "main_advanced_files": main_rel["main_advanced_files"],
        "overlapping_files_with_main": main_rel["overlapping_files_with_main"],
        "shared_contract_advanced_on_main": main_rel["shared_contract_advanced_on_main"],
        "needs_trial_merge_gate": needs_trial_merge_gate,
        "merge_fast_path": merge_fast_path,
        "touches_shared_contract": touches_shared_contract,
        "overlapping_open_prs": [],
        "review_decision": review_decision or None,
        "merge_state_status": merge_state,
        "mergeable": mergeable or None,
        "requested_reviewers": requested_reviewers,
        "approved_by": approved_by,
        "changes_requested_by": changes_requested_by,
        "reviewers_needing_rerequest": reviewers_needing_rerequest,
        "waiting_rerequested_reviewers": waiting_rerequested_reviewers,
        "had_prior_adv_review": had_prior_adv_review,
        "had_prior_adv_lgtm": had_prior_adv_lgtm,
        "adv_review_rounds": adv_review_rounds,
        "adv_consecutive_failures": adv_consecutive_failures,
        "adv_loop_cap": adv_loop_cap,
        "adv_loop_cap_exceeded": adv_loop_cap_exceeded,
        "last_adv_review_oid": last_adv_review_oid,
        "last_adv_review_verdict": last_adv_review_verdict,
        "adv_lgtm_on_head": adv_lgtm_on_head,
        "adv_head_verdict": adv_head_verdict,
        "adv_verdict_issue": adv_verdict_issue,
        "effective_adv_lgtm": effective_adv_lgtm,
        "adv_bounce_origins": adv_bounce_origins,
        "pure_main_merge_since_adv_lgtm": pure_main_merge_since_adv_lgtm,
        "needs_adv_rereview": needs_adv_rereview,
        "human_escape": human_escape,
        "human_escape_reviewers": human_escape_reviewers,
        "human_escape_auto": {
            "detected": bool(human_feedback["detected"]),
            "detection": human_feedback["detection"],
            "classification": human_feedback["classification"],
            "rule": human_feedback["rule"],
            "pending_request": human_feedback["pending_request"],
            "comments": human_feedback["comments"][:5],
            "recorded_now": human_escape_recorded,
        },
        "closing_issues": sorted(closing_issues),
        "related_issues": sorted(related_issues),
        "passing_checks_count": len(passing_checks),
        "pending_checks": pending_checks,
        "failing_checks": failing_checks,
        "latest_signal_utc": latest_signal.isoformat() if latest_signal else None,
        "ready_for_review_utc": (ready_for_review_dt.isoformat() if ready_for_review_dt else None),
        "seconds_since_latest_signal": elapsed_since_signal,
        "settle_seconds_remaining": settle_remaining,
        "ci_settled_5m": ci_settled,
        "unresolved_human_threads": unresolved_human_threads,
        "unresolved_bot_threads": unresolved_bot_threads,
        "bot_body_inline_reviews_on_head": bot_body_inline_reviews,
        "next_action": next_action,
    }


def _read_takeover_times(repo_root: Path) -> dict[int, datetime]:
    """Latest typed TAKEOVER timestamp per PR, from the local transition log (0 API calls)."""
    latest: dict[int, datetime] = {}
    rt_dir = (repo_root / DEFAULT_RUNTIME_REL).resolve()
    for fname in ("archive.jsonl", "transitions.jsonl"):
        fpath = rt_dir / fname
        if not fpath.is_file():
            continue
        try:
            lines = fpath.read_text(encoding="utf-8", errors="replace").splitlines()
        except OSError:
            continue
        for ln in lines:
            if '"TAKEOVER"' not in ln:
                continue
            try:
                row = json.loads(ln)
            except json.JSONDecodeError:
                continue
            if str(row.get("event") or "").upper() != "TAKEOVER":
                continue
            pr_num = row.get("pr")
            when = parse_iso_timestamp(row.get("ts"))
            if isinstance(pr_num, int) and pr_num > 0 and when is not None:
                prev = latest.get(pr_num)
                if prev is None or when > prev:
                    latest[pr_num] = when
    return latest


def _fetch_ready_for_review_at(
    repo_root: Path,
    remote: RemoteRepoInfo,
    gh_cli: str,
    pr_num: int,
    head_oid: str,
) -> datetime | None:
    """When the PR was last marked ready for review, from the REST issue events.

    Used only when no local TAKEOVER exists (for example a PR flipped by hand in the web
    UI). The answer is cached per (PR, head commit) so repeat polls cost no API calls.
    """
    cache = read_gh_meta_cache(repo_root).get("ready_for_review_events") or {}
    cached = cache.get(str(pr_num))
    if isinstance(cached, dict) and str(cached.get("head_oid") or "") == head_oid:
        return parse_iso_timestamp(cached.get("at"))
    latest: datetime | None = None
    try:
        for page in range(1, 4):
            events = gh_rest_json(
                gh_cli,
                f"repos/{remote.owner}/{remote.name}/issues/{pr_num}/events?per_page=100&page={page}",
                host=remote.host,
            )
            if not isinstance(events, list) or not events:
                break
            for ev in events:
                if isinstance(ev, dict) and ev.get("event") == "ready_for_review":
                    when = parse_iso_timestamp(ev.get("created_at"))
                    if when is not None and (latest is None or when > latest):
                        latest = when
            if len(events) < 100:
                break
    except Exception:
        return None
    update_gh_meta_cache(
        repo_root,
        ready_for_review_events={
            str(pr_num): {"head_oid": head_oid, "at": latest.isoformat() if latest else None}
        },
    )
    return latest


def _compute_pr_rows(
    repo_root: Path,
    cfg: dict[str, Any],
    remote: RemoteRepoInfo,
    gh_cli: str,
    repo_dir: Path,
    *,
    use_cache: bool = True,
    settle_seconds: int | None = None,
    auto_record_ci: bool = True,
    complete_threads_for: int | None = None,
) -> list[dict[str, Any]]:
    """Fetch and enrich every open PR, and store the result in gh_meta_cache.json.

    `complete_threads_for` names one pull request whose review threads must be known. When
    its data came over REST, which cannot say whether a thread is resolved, one small
    query reads them. This is for the Ready check, not for routine polling.
    """
    bot_logins = {str(x) for x in (cfg.get("bot_logins") or [])}
    configured_reviewers = [
        str(x).strip() for x in (cfg.get("default_reviewers") or []) if str(x).strip()
    ]
    ignored_checks = {str(x) for x in (cfg.get("ignored_check_names") or [])}
    shared_patterns = [str(x) for x in (cfg.get("shared_contract_patterns") or [])]
    nit_nums = _nit_tracker_numbers(cfg)
    base_branch = _configured_base_branch(cfg)
    dry_run = bool(cfg.get("dry_run", False))
    auto_merge = bool(cfg.get("auto_merge", True))
    settle_target = (
        max(0, int(settle_seconds)) if settle_seconds is not None else _resolve_settle_seconds(cfg)
    )

    min_remaining = _resolve_graphql_min_remaining(cfg)
    prs, prs_rest_warning = _fetch_open_prs_with_fallback(
        remote,
        gh_cli=gh_cli,
        repo_root=repo_root,
        use_cache=use_cache,
        min_remaining=min_remaining,
    )

    if complete_threads_for is not None:
        for raw_pr in prs:
            if isinstance(raw_pr, dict) and int(raw_pr.get("number") or 0) == int(
                complete_threads_for
            ):
                if FETCH_GAP_REVIEW_THREADS in (raw_pr.get("fetchGaps") or []):
                    _fill_review_threads(raw_pr, remote, gh_cli=gh_cli)
                if not str(raw_pr.get("baseRefName") or "").strip():
                    _fill_base_branch(raw_pr, remote, gh_cli=gh_cli)

    now = _utc_now()
    gate_receipt_map = _read_gate_receipt_map(repo_root)
    verified_gate_shas = set(gate_receipt_map.keys())
    bot_pr_transitions = _read_bot_pr_transition_map(repo_root)
    existing_ci_ids = _read_existing_ci_failure_ids(repo_root, remote.repo_slug)
    ready_at_map = _read_takeover_times(repo_root)
    results: list[dict[str, Any]] = [
        _enrich_open_pr_node(
            pr,
            repo_root=repo_root,
            repo_dir=repo_dir,
            remote=remote,
            gh_cli=gh_cli,
            now=now,
            bot_logins=bot_logins,
            configured_reviewers=configured_reviewers,
            ignored_checks=ignored_checks,
            shared_patterns=shared_patterns,
            nit_nums=nit_nums,
            base_branch=base_branch,
            dry_run=dry_run,
            auto_merge=auto_merge,
            settle_target=settle_target,
            gate_receipt_map=gate_receipt_map,
            verified_gate_shas=verified_gate_shas,
            existing_ci_ids=existing_ci_ids,
            allow_ci_ingest=auto_record_ci,
            bot_pr_transitions=bot_pr_transitions,
            ready_at_map=ready_at_map,
            owner_login=str(cfg.get("owner_login") or ""),
            workers_share_owner_login=workers_share_owner_login_setting(cfg),
            ci_required=_ci_required(cfg),
        )
        for pr in prs
    ]

    for i, r_a in enumerate(results):
        set_a = set(r_a["changed_files"])
        if not set_a:
            continue
        overlaps_list: list[dict[str, Any]] = []
        for j, r_b in enumerate(results):
            if i == j:
                continue
            shared = sorted(set_a & set(r_b["changed_files"]))
            if shared:
                overlaps_list.append({"pr": r_b["number"], "files": shared})
        r_a["overlapping_open_prs"] = sorted(overlaps_list, key=lambda x: x["pr"])

    update_gh_meta_cache(
        repo_root,
        open_prs=results,
        sync_ok=True,
        sync_warning=prs_rest_warning,
        clear_warning=prs_rest_warning is None,
    )
    return results


def _default_worktree(args: argparse.Namespace) -> Path:
    """The checkout a command acts on when no --worktree is given.

    That is the checkout holding --repo-dir or the current folder: a linked worktree's own
    folder when the command is run from one, even though the repository root is the main
    checkout.
    """
    raw_dir = getattr(args, "sub_repo_dir", None) or getattr(args, "repo_dir", None)
    return discover_worktree_root(Path(raw_dir).resolve() if raw_dir else None)


def _resolve_repo_dir(args: argparse.Namespace, repo_root: Path) -> Path:
    raw_dir = getattr(args, "sub_repo_dir", None) or getattr(args, "repo_dir", None)
    return Path(raw_dir).resolve() if raw_dir else repo_root


def _git_fetch_origin(repo_dir: Path) -> None:
    if _view_only():
        return
    if repo_dir.exists() and (repo_dir / ".git").exists():
        subprocess.run(
            ["git", "-C", str(repo_dir), "fetch", "-q", "origin"],
            capture_output=True,
            text=True,
        )


def cmd_prs(args: argparse.Namespace) -> int:
    repo_root, cfg, remote, gh_cli, _ = _runtime_context(args)
    repo_dir = _resolve_repo_dir(args, repo_root)
    if not getattr(args, "no_fetch", False):
        _git_fetch_origin(repo_dir)

    results = _compute_pr_rows(
        repo_root,
        cfg,
        remote,
        gh_cli,
        repo_dir,
        use_cache=not bool(getattr(args, "no_cache", False) or getattr(args, "force", False)),
        settle_seconds=args.settle_seconds,
        auto_record_ci=not bool(getattr(args, "no_auto_record_ci", False)) and not _view_only(),
    )

    if args.json:
        print(json.dumps(results, indent=2))
        return 0

    for r in results:
        fast_tag = "trial_gate=skip" if not r["needs_trial_merge_gate"] else "trial_gate=NEEDED"
        print(
            f"PR #{r['number']} [{r['next_action']}] {r['head_branch']}->{r['base_branch']}"
            f" @ {r['head_oid'][:7]} (review={r['review_decision'] or '-'},"
            f" merge={r['merge_state_status']}, main_in_head={r['contains_origin_main']},"
            f" {fast_tag}, settled_5m={r['ci_settled_5m']},"
            f" human_threads={len(r['unresolved_human_threads'])},"
            f" bot_threads={len(r['unresolved_bot_threads'])})"
        )
        print(f"    {r['title']}")
        if r["overlapping_open_prs"]:
            ov_str = "; ".join(
                f"PR #{o['pr']} ({', '.join(o['files'][:4])}{'...' if len(o['files']) > 4 else ''})"
                for o in r["overlapping_open_prs"]
            )
            print(f"    OPEN PR OVERLAPS: {ov_str}")
        if not r["contains_origin_main"] and r["needs_trial_merge_gate"]:
            print(
                f"    TRIAL MERGE GATE NEEDED: main_overlaps={r['overlapping_files_with_main']}"
                f" shared_contracts={r['shared_contract_advanced_on_main']}"
            )
        if r["pure_main_merge_since_adv_lgtm"]:
            print(
                f"    PURE MAIN MERGE SINCE ADV LGTM"
                f" ({r['last_adv_review_oid']} -> {r['head_oid'][:7]}): adv re-review skipped"
            )
        if r["human_escape"]:
            print(f"    HUMAN ESCAPE AFTER ADV LGTM: {r['human_escape_reviewers']}")
        if r["failing_checks"]:
            print(f"    FAILING: {r['failing_checks']}")
        if r["pending_checks"]:
            print(f"    PENDING: {r['pending_checks']}")
        if r["changes_requested_by"]:
            for d in r["changes_requested_by"]:
                status_tag = (
                    "fix pushed, awaiting re-review"
                    if d["fix_pushed_since"] and d["re_requested"]
                    else "fix pushed, needs adv-rev + re-request"
                    if d["fix_pushed_since"]
                    else "NEEDS DEV FIX"
                )
                suffix = f" -> {d['snippet']}" if d["snippet"] else ""
                print(
                    f"    CHANGES_REQUESTED by @{d['login']} @ {d['commit_oid']}"
                    f" [{status_tag}]{suffix}"
                )
        if r["needs_adv_rereview"]:
            print(
                f"    NEEDS ADV REREVIEW: head {r['head_oid'][:7]} has no Adversarial Review LGTM"
                f" (last adv review: {r['last_adv_review_oid'] or 'none'})"
            )
        for t in r["unresolved_human_threads"]:
            print(
                f"    HUMAN THREAD [{t['thread_id']}] @{t['author']}"
                f" {t['path']}:{t['line']} -> {t['snippet'][:100]}"
            )
        for t in r["unresolved_bot_threads"]:
            print(
                f"    BOT THREAD   [{t['thread_id']}]"
                f" {t['path']}:{t['line']} -> {t['snippet'][:100]}"
            )
        if r["bot_body_inline_reviews_on_head"]:
            cnt = len(r["bot_body_inline_reviews_on_head"])
            print(f"    BOT BODY INLINE ON HEAD: {cnt} review(s)")
    return 0


_LOCKFILE_NAMES: frozenset[str] = frozenset(
    {
        "package-lock.json",
        "pnpm-lock.yaml",
        "yarn.lock",
        "bun.lockb",
        "bun.lock",
        "uv.lock",
        "poetry.lock",
        "pipfile.lock",
        "cargo.lock",
        "go.sum",
        "gemfile.lock",
        "composer.lock",
    }
)
_MANIFEST_NAMES: frozenset[str] = frozenset(
    {
        "package.json",
        "pyproject.toml",
        "setup.py",
        "setup.cfg",
        "pipfile",
        "cargo.toml",
        "go.mod",
        "gemfile",
        "composer.json",
        ".nvmrc",
        ".python-version",
        ".tool-versions",
    }
)
_SEMVER_FROM_TO_RE = re.compile(
    r"(?i)\b(?:bump|update)[s]?\s+(`?[@A-Za-z0-9._/-]+`?)\s+from\s+"
    r"v?(\d+)\.(\d+)(?:\.(\d+))?(?:-[0-9A-Za-z.-]+)?\s+to\s+"
    r"v?(\d+)\.(\d+)(?:\.(\d+))?(?:-[0-9A-Za-z.-]+)?"
)
_SEMVER_ARROW_RE = re.compile(
    r"(`?[@A-Za-z0-9._/-]{2,80}`?)\s*[:|]?\s*`?v?(\d+)\.(\d+)\.(\d+)`?"
    r"\s*(?:->|→)\s*`?v?(\d+)\.(\d+)\.(\d+)`?"
)
_LIFECYCLE_SCRIPT_ADDED_RE = re.compile(
    r'"(?:preinstall|install|postinstall|prepare|prepublishOnly)"\s*:\s*"([^"]+)"'
)
_UNPINNED_DEP_URL_RE = re.compile(
    r"(?:git\+https?://|git\+ssh://|github:[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+"
    r'|"(?:dependencies|devDependencies|optionalDependencies)"|[A-Za-z0-9_.-]+\s*=\s*)'
    r'[^\n]*?(?:https?://(?!(?:registry\.npmjs\.org|pypi\.org|files\.pythonhosted\.org)\b)[^\s"\',]+)'
)
_WORKFLOW_HAZARD_ADDED_RE = re.compile(
    r"(?:\bpull_request_target\b"
    r"|\bpermissions\s*:\s*write-all\b"
    r"|\b(?:contents|id-token|packages|actions|security-events)\s*:\s*write\b"
    r"|\buses\s*:\s*[^@\s#]+@(?:main|master|HEAD)\b)",
    re.IGNORECASE,
)


def _classify_bot_pr_file(
    rel_path: str,
    *,
    test_globs: list[str],
    fast_track_globs: list[str],
) -> str:
    norm = rel_path.strip().lstrip("./")
    bname = Path(norm).name.lower()
    if bname in _LOCKFILE_NAMES:
        return "dependency_lockfile"
    if (
        bname in _MANIFEST_NAMES
        or fnmatchcase(bname, "requirements*.txt")
        or fnmatchcase(bname, "dockerfile*")
        or fnmatchcase(bname, "*.dockerfile")
    ):
        return "dependency_manifest"
    if (
        norm.startswith(".github/workflows/")
        or norm.startswith(".github/actions/")
        or norm
        in {".github/dependabot.yml", ".github/dependabot.yaml", ".gitlab-ci.yml", "renovate.json"}
    ):
        return "ci_workflow"
    if norm.startswith(("migrations/", "schema/", "terraform/", "k8s/", "helm/")) or bname.endswith(
        (".tf", ".sql")
    ):
        return "infra_or_schema"
    if matches_any_pattern(norm, test_globs):
        return "test_file"
    if matches_any_pattern(norm, fast_track_globs) or bname.startswith(
        (".eslintrc", "tsconfig", ".prettierrc")
    ):
        return "docs_or_config"
    return "executable_code"


def _classify_semver_bump(
    f_maj: int, f_min: int, f_pat: int, t_maj: int, t_min: int, t_pat: int
) -> str:
    if t_maj != f_maj:
        return "major"
    if f_maj == 0 and t_min != f_min:
        return "major"
    if t_min != f_min:
        return "minor"
    if t_pat != f_pat:
        return "patch"
    return "patch"


def _extract_semver_bumps(title: str, body: str, diff_text: str) -> list[dict[str, str]]:
    combined = f"{title}\n{body}"
    bumps: list[dict[str, str]] = []
    seen: set[tuple[str, str, str]] = set()
    for m in _SEMVER_FROM_TO_RE.finditer(combined):
        pkg = m.group(1).strip("`")
        f_maj, f_min, f_pat = int(m.group(2)), int(m.group(3)), int(m.group(4) or 0)
        t_maj, t_min, t_pat = int(m.group(5)), int(m.group(6)), int(m.group(7) or 0)
        from_v = f"{f_maj}.{f_min}.{f_pat}"
        to_v = f"{t_maj}.{t_min}.{t_pat}"
        key = (pkg.lower(), from_v, to_v)
        if key in seen:
            continue
        seen.add(key)
        bumps.append(
            {
                "package": pkg,
                "from": from_v,
                "to": to_v,
                "bump": _classify_semver_bump(f_maj, f_min, f_pat, t_maj, t_min, t_pat),
            }
        )
    for m in _SEMVER_ARROW_RE.finditer(combined):
        pkg = m.group(1).strip("`")
        f_maj, f_min, f_pat = int(m.group(2)), int(m.group(3)), int(m.group(4))
        t_maj, t_min, t_pat = int(m.group(5)), int(m.group(6)), int(m.group(7))
        from_v = f"{f_maj}.{f_min}.{f_pat}"
        to_v = f"{t_maj}.{t_min}.{t_pat}"
        key = (pkg.lower(), from_v, to_v)
        if key in seen:
            continue
        seen.add(key)
        bumps.append(
            {
                "package": pkg,
                "from": from_v,
                "to": to_v,
                "bump": _classify_semver_bump(f_maj, f_min, f_pat, t_maj, t_min, t_pat),
            }
        )
    return bumps


def _scan_bot_pr_diff_concerns(
    diff_text: str,
    *,
    test_globs: list[str],
    is_ghes: bool,
) -> list[dict[str, str]]:
    concerns: list[dict[str, str]] = []
    seen_codes_paths: set[tuple[str, str]] = set()
    cur_file = ""
    for line in diff_text.splitlines():
        if line.startswith("+++ b/"):
            cur_file = line[6:].strip()
            continue
        if not line.startswith("+") or line.startswith("+++") or not cur_file:
            continue
        added = line[1:]
        bname = Path(cur_file).name.lower()

        if bname == "package.json" or bname in _LOCKFILE_NAMES:
            m_script = _LIFECYCLE_SCRIPT_ADDED_RE.search(added)
            if m_script and ("NEW_PACKAGE_LIFECYCLE_SCRIPT", cur_file) not in seen_codes_paths:
                seen_codes_paths.add(("NEW_PACKAGE_LIFECYCLE_SCRIPT", cur_file))
                concerns.append(
                    {
                        "code": "NEW_PACKAGE_LIFECYCLE_SCRIPT",
                        "severity": "high",
                        "path": cur_file,
                        "detail": (
                            f"Added package lifecycle install script in {cur_file}: "
                            f"{m_script.group(0)[:120]}"
                        ),
                    }
                )

        if bname in _MANIFEST_NAMES or fnmatchcase(bname, "requirements*.txt"):
            if (
                re.search(r"(?:git\+https?://|git\+ssh://|github:)", added, re.IGNORECASE)
                or _UNPINNED_DEP_URL_RE.search(added)
            ) and ("UNPINNED_GIT_OR_URL_DEPENDENCY", cur_file) not in seen_codes_paths:
                seen_codes_paths.add(("UNPINNED_GIT_OR_URL_DEPENDENCY", cur_file))
                concerns.append(
                    {
                        "code": "UNPINNED_GIT_OR_URL_DEPENDENCY",
                        "severity": "high",
                        "path": cur_file,
                        "detail": (
                            f"Added direct git/URL dependency reference in {cur_file}: "
                            f"{added.strip()[:120]}"
                        ),
                    }
                )

        if cur_file.startswith(".github/workflows/"):
            m_wf = _WORKFLOW_HAZARD_ADDED_RE.search(added)
            if m_wf and ("WORKFLOW_SECURITY_HAZARD", cur_file) not in seen_codes_paths:
                seen_codes_paths.add(("WORKFLOW_SECURITY_HAZARD", cur_file))
                concerns.append(
                    {
                        "code": "WORKFLOW_SECURITY_HAZARD",
                        "severity": "high",
                        "path": cur_file,
                        "detail": (
                            f"Workflow permission or unpinned action hazard in {cur_file}: "
                            f"{m_wf.group(0)}"
                        ),
                    }
                )
            if (
                is_ghes
                and _GHES_BAD_ARTIFACT_RE.search(added)
                and ("GHES_UNSUPPORTED_ACTION", cur_file) not in seen_codes_paths
            ):
                seen_codes_paths.add(("GHES_UNSUPPORTED_ACTION", cur_file))
                concerns.append(
                    {
                        "code": "GHES_UNSUPPORTED_ACTION",
                        "severity": "high",
                        "path": cur_file,
                        "detail": (
                            f"GHES rejects actions/upload-artifact@v4+ in {cur_file}; "
                            "use @v3-node20 instead"
                        ),
                    }
                )

        tok_match = _SECRET_TOKEN_PREFIX_RE.search(added)
        if tok_match and ("SECRET_LITERAL_DETECTED", cur_file) not in seen_codes_paths:
            seen_codes_paths.add(("SECRET_LITERAL_DETECTED", cur_file))
            concerns.append(
                {
                    "code": "SECRET_LITERAL_DETECTED",
                    "severity": "high",
                    "path": cur_file,
                    "detail": (
                        f"Matched credential/key prefix in {cur_file} "
                        f"({tok_match.group(0)[:14]}...)"
                    ),
                }
            )
        elif matches_any_pattern(cur_file, test_globs):
            for hex_match in _HEX_LITERAL_RE.finditer(added):
                lit = hex_match.group(1)
                if (
                    len(set(lit.lower())) >= 8
                    and (
                        "SECRET_LITERAL_DETECTED",
                        cur_file,
                    )
                    not in seen_codes_paths
                ):
                    seen_codes_paths.add(("SECRET_LITERAL_DETECTED", cur_file))
                    concerns.append(
                        {
                            "code": "SECRET_LITERAL_DETECTED",
                            "severity": "high",
                            "path": cur_file,
                            "detail": f"High-entropy {len(lit)}-char hex literal in {cur_file}",
                        }
                    )
                    break
    return concerns


def _fetch_pr_unified_diff(
    remote: RemoteRepoInfo,
    pr_num: int,
    *,
    gh_cli: str,
) -> str:
    cmd = [gh_cli, "api"]
    if remote.host and remote.host.lower() != "github.com":
        cmd.extend(["--hostname", remote.host])
    cmd.extend(
        [
            "-H",
            "Accept: application/vnd.github.v3.diff",
            f"repos/{remote.owner}/{remote.name}/pulls/{pr_num}",
        ]
    )
    proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if proc.returncode == 0 and proc.stdout:
        return proc.stdout
    fallback = subprocess.run(
        [gh_cli, "pr", "diff", str(pr_num), "-R", remote.gh_repo_arg],
        capture_output=True,
        text=True,
        check=False,
    )
    return fallback.stdout if fallback.returncode == 0 else ""


def _run_bot_pr_trial_gate(
    repo_root: Path,
    cfg: dict[str, Any],
    pr_num: int,
    head_oid: str,
    changed_files: list[str],
    *,
    base_branch: str,
    timeout_seconds: int = 600,
) -> dict[str, Any]:
    receipt_map = _read_gate_receipt_map(repo_root)
    if head_oid and head_oid in receipt_map:
        return {
            "ran": False,
            "already_verified": True,
            "passed": True,
            "duration_seconds": receipt_map[head_oid].get("duration_seconds", 0.0),
            "output_tail": "",
        }
    if not (repo_root / ".git").exists():
        return {
            "ran": False,
            "already_verified": False,
            "passed": True,
            "duration_seconds": 0.0,
            "output_tail": "Skipped local gate (not a git checkout)",
        }

    tmp_dir = Path(tempfile.mkdtemp(prefix=f"coord-bot-pr-{pr_num}-")).resolve()
    wt_added = False
    try:
        if head_oid:
            cat_proc = subprocess.run(
                ["git", "-C", str(repo_root), "cat-file", "-e", f"{head_oid}^{{commit}}"],
                capture_output=True,
                text=True,
            )
            if cat_proc.returncode != 0:
                subprocess.run(
                    [
                        "git",
                        "-C",
                        str(repo_root),
                        "fetch",
                        "-q",
                        "origin",
                        f"pull/{pr_num}/head",
                    ],
                    capture_output=True,
                    text=True,
                )
        checkout_target = head_oid or "HEAD"
        add_proc = subprocess.run(
            [
                "git",
                "-C",
                str(repo_root),
                "worktree",
                "add",
                "--detach",
                str(tmp_dir),
                checkout_target,
            ],
            capture_output=True,
            text=True,
        )
        if add_proc.returncode != 0:
            return {
                "ran": False,
                "already_verified": False,
                "passed": False,
                "duration_seconds": 0.0,
                "output_tail": (
                    add_proc.stderr or add_proc.stdout or "git worktree add failed"
                ).strip(),
            }
        wt_added = True

        vg_ns = argparse.Namespace(
            repo=None,
            repo_dir=str(repo_root),
            sub_repo_dir=str(repo_root),
            config_file=None,
            sub_config_file=None,
            project_id=None,
            issue=int(pr_num),
            worktree=str(tmp_dir),
            base=None,
            assigned_files=None,
            locked_files=None,
            allow_test_deletion=False,
            allow_secret_literals=False,
            skip_command=False,
            gate_command=None,
            max_parallel_gates=None,
            timeout_seconds=timeout_seconds,
            json=True,
        )
        orig_stdout = sys.stdout
        from io import StringIO

        sio = StringIO()
        try:
            sys.stdout = sio
            rc = cmd_verify_gate(vg_ns)
        finally:
            sys.stdout = orig_stdout
        raw_json = sio.getvalue().strip()
        parsed_vg = json.loads(raw_json) if raw_json else {}
        passed = bool(rc == 0 and parsed_vg.get("passed", False))
        return {
            "ran": True,
            "already_verified": False,
            "passed": passed,
            "duration_seconds": float(parsed_vg.get("duration_seconds") or 0.0),
            "scoped_gate_pattern": parsed_vg.get("scoped_gate_pattern"),
            "output_tail": str(parsed_vg.get("output_tail") or ""),
        }
    finally:
        if wt_added:
            subprocess.run(
                ["git", "-C", str(repo_root), "worktree", "remove", "--force", str(tmp_dir)],
                capture_output=True,
                text=True,
            )
        shutil.rmtree(tmp_dir, ignore_errors=True)


def bot_pr_state_concerns(pr_info: dict[str, Any], pr_num: int) -> list[dict[str, str]]:
    """Blocking concerns that come from the pull request's live state, not from its diff."""
    concerns: list[dict[str, str]] = []
    if (
        str(pr_info.get("merge_state_status") or "").upper() == "DIRTY"
        or str(pr_info.get("mergeable") or "").upper() == "CONFLICTING"
    ):
        concerns.append(
            {
                "code": "MERGE_CONFLICT",
                "severity": "high",
                "path": "",
                "detail": f"PR #{pr_num} has merge conflicts with {pr_info.get('base_branch')}",
            }
        )
    if pr_info.get("failing_checks"):
        concerns.append(
            {
                "code": "FAILING_CI_CHECKS",
                "severity": "high",
                "path": "",
                "detail": f"Failing CI checks: {', '.join(pr_info['failing_checks'])}",
            }
        )
    return concerns


def cmd_assess_bot_pr(args: argparse.Namespace) -> int:
    repo_root, cfg, remote, gh_cli, _ = _runtime_context(args)
    pr_num = int(args.pr)
    if pr_num <= 0:
        raise SystemExit("assess-bot-pr requires --pr > 0")

    bot_logins = {str(x) for x in (cfg.get("bot_logins") or [])}
    configured_reviewers = [
        str(x).strip() for x in (cfg.get("default_reviewers") or []) if str(x).strip()
    ]
    ignored_checks = {str(x) for x in (cfg.get("ignored_check_names") or [])}
    shared_patterns = [str(x) for x in (cfg.get("shared_contract_patterns") or [])]
    test_globs = [str(x) for x in (cfg.get("test_file_globs") or [])]
    fast_track_globs = [str(x) for x in (cfg.get("fast_track_globs") or [])]
    nit_nums = _nit_tracker_numbers(cfg)
    base_branch = _configured_base_branch(cfg)
    dry_run = bool(cfg.get("dry_run", False))
    auto_merge = bool(cfg.get("auto_merge", True))
    settle_target = _resolve_settle_seconds(cfg)

    use_cache = not bool(getattr(args, "no_cache", False) or getattr(args, "force", False))
    min_remaining = _resolve_graphql_min_remaining(cfg)
    open_prs, _ = _fetch_open_prs_with_fallback(
        remote,
        gh_cli=gh_cli,
        repo_root=repo_root,
        use_cache=use_cache,
        min_remaining=min_remaining,
    )
    target_raw = next((p for p in open_prs if int(p.get("number") or 0) == pr_num), None)
    if target_raw is None:
        target_raw = _build_single_open_pr_node_via_rest({"number": pr_num}, remote, gh_cli=gh_cli)

    now = _utc_now()
    gate_receipt_map = _read_gate_receipt_map(repo_root)
    verified_gate_shas = set(gate_receipt_map.keys())
    bot_pr_transitions = _read_bot_pr_transition_map(repo_root)

    enriched_all = [
        _enrich_open_pr_node(
            p,
            repo_root=repo_root,
            repo_dir=repo_root,
            remote=remote,
            gh_cli=gh_cli,
            now=now,
            bot_logins=bot_logins,
            configured_reviewers=configured_reviewers,
            ignored_checks=ignored_checks,
            shared_patterns=shared_patterns,
            nit_nums=nit_nums,
            base_branch=base_branch,
            dry_run=dry_run,
            auto_merge=auto_merge,
            settle_target=settle_target,
            gate_receipt_map=gate_receipt_map,
            verified_gate_shas=verified_gate_shas,
            existing_ci_ids=set(),
            allow_ci_ingest=False,
            bot_pr_transitions=bot_pr_transitions,
            ci_required=_ci_required(cfg),
        )
        for p in (
            open_prs
            if any(int(x.get("number") or 0) == pr_num for x in open_prs)
            else [*open_prs, target_raw]
        )
    ]
    for i, r_a in enumerate(enriched_all):
        set_a = set(r_a["changed_files"])
        if not set_a:
            continue
        overlaps_list: list[dict[str, Any]] = []
        for j, r_b in enumerate(enriched_all):
            if i == j:
                continue
            shared = sorted(set_a & set(r_b["changed_files"]))
            if shared:
                overlaps_list.append({"pr": r_b["number"], "files": shared})
        r_a["overlapping_open_prs"] = sorted(overlaps_list, key=lambda x: x["pr"])

    pr_info = next(r for r in enriched_all if int(r["number"]) == pr_num)
    head_oid = str(pr_info.get("head_oid") or "")
    changed_files = list(pr_info.get("changed_files") or [])

    data_gaps = [str(g) for g in (pr_info.get("data_gaps") or []) if str(g)]
    if data_gaps:
        # Part of the pull request could not be read, most often while the rich query is
        # paused. That is not a finding about the pull request, so nothing is recorded or
        # posted and nobody is asked to step in. The assessment is simply run again later.
        later = {
            "pr": pr_num,
            "title": pr_info["title"],
            "author": pr_info["author"],
            "is_bot_pr": bool(pr_info["is_bot_pr"]),
            "head_oid": head_oid,
            "data_gaps": data_gaps,
            "verdict": "INCOMPLETE",
            "recommended_action": "ASSESS_AGAIN_LATER",
            "detail": "Could not read in full: "
            + ", ".join(data_gaps)
            + ". Nothing was recorded or posted. Run the assessment again later.",
            "markdown_comment": None,
            "recorded_transition": None,
        }
        if args.json:
            print(json.dumps(later, indent=2))
        else:
            print(f"Bot PR #{pr_num}: assess again later. {later['detail']}")
        return 3

    file_categories: dict[str, list[str]] = {}
    for fpath in changed_files:
        cat = _classify_bot_pr_file(fpath, test_globs=test_globs, fast_track_globs=fast_track_globs)
        file_categories.setdefault(cat, []).append(fpath)

    diff_text = _fetch_pr_unified_diff(remote, pr_num, gh_cli=gh_cli)
    pr_body = str(target_raw.get("body") or "")
    version_bumps = _extract_semver_bumps(pr_info["title"], pr_body, diff_text)

    is_ghes_host = bool(remote.host and remote.host.lower() not in {"github.com", "local"})
    concerns: list[dict[str, str]] = _scan_bot_pr_diff_concerns(
        diff_text, test_globs=test_globs, is_ghes=is_ghes_host
    )

    if not changed_files:
        concerns.append(
            {
                "code": "EMPTY_CHANGED_FILES",
                "severity": "medium",
                "path": "",
                "detail": "PR reports zero changed files; inspect manually before merging.",
            }
        )

    exec_files = file_categories.get("executable_code") or []
    infra_files = file_categories.get("infra_or_schema") or []
    if exec_files or infra_files:
        unexpected = [*exec_files, *infra_files]
        concerns.append(
            {
                "code": "UNEXPECTED_CODE_OR_INFRA_CHANGE",
                "severity": "high",
                "path": unexpected[0],
                "detail": (
                    f"Bot PR modifies executable or schema/infrastructure files "
                    f"({', '.join(unexpected[:5])})"
                ),
            }
        )

    major_bumps = [b for b in version_bumps if b.get("bump") == "major"]
    if major_bumps:
        b_desc = ", ".join(f"{b['package']} ({b['from']} -> {b['to']})" for b in major_bumps)
        concerns.append(
            {
                "code": "MAJOR_VERSION_BUMP",
                "severity": "medium",
                "path": "",
                "detail": f"Major or breaking version update detected: {b_desc}",
            }
        )

    concerns.extend(bot_pr_state_concerns(pr_info, pr_num))

    if (
        pr_info.get("unresolved_human_threads")
        or pr_info.get("unresolved_bot_threads")
        or pr_info.get("bot_body_inline_reviews_on_head")
    ):
        concerns.append(
            {
                "code": "UNRESOLVED_REVIEW_THREADS",
                "severity": "medium",
                "path": "",
                "detail": "PR has unresolved review threads or inline bot review findings",
            }
        )

    gate_result: dict[str, Any] | None = None
    if getattr(args, "run_gate", False):
        gate_result = _run_bot_pr_trial_gate(
            repo_root,
            cfg,
            pr_num,
            head_oid,
            changed_files,
            base_branch=base_branch,
            timeout_seconds=int(getattr(args, "timeout_seconds", 600) or 600),
        )
        if not gate_result.get("passed", False):
            tail_snip = " ".join(str(gate_result.get("output_tail") or "").split())[:220]
            concerns.append(
                {
                    "code": "LOCAL_GATE_FAILED",
                    "severity": "high",
                    "path": "",
                    "detail": f"Local gate verification failed: {tail_snip or 'non-zero exit'}",
                }
            )

    severities = {c.get("severity") for c in concerns}
    if "high" in severities:
        risk_level = "high"
    elif "medium" in severities:
        risk_level = "medium"
    else:
        risk_level = "low"

    blocking_concerns = [c for c in concerns if c.get("severity") in {"high", "medium"}]
    recommended_verdict = "RAISE_CONCERNS" if blocking_concerns else "APPROVE_AND_MERGE"
    short_sha = head_oid[:7] if head_oid else "unknown"
    verdict_tag = "LGTM" if recommended_verdict == "APPROVE_AND_MERGE" else "CONCERNS"
    cat_summary = ", ".join(f"{k} ({len(v)})" for k, v in sorted(file_categories.items())) or "none"
    bump_summary = (
        ", ".join(f"{b['package']} {b['from']} -> {b['to']} ({b['bump']})" for b in version_bumps)
        or "lockfile/dependency refresh"
    )

    md_lines = [
        f"### Bot PR Assessment ({short_sha}) — {verdict_tag}",
        f"- **PR:** #{pr_num} (`{pr_info['title']}`) by `@{pr_info['author']}`",
        f"- **Changed files ({len(changed_files)}):** {cat_summary}",
        f"- **Version updates:** {bump_summary}",
        f"- **Risk level:** `{risk_level}` · **Recommended action:** `{recommended_verdict}`",
    ]
    if gate_result is not None:
        g_status = "PASS" if gate_result.get("passed") else "FAIL"
        g_dur = gate_result.get("duration_seconds", 0.0)
        md_lines.append(f"- **Local gate verification:** `{g_status}` ({g_dur}s)")
    if blocking_concerns:
        md_lines.append("- **Concerns identified:**")
        for c in blocking_concerns:
            md_lines.append(f"  - `[{c['severity'].upper()}] {c['code']}`: {c['detail']}")
    else:
        md_lines.append(
            "- **Findings:** No supply-chain, lifecycle-script, workflow, or test concerns."
        )
    markdown_comment = "\n".join(md_lines)

    recorded_transition: dict[str, Any] | None = None
    if getattr(args, "record", False):
        issue_id = pr_info["closing_issues"][0] if pr_info.get("closing_issues") else pr_num
        ev_to_record = (
            "BOT_PR_APPROVED" if recommended_verdict == "APPROVE_AND_MERGE" else "BOT_PR_CONCERNS"
        )
        reason_str = (
            f"Bot PR #{pr_num} assessed clean ({bump_summary})"
            if recommended_verdict == "APPROVE_AND_MERGE"
            else "; ".join(f"{c['code']}: {c['detail']}" for c in blocking_concerns)[:220]
        )
        transitions_path = _transitions_file_path(repo_root, None)
        recorded_transition = _append_transition_entry(
            transitions_path,
            issue=int(issue_id),
            event=ev_to_record,
            pr=pr_num,
            head_oid=head_oid,
            agent="coordinator",
            reason=reason_str,
        )
        if getattr(args, "post", False):
            board_path = _board_file_path(repo_root, None)
            _append_board_entry(
                board_path,
                author="coordinator",
                message=_format_default_transition_message(recorded_transition),
                issue_num=int(issue_id),
                kind="post",
                channel="main",
            )

    payload = {
        "pr": pr_num,
        "title": pr_info["title"],
        "author": pr_info["author"],
        "is_bot_pr": bool(pr_info["is_bot_pr"]),
        "head_oid": head_oid,
        "head_branch": pr_info["head_branch"],
        "base_branch": pr_info["base_branch"],
        "merge_state_status": pr_info["merge_state_status"],
        "ci_settled_5m": bool(pr_info["ci_settled_5m"]),
        "pending_checks": pr_info["pending_checks"],
        "failing_checks": pr_info["failing_checks"],
        "changed_files": changed_files,
        "file_categories": file_categories,
        "version_bumps": version_bumps,
        "overlapping_open_prs": pr_info["overlapping_open_prs"],
        "gate_result": gate_result,
        "concerns": concerns,
        "risk_level": risk_level,
        "verdict": verdict_tag,
        "recommended_action": (
            "APPROVE_AND_MERGE" if verdict_tag == "LGTM" else "ESCALATE_CONCERNS_TO_OPERATOR"
        ),
        "recommended_verdict": recommended_verdict,
        "markdown_comment": markdown_comment,
        "recorded_transition": recorded_transition,
    }
    if args.json:
        print(json.dumps(payload, indent=2))
    else:
        print(markdown_comment)
    return 0


def _projects_v2_skip_warning(
    action: str,
    repo_root: Path | None,
    remote: RemoteRepoInfo,
    *,
    gh_cli: str,
    exc: BaseException | None = None,
) -> str:
    """Describe why a Projects V2 GraphQL step was skipped while the budget is paused."""
    state = _get_graphql_cooldown_state(repo_root, host=remote.host)
    if not state["active"] and exc is not None:
        state = _record_graphql_cooldown(repo_root, remote, gh_cli=gh_cli)
    detail = _format_graphql_fallback_warning(state) if state["active"] else str(exc or "")
    return f"Skipped Projects V2 {action}: {detail}. Re-run after the GraphQL budget resets."


def cmd_sync_board(args: argparse.Namespace) -> int:
    repo_root, cfg, remote, gh_cli, project_id = _runtime_context(args)
    if not project_id:
        print("No project_id configured in coordinator.json; skipping Projects V2 sync.")
        return 0

    nit_nums = _nit_tracker_numbers(cfg)
    min_remaining = _resolve_graphql_min_remaining(cfg)
    try:
        field_id, opt, by_num = fetch_board_map(
            project_id,
            gh_cli=gh_cli,
            host=remote.host,
            include_relations=True,
            repo_root=repo_root,
            min_remaining=min_remaining,
            remote=remote,
        )
        open_prs_resp = gql(
            _SYNC_BOARD_OPEN_PRS_QUERY,
            gh_cli=gh_cli,
            host=remote.host,
            o=remote.owner,
            r=remote.name,
        )
        _observe_graphql_rate_limit(
            open_prs_resp, host=remote.host, repo_root=repo_root, min_remaining=min_remaining
        )
        open_prs = open_prs_resp["data"]["repository"]["pullRequests"]["nodes"]
    except GraphQLRateLimitError as exc:
        print(_projects_v2_skip_warning("sync", repo_root, remote, gh_cli=gh_cli, exc=exc))
        return 0

    pr_closed_nums: set[int] = set()
    pr_draft_nums: set[int] = set()
    for pr in open_prs:
        closing, _ = extract_pr_issue_refs(
            pr.get("title") or "",
            pr.get("body") or "",
            pr.get("headRefName") or "",
            nit_nums,
        )
        if pr.get("isDraft"):
            pr_draft_nums |= closing
        else:
            pr_closed_nums |= closing

    open_issue_nums = {n for n, entry in by_num.items() if entry["content"].get("state") == "OPEN"}
    desired: dict[int, str] = {}
    for n, entry in by_num.items():
        c = entry["content"]
        cur = entry["status"]
        native_open = {b["number"] for b in c["blockedBy"]["nodes"] if b["state"] == "OPEN"}
        text_open = {b for b in extract_text_blockers(c.get("body") or "") if b in open_issue_nums}
        open_blockers = sorted(native_open | text_open)
        has_ready_pr = n in pr_closed_nums or any(
            p["state"] == "OPEN" for p in c["closedByPullRequestsReferences"]["nodes"]
        )
        if c["state"] == "CLOSED":
            desired[n] = "Done"
        elif has_ready_pr and n not in pr_draft_nums:
            desired[n] = "In review"
        elif n in pr_draft_nums:
            desired[n] = "In progress"
        elif open_blockers:
            desired[n] = "Blocked"
        elif cur in {"In progress", "Blocked"}:
            desired[n] = cur
        else:
            desired[n] = "Ready"

    changes = {
        n: (by_num[n]["status"], s)
        for n, s in desired.items()
        if s in opt and by_num[n]["status"] != s
    }
    for n, (old, new) in sorted(changes.items()):
        print(f"#{n:<4} {old or '-':<12} -> {new:<12} {by_num[n]['content']['title'][:70]}")
    print(f"{len(changes)} change(s){'' if args.apply else ' (dry run; pass --apply)'}")
    if args.apply and changes:
        # The read queries above may have taken the budget below the floor.
        if _get_graphql_cooldown_state(repo_root, host=remote.host)["active"]:
            print(_projects_v2_skip_warning("apply", repo_root, remote, gh_cli=gh_cli))
            return 0
        applied = 0
        try:
            for n, (_, new) in sorted(changes.items()):
                gql(
                    "mutation($p:ID!,$i:ID!,$f:ID!,$o:String!){"
                    " updateProjectV2ItemFieldValue(input:{projectId:$p,itemId:$i,"
                    "fieldId:$f,value:{singleSelectOptionId:$o}}){ projectV2Item{ id } } }",
                    gh_cli=gh_cli,
                    host=remote.host,
                    p=project_id,
                    i=by_num[n]["item_id"],
                    f=field_id,
                    o=opt[new],
                )
                applied += 1
        except GraphQLRateLimitError as exc:
            print(f"applied {applied} of {len(changes)} change(s)")
            print(_projects_v2_skip_warning("apply", repo_root, remote, gh_cli=gh_cli, exc=exc))
            return 0
        print("applied")
    elif args.apply:
        print("applied")
    return 0


def cmd_set_status(args: argparse.Namespace) -> int:
    repo_root, cfg, remote, gh_cli, project_id = _runtime_context(args)
    if not project_id:
        print(f"No project_id configured; skipped status update for #{args.issue}.")
        return 0

    try:
        return _set_project_status(args, repo_root, cfg, remote, gh_cli, project_id)
    except GraphQLRateLimitError as exc:
        print(
            _projects_v2_skip_warning(
                f"status update for #{args.issue}", repo_root, remote, gh_cli=gh_cli, exc=exc
            )
        )
        return 0


def _set_project_status(
    args: argparse.Namespace,
    repo_root: Path,
    cfg: dict[str, Any],
    remote: RemoteRepoInfo,
    gh_cli: str,
    project_id: str,
) -> int:
    field_id, opt, by_num = fetch_board_map(
        project_id,
        gh_cli=gh_cli,
        host=remote.host,
        repo_root=repo_root,
        min_remaining=_resolve_graphql_min_remaining(cfg),
        remote=remote,
    )
    if args.status not in opt:
        raise SystemExit(f"Unknown status {args.status!r}; valid: {sorted(opt)}")

    issue_num = int(args.issue)
    if issue_num in by_num:
        item_id = by_num[issue_num]["item_id"]
    else:
        iss_id = gql(
            "query($o:String!,$r:String!,$n:Int!){"
            " repository(owner:$o,name:$r){ issue(number:$n){ id } } }",
            gh_cli=gh_cli,
            host=remote.host,
            o=remote.owner,
            r=remote.name,
            n=issue_num,
        )["data"]["repository"]["issue"]["id"]
        item_id = gql(
            "mutation($p:ID!,$c:ID!){"
            " addProjectV2ItemById(input:{projectId:$p,contentId:$c}){ item{ id } } }",
            gh_cli=gh_cli,
            host=remote.host,
            p=project_id,
            c=iss_id,
        )["data"]["addProjectV2ItemById"]["item"]["id"]

    gql(
        "mutation($p:ID!,$i:ID!,$f:ID!,$o:String!){"
        " updateProjectV2ItemFieldValue(input:{projectId:$p,itemId:$i,"
        "fieldId:$f,value:{singleSelectOptionId:$o}}){ projectV2Item{ id } } }",
        gh_cli=gh_cli,
        host=remote.host,
        p=project_id,
        i=item_id,
        f=field_id,
        o=opt[args.status],
    )
    print(f"Set #{issue_num} -> {args.status}")
    return 0


def cmd_resolve_thread(args: argparse.Namespace) -> int:
    _, _, remote, gh_cli, _ = _runtime_context(args)
    res = gql(
        "mutation($t:ID!){ resolveReviewThread(input:{threadId:$t}){ thread{ id isResolved } } }",
        gh_cli=gh_cli,
        host=remote.host,
        t=args.thread_id,
    )["data"]["resolveReviewThread"]["thread"]
    print(f"Thread {res['id']} isResolved={res['isResolved']}")
    return 0


def _resolve_nit_collector_issue(
    epic_arg: str | None,
    collector_issue_arg: int | None,
    config: dict[str, Any],
) -> int | None:
    if collector_issue_arg and collector_issue_arg > 0:
        return int(collector_issue_arg)
    nit_map = config.get("nit_collector_issues")
    if isinstance(nit_map, dict):
        if epic_arg:
            key = str(epic_arg).lower().lstrip("#")
            mapped = nit_map.get(key) or nit_map.get(f"e{key}")
            if isinstance(mapped, int) and mapped > 0:
                return mapped
            if key.isdigit():
                return int(key)
        default_num = nit_map.get("default")
        if isinstance(default_num, int) and default_num > 0:
            return default_num
    elif epic_arg:
        key = str(epic_arg).lower().lstrip("#")
        if key.isdigit():
            return int(key)
    return None


def cmd_append_nits(args: argparse.Namespace) -> int:
    repo_root, cfg, remote, gh_cli, _ = _runtime_context(args)
    collector_issue = (
        None
        if args.local_only
        else _resolve_nit_collector_issue(args.epic, args.collector_issue, cfg)
    )

    ref_parts: list[str] = []
    if args.pr:
        ref_parts.append(f"PR #{args.pr}")
    if args.issue:
        if args.pr:
            ref_parts.append(f"(Issue #{args.issue})")
        else:
            ref_parts.append(f"Issue #{args.issue}")
    prefix = " ".join(ref_parts) if ref_parts else "Nit"

    if collector_issue is not None:
        raw = run_gh_cli(
            gh_cli,
            [
                "issue",
                "view",
                str(collector_issue),
                "-R",
                remote.gh_repo_arg,
                "--json",
                "body",
            ],
        )
        body = (json.loads(raw).get("body") or "").rstrip()
        added: list[str] = []
        for nit in args.nit:
            clean = " ".join(nit.strip().split())
            if not clean:
                continue
            line = f"- [ ] {prefix}: {clean}"
            if clean.lower() in body.lower():
                continue
            body = f"{body}\n{line}" if body else line
            added.append(line)

        if added:
            with tempfile.NamedTemporaryFile("w", suffix=".md", delete=False) as tf:
                tf.write(body + "\n")
                tmp_path = tf.name
            try:
                run_gh_cli(
                    gh_cli,
                    [
                        "issue",
                        "edit",
                        str(collector_issue),
                        "-R",
                        remote.gh_repo_arg,
                        "--body-file",
                        tmp_path,
                    ],
                )
            finally:
                Path(tmp_path).unlink(missing_ok=True)
        payload = {
            "target": f"issue:#{collector_issue}",
            "added": added,
        }
        if args.json:
            print(json.dumps(payload, indent=2))
        elif not added:
            print(f"No new nits to append to #{collector_issue} (already present).")
        else:
            print(f"Appended {len(added)} nit(s) to #{collector_issue}:")
            for line in added:
                print(f"  {line}")
        return 0

    local_nit_file = repo_root / ".agents" / "coordinator" / "nit-backlog.md"
    local_nit_file.parent.mkdir(parents=True, exist_ok=True)
    coord_gitignore = local_nit_file.parent / ".gitignore"
    if coord_gitignore.is_file():
        tracked_chk = subprocess.run(
            ["git", "-C", str(repo_root), "ls-files", "--error-unmatch", str(local_nit_file)],
            capture_output=True,
        )
        if tracked_chk.returncode != 0:
            existing_ig = coord_gitignore.read_text(encoding="utf-8", errors="replace")
            ig_lines = {ln.strip() for ln in existing_ig.splitlines() if ln.strip()}
            if "nit-backlog.md" not in ig_lines:
                suffix = "" if existing_ig.endswith("\n") or not existing_ig else "\n"
                coord_gitignore.write_text(
                    f"{existing_ig}{suffix}nit-backlog.md\n",
                    encoding="utf-8",
                )
    existing = (
        local_nit_file.read_text(encoding="utf-8")
        if local_nit_file.is_file()
        else "# Deferred Non-Blocking Nits\n"
    ).rstrip()
    added_local: list[str] = []
    for nit in args.nit:
        clean = " ".join(nit.strip().split())
        if not clean:
            continue
        line = f"- [ ] {prefix}: {clean}"
        if clean.lower() in existing.lower():
            continue
        existing = f"{existing}\n{line}"
        added_local.append(line)
    if added_local or not local_nit_file.is_file():
        local_nit_file.write_text(existing + "\n", encoding="utf-8")

    payload = {
        "target": str(local_nit_file),
        "added": added_local,
    }
    if args.json:
        print(json.dumps(payload, indent=2))
    elif not added_local:
        print(f"No new nits to append to {local_nit_file} (already present).")
    else:
        print(f"Appended {len(added_local)} nit(s) to {local_nit_file}:")
        for line in added_local:
            print(f"  {line}")
    return 0


def _find_live_processes_in_paths(paths: list[Path]) -> dict[Path, list[str]]:
    """Return live processes (owned by current user) whose cwd or cmdline references each path."""
    uid = os.getuid()
    resolved = [p.resolve() for p in paths if p.exists()]
    hits: dict[Path, list[str]] = {p: [] for p in resolved}
    proc_root = Path("/proc")
    if not proc_root.exists() or not resolved:
        return hits
    my_pid = os.getpid()
    for entry in proc_root.iterdir():
        if not entry.name.isdigit() or int(entry.name) == my_pid:
            continue
        try:
            if entry.stat().st_uid != uid:
                continue
            cwd_str = os.readlink(entry / "cwd")
        except OSError:
            cwd_str = ""
        try:
            raw_cmd = (
                (entry / "cmdline")
                .read_bytes()
                .replace(b"\x00", b" ")
                .decode("utf-8", "replace")
                .strip()
            )
        except OSError:
            raw_cmd = ""
        for wt in resolved:
            wt_s = str(wt)
            if cwd_str == wt_s or cwd_str.startswith(wt_s + "/") or wt_s in raw_cmd:
                hits[wt].append(f"pid={entry.name} ({raw_cmd[:80]})")
    return hits


def _fetch_pr_commit_sets(
    remote: RemoteRepoInfo,
    *,
    gh_cli: str,
    repo_root: Path | None = None,
    use_cache: bool = True,
    ttl_seconds: float = DEFAULT_PR_COMMIT_SETS_TTL_SECONDS,
) -> tuple[dict[str, int], dict[str, int], set[str], dict[str, int]]:
    """Return (open_branch_to_pr, open_oid_to_pr, merged_oids, merged_branch_to_pr) via REST."""
    remote_key = _remote_cache_key(remote)
    now_ts = time.time()
    if repo_root is not None and use_cache and ttl_seconds > 0:
        meta = read_gh_meta_cache(repo_root)
        fetched_at = meta.get("pr_commit_sets_fetched_at")
        cached_remote = meta.get("pr_commit_sets_remote")
        cached = meta.get("pr_commit_sets")
        if (
            isinstance(fetched_at, (int, float))
            and (now_ts - float(fetched_at)) <= float(ttl_seconds)
            and (not cached_remote or cached_remote == remote_key)
            and isinstance(cached, dict)
        ):
            open_b = {
                str(k): int(v)
                for k, v in (cached.get("open_branch_to_pr") or {}).items()
                if str(k) and int(v or 0) > 0
            }
            open_o = {
                str(k): int(v)
                for k, v in (cached.get("open_oid_to_pr") or {}).items()
                if str(k) and int(v or 0) > 0
            }
            merged_o = {str(x) for x in (cached.get("merged_oids") or []) if str(x)}
            merged_b = {
                str(k): int(v)
                for k, v in (cached.get("merged_branch_to_pr") or {}).items()
                if str(k) and int(v or 0) > 0
            }
            return open_b, open_o, merged_o, merged_b

    open_branch_to_pr: dict[str, int] = {}
    open_oid_to_pr: dict[str, int] = {}
    merged_oids: set[str] = set()
    merged_branch_to_pr: dict[str, int] = {}
    base_ep = f"repos/{remote.owner}/{remote.name}/pulls"
    # Callers delete worktrees and branches that have no open pull request, so a partial
    # or unreadable list must be an error and never an empty list.
    open_raw, open_complete = _rest_list_all_pages(
        gh_cli, remote, f"{base_ep}?state=open&sort=updated&direction=desc"
    )
    if not open_complete:
        raise RuntimeError(
            f"Could not list every open pull request for {remote.repo_slug} "
            f"(read {len(open_raw)} before the list stopped)."
        )
    for p in open_raw:
        num = int(p.get("number") or 0)
        head = p.get("head") or {}
        ref = str(head.get("ref") or "")
        sha = str(head.get("sha") or "")
        if num > 0 and ref:
            open_branch_to_pr[ref] = num
        if num > 0 and sha:
            open_oid_to_pr[sha] = num

    closed_raw = gh_rest_json(
        gh_cli,
        f"{base_ep}?state=closed&sort=updated&direction=desc&per_page=50",
        host=remote.host,
    )
    for p in closed_raw if isinstance(closed_raw, list) else []:
        if not isinstance(p, dict) or not p.get("merged_at"):
            continue
        num = int(p.get("number") or 0)
        head = p.get("head") or {}
        ref = str(head.get("ref") or "")
        sha = str(head.get("sha") or "")
        m_sha = str(p.get("merge_commit_sha") or "")
        if num > 0 and ref:
            merged_branch_to_pr[ref] = num
        if sha:
            merged_oids.add(sha)
        if m_sha:
            merged_oids.add(m_sha)

    if repo_root is not None:
        update_gh_meta_cache(
            repo_root,
            pr_commit_sets={
                "open_branch_to_pr": open_branch_to_pr,
                "open_oid_to_pr": open_oid_to_pr,
                "merged_oids": sorted(merged_oids),
                "merged_branch_to_pr": merged_branch_to_pr,
            },
            pr_commit_sets_fetched_at=time.time(),
            pr_commit_sets_remote=remote_key,
        )

    return open_branch_to_pr, open_oid_to_pr, merged_oids, merged_branch_to_pr


def _resolve_git_base_ref(repo_dir: Path, base_branch: str) -> str:
    remote_ref = f"origin/{base_branch}"
    chk = subprocess.run(
        ["git", "-C", str(repo_dir), "rev-parse", "--verify", f"{remote_ref}^{{commit}}"],
        capture_output=True,
    )
    if chk.returncode == 0:
        return remote_ref
    return base_branch


def _is_commit_accounted_for(
    repo_dir: Path,
    oid: str,
    merged_oids: set[str],
    *,
    base_ref: str = "origin/main",
    depth: int = 0,
) -> tuple[bool, str]:
    """Fail-closed check: is oid in base_ref, a merged PR, or a trial-merge of accounted commits?"""
    if oid in merged_oids:
        return True, "merged_pr_commit"
    in_main = subprocess.run(
        ["git", "-C", str(repo_dir), "merge-base", "--is-ancestor", oid, base_ref],
        capture_output=True,
    )
    if in_main.returncode == 0:
        return True, f"ancestor_of_{base_ref.replace('/', '_')}"

    for m_oid in merged_oids:
        chk = subprocess.run(
            ["git", "-C", str(repo_dir), "merge-base", "--is-ancestor", oid, m_oid],
            capture_output=True,
        )
        if chk.returncode == 0:
            return True, f"ancestor_of_merged_pr_head:{m_oid[:7]}"

    if depth < 6:
        parents_out = (
            subprocess.run(
                ["git", "-C", str(repo_dir), "rev-list", "--parents", "-n", "1", oid],
                capture_output=True,
                text=True,
            )
            .stdout.strip()
            .split()
        )
        parents = parents_out[1:]
        if len(parents) >= 2 and all(
            _is_commit_accounted_for(repo_dir, p, merged_oids, base_ref=base_ref, depth=depth + 1)[
                0
            ]
            for p in parents
        ):
            return True, "trial_merge_of_merged_parents"

    cherry = subprocess.run(
        ["git", "-C", str(repo_dir), "cherry", base_ref, oid],
        capture_output=True,
        text=True,
    )
    if cherry.returncode == 0:
        lines = [ln for ln in cherry.stdout.splitlines() if ln.strip()]
        if lines and all(ln.startswith("- ") for ln in lines):
            return True, f"patch_id_in_{base_ref.replace('/', '_')}"

    return False, "unmerged_commits_present"


def _dir_size_mb(path: Path) -> float:
    res = subprocess.run(["du", "-sm", str(path)], capture_output=True, text=True)
    if res.returncode == 0 and res.stdout.strip():
        try:
            return float(res.stdout.split()[0])
        except ValueError:
            pass
    return 0.0


def _sanitize_slug(raw: str) -> str:
    slug = re.sub(r"[^A-Za-z0-9._-]+", "-", raw.strip()).strip("-").lower()
    return slug or "slice"


_COORD_HOOK_MARKER = ".installed_v2"


def _install_worktree_push_guard(wt_path: Path, repo_root: Path) -> bool:
    """Install worktree-scoped Git hooks blocking un-gated pushes in linked worker worktrees."""
    gd_proc = subprocess.run(
        ["git", "-C", str(wt_path), "rev-parse", "--path-format=absolute", "--git-dir"],
        capture_output=True,
        text=True,
    )
    cd_proc = subprocess.run(
        ["git", "-C", str(wt_path), "rev-parse", "--path-format=absolute", "--git-common-dir"],
        capture_output=True,
        text=True,
    )
    if gd_proc.returncode != 0 or cd_proc.returncode != 0:
        return False
    git_dir = Path(gd_proc.stdout.strip()).resolve()
    common_dir = Path(cd_proc.stdout.strip()).resolve()
    if git_dir == common_dir or wt_path.resolve() == repo_root.resolve():
        return False

    hooks_dir = git_dir / "coord-hooks"
    marker = hooks_dir / _COORD_HOOK_MARKER
    cli_path = Path(__file__).resolve()
    repo_abs = repo_root.resolve()

    if not marker.exists():
        hooks_dir.mkdir(parents=True, exist_ok=True)
        for passthrough in ("pre-commit", "commit-msg", "prepare-commit-msg"):
            script = (
                "#!/usr/bin/env bash\n"
                "set -uo pipefail\n"
                'top="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"\n'
                f'if [ -x "$top/.githooks/{passthrough}" ]; then\n'
                f'  exec "$top/.githooks/{passthrough}" "$@"\n'
                f'elif [ -x "{common_dir}/hooks/{passthrough}" ]; then\n'
                f'  exec "{common_dir}/hooks/{passthrough}" "$@"\n'
                "fi\n"
                "exit 0\n"
            )
            hp = hooks_dir / passthrough
            hp.write_text(script, encoding="utf-8")
            hp.chmod(0o755)

        pre_push_script = (
            "#!/usr/bin/env bash\n"
            "set -uo pipefail\n"
            'payload="$(cat)"\n'
            "receipt_verified=0\n"
            'if [ "${COORD_ALLOW_UNGATED_PUSH:-0}" != "1" ]; then\n'
            "  while read -r local_ref local_sha remote_ref remote_sha; do\n"
            '    [ -n "${local_sha:-}" ] || continue\n'
            f'    "{sys.executable}" "{cli_path}" --repo-dir "{repo_abs}" '
            'check-push-receipt --sha "$local_sha" --ref "${local_ref:-}" '
            '--worktree "$(pwd)" || exit 1\n'
            '  done <<< "$payload"\n'
            "  export COORD_VERIFIED_PUSH_RECEIPT=1\n"
            "  receipt_verified=1\n"
            "fi\n"
            'top="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"\n'
            'if [ -x "$top/.githooks/pre-push" ]; then\n'
            '  if [ "$receipt_verified" != "1" ] || '
            '[ "${COORD_CHAIN_REPO_PRE_PUSH:-0}" = "1" ]; then\n'
            '    printf "%s\\n" "$payload" | "$top/.githooks/pre-push" "$@" || exit 1\n'
            "  fi\n"
            "fi\n"
            "exit 0\n"
        )
        pp = hooks_dir / "pre-push"
        pp.write_text(pre_push_script, encoding="utf-8")
        pp.chmod(0o755)
        old_v1 = hooks_dir / ".installed_v1"
        if old_v1.exists():
            old_v1.unlink(missing_ok=True)
        marker.write_text("2\n", encoding="utf-8")

    subprocess.run(
        ["git", "-C", str(repo_abs), "config", "extensions.worktreeConfig", "true"],
        capture_output=True,
        check=False,
    )
    subprocess.run(
        ["git", "-C", str(wt_path), "config", "--worktree", "core.hooksPath", str(hooks_dir)],
        capture_output=True,
        check=False,
    )
    return True


def _configure_worktree_git_defaults(wt_path: Path, repo_root: Path) -> None:
    for key, val in (
        ("merge.conflictStyle", "zdiff3"),
        ("rerere.enabled", "true"),
        ("rerere.autoupdate", "true"),
    ):
        subprocess.run(
            ["git", "-C", str(wt_path), "config", key, val],
            capture_output=True,
            check=False,
        )
    if not _install_worktree_push_guard(wt_path, repo_root) and (repo_root / ".githooks").is_dir():
        subprocess.run(
            ["git", "-C", str(wt_path), "config", "core.hooksPath", ".githooks"],
            capture_output=True,
            check=False,
        )


_WORKER_LOCAL_BRANCH_RE = re.compile(
    r"^(?:(?:feat|fix|chore|docs|refactor|test|perf|ci|build)/|swarm-|pr-\d+$)"
)


def _prune_safe_local_branches(
    repo_dir: Path,
    *,
    base_branch: str,
    base_ref: str,
    kept_rows: list[dict[str, Any]],
    open_branch_to_pr: dict[str, int],
    open_oid_to_pr: dict[str, int],
    merged_oids: set[str],
    merged_branch_to_pr: dict[str, int],
) -> list[str]:
    protected: set[str] = {
        base_branch,
        "main",
        "master",
        "develop",
        "v1-snapshot",
        *open_branch_to_pr.keys(),
    }
    for row in kept_rows:
        if row.get("branch"):
            protected.add(str(row["branch"]))
        if not row.get("is_main") and row.get("path"):
            protected.add(Path(str(row["path"])).name)

    refs_proc = subprocess.run(
        [
            "git",
            "-C",
            str(repo_dir),
            "for-each-ref",
            "--format=%(refname:short) %(objectname)",
            "refs/heads",
        ],
        capture_output=True,
        text=True,
    )
    if refs_proc.returncode != 0:
        return []

    pruned: list[str] = []
    for raw_line in refs_proc.stdout.splitlines():
        parts = raw_line.strip().split()
        if len(parts) != 2:
            continue
        br, oid = parts
        if br in protected or oid in open_oid_to_pr:
            continue
        if br not in merged_branch_to_pr and not _WORKER_LOCAL_BRANCH_RE.match(br):
            continue
        is_accounted = (
            br in merged_branch_to_pr
            or (_is_commit_accounted_for(repo_dir, oid, merged_oids, base_ref=base_ref)[0])
        )
        if not is_accounted:
            continue
        del_proc = subprocess.run(
            ["git", "-C", str(repo_dir), "branch", "-D", br],
            capture_output=True,
            text=True,
        )
        if del_proc.returncode == 0:
            pruned.append(br)
    return pruned


DEFAULT_WORKTREE_PRUNE_MIN_AGE_MINUTES = 30.0


def _resolve_worktree_prune_min_age(cfg: dict[str, Any], cli_value: float | None) -> float:
    """Minutes a worktree must have existed before pruning may remove it."""
    raw: Any = cli_value if cli_value is not None else cfg.get("worktree_prune_min_age_minutes")
    if raw is None or raw == "":
        return DEFAULT_WORKTREE_PRUNE_MIN_AGE_MINUTES
    try:
        return max(0.0, float(raw))
    except (TypeError, ValueError):
        return DEFAULT_WORKTREE_PRUNE_MIN_AGE_MINUTES


def _worktree_age_minutes(wt_path: Path, now_ts: float | None = None) -> float | None:
    """Minutes since a linked worktree was created, or None when that cannot be told.

    Read from the two files git writes once when it adds a worktree: the `.git` file in
    the worktree and `commondir` in its admin folder.
    """
    stamps: list[float] = []
    gitfile = wt_path / ".git"
    try:
        if gitfile.is_file():
            stamps.append(gitfile.stat().st_mtime)
            text = gitfile.read_text(encoding="utf-8", errors="replace").strip()
            if text.startswith("gitdir:"):
                admin = Path(text.split(":", 1)[1].strip())
                if not admin.is_absolute():
                    admin = (wt_path / admin).resolve()
                commondir = admin / "commondir"
                if commondir.is_file():
                    stamps.append(commondir.stat().st_mtime)
    except OSError:
        return None
    if not stamps:
        return None
    now = time.time() if now_ts is None else now_ts
    return max(0.0, (now - min(stamps)) / 60.0)


def _commits_past_base(repo_dir: Path, head: str, base_ref: str) -> int | None:
    """How many commits `head` has that the base branch does not. None when unknown."""
    if not head:
        return None
    proc = subprocess.run(
        ["git", "-C", str(repo_dir), "rev-list", "--count", f"{base_ref}..{head}"],
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        return None
    try:
        return int(proc.stdout.strip())
    except ValueError:
        return None


def cmd_worktrees(args: argparse.Namespace) -> int:
    repo_root, cfg, remote, gh_cli, _ = _runtime_context(args)
    # Always the main checkout, even when --repo-dir names a linked worktree. Otherwise the
    # linked worktree would be taken for the main one and the real main checkout would be
    # judged like any other worktree.
    repo_dir = repo_root
    base_branch = _configured_base_branch(cfg)

    if args.create:
        issue_str, raw_slug = args.create
        issue_num = int(issue_str)
        slug = _sanitize_slug(raw_slug)
        branch = f"feat/{issue_num}-{slug}"

        if not args.offline:
            subprocess.run(
                ["git", "-C", str(repo_dir), "fetch", "-q", "origin"],
                capture_output=True,
            )
        base_ref = args.base or _resolve_git_base_ref(repo_dir, base_branch)
        wt_root_cfg = args.worktree_root or cfg.get("worktree_root")
        wt_root = (
            Path(str(wt_root_cfg)).expanduser().resolve()
            if wt_root_cfg
            else (repo_dir.parent / ".coord-worktrees").resolve()
        )
        wt_root.mkdir(parents=True, exist_ok=True)
        wt_path = wt_root / f"{repo_dir.name}-{issue_num}-{slug}"

        if not wt_path.exists():
            subprocess.run(
                [
                    "git",
                    "-C",
                    str(repo_dir),
                    "worktree",
                    "add",
                    "-B",
                    branch,
                    str(wt_path),
                    base_ref,
                ],
                check=True,
                capture_output=True,
                text=True,
            )
        _configure_worktree_git_defaults(wt_path, repo_dir)
        head_oid = subprocess.run(
            ["git", "-C", str(wt_path), "rev-parse", "HEAD"],
            check=True,
            capture_output=True,
            text=True,
        ).stdout.strip()
        payload = {
            "issue": issue_num,
            "branch": branch,
            "base_ref": base_ref,
            "path": str(wt_path),
            "head": head_oid[:7],
        }
        if args.json:
            print(json.dumps(payload, indent=2))
        else:
            print(f"Created worktree {wt_path} on branch {branch} (base {base_ref})")
        return 0

    if not args.offline and not _view_only():
        subprocess.run(
            ["git", "-C", str(repo_dir), "fetch", "-q", "origin"],
            capture_output=True,
        )
    base_ref = _resolve_git_base_ref(repo_dir, base_branch)

    raw_wt = subprocess.run(
        ["git", "-C", str(repo_dir), "worktree", "list", "--porcelain"],
        capture_output=True,
        text=True,
        check=True,
    ).stdout

    entries: list[dict[str, str]] = []
    cur: dict[str, str] = {}
    for line in raw_wt.splitlines() + [""]:
        if not line.strip():
            if "worktree" in cur:
                entries.append(cur)
            cur = {}
            continue
        parts = line.split(" ", 1)
        cur[parts[0]] = parts[1] if len(parts) > 1 else "true"

    wt_paths = [Path(e["worktree"]) for e in entries]
    live_procs = _find_live_processes_in_paths(wt_paths)

    open_branch_to_pr: dict[str, int] = {}
    open_oid_to_pr: dict[str, int] = {}
    merged_oids: set[str] = set()
    merged_branch_to_pr: dict[str, int] = {}
    # When the list of open pull requests cannot be read, nothing may be removed: a
    # worktree whose pull request is open would look unclaimed.
    pr_list_error: str | None = None
    if not args.offline and _try_git_origin(repo_dir) is not None:
        use_cache = not bool(getattr(args, "no_cache", False) or getattr(args, "force", False))
        try:
            (
                open_branch_to_pr,
                open_oid_to_pr,
                merged_oids,
                merged_branch_to_pr,
            ) = _fetch_pr_commit_sets(
                remote,
                gh_cli=gh_cli,
                repo_root=repo_root,
                use_cache=use_cache,
            )
        except Exception as exc:
            pr_list_error = str(exc) or exc.__class__.__name__
    min_age_minutes = _resolve_worktree_prune_min_age(cfg, getattr(args, "min_age_minutes", None))
    now_ts = time.time()

    report: list[dict[str, Any]] = []
    for entry_idx, e in enumerate(entries):
        p = Path(e["worktree"])
        head = e.get("HEAD", "")
        branch_ref = e.get("branch", "")
        branch = branch_ref.removeprefix("refs/heads/") if branch_ref else None

        # git lists the main worktree first; it is never a candidate for removal.
        if p.resolve() == repo_dir or (entry_idx == 0 and "bare" not in e):
            report.append(
                {
                    "path": str(p),
                    "branch": branch,
                    "head": head[:7],
                    "is_main": True,
                    "verdict": "KEEP_MAIN",
                    "classification": "KEEP_MAIN",
                    "reason": "primary repository checkout",
                    "size_mb": 0.0,
                }
            )
            continue

        if not p.exists():
            report.append(
                {
                    "path": str(p),
                    "branch": branch,
                    "head": head[:7],
                    "is_main": False,
                    "verdict": "SAFE_TO_REMOVE",
                    "classification": "SAFE_TO_REMOVE",
                    "reason": "directory already missing on disk (prune metadata)",
                    "size_mb": 0.0,
                }
            )
            continue

        rp = p.resolve()
        # The push guard is for worktrees of a project the Coordinator works in. A project
        # the board is only looking at keeps its worktrees and git settings as they are.
        if not getattr(args, "no_install_hooks", False) and not _view_only():
            _install_worktree_push_guard(p, repo_dir)
        procs = live_procs.get(rp, [])
        status_out = subprocess.run(
            ["git", "-C", str(p), "status", "--porcelain"],
            capture_output=True,
            text=True,
        ).stdout.splitlines()
        size_mb = _dir_size_mb(p) if not args.skip_sizes else 0.0
        commits_past_base = _commits_past_base(repo_dir, head, base_ref)
        age_minutes = _worktree_age_minutes(p, now_ts)

        if procs:
            verdict = "KEEP_LIVE_PROCESS"
            reason = f"active process: {procs[0]}"
        elif branch and branch in open_branch_to_pr:
            verdict = "KEEP_OPEN_PR"
            reason = f"open PR #{open_branch_to_pr[branch]} on branch {branch}"
        elif head in open_oid_to_pr:
            verdict = "KEEP_OPEN_PR"
            reason = f"commit in open PR #{open_oid_to_pr[head]}"
        elif status_out:
            sample = ", ".join(s.strip() for s in status_out[:3])
            verdict = "HOLD_DIRTY"
            reason = f"{len(status_out)} dirty/untracked path(s): {sample}"
        elif commits_past_base == 0:
            # A worktree with no commits of its own looks "already merged" to every git
            # test. It is most often a worker that has just started, so it is never pruned.
            verdict = "KEEP_NO_COMMITS"
            reason = (
                f"no commits past {base_ref} yet (a worker may have just started); "
                "remove it by hand with `git worktree remove` if it is abandoned"
            )
        else:
            ok, why = _is_commit_accounted_for(repo_dir, head, merged_oids, base_ref=base_ref)
            if commits_past_base is None:
                verdict = "HOLD_UNMERGED"
                reason = f"could not compare HEAD with {base_ref}"
            elif not ok:
                verdict = "HOLD_UNMERGED"
                reason = f"clean tree, but HEAD has commits not found in {base_ref} or merged PRs"
            elif pr_list_error is not None:
                verdict = "HOLD_PR_LIST_UNKNOWN"
                reason = "open pull requests could not be listed, so nothing is removed"
            elif age_minutes is None or age_minutes < min_age_minutes:
                verdict = "KEEP_TOO_NEW"
                age_txt = "unknown age" if age_minutes is None else f"{age_minutes:.0f} min old"
                reason = (
                    f"{age_txt}; pruning waits until a worktree is {min_age_minutes:g} min old "
                    "(worktree_prune_min_age_minutes or --min-age-minutes)"
                )
            else:
                pr_note = (
                    f" (merged PR #{merged_branch_to_pr[branch]})"
                    if branch and branch in merged_branch_to_pr
                    else ""
                )
                verdict = "SAFE_TO_REMOVE"
                reason = f"clean & accounted for: {why}{pr_note}"

        report.append(
            {
                "path": str(p),
                "branch": branch,
                "head": head[:7],
                "is_main": False,
                "verdict": verdict,
                "classification": verdict,
                "reason": reason,
                "size_mb": size_mb,
                "commits_past_base": commits_past_base,
                "age_minutes": round(age_minutes, 1) if age_minutes is not None else None,
            }
        )

    do_prune = bool(args.prune_merged or args.gc_apply)
    safe_rows = [r for r in report if r["verdict"] == "SAFE_TO_REMOVE"]
    kept_rows = [r for r in report if r["verdict"] != "SAFE_TO_REMOVE"]
    removed = 0
    freed_mb = 0.0
    pruned_branches: list[str] = []
    prune_aborted = bool(do_prune and pr_list_error is not None)
    if prune_aborted:
        print(
            "Pruning aborted: open pull requests could not be listed "
            f"({pr_list_error}). Nothing was deleted. Retry when the code host answers, "
            "or pass --offline to prune on local git state alone.",
            file=sys.stderr,
        )
    elif do_prune:
        for r in safe_rows:
            target = Path(r["path"])
            if target.exists() and target.resolve() != repo_dir:
                shutil.rmtree(target)
                removed += 1
                freed_mb += float(r["size_mb"])
        subprocess.run(
            ["git", "-C", str(repo_dir), "worktree", "prune"],
            check=True,
            capture_output=True,
        )
        pruned_branches = _prune_safe_local_branches(
            repo_dir,
            base_branch=base_branch,
            base_ref=base_ref,
            kept_rows=kept_rows,
            open_branch_to_pr=open_branch_to_pr,
            open_oid_to_pr=open_oid_to_pr,
            merged_oids=merged_oids,
            merged_branch_to_pr=merged_branch_to_pr,
        )

    if args.json:
        print(json.dumps(report, indent=2))
        return 2 if prune_aborted else 0

    by_verdict: dict[str, list[dict[str, Any]]] = {}
    for item in report:
        by_verdict.setdefault(item["verdict"], []).append(item)

    for v in (
        "SAFE_TO_REMOVE",
        "KEEP_OPEN_PR",
        "KEEP_LIVE_PROCESS",
        "KEEP_NO_COMMITS",
        "KEEP_TOO_NEW",
        "HOLD_DIRTY",
        "HOLD_UNMERGED",
        "HOLD_PR_LIST_UNKNOWN",
        "KEEP_MAIN",
    ):
        rows = by_verdict.get(v, [])
        if not rows:
            continue
        tot_mb = sum(r["size_mb"] for r in rows)
        print(f"\n=== {v} ({len(rows)} worktree(s), {tot_mb:.0f} MB) ===")
        for r in rows:
            br = r["branch"] or "detached"
            sz = f"{r['size_mb']:>6.0f} MB " if not args.skip_sizes else ""
            print(f"  {sz}[{r['head']}] ({br}) {r['path']}\n            -> {r['reason']}")

    if do_prune and (safe_rows or pruned_branches):
        br_note = (
            f" and pruned {len(pruned_branches)} merged local branch ref(s)"
            if pruned_branches
            else ""
        )
        print(
            f"\nRemoved {removed} safe worktree(s) ({freed_mb:.0f} MB freed),"
            f" ran `git worktree prune`{br_note}."
        )
    elif safe_rows:
        tot_free = sum(r["size_mb"] for r in safe_rows)
        print(
            f"\nDry run complete: {len(safe_rows)} worktree(s) ({tot_free:.0f} MB)"
            " are SAFE_TO_REMOVE. Pass --prune-merged (or --gc-apply) to delete them cleanly."
        )
    return 2 if prune_aborted else 0


def _collect_branch_diff_entries(worktree: Path, base_ref: str) -> list[tuple[str, str, str]]:
    """Return list of (status_code, old_or_rel_path, new_or_rel_path) from base_ref to worktree."""
    mb_proc = subprocess.run(
        ["git", "-C", str(worktree), "merge-base", base_ref, "HEAD"],
        capture_output=True,
        text=True,
    )
    anchor = (
        mb_proc.stdout.strip() if mb_proc.returncode == 0 and mb_proc.stdout.strip() else base_ref
    )

    diff_proc = subprocess.run(
        ["git", "-C", str(worktree), "diff", "--name-status", "-M", anchor],
        capture_output=True,
        text=True,
        check=True,
    )
    entries: list[tuple[str, str, str]] = []
    seen_paths: set[str] = set()
    for line in diff_proc.stdout.splitlines():
        if not line.strip():
            continue
        parts = line.split("\t")
        code = parts[0].strip()
        if code.startswith("R") and len(parts) >= 3:
            old_p, new_p = parts[1].strip(), parts[2].strip()
            entries.append(("R", old_p, new_p))
            seen_paths.update({old_p, new_p})
        elif len(parts) >= 2:
            rel_p = parts[1].strip()
            entries.append((code[0], rel_p, rel_p))
            seen_paths.add(rel_p)

    untracked = subprocess.run(
        ["git", "-C", str(worktree), "ls-files", "--others", "--exclude-standard"],
        capture_output=True,
        text=True,
    )
    for ln in untracked.stdout.splitlines():
        rel_p = ln.strip()
        if rel_p and rel_p not in seen_paths:
            entries.append(("A", rel_p, rel_p))
    return entries


_SECRET_TOKEN_PREFIX_RE = re.compile(
    r"(?:-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----"
    r"|sk-(?:ant|proj)-[A-Za-z0-9_-]{16,}"
    r"|AIza[0-9A-Za-z_-]{32,}"
    r"|gh[pousr]_[A-Za-z0-9]{30,}"
    r"|github_pat_[A-Za-z0-9_]{30,}"
    r"|xox[baprs]-[0-9A-Za-z-]{20,})"
)
_HEX_LITERAL_RE = re.compile(r"(?<![0-9a-fA-F])([0-9a-fA-F]{32,128})(?![0-9a-fA-F])")


def _scan_branch_diff_for_secret_leaks(
    worktree: Path, base_ref: str, *, test_globs: list[str]
) -> list[dict[str, str]]:
    mb_proc = subprocess.run(
        ["git", "-C", str(worktree), "merge-base", base_ref, "HEAD"],
        capture_output=True,
        text=True,
    )
    anchor = (
        mb_proc.stdout.strip() if mb_proc.returncode == 0 and mb_proc.stdout.strip() else base_ref
    )
    diff_proc = subprocess.run(
        ["git", "-C", str(worktree), "diff", "-U0", "--no-color", anchor],
        capture_output=True,
        text=True,
    )
    if diff_proc.returncode != 0:
        return []

    findings: list[dict[str, str]] = []
    cur_file = ""
    for line in diff_proc.stdout.splitlines():
        if line.startswith("+++ b/"):
            cur_file = line[6:].strip()
            continue
        if not line.startswith("+") or line.startswith("+++") or not cur_file:
            continue
        if cur_file.startswith(".agents/coordinator/runtime/"):
            continue
        added = line[1:]
        tok_match = _SECRET_TOKEN_PREFIX_RE.search(added)
        if tok_match:
            findings.append(
                {
                    "path": cur_file,
                    "kind": "secret_token_pattern",
                    "detail": f"Matched credential/key prefix ({tok_match.group(0)[:14]}...)",
                }
            )
            continue
        if matches_any_pattern(cur_file, test_globs):
            for hex_match in _HEX_LITERAL_RE.finditer(added):
                lit = hex_match.group(1)
                if len(set(lit.lower())) >= 8:
                    findings.append(
                        {
                            "path": cur_file,
                            "kind": "high_entropy_test_hex",
                            "detail": (
                                f"High-entropy {len(lit)}-char hex literal in test file"
                                " (use low-entropy placeholder like '0' * 64)"
                            ),
                        }
                    )
                    break
    return findings


_GHES_BAD_ARTIFACT_RE = re.compile(
    r"actions/(?:upload|download)-artifact@v(?:[4-9]|\d{2,})\b", re.IGNORECASE
)
_GIT_DIFF_NAME_ONLY_RE = re.compile(r"\bgit\s+diff\b[^\n]*\b--name-only\b")


def _scan_workflow_files_for_hazards(
    worktree: Path, changed_files: list[str], *, is_ghes: bool
) -> list[dict[str, str]]:
    findings: list[dict[str, str]] = []
    for rel_p in changed_files:
        if not (
            rel_p.startswith(".github/workflows/")
            and (rel_p.endswith(".yml") or rel_p.endswith(".yaml"))
        ):
            continue
        fp = worktree / rel_p
        if not fp.is_file():
            continue
        content = fp.read_text(encoding="utf-8", errors="replace")
        if is_ghes and _GHES_BAD_ARTIFACT_RE.search(content):
            findings.append(
                {
                    "path": rel_p,
                    "kind": "ghes_unsupported_artifact_v4",
                    "detail": (
                        "GHES rejects actions/upload-artifact@v4+ and download-artifact@v4+;"
                        " use @v3-node20 instead"
                    ),
                }
            )
        for m in _GIT_DIFF_NAME_ONLY_RE.finditer(content):
            if "--no-renames" not in m.group(0):
                findings.append(
                    {
                        "path": rel_p,
                        "kind": "git_diff_missing_no_renames",
                        "detail": (
                            "Workflow path-scoping 'git diff --name-only' omits '--no-renames'"
                            " (file moves hide source paths)"
                        ),
                    }
                )
                break
    return findings


def _split_glob_patterns(raw: str) -> tuple[str, ...]:
    return tuple(p.strip() for p in str(raw or "").split(",") if p.strip())


def _is_pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False
    stat_path = Path(f"/proc/{pid}/stat")
    if stat_path.is_file():
        try:
            stat_txt = stat_path.read_text(encoding="utf-8", errors="replace")
            rparen = stat_txt.rfind(")")
            if rparen != -1 and stat_txt[rparen + 1 : rparen + 4] == " Z ":
                return False
        except OSError:
            pass
    return True


def _gate_queue_paths(repo_root: Path) -> tuple[Path, Path]:
    rt = _runtime_dir_path(repo_root)
    return rt / "gate_queue.json", rt / "gate_queue.lock"


def _read_gate_queue_unlocked(queue_path: Path) -> dict[str, Any]:
    if not queue_path.exists():
        return {"next_seq": 1, "entries": []}
    try:
        raw = json.loads(queue_path.read_text(encoding="utf-8"))
        if isinstance(raw, dict):
            entries = raw.get("entries")
            return {
                "next_seq": max(1, int(raw.get("next_seq") or 1)),
                "max_parallel_gates": raw.get("max_parallel_gates"),
                "entries": list(entries) if isinstance(entries, list) else [],
            }
    except (OSError, ValueError, TypeError):
        pass
    return {"next_seq": 1, "entries": []}


def _write_gate_queue_unlocked(queue_path: Path, data: dict[str, Any]) -> None:
    tmp_path = queue_path.with_name(f".gate_queue.json.tmp.{os.getpid()}")
    payload = {
        **data,
        "updated_at": _utc_now().strftime("%Y-%m-%dT%H:%M:%SZ"),
    }
    tmp_path.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp_path, queue_path)


def _prune_dead_gate_queue_entries(repo_root: Path) -> None:
    queue_path, lock_path = _gate_queue_paths(repo_root)
    if not queue_path.exists():
        return
    with lock_path.open("a+", encoding="utf-8") as lfh:
        fcntl.flock(lfh.fileno(), fcntl.LOCK_EX)
        try:
            data = _read_gate_queue_unlocked(queue_path)
            before = data.get("entries") or []
            alive = [
                e for e in before if isinstance(e, dict) and _is_pid_alive(int(e.get("pid") or 0))
            ]
            if len(alive) != len(before):
                data["entries"] = alive
                _write_gate_queue_unlocked(queue_path, data)
        finally:
            fcntl.flock(lfh.fileno(), fcntl.LOCK_UN)


@contextlib.contextmanager
def _verify_gate_fifo_slot(
    repo_root: Path,
    *,
    issue: int,
    worktree: Path,
    max_parallel_gates: int,
    timeout_seconds: int,
    usable_cpus: int | None = None,
) -> Iterator[tuple[int, float, int]]:
    queue_path, lock_path = _gate_queue_paths(repo_root)
    my_pid = os.getpid()
    my_seq = 0
    chosen_slot = 0
    active_running_gates = 1
    eff_usable_cpus = (
        max(2, int(usable_cpus))
        if usable_cpus is not None
        else int(detect_host_capacity()["usable_cpus"])
    )
    t_enqueue = time.monotonic()

    try:
        while True:
            with lock_path.open("a+", encoding="utf-8") as lfh:
                fcntl.flock(lfh.fileno(), fcntl.LOCK_EX)
                try:
                    data = _read_gate_queue_unlocked(queue_path)
                    entries = [
                        e
                        for e in (data.get("entries") or [])
                        if isinstance(e, dict) and _is_pid_alive(int(e.get("pid") or 0))
                    ]
                    now_iso = _utc_now().strftime("%Y-%m-%dT%H:%M:%SZ")

                    if my_seq == 0:
                        max_seen = max((int(e.get("seq") or 0) for e in entries), default=0)
                        my_seq = max(int(data.get("next_seq") or 1), max_seen + 1)
                        data["next_seq"] = my_seq + 1
                        entries.append(
                            {
                                "seq": my_seq,
                                "issue": int(issue),
                                "pid": my_pid,
                                "worktree": str(worktree),
                                "state": "queued",
                                "slot": None,
                                "max_parallel_gates": max_parallel_gates,
                                "active_running_gates": None,
                                "workers_allocated": None,
                                "enqueued_at": now_iso,
                                "started_at": None,
                            }
                        )

                    running = [e for e in entries if e.get("state") == "running"]
                    queued = sorted(
                        [e for e in entries if e.get("state") == "queued"],
                        key=lambda x: int(x.get("seq") or 0),
                    )
                    avail = max_parallel_gates - len(running)
                    my_idx = next(
                        (
                            idx
                            for idx, e in enumerate(queued)
                            if int(e.get("seq") or 0) == my_seq and int(e.get("pid") or 0) == my_pid
                        ),
                        -1,
                    )

                    if avail > 0 and 0 <= my_idx < avail:
                        used_slots = {
                            int(r["slot"])
                            for r in running
                            if r.get("slot") is not None and str(r.get("slot")).isdigit()
                        }
                        chosen_slot = next(
                            (s for s in range(max_parallel_gates) if s not in used_slots),
                            len(running),
                        )
                        active_running_gates = max(1, len(running) + 1)
                        workers_allocated = max(2, min(28, eff_usable_cpus // active_running_gates))
                        for e in entries:
                            if (
                                int(e.get("seq") or 0) == my_seq
                                and int(e.get("pid") or 0) == my_pid
                            ):
                                e["state"] = "running"
                                e["slot"] = chosen_slot
                                e["max_parallel_gates"] = max_parallel_gates
                                e["active_running_gates"] = active_running_gates
                                e["workers_allocated"] = workers_allocated
                                e["started_at"] = now_iso
                                break
                        data["max_parallel_gates"] = max_parallel_gates
                        data["entries"] = entries
                        _write_gate_queue_unlocked(queue_path, data)
                        break

                    data["max_parallel_gates"] = max_parallel_gates
                    data["entries"] = entries
                    _write_gate_queue_unlocked(queue_path, data)
                finally:
                    fcntl.flock(lfh.fileno(), fcntl.LOCK_UN)

            if time.monotonic() - t_enqueue > max(5, int(timeout_seconds)):
                raise TimeoutError(
                    f"Timed out after {timeout_seconds}s waiting for verify-gate FIFO slot"
                )
            time.sleep(0.05)

        queue_wait_s = round(time.monotonic() - t_enqueue, 2)
        yield chosen_slot, queue_wait_s, active_running_gates
    finally:
        if my_seq > 0:
            with lock_path.open("a+", encoding="utf-8") as lfh:
                fcntl.flock(lfh.fileno(), fcntl.LOCK_EX)
                try:
                    data = _read_gate_queue_unlocked(queue_path)
                    remaining = [
                        e
                        for e in (data.get("entries") or [])
                        if isinstance(e, dict)
                        and _is_pid_alive(int(e.get("pid") or 0))
                        and not (
                            int(e.get("seq") or 0) == my_seq and int(e.get("pid") or 0) == my_pid
                        )
                    ]
                    data["entries"] = remaining
                    _write_gate_queue_unlocked(queue_path, data)
                finally:
                    fcntl.flock(lfh.fileno(), fcntl.LOCK_UN)


DEFAULT_GATE_TIMEOUT_SECONDS = 900
GATE_TIMEOUT_EXIT_CODE = 124
_GATE_KILL_GRACE_SECONDS = 5.0


def _resolve_gate_timeout_seconds(cfg: dict[str, Any], cli_value: Any) -> int:
    """Seconds one gate command may run: --timeout-seconds, else gate_timeout_seconds."""
    for raw in (cli_value, cfg.get("gate_timeout_seconds")):
        if raw is None or raw == "":
            continue
        try:
            value = int(float(raw))
        except (TypeError, ValueError):
            continue
        if value > 0:
            return value
    return DEFAULT_GATE_TIMEOUT_SECONDS


def _stop_process_group(proc: subprocess.Popen[Any]) -> None:
    """Stop a command and everything it started: ask, wait a short while, then force."""
    pgid = proc.pid  # the command was started as the leader of its own group

    def _group_alive() -> bool:
        try:
            os.killpg(pgid, 0)
        except ProcessLookupError:
            return False
        except PermissionError:
            return True
        return True

    try:
        os.killpg(pgid, signal.SIGTERM)
    except (ProcessLookupError, PermissionError):
        pass
    deadline = time.monotonic() + _GATE_KILL_GRACE_SECONDS
    while time.monotonic() < deadline:
        try:
            proc.wait(timeout=0.1)
        except subprocess.TimeoutExpired:
            continue
        if not _group_alive():
            return
        time.sleep(0.05)
    try:
        os.killpg(pgid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass
    try:
        proc.wait(timeout=5.0)
    except subprocess.TimeoutExpired:
        pass


_GATE_TAIL_READ_BYTES = 256 * 1024
_GATE_TAIL_MAX_CHARS = 8000


@contextlib.contextmanager
def _exit_cleanly_on_termination() -> Iterator[None]:
    """While a gate runs, turn SIGTERM and SIGHUP into an exit that runs cleanup.

    The gate runs in its own process group, so a signal sent to this command no longer
    reaches it. Without this, stopping the command would leave the gate running.
    """
    if threading.current_thread() is not threading.main_thread():
        yield
        return

    def _handler(signum: int, _frame: Any) -> None:
        raise SystemExit(128 + signum)

    previous: dict[int, Any] = {}
    for sig in (signal.SIGTERM, signal.SIGHUP):
        try:
            previous[sig] = signal.signal(sig, _handler)
        except (ValueError, OSError):
            continue
    try:
        yield
    finally:
        for sig, old in previous.items():
            try:
                signal.signal(sig, old)
            except (ValueError, OSError):
                continue


def run_gate_command(
    command: str,
    *,
    cwd: Path,
    env: dict[str, str],
    timeout_seconds: int,
    tail_lines: int = 30,
) -> dict[str, Any]:
    """Run one gate command in its own process group, with a time limit.

    Test runners start child processes. Stopping only the shell would leave them running
    and holding CPU, so on a timeout the whole group is stopped. The same happens when
    this command is itself told to stop. Output goes to a file, not a pipe, so a child
    that outlives the shell cannot keep this call waiting, and only its end is read back.
    """
    started = time.monotonic()
    timed_out = False
    with tempfile.TemporaryFile(mode="w+b") as sink, _exit_cleanly_on_termination():
        proc = subprocess.Popen(
            command,
            shell=True,
            cwd=str(cwd),
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=sink,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
        try:
            try:
                exit_code = proc.wait(timeout=timeout_seconds)
            except subprocess.TimeoutExpired:
                timed_out = True
                _stop_process_group(proc)
                exit_code = GATE_TIMEOUT_EXIT_CODE
        finally:
            if proc.poll() is None:
                _stop_process_group(proc)
        duration = round(time.monotonic() - started, 2)
        size = sink.seek(0, os.SEEK_END)
        sink.seek(max(0, size - _GATE_TAIL_READ_BYTES))
        output = sink.read().decode("utf-8", errors="replace")
    tail = "\n".join(output.strip().splitlines()[-tail_lines:])[-_GATE_TAIL_MAX_CHARS:]
    if timed_out:
        note = (
            f"timed out after {timeout_seconds}s; the command and its child processes were "
            "stopped. Raise gate_timeout_seconds in coordinator.json or pass "
            "--timeout-seconds if the gate needs longer."
        )
        tail = f"{tail}\n{note}" if tail else note
    return {
        "exit_code": int(exit_code),
        "duration_seconds": duration,
        "output_tail": tail,
        "timed_out": timed_out,
    }


def cmd_verify_gate(args: argparse.Namespace) -> int:
    repo_root, cfg, remote, _, _ = _runtime_context(args)
    # Settings are read from the main checkout, not from the worktree under test. The gate
    # command itself runs in the worktree, so a gate script kept in the repository comes
    # from the branch being tested. The files used are shown so that this is never a guess.
    settings_files = config_files_in_use(
        repo_root, getattr(args, "sub_config_file", None) or getattr(args, "config_file", None)
    )
    target_wt = Path(args.worktree).resolve() if args.worktree else _default_worktree(args)
    if target_wt != repo_root.resolve():
        _install_worktree_push_guard(target_wt, repo_root)
    if not args.skip_command:
        _prune_dead_gate_queue_entries(repo_root)
    base_branch = _configured_base_branch(cfg)
    base_ref = args.base or _resolve_git_base_ref(target_wt, base_branch)

    test_globs = [str(x) for x in (cfg.get("test_file_globs") or [])]
    fast_track_globs = [str(x) for x in (cfg.get("fast_track_globs") or [])]
    assigned_patterns = list(args.assigned_files or [])
    locked_patterns = list(args.locked_files or [])

    diff_entries = _collect_branch_diff_entries(target_wt, base_ref)
    ignored_coord_files = {
        ".agents/coordinator/coordinator.local.json",
        ".agents/coordinator/nit-backlog.md",
    }
    changed_files = sorted(
        {
            new_p
            for code, _, new_p in diff_entries
            if new_p
            and not new_p.startswith(".agents/coordinator/runtime/")
            and new_p not in ignored_coord_files
        }
    )

    deleted_test_files: list[str] = []
    for code, old_p, new_p in diff_entries:
        if code == "D" and matches_any_pattern(old_p, test_globs):
            deleted_test_files.append(old_p)
        elif (
            code == "R"
            and matches_any_pattern(old_p, test_globs)
            and not matches_any_pattern(new_p, test_globs)
        ):
            deleted_test_files.append(old_p)
    deleted_test_files = sorted(set(deleted_test_files))

    assigned_file_drift: list[str] = []
    if assigned_patterns:
        for path_str in changed_files:
            if matches_any_pattern(path_str, test_globs):
                continue
            if not matches_any_pattern(path_str, assigned_patterns):
                assigned_file_drift.append(path_str)

    locked_file_collisions: list[str] = []
    if locked_patterns:
        for path_str in changed_files:
            if matches_any_pattern(path_str, locked_patterns):
                locked_file_collisions.append(path_str)

    fast_track_eligible = bool(
        changed_files
        and not deleted_test_files
        and all(matches_any_pattern(p, fast_track_globs) for p in changed_files)
    )

    secret_leak_findings = (
        []
        if getattr(args, "allow_secret_literals", False)
        else _scan_branch_diff_for_secret_leaks(target_wt, base_ref, test_globs=test_globs)
    )
    is_ghes_host = bool(remote.host and remote.host not in {"github.com", "local"})
    workflow_hazard_findings = _scan_workflow_files_for_hazards(
        target_wt, changed_files, is_ghes=is_ghes_host
    )
    test_deletion_violation = bool(deleted_test_files and not args.allow_test_deletion)
    static_preflight_failed = bool(
        assigned_file_drift
        or locked_file_collisions
        or test_deletion_violation
        or secret_leak_findings
        or workflow_hazard_findings
    )

    scoped_gate_pattern: str | None = None
    gate_cmd = args.gate_command or str(cfg.get("gate_command") or "")
    raw_scoped_gates = cfg.get("scoped_gates")
    if changed_files and not args.gate_command and isinstance(raw_scoped_gates, dict):
        for raw_pattern, fast_cmd in raw_scoped_gates.items():
            sub_patterns = list(_split_glob_patterns(str(raw_pattern)))
            cmd_str = str(fast_cmd or "").strip()
            if not sub_patterns or not cmd_str:
                continue
            if all(matches_any_pattern(p, sub_patterns) for p in changed_files):
                scoped_gate_pattern = str(raw_pattern)
                gate_cmd = cmd_str
                break

    host_cap = detect_host_capacity()
    cpu_count = int(host_cap["cpu_count"])
    usable_cpus = int(host_cap["usable_cpus"])
    max_parallel_gates = _resolve_max_parallel_gates(
        cfg, getattr(args, "max_parallel_gates", None), host_capacity=host_cap
    )
    active_running_gates = 0
    pytest_workers = max(2, min(28, usable_cpus))
    vitest_workers = max(2, min(12, pytest_workers // 2))

    cmd_exit_code = 0
    cmd_duration_s = 0.0
    queue_wait_s = 0.0
    gate_slot: int | None = None
    output_tail = ""
    timed_out = False
    gate_timeout_s = _resolve_gate_timeout_seconds(cfg, getattr(args, "timeout_seconds", None))
    path_gate_results: list[dict[str, Any]] = []
    raw_path_gates = cfg.get("path_gates")

    should_execute_commands = bool(
        not args.skip_command
        and not static_preflight_failed
        and (gate_cmd or isinstance(raw_path_gates, dict))
    )
    if should_execute_commands:
        with _verify_gate_fifo_slot(
            repo_root,
            issue=int(args.issue),
            worktree=target_wt,
            max_parallel_gates=max_parallel_gates,
            timeout_seconds=gate_timeout_s,
            usable_cpus=usable_cpus,
        ) as (slot_idx, waited_s, running_now):
            gate_slot = slot_idx
            queue_wait_s = waited_s
            active_running_gates = max(1, int(running_now))
            pytest_workers = max(2, min(28, usable_cpus // active_running_gates))
            vitest_workers = max(2, min(12, pytest_workers // 2))
            gate_env = dict(os.environ)
            gate_env["COORD_HOST_CPUS"] = str(cpu_count)
            gate_env["COORD_GATE_MAX_WORKERS"] = str(pytest_workers)
            if not gate_env.get("PYTEST_XDIST_AUTO_NUM_WORKERS"):
                gate_env["PYTEST_XDIST_AUTO_NUM_WORKERS"] = str(pytest_workers)
            gate_env["VITEST_MAX_THREADS"] = str(vitest_workers)
            gate_env["VITEST_MIN_THREADS"] = "1"
            if gate_cmd:
                gate_run = run_gate_command(
                    gate_cmd, cwd=target_wt, env=gate_env, timeout_seconds=gate_timeout_s
                )
                cmd_duration_s = float(gate_run["duration_seconds"])
                cmd_exit_code = int(gate_run["exit_code"])
                output_tail = str(gate_run["output_tail"])
                timed_out = bool(gate_run["timed_out"])

            if cmd_exit_code == 0 and isinstance(raw_path_gates, dict):
                scoped_pat_tuple = (
                    _split_glob_patterns(scoped_gate_pattern)
                    if scoped_gate_pattern is not None
                    else ()
                )
                for raw_pattern, extra_cmd in raw_path_gates.items():
                    pat_tuple = _split_glob_patterns(str(raw_pattern))
                    if scoped_pat_tuple and pat_tuple == scoped_pat_tuple:
                        continue
                    sub_patterns = list(pat_tuple)
                    cmd_str = str(extra_cmd or "").strip()
                    if not sub_patterns or not cmd_str:
                        continue
                    if any(matches_any_pattern(p, sub_patterns) for p in changed_files):
                        pg_run = run_gate_command(
                            cmd_str,
                            cwd=target_wt,
                            env=gate_env,
                            timeout_seconds=gate_timeout_s,
                            tail_lines=20,
                        )
                        path_gate_results.append(
                            {
                                "pattern": str(raw_pattern),
                                "command": cmd_str,
                                "exit_code": pg_run["exit_code"],
                                "duration_seconds": pg_run["duration_seconds"],
                                "output_tail": pg_run["output_tail"],
                                "timed_out": pg_run["timed_out"],
                            }
                        )
                        if pg_run["exit_code"] != 0:
                            cmd_exit_code = int(pg_run["exit_code"])
                            output_tail = str(pg_run["output_tail"])
                            timed_out = bool(pg_run["timed_out"])
                            break

    passed = bool(cmd_exit_code == 0 and not static_preflight_failed)
    path_gates_seconds = round(
        sum(float(r.get("duration_seconds") or 0.0) for r in path_gate_results), 2
    )
    total_duration_s = round(cmd_duration_s + path_gates_seconds, 2)

    head_proc = subprocess.run(
        ["git", "-C", str(target_wt), "rev-parse", "HEAD"],
        capture_output=True,
        text=True,
    )
    head_oid = head_proc.stdout.strip() if head_proc.returncode == 0 else ""
    clean_for_receipt = _is_worktree_clean_for_receipt(target_wt)
    receipt_recorded = False
    receipt_warning: str | None = None
    if passed and not args.skip_command and head_oid and clean_for_receipt:
        receipt_path = _gate_receipts_file_path(repo_root, ensure_dir=True)
        receipt_row = {
            "ts": _utc_now().strftime("%Y-%m-%dT%H:%M:%SZ"),
            "issue": int(args.issue),
            "head_oid": head_oid,
            "passed": True,
            "duration_seconds": total_duration_s,
            "gate_cmd_seconds": cmd_duration_s,
            "path_gates_seconds": path_gates_seconds,
            "scoped_gate_pattern": scoped_gate_pattern,
            "changed_files": changed_files,
        }
        with receipt_path.open("a", encoding="utf-8") as rfh:
            fcntl.flock(rfh.fileno(), fcntl.LOCK_EX)
            try:
                rfh.write(json.dumps(receipt_row) + "\n")
                rfh.flush()
            finally:
                fcntl.flock(rfh.fileno(), fcntl.LOCK_UN)
        receipt_recorded = True
    elif passed and not args.skip_command and not clean_for_receipt:
        receipt_warning = (
            "Working tree has uncommitted changes outside .agents/coordinator/ — "
            "no push receipt recorded yet! Commit changes and re-run verify-gate before git push."
        )
    elif (
        not passed
        and not args.skip_command
        and not static_preflight_failed
        and head_oid
        and total_duration_s > 0
    ):
        receipt_path = _gate_receipts_file_path(repo_root, ensure_dir=True)
        failed_row = {
            "ts": _utc_now().strftime("%Y-%m-%dT%H:%M:%SZ"),
            "issue": int(args.issue),
            "head_oid": head_oid,
            "passed": False,
            "duration_seconds": total_duration_s,
            "gate_cmd_seconds": cmd_duration_s,
            "path_gates_seconds": path_gates_seconds,
            "scoped_gate_pattern": scoped_gate_pattern,
            "changed_files": changed_files,
        }
        if timed_out:
            failed_row["timed_out"] = True
            failed_row["failure"] = "timed out"
            failed_row["timeout_seconds"] = gate_timeout_s
        with receipt_path.open("a", encoding="utf-8") as rfh:
            fcntl.flock(rfh.fileno(), fcntl.LOCK_EX)
            try:
                rfh.write(json.dumps(failed_row) + "\n")
                rfh.flush()
            finally:
                fcntl.flock(rfh.fileno(), fcntl.LOCK_UN)

    payload = {
        "issue": int(args.issue),
        "worktree": str(target_wt),
        "head_oid": head_oid or None,
        "receipt_recorded": receipt_recorded,
        "receipt_warning": receipt_warning,
        "base_ref": base_ref,
        "passed": passed,
        "fast_track_eligible": fast_track_eligible,
        "changed_files": changed_files,
        "assigned_file_drift": assigned_file_drift,
        "locked_file_collisions": locked_file_collisions,
        "deleted_test_files": deleted_test_files,
        "secret_leak_findings": secret_leak_findings,
        "workflow_hazard_findings": workflow_hazard_findings,
        "path_gate_results": path_gate_results,
        "scoped_gate_pattern": scoped_gate_pattern,
        "gate_command": None if args.skip_command else gate_cmd,
        "settings_files": settings_files,
        "command_exit_code": cmd_exit_code,
        "timed_out": timed_out,
        "timeout_seconds": gate_timeout_s,
        "duration_seconds": total_duration_s,
        "gate_cmd_seconds": cmd_duration_s,
        "path_gates_seconds": path_gates_seconds,
        "queue_wait_seconds": queue_wait_s,
        "gate_slot": gate_slot,
        "max_parallel_gates": max_parallel_gates,
        "active_running_gates": active_running_gates,
        "workers_per_slot": pytest_workers,
        "vitest_workers": vitest_workers,
        "output_tail": output_tail,
    }
    if args.json:
        print(json.dumps(payload, indent=2))
    else:
        verdict_label = "PASS" if passed else "FAIL"
        print(f"[verify-gate #{args.issue}] {verdict_label} ({len(changed_files)} file(s) changed)")
        if settings_files:
            print(f"  settings: {', '.join(settings_files)}")
        else:
            print(
                "  settings: built-in defaults "
                f"(no settings file at {resolve_config_path(repo_root, None)})"
            )
        if receipt_warning:
            print(f"  WARNING: {receipt_warning}")
        if assigned_file_drift:
            print(f"  assigned_file_drift: {assigned_file_drift}")
        if locked_file_collisions:
            print(f"  locked_file_collisions: {locked_file_collisions}")
        if test_deletion_violation:
            print(f"  deleted_test_files (unapproved): {deleted_test_files}")
        if secret_leak_findings:
            print(f"  secret_leak_findings: {secret_leak_findings}")
        if workflow_hazard_findings:
            print(f"  workflow_hazard_findings: {workflow_hazard_findings}")
        if timed_out:
            print(f"  gate timed out after {gate_timeout_s}s:\n{output_tail}")
        elif cmd_exit_code != 0:
            print(f"  gate_command exited {cmd_exit_code}:\n{output_tail}")
    return 0 if passed else 1


def cmd_check_push_receipt(args: argparse.Namespace) -> int:
    repo_root, cfg, _, _, _ = _runtime_context(args)
    if os.environ.get("COORD_ALLOW_UNGATED_PUSH") == "1" or not bool(
        cfg.get("enforce_push_receipts", True)
    ):
        return 0

    ref_name = str(args.ref or "").strip()
    if ref_name.startswith("refs/heads/prototype/"):
        return 0

    sha = str(args.sha or "").strip()
    wt = Path(args.worktree).resolve() if args.worktree else _default_worktree(args)
    if not sha:
        hp = subprocess.run(
            ["git", "-C", str(wt), "rev-parse", "HEAD"], capture_output=True, text=True
        )
        sha = hp.stdout.strip() if hp.returncode == 0 else ""

    if not sha or set(sha) == {"0"}:
        return 0

    verified_shas = _read_verified_gate_shas(repo_root)
    ok = sha in verified_shas
    if args.json:
        print(json.dumps({"sha": sha, "verified": ok}, indent=2))
        return 0 if ok else 1

    if ok:
        return 0

    cli_path = Path(__file__).resolve()
    sys.stderr.write(
        f"[Swarm Coordinator pre-push] BLOCKED: commit {sha[:7]} has no verify-gate pass receipt!\n"
        "  Every pushed worker commit must pass 'coord_cli.py verify-gate' on committed HEAD.\n"
        "  (Post-gate edits like 'ruff --fix' or uncommitted files invalidate the receipt.)\n"
        "  Fix:\n"
        "    1. Ensure 'git status' is clean (commit all changes first).\n"
        f'    2. Run: python3 "{cli_path}" --repo-dir "{repo_root}" '
        'verify-gate --issue <N> --worktree "$(pwd)"\n'
        "    3. Confirm receipt_recorded=true, then run 'git push' again.\n"
    )
    return 1


_CI_PARITY_TOOL_PROBES: tuple[tuple[str, re.Pattern[str], bool], ...] = (
    ("ruff", re.compile(r"\bruff\b"), False),
    ("mypy", re.compile(r"\bmypy\b"), False),
    ("pytest", re.compile(r"\bpytest\b"), False),
    (
        "frontend_npm",
        re.compile(r"\b(?:npm|pnpm|yarn)\b[^\n]*\b(?:test|lint|typecheck|vitest|eslint)\b"),
        False,
    ),
    ("terraform", re.compile(r"\bterraform\s+(?:validate|fmt)\b"), False),
    ("gitleaks", re.compile(r"\bgitleaks\b"), True),
)


def cmd_audit_ci_parity(args: argparse.Namespace) -> int:
    repo_root, cfg, _, _, _ = _runtime_context(args)
    wf_dir = repo_root / ".github" / "workflows"
    wf_texts: list[str] = []
    wf_files: list[str] = []
    if wf_dir.is_dir():
        for wf in sorted([*wf_dir.glob("*.yml"), *wf_dir.glob("*.yaml")]):
            wf_files.append(wf.relative_to(repo_root).as_posix())
            wf_texts.append(wf.read_text(encoding="utf-8", errors="replace"))

    combined_ci = "\n".join(wf_texts)
    local_parts: list[str] = [str(cfg.get("gate_command") or "")]
    raw_sg = cfg.get("scoped_gates")
    if isinstance(raw_sg, dict):
        local_parts.extend(str(v) for v in raw_sg.values())
    raw_pg = cfg.get("path_gates")
    if isinstance(raw_pg, dict):
        local_parts.extend(str(v) for v in raw_pg.values())
    for hook_rel in (".githooks/pre-commit", ".githooks/pre-push", "scripts/local_gate.sh"):
        hp = repo_root / hook_rel
        if hp.is_file():
            local_parts.append(hp.read_text(encoding="utf-8", errors="replace"))
    combined_local = "\n".join(local_parts)

    covered: list[str] = []
    missing_gaps: list[str] = []
    for name, rx, builtin_covered in _CI_PARITY_TOOL_PROBES:
        if not rx.search(combined_ci):
            continue
        if builtin_covered or rx.search(combined_local):
            covered.append(name)
        else:
            missing_gaps.append(name)

    blind_spots = find_scoped_gate_blind_spots(repo_root, cfg)
    ci_required = _ci_required(cfg)
    ci_hint = ""
    if ci_required and not wf_files:
        ci_hint = (
            "No workflow files were found under .github/workflows. If this repository has no "
            'CI at all, set "ci": "none" in .agents/coordinator/coordinator.json; otherwise '
            "every PR stays in WAITING_CI and promote-ready reports NO_PASSING_CHECKS."
        )
    elif not ci_required and wf_files:
        ci_hint = (
            f'"ci" is "none" but {len(wf_files)} workflow file(s) exist. Checks that report on '
            "a PR are still honoured; remove the setting if these workflows run on PRs."
        )
    out = {
        "ci": "auto" if ci_required else "none",
        "ci_hint": ci_hint,
        "workflows_scanned": wf_files,
        "covered": covered,
        "missing_gaps": missing_gaps,
        "scoped_gate_blind_spots": blind_spots,
        "passed": len(missing_gaps) == 0 and not blind_spots,
    }
    if args.json:
        print(json.dumps(out, indent=2))
    else:
        problems = []
        if missing_gaps:
            problems.append(f"GAPS_FOUND ({', '.join(missing_gaps)})")
        if blind_spots:
            problems.append(f"SCOPED_GATE_BLIND_SPOTS ({len(blind_spots)})")
        status = "OK" if out["passed"] else "; ".join(problems)
        print(
            f"[audit-ci-parity] {status} — covered={covered} "
            f"across {len(wf_files)} workflow file(s)"
        )
        if ci_hint:
            print(f"  note: {ci_hint}")
        for spot in blind_spots:
            print(
                f'  scoped gate "{spot["pattern"]}" skips {spot["test_file"]}, which reads '
                f"{spot['prefix']}/ ({spot['reference']}). {spot['fix']}"
            )
    return 0 if out["passed"] else 1


MENTION_RE = re.compile(r"(?<![A-Za-z0-9._-])@([A-Za-z0-9][A-Za-z0-9._-]*)")

TRANSITION_EVENTS: tuple[str, ...] = (
    "PLAN_APPROVED",
    "FAST_TRACK_APPROVED",
    "RED_TESTS_READY",
    "TESTS_CHANGES_NEEDED",
    "TESTS_APPROVED",
    "DRAFT_PR_OPEN",
    "LOCAL_PRE_PR_READY",
    "ADV_CHANGES_NEEDED",
    "ADV_REVIEW_CLEAN",
    "BOT_PR_ASSESSING",
    "BOT_PR_APPROVED",
    "BOT_PR_CONCERNS",
    "TAKEOVER",
    "BOUNCE",
    "REREVIEW_NEEDED",
    "BOUNCE_FIXED",
    "LOOP_CAP_REACHED",
    "REVIEW_CONFLICT",
    "LOOP_RESOLVED",
    "MERGED",
    "REOPENED",
)


def _runtime_dir_path(repo_root: Path) -> Path:
    runtime_dir = repo_root / DEFAULT_RUNTIME_REL
    if _view_only():
        return runtime_dir
    runtime_dir.mkdir(parents=True, exist_ok=True)
    gitignore = runtime_dir / ".gitignore"
    if not gitignore.exists():
        gitignore.write_text("*\n", encoding="utf-8")
    return runtime_dir


def _board_file_path(repo_root: Path, explicit_path: str | None = None) -> Path:
    if explicit_path:
        return Path(explicit_path).expanduser().resolve()
    return _runtime_dir_path(repo_root) / "board.jsonl"


def _transitions_file_path(repo_root: Path, explicit_path: str | None = None) -> Path:
    if explicit_path:
        return Path(explicit_path).expanduser().resolve()
    return _runtime_dir_path(repo_root) / "transitions.jsonl"


def _append_board_entry(
    board_path: Path,
    *,
    author: str,
    message: str,
    issue_num: int | None = None,
    kind: str = "post",
    channel: str = "main",
) -> dict[str, Any]:
    raw_msg = message.strip()
    if issue_num is not None and f"[#{issue_num}]" not in raw_msg:
        formatted_text = f"[#{issue_num}] {raw_msg}"
    else:
        formatted_text = raw_msg
    mentions = sorted(set(MENTION_RE.findall(formatted_text)))

    board_path.parent.mkdir(parents=True, exist_ok=True)
    with board_path.open("a+", encoding="utf-8") as fh:
        fcntl.flock(fh.fileno(), fcntl.LOCK_EX)
        try:
            fh.seek(0)
            max_seq = 0
            for ln in fh:
                if not ln.strip():
                    continue
                try:
                    obj = json.loads(ln)
                    max_seq = max(max_seq, int(obj.get("seq") or 0))
                except (ValueError, json.JSONDecodeError):
                    continue
            entry: dict[str, Any] = {
                "seq": max_seq + 1,
                "time": _utc_now().strftime("%Y-%m-%d %H:%M:%S UTC"),
                "agent": author.strip(),
                "kind": kind or "post",
                "channel": channel or "main",
                "issue": issue_num,
                "mentions": mentions,
                "text": formatted_text,
            }
            fh.seek(0, os.SEEK_END)
            fh.write(json.dumps(entry) + "\n")
            fh.flush()
        finally:
            fcntl.flock(fh.fileno(), fcntl.LOCK_UN)
    return entry


# Events that send work back. Each must say why: a cause and the finding in a sentence.
CHANGE_REQUEST_EVENTS = ("TESTS_CHANGES_NEEDED", "ADV_CHANGES_NEEDED", "BOUNCE")
# The causes in order of preference: take the first one that explains the finding.
# CODE_BUG comes last, for when no earlier cause explains it.
CAUSE_ORDER = ("SPEC", "PLAN", "WEAK_TESTS", "INFRA", "CODE_BUG")
_CAUSE_HELP = (
    "the cause: the first of " + ", ".join(CAUSE_ORDER) + " that explains the finding "
    "(CODE_BUG only when no earlier cause explains it)"
)


_NAMES_A_THING_RE = re.compile(r"\d|[A-Za-z][./_][A-Za-z]|[`()#]|[a-z][A-Z]")
# The review events that may carry a round number, and the highest round accepted.
REVIEW_ROUND_EVENTS = (
    "TESTS_CHANGES_NEEDED",
    "TESTS_APPROVED",
    "ADV_CHANGES_NEEDED",
    "ADV_REVIEW_CLEAN",
)
MAX_REVIEW_ROUND = 99


def names_a_finding(reason: str) -> bool:
    """True when the text says what was found and is not just a label.

    The check looks at the shape of the text, not at its wording. A finding has at least
    four different words, or three when one of them names a thing: a file, a number, an
    identifier. The tool's own labels (event names and causes) and a leading round label
    do not count as words, and a repeated word counts once. So "Round 1", "BOT_BLOCKER",
    "fix it" and "see the review" name nothing, and "Typo in README.md" does. Any script
    and any case counts; a script written without spaces is counted by its letters.

    It cannot tell a vague sentence from a concrete one: "The tests need changes." passes.
    """
    text = re.sub(
        r"^\s*round\s*\d+\s*[:.,)\-\u2013\u2014]*\s*", "", str(reason or ""), flags=re.IGNORECASE
    )
    own_labels = {*TRANSITION_EVENTS, *BOUNCE_ORIGIN_BUCKETS, *GATE2_ORIGIN_BUCKETS}
    seen: set[str] = set()
    words = 0
    letters = 0
    names_a_thing = False
    for raw in text.split():
        token = raw.strip(".,;:!?\"'")
        if token.upper() in own_labels:
            continue
        if _NAMES_A_THING_RE.search(token):
            names_a_thing = True
        count = sum(1 for ch in token if ch.isalpha())
        key = token.casefold()
        if not count or key in seen:
            continue
        seen.add(key)
        letters += count
        unspaced = sum(1 for ch in token if unicodedata.category(ch) == "Lo")
        words += max(1, unspaced // 2)
    return letters >= 10 and (words >= 4 or (words >= 3 and names_a_thing))


def _append_transition_entry(
    transitions_path: Path,
    *,
    issue: int,
    event: str,
    pr: int | None = None,
    head_oid: str = "",
    agent: str = "coordinator",
    reason: str = "",
    origin: str = "",
    forced: bool = False,
    round_num: int | None = None,
    test_category: str = "",
    trigger: str = "",
) -> dict[str, Any]:
    if issue <= 0:
        raise SystemExit("transition requires --issue > 0")
    if pr is not None and pr <= 0:
        raise SystemExit("transition --pr must be > 0 when provided")
    norm_event = event.strip().upper()
    if norm_event not in TRANSITION_EVENTS:
        raise SystemExit(
            f"Invalid transition event {event!r}; expected one of {', '.join(TRANSITION_EVENTS)}"
        )
    norm_origin = origin.strip().upper()
    # Gate 2 test-review findings have their own origin list; every other event uses the
    # five bounce origins.
    allowed_origins = (
        (*GATE2_ORIGIN_BUCKETS, *BOUNCE_ORIGIN_BUCKETS)
        if norm_event == "TESTS_CHANGES_NEEDED"
        else BOUNCE_ORIGIN_BUCKETS
    )
    if norm_origin and norm_origin not in allowed_origins:
        raise SystemExit(
            f"Invalid --origin {origin!r} for {norm_event}; expected one of "
            f"{', '.join(allowed_origins)}"
        )
    norm_category = test_category.strip().upper()
    norm_trigger = re.sub(r"[^A-Za-z0-9_]+", "_", trigger.strip()).strip("_").upper()
    if norm_event == "TESTS_CHANGES_NEEDED" and norm_origin in GATE2_ORIGIN_BUCKETS:
        if norm_category and norm_category != norm_origin:
            raise SystemExit(
                f"Two different kinds of test gap were given: --origin {norm_origin} and "
                f"--test-category {norm_category}. Give the kind once, with --test-category, "
                "and the cause with --origin."
            )
        # The older way: the kind of test gap given as the cause. File it where it belongs.
        norm_category = norm_category or norm_origin
        norm_origin = "WEAK_TESTS"
    if norm_category and (
        norm_event != "TESTS_CHANGES_NEEDED" or norm_category not in GATE2_ORIGIN_BUCKETS
    ):
        raise SystemExit(
            f"--test-category is for TESTS_CHANGES_NEEDED only and must be one of "
            f"{', '.join(GATE2_ORIGIN_BUCKETS)}"
        )
    if round_num is not None and not 1 <= round_num <= MAX_REVIEW_ROUND:
        raise SystemExit(f"transition --round must be between 1 and {MAX_REVIEW_ROUND}")
    if round_num is not None and norm_event not in REVIEW_ROUND_EVENTS:
        raise SystemExit(
            f"--round is for the review events only ({', '.join(REVIEW_ROUND_EVENTS)}); "
            f"leave it out for {norm_event}."
        )
    if norm_trigger and norm_event != "BOUNCE":
        raise SystemExit(f"--trigger is for BOUNCE only; leave it out for {norm_event}.")
    if norm_event in CHANGE_REQUEST_EVENTS:
        # A change request that does not say why cannot be learned from later.
        if not norm_origin:
            raise SystemExit(f"{norm_event} needs --origin, {_CAUSE_HELP}.")
        if not names_a_finding(reason):
            raise SystemExit(
                f"{norm_event} needs --reason with one sentence that names the finding: what "
                'is wrong and where. A label such as "Round 1" or "BOT_BLOCKER" is not a '
                "finding."
            )
        if norm_event != "BOUNCE" and round_num is None:
            raise SystemExit(f"{norm_event} needs --round with the review round number.")

    transitions_path.parent.mkdir(parents=True, exist_ok=True)
    with transitions_path.open("a+", encoding="utf-8") as fh:
        fcntl.flock(fh.fileno(), fcntl.LOCK_EX)
        try:
            fh.seek(0)
            max_seq = 0
            for ln in fh:
                if not ln.strip():
                    continue
                try:
                    obj = json.loads(ln)
                    max_seq = max(max_seq, int(obj.get("seq") or 0))
                except (ValueError, json.JSONDecodeError):
                    continue
            entry: dict[str, Any] = {
                "seq": max_seq + 1,
                "ts": _utc_now().strftime("%Y-%m-%dT%H:%M:%SZ"),
                "issue": int(issue),
                "pr": int(pr) if pr is not None else None,
                "event": norm_event,
                "head_oid": head_oid.strip(),
                "agent": agent.strip() or "coordinator",
                "reason": reason.strip(),
            }
            if norm_origin:
                entry["origin"] = norm_origin
            if round_num is not None:
                entry["round"] = int(round_num)
            if norm_category:
                entry["test_category"] = norm_category
            if norm_trigger:
                entry["trigger"] = norm_trigger
            if forced:
                # The check that normally guards this event was skipped by hand. The
                # reason field says why.
                entry["forced"] = True
            fh.seek(0, os.SEEK_END)
            fh.write(json.dumps(entry) + "\n")
            fh.flush()
        finally:
            fcntl.flock(fh.fileno(), fcntl.LOCK_UN)
    return entry


def _format_default_transition_message(tr: dict[str, Any]) -> str:
    parts = [f"[#{tr['issue']}]", str(tr["event"])]
    if tr.get("pr"):
        parts.append(f"PR #{tr['pr']}")
    if tr.get("head_oid"):
        parts.append(f"head={tr['head_oid']}")
    if tr.get("origin"):
        parts.append(f"ORIGIN:{tr['origin']}")
    msg = " ".join(parts)
    if tr.get("reason"):
        msg = f"{msg} — {tr['reason']}"
    return msg


# ---------------------------------------------------------------------------
# promote-ready: the only supported way to flip a Draft PR to Ready
# ---------------------------------------------------------------------------


def promote_ready_blockers(row: dict[str, Any] | None) -> list[dict[str, str]]:
    """List every unmet prerequisite for promoting a Draft PR to Ready (empty when clear)."""
    if row is None:
        return [{"code": "PR_NOT_OPEN", "detail": "The PR is not among the open pull requests."}]
    head = str(row.get("head_oid") or "")[:7] or "HEAD"
    blockers: list[dict[str, str]] = []
    if not row.get("verified_local_gate_on_head"):
        blockers.append(
            {
                "code": "LOCAL_GATE_NOT_VERIFIED_ON_HEAD",
                "detail": f"No passing verify-gate receipt for head {head}. Commit, then run "
                "coord_cli.py verify-gate on that exact commit.",
            }
        )
    if not row.get("effective_adv_lgtm"):
        issue = row.get("adv_verdict_issue")
        if isinstance(issue, dict) and str(issue.get("line") or "").strip():
            quoted = " ".join(str(issue["line"]).split())[:160]
            if issue.get("kind") == "no_commit":
                detail = (
                    "The newest review comment approves but names no commit, so it cannot "
                    f'be tied to head {head}. Line read: "{quoted}". Post it again with the '
                    f"commit id, for example a title that ends `({head}) — LGTM`."
                )
            else:
                detail = (
                    f"The newest review comment for head {head} has no clear verdict. "
                    f'Line read: "{quoted}". End the review title with `— LGTM` or '
                    "`— Changes Needed`, or add a line `Verdict: LGTM`. After the approval "
                    "word only a commit id, a round number or a nit count may follow. "
                    "Between the review's name and the verdict keep only the round number "
                    "and the commit id; put any other name in brackets."
                )
            blockers.append({"code": "ADV_VERDICT_UNCLEAR", "detail": detail})
        else:
            blockers.append(
                {
                    "code": "ADV_LGTM_MISSING",
                    "detail": f"No adversarial review LGTM covers head {head}.",
                }
            )
    if row.get("needs_adv_rereview"):
        blockers.append(
            {
                "code": "NEEDS_ADV_REREVIEW",
                "detail": "A commit landed after the last adversarial LGTM and needs a "
                "delta re-review.",
            }
        )
    failing = list(row.get("failing_checks") or [])
    pending = list(row.get("pending_checks") or [])
    if failing:
        blockers.append({"code": "FAILING_CHECKS", "detail": "Failing: " + ", ".join(failing)})
    if pending:
        blockers.append(
            {"code": "PENDING_CHECKS", "detail": "Still running: " + ", ".join(pending)}
        )
    # In a repo that declares no CI, the verify-gate receipt checked above is the evidence.
    if (
        not failing
        and not pending
        and int(row.get("passing_checks_count") or 0) <= 0
        and not row.get("ci_not_required")
    ):
        blockers.append(
            {"code": "NO_PASSING_CHECKS", "detail": f"No completed CI check on head {head} yet."}
        )
    human_threads = list(row.get("unresolved_human_threads") or [])
    bot_threads = list(row.get("unresolved_bot_threads") or [])
    if human_threads:
        blockers.append(
            {
                "code": "UNRESOLVED_HUMAN_THREADS",
                "detail": f"{len(human_threads)} unresolved human review thread(s).",
            }
        )
    if bot_threads:
        blockers.append(
            {
                "code": "UNRESOLVED_BOT_THREADS",
                "detail": f"{len(bot_threads)} unresolved bot review thread(s).",
            }
        )
    bot_summaries = list(row.get("bot_body_inline_reviews_on_head") or [])
    if bot_summaries:
        blockers.append(
            {
                "code": "BOT_REVIEW_SUMMARY_FINDINGS",
                "detail": f"{len(bot_summaries)} bot review(s) on head {head} list findings in "
                "the review summary, not in line comments. Read the summary and fix or answer "
                "each finding.",
            }
        )
    merge_state = str(row.get("merge_state_status") or "").upper()
    mergeable = str(row.get("mergeable") or "").upper()
    if merge_state in {"DIRTY", "CONFLICTING"} or mergeable == "CONFLICTING":
        blockers.append(
            {
                "code": "MERGE_CONFLICT",
                "detail": "The pull request conflicts with its base branch. Merge the base "
                "branch in and resolve the conflict.",
            }
        )
    elif mergeable == "UNKNOWN":
        blockers.append(
            {
                "code": "MERGEABILITY_UNKNOWN",
                "detail": "The code host has not yet worked out whether the pull request can "
                "merge. This clears by itself; run the check again in a few seconds.",
            }
        )
    unanswered = [
        str(d.get("login") or "")
        for d in (row.get("changes_requested_by") or [])
        if not d.get("fix_pushed_since") and not d.get("replied_since")
    ]
    if unanswered:
        blockers.append(
            {
                "code": "HUMAN_CHANGES_REQUESTED",
                "detail": "Changes requested by "
                + ", ".join(sorted(unanswered))
                + " with no later commit or reply.",
            }
        )
    wanted_base = str(row.get("configured_base_branch") or "").strip()
    actual_base = str(row.get("base_branch") or "").strip()
    if wanted_base:
        if not actual_base:
            blockers.append(
                {
                    "code": "BASE_BRANCH_UNKNOWN",
                    "detail": "The pull request's base branch is missing and could not be "
                    "read from the code host. Retry.",
                }
            )
        elif actual_base != wanted_base:
            blockers.append(
                {
                    "code": "BASE_NOT_MAIN",
                    "detail": f"The pull request targets '{actual_base}', not the configured main "
                    f"branch '{wanted_base}'. Retarget it or wait for its parent to merge.",
                }
            )
    if row.get("adv_loop_cap_exceeded"):
        blockers.append(
            {
                "code": "FIX_ROUND_LIMIT_REACHED",
                "detail": f"{int(row.get('adv_consecutive_failures') or 0)} review rounds in a "
                f"row asked for changes (limit {int(row.get('adv_loop_cap') or 0)}). "
                "The coordinator must rule on it before it can be promoted.",
            }
        )
    gap_blockers = {
        FETCH_GAP_REVIEW_THREADS: (
            "REVIEW_THREADS_UNKNOWN",
            "Review comments exist but whether their threads are resolved could not be read. "
            "Retry when the rich query is available again.",
        ),
        FETCH_GAP_CHECKS: (
            "CHECKS_UNKNOWN",
            "Check results could not be read in full, so they are unknown, not green. Retry.",
        ),
        FETCH_GAP_COMMENTS: (
            "COMMENTS_INCOMPLETE",
            "Not every comment could be read, so a newer review verdict may be missing. Retry.",
        ),
        FETCH_GAP_REVIEWS: (
            "REVIEWS_INCOMPLETE",
            "Not every review could be read, so a change request may be missing. Retry.",
        ),
        FETCH_GAP_DETAILS: (
            "PR_DETAILS_UNKNOWN",
            "The pull request's own record could not be read. Retry.",
        ),
    }
    for gap in row.get("data_gaps") or []:
        code, detail = gap_blockers.get(
            str(gap), ("PR_DATA_INCOMPLETE", f"Could not read in full: {gap}. Retry.")
        )
        blockers.append({"code": code, "detail": detail})
    return blockers


def run_ready_check(
    repo_root: Path,
    cfg: dict[str, Any],
    remote: RemoteRepoInfo,
    gh_cli: str,
    repo_dir: Path,
    pr_num: int,
    *,
    skip_wait_if: Callable[[dict[str, Any]], bool] | None = None,
) -> tuple[dict[str, Any] | None, list[dict[str, str]]]:
    """Re-read live state for one pull request and list what blocks marking it ready.

    This is the one Ready check. `promote-ready` and every way of recording a TAKEOVER
    use it. It is also the only place that waits for the code host to work out whether
    the pull request can merge; listing pull requests never waits.
    """
    rows = _compute_pr_rows(
        repo_root,
        cfg,
        remote,
        gh_cli,
        repo_dir,
        use_cache=False,
        complete_threads_for=pr_num,
    )
    row = next((r for r in rows if int(r.get("number") or 0) == pr_num), None)
    blockers = promote_ready_blockers(row)
    # Waiting is worth it only when mergeability is the one thing in the way, and never
    # when the caller already has what it came for.
    if (
        row is not None
        and [b["code"] for b in blockers] == ["MERGEABILITY_UNKNOWN"]
        and not (skip_wait_if is not None and skip_wait_if(row))
    ):
        _wait_for_mergeability(row, remote, gh_cli)
        blockers = promote_ready_blockers(row)
    return row, blockers


# Seconds to wait before each further read of one pull request: about 10 in total.
_MERGEABILITY_RETRY_DELAYS: tuple[float, ...] = (1.0, 2.0, 3.0, 4.0)


def _wait_for_mergeability(row: dict[str, Any], remote: RemoteRepoInfo, gh_cli: str) -> None:
    """Read one pull request over REST a few more times until its mergeability is known.

    The code host works this out only after it is first asked, so the first answer after
    the base branch moves is often "unknown". Updates `row["mergeable"]` when an answer
    for the same head commit arrives; leaves it unknown otherwise.
    """
    pr_num = int(row.get("number") or 0)
    head_oid = str(row.get("head_oid") or "")
    if pr_num <= 0:
        return
    endpoint = f"repos/{remote.owner}/{remote.name}/pulls/{pr_num}"
    for delay in _MERGEABILITY_RETRY_DELAYS:
        time.sleep(delay)
        try:
            detail = gh_rest_json(gh_cli, endpoint, host=remote.host, retries=1)
        except Exception:
            continue
        if not isinstance(detail, dict):
            continue
        live_head = str((detail.get("head") or {}).get("sha") or "")
        if live_head and head_oid and live_head != head_oid:
            return  # the pull request moved on; the answer is about another commit
        answer = detail.get("mergeable")
        if answer is True:
            row["mergeable"] = "MERGEABLE"
            return
        if answer is False:
            row["mergeable"] = "CONFLICTING"
            return


_MIN_COMMIT_PREFIX = 7


def _same_commit(a: str, b: str) -> bool:
    """True when two commit ids name the same commit. Fewer than 7 characters never match."""
    a, b = a.strip().lower(), b.strip().lower()
    if len(a) < _MIN_COMMIT_PREFIX or len(b) < _MIN_COMMIT_PREFIX:
        return False
    return a.startswith(b) or b.startswith(a)


def _is_default_transitions_file(repo_root: Path, explicit: str | None) -> bool:
    """True when a command writes the project's real transition log.

    Naming that same file with --transitions-file must not switch the TAKEOVER check off.
    """
    if explicit is None:
        return True
    try:
        return (
            Path(explicit).expanduser().resolve()
            == _transitions_file_path(repo_root, None).resolve()
        )
    except OSError:
        return True


def find_recorded_takeover(repo_root: Path, pr_num: int, head_oid: str) -> dict[str, Any] | None:
    """The newest checked TAKEOVER already recorded for this pull request on this commit.

    A forced record does not count: it says the check was skipped, not that it passed.
    """
    path = _transitions_file_path(repo_root, None)
    if not head_oid or not path.is_file():
        return None
    found: dict[str, Any] | None = None
    try:
        lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return None
    for ln in lines:
        if '"TAKEOVER"' not in ln:
            continue
        try:
            rec = json.loads(ln)
        except json.JSONDecodeError:
            continue
        if (
            isinstance(rec, dict)
            and str(rec.get("event") or "").upper() == "TAKEOVER"
            and rec.get("pr") == pr_num
            and not rec.get("forced")
            and _same_commit(str(rec.get("head_oid") or ""), head_oid)
        ):
            found = rec
    return found


def takeover_preflight(
    args: argparse.Namespace,
    repo_root: Path,
    cfg: dict[str, Any],
    remote: RemoteRepoInfo,
    gh_cli: str,
) -> tuple[dict[str, Any] | None, str]:
    """Run the Ready check before a TAKEOVER is recorded by `transition` or `board`.

    Returns (already recorded TAKEOVER or None, head commit to record). Exits with the
    named blockers when the pull request is not ready. The live head commit is always read
    first; a TAKEOVER counts as already recorded only when it was recorded for that commit.
    Nothing is taken from an earlier snapshot.
    """
    head_arg = str(getattr(args, "head", "") or "").strip()
    pr_arg = getattr(args, "pr", None)
    if pr_arg is None:
        if str(cfg.get("delivery_mode") or "github_pr") != "local_branch":
            raise SystemExit(
                "A TAKEOVER needs --pr <N> so that the Ready check can run. Prefer "
                "`coord_cli.py promote-ready --pr <N>`, which checks and records it."
            )
        if not head_arg:
            raise SystemExit(
                "A TAKEOVER without a pull request needs --head <commit> so that its gate "
                "receipt can be checked, or --force with --reason for manual recovery."
            )
        receipt_head = next(
            (oid for oid in _read_gate_receipt_map(repo_root) if _same_commit(oid, head_arg)),
            None,
        )
        if receipt_head is None:
            raise SystemExit(
                f"Refusing TAKEOVER: LOCAL_GATE_NOT_VERIFIED_ON_HEAD: no passing verify-gate "
                f"receipt for {head_arg[:7]}."
            )
        return None, receipt_head

    pr_num = int(pr_arg)
    repo_dir = _resolve_repo_dir(args, repo_root)

    def _already_recorded(live_row: dict[str, Any]) -> bool:
        live = str(live_row.get("head_oid") or "")
        return find_recorded_takeover(repo_root, pr_num, live) is not None

    row, blockers = run_ready_check(
        repo_root, cfg, remote, gh_cli, repo_dir, pr_num, skip_wait_if=_already_recorded
    )
    live_head = str((row or {}).get("head_oid") or "")
    existing = find_recorded_takeover(repo_root, pr_num, live_head)
    if existing is not None:
        return existing, live_head
    if blockers:
        raise SystemExit(
            f"Refusing TAKEOVER for PR #{pr_num}: "
            + "; ".join(f"{b['code']}: {b['detail']}" for b in blockers)
            + f" Use `coord_cli.py promote-ready --pr {pr_num}` to check and promote the "
            "pull request, or pass --force with --reason for manual recovery."
        )
    if head_arg and not live_head.lower().startswith(head_arg.lower()):
        raise SystemExit(
            f"Refusing TAKEOVER for PR #{pr_num}: --head {head_arg[:12]} is not its head "
            f"commit ({live_head[:12]})."
        )
    return None, live_head


def forced_takeover_reason(args: argparse.Namespace) -> str:
    """The reason given for a forced TAKEOVER. A forced TAKEOVER without one is refused."""
    reason = str(getattr(args, "reason", "") or "").strip()
    if not reason:
        raise SystemExit(
            "A forced TAKEOVER skips the Ready check, so it must say why: add "
            '--reason "<why the check is skipped>". The record is marked as forced.'
        )
    pr_part = f" for PR #{int(args.pr)}" if getattr(args, "pr", None) is not None else ""
    print(
        f"warning: TAKEOVER{pr_part} recorded as forced; the Ready check was skipped. "
        f"Reason: {reason}",
        file=sys.stderr,
    )
    return reason


def cmd_promote_ready(args: argparse.Namespace) -> int:
    repo_root, cfg, remote, gh_cli, _ = _runtime_context(args)
    repo_dir = _resolve_repo_dir(args, repo_root)
    pr_num = int(args.pr)
    dry_run = bool(cfg.get("dry_run", False))
    if not getattr(args, "no_fetch", False):
        _git_fetch_origin(repo_dir)

    row, blockers = run_ready_check(repo_root, cfg, remote, gh_cli, repo_dir, pr_num)
    payload: dict[str, Any] = {
        "pr": pr_num,
        "head_oid": str((row or {}).get("head_oid") or ""),
        "promoted": False,
        "dry_run": dry_run,
        "blockers": blockers,
        "ran_pr_ready": False,
        "transition": None,
        "reviewers_requested": [],
    }

    if blockers:
        if args.json:
            print(json.dumps(payload, indent=2))
        else:
            print(f"PR #{pr_num} is NOT ready to promote ({len(blockers)} blocker(s)):")
            for b in blockers:
                print(f"  - {b['code']}: {b['detail']}")
        return 1

    assert row is not None
    was_draft = bool(row.get("is_draft"))
    issue_num = int(args.issue) if args.issue is not None else 0
    if issue_num <= 0:
        linked = [*(row.get("closing_issues") or []), *(row.get("related_issues") or [])]
        issue_num = int(linked[0]) if linked else pr_num

    if dry_run:
        payload["would_promote"] = True
        payload["note"] = (
            "dry_run is on: nothing was changed on GitHub and no TAKEOVER was recorded."
        )
    else:
        if was_draft:
            run_gh_cli(gh_cli, ["pr", "ready", str(pr_num), "-R", remote.gh_repo_arg])
            payload["ran_pr_ready"] = True
        payload["transition"] = _append_transition_entry(
            _transitions_file_path(repo_root, None),
            issue=issue_num,
            event="TAKEOVER",
            pr=pr_num,
            head_oid=str(row.get("head_oid") or ""),
            agent=str(args.agent or "coordinator"),
            reason="promote-ready: local gate, adversarial LGTM, CI, and review threads all clear",
        )
        payload["promoted"] = True
        if args.request_reviewers:
            wanted = [
                str(x).strip() for x in (cfg.get("default_reviewers") or []) if str(x).strip()
            ]
            owner = str(cfg.get("owner_login") or "").strip()
            if owner and owner not in wanted:
                wanted.append(owner)
            author = str(row.get("author") or "").strip()
            wanted = [w for w in wanted if w and w != author]
            if wanted:
                try:
                    run_gh_cli(
                        gh_cli,
                        [
                            "pr",
                            "edit",
                            str(pr_num),
                            "-R",
                            remote.gh_repo_arg,
                            "--add-reviewer",
                            ",".join(wanted),
                        ],
                    )
                    payload["reviewers_requested"] = wanted
                except RuntimeError as exc:
                    payload["reviewer_request_error"] = str(exc)

    if args.json:
        print(json.dumps(payload, indent=2))
    elif dry_run:
        print(f"PR #{pr_num} passes every prerequisite (dry_run: not promoted).")
    else:
        verb = "Promoted" if payload["ran_pr_ready"] else "Recorded TAKEOVER for already-ready"
        print(f"{verb} PR #{pr_num} @ {payload['head_oid'][:7]} (issue #{issue_num}).")
    return 0


# ---------------------------------------------------------------------------
# watch: sleep at zero model tokens until GitHub state changes
# ---------------------------------------------------------------------------

ACTIONABLE_NEXT_ACTIONS: frozenset[str] = frozenset(
    {
        "UNRESOLVED_BOT_THREADS",
        "UNRESOLVED_HUMAN_THREADS",
        "BOUNCE_FIX_NEEDS_ADV_REREVIEW",
        "CHANGES_REQUESTED_NEEDS_FIX",
        "FAILING_CI",
        "CONFLICTING_NEEDS_MAIN_MERGE",
        "READY_TO_MERGE",
        "BOT_PR_NEEDS_ASSESSMENT",
        "BOT_PR_READY_FOR_SELF_APPROVE_AND_MERGE",
    }
)
WATCH_STATE_VERSION = 1

# Module-level hooks so tests can drive the loop without real time or network.
_watch_sleep = time.sleep
_watch_clock = time.time


def _watch_rest_get(
    gh_cli: str, endpoint: str, *, host: str = "github.com", etag: str = ""
) -> tuple[int, str, Any]:
    """GET one REST endpoint, sending If-None-Match when an ETag is known.

    Returns (status, etag, data). A 304 means nothing changed since `etag`; GitHub does not
    count those responses against the REST rate limit.
    """
    api_args = ["api", "-i"]
    if host and host.lower() != "github.com":
        api_args += ["--hostname", host]
    if etag:
        api_args += ["-H", f"If-None-Match: {etag}"]
    api_args.append(endpoint)
    proc = subprocess.run(
        [gh_cli, *api_args],
        capture_output=True,
        text=True,
        env=_gh_env(),
        cwd=tempfile.gettempdir(),
    )
    raw = proc.stdout or ""
    head, _, body = raw.replace("\r\n", "\n").partition("\n\n")
    m_status = re.match(r"HTTP/\S+\s+(\d{3})", head)
    status = int(m_status.group(1)) if m_status else (200 if proc.returncode == 0 else 0)
    m_etag = re.search(r"^etag:\s*(\S+)\s*$", head, re.IGNORECASE | re.MULTILINE)
    if status == 304 or (proc.returncode != 0 and "304" in (proc.stderr or "")):
        return 304, etag, None
    if proc.returncode != 0 or status == 0 or status >= 400:
        raise RuntimeError(f"{gh_cli} api {endpoint} failed: {(proc.stderr or head).strip()[:200]}")
    if not m_status:
        body = raw
    return status, (m_etag.group(1) if m_etag else ""), json.loads(body) if body.strip() else None


def _watch_state_path(repo_root: Path, override: str | None) -> Path:
    if override:
        return Path(override).expanduser().resolve()
    return _runtime_dir_path(repo_root) / "watch_state.json"


def _watch_load_state(path: Path) -> dict[str, Any]:
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raw = None
    if not isinstance(raw, dict) or raw.get("version") != WATCH_STATE_VERSION:
        return {"version": WATCH_STATE_VERSION, "initialized": False, "prs": {}, "http": {}}
    raw.setdefault("prs", {})
    raw.setdefault("http", {})
    raw.setdefault("initialized", True)
    return raw


def _watch_save_state(path: Path, state: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.tmp.{os.getpid()}")
    tmp.write_text(json.dumps(state, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    os.replace(tmp, path)


def _watch_summarize(kind: str, data: Any) -> Any:
    """Reduce a REST payload to the few fields a change check needs."""
    if kind == "pulls":
        return [
            {
                "number": int(p.get("number") or 0),
                "head_oid": str((p.get("head") or {}).get("sha") or ""),
                "is_draft": bool(p.get("draft")),
                "title": str(p.get("title") or ""),
            }
            for p in (data if isinstance(data, list) else [])
            if isinstance(p, dict) and int(p.get("number") or 0) > 0
        ]
    if kind == "check_runs":
        raw_runs = (data or {}).get("check_runs") if isinstance(data, dict) else None
        runs = deduplicate_check_contexts([r for r in (raw_runs or []) if isinstance(r, dict)])
        pending = sum(1 for r in runs if str(r.get("status") or "").lower() != "completed")
        failed = sum(
            1
            for r in runs
            if str(r.get("status") or "").lower() == "completed"
            and str(r.get("conclusion") or "").lower() not in {"success", "neutral", "skipped"}
        )
        done = [str(r.get("completed_at") or "") for r in runs if r.get("completed_at")]
        return {
            "total": len(runs),
            "pending": pending,
            "failed": failed,
            "passed": len(runs) - pending - failed,
            "latest_completed_at": max(done) if done else "",
        }
    if kind == "status":
        raw_statuses = (data or {}).get("statuses") if isinstance(data, dict) else None
        status_items = [
            {"__typename": "StatusContext", **st}
            for st in (raw_statuses or [])
            if isinstance(st, dict)
        ]
        deduped = deduplicate_check_contexts(status_items)
        count = len(deduped)
        if not count:
            return {"state": "", "count": 0}
        if len(deduped) < len(status_items):
            states = [str(st.get("state") or "").lower() for st in deduped]
            if any(s in {"failure", "error"} for s in states):
                combined_state = "failure"
            elif any(s == "pending" for s in states):
                combined_state = "pending"
            else:
                combined_state = "success"
        else:
            combined_state = str((data or {}).get("state") or "")
        return {"state": combined_state, "count": count}
    items = [x for x in (data if isinstance(data, list) else []) if isinstance(x, dict)]
    if kind == "reviews":
        last = items[-1] if items else {}
        return {
            "count": len(items),
            "latest_id": int(last.get("id") or 0),
            "latest_state": str(last.get("state") or ""),
        }
    # Comment lists are requested newest first.
    return {"count": len(items), "latest_id": int(items[0].get("id") or 0) if items else 0}


def _watch_fetch(
    state: dict[str, Any],
    gh_cli: str,
    host: str,
    endpoint: str,
    kind: str,
    *,
    actions_runs_endpoint: str = "",
) -> Any:
    """Fetch one endpoint with its stored ETag and return the stored or fresh summary."""
    slot = state["http"].get(endpoint) if isinstance(state["http"].get(endpoint), dict) else {}
    status, etag, data = _watch_rest_get(
        gh_cli, endpoint, host=host, etag=str(slot.get("etag") or "")
    )
    if status == 304 and "summary" in slot:
        return slot["summary"]
    if status == 304:
        _, etag, data = _watch_rest_get(gh_cli, endpoint, host=host, etag="")
    if kind == "check_runs" and actions_runs_endpoint and isinstance(data, dict):
        raw_runs = [r for r in (data.get("check_runs") or []) if isinstance(r, dict)]
        if _needs_suite_workflow_lookup(raw_runs):
            suite_workflows: dict[int, str] = {}
            try:
                _, _, runs_data = _watch_rest_get(gh_cli, actions_runs_endpoint, host=host)
                suite_workflows = _suite_workflows_from_actions_runs(runs_data)
            except (RuntimeError, OSError, ValueError):
                suite_workflows = {}
            data = {
                **data,
                "check_runs": _apply_rest_suite_workflows(raw_runs, suite_workflows),
            }
    summary = _watch_summarize(kind, data)
    state["http"][endpoint] = {"etag": etag, "summary": summary}
    return summary


def _watch_fingerprint(
    state: dict[str, Any],
    pull: dict[str, Any],
    *,
    remote: RemoteRepoInfo,
    gh_cli: str,
    settle_target: int,
    ready_at_map: dict[int, datetime],
    ready_event_cache: dict[str, Any],
) -> dict[str, Any]:
    base = f"repos/{remote.owner}/{remote.name}"
    num = int(pull["number"])
    sha = str(pull["head_oid"])
    checks = _watch_fetch(
        state,
        gh_cli,
        remote.host,
        f"{base}/commits/{sha}/check-runs?per_page=100",
        "check_runs",
        actions_runs_endpoint=f"{base}/actions/runs?head_sha={sha}&per_page=100",
    )
    status = _watch_fetch(state, gh_cli, remote.host, f"{base}/commits/{sha}/status", "status")
    reviews = _watch_fetch(
        state, gh_cli, remote.host, f"{base}/pulls/{num}/reviews?per_page=100", "reviews"
    )
    inline = _watch_fetch(
        state,
        gh_cli,
        remote.host,
        f"{base}/pulls/{num}/comments?per_page=100&sort=created&direction=desc",
        "comments",
    )
    issue_comments = _watch_fetch(
        state,
        gh_cli,
        remote.host,
        f"{base}/issues/{num}/comments?per_page=100&sort=created&direction=desc",
        "comments",
    )

    # When the post-Ready settle window ends: settle_seconds after the later of CI finishing
    # and the PR being marked ready.
    settle_expires_at = ""
    status_bad = str(status.get("state") or "") in {"failure", "error", "pending"}
    ci_green = (
        (checks["total"] > 0 or status.get("count", 0) > 0)
        and checks["pending"] == 0
        and checks["failed"] == 0
        and not status_bad
    )
    if not pull["is_draft"] and ci_green and settle_target > 0:
        anchors: list[datetime] = []
        done_dt = parse_iso_timestamp(checks.get("latest_completed_at"))
        if done_dt is not None:
            anchors.append(done_dt)
        ready_dt = ready_at_map.get(num)
        if ready_dt is None:
            cached = ready_event_cache.get(str(num))
            if isinstance(cached, dict) and str(cached.get("head_oid") or "") == sha:
                ready_dt = parse_iso_timestamp(cached.get("at"))
        if ready_dt is not None:
            anchors.append(ready_dt)
        if anchors:
            settle_expires_at = datetime.fromtimestamp(
                max(anchors).timestamp() + settle_target, tz=UTC
            ).strftime("%Y-%m-%dT%H:%M:%SZ")
    return {
        "head_oid": sha,
        "is_draft": bool(pull["is_draft"]),
        "title": pull.get("title") or "",
        "checks": checks,
        "status": status,
        "reviews": reviews,
        "inline_comments": inline,
        "issue_comments": issue_comments,
        "settle_expires_at": settle_expires_at,
    }


def _watch_diff(
    num: int, prev: dict[str, Any] | None, cur: dict[str, Any], *, now_ts: float
) -> list[dict[str, Any]]:
    """Changes on one PR that are worth waking the Coordinator for."""
    changes: list[dict[str, Any]] = []

    def add(kind: str, detail: str) -> None:
        changes.append({"pr": num, "kind": kind, "detail": detail})

    if prev is None:
        add("pr_opened", f"PR #{num} opened ({'Draft' if cur['is_draft'] else 'Ready'}).")
        return changes
    if prev.get("head_oid") != cur["head_oid"]:
        add("head_changed", f"New head commit {cur['head_oid'][:7]}.")
    if bool(prev.get("is_draft")) != cur["is_draft"]:
        add(
            "draft_to_ready" if not cur["is_draft"] else "ready_to_draft",
            "Marked ready for review." if not cur["is_draft"] else "Converted back to Draft.",
        )
    p_checks = prev.get("checks") or {}
    c_checks = cur["checks"]
    if p_checks != c_checks:
        if c_checks["failed"] > int(p_checks.get("failed") or 0):
            add("checks_failed", f"{c_checks['failed']} CI check(s) failing.")
        elif (
            c_checks["total"] > 0
            and c_checks["pending"] == 0
            and (
                int(p_checks.get("pending") or 0) > 0
                or int(p_checks.get("failed") or 0) > 0
                or p_checks.get("total") != c_checks["total"]
            )
        ):
            add("checks_finished", f"All {c_checks['total']} CI check(s) finished.")
    p_state = str((prev.get("status") or {}).get("state") or "")
    c_state = str(cur["status"].get("state") or "")
    if p_state != c_state and c_state in {"success", "failure", "error"}:
        add("status_changed", f"Commit status is now {c_state}.")
    if (prev.get("reviews") or {}) != cur["reviews"]:
        add("review", f"New or updated review ({cur['reviews'].get('latest_state') or 'review'}).")
    if (prev.get("inline_comments") or {}) != cur["inline_comments"]:
        add("inline_comment", "New inline review comment.")
    if (prev.get("issue_comments") or {}) != cur["issue_comments"]:
        add("issue_comment", "New PR conversation comment.")

    expires = str(cur.get("settle_expires_at") or "")
    if expires:
        expires_dt = parse_iso_timestamp(expires)
        fire_key = f"{cur['head_oid']}:{expires}"
        if (
            expires_dt is not None
            and now_ts >= expires_dt.timestamp()
            and prev.get("settle_fired") != fire_key
        ):
            add("settle_expired", "Post-Ready settle window finished.")
    return changes


def _watch_compact_row(row: dict[str, Any]) -> dict[str, Any]:
    return {
        "number": row.get("number"),
        "title": row.get("title"),
        "head_oid": row.get("head_oid"),
        "is_draft": row.get("is_draft"),
        "next_action": row.get("next_action"),
        "ci_settled_5m": row.get("ci_settled_5m"),
        "settle_seconds_remaining": row.get("settle_seconds_remaining"),
        "failing_checks": row.get("failing_checks") or [],
        "pending_checks": row.get("pending_checks") or [],
        "unresolved_human_threads": len(row.get("unresolved_human_threads") or []),
        "unresolved_bot_threads": len(row.get("unresolved_bot_threads") or []),
        "verified_local_gate_on_head": row.get("verified_local_gate_on_head"),
        "effective_adv_lgtm": row.get("effective_adv_lgtm"),
        "needs_adv_rereview": row.get("needs_adv_rereview"),
        "closing_issues": row.get("closing_issues") or [],
    }


def _watch_poll_once(
    state: dict[str, Any],
    *,
    repo_root: Path,
    cfg: dict[str, Any],
    remote: RemoteRepoInfo,
    gh_cli: str,
    only_prs: set[int],
) -> tuple[str, list[dict[str, Any]]]:
    """Poll GitHub once over REST. Returns (reason, changes) and updates `state` in place."""
    now_ts = float(_watch_clock())
    base = f"repos/{remote.owner}/{remote.name}"
    pulls = _watch_fetch(
        state, gh_cli, remote.host, f"{base}/pulls?state=open&per_page=100", "pulls"
    )
    if only_prs:
        pulls = [p for p in pulls if int(p["number"]) in only_prs]
    settle_target = _resolve_settle_seconds(cfg)
    ready_at_map = _read_takeover_times(repo_root)
    ready_event_cache = read_gh_meta_cache(repo_root).get("ready_for_review_events") or {}

    first_run = not state.get("initialized")
    prev_prs: dict[str, Any] = state.get("prs") or {}
    next_prs: dict[str, Any] = {}
    changes: list[dict[str, Any]] = []
    for pull in pulls:
        num = int(pull["number"])
        cur = _watch_fingerprint(
            state,
            pull,
            remote=remote,
            gh_cli=gh_cli,
            settle_target=settle_target,
            ready_at_map=ready_at_map,
            ready_event_cache=ready_event_cache,
        )
        prev = prev_prs.get(str(num))
        if isinstance(prev, dict):
            cur["settle_fired"] = prev.get("settle_fired") or ""
            cur["next_action"] = prev.get("next_action") or ""
        pr_changes = [] if first_run else _watch_diff(num, prev, cur, now_ts=now_ts)
        expires_dt = parse_iso_timestamp(cur.get("settle_expires_at"))
        if expires_dt is not None and now_ts >= expires_dt.timestamp():
            # Remember that this window has ended so it wakes the Coordinator only once.
            cur["settle_fired"] = f"{cur['head_oid']}:{cur['settle_expires_at']}"
        changes.extend(pr_changes)
        next_prs[str(num)] = cur
    if not first_run:
        for key in prev_prs:
            if key not in next_prs and (not only_prs or int(key) in only_prs):
                changes.append(
                    {
                        "pr": int(key),
                        "kind": "pr_closed",
                        "detail": f"PR #{key} is no longer open (merged or closed).",
                    }
                )
    # Drop stored ETags for commits and PRs that are gone.
    live_markers = {f"/pulls/{k}/" for k in next_prs} | {f"/issues/{k}/" for k in next_prs}
    live_markers |= {f"/commits/{fp['head_oid']}/" for fp in next_prs.values()}
    state["http"] = {
        ep: slot
        for ep, slot in state["http"].items()
        if "/pulls?state=open" in ep or any(marker in ep for marker in live_markers)
    }
    state["prs"] = next_prs
    state["initialized"] = True
    state["updated_at"] = datetime.fromtimestamp(now_ts, tz=UTC).strftime("%Y-%m-%dT%H:%M:%SZ")

    if changes:
        return "changed", changes
    if not next_prs:
        return "no_open_prs", []
    return "no_change", []


def cmd_watch(args: argparse.Namespace) -> int:
    repo_root, cfg, remote, gh_cli, _ = _runtime_context(args)
    repo_dir = _resolve_repo_dir(args, repo_root)
    state_path = _watch_state_path(repo_root, getattr(args, "state_file", None))
    only_prs = {int(p) for p in (args.pr or []) if int(p) > 0}
    interval = max(1.0, float(args.interval))
    max_wait = max(0.0, float(args.max_wait))
    started = float(_watch_clock())
    polls = 0
    last_error = ""

    def emit(payload: dict[str, Any]) -> int:
        payload.setdefault("polls", polls)
        payload.setdefault("waited_seconds", int(float(_watch_clock()) - started))
        payload.setdefault("state_file", str(state_path))
        if last_error and "last_error" not in payload:
            payload["last_error"] = last_error
        if args.json:
            print(json.dumps(payload, indent=2))
        else:
            print(f"watch: {payload['reason']} after {payload['waited_seconds']}s")
            for ch in payload.get("changes") or []:
                print(f"  - PR #{ch['pr']} {ch['kind']}: {ch['detail']}")
            for ap in payload.get("actionable_prs") or []:
                print(f"  * PR #{ap['number']} needs action: {ap['next_action']}")
        return 0

    while True:
        state = _watch_load_state(state_path)
        reason = "no_change"
        changes: list[dict[str, Any]] = []
        try:
            reason, changes = _watch_poll_once(
                state, repo_root=repo_root, cfg=cfg, remote=remote, gh_cli=gh_cli, only_prs=only_prs
            )
            polls += 1
            last_error = ""
        except (RuntimeError, OSError, ValueError) as exc:
            # A network blip must not end the watch; the next poll tries again.
            last_error = str(exc)[:300]
        else:
            if reason == "changed":
                # One full enrichment per wake-up, never while idle.
                rows: list[dict[str, Any]] = []
                enrich_error = ""
                try:
                    _git_fetch_origin(repo_dir)
                    rows = _compute_pr_rows(
                        repo_root, cfg, remote, gh_cli, repo_dir, use_cache=False
                    )
                except (RuntimeError, OSError, ValueError) as exc:
                    enrich_error = str(exc)[:300]
                if only_prs:
                    rows = [r for r in rows if int(r.get("number") or 0) in only_prs]
                actionable = []
                for row in rows:
                    action = str(row.get("next_action") or "")
                    key = str(row.get("number"))
                    if key in state["prs"]:
                        state["prs"][key]["next_action"] = action
                    if action.split(" ")[0] in ACTIONABLE_NEXT_ACTIONS:
                        actionable.append(
                            {
                                "number": row.get("number"),
                                "next_action": action,
                                "head_oid": row.get("head_oid"),
                            }
                        )
                _watch_save_state(state_path, state)
                payload: dict[str, Any] = {
                    "reason": "changed",
                    "changes": changes,
                    "actionable_prs": actionable,
                    "prs": [_watch_compact_row(r) for r in rows],
                }
                if enrich_error:
                    payload["enrich_error"] = enrich_error
                return emit(payload)
            _watch_save_state(state_path, state)
            if reason == "no_open_prs":
                return emit(
                    {"reason": "no_open_prs", "changes": [], "actionable_prs": [], "prs": []}
                )

        if args.once:
            once_reason = "error" if last_error else "no_change"
            return emit({"reason": once_reason, "changes": [], "actionable_prs": [], "prs": []})
        remaining = max_wait - (float(_watch_clock()) - started)
        if remaining <= 0:
            return emit({"reason": "timeout", "changes": [], "actionable_prs": [], "prs": []})
        _watch_sleep(min(interval, remaining))


def _read_prior_transitions_for_order_check(
    repo_root: Path,
    transitions_path: Path,
    explicit_transitions_file: str | None,
    new_record: dict[str, Any],
) -> list[dict[str, Any]]:
    """Read deduplicated prior transition records preceding new_record."""
    is_default = _is_default_transitions_file(repo_root, explicit_transitions_file)
    paths: list[tuple[str, Path]] = []
    if is_default:
        paths.append(("archive", transitions_path.parent / "archive.jsonl"))
    paths.append(("live", transitions_path))

    new_seq = int(new_record.get("seq") or 0)
    seen_keys: set[str] = set()
    rows: list[dict[str, Any]] = []
    file_idx = 0
    for kind, fpath in paths:
        if not fpath.is_file():
            continue
        for ln in fpath.read_text(encoding="utf-8", errors="replace").splitlines():
            if not ln.strip():
                continue
            try:
                obj = json.loads(ln)
            except json.JSONDecodeError:
                continue
            if not isinstance(obj, dict):
                continue
            if kind == "archive":
                arc_kind = str(obj.get("archive_kind") or obj.get("record_type") or "")
                if arc_kind not in ("transition", ""):
                    continue
            raw_ev = str(obj.get("event") or "").strip()
            if not raw_ev:
                continue
            issue = _int_or_zero(obj.get("issue"))
            if issue <= 0:
                continue
            seq = _int_or_zero(obj.get("seq"))
            if kind == "live" and new_seq > 0 and seq == new_seq:
                continue
            ev_upper = raw_ev.upper()
            pr_num = _int_or_zero(obj.get("pr"))
            ts_str = str(obj.get("ts") or "")
            dedupe_key = (
                f"{issue}:{seq}:{ev_upper}:{ts_str}:{pr_num}" if seq > 0 else f"{kind}:{file_idx}"
            )
            file_idx += 1
            if dedupe_key in seen_keys:
                continue
            seen_keys.add(dedupe_key)
            parsed_ts = parse_iso_timestamp(ts_str) if ts_str else None
            rows.append(
                {
                    "issue": issue,
                    "pr": pr_num if pr_num > 0 else None,
                    "seq": seq,
                    "ts": ts_str,
                    "event": ev_upper,
                    "forced": obj.get("forced") is True,
                    "_ts_num": parsed_ts.timestamp() if parsed_ts is not None else 0.0,
                    "_idx": file_idx,
                }
            )
    rows.sort(key=lambda r: (r["_ts_num"], r["seq"], r["_idx"]))
    return rows


def _collect_unit_prior_cycle(
    prior_rows: list[dict[str, Any]],
    *,
    issue: int,
    pr: int | None,
) -> list[dict[str, Any]]:
    """Collect the unit's current REOPENED-delimited cycle prior events (including bundles)."""
    by_issue: dict[int, list[dict[str, Any]]] = {}
    for r in prior_rows:
        by_issue.setdefault(int(r["issue"]), []).append(r)

    collected: list[dict[str, Any]] = []
    seen_ids: set[int] = set()

    def _add(row: dict[str, Any]) -> None:
        rid = id(row)
        if rid not in seen_ids:
            seen_ids.add(rid)
            collected.append(row)

    def _split_cycles(iss_rows: list[dict[str, Any]]) -> list[list[dict[str, Any]]]:
        cycles: list[list[dict[str, Any]]] = []
        cur: list[dict[str, Any]] = []
        for r in iss_rows:
            cur.append(r)
            if r["event"] == "REOPENED":
                cycles.append(cur)
                cur = []
        if cur or not cycles:
            cycles.append(cur)
        return cycles

    if pr is not None and pr > 0:
        pr_rows = [r for r in prior_rows if r["pr"] == pr]
        for r in pr_rows:
            _add(r)
        linked_issues = {issue} | {int(r["issue"]) for r in pr_rows}
        for iss in linked_issues:
            cycles = _split_cycles(by_issue.get(iss, []))
            for idx, cyc in enumerate(cycles):
                cyc_prs = {r["pr"] for r in cyc if r["pr"]}
                is_last = idx == len(cycles) - 1
                if pr in cyc_prs or (is_last and not any(p != pr for p in cyc_prs)):
                    for r in cyc:
                        if r["pr"] is None:
                            _add(r)
    else:
        cycles = _split_cycles(by_issue.get(issue, []))
        latest_cyc = cycles[-1] if cycles else []
        for r in latest_cyc:
            _add(r)
        cyc_prs = {r["pr"] for r in latest_cyc if r["pr"]}
        if len(cyc_prs) == 1:
            only_pr = next(iter(cyc_prs))
            for r in prior_rows:
                if r["pr"] == only_pr:
                    _add(r)

    collected.sort(key=lambda r: (r["_ts_num"], r["seq"], r["_idx"]))
    # Keep only events after the last REOPENED in the combined unit stream.
    last_reopened = -1
    for idx, r in enumerate(collected):
        if r["event"] == "REOPENED":
            last_reopened = idx
    return collected[last_reopened + 1 :] if last_reopened >= 0 else collected


def _check_transition_order_warnings(
    repo_root: Path,
    transitions_path: Path,
    explicit_transitions_file: str | None,
    record: dict[str, Any],
) -> list[dict[str, Any]]:
    """Return gate-order warnings when record breaks any of the 4 rules against prior events."""
    norm_event = str(record.get("event") or "").strip().upper()
    if not norm_event or norm_event.startswith("BOT_PR_"):
        return []
    issue = _int_or_zero(record.get("issue"))
    pr_val = _int_or_zero(record.get("pr"))
    pr = pr_val if pr_val > 0 else None
    prior_rows = _read_prior_transitions_for_order_check(
        repo_root, transitions_path, explicit_transitions_file, record
    )
    prior_cycle = _collect_unit_prior_cycle(prior_rows, issue=issue, pr=pr)
    prior_evs = [r["event"] for r in prior_cycle]
    if any(ev.startswith("BOT_PR_") for ev in prior_evs):
        return []

    warnings: list[dict[str, Any]] = []
    plan_events = {"PLAN_APPROVED", "FAST_TRACK_APPROVED"}
    pr_ready_events = {"DRAFT_PR_OPEN", "LOCAL_PRE_PR_READY"}

    # Rule 1: PLAN_APPROVED or FAST_TRACK_APPROVED comes first.
    if norm_event in plan_events:
        if not any(ev in plan_events for ev in prior_evs):
            non_plan = [ev for ev in prior_evs if ev not in plan_events and ev != "REOPENED"]
            if non_plan:
                warnings.append(
                    {
                        "rule": 1,
                        "code": "PLAN_FIRST",
                        "message": f"{norm_event} recorded after {', '.join(non_plan)}.",
                    }
                )
    elif norm_event != "REOPENED":
        if not any(ev in plan_events for ev in prior_evs):
            warnings.append(
                {
                    "rule": 1,
                    "code": "PLAN_FIRST",
                    "message": (
                        f"{norm_event} recorded without prior PLAN_APPROVED or FAST_TRACK_APPROVED."
                    ),
                }
            )

    # Rule 2: TESTS_APPROVED ahead of DRAFT_PR_OPEN and LOCAL_PRE_PR_READY (unless fast-tracked).
    is_fast_track = norm_event == "FAST_TRACK_APPROVED" or "FAST_TRACK_APPROVED" in prior_evs
    if not is_fast_track:
        if norm_event in pr_ready_events:
            if "TESTS_APPROVED" not in prior_evs:
                warnings.append(
                    {
                        "rule": 2,
                        "code": "TESTS_BEFORE_PR",
                        "message": f"{norm_event} recorded without prior TESTS_APPROVED.",
                    }
                )
        elif norm_event == "TESTS_APPROVED":
            prior_pr_ready = [ev for ev in prior_evs if ev in pr_ready_events]
            if prior_pr_ready:
                warnings.append(
                    {
                        "rule": 2,
                        "code": "TESTS_BEFORE_PR",
                        "message": f"TESTS_APPROVED recorded after {prior_pr_ready[0]}.",
                    }
                )
        elif norm_event == "MERGED":
            if "TESTS_APPROVED" not in prior_evs:
                warnings.append(
                    {
                        "rule": 2,
                        "code": "TESTS_BEFORE_PR",
                        "message": "MERGED recorded without prior TESTS_APPROVED.",
                    }
                )

    # Rule 3: ADV_REVIEW_CLEAN ahead of TAKEOVER, unless TAKEOVER was forced.
    is_forced = record.get("forced") is True
    if norm_event == "TAKEOVER" and not is_forced:
        if "ADV_REVIEW_CLEAN" not in prior_evs:
            warnings.append(
                {
                    "rule": 3,
                    "code": "ADV_BEFORE_TAKEOVER",
                    "message": "Non-forced TAKEOVER recorded without prior ADV_REVIEW_CLEAN.",
                }
            )
    elif norm_event == "ADV_REVIEW_CLEAN":
        prior_unforced_takeover = any(
            r["event"] == "TAKEOVER" and not r["forced"] for r in prior_cycle
        )
        if prior_unforced_takeover and "ADV_REVIEW_CLEAN" not in prior_evs:
            warnings.append(
                {
                    "rule": 3,
                    "code": "ADV_BEFORE_TAKEOVER",
                    "message": "ADV_REVIEW_CLEAN recorded after non-forced TAKEOVER.",
                }
            )
    elif norm_event == "MERGED":
        has_adv_clean = "ADV_REVIEW_CLEAN" in prior_evs
        has_forced_takeover = any(r["event"] == "TAKEOVER" and r["forced"] for r in prior_cycle)
        if not has_adv_clean and not has_forced_takeover:
            warnings.append(
                {
                    "rule": 3,
                    "code": "ADV_BEFORE_TAKEOVER",
                    "message": (
                        "MERGED recorded without prior ADV_REVIEW_CLEAN (or forced TAKEOVER)."
                    ),
                }
            )

    # Rule 4: MERGED comes last, unless REOPENED follows it.
    if "MERGED" in prior_evs and norm_event not in ("MERGED", "REOPENED"):
        warnings.append(
            {
                "rule": 4,
                "code": "MERGED_LAST",
                "message": f"{norm_event} recorded after MERGED without REOPENED.",
            }
        )

    return warnings


def cmd_transition(args: argparse.Namespace) -> int:
    repo_root, cfg, remote, gh_cli, _ = _runtime_context(args)
    transitions_path = _transitions_file_path(repo_root, args.transitions_file)
    head_to_record = str(args.head or "")
    forced = False
    already_recorded: dict[str, Any] | None = None
    if str(args.event).upper() == "TAKEOVER" and _is_default_transitions_file(
        repo_root, args.transitions_file
    ):
        # A TAKEOVER marks a pull request ready for human review. Recording one by hand
        # runs the same live check as `promote-ready`, whether or not the pull request
        # was in an earlier snapshot. --force skips it and is written into the record.
        if getattr(args, "force", False):
            forced_takeover_reason(args)
            forced = True
        else:
            already_recorded, head_to_record = takeover_preflight(
                args, repo_root, cfg, remote, gh_cli
            )
    order_warnings: list[dict[str, Any]] = []
    if already_recorded is not None:
        record = already_recorded
    else:
        record = _append_transition_entry(
            transitions_path,
            issue=int(args.issue),
            event=str(args.event),
            pr=int(args.pr) if args.pr is not None else None,
            head_oid=head_to_record,
            agent=str(args.agent or "coordinator"),
            reason=str(args.reason or ""),
            origin=str(args.origin or ""),
            forced=forced,
            round_num=args.round,
            test_category=str(args.test_category or ""),
            trigger=str(args.trigger or ""),
        )
        order_warnings = _check_transition_order_warnings(
            repo_root, transitions_path, args.transitions_file, record
        )
        for warning in order_warnings:
            print(f"Warning: {warning['message']}", file=sys.stderr)

    if args.post:
        board_path = _board_file_path(repo_root, args.board_file)
        msg_body = str(args.message or "").strip() or _format_default_transition_message(record)
        board_entry = _append_board_entry(
            board_path,
            author=record["agent"],
            message=msg_body,
            issue_num=record["issue"],
            kind="post",
            channel=args.channel or "main",
        )
        record["board_seq"] = board_entry["seq"]

    if args.transitions_file is None and args.board_file is None:
        if record["event"] == "MERGED":
            update_gh_meta_cache(
                repo_root,
                tombstones={
                    str(record["issue"]): {
                        "terminal": True,
                        "merged_pr": record.get("pr"),
                        "merged_at": record["ts"],
                        "seq": record["seq"],
                    }
                },
            )
            _compact_expired_runtime_records(repo_root, cfg)
        elif record["event"] == "REOPENED":
            update_gh_meta_cache(
                repo_root,
                tombstones={
                    str(record["issue"]): {
                        "terminal": False,
                        "reopened_at": record["ts"],
                        "seq": record["seq"],
                    }
                },
            )

    if args.json:
        out_record = dict(record)
        if order_warnings:
            out_record["order_warnings"] = order_warnings
        print(json.dumps(out_record, indent=2))
    else:
        pr_part = f" PR #{record['pr']}" if record.get("pr") else ""
        print(
            f"[transition seq={record['seq']}] #{record['issue']}{pr_part} "
            f"{record['event']} (agent={record['agent']})"
        )
    return 0


def cmd_board(args: argparse.Namespace) -> int:
    repo_root, cfg, remote, gh_cli, _ = _runtime_context(args)
    board_path = _board_file_path(repo_root, args.board_file)
    action_arg = str(getattr(args, "board_action", "") or "").lower()
    is_post = bool(args.post or action_arg == "post")

    if is_post:
        if not args.author or not args.message:
            raise SystemExit("board post requires both --author and --message")
        issue_num = int(args.issue) if args.issue is not None else None
        transition_entry: dict[str, Any] | None = None
        if getattr(args, "event", None):
            if issue_num is None or issue_num <= 0:
                raise SystemExit("board post --event requires --issue <N>")
            head_to_record = str(getattr(args, "head", "") or "")
            already_recorded: dict[str, Any] | None = None
            forced = False
            if str(args.event).upper() == "TAKEOVER" and _is_default_transitions_file(
                repo_root, args.transitions_file
            ):
                # A TAKEOVER marks a pull request ready for human review, so this path
                # runs the same check as `promote-ready` before it records anything.
                # --force skips it and is written into the record.
                if getattr(args, "force", False):
                    forced_takeover_reason(args)
                    forced = True
                else:
                    already_recorded, head_to_record = takeover_preflight(
                        args, repo_root, cfg, remote, gh_cli
                    )
            if already_recorded is not None:
                transition_entry = already_recorded
            else:
                transitions_path = _transitions_file_path(repo_root, args.transitions_file)
                transition_entry = _append_transition_entry(
                    transitions_path,
                    issue=issue_num,
                    event=str(args.event),
                    pr=int(args.pr) if getattr(args, "pr", None) is not None else None,
                    head_oid=head_to_record,
                    agent=str(args.author),
                    reason=str(getattr(args, "reason", "") or ""),
                    origin=str(getattr(args, "origin", "") or ""),
                    forced=forced,
                    round_num=getattr(args, "round", None),
                    test_category=str(getattr(args, "test_category", "") or ""),
                    trigger=str(getattr(args, "trigger", "") or ""),
                )
                tr_warnings = _check_transition_order_warnings(
                    repo_root, transitions_path, args.transitions_file, transition_entry
                )
                for warning in tr_warnings:
                    print(f"Warning: {warning['message']}", file=sys.stderr)
                if tr_warnings:
                    transition_entry = {**transition_entry, "order_warnings": tr_warnings}

        entry = _append_board_entry(
            board_path,
            author=args.author,
            message=args.message,
            issue_num=issue_num,
            kind=args.kind or "post",
            channel=args.channel or "main",
        )
        if transition_entry is not None:
            entry["transition"] = transition_entry

        if args.json:
            print(json.dumps(entry, indent=2))
        else:
            print(f"[seq={entry['seq']}] @{entry['agent']}: {entry['text']}")
        return 0

    rows: list[dict[str, Any]] = []
    if board_path.is_file():
        for ln in board_path.read_text(encoding="utf-8").splitlines():
            if not ln.strip():
                continue
            try:
                item = json.loads(ln)
            except json.JSONDecodeError:
                continue
            seq = int(item.get("seq") or 0)
            if seq <= int(args.since):
                continue
            if args.issue is not None:
                target_iss = int(args.issue)
                txt = str(item.get("text") or "")
                if item.get("issue") != target_iss and f"[#{target_iss}]" not in txt:
                    continue
            if args.mentions:
                target_handle = args.mentions.lstrip("@")
                item_mentions = item.get("mentions") or MENTION_RE.findall(
                    str(item.get("text") or "")
                )
                if target_handle not in item_mentions:
                    continue
            rows.append(item)

    if args.json:
        print(json.dumps(rows, indent=2))
    else:
        for r in rows:
            print(f"[{r['seq']}] ({r.get('time', '')}) {r.get('agent', '')}: {r.get('text', '')}")
    return 0


AREA_TAG_RE = re.compile(
    r"(?:\[\s*)?\barea:([a-z0-9][a-z0-9_-]*)\b(?:\s*\])?",
    re.IGNORECASE,
)
GLOBAL_HEADING_HINTS: tuple[str, ...] = (
    "global",
    "general",
    "common",
    "secret",
    "scrub",
    "gitleaks",
    "security",
    "git",
    "worktree",
    "venv",
    "cleanup",
    "module constant",
    "setting",
    "hygiene",
)


def _normalize_area_slug(raw: str) -> str:
    cleaned = raw.strip().lower()
    if cleaned.startswith("area:"):
        cleaned = cleaned[5:]
    cleaned = re.sub(r"[\s_]+", "-", cleaned).strip("-")
    return cleaned


def _escapes_file_path(
    repo_root: Path, explicit_path: str | None = None, *, ensure_dir: bool = False
) -> Path:
    if explicit_path:
        path = Path(explicit_path).expanduser().resolve()
        if ensure_dir:
            path.parent.mkdir(parents=True, exist_ok=True)
        return path
    if ensure_dir:
        return _runtime_dir_path(repo_root) / "human_escapes.jsonl"
    return (repo_root / DEFAULT_RUNTIME_REL / "human_escapes.jsonl").resolve()


def cmd_record_escape(args: argparse.Namespace) -> int:
    repo_root, cfg, remote, gh_cli, _ = _runtime_context(args)
    pr_num = int(args.pr)
    if pr_num <= 0:
        raise SystemExit("record-escape requires --pr > 0")

    bot_logins = {str(x) for x in (cfg.get("bot_logins") or [])}
    nit_nums = _nit_tracker_numbers(cfg)

    pr_resp = gql(
        """
        query($o:String!, $r:String!, $pr:Int!) {
          repository(owner: $o, name: $r) {
            pullRequest(number: $pr) {
              number
              title
              body
              state
              merged
              headRefName
              headRefOid
              author { login }
              comments(last: 50) {
                nodes { author { login } createdAt body }
              }
              reviews(last: 40) {
                nodes { author { login } state submittedAt commit { oid } body }
              }
              reviewThreads(first: 100) {
                nodes {
                  id
                  isResolved
                  isOutdated
                  path
                  line
                  comments(first: 20) {
                    nodes { author { login } body createdAt pullRequestReview { state } }
                  }
                }
              }
              mergedAt
              commits(last: 100) {
                nodes {
                  commit { oid committedDate parents(first: 5) { totalCount nodes { oid } } }
                }
              }
              files(first: 100) {
                nodes { path }
              }
            }
          }
        }
        """,
        gh_cli=gh_cli,
        host=remote.host,
        o=remote.owner,
        r=remote.name,
        pr=pr_num,
    )
    pr_node = ((pr_resp.get("data") or {}).get("repository") or {}).get("pullRequest")
    if not pr_node:
        raise SystemExit(f"Pull request #{pr_num} not found in {remote.repo_slug}")

    author_login = ((pr_node.get("author") or {}).get("login") or "").strip()
    merged_head_oid = str(pr_node.get("headRefOid") or "")

    adv = summarize_adversarial_reviews(
        list((pr_node.get("comments") or {}).get("nodes") or []), merged_head_oid
    )
    had_prior_adv_lgtm = bool(adv["had_prior_adv_lgtm"])
    first_adv_lgtm_dt: datetime | None = adv["first_adv_lgtm_dt"]
    adv_lgtm_short_oids: list[str] = list(adv["adv_lgtm_short_oids"])

    human_reviewers_set: set[str] = set()
    reviewer_comments: list[dict[str, Any]] = []
    seen_comments: set[tuple[str, str | None, int | None, str]] = set()
    escaped_adv_oid: str | None = None
    changes_requested_by: set[str] = set()
    approved_at: dict[str, datetime] = {}
    record_extras: dict[str, Any] = {}

    if had_prior_adv_lgtm:
        for rev in (pr_node.get("reviews") or {}).get("nodes") or []:
            r_author = ((rev.get("author") or {}).get("login") or "").strip()
            if not r_author or r_author == author_login or _is_bot_login(r_author, bot_logins):
                continue
            r_state = (rev.get("state") or "").upper()
            if r_state == "APPROVED":
                app_dt = parse_iso_timestamp(rev.get("submittedAt"))
                if app_dt and (r_author not in approved_at or app_dt > approved_at[r_author]):
                    approved_at[r_author] = app_dt
            if r_state != "CHANGES_REQUESTED":
                continue
            rev_dt = parse_iso_timestamp(rev.get("submittedAt"))
            rev_short = (((rev.get("commit") or {}).get("oid")) or "")[:7]
            if (
                (rev_short and rev_short in adv_lgtm_short_oids)
                or (rev_dt and first_adv_lgtm_dt and rev_dt >= first_adv_lgtm_dt)
                or (first_adv_lgtm_dt is None)
            ):
                human_reviewers_set.add(r_author)
                changes_requested_by.add(r_author)
                if rev_short and rev_short in adv_lgtm_short_oids and escaped_adv_oid is None:
                    escaped_adv_oid = rev_short
                r_body = " ".join((rev.get("body") or "").split())[:500]
                if r_body:
                    sig = (r_author, None, None, r_body)
                    if sig not in seen_comments:
                        seen_comments.add(sig)
                        reviewer_comments.append(
                            {"author": r_author, "path": None, "line": None, "body": r_body}
                        )

        # With the commit times at hand, the shared rules decide which inline notes led
        # to work: a note that is not part of an approval, with a commit after it.
        commit_nodes = (pr_node.get("commits") or {}).get("nodes")
        inline_escape_by: set[str] | None = None
        if isinstance(commit_nodes, list) and first_adv_lgtm_dt is not None:
            feedback = detect_post_ready_human_feedback(
                {
                    "reviewThreads": pr_node.get("reviewThreads") or {},
                    "reviews": pr_node.get("reviews") or {},
                },
                author_login=author_login,
                owner_login=str(cfg.get("owner_login") or "").strip(),
                workers_share_owner_login=workers_share_owner_login_setting(cfg),
                bot_logins=bot_logins,
                ready_at=first_adv_lgtm_dt - timedelta(seconds=1),
                head_committed_at=None,
                head_is_merge_sync=False,
                commits=pr_commit_facts(commit_nodes, merged_head_oid),
                merged_at=parse_iso_timestamp(pr_node.get("mergedAt")),
            )
            record_extras = escape_record_extras(
                feedback, read_agent_approvals(repo_root).get(pr_num)
            )
            inline_escape_by = (
                set(feedback["reviewers"]) if feedback["classification"] == "escape" else set()
            )
        for th in (pr_node.get("reviewThreads") or {}).get("nodes") or []:
            t_comments = ((th.get("comments") or {}).get("nodes")) or []
            if not t_comments:
                continue
            first = t_comments[0]
            c_author = ((first.get("author") or {}).get("login") or "").strip()
            if not c_author or c_author == author_login or _is_bot_login(c_author, bot_logins):
                continue
            c_dt = parse_iso_timestamp(first.get("createdAt"))
            if first_adv_lgtm_dt is not None and c_dt is not None and c_dt < first_adv_lgtm_dt:
                continue
            # A note sent with or before the person's approval is part of the approval, not
            # an escape. So is a note when no commit followed an adversarial approval:
            # nothing was changed because of it. After a fix the new head gets its own
            # adversarial approval, so "a commit followed" means an approved commit exists
            # that is not the merged head.
            head_moved = any(o and not merged_head_oid.startswith(o) for o in adv_lgtm_short_oids)
            with_approval = bool(
                c_author in approved_at
                and c_dt is not None
                and c_dt <= approved_at[c_author] + timedelta(seconds=60)
            )
            if inline_escape_by is not None:
                if c_author not in changes_requested_by and c_author not in inline_escape_by:
                    continue
            elif c_author not in changes_requested_by and (with_approval or not head_moved):
                continue
            human_reviewers_set.add(c_author)
            c_body = " ".join((first.get("body") or "").split())[:500]
            c_path = th.get("path") if th.get("path") is not None else first.get("path")
            c_line = th.get("line") if th.get("line") is not None else first.get("line")
            if c_body:
                sig = (c_author, c_path, c_line, c_body)
                if sig not in seen_comments:
                    seen_comments.add(sig)
                    reviewer_comments.append(
                        {"author": c_author, "path": c_path, "line": c_line, "body": c_body}
                    )

    if not human_reviewers_set:
        noop_payload = {"recorded": False, "pr": pr_num, "reason": "no_human_escape"}
        if args.json:
            print(json.dumps(noop_payload, indent=2))
        else:
            print(f"PR #{pr_num}: no post-Adv-LGTM human escape detected (no-op).")
        return 0

    closing_issues, related_issues = extract_pr_issue_refs(
        pr_node.get("title") or "",
        pr_node.get("body") or "",
        pr_node.get("headRefName") or "",
        nit_nums,
    )
    issue_num: int | None = int(args.issue) if args.issue is not None else None
    if issue_num is None:
        if closing_issues:
            issue_num = sorted(closing_issues)[0]
        elif related_issues:
            issue_num = sorted(related_issues)[0]

    area_label = "unscoped"
    area_matches: list[str] = []
    if issue_num is not None:
        try:
            iss_resp = gql(
                """
                query($o:String!, $r:String!, $i:Int!) {
                  repository(owner: $o, name: $r) {
                    issue(number: $i) {
                      number
                      labels(first: 20) { nodes { name } }
                    }
                  }
                }
                """,
                gh_cli=gh_cli,
                host=remote.host,
                o=remote.owner,
                r=remote.name,
                i=issue_num,
            )
            iss_node = ((iss_resp.get("data") or {}).get("repository") or {}).get("issue") or {}
            iss_labels = [
                str(lbl.get("name") or "")
                for lbl in ((iss_node.get("labels") or {}).get("nodes") or [])
            ]
            area_matches = [lbl for lbl in iss_labels if lbl.lower().startswith("area:")]
        except (Exception, SystemExit):
            pass

    adv_lgtm_oid = escaped_adv_oid or (adv_lgtm_short_oids[0] if adv_lgtm_short_oids else "")
    escape_class = "escape"
    escape_rule = "changes_requested" if changes_requested_by else "comment_then_commit"
    pr_changed_files = sorted(
        {
            str(n["path"])
            for n in (((pr_node.get("files") or {}).get("nodes")) or [])
            if n.get("path")
        }
    )
    fix_files = pr_changed_files
    if adv_lgtm_oid and merged_head_oid and repo_root.exists() and (repo_root / ".git").exists():
        diff_proc = subprocess.run(
            [
                "git",
                "-C",
                str(repo_root),
                "diff",
                "--name-only",
                f"{adv_lgtm_oid}..{merged_head_oid}",
            ],
            capture_output=True,
            text=True,
        )
        if diff_proc.returncode == 0:
            diff_files = sorted({ln.strip() for ln in diff_proc.stdout.splitlines() if ln.strip()})
            if diff_files:
                fix_files = diff_files

    if area_matches:
        area_label = choose_area_label(area_matches, fix_files or pr_changed_files)

    escapes_path = _escapes_file_path(repo_root, args.escapes_file, ensure_dir=True)
    now_iso = _utc_now().strftime("%Y-%m-%dT%H:%M:%SZ")
    with escapes_path.open("a+", encoding="utf-8") as fh:
        fcntl.flock(fh.fileno(), fcntl.LOCK_EX)
        try:
            fh.seek(0)
            # Every other line is written back as it was, readable or not.
            kept_lines: list[str] = []
            prev_match: dict[str, Any] | None = None
            for ln in fh:
                if not ln.strip():
                    continue
                try:
                    obj = json.loads(ln)
                except json.JSONDecodeError:
                    obj = None
                if (
                    isinstance(obj, dict)
                    and (not obj.get("repo_slug") or obj.get("repo_slug") == remote.repo_slug)
                    and _int_or_zero(obj.get("pr")) == pr_num
                ):
                    prev_match = obj
                else:
                    kept_lines.append(ln.rstrip("\n"))

            dev_model = str(args.dev_model or "").strip() or str(
                (prev_match or {}).get("dev_model") or ""
            )
            adv_model = str(args.adv_model or "").strip() or str(
                (prev_match or {}).get("adv_model") or ""
            )
            distilled = bool((prev_match or {}).get("distilled", False))

            escape_record: dict[str, Any] = {
                "ts": (prev_match or {}).get("ts") or now_iso,
                "updated_at": now_iso,
                "repo_slug": remote.repo_slug,
                "pr": pr_num,
                "issue": issue_num,
                "title": str(pr_node.get("title") or ""),
                "area": area_label,
                "dev_model": dev_model,
                "adv_model": adv_model,
                "human_reviewers": sorted(human_reviewers_set),
                "adv_lgtm_oid": adv_lgtm_oid,
                "merged_head_oid": merged_head_oid,
                "reviewer_comments": reviewer_comments,
                "fix_files": fix_files,
                "distilled": distilled,
                "classification": escape_class,
                "rule": escape_rule,
                "classifier": ESCAPE_CLASSIFIER_VERSION,
            }
            if (prev_match or {}).get("distilled_at"):
                escape_record["distilled_at"] = prev_match["distilled_at"]

            for key in ("cause", "found_by", "sweep_classifier"):
                # What the coordinator or the sweep noted on the record stays on it.
                if (prev_match or {}).get(key):
                    escape_record[key] = prev_match[key]
            # The deciding commit and the agent approval before the review, when known.
            escape_record.update(record_extras)

            kept_lines.append(json.dumps(escape_record))
            fh.seek(0)
            fh.truncate()
            for kept in kept_lines:
                fh.write(kept + "\n")
            fh.flush()
        finally:
            fcntl.flock(fh.fileno(), fcntl.LOCK_UN)

    out_payload = {"recorded": True, "escape": escape_record}
    if args.json:
        print(json.dumps(out_payload, indent=2))
    else:
        print(
            f"Captured human escape on PR #{pr_num} (#{issue_num}, {area_label}): "
            f"reviewers={escape_record['human_reviewers']} fix_files={fix_files}"
        )
    return 0


def fetch_pr_escape_facts(
    remote: RemoteRepoInfo, gh_cli: str, pr_num: int
) -> dict[str, Any] | None:
    """Read one pull request again for a re-check of its escape record. None when unreadable.

    `{"missing": True}` when the code host answers that there is no such pull request: that
    is an answer, not a failed read, and asking again would not change it.

    Returns the reviews, comments and inline comments, the time it was last marked ready
    (its creation time when it never was a draft), the merge time and every commit as
    (time, is a merge commit).
    """
    resp: dict[str, Any] | None = None
    for attempt in range(1, ESCAPE_FACTS_ATTEMPTS + 1):
        resp = _fetch_pr_escape_facts_once(remote, gh_cli, pr_num)
        if resp is not None:
            break
        if attempt < ESCAPE_FACTS_ATTEMPTS:
            # The code host fails a read now and then under many reads in a row.
            time.sleep(1.5 * attempt)
    if resp is None:
        return None
    if resp.get("missing"):
        return {"missing": True}
    return _escape_facts_from_response(resp)


def _says_pull_request_is_gone(message: str) -> bool:
    """True when a failed query's errors say there is no such pull request."""
    if re.search(r"Could not resolve to a PullRequest with the number of \d+", message or ""):
        return True
    _, _, tail = (message or "").partition("GraphQL failed: ")
    try:
        errors = json.loads(tail)
    except ValueError:
        return False
    return isinstance(errors, list) and any(
        isinstance(err, dict)
        and err.get("type") == "NOT_FOUND"
        and "pullRequest" in (err.get("path") or [])
        for err in errors
    )


ESCAPE_FACTS_ATTEMPTS = 3
# After this many pull requests in a row that could not be read, the code host is taken
# to be down and the rest are not asked for.
ESCAPE_GIVE_UP_AFTER = 3


def _fetch_pr_escape_facts_once(
    remote: RemoteRepoInfo, gh_cli: str, pr_num: int
) -> dict[str, Any] | None:
    try:
        resp = gql(
            """
            query($o:String!, $r:String!, $pr:Int!) {
              repository(owner: $o, name: $r) {
                pullRequest(number: $pr) {
                  number
                  title
                  headRefOid
                  createdAt
                  mergedAt
                  author { login }
                  comments(last: 100) { nodes { author { login } createdAt body } }
                  reviews(last: 100) {
                    nodes { author { login } state submittedAt commit { oid } body }
                  }
                  reviewThreads(first: 100) {
                    nodes {
                      path
                      line
                      comments(first: 20) {
                        nodes { author { login } body createdAt pullRequestReview { state } }
                      }
                    }
                  }
                  commits(last: 100) {
                    nodes {
                      commit { oid committedDate parents(first: 5) { totalCount nodes { oid } } }
                    }
                  }
                  timelineItems(itemTypes: [READY_FOR_REVIEW_EVENT], last: 1) {
                    nodes { ... on ReadyForReviewEvent { createdAt } }
                  }
                }
              }
            }
            """,
            gh_cli=gh_cli,
            host=remote.host,
            o=remote.owner,
            r=remote.name,
            pr=pr_num,
        )
    except RuntimeError as exc:
        return {"missing": True} if _says_pull_request_is_gone(str(exc)) else None
    except (Exception, SystemExit):  # noqa: BLE001 - any failure means "could not be read"
        return None
    repo_node = (resp.get("data") or {}).get("repository") if isinstance(resp, dict) else None
    if isinstance(repo_node, dict) and repo_node.get("pullRequest", 0) is None:
        return {"missing": True}
    return resp


def _escape_facts_from_response(resp: dict[str, Any]) -> dict[str, Any] | None:
    node = ((resp.get("data") or {}).get("repository") or {}).get("pullRequest")
    if not isinstance(node, dict):
        return None
    ready_nodes = ((node.get("timelineItems") or {}).get("nodes")) or []
    ready_at = (
        parse_iso_timestamp((ready_nodes[-1] or {}).get("createdAt")) if ready_nodes else None
    )
    return {
        "pr": node,
        "author_login": str((node.get("author") or {}).get("login") or ""),
        "ready_at": ready_at or parse_iso_timestamp(node.get("createdAt")),
        "merged_at": parse_iso_timestamp(node.get("mergedAt")),
        "commits": pr_commit_facts(
            ((node.get("commits") or {}).get("nodes")) or [], str(node.get("headRefOid") or "")
        ),
        "title": str(node.get("title") or ""),
        "head_oid": str(node.get("headRefOid") or ""),
    }


def pr_commit_facts(commit_nodes: list[Any], head_oid: str) -> list[dict[str, Any]]:
    """The commits of a pull request, each with whether it came in by a merge.

    Each entry holds `oid`, `at`, `is_merge` (two or more parents) and `via_merge`. A pull
    request's own line is its head commit, that commit's first parent, that one's first
    parent, and so on: what `git log --first-parent` lists. A merge of the base branch, or
    of the branch the pull request is stacked on, has the pull request's own previous
    commit as its first parent, so everything the merge brought in hangs off its other
    parents and is not on that line. `via_merge` is True for a commit off the line and
    False for one on it.

    `via_merge` is None, for every commit, when that cannot be told: a commit has no id or
    no parent ids in the answer, or the head commit is not in the list. It is None for one
    commit when the head does not lead back to it through the commits in the list, as
    happens when the list is cut short and a commit in between is missing. A branch that was
    rebased onto, or fast-forwarded to, another branch has no merge commit to show where
    its commits came from, so those commits read as its own.
    """
    commits: list[dict[str, Any]] = []
    parents_of: dict[str, list[str]] = {}
    complete = True
    for item in commit_nodes or []:
        commit = (item or {}).get("commit") or {}
        oid = str(commit.get("oid") or "")
        parents = commit.get("parents") or {}
        total = int(parents.get("totalCount") or 1)
        nodes = parents.get("nodes")
        ids = [str((n or {}).get("oid") or "") for n in nodes] if isinstance(nodes, list) else []
        if not oid or not ids or not all(ids) or len(ids) < min(total, 2):
            complete = False
        else:
            parents_of[oid] = ids
        commits.append(
            {
                "oid": oid,
                "at": parse_iso_timestamp(commit.get("committedDate")),
                "is_merge": total >= 2,
                "via_merge": None,
            }
        )
    if not complete or not head_oid or head_oid not in parents_of:
        return commits
    own_line: set[str] = set()
    cur = head_oid
    while cur in parents_of and cur not in own_line:
        own_line.add(cur)
        cur = parents_of[cur][0]
    # Everything the head leads back to through the commits in the list. A commit the
    # walk cannot reach, because a commit between it and the head is not in the list,
    # cannot be placed: it is left as not told.
    reachable: set[str] = set()
    stack = [head_oid]
    while stack:
        oid = stack.pop()
        if oid in reachable or oid not in parents_of:
            continue
        reachable.add(oid)
        stack.extend(parents_of[oid])
    for entry in commits:
        if entry["oid"] in own_line:
            entry["via_merge"] = False
        elif entry["oid"] in reachable:
            entry["via_merge"] = True
    return commits


def read_agent_approvals(repo_root: Path) -> dict[int, list[dict[str, Any]]]:
    """Every adversarial approval in the transition records, per pull request, oldest first."""
    found: dict[int, list[dict[str, Any]]] = {}
    rt_dir = (repo_root / DEFAULT_RUNTIME_REL).resolve()
    for fname in ("archive.jsonl", "transitions.jsonl"):
        fpath = rt_dir / fname
        if not fpath.is_file():
            continue
        for ln in fpath.read_text(encoding="utf-8", errors="replace").splitlines():
            if AGENT_APPROVAL_EVENT not in ln.upper():
                continue
            try:
                row = json.loads(ln)
            except json.JSONDecodeError:
                continue
            if (
                not isinstance(row, dict)
                or str(row.get("event") or "").upper() != AGENT_APPROVAL_EVENT
            ):
                continue
            if fname == "archive.jsonl" and str(
                row.get("archive_kind") or row.get("record_type") or ""
            ) not in ("transition", ""):
                continue
            pr_num = _int_or_zero(row.get("pr"))
            when = parse_iso_timestamp(row.get("ts")) if row.get("ts") else None
            if pr_num <= 0 or when is None:
                continue
            found.setdefault(pr_num, []).append(
                {
                    "event": AGENT_APPROVAL_EVENT,
                    "at": when.strftime("%Y-%m-%dT%H:%M:%SZ"),
                    "commit": str(row.get("head_oid") or ""),
                    "agent": str(row.get("agent") or ""),
                    "_when": when,
                }
            )
    for rows in found.values():
        rows.sort(key=lambda r: r["_when"])
    return found


AGENT_APPROVAL_EVENT = "ADV_REVIEW_CLEAN"
# What an escape record keeps beside its evidence, so it can be checked from the file.
ESCAPE_RECORD_EXTRAS = ("fix_commit", "fix_commit_at", "fix_commit_checked", "agent_approval")


def escape_record_extras(
    feedback: dict[str, Any], approvals: list[dict[str, Any]] | None
) -> dict[str, Any]:
    """The deciding commit and the agent approval before the review, for the record.

    `feedback` is the answer of `detect_post_ready_human_feedback`. The agent approval is
    the last adversarial approval in the transition records at or before the deciding
    review. A key is left out when there is nothing on record for it.
    """
    extras: dict[str, Any] = {}
    fix = feedback.get("fix") or {}
    if fix:
        extras["fix_commit"] = str(fix.get("commit") or "")
        extras["fix_commit_at"] = str(fix.get("at") or "")
        extras["fix_commit_checked"] = bool(fix.get("checked"))
    review_at = parse_iso_timestamp(feedback["review_at"]) if feedback.get("review_at") else None
    if review_at is not None:
        before = [a for a in approvals or [] if a["_when"] <= review_at]
        if before:
            extras["agent_approval"] = {k: v for k, v in before[-1].items() if k != "_when"}
    return extras


def classify_stored_escape(row: dict[str, Any]) -> tuple[str, str]:
    """Classify an escape record from what the record itself holds. Returns (class, rule).

    A record with saved evidence is decided from the evidence. A record from before 0.5.0
    has only the comment text and how it was detected: an approval that the old phrase
    match took for a request is not an escape; a comment the old detection saw followed by
    a commit is an escape, or a follow-up when the comment was an approval.
    """
    evidence = row.get("evidence")
    if (
        "classifier" in row
        and not isinstance(evidence, list)
        and str(row.get("classification") or "") in _ESCAPE_RANK
    ):
        # Decided by this version from facts the row does not hold, such as a formal
        # request for changes with no text.
        return str(row["classification"]), str(row.get("rule") or "")
    if isinstance(evidence, list) and "classifier" in row:
        # Saved by this version. An empty list means nobody but workers wrote anything.
        classification, rule = classify_escape_evidence(evidence)
        if classification != "none":
            return classification, rule
        approved = any(e.get("approval") for e in evidence)
        return "not_escape", "approval" if approved else "no_feedback_led_to_work"
    human = [
        str(c.get("body") or "")
        for c in (row.get("reviewer_comments") or [])
        if isinstance(c, dict) and not _is_worker_comment(str(c.get("body") or ""))
    ]
    if not human:
        return "not_escape", "worker_comment_only"
    detection = str(row.get("detection") or "")
    had_commit = "comment_then_commit" in detection
    approvals = [b for b in human if _is_approval_text(b)]
    feedback = [b for b in human if not _is_approval_text(b)]
    if not detection and not row.get("auto_detected"):
        # Written by `record-escape` at merge time, which looked for a review that asked
        # for changes after the adversarial approval.
        if feedback:
            return "escape", "recorded_changes_requested"
        return "not_escape", "approval"
    if feedback and had_commit:
        return "escape", "comment_then_commit"
    if approvals and had_commit:
        return "follow_up", "commit_after_approval"
    if approvals:
        return "not_escape", "approval"
    return "not_escape", "no_feedback_led_to_work"


def _int_or_zero(value: Any) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return 0


def read_merged_prs(repo_root: Path) -> tuple[set[int], set[int]]:
    """Merged work in the transition records, archived ones included.

    Returns (merged pull request numbers, tickets merged with no pull request on record).
    A ticket that has a merge row with a pull request and one without counts once.
    """
    prs, issues_only, _, _ = read_merge_records(repo_root)
    return prs, issues_only


def read_merge_records(
    repo_root: Path,
) -> tuple[set[int], set[int], dict[int, int], dict[int, datetime]]:
    """What the transition records say about merges and hand-overs.

    Returns (merged pull requests, tickets merged with no pull request on record, the
    ticket of each merged pull request, the first TAKEOVER time of each pull request).
    The first TAKEOVER is when the pipeline first handed the pull request to people: human
    feedback before it is not an escape, because nothing had been handed over yet.
    """
    prs: set[int] = set()
    issue_of: dict[int, int] = {}
    first_takeover: dict[int, datetime] = {}
    issues_with_pr: set[int] = set()
    issues_only: set[int] = set()
    rt_dir = (repo_root / DEFAULT_RUNTIME_REL).resolve()
    for fname in ("archive.jsonl", "transitions.jsonl"):
        fpath = rt_dir / fname
        if not fpath.is_file():
            continue
        for ln in fpath.read_text(encoding="utf-8", errors="replace").splitlines():
            if not ln.strip():
                continue
            try:
                row = json.loads(ln)
            except json.JSONDecodeError:
                continue
            event = str(row.get("event") or "").upper() if isinstance(row, dict) else ""
            if event not in ("MERGED", "TAKEOVER"):
                continue
            if fname == "archive.jsonl" and str(
                row.get("archive_kind") or row.get("record_type") or ""
            ) not in ("transition", ""):
                continue
            pr_num, issue_num = _int_or_zero(row.get("pr")), _int_or_zero(row.get("issue"))
            if event == "TAKEOVER":
                when = parse_iso_timestamp(row.get("ts")) if row.get("ts") else None
                if (
                    pr_num > 0
                    and when
                    and (pr_num not in first_takeover or when < first_takeover[pr_num])
                ):
                    first_takeover[pr_num] = when
                continue
            if pr_num > 0:
                prs.add(pr_num)
                if issue_num > 0:
                    issues_with_pr.add(issue_num)
                    issue_of.setdefault(pr_num, issue_num)
            elif issue_num > 0:
                issues_only.add(issue_num)
    return prs, issues_only - issues_with_pr, issue_of, first_takeover


def reclassify_escapes(
    repo_root: Path,
    cfg: dict[str, Any],
    remote: RemoteRepoInfo,
    gh_cli: str,
    escapes_path: Path,
    *,
    dry_run: bool,
    offline: bool,
    all_merged: bool = False,
    leave_unhandled: bool = False,
) -> dict[str, Any]:
    """Re-check every stored escape record against the current rules.

    With `all_merged` it also reads every merged pull request on record that has no stored
    record, and adds one for each escape or follow-up it finds. Those records are marked as
    found by the sweep and, unless `leave_unhandled` is set, as already handled, so that old
    pull requests are not handed out for distilling.

    Each pull request is read again from the code host unless `offline` is set or it cannot
    be read; then the record is decided from what it holds. No line of the file is ever
    removed: a record that is not an escape stays, classified as such, so it can be audited;
    a line that cannot be read is kept as it is. Before a save the file is copied to
    `<name>.before-reclassify.bak`.
    """
    bot_logins = {str(x) for x in (cfg.get("bot_logins") or [])}
    owner_login = str(cfg.get("owner_login") or "").strip()
    merged_prs, merged_issues, issue_of_pr, first_takeover = read_merge_records(repo_root)
    agent_approvals = read_agent_approvals(repo_root)
    shared_setting = workers_share_owner_login_setting(cfg)

    def classify_from_facts(pr_num: int, facts: dict[str, Any]) -> dict[str, Any]:
        return detect_post_ready_human_feedback(
            facts["pr"],
            author_login=facts["author_login"],
            owner_login=owner_login,
            bot_logins=bot_logins,
            # Ready means the pipeline's first hand-over when it is on record, else the
            # code host's own Ready time.
            ready_at=first_takeover.get(pr_num) or facts["ready_at"],
            head_committed_at=None,
            head_is_merge_sync=False,
            commits=facts["commits"],
            merged_at=facts["merged_at"],
            workers_share_owner_login=shared_setting,
        )

    report: dict[str, Any] = {
        "dry_run": dry_run,
        "changed": 0,
        "unreadable_lines": 0,
        "records": [],
    }
    missing_prs: set[int] = set()
    reading = {"failed_in_a_row": 0, "gave_up": False}

    def read_pr(pr_num: int) -> dict[str, Any] | None:
        """One pull request's facts; None when it could not be read or is gone."""
        if reading["gave_up"]:
            return None
        facts = fetch_pr_escape_facts(remote, gh_cli, pr_num)
        if facts is None:
            reading["failed_in_a_row"] += 1
            reading["gave_up"] = reading["failed_in_a_row"] >= ESCAPE_GIVE_UP_AFTER
            return None
        reading["failed_in_a_row"] = 0
        if facts.get("missing"):
            missing_prs.add(pr_num)
            return None
        return facts

    def is_mine(row: dict[str, Any]) -> bool:
        return not (
            remote.repo_slug and row.get("repo_slug") and row.get("repo_slug") != remote.repo_slug
        )

    def parse(line: str) -> dict[str, Any] | None:
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            return None
        return obj if isinstance(obj, dict) else None

    # First pass, without the file lock: read the records and the pull requests.
    # Decisions are kept per line of the file, so two rows for one pull request are each
    # decided on their own, and a row another writer changes meanwhile is left to it.
    decisions: dict[str, dict[str, Any]] = {}
    lines = escapes_path.read_text(encoding="utf-8").splitlines() if escapes_path.is_file() else []
    by_class: dict[str, set[str]] = {"escape": set(), "follow_up": set(), "not_escape": set()}
    escapes_merged: set[str] = set()
    unread_stored: list[int] = []
    for line in lines:
        if not line.strip():
            continue
        row = parse(line)
        if row is None:
            report["unreadable_lines"] += 1
            continue
        if not is_mine(row):
            continue
        pr_num = _int_or_zero(row.get("pr"))
        before = str(row.get("classification") or "") or "unclassified"
        before_rule = str(row.get("rule") or "")
        facts = None if offline or pr_num <= 0 else read_pr(pr_num)
        if facts is None and not offline and pr_num > 0 and pr_num not in missing_prs:
            unread_stored.append(pr_num)
        evidence: list[dict[str, Any]] | None = None
        extras: dict[str, Any] | None = None
        if facts is not None:
            res = classify_from_facts(pr_num, facts)
            evidence = res["evidence"]
            extras = escape_record_extras(res, agent_approvals.get(pr_num))
            after, rule = res["classification"], res["rule"]
            if after == "none":
                approved = any(e.get("approval") for e in evidence)
                after = "not_escape"
                rule = "approval" if approved else "no_feedback_led_to_work"
            basis = "pull request"
        else:
            after, rule = classify_stored_escape(row)
            basis = "stored record"
        changed = (before, before_rule) != (after, rule)
        evidence_changed = evidence is not None and (
            row.get("evidence") != evidence
            or {k: row[k] for k in ESCAPE_RECORD_EXTRAS if k in row} != extras
        )
        pr_key = str(row.get("pr"))
        decisions[line] = {
            "after": after,
            "rule": rule,
            "basis": basis,
            "changed": changed,
            "evidence": evidence if (changed or evidence_changed) else None,
            "extras": extras if (changed or evidence_changed) else None,
            "touch": changed or evidence_changed,
        }
        report["changed"] += int(changed)
        by_class[after].add(pr_key)
        if after == "escape" and (
            pr_num in merged_prs or _int_or_zero(row.get("issue")) in merged_issues
        ):
            escapes_merged.add(pr_key)
        report["records"].append(
            {
                "pr": row.get("pr") if pr_num <= 0 else pr_num,
                "before": before,
                "after": after,
                "rule": rule,
                "basis": basis,
                "changed": changed,
            }
        )

    # The sweep: merged pull requests on record that have no stored record at all.
    additions: list[dict[str, Any]] = []
    report["added"] = []
    if all_merged:
        known = {
            _int_or_zero(parse(ln).get("pr"))
            for ln in lines
            if ln.strip() and parse(ln) and is_mine(parse(ln))
        }
        sweep_now = _utc_now().strftime("%Y-%m-%dT%H:%M:%SZ")
        unreadable_prs: list[int] = []
        for pr_num in sorted(merged_prs - known):
            facts = read_pr(pr_num)
            if facts is None:
                if pr_num not in missing_prs:
                    unreadable_prs.append(pr_num)
                continue
            res = classify_from_facts(pr_num, facts)
            if res["classification"] == "none":
                continue
            record: dict[str, Any] = {
                "ts": sweep_now,
                "updated_at": sweep_now,
                "repo_slug": remote.repo_slug,
                "pr": pr_num,
                "issue": issue_of_pr.get(pr_num),
                "title": str(facts.get("title") or ""),
                "area": "unscoped",
                "dev_model": "",
                "adv_model": "",
                "human_reviewers": res["reviewers"],
                "adv_lgtm_oid": "",
                "merged_head_oid": str(facts.get("head_oid") or ""),
                "reviewer_comments": res["comments"],
                "fix_files": [],
                "distilled": not leave_unhandled,
                "auto_detected": True,
                "detection": res["rule"],
                "classification": res["classification"],
                "rule": res["rule"],
                "classifier": ESCAPE_CLASSIFIER_VERSION,
                "evidence": res["evidence"],
                "classified_at": sweep_now,
                "classified_from": "pull request",
                "found_by": "sweep",
                # From 0.5.1 on. A record of a sweep by 0.5.0 has no such key, and is how
                # the board knows a project that 0.5.0 swept; a sweep by this version is
                # known by the file it writes when it finishes.
                "sweep_classifier": ESCAPE_CLASSIFIER_VERSION,
                **escape_record_extras(res, agent_approvals.get(pr_num)),
            }
            if not leave_unhandled:
                record["distilled_at"] = sweep_now
            additions.append(record)
            by_class[res["classification"]].add(str(pr_num))
            if res["classification"] == "escape":
                escapes_merged.add(str(pr_num))
            report["added"].append(
                {"pr": pr_num, "after": res["classification"], "rule": res["rule"]}
            )
        report["unreadable_prs"] = sorted({*unread_stored, *unreadable_prs})
    else:
        report["unreadable_prs"] = sorted(set(unread_stored))
    report["missing_prs"] = sorted(missing_prs)
    report["gave_up"] = bool(reading["gave_up"])

    # Second pass, under the lock: apply the decisions to the file as it is now. Only the
    # changed rows are rewritten; every other line keeps its bytes. Records the sweep found
    # go at the end, unless a record for that pull request has appeared meanwhile.
    if not dry_run and (additions or any(d["touch"] for d in decisions.values())):
        if not escapes_path.exists():
            escapes_path.parent.mkdir(parents=True, exist_ok=True)
            escapes_path.touch()
        now_iso = _utc_now().strftime("%Y-%m-%dT%H:%M:%SZ")
        with escapes_path.open("r+", encoding="utf-8") as fh:
            fcntl.flock(fh.fileno(), fcntl.LOCK_EX)
            try:
                current = fh.read()
                # Every save keeps the file as it was, under a name of its own.
                stamp = _utc_now().strftime("%Y%m%dT%H%M%SZ")
                backup = escapes_path.with_name(
                    f"{escapes_path.name}.before-reclassify.{stamp}.bak"
                )
                serial = 1
                while backup.exists():
                    serial += 1
                    backup = escapes_path.with_name(
                        f"{escapes_path.name}.before-reclassify.{stamp}-{serial}.bak"
                    )
                backup.write_text(current, encoding="utf-8")
                report["backup"] = str(backup)
                out_lines: list[str] = []
                for line in current.splitlines():
                    row = parse(line) if line.strip() else None
                    decision = decisions.get(line) if row is not None and is_mine(row) else None
                    if row is None or decision is None or not decision["touch"]:
                        out_lines.append(line)
                        continue
                    if decision["changed"]:
                        row["classification"] = decision["after"]
                        row["rule"] = decision["rule"]
                        row["classified_at"] = now_iso
                        row["classified_from"] = decision["basis"]
                    row["classifier"] = ESCAPE_CLASSIFIER_VERSION
                    if decision["evidence"] is not None:
                        row["evidence"] = decision["evidence"]
                    if decision["extras"] is not None:
                        # What the pull request shows now replaces what was kept before.
                        for key in ESCAPE_RECORD_EXTRAS:
                            row.pop(key, None)
                        row.update(decision["extras"])
                    out_lines.append(json.dumps(row))
                present = {
                    _int_or_zero(r.get("pr")) for r in map(parse, out_lines) if r and is_mine(r)
                }
                for record in additions:
                    if record["pr"] not in present:
                        out_lines.append(json.dumps(record))
                text = "".join(f"{ln}\n" for ln in out_lines)
                fh.seek(0)
                fh.write(text)
                fh.truncate()
                fh.flush()
                os.fsync(fh.fileno())
            finally:
                fcntl.flock(fh.fileno(), fcntl.LOCK_UN)

    merged_total = len(merged_prs) + len(merged_issues)
    report["rate"] = {
        "escapes": len(escapes_merged),
        "escapes_not_merged": len(by_class["escape"] - escapes_merged),
        "follow_ups": len(by_class["follow_up"]),
        "not_escapes": len(by_class["not_escape"]),
        "merged_prs": merged_total,
        "rate_pct": round(100 * len(escapes_merged) / merged_total) if merged_total else 0,
    }
    # A sweep that read every merged pull request on record is noted in a file of its own,
    # also when it found nothing to add. Until then the Scorecard shows no escape rate: a
    # project that was never swept has no records, and that is not the same as no escapes.
    report["sweep_recorded"] = False
    if all_merged and not dry_run and not report["unreadable_prs"] and not report["gave_up"]:
        write_escape_sweep_file(
            escapes_path.with_name(ESCAPE_SWEEP_FILE), remote.repo_slug, merged_total
        )
        report["sweep_recorded"] = True
    return report


def write_escape_sweep_file(
    marker: Path, repo_slug: str, merged_total: int, *, written_by: str = ""
) -> None:
    """Note that every merged pull request on record has been looked at for escapes."""
    marker.parent.mkdir(parents=True, exist_ok=True)
    note: dict[str, Any] = {
        "swept_at": _utc_now().strftime("%Y-%m-%dT%H:%M:%SZ"),
        "repo_slug": repo_slug,
        "merged_prs": merged_total,
        "classifier": ESCAPE_CLASSIFIER_VERSION,
    }
    if written_by:
        note["written_by"] = written_by
    tmp = marker.with_name(f".{marker.name}.tmp.{os.getpid()}")
    tmp.write_text(json.dumps(note, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, marker)


def project_has_no_merges_on_record(repo_root: Path) -> bool:
    """True when nothing in the project's runtime folder records a merge.

    Looks at the transition records, live and archived, and at the board history. A file
    that is there but cannot be read, or that holds a line that cannot be read, is not
    taken for "no merges": the answer is then False.
    """
    rt_dir = (repo_root / DEFAULT_RUNTIME_REL).resolve()
    for name in ("archive.jsonl", "transitions.jsonl", "board_ledger.jsonl"):
        fpath = rt_dir / name
        if not fpath.exists():
            continue
        if not fpath.is_file():
            return False
        try:
            text = fpath.read_text(encoding="utf-8", errors="replace")
        except OSError:
            return False
        for ln in text.splitlines():
            try:
                row = json.loads(ln) if ln.strip() else None
            except json.JSONDecodeError:
                # A line that cannot be read may be a merge.
                return False
            if name != "board_ledger.jsonl" or not isinstance(row, dict):
                continue
            if row.get("merged") or _int_or_zero(row.get("gate")) == 6:
                return False
    merged_prs, merged_issues, _, _ = read_merge_records(repo_root)
    return not merged_prs and not merged_issues


# Written beside human_escapes.jsonl by a finished `escapes --reclassify --all-merged`.
ESCAPE_SWEEP_FILE = "escape_sweep.json"


def cmd_escapes(args: argparse.Namespace) -> int:
    repo_root, cfg, remote, gh_cli, _ = _runtime_context(args)
    escapes_path = _escapes_file_path(repo_root, args.escapes_file, ensure_dir=False)

    if (
        args.dry_run or args.offline or args.all_merged or args.leave_unhandled
    ) and not args.reclassify:
        raise SystemExit(
            "escapes: --dry-run, --offline, --all-merged and --leave-unhandled are only "
            "for use with --reclassify"
        )
    if args.leave_unhandled and not args.all_merged:
        raise SystemExit("escapes: --leave-unhandled is only for use with --all-merged")
    if args.all_merged and args.offline:
        raise SystemExit(
            "escapes: --all-merged reads pull requests from the code host and cannot run --offline"
        )
    if args.reclassify and (
        args.mark_distilled is not None or args.set_cause is not None or args.cause
    ):
        raise SystemExit(
            "escapes: --reclassify cannot be combined with --mark-distilled, --set-cause or --cause"
        )
    if args.mark_distilled is not None and args.set_cause is not None:
        raise SystemExit(
            "escapes: give --mark-distilled or --set-cause, not both "
            "(--mark-distilled takes --cause too)"
        )
    for flag, value in (("--mark-distilled", args.mark_distilled), ("--set-cause", args.set_cause)):
        if value is not None and int(value) <= 0:
            raise SystemExit(f"escapes: {flag} needs a pull request number above 0")
    if getattr(args, "reclassify", False):
        report = reclassify_escapes(
            repo_root,
            cfg,
            remote,
            gh_cli,
            escapes_path,
            dry_run=bool(args.dry_run),
            offline=bool(args.offline),
            all_merged=bool(args.all_merged),
            leave_unhandled=bool(args.leave_unhandled),
        )
        # A real run that could not read every pull request has saved what it could. It
        # ends with a failure code so that the caller runs it again to finish the job.
        unfinished = bool(report.get("unreadable_prs")) and not report["dry_run"]
        if args.json:
            print(json.dumps(report, indent=2))
            return 3 if unfinished else 0
        for rec in report["records"]:
            if rec["changed"]:
                print(
                    f"PR #{rec['pr']}: {rec['before']} -> {rec['after']} ({rec['rule']})"
                    f" [from the {rec['basis']}]"
                )
            else:
                print(f"PR #{rec['pr']}: {rec['after']} ({rec['rule']}), unchanged")
        # A dry run saves nothing, so it says what would be added and what would change.
        dry = bool(report["dry_run"])
        for rec in report.get("added") or []:
            lead = "Would be added by the sweep" if dry else "Added by the sweep"
            print(f"{lead}: PR #{rec['pr']}: {rec['after']} ({rec['rule']})")
        if report.get("added"):
            how = "left to be handled" if args.leave_unhandled else "marked as already handled"
            count = len(report["added"])
            noun = "record" if count == 1 else "records"
            verb = "would be added" if dry else "added"
            print(f"{count} {noun} {verb} by the sweep and {how}.")
        if report.get("unreadable_prs"):
            print(
                "Could not be read from the code host: "
                + ", ".join(f"#{n}" for n in report["unreadable_prs"])
                + ". They were not swept; a stored record among them was judged from what it holds."
            )
            if report.get("gave_up"):
                print(
                    f"The code host did not answer for {ESCAPE_GIVE_UP_AFTER} pull requests in "
                    "a row, so reading stopped there and the rest were not asked for."
                )
            if unfinished:
                print(
                    "What could be classified was saved. Run the command again to finish: "
                    "each run only adds or re-checks what is missing."
                )
        if report.get("missing_prs"):
            print(
                "No longer on the code host: "
                + ", ".join(f"#{n}" for n in report["missing_prs"])
                + ". Nothing to sweep there; a stored record among them was judged "
                "from what it holds."
            )
        rate = report["rate"]
        stored = len(report["records"])
        noun = "stored record" if stored == 1 else "stored records"
        if dry:
            print(
                f"{report['changed']} of {stored} {noun} would change (dry run: nothing was saved)."
            )
        else:
            print(f"{report['changed']} of {stored} {noun} changed.")
        if report.get("sweep_recorded"):
            print(
                "Every merged pull request on record has been swept, so the Scorecard now "
                "shows the escape rate."
            )
        if report.get("backup"):
            print(f"The file as it was before this save is kept as {report['backup']}")
        if report["unreadable_lines"]:
            print(
                f"{report['unreadable_lines']} lines could not be read and were left as they are."
            )
        if rate["merged_prs"]:
            print(
                f"Human escapes: {rate['escapes']} of {rate['merged_prs']} merged PRs "
                f"({rate['rate_pct']}%)"
            )
        else:
            print(f"Human escapes: {rate['escapes']} (no merged PRs on record, so no rate)")
        if rate["escapes_not_merged"]:
            one = rate["escapes_not_merged"] == 1
            print(
                f"{rate['escapes_not_merged']} more on "
                f"{'a pull request' if one else 'pull requests'} with no merge on record "
                "(not in the rate)."
            )
        print(
            f"Follow-ups after an approval: {rate['follow_ups']} (not in the rate). "
            f"Not escapes: {rate['not_escapes']}."
        )
        return 3 if unfinished else 0

    if args.cause and args.mark_distilled is None and args.set_cause is None:
        raise SystemExit("escapes: --cause is for use with --mark-distilled or --set-cause")
    if args.set_cause is not None and not args.cause:
        raise SystemExit("escapes: --set-cause needs --cause code or --cause process")
    if args.mark_distilled is not None or args.set_cause is not None:
        marking = args.mark_distilled is not None
        target_pr = int(args.mark_distilled if marking else args.set_cause)
        if not escapes_path.is_file():
            payload = {"updated": False, "pr": target_pr, "escape": None}
            if args.json:
                print(json.dumps(payload, indent=2))
            else:
                print(f"No human_escapes.jsonl found for PR #{target_pr}.")
            return 0

        matched: dict[str, Any] | None = None
        now_iso = _utc_now().strftime("%Y-%m-%dT%H:%M:%SZ")
        with escapes_path.open("r+", encoding="utf-8") as fh:
            fcntl.flock(fh.fileno(), fcntl.LOCK_EX)
            try:
                # Only the matching record is rewritten; every other line, readable or
                # not, is written back as it was.
                out_lines: list[str] = []
                for ln in fh.read().splitlines():
                    try:
                        obj = json.loads(ln) if ln.strip() else None
                    except json.JSONDecodeError:
                        obj = None
                    same_repo = isinstance(obj, dict) and (
                        not remote.repo_slug
                        or not obj.get("repo_slug")
                        or obj.get("repo_slug") == remote.repo_slug
                    )
                    if (
                        isinstance(obj, dict)
                        and same_repo
                        and _int_or_zero(obj.get("pr")) == target_pr
                    ):
                        if marking:
                            obj["distilled"] = True
                            obj["distilled_at"] = now_iso
                        if args.cause:
                            # Whether the escape was about the code or about the process
                            # (wrong base branch, a stacked pull request, a merge conflict).
                            obj["cause"] = args.cause
                        matched = obj
                        out_lines.append(json.dumps(obj))
                    else:
                        out_lines.append(ln)
                if matched is not None:
                    fh.seek(0)
                    fh.truncate()
                    fh.write("".join(f"{ln}\n" for ln in out_lines))
                    fh.flush()
            finally:
                fcntl.flock(fh.fileno(), fcntl.LOCK_UN)

        payload = {"updated": matched is not None, "pr": target_pr, "escape": matched}
        if args.json:
            print(json.dumps(payload, indent=2))
        elif matched is not None and marking:
            cause_note = f" Cause: {args.cause}." if args.cause else ""
            print(f"Marked human escape on PR #{target_pr} as distilled.{cause_note}")
        elif matched is not None:
            print(f"Set the cause of the human escape on PR #{target_pr} to {args.cause}.")
        else:
            print(f"No captured escape found for PR #{target_pr}.")
        return 0

    rows_out: list[dict[str, Any]] = []
    if escapes_path.is_file():
        for ln in escapes_path.read_text(encoding="utf-8").splitlines():
            if not ln.strip():
                continue
            try:
                obj = json.loads(ln)
            except json.JSONDecodeError:
                continue
            if (
                remote.repo_slug
                and obj.get("repo_slug")
                and obj.get("repo_slug") != remote.repo_slug
            ):
                continue
            if args.undistilled and obj.get("distilled"):
                continue
            rows_out.append(obj)

    if args.json:
        print(json.dumps(rows_out, indent=2))
    elif not rows_out:
        print("No matching human review escapes.")
    else:
        for r in rows_out:
            status = "distilled" if r.get("distilled") else "UNDISTILLED"
            print(
                f"PR #{r.get('pr')} (#{r.get('issue') or '-'}, {r.get('area') or 'unscoped'}) "
                f"[{r.get('classification') or 'not re-checked'}] "
                f"{'cause=' + str(r.get('cause')) + ' ' if r.get('cause') else ''}"
                f"[{status}] reviewers={r.get('human_reviewers', [])} "
                f"files={r.get('fix_files', [])}"
            )
    return 0


CI_FAILURE_CATEGORIES: tuple[str, ...] = (
    "TRANSIENT_INFRA",
    "LOCAL_CI_GAP",
    "REPEATABLE_PITFALL",
    "UNRELATED_REPO_BUG",
)
CI_RESOLUTION_KINDS: tuple[str, ...] = ("pitfall", "gate_check", "issue", "transient")

_TRANSIENT_CI_LOG_RE = re.compile(
    r"(?:ETIMEDOUT|ECONNRESET|EAI_AGAIN|502 Bad Gateway|503 Service Unavailable"
    r"|TLS handshake timeout|runner lost communication|Connection timed out"
    r"|Temporary failure in name resolution)",
    re.IGNORECASE,
)
_LOCAL_GAP_CI_RE = re.compile(
    r"(?:gitleaks|leaks found|secret scan|hygiene|ruff|mypy|typecheck|eslint"
    r"|hadolint|terraform\s+(?:fmt|validate)|catalog\s+validate|verify-views|semgrep)",
    re.IGNORECASE,
)
_FAILED_TEST_ID_RE = re.compile(r"\bFAILED\s+([^\s:]+\.(?:py|ts|tsx|js|mjs))(?:::([A-Za-z0-9_]+))?")


def _gate_receipts_file_path(repo_root: Path, *, ensure_dir: bool = True) -> Path:
    if ensure_dir:
        return _runtime_dir_path(repo_root) / "gate_receipts.jsonl"
    return (repo_root / DEFAULT_RUNTIME_REL / "gate_receipts.jsonl").resolve()


def _read_gate_receipt_map(repo_root: Path) -> dict[str, dict[str, Any]]:
    p = _gate_receipts_file_path(repo_root, ensure_dir=False)
    if not p.exists():
        return {}
    by_oid: dict[str, dict[str, Any]] = {}
    for ln in p.read_text(encoding="utf-8", errors="replace").splitlines():
        if not ln.strip():
            continue
        try:
            row = json.loads(ln)
        except json.JSONDecodeError:
            continue
        oid = str(row.get("head_oid") or "").strip()
        if row.get("passed") is True and oid:
            raw_files = row.get("changed_files")
            changed_files = [str(f) for f in raw_files if f] if isinstance(raw_files, list) else []
            raw_issue = row.get("issue")
            issue_num = int(raw_issue) if str(raw_issue or "").isdigit() else None
            by_oid[oid] = {
                "passed": True,
                "ts": str(row.get("ts") or ""),
                "issue": issue_num,
                "duration_seconds": round(float(row.get("duration_seconds") or 0.0), 2),
                "gate_cmd_seconds": round(float(row.get("gate_cmd_seconds") or 0.0), 2),
                "path_gates_seconds": round(float(row.get("path_gates_seconds") or 0.0), 2),
                "scoped_gate_pattern": row.get("scoped_gate_pattern"),
                "changed_files": changed_files,
            }
    return by_oid


def _read_verified_gate_shas(repo_root: Path) -> set[str]:
    return set(_read_gate_receipt_map(repo_root).keys())


def _is_worktree_clean_for_receipt(target_wt: Path) -> bool:
    st = subprocess.run(
        ["git", "-C", str(target_wt), "status", "--porcelain"],
        capture_output=True,
        text=True,
    )
    if st.returncode != 0:
        return False
    for ln in st.stdout.splitlines():
        if len(ln) < 4:
            continue
        raw_path = ln[3:].strip()
        candidates = [p.strip().strip('"') for p in raw_path.split(" -> ")]
        for cand in candidates:
            norm = cand.rstrip("/")
            if (
                norm
                and norm != ".agents/coordinator"
                and not norm.startswith(".agents/coordinator/")
            ):
                return False
    return True


def _ci_failures_file_path(
    repo_root: Path, explicit_path: str | None = None, *, ensure_dir: bool = True
) -> Path:
    if explicit_path:
        p = Path(explicit_path).expanduser().resolve()
        if ensure_dir:
            p.parent.mkdir(parents=True, exist_ok=True)
        return p
    if ensure_dir:
        return _runtime_dir_path(repo_root) / "ci_failures.jsonl"
    return (repo_root / DEFAULT_RUNTIME_REL / "ci_failures.jsonl").resolve()


def _read_existing_ci_failure_ids(repo_root: Path, repo_slug: str) -> set[str]:
    ci_path = _ci_failures_file_path(repo_root, None, ensure_dir=False)
    if not ci_path.exists():
        return set()
    seen: set[str] = set()
    for ln in ci_path.read_text(encoding="utf-8", errors="replace").splitlines():
        if not ln.strip():
            continue
        try:
            row = json.loads(ln)
        except json.JSONDecodeError:
            continue
        if repo_slug and row.get("repo_slug") and row.get("repo_slug") != repo_slug:
            continue
        rid = str(row.get("id") or "").strip()
        if rid:
            seen.add(rid)
    return seen


def _is_failing_deduped_check_context(chk: dict[str, Any]) -> bool:
    kind, _ = _check_context_kind_and_name(chk)
    if (
        kind == "CheckRun"
        and "status" in chk
        and str(chk.get("status") or "").upper() != "COMPLETED"
    ):
        return False
    concl = str(chk.get("conclusion") or chk.get("state") or "").upper()
    return concl in {"FAILURE", "TIMED_OUT", "STARTUP_FAILURE", "ERROR"}


def _fetch_pr_ci_failure_details(
    remote: RemoteRepoInfo, pr_num: int, *, gh_cli: str
) -> tuple[dict[str, Any], dict[str, str]]:
    pr_raw = subprocess.run(
        [
            gh_cli,
            "pr",
            "view",
            str(pr_num),
            "-R",
            remote.gh_repo_arg,
            "--json",
            "number,title,headRefName,headRefOid,statusCheckRollup,files,labels",
        ],
        capture_output=True,
        text=True,
        check=True,
    ).stdout
    node = json.loads(pr_raw)
    logs_by_check: dict[str, str] = {}
    seen_runs: dict[str, str] = {}
    for chk in deduplicate_check_contexts(node.get("statusCheckRollup") or []):
        if not _is_failing_deduped_check_context(chk):
            continue
        name = str(chk.get("name") or chk.get("context") or "ci-check")
        url = str(chk.get("detailsUrl") or chk.get("targetUrl") or "")
        run_match = re.search(r"/actions/runs/(\d+)", url)
        if not run_match:
            continue
        run_id = run_match.group(1)
        if run_id not in seen_runs:
            log_proc = subprocess.run(
                [gh_cli, "run", "view", run_id, "-R", remote.gh_repo_arg, "--log-failed"],
                capture_output=True,
                text=True,
                timeout=25,
            )
            tail_lines = (log_proc.stdout or "").splitlines()[-45:]
            seen_runs[run_id] = "\n".join(tail_lines)
        logs_by_check[name] = seen_runs[run_id]
    return node, logs_by_check


def _normalize_ci_signature(check_name: str, workflow_name: str, log_snippet: str) -> str:
    combined = f"{check_name}\n{log_snippet}"
    if re.search(r"gitleaks|leaks found", combined, re.IGNORECASE):
        return "secret-scan:gitleaks"
    t_match = _FAILED_TEST_ID_RE.search(log_snippet)
    if t_match:
        t_file = t_match.group(1)
        t_fn = t_match.group(2) or ""
        return f"test:{t_file}::{t_fn}" if t_fn else f"test:{t_file}"
    tr_match = _TRANSIENT_CI_LOG_RE.search(log_snippet)
    if tr_match:
        tok = re.sub(r"[^a-z0-9]+", "-", tr_match.group(0).lower()).strip("-")
        return f"infra:{tok}"
    wf_slug = re.sub(r"[^a-z0-9]+", "-", (workflow_name or "ci").lower()).strip("-")
    chk_slug = re.sub(r"\(\d+\)$", "", check_name.strip())
    chk_slug = re.sub(r"[^a-z0-9]+", "-", chk_slug.lower()).strip("-")
    return f"{wf_slug}:{chk_slug}"


def _classify_ci_failure(
    *,
    check_name: str,
    log_snippet: str,
    changed_files: list[str],
    prior_occurrences: int,
    explicit_category: str = "",
) -> tuple[str, str]:
    if explicit_category and explicit_category in CI_FAILURE_CATEGORIES:
        cat = explicit_category
    else:
        combined = f"{check_name}\n{log_snippet}"
        t_match = _FAILED_TEST_ID_RE.search(log_snippet)
        if _TRANSIENT_CI_LOG_RE.search(log_snippet):
            cat = "UNRELATED_REPO_BUG" if prior_occurrences >= 1 else "TRANSIENT_INFRA"
        elif _LOCAL_GAP_CI_RE.search(combined):
            cat = "LOCAL_CI_GAP"
        elif t_match:
            fail_path = t_match.group(1)
            fail_stem = Path(fail_path).stem.removeprefix("test_")
            touches_related = any(
                fail_path == cf or (fail_stem and fail_stem in Path(cf).stem)
                for cf in changed_files
            )
            cat = "REPEATABLE_PITFALL" if touches_related else "UNRELATED_REPO_BUG"
        elif prior_occurrences >= 1:
            cat = "UNRELATED_REPO_BUG"
        else:
            cat = "REPEATABLE_PITFALL"

    action_map = {
        "TRANSIENT_INFRA": "RERUN_ONCE",
        "LOCAL_CI_GAP": "ADD_GATE_OR_PITFALL",
        "REPEATABLE_PITFALL": "ADD_PITFALL",
        "UNRELATED_REPO_BUG": "FILE_ISSUE",
    }
    return cat, action_map[cat]


def _ingest_pr_ci_failures(
    repo_root: Path,
    remote: RemoteRepoInfo,
    pr_num: int,
    *,
    gh_cli: str,
    issue_num: int | None = None,
    explicit_category: str = "",
    ci_file: str | None = None,
) -> dict[str, Any]:
    pr_node, logs_by_check = _fetch_pr_ci_failure_details(remote, pr_num, gh_cli=gh_cli)
    head_oid = str(pr_node.get("headRefOid") or "")
    head_short = head_oid[:7]
    branch = str(pr_node.get("headRefName") or "")
    changed_files = [str(f.get("path")) for f in (pr_node.get("files") or []) if f.get("path")]
    labels = [str(lb.get("name")) for lb in (pr_node.get("labels") or []) if lb.get("name")]
    area_label = next((lb for lb in labels if lb.startswith("area:")), "area:global")

    resolved_issue = issue_num
    if resolved_issue is None:
        m_br = re.search(r"(?:^|/|-)(?P<num>\d+)(?:-|$)", branch)
        if m_br:
            resolved_issue = int(m_br.group("num"))

    failing_checks = [
        chk
        for chk in deduplicate_check_contexts(pr_node.get("statusCheckRollup") or [])
        if _is_failing_deduped_check_context(chk)
    ]

    ci_path = _ci_failures_file_path(repo_root, ci_file, ensure_dir=True)
    now_iso = _utc_now().strftime("%Y-%m-%dT%H:%M:%SZ")
    explicit_cat = str(explicit_category or "").upper()
    if explicit_cat == "AUTO":
        explicit_cat = ""

    recorded: list[dict[str, Any]] = []
    newly_added = 0

    with ci_path.open("a+", encoding="utf-8") as fh:
        fcntl.flock(fh.fileno(), fcntl.LOCK_EX)
        try:
            fh.seek(0)
            existing: list[dict[str, Any]] = []
            for ln in fh:
                if ln.strip():
                    try:
                        existing.append(json.loads(ln))
                    except json.JSONDecodeError:
                        continue

            for chk in failing_checks:
                chk_name = str(chk.get("name") or chk.get("context") or "ci-check")
                wf_name = str(chk.get("workflowName") or "ci")
                url = str(chk.get("detailsUrl") or chk.get("targetUrl") or "")
                chk_id_slug = re.sub(r"[^a-z0-9]+", "-", chk_name.lower()).strip("-")
                dedup_id = f"{pr_num}:{head_short}:{chk_id_slug}"

                dup = next(
                    (
                        row
                        for row in existing
                        if (not remote.repo_slug or row.get("repo_slug") == remote.repo_slug)
                        and row.get("id") == dedup_id
                    ),
                    None,
                )
                if dup is not None:
                    recorded.append(dup)
                    continue

                raw_log = logs_by_check.get(chk_name, "")
                clean_snip = "\n".join(raw_log.strip().splitlines()[-8:])[:600]
                sig = _normalize_ci_signature(chk_name, wf_name, raw_log)
                prior_count = sum(
                    1
                    for row in existing
                    if (not remote.repo_slug or row.get("repo_slug") == remote.repo_slug)
                    and row.get("signature") == sig
                )
                cat, rec_action = _classify_ci_failure(
                    check_name=chk_name,
                    log_snippet=raw_log,
                    changed_files=changed_files,
                    prior_occurrences=prior_count,
                    explicit_category=explicit_cat,
                )
                occurrences = prior_count + 1
                auto_resolved = bool(cat == "TRANSIENT_INFRA" and occurrences == 1)

                entry: dict[str, Any] = {
                    "id": dedup_id,
                    "recorded_at": now_iso,
                    "repo_slug": remote.repo_slug,
                    "pr": pr_num,
                    "issue": resolved_issue,
                    "area": area_label,
                    "branch": branch,
                    "head_oid": head_short,
                    "workflow": wf_name,
                    "check_name": chk_name,
                    "details_url": url,
                    "signature": sig,
                    "occurrences": occurrences,
                    "category": cat,
                    "recommended_action": rec_action,
                    "log_snippet": clean_snip,
                    "resolved": auto_resolved,
                    "resolution_kind": "transient" if auto_resolved else None,
                    "resolution_ref": (
                        "single-occurrence transient infra" if auto_resolved else None
                    ),
                    "resolved_at": now_iso if auto_resolved else None,
                }
                existing.append(entry)
                recorded.append(entry)
                newly_added += 1

            if newly_added > 0:
                fh.seek(0)
                fh.truncate()
                for row in existing:
                    fh.write(json.dumps(row) + "\n")
                fh.flush()
        finally:
            fcntl.flock(fh.fileno(), fcntl.LOCK_UN)

    return {
        "pr": pr_num,
        "issue": resolved_issue,
        "head_oid": head_short,
        "newly_added": newly_added,
        "recorded": recorded,
    }


def cmd_record_ci_failure(args: argparse.Namespace) -> int:
    repo_root, _, remote, gh_cli, _ = _runtime_context(args)
    pr_num = int(args.pr)
    if pr_num <= 0:
        raise SystemExit("record-ci-failure requires --pr > 0")

    payload = _ingest_pr_ci_failures(
        repo_root,
        remote,
        pr_num,
        gh_cli=gh_cli,
        issue_num=int(args.issue) if args.issue else None,
        explicit_category=str(args.category or ""),
        ci_file=args.ci_file,
    )
    recorded = payload["recorded"]
    if args.json:
        print(json.dumps(payload, indent=2))
    else:
        for r in recorded:
            print(
                f"[CI {r['category']} · {r['occurrences']}x · {r['recommended_action']}] "
                f"PR #{r['pr']} ({r['check_name']}) sig={r['signature']}"
            )
    return 0


def cmd_ci_failures(args: argparse.Namespace) -> int:
    repo_root, _, remote, _, _ = _runtime_context(args)
    ci_path = _ci_failures_file_path(repo_root, args.ci_file, ensure_dir=False)

    if args.mark_resolved:
        target = str(args.mark_resolved).strip()
        res_kind = str(args.resolution_kind or "pitfall")
        res_ref = str(args.resolution_ref or "").strip()
        if not ci_path.is_file():
            payload = {"updated": False, "id": target, "record": None}
            if args.json:
                print(json.dumps(payload, indent=2))
            return 0

        matched: dict[str, Any] | None = None
        now_iso = _utc_now().strftime("%Y-%m-%dT%H:%M:%SZ")
        with ci_path.open("r+", encoding="utf-8") as fh:
            fcntl.flock(fh.fileno(), fcntl.LOCK_EX)
            try:
                rows: list[dict[str, Any]] = []
                for ln in fh:
                    if not ln.strip():
                        continue
                    try:
                        obj = json.loads(ln)
                    except json.JSONDecodeError:
                        continue
                    same_repo = (
                        not remote.repo_slug
                        or not obj.get("repo_slug")
                        or obj.get("repo_slug") == remote.repo_slug
                    )
                    matches_id_or_pr = str(obj.get("id")) == target or (
                        target.isdigit() and int(obj.get("pr") or 0) == int(target)
                    )
                    if same_repo and matches_id_or_pr:
                        obj["resolved"] = True
                        obj["resolution_kind"] = res_kind
                        obj["resolution_ref"] = res_ref
                        obj["resolved_at"] = now_iso
                        matched = obj
                    rows.append(obj)
                if matched is not None:
                    fh.seek(0)
                    fh.truncate()
                    for row in rows:
                        fh.write(json.dumps(row) + "\n")
                    fh.flush()
            finally:
                fcntl.flock(fh.fileno(), fcntl.LOCK_UN)

        out = {"updated": matched is not None, "id": target, "record": matched}
        if args.json:
            print(json.dumps(out, indent=2))
        elif matched is not None:
            print(f"Marked CI failure {matched['id']} resolved ({res_kind}: {res_ref}).")
        return 0

    rows_out: list[dict[str, Any]] = []
    if ci_path.is_file():
        for ln in ci_path.read_text(encoding="utf-8").splitlines():
            if not ln.strip():
                continue
            try:
                obj = json.loads(ln)
            except json.JSONDecodeError:
                continue
            if (
                remote.repo_slug
                and obj.get("repo_slug")
                and obj.get("repo_slug") != remote.repo_slug
            ):
                continue
            if args.undistilled and obj.get("resolved"):
                continue
            rows_out.append(obj)

    if args.json:
        print(json.dumps(rows_out, indent=2))
    elif not rows_out:
        print("No matching CI failure records.")
    else:
        for r in rows_out:
            st = "RESOLVED" if r.get("resolved") else "UNRESOLVED"
            print(
                f"[{st}] {r.get('id')} | {r.get('category')} ({r.get('occurrences')}x -> "
                f"{r.get('recommended_action')}) | sig={r.get('signature')}"
            )
    return 0


def filter_pitfalls_markdown(
    markdown_text: str,
    areas: list[str],
    *,
    include_all: bool = False,
) -> dict[str, Any]:
    """Return global/cross-cutting sections + sections/bullets matching requested area:* slugs."""
    requested_slugs = {_normalize_area_slug(a) for a in areas if _normalize_area_slug(a)} - {"all"}

    lines = markdown_text.splitlines()
    preamble: list[str] = []
    raw_sections: list[tuple[str, list[str]]] = []
    cur_heading: str | None = None
    cur_body: list[str] = []

    for ln in lines:
        if ln.startswith("## "):
            if cur_heading is not None:
                raw_sections.append((cur_heading, cur_body))
            cur_heading = ln
            cur_body = []
        else:
            if cur_heading is None:
                preamble.append(ln)
            else:
                cur_body.append(ln)
    if cur_heading is not None:
        raw_sections.append((cur_heading, cur_body))

    if include_all or not requested_slugs:
        return {
            "filtered": False,
            "sections_kept": len(raw_sections),
            "sections_total": len(raw_sections),
            "markdown": markdown_text,
        }

    kept_chunks: list[str] = []
    preamble_str = "\n".join(preamble).strip()
    if preamble_str:
        kept_chunks.append(preamble_str)

    sections_kept = 0
    for heading_line, body_lines in raw_sections:
        heading_tags = {
            _normalize_area_slug(m.group(1)) for m in AREA_TAG_RE.finditer(heading_line)
        }
        heading_clean = AREA_TAG_RE.sub("", heading_line[3:]).strip().lower()
        heading_words = re.sub(r"[^a-z0-9]+", " ", heading_clean).strip()

        section_is_global = "global" in heading_tags or (
            not heading_tags and any(hint in heading_clean for hint in GLOBAL_HEADING_HINTS)
        )
        section_matches_area = bool(heading_tags & requested_slugs)
        if not section_matches_area and not heading_tags:
            for slug in requested_slugs:
                phrase = slug.replace("-", " ")
                if phrase and re.search(rf"\b{re.escape(phrase)}\b", heading_words):
                    section_matches_area = True
                    break

        # Group body into bullet blocks (`- ` / `* `) or standalone prose lines
        blocks: list[tuple[bool, list[str]]] = []
        for bln in body_lines:
            stripped = bln.lstrip()
            if stripped.startswith("- ") or stripped.startswith("* "):
                blocks.append((True, [bln]))
            elif blocks and blocks[-1][0] and (bln.startswith("  ") or bln.startswith("\t")):
                blocks[-1][1].append(bln)
            elif stripped:
                blocks.append((False, [bln]))

        kept_block_lines: list[str] = []
        for is_bullet, blk_lines in blocks:
            blk_text = "\n".join(blk_lines)
            bullet_tags = (
                {_normalize_area_slug(m.group(1)) for m in AREA_TAG_RE.finditer(blk_text)}
                if is_bullet
                else set()
            )
            if bullet_tags:
                include_blk = "global" in bullet_tags or bool(bullet_tags & requested_slugs)
            else:
                include_blk = section_is_global or section_matches_area
            if include_blk:
                kept_block_lines.extend(blk_lines)

        if kept_block_lines:
            sections_kept += 1
            kept_chunks.append("\n".join([heading_line, *kept_block_lines]))

    out_md = ("\n\n".join(kept_chunks).rstrip() + "\n") if kept_chunks else ""
    return {
        "filtered": True,
        "sections_kept": sections_kept,
        "sections_total": len(raw_sections),
        "markdown": out_md,
    }


# ---------------------------------------------------------------------------
# Scorecard support: auto-detected human escapes, area inference, pitfalls budget,
# scoped-gate blind spots, and the `scorecard` command
# ---------------------------------------------------------------------------

GATE2_ORIGIN_BUCKETS = ("MOCK_DRIFT", "MISSING_AC", "WEAK_ASSERTION", "ASYMMETRY", "RACE_CLOCK")
AGENT_COMMENT_MARKER_RE = re.compile(
    r"(?-i:^ORIGIN:\s*[A-Z][A-Z_]+)"
    r"|^\s{0,3}#{1,6}\s*(?:Adversarial\s+Review|Test\s+Review|Fix\s+Round|Bot\s+PR\s+Assessment)",
    re.IGNORECASE | re.MULTILINE,
)
HUMAN_ACTION_PHRASE_RE = re.compile(
    r"\bchanges?\s+requested\b|\bneeds?\s+an?\s+update\b|\bbefore\s+merg(?:e|ing)\b|"
    r"\bplease\s+fix\b|\bmust\s+fix\b|\bblocking\b",
    re.IGNORECASE,
)
PITFALL_MAX_BULLETS = 35
PITFALL_MAX_BYTES = 12 * 1024
PITFALL_TARGET_BYTES = 10 * 1024


# What a human escape record is classified as. An escape is human review feedback, after
# the pull request was marked ready, that led to more work. A follow-up is a commit that
# came after an approval: it is recorded and kept out of the headline rate.
ESCAPE_CLASSIFIER_VERSION = 3
_ESCAPE_RANK = {"escape": 3, "follow_up": 2, "not_escape": 1}
_NEGATION_BEFORE_RE = re.compile(
    r"(?:\b(?:no|not|non|none|never|nothing|without|zero)\b|n't)(?:\W+\w+){0,4}\W*$",
    re.IGNORECASE,
)
_NEGATION_AFTER_RE = re.compile(r"\W*(?:none|nothing|no|n/a|0)\b", re.IGNORECASE)
_APPROVAL_OPENING_RE = re.compile(
    r"^(?:approved|approving|approve|lgtm|looks\s+good|ship\s+it)\b", re.IGNORECASE
)
_APPROVAL_CONDITION_RE = re.compile(
    r"\b(?:once|after|when|if|but|pending|except|until|unless|provided|however|though|"
    r"just|fix|needs?|should|must)\b",
    re.IGNORECASE,
)


def _asks_for_change(text: str) -> bool:
    """Action wording such as "please fix" or "blocking", unless it is negated.

    "non-blocking", "not blocking", "no changes requested", "nothing needs an update before
    merge" and "Blocking: none" say the opposite of the words they hold. A phrase is negated
    by a negating word shortly before it in the same clause, or by "none" right after it. A
    negating word elsewhere does not cancel a request: "the lock is not released, please
    fix" asks for a change. This is only a hint that a person is waiting for a change:
    wording alone never makes an escape.
    """
    for sentence in re.split(r"[.!?;\n]+", text):
        for m in HUMAN_ACTION_PHRASE_RE.finditer(sentence):
            clause = re.split(r"[,:(]|\s[-\u2013\u2014]\s", sentence[: m.start()])[-1]
            if _NEGATION_BEFORE_RE.search(clause):
                continue
            if _NEGATION_AFTER_RE.match(sentence[m.end() :]):
                continue
            return True
    return False


def _is_approval_text(body: str) -> bool:
    """An approval written as a comment: it opens with an approval word and asks for nothing.

    On a single-owner project the owner cannot approve their own pull request, so the
    approval arrives as a plain comment. "LGTM once the check is added", "Looks good, just
    fix the null check" and "LGTM. Please fix the typo before merging" are not approvals.
    """
    lines = [ln.strip() for ln in strip_quotes_and_code(body) if ln.strip()]
    first = re.sub(r"^[\W_]+", "", lines[0]) if lines else ""
    if not _APPROVAL_OPENING_RE.match(first):
        return False
    sentence = re.split(r"(?<=[.!?])\s", first, maxsplit=1)[0]
    if _APPROVAL_CONDITION_RE.search(sentence):
        return False
    return not _asks_for_change(" ".join(" ".join(lines).split()))


_READY_TO_MERGE_RE = re.compile(r"\bready\s+(?:to|for)\s+merge\b", re.IGNORECASE)
_READY_HELD_BACK_RE = re.compile(
    r"(?:\b(?:no|not|non|never|nearly|almost|isn't|hardly)\b|n't)(?:\W+\w+){0,3}\W*$",
    re.IGNORECASE,
)
_NO_CHANGE_NOTE_RE = re.compile(
    r"\b(?:no|without|zero)\s+(?:\w+\s+){0,2}"
    r"(?:changes?|corrections?|fix(?:es)?|nits?|comments?|notes?|edits?|updates?|concerns?)"
    r"(?:\s+(?:needed|required|requested|left))?\b",
    re.IGNORECASE,
)
_READY_QUALIFIER_RE = re.compile(
    r"\b(?:corrections?|changes?|fix(?:es|ed)?|nits?|tweaks?|edits?|updates?|comments?|"
    r"notes?|suggestions?|concerns?|with|after|once|when|if|but|except|pending|until|"
    r"unless|minus|modulo|one|two|three|few|small|minor|too|early|prematurely|yet|"
    r"wrongly|mistakenly)\b",
    re.IGNORECASE,
)
_NOTHING_TO_DO_RE = re.compile(r"\bnothing\s+(?:to|needs?|needed|left)\b[^.!?;]*", re.IGNORECASE)
# Wording under a "ready to merge" title that asks for work, checked sentence by sentence.
_READY_BODY_REQUEST_RE = re.compile(
    r"\bplease\b|\b(?:must|needs?|ha(?:s|ve)\s+to|ought\s+to)\b|"
    r"\bshould\s+(?:be\s+)?(?:fix|chang|add|remov|renam|updat|correct|handl|us|mov|drop)\w*|"
    r"\b(?:corrections?|nits?|typos?|todo)\b|"
    r"\bbefore\s+(?:merg\w+|this\s+(?:goes|lands))\b|\bfirst\W*$|"
    r"^\W*(?:fix|add|remove|rename|change|correct|update|replace|move|drop|revert|handle|"
    r"use|make|ensure|split|delete|restore)\b|"
    r"^\W*(?:check|test)\s+(?:the|that|this|these|those|an?|for|with|it|whether|if|how)\b",
    re.IGNORECASE,
)


# A code span opens and closes with backtick runs of the same length.
_INLINE_CODE_RE = re.compile(r"(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)")
# Prose inside what looks like a code span: a word, a question mark, then more words.
# Backticks that do not pair up as the writer meant must not hide a question.
_PROSE_QUESTION_IN_CODE_RE = re.compile(r"\w\?\s+\S")
_WEB_ADDRESS_RE = re.compile(r"(?:\bhttps?://|\bwww\.)[^\s<>]+", re.IGNORECASE)
# A "?" that opens a query string, "?source=" or "?page=2", has a name and "=" after it.
_QUESTION_MARK_RE = re.compile(r"\?(?![A-Za-z0-9_.\-\[\]%]*=)")


def _without_code_and_addresses(text: str) -> str:
    """The text with inline code and web addresses blanked out.

    Punctuation that closes the sentence after a web address is kept: in "did you open
    https://example.com/items?page=2?" the last "?" belongs to the sentence.
    """

    def keep_closing_punctuation(m: re.Match[str]) -> str:
        address = m.group(0)
        return " " + address[len(address.rstrip("?.,;:!)]}\"'*_")) :]

    def blank_code(m: re.Match[str]) -> str:
        return m.group(0) if _PROSE_QUESTION_IN_CODE_RE.search(m.group(2)) else " "

    return _WEB_ADDRESS_RE.sub(keep_closing_punctuation, _INLINE_CODE_RE.sub(blank_code, text))


def _asks_a_question(text: str) -> bool:
    """True when the text holds a "?" that a person wrote as a question mark.

    A "?" inside inline code, inside a web address, or at the start of a bare query string
    such as "?source=" is not a question.
    """
    return bool(_QUESTION_MARK_RE.search(_without_code_and_addresses(text)))


def _text_under_title_asks_for_work(body: str) -> bool:
    """True when the text under a review's first line asks for something to be done.

    Wider than `_asks_for_change`, and used only to hold back an approval read from a
    "ready to merge" title: "Please add a test", "Fix the typo first", "One small
    correction: ..." and "the empty cart case needs a test" all ask for work, and so does
    any question (see `_asks_a_question` for what counts as one). "Nothing to change" and
    "No nits" do not. A defect stated with none of these words is not caught.
    """
    lines = [ln.strip() for ln in strip_quotes_and_code(body) if ln.strip()]
    for line in lines[1:]:
        if _asks_a_question(line):
            # A question under the verdict waits for an answer or a change.
            return True
        for sentence in re.split(r"[.!;]+(?:\s|$)", line):
            cleaned = _NOTHING_TO_DO_RE.sub(" ", _NO_CHANGE_NOTE_RE.sub(" ", sentence)).strip()
            if cleaned and _READY_BODY_REQUEST_RE.search(cleaned):
                return True
    return False


def _title_says_ready_to_merge(body: str) -> bool:
    """The first line of a review says "ready to merge" and holds nothing back.

    An owner who reviews their own pull request cannot approve it formally, so the verdict
    is in the title of a plain comment review. "Not ready to merge", "Ready to merge once
    the test is added" and "Ready to merge, one small correction" are not approvals. Only
    the first line the reviewer wrote is read: the words further down do not make a title.
    A question ("Ready to merge?") and a complaint ("marked ready to merge too early") are
    not approvals either.
    """
    lines = [ln.strip() for ln in strip_quotes_and_code(body) if ln.strip()]
    if not lines:
        return False
    if _asks_a_question(lines[0]):
        return False
    # Every word of the title counts, also inside inline code or a web address: "`not`
    # ready to merge" and "ready to merge (`1 nit`)" are not approvals.
    title = lines[0]
    m = _READY_TO_MERGE_RE.search(title)
    if not m or _READY_HELD_BACK_RE.search(title[: m.start()]):
        return False
    if _APPROVAL_CONDITION_RE.search(title[: m.start()]):
        return False
    if re.search(r"\b(?:marked|flagged|called|yet)\b", title[: m.start()], re.IGNORECASE):
        return False
    tail = _NO_CHANGE_NOTE_RE.sub(" ", title[m.end() :])
    return not _READY_QUALIFIER_RE.search(tail) and not _APPROVAL_CONDITION_RE.search(tail)


def _is_worker_comment(body: str) -> bool:
    """A comment a worker wrote: a review verdict, a fix-round note or another marked note.

    Workers post under the owner's login on a single-owner project, so the login cannot
    tell them apart. The review verdict parser can: anything it reads as a review is a
    worker's.
    """
    if AGENT_COMMENT_MARKER_RE.search(body):
        return True
    # A status note opens with one of the plugin's own event words, such as
    # "TESTS_APPROVED @ abc1234" or "[#12] TAKEOVER PR #12".
    first = next((ln.strip() for ln in strip_quotes_and_code(body) if ln.strip()), "")
    word = re.match(r"(?:\[#?\d+\]\s*)?[\W_]*([A-Z][A-Z0-9_]+)\b", first)
    if word and word.group(1) in TRANSITION_EVENTS:
        # People do not type TESTS_APPROVED. They do start sentences with MERGED or BOUNCE:
        # a plain event word is a status note only when no sentence follows it.
        rest = first[word.end() :]
        if "_" in word.group(1) or len(re.findall(r"\b[a-z]{2,}\b", rest)) <= 1:
            return True
    try:
        return bool(parse_review_sections(body, "adversarial"))
    except Exception:  # noqa: BLE001 - a comment the parser cannot read is not a review
        return False


def workers_share_owner_login_setting(cfg: dict[str, Any]) -> bool | None:
    """The `workers_post_as_owner` setting: true, false, or None to decide per pull request."""
    value = cfg.get("workers_post_as_owner")
    return value if isinstance(value, bool) else None


def classify_escape_evidence(evidence: list[dict[str, Any]]) -> tuple[str, str]:
    """Decide from the facts about each human comment or review. Returns (class, rule).

    The rules, in order:
    1. a review that asks for changes is an escape;
    2. feedback that is not an approval, followed by a new commit that is not a merge of
       the base branch, is an escape;
    3. an approval is not an escape, and a commit after it is a follow-up.
    Wording alone decides nothing: a request with no commit after it has led to no work.
    """
    if any(str(e.get("state") or "") == "CHANGES_REQUESTED" for e in evidence):
        return "escape", "changes_requested"
    feedback = [e for e in evidence if not e.get("approval")]
    if any(e.get("followed_by_fix") for e in feedback):
        return "escape", "comment_then_commit"
    if any(e.get("approval") and e.get("followed_by_fix") for e in evidence):
        return "follow_up", "commit_after_approval"
    return "none", ""


def detect_post_ready_human_feedback(
    pr: dict[str, Any],
    *,
    author_login: str,
    owner_login: str,
    bot_logins: set[str],
    ready_at: datetime | None,
    head_committed_at: datetime | None,
    head_is_merge_sync: bool,
    commits: list[Any] | None = None,
    merged_at: datetime | None = None,
    workers_share_owner_login: bool | None = None,
    head_oid: str = "",
) -> dict[str, Any]:
    """Classify what people said on a pull request after it was marked ready.

    Workers and the owner can share one login. That is taken to be so when the pull request
    was opened under the owner's login, unless `workers_share_owner_login` says otherwise
    (the `workers_post_as_owner` setting). A plain comment from a shared login may be a
    worker's, so it is never feedback: the owner's feedback then counts only as a review
    with text or as the comment that opens an inline thread.

    Looks at reviews, comments and inline comments left after the Ready flip by a person:
    not a bot, not a worker (see `_is_worker_comment`), and not the pull request's author
    unless the author is the project owner. `commits` are the pull request's commits as
    `pr_commit_facts` gives them, or as (time, is a merge) pairs; when only the head commit
    is known, pass it as `head_committed_at` and `head_is_merge_sync`. The result's
    `classification` is "escape", "follow_up" or "none" (see `classify_escape_evidence`
    for the rules), and `detected` is true for an escape only.

    A following commit is a commit on the pull request's own line that is not a merge. A
    commit that came in by a merge, of the base branch or of the branch the pull request is
    stacked on, is not a fix to this pull request. Where it cannot be told how a commit
    came in, the commit counts, as it did before, and the evidence says it was not checked.
    """
    out: dict[str, Any] = {
        "detected": False,
        "reviewers": [],
        "comments": [],
        "detection": "",
        "classification": "none",
        "rule": "",
        "evidence": [],
        "pending_request": False,
        "review_at": "",
        "fix": {},
    }
    if ready_at is None:
        return out
    owner = owner_login.strip()
    shared_login = (
        bool(owner) and author_login == owner
        if workers_share_owner_login is None
        else bool(workers_share_owner_login)
    )
    commit_list: list[dict[str, Any]] = []
    for entry in commits or []:
        if isinstance(entry, dict):
            commit_list.append(entry)
        else:
            commit_list.append(
                {"oid": "", "at": entry[0], "is_merge": bool(entry[1]), "via_merge": None}
            )
    if not commit_list and head_committed_at is not None:
        commit_list = [
            {
                "oid": str(head_oid or ""),
                "at": head_committed_at,
                "is_merge": bool(head_is_merge_sync),
                "via_merge": None,
            }
        ]
    fix_commits = sorted(
        (
            c
            for c in commit_list
            if c.get("at") is not None
            and not c.get("is_merge")
            and c.get("via_merge") is not True
            and (merged_at is None or c["at"] <= merged_at)
        ),
        key=lambda c: c["at"],
    )

    candidates: list[tuple[str, str, str, str, datetime | None, str | None, int | None]] = []
    for rev in (pr.get("reviews") or {}).get("nodes") or []:
        candidates.append(
            (
                "review",
                str((rev.get("author") or {}).get("login") or ""),
                str(rev.get("state") or "").upper(),
                str(rev.get("body") or ""),
                parse_iso_timestamp(rev.get("submittedAt")),
                None,
                None,
            )
        )
    for cm in (pr.get("comments") or {}).get("nodes") or []:
        candidates.append(
            (
                "comment",
                str((cm.get("author") or {}).get("login") or ""),
                "",
                str(cm.get("body") or ""),
                parse_iso_timestamp(cm.get("createdAt")),
                None,
                None,
            )
        )
    for th in (pr.get("reviewThreads") or {}).get("nodes") or []:
        # Only the comment that opens an inline thread is feedback. Replies are discussion
        # of it: a reply under the owner's login in a thread a review bot opened is triage
        # of the bot's finding, not a person's review.
        for cm in (((th.get("comments") or {}).get("nodes")) or [])[:1]:
            candidates.append(
                (
                    "inline",
                    str((cm.get("author") or {}).get("login") or ""),
                    # The state of the review this note was sent with, when the code host
                    # told us. An inline note has no verdict of its own.
                    "WITH_" + str((cm.get("pullRequestReview") or {}).get("state") or "").upper(),
                    str(cm.get("body") or ""),
                    parse_iso_timestamp(cm.get("createdAt")),
                    th.get("path") if th.get("path") is not None else cm.get("path"),
                    th.get("line") if th.get("line") is not None else cm.get("line"),
                )
            )

    items: list[dict[str, Any]] = []
    for kind, login, state, body, when, path, line in candidates:
        text = " ".join(body.split())
        sent_with_approval = state == "WITH_APPROVED"
        if state.startswith("WITH_"):
            state = ""
        verdict_review = state in {"APPROVED", "CHANGES_REQUESTED"}
        if not login or when is None or when <= ready_at or (not text and not verdict_review):
            continue
        if merged_at is not None and when > merged_at:
            continue
        if shared_login and login == owner and kind == "comment":
            continue
        if _is_bot_login(login, bot_logins) or _is_worker_comment(body):
            continue
        # The PR author only counts when they are the configured repo owner (solo-owner mode).
        if login == author_login and login != owner:
            continue
        asks = _asks_for_change(text)
        approval_basis = ""
        if state == "APPROVED":
            approval_basis = "review state"
        elif sent_with_approval:
            approval_basis = "sent with an approval"
        elif state != "CHANGES_REQUESTED" and _is_approval_text(body):
            approval_basis = "wording"
        elif (
            # Only a review by the pull request's own author, who is the project owner:
            # the code host stores that review as a comment review whatever it says.
            kind == "review"
            and state != "CHANGES_REQUESTED"
            and bool(owner)
            and login == owner
            and login == author_login
            and not asks
            and _title_says_ready_to_merge(body)
            and not _text_under_title_asks_for_work(body)
        ):
            approval_basis = "title says ready to merge"
        approval = bool(approval_basis)
        items.append(
            {
                "kind": kind,
                "author": login,
                "state": state,
                "when": when,
                "approval": approval,
                "approval_basis": approval_basis,
                "asks_for_change": bool(not approval and asks),
                "text": text,
                "path": path,
                "line": line,
            }
        )
    items.sort(key=lambda it: it["when"])

    grace = timedelta(seconds=60)
    for it in items:
        # The first commit that answers this item, when there is one.
        if it["approval"]:
            answers = [c for c in fix_commits if c["at"] > it["when"]]
        else:
            # A commit answers this feedback unless the same person approved in between:
            # then the commit followed the approval, and notes sent with an approval
            # belong to it.
            answers = [
                c
                for c in fix_commits
                if c["at"] > it["when"]
                and not any(
                    a["approval"]
                    and a["author"] == it["author"]
                    and it["when"] - grace <= a["when"] <= c["at"]
                    for a in items
                )
            ]
        it["fix"] = answers[0] if answers else None
        it["followed_by_fix"] = bool(answers)

    evidence: list[dict[str, Any]] = []
    for it in items:
        entry: dict[str, Any] = {
            "kind": it["kind"],
            "author": it["author"],
            "state": it["state"],
            "at": it["when"].strftime("%Y-%m-%dT%H:%M:%SZ"),
            "approval": it["approval"],
            "approval_basis": it["approval_basis"],
            "asks_for_change": it["asks_for_change"],
            "followed_by_fix": it["followed_by_fix"],
        }
        if it["fix"] is not None:
            # The commit that followed, so the record can be checked without the code
            # host. `fix_commit_checked` is true when the commit is known to be on the
            # pull request's own line, and false when that could not be told.
            entry["fix_commit"] = str(it["fix"].get("oid") or "")
            entry["fix_commit_at"] = it["fix"]["at"].strftime("%Y-%m-%dT%H:%M:%SZ")
            entry["fix_commit_checked"] = it["fix"].get("via_merge") is False
        evidence.append(entry)
    classification, rule = classify_escape_evidence(evidence)
    out["evidence"] = evidence
    out["classification"] = classification
    out["rule"] = rule
    # A person asked for a change and no commit has answered yet. Shown on the open pull
    # request; it becomes an escape when the fix lands.
    out["pending_request"] = bool(
        classification == "none"
        and any(it["asks_for_change"] and not it["followed_by_fix"] for it in items)
    )
    # The review the answer rests on, for looking up what the agents had said before it.
    out["review_at"] = evidence[0]["at"] if evidence else ""
    out["fix"] = {}
    if classification == "none":
        return out
    if rule == "changes_requested":
        deciding = [it for it in items if it["state"] == "CHANGES_REQUESTED" or not it["approval"]]
    elif rule == "comment_then_commit":
        deciding = [it for it in items if not it["approval"] and it["followed_by_fix"]]
    else:
        deciding = [it for it in items if it["approval"] and it["followed_by_fix"]]
    # The review the answer rests on: the first request for changes, or the first item
    # that a commit answered.
    if rule == "changes_requested":
        resting_on = [it for it in items if it["state"] == "CHANGES_REQUESTED"]
    else:
        resting_on = deciding
    if resting_on:
        out["review_at"] = resting_on[0]["when"].strftime("%Y-%m-%dT%H:%M:%SZ")
    first_fixed = next((it for it in resting_on if it["fix"] is not None), None)
    if first_fixed is not None:
        out["fix"] = {
            "commit": str(first_fixed["fix"].get("oid") or ""),
            "at": first_fixed["fix"]["at"].strftime("%Y-%m-%dT%H:%M:%SZ"),
            "checked": first_fixed["fix"].get("via_merge") is False,
        }
    comments: list[dict[str, Any]] = []
    seen: set[tuple[str, str]] = set()
    for it in deciding:
        sig = (it["author"], it["text"][:200])
        if it["text"] and sig not in seen:
            seen.add(sig)
            comments.append(
                {
                    "author": it["author"],
                    "path": it["path"],
                    "line": it["line"],
                    "body": it["text"][:500],
                }
            )
    out.update(
        {
            "detected": classification == "escape",
            "reviewers": sorted({it["author"] for it in deciding}),
            "comments": comments,
            "detection": rule,
        }
    )
    return out


def auto_record_human_escape(
    repo_root: Path,
    repo_slug: str,
    *,
    pr_num: int,
    issue_num: int | None,
    title: str,
    area: str,
    head_oid: str,
    adv_lgtm_oid: str,
    reviewers: list[str],
    comments: list[dict[str, Any]],
    fix_files: list[str],
    detection: str,
    classification: str = "escape",
    rule: str = "",
    evidence: list[dict[str, Any]] | None = None,
    extras: dict[str, Any] | None = None,
) -> bool:
    """Add or extend the human_escapes.jsonl row for a PR. Returns True when the file changed.

    `extras` are the deciding commit and the agent approval before the review (see
    `escape_record_extras`); they are saved with the classification they belong to.

    A row's classification only ever rises: a pull request seen as an escape stays one when
    a later look, after the approval, would call the newest commit a follow-up.
    """
    escapes_path = _runtime_dir_path(repo_root) / "human_escapes.jsonl"
    now_iso = _utc_now().strftime("%Y-%m-%dT%H:%M:%SZ")
    with escapes_path.open("a+", encoding="utf-8") as fh:
        fcntl.flock(fh.fileno(), fcntl.LOCK_EX)
        try:
            fh.seek(0)
            # Every other line is written back as it was, readable or not.
            rows: list[str] = []
            prev: dict[str, Any] | None = None
            for ln in fh:
                if not ln.strip():
                    continue
                try:
                    obj = json.loads(ln)
                except json.JSONDecodeError:
                    obj = None
                if (
                    isinstance(obj, dict)
                    and (not obj.get("repo_slug") or obj.get("repo_slug") == repo_slug)
                    and _int_or_zero(obj.get("pr")) == pr_num
                ):
                    prev = obj
                else:
                    rows.append(ln.rstrip("\n"))
            prev_comments = list((prev or {}).get("reviewer_comments") or [])
            known = {(str(c.get("author")), str(c.get("body"))[:200]) for c in prev_comments}
            new_comments = [
                c for c in comments if (str(c.get("author")), str(c.get("body"))[:200]) not in known
            ]
            merged_reviewers = sorted({*((prev or {}).get("human_reviewers") or []), *reviewers})
            prev_class = str((prev or {}).get("classification") or "")
            keep_prev = _ESCAPE_RANK.get(prev_class, 0) >= _ESCAPE_RANK.get(classification, 0)
            if (
                prev is not None
                and not new_comments
                and merged_reviewers == sorted(prev.get("human_reviewers") or [])
                and keep_prev
            ):
                return False
            record: dict[str, Any] = {
                **(prev or {}),
                "ts": (prev or {}).get("ts") or now_iso,
                "updated_at": now_iso,
                "repo_slug": repo_slug,
                "pr": pr_num,
                "issue": (prev or {}).get("issue") or issue_num,
                "title": title or str((prev or {}).get("title") or ""),
                "area": (prev or {}).get("area") or area,
                "dev_model": str((prev or {}).get("dev_model") or ""),
                "adv_model": str((prev or {}).get("adv_model") or ""),
                "human_reviewers": merged_reviewers,
                "adv_lgtm_oid": (prev or {}).get("adv_lgtm_oid") or adv_lgtm_oid,
                "merged_head_oid": head_oid,
                "reviewer_comments": [*prev_comments, *new_comments],
                "fix_files": sorted({*((prev or {}).get("fix_files") or []), *fix_files}),
                "distilled": bool((prev or {}).get("distilled", False)),
                "auto_detected": bool((prev or {}).get("auto_detected", prev is None)),
                "detection": detection or str((prev or {}).get("detection") or ""),
                "classification": prev_class if keep_prev else classification,
                "rule": str((prev or {}).get("rule") or "") if keep_prev else rule,
                "classifier": ESCAPE_CLASSIFIER_VERSION,
                "evidence": (
                    list((prev or {}).get("evidence") or []) if keep_prev else list(evidence or [])
                ),
            }
            if not keep_prev:
                for key in ESCAPE_RECORD_EXTRAS:
                    record.pop(key, None)
                record.update(extras or {})
            rows.append(json.dumps(record))
            fh.seek(0)
            fh.truncate()
            for row in rows:
                fh.write(row + "\n")
            fh.flush()
            return True
        finally:
            fcntl.flock(fh.fileno(), fcntl.LOCK_UN)


_AREA_DIR_HINTS: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("docs", ("docs", "doc", "documentation")),
    ("infra", (".github", "infra", "terraform", "deploy", "ops", "ci", "k8s", "helm")),
    ("mobile", ("ios", "android", "mobile")),
    ("frontend", ("frontend", "web", "ui", "dashboard", "client", "components", "pages", "styles")),
    ("server", ("server", "backend", "api", "services", "worker", "workers", "db", "migrations")),
    ("tests", ("tests", "test", "e2e", "__tests__")),
)
_AREA_EXT_HINTS: dict[str, str] = {
    "md": "docs",
    "mdx": "docs",
    "rst": "docs",
    "tf": "infra",
    "tsx": "frontend",
    "jsx": "frontend",
    "css": "frontend",
    "scss": "frontend",
    "html": "frontend",
    "vue": "frontend",
    "svelte": "frontend",
    "swift": "mobile",
    "kt": "mobile",
    "py": "server",
    "go": "server",
    "rs": "server",
    "java": "server",
    "rb": "server",
    "sql": "server",
}
_AREA_TITLE_HINTS: tuple[tuple[str, str], ...] = (
    ("docs", r"\b(?:docs?|documentation|readme|guide|glossary)\b"),
    ("infra", r"\b(?:ci|deploy(?:ment)?|terraform|pipeline|workflow|docker)\b"),
    ("mobile", r"\b(?:ios|android|mobile)\b"),
    ("frontend", r"\b(?:ui|screen|button|page|layout|css|component|dashboard|theme)\b"),
    ("server", r"\b(?:api|endpoint|server|backend|database|migration|queue|worker)\b"),
)


def infer_area_slug(paths: list[str], title: str = "") -> str:
    """Guess a subsystem slug (docs, frontend, server, ...) from file paths, then the title."""
    votes: dict[str, int] = {}
    for raw in paths or []:
        norm = str(raw or "").strip().lower()
        while norm.startswith("./"):
            norm = norm[2:]
        if not norm:
            continue
        parts = norm.split("/")
        slug = ""
        for seg in parts[:-1]:
            hit = next((area for area, names in _AREA_DIR_HINTS if seg in names), "")
            if hit:
                slug = hit
            if slug and slug != "tests":
                break
        if not slug or slug == "tests":
            ext = parts[-1].rsplit(".", 1)[-1] if "." in parts[-1] else ""
            slug = _AREA_EXT_HINTS.get(ext, slug)
        if slug:
            votes[slug] = votes.get(slug, 0) + 1
    if votes:
        # Tests ride along with the code they cover, so they only win when alone.
        non_test = {k: v for k, v in votes.items() if k != "tests"}
        pool = non_test or votes
        return sorted(pool.items(), key=lambda kv: (-kv[1], kv[0]))[0][0]
    for area, pattern in _AREA_TITLE_HINTS:
        if re.search(pattern, title or "", re.IGNORECASE):
            return area
    return ""


def file_matches_area_slug(file_path: str, slug: str) -> bool:
    """Return True when slug is a folder segment of file_path or single-file inference matches."""
    clean_slug = str(slug or "").strip().lower()
    norm = str(file_path or "").strip().lower()
    while norm.startswith("./"):
        norm = norm[2:]
    if not norm or not clean_slug:
        return False
    parts = [p for p in norm.split("/") if p]
    if clean_slug in parts[:-1]:
        return True
    return infer_area_slug([norm], "") == clean_slug


def choose_area_label(labels: list[str], files: list[str]) -> str:
    """Pick one area:* label using changed-file matches, breaking ties lexicographically."""
    seen_lower: set[str] = set()
    candidates: list[str] = []
    for raw in labels or []:
        lbl = str(raw or "").strip()
        if not lbl.lower().startswith("area:"):
            continue
        key = lbl.lower()
        if key not in seen_lower:
            seen_lower.add(key)
            candidates.append(lbl)
    if not candidates:
        return ""
    if len(candidates) == 1:
        return candidates[0]
    unique_files: list[str] = []
    seen_files: set[str] = set()
    for raw_f in files or []:
        norm = str(raw_f or "").strip().lower()
        while norm.startswith("./"):
            norm = norm[2:]
        if norm and norm not in seen_files:
            seen_files.add(norm)
            unique_files.append(norm)

    def _score(lbl: str) -> tuple[int, str]:
        slug = lbl[5:].strip().lower()
        matches = sum(1 for f in unique_files if file_matches_area_slug(f, slug))
        return (-matches, lbl)

    return min(candidates, key=_score)


def audit_pitfalls_markdown(markdown_text: str) -> dict[str, Any]:
    """Size and tag health of review-pitfalls.md.

    Every bullet is prompt text that workers read, so the file has a budget: at most 35
    bullets and 12 KiB. Bullets need an [area:<slug>] tag (on the bullet or its heading) so
    `pitfalls --area` can leave out rules that do not apply to a ticket.
    """
    bullet_count = 0
    untagged = 0
    by_area: dict[str, int] = {}
    heading_tags: list[str] = []
    for line in (markdown_text or "").splitlines():
        if line.startswith("## "):
            heading_tags = [_normalize_area_slug(m.group(1)) for m in AREA_TAG_RE.finditer(line)]
            if not heading_tags:
                clean = line[3:].strip().lower()
                if any(hint in clean for hint in GLOBAL_HEADING_HINTS):
                    heading_tags = ["global"]
            continue
        if not re.match(r"^ ?[-*]\s+\S", line):
            continue
        bullet_count += 1
        tags = [
            _normalize_area_slug(m.group(1)) for m in AREA_TAG_RE.finditer(line)
        ] or heading_tags
        if not tags:
            untagged += 1
            by_area["untagged"] = by_area.get("untagged", 0) + 1
        for tag in tags:
            by_area[tag] = by_area.get(tag, 0) + 1
    byte_size = len((markdown_text or "").encode("utf-8"))
    bloated = bullet_count > PITFALL_MAX_BULLETS or byte_size > PITFALL_MAX_BYTES
    return {
        "bulletCount": bullet_count,
        "byteSize": byte_size,
        "approxTokens": byte_size // 4,
        "byAreaCounts": dict(sorted(by_area.items(), key=lambda kv: (-kv[1], kv[0]))),
        "untaggedBullets": untagged,
        "status": "bloated" if bloated else "healthy",
        "maxBullets": PITFALL_MAX_BULLETS,
        "maxBytes": PITFALL_MAX_BYTES,
        "targetBytes": PITFALL_TARGET_BYTES,
    }


PITFALL_RAW_NOTE_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(
        r"\b(?:ADV_LGTM|ADV_CHANGES_NEEDED|TESTS_APPROVED|TESTS_CHANGES_NEEDED|LGTM|CHANGES_REQUESTED)\b"
    ),
    re.compile(r"\bRound\s+\d+\b", re.IGNORECASE),
    re.compile(r"(?:^|\s)(?:\*\*)?B\d+(?:\*\*)?\s*[:.—)-]"),
    re.compile(r"\bBlocking\s+#?\d+\b", re.IGNORECASE),
    re.compile(r"\(\s*seen\s+in\s+PR\b", re.IGNORECASE),
    re.compile(r"\b(?:PR|pull\s+request)\s*#\d+\b", re.IGNORECASE),
    re.compile(r"#issuecomment-\d+|#discussion_r\d+|\[bot\]", re.IGNORECASE),
    re.compile(
        r"\b(?:please\s+fix|nits?:|looks\s+good|nice\s+progress|great\s+work|thanks\s+for|"
        r"addressed\s+in\s+[0-9a-f]{7}|(?:i|we)\s+found\s+that)\b",
        re.IGNORECASE,
    ),
    re.compile(r"@@\s+-\d+|Traceback \(most recent call last\)"),
)

PITFALL_CATCH_ALL_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(
        r"^(?:always\s+|never\s+)?(?:"
        r"be\s+careful\b|"
        r"check\s+(?:all|every|everything)\b|"
        r"verify\s+(?:all|everything)\b|"
        r"ensure\s+(?:all\s+|proper\s+)?(?:correctness|quality|everything)\b|"
        r"avoid\s+(?:all\s+)?(?:bugs|regressions|errors|mistakes|issues)\b|"
        r"follow\s+best\s+practices\b|"
        r"review\s+.*\bcarefully$|"
        r"handle\s+(?:all\s+)?(?:errors|edge\s+cases)\s*(?:properly|carefully|correctly)?$"
        r")",
        re.IGNORECASE,
    ),
)

PITFALL_GENERIC_WORDS: frozenset[str] = frozenset(
    {
        "a",
        "an",
        "the",
        "and",
        "or",
        "of",
        "in",
        "on",
        "to",
        "for",
        "with",
        "when",
        "while",
        "before",
        "after",
        "from",
        "by",
        "as",
        "at",
        "is",
        "are",
        "be",
        "do",
        "not",
        "dont",
        "all",
        "any",
        "every",
        "each",
        "more",
        "good",
        "better",
        "proper",
        "properly",
        "careful",
        "carefully",
        "thorough",
        "thoroughly",
        "correct",
        "correctly",
        "always",
        "never",
        "make",
        "sure",
        "ensure",
        "verify",
        "check",
        "test",
        "tests",
        "testing",
        "review",
        "handle",
        "avoid",
        "prevent",
        "watch",
        "out",
        "follow",
        "best",
        "practices",
        "quality",
        "correctness",
        "edge",
        "case",
        "cases",
        "bug",
        "bugs",
        "error",
        "errors",
        "issue",
        "issues",
        "regression",
        "regressions",
        "mistake",
        "mistakes",
        "code",
        "change",
        "changes",
        "changing",
        "edit",
        "editing",
        "touching",
        "modifying",
        "opening",
        "pr",
        "prs",
        "pull",
        "request",
        "requests",
        "area",
        "module",
        "files",
        "file",
    }
)


def _iter_stored_review_notes(repo_root: Path) -> Iterator[str]:
    """Yield stored review-note lines from runtime JSONL files for verbatim-copy detection."""
    runtime_dir = repo_root / DEFAULT_RUNTIME_REL
    if not runtime_dir.is_dir():
        return
    for fname in ("transitions.jsonl", "archive.jsonl"):
        fpath = runtime_dir / fname
        if not fpath.is_file():
            continue
        try:
            with fpath.open(encoding="utf-8", errors="replace") as fh:
                for raw in fh:
                    raw = raw.strip()
                    if not raw:
                        continue
                    try:
                        obj = json.loads(raw)
                    except json.JSONDecodeError:
                        continue
                    reason = str(obj.get("reason") or "").strip()
                    for ln in reason.splitlines():
                        ln = ln.strip()
                        if len(ln) >= 25:
                            yield ln
        except OSError:
            continue
    escapes_path = runtime_dir / "human_escapes.jsonl"
    if escapes_path.is_file():
        try:
            with escapes_path.open(encoding="utf-8", errors="replace") as fh:
                for raw in fh:
                    raw = raw.strip()
                    if not raw:
                        continue
                    try:
                        obj = json.loads(raw)
                    except json.JSONDecodeError:
                        continue
                    for field in ("reviewer_comments", "inline_threads"):
                        for cm in obj.get(field) or []:
                            if not isinstance(cm, dict):
                                continue
                            body = str(cm.get("body") or cm.get("line") or "").strip()
                            for ln in body.splitlines():
                                ln = ln.strip()
                                if len(ln) >= 25:
                                    yield ln
        except OSError:
            pass


def _strip_pitfall_prefix(text: str) -> tuple[str, str]:
    """Return (origin_tag, clean_body) from a candidate bullet line."""
    body = re.sub(r"^\s*[-*]\s+", "", text.strip())
    found_origin = ""
    origin_m = re.match(r"^\*\*\[([A-Za-z_]+)\]\*\*\s*", body)
    if origin_m:
        found_origin = origin_m.group(1).upper()
        body = body[origin_m.end() :].strip()
    body = re.sub(r"^\[area:[a-z0-9][a-z0-9_-]*\]\s*", "", body, flags=re.IGNORECASE).strip()
    return found_origin, body


def validate_pitfall_addition(
    raw_rule: str,
    raw_areas: list[str] | None,
    *,
    origin: str = "",
    repo_root: Path | None = None,
) -> dict[str, Any]:
    """Validate a single-line pitfall rule before touching review-pitfalls.md."""
    # One line only. Unicode line and paragraph separators and other control characters
    # would turn into real line breaks the next time the file is read and written.
    if len(raw_rule.splitlines()) > 1 or any(
        unicodedata.category(ch) in {"Cc", "Zl", "Zp"} for ch in raw_rule
    ):
        return {
            "ok": False,
            "reason": "multiline",
            "error": "Pitfall bullet must be a single line (newlines are not allowed).",
        }
    slugs: list[str] = []
    for raw_item in raw_areas or []:
        if len(str(raw_item).splitlines()) > 1:
            return {
                "ok": False,
                "reason": "invalid_area",
                "error": "--area must be one area slug on one line.",
            }
        for part in str(raw_item).split(","):
            norm = _normalize_area_slug(part)
            # The board shows an area it worked out from the changed files as
            # "inferred:<slug>", and work with no area as "repo-wide".
            if norm.startswith("inferred:"):
                norm = norm[len("inferred:") :]
            if norm in {"repo-wide", "repo"}:
                norm = "global"
            if not norm or norm in {"unscoped", "untagged"}:
                continue
            if not re.fullmatch(r"[a-z0-9][a-z0-9_-]*", norm):
                return {
                    "ok": False,
                    "reason": "invalid_area",
                    "error": (
                        f"--area {part.strip()!r} is not an area slug. Use letters, digits "
                        "and dashes, as in the ticket's area:<slug> label."
                    ),
                }
            if norm not in slugs:
                slugs.append(norm)
    if not slugs:
        return {
            "ok": False,
            "reason": "missing_area",
            "error": "Pass exactly one concrete --area <slug> when adding a pitfall bullet.",
        }
    if len(slugs) > 1:
        return {
            "ok": False,
            "reason": "multiple_areas",
            "error": "Pass a single --area <slug> per bullet so each rule belongs to one section.",
        }
    area_slug = slugs[0]

    parsed_origin, clean_body = _strip_pitfall_prefix(raw_rule)
    eff_origin = (origin or parsed_origin or "").strip().upper()
    if eff_origin and eff_origin not in BOUNCE_ORIGIN_BUCKETS:
        return {
            "ok": False,
            "reason": "invalid_origin",
            "error": f"--origin must be one of {', '.join(BOUNCE_ORIGIN_BUCKETS)}.",
        }
    if len(clean_body) < 15:
        return {
            "ok": False,
            "reason": "too_short",
            "error": "Pitfall bullet is too short to state a concrete checkable rule.",
        }
    if len(clean_body) > 240:
        return {
            "ok": False,
            "reason": "too_long",
            "error": (
                "Pitfall bullet exceeds 240 characters; keep each bullet to one concise sentence."
            ),
        }
    if clean_body.startswith("#"):
        return {
            "ok": False,
            "reason": "invalid_format",
            "error": "Pitfall bullet cannot start with a markdown heading marker ('#').",
        }

    for pat in PITFALL_RAW_NOTE_PATTERNS:
        if pat.search(clean_body):
            return {
                "ok": False,
                "reason": "raw_review_note",
                "error": (
                    "Refusing raw review-note text (PR numbers, round labels, or verdict prose). "
                    "Distill the general checkable rule in plain words."
                ),
            }

    if repo_root is not None:
        norm_candidate = " ".join(clean_body.lower().split())
        cand_tokens = set(re.findall(r"[a-z0-9_]{3,}", norm_candidate))
        for note_line in _iter_stored_review_notes(repo_root):
            norm_note = " ".join(note_line.lower().split())
            if len(norm_candidate) >= 25 and (
                norm_candidate in norm_note or norm_note in norm_candidate
            ):
                return {
                    "ok": False,
                    "reason": "raw_review_note",
                    "error": (
                        "Refusing verbatim copy of a stored review comment. "
                        "Rewrite the lesson as a concise general guardrail."
                    ),
                }
            if len(cand_tokens) >= 6:
                note_tokens = set(re.findall(r"[a-z0-9_]{3,}", norm_note))
                if note_tokens:
                    shared = len(cand_tokens & note_tokens)
                    if shared / len(cand_tokens) >= 0.85 and shared / len(note_tokens) >= 0.65:
                        return {
                            "ok": False,
                            "reason": "raw_review_note",
                            "error": (
                                "Refusing near-verbatim copy of a stored review comment. "
                                "Rewrite the lesson as a concise general guardrail."
                            ),
                        }

    for pat in PITFALL_CATCH_ALL_PATTERNS:
        if pat.search(clean_body):
            return {
                "ok": False,
                "reason": "catch_all",
                "error": (
                    "Refusing whole-area catch-all exhortation. Name the specific invariant, "
                    "input, or state transition to check."
                ),
            }
    area_parts = set(re.findall(r"[a-z0-9]+", area_slug.lower())) | {area_slug.lower()}
    substantive_tokens = [
        tok
        for tok in re.findall(r"[a-z0-9_]{3,}", clean_body.lower())
        if tok not in PITFALL_GENERIC_WORDS and tok not in area_parts and not tok.isdigit()
    ]
    if len(set(substantive_tokens)) < 3:
        return {
            "ok": False,
            "reason": "catch_all",
            "error": (
                "Refusing vague whole-area catch-all. Name the specific technical invariant "
                "instead of general advice."
            ),
        }

    bullet_line = f"- **[{eff_origin}]** {clean_body}" if eff_origin else f"- {clean_body}"
    return {
        "ok": True,
        "areaSlug": area_slug,
        "areaTag": f"[area:{area_slug}]",
        "origin": eff_origin,
        "cleanBody": clean_body,
        "bulletLine": bullet_line,
    }


def _insert_pitfall_bullet_markdown(
    existing_md: str, area_slug: str, clean_body: str, bullet_line: str
) -> tuple[str, bool]:
    """Insert `bullet_line` under `## [area:<slug>]` (or return `(existing_md, True)` if dup)."""
    section_tag = "[area:global] Repo-wide" if area_slug == "global" else f"[area:{area_slug}]"
    norm_target = " ".join(clean_body.lower().split())
    if not existing_md.strip():
        return f"# Review Pitfalls\n\n## {section_tag}\n\n{bullet_line}\n", False

    lines = existing_md.splitlines()
    sec_start: int | None = None
    sec_end = len(lines)
    for idx, ln in enumerate(lines):
        if not ln.startswith("## "):
            continue
        tags = [_normalize_area_slug(m.group(1)) for m in AREA_TAG_RE.finditer(ln)]
        if not tags and area_slug == "global":
            clean_h = ln[3:].strip().lower()
            if any(hint in clean_h for hint in GLOBAL_HEADING_HINTS):
                tags = ["global"]
        if sec_start is None:
            if area_slug in tags:
                sec_start = idx
        else:
            sec_end = idx
            break

    if sec_start is None:
        base = existing_md.rstrip()
        return f"{base}\n\n## {section_tag}\n\n{bullet_line}\n", False

    last_bullet_idx: int | None = None
    for idx in range(sec_start + 1, sec_end):
        ln = lines[idx]
        if re.match(r"^ ?[-*]\s+\S", ln):
            last_bullet_idx = idx
            _, existing_body = _strip_pitfall_prefix(ln)
            if " ".join(existing_body.lower().split()) == norm_target:
                return existing_md, True

    insert_at = (last_bullet_idx + 1) if last_bullet_idx is not None else (sec_start + 1)
    updated_lines = lines[:insert_at] + [bullet_line] + lines[insert_at:]
    return "\n".join(updated_lines) + "\n", False


def _cmd_pitfalls_add(args: argparse.Namespace, *, repo_root: Path, pitfalls_path: Path) -> int:
    def _emit_err(payload: dict[str, Any]) -> int:
        if args.json:
            print(json.dumps(payload, indent=2))
        else:
            print(payload.get("error", "Refused pitfall addition."), file=sys.stderr)
        return 2

    check = validate_pitfall_addition(
        str(args.add),
        args.area,
        origin=str(getattr(args, "origin", "") or ""),
        repo_root=repo_root,
    )
    if not check.get("ok"):
        return _emit_err(check)

    pitfalls_path.parent.mkdir(parents=True, exist_ok=True)
    lock_path = pitfalls_path.with_name(f"{pitfalls_path.name}.lock")
    with lock_path.open("a+", encoding="utf-8") as lock_fh:
        fcntl.flock(lock_fh.fileno(), fcntl.LOCK_EX)
        existing_md = pitfalls_path.read_text(encoding="utf-8") if pitfalls_path.is_file() else ""
        candidate_md, is_dup = _insert_pitfall_bullet_markdown(
            existing_md,
            check["areaSlug"],
            check["cleanBody"],
            check["bulletLine"],
        )
        post_health = audit_pitfalls_markdown(candidate_md)
        if post_health["status"] == "bloated":
            return _emit_err(
                {
                    "ok": False,
                    "reason": "over_budget",
                    "error": (
                        f"Refusing to exceed review-pitfalls.md budget after insertion: "
                        f"{post_health['bulletCount']}/{post_health['maxBullets']} bullets, "
                        f"{post_health['byteSize']}/{post_health['maxBytes']} bytes. "
                        "Compact or graduate old bullets first."
                    ),
                    **post_health,
                }
            )
        if not is_dup:
            with tempfile.NamedTemporaryFile(
                "w",
                encoding="utf-8",
                dir=str(pitfalls_path.parent),
                prefix=f".{pitfalls_path.name}.",
                suffix=".tmp",
                delete=False,
            ) as tf:
                tf.write(candidate_md)
                tf.flush()
                os.fsync(tf.fileno())
                tmp_name = tf.name
            os.replace(tmp_name, pitfalls_path)

    result = {
        "ok": True,
        "added": not is_dup,
        "duplicate": is_dup,
        "path": str(pitfalls_path),
        "area": f"area:{check['areaSlug']}" if check["areaSlug"] != "global" else "global",
        "bullet": check["bulletLine"],
        **post_health,
    }
    if args.json:
        print(json.dumps(result, indent=2))
    else:
        verb = "Already present in" if is_dup else "Added bullet to"
        print(
            f"{verb} {pitfalls_path.name} ({result['bulletCount']}/{result['maxBullets']} bullets, "
            f"{result['byteSize']}/{result['maxBytes']} bytes)."
        )
    return 0


OPERATOR_ACTION_REPORT_STATES = ("acknowledged", "done", "declined")


def _collect_merged_prs(repo_root: Path) -> list[int]:
    """Every merged pull request on record: MERGED events and merged board history rows.

    The list is stored when a fix is marked done. The Scorecard counts only pull requests
    that are not in it as merged after the fix, and sorts them by area itself.
    """
    runtime_dir = repo_root / DEFAULT_RUNTIME_REL
    merged_prs: set[int] = set()

    def _rows(path: Path) -> Iterator[dict[str, Any]]:
        if not path.is_file():
            return
        try:
            with path.open(encoding="utf-8", errors="replace") as fh:
                for raw in fh:
                    raw = raw.strip()
                    if not raw:
                        continue
                    try:
                        row = json.loads(raw)
                    except json.JSONDecodeError:
                        continue
                    if isinstance(row, dict):
                        yield row
        except OSError:
            return

    def _num(value: Any) -> int:
        try:
            return int(value or 0)
        except (TypeError, ValueError):
            return 0

    for fname in ("archive.jsonl", "transitions.jsonl"):
        for tr in _rows(runtime_dir / fname):
            if str(tr.get("event") or "").upper() == "MERGED" and _num(tr.get("pr")) > 0:
                merged_prs.add(_num(tr.get("pr")))
    for row in _rows(runtime_dir / "board_ledger.jsonl"):
        if not (row.get("merged") or _num(row.get("gate")) >= 6):
            continue
        pr_num = _num(row.get("prNumber"))
        if pr_num > 0:
            merged_prs.add(pr_num)
    return sorted(merged_prs)


def _board_action_measure(repo_root: Path, slot_id: str) -> float | None:
    """What a requested fix measures right now, as the board calculates it.

    None when the board code or Node.js is missing, the run fails, or there is nothing to
    measure yet.
    """
    board_main = SCRIPT_DIR.parents[2] / "sidecars" / "board" / "main.mjs"
    node_bin = shutil.which("node")
    if not node_bin or not board_main.is_file():
        return None
    cmd = [node_bin, str(board_main), "--scorecard", "--repo-dir", str(repo_root)]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=180, check=False)
        card = json.loads(proc.stdout) if proc.returncode == 0 else {}
    except (OSError, subprocess.TimeoutExpired, json.JSONDecodeError):
        return None
    measures = card.get("actionMeasures") if isinstance(card, dict) else None
    value = measures.get(slot_id) if isinstance(measures, dict) else None
    return float(value) if isinstance(value, (int, float)) and not isinstance(value, bool) else None


def cmd_operator_action(args: argparse.Namespace) -> int:
    """List or update Scorecard operator action outcomes in runtime/operator_state.json."""
    repo_root, _, _, _, _ = _runtime_context(args)
    state_path = (
        Path(args.state_file).expanduser().resolve()
        if getattr(args, "state_file", None)
        else (repo_root / DEFAULT_RUNTIME_REL / "operator_state.json")
    )

    def _fail(reason: str, message: str) -> int:
        if args.json:
            print(json.dumps({"ok": False, "reason": reason, "error": message}, indent=2))
        else:
            print(message, file=sys.stderr)
        return 2

    if getattr(args, "list_actions", False):
        if not state_path.is_file():
            payload = {"ok": True, "path": str(state_path), "actions": []}
            print(json.dumps(payload, indent=2) if args.json else "No recorded operator actions.")
            return 0
        try:
            parsed = json.loads(state_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            return _fail("unreadable_state", f"Could not read {state_path}: {exc}")
        raw_map = parsed.get("scorecardActions") if isinstance(parsed, dict) else {}
        items = [
            v
            for v in (raw_map.values() if isinstance(raw_map, dict) else [])
            if isinstance(v, dict)
        ]
        items.sort(
            key=lambda x: str(x.get("updatedAt") or x.get("requestedAt") or ""), reverse=True
        )
        if args.json:
            print(json.dumps({"ok": True, "path": str(state_path), "actions": items}, indent=2))
        elif not items:
            print("No recorded operator actions.")
        else:
            for item in items:
                extra = item.get("link") or item.get("reason") or ""
                suffix = f" -> {extra}" if extra else ""
                print(f"[{item.get('state', 'unknown')}] {item.get('id', '')}{suffix}")
        return 0

    target_state = str(getattr(args, "state", "") or "").strip()
    if target_state not in OPERATOR_ACTION_REPORT_STATES:
        return _fail(
            "missing_state",
            "Pass --list or --state <acknowledged|done|declined>.",
        )
    link_val = str(getattr(args, "link", "") or "").strip()
    reason_val = str(getattr(args, "reason", "") or "").strip()
    if target_state == "done" and not link_val:
        return _fail(
            "missing_link",
            "Reporting --state done requires --link <artifact-path-or-url>.",
        )
    if target_state == "declined" and not reason_val:
        return _fail(
            "missing_reason",
            "Reporting --state declined requires --reason <why>.",
        )

    # The measure is taken before the lock: the board code reads the same file.
    measured_now: float | None = None
    measure_slot = str(getattr(args, "action_id", "") or "").strip() or (
        f"{getattr(args, 'action_name', '')}::{getattr(args, 'item_key', '')}"
    )
    if (
        target_state == "done"
        and getattr(args, "baseline_value", None) is None
        and not getattr(args, "state_file", None)
    ):
        measured_now = _board_action_measure(repo_root, measure_slot)

    state_path.parent.mkdir(parents=True, exist_ok=True)
    lock_path = state_path.with_name(f"{state_path.name}.lock")
    with lock_path.open("a+", encoding="utf-8") as lock_fh:
        fcntl.flock(lock_fh.fileno(), fcntl.LOCK_EX)
        doc: dict[str, Any]
        if state_path.is_file():
            try:
                loaded = json.loads(state_path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError) as exc:
                return _fail("corrupt_state", f"Could not parse {state_path}: {exc}")
            if not isinstance(loaded, dict):
                return _fail("corrupt_state", f"{state_path} root must be a JSON object.")
            doc = dict(loaded)
        else:
            doc = {}

        for dict_field in (
            "pausedIssues",
            "dismissedEscalations",
            "promotedPitfalls",
            "scorecardActions",
        ):
            existing_sub = doc.get(dict_field)
            doc[dict_field] = dict(existing_sub) if isinstance(existing_sub, dict) else {}

        actions_map: dict[str, Any] = doc["scorecardActions"]
        raw_id = str(getattr(args, "action_id", "") or "").strip()
        raw_action = str(getattr(args, "action_name", "") or "").strip()
        raw_key = str(getattr(args, "item_key", "") or "").strip()

        slot_id = ""
        act_name = raw_action
        item_key = raw_key
        if raw_id:
            slot_id = raw_id
            if "::" in raw_id:
                head, tail = raw_id.split("::", 1)
                act_name = act_name or head
                item_key = item_key or tail
        elif raw_action and raw_key:
            slot_id = f"{raw_action}::{raw_key}"
        elif raw_key:
            matches = [
                sid
                for sid, rec in actions_map.items()
                if (isinstance(rec, dict) and str(rec.get("key") or "") == raw_key)
                or sid.endswith(f"::{raw_key}")
            ]
            if len(matches) == 1:
                slot_id = matches[0]
                if "::" in slot_id:
                    act_name, item_key = slot_id.split("::", 1)
            elif len(matches) > 1:
                return _fail(
                    "ambiguous_key",
                    f"Multiple actions match --key {raw_key!r}: {', '.join(matches)}. "
                    "Pass --id or --action.",
                )
            else:
                return _fail(
                    "missing_action",
                    f"No recorded action matches --key {raw_key!r}; "
                    "pass --id or both --action and --key.",
                )
        else:
            return _fail("missing_id", "Pass --id <action::key> or both --action and --key.")

        now_dt = datetime.now(UTC)
        now_iso = now_dt.strftime("%Y-%m-%dT%H:%M:%SZ")
        now_ms = int(now_dt.timestamp() * 1000)

        prev = actions_map.get(slot_id)
        entry: dict[str, Any] = dict(prev) if isinstance(prev, dict) else {}
        entry["id"] = slot_id
        entry["action"] = act_name or str(entry.get("action") or "")
        entry["key"] = item_key or str(entry.get("key") or "")
        if not entry.get("requestedAt"):
            entry["requestedAt"] = now_iso
        if not entry.get("requestedAtMs"):
            entry["requestedAtMs"] = now_ms
        if getattr(args, "area", None):
            norm_a = _normalize_area_slug(str(args.area))
            if norm_a:
                entry["area"] = "global" if norm_a == "global" else f"area:{norm_a}"
        entry["state"] = target_state
        entry["updatedAt"] = now_iso
        entry["updatedAtMs"] = now_ms

        if target_state == "acknowledged":
            entry["acknowledgedAt"] = now_iso
            if reason_val:
                entry["reason"] = reason_val
        elif target_state == "done":
            entry["completedAt"] = now_iso
            entry["link"] = link_val
            entry["declinedAt"] = ""
            if reason_val:
                entry["reason"] = reason_val
            baseline = dict(entry["baseline"]) if isinstance(entry.get("baseline"), dict) else {}
            eff_area = str(entry.get("area") or baseline.get("area") or "").strip()
            prior_prs = {
                int(p)
                for p in (baseline.get("mergedPrsAtApply") or [])
                if str(p).isdigit() and int(p) > 0
            }
            if getattr(args, "metric", ""):
                baseline["metric"] = str(args.metric).strip()
            if eff_area and not baseline.get("area"):
                baseline["area"] = eff_area
            # Only a fix with a named measure is checked later. The measure and the pull
            # requests merged so far are stored now, when the fix is applied.
            if baseline.get("metric"):
                if getattr(args, "baseline_value", None) is not None:
                    baseline["value"] = float(args.baseline_value)
                elif measured_now is not None and slot_id == measure_slot:
                    baseline["value"] = measured_now
                baseline["appliedAt"] = now_iso
                baseline["mergedPrsAtApply"] = sorted(
                    prior_prs | set(_collect_merged_prs(repo_root))
                )
                entry["baseline"] = baseline
        elif target_state == "declined":
            entry["declinedAt"] = now_iso
            entry["reason"] = reason_val
            entry["completedAt"] = ""
            entry["link"] = ""
            eff_key = entry["key"]
            for legacy_k in (eff_key, f"brief:{eff_key}", f"analyze:{eff_key}", slot_id):
                doc["promotedPitfalls"].pop(legacy_k, None)

        actions_map[slot_id] = entry
        with tempfile.NamedTemporaryFile(
            "w",
            encoding="utf-8",
            dir=str(state_path.parent),
            prefix=f".{state_path.name}.",
            suffix=".tmp",
            delete=False,
        ) as tf:
            json.dump(doc, tf, indent=2)
            tf.write("\n")
            tf.flush()
            os.fsync(tf.fileno())
            tmp_name = tf.name
        os.replace(tmp_name, state_path)

    out = {"ok": True, "path": str(state_path), "action": entry}
    if args.json:
        print(json.dumps(out, indent=2))
    else:
        detail = entry.get("link") or entry.get("reason") or ""
        suffix = f" ({detail})" if detail else ""
        print(f"Operator action {slot_id} -> {target_state}{suffix}")
    return 0


def _scoped_gate_prefixes(pattern_key: str) -> list[str]:
    """Literal directory prefixes governed by one scoped_gates key ("docs/**, web/**")."""
    out: list[str] = []
    for glob in str(pattern_key).split(","):
        literal = re.split(r"[*?\[]", glob.strip().lstrip("./"), maxsplit=1)[0].strip("/")
        if literal and literal not in out:
            out.append(literal)
    return out


def _prefix_reference_regex(prefix: str) -> re.Pattern[str]:
    """Match a path prefix written as a literal ("docs/x") or joined ("a" / "b", join("a", "b"))."""
    segs = [re.escape(s) for s in prefix.split("/") if s]
    quoted = [rf"[\"']{s}[\"']" for s in segs]
    joined = r"\s*(?:/|,)\s*".join(quoted)
    literal = rf"[\"'`](?:\./)?{'/'.join(segs)}(?:/|[\"'`])"
    if len(segs) == 1:
        joined = rf"(?:/|,|\()\s*{quoted[0]}\s*(?:/|,|\))"
    return re.compile(rf"(?:{literal})|(?:{joined})")


def find_scoped_gate_blind_spots(
    repo_root: Path, cfg: dict[str, Any], tracked_files: list[str] | None = None
) -> list[dict[str, Any]]:
    """Test files that read a path governed by a scoped gate whose command does not run them.

    A scoped gate replaces the full gate when every changed file matches its globs. If a
    test elsewhere in the repo reads those files (a contract test over docs or a config
    folder, say), the fast gate would skip the one test that the change can break.
    """
    scoped = cfg.get("scoped_gates")
    if not isinstance(scoped, dict) or not scoped:
        return []
    files = tracked_files if tracked_files is not None else _list_tracked_repo_files(repo_root)
    test_globs = _config_str_list(cfg, "test_file_globs") or list(
        DEFAULT_CONFIG.get("test_file_globs") or []
    )
    test_files = [f for f in files if matches_any_pattern(f, test_globs)]
    texts: dict[str, str] = {}
    spots: list[dict[str, Any]] = []
    for pattern_key, command in scoped.items():
        cmd = str(command or "")
        cmd_tokens = {tok.strip("\"'").lstrip("./").rstrip("/") for tok in cmd.split()}
        for prefix in _scoped_gate_prefixes(str(pattern_key)):
            ref_re = _prefix_reference_regex(prefix)
            for test_file in test_files:
                if test_file.startswith(prefix + "/"):
                    continue
                # The command already runs this test when it names the file or a folder above it.
                if any(
                    tok and (test_file == tok or test_file.startswith(tok + "/"))
                    for tok in cmd_tokens
                ):
                    continue
                if test_file not in texts:
                    try:
                        texts[test_file] = (repo_root / test_file).read_text(
                            encoding="utf-8", errors="replace"
                        )[:400_000]
                    except OSError:
                        texts[test_file] = ""
                match = ref_re.search(texts[test_file])
                if not match:
                    continue
                spots.append(
                    {
                        "pattern": str(pattern_key),
                        "prefix": prefix,
                        "command": cmd,
                        "test_file": test_file,
                        "reference": " ".join(match.group(0).split())[:80],
                        "fix": (
                            f'Extend scoped_gates["{pattern_key}"] so it also runs {test_file} '
                            f"(for example: {cmd} && <test runner> {test_file})."
                        ),
                    }
                )
    return spots


def cmd_label_areas(args: argparse.Namespace) -> int:
    """Propose (and with --apply, add) area:* labels for open issues that have none."""
    repo_root, cfg, remote, gh_cli, _ = _runtime_context(args)
    tracked = frozenset(_list_tracked_repo_files(repo_root))
    backlog_source = resolve_backlog_source(repo_root, cfg)
    issues: list[dict[str, Any]] = []
    if backlog_source == "local":
        for t in load_local_markdown_tickets(repo_root, cfg):
            issues.append(
                {
                    "number": t["number"],
                    "title": t.get("title") or "",
                    "body": t.get("body") or "",
                    "labels": list(t.get("labels") or []),
                }
            )
    elif backlog_source == "command":
        for t in load_command_tickets(repo_root, cfg):
            issues.append(
                {
                    "number": t["number"],
                    "title": t.get("title") or "",
                    "body": t.get("body") or "",
                    "labels": list(t.get("labels") or []),
                }
            )
    else:
        for page in range(1, 6):
            batch = gh_rest_json(
                gh_cli,
                f"repos/{remote.owner}/{remote.name}/issues?state=open&per_page=100&page={page}",
                host=remote.host,
            )
            if not isinstance(batch, list) or not batch:
                break
            for it in batch:
                if not isinstance(it, dict) or it.get("pull_request"):
                    continue
                issues.append(
                    {
                        "number": int(it.get("number") or 0),
                        "title": str(it.get("title") or ""),
                        "body": str(it.get("body") or ""),
                        "labels": [
                            str(lbl.get("name") if isinstance(lbl, dict) else lbl)
                            for lbl in (it.get("labels") or [])
                        ],
                    }
                )
            if len(batch) < 100:
                break

    proposals: list[dict[str, Any]] = []
    labeled = 0
    for iss in issues:
        if any(str(lbl).lower().startswith("area:") for lbl in iss["labels"]):
            labeled += 1
            continue
        text = f"{iss['title']}\n{iss['body']}"
        files = _extract_mentioned_files(text, tracked)
        code_files = split_code_and_reference_files(files, cfg, text=text)
        slug = infer_area_slug(code_files["code"] or code_files["docs"], iss["title"])
        proposals.append(
            {
                "number": iss["number"],
                "title": iss["title"],
                "proposed_label": f"area:{slug}" if slug else None,
                "basis": "files"
                if (code_files["code"] or code_files["docs"]) and slug
                else "title",
                "files": (code_files["code"] or code_files["docs"])[:8],
            }
        )

    can_apply = (
        bool(args.apply) and backlog_source == "github" and not bool(cfg.get("dry_run", False))
    )
    applied: list[int] = []
    errors: list[str] = []
    if can_apply:
        for label in sorted({p["proposed_label"] for p in proposals if p["proposed_label"]}):
            try:
                run_gh_cli(
                    gh_cli,
                    [
                        "label",
                        "create",
                        label,
                        "-R",
                        remote.gh_repo_arg,
                        "--force",
                        "--color",
                        "5319e7",
                    ],
                    retries=1,
                )
            except RuntimeError as exc:
                errors.append(f"{label}: {str(exc)[:120]}")
        for p in proposals:
            if not p["proposed_label"]:
                continue
            try:
                run_gh_cli(
                    gh_cli,
                    [
                        "issue",
                        "edit",
                        str(p["number"]),
                        "-R",
                        remote.gh_repo_arg,
                        "--add-label",
                        p["proposed_label"],
                    ],
                    retries=1,
                )
                applied.append(p["number"])
            except RuntimeError as exc:
                errors.append(f"#{p['number']}: {str(exc)[:120]}")

    total = len(issues)
    payload = {
        "open_issues": total,
        "already_labeled": labeled,
        "unlabeled": total - labeled,
        "unlabeled_pct": round(100 * (total - labeled) / total) if total else 0,
        "proposals": proposals,
        "applied": applied,
        "apply_requested": bool(args.apply),
        "apply_skipped_reason": (
            ""
            if can_apply or not args.apply
            else "dry_run is on"
            if cfg.get("dry_run")
            else f"backlog_source is {backlog_source}; add the labels in that tracker"
        ),
        "errors": errors,
    }
    if args.json:
        print(json.dumps(payload, indent=2))
    else:
        print(
            f"{payload['unlabeled']} of {total} open issues have no area:* label "
            f"({payload['unlabeled_pct']}%)."
        )
        for p in proposals:
            mark = "applied" if p["number"] in applied else "proposed"
            print(
                f"  #{p['number']:<5} {p['proposed_label'] or '(no guess)':<18} [{mark}] "
                f"{p['title'][:60]}"
            )
        if args.apply and payload["apply_skipped_reason"]:
            print(f"Not applied: {payload['apply_skipped_reason']}.")
    return 0


def data_warning_lines(warning: dict[str, Any]) -> list[str]:
    """One board warning or notice as lines of plain text.

    On the board a notice is one short line with the rest under a toggle. Here there is no
    toggle, so the details are printed too: a conversion this command did itself is not
    reported again by the board.
    """
    label = "Note" if warning.get("level") == "info" else "Warning"
    lines = [f"{label}: {warning.get('message')}"]
    if warning.get("details"):
        lines.append(f"  {warning['details']}")
    return lines


def cmd_scorecard(args: argparse.Namespace) -> int:
    """Print the same Scorecard the board shows, by running the board's own calculation.

    The board code reads the same files the board does: the history file and the operator
    state in the project's runtime folder. The default answer keeps every number and cuts
    the long lists to their first items; --full gives every item.
    """
    repo_root, cfg, _, _, _ = _runtime_context(args)
    board_main = SCRIPT_DIR.parents[2] / "sidecars" / "board" / "main.mjs"
    node_bin = shutil.which("node")
    problem = ""
    if not board_main.is_file():
        problem = (
            f"The board sidecar was not found at {board_main}. The scorecard command needs "
            "the full plugin checkout, not the skill folder alone."
        )
    elif not node_bin:
        problem = "Node.js was not found on PATH. The scorecard is calculated by the board sidecar."
    if problem:
        if args.json:
            print(json.dumps({"ok": False, "error": problem}, indent=2))
        else:
            print(problem, file=sys.stderr)
        return 2
    cmd = [
        str(node_bin),
        str(board_main),
        "--scorecard",
        "--repo-dir",
        str(repo_root),
        "--window",
        "last20" if str(args.window) == "last20" else "all",
    ]
    if getattr(args, "ledger_file", None):
        cmd += ["--ledger-file", str(Path(args.ledger_file).expanduser().resolve())]
    if getattr(args, "full", False):
        cmd.append("--full")
    # The scoped-gate blind-spot scan lives in this CLI; hand its result to the board code.
    spots_path = ""
    try:
        spots = find_scoped_gate_blind_spots(repo_root, cfg)
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as tf:
            json.dump(spots, tf)
            spots_path = tf.name
        cmd += ["--blind-spots-file", spots_path]
    except OSError:
        spots_path = ""
    try:
        # The first run after an upgrade may read a large history file from where older
        # versions kept it, once, so the limit is generous.
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=180, check=False)
    except subprocess.TimeoutExpired:
        problem = "The board sidecar did not answer within 180 seconds."
        if args.json:
            print(json.dumps({"ok": False, "error": problem}, indent=2))
        else:
            print(problem, file=sys.stderr)
        return 2
    finally:
        if spots_path:
            Path(spots_path).unlink(missing_ok=True)
    if proc.returncode != 0:
        msg = (proc.stderr or proc.stdout).strip()[:500]
        if args.json:
            print(json.dumps({"ok": False, "error": msg}, indent=2))
        else:
            print(msg, file=sys.stderr)
        return 2
    try:
        card = json.loads(proc.stdout)
    except json.JSONDecodeError:
        print(json.dumps({"ok": False, "error": "The board sidecar did not return JSON."}))
        return 2
    if args.json:
        print(json.dumps(card, indent=2))
        return 0
    # Runtime files that could not be read, were skipped or could not be saved. A number
    # built without them is never printed without saying so.
    for warning in card.get("dataWarnings") or []:
        for line in data_warning_lines(warning):
            print(line)
    kpis = card.get("kpis") or {}
    esc = kpis.get("humanEscapes") or {}
    work = kpis.get("workingMinutes") or {}
    paused = kpis.get("pausedOrOfflineMinutes") or {}

    def _pct_text(val: Any) -> str:
        return "—" if val is None else f"{val}%"

    print(
        f"Scorecard ({card.get('window')}, {kpis.get('trackedTickets', 0)} tickets): "
        f"clean first pass {_pct_text(kpis.get('cleanPassRatePct', 0))}, "
        f"bounce {_pct_text(kpis.get('bounceRatePct', 0))}, "
        + (
            "human escapes: no rate yet"
            if esc.get("ratePct") is None and "ratePct" in esc
            else f"human escapes {esc.get('ratePct', 0)}% "
            f"({esc.get('escapes', 0)} of {esc.get('mergedPrs', 0)} merged PRs)"
        )
    )
    if esc.get("rateReason"):
        print(esc["rateReason"])
    # Time figures are medians with their sample size, never bare averages. Time with no
    # sign of worker activity is counted apart as paused or offline.
    print(
        f"Working time per merged ticket: median {work.get('median', 0)}m, "
        f"p90 {work.get('p90', 0)}m (n={work.get('n', 0)}). "
        f"Paused or offline: median {paused.get('median', 0)}m, "
        f"p90 {paused.get('p90', 0)}m (n={paused.get('n', 0)})."
    )
    tokens = kpis.get("tokens") or {}
    if not tokens.get("known"):
        print("Token use: not known.")
    else:
        unc = tokens.get("uncached") or {}
        cache = tokens.get("cacheRead") or {}
        no_rec = int(tokens.get("noRecordCount") or 0)
        rec_units = int(tokens.get("recordedUnitCount") or unc.get("n") or 0)
        if rec_units == 0:
            no_rec_note = f" ({no_rec} no record)" if no_rec > 0 else ""
            print(f"Token use per merged unit: no record{no_rec_note}.")
            print("Token totals: no record.")
        else:
            no_rec_note = f"; {no_rec} no record" if no_rec > 0 else ""
            unc_med = int(round(unc.get("median") or 0))
            unc_p90 = int(round(unc.get("p90") or 0))
            cache_med = int(round(cache.get("median") or 0))
            cache_p90 = int(round(cache.get("p90") or 0))
            print(
                f"Token use per merged unit: median {unc_med:,} uncached "
                f"(p90 {unc_p90:,}), "
                f"median {cache_med:,} cache read "
                f"(p90 {cache_p90:,}, n={rec_units}{no_rec_note})."
            )
            tots = tokens.get("totals") or {}
            roles = tokens.get("byRole") or {}

            def _role_uncached_txt(role_key: str) -> str:
                r = roles.get(role_key) or {}
                if int(r.get("unitCount") or 0) <= 0:
                    return "no record"
                return f"{int(r.get('uncached_tokens') or 0):,}"

            print(
                f"Token totals: input {int(tots.get('input_tokens') or 0):,}, "
                f"output {int(tots.get('output_tokens') or 0):,}, "
                f"cache_read {int(tots.get('cache_read_tokens') or 0):,}, "
                f"uncached {int(tots.get('uncached_tokens') or 0):,} "
                f"(dev {_role_uncached_txt('developer')}, "
                f"test-rev {_role_uncached_txt('testReviewer')}, "
                f"adv-rev {_role_uncached_txt('codeReviewer')})."
            )
        coord_tok = tokens.get("coordinator")
        prmgr_tok = tokens.get("prMgr")
        coord_txt = (
            f"{int(coord_tok.get('uncached_tokens') or 0):,} uncached "
            f"({int(coord_tok.get('cache_read_tokens') or 0):,} cache read)"
            if coord_tok and coord_tok.get("known")
            else "no record"
        )
        prmgr_txt = (
            f"{int(prmgr_tok.get('uncached_tokens') or 0):,} uncached "
            f"({int(prmgr_tok.get('cache_read_tokens') or 0):,} cache read)"
            if prmgr_tok and prmgr_tok.get("known")
            else "no record"
        )
        print(f"Daemon tokens (apart, all time): coordinator {coord_txt}; pr-mgr {prmgr_txt}.")
    if esc.get("followUps"):
        print(f"Follow-ups after an approval: {esc.get('followUps')} (not in the escape rate).")
    if esc.get("unclassified"):
        print(
            f"{esc.get('unclassified')} escape records from an older version are not in the "
            "rate yet. Run: coord_cli.py escapes --reclassify"
        )
    forced = kpis.get("forcedReady") or {}
    forced_events = card.get("forcedReadyEvents") or []
    forced_prs = int(forced.get("forcedPrs") or 0)
    ready_prs = int(forced.get("readyPrs") or 0)
    forced_evt_count = int(forced.get("forcedEvents") or len(forced_events))
    min_merged = int(forced.get("minMergedPrs") or 5)
    unmatched_count = int(forced.get("unmatchedCount") or 0)
    unmatched_suffix = f"; {unmatched_count} could not be matched" if unmatched_count > 0 else ""
    if forced_prs == 0:
        print(f"Forced Ready checks: none (0 of {ready_prs} PRs marked Ready{unmatched_suffix}).")
    else:
        print(
            f"Forced Ready checks: {forced_prs} of {ready_prs} PRs marked Ready "
            f"({forced_evt_count} event(s){unmatched_suffix})."
        )

    def _ready_escape_text(grp: dict[str, Any] | None) -> str:
        g = grp or {}
        e_cnt = int(g.get("escapes") or 0)
        m_cnt = int(g.get("mergedPrs") or 0)
        rate_val = g.get("ratePct")
        if rate_val is not None:
            return f"{rate_val}% ({e_cnt} of {m_cnt} merged PRs)"
        if esc.get("ratePct") is None and "ratePct" in esc:
            return f"— ({e_cnt} of {m_cnt} merged PRs)"
        return f"— ({e_cnt} of {m_cnt} merged PRs; too few for rate, need {min_merged})"

    def _clean_scorecard_text(raw: Any) -> str:
        out_chars: list[str] = []
        for ch in str(raw or ""):
            if ch in ("\n", "\r", "\t"):
                out_chars.append(" ")
            elif unicodedata.category(ch) in {"Cc", "Cf", "Zl", "Zp"}:
                out_chars.append("?")
            else:
                out_chars.append(ch)
        return re.sub(r"\s+", " ", "".join(out_chars)).strip()

    no_ready = forced.get("noReadyRecord") or {}
    no_ready_merged = int(no_ready.get("mergedPrs") or 0)
    no_ready_note = (
        f"; no Ready record: {int(no_ready.get('escapes') or 0)} of {no_ready_merged} merged PRs"
        if no_ready_merged > 0
        else ""
    )
    print(
        f"Escapes by Ready check: forced {_ready_escape_text(forced.get('forcedEscapes'))}; "
        f"checked {_ready_escape_text(forced.get('checkedEscapes'))}{no_ready_note}."
    )
    for ev in forced_events:
        pr_num = int(ev.get("pr") or 0)
        iss_num = int(ev.get("issue") or 0)
        ref = f"PR #{pr_num}" if pr_num > 0 else f"#{iss_num}"
        ts_txt = _clean_scorecard_text(ev.get("ts")) or "—"
        reason_txt = _clean_scorecard_text(ev.get("reason"))
        print(f"  - {ref} ({ts_txt}): {reason_txt}")
    omitted_forced = int((card.get("omitted") or {}).get("forcedReadyEvents") or 0)
    if omitted_forced > 0:
        print(
            f"  … showing {len(forced_events)} of {forced_evt_count} forced events; "
            f"run with --full to list all {forced_evt_count}."
        )
    gate_order = kpis.get("gateOrder") or {}
    gate_order_violations = card.get("gateOrderViolations") or []
    checked_units = int(gate_order.get("checkedUnits") or 0)
    viol_units = int(gate_order.get("violationUnits") or len(gate_order_violations))
    no_rec_units = int(gate_order.get("noRecordUnits") or 0)
    no_rec_suffix = f"; {no_rec_units} no record" if no_rec_units > 0 else ""
    if viol_units == 0:
        print(f"Gate event order: none (0 of {checked_units} merged units{no_rec_suffix}).")
    else:
        print(f"Gate event order: {viol_units} of {checked_units} merged units{no_rec_suffix}.")
    for item in gate_order_violations:
        issues_list = [int(x) for x in (item.get("issues") or []) if int(x or 0) > 0]
        issues_txt = ", ".join(f"#{n}" for n in issues_list) if issues_list else "#0"
        pr_num = int(item.get("pr") or 0)
        pr_txt = f" (PR#{pr_num})" if pr_num > 0 else ""
        rules_txt = "; ".join(
            _clean_scorecard_text(r.get("label") or r.get("detail") or f"Rule {r.get('rule')}")
            for r in (item.get("failedRules") or [])
        )
        ev_names = item.get("eventNames") or [
            e.get("event") for e in (item.get("events") or []) if isinstance(e, dict)
        ]
        events_txt = " -> ".join(_clean_scorecard_text(n) for n in ev_names if n)
        print(f"  - {issues_txt}{pr_txt}: {rules_txt} | events: {events_txt}")
    omitted_order = int((card.get("omitted") or {}).get("gateOrderViolations") or 0)
    if omitted_order > 0:
        print(
            f"  … showing {len(gate_order_violations)} of {viol_units} out-of-order units; "
            f"run with --full to list all {viol_units}."
        )
    health = card.get("pitfallHealth") or {}
    if health:
        print(
            f"Pitfalls file: {health.get('bulletCount', 0)} bullets, "
            f"{health.get('byteSize', 0)} bytes -> {health.get('status', 'unknown')}"
        )
    for idx, item in enumerate(card.get("operatorBrief") or [], start=1):
        print(f"\n{idx}. [{item.get('tierLabel')}] {item.get('title')}")
        print(f"   Saw: {item.get('evidence')}")
        print(f"   Do: {item.get('action')}")
        print(f"   Impact: {item.get('impact')}")
        print(f"   Why not the alternative: {item.get('risk')}")
    return 0


def cmd_pitfalls(args: argparse.Namespace) -> int:
    repo_root, cfg, remote, gh_cli, _ = _runtime_context(args)
    pitfalls_path = resolve_pitfalls_path(repo_root, args.pitfalls_file)
    raw_md = pitfalls_path.read_text(encoding="utf-8") if pitfalls_path.is_file() else ""
    if getattr(args, "add", None) is not None:
        return _cmd_pitfalls_add(args, repo_root=repo_root, pitfalls_path=pitfalls_path)
    if not pitfalls_path.is_file():
        if getattr(args, "audit", False):
            missing = {"path": str(pitfalls_path), "exists": False, **audit_pitfalls_markdown("")}
            print(json.dumps(missing, indent=2) if args.json else "No review-pitfalls.md yet.")
            return 0
        payload = {
            "path": str(pitfalls_path),
            "exists": False,
            "issue": args.issue,
            "areas": [],
            "filtered": False,
            "sections_kept": 0,
            "sections_total": 0,
            "markdown": "",
        }
        if args.json:
            print(json.dumps(payload, indent=2))
        return 0

    if getattr(args, "audit", False):
        health = {"path": str(pitfalls_path), "exists": True, **audit_pitfalls_markdown(raw_md)}
        if args.json:
            print(json.dumps(health, indent=2))
        else:
            print(
                f"{pitfalls_path.name}: {health['bulletCount']} bullets "
                f"(budget {health['maxBullets']}), {health['byteSize']} bytes "
                f"(budget {health['maxBytes']}), {health['untaggedBullets']} without an "
                f"[area:*] tag -> {health['status']}"
            )
            for area, count in health["byAreaCounts"].items():
                print(f"  {area}: {count}")
        return 0
    area_list: list[str] = []
    for raw_item in args.area or []:
        for part in str(raw_item).split(","):
            norm = _normalize_area_slug(part)
            if norm:
                label = f"area:{norm}"
                if label not in area_list:
                    area_list.append(label)

    include_all = bool(args.all)
    if not include_all and not area_list and args.issue is not None:
        backlog_source = resolve_backlog_source(repo_root, cfg)
        if backlog_source in {"local", "command"}:
            try:
                tickets = (
                    load_local_markdown_tickets(repo_root, cfg)
                    if backlog_source == "local"
                    else load_command_tickets(repo_root, cfg)
                )
                match = next((t for t in tickets if t["number"] == int(args.issue)), None)
                for lname in (match or {}).get("labels") or []:
                    if str(lname).strip().lower().startswith("area:"):
                        norm = f"area:{_normalize_area_slug(str(lname))}"
                        if norm not in area_list:
                            area_list.append(norm)
                if not area_list:
                    include_all = True
            except Exception:
                include_all = True
        else:
            # 1. Reuse cached issue labels from gh_meta_cache.json when available (0 API calls).
            raw_labels_found: list[str] | None = None
            cached_issue = read_gh_meta_cache(repo_root).get("issues", {}).get(str(int(args.issue)))
            if isinstance(cached_issue, dict) and isinstance(cached_issue.get("labels"), list):
                raw_labels_found = [str(lbl or "").strip() for lbl in cached_issue["labels"]]

            # 2. Otherwise query GitHub REST directly (0 GraphQL points).
            if raw_labels_found is None:
                try:
                    rest_iss = gh_rest_json(
                        gh_cli,
                        f"repos/{remote.owner}/{remote.name}/issues/{int(args.issue)}",
                        host=remote.host,
                    )
                    if isinstance(rest_iss, dict) and isinstance(rest_iss.get("labels"), list):
                        raw_labels_found = [
                            str(lbl.get("name") if isinstance(lbl, dict) else lbl).strip()
                            for lbl in rest_iss["labels"]
                        ]
                except Exception:
                    raw_labels_found = None

            # 3. Only fall back to GraphQL if REST failed and GraphQL budget/cooldown is clear.
            if raw_labels_found is None:
                min_remaining = _resolve_graphql_min_remaining(cfg)
                budget_state = _probe_graphql_budget_if_needed(
                    repo_root,
                    remote,
                    gh_cli=gh_cli,
                    min_remaining=min_remaining,
                )
                if not budget_state["active"]:
                    try:
                        iss_resp = gql(
                            """
                            query($o:String!, $r:String!, $i:Int!) {
                              rateLimit { limit remaining resetAt }
                              repository(owner: $o, name: $r) {
                                issue(number: $i) {
                                  number
                                  labels(first: 25) { nodes { name } }
                                }
                              }
                            }
                            """,
                            gh_cli=gh_cli,
                            host=remote.host,
                            o=remote.owner,
                            r=remote.name,
                            i=int(args.issue),
                        )
                        _observe_graphql_rate_limit(
                            iss_resp,
                            host=remote.host,
                            repo_root=repo_root,
                            min_remaining=min_remaining,
                        )
                        iss_node = ((iss_resp.get("data") or {}).get("repository") or {}).get(
                            "issue"
                        ) or {}
                        raw_labels_found = [
                            str(lbl.get("name") or "").strip()
                            for lbl in ((iss_node.get("labels") or {}).get("nodes") or [])
                        ]
                    except RuntimeError as exc:
                        if isinstance(exc, GraphQLRateLimitError) or _is_graphql_rate_limit_error(
                            str(exc)
                        ):
                            _record_graphql_cooldown(repo_root, remote, gh_cli=gh_cli)
                        include_all = True
                    except (Exception, SystemExit):
                        include_all = True
                else:
                    include_all = True

            if raw_labels_found is not None:
                for lname in raw_labels_found:
                    if lname.lower().startswith("area:"):
                        norm = f"area:{_normalize_area_slug(lname)}"
                        if norm not in area_list:
                            area_list.append(norm)
                if not area_list:
                    include_all = True

    res = filter_pitfalls_markdown(raw_md, area_list, include_all=include_all)
    payload = {
        "path": str(pitfalls_path),
        "exists": True,
        "issue": args.issue,
        "areas": area_list,
        **res,
    }
    if args.json:
        print(json.dumps(payload, indent=2))
    else:
        print(res["markdown"], end="")
    return 0


def _clean_audit_text(raw: Any) -> str:
    out_chars: list[str] = []
    for ch in str(raw or ""):
        if ch in ("\n", "\r", "\t"):
            out_chars.append(" ")
        elif unicodedata.category(ch) in {"Cc", "Cf", "Zl", "Zp"}:
            out_chars.append("?")
        else:
            out_chars.append(ch)
    return re.sub(r"\s+", " ", "".join(out_chars)).strip()


def cmd_audit_project_data(args: argparse.Namespace) -> int:
    """List (and optionally remove with verified copies) saved data with no local evidence."""
    remove_mode = bool(getattr(args, "remove", False))
    raw_fp = getattr(args, "report_fingerprint", None)
    raw_marks = list(getattr(args, "remove_mark", None) or [])
    raw_lanes = list(getattr(args, "remove_lane", None) or [])

    def _fail_msg(message: str, *, file_path: str = "") -> int:
        if args.json:
            err_payload: dict[str, Any] = {
                "ok": False,
                "errors": [{"file": file_path, "message": message}],
            }
            if remove_mode:
                err_payload["copies"] = []
            print(json.dumps(err_payload, indent=2))
        else:
            print(_clean_audit_text(message) if remove_mode else message, file=sys.stderr)
        return 2

    if not remove_mode and (raw_fp is not None or raw_marks or raw_lanes):
        return _fail_msg(
            "audit-project-data: --report-fingerprint, --remove-mark, and --remove-lane "
            "require --remove."
        )

    clean_fp = ""
    if remove_mode:
        if raw_fp is None or not str(raw_fp).strip():
            return _fail_msg(
                "audit-project-data --remove requires --report-fingerprint <sha256> from "
                "the read-only audit run."
            )
        clean_fp = str(raw_fp).strip().lower()
        if not re.fullmatch(r"[0-9a-f]{64}", clean_fp):
            return _fail_msg(
                "audit-project-data --remove: --report-fingerprint must be a 64-character "
                "hex SHA-256 fingerprint from the read-only audit run."
            )

    raw_dir = getattr(args, "sub_repo_dir", None) or getattr(args, "repo_dir", None)
    if raw_dir is not None and not str(raw_dir).strip():
        return _fail_msg("audit-project-data: --repo-dir was given an empty folder name.")
    if raw_dir is not None:
        target_path = Path(str(raw_dir)).expanduser().resolve()
        if not target_path.is_dir():
            return _fail_msg(
                f"Target folder does not exist or is not a directory: {target_path}",
                file_path=str(target_path),
            )
        repo_root = discover_repo_root(target_path)
    else:
        repo_root = discover_repo_root()

    board_main = SCRIPT_DIR.parents[2] / "sidecars" / "board" / "main.mjs"
    node_bin = shutil.which("node")
    if not board_main.is_file():
        return _fail_msg(
            f"The board sidecar was not found at {board_main}. The audit-project-data command "
            "needs the full plugin checkout, not the skill folder alone."
        )
    if not node_bin:
        return _fail_msg(
            "Node.js was not found on PATH. The project data audit is run by the board sidecar."
        )

    env = dict(os.environ)
    explicit_cfg = getattr(args, "sub_config_file", None) or getattr(args, "config_file", None)
    if explicit_cfg is not None and str(explicit_cfg).strip():
        cfg_candidate = Path(str(explicit_cfg).strip()).expanduser().resolve()
        if not cfg_candidate.is_file():
            return _fail_msg(
                f"Coordinator config file not found: {cfg_candidate}",
                file_path=str(cfg_candidate),
            )
        env["COORDINATOR_CONFIG_PATH"] = str(cfg_candidate)

    cmd = [
        str(node_bin),
        str(board_main),
        "--audit-project-data",
        "--repo-dir",
        str(repo_root),
    ]
    if remove_mode:
        cmd += ["--remove", "--report-fingerprint", clean_fp]
        for mark in raw_marks:
            cmd += ["--remove-mark", str(mark)]
        for lane in raw_lanes:
            cmd += ["--remove-lane", str(lane)]

    def _invoke_node() -> tuple[int, str, str]:
        try:
            proc = subprocess.run(
                cmd, capture_output=True, text=True, timeout=60, env=env, check=False
            )
            return proc.returncode, proc.stdout, proc.stderr
        except subprocess.TimeoutExpired:
            return -1, "", "The board sidecar did not answer within 60 seconds."

    if remove_mode:
        op_lock_path = repo_root / DEFAULT_RUNTIME_REL / "operator_state.json.lock"
        tmp_lock_name = (
            "swarm-coord-audit-remove-"
            + hashlib.sha256(str(repo_root).encode("utf-8")).hexdigest()[:16]
            + ".lock"
        )
        tmp_lock_path = Path(tempfile.gettempdir()) / tmp_lock_name
        with tmp_lock_path.open("a+", encoding="utf-8") as tmp_fh:
            try:
                fcntl.flock(tmp_fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return _fail_msg(
                    "Another audit-project-data --remove run is active on this project."
                )
            try:
                if op_lock_path.exists():
                    with op_lock_path.open("r+", encoding="utf-8") as op_fh:
                        try:
                            fcntl.flock(op_fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                        except BlockingIOError:
                            return _fail_msg(
                                "Another command holds runtime/operator_state.json.lock; "
                                "try again when it finishes.",
                                file_path=str(op_lock_path),
                            )
                        try:
                            rc, stdout_txt, stderr_txt = _invoke_node()
                        finally:
                            fcntl.flock(op_fh.fileno(), fcntl.LOCK_UN)
                else:
                    rc, stdout_txt, stderr_txt = _invoke_node()
            finally:
                fcntl.flock(tmp_fh.fileno(), fcntl.LOCK_UN)
                with contextlib.suppress(OSError):
                    tmp_lock_path.unlink()
    else:
        rc, stdout_txt, stderr_txt = _invoke_node()

    if rc == -1:
        return _fail_msg(stderr_txt)

    report: dict[str, Any] | None = None
    if stdout_txt.strip().startswith("{"):
        with contextlib.suppress(json.JSONDecodeError):
            parsed = json.loads(stdout_txt)
            if isinstance(parsed, dict):
                report = parsed

    if report is None:
        if rc != 0:
            msg = (stderr_txt or stdout_txt).strip()[:500] or "The board sidecar failed."
            return _fail_msg(msg)
        return _fail_msg("The board sidecar did not return JSON.")

    if remove_mode:
        if args.json:
            print(json.dumps(report, indent=2))
            return 0 if report.get("ok") else 2

        def _format_remove_row(row: dict[str, Any]) -> str:
            iss_num = int(row.get("issue") or 0)
            row_slug = _clean_audit_text(row.get("repoSlug")) or "unknown"
            title_txt = _clean_audit_text(row.get("title"))
            reason_txt = _clean_audit_text(row.get("reason"))
            if row.get("isWorkLane"):
                ws_slug = _clean_audit_text(row.get("workstreamSlug")) or "unknown"
                label_txt = f"lane {ws_slug} ({row_slug}#{iss_num})"
            else:
                key_txt = _clean_audit_text(row.get("key")) or f"{row_slug}#{iss_num}"
                label_txt = key_txt
            title_part = f" [{title_txt}]" if title_txt else ""
            return f"{label_txt}{title_part} — {reason_txt}"

        copies_list = report.get("copies") or []
        if not report.get("ok"):
            saw_board_running = False
            saw_review_hint = False
            for err in report.get("errors") or []:
                msg = _clean_audit_text(err.get("message") or err.get("file"))
                if "board sidecar" in msg.lower() or "main.mjs" in msg.lower():
                    saw_board_running = True
                if "Review & clean up" in msg:
                    saw_review_hint = True
                print(msg, file=sys.stderr)
            if saw_board_running and not saw_review_hint:
                print(
                    'Use "Review & clean up…" on the board notice, '
                    "or close the board and run again.",
                    file=sys.stderr,
                )
            if report.get("removed"):
                removed_items = report.get("removedItems") or {}
                print("Already removed from replaced file(s):", file=sys.stderr)
                for row in removed_items.get("historyRows") or []:
                    print(f"  - history row: {_format_remove_row(row)}", file=sys.stderr)
                for lane in removed_items.get("workLanes") or []:
                    print(f"  - work lane: {_format_remove_row(lane)}", file=sys.stderr)
                for banner in removed_items.get("dismissedBanners") or []:
                    b_key = _clean_audit_text(banner.get("key"))
                    b_reason = _clean_audit_text(banner.get("reason"))
                    print(f"  - dismissed banner: {b_key} — {b_reason}", file=sys.stderr)
                for mark in removed_items.get("scorecardMarks") or []:
                    m_field = _clean_audit_text(mark.get("field"))
                    m_key = _clean_audit_text(mark.get("key"))
                    m_reason = _clean_audit_text(mark.get("reason"))
                    print(
                        f"  - Scorecard mark: {m_field}: {m_key} — {m_reason}",
                        file=sys.stderr,
                    )
                unchanged = report.get("unchangedFiles") or []
                if unchanged:
                    print("Unchanged files:", file=sys.stderr)
                    for u_path in unchanged:
                        print(f"  - {_clean_audit_text(u_path)}", file=sys.stderr)
                print(
                    "Run audit-project-data again from a fresh report to finish.",
                    file=sys.stderr,
                )
            if copies_list:
                print("Copies kept:", file=sys.stderr)
                for copy_rec in copies_list:
                    c_path = _clean_audit_text(copy_rec.get("copy"))
                    o_path = _clean_audit_text(copy_rec.get("original"))
                    print(f"  - {c_path} (from {o_path})", file=sys.stderr)
            return 2

        if not report.get("removed"):
            print("Nothing to remove; no files changed and no copies made.")
        else:
            removed_items = report.get("removedItems") or {}
            for row in removed_items.get("historyRows") or []:
                print(f"Removed history row: {_format_remove_row(row)}")
            for lane in removed_items.get("workLanes") or []:
                print(f"Removed work lane: {_format_remove_row(lane)}")
            for banner in removed_items.get("dismissedBanners") or []:
                b_key = _clean_audit_text(banner.get("key"))
                b_reason = _clean_audit_text(banner.get("reason"))
                print(f"Removed dismissed banner: {b_key} — {b_reason}")
            for mark in removed_items.get("scorecardMarks") or []:
                m_field = _clean_audit_text(mark.get("field"))
                m_key = _clean_audit_text(mark.get("key"))
                m_reason = _clean_audit_text(mark.get("reason"))
                print(f"Removed Scorecard mark: {m_field}: {m_key} — {m_reason}")
            print("Copies kept:")
            for copy_rec in copies_list:
                c_path = _clean_audit_text(copy_rec.get("copy"))
                o_path = _clean_audit_text(copy_rec.get("original"))
                print(f"  - {c_path} (from {o_path})")

        for row in report.get("keptForManualCheck") or []:
            print(f"Kept for manual check: {_format_remove_row(row)}")
        untouched = report.get("untouched") or {}
        for lane in untouched.get("workLanes") or []:
            print(f"Untouched work lane (pass --remove-lane to remove): {_format_remove_row(lane)}")
        for mark in untouched.get("scorecardMarks") or []:
            m_field = _clean_audit_text(mark.get("field"))
            m_key = _clean_audit_text(mark.get("key"))
            print(f"Untouched Scorecard mark (pass --remove-mark to remove): {m_field}: {m_key}")
        return 0

    if args.json:
        print(json.dumps(report, indent=2))
        if not report.get("ok"):
            return 2
        return 1 if report.get("hasFindings") else 0

    if not report.get("ok"):
        for err in report.get("errors") or []:
            print(_clean_audit_text(err.get("message") or err.get("file")), file=sys.stderr)
        return 2

    repo_info = report.get("repo") or {}
    slug_txt = _clean_audit_text(repo_info.get("repoSlug")) or "unknown"
    root_txt = _clean_audit_text(repo_info.get("repoRoot") or repo_root)
    print(f"Audit for {slug_txt} ({root_txt})")

    sources = report.get("evidenceSources") or {}
    read_labels = ", ".join(
        _clean_audit_text(s.get("label")) for s in (sources.get("read") or []) if s.get("label")
    )
    absent_labels = ", ".join(
        _clean_audit_text(s.get("label")) for s in (sources.get("absent") or []) if s.get("label")
    )
    print(f"Evidence read: {read_labels or 'none'}")
    print(f"Evidence absent: {absent_labels or 'none'}")

    old_info = report.get("oldSharedFile") or {}
    if old_info.get("found"):
        had_state = old_info.get("hadStateFile")
        had_txt = (
            f" (hadStateFile: {'true' if had_state else 'false'})"
            if isinstance(had_state, bool)
            else ""
        )
        print(f"Old shared operator state: {_clean_audit_text(old_info.get('path'))}{had_txt}")
    else:
        print("Old shared operator state: absent")

    for skip in report.get("skippedLines") or []:
        print(
            f"Skipped malformed lines: {int(skip.get('count') or 0)} in "
            f"{_clean_audit_text(skip.get('file'))}"
        )

    def _format_row_line(row: dict[str, Any]) -> str:
        iss_num = int(row.get("issue") or 0)
        row_slug = _clean_audit_text(row.get("repoSlug")) or slug_txt
        title_txt = _clean_audit_text(row.get("title"))
        reason_txt = _clean_audit_text(row.get("reason"))
        if row.get("isWorkLane"):
            ws_slug = _clean_audit_text(row.get("workstreamSlug")) or "unknown"
            label_txt = f"lane {ws_slug} (#{iss_num}, {row_slug})"
        else:
            label_txt = f"#{iss_num} ({row_slug})"
        title_part = f" [{title_txt}]" if title_txt else ""
        return f"  - {label_txt}{title_part} — {reason_txt}"

    rows = report.get("historyRows") or []
    if not rows:
        print("History rows with no evidence: none")
    else:
        print(f"History rows with no evidence ({len(rows)}):")
        for row in rows:
            print(_format_row_line(row))

    diff_rows = report.get("nameDiffersWithEvidence") or []
    if not diff_rows:
        print("Rows whose project name differs with evidence here: none")
    else:
        print(
            "Rows whose project name differs with evidence here (check by hand) "
            f"({len(diff_rows)}):"
        )
        for row in diff_rows:
            print(_format_row_line(row))

    banners = report.get("dismissedBanners") or []
    if not banners:
        print("Dismissed banners for other or unknown swarms: none")
    else:
        print(f"Dismissed banners for other or unknown swarms ({len(banners)}):")
        for banner in banners:
            b_key = _clean_audit_text(banner.get("key"))
            b_reason = _clean_audit_text(banner.get("reason"))
            print(f"  - {b_key} — {b_reason}")

    marks = report.get("scorecardMarks") or []
    if not marks:
        print("Scorecard marks matching old shared file: none")
    else:
        print(f"Scorecard marks matching old shared file ({len(marks)}):")
        for mark in marks:
            m_field = _clean_audit_text(mark.get("field"))
            m_key = _clean_audit_text(mark.get("key"))
            m_reason = _clean_audit_text(mark.get("reason"))
            print(f"  - {m_field}: {m_key} — {m_reason}")

    print(f"Report fingerprint: {_clean_audit_text(report.get('reportFingerprint'))}")

    return 1 if report.get("hasFindings") else 0


def _compact_expired_runtime_records(repo_root: Path, cfg: dict[str, Any]) -> dict[str, int]:
    """Archive completed MERGED ticket rows older than merged_retention_hours into archive.jsonl."""
    raw_hours = cfg.get("merged_retention_hours", 24)
    try:
        retention_hours = float(raw_hours) if raw_hours is not None else 24.0
    except (TypeError, ValueError):
        retention_hours = 24.0
    if retention_hours <= 0:
        return {"archived_issues": 0, "archived_rows": 0}

    runtime_dir = (repo_root / DEFAULT_RUNTIME_REL).resolve()
    tr_path = runtime_dir / "transitions.jsonl"
    if not tr_path.is_file():
        return {"archived_issues": 0, "archived_rows": 0}

    now = _utc_now()
    cutoff_seconds = retention_hours * 3600.0

    tr_rows: list[tuple[str, dict[str, Any] | None]] = []
    latest_by_issue: dict[int, tuple[str, datetime | None, int]] = {}
    for idx, ln in enumerate(tr_path.read_text(encoding="utf-8").splitlines()):
        if not ln.strip():
            continue
        try:
            obj = json.loads(ln)
        except json.JSONDecodeError:
            tr_rows.append((ln, None))
            continue
        tr_rows.append((ln, obj))
        iss = int(obj.get("issue") or 0)
        if iss <= 0:
            continue
        ev = str(obj.get("event") or "").upper()
        dt = parse_iso_timestamp(str(obj.get("ts") or ""))
        seq = int(obj.get("seq") or idx)
        prev = latest_by_issue.get(iss)
        if prev is None or seq >= prev[2]:
            latest_by_issue[iss] = (ev, dt, seq)

    expired_issues: set[int] = set()
    for iss, (ev, dt, _) in latest_by_issue.items():
        if ev == "MERGED" and dt is not None and (now - dt).total_seconds() > cutoff_seconds:
            expired_issues.add(iss)

    if not expired_issues:
        return {"archived_issues": 0, "archived_rows": 0}

    archive_path = runtime_dir / "archive.jsonl"
    bd_path = runtime_dir / "board.jsonl"
    now_iso = now.strftime("%Y-%m-%dT%H:%M:%SZ")
    archived_entries: list[str] = []
    kept_tr_lines: list[str] = []

    tombstone_patch: dict[str, dict[str, Any]] = {}
    for raw_ln, obj in tr_rows:
        if obj is not None and int(obj.get("issue") or 0) in expired_issues:
            iss_num = int(obj["issue"])
            if str(obj.get("event") or "").upper() == "MERGED":
                tombstone_patch[str(iss_num)] = {
                    "terminal": True,
                    "merged_pr": obj.get("pr"),
                    "merged_at": obj.get("ts") or now_iso,
                    "seq": obj.get("seq"),
                }
            archived_entries.append(
                json.dumps({"archive_kind": "transition", "archived_at": now_iso, **obj})
            )
        else:
            kept_tr_lines.append(raw_ln)

    kept_bd_lines: list[str] = []
    has_bd = bd_path.is_file()
    if has_bd:
        for raw_ln in bd_path.read_text(encoding="utf-8").splitlines():
            if not raw_ln.strip():
                continue
            try:
                b_obj = json.loads(raw_ln)
            except json.JSONDecodeError:
                kept_bd_lines.append(raw_ln)
                continue
            b_iss = int(b_obj.get("issue") or 0)
            if b_iss in expired_issues:
                archived_entries.append(
                    json.dumps({"archive_kind": "board", "archived_at": now_iso, **b_obj})
                )
            else:
                kept_bd_lines.append(raw_ln)

    runtime_dir.mkdir(parents=True, exist_ok=True)
    with archive_path.open("a+", encoding="utf-8") as arch_fh:
        fcntl.flock(arch_fh.fileno(), fcntl.LOCK_EX)
        try:
            if archived_entries:
                arch_fh.seek(0, os.SEEK_END)
                arch_fh.write("\n".join(archived_entries) + "\n")
                arch_fh.flush()
            tr_tmp = runtime_dir / ".transitions.jsonl.tmp"
            tr_tmp.write_text(
                ("\n".join(kept_tr_lines) + "\n") if kept_tr_lines else "",
                encoding="utf-8",
            )
            tr_tmp.replace(tr_path)
            if has_bd:
                bd_tmp = runtime_dir / ".board.jsonl.tmp"
                bd_tmp.write_text(
                    ("\n".join(kept_bd_lines) + "\n") if kept_bd_lines else "",
                    encoding="utf-8",
                )
                bd_tmp.replace(bd_path)
        finally:
            fcntl.flock(arch_fh.fileno(), fcntl.LOCK_UN)

    if tombstone_patch:
        update_gh_meta_cache(repo_root, tombstones=tombstone_patch)

    return {"archived_issues": len(expired_issues), "archived_rows": len(archived_entries)}


def _ls_base_url(addr: str) -> str:
    """Normalize the Language Server address to `scheme://host[:port]`.

    Accepts bare `host:port` as well as full `http://` or `https://` URLs. HTTPS is used
    only when the address asks for it.
    """
    text = (addr or "").strip()
    if not text:
        return ""
    if not re.match(r"^[a-z][a-z0-9+.-]*://", text, re.IGNORECASE):
        text = f"http://{text}"
    try:
        parts = urlparse(text)
    except ValueError:
        return ""
    if not parts.netloc:
        return ""
    scheme = "https" if parts.scheme.lower() == "https" else "http"
    return f"{scheme}://{parts.netloc}"


def _call_ls_rpc(method: str, body: dict[str, Any] | None = None) -> dict[str, Any] | None:
    """Query the local host Language Server ConnectRPC JSON endpoint when env vars exist."""
    addr = (os.environ.get("ANTIGRAVITY_LS_ADDRESS") or "").strip()
    csrf = (os.environ.get("ANTIGRAVITY_CSRF_TOKEN") or "").strip()
    if not addr or not csrf:
        return None
    base_url = _ls_base_url(addr)
    if not base_url:
        return None
    url = f"{base_url}/exa.language_server_pb.LanguageServerService/{method}"
    payload = json.dumps(body or {}).encode("utf-8")
    req = urllib_request.Request(
        url,
        data=payload,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "x-codeium-csrf-token": csrf,
        },
    )
    try:
        with urllib_request.urlopen(req, timeout=4.0) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except Exception:
        return None


def _classify_vendor_and_tier(raw: str) -> tuple[str, str, int]:
    """Return (vendor_family, tier, cost_rank) for a model ID or label."""
    text = (raw or "").strip()
    lower = text.lower()
    if re.search(r"claude|anthropic|opus|sonnet|haiku", lower):
        vendor = "Claude"
    elif re.search(r"gemini|flash|\bpro\b|ultra", lower):
        vendor = "Gemini"
    elif re.search(r"gpt|openai|\bo[134]\b", lower):
        vendor = "OpenAI"
    else:
        vendor = "Other"

    if re.search(r"\b(?:lite|nano|mini|haiku)\b|flash[-_\s]?lite", lower):
        tier = "lite"
    elif re.search(r"\bflash\b", lower):
        tier = "flash"
    else:
        tier = "frontier"

    # Prefer newer frontier coding pools over Max thinking tiers and legacy 3.1-pro
    if re.search(r"\bmax\b", lower):
        cost_rank = 2
    elif (re.search(r"\bopus\b", lower) and "sonnet" not in lower) or re.search(
        r"gemini[-_.\s]*3\.1[-_.\s]*pro", lower
    ):
        cost_rank = 1
    else:
        cost_rank = 0
    return vendor, tier, cost_rank


QUOTA_FIVE_HOUR_MAX_HOURS = 6.0
QUOTA_WEEKLY_MIN_HOURS = 120.0
_QUOTA_UNIT_HOURS = {"w": 168.0, "d": 24.0, "h": 1.0, "m": 1.0 / 60.0, "s": 1.0 / 3600.0}


def _parse_quota_window_hours(raw: Any) -> float | None:
    """Parse a quota window such as '5h', '7d', '168h', 'PT5H', or 'Weekly limit' into hours."""
    text = str(raw or "").strip().lower()
    if not text:
        return None
    m = re.fullmatch(r"p?t?(\d+(?:\.\d+)?)\s*(w|d|h|m|s)[a-z]*", text)
    if m:
        return float(m.group(1)) * _QUOTA_UNIT_HOURS[m.group(2)]
    if re.search(r"\bweek", text):
        return 168.0
    if re.search(r"\bfive[\s_-]*hour|\b5[\s_-]*h(?:ou)?r?s?\b", text):
        return 5.0
    if re.search(r"\b(?:daily|day)\b", text):
        return 24.0
    return None


def classify_quota_window_kind(
    window: Any = "",
    display_name: Any = "",
    reset_time: Any = None,
    *,
    now_ts: float | None = None,
) -> str:
    """Return '5h', '7d', another horizon such as '20h', or '' when nothing is known.

    A declared window wins. Without one, the reset horizon decides: more than six hours
    away is treated as the weekly window and anything sooner as the five-hour window.
    """
    hours = _parse_quota_window_hours(window)
    if hours is None:
        hours = _parse_quota_window_hours(display_name)
    if hours is not None:
        if hours <= QUOTA_FIVE_HOUR_MAX_HOURS:
            return "5h"
        if hours >= QUOTA_WEEKLY_MIN_HOURS:
            return "7d"
        return f"{hours:g}h"
    reset_ts = _coerce_epoch_float(reset_time) if reset_time else 0.0
    if reset_ts <= 0:
        return ""
    now = time.time() if now_ts is None else float(now_ts)
    return "7d" if (reset_ts - now) > QUOTA_FIVE_HOUR_MAX_HOURS * 3600.0 else "5h"


def quota_window_label(kind: str) -> str:
    if kind == "7d":
        return "Weekly"
    return kind or "quota"


def _normalize_quota_summary(resp: Any, *, now_ts: float | None = None) -> list[dict[str, Any]]:
    """Flatten RetrieveUserQuotaSummary into pools, each with one entry per quota window."""
    inner = resp.get("response") if isinstance(resp, dict) else None
    if not isinstance(inner, dict):
        inner = resp if isinstance(resp, dict) else {}
    raw_groups = inner.get("groups")
    if not isinstance(raw_groups, list) or not raw_groups:
        legacy = inner.get("buckets")
        raw_groups = [{"displayName": "", "buckets": legacy}] if isinstance(legacy, list) else []
    pools: list[dict[str, Any]] = []
    for group in raw_groups:
        if not isinstance(group, dict):
            continue
        windows: list[dict[str, Any]] = []
        for bucket in group.get("buckets") or []:
            if not isinstance(bucket, dict) or bucket.get("disabled"):
                continue
            rem = bucket.get("remainingFraction")
            if not isinstance(rem, (int, float)) or isinstance(rem, bool):
                continue
            reset_time = bucket.get("resetTime") or None
            kind = classify_quota_window_kind(
                bucket.get("window"), bucket.get("displayName"), reset_time, now_ts=now_ts
            )
            windows.append(
                {
                    "bucket_id": str(bucket.get("bucketId") or ""),
                    "kind": kind,
                    "label": quota_window_label(kind),
                    "pct": round(float(rem) * 100),
                    "reset_time": reset_time,
                }
            )
        if not windows:
            continue
        description = str(group.get("description") or "")
        m_members = re.search(r"models within this group:\s*(.+)$", description, re.IGNORECASE)
        members = (
            [part.strip() for part in m_members.group(1).split(", ") if part.strip()]
            if m_members
            else []
        )
        pools.append(
            {
                "display_name": str(group.get("displayName") or "").strip(),
                "members": members,
                "windows": windows,
            }
        )
    return pools


def _quota_pool_for_model(
    pools: list[dict[str, Any]], label: str, reset_time: Any
) -> dict[str, Any] | None:
    wanted = (label or "").strip().lower()
    if wanted:
        for pool in pools:
            if any(wanted == str(member).strip().lower() for member in pool["members"]):
                return pool
    if reset_time:
        for pool in pools:
            if any(w.get("reset_time") == reset_time for w in pool["windows"]):
                return pool
    return None


def effective_quota(windows: list[dict[str, Any]]) -> dict[str, Any]:
    """Collapse quota windows to the tightest one while keeping weekly and five-hour values."""
    known = [w for w in windows if isinstance(w.get("pct"), (int, float))]
    out: dict[str, Any] = {
        "pct": None,
        "reset_time": None,
        "window_kind": "",
        "weekly_pct": None,
        "weekly_reset_time": None,
        "five_hour_pct": None,
        "five_hour_reset_time": None,
        "quota_windows": [dict(w) for w in windows],
    }
    if not known:
        return out
    # On a tie the window that resets later is the one that holds work back longer.
    binding = min(
        known, key=lambda w: (int(w["pct"]), -_coerce_epoch_float(w.get("reset_time") or 0))
    )
    out["pct"] = int(binding["pct"])
    out["reset_time"] = binding.get("reset_time")
    out["window_kind"] = str(binding.get("kind") or "")
    for key, kind in (("weekly", "7d"), ("five_hour", "5h")):
        matches = [w for w in known if w.get("kind") == kind]
        if matches:
            tight = min(matches, key=lambda w: int(w["pct"]))
            out[f"{key}_pct"] = int(tight["pct"])
            out[f"{key}_reset_time"] = tight.get("reset_time")
    return out


_MODEL_QUOTA_KEYS = (
    "pct",
    "reset_time",
    "window_kind",
    "weekly_pct",
    "weekly_reset_time",
    "five_hour_pct",
    "five_hour_reset_time",
    "quota_windows",
    "quota_pool",
    "quota_source",
)


def _model_quota_fields(q_meta: dict[str, Any]) -> dict[str, Any]:
    return {key: q_meta.get(key) for key in _MODEL_QUOTA_KEYS}


def compute_cross_family_status(
    models: list[dict[str, Any]],
    *,
    cross_family_review: bool = True,
    min_quota_pct: int = 15,
) -> dict[str, Any]:
    """Report whether cross-family review is on, off, or on but held back by low quota."""
    frontier = [m for m in models if m.get("tier") == "frontier"] or list(models)
    family_pct: dict[str, int | None] = {}
    family_reset: dict[str, Any] = {}
    for m in frontier:
        fam = str(m.get("vendor_family") or "")
        if fam not in {"Claude", "Gemini", "OpenAI"}:
            continue
        pct = m.get("pct")
        if not isinstance(pct, (int, float)):
            family_pct.setdefault(fam, None)
            continue
        prev = family_pct.get(fam)
        if prev is None or int(pct) > prev:
            family_pct[fam] = int(pct)
            family_reset[fam] = m.get("reset_time")
    healthy = sorted(f for f, v in family_pct.items() if v is None or v >= min_quota_pct)
    below = sorted(f for f, v in family_pct.items() if v is not None and v < min_quota_pct)
    if not cross_family_review:
        state = "off"
    elif below and len(healthy) < 2:
        state = "reserve"
    else:
        state = "on"
    resets = sorted(str(family_reset[f]) for f in below if family_reset.get(f))
    return {
        "state": state,
        "min_cross_family_quota_pct": min_quota_pct,
        "family_pct": family_pct,
        "healthy_families": healthy,
        "families_below_floor": below,
        "next_reset_time": resets[0] if resets else None,
    }


def discover_available_models() -> list[dict[str, Any]]:
    """Join GetAvailableModels catalog IDs with GetCascadeModelConfigData live quota pools."""
    avail_resp = _call_ls_rpc("GetAvailableModels", {}) or {}
    cascade_resp = _call_ls_rpc("GetCascadeModelConfigData", {}) or {}
    # The quota summary lists every window (for example weekly and five-hour) per shared pool,
    # while quotaInfo on a model carries only one of them.
    quota_pools = _normalize_quota_summary(_call_ls_rpc("RetrieveUserQuotaSummary", {}) or {})

    resp_inner = avail_resp.get("response") if isinstance(avail_resp, dict) else {}
    if not isinstance(resp_inner, dict):
        resp_inner = {}
    catalog_models = resp_inner.get("models") or {}
    if not isinstance(catalog_models, dict):
        catalog_models = {}

    ordered_ids: list[str] = []
    seen_ids: set[str] = set()
    for sort_entry in resp_inner.get("agentModelSorts") or []:
        for group in (sort_entry or {}).get("groups") or []:
            for mid in (group or {}).get("modelIds") or []:
                s_mid = str(mid or "").strip()
                if s_mid and s_mid not in seen_ids:
                    seen_ids.add(s_mid)
                    ordered_ids.append(s_mid)
    for mid in sorted(catalog_models):
        s_mid = str(mid or "").strip()
        if s_mid and s_mid not in seen_ids:
            seen_ids.add(s_mid)
            ordered_ids.append(s_mid)

    by_placeholder: dict[str, dict[str, Any]] = {}
    for cfg in (
        cascade_resp.get("clientModelConfigs") if isinstance(cascade_resp, dict) else []
    ) or []:
        if not isinstance(cfg, dict):
            continue
        moa = cfg.get("modelOrAlias") or {}
        enum_key = str(moa.get("model") or moa.get("alias") or cfg.get("model") or "").strip()
        if not enum_key:
            continue
        q_info = cfg.get("quotaInfo") or {}
        rem = q_info.get("remainingFraction")
        pct = round(float(rem) * 100) if isinstance(rem, (int, float)) else None
        cfg_label = str(cfg.get("label") or "").strip()
        reset_time = q_info.get("resetTime")
        pool = _quota_pool_for_model(quota_pools, cfg_label, reset_time)
        if pool is not None:
            quota = effective_quota(pool["windows"])
            quota["quota_pool"] = pool["display_name"]
            quota["quota_source"] = "quota_summary"
        else:
            single_kind = classify_quota_window_kind(reset_time=reset_time)
            quota = effective_quota(
                [
                    {
                        "bucket_id": "",
                        "kind": single_kind,
                        "label": quota_window_label(single_kind),
                        "pct": pct,
                        "reset_time": reset_time,
                    }
                ]
                if pct is not None
                else []
            )
            quota["quota_pool"] = ""
            quota["quota_source"] = "model_config"
        by_placeholder[enum_key] = {"label": cfg_label, **quota}

    results: list[dict[str, Any]] = []
    matched_placeholders: set[str] = set()
    for catalog_id in ordered_ids:
        details = catalog_models.get(catalog_id)
        if not isinstance(details, dict) or details.get("disabled"):
            continue
        placeholder = str(details.get("model") or "").strip()
        # The catalog also lists internal and unconfigured IDs (chat, tab, and legacy
        # models). Only models the host has a config entry for can be selected, so the
        # rest are left out whenever the config list is available.
        if by_placeholder and placeholder not in by_placeholder:
            continue
        matched_placeholders.add(placeholder)
        q_meta = by_placeholder.get(placeholder, {})
        label = str(q_meta.get("label") or catalog_id)
        vendor, tier, cost_rank = _classify_vendor_and_tier(f"{catalog_id} {label}")
        results.append(
            {
                "catalog_id": catalog_id,
                "label": label,
                "vendor_family": vendor,
                "tier": tier,
                "cost_rank": cost_rank,
                **_model_quota_fields(q_meta),
            }
        )

    # Fallback when GetAvailableModels is unavailable: surface non-placeholder slugs only
    if not results:
        for enum_key, q_meta in by_placeholder.items():
            if enum_key.startswith("MODEL_PLACEHOLDER_"):
                continue
            label = str(q_meta.get("label") or enum_key)
            vendor, tier, cost_rank = _classify_vendor_and_tier(f"{enum_key} {label}")
            results.append(
                {
                    "catalog_id": enum_key,
                    "label": label,
                    "vendor_family": vendor,
                    "tier": tier,
                    "cost_rank": cost_rank,
                    **_model_quota_fields(q_meta),
                }
            )
    return results


def _members_file_path(repo_root: Path, *, ensure_dir: bool = False) -> Path:
    if ensure_dir:
        return _runtime_dir_path(repo_root) / "members.json"
    return (repo_root / DEFAULT_RUNTIME_REL / "members.json").resolve()


def _read_runtime_members(repo_root: Path) -> dict[str, dict[str, Any]]:
    m_path = _members_file_path(repo_root)
    if not m_path.is_file():
        return {}
    try:
        parsed = json.loads(m_path.read_text(encoding="utf-8"))
        members = parsed.get("members") if isinstance(parsed, dict) else {}
        return dict(members) if isinstance(members, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def _upsert_runtime_member(
    repo_root: Path,
    *,
    title: str,
    name: str,
    model: str,
    role: str = "worker",
    conversation_id: str = "",
    state: str = "working",
) -> dict[str, Any]:
    m_path = _members_file_path(repo_root, ensure_dir=True)
    with m_path.open("a+", encoding="utf-8") as fh:
        fcntl.flock(fh.fileno(), fcntl.LOCK_EX)
        try:
            fh.seek(0)
            raw = fh.read().strip()
            doc: dict[str, Any] = {}
            if raw:
                try:
                    doc = json.loads(raw)
                except json.JSONDecodeError:
                    doc = {}
            if not isinstance(doc, dict):
                doc = {}
            members = doc.get("members")
            if not isinstance(members, dict):
                members = {}
            prev = members.get(name) if isinstance(members.get(name), dict) else {}
            norm_state = state.strip().lower()
            entry = {
                **prev,
                "conversation_id": conversation_id.strip()
                or str(prev.get("conversation_id") or ""),
                "role": role.strip() or str(prev.get("role") or "worker"),
                "model": model.strip() or str(prev.get("model") or "inherit"),
                "killed": norm_state == "killed",
                "wake_mode": "working" if norm_state == "working" else "waiting",
                "updated_at": _utc_now().strftime("%Y-%m-%dT%H:%M:%SZ"),
            }
            members[name] = entry
            doc["title"] = doc.get("title") or title
            doc["members"] = members
            fh.seek(0)
            fh.truncate()
            fh.write(json.dumps(doc, indent=2) + "\n")
            fh.flush()
            return entry
        finally:
            fcntl.flock(fh.fileno(), fcntl.LOCK_UN)


def select_reviewer_model(
    models: list[dict[str, Any]],
    *,
    dev_model: str = "",
    role: str = "adv-rev",
    cross_family_review: bool = True,
    min_quota_pct: int = 15,
) -> dict[str, Any]:
    """Select optimal model honoring cross-family review policy and operator quota overrides."""
    dev_clean = (dev_model or "").strip().lower()
    dev_vendor = "Other"
    if dev_clean:
        for m in models:
            cid = str(m.get("catalog_id") or "").strip().lower()
            lbl = str(m.get("label") or "").strip().lower()
            if dev_clean in {cid, lbl}:
                cand_vendor = str(m.get("vendor_family") or "")
                if cand_vendor in {"Claude", "Gemini", "OpenAI"}:
                    dev_vendor = cand_vendor
                    break
    if dev_vendor == "Other":
        dev_vendor, _, _ = _classify_vendor_and_tier(dev_model)
    if dev_vendor == "Other":
        dev_vendor = "Unknown"

    # Models of an unrecognized vendor are only candidates when no Claude, Gemini, or
    # OpenAI model is available at all.
    vendor_models = [m for m in models if m.get("vendor_family") in {"Claude", "Gemini", "OpenAI"}]
    candidates = vendor_models if vendor_models else list(models)
    frontier = [m for m in candidates if m.get("tier") == "frontier"]
    pool = frontier if frontier else candidates

    def known_pct(m: dict[str, Any]) -> int | None:
        pct_val = m.get("pct")
        if isinstance(pct_val, (int, float)) and not isinstance(pct_val, bool):
            return int(pct_val)
        return None

    any_known_pct = any(known_pct(m) is not None for m in pool)

    def rank_key(item_with_idx: tuple[int, dict[str, Any]]) -> tuple[float, int, int]:
        idx, m = item_with_idx
        pct_val = known_pct(m)
        if pct_val is not None:
            eff_pct = float(pct_val)
        elif any_known_pct:
            # Unknown quota ranks below any model with quota left, and above an empty one.
            eff_pct = 0.5
        else:
            eff_pct = 50.0
        return (-eff_pct, int(m.get("cost_rank", 0)), idx)

    is_review_role = role in {"test-rev", "adv-rev", "adv-rerev"}
    override_active = not cross_family_review
    quota_fallback = False
    reason = ""
    chosen: dict[str, Any] | None = None

    if not pool:
        fallback_tier = "pro" if dev_vendor == "Claude" and cross_family_review else "inherit"
        return {
            "cross_family_review": cross_family_review,
            "override_active": override_active,
            "quota_fallback": True,
            "dev_model": dev_model,
            "dev_family": dev_vendor,
            "min_cross_family_quota_pct": min_quota_pct,
            "recommended": {
                "catalog_id": fallback_tier,
                "label": fallback_tier,
                "vendor_family": "Gemini" if fallback_tier == "pro" else dev_vendor,
                "tier": "frontier",
                "pct": None,
            },
            "reason": "Language Server model catalog unavailable; falling back to subagent tier.",
            "cross_family_status": compute_cross_family_status(
                models, cross_family_review=cross_family_review, min_quota_pct=min_quota_pct
            ),
            "models": models,
        }

    if cross_family_review and is_review_role and dev_vendor != "Unknown":
        opposite = [
            (i, m)
            for i, m in enumerate(pool)
            if m.get("vendor_family") not in {dev_vendor, "Other", "Unknown"}
        ]
        # A family with a known pool under the floor is low; its models without a quota
        # reading are not assumed healthy.
        low_families = {
            str(m.get("vendor_family"))
            for _, m in opposite
            if known_pct(m) is not None and known_pct(m) < min_quota_pct
        }

        def is_healthy(m: dict[str, Any]) -> bool:
            pct_val = known_pct(m)
            if pct_val is None:
                return str(m.get("vendor_family")) not in low_families
            return pct_val >= min_quota_pct

        healthy_opposite = [(i, m) for i, m in opposite if is_healthy(m)]
        if healthy_opposite:
            healthy_opposite.sort(key=rank_key)
            chosen = healthy_opposite[0][1]
            reason = (
                f"Selected opposite vendor family ({chosen['vendor_family']}) "
                f"against {dev_vendor} developer."
            )
        else:
            quota_fallback = True
            ranked_all = sorted(enumerate(pool), key=rank_key)
            chosen = ranked_all[0][1]
            if opposite:
                reason = (
                    f"Opposite vendor family quota below {min_quota_pct}% floor; "
                    f"auto-falling back to {chosen['catalog_id']} ({chosen.get('pct')}%)."
                )
            else:
                reason = (
                    f"No enabled non-{dev_vendor} frontier model in catalog; "
                    f"falling back to {chosen['catalog_id']}."
                )
    else:
        ranked_all = sorted(enumerate(pool), key=rank_key)
        chosen = ranked_all[0][1]
        if override_active:
            reason = (
                f"Operator quota override active (cross_family_review=false); "
                f"selected highest-quota frontier model {chosen['catalog_id']}."
            )
        else:
            reason = f"Selected frontier model {chosen['catalog_id']}."

    return {
        "cross_family_review": cross_family_review,
        "override_active": override_active,
        "quota_fallback": quota_fallback,
        "dev_model": dev_model,
        "dev_family": dev_vendor,
        "min_cross_family_quota_pct": min_quota_pct,
        "recommended": chosen,
        "reason": reason,
        "cross_family_status": compute_cross_family_status(
            models, cross_family_review=cross_family_review, min_quota_pct=min_quota_pct
        ),
        "models": models,
    }


def _resolve_dev_model_for_issue(
    repo_root: Path, explicit_dev_model: str, issue: int | None
) -> str:
    if explicit_dev_model.strip():
        return explicit_dev_model.strip()
    if issue is not None and issue > 0:
        members = _read_runtime_members(repo_root)
        dev_entry = members.get(f"dev-{issue}") or {}
        if isinstance(dev_entry, dict) and str(dev_entry.get("model") or "").strip():
            return str(dev_entry["model"]).strip()
    return (os.environ.get("COORDINATOR_DEV_MODEL") or "").strip()


def _resolve_agentapi_bin() -> str | None:
    """Find the `agentapi` CLI the same way on every host.

    Search order: PATH, the app data directory, up to six ancestors of the sidecar's
    executable data directory, then every `~/.gemini/*/bin/agentapi`. The host's
    ANTIGRAVITY_AGENTAPI_EXE is never run directly: on some hosts it points at a server
    binary, not at the CLI.
    """
    found = shutil.which("agentapi")
    if found:
        return found
    candidates: list[Path] = []
    app_data = (os.environ.get("ANTIGRAVITY_APP_DATA_DIR") or "").strip()
    if app_data:
        candidates.append(Path(app_data) / "bin" / "agentapi")
    exec_data = (os.environ.get("ANTIGRAVITY_EXECUTABLE_DATA_DIR") or "").strip()
    if exec_data:
        cur = Path(exec_data)
        for _ in range(6):
            if cur.parent == cur:
                break
            cur = cur.parent
            candidates.append(cur / "bin" / "agentapi")
    gemini_root = Path.home() / ".gemini"
    try:
        host_dirs = sorted(p for p in gemini_root.iterdir() if p.is_dir())
    except OSError:
        host_dirs = []
    candidates.extend(host_dir / "bin" / "agentapi" for host_dir in host_dirs)
    candidates.append(gemini_root / "antigravity" / "bin" / "agentapi")
    for cand in candidates:
        if cand.is_file() and os.access(cand, os.X_OK):
            return str(cand)
    return None


def _exec_agentapi(cmd_args: list[str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        cmd_args,
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )


def _extract_trailing_json(raw_stdout: str) -> dict[str, Any]:
    text = (raw_stdout or "").strip()
    if not text:
        return {}
    for match in re.finditer(r"\{", text):
        idx = match.start()
        if idx > 0 and text[idx - 1] not in {"\n", "\r", " ", "\t"}:
            continue
        try:
            parsed = json.loads(text[idx:])
            if isinstance(parsed, dict):
                return parsed
        except json.JSONDecodeError:
            continue
    return {}


def cmd_models(args: argparse.Namespace) -> int:
    repo_root, cfg, _, _, _ = _runtime_context(args)
    cross_cfg = bool(cfg.get("cross_family_review", True))
    if getattr(args, "no_cross_family", False):
        cross_cfg = False
    elif getattr(args, "force_cross_family", False):
        cross_cfg = True
    min_pct = int(cfg.get("min_cross_family_quota_pct", 15))
    dev_model = _resolve_dev_model_for_issue(
        repo_root,
        str(args.dev_model or ""),
        args.issue,
    )
    models = discover_available_models()
    decision = select_reviewer_model(
        models,
        dev_model=dev_model,
        role=str(args.role or "adv-rev"),
        cross_family_review=cross_cfg,
        min_quota_pct=min_pct,
    )
    decision["agentapi_available"] = bool(_resolve_agentapi_bin())
    if args.json:
        print(json.dumps(decision, indent=2))
    else:
        rec = decision["recommended"]
        print(
            f"Recommended ({args.role}): {rec['catalog_id']} "
            f"[{rec['vendor_family']}, quota={rec.get('pct')}%] — {decision['reason']}"
        )
        status = decision["cross_family_status"]
        if status["state"] == "reserve":
            print(
                f"Cross-model reserve: {', '.join(status['families_below_floor'])} below "
                f"{status['min_cross_family_quota_pct']}% — reviews fall back until quota resets."
            )
        for m in models:
            windows = ", ".join(
                f"{w.get('label')}={w.get('pct')}%" for w in (m.get("quota_windows") or [])
            )
            print(
                f"  - {m['catalog_id']:<28} {m['vendor_family']:<8} "
                f"{m['tier']:<9} quota={m.get('pct')}%" + (f" ({windows})" if windows else "")
            )
    return 0


def cmd_register_worker(args: argparse.Namespace) -> int:
    repo_root, _, remote, _, _ = _runtime_context(args)
    entry = _upsert_runtime_member(
        repo_root,
        title=f"Local Board · {remote.repo_slug}",
        name=str(args.name).strip(),
        model=str(args.model or "inherit").strip(),
        role=str(args.role or "worker").strip(),
        conversation_id=str(args.conversation_id or "").strip(),
        state=str(args.state or "working").strip(),
    )
    payload = {"name": str(args.name).strip(), **entry}
    if args.json:
        print(json.dumps(payload, indent=2))
    else:
        print(f"Registered worker {payload['name']} (model={payload['model']})")
    return 0


def cmd_spawn_reviewer(args: argparse.Namespace) -> int:
    repo_root, cfg, remote, _, _ = _runtime_context(args)
    issue_num = int(args.issue)
    if issue_num <= 0:
        raise SystemExit("spawn-reviewer requires --issue > 0")
    role = str(args.role).strip()
    worker_name = str(args.name or f"{role}-{issue_num}").strip()

    prompt_body = str(args.prompt or "").strip()
    if args.prompt_file:
        prompt_body = Path(args.prompt_file).expanduser().read_text(encoding="utf-8").strip()
    if not prompt_body:
        raise SystemExit("spawn-reviewer requires --prompt or --prompt-file")

    cross_cfg = bool(cfg.get("cross_family_review", True))
    if getattr(args, "no_cross_family", False):
        cross_cfg = False
    elif getattr(args, "force_cross_family", False):
        cross_cfg = True
    min_pct = int(cfg.get("min_cross_family_quota_pct", 15))
    dev_model = _resolve_dev_model_for_issue(repo_root, str(args.dev_model or ""), issue_num)

    models = discover_available_models()
    decision = select_reviewer_model(
        models,
        dev_model=dev_model,
        role=role,
        cross_family_review=cross_cfg,
        min_quota_pct=min_pct,
    )
    selected_model = str(args.model or decision["recommended"]["catalog_id"]).strip()

    coord_conv = (
        str(args.coordinator_conv or "").strip()
        or (os.environ.get("ANTIGRAVITY_CONVERSATION_ID") or "").strip()
    )
    cli_path = Path(__file__).resolve()
    pr_flag = f" --pr {int(args.pr)}" if args.pr else ""
    if role == "test-rev":
        verdict_events = "TESTS_APPROVED or TESTS_CHANGES_NEEDED"
    else:
        verdict_events = "ADV_REVIEW_CLEAN or ADV_CHANGES_NEEDED"

    callback_lines = [
        "",
        "---",
        f"## Mandatory Reviewer Completion Callback ({worker_name})",
        f"Repository directory: `{repo_root}`",
        (
            "When your review is complete (and after posting your structured GitHub PR "
            "comment if reviewing a PR):"
        ),
        (
            f"1. Record your typed gate transition on the local board:\n"
            f"   `python3 {shlex.quote(str(cli_path))} --repo-dir {shlex.quote(str(repo_root))} "
            f"transition --issue {issue_num}{pr_flag} --agent {worker_name} "
            f'--event <{verdict_events}> --reason "<1-line summary>" --post`'
        ),
        (
            f"2. Mark `{worker_name}` idle in `members.json`:\n"
            f"   `python3 {shlex.quote(str(cli_path))} --repo-dir {shlex.quote(str(repo_root))} "
            f"register-worker --name {worker_name} --model {shlex.quote(selected_model)} "
            f"--role {role} --state waiting`"
        ),
    ]
    if coord_conv:
        callback_lines.append(
            f"3. Wake the Coordinator session immediately with your verdict:\n"
            f"   `agentapi send-message {shlex.quote(coord_conv)} "
            f'"[#{issue_num}] @{worker_name} completed ({selected_model}): <VERDICT + summary>"`'
        )
    full_prompt = prompt_body + "\n" + "\n".join(callback_lines) + "\n"

    agentapi_bin = _resolve_agentapi_bin()
    if not agentapi_bin or selected_model in {"inherit"}:
        fallback_payload = {
            "dispatched": False,
            "fallback": "invoke_subagent",
            "worker_name": worker_name,
            "selected_model": selected_model,
            "recommended_subagent_model": (
                "pro"
                if decision["recommended"].get("vendor_family") == "Gemini"
                and decision.get("dev_family") == "Claude"
                else "inherit"
            ),
            "decision": decision,
        }
        if args.json:
            print(json.dumps(fallback_payload, indent=2))
        else:
            print(
                f"agentapi unavailable; fall back to invoke_subagent "
                f"(Model={fallback_payload['recommended_subagent_model']!r})."
            )
        return 0

    proc = _exec_agentapi(
        [
            agentapi_bin,
            "new-conversation",
            f"--model={selected_model}",
            f"--title={worker_name} (#{issue_num})",
            full_prompt,
        ]
    )
    parsed = _extract_trailing_json(proc.stdout)
    if proc.returncode != 0 or parsed.get("error"):
        err_msg = str(parsed.get("error") or proc.stderr.strip() or proc.stdout.strip())
        raise SystemExit(f"agentapi new-conversation failed: {err_msg}")

    resp_obj = parsed.get("response") if isinstance(parsed.get("response"), dict) else {}
    new_conv = resp_obj.get("newConversation") or resp_obj.get("new_conversation") or {}
    conv_id = str(new_conv.get("conversationId") or new_conv.get("conversation_id") or "").strip()

    _upsert_runtime_member(
        repo_root,
        title=f"Local Board · {remote.repo_slug}",
        name=worker_name,
        model=selected_model,
        role=role,
        conversation_id=conv_id,
        state="working",
    )
    board_path = _board_file_path(repo_root, None)
    _append_board_entry(
        board_path,
        author="coordinator",
        message=(
            f"[#{issue_num}] Spawned @{worker_name} on `{selected_model}` "
            f"({decision['recommended']['vendor_family']}) — {decision['reason']}"
        ),
        issue_num=issue_num,
        kind="brief",
        channel="main",
    )

    out = {
        "dispatched": True,
        "worker_name": worker_name,
        "issue": issue_num,
        "role": role,
        "selected_model": selected_model,
        "vendor_family": decision["recommended"]["vendor_family"],
        "conversation_id": conv_id,
        "cross_family_review": decision["cross_family_review"],
        "override_active": decision["override_active"],
        "quota_fallback": decision["quota_fallback"],
        "reason": decision["reason"],
    }
    if args.json:
        print(json.dumps(out, indent=2))
    else:
        print(f"Spawned {worker_name} on {selected_model} (conversation_id={conv_id or 'unknown'})")
    return 0


PLUGIN_ROOT = SCRIPT_DIR.parents[2]
PLUGIN_DISPLAY_NAME = "Swarm Coordinator"
# Written into a release tarball by scripts/build_tarball.py: the short commit id.
BUILD_STAMP_FILE = "BUILD_COMMIT"
# Set by git while it runs a hook. Left in place they would point git at that repository
# instead of the plugin's own folder.
_HOOK_GIT_ENV = ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_PREFIX")


def _plugin_git(root: Path, *args: str) -> tuple[int | None, str]:
    """(exit code, output) of one git command run on the plugin's folder.

    The exit code is None when git could not be run at all.
    """
    env = {key: value for key, value in os.environ.items() if key not in _HOOK_GIT_ENV}
    try:
        res = subprocess.run(
            ["git", "-C", str(root), *args],
            capture_output=True,
            text=True,
            timeout=5,
            env=env,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None, ""
    return res.returncode, res.stdout.strip()


def _no_json_constants(name: str) -> Any:
    """Refuse NaN and Infinity, which the board's JSON reader refuses too."""
    raise ValueError(f"not valid JSON: {name}")


def _build_stamp(root: Path) -> str:
    """The commit id stamped into a release tarball, or "" when there is no valid stamp."""
    try:
        with (root / BUILD_STAMP_FILE).open("rb") as fh:
            text = fh.read(64).decode("ascii", "replace").strip()
    except OSError:
        return ""
    return text if re.fullmatch(r"[0-9a-f]{4,40}", text) else ""


def plugin_version_info(root: Path | None = None) -> dict[str, Any]:
    """The plugin's version number and the commit of its own checkout.

    `label` is the line `--version` prints and the board shows in its footer:
    "Swarm Coordinator 0.4.0 (abc1234)". The number is read from plugin.json. The commit
    id is the short id of the checkout whose top folder is the plugin folder itself.
    "modified" follows the id when tracked files have uncommitted changes, staged or not.

    A copy installed from a release tarball is not a git checkout. There the id comes
    from the `BUILD_COMMIT` file that `scripts/build_tarball.py` puts into the tarball.
    In a git checkout that file is never read, even when git fails: git stays the source.
    With neither, the id is left out. The board builds the same line the same way.
    """
    root = (root or PLUGIN_ROOT).resolve()
    version = ""
    try:
        manifest = json.loads(
            (root / "plugin.json").read_text(encoding="utf-8"),
            parse_constant=_no_json_constants,
        )
        # Only a text value counts, so that "1.0" is never shown as 1.
        if isinstance(manifest, dict) and isinstance(manifest.get("version"), str):
            version = manifest["version"].strip()
    except (OSError, ValueError, RecursionError):
        version = ""
    commit = ""
    modified = False
    code, top = _plugin_git(root, "rev-parse", "--show-toplevel")
    if code == 0 and top and Path(top).resolve() == root:
        code, short = _plugin_git(root, "rev-parse", "--short", "HEAD")
        if code == 0 and re.fullmatch(r"[0-9a-f]{4,40}", short):
            commit = short
            # Exit code 1 means tracked files differ from the commit. It prints nothing,
            # so the answer does not depend on how many files changed.
            modified = _plugin_git(root, "diff", "--quiet", "HEAD", "--")[0] == 1
    if not commit and not (root / ".git").exists():
        commit = _build_stamp(root)
    label = f"{PLUGIN_DISPLAY_NAME} (version unknown)"
    if version:
        label = f"{PLUGIN_DISPLAY_NAME} {version}"
        if commit:
            label += f" ({commit} modified)" if modified else f" ({commit})"
    return {"version": version, "commit": commit, "modified": modified, "label": label}


class _VersionAction(argparse.Action):
    """`--version`: print the version line and exit. Git is asked only when it is used."""

    def __init__(self, option_strings: list[str], dest: str, **kwargs: Any) -> None:
        kwargs.setdefault("nargs", 0)
        kwargs.setdefault("default", argparse.SUPPRESS)
        super().__init__(option_strings, argparse.SUPPRESS, **kwargs)

    def __call__(
        self,
        parser: argparse.ArgumentParser,
        namespace: argparse.Namespace,
        values: Any,
        option_string: str | None = None,
    ) -> None:
        print(plugin_version_info()["label"])
        parser.exit(0)


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument(
        "--version",
        action=_VersionAction,
        help="Print the plugin version and the commit of its checkout, then exit",
    )
    p.add_argument("--repo", default=None, help="Optional [HOST/]OWNER/REPO override")
    p.add_argument(
        "--repo-dir",
        default=None,
        help="Target git repository directory (accepted before or after the subcommand)",
    )
    p.add_argument(
        "--config-file",
        default=None,
        help="Optional path to coordinator.json override (or set COORDINATOR_CONFIG_PATH)",
    )
    p.add_argument("--project-id", default=None, help="Optional GitHub Projects V2 node ID")
    p.add_argument("--gh-cli", default=None, help="Optional GitHub CLI executable override")
    sub = p.add_subparsers(dest="cmd", required=True)

    sp_init = sub.add_parser("init", help="Scaffold .agents/coordinator/ config and pitfalls")
    sp_init.add_argument(
        "--repo",
        default=None,
        help="Target repository directory to initialize (same meaning as --repo-dir)",
    )
    sp_init.add_argument(
        "--local-tickets",
        action="store_true",
        help="Also create .agents/coordinator/tickets/ for local Markdown backlog slices",
    )
    sp_init.add_argument("--force", action="store_true", help="Overwrite existing starter files")
    sp_init.add_argument("--json", action="store_true")
    sp_init.set_defaults(func=cmd_init)

    sp_info = sub.add_parser("info", help="Print discovered repository and coordinator config")
    sp_info.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_info.add_argument("--json", action="store_true")
    sp_info.set_defaults(func=cmd_info)

    sp_b = sub.add_parser("backlog", help="Classify open backlog issues and file locks")
    sp_b.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_b.add_argument(
        "--no-cache",
        action="store_true",
        help="Bypass the short-lived open PR snapshot cache in gh_meta_cache.json",
    )
    sp_b.add_argument(
        "--force",
        action="store_true",
        help="Alias for --no-cache",
    )
    sp_b.add_argument("--json", action="store_true")
    sp_b.set_defaults(func=cmd_backlog)

    sp_tk = sub.add_parser(
        "ticket",
        help="Read or update a single ticket across github, local Markdown, or command backlogs",
    )
    sp_tk.add_argument("issue", type=int, help="Ticket / issue number")
    sp_tk.add_argument(
        "--set-state",
        choices=["open", "in-progress", "done"],
        default=None,
        help="Optional state update (supported for local Markdown and GitHub tickets)",
    )
    sp_tk.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_tk.add_argument("--json", action="store_true")
    sp_tk.set_defaults(func=cmd_ticket)

    sp_p = sub.add_parser("prs", help="Inspect open PRs with settle, bounce, and escape checks")
    sp_p.add_argument("--settle-seconds", type=int, default=None)
    sp_p.add_argument("--repo-dir", dest="sub_repo_dir", default=None)
    sp_p.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_p.add_argument("--no-fetch", action="store_true", help="Skip git fetch origin")
    sp_p.add_argument(
        "--no-cache",
        action="store_true",
        help="Bypass the short-lived open PR snapshot cache in gh_meta_cache.json",
    )
    sp_p.add_argument(
        "--force",
        action="store_true",
        help="Alias for --no-cache",
    )
    sp_p.add_argument(
        "--no-auto-record-ci",
        action="store_true",
        help="Skip auto-ingesting newly failing PR checks into runtime/ci_failures.jsonl",
    )
    sp_p.add_argument("--json", action="store_true")
    sp_p.set_defaults(func=cmd_prs)

    sp_abp = sub.add_parser(
        "assess-bot-pr",
        help="Analyze a bot-authored PR for version bumps, diff safety, and gate health",
    )
    sp_abp.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_abp.add_argument("--pr", type=int, required=True, help="Bot pull request number")
    sp_abp.add_argument(
        "--no-cache",
        action="store_true",
        help="Bypass the short-lived open PR snapshot cache in gh_meta_cache.json",
    )
    sp_abp.add_argument(
        "--force",
        action="store_true",
        help="Alias for --no-cache",
    )
    sp_abp.add_argument(
        "--run-gate",
        action="store_true",
        help="Run local verify-gate against a temporary detached checkout of the bot PR",
    )
    sp_abp.add_argument(
        "--record",
        action="store_true",
        help="Append BOT_PR_APPROVED or BOT_PR_CONCERNS to transitions.jsonl",
    )
    sp_abp.add_argument(
        "--post",
        action="store_true",
        help="When combined with --record, also post the transition to board.jsonl",
    )
    sp_abp.add_argument("--timeout-seconds", type=int, default=600)
    sp_abp.add_argument("--json", action="store_true")
    sp_abp.set_defaults(func=cmd_assess_bot_pr)

    sp_sb = sub.add_parser("sync-board", help="Sync Projects V2 board statuses")
    sp_sb.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_sb.add_argument("--apply", action="store_true")
    sp_sb.set_defaults(func=cmd_sync_board)

    sp_ss = sub.add_parser("set-status", help="Set a single issue's Projects V2 Status")
    sp_ss.add_argument("issue", type=int)
    sp_ss.add_argument("status", choices=["Blocked", "Ready", "In progress", "In review", "Done"])
    sp_ss.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_ss.set_defaults(func=cmd_set_status)

    sp_rt = sub.add_parser("resolve-thread", help="Resolve a GraphQL reviewThread node ID")
    sp_rt.add_argument("thread_id")
    sp_rt.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_rt.set_defaults(func=cmd_resolve_thread)

    sp_an = sub.add_parser(
        "append-nits",
        help="Append non-blocking nits to collector issue or .agents/coordinator/nit-backlog.md",
    )
    sp_an.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_an.add_argument("--issue", type=int, default=None, help="Originating issue number")
    sp_an.add_argument("--epic", default=None, help="Optional epic key or collector issue number")
    sp_an.add_argument("--collector-issue", type=int, default=None, help="Explicit GitHub issue #")
    sp_an.add_argument("--pr", type=int, default=None, help="Pull request number")
    sp_an.add_argument("--nit", action="append", required=True, help="Nit item text")
    sp_an.add_argument("--local-only", action="store_true", help="Force writing to local file")
    sp_an.add_argument("--json", action="store_true")
    sp_an.set_defaults(func=cmd_append_nits)

    sp_wt = sub.add_parser("worktrees", help="Create, audit, or prune git worktrees")
    sp_wt.add_argument("--repo-dir", dest="sub_repo_dir", default=None)
    sp_wt.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_wt.add_argument(
        "--create",
        nargs=2,
        metavar=("ISSUE", "SLUG"),
        default=None,
        help="Create isolated worktree for <ISSUE> <SLUG> with zdiff3 and rerere enabled",
    )
    sp_wt.add_argument("--base", default=None, help="Optional git base ref for --create")
    sp_wt.add_argument("--worktree-root", default=None, help="Override worktree parent directory")
    sp_wt.add_argument("--skip-sizes", action="store_true", help="Skip du -sm disk size scan")
    sp_wt.add_argument(
        "--prune-merged",
        action="store_true",
        help="Delete only SAFE_TO_REMOVE worktrees and run git worktree prune. A worktree "
        "with no commits past its base, uncommitted files, or less than the minimum age is "
        "never removed, and nothing is removed when open pull requests cannot be listed",
    )
    sp_wt.add_argument(
        "--gc-apply",
        action="store_true",
        help="Alias for --prune-merged",
    )
    sp_wt.add_argument(
        "--min-age-minutes",
        type=float,
        default=None,
        help="Never prune a worktree younger than this (default: "
        "worktree_prune_min_age_minutes in coordinator.json, else 30)",
    )
    sp_wt.add_argument("--offline", action="store_true", help="Skip network git/GitHub queries")
    sp_wt.add_argument(
        "--no-cache",
        action="store_true",
        help="Bypass the 60s REST PR commit-set cache in gh_meta_cache.json",
    )
    sp_wt.add_argument(
        "--force",
        action="store_true",
        help="Alias for --no-cache",
    )
    sp_wt.add_argument(
        "--no-install-hooks",
        action="store_true",
        help="Skip auto-installing worktree pre-push receipt hooks",
    )
    sp_wt.add_argument("--json", action="store_true")
    sp_wt.set_defaults(func=cmd_worktrees)

    sp_cpr = sub.add_parser(
        "check-push-receipt",
        help="Verify that a commit SHA has a verify-gate pass receipt before git push",
    )
    sp_cpr.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_cpr.add_argument("--sha", default="", help="Commit SHA being pushed (defaults to HEAD)")
    sp_cpr.add_argument("--ref", default="", help="Git ref being pushed")
    sp_cpr.add_argument("--worktree", default=None, help="Target worktree path")
    sp_cpr.add_argument("--json", action="store_true")
    sp_cpr.set_defaults(func=cmd_check_push_receipt)

    sp_acp = sub.add_parser(
        "audit-ci-parity",
        help="Audit .github/workflows/*.yml tools against local gate_command and path_gates",
    )
    sp_acp.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_acp.add_argument("--json", action="store_true")
    sp_acp.set_defaults(func=cmd_audit_ci_parity)

    sp_vg = sub.add_parser(
        "verify-gate",
        help="Run project gate_command plus assigned-file drift, lock, and test-deletion checks",
    )
    sp_vg.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_vg.add_argument("--issue", type=int, required=True)
    sp_vg.add_argument("--worktree", default=None, help="Target branch worktree path")
    sp_vg.add_argument("--base", default=None, help="Base git ref (defaults to origin/<base>)")
    sp_vg.add_argument("--assigned-files", nargs="*", default=None)
    sp_vg.add_argument("--locked-files", nargs="*", default=None)
    sp_vg.add_argument("--allow-test-deletion", action="store_true")
    sp_vg.add_argument("--allow-secret-literals", action="store_true")
    sp_vg.add_argument("--skip-command", action="store_true")
    sp_vg.add_argument("--gate-command", default=None)
    sp_vg.add_argument(
        "--max-parallel-gates",
        type=_parse_max_parallel_gates_arg,
        default=None,
        help="Max concurrent verify-gate executions across worktrees (positive integer or 'auto')",
    )
    sp_vg.add_argument(
        "--timeout-seconds",
        type=int,
        default=None,
        help="Stop a gate command, and every process it started, after this many seconds "
        "(default: gate_timeout_seconds in coordinator.json, else 900)",
    )
    sp_vg.add_argument("--json", action="store_true")
    sp_vg.set_defaults(func=cmd_verify_gate)

    sp_bd = sub.add_parser(
        "board",
        help="Local JSONL fallback board (.agents/coordinator/runtime/board.jsonl)",
    )
    sp_bd.add_argument(
        "board_action",
        nargs="?",
        choices=["post", "read"],
        default=None,
        help="Optional positional mode ('post' or 'read')",
    )
    mode = sp_bd.add_mutually_exclusive_group()
    mode.add_argument("--post", action="store_true", help="Append a message to the local board")
    mode.add_argument("--read", action="store_true", help="Read messages from the local board")
    sp_bd.add_argument("--author", default=None, help="Sender handle (e.g., coordinator, dev-42)")
    sp_bd.add_argument("--message", default=None, help="Message body for --post")
    sp_bd.add_argument("--issue", type=int, default=None, help="Issue number scope")
    sp_bd.add_argument("--pr", type=int, default=None, help="Optional PR number for --event")
    sp_bd.add_argument(
        "--event",
        type=str.upper,
        choices=TRANSITION_EVENTS,
        default=None,
        help="Optional typed gate transition to record in transitions.jsonl alongside board post",
    )
    sp_bd.add_argument("--head", default="", help="Optional commit SHA for --event")
    sp_bd.add_argument("--reason", default="", help="Optional transition reason for --event")
    sp_bd.add_argument("--origin", default="", help="Cause for --event (see transition --help)")
    sp_bd.add_argument(
        "--round", type=int, default=None, help="Review round number, kept in its own field"
    )
    sp_bd.add_argument(
        "--test-category",
        default="",
        help="For TESTS_CHANGES_NEEDED: MOCK_DRIFT|MISSING_AC|WEAK_ASSERTION|ASYMMETRY|RACE_CLOCK",
    )
    sp_bd.add_argument(
        "--trigger",
        default="",
        help="For BOUNCE: what set it off, as a short label (FAILING_CI, BOT_BLOCKER, ...)",
    )
    sp_bd.add_argument("--channel", default="main", help="Logical channel name")
    sp_bd.add_argument("--kind", default="post", help="Message kind (post or brief)")
    sp_bd.add_argument("--since", type=int, default=0, help="Return messages with seq > since")
    sp_bd.add_argument("--mentions", default=None, help="Filter messages mentioning @handle")
    sp_bd.add_argument("--board-file", default=None, help="Override path to board.jsonl")
    sp_bd.add_argument(
        "--transitions-file", default=None, help="Override path to transitions.jsonl"
    )
    sp_bd.add_argument(
        "--force",
        action="store_true",
        help="Record --event TAKEOVER without the Ready check. Needs --reason, and the "
        "record is marked as forced (manual recovery only; prefer promote-ready)",
    )
    sp_bd.add_argument("--json", action="store_true")
    sp_bd.set_defaults(func=cmd_board)

    sp_tr = sub.add_parser(
        "transition",
        help="Append typed gate transition (.agents/coordinator/runtime/transitions.jsonl)",
    )
    sp_tr.add_argument("--issue", type=int, required=True, help="Ticket issue number")
    sp_tr.add_argument("--pr", type=int, default=None, help="Optional pull request number")
    sp_tr.add_argument(
        "--event",
        type=str.upper,
        choices=TRANSITION_EVENTS,
        required=True,
        help="Typed gate transition event",
    )
    sp_tr.add_argument("--head", default="", help="Optional commit SHA")
    sp_tr.add_argument("--agent", default="coordinator", help="Emitting role handle")
    sp_tr.add_argument(
        "--reason",
        default="",
        help=(
            "Why. For TESTS_CHANGES_NEEDED, ADV_CHANGES_NEEDED and BOUNCE it is required: one "
            "sentence that names the finding"
        ),
    )
    sp_tr.add_argument(
        "--round", type=int, default=None, help="Review round number, kept in its own field"
    )
    sp_tr.add_argument(
        "--test-category",
        default="",
        help="For TESTS_CHANGES_NEEDED: MOCK_DRIFT|MISSING_AC|WEAK_ASSERTION|ASYMMETRY|RACE_CLOCK",
    )
    sp_tr.add_argument(
        "--trigger",
        default="",
        help="For BOUNCE: what set it off, as a short label (FAILING_CI, BOT_BLOCKER, ...)",
    )
    sp_tr.add_argument(
        "--origin",
        default="",
        help="Optional origin: SPEC|PLAN|WEAK_TESTS|CODE_BUG|INFRA, or for "
        "TESTS_CHANGES_NEEDED also MOCK_DRIFT|MISSING_AC|WEAK_ASSERTION|ASYMMETRY|RACE_CLOCK",
    )
    sp_tr.add_argument(
        "--post",
        action="store_true",
        help="Also append a matching message to .agents/coordinator/runtime/board.jsonl",
    )
    sp_tr.add_argument("--message", default=None, help="Optional board message override for --post")
    sp_tr.add_argument("--channel", default="main", help="Logical board channel for --post")
    sp_tr.add_argument("--board-file", default=None, help="Override path to board.jsonl")
    sp_tr.add_argument(
        "--transitions-file", default=None, help="Override path to transitions.jsonl"
    )
    sp_tr.add_argument(
        "--force",
        action="store_true",
        help="Record TAKEOVER without the Ready check. Needs --reason, and the record is "
        "marked as forced (manual recovery only; prefer promote-ready)",
    )
    sp_tr.add_argument("--json", action="store_true")
    sp_tr.set_defaults(func=cmd_transition)

    sp_pr = sub.add_parser(
        "promote-ready",
        help="Flip a Draft PR to Ready only when the local gate, adversarial LGTM, CI, and "
        "review threads are all clear, then record TAKEOVER",
    )
    sp_pr.add_argument("--pr", type=int, required=True, help="Pull request number")
    sp_pr.add_argument("--issue", type=int, default=None, help="Ticket issue number for TAKEOVER")
    sp_pr.add_argument("--agent", default="coordinator", help="Emitting role handle")
    sp_pr.add_argument(
        "--request-reviewers",
        action="store_true",
        help="Also request owner_login / default_reviewers (skipped when dry_run is on)",
    )
    sp_pr.add_argument("--repo-dir", dest="sub_repo_dir", default=None)
    sp_pr.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_pr.add_argument("--no-fetch", action="store_true", help="Skip git fetch origin")
    sp_pr.add_argument("--json", action="store_true")
    sp_pr.set_defaults(func=cmd_promote_ready)

    sp_w = sub.add_parser(
        "watch",
        help="Wait over REST (no GraphQL, no model tokens) until an open PR changes, a settle "
        "window ends, or --max-wait passes",
    )
    sp_w.add_argument("--interval", type=float, default=30.0, help="Seconds between polls")
    sp_w.add_argument(
        "--max-wait", type=float, default=1800.0, help="Give up after this many seconds"
    )
    sp_w.add_argument("--pr", type=int, action="append", default=None, help="Watch only this PR")
    sp_w.add_argument("--state-file", default=None, help="Override path to watch_state.json")
    sp_w.add_argument("--once", action="store_true", help="Poll one time and exit")
    sp_w.add_argument("--repo-dir", dest="sub_repo_dir", default=None)
    sp_w.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_w.add_argument("--json", action="store_true")
    sp_w.set_defaults(func=cmd_watch)

    sp_re = sub.add_parser(
        "record-escape",
        help="Capture post-Adv-LGTM human review escape substance to human_escapes.jsonl",
    )
    sp_re.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_re.add_argument("--pr", type=int, required=True, help="Pull request number")
    sp_re.add_argument("--issue", type=int, default=None, help="Optional originating issue number")
    sp_re.add_argument("--dev-model", default="", help="Optional developer worker model")
    sp_re.add_argument("--adv-model", default="", help="Optional adversarial reviewer model")
    sp_re.add_argument("--escapes-file", default=None, help="Override path to human_escapes.jsonl")
    sp_re.add_argument("--json", action="store_true")
    sp_re.set_defaults(func=cmd_record_escape)

    sp_es = sub.add_parser(
        "escapes",
        help="List or mark distilled human review escapes (human_escapes.jsonl)",
    )
    sp_es.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_es.add_argument(
        "--undistilled",
        action="store_true",
        help="List only escapes with distilled == false",
    )
    sp_es.add_argument(
        "--mark-distilled",
        type=int,
        default=None,
        metavar="PR",
        help="Mark PR's captured human escape as distilled: true",
    )
    sp_es.add_argument(
        "--cause",
        choices=("code", "process"),
        default=None,
        help="With --mark-distilled or --set-cause: what the escape was about",
    )
    sp_es.add_argument(
        "--set-cause",
        type=int,
        default=None,
        metavar="PR",
        help="Set or change the cause of PR's escape record (needs --cause)",
    )
    sp_es.add_argument("--escapes-file", default=None, help="Override path to human_escapes.jsonl")
    sp_es.add_argument(
        "--reclassify",
        action="store_true",
        help=(
            "Re-check every stored record against the current rules and print what changed. "
            "Each pull request is read again from the code host"
        ),
    )
    sp_es.add_argument(
        "--dry-run",
        action="store_true",
        help="With --reclassify: print what would change and save nothing",
    )
    sp_es.add_argument(
        "--all-merged",
        action="store_true",
        help=(
            "With --reclassify: also read every merged pull request on record and add a "
            "record for each escape or follow-up that has none"
        ),
    )
    sp_es.add_argument(
        "--leave-unhandled",
        action="store_true",
        help=(
            "With --all-merged: do not mark the added records as handled, so the "
            "coordinator is asked to distil them"
        ),
    )
    sp_es.add_argument(
        "--offline",
        action="store_true",
        help="With --reclassify: decide from the stored records alone, without the code host",
    )
    sp_es.add_argument("--json", action="store_true")
    sp_es.set_defaults(func=cmd_escapes)

    sp_rcf = sub.add_parser(
        "record-ci-failure",
        help="Capture and classify failing PR CI checks into ci_failures.jsonl",
    )
    sp_rcf.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_rcf.add_argument("--pr", type=int, required=True, help="Pull request number")
    sp_rcf.add_argument("--issue", type=int, default=None, help="Originating issue number")
    sp_rcf.add_argument(
        "--category",
        type=str.upper,
        choices=["AUTO", *CI_FAILURE_CATEGORIES],
        default="AUTO",
        help="Optional explicit classification override",
    )
    sp_rcf.add_argument("--ci-file", default=None, help="Override path to ci_failures.jsonl")
    sp_rcf.add_argument("--json", action="store_true")
    sp_rcf.set_defaults(func=cmd_record_ci_failure)

    sp_cif = sub.add_parser(
        "ci-failures",
        help="List or resolve captured CI failures (ci_failures.jsonl)",
    )
    sp_cif.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_cif.add_argument(
        "--undistilled",
        action="store_true",
        help="List only unresolved CI failures needing a pitfall, gate check, or filed issue",
    )
    sp_cif.add_argument(
        "--mark-resolved",
        default=None,
        metavar="ID_OR_PR",
        help="Mark CI failure record ID (or PR number) as resolved",
    )
    sp_cif.add_argument(
        "--resolution-kind",
        choices=CI_RESOLUTION_KINDS,
        default="pitfall",
        help="Durable artifact produced (pitfall, gate_check, issue, transient)",
    )
    sp_cif.add_argument(
        "--resolution-ref",
        default="",
        help="Issue number (e.g. '#340') or rule/check reference",
    )
    sp_cif.add_argument("--ci-file", default=None, help="Override path to ci_failures.jsonl")
    sp_cif.add_argument("--json", action="store_true")
    sp_cif.set_defaults(func=cmd_ci_failures)

    sp_pf = sub.add_parser(
        "pitfalls",
        help="Read area-scoped + global guardrails from review-pitfalls.md",
    )
    sp_pf.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_pf.add_argument(
        "--issue",
        type=int,
        default=None,
        help="Auto-fetch issue #<N>'s area:* labels (falls back to full file if offline)",
    )
    sp_pf.add_argument(
        "--area",
        action="append",
        default=None,
        help="Explicit area:<slug> filter (repeatable or comma-separated)",
    )
    sp_pf.add_argument(
        "--all",
        action="store_true",
        help="Return all sections of review-pitfalls.md without filtering",
    )
    sp_pf.add_argument(
        "--pitfalls-file",
        default=None,
        help="Override path to review-pitfalls.md (or set COORDINATOR_PITFALLS_PATH)",
    )
    sp_pf.add_argument(
        "--audit",
        action="store_true",
        help="Report bullet count, size, per-area counts, and untagged bullets against the budget",
    )
    sp_pf.add_argument(
        "--add",
        default=None,
        metavar="RULE",
        help="Add one validated single-line guardrail bullet under --area <slug> within budget",
    )
    sp_pf.add_argument(
        "--origin",
        default="",
        help="Optional bounce origin prefix for --add (SPEC, PLAN, WEAK_TESTS, CODE_BUG, INFRA)",
    )
    sp_pf.add_argument("--json", action="store_true")
    sp_pf.set_defaults(func=cmd_pitfalls)

    sp_oa = sub.add_parser(
        "operator-action",
        help="List or report Coordinator outcomes for Scorecard operator actions",
    )
    sp_oa.add_argument("--repo-dir", dest="sub_repo_dir", default=None)
    sp_oa.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_oa.add_argument("--list", dest="list_actions", action="store_true")
    sp_oa.add_argument("--id", dest="action_id", default="", help="Canonical <action>::<key> ID")
    sp_oa.add_argument("--action", dest="action_name", default="", help="Operator action name")
    sp_oa.add_argument("--key", dest="item_key", default="", help="Scorecard item key")
    sp_oa.add_argument(
        "--state",
        choices=OPERATOR_ACTION_REPORT_STATES,
        default=None,
        help="New state reported by the Coordinator (acknowledged, done, declined)",
    )
    sp_oa.add_argument(
        "--link",
        default="",
        help="Durable artifact path, PR/issue ref, or URL (required when --state done)",
    )
    sp_oa.add_argument(
        "--reason",
        default="",
        help="Why the action was declined (required when --state declined) or completion note",
    )
    sp_oa.add_argument("--area", default="", help="Optional area:<slug> for effect tracking")
    sp_oa.add_argument("--metric", default="", help="Optional baseline measure key")
    sp_oa.add_argument("--baseline-value", type=float, default=None)
    sp_oa.add_argument("--state-file", default=None, help="Override path to operator_state.json")
    sp_oa.add_argument("--json", action="store_true")
    sp_oa.set_defaults(func=cmd_operator_action)

    sp_la = sub.add_parser(
        "label-areas",
        help="Propose area:* labels for open issues that have none (add them with --apply)",
    )
    sp_la.add_argument("--apply", action="store_true", help="Create and add the proposed labels")
    sp_la.add_argument("--repo-dir", dest="sub_repo_dir", default=None)
    sp_la.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_la.add_argument("--json", action="store_true")
    sp_la.set_defaults(func=cmd_label_areas)

    sp_sc = sub.add_parser(
        "scorecard",
        help="Print the board Scorecard: KPIs, pitfalls file health, and the Do / Don't brief",
    )
    sp_sc.add_argument("--window", choices=("all", "last20"), default="all")
    sp_sc.add_argument(
        "--ledger-file",
        default=None,
        help="Read this board history file instead of the project's (it is never changed)",
    )
    sp_sc.add_argument(
        "--full",
        action="store_true",
        help="With --json, give every item of the long lists instead of the first few",
    )
    sp_sc.add_argument("--repo-dir", dest="sub_repo_dir", default=None)
    sp_sc.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_sc.add_argument("--json", action="store_true")
    sp_sc.set_defaults(func=cmd_scorecard)

    sp_ap = sub.add_parser(
        "audit-project-data",
        help=(
            "Audit saved board history and operator state with no evidence in this project, "
            "and optionally remove listed items after making verified copies"
        ),
    )
    sp_ap.add_argument("--repo-dir", dest="sub_repo_dir", default=None)
    sp_ap.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_ap.add_argument("--json", action="store_true")
    sp_ap.add_argument(
        "--remove",
        action="store_true",
        help="Remove listed items after copying each changed file (requires --report-fingerprint)",
    )
    sp_ap.add_argument(
        "--report-fingerprint",
        default=None,
        help="SHA-256 fingerprint printed by the read-only audit run",
    )
    sp_ap.add_argument(
        "--remove-mark",
        action="append",
        default=[],
        help="Remove one listed Scorecard mark (<field>:<key> or unique <key>; repeatable)",
    )
    sp_ap.add_argument(
        "--remove-lane",
        action="append",
        default=[],
        help="Remove one listed unknown work lane by slug (repeatable)",
    )
    sp_ap.set_defaults(func=cmd_audit_project_data)

    sp_md = sub.add_parser(
        "models",
        help="Discover live model quota pools and select cross-family or override reviewer model",
    )
    sp_md.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_md.add_argument("--dev-model", default="", help="Developer model ID or vendor family")
    sp_md.add_argument(
        "--issue", type=int, default=None, help="Infer dev-<issue> model if recorded"
    )
    sp_md.add_argument(
        "--role",
        choices=["test-rev", "adv-rev", "adv-rerev", "dev"],
        default="adv-rev",
    )
    cf_grp = sp_md.add_mutually_exclusive_group()
    cf_grp.add_argument(
        "--no-cross-family",
        action="store_true",
        help="One-off operator override disabling strict opposite-family selection",
    )
    cf_grp.add_argument(
        "--force-cross-family",
        action="store_true",
        help="Force cross-family selection even if coordinator.local.json disabled it",
    )
    sp_md.add_argument("--json", action="store_true")
    sp_md.set_defaults(func=cmd_models)

    sp_rw = sub.add_parser(
        "register-worker",
        help="Record or update a local worker in .agents/coordinator/runtime/members.json",
    )
    sp_rw.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_rw.add_argument("--name", required=True, help="Worker handle (e.g. dev-31, adv-rev-31)")
    sp_rw.add_argument("--model", required=True, help="Catalog model ID or tier")
    sp_rw.add_argument("--role", default="worker", help="Worker role (dev, test-rev, adv-rev)")
    sp_rw.add_argument("--conversation-id", default="", help="Optional conversation UUID")
    sp_rw.add_argument(
        "--state",
        choices=["working", "waiting", "killed"],
        default="working",
        help="Worker lifecycle state",
    )
    sp_rw.add_argument("--json", action="store_true")
    sp_rw.set_defaults(func=cmd_register_worker)

    sp_sr = sub.add_parser(
        "spawn-reviewer",
        help="Spawn a fresh-context cross-family reviewer conversation via agentapi",
    )
    sp_sr.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_sr.add_argument("--issue", type=int, required=True, help="Ticket issue number")
    sp_sr.add_argument("--pr", type=int, default=None, help="Optional pull request number")
    sp_sr.add_argument(
        "--role",
        choices=["test-rev", "adv-rev", "adv-rerev"],
        required=True,
        help="Reviewer gate role",
    )
    sp_sr.add_argument("--name", default="", help="Optional explicit worker handle override")
    sp_sr.add_argument("--dev-model", default="", help="Developer model ID or family")
    sp_sr.add_argument("--model", default="", help="Explicit catalog model ID override")
    sp_sr.add_argument("--prompt", default="", help="Blind reviewer brief text")
    sp_sr.add_argument("--prompt-file", default=None, help="Read reviewer brief from file")
    sp_sr.add_argument(
        "--coordinator-conv",
        default="",
        help="Coordinator conversation UUID for reactive wakeup on completion",
    )
    sr_cf = sp_sr.add_mutually_exclusive_group()
    sr_cf.add_argument("--no-cross-family", action="store_true")
    sr_cf.add_argument("--force-cross-family", action="store_true")
    sp_sr.add_argument("--json", action="store_true")
    sp_sr.set_defaults(func=cmd_spawn_reviewer)

    # --repo-dir is a global flag, but it is easy to type it after the subcommand. Accept
    # it in both places on every subcommand.
    for sub_parser in sub.choices.values():
        if "--repo-dir" not in sub_parser._option_string_actions:
            sub_parser.add_argument(
                "--repo-dir",
                dest="sub_repo_dir",
                default=None,
                help="Target git repository directory (same as the global --repo-dir)",
            )

    return p


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    if getattr(args, "sub_repo_dir", None) and not getattr(args, "repo_dir", None):
        args.repo_dir = args.sub_repo_dir
    return int(args.func(args))


if __name__ == "__main__":
    raise SystemExit(main())
