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

# Local opt-in two-process Python test runner:
#   COORD_PYTHON_WORKERS unset, "", or 1 -> serial Python test run (default)
#   COORD_PYTHON_WORKERS=2               -> two-process whole-module split via scripts/run_python_tests.py
PYTHON_WORKERS="${COORD_PYTHON_WORKERS-}"
case "${PYTHON_WORKERS}" in
  "" | 1 | 2) ;;
  *)
    echo "check.sh: invalid COORD_PYTHON_WORKERS='${PYTHON_WORKERS}' (expected unset, empty, 1, or 2)" >&2
    exit 2
    ;;
esac

# Keep the checkout clean: no bytecode folders are left behind by the test run.
export PYTHONDONTWRITEBYTECODE=1

# List every file in the checkout now, files that git ignores included. The same listing
# is taken again after the suites: a test must write to a temporary folder only.
GUARD_SNAPSHOT="$(mktemp)"
RUNNER_PID=""
cleanup() {
  if [[ -n "${RUNNER_PID}" ]]; then
    local pid="${RUNNER_PID}"
    RUNNER_PID=""
    kill -TERM "${pid}" 2>/dev/null || true
    wait "${pid}" 2>/dev/null || true
  fi
  rm -f "${GUARD_SNAPSHOT}"
}
on_signal() {
  local code="$1"
  trap - INT TERM
  cleanup
  exit "${code}"
}
trap cleanup EXIT
python3 scripts/checkout_guard.py snapshot --root "${REPO_ROOT}" --out "${GUARD_SNAPSHOT}"

python3 scripts/oss_hygiene.py --root "${REPO_ROOT}"
if command -v ruff >/dev/null 2>&1; then
  ruff format --no-cache --check skills/ scripts/ tests/
  ruff check --no-cache skills/ scripts/ tests/
fi
if [[ "${PYTHON_WORKERS}" == "2" ]]; then
  trap 'on_signal 130' INT
  trap 'on_signal 143' TERM
  python3 scripts/run_python_tests.py --start-dir tests/python --pattern 'test_*.py' --workers 2 &
  RUNNER_PID=$!
  runner_rc=0
  wait "${RUNNER_PID}" || runner_rc=$?
  RUNNER_PID=""
  trap - INT TERM
  if [[ "${runner_rc}" -ne 0 ]]; then
    exit "${runner_rc}"
  fi
else
  python3 -m unittest discover -s tests/python -p 'test_*.py' -v
fi
# The board build has a fixed time limit that is checked on a developer's machine only: a
# shared CI machine is too uneven for it. CI still checks how the build time grows.
if [[ -z "${CI:-}" ]]; then
  export COORD_LOCAL_TIMING=1
fi
node --check sidecars/board/main.mjs
for board_lib in sidecars/board/lib/*.mjs; do
  node --check "${board_lib}"
done
node --check sidecars/board/demo_fixtures.mjs
for board_ui in sidecars/board/ui/*.js; do
  node --check "${board_ui}"
done
node --check sidecars/board/app.js
TZ=UTC node --test tests/node/*.test.mjs tests/test_board_sidecar.mjs
TZ=America/Los_Angeles node --test tests/node/*.test.mjs tests/test_board_sidecar.mjs
TZ=Asia/Tokyo node --test tests/node/*.test.mjs tests/test_board_sidecar.mjs

python3 scripts/checkout_guard.py compare --root "${REPO_ROOT}" --against "${GUARD_SNAPSHOT}"
