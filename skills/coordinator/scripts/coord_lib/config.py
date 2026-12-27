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

"""Repository discovery, settings loading, project setup, and GitHub CLI helpers."""

from __future__ import annotations

import argparse
import fcntl
import json
import os
import re
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import coord_lib.path_policy as _policy
import coord_lib.workflow_profiles as _profiles
from coord_lib import cli_attr
from coord_lib.gate_settings import GATE_SETTINGS_DEFAULTS, apply_gate_settings_info
from coord_lib.path_policy import DEFAULT_FAST_TRACK_GLOBS, fast_track_globs_warnings

UTC = timezone.utc
SCRIPT_DIR = Path(__file__).resolve().parents[1]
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
    **GATE_SETTINGS_DEFAULTS,
    **_profiles.WORKFLOW_PROFILE_DEFAULTS,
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
    "auto_merge": False,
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
    "sensitive_paths": None,
    "generated_file_globs": None,
    "fast_track_globs": list(DEFAULT_FAST_TRACK_GLOBS),
    "nit_collector_issues": {"default": None},
    "ready_labels": [],
    "human_only_labels": ["ready-for-human", "human-only"],
    "human_review_labels": ["needs-human-review"],
    "epic_labels": ["epic", "nit-collector"],
    "bot_logins": [
        "github-actions",
        "github-actions[bot]",
        "dependabot[bot]",
        "renovate[bot]",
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


def _strip_dot_slash(path: str, *, strip_leading_slash: bool = False) -> str:
    """Strip leading `./` segments without stripping leading dots from dotfiles."""
    return _policy.strip_dot_slash(path, strip_leading_slash=strip_leading_slash)


def matches_path_pattern(rel_path: str, pattern: str) -> bool:
    """Match a POSIX relative path against exact, `dir/**`, `**/glob`, or fnmatch patterns."""
    return _policy.matches_path_pattern(rel_path, pattern)


def matches_any_pattern(rel_path: str, patterns: list[str] | tuple[str, ...]) -> bool:
    return _policy.matches_any_pattern(rel_path, patterns)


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
            origin_info = cli_attr("_try_git_origin", _try_git_origin)(repo_root)
            host = origin_info.host if origin_info else "github.com"
            return RemoteRepoInfo(host=host, owner=parts[0], name=parts[1])
        if len(parts) == 3 and "://" not in raw and ":" not in raw:
            return RemoteRepoInfo(host=parts[0], owner=parts[1], name=parts[2])
        info = parse_git_remote_url(raw)
        _show_remote_host_notice(raw)
        return info

    origin_info = cli_attr("_try_git_origin", _try_git_origin)(repo_root)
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
        if is_gql_call and cli_attr("_says_pull_request_is_gone")(last_err):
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
    raw = cli_attr("run_gh_cli", run_gh_cli)(gh_cli, api_args, retries=retries, timeout=timeout)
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


def normalized_human_review_labels(cfg: dict[str, Any] | None) -> list[str]:
    """The `human_review_labels` setting as trimmed lower-case names, each once.

    Omitting the key (or setting it to None) falls back to DEFAULT_CONFIG; an explicit
    empty list `[]` disables label-based holds.
    """
    if (
        not isinstance(cfg, dict)
        or "human_review_labels" not in cfg
        or cfg.get("human_review_labels") is None
    ):
        return normalized_label_names(DEFAULT_CONFIG, "human_review_labels")
    return normalized_label_names(cfg, "human_review_labels")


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
        data = cli_attr("gh_rest_json", gh_rest_json)(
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
        raw = cli_attr("run_gh_cli", run_gh_cli)(gh_cli, api_args, retries=2)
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
        if cli_attr("_says_pull_request_is_gone")(f"GraphQL failed: {last_err}"):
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
        if repo_root is None or cli_attr("_is_inside_temp_dir", _is_inside_temp_dir)(repo_root):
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
                cur["last_good_sync_utc"] = cli_attr("_utc_now", _utc_now)().strftime(
                    "%Y-%m-%dT%H:%M:%SZ"
                )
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
        rl = cli_attr("gh_rest_json", gh_rest_json)(gh_cli, "rate_limit", host=remote.host)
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
        rl = cli_attr("gh_rest_json", gh_rest_json)(gh_cli, "rate_limit", host=remote.host)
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
    bot_logins: set[str] | list[str],
    *,
    author_type: str = "",
    head_branch: str = "",
    require_allowlist: bool = True,
) -> bool:
    del head_branch
    norm_type = (author_type or "").strip().lower()
    if norm_type and norm_type != "bot":
        return False
    if not require_allowlist and norm_type == "bot":
        return True
    if not login:
        return False
    norm_login = login.strip().lower()
    norm_bots = {str(b).strip().lower() for b in bot_logins if b and str(b).strip()}
    if not require_allowlist:
        return (
            norm_login in norm_bots or norm_login.endswith("[bot]") or norm_login.startswith("app/")
        )
    if not norm_bots:
        return False
    if norm_type == "bot":
        bare_login = norm_login.removeprefix("app/").removesuffix("[bot]")
        bare_bots = {b.removeprefix("app/").removesuffix("[bot]") for b in norm_bots}
        return norm_login in norm_bots or (bool(bare_login) and bare_login in bare_bots)
    return norm_login in norm_bots


_FENCED_CODE_RE = re.compile(
    r"(?ms)^ {0,3}(?:(`{3,})[^`\n]*\n.*?(?:^ {0,3}\1`*[ \t]*$|\Z)"
    r"|(~{3,})[^\n]*\n.*?(?:^ {0,3}\2~*[ \t]*$|\Z))"
)
_INLINE_CODE_RE = re.compile(r"(`+)([^`]*)\1")
_ISSUE_RANGE_LOOKAHEAD = r"(?!\s*(?:[-\u2013\u2014]|\.\.)\s*#\d)"


def _strip_markdown_code(text: str) -> str:
    """Remove Markdown fenced code blocks and inline code spans (preserving bare `#N`)."""
    if not text:
        return ""
    sub = lambda m: m.group(2).strip() if re.fullmatch(r"#\d+", m.group(2).strip()) else " "  # noqa: E731
    no_f = _FENCED_CODE_RE.sub("\n", text.replace("\r\n", "\n"))
    return "\n\n".join(_INLINE_CODE_RE.sub(sub, p) for p in re.split(r"\n[ \t]*\n", no_f))


def select_primary_pr_issue(
    issues: set[int] | list[int] | tuple[int, ...], *, title: str = "", branch: str = ""
) -> int | None:
    """Pick the primary issue for a PR, preferring branch or title matches over min(issues)."""
    cands = sorted({int(n) for n in issues if isinstance(n, int) and n > 0})
    if len(cands) <= 1:
        return cands[0] if cands else None
    m_b = re.match(
        r"^(?:refs/heads/)?(?:[a-z][a-z0-9._-]*/|(?:dev|test-rev|adv-(?:re)?rev)-)(\d+)(?:[-/]|$)",
        (branch or "").strip(),
        re.IGNORECASE,
    )
    if m_b and int(m_b.group(1)) in cands:
        return int(m_b.group(1))
    for m_t in re.finditer(rf"#(\d+)\b{_ISSUE_RANGE_LOOKAHEAD}", _strip_markdown_code(title or "")):
        if int(m_t.group(1)) in cands:
            return int(m_t.group(1))
    return cands[0]


def extract_pr_issue_refs(
    title: str,
    body: str,
    branch: str,
    nit_tracker_numbers: set[int] | None = None,
    *,
    closing_issues_references: dict[str, Any] | None = None,
) -> tuple[set[int], set[int]]:
    """Return (closing_refs, closing_or_related_or_branch_refs)."""
    skip_nums = nit_tracker_numbers or set()
    clean_title = _strip_markdown_code(title)
    text = f"{clean_title}\n{_strip_markdown_code(body)}"
    nodes = (
        closing_issues_references.get("nodes")
        if isinstance(closing_issues_references, dict)
        else None
    )
    closing = {
        int(n["number"])
        for n in (nodes or [])
        if isinstance(n, dict) and isinstance(n.get("number"), int) and n["number"] > 0
    }
    if not closing:
        closing = {
            int(m.group(1))
            for m in re.finditer(
                rf"(?i)\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#(\d+)\b{_ISSUE_RANGE_LOOKAHEAD}",
                text,
            )
        }
    related: set[int] = set()
    for m in re.finditer(
        rf"(?i)\b(?:part\s+of|refs?|addresses)\s+#(\d+)\b{_ISSUE_RANGE_LOOKAHEAD}", text
    ):
        if int(m.group(1)) not in skip_nums:
            related.add(int(m.group(1)))
    for m in re.finditer(r"\(#(\d+(?:\s*,\s*#\d+)*)\)", clean_title):
        related.update(int(x) for x in re.findall(r"#(\d+)", m.group(1)) if int(x) not in skip_nums)
    m_branch = re.match(r"^(?:feat|fix|chore|refactor|test|docs)/(\d+)(?:[-/]|$)", branch)
    if m_branch and int(m_branch.group(1)) not in skip_nums:
        related.add(int(m_branch.group(1)))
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
    " nodes{ number title body headRefName isDraft"
    " closingIssuesReferences(first:20){nodes{number}} } } } }"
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

    field_resp = cli_attr("gql", gql)(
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
        resp = cli_attr("gql", gql)(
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
        starter_cfg.update(_profiles.init_profile_preset(args))
        if set_up_earlier:
            starter_cfg["ready_labels"] = kept_ready_labels
        else:
            # A new project: on a public repository anyone can file an issue, so only
            # issues that carry the ready label are dispatched. No answer counts as public.
            # The machine's own file may name the code host command to use.
            local_layer = _read_config_layer(resolve_local_config_path(repo_root))
            visibility = cli_attr("repo_visibility", repo_visibility)(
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
    profile_info = _profiles.finish_init_profile(
        repo_root, args, starter_cfg is not None, created, skipped
    )

    # The setting as the commands will read it, the local file included. A file that
    # cannot be read is left out; the other one still counts.
    effective_cfg = load_config_layers_leniently(repo_root)
    ready_labels = normalized_ready_labels(effective_cfg)
    ready_warning: str | None = None
    if set_up_earlier and not ready_labels:
        visibility = cli_attr("repo_visibility", repo_visibility)(
            remote, resolve_gh_cli(getattr(args, "gh_cli", None), effective_cfg)
        )
        ready_warning = ready_labels_warning(visibility)

    # A project with no merged pull requests on record has nothing to sweep for escapes:
    # every merge from now on is watched as it happens. Note that here, so the Scorecard
    # never withholds the escape rate of such a project. A project that already has merges
    # gets no file: it must be swept once (`escapes --reclassify --all-merged`). A file
    # that is already there is never replaced, not even with --force.
    sweep_path = runtime_dir / cli_attr("ESCAPE_SWEEP_FILE")
    if not sweep_path.exists() and cli_attr("project_has_no_merges_on_record")(repo_root):
        # With no remote yet, the project's address is a stand-in. The file then names
        # no project, so it still holds once the real address is set.
        stand_in = RemoteRepoInfo(host="github.com", owner="local", name=repo_root.name)
        slug = "" if remote == stand_in else remote.repo_slug
        cli_attr("write_escape_sweep_file")(sweep_path, slug, 0, written_by="init")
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
        **profile_info,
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
        "config_warnings": fast_track_globs_warnings(cfg),
        "nit_collector_issues": dict(cfg.get("nit_collector_issues") or {}),
        "tracker_issue_numbers": list(cfg.get("tracker_issue_numbers") or []),
        "settle_seconds": _resolve_settle_seconds(cfg),
        "ci": "auto" if _ci_required(cfg) else "none",
        "ci_required": _ci_required(cfg),
        "dry_run": bool(cfg.get("dry_run", False)),
        "auto_merge": bool(cfg.get("auto_merge", False)),
        "human_review_labels": list(
            cfg.get("human_review_labels")
            if "human_review_labels" in cfg and cfg.get("human_review_labels") is not None
            else DEFAULT_CONFIG["human_review_labels"]
        ),
        "cross_family_review": bool(cfg.get("cross_family_review", True)),
        "min_cross_family_quota_pct": int(cfg.get("min_cross_family_quota_pct", 15)),
        "merged_retention_hours": float(cfg.get("merged_retention_hours", 24)),
        "config_path": str(cfg_path) if cfg_path.is_file() else None,
        "local_config_path": str(local_cfg_path) if local_cfg_path.is_file() else None,
        "pitfalls_path": str(pitfalls_path) if pitfalls_path.is_file() else None,
    }
    apply_gate_settings_info(payload, cfg)
    _profiles.apply_workflow_profile_info(payload, cfg)
    if args.json:
        print(json.dumps(payload, indent=2))
    else:
        for k, v in payload.items():
            print(f"{k}: {v}")
        for warning in payload["config_warnings"]:
            print(f"WARNING: {warning}")
    return 0
