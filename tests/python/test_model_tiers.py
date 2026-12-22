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

"""Unit tests for 3-tier role and risk-based model routing (issue #238)."""

from __future__ import annotations

import io
import json
import subprocess
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

from _support import load_cli

cli = load_cli()
from coord_lib import workflow_profiles as profiles  # noqa: E402


def _sample_catalog() -> list[dict[str, object]]:
    return [
        {
            "catalog_id": "gemini-2.5-flash-lite",
            "label": "Gemini 2.5 Flash-Lite",
            "vendor_family": "Gemini",
            "tier": "lite",
            "cost_rank": 0,
            "pct": 95,
            "quota_pool": "gemini-lite",
        },
        {
            "catalog_id": "gemini-2.5-flash",
            "label": "Gemini 2.5 Flash",
            "vendor_family": "Gemini",
            "tier": "flash",
            "cost_rank": 0,
            "pct": 90,
            "quota_pool": "gemini-flash",
        },
        {
            "catalog_id": "claude-sonnet-4",
            "label": "Claude Sonnet 4",
            "vendor_family": "Claude",
            "tier": "frontier",
            "cost_rank": 0,
            "pct": 85,
            "quota_pool": "claude-frontier",
        },
        {
            "catalog_id": "claude-opus-4",
            "label": "Claude Opus 4",
            "vendor_family": "Claude",
            "tier": "frontier",
            "cost_rank": 1,
            "pct": 80,
            "quota_pool": "claude-frontier",
        },
        {
            "catalog_id": "gemini-2.5-pro",
            "label": "Gemini 2.5 Pro",
            "vendor_family": "Gemini",
            "tier": "frontier",
            "cost_rank": 0,
            "pct": 88,
            "quota_pool": "gemini-pro",
        },
    ]


class ModelTiersConfigTests(unittest.TestCase):
    def test_defaults_when_omitted(self) -> None:
        tiers, errors = profiles.resolve_model_tiers_settings({})
        self.assertEqual(errors, [])
        self.assertEqual(tiers, {"mechanical": [], "standard": [], "frontier": []})

    def test_valid_lists_and_single_strings(self) -> None:
        cfg = {
            "model_tiers": {
                "mechanical": "gemini-2.5-flash-lite",
                "standard": ["gemini-2.5-flash", "Gemini-2.5-Flash", "claude-sonnet-4"],
                "frontier": ["claude-opus-4", "gemini-2.5-pro"],
            }
        }
        tiers, errors = profiles.resolve_model_tiers_settings(cfg)
        self.assertEqual(errors, [])
        self.assertEqual(tiers["mechanical"], ["gemini-2.5-flash-lite"])
        self.assertEqual(tiers["standard"], ["gemini-2.5-flash", "claude-sonnet-4"])
        self.assertEqual(tiers["frontier"], ["claude-opus-4", "gemini-2.5-pro"])

    def test_rejects_invalid_model_tiers(self) -> None:
        for bad_cfg in [
            {"model_tiers": ["gemini-2.5-flash"]},
            {"model_tiers": {"unknown_tier": ["gemini-2.5-flash"]}},
            {"model_tiers": {"mechanical": ""}},
            {"model_tiers": {"standard": ["gemini-2.5-flash", "   "]}},
            {"model_tiers": {"frontier": 123}},
        ]:
            tiers, errors = profiles.resolve_model_tiers_settings(bad_cfg)
            self.assertTrue(errors, f"expected validation error for {bad_cfg!r}")
            self.assertEqual(tiers, {"mechanical": [], "standard": [], "frontier": []})


