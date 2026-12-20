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
if (( bad != 0 )); then
  exit 1
fi

# 2. Enforce zero time.Sleep( in *_test.go
if grep -rn --include='*_test.go' 'time\.Sleep(' cmd internal tests 2>/dev/null; then
  echo "ERROR: time.Sleep() is forbidden in *_test.go" >&2
  exit 1
fi

# 3. Formatting and vet
unformatted="$(gofmt -l cmd internal)"
if [[ -n "$unformatted" ]]; then
  echo "ERROR: unformatted Go files:" >&2
  echo "$unformatted" >&2
  exit 1
fi
go vet ./...

# 4. Scoped or full race-checked tests
if [[ $# -gt 0 ]]; then
  go test -race -count=1 "$@"
else
  go test -race -count=1 ./...
fi
