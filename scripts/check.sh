#!/usr/bin/env bash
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

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${REPO_ROOT}"

python3 scripts/oss_hygiene.py --root "${REPO_ROOT}"
if command -v ruff >/dev/null 2>&1; then
  ruff format --no-cache --check skills/ scripts/ tests/
  ruff check --no-cache skills/ scripts/ tests/
fi
python3 -m unittest discover -s tests/python -p 'test_*.py' -v
node --check sidecars/board/main.mjs
node --check sidecars/board/demo_fixtures.mjs
node --check sidecars/board/app.js
node --test tests/node/*.test.mjs
