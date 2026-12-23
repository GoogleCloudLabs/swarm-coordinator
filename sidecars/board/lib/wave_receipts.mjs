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

// The latest wave integration result, read from runtime/wave_receipts.jsonl, which
// `coord_cli.py verify-wave` appends to under a lock. The latest row is the last one in
// the file: rows are appended in the order the runs finished, and two runs can share a
// second, so the time written in a row does not decide which is newest. A line that is not
// a JSON object (a torn last line, or garbage) is skipped.

import { join } from 'node:path';
import { readCached } from './discovery.mjs';

export function waveReceiptsPath(repoRoot) {
  return join(repoRoot, '.agents', 'coordinator', 'runtime', 'wave_receipts.jsonl');
}

function parseRow(line) {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const row = JSON.parse(trimmed);
    if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
    if (typeof row.passed !== 'boolean') return null;
    return row;
  } catch {
    return null;
  }
}

export function parseOptionalFiniteNumber(raw) {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null;
    return raw === 0 ? 0 : raw;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const num = Number(trimmed);
    if (!Number.isFinite(num)) return null;
    return num === 0 ? 0 : num;
  }
  return null;
}

// null when there is no file or no readable row.
export function readLatestWaveReceipt(repoRoot) {
  if (!repoRoot) return null;
  const { text } = readCached(waveReceiptsPath(repoRoot));
  if (!text) return null;
  const rows = text.split('\n').map(parseRow).filter(Boolean);
  if (rows.length === 0) return null;
  const last = rows[rows.length - 1];
  return {
    status: last.passed ? 'passed' : 'failed',
    passed: last.passed,
    branch: typeof last.branch === 'string' ? last.branch : '',
    headOid: typeof last.head_oid === 'string' ? last.head_oid : '',
    ts: typeof last.ts === 'string' ? last.ts : '',
    exitCode: parseOptionalFiniteNumber(last.exit_code),
    durationSeconds: parseOptionalFiniteNumber(last.duration_seconds),
    timedOut: last.timed_out === true,
    receiptCount: rows.length,
  };
}