class RoutingTierMappingTests(unittest.TestCase):
    def test_role_and_risk_mapping(self) -> None:
        cases = [
            ("monitor", None, ("mechanical", "standard")),
            ("monitor", "high", ("mechanical", "high")),
            ("pr-mgr", "low", ("mechanical", "low")),
            ("test-rev", None, ("standard", "standard")),
            ("test-rev", "low", ("standard", "low")),
            ("test-rev", "standard", ("standard", "standard")),
            ("test-rev", "high", ("frontier", "high")),
            ("dev", "low", ("standard", "low")),
            ("dev", None, ("frontier", "standard")),
            ("dev", "standard", ("frontier", "standard")),
            ("dev", "high", ("frontier", "high")),
            ("adv-rev", "low", ("frontier", "low")),
            ("adv-rev", "standard", ("frontier", "standard")),
            ("adv-rev", "high", ("frontier", "high")),
            ("adv-rev-wave", "low", ("frontier", "low")),
            ("adv-rev-wave", "high", ("frontier", "high")),
        ]
        for role, risk, expected in cases:
            with self.subTest(role=role, risk=risk):
                self.assertEqual(cli.resolve_routing_tier(role, risk), expected)

    def test_invalid_risk_raises(self) -> None:
        with self.assertRaises(ValueError):
            cli.resolve_routing_tier("dev", "extreme")


