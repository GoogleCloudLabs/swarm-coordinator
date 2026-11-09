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

# ruff: noqa: F704, F821

"""UI Prototype-of-3 workflow (`?variant=A|B|C` switcher) for major frontend UX tickets.

Run via run_workflow:
  run_workflow(
    ScriptPath="<skill-dir>/scripts/ui_variants_workflow.py",
    Description="3-Variant UI Prototype for issue #<N>",
    Args={"issue": 77, "model": "pro"},
  )

Phase 1: 3 parallel read-only designers each draft a structurally distinct layout spec
         (Variant A, Variant B, Variant C — never superficial color swaps).
Phase 2: 1 `workspace="branch"` builder mounts all 3 variants behind `?variant=A|B|C` +
         `<PrototypeSwitcher>` on throwaway branch `prototype/<issue>-variants`, verifies
         typecheck/build, and returns the branch + preview summary so the user can pick a
         winner (or hybrid) in 30 seconds before TDD.
"""

import json
import subprocess
import sys
from pathlib import Path


def _discover_repo_metadata(raw_args: dict) -> dict:
    coord_cli = Path(__file__).resolve().with_name("coord_cli.py")
    cmd = [sys.executable, str(coord_cli)]
    if raw_args.get("repo_dir"):
        cmd.extend(["--repo-dir", str(raw_args["repo_dir"])])
    if raw_args.get("gh_cli"):
        cmd.extend(["--gh-cli", str(raw_args["gh_cli"])])
    cmd.extend(["info", "--json"])
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode == 0 and proc.stdout.strip():
        return json.loads(proc.stdout)
    return {}


def _detect_frontend_target(repo_root: Path, raw_args: dict) -> tuple[str, str]:
    explicit_dir = raw_args.get("frontend_dir")
    explicit_cmd = raw_args.get("build_cmd")
    candidates = (
        [explicit_dir]
        if explicit_dir
        else ["frontend", "web", "dashboard/frontend", "client", "app", "ui", "."]
    )
    chosen_rel = "."
    scripts: dict = {}
    for rel in candidates:
        if not rel:
            continue
        pkg = (repo_root / rel / "package.json").resolve()
        if pkg.is_file():
            chosen_rel = rel
            try:
                scripts = json.loads(pkg.read_text(encoding="utf-8")).get("scripts") or {}
            except json.JSONDecodeError:
                scripts = {}
            break

    if explicit_cmd:
        return chosen_rel, str(explicit_cmd)

    steps = ["npm ci"]
    if "typecheck" in scripts:
        steps.append("npm run typecheck")
    if "build" in scripts:
        steps.append("npm run build")
    cmd = " && ".join(steps)
    if chosen_rel != ".":
        cmd = f"cd {chosen_rel} && {cmd}"
    return chosen_rel, cmd


issue_num = int(args["issue"])
proto_model = str(args.get("model") or "pro")
meta = _discover_repo_metadata(args)
repo_root = Path(str(args.get("repo_dir") or meta.get("repo_root") or ".")).resolve()
repo_slug = str(args.get("repo_slug") or meta.get("repo_slug") or "owner/repo")
gh_cli = str(args.get("gh_cli") or meta.get("gh_cli") or "gh")
gh_repo_arg = str(args.get("gh_repo_arg") or meta.get("gh_repo_arg") or repo_slug)
base_branch = str(args.get("base_branch") or meta.get("base_branch") or "main")
frontend_dir, build_cmd = _detect_frontend_target(repo_root, args)

DEFAULT_VARIANT_BRIEFS = [
    (
        "A",
        "Compact Comparative Scorecard & Matrix",
        "Lead with at-a-glance summary metrics, compact sortable matrix rows, inline status "
        "indicators, and instant click-through row expansion without leaving context.",
    ),
    (
        "B",
        "Split Master-Detail Inspector",
        "Use a persistent left filter/navigation rail + central workspace + right slide-over "
        "detail inspector so deep drill-down never loses scroll or filter context.",
    ),
    (
        "C",
        "Guided Narrative & Progressive Disclosure",
        "Lead with plain-English headline takeaways and action cards at the top, followed by "
        "tabbed or stepped progressive disclosure into detailed views and raw evidence.",
    ),
]
VARIANT_BRIEFS = list(args.get("variant_briefs") or DEFAULT_VARIANT_BRIEFS)

