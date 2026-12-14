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

// Gate run-time figures for the Scorecard, built from the local verify-gate receipts in
// runtime/gate_receipts.jsonl. Only passing runs count: a failing run often stops early
// and a timed-out one lasts as long as its limit, so neither says how long the gate takes.

import { medianP90 } from './scorecard_metrics.mjs';

const LAST20_TICKETS = 20;

const roundTo2 = (n) => Math.round(n * 100) / 100;

// A budget is a finite number of at least one second; anything else means none.
function budgetOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1 ? value : null;
}

// `receipts` are normalized gate receipt rows ({ issue, tsMs, passed, durationSeconds }).
// Tickets are ordered by their first passing run, so the trend reads oldest to newest
// whatever order the file holds them in. With window 'last20' only the 20 most recent
// tickets count. With no passing run every figure is null ("no record"), never 0.
export function computeGateDurations(receipts, { budgetSeconds = null, window = 'all' } = {}) {
  const budget = budgetOrNull(budgetSeconds);
  const byIssue = new Map();
  for (const rec of Array.isArray(receipts) ? receipts : []) {
    if (!rec || rec.passed !== true) continue;
    const issue = Number(rec.issue);
    const secs = Number(rec.durationSeconds ?? rec.duration_seconds);
    if (!(issue > 0) || !Number.isFinite(secs) || secs <= 0) continue;
    const parsedMs = Number(rec.tsMs) > 0 ? Number(rec.tsMs) : Date.parse(String(rec.ts || ''));
    const tsMs = parsedMs > 0 ? parsedMs : Number.POSITIVE_INFINITY;
    const entry = byIssue.get(issue) || { issue, firstMs: tsMs, secs: [] };
    entry.firstMs = Math.min(entry.firstMs, tsMs);
    entry.secs.push(secs);
    byIssue.set(issue, entry);
  }
  let tickets = [...byIssue.values()].sort((a, b) => a.firstMs - b.firstMs || a.issue - b.issue);
  if (window === 'last20') tickets = tickets.slice(-LAST20_TICKETS);

  const runs = tickets.flatMap((t) => t.secs);
  const byTicket = tickets.map((t) => ({
    issue: t.issue,
    runs: t.secs.length,
    medianSeconds: medianP90(t.secs).median,
  }));
  let trend = null;
  if (byTicket.length >= 2) {
    const half = Math.floor(byTicket.length / 2);
    const early = medianP90(byTicket.slice(0, half).map((t) => t.medianSeconds)).median;
    const recent = medianP90(byTicket.slice(-half).map((t) => t.medianSeconds)).median;
    trend = {
      earlyMedianSeconds: early,
      recentMedianSeconds: recent,
      ratio: early > 0 ? roundTo2(recent / early) : null,
    };
  }
  const known = runs.length > 0;
  return {
    runs: runs.length,
    tickets: byTicket.length,
    minSeconds: known ? Math.min(...runs) : null,
    medianSeconds: known ? medianP90(runs).median : null,
    maxSeconds: known ? Math.max(...runs) : null,
    budgetSeconds: known ? budget : null,
    overBudgetRuns: known && budget !== null ? runs.filter((s) => s > budget).length : null,
    byTicket,
    trend,
  };
}
