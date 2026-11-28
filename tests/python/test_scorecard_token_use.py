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

"""CLI tests for Scorecard token-use reporting in `coord_cli.py scorecard`."""

from __future__ import annotations

import io
import json
import os
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

from _support import load_cli, make_repo, write_config

SLUG = "acme-org/widget-api"
T0 = 1_800_000_000_000


class ScorecardTokenUseCliTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def _setup_repo(self, tmp: str) -> tuple[Path, Path]:
        repo = make_repo(Path(tmp) / "repo")
        write_config(repo)
        runtime = repo / ".agents" / "coordinator" / "runtime"
        runtime.mkdir(parents=True, exist_ok=True)
        (runtime / "escape_sweep.json").write_text(
            json.dumps({"swept_at": "2026-11-08T12:00:00Z", "repo_slug": SLUG}) + "\n",
            encoding="utf-8",
        )
        (Path(tmp) / "home").mkdir(exist_ok=True)
        env_patch = mock.patch.dict(
            os.environ,
            {
                "HOME": str(Path(tmp) / "home"),
                "ANTIGRAVITY_EXECUTABLE_DATA_DIR": str(Path(tmp) / "board-data"),
            },
        )
        env_patch.start()
        self.addCleanup(env_patch.stop)
        return repo, runtime

    def _run_scorecard(self, repo: Path, *extra: str) -> str:
        buf = io.StringIO()
        with redirect_stdout(buf):
            rc = self.cli.main(["--repo-dir", str(repo), "scorecard", *extra])
        self.assertEqual(rc, 0, buf.getvalue())
        return buf.getvalue()

    def test_scorecard_json_and_text_report_tokens_roles_daemons_and_bundle_dedup(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo, runtime = self._setup_repo(tmp)
            header = {
                "ledgerFormat": 2,
                "rows": 4,
                "legacyImportedSlugs": [],
                "daemonTokensBySlug": {
                    SLUG: {
                        "coordinator": {
                            "conv-coord": {
                                "name": "coordinator",
                                "conversationId": "conv-coord",
                                "input_tokens": 5000,
                                "output_tokens": 1000,
                                "cache_read_tokens": 8000,
                            }
                        },
                        "prMgr": {
                            "conv-prmgr": {
                                "name": "pr-mgr",
                                "conversationId": "conv-prmgr",
                                "input_tokens": 1750,
                                "output_tokens": 350,
                                "cache_read_tokens": 2900,
                            }
                        },
                    }
                },
            }
            bundle_workers = {
                "conv-dev-12": {
                    "role": "developer",
                    "name": "dev-1-2",
                    "conversationId": "conv-dev-12",
                    "input_tokens": 3000,
                    "output_tokens": 1000,
                    "cache_read_tokens": 4000,
                },
                "conv-tr-12": {
                    "role": "test_reviewer",
                    "name": "test-rev-1-2",
                    "conversationId": "conv-tr-12",
                    "input_tokens": 500,
                    "output_tokens": 200,
                    "cache_read_tokens": 600,
                },
                "conv-adv-12": {
                    "role": "code_reviewer",
                    "name": "adv-rev-1-2",
                    "conversationId": "conv-adv-12",
                    "input_tokens": 800,
                    "output_tokens": 200,
                    "cache_read_tokens": 1000,
                },
            }
            rows = [
                # Bundled #1 + #2 on PR 201 (total uncached 5700, cache_read 5600)
                {
                    "key": f"{SLUG}#1",
                    "repoSlug": SLUG,
                    "issue": 1,
                    "prNumber": 201,
                    "title": "Bundle part 1",
                    "area": "area:api",
                    "gate": 6,
                    "merged": True,
                    "devFamily": "Claude",
                    "advFamily": "Gemini Pro",
                    "advRounds": 1,
                    "updatedAtMs": T0 + 1000,
                    "workerTokenUsage": bundle_workers,
                },
                {
                    "key": f"{SLUG}#2",
                    "repoSlug": SLUG,
                    "issue": 2,
                    "prNumber": 201,
                    "title": "Bundle part 2",
                    "area": "area:api",
                    "gate": 6,
                    "merged": True,
                    "devFamily": "Claude",
                    "advFamily": "Gemini Pro",
                    "advRounds": 1,
                    "updatedAtMs": T0 + 2000,
                    "workerTokenUsage": bundle_workers,
                },
                # Single ticket #3 on PR 203 (total uncached 2700, cache_read 2400)
                {
                    "key": f"{SLUG}#3",
                    "repoSlug": SLUG,
                    "issue": 3,
                    "prNumber": 203,
                    "title": "Single ticket",
                    "area": "area:api",
                    "gate": 6,
                    "merged": True,
                    "devFamily": "Gemini Pro",
                    "advFamily": "Claude",
                    "advRounds": 1,
                    "updatedAtMs": T0 + 3000,
                    "workerTokenUsage": {
                        "conv-dev-3": {
                            "role": "developer",
                            "name": "dev-3",
                            "conversationId": "conv-dev-3",
                            "input_tokens": 2000,
                            "output_tokens": 700,
                            "cache_read_tokens": 2400,
                        }
                    },
                },
                # Merged ticket #4 with NO token record
                {
                    "key": f"{SLUG}#4",
                    "repoSlug": SLUG,
                    "issue": 4,
                    "prNumber": 204,
                    "title": "No token record",
                    "area": "area:api",
                    "gate": 6,
                    "merged": True,
                    "devFamily": "Claude",
                    "advFamily": "Gemini Pro",
                    "advRounds": 1,
                    "updatedAtMs": T0 + 4000,
                },
            ]
            (runtime / "board_ledger.jsonl").write_text(
                "\n".join([json.dumps(header), *(json.dumps(r) for r in rows)]) + "\n",
                encoding="utf-8",
            )

            raw_json = self._run_scorecard(repo, "--json")
            card = json.loads(raw_json)
            tokens = card["kpis"]["tokens"]
            self.assertTrue(tokens["known"])
            self.assertEqual(tokens["mergedUnitCount"], 3)
            self.assertEqual(tokens["recordedUnitCount"], 2)
            self.assertEqual(tokens["noRecordCount"], 1)
            self.assertEqual(tokens["uncached"]["median"], 4200)
            self.assertEqual(tokens["cacheRead"]["median"], 4000)
            self.assertEqual(tokens["totals"]["input_tokens"], 6300)
            self.assertEqual(tokens["totals"]["output_tokens"], 2100)
            self.assertEqual(tokens["totals"]["cache_read_tokens"], 8000)
            self.assertEqual(tokens["totals"]["uncached_tokens"], 8400)
            self.assertEqual(tokens["coordinator"]["uncached_tokens"], 6000)
            self.assertEqual(tokens["prMgr"]["uncached_tokens"], 2100)

            plain = self._run_scorecard(repo)
            self.assertIn("4,200", plain.replace("4200", "4,200"))
            self.assertIn("1 no record", plain.lower())
            self.assertRegex(plain, r"coordinator[^\n]*(?:6,000|6000)[^\n]*(?:8,000|8000)")
            self.assertRegex(plain, r"pr-mgr[^\n]*(?:2,100|2100)[^\n]*(?:2,900|2900)")
            self.assertNotRegex(plain, r"[$€£¥]|\bUSD\b")

    def test_scorecard_reports_token_use_not_known_when_no_token_records_exist(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo, runtime = self._setup_repo(tmp)
            row = {
                "key": f"{SLUG}#10",
                "repoSlug": SLUG,
                "issue": 10,
                "prNumber": 210,
                "title": "Legacy row",
                "area": "area:api",
                "gate": 6,
                "merged": True,
                "steps": 32,
                "updatedAtMs": T0 + 1000,
            }
            (runtime / "board_ledger.jsonl").write_text(
                json.dumps({"ledgerFormat": 2, "rows": 1, "legacyImportedSlugs": []})
                + "\n"
                + json.dumps(row)
                + "\n",
                encoding="utf-8",
            )
            card = json.loads(self._run_scorecard(repo, "--json"))
            self.assertFalse(card["kpis"]["tokens"]["known"])
            plain = self._run_scorecard(repo)
            self.assertIn("Token use: not known", plain)
            self.assertNotRegex(plain, r"[$€£¥]|\bUSD\b")

    def test_scorecard_when_only_open_ticket_or_daemon_has_tokens_prints_no_record_not_zero(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo, runtime = self._setup_repo(tmp)
            header = {
                "ledgerFormat": 2,
                "rows": 3,
                "legacyImportedSlugs": [],
                "daemonTokensBySlug": {
                    SLUG: {
                        "coordinator": {
                            "conv-coord": {
                                "name": "coordinator",
                                "conversationId": "conv-coord",
                                "input_tokens": 5000,
                                "output_tokens": 1000,
                                "cache_read_tokens": 8000,
                            }
                        }
                    }
                },
            }
            rows = [
                {
                    "key": f"{SLUG}#1",
                    "repoSlug": SLUG,
                    "issue": 1,
                    "prNumber": 201,
                    "title": "Pre-upgrade merged 1",
                    "area": "area:api",
                    "gate": 6,
                    "merged": True,
                    "updatedAtMs": T0 + 1000,
                },
                {
                    "key": f"{SLUG}#2",
                    "repoSlug": SLUG,
                    "issue": 2,
                    "prNumber": 202,
                    "title": "Pre-upgrade merged 2",
                    "area": "area:api",
                    "gate": 6,
                    "merged": True,
                    "updatedAtMs": T0 + 2000,
                },
                {
                    "key": f"{SLUG}#3",
                    "repoSlug": SLUG,
                    "issue": 3,
                    "title": "In-progress ticket with tokens",
                    "area": "area:api",
                    "gate": 3,
                    "merged": False,
                    "updatedAtMs": T0 + 3000,
                    "workerTokenUsage": {
                        "conv-dev-3": {
                            "role": "developer",
                            "name": "dev-3",
                            "conversationId": "conv-dev-3",
                            "input_tokens": 1200,
                            "output_tokens": 300,
                            "cache_read_tokens": 2000,
                        }
                    },
                },
            ]
            (runtime / "board_ledger.jsonl").write_text(
                "\n".join([json.dumps(header), *(json.dumps(r) for r in rows)]) + "\n",
                encoding="utf-8",
            )

            card = json.loads(self._run_scorecard(repo, "--json"))
            tokens = card["kpis"]["tokens"]
            self.assertTrue(tokens["known"])
            self.assertEqual(tokens["mergedUnitCount"], 2)
            self.assertEqual(tokens["recordedUnitCount"], 0)
            self.assertEqual(tokens["noRecordCount"], 2)
            self.assertEqual(tokens["uncached"]["n"], 0)

            plain = self._run_scorecard(repo)
            self.assertIn("Token use per merged unit: no record (2 no record).", plain)
            self.assertIn("Token totals: no record.", plain)
            self.assertNotIn("median 0 uncached", plain)
            self.assertNotIn("median 0 cache", plain)
            self.assertNotIn("input 0", plain)
            self.assertNotIn("dev 0", plain)
            self.assertRegex(plain, r"coordinator[^\n]*6,000 uncached[^\n]*8,000 cache read")
            self.assertRegex(plain, r"pr-mgr no record")

    def test_scorecard_role_with_zero_units_prints_no_record(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo, runtime = self._setup_repo(tmp)
            rows = [
                {
                    "key": f"{SLUG}#1",
                    "repoSlug": SLUG,
                    "issue": 1,
                    "prNumber": 201,
                    "title": "Fast-track ticket",
                    "area": "area:api",
                    "gate": 6,
                    "merged": True,
                    "fastTrack": True,
                    "updatedAtMs": T0 + 1000,
                    "workerTokenUsage": {
                        "conv-dev-1": {
                            "role": "developer",
                            "name": "dev-1",
                            "conversationId": "conv-dev-1",
                            "input_tokens": 1500,
                            "output_tokens": 500,
                            "cache_read_tokens": 3000,
                        }
                    },
                }
            ]
            (runtime / "board_ledger.jsonl").write_text(
                "\n".join(
                    [
                        json.dumps({"ledgerFormat": 2, "rows": 1, "legacyImportedSlugs": []}),
                        *(json.dumps(r) for r in rows),
                    ]
                )
                + "\n",
                encoding="utf-8",
            )
            plain = self._run_scorecard(repo)
            self.assertIn("dev 2,000, test-rev no record, adv-rev no record", plain)
