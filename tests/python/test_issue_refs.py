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

"""Issue numbers read from a branch name: only the first number is the ticket.

A later number in a name may be a copy number or part of the slug, so it is never taken
for a second ticket. The board follows the same rule for worker names.
"""

from __future__ import annotations

import unittest

from _support import load_cli


class BranchIssueRefTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.cli = load_cli()

    def refs(self, branch: str) -> set[int]:
        closing, related = self.cli.extract_pr_issue_refs("A title", "", branch)
        self.assertEqual(closing, set())
        return related

    def test_only_the_first_number_in_a_branch_name_is_the_ticket(self) -> None:
        self.assertEqual(self.refs("feat/129-1-retry-loop"), {129})
        self.assertEqual(self.refs("fix/130-2"), {130})
        self.assertEqual(self.refs("feat/300-301-shared-filter"), {300})
        self.assertEqual(self.refs("feat/7"), {7})

    def test_a_branch_with_no_leading_ticket_number_names_none(self) -> None:
        self.assertEqual(self.refs("feat/retry-loop-129"), set())
        self.assertEqual(self.refs("adv-rev-129-1"), set())


if __name__ == "__main__":
    unittest.main()
