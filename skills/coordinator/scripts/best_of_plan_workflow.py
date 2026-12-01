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

"""Gate 1 Read-Only 'Plan-of-3' Best-of-N workflow for complex architecture/security/race tickets.

Run via run_workflow:
  run_workflow(
    ScriptPath="<skill-dir>/scripts/best_of_plan_workflow.py",
    Description="Gate 1 Plan-of-3 for issue #<N>",
    Args={"issue": 42, "in_flight_files": ["src/router.py"], "model": "pro"},
  )

Uses read-only `workspace="inherit"` agents on a high-quota planning tier (never burning scarce
implementation quota on 3 full builds), assigns 3 distinct architectural lenses, randomizes
candidate order to eliminate position bias, and runs a blind Judge that picks a winner plus any
high-value edge-case additions from the runners-up.
"""

import json
import random
import subprocess
import sys
from pathlib import Path


def _discover_repo_metadata(raw_args: dict) -> dict:
    coord_cli = Path(__file__).resolve().with_name("coord_cli.py")
    cmd = [sys.executable, str(coord_cli)]
    if raw_args.get("repo_dir"):
        cmd.extend(["--repo-dir", str(raw_args["repo_dir"])])
    if raw_args.get("config_file"):
        cmd.extend(["--config-file", str(raw_args["config_file"])])
    if raw_args.get("gh_cli"):
        cmd.extend(["--gh-cli", str(raw_args["gh_cli"])])
    cmd.extend(["info", "--json"])
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode == 0 and proc.stdout.strip():
        return json.loads(proc.stdout)
    return {}


issue_num = int(args["issue"])
locked_files = list(args.get("in_flight_files") or [])
candidate_model = str(args.get("model") or "pro")
meta = _discover_repo_metadata(args)
repo_slug = str(args.get("repo_slug") or meta.get("repo_slug") or "owner/repo")
gh_cli = str(args.get("gh_cli") or meta.get("gh_cli") or "gh")
gh_repo_arg = str(args.get("gh_repo_arg") or meta.get("gh_repo_arg") or repo_slug)
pitfalls_ref = str(meta.get("pitfalls_path") or ".agents/coordinator/review-pitfalls.md")
shared_contracts = list(meta.get("shared_contract_patterns") or [])
hotspots_str = ", ".join(shared_contracts[:6]) if shared_contracts else "shared config/schema files"

LENSES = [
    (
        "Minimalist Module",
        "Optimize for simple module boundaries: smallest public interface, "
        "fewest touched files, zero leaky abstractions, and testing at public entrypoints.",
    ),
    (
        "Adversarial Security & Race Hardened",
        f"Optimize for strict boundary enforcement, crash/retry idempotency, TOCTOU/race "
        f"elimination, and compliance with AGENTS.md and {pitfalls_ref}.",
    ),
    (
        "Zero-Overlap Focused Slice",
        f"Optimize for tight diff isolation that avoids every locked open-PR file and "
        f"shared-contract hotspot ({hotspots_str}), keeping existing callers untouched.",
    ),
]

PLAN_SCHEMA = {
    "type": "object",
    "properties": {
        "lens": {"type": "string"},
        "summary": {"type": "string"},
        "acceptance_criteria": {
            "type": "array",
            "items": {"type": "string"},
            "description": "Numbered AC1..ACk testable acceptance criteria traced from the issue.",
        },
        "files_to_touch": {"type": "array", "items": {"type": "string"}},
        "locked_file_collisions": {"type": "array", "items": {"type": "string"}},
        "public_test_seams": {"type": "array", "items": {"type": "string"}},
        "key_invariants_and_failure_modes": {"type": "array", "items": {"type": "string"}},
        "ambiguities_for_human": {"type": "array", "items": {"type": "string"}},
    },
    "required": [
        "lens",
        "summary",
        "acceptance_criteria",
        "files_to_touch",
        "locked_file_collisions",
        "public_test_seams",
        "key_invariants_and_failure_modes",
        "ambiguities_for_human",
    ],
}

JUDGE_SCHEMA = {
    "type": "object",
    "properties": {
        "winner_number": {"type": "integer", "minimum": 1, "maximum": 3},
        "why_winner_won": {"type": "string"},
        "hybrid_grafts_from_runners_up": {
            "type": "array",
            "items": {"type": "string"},
        },
        "final_approved_plan_brief": {"type": "string"},
        "human_questions_if_any": {"type": "array", "items": {"type": "string"}},
    },
    "required": [
        "winner_number",
        "why_winner_won",
        "hybrid_grafts_from_runners_up",
        "final_approved_plan_brief",
        "human_questions_if_any",
    ],
}


