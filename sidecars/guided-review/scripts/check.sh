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

# 1. Enforce <=150-line cap on non-test Go production files
bad=0
while IFS= read -r file; do
  lines="$(wc -l < "$file" | tr -d ' ')"
  if (( lines > 150 )); then
    echo "ERROR: $file has $lines lines (max 150)" >&2
    bad=1
  fi
done < <(find cmd internal -type f -name '*.go' ! -name '*_test.go' | sort)

# 2. Enforce <=150-line cap on non-test TS/TSX production files (once frontend/src exists)
if [[ -d "$ROOT/frontend/src" ]]; then
  while IFS= read -r file; do
    lines="$(wc -l < "$file" | tr -d ' ')"
    if (( lines > 150 )); then
      echo "ERROR: $file has $lines lines (max 150)" >&2
      bad=1
    fi
  done < <(find frontend/src -type f \( -name '*.ts' -o -name '*.tsx' \) ! -name '*.test.ts' ! -name '*.test.tsx' | sort)
fi

if (( bad != 0 )); then
  exit 1
fi

# 3. Enforce zero time.Sleep( in *_test.go
if grep -rn --include='*_test.go' 'time\.Sleep(' cmd internal 2>/dev/null; then
  echo "ERROR: time.Sleep() is forbidden in *_test.go" >&2
  exit 1
fi

# 4. Go formatting, vet, and race-checked tests
unformatted="$(gofmt -l cmd internal)"
if [[ -n "$unformatted" ]]; then
  echo "ERROR: unformatted Go files:" >&2
  echo "$unformatted" >&2
  exit 1
fi
go vet ./...

if [[ $# -gt 0 ]]; then
  go test -race -count=1 "$@"
else
  go test -race -count=1 ./...
fi

# 5. Frontend typecheck + tests when frontend/node_modules is present
if [[ -d "$ROOT/frontend/node_modules" ]]; then
  for node_bin in "$HOME"/.nvm/versions/node/v*/bin; do
    if [[ -d "$node_bin" ]]; then
      export PATH="$node_bin:$PATH"
    fi
  done
  (cd "$ROOT/frontend" && npx tsc --noEmit && npx vitest run)
fi
