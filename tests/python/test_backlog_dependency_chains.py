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

"""Behavioral tests for Issue #169: dependency-chain bundling in coord_cli.py backlog."""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

from _support import commit_file, load_cli, make_repo, run_cli, write_config

sys.dont_write_bytecode = True


def _gh_issue(
    number: int,
    title: str,
    body: str,
    labels: list[str] | None = None,
    *,
    blocked_by_count: int = 0,
) -> dict[str, Any]:
    return {
        "number": number,
        "title": title,
        "body": body,
        "state": "open",
        "user": {"login": "maintainer"},
        "author_association": "OWNER",
        "labels": [{"name": lbl} for lbl in (labels or [])],
        "assignees": [],
        "html_url": f"https://github.com/acme-org/widget-api/issues/{number}",
        "issue_dependencies_summary": {"blocked_by": blocked_by_count},
    }


def _run_backlog_json(
    cli: Any,
    repo: Path,
    issues: list[dict[str, Any]],
    pulls: list[dict[str, Any]] | None = None,
    pr_files: dict[int, list[str]] | None = None,
) -> dict[str, Any]:
    pull_list = pulls or []
    files_by_pr = pr_files or {}

    def fake_rest(_gh_cli: str, endpoint: str, *, host: str = "github.com") -> Any:
        if "/issues?" in endpoint:
            return issues if "page=1" in endpoint or "page=" not in endpoint else []
        if "/pulls?state=open" in endpoint:
            return pull_list
        for pr_num, paths in files_by_pr.items():
            if f"/pulls/{pr_num}/files" in endpoint:
                return [{"filename": p} for p in paths]
        if "check-runs" in endpoint or endpoint.endswith("/status"):
            return {}
        if endpoint == "rate_limit":
            return {"resources": {"graphql": {"limit": 5000, "remaining": 0}}}
        return []

    with (
        mock.patch.object(cli, "gql", side_effect=AssertionError("REST-first")),
        mock.patch.object(cli, "gh_rest_json", side_effect=fake_rest),
    ):
        code, out, err = run_cli(cli, ["--repo-dir", str(repo), "backlog", "--json", "--no-cache"])
    if code != 0:
        raise AssertionError(f"backlog --json failed ({code}): {err or out}")
    return json.loads(out)


def _setup_modular_repo(root: Path, **config_overrides: Any) -> Path:
    repo = make_repo(root)
    write_config(
        repo,
        shared_contract_patterns=[],
        ready_labels=["ready-for-agent"],
        human_only_labels=["ready-for-human", "manual-ops"],
        **config_overrides,
    )
    for idx in range(12):
        commit_file(repo, f"src/mod_{idx}.py", f"VAL = {idx}\n", f"add mod_{idx}")
    return repo


class BacklogDependencyChainTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def test_169_ac1_detects_depends_on_and_after_chains_base_first(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = _setup_modular_repo(Path(tmp) / "repo")
            issues = [
                # Dependent #10 has a smaller number than base #20 to verify base-first ordering.
                _gh_issue(
                    20,
                    "Add user model",
                    "Edit src/mod_0.py to define User.",
                    ["ready-for-agent", "area:auth"],
                ),
                _gh_issue(
                    10,
                    "Add login route",
                    "Depends on #20\nEdit src/mod_1.py to wire login.",
                    ["ready-for-agent", "area:auth"],
                ),
                # 3-ticket chain via After #N with disjoint code files.
                _gh_issue(
                    31,
                    "Define invoice schema",
                    "Edit src/mod_2.py.",
                    ["ready-for-agent", "area:billing"],
                ),
                _gh_issue(
                    32,
                    "Add invoice builder",
                    "After #31\nEdit src/mod_3.py.",
                    ["ready-for-agent", "area:billing"],
                ),
                _gh_issue(
                    33,
                    "Expose invoice endpoint",
                    "After #32\nEdit src/mod_4.py.",
                    ["ready-for-agent", "area:billing"],
                ),
            ]
            out = _run_backlog_json(self.cli, repo, issues)
            by_slug = {c["branch_slug"]: c for c in out["bundle_candidates"]}

            self.assertIn("dev-20-10", by_slug)
            auth_bundle = by_slug["dev-20-10"]
            self.assertEqual(auth_bundle["issues"], [20, 10])
            self.assertEqual(auth_bundle["closes_clause"], "Closes #20, Closes #10")
            self.assertEqual(auth_bundle["bundle_reason"], "dependency_chain")
            self.assertEqual(auth_bundle["shared_files"], [])
            self.assertEqual(auth_bundle["area"], "area:auth")

            self.assertIn("dev-31-32-33", by_slug)
            billing_bundle = by_slug["dev-31-32-33"]
            self.assertEqual(billing_bundle["issues"], [31, 32, 33])
            self.assertEqual(billing_bundle["closes_clause"], "Closes #31, Closes #32, Closes #33")
            self.assertEqual(billing_bundle["bundle_reason"], "dependency_chain")
            self.assertEqual(billing_bundle["shared_files"], [])
            self.assertEqual(billing_bundle["area"], "area:billing")

    def test_169_ac1_detects_blocked_by_chains_within_same_group(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = _setup_modular_repo(Path(tmp) / "repo")
            issues = [
                _gh_issue(
                    50,
                    "Base storage adapter",
                    "Edit src/mod_5.py.",
                    ["ready-for-agent", "area:storage"],
                ),
                _gh_issue(
                    51,
                    "Storage cache layer",
                    "Blocked by #50\nEdit src/mod_6.py.",
                    ["ready-for-agent", "area:storage"],
                ),
                # Cross-group blocked issue (#61 has no area label) must not bundle with #60.
                _gh_issue(
                    60,
                    "Core config",
                    "Edit src/mod_7.py.",
                    ["ready-for-agent", "area:core"],
                ),
                _gh_issue(
                    61,
                    "Unlabeled blocked slice",
                    "Blocked by: #60\nEdit src/mod_8.py.",
                    ["ready-for-agent"],
                ),
                # External open blocker (#99 is not dispatchable) must not bundle.
                _gh_issue(
                    70,
                    "Blocked by human task",
                    "Blocked by #99\nEdit src/mod_9.py.",
                    ["ready-for-agent", "area:ops"],
                ),
                _gh_issue(
                    99,
                    "Manual secret rotation",
                    "Rotate key manually.",
                    ["ready-for-agent", "ready-for-human", "area:ops"],
                ),
            ]
            out = _run_backlog_json(self.cli, repo, issues)
            dep_bundles = [
                c for c in out["bundle_candidates"] if c.get("bundle_reason") == "dependency_chain"
            ]
            self.assertEqual([c["issues"] for c in dep_bundles], [[50, 51]])
            self.assertEqual(dep_bundles[0]["branch_slug"], "dev-50-51")
            self.assertEqual(dep_bundles[0]["closes_clause"], "Closes #50, Closes #51")
            self.assertEqual(dep_bundles[0]["area"], "area:storage")
            # Classified buckets keep blocked #51 and #61 intact for visibility.
            self.assertIn(51, [r["number"] for r in out["blocked"]])
            self.assertIn(61, [r["number"] for r in out["blocked"]])

    def test_169_ac2_splits_long_chains_and_skips_cycles(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = _setup_modular_repo(Path(tmp) / "repo")
            issues = [
                # 4-ticket chain -> [1, 2], [3, 4]
                _gh_issue(1, "Step 1", "Edit src/mod_0.py.", ["ready-for-agent", "area:chain4"]),
                _gh_issue(
                    2,
                    "Step 2",
                    "Depends on #1\nEdit src/mod_1.py.",
                    ["ready-for-agent", "area:chain4"],
                ),
                _gh_issue(
                    3,
                    "Step 3",
                    "Depends on #2\nEdit src/mod_2.py.",
                    ["ready-for-agent", "area:chain4"],
                ),
                _gh_issue(
                    4,
                    "Step 4",
                    "After #3\nEdit src/mod_3.py.",
                    ["ready-for-agent", "area:chain4"],
                ),
                # 5-ticket chain -> [11, 12, 13], [14, 15]
                _gh_issue(11, "Five 1", "Edit src/mod_4.py.", ["ready-for-agent", "area:chain5"]),
                _gh_issue(
                    12,
                    "Five 2",
                    "Depends on #11\nEdit src/mod_5.py.",
                    ["ready-for-agent", "area:chain5"],
                ),
                _gh_issue(
                    13,
                    "Five 3",
                    "Depends on #12\nEdit src/mod_6.py.",
                    ["ready-for-agent", "area:chain5"],
                ),
                _gh_issue(
                    14,
                    "Five 4",
                    "After #13\nEdit src/mod_7.py.",
                    ["ready-for-agent", "area:chain5"],
                ),
                _gh_issue(
                    15,
                    "Five 5",
                    "Depends on #14\nEdit src/mod_8.py.",
                    ["ready-for-agent", "area:chain5"],
                ),
                # Cycle -> no bundle emitted
                _gh_issue(
                    81,
                    "Cycle A",
                    "Depends on #82\nEdit src/mod_9.py.",
                    ["ready-for-agent", "area:cycle"],
                ),
                _gh_issue(
                    82,
                    "Cycle B",
                    "Depends on #81\nEdit src/mod_10.py.",
                    ["ready-for-agent", "area:cycle"],
                ),
            ]
            out = _run_backlog_json(self.cli, repo, issues)
            by_area: dict[str, list[list[int]]] = {}
            for cand in out["bundle_candidates"]:
                self.assertEqual(cand.get("bundle_reason"), "dependency_chain")
                self.assertTrue(2 <= len(cand["issues"]) <= 3, cand)
                by_area.setdefault(cand["area"], []).append(cand["issues"])

            self.assertEqual(by_area.get("area:chain4"), [[1, 2], [3, 4]])
            self.assertEqual(by_area.get("area:chain5"), [[11, 12, 13], [14, 15]])
            self.assertNotIn("area:cycle", by_area)

            # Halves of one split chain share an overlap_group so they run sequentially.
            chain4_groups = [
                c["overlap_group"] for c in out["bundle_candidates"] if c["area"] == "area:chain4"
            ]
            self.assertEqual(len(chain4_groups), 2)
            self.assertEqual(chain4_groups[0], chain4_groups[1])

    def test_169_ac2_unrelated_chains_in_same_area_get_distinct_overlap_groups(self) -> None:
        ready = [
            {
                "number": 1,
                "title": "Chain A base",
                "labels": ["area:same"],
                "mentioned_files": ["src/mod_0.py"],
                "depends_on_refs": [],
            },
            {
                "number": 2,
                "title": "Chain A child",
                "labels": ["area:same"],
                "mentioned_files": ["src/mod_1.py"],
                "depends_on_refs": [1],
            },
            {
                "number": 5,
                "title": "Chain B base",
                "labels": ["area:same"],
                "mentioned_files": ["src/mod_2.py"],
                "depends_on_refs": [],
            },
            {
                "number": 6,
                "title": "Chain B child",
                "labels": ["area:same"],
                "mentioned_files": ["src/mod_3.py"],
                "depends_on_refs": [5],
            },
        ]
        out = self.cli._compute_bundle_candidates(
            ready,
            cfg={"shared_contract_patterns": []},
            tracked_repo_files=[f"src/mod_{i}.py" for i in range(12)],
        )
        self.assertEqual([c["issues"] for c in out], [[1, 2], [5, 6]])
        self.assertEqual(
            [c["bundle_reason"] for c in out], ["dependency_chain", "dependency_chain"]
        )
        self.assertNotEqual(out[0]["overlap_group"], out[1]["overlap_group"])

    def test_169_ac3_excludes_human_only_spike_research_and_docs_only(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = _setup_modular_repo(Path(tmp) / "repo")
            commit_file(repo, "docs/guide.md", "# guide\n", "add guide")
            issues = [
                # human_only_labels exclusion
                _gh_issue(
                    10,
                    "Code base",
                    "Edit src/mod_0.py.",
                    ["ready-for-agent", "area:hum"],
                ),
                _gh_issue(
                    11,
                    "Manual rollout",
                    "Depends on #10\nEdit src/mod_1.py.",
                    ["ready-for-agent", "manual-ops", "area:hum"],
                ),
                # spike exclusion (middle node breaks chain #20 -> #21 -> #22)
                _gh_issue(
                    20,
                    "Feature A",
                    "Edit src/mod_2.py.",
                    ["ready-for-agent", "area:spk"],
                ),
                _gh_issue(
                    21,
                    "Spike: protocol benchmark",
                    "Depends on #20\nEdit src/mod_3.py.",
                    ["ready-for-agent", "spike", "area:spk"],
                ),
                _gh_issue(
                    22,
                    "Feature B",
                    "Depends on #21\nEdit src/mod_4.py.",
                    ["ready-for-agent", "area:spk"],
                ),
                # research exclusion
                _gh_issue(
                    30,
                    "Cache base",
                    "Edit src/mod_5.py.",
                    ["ready-for-agent", "area:res"],
                ),
                _gh_issue(
                    31,
                    "Research: eviction policy",
                    "Depends on #30\nNo production code.",
                    ["ready-for-agent", "research", "area:res"],
                ),
                # docs-only exclusion
                _gh_issue(
                    40,
                    "API base",
                    "Edit src/mod_6.py.",
                    ["ready-for-agent", "area:apiref"],
                ),
                _gh_issue(
                    41,
                    "Document API",
                    "Depends on #40\nUpdate docs/guide.md.",
                    ["ready-for-agent", "area:apiref"],
                ),
                # Control valid chain in the same repo
                _gh_issue(
                    90,
                    "Valid base",
                    "Edit src/mod_7.py.",
                    ["ready-for-agent", "area:ok"],
                ),
                _gh_issue(
                    91,
                    "Valid followup",
                    "Depends on #90\nEdit src/mod_8.py.",
                    ["ready-for-agent", "area:ok"],
                ),
            ]
            out = _run_backlog_json(self.cli, repo, issues)
            self.assertEqual([c["issues"] for c in out["bundle_candidates"]], [[90, 91]])
            self.assertEqual(out["bundle_candidates"][0]["bundle_reason"], "dependency_chain")

            # Also verify _compute_bundle_candidates excludes human_only_labels directly.
            direct = self.cli._compute_bundle_candidates(
                [
                    {
                        "number": 100,
                        "title": "Base",
                        "labels": ["area:x"],
                        "mentioned_files": ["src/mod_0.py"],
                        "depends_on_refs": [],
                    },
                    {
                        "number": 101,
                        "title": "Ops step",
                        "labels": ["area:x", "manual-ops"],
                        "mentioned_files": ["src/mod_1.py"],
                        "depends_on_refs": [100],
                    },
                ],
                cfg={"human_only_labels": ["manual-ops"], "shared_contract_patterns": []},
                tracked_repo_files=[f"src/mod_{i}.py" for i in range(12)],
            )
            self.assertEqual(direct, [])

    def test_169_ac4_preserves_file_overlap_and_shared_contract_bundling(self) -> None:
        cfg = {
            "shared_contract_patterns": ["app.contract", "app.ts"],
            "fast_track_globs": ["**/*.md", "docs/**"],
        }
        tracked = ["app.contract", "app.ts", "src/extra_a.py", "src/extra_b.py", "AGENTS.md"]
        ready = [
            # Shared-contract group on epic #5: #17 depends on #16, so existing rule keeps
            # independent slices together ([16, 18, 20] and [17, 19]).
            {
                "number": 16,
                "title": "Slice 16",
                "epic": 5,
                "labels": [],
                "mentioned_files": [],
                "open_blockers": [],
                "depends_on_refs": [],
            },
            {
                "number": 17,
                "title": "Slice 17",
                "epic": 5,
                "labels": [],
                "mentioned_files": [],
                "open_blockers": [],
                "depends_on_refs": [16],
            },
            {
                "number": 18,
                "title": "Slice 18",
                "epic": 5,
                "labels": [],
                "mentioned_files": [],
                "open_blockers": [],
                "depends_on_refs": [],
            },
            {
                "number": 19,
                "title": "Slice 19",
                "epic": 5,
                "labels": [],
                "mentioned_files": ["app.contract"],
                "open_blockers": [],
                "depends_on_refs": [],
            },
            {
                "number": 20,
                "title": "Slice 20",
                "epic": 5,
                "labels": [],
                "mentioned_files": [],
                "open_blockers": [],
                "depends_on_refs": [],
            },
            # Separate area:deps chain with disjoint code files must bundle as dependency_chain.
            {
                "number": 60,
                "title": "Deps base",
                "epic": None,
                "labels": ["area:deps"],
                "mentioned_files": ["src/extra_a.py"],
                "open_blockers": [],
                "depends_on_refs": [],
            },
            {
                "number": 61,
                "title": "Deps child",
                "epic": None,
                "labels": ["area:deps"],
                "mentioned_files": ["src/extra_b.py"],
                "open_blockers": [],
                "depends_on_refs": [60],
            },
        ]
        out = self.cli._compute_bundle_candidates(ready, cfg=cfg, tracked_repo_files=tracked)
        self.assertEqual([c["issues"] for c in out], [[16, 18, 20], [17, 19], [60, 61]])
        self.assertEqual(out[0]["overlap_source"], "shared_contract")
        self.assertNotIn("bundle_reason", out[0])
        self.assertEqual(out[1]["overlap_source"], "shared_contract")
        self.assertNotIn("bundle_reason", out[1])
        self.assertEqual(out[2]["bundle_reason"], "dependency_chain")
        self.assertEqual(out[2]["branch_slug"], "dev-60-61")


if __name__ == "__main__":
    unittest.main()