def build_candidate_prompt(lens_name: str, lens_guidance: str) -> str:
    locked_str = ", ".join(locked_files) if locked_files else "(none)"
    coord_cli_path = Path(__file__).resolve().with_name("coord_cli.py")
    backlog_source = str(meta.get("backlog_source") or "github")
    repo_dir_arg = str(args.get("repo_dir") or meta.get("repo_root") or ".")
    ticket_cmd = f"python3 {coord_cli_path} --repo-dir {repo_dir_arg} ticket {issue_num} --json"
    if backlog_source == "github":
        read_step = (
            f"1. Read ticket #{issue_num} (`{ticket_cmd}`, plus "
            f"`{gh_cli} issue view {issue_num} -R {gh_repo_arg} --json comments` "
            f"if thread context is needed).\n"
        )
    else:
        read_step = f"1. Read ticket #{issue_num} (`{ticket_cmd}`).\n"
    return (
        f"READ-ONLY Gate 1 Architecture Proposal for issue #{issue_num} on {repo_slug}.\n"
        f"DO NOT edit, write, or commit any files.\n\n"
        f"Assigned Design Lens: **{lens_name}** — {lens_guidance}\n\n"
        f"{read_step}"
        f"2. Inspect the relevant production modules, tests, AGENTS.md (if present), ADRs, "
        f"and `.agents/coordinator/review-pitfalls.md` (if present).\n"
        f"3. Extract a numbered `AC1..ACk` list of concrete, testable acceptance criteria.\n"
        f"4. Locked open-PR files (avoid colliding with these if possible): {locked_str}\n"
        f"5. Return a concrete implementation plan matching the output schema."
    )


def select_winner(verdict: dict, indexed: list) -> tuple:
    """Validate verdict['winner_number'] in 1..len(indexed) and return the winning entry."""
    if not isinstance(verdict, dict) or "winner_number" not in verdict:
        raise ValueError(
            f"Missing winner_number in verdict {verdict!r}: "
            f"expected an integer in 1..{len(indexed)}"
        )
    winner_number = verdict["winner_number"]
    if (
        isinstance(winner_number, bool)
        or not isinstance(winner_number, int)
        or not (1 <= winner_number <= len(indexed))
    ):
        raise ValueError(
            f"Invalid winner_number {winner_number!r}: expected an integer in 1..{len(indexed)}"
        )
    return indexed[winner_number - 1]


phase(f"Generate 3 Candidate Plans for #{issue_num}")
raw_candidates = await parallel(
    LENSES,
    lambda item: agent(
        build_candidate_prompt(item[0], item[1]),
        schema=PLAN_SCHEMA,
        role=f"#{issue_num} Plan ({item[0]})",
        workspace="inherit",
        model=candidate_model,
    ),
)

indexed = list(enumerate(raw_candidates))
random.shuffle(indexed)

listing = "\n\n".join(
    f"=== Candidate {pos + 1} ===\n{json.dumps(cand, indent=2)}"
    for pos, (_, cand) in enumerate(indexed)
)

phase(f"Blind Rubric Judge & Hybrid Synthesis for #{issue_num}")
judge_prompt = (
    f"You are a blind Principal Engineer judging 3 candidate Gate 1 architecture plans for "
    f"issue #{issue_num} on {repo_slug}. Do NOT edit any files.\n"
    f"Verify factual codebase claims against the repository if candidates disagree, and score on:\n"
    f"1. Spec & ADR fidelity + numbered AC1..ACk completeness + repo invariants (40%)\n"
    f"2. Module simplicity & public-interface behavioral testability (30%)\n"
    f"3. Zero file collision with locked open-PR files: {locked_files} (15%)\n"
    f"4. Race/security/edge-case resilience without over-engineering (15%)\n\n"
    f"{listing}\n\n"
    f"Pick the winning candidate (1..3), add any high-value edge-case check from the runners-up "
    f"(`hybrid_grafts_from_runners_up`), and produce `final_approved_plan_brief` ready to hand "
    f"straight to `dev-{issue_num}`."
)

verdict = await agent(
    judge_prompt,
    schema=JUDGE_SCHEMA,
    role=f"#{issue_num} Blind Architecture Judge",
    workspace="inherit",
    model=candidate_model,
)

winner_orig_idx, winner_plan = select_winner(verdict, indexed)
result = {
    "issue": issue_num,
    "winning_lens": winner_plan["lens"],
    "why_winner_won": verdict["why_winner_won"],
    "hybrid_grafts": verdict["hybrid_grafts_from_runners_up"],
    "winning_acceptance_criteria": winner_plan["acceptance_criteria"],
    "winning_files_to_touch": winner_plan["files_to_touch"],
    "locked_file_collisions": winner_plan["locked_file_collisions"],
    "human_questions_if_any": verdict["human_questions_if_any"],
    "final_approved_plan_brief": verdict["final_approved_plan_brief"],
}
log(f"Selected lens: {result['winning_lens']}")
print(json.dumps(result, indent=2))
