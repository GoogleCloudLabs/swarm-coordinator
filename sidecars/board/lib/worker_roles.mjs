// Copyright 2026 Google LLC
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

// Joint workers belong to a wave, never to the issue with the same number.
export function parseWaveWorkerName(name) {
  const match = /^(joint-rev|joint-fix)-w([1-9]\d*)(?:-\d+)?$/i.exec(String(name || '').trim());
  if (!match) return null;
  const wave = Number(match[2]);
  return Number.isSafeInteger(wave) ? { kind: match[1].toLowerCase(), wave } : null;
}
