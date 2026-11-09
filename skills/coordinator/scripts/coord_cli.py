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
import fcntl
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass
from datetime import datetime, timezone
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
    "project_id": None,
    "owner_login": None,
    "default_reviewers": [],
    "teammate_logins": [],
    "tracker_issue_numbers": [],
    "settle_seconds": 300,
    "dry_run": False,
    "auto_merge": True,
    "cross_family_review": True,
    "min_cross_family_quota_pct": 15,
    "merged_retention_hours": 24,
    "worktree_root": None,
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


def parse_git_remote_url(remote_url: str) -> RemoteRepoInfo:
    """Parse HTTPS, SSH URL, or SCP-style git remote URL into host/owner/name."""
    raw = remote_url.strip()
    if not raw:
        raise ValueError("Empty git remote URL")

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

    cleaned = path_part.strip().strip("/")
    if cleaned.endswith(".git"):
        cleaned = cleaned[:-4]
    segments = [seg for seg in cleaned.split("/") if seg]
    if not host or len(segments) < 2:
        raise ValueError(f"Unsupported git remote URL format: {remote_url!r}")

    owner = segments[-2]
    name = segments[-1]
    return RemoteRepoInfo(host=host, owner=owner, name=name)


def discover_repo_root(start_dir: Path | None = None) -> Path:
    """Resolve the git repository root containing start_dir (or cwd)."""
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
        return parse_git_remote_url(proc.stdout.strip())
    except ValueError:
        return None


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
        return parse_git_remote_url(raw)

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


def _resolve_settle_seconds(cfg: dict[str, Any]) -> int:
    raw_val = cfg.get("settle_seconds")
    if raw_val is None or raw_val == "":
        return 300
    return max(0, int(raw_val))


def _merge_config_layer(merged: dict[str, Any], layer: dict[str, Any]) -> None:
    for key, val in layer.items():
        if key == "bot_logins" and isinstance(val, list):
            merged["bot_logins"] = sorted(set(merged["bot_logins"]) | {str(x) for x in val})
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
    if not merged.get("base_branch"):
        merged["base_branch"] = "main"
    return merged


_load_config = load_coordinator_config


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


def run_gh_cli(
    gh_cli: str,
    gh_args: list[str],
    *,
    retries: int = 4,
    cwd: Path | None = None,
) -> str:
    cmd = [gh_cli, *gh_args]
    env = _gh_env()
    run_cwd = str(cwd) if cwd and cwd.exists() else tempfile.gettempdir()
    last_err = ""
    for attempt in range(retries):
        proc = subprocess.run(cmd, capture_output=True, text=True, env=env, cwd=run_cwd)
        out = proc.stdout.strip()
        if proc.returncode == 0 and not out.startswith("<!DOCTYPE html"):
            return proc.stdout
        last_err = proc.stderr.strip() or out[:300]
        time.sleep(0.6 * (attempt + 1))
    raise RuntimeError(f"{gh_cli} command failed ({' '.join(gh_args[:4])}): {last_err}")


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
        time.sleep(0.5 * (attempt + 1))
    raise RuntimeError(f"GraphQL failed: {last_err}")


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


def _is_bot_login(login: str, bot_logins: set[str]) -> bool:
    if not login:
        return False
    return login in bot_logins or login.endswith("[bot]") or login.startswith("app/")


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


def fetch_board_map(
    project_id: str | None,
    *,
    gh_cli: str = "gh",
    host: str = "github.com",
) -> tuple[str, dict[str, str], dict[int, dict[str, Any]]]:
    if not project_id:
        return "", {}, {}

    field = gql(
        'query($p:ID!){ node(id:$p){ ... on ProjectV2 { field(name:"Status"){'
        " ... on ProjectV2SingleSelectField { id options{id name} } } } } }",
        gh_cli=gh_cli,
        host=host,
        p=project_id,
    )["data"]["node"]["field"]
    options = {o["name"]: o["id"] for o in field["options"]}

    by_num: dict[int, dict[str, Any]] = {}
    cursor: str | None = None
    while True:
        after = f', after:"{cursor}"' if cursor else ""
        d = gql(
            f"query($p:ID!){{ node(id:$p){{ ... on ProjectV2 {{ items(first:100{after}){{"
            " pageInfo{hasNextPage endCursor} nodes{ id"
            ' fieldValueByName(name:"Status"){'
            " ... on ProjectV2ItemFieldSingleSelectValue { name } }"
            " content{ ... on Issue { number state title body"
            " blockedBy(first:50){nodes{number state}}"
            " closedByPullRequestsReferences(first:10, includeClosedPrs:false){"
            " nodes{ number state } } } } } } } } }",
            gh_cli=gh_cli,
            host=host,
            p=project_id,
        )["data"]["node"]["items"]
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
    repo_root = discover_repo_root(Path(args.repo).resolve() if args.repo else None)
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
    if args.force or not cfg_path.exists():
        template_cfg_path = TEMPLATES_DIR / "coordinator.example.json"
        if template_cfg_path.is_file():
            starter_cfg = json.loads(template_cfg_path.read_text(encoding="utf-8"))
        else:
            starter_cfg = json.loads(json.dumps(DEFAULT_CONFIG))
        starter_cfg["gate_command"] = detect_default_gate_command(repo_root)
        starter_cfg["base_branch"] = detect_default_branch(repo_root)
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

    remote = discover_remote_repo(repo_root)
    payload = {
        "repo_root": str(repo_root),
        "repo_slug": remote.repo_slug,
        "web_base_url": remote.web_base_url,
        "created": created,
        "skipped": skipped,
    }
    if args.json:
        print(json.dumps(payload, indent=2))
    else:
        print(f"Initialized Swarm Coordinator in {repo_root} ({remote.repo_slug})")
        for rel in created:
            print(f"  created: {rel}")
        for rel in skipped:
            print(f"  kept existing: {rel}")
    return 0


