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

"""Board notices in the command-line Scorecard.

A notice is one short line on the board, with its counts and paths under a toggle. The
command line has no toggle, so the plain-text Scorecard prints the details as well: a
conversion it did itself is never reported again by the board.
"""

from __future__ import annotations

import unittest

from _support import load_cli


class ScorecardNoticeTextTests(unittest.TestCase):
    def setUp(self) -> None:
        self.cli = load_cli()

    def test_a_notice_is_printed_with_its_details(self) -> None:
        notice = {
            "level": "info",
            "message": "Board history was in an older shape and has been converted.",
            "details": "602 lines for 3 tickets. 2 lines could not be read. Kept as x.bak",
        }
        self.assertEqual(
            self.cli.data_warning_lines(notice),
            [
                "Note: Board history was in an older shape and has been converted.",
                "  602 lines for 3 tickets. 2 lines could not be read. Kept as x.bak",
            ],
        )

    def test_an_entry_with_no_details_is_one_line_as_before(self) -> None:
        problem = {"level": "warning", "message": "human_escapes.jsonl could not be read"}
        self.assertEqual(
            self.cli.data_warning_lines(problem),
            ["Warning: human_escapes.jsonl could not be read"],
        )
        self.assertEqual(
            self.cli.data_warning_lines({"level": "info", "message": "m", "details": ""}),
            ["Note: m"],
        )


if __name__ == "__main__":
    unittest.main()