class TieredSelectionAndCrossFamilyTests(unittest.TestCase):
    def test_backwards_compatible_defaults_preserve_frontier_test_rev(self) -> None:
        decision = cli.select_reviewer_model(
            _sample_catalog(),
            dev_model="claude-opus-4",
            role="test-rev",
        )
        self.assertEqual(decision["routing_tier"], "standard")
        self.assertEqual(decision["risk_level"], "standard")
        # Without model_tiers or explicit low risk, test-rev stays frontier opposite-family.
        self.assertEqual(decision["recommended"]["catalog_id"], "gemini-2.5-pro")
        self.assertEqual(decision["recommended"]["vendor_family"], "Gemini")

    def test_mechanical_roles_pick_lite_or_configured_mechanical(self) -> None:
        models = _sample_catalog()
        for role in ("monitor", "pr-mgr"):
            with self.subTest(role=role):
                decision = cli.select_reviewer_model(models, role=role)
                self.assertEqual(decision["routing_tier"], "mechanical")
                self.assertEqual(decision["recommended"]["catalog_id"], "gemini-2.5-flash-lite")

    def test_low_risk_dev_uses_standard_tier(self) -> None:
        models = _sample_catalog()
        decision = cli.select_reviewer_model(models, role="dev", risk="low")
        self.assertEqual(decision["routing_tier"], "standard")
        self.assertEqual(decision["recommended"]["catalog_id"], "gemini-2.5-flash")

        high_dev = cli.select_reviewer_model(models, role="dev", risk="high")
        self.assertEqual(high_dev["routing_tier"], "frontier")
        self.assertEqual(high_dev["recommended"]["tier"], "frontier")

    def test_configured_model_tiers_drive_standard_test_rev_with_cross_family(self) -> None:
        models = _sample_catalog()
        tiers = {
            "mechanical": ["gemini-2.5-flash-lite"],
            "standard": ["gemini-2.5-flash", "claude-sonnet-4"],
            "frontier": ["claude-opus-4", "gemini-2.5-pro"],
        }
        # Claude dev -> opposite-family Gemini standard tier model
        d1 = cli.select_reviewer_model(
            models,
            dev_model="claude-opus-4",
            role="test-rev",
            risk="standard",
            model_tiers=tiers,
        )
        self.assertEqual(d1["routing_tier"], "standard")
        self.assertEqual(d1["recommended"]["catalog_id"], "gemini-2.5-flash")
        self.assertEqual(d1["recommended"]["vendor_family"], "Gemini")

        # Gemini dev -> skips Gemini standard entry and picks opposite-family Claude entry
        d2 = cli.select_reviewer_model(
            models,
            dev_model="gemini-2.5-pro",
            role="test-rev",
            risk="standard",
            model_tiers=tiers,
        )
        self.assertEqual(d2["recommended"]["catalog_id"], "claude-sonnet-4")
        self.assertEqual(d2["recommended"]["vendor_family"], "Claude")

    def test_gate4_adv_rev_and_wave_always_enforce_frontier_cross_family(self) -> None:
        models = _sample_catalog()
        # Even if frontier config only lists Claude models and risk is low, a Claude dev
        # must still receive an opposite-family Gemini frontier reviewer.
        same_family_tiers = {
            "mechanical": ["gemini-2.5-flash-lite"],
            "standard": ["gemini-2.5-flash"],
            "frontier": ["claude-opus-4", "claude-sonnet-4"],
        }
        for role in ("adv-rev", "adv-rev-wave"):
            with self.subTest(role=role):
                decision = cli.select_reviewer_model(
                    models,
                    dev_model="claude-opus-4",
                    role=role,
                    risk="low",
                    model_tiers=same_family_tiers,
                    cross_family_review=True,
                )
                self.assertEqual(decision["routing_tier"], "frontier")
                self.assertEqual(decision["recommended"]["tier"], "frontier")
                self.assertEqual(decision["recommended"]["vendor_family"], "Gemini")
                self.assertEqual(decision["recommended"]["catalog_id"], "gemini-2.5-pro")

    def test_empty_catalog_fallbacks_respect_tiers(self) -> None:
        mech = cli.select_reviewer_model([], role="monitor")
        self.assertEqual(mech["routing_tier"], "mechanical")
        self.assertEqual(mech["recommended"]["catalog_id"], "flash_lite")

        low_dev = cli.select_reviewer_model([], role="dev", risk="low")
        self.assertEqual(low_dev["routing_tier"], "standard")
        self.assertEqual(low_dev["recommended"]["catalog_id"], "flash")

        adv = cli.select_reviewer_model([], dev_model="claude-opus-4", role="adv-rev-wave")
        self.assertEqual(adv["routing_tier"], "frontier")
        self.assertEqual(adv["recommended"]["catalog_id"], "pro")

    def test_quota_fallback_models_does_not_override_non_frontier_tiers(self) -> None:
        frontier_fallbacks = ["claude-sonnet-4", "gemini-2.5-pro", "gpt-4o"]
        catalog = _sample_catalog()

        # When model_tiers is omitted, non-frontier roles must stay on their tier pool.
        for role, risk, expected_routing, expected_tiers in (
            ("monitor", None, "mechanical", {"lite", "flash"}),
            ("pr-mgr", None, "mechanical", {"lite", "flash"}),
            ("dev", "low", "standard", {"flash"}),
            ("test-rev", "low", "standard", {"flash"}),
        ):
            with self.subTest(case="omitted_tiers", role=role, risk=risk):
                decision = cli.select_reviewer_model(
                    catalog,
                    role=role,
                    risk=risk,
                    quota_fallback_models=frontier_fallbacks,
                )
                self.assertEqual(decision["routing_tier"], expected_routing)
                self.assertIn(decision["recommended"]["tier"], expected_tiers)
                self.assertNotEqual(decision["recommended"]["tier"], "frontier")

        # When configured model_tiers entry is depleted, non-frontier roles still fall back
        # to their own tier pool rather than frontier quota_fallback_models.
        depleted_catalog = [
            {**m, "pct": 5 if m["catalog_id"] == "gemini-2.5-flash-lite" else m["pct"]}
            for m in catalog
        ]
        mech_decision = cli.select_reviewer_model(
            depleted_catalog,
            role="monitor",
            model_tiers={"mechanical": ["gemini-2.5-flash-lite"]},
            quota_fallback_models=frontier_fallbacks,
        )
        self.assertEqual(mech_decision["routing_tier"], "mechanical")
        self.assertIn(mech_decision["recommended"]["tier"], {"lite", "flash"})
        self.assertNotEqual(mech_decision["recommended"]["tier"], "frontier")

        # Frontier roles continue to honor quota_fallback_models.
        frontier_decision = cli.select_reviewer_model(
            catalog,
            role="dev",
            risk="standard",
            quota_fallback_models=frontier_fallbacks,
        )
        self.assertEqual(frontier_decision["routing_tier"], "frontier")
        self.assertEqual(frontier_decision["recommended"]["catalog_id"], "claude-sonnet-4")

        # Default test-rev (risk omitted, model_tiers omitted) uses the frontier pool and
        # must continue honoring quota_fallback_models (including cross_family_review=False).
        default_test_rev = cli.select_reviewer_model(
            catalog,
            role="test-rev",
            cross_family_review=False,
            quota_fallback_models=["claude-sonnet-4", "gemini-2.5-pro", "gpt-4o"],
        )
        self.assertEqual(default_test_rev["recommended"]["catalog_id"], "claude-sonnet-4")
        self.assertIn(
            "claude-sonnet-4",
            [b["catalog_id"] for b in default_test_rev["healthy_fallback_buckets"]],
        )

        # Depleting model_tiers["standard"] on dev --risk low must fall back to another
        # healthy flash model instead of jumping straight to a higher-quota frontier model.
        flash_failover_catalog = [
            {**m, "pct": 5 if m["catalog_id"] == "gemini-2.5-flash" else m["pct"]} for m in catalog
        ] + [
            {
                "catalog_id": "gemini-helium-medium",
                "label": "Gemini Helium (Medium)",
                "vendor_family": "Gemini",
                "tier": "flash",
                "cost_rank": 1,
                "pct": 60,
                "quota_pool": "gemini-helium",
            }
        ]
        low_dev_failover = cli.select_reviewer_model(
            flash_failover_catalog,
            role="dev",
            risk="low",
            model_tiers={"standard": ["gemini-2.5-flash"]},
            quota_fallback_models=frontier_fallbacks,
        )
        self.assertEqual(low_dev_failover["routing_tier"], "standard")
        self.assertEqual(low_dev_failover["recommended"]["tier"], "flash")
        self.assertEqual(low_dev_failover["recommended"]["catalog_id"], "gemini-helium-medium")


