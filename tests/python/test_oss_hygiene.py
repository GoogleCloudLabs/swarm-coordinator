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

"""Unit tests for scripts/oss_hygiene.py."""

from __future__ import annotations

import importlib.util
import sys
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
SCRIPT_PATH = REPO_ROOT / "scripts" / "oss_hygiene.py"

spec = importlib.util.spec_from_file_location("oss_hygiene", SCRIPT_PATH)
assert spec is not None and spec.loader is not None
oss_hygiene = importlib.util.module_from_spec(spec)
sys.modules["oss_hygiene"] = oss_hygiene
spec.loader.exec_module(oss_hygiene)

APACHE_HEADER = """# Copyright 2026 Google LLC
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
"""


def seed_minimal_clean_repo(root: Path) -> None:
    (root / "LICENSE").write_text(
        "Apache License\nVersion 2.0, January 2004\nhttp://www.apache.org/licenses/\n",
        encoding="utf-8",
    )
    (root / "CONTRIBUTING.md").write_text(
        "# Contributing\n\n"
        "Sign the CLA at https://cla.developers.google.com/ before sending a PR.\n",
        encoding="utf-8",
    )
    (root / "README.md").write_text(
        "# Sample\n\n"
        "This is not an officially supported Google product.\n"
        "This project is not eligible for the Google Open Source Software "
        "Vulnerability Rewards Program.\n",
        encoding="utf-8",
    )


class OssHygieneTests(unittest.TestCase):
    def test_live_repository_is_clean(self) -> None:
        findings = oss_hygiene.scan_repository(REPO_ROOT)
        self.assertEqual(findings, [])

    def test_clean_temp_repo_passes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            seed_minimal_clean_repo(root)
            (root / "tool.py").write_text(APACHE_HEADER + "\nVALUE = 1\n", encoding="utf-8")
            self.assertEqual(oss_hygiene.scan_repository(root), [])

    def test_catches_missing_apache_header(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            seed_minimal_clean_repo(root)
            (root / "tool.py").write_text("VALUE = 1\n", encoding="utf-8")
            rules = {f.rule for f in oss_hygiene.scan_repository(root)}
            self.assertIn("missing-license-header", rules)

    def test_catches_modified_root_license(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            seed_minimal_clean_repo(root)
            (root / "LICENSE").write_text(
                "Apache License\nVersion 2.0, January 2004\nCopyright 2026 Google LLC\n",
                encoding="utf-8",
            )
            rules = {f.rule for f in oss_hygiene.scan_repository(root)}
            self.assertIn("modified-license", rules)

    def test_catches_internal_leaks_and_tokens(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            seed_minimal_clean_repo(root)
            shortlink = "".join(("g", "o", "/internal-doc"))
            buglink = "".join(("b", "/123456789"))
            domain = "host." + "".join(("c", "o", "r", "p", ".goog"))
            email = "alice@" + "".join(("g", "o", "o", "g", "l", "e", ".com"))
            codename = "".join(("A", "r", "g", "o", "n"))
            fake_pat = "ghp_" + ("A" * 24)
            (root / "notes.md").write_text(
                f"See {shortlink} and {buglink} on {domain} "
                f"by {email} using {codename} ({fake_pat}).\n",
                encoding="utf-8",
            )
            rules = {f.rule for f in oss_hygiene.scan_repository(root)}
            self.assertIn("internal-shortlink", rules)
            self.assertIn("internal-domain", rules)
            self.assertIn("employee-email", rules)
            self.assertIn("internal-codename", rules)
            self.assertIn("credential-pattern", rules)

    def test_allows_js_word_boundary_regex_literals(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            seed_minimal_clean_repo(root)
            js_header = APACHE_HEADER.replace("#", "//")
            (root / "sample.mjs").write_text(
                js_header + "\nexport const RE = /\\bPLAN_APPROVED\\b/gi;\n",
                encoding="utf-8",
            )
            self.assertEqual(oss_hygiene.scan_repository(root), [])


if __name__ == "__main__":
    unittest.main()