def cmd_info(args: argparse.Namespace) -> int:
    repo_root, cfg, remote, gh_cli, project_id = _runtime_context(args)
    explicit_cfg = getattr(args, "sub_config_file", None) or getattr(args, "config_file", None)
    cfg_path = resolve_config_path(repo_root, explicit_cfg)
    local_cfg_path = resolve_local_config_path(repo_root)
    pitfalls_path = resolve_pitfalls_path(repo_root)
    tickets_dir = resolve_tickets_dir(repo_root, cfg)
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
    elif raw_status in {"human-only", "ready-for-human"} and "ready-for-human" not in labels:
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
    base_branch = str(cfg.get("base_branch") or "main")
    nit_nums = _nit_tracker_numbers(cfg)
    epic_labels = {str(x) for x in (cfg.get("epic_labels") or [])}
    human_labels = {str(x) for x in (cfg.get("human_only_labels") or [])}
    teammate_logins = {str(x) for x in (cfg.get("teammate_logins") or [])}
    owner_login = str(cfg.get("owner_login") or "").strip()

    board_warning: str | None = None
    board_by_num: dict[int, dict[str, Any]] = {}
    pr_related_map: dict[int, list[int]] = {}
    in_flight_files: dict[str, list[int]] = {}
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
            in_flight_files[fp] = sorted(set(refs))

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
        try:
            _, _, board_by_num = fetch_board_map(project_id, gh_cli=gh_cli, host=remote.host)
        except RuntimeError as exc:
            board_warning = str(exc)
            board_by_num = {}

        open_prs = gql(
            "query($o:String!,$r:String!){ repository(owner:$o,name:$r){"
            " pullRequests(states:[OPEN],first:100){"
            " nodes{ number title body headRefName isDraft"
            " files(first:100){ nodes{ path } } } } } }",
            gh_cli=gh_cli,
            host=remote.host,
            o=remote.owner,
            r=remote.name,
        )["data"]["repository"]["pullRequests"]["nodes"]

        for pr in open_prs:
            _, related = extract_pr_issue_refs(
                pr.get("title") or "",
                pr.get("body") or "",
                pr.get("headRefName") or "",
                nit_nums,
            )
            for num in related:
                pr_related_map.setdefault(num, []).append(pr["number"])
            for fnode in (pr.get("files") or {}).get("nodes") or []:
                fpath = fnode.get("path")
                if fpath:
                    in_flight_files.setdefault(fpath, []).append(pr["number"])
        for fpath in in_flight_files:
            in_flight_files[fpath] = sorted(set(in_flight_files[fpath]))

        issues: list[dict[str, Any]] = []
        cursor: str | None = None
        while True:
            after = f', after:"{cursor}"' if cursor else ""
            d = gql(
                f"query($o:String!,$r:String!){{ repository(owner:$o,name:$r){{"
                f" issues(states:[OPEN],first:100{after},"
                "orderBy:{field:CREATED_AT,direction:ASC}){"
                " pageInfo{hasNextPage endCursor}"
                " nodes{ id number title body milestone{title} assignees(first:10){nodes{login}}"
                " labels(first:20){nodes{name}}"
                " parent{number title} blockedBy(first:50){nodes{number state}} } } } }",
                gh_cli=gh_cli,
                host=remote.host,
                o=remote.owner,
                r=remote.name,
            )["data"]["repository"]["issues"]
            issues.extend(d["nodes"])
            if not d["pageInfo"]["hasNextPage"]:
                break
            cursor = d["pageInfo"]["endCursor"]

        open_issue_nums = {i["number"] for i in issues}
        for iss in issues:
            num = iss["number"]
            native_open_blockers = {
                b["number"] for b in iss["blockedBy"]["nodes"] if b["state"] == "OPEN"
            }
            text_open_blockers = {
                b for b in extract_text_blockers(iss.get("body") or "") if b in open_issue_nums
            }
            parent = iss.get("parent")
            normalized_issues.append(
                {
                    "number": num,
                    "title": iss["title"],
                    "body": iss.get("body") or "",
                    "board_status": (board_by_num.get(num) or {}).get("status"),
                    "milestone": (iss.get("milestone") or {}).get("title"),
                    "epic": parent["number"] if parent else None,
                    "labels": [lbl["name"] for lbl in iss["labels"]["nodes"]],
                    "assignees": [a["login"] for a in iss["assignees"]["nodes"]],
                    "open_blockers": sorted(native_open_blockers | text_open_blockers),
                    "url": f"{remote.web_base_url}/issues/{num}",
                }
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
    }

    for iss in normalized_issues:
        num = iss["number"]
        labels = iss["labels"]
        label_set = set(labels)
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
        if (label_set & epic_labels) or num in nit_nums:
            classified["epics_and_trackers"].append(record)
        elif label_set & human_labels:
            classified["human_only"].append(record)
        elif is_teammate_owned:
            classified["teammate_lane"].append(record)
        elif linked_prs:
            classified["in_flight_pr"].append(record)
        elif board_status == "Blocked" and not open_blockers:
            classified["blocked"].append(record)
        elif not open_blockers:
            record["blocker_open_prs"] = []
            record["mentioned_locked_files"] = _find_mentioned_locked_files(
                f"{iss['title']}\n{iss.get('body') or ''}", in_flight_files
            )
            classified["dispatchable_ready"].append(record)
        elif not unbuilt_blockers:
            record["blocker_open_prs"] = sorted(
                {p for blk in open_blockers for p in pr_related_map.get(blk, [])}
            )
            record["mentioned_locked_files"] = _find_mentioned_locked_files(
                f"{iss['title']}\n{iss.get('body') or ''}", in_flight_files
            )
            classified["soft_ready"].append(record)
        else:
            classified["blocked"].append(record)

    _compact_expired_runtime_records(repo_root, cfg)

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

    if in_flight_files:
        print(f"\n=== IN_FLIGHT_PR_FILE_LOCKS ({len(in_flight_files)} files) ===")
        for fpath, pr_nums in sorted(in_flight_files.items(), key=lambda kv: (-len(kv[1]), kv[0])):
            tag = " [OVERLAP!]" if len(pr_nums) > 1 else ""
            print(f"  {fpath} -> PRs {pr_nums}{tag}")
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
                ["issue", "close", str(issue_num), "-R", remote.gh_repo_arg],
                gh_cli=gh_cli,
                host=remote.host,
            )
        elif set_state == "open":
            run_gh_cli(
                ["issue", "reopen", str(issue_num), "-R", remote.gh_repo_arg],
                gh_cli=gh_cli,
                host=remote.host,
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
        resp = gql(
            """
            query($o:String!, $r:String!, $i:Int!) {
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
                  blockedBy(first: 50) { nodes { number state } }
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
        iss = ((resp.get("data") or {}).get("repository") or {}).get("issue")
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
    if not repo_dir.exists():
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


def is_pure_main_merge_since_adv_lgtm(
    repo_dir: Path,
    last_adv_short_oid: str | None,
    head_oid: str,
    changed_files: list[str],
    *,
    base_branch: str = "main",
) -> bool:
    """Return True if commits after last_adv_short_oid only merge origin/<base> forward."""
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
            f"{adv_oid}..{head_oid}",
            f"^{base_ref}",
        ],
        capture_output=True,
        text=True,
    )
    merge_oids = [ln.strip() for ln in merges.stdout.splitlines() if ln.strip()]
    if not merge_oids:
        return False
    allowed_set = set(changed_files)
    for m_oid in merge_oids:
        cc = subprocess.run(
            [
                "git",
                "-C",
                str(repo_dir),
                "diff-tree",
                "--cc",
                "--name-only",
                "--no-commit-id",
                m_oid,
            ],
            capture_output=True,
            text=True,
        )
        if cc.returncode != 0:
            return False
        cc_files = {ln.strip() for ln in cc.stdout.splitlines() if ln.strip()}
        if not cc_files.issubset(allowed_set):
            return False
    return True


def cmd_prs(args: argparse.Namespace) -> int:
    repo_root, cfg, remote, gh_cli, _ = _runtime_context(args)
    raw_dir = getattr(args, "sub_repo_dir", None) or getattr(args, "repo_dir", None)
    repo_dir = Path(raw_dir).resolve() if raw_dir else repo_root
    if not getattr(args, "no_fetch", False) and repo_dir.exists() and (repo_dir / ".git").exists():
        subprocess.run(
            ["git", "-C", str(repo_dir), "fetch", "-q", "origin"],
            capture_output=True,
            text=True,
        )

    bot_logins = {str(x) for x in (cfg.get("bot_logins") or [])}
    configured_reviewers = [
        str(x).strip() for x in (cfg.get("default_reviewers") or []) if str(x).strip()
    ]
    ignored_checks = {str(x) for x in (cfg.get("ignored_check_names") or [])}
    shared_patterns = [str(x) for x in (cfg.get("shared_contract_patterns") or [])]
    nit_nums = _nit_tracker_numbers(cfg)
    base_branch = str(cfg.get("base_branch") or "main")
    dry_run = bool(cfg.get("dry_run", False))
    auto_merge = bool(cfg.get("auto_merge", True))
    settle_target = (
        max(0, int(args.settle_seconds))
        if args.settle_seconds is not None
        else _resolve_settle_seconds(cfg)
    )

    prs = gql(
        """
        query($o:String!, $r:String!) {
          repository(owner: $o, name: $r) {
            pullRequests(states: [OPEN], first: 50, orderBy: {field: UPDATED_AT, direction: DESC}) {
              nodes {
                number
                title
                body
                url
                isDraft
                reviewDecision
                mergeStateStatus
                baseRefName
                headRefName
                headRefOid
                author { login }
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
                        contexts(first: 100) {
                          nodes {
                            __typename
                            ... on CheckRun { name status conclusion startedAt completedAt }
                            ... on StatusContext { context state createdAt }
                          }
                        }
                      }
                    }
                  }
                }
                reviewThreads(first: 100) {
                  nodes {
                    id
                    isResolved
                    isOutdated
                    path
                    line
                    comments(first: 20) {
                      nodes { databaseId author { login } body createdAt }
                    }
                  }
                }
                reviews(last: 30) {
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
                comments(last: 40) {
                  nodes {
                    databaseId
                    author { login }
                    createdAt
                    body
                  }
                }
                files(first: 100) {
                  pageInfo { hasNextPage }
                  nodes { path }
                }
              }
            }
          }
        }
        """,
        gh_cli=gh_cli,
        host=remote.host,
        o=remote.owner,
        r=remote.name,
    )["data"]["repository"]["pullRequests"]["nodes"]

    now = _utc_now()
    results: list[dict[str, Any]] = []

    for pr in prs:
        head_oid = pr["headRefOid"]
        author_login = (pr.get("author") or {}).get("login") or ""
        is_bot_pr = _is_bot_login(author_login, bot_logins)

        commit_nodes = pr["commits"]["nodes"]
        commit_obj = commit_nodes[0]["commit"] if commit_nodes else {}
        committed_dt = parse_iso_timestamp(commit_obj.get("committedDate"))
        rollup = commit_obj.get("statusCheckRollup") or {}
        contexts = (rollup.get("contexts") or {}).get("nodes") or []

        pending_checks: list[str] = []
        failing_checks: list[str] = []
        passing_checks: list[str] = []
        signal_times: list[datetime] = [committed_dt] if committed_dt else []

        for ctx in contexts:
            tname = ctx.get("__typename")
            if tname == "CheckRun":
                cname = ctx.get("name") or "check"
                status = (ctx.get("status") or "").upper()
                concl = (ctx.get("conclusion") or "").upper()
                if cname in ignored_checks:
                    continue
                comp_dt = parse_iso_timestamp(ctx.get("completedAt")) or parse_iso_timestamp(
                    ctx.get("startedAt")
                )
                if comp_dt:
                    signal_times.append(comp_dt)
                if status != "COMPLETED":
                    pending_checks.append(cname)
                elif concl in {"SUCCESS", "NEUTRAL", "SKIPPED"}:
                    passing_checks.append(cname)
                else:
                    failing_checks.append(f"{cname}:{concl}")
            elif tname == "StatusContext":
                cname = ctx.get("context") or "status"
                state = (ctx.get("state") or "").upper()
                if cname in ignored_checks:
                    continue
                c_dt = parse_iso_timestamp(ctx.get("createdAt"))
                if c_dt:
                    signal_times.append(c_dt)
                if state == "PENDING":
                    pending_checks.append(cname)
                elif state == "SUCCESS":
                    passing_checks.append(cname)
                else:
                    failing_checks.append(f"{cname}:{state}")

        active_contexts_present = bool(passing_checks or pending_checks or failing_checks)
        ci_checks_complete = active_contexts_present and not pending_checks
        all_ci_green = ci_checks_complete and not failing_checks
        latest_signal = max(signal_times) if signal_times else None
        elapsed_since_signal = int((now - latest_signal).total_seconds()) if latest_signal else 0
        settle_remaining = max(0, settle_target - elapsed_since_signal) if all_ci_green else None
        ci_settled = all_ci_green and settle_remaining == 0

        unresolved_bot_threads: list[dict[str, Any]] = []
        unresolved_human_threads: list[dict[str, Any]] = []
        for th in pr["reviewThreads"]["nodes"]:
            if th.get("isResolved"):
                continue
            comments = th["comments"]["nodes"]
            if not comments:
                continue
            first = comments[0]
            last = comments[-1]
            c_author = (first.get("author") or {}).get("login") or ""
            entry = {
                "thread_id": th["id"],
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
        for rev in pr["reviews"]["nodes"]:
            r_author = (rev.get("author") or {}).get("login") or ""
            r_body = rev.get("body") or ""
            r_oid = (rev.get("commit") or {}).get("oid")
            if _is_bot_login(r_author, bot_logins) and (
                "Inline Comments" in r_body or "🔴" in r_body or "🟠" in r_body
            ):
                if r_oid == head_oid:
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
            for n in pr["reviewRequests"]["nodes"]
            if (n.get("requestedReviewer") or {}).get("login")
        ]
        closing_issues, related_issues = extract_pr_issue_refs(
            pr.get("title") or "",
            pr.get("body") or "",
            pr.get("headRefName") or "",
            nit_nums,
        )
        files_conn = pr.get("files") or {}
        changed_files = sorted(
            {n["path"] for n in (files_conn.get("nodes") or []) if n.get("path")}
        )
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

        # Track Adversarial Review coverage, bounce origins, and LGTM timestamps/SHAs first
        had_prior_adv_review = False
        had_prior_adv_lgtm = False
        adv_review_rounds = 0
        adv_consecutive_failures = 0
        last_adv_review_oid: str | None = None
        last_adv_review_verdict: str | None = None
        adv_lgtm_on_head = False
        first_adv_lgtm_dt: datetime | None = None
        adv_lgtm_short_oids: set[str] = set()
        adv_bounce_origins: list[str] = []

        for cm in (pr.get("comments") or {}).get("nodes") or []:
            c_body = cm.get("body") or ""
            first_lines = "\n".join(c_body.splitlines()[:6])
            if not re.search(r"Adversarial\s+Review", first_lines, re.IGNORECASE):
                continue
            had_prior_adv_review = True
            adv_review_rounds += 1
            sha_matches = re.findall(r"\b([0-9a-f]{7,40})\b", first_lines)
            c_sha = sha_matches[0][:7] if sha_matches else None
            is_changes = bool(
                re.search(r"CHANGES[_\s-]+NEEDED|Blocking\s+Issues", c_body[:400], re.IGNORECASE)
                and not re.search(
                    r"Verdict:\s*`?LGTM`?|—\s*LGTM|-\s*LGTM", first_lines, re.IGNORECASE
                )
            )
            verdict = "CHANGES_NEEDED" if is_changes else "LGTM"
            if verdict == "LGTM":
                had_prior_adv_lgtm = True
                adv_consecutive_failures = 0
                cm_dt = parse_iso_timestamp(cm.get("createdAt"))
                if cm_dt and (first_adv_lgtm_dt is None or cm_dt < first_adv_lgtm_dt):
                    first_adv_lgtm_dt = cm_dt
                if c_sha:
                    adv_lgtm_short_oids.add(c_sha)
            else:
                adv_consecutive_failures += 1
                for orig_match in ORIGIN_TAG_RE.finditer(c_body[:600]):
                    bucket = orig_match.group(1).upper()
                    if bucket in BOUNCE_ORIGIN_BUCKETS and bucket not in adv_bounce_origins:
                        adv_bounce_origins.append(bucket)
            if c_sha:
                last_adv_review_oid = c_sha
            last_adv_review_verdict = verdict
            if verdict == "LGTM" and c_sha and head_oid.startswith(c_sha):
                adv_lgtm_on_head = True

        # Track latest decisive review state per human reviewer + human escape detection
        latest_human_review: dict[str, dict[str, Any]] = {}
        human_escape_set: set[str] = set()
        for rev in pr["reviews"]["nodes"]:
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
                fix_pushed_since = bool(
                    committed_dt
                    and rev_dt
                    and committed_dt > rev_dt
                    and rev_oid[:7] != head_oid[:7]
                )
                changes_requested_by.append(
                    {
                        "login": login,
                        "submitted_at": rev.get("submittedAt"),
                        "commit_oid": rev_oid[:7] if rev_oid else None,
                        "re_requested": login in requested_reviewers,
                        "fix_pushed_since": fix_pushed_since,
                        "snippet": " ".join((rev.get("body") or "").split())[:200],
                    }
                )

        needs_human_changes_fix = any(not d["fix_pushed_since"] for d in changes_requested_by)
        reviewers_needing_rerequest = [
            d["login"]
            for d in changes_requested_by
            if d["fix_pushed_since"] and not d["re_requested"]
        ]
        waiting_rerequested_reviewers = [
            d["login"] for d in changes_requested_by if d["fix_pushed_since"] and d["re_requested"]
        ]

        adv_loop_cap = 2 if (not pr["isDraft"] and had_prior_adv_lgtm) else 3
        adv_loop_cap_exceeded = bool(adv_consecutive_failures >= adv_loop_cap)

        pure_main_merge_since_adv_lgtm = bool(
            not adv_lgtm_on_head
            and had_prior_adv_lgtm
            and last_adv_review_verdict == "LGTM"
            and not any(d["fix_pushed_since"] for d in changes_requested_by)
            and is_pure_main_merge_since_adv_lgtm(
                repo_dir,
                last_adv_review_oid,
                head_oid,
                changed_files,
                base_branch=base_branch,
            )
        )
        effective_adv_lgtm = adv_lgtm_on_head or pure_main_merge_since_adv_lgtm

        needs_adv_rereview = bool(
            not pr["isDraft"]
            and not is_bot_pr
            and (had_prior_adv_review or any(d["fix_pushed_since"] for d in changes_requested_by))
            and not effective_adv_lgtm
        )

        merge_state = pr.get("mergeStateStatus") or "UNKNOWN"
        review_decision = pr.get("reviewDecision") or ""
        needs_trial_merge_gate = bool(main_rel["needs_trial_merge_gate"])
        merge_fast_path = bool(merge_state != "DIRTY" and not needs_trial_merge_gate)
        touches_shared_contract = any(
            matches_any_pattern(p, shared_patterns) for p in changed_files
        )
        human_escape_reviewers = sorted(human_escape_set)
        human_escape = bool(human_escape_reviewers)

        if adv_loop_cap_exceeded:
            next_action = f"ADV_LOOP_CAP_REACHED ({adv_consecutive_failures}/{adv_loop_cap})"
        elif pr["isDraft"]:
            next_action = "DRAFT_INTERNAL_LOOP"
        elif merge_state == "DIRTY":
            next_action = "CONFLICTING_NEEDS_MAIN_MERGE"
        elif pr["baseRefName"] != base_branch:
            next_action = "STACKED_BASE_WAIT_OR_RETARGET"
        elif needs_human_changes_fix:
            next_action = "CHANGES_REQUESTED_NEEDS_FIX"
        elif unresolved_human_threads:
            next_action = "UNRESOLVED_HUMAN_THREADS"
        elif failing_checks:
            next_action = "FAILING_CI"
        elif unresolved_bot_threads or bot_body_inline_reviews:
            next_action = "UNRESOLVED_BOT_THREADS"
        elif needs_adv_rereview:
            next_action = "BOUNCE_FIX_NEEDS_ADV_REREVIEW"
        elif pending_checks or not active_contexts_present:
            next_action = "WAITING_CI"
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
        elif is_bot_pr and ci_settled and merge_state in {"BLOCKED", "CLEAN"}:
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

        results.append(
            {
                "number": pr["number"],
                "title": pr["title"],
                "url": pr.get("url") or f"{remote.web_base_url}/pull/{pr['number']}",
                "author": author_login,
                "is_bot_pr": is_bot_pr,
                "is_draft": pr["isDraft"],
                "head_branch": pr["headRefName"],
                "base_branch": pr["baseRefName"],
                "head_oid": head_oid,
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
                "adv_bounce_origins": adv_bounce_origins,
                "pure_main_merge_since_adv_lgtm": pure_main_merge_since_adv_lgtm,
                "needs_adv_rereview": needs_adv_rereview,
                "human_escape": human_escape,
                "human_escape_reviewers": human_escape_reviewers,
                "closing_issues": sorted(closing_issues),
                "related_issues": sorted(related_issues),
                "passing_checks_count": len(passing_checks),
                "pending_checks": pending_checks,
                "failing_checks": failing_checks,
                "latest_signal_utc": latest_signal.isoformat() if latest_signal else None,
                "seconds_since_latest_signal": elapsed_since_signal,
                "settle_seconds_remaining": settle_remaining,
                "ci_settled_5m": ci_settled,
                "unresolved_human_threads": unresolved_human_threads,
                "unresolved_bot_threads": unresolved_bot_threads,
                "bot_body_inline_reviews_on_head": bot_body_inline_reviews,
                "next_action": next_action,
            }
        )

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


def cmd_sync_board(args: argparse.Namespace) -> int:
    _, cfg, remote, gh_cli, project_id = _runtime_context(args)
    if not project_id:
        print("No project_id configured in coordinator.json; skipping Projects V2 sync.")
        return 0

    nit_nums = _nit_tracker_numbers(cfg)
    field_id, opt, by_num = fetch_board_map(project_id, gh_cli=gh_cli, host=remote.host)

    open_prs = gql(
        "query($o:String!,$r:String!){ repository(owner:$o,name:$r){"
        " pullRequests(states:[OPEN],first:100){"
        " nodes{ number title body headRefName isDraft } } } }",
        gh_cli=gh_cli,
        host=remote.host,
        o=remote.owner,
        r=remote.name,
    )["data"]["repository"]["pullRequests"]["nodes"]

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
    if args.apply:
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
        print("applied")
    return 0


def cmd_set_status(args: argparse.Namespace) -> int:
    _, _, remote, gh_cli, project_id = _runtime_context(args)
    if not project_id:
        print(f"No project_id configured; skipped status update for #{args.issue}.")
        return 0

    field_id, opt, by_num = fetch_board_map(project_id, gh_cli=gh_cli, host=remote.host)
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
) -> tuple[dict[str, int], dict[str, int], set[str], dict[str, int]]:
    """Return (open_branch_to_pr, open_oid_to_pr, merged_oids, merged_branch_to_pr)."""
    d = gql(
        """
        query($o:String!, $r:String!) {
          repository(owner: $o, name: $r) {
            openPrs: pullRequests(states: [OPEN], first: 50) {
              nodes {
                number
                headRefName
                headRefOid
                commits(last: 50) { nodes { commit { oid } } }
              }
            }
            mergedPrs: pullRequests(
              states: [MERGED],
              last: 100,
              orderBy: {field: UPDATED_AT, direction: DESC}
            ) {
              nodes {
                number
                headRefName
                headRefOid
                commits(last: 50) { nodes { commit { oid } } }
              }
            }
          }
        }
        """,
        gh_cli=gh_cli,
        host=remote.host,
        o=remote.owner,
        r=remote.name,
    )["data"]["repository"]

    open_branch_to_pr: dict[str, int] = {}
    open_oid_to_pr: dict[str, int] = {}
    for pr in d["openPrs"]["nodes"]:
        open_branch_to_pr[pr["headRefName"]] = pr["number"]
        open_oid_to_pr[pr["headRefOid"]] = pr["number"]
        for c in pr["commits"]["nodes"]:
            open_oid_to_pr[c["commit"]["oid"]] = pr["number"]

    merged_oids: set[str] = set()
    merged_branch_to_pr: dict[str, int] = {}
    for pr in d["mergedPrs"]["nodes"]:
        merged_branch_to_pr[pr["headRefName"]] = pr["number"]
        merged_oids.add(pr["headRefOid"])
        for c in pr["commits"]["nodes"]:
            merged_oids.add(c["commit"]["oid"])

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
    if (repo_root / ".githooks").is_dir():
        subprocess.run(
            ["git", "-C", str(wt_path), "config", "core.hooksPath", ".githooks"],
            capture_output=True,
            check=False,
        )


def cmd_worktrees(args: argparse.Namespace) -> int:
    repo_root, cfg, remote, gh_cli, _ = _runtime_context(args)
    raw_dir = getattr(args, "sub_repo_dir", None) or getattr(args, "repo_dir", None)
    repo_dir = Path(raw_dir).resolve() if raw_dir else repo_root
    base_branch = str(cfg.get("base_branch") or "main")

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

    if not args.offline:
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
    if not args.offline and _try_git_origin(repo_dir) is not None:
        try:
            (
                open_branch_to_pr,
                open_oid_to_pr,
                merged_oids,
                merged_branch_to_pr,
            ) = _fetch_pr_commit_sets(remote, gh_cli=gh_cli)
        except RuntimeError:
            pass

    report: list[dict[str, Any]] = []
    for e in entries:
        p = Path(e["worktree"])
        head = e.get("HEAD", "")
        branch_ref = e.get("branch", "")
        branch = branch_ref.removeprefix("refs/heads/") if branch_ref else None

        if p.resolve() == repo_dir:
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
        procs = live_procs.get(rp, [])
        status_out = subprocess.run(
            ["git", "-C", str(p), "status", "--porcelain"],
            capture_output=True,
            text=True,
        ).stdout.splitlines()
        size_mb = _dir_size_mb(p) if not args.skip_sizes else 0.0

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
        else:
            ok, why = _is_commit_accounted_for(repo_dir, head, merged_oids, base_ref=base_ref)
            if ok:
                pr_note = (
                    f" (merged PR #{merged_branch_to_pr[branch]})"
                    if branch and branch in merged_branch_to_pr
                    else ""
                )
                verdict = "SAFE_TO_REMOVE"
                reason = f"clean & accounted for: {why}{pr_note}"
            else:
                verdict = "HOLD_UNMERGED"
                reason = f"clean tree, but HEAD has commits not found in {base_ref} or merged PRs"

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
            }
        )

    do_prune = bool(args.prune_merged or args.gc_apply)
    safe_rows = [r for r in report if r["verdict"] == "SAFE_TO_REMOVE"]
    removed = 0
    freed_mb = 0.0
    if do_prune and safe_rows:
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

    if args.json:
        print(json.dumps(report, indent=2))
        return 0

    by_verdict: dict[str, list[dict[str, Any]]] = {}
    for item in report:
        by_verdict.setdefault(item["verdict"], []).append(item)

    for v in (
        "SAFE_TO_REMOVE",
        "KEEP_OPEN_PR",
        "KEEP_LIVE_PROCESS",
        "HOLD_DIRTY",
        "HOLD_UNMERGED",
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

    if do_prune and safe_rows:
        print(
            f"\nRemoved {removed} safe worktree(s) ({freed_mb:.0f} MB freed)"
            " and ran `git worktree prune`."
        )
    elif safe_rows:
        tot_free = sum(r["size_mb"] for r in safe_rows)
        print(
            f"\nDry run complete: {len(safe_rows)} worktree(s) ({tot_free:.0f} MB)"
            " are SAFE_TO_REMOVE. Pass --prune-merged (or --gc-apply) to delete them cleanly."
        )
    return 0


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


def cmd_verify_gate(args: argparse.Namespace) -> int:
    repo_root, cfg, _, _, _ = _runtime_context(args)
    target_wt = Path(args.worktree).resolve() if args.worktree else repo_root
    base_branch = str(cfg.get("base_branch") or "main")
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

    gate_cmd = args.gate_command or str(cfg.get("gate_command") or "")
    cmd_exit_code = 0
    cmd_duration_s = 0.0
    output_tail = ""
    if not args.skip_command and gate_cmd:
        t0 = time.monotonic()
        proc = subprocess.run(
            gate_cmd,
            shell=True,
            cwd=str(target_wt),
            capture_output=True,
            text=True,
            timeout=int(args.timeout_seconds),
        )
        cmd_duration_s = round(time.monotonic() - t0, 2)
        cmd_exit_code = proc.returncode
        combined_out = (proc.stdout or "") + ("\n" + proc.stderr if proc.stderr else "")
        output_tail = "\n".join(combined_out.strip().splitlines()[-30:])

    test_deletion_violation = bool(deleted_test_files and not args.allow_test_deletion)
    passed = bool(
        cmd_exit_code == 0
        and not assigned_file_drift
        and not locked_file_collisions
        and not test_deletion_violation
    )

    payload = {
        "issue": int(args.issue),
        "worktree": str(target_wt),
        "base_ref": base_ref,
        "passed": passed,
        "fast_track_eligible": fast_track_eligible,
        "changed_files": changed_files,
        "assigned_file_drift": assigned_file_drift,
        "locked_file_collisions": locked_file_collisions,
        "deleted_test_files": deleted_test_files,
        "gate_command": None if args.skip_command else gate_cmd,
        "command_exit_code": cmd_exit_code,
        "duration_seconds": cmd_duration_s,
        "output_tail": output_tail,
    }
    if args.json:
        print(json.dumps(payload, indent=2))
    else:
        verdict_label = "PASS" if passed else "FAIL"
        print(f"[verify-gate #{args.issue}] {verdict_label} ({len(changed_files)} file(s) changed)")
        if assigned_file_drift:
            print(f"  assigned_file_drift: {assigned_file_drift}")
        if locked_file_collisions:
            print(f"  locked_file_collisions: {locked_file_collisions}")
        if test_deletion_violation:
            print(f"  deleted_test_files (unapproved): {deleted_test_files}")
        if cmd_exit_code != 0:
            print(f"  gate_command exited {cmd_exit_code}:\n{output_tail}")
    return 0 if passed else 1


MENTION_RE = re.compile(r"(?<![A-Za-z0-9._-])@([A-Za-z0-9][A-Za-z0-9._-]*)")

TRANSITION_EVENTS: tuple[str, ...] = (
    "PLAN_APPROVED",
    "FAST_TRACK_APPROVED",
    "RED_TESTS_READY",
    "TESTS_CHANGES_NEEDED",
    "TESTS_APPROVED",
    "DRAFT_PR_OPEN",
    "ADV_CHANGES_NEEDED",
    "ADV_REVIEW_CLEAN",
    "TAKEOVER",
    "BOUNCE",
    "REREVIEW_NEEDED",
    "BOUNCE_FIXED",
    "LOOP_CAP_REACHED",
    "REVIEW_CONFLICT",
    "LOOP_RESOLVED",
    "MERGED",
)


def _runtime_dir_path(repo_root: Path) -> Path:
    runtime_dir = repo_root / DEFAULT_RUNTIME_REL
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
    if norm_origin and norm_origin not in BOUNCE_ORIGIN_BUCKETS:
        raise SystemExit(
            f"Invalid --origin {origin!r}; expected one of {', '.join(BOUNCE_ORIGIN_BUCKETS)}"
        )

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


def cmd_transition(args: argparse.Namespace) -> int:
    repo_root, cfg, _, _, _ = _runtime_context(args)
    transitions_path = _transitions_file_path(repo_root, args.transitions_file)
    record = _append_transition_entry(
        transitions_path,
        issue=int(args.issue),
        event=str(args.event),
        pr=int(args.pr) if args.pr is not None else None,
        head_oid=str(args.head or ""),
        agent=str(args.agent or "coordinator"),
        reason=str(args.reason or ""),
        origin=str(args.origin or ""),
    )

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

    if record["event"] == "MERGED" and args.transitions_file is None and args.board_file is None:
        _compact_expired_runtime_records(repo_root, cfg)

    if args.json:
        print(json.dumps(record, indent=2))
    else:
        pr_part = f" PR #{record['pr']}" if record.get("pr") else ""
        print(
            f"[transition seq={record['seq']}] #{record['issue']}{pr_part} "
            f"{record['event']} (agent={record['agent']})"
        )
    return 0


def cmd_board(args: argparse.Namespace) -> int:
    repo_root, _, _, _, _ = _runtime_context(args)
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
            transitions_path = _transitions_file_path(repo_root, args.transitions_file)
            transition_entry = _append_transition_entry(
                transitions_path,
                issue=issue_num,
                event=str(args.event),
                pr=int(args.pr) if getattr(args, "pr", None) is not None else None,
                head_oid=str(getattr(args, "head", "") or ""),
                agent=str(args.author),
                reason=str(getattr(args, "reason", "") or ""),
                origin=str(getattr(args, "origin", "") or ""),
            )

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
                    nodes { author { login } body createdAt }
                  }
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

    had_prior_adv_lgtm = False
    first_adv_lgtm_dt: datetime | None = None
    adv_lgtm_short_oids: list[str] = []

    for cm in (pr_node.get("comments") or {}).get("nodes") or []:
        c_body = cm.get("body") or ""
        first_lines = "\n".join(c_body.splitlines()[:6])
        if not re.search(r"Adversarial\s+Review", first_lines, re.IGNORECASE):
            continue
        is_changes = bool(
            re.search(r"CHANGES[_\s-]+NEEDED|Blocking\s+Issues", c_body[:400], re.IGNORECASE)
            and not re.search(r"Verdict:\s*`?LGTM`?|—\s*LGTM|-\s*LGTM", first_lines, re.IGNORECASE)
        )
        if is_changes:
            continue
        had_prior_adv_lgtm = True
        cm_dt = parse_iso_timestamp(cm.get("createdAt"))
        if cm_dt and (first_adv_lgtm_dt is None or cm_dt < first_adv_lgtm_dt):
            first_adv_lgtm_dt = cm_dt
        sha_matches = re.findall(r"\b([0-9a-f]{7,40})\b", first_lines)
        if sha_matches:
            short_sha = sha_matches[0][:7]
            if short_sha not in adv_lgtm_short_oids:
                adv_lgtm_short_oids.append(short_sha)

    human_reviewers_set: set[str] = set()
    reviewer_comments: list[dict[str, Any]] = []
    seen_comments: set[tuple[str, str | None, int | None, str]] = set()
    escaped_adv_oid: str | None = None

    if had_prior_adv_lgtm:
        for rev in (pr_node.get("reviews") or {}).get("nodes") or []:
            r_author = ((rev.get("author") or {}).get("login") or "").strip()
            if not r_author or r_author == author_login or _is_bot_login(r_author, bot_logins):
                continue
            r_state = (rev.get("state") or "").upper()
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
            if area_matches:
                area_label = area_matches[0]
        except (Exception, SystemExit):
            pass

    adv_lgtm_oid = escaped_adv_oid or (adv_lgtm_short_oids[0] if adv_lgtm_short_oids else "")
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

    escapes_path = _escapes_file_path(repo_root, args.escapes_file, ensure_dir=True)
    now_iso = _utc_now().strftime("%Y-%m-%dT%H:%M:%SZ")
    with escapes_path.open("a+", encoding="utf-8") as fh:
        fcntl.flock(fh.fileno(), fcntl.LOCK_EX)
        try:
            fh.seek(0)
            existing_rows: list[dict[str, Any]] = []
            prev_match: dict[str, Any] | None = None
            for ln in fh:
                if not ln.strip():
                    continue
                try:
                    obj = json.loads(ln)
                except json.JSONDecodeError:
                    continue
                if obj.get("repo_slug") == remote.repo_slug and int(obj.get("pr") or 0) == pr_num:
                    prev_match = obj
                else:
                    existing_rows.append(obj)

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
            }
            if (prev_match or {}).get("distilled_at"):
                escape_record["distilled_at"] = prev_match["distilled_at"]

            existing_rows.append(escape_record)
            fh.seek(0)
            fh.truncate()
            for row in existing_rows:
                fh.write(json.dumps(row) + "\n")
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


def cmd_escapes(args: argparse.Namespace) -> int:
    repo_root, _, remote, _, _ = _runtime_context(args)
    escapes_path = _escapes_file_path(repo_root, args.escapes_file, ensure_dir=False)

    if args.mark_distilled is not None:
        target_pr = int(args.mark_distilled)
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
                    if same_repo and int(obj.get("pr") or 0) == target_pr:
                        obj["distilled"] = True
                        obj["distilled_at"] = now_iso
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

        payload = {"updated": matched is not None, "pr": target_pr, "escape": matched}
        if args.json:
            print(json.dumps(payload, indent=2))
        elif matched is not None:
            print(f"Marked human escape on PR #{target_pr} as distilled.")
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
                f"[{status}] reviewers={r.get('human_reviewers', [])} "
                f"files={r.get('fix_files', [])}"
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


def cmd_pitfalls(args: argparse.Namespace) -> int:
    repo_root, cfg, remote, gh_cli, _ = _runtime_context(args)
    pitfalls_path = resolve_pitfalls_path(repo_root, args.pitfalls_file)
    if not pitfalls_path.is_file():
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

    raw_md = pitfalls_path.read_text(encoding="utf-8")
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
            try:
                iss_resp = gql(
                    """
                    query($o:String!, $r:String!, $i:Int!) {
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
                iss_node = ((iss_resp.get("data") or {}).get("repository") or {}).get("issue") or {}
                for lbl in (iss_node.get("labels") or {}).get("nodes") or []:
                    lname = str(lbl.get("name") or "").strip()
                    if lname.lower().startswith("area:"):
                        norm = f"area:{_normalize_area_slug(lname)}"
                        if norm not in area_list:
                            area_list.append(norm)
                if not area_list:
                    include_all = True
            except (Exception, SystemExit):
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

    for raw_ln, obj in tr_rows:
        if obj is not None and int(obj.get("issue") or 0) in expired_issues:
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

    return {"archived_issues": len(expired_issues), "archived_rows": len(archived_entries)}


def _call_ls_rpc(method: str, body: dict[str, Any] | None = None) -> dict[str, Any] | None:
    """Query the local host Language Server ConnectRPC JSON endpoint when env vars exist."""
    addr = (os.environ.get("ANTIGRAVITY_LS_ADDRESS") or "").strip()
    csrf = (os.environ.get("ANTIGRAVITY_CSRF_TOKEN") or "").strip()
    if not addr or not csrf:
        return None
    clean_addr = re.sub(r"^https?://", "", addr)
    url = f"http://{clean_addr}/exa.language_server_pb.LanguageServerService/{method}"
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

    # Prefer High / Sonnet / Pro frontier models over Max thinking tiers to conserve WTU burn
    if re.search(r"\bmax\b", lower):
        cost_rank = 2
    elif re.search(r"\bopus\b", lower) and "sonnet" not in lower:
        cost_rank = 1
    else:
        cost_rank = 0
    return vendor, tier, cost_rank


def discover_available_models() -> list[dict[str, Any]]:
    """Join GetAvailableModels catalog IDs with GetCascadeModelConfigData live quota pools."""
    avail_resp = _call_ls_rpc("GetAvailableModels", {}) or {}
    cascade_resp = _call_ls_rpc("GetCascadeModelConfigData", {}) or {}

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
        by_placeholder[enum_key] = {
            "label": str(cfg.get("label") or "").strip(),
            "pct": pct,
            "reset_time": q_info.get("resetTime"),
        }

    results: list[dict[str, Any]] = []
    matched_placeholders: set[str] = set()
    for catalog_id in ordered_ids:
        details = catalog_models.get(catalog_id)
        if not isinstance(details, dict) or details.get("disabled"):
            continue
        placeholder = str(details.get("model") or "").strip()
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
                "pct": q_meta.get("pct"),
                "reset_time": q_meta.get("reset_time"),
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
                    "pct": q_meta.get("pct"),
                    "reset_time": q_meta.get("reset_time"),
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
    dev_vendor, _, _ = _classify_vendor_and_tier(dev_model)
    if dev_vendor == "Other":
        dev_vendor = "Unknown"

    frontier = [m for m in models if m.get("tier") == "frontier"]
    pool = frontier if frontier else list(models)

    def rank_key(item_with_idx: tuple[int, dict[str, Any]]) -> tuple[int, int, int]:
        idx, m = item_with_idx
        pct_val = m.get("pct")
        eff_pct = int(pct_val) if isinstance(pct_val, (int, float)) else 50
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
            "models": models,
        }

    if cross_family_review and is_review_role and dev_vendor != "Unknown":
        opposite = [
            (i, m)
            for i, m in enumerate(pool)
            if m.get("vendor_family") not in {dev_vendor, "Other", "Unknown"}
        ]
        healthy_opposite = [
            (i, m) for i, m in opposite if m.get("pct") is None or int(m["pct"]) >= min_quota_pct
        ]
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
    found = shutil.which("agentapi")
    if found:
        return found
    candidates: list[Path] = []
    app_data = (os.environ.get("ANTIGRAVITY_APP_DATA_DIR") or "").strip()
    if app_data:
        candidates.append(Path(app_data) / "bin" / "agentapi")
    candidates.append(Path.home() / ".gemini" / "antigravity" / "bin" / "agentapi")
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
        for m in models:
            print(
                f"  - {m['catalog_id']:<28} {m['vendor_family']:<8} "
                f"{m['tier']:<9} quota={m.get('pct')}%"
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


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--repo", default=None, help="Optional [HOST/]OWNER/REPO override")
    p.add_argument("--repo-dir", default=None, help="Target git repository directory")
    p.add_argument(
        "--config-file",
        default=None,
        help="Optional path to coordinator.json override (or set COORDINATOR_CONFIG_PATH)",
    )
    p.add_argument("--project-id", default=None, help="Optional GitHub Projects V2 node ID")
    p.add_argument("--gh-cli", default=None, help="Optional GitHub CLI executable override")
    sub = p.add_subparsers(dest="cmd", required=True)

    sp_init = sub.add_parser("init", help="Scaffold .agents/coordinator/ config and pitfalls")
    sp_init.add_argument("--repo", default=None, help="Target repository directory to initialize")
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
    sp_p.add_argument("--json", action="store_true")
    sp_p.set_defaults(func=cmd_prs)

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
        help="Delete only SAFE_TO_REMOVE worktrees and run git worktree prune",
    )
    sp_wt.add_argument(
        "--gc-apply",
        action="store_true",
        help="Alias for --prune-merged",
    )
    sp_wt.add_argument("--offline", action="store_true", help="Skip network git/GitHub queries")
    sp_wt.add_argument("--json", action="store_true")
    sp_wt.set_defaults(func=cmd_worktrees)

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
    sp_vg.add_argument("--skip-command", action="store_true")
    sp_vg.add_argument("--gate-command", default=None)
    sp_vg.add_argument("--timeout-seconds", type=int, default=900)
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
    sp_bd.add_argument("--origin", default="", help="Optional 5-bucket ORIGIN for --event")
    sp_bd.add_argument("--channel", default="main", help="Logical channel name")
    sp_bd.add_argument("--kind", default="post", help="Message kind (post or brief)")
    sp_bd.add_argument("--since", type=int, default=0, help="Return messages with seq > since")
    sp_bd.add_argument("--mentions", default=None, help="Filter messages mentioning @handle")
    sp_bd.add_argument("--board-file", default=None, help="Override path to board.jsonl")
    sp_bd.add_argument(
        "--transitions-file", default=None, help="Override path to transitions.jsonl"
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
    sp_tr.add_argument("--reason", default="", help="Optional concise transition reason")
    sp_tr.add_argument(
        "--origin",
        default="",
        help="Optional 5-bucket defect origin (SPEC|PLAN|WEAK_TESTS|CODE_BUG|INFRA)",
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
    sp_tr.add_argument("--json", action="store_true")
    sp_tr.set_defaults(func=cmd_transition)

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
    sp_es.add_argument("--escapes-file", default=None, help="Override path to human_escapes.jsonl")
    sp_es.add_argument("--json", action="store_true")
    sp_es.set_defaults(func=cmd_escapes)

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
    sp_pf.add_argument("--json", action="store_true")
    sp_pf.set_defaults(func=cmd_pitfalls)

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

    return p


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    return int(args.func(args))


if __name__ == "__main__":
    raise SystemExit(main())