class ModelsCliIntegrationTests(unittest.TestCase):
    def test_cli_models_accepts_roles_risk_and_model_tiers_config(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            repo = Path(td)
            subprocess.run(["git", "init", "-q"], cwd=repo, check=True)
            subprocess.run(
                ["git", "remote", "add", "origin", "https://github.com/example/demo.git"],
                cwd=repo,
                check=True,
            )
            cfg_dir = repo / ".agents" / "coordinator"
            cfg_dir.mkdir(parents=True)
            (cfg_dir / "coordinator.json").write_text(
                json.dumps(
                    {
                        "model_tiers": {
                            "mechanical": ["gemini-2.5-flash-lite"],
                            "standard": ["gemini-2.5-flash"],
                            "frontier": ["claude-opus-4", "gemini-2.5-pro"],
                        }
                    }
                ),
                encoding="utf-8",
            )
            with (
                mock.patch.object(cli, "discover_available_models", return_value=_sample_catalog()),
                mock.patch.object(cli, "_resolve_agentapi_bin", return_value=None),
            ):
                buf = io.StringIO()
                with redirect_stdout(buf):
                    rc = cli.main(
                        [
                            "--repo-dir",
                            str(repo),
                            "models",
                            "--role",
                            "adv-rev-wave",
                            "--risk",
                            "low",
                            "--dev-model",
                            "gemini-2.5-flash",
                            "--json",
                        ]
                    )
                self.assertEqual(rc, 0)
                payload = json.loads(buf.getvalue())
                self.assertEqual(payload["role"], "adv-rev-wave")
                self.assertEqual(payload["risk_level"], "low")
                self.assertEqual(payload["routing_tier"], "frontier")
                self.assertEqual(payload["recommended"]["vendor_family"], "Claude")
                self.assertEqual(payload["recommended"]["catalog_id"], "claude-opus-4")

                buf_mech = io.StringIO()
                with redirect_stdout(buf_mech):
                    rc_m = cli.main(
                        [
                            "--repo-dir",
                            str(repo),
                            "models",
                            "--role",
                            "pr-mgr",
                            "--json",
                        ]
                    )
                self.assertEqual(rc_m, 0)
                mech_payload = json.loads(buf_mech.getvalue())
                self.assertEqual(mech_payload["routing_tier"], "mechanical")
                self.assertEqual(mech_payload["recommended"]["catalog_id"], "gemini-2.5-flash-lite")


if __name__ == "__main__":
    unittest.main()
