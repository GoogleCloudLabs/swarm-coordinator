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

"""Tests for Stage D CLI commands: `operator-action` and `pitfalls --add`."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
COORD_CLI = REPO_ROOT / "skills" / "coordinator" / "scripts" / "coord_cli.py"


def _init_temp_repo(tmp_dir: str) -> Path:
    root = Path(tmp_dir)
    subprocess.run(["git", "init", "-q"], cwd=root, check=True)
    subprocess.run(
        ["git", "remote", "add", "origin", "https://github.com/acme-corp/widget-app.git"],
        cwd=root,
        check=True,
    )
    coord_dir = root / ".agents" / "coordinator"
    (coord_dir / "runtime").mkdir(parents=True, exist_ok=True)
    (coord_dir / "coordinator.json").write_text(
        json.dumps({"version": 1, "gate_command": "true"}),
        encoding="utf-8",
    )
    return root


def _run_cli(repo_root: Path, *args: str) -> subprocess.CompletedProcess[str]:
    env = dict(os.environ)
    env.pop("COORDINATOR_PITFALLS_PATH", None)
    return subprocess.run(
        [sys.executable, str(COORD_CLI), "--repo-dir", str(repo_root), *args],
        cwd=repo_root,
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )


class OperatorActionCliTests(unittest.TestCase):
    def test_lifecycle_requested_to_acknowledged_to_done_captures_post_apply_prs(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = _init_temp_repo(td)
            runtime = root / ".agents" / "coordinator" / "runtime"
            state_path = runtime / "operator_state.json"

            # Pre-populate operator_state.json with pausedIssues, dismissedEscalations,
            # and a `requested` Scorecard action created when the operator clicked.
            initial_state = {
                "pausedIssues": {"42": True},
                "dismissedEscalations": {"sw1:board:7": True},
                "promotedPitfalls": {"legacy:item": True},
                "scorecardActions": {
                    "promote_pitfall::area:billing::CODE_BUG::pr:11": {
                        "id": "promote_pitfall::area:billing::CODE_BUG::pr:11",
                        "action": "promote_pitfall",
                        "key": "area:billing::CODE_BUG::pr:11",
                        "area": "area:billing",
                        "state": "requested",
                        "requestedAt": "2026-11-23T20:00:00Z",
                        "requestedAtMs": 1763928000000,
                        "updatedAt": "2026-11-23T20:00:00Z",
                        "baseline": {
                            "metric": "area_change_request_pct",
                            "label": "Gate 4/5 change-request rate",
                            "unit": "%",
                            "direction": "lower",
                            "area": "area:billing",
                            "value": 60.0,
                            "sampleSize": 5,
                            "mergedPrsAtApply": [101],
                        },
                    }
                },
            }
            state_path.write_text(json.dumps(initial_state, indent=2), encoding="utf-8")

            # Add a merged PR #105 in transitions.jsonl before the fix is marked done.
            (runtime / "transitions.jsonl").write_text(
                json.dumps(
                    {
                        "time": "2026-11-23T20:05:00Z",
                        "event": "MERGED",
                        "issue": 55,
                        "pr": 105,
                        "area": "area:billing",
                    }
                )
                + "\n",
                encoding="utf-8",
            )

            # 1. List existing actions
            listed = _run_cli(root, "operator-action", "--list", "--json")
            self.assertEqual(listed.returncode, 0, listed.stderr)
            list_payload = json.loads(listed.stdout)
            self.assertTrue(list_payload["ok"])
            self.assertEqual(len(list_payload["actions"]), 1)
            self.assertEqual(list_payload["actions"][0]["state"], "requested")

            # 2. Transition requested -> acknowledged
            ack = _run_cli(
                root,
                "operator-action",
                "--id",
                "promote_pitfall::area:billing::CODE_BUG::pr:11",
                "--state",
                "acknowledged",
                "--json",
            )
            self.assertEqual(ack.returncode, 0, ack.stderr)
            ack_payload = json.loads(ack.stdout)
            self.assertEqual(ack_payload["action"]["state"], "acknowledged")
            self.assertTrue(ack_payload["action"]["acknowledgedAt"])

            # 3. Refuses `done` without --link and leaves state as `acknowledged`
            bad_done = _run_cli(
                root,
                "operator-action",
                "--id",
                "promote_pitfall::area:billing::CODE_BUG::pr:11",
                "--state",
                "done",
                "--json",
            )
            self.assertNotEqual(bad_done.returncode, 0)
            self.assertEqual(json.loads(bad_done.stdout)["reason"], "missing_link")
            saved_mid = json.loads(state_path.read_text(encoding="utf-8"))
            self.assertEqual(
                saved_mid["scorecardActions"]["promote_pitfall::area:billing::CODE_BUG::pr:11"][
                    "state"
                ],
                "acknowledged",
            )

            # 4. Transition acknowledged -> done with --link
            done = _run_cli(
                root,
                "operator-action",
                "--id",
                "promote_pitfall::area:billing::CODE_BUG::pr:11",
                "--state",
                "done",
                "--link",
                ".agents/coordinator/review-pitfalls.md",
                "--json",
            )
            self.assertEqual(done.returncode, 0, done.stderr)
            done_payload = json.loads(done.stdout)
            rec = done_payload["action"]
            self.assertEqual(rec["state"], "done")
            self.assertEqual(rec["link"], ".agents/coordinator/review-pitfalls.md")
            self.assertTrue(rec["completedAt"])
            self.assertTrue(rec["baseline"]["appliedAt"])
            self.assertIn(105, rec["baseline"]["mergedPrsAtApply"])
            self.assertIn(101, rec["baseline"]["mergedPrsAtApply"])

            # Verify unrelated keys in operator_state.json were preserved intact
            final_disk = json.loads(state_path.read_text(encoding="utf-8"))
            self.assertEqual(final_disk["pausedIssues"], {"42": True})
            self.assertEqual(final_disk["dismissedEscalations"], {"sw1:board:7": True})
            self.assertEqual(final_disk["promotedPitfalls"], {"legacy:item": True})

    def test_declined_requires_reason_and_clears_legacy_promoted_flag(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = _init_temp_repo(td)
            state_path = root / ".agents" / "coordinator" / "runtime" / "operator_state.json"
            state_path.write_text(
                json.dumps(
                    {
                        "pausedIssues": {},
                        "dismissedEscalations": {},
                        "promotedPitfalls": {
                            "blind_spot:docs/**": True,
                            "brief:blind_spot:docs/**": True,
                        },
                        "scorecardActions": {
                            "apply_brief_card::blind_spot:docs/**": {
                                "id": "apply_brief_card::blind_spot:docs/**",
                                "action": "apply_brief_card",
                                "key": "blind_spot:docs/**",
                                "state": "requested",
                                "requestedAt": "2026-11-23T20:00:00Z",
                                "requestedAtMs": 1763928000000,
                            }
                        },
                    }
                ),
                encoding="utf-8",
            )

            # Missing --reason must fail and leave file untouched
            missing_reason = _run_cli(
                root,
                "operator-action",
                "--action",
                "apply_brief_card",
                "--key",
                "blind_spot:docs/**",
                "--state",
                "declined",
                "--json",
            )
            self.assertNotEqual(missing_reason.returncode, 0)
            self.assertEqual(json.loads(missing_reason.stdout)["reason"], "missing_reason")
            unchanged = json.loads(state_path.read_text(encoding="utf-8"))
            self.assertEqual(
                unchanged["scorecardActions"]["apply_brief_card::blind_spot:docs/**"]["state"],
                "requested",
            )

            # Providing --reason transitions cleanly to declined
            ok_decline = _run_cli(
                root,
                "operator-action",
                "--action",
                "apply_brief_card",
                "--key",
                "blind_spot:docs/**",
                "--state",
                "declined",
                "--reason",
                "False alarm: test_docs_links.py already runs in Gate 1 hygiene.",
                "--json",
            )
            self.assertEqual(ok_decline.returncode, 0, ok_decline.stderr)
            updated = json.loads(state_path.read_text(encoding="utf-8"))
            entry = updated["scorecardActions"]["apply_brief_card::blind_spot:docs/**"]
            self.assertEqual(entry["state"], "declined")
            self.assertIn("False alarm", entry["reason"])
            self.assertNotIn("blind_spot:docs/**", updated["promotedPitfalls"])
            self.assertNotIn("brief:blind_spot:docs/**", updated["promotedPitfalls"])


class PitfallsAddCliTests(unittest.TestCase):
    def test_adds_scoped_single_line_bullet_and_deduplicates(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = _init_temp_repo(td)
            pitfalls_path = root / ".agents" / "coordinator" / "review-pitfalls.md"

            res = _run_cli(
                root,
                "pitfalls",
                "--area",
                "billing",
                "--origin",
                "CODE_BUG",
                "--add",
                "Compute invoice tax on integer cent subtotals before formatting currency strings.",
                "--json",
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            payload = json.loads(res.stdout)
            self.assertTrue(payload["ok"])
            self.assertTrue(payload["added"])
            self.assertEqual(payload["bulletCount"], 1)

            text = pitfalls_path.read_text(encoding="utf-8")
            self.assertIn("## [area:billing]", text)
            self.assertIn(
                "- **[CODE_BUG]** Compute invoice tax on integer cent subtotals "
                "before formatting currency strings.",
                text,
            )

            # Repeating the same rule is idempotent (does not duplicate)
            dup = _run_cli(
                root,
                "pitfalls",
                "--area",
                "billing",
                "--origin",
                "CODE_BUG",
                "--add",
                "Compute invoice tax on integer cent subtotals before formatting currency strings.",
                "--json",
            )
            self.assertEqual(dup.returncode, 0, dup.stderr)
            dup_payload = json.loads(dup.stdout)
            self.assertTrue(dup_payload["duplicate"])
            self.assertEqual(dup_payload["bulletCount"], 1)

    def test_refuses_multiline_missing_area_raw_review_notes_and_catch_alls(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = _init_temp_repo(td)
            runtime = root / ".agents" / "coordinator" / "runtime"
            pitfalls_path = root / ".agents" / "coordinator" / "review-pitfalls.md"

            # Seed a raw review note in transitions.jsonl to test verbatim/overlap rejection
            (runtime / "transitions.jsonl").write_text(
                json.dumps(
                    {
                        "time": "2026-11-23T19:00:00Z",
                        "event": "ADV_CHANGES_NEEDED",
                        "issue": 88,
                        "pr": 210,
                        "reason": (
                            "The webhook handler in routes/stripe.py drops signature "
                            "headers when body exceeds 64KB."
                        ),
                    }
                )
                + "\n",
                encoding="utf-8",
            )

            # 1. Missing --area refused
            r_no_area = _run_cli(
                root,
                "pitfalls",
                "--add",
                "Validate Stripe signature header before parsing webhook JSON payload.",
                "--json",
            )
            self.assertNotEqual(r_no_area.returncode, 0)
            self.assertEqual(json.loads(r_no_area.stdout)["reason"], "missing_area")
            self.assertFalse(pitfalls_path.exists())

            # 2. Multi-line bullet refused (not collapsed)
            r_multi = _run_cli(
                root,
                "pitfalls",
                "--area",
                "billing",
                "--add",
                "First line about webhook signatures.\nSecond line smuggled into the same bullet.",
                "--json",
            )
            self.assertNotEqual(r_multi.returncode, 0)
            self.assertEqual(json.loads(r_multi.stdout)["reason"], "multiline")
            self.assertFalse(pitfalls_path.exists())

            # 3. Structural review-note copy refused ("Round 1", "B1:", "(seen in PR #...)")
            for raw_note in [
                "Round 1 B1: missing null check on customer.tax_id in invoice builder.",
                "Validate customer tax ID before charge (seen in PR #11, PR #12).",
                "ADV_CHANGES_NEEDED: please fix the race condition in subscription renewal.",
            ]:
                r_raw = _run_cli(
                    root,
                    "pitfalls",
                    "--area",
                    "billing",
                    "--add",
                    raw_note,
                    "--json",
                )
                self.assertNotEqual(r_raw.returncode, 0, f"Should reject raw note: {raw_note}")
                self.assertEqual(json.loads(r_raw.stdout)["reason"], "raw_review_note")
                self.assertFalse(pitfalls_path.exists())

            # 4. Verbatim / near-verbatim copy of stored transition review note refused
            r_stored = _run_cli(
                root,
                "pitfalls",
                "--area",
                "billing",
                "--add",
                (
                    "The webhook handler in routes/stripe.py drops signature "
                    "headers when body exceeds 64KB."
                ),
                "--json",
            )
            self.assertNotEqual(r_stored.returncode, 0)
            self.assertEqual(json.loads(r_stored.stdout)["reason"], "raw_review_note")
            self.assertFalse(pitfalls_path.exists())

            # 5. Whole-area catch-alls refused
            for catch_all in [
                "Be careful when changing billing code and check all edge cases.",
                "Always test all billing edge cases thoroughly before opening a PR.",
                "Ensure correctness and avoid regressions in billing.",
            ]:
                r_catch = _run_cli(
                    root,
                    "pitfalls",
                    "--area",
                    "billing",
                    "--add",
                    catch_all,
                    "--json",
                )
                self.assertNotEqual(r_catch.returncode, 0, f"Should reject catch-all: {catch_all}")
                self.assertEqual(json.loads(r_catch.stdout)["reason"], "catch_all")
                self.assertFalse(pitfalls_path.exists())

    def test_enforces_bullet_and_byte_budget_after_insertion(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = _init_temp_repo(td)
            pitfalls_path = root / ".agents" / "coordinator" / "review-pitfalls.md"

            # Seed 34 bullets -> 35th succeeds, 36th is refused leaving 35 on disk.
            lines = ["# Review Pitfalls", "", "## [area:billing]"]
            for idx in range(1, 35):
                lines.append(
                    f"- **[CODE_BUG]** Guardrail #{idx}: preserve idempotency "
                    f"token across retry window {idx}."
                )
            pitfalls_path.write_text("\n".join(lines) + "\n", encoding="utf-8")

            ok_35 = _run_cli(
                root,
                "pitfalls",
                "--area",
                "billing",
                "--origin",
                "CODE_BUG",
                "--add",
                "Verify ledger debit and credit totals balance before committing payout batch.",
                "--json",
            )
            self.assertEqual(ok_35.returncode, 0, ok_35.stderr)
            self.assertEqual(json.loads(ok_35.stdout)["bulletCount"], 35)
            disk_after_35 = pitfalls_path.read_text(encoding="utf-8")

            # 36th bullet must fail post-insertion budget check and leave disk unchanged
            refused_36 = _run_cli(
                root,
                "pitfalls",
                "--area",
                "billing",
                "--origin",
                "CODE_BUG",
                "--add",
                "Reject negative refund adjustments when settled invoice balance is zero.",
                "--json",
            )
            self.assertNotEqual(refused_36.returncode, 0)
            err_payload = json.loads(refused_36.stdout)
            self.assertFalse(err_payload["ok"])
            self.assertEqual(err_payload["reason"], "over_budget")
            self.assertEqual(pitfalls_path.read_text(encoding="utf-8"), disk_after_35)

            # Byte budget (> 12 KiB after insertion with < 35 bullets) also refused before write
            prose_padding = "<!-- " + ("x" * 12150) + " -->"
            padded_doc = (
                "# Review Pitfalls\n\n"
                + prose_padding
                + "\n\n## [area:billing]\n"
                + "- **[CODE_BUG]** Keep integer cent arithmetic in settlement exports.\n"
            )
            self.assertLessEqual(len(padded_doc.encode("utf-8")), 12 * 1024)
            pitfalls_path.write_text(padded_doc, encoding="utf-8")

            refused_bytes = _run_cli(
                root,
                "pitfalls",
                "--area",
                "billing",
                "--origin",
                "CODE_BUG",
                "--add",
                (
                    "Lock subscription row with SELECT FOR UPDATE before "
                    "mutating billing cycle anchor."
                ),
                "--json",
            )
            self.assertNotEqual(refused_bytes.returncode, 0)
            bytes_payload = json.loads(refused_bytes.stdout)
            self.assertEqual(bytes_payload["reason"], "over_budget")
            self.assertEqual(pitfalls_path.read_text(encoding="utf-8"), padded_doc)


if __name__ == "__main__":
    unittest.main()


class ReviewFixTests(unittest.TestCase):
    def test_area_is_normalized_and_checked_and_line_separators_are_refused(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = _init_temp_repo(td)
            pitfalls_path = root / ".agents" / "coordinator" / "review-pitfalls.md"
            rule = "Compute invoice tax on integer cent subtotals before rounding."

            for bad_area in ("billing]\n## Injected\n- extra", "src/billing", "+++"):
                res = _run_cli(root, "pitfalls", "--area", bad_area, "--add", rule, "--json")
                self.assertNotEqual(res.returncode, 0, bad_area)
                self.assertEqual(json.loads(res.stdout)["reason"], "invalid_area")
                self.assertFalse(pitfalls_path.exists())

            for sep in ("\u2028", "\u2029", "\x85", "\x0b", "\x0c"):
                smuggled = f"Compute invoice tax on integer cents.{sep}## Injected heading"
                res = _run_cli(root, "pitfalls", "--area", "billing", "--add", smuggled, "--json")
                self.assertNotEqual(res.returncode, 0, repr(sep))
                self.assertEqual(json.loads(res.stdout)["reason"], "multiline")
                self.assertFalse(pitfalls_path.exists())

            inferred = _run_cli(
                root, "pitfalls", "--area", "inferred:billing", "--add", rule, "--json"
            )
            self.assertEqual(inferred.returncode, 0, inferred.stdout)
            self.assertIn("## [area:billing]", pitfalls_path.read_text(encoding="utf-8"))

            wide = _run_cli(
                root,
                "pitfalls",
                "--area",
                "repo-wide",
                "--add",
                "Pin subprocess timeouts on every external gh invocation.",
                "--json",
            )
            self.assertEqual(wide.returncode, 0, wide.stdout)
            text = pitfalls_path.read_text(encoding="utf-8")
            self.assertIn("## [area:global]", text)
            self.assertNotIn("repo-wide]", text)
            audit = json.loads(_run_cli(root, "pitfalls", "--audit", "--json").stdout)
            self.assertEqual(audit["untaggedBullets"], 0)
            self.assertEqual(audit["byAreaCounts"], {"billing": 1, "global": 1})