SPEC_SCHEMA = {
    "type": "object",
    "properties": {
        "variant_key": {"type": "string"},
        "variant_title": {"type": "string"},
        "host_route_and_subshape": {"type": "string"},
        "layout_hierarchy": {"type": "string"},
        "primary_affordances": {"type": "array", "items": {"type": "string"}},
        "component_jsx_blueprint": {"type": "string"},
    },
    "required": [
        "variant_key",
        "variant_title",
        "host_route_and_subshape",
        "layout_hierarchy",
        "primary_affordances",
        "component_jsx_blueprint",
    ],
}

BUILD_SCHEMA = {
    "type": "object",
    "properties": {
        "branch": {"type": "string"},
        "workspace_path": {"type": "string"},
        "route_urls": {"type": "array", "items": {"type": "string"}},
        "variant_summaries": {"type": "array", "items": {"type": "string"}},
        "typecheck_and_build_passed": {"type": "boolean"},
        "how_to_preview": {"type": "string"},
    },
    "required": [
        "branch",
        "workspace_path",
        "route_urls",
        "variant_summaries",
        "typecheck_and_build_passed",
        "how_to_preview",
    ],
}


def _build_designer_prompt(v: tuple[str, str, str]) -> str:
    coord_cli_path = Path(__file__).resolve().with_name("coord_cli.py")
    backlog_source = str(meta.get("backlog_source") or "github")
    ticket_cmd = f"python3 {coord_cli_path} --repo-dir {repo_root} ticket {issue_num} --json"
    if backlog_source == "github":
        read_step = (
            f"2. Read ticket #{issue_num} via `{ticket_cmd}` (or "
            f"`{gh_cli} issue view {issue_num} -R {gh_repo_arg} --json title,body,comments`).\n"
        )
    else:
        read_step = f"2. Read ticket #{issue_num} via `{ticket_cmd}`.\n"
    return (
        f"READ-ONLY UI Variant Designer ({v[0]}: {v[1]}) for issue #{issue_num} on {repo_slug}.\n"
        f"DO NOT edit files yet.\n"
        f"1. If `.agents/skills/prototype/UI.md` exists in the repo, read it first.\n"
        f"{read_step}"
        f"3. Inspect `{frontend_dir}` (existing routes, API types, styling, components).\n"
        f"4. Design Variant {v[0]} ({v[1]}): {v[2]}\n"
        f"   Make it structurally distinct (different layout, hierarchy, and primary interaction "
        f"— not a color swap), using real project data types above the `?variant={v[0]}` switcher."
    )


phase(f"Design 3 Structurally Distinct UI Variants for #{issue_num}")
specs = await parallel(
    VARIANT_BRIEFS,
    lambda v: agent(
        _build_designer_prompt(v),
        schema=SPEC_SCHEMA,
        role=f"#{issue_num} UI Variant {v[0]} ({v[1]})",
        workspace="inherit",
        model=proto_model,
    ),
)

specs_json = json.dumps(specs, indent=2)
proto_branch = f"prototype/{issue_num}-variants"

phase(f"Assemble Switchable Prototype Branch for #{issue_num}")
built = await agent(
    f"You are assembling a throwaway 3-variant UI prototype for issue #{issue_num} "
    f"in your isolated branch workspace.\n"
    f"1. Create and check out branch `{proto_branch}` from `origin/{base_branch}` "
    f"(DO NOT open a PR).\n"
    f"2. Implement `VariantA`, `VariantB`, and `VariantC` plus `<PrototypeSwitcher>` "
    f"(gated to development mode, keyboard Left/Right arrow support, `?variant=A|B|C` URL param) "
    f"inside `{frontend_dir}` from these 3 specs:\n"
    f"{specs_json}\n"
    f"3. Run `{build_cmd}` and fix any compile or type errors.\n"
    f"4. Commit and push `git push -u origin {proto_branch}` "
    f"(throwaway branch only — NO PR, NO production writes).\n"
    f"5. Return the branch, `?variant=A|B|C` preview URLs, and 1-line contrast per variant.",
    schema=BUILD_SCHEMA,
    role=f"#{issue_num} Prototype Builder",
    workspace="branch",
    model=proto_model,
)

log(f"Pushed throwaway prototype branch: {built['branch']}")
print(json.dumps(built, indent=2))
