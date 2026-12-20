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

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

./scripts/check.sh

if [[ -d "$ROOT/frontend/node_modules" ]]; then
  for node_bin in "$HOME"/.nvm/versions/node/v*/bin; do
    if [[ -d "$node_bin" ]]; then
      export PATH="$node_bin:$PATH"
    fi
  done
  (cd "$ROOT/frontend" && npm run build)
fi

go build -o /tmp/guided-review-wave-check ./cmd/guided-review
/tmp/guided-review-wave-check --version
rm -f /tmp/guided-review-wave-check
