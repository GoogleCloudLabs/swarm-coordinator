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

// Project configuration inspection, validation, layered merge, atomic writes, and Demo Mode settings.

import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { DEMO_REPO_INFO } from '../demo_fixtures.mjs';
import {
  ID_RE,
  demoSettingsState,
  ensureCoordinatorGitignore,
  resetDemoOperatorState,
  runtimeStateDir,
  safeRealpath,
  withProjectStoreLock,
  writeFileAtomicSync,
} from './runtime.mjs';
import {
  fileCache,
  listSwarms,
  readLocalRepoMetadataSync,
  selectSwarm,
  swarmMatchesRepo,
} from './discovery.mjs';
import { refreshRepoInfoFromDisk } from './pollers.mjs';
import { invalidateStateSnapshotCache } from './state.mjs';
import { appendLocalBoardDirective } from './actions.mjs';

export const DEFAULT_COORDINATOR_CONFIG = Object.freeze({
  gh_cli: 'gh',
  backlog_source: 'auto',
  tickets_dir: '.agents/coordinator/tickets',
  backlog_command: null,
  delivery_mode: 'github_pr',
  overlapping_tickets: 'wait',
  base_branch: 'main',
  gate_command: null,
  gate_timeout_seconds: 900,
  gate_budget_seconds: null,
  gate_budget_mode: 'warn',
  wave_gate_command: null,
  semantic_graph_path: '.agent/graph.json',
  semantic_graph_check_cmd: null,
  capsule_test_cmd: null,
  code_graph_backend: 'auto',
  spannercg_repo_id: null,
  spannercg_affected_tests: false,
  workflow_profile: 'traditional',
  review_surface: 'github',
  protected_wiring_files: [],
  max_unit_lines: null,
  forbid_barrel_files: false,
  require_agent_unit_headers: false,
  unattended: false,
  quota_fallback_models: [],
  quota_threshold_pct: null,
  model_tiers: {
    mechanical: [],
    standard: [],
    frontier: [],
  },
  scoped_gates: {},
  path_gates: {},
  max_parallel_gates: null,
  project_id: null,
  owner_login: null,
  default_reviewers: [],
  teammate_logins: [],
  tracker_issue_numbers: [],
  settle_seconds: 300,
  ci: 'auto',
  dry_run: false,
  auto_merge: false,
  fresh_coordinator_per_wave: true,
  cross_family_review: true,
  min_cross_family_quota_pct: 15,
  merged_retention_hours: 24,
  worktree_root: null,
  worktree_prune_min_age_minutes: 30,
  shared_contract_patterns: [
    'pyproject.toml',
    'uv.lock',
    'poetry.lock',
    'requirements*.txt',
    'package.json',
    'package-lock.json',
    'pnpm-lock.yaml',
    'yarn.lock',
    'Cargo.toml',
    'Cargo.lock',
    'go.mod',
    'go.sum',
    'migrations/**',
    'schema/**',
  ],
  test_file_globs: [
    'tests/**',
    'test/**',
    '**/test_*.py',
    '**/*_test.py',
    '**/*_test.go',
    '**/*.test.*',
    '**/*.spec.*',
  ],
  sensitive_paths: null,
  generated_file_globs: null,
  fast_track_globs: ['[!.]*.md', 'docs/**', 'LICENSE', '.gitignore'],
  nit_collector_issues: { default: null },
  ready_labels: [],
  human_only_labels: ['ready-for-human', 'human-only'],
  human_review_labels: ['needs-human-review'],
  epic_labels: ['epic', 'nit-collector'],
  bot_logins: [
    'github-actions',
    'github-actions[bot]',
    'dependabot[bot]',
    'renovate[bot]',
    'code-review[bot]',
  ],
  ignored_check_names: [],
  protected_resources_note:
    'Never mutate production databases, cloud state, or release tags without explicit operator approval in chat.',
});

export const SETTINGS_SECTIONS = Object.freeze([
  {
    id: 'delivery',
    title: 'Merge & Delivery Policy',
    description: 'Branch targeting, Ready/merge automation, cross-model enforcement, and post-CI settle windows.',
    keys: [
      'delivery_mode',
      'overlapping_tickets',
      'workflow_profile',
      'review_surface',
      'base_branch',
      'auto_merge',
      'fresh_coordinator_per_wave',
      'unattended',
      'dry_run',
      'cross_family_review',
      'min_cross_family_quota_pct',
      'quota_fallback_models',
      'quota_threshold_pct',
      'model_tiers',
      'settle_seconds',
      'merged_retention_hours',
    ],
  },
  {
    id: 'backlog',
    title: 'Backlog & Labels',
    description: 'Where ready tickets come from, label filters, nit collectors, and tracker issues.',
    keys: [
      'backlog_source',
      'tickets_dir',
      'ready_labels',
      'human_only_labels',
      'human_review_labels',
      'epic_labels',
      'nit_collector_issues',
      'tracker_issue_numbers',
    ],
  },
  {
    id: 'trust',
    title: 'Approvers & Trust',
    description: 'Owner/teammate trust boundaries, default reviewers, automated bots, and safety guardrails.',
    keys: [
      'owner_login',
      'default_reviewers',
      'teammate_logins',
      'bot_logins',
      'ignored_check_names',
      'protected_resources_note',
    ],
  },
  {
    id: 'gates',
    title: 'Gates & Paths',
    description: 'Local verify-gate commands, parallelism, path-scoped gates, sensitive paths, and fast-track globs.',
    keys: [
      'gate_command',
      'gate_timeout_seconds',
      'gate_budget_seconds',
      'gate_budget_mode',
      'wave_gate_command',
      'semantic_graph_path',
      'semantic_graph_check_cmd',
      'capsule_test_cmd',
      'code_graph_backend',
      'spannercg_repo_id',
      'spannercg_affected_tests',
      'protected_wiring_files',
      'max_unit_lines',
      'forbid_barrel_files',
      'require_agent_unit_headers',
      'max_parallel_gates',
      'scoped_gates',
      'path_gates',
      'sensitive_paths',
      'fast_track_globs',
      'shared_contract_patterns',
      'test_file_globs',
      'generated_file_globs',
    ],
  },
  {
    id: 'advanced',
    title: 'Advanced & Environment',
    description: 'GitHub CLI binary, Projects V2 ID, CI mode, custom backlog scripts, and worktree lifecycle.',
    keys: [
      'gh_cli',
      'project_id',
      'ci',
      'backlog_command',
      'worktree_root',
      'worktree_prune_min_age_minutes',
    ],
  },
]);

const FIELD_DEFS = {
  delivery_mode: {
    label: 'Delivery mode',
    type: 'enum',
    options: ['github_pr', 'local_branch', 'wave_preview'],
    description:
      'github_pr opens Draft/Ready GitHub PRs; local_branch keeps verified commits on local feat/* branches; wave_preview merges verified branches onto preview/wave-<N>, runs verify-wave, then opens one batch PR.',
    policy: true,
  },
  overlapping_tickets: {
    label: 'Overlapping tickets',
    type: 'enum',
    options: ['wait', 'together'],
    description:
      'wait keeps file locks and eligible bundles. together runs overlapping tickets separately and requires auto_merge on and dry_run off. Waves with more than one ticket need a joint review.',
    policy: true,
  },
  workflow_profile: {
    label: 'Workflow profile',
    type: 'enum',
    options: ['traditional', 'agent_optimized'],
    description:
      'traditional groups work for human review; agent_optimized is the atomic-unit workflow that init --profile agent-optimized sets up.',
    policy: true,
  },
  review_surface: {
    label: 'Review surface',
    type: 'enum',
    options: ['github', 'coordinator_ui'],
    description: 'Where people review finished work: GitHub pull requests or the coordinator board.',
    policy: true,
  },
  base_branch: {
    label: 'Base branch',
    type: 'string',
    nonEmpty: true,
    description: 'Target branch for PR diffs, rebase freshness checks, and merges (e.g. main).',
    policy: true,
  },
  auto_merge: {
    label: 'Auto-merge approved PRs',
    type: 'boolean',
    description: 'When true, @pr-mgr squash-merges approved, settled, CLEAN PRs (or merges local_branch).',
    policy: true,
  },
  fresh_coordinator_per_wave: {
    label: 'Fresh coordinator per wave',
    type: 'boolean',
    description:
      'When true, writes a handoff note and starts the next wave in a new chat, or with a lead worker in a light chat. When false, the original coordinator runs every wave.',
    policy: true,
  },
  unattended: {
    label: 'Unattended wave mode',
    type: 'boolean',
    description:
      'When true, Coordinator resolves non-blocking ambiguities and minor nit tiebreakers autonomously without pausing for interactive chat, while keeping all safety, CI, review, and auto_merge gates enforced.',
    policy: true,
  },
  dry_run: {
    label: 'Dry-run mode',
    type: 'boolean',
    description: 'When true, keeps PRs in Draft and skips reviewer pings and merges.',
    policy: true,
  },
  cross_family_review: {
    label: 'Cross-model family review',
    type: 'boolean',
    description: 'Routes Gate 2 (test-rev) and Gate 4 (adv-rev) to an opposite vendor model family when quota >= floor.',
    policy: true,
  },
  min_cross_family_quota_pct: {
    label: 'Min cross-family quota (%)',
    type: 'number',
    integer: true,
    min: 0,
    max: 100,
    description: 'Quota floor (0–100%) below which opposite-family reviews fall back to same-family frontier models.',
    policy: true,
  },
  quota_fallback_models: {
    label: 'Quota fallback models',
    type: 'string_array',
    description:
      'Ordered fallback model IDs/labels used by models and spawn-reviewer when the primary model bucket or quota pool drops below quota_threshold_pct.',
    policy: true,
  },
  quota_threshold_pct: {
    label: 'Quota failover threshold (%)',
    type: 'number',
    integer: true,
    nullable: true,
    min: 1,
    max: 100,
    description:
      'Optional 1–100% remaining-quota threshold that triggers automatic quota_fallback_models failover (null = min_cross_family_quota_pct).',
    policy: true,
  },
  model_tiers: {
    label: 'Role & risk model tiers',
    type: 'model_tiers_map',
    description:
      'Optional map of mechanical, standard, and frontier tiers to ordered model IDs, labels, quota pools, or vendor families.',
    policy: true,
  },
  settle_seconds: {
    label: 'Post-CI bot settle (seconds)',
    type: 'number',
    integer: true,
    min: 0,
    description: 'Wait window after Gate 5 Ready + green CI so async review bots can post findings before merge.',
    policy: true,
  },
  merged_retention_hours: {
    label: 'Merged ticket retention (hours)',
    type: 'number',
    integer: false,
    min: 0,
    description: 'Hours to keep completed MERGED tickets visible on the board before compacting to archive.jsonl.',
    policy: true,
  },
  backlog_source: {
    label: 'Backlog source',
    type: 'enum',
    options: ['auto', 'github', 'local', 'command'],
    description: 'Where ready work is discovered: auto, github issues, local markdown tickets, or backlog_command.',
    policy: true,
  },
  tickets_dir: {
    label: 'Local tickets directory',
    type: 'path',
    nonEmpty: true,
    nullable: false,
    description: 'Directory containing local *.md ticket files when using local backlog mode.',
    policy: true,
  },
  ready_labels: {
    label: 'Ready labels',
    type: 'string_array',
    description: 'GitHub issue labels that mark an issue ready for Coordinator dispatch (empty = all open non-epic issues).',
    policy: true,
  },
  human_only_labels: {
    label: 'Human-only labels',
    type: 'string_array',
    description: 'Labels that exclude an issue from autonomous agent dispatch.',
    policy: true,
  },
  human_review_labels: {
    label: 'Human review labels',
    type: 'string_array',
    description:
      'Labels on a PR or closing issue that hold merging for human review even when auto_merge is true.',
    policy: true,
  },
  epic_labels: {
    label: 'Epic / collector labels',
    type: 'string_array',
    description: 'Labels identifying parent epic or nit-collector issues.',
    policy: true,
  },
  nit_collector_issues: {
    label: 'Nit collector issues',
    type: 'nit_map',
    description: 'JSON map of area slug (or "default") to tracker issue number (or null) for non-blocking nit follow-ups.',
    policy: false,
  },
  tracker_issue_numbers: {
    label: 'Tracker issue numbers',
    type: 'int_array',
    description: 'Comma-separated or JSON array of issue numbers reserved as wave trackers / collectors.',
    policy: false,
  },
  owner_login: {
    label: 'Owner GitHub login',
    type: 'nullable_string',
    description: 'Primary repository owner login treated as a trusted approver (null = auto-detect).',
    policy: false,
  },
  default_reviewers: {
    label: 'Default reviewers',
    type: 'string_array',
    description: 'GitHub handles requested automatically when PRs are promoted to Ready.',
    policy: true,
  },
  teammate_logins: {
    label: 'Trusted teammate logins',
    type: 'string_array',
    description: 'Additional GitHub logins whose reviews and comments are trusted by promote-ready.',
    policy: true,
  },
  bot_logins: {
    label: 'Known review bot logins',
    type: 'string_array',
    description: 'Automated reviewer logins (unioned across default, repo, and local layers).',
    policy: true,
  },
  ignored_check_names: {
    label: 'Ignored CI check names',
    type: 'string_array',
    description: 'Status check names excluded from Gate 5 green-CI requirements.',
    policy: true,
  },
  protected_resources_note: {
    label: 'Protected resources guardrail',
    type: 'string',
    nonEmpty: false,
    description: 'Safety note surfaced to workers describing resources that require explicit operator approval.',
    policy: true,
  },
  gate_command: {
    label: 'Verify-gate command',
    type: 'nullable_string',
    description: 'Full local verification command run by verify-gate (null = auto-detect e.g. ./scripts/check.sh).',
    policy: true,
  },
  gate_timeout_seconds: {
    label: 'Gate timeout (seconds)',
    type: 'number',
    integer: true,
    min: 1,
    description: 'Maximum seconds allowed per local verify-gate execution (>= 1).',
    policy: true,
  },
  gate_budget_seconds: {
    label: 'Gate speed budget (seconds)',
    type: 'number',
    nullable: true,
    min: 1,
    description: 'Wall-clock budget for one verify-gate run (null = no budget). Over it, verify-gate reports budget_exceeded.',
    policy: true,
  },
  gate_budget_mode: {
    label: 'Gate budget mode',
    type: 'enum',
    options: ['warn', 'fail'],
    description: 'warn reports an over-budget gate run; fail also fails verify-gate.',
    policy: true,
  },
  wave_gate_command: {
    label: 'Wave gate command',
    type: 'nullable_string',
    description: 'Integration command verify-wave runs once on the combined wave branch, e.g. an E2E smoke test (null = skip).',
    policy: true,
  },
  semantic_graph_path: {
    label: 'Semantic graph path',
    type: 'path',
    nonEmpty: true,
    nullable: false,
    repoRelative: true,
    description:
      'Repo-relative path to the machine-readable semantic dependency graph (default .agent/graph.json; auto-detected for Turn-1 orientation).',
    policy: true,
  },
  semantic_graph_check_cmd: {
    label: 'Semantic graph check command',
    type: 'nullable_string',
    description:
      'Optional freshness/lint command verify-wave runs fail-fast before wave_gate_command to ensure the semantic graph matches the wave branch (null = skip).',
    policy: true,
  },
  capsule_test_cmd: {
    label: 'Capsule test command',
    type: 'nullable_string',
    description:
      'Optional per-capsule test template (e.g. "pytest {capsule}") surfaced in info and verify-gate when co-located units/<name>/ capsules are touched (null = unset).',
    policy: true,
  },
  code_graph_backend: {
    label: 'Code graph backend',
    type: 'enum',
    options: ['auto', 'static', 'spannercg'],
    description:
      'auto uses the optional SpannerCG code graph when spannercg.json is at the repository root or spannercg_repo_id is set, and the static .agent/graph.json otherwise; static never uses SpannerCG; spannercg always does.',
    policy: true,
  },
  spannercg_repo_id: {
    label: 'SpannerCG repo id',
    type: 'nullable_string',
    description:
      'Optional SpannerCG repository id given to workers for the MCP tools; it overrides the id in spannercg.json (null = read it from spannercg.json).',
    policy: true,
  },
  spannercg_affected_tests: {
    label: 'SpannerCG affected tests',
    type: 'boolean',
    description:
      'When true and SpannerCG is active, verify-gate asks "spannercg affected" for the test files a change touches and passes them to the gate command in COORD_AFFECTED_TESTS. Advisory only: the configured gate still runs, and any error or timeout is ignored.',
    policy: true,
  },
  protected_wiring_files: {
    label: 'Protected wiring files',
    type: 'string_array',
    description: 'Repo-relative paths or globs that verify-gate refuses to let a branch change (unless --allow-wiring-edit).',
    policy: true,
  },
  max_unit_lines: {
    label: 'Max unit lines',
    type: 'number',
    integer: true,
    nullable: true,
    min: 1,
    description: 'Line cap for added or changed production source files (null = no cap). Over it warns, or fails when gate_budget_mode is fail.',
    policy: true,
  },
  forbid_barrel_files: {
    label: 'Forbid barrel files',
    type: 'boolean',
    description:
      'When true, verify-gate fails a branch that adds index.ts, index.tsx, or a central/non-leaf re-export __init__.py (small leaf subpackage or strangler-fig facades <= max_unit_lines are allowed).',
    policy: true,
  },
  require_agent_unit_headers: {
    label: 'Require AGENT_UNIT headers',
    type: 'boolean',
    description: 'When true, verify-gate fails a branch that adds a production source file without an AGENT_UNIT: header on line 1.',
    policy: true,
  },
  max_parallel_gates: {
    label: 'Max parallel gates',
    type: 'max_parallel_gates',
    description: 'Concurrent local gate slots: null/"auto" for host-sized default, or positive integer >= 1.',
    policy: true,
  },
  scoped_gates: {
    label: 'Scoped gates (prefix -> cmd)',
    type: 'string_map',
    description: 'JSON object mapping directory prefix to fast scoped test command for leaf changes.',
    policy: true,
  },
  path_gates: {
    label: 'Path gates (glob -> cmd)',
    type: 'string_map',
    description: 'JSON object mapping file glob to extra verification command run when matching files change.',
    policy: true,
  },
  sensitive_paths: {
    label: 'Sensitive path globs',
    type: 'nullable_string_array',
    description: 'Path globs that disable fast-track and force full verification (null = built-in security floor).',
    policy: true,
  },
  fast_track_globs: {
    label: 'Fast-track globs',
    type: 'string_array',
    description: 'Non-sensitive documentation/config globs eligible for Gate 1/2 fast-track.',
    policy: true,
  },
  shared_contract_patterns: {
    label: 'Shared contract patterns',
    type: 'string_array',
    description: 'Globs for manifests/schemas whose PRs are serialized last during Fast-Drain.',
    policy: true,
  },
  test_file_globs: {
    label: 'Test file globs',
    type: 'string_array',
    description: 'Globs used by verify-gate and Gate 2 audits to identify test files.',
    policy: true,
  },
  generated_file_globs: {
    label: 'Generated file globs',
    type: 'nullable_string_array',
    description: 'Optional globs for generated artifacts excluded from manual diff checks (null = none).',
    policy: true,
  },
  gh_cli: {
    label: 'GitHub CLI executable',
    type: 'string',
    nonEmpty: true,
    description: 'Path or binary name for gh CLI (e.g. gh or a wrapper script).',
    policy: false,
  },
  project_id: {
    label: 'GitHub Projects V2 ID',
    type: 'nullable_string',
    description: 'Optional GitHub Projects V2 node ID for sync-board (null = disabled).',
    policy: false,
  },
  ci: {
    label: 'CI expectation',
    type: 'enum',
    options: ['auto', 'none', 'off', 'no', 'false', 'disabled'],
    description: 'auto requires green remote CI checks; none/off relies on local verify-gate receipts.',
    policy: true,
  },
  backlog_command: {
    label: 'Custom backlog command',
    type: 'nullable_string',
    description: 'Shell command returning JSON issues when backlog_source is "command" (null = disabled).',
    policy: true,
  },
  worktree_root: {
    label: 'Worktree root directory',
    type: 'path',
    nonEmpty: false,
    nullable: true,
    description: 'Custom parent directory for worker git worktrees (null = sibling .coord-worktrees).',
    policy: false,
  },
  worktree_prune_min_age_minutes: {
    label: 'Worktree prune min age (min)',
    type: 'number',
    integer: true,
    min: 0,
    description: 'Minimum age in minutes before merged/stale worktrees become eligible for pruning.',
    policy: false,
  },
};

const SCHEMA_FIELDS = {};
for (const section of SETTINGS_SECTIONS) {
  for (const key of section.keys) {
    SCHEMA_FIELDS[key] = {
      key,
      section: section.id,
      default: cloneJson(DEFAULT_COORDINATOR_CONFIG[key]),
      ...FIELD_DEFS[key],
    };
  }
}

export const SETTINGS_SCHEMA = Object.freeze({
  sections: SETTINGS_SECTIONS,
  fields: Object.freeze(SCHEMA_FIELDS),
});

export const POLICY_SETTING_KEYS = new Set(
  Object.values(SCHEMA_FIELDS)
    .filter((f) => f.policy)
    .map((f) => f.key)
);

function cloneJson(val) {
  if (val === null || val === undefined) return val ?? null;
  if (typeof val !== 'object') return val;
  return JSON.parse(JSON.stringify(val));
}

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function hasUnsafeControlChars(str) {
  return /[\u0000-\u001f\u007f]/.test(str);
}

function hasParentTraversal(pathStr) {
  const parts = pathStr.replace(/\\/g, '/').split('/');
  return parts.includes('..');
}

export function resolveConfigLayerPaths(repoRoot) {
  const root = String(repoRoot || '').trim();
  const rawEnvRepo = (process.env.COORDINATOR_CONFIG_PATH || '').trim();
  let envRepo = '';
  if (rawEnvRepo && existsSync(rawEnvRepo)) {
    try {
      if (statSync(rawEnvRepo).isFile()) envRepo = rawEnvRepo;
    } catch {
      envRepo = '';
    }
  }
  const envLocal = (process.env.COORDINATOR_LOCAL_CONFIG_PATH || '').trim();
  return {
    repoConfig: envRepo || (root ? join(root, '.agents', 'coordinator', 'coordinator.json') : ''),
    localConfig:
      envLocal || (root ? join(root, '.agents', 'coordinator', 'coordinator.local.json') : ''),
  };
}

function readJsonLayerSafe(filePath, label) {
  if (!filePath || !existsSync(filePath)) {
    return { exists: false, valid: true, data: {}, warning: null };
  }
  try {
    const raw = readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(raw);
    if (!isPlainObject(parsed)) {
      return {
        exists: true,
        valid: false,
        data: {},
        warning: {
          file: filePath,
          kind: 'invalid_shape',
          message: `${label} must contain a JSON object; ignoring its contents until fixed.`,
        },
      };
    }
    return { exists: true, valid: true, data: parsed, warning: null };
  } catch (err) {
    return {
      exists: true,
      valid: false,
      data: {},
      warning: {
        file: filePath,
        kind: 'parse_error',
        message: `${label} could not be parsed (${err?.message || err}); ignoring broken layer.`,
      },
    };
  }
}

export function mergeConfigLayer(base, layer) {
  const next = { ...base };
  if (!isPlainObject(layer)) return next;
  for (const [key, val] of Object.entries(layer)) {
    if (key === 'bot_logins' && Array.isArray(val)) {
      const union = new Set([
        ...(Array.isArray(next.bot_logins) ? next.bot_logins.map((x) => String(x)) : []),
        ...val.map((x) => String(x)),
      ]);
      next.bot_logins = [...union].sort();
    } else if ((key === 'scoped_gates' || key === 'path_gates') && isPlainObject(val)) {
      if (Object.keys(val).length === 0) {
        next[key] = {};
      } else {
        next[key] = {
          ...(isPlainObject(next[key]) ? next[key] : {}),
          ...cloneJson(val),
        };
      }
    } else {
      next[key] = cloneJson(val);
    }
  }
  return next;
}

function validateSingleField(key, rawVal) {
  const def = Object.hasOwn(SCHEMA_FIELDS, key) ? SCHEMA_FIELDS[key] : null;
  if (!def) {
    return { ok: false, error: `Unknown configuration key "${key}".` };
  }

  if (def.type === 'boolean') {
    if (typeof rawVal !== 'boolean') {
      return { ok: false, error: 'Must be a boolean (true or false).' };
    }
    return { ok: true, value: rawVal };
  }

  if (def.type === 'enum') {
    if (typeof rawVal !== 'string') {
      return { ok: false, error: `Must be one of: ${def.options.join(', ')}.` };
    }
    const norm = rawVal.trim().toLowerCase();
    if (!def.options.includes(norm)) {
      return { ok: false, error: `Unknown value "${rawVal}". Allowed: ${def.options.join(', ')}.` };
    }
    return { ok: true, value: norm };
  }

  if (def.type === 'number') {
    if (rawVal === null && def.nullable) return { ok: true, value: null };
    if (typeof rawVal !== 'number' || !Number.isFinite(rawVal)) {
      return { ok: false, error: `Must be a finite ${def.integer ? 'integer' : 'number'}.` };
    }
    if (def.integer && !Number.isInteger(rawVal)) {
      return { ok: false, error: 'Must be a whole integer.' };
    }
    if (typeof def.min === 'number' && rawVal < def.min) {
      return { ok: false, error: `Must be >= ${def.min}.` };
    }
    if (typeof def.max === 'number' && rawVal > def.max) {
      return { ok: false, error: `Must be <= ${def.max}.` };
    }
    return { ok: true, value: rawVal };
  }

  if (def.type === 'max_parallel_gates') {
    if (rawVal === null) return { ok: true, value: null };
    if (typeof rawVal === 'string') {
      const trimmed = rawVal.trim().toLowerCase();
      if (trimmed === '' || trimmed === 'auto') return { ok: true, value: 'auto' };
      return { ok: false, error: 'Must be null, "auto", or a positive integer >= 1.' };
    }
    if (typeof rawVal === 'number' && Number.isInteger(rawVal) && rawVal >= 1) {
      return { ok: true, value: rawVal };
    }
    return { ok: false, error: 'Must be null, "auto", or a positive integer >= 1.' };
  }

  if (def.type === 'string' || def.type === 'nullable_string') {
    const isNullable = def.type === 'nullable_string';
    if (rawVal === null) {
      return isNullable
        ? { ok: true, value: null }
        : { ok: false, error: 'Must be a string (null is not allowed).' };
    }
    if (typeof rawVal !== 'string') {
      return { ok: false, error: isNullable ? 'Must be a string or null.' : 'Must be a string.' };
    }
    if (hasUnsafeControlChars(rawVal)) {
      return { ok: false, error: 'Contains invalid control characters.' };
    }
    const trimmed = rawVal.trim();
    if (def.nonEmpty && !trimmed) {
      return { ok: false, error: 'Must be a non-empty string.' };
    }
    return { ok: true, value: isNullable && trimmed === '' ? null : trimmed };
  }

  if (def.type === 'path') {
    if (rawVal === null) {
      return def.nullable
        ? { ok: true, value: null }
        : { ok: false, error: 'Path is required and cannot be null.' };
    }
    if (typeof rawVal !== 'string') {
      return { ok: false, error: def.nullable ? 'Must be a path string or null.' : 'Must be a path string.' };
    }
    if (hasUnsafeControlChars(rawVal)) {
      return { ok: false, error: 'Path contains invalid control or NUL characters.' };
    }
    const trimmed = rawVal.trim();
    if (def.nonEmpty && !trimmed) {
      return { ok: false, error: 'Path must not be empty.' };
    }
    if (!trimmed) {
      return def.nullable
        ? { ok: true, value: null }
        : { ok: false, error: 'Path must not be empty.' };
    }
    if (hasParentTraversal(trimmed)) {
      return { ok: false, error: 'Path must not contain ".." traversal segments.' };
    }
    if (def.repoRelative) {
      if (
        trimmed.includes('\\') ||
        /^[/~]/.test(trimmed) ||
        /^[a-zA-Z]:/.test(trimmed) ||
        trimmed.endsWith('/')
      ) {
        return { ok: false, error: 'Path must be a clean repo-relative file path.' };
      }
      const normRel = trimmed.replace(/^(\.\/)+/, '');
      const parts = normRel.split('/');
      if (!normRel || parts.includes('.') || parts.includes('..') || parts.includes('')) {
        return { ok: false, error: 'Path must be a clean repo-relative file path.' };
      }
      return { ok: true, value: normRel };
    }
    return { ok: true, value: trimmed };
  }

  if (def.type === 'string_array' || def.type === 'nullable_string_array') {
    const isNullable = def.type === 'nullable_string_array';
    if (rawVal === null) {
      return isNullable
        ? { ok: true, value: null }
        : { ok: false, error: 'Must be an array of strings.' };
    }
    if (!Array.isArray(rawVal)) {
      return { ok: false, error: isNullable ? 'Must be an array of strings or null.' : 'Must be an array of strings.' };
    }
    const clean = [];
    for (let i = 0; i < rawVal.length; i += 1) {
      const item = rawVal[i];
      if (typeof item !== 'string' || hasUnsafeControlChars(item) || !item.trim()) {
        return { ok: false, error: `Item at index ${i} must be a valid non-empty string.` };
      }
      clean.push(item.trim());
    }
    return { ok: true, value: clean };
  }

  if (def.type === 'int_array') {
    if (!Array.isArray(rawVal)) {
      return { ok: false, error: 'Must be an array of positive integers.' };
    }
    const clean = [];
    for (let i = 0; i < rawVal.length; i += 1) {
      const n = rawVal[i];
      if (typeof n !== 'number' || !Number.isInteger(n) || n <= 0) {
        return { ok: false, error: `Item at index ${i} must be a positive integer (> 0).` };
      }
      clean.push(n);
    }
    return { ok: true, value: clean };
  }

  if (def.type === 'string_map') {
    if (!isPlainObject(rawVal)) {
      return { ok: false, error: 'Must be a JSON object mapping pattern to command.' };
    }
    const clean = {};
    for (const [k, v] of Object.entries(rawVal)) {
      if (!String(k).trim() || hasUnsafeControlChars(String(k))) {
        return { ok: false, error: `Invalid map key "${k}".` };
      }
      if (typeof v !== 'string' || !v.trim() || hasUnsafeControlChars(v)) {
        return { ok: false, error: `Command for "${k}" must be a non-empty string.` };
      }
      clean[String(k).trim()] = v.trim();
    }
    return { ok: true, value: clean };
  }

  if (def.type === 'nit_map') {
    if (!isPlainObject(rawVal)) {
      return { ok: false, error: 'Must be a JSON object mapping area name to issue number or null.' };
    }
    const clean = {};
    for (const [k, v] of Object.entries(rawVal)) {
      if (!String(k).trim() || hasUnsafeControlChars(String(k))) {
        return { ok: false, error: `Invalid map key "${k}".` };
      }
      if (v !== null && (typeof v !== 'number' || !Number.isInteger(v) || v <= 0)) {
        return { ok: false, error: `Issue for "${k}" must be a positive integer or null.` };
      }
      clean[String(k).trim()] = v;
    }
    return { ok: true, value: clean };
  }

  if (def.type === 'model_tiers_map') {
    if (rawVal === null) {
      return { ok: true, value: { mechanical: [], standard: [], frontier: [] } };
    }
    if (!isPlainObject(rawVal)) {
      return {
        ok: false,
        error: 'Must be a JSON object mapping mechanical, standard, and/or frontier to model lists.',
      };
    }
    const allowed = ['mechanical', 'standard', 'frontier'];
    const unknown = Object.keys(rawVal).filter((k) => !allowed.includes(k));
    if (unknown.length > 0) {
      return {
        ok: false,
        error: `Unknown tier(s): ${unknown.join(', ')}. Use mechanical, standard, or frontier.`,
      };
    }
    const clean = { mechanical: [], standard: [], frontier: [] };
    for (const tier of allowed) {
      if (!Object.hasOwn(rawVal, tier) || rawVal[tier] === null) continue;
      const val = rawVal[tier];
      if (typeof val === 'string') {
        if (!val.trim() || hasUnsafeControlChars(val)) {
          return { ok: false, error: `model_tiers.${tier} must be a non-empty string.` };
        }
        clean[tier] = [val.trim()];
        continue;
      }
      if (!Array.isArray(val)) {
        return {
          ok: false,
          error: `model_tiers.${tier} must be a string or an array of strings.`,
        };
      }
      const seen = new Set();
      for (let i = 0; i < val.length; i += 1) {
        const item = val[i];
        if (typeof item !== 'string' || !item.trim() || hasUnsafeControlChars(item)) {
          return {
            ok: false,
            error: `model_tiers.${tier}[${i}] must be a non-empty string.`,
          };
        }
        const trimmed = item.trim();
        const keyLower = trimmed.toLowerCase();
        if (!seen.has(keyLower)) {
          seen.add(keyLower);
          clean[tier].push(trimmed);
        }
      }
    }
    return { ok: true, value: clean };
  }

  return { ok: false, error: `Unsupported field type for "${key}".` };
}

export function validateSettingsPayload(updates) {
  if (!isPlainObject(updates)) {
    return {
      ok: false,
      errors: { _form: 'updates must be a JSON object.' },
      normalized: {},
    };
  }
  const errors = Object.create(null);
  const normalized = {};
  for (const [key, rawVal] of Object.entries(updates)) {
    const res = validateSingleField(key, rawVal);
    if (!res.ok) errors[key] = res.error;
    else normalized[key] = res.value;
  }
  return {
    ok: Object.keys(errors).length === 0,
    errors,
    normalized,
  };
}

function buildSettingsResponse({
  demo = false,
  initialized = false,
  repoRoot = '',
  repo = null,
  paths = { repoConfig: '', localConfig: '' },
  repoLayer = {},
  localLayer = {},
  warnings = [],
}) {
  const afterRepo = mergeConfigLayer(DEFAULT_COORDINATOR_CONFIG, repoLayer);
  const effective = mergeConfigLayer(afterRepo, localLayer);
  const fields = [];
  for (const section of SETTINGS_SECTIONS) {
    for (const key of section.keys) {
      const def = SCHEMA_FIELDS[key];
      const hasLocalOverride = Object.hasOwn(localLayer, key);
      const hasRepoOverride = Object.hasOwn(repoLayer, key);
      const source = hasLocalOverride ? 'local' : hasRepoOverride ? 'repo' : 'default';
      fields.push({
        ...def,
        value: cloneJson(effective[key]),
        source,
        hasLocalOverride,
        hasRepoOverride,
        repoValue: hasRepoOverride ? cloneJson(afterRepo[key]) : cloneJson(DEFAULT_COORDINATOR_CONFIG[key]),
        localValue: hasLocalOverride ? cloneJson(localLayer[key]) : undefined,
      });
    }
  }
  return {
    ok: true,
    demo,
    initialized,
    repoRoot,
    repo,
    paths,
    sections: SETTINGS_SECTIONS,
    fields,
    warnings,
  };
}

export function resetDemoSettingsState() {
  resetDemoOperatorState();
}

export function getProjectSettings(repoRoot = '', { demo = false } = {}) {
  if (demo) {
    return buildSettingsResponse({
      demo: true,
      initialized: true,
      repoRoot: DEMO_REPO_INFO.repoRoot,
      repo: DEMO_REPO_INFO,
      paths: {
        repoConfig: `${DEMO_REPO_INFO.repoRoot}/.agents/coordinator/coordinator.json`,
        localConfig: `${DEMO_REPO_INFO.repoRoot}/.agents/coordinator/coordinator.local.json`,
      },
      repoLayer: demoSettingsState.repo,
      localLayer: demoSettingsState.local,
      warnings: [],
    });
  }

  const root = String(repoRoot || '').trim();
  const initialized = Boolean(root && runtimeStateDir(root));
  const paths = resolveConfigLayerPaths(root);
  const sameLayerPath = Boolean(
    paths.localConfig &&
      paths.repoConfig &&
      safeRealpath(paths.localConfig) === safeRealpath(paths.repoConfig)
  );
  const repoRead = readJsonLayerSafe(paths.repoConfig, 'coordinator.json');
  const localRead = sameLayerPath
    ? { exists: false, valid: true, data: {}, warning: null }
    : readJsonLayerSafe(paths.localConfig, 'coordinator.local.json');
  const warnings = [repoRead.warning, localRead.warning].filter(Boolean);
  const repoMeta = root ? readLocalRepoMetadataSync(root) : readLocalRepoMetadataSync('');

  return buildSettingsResponse({
    demo: false,
    initialized,
    repoRoot: root,
    repo: repoMeta,
    paths,
    repoLayer: repoRead.data,
    localLayer: localRead.data,
    warnings,
  });
}

async function notifyCoordinatorPolicyChange(
  repoRoot,
  {
    changedKeys = [],
    target = 'local',
    swarmId = '',
    conversationId = '',
    sendToConversation = null,
    appDataDirs = null,
  } = {}
) {
  const realRoot = safeRealpath(repoRoot);
  const repoSlug = realRoot ? readLocalRepoMetadataSync(realRoot).repoSlug || '' : '';
  const fileLabel = target === 'repo' ? 'coordinator.json' : 'coordinator.local.json';
  const summary = `Updated ${changedKeys.join(', ')} in ${fileLabel}.`;
  const listOpts = Array.isArray(appDataDirs) ? { appDataDirs } : {};
  const swarms = listSwarms(conversationId, realRoot, listOpts).filter((s) =>
    swarmMatchesRepo(s, realRoot, repoSlug)
  );
  const activeSwarm = selectSwarm(swarms, swarmId, conversationId, realRoot, listOpts);
  if (
    !activeSwarm ||
    activeSwarm.isArchived ||
    activeSwarm.isLive === false ||
    !swarmMatchesRepo(activeSwarm, realRoot, repoSlug)
  ) {
    return;
  }

  if (activeSwarm.isLocalBoard) {
    await appendLocalBoardDirective(realRoot, {
      text: `@coordinator [POLICY] ${summary}`,
      kind: 'directive',
    });
  }

  const targetConv =
    !activeSwarm.isLocalBoard && ID_RE.test(String(activeSwarm.id || ''))
      ? String(activeSwarm.id)
      : activeSwarm.isLocalBoard && ID_RE.test(String(conversationId || ''))
      ? String(conversationId)
      : '';
  if (targetConv && typeof sendToConversation === 'function') {
    try {
      await sendToConversation(targetConv, `[Operator Policy Update] ${summary}`);
    } catch {
      // Config save already landed; ignore transient conversation wake errors.
    }
  }
}

export async function saveProjectSettings(
  repoRoot = '',
  {
    target = 'local',
    updates = {},
    resetKeys = [],
    resetAllLocal = false,
    demo = false,
    swarmId = '',
    conversationId = '',
    sendToConversation = null,
    appDataDirs = null,
  } = {}
) {
  if (
    target !== undefined &&
    target !== null &&
    (typeof target !== 'string' || (target !== '' && target !== 'local' && target !== 'repo'))
  ) {
    return {
      ok: false,
      status: 400,
      error: 'Invalid save target. Expected "local" or "repo".',
      errors: { target: 'Expected "local" or "repo".' },
    };
  }
  const cleanTarget = target === undefined || target === null || target === '' ? 'local' : target;

  if (resetAllLocal !== undefined && typeof resetAllLocal !== 'boolean') {
    return {
      ok: false,
      status: 400,
      error: 'resetAllLocal must be a boolean.',
      errors: { resetAllLocal: 'Expected true or false.' },
    };
  }
  const doResetAllLocal = resetAllLocal === true;

  if (resetKeys !== undefined && !Array.isArray(resetKeys)) {
    return {
      ok: false,
      status: 400,
      error: 'resetKeys must be an array of configuration keys.',
      errors: { resetKeys: 'Expected an array of keys.' },
    };
  }
  const resetList = Array.isArray(resetKeys)
    ? resetKeys.map((k) => String(k || '').trim()).filter(Boolean)
    : [];
  if (doResetAllLocal && cleanTarget !== 'local') {
    return {
      ok: false,
      status: 400,
      error: 'Resetting all local overrides requires target "local".',
    };
  }
  if (resetList.length > 0 && cleanTarget !== 'local') {
    return {
      ok: false,
      status: 400,
      error: 'Resetting local overrides requires target "local".',
    };
  }
  for (const rk of resetList) {
    if (!Object.hasOwn(DEFAULT_COORDINATOR_CONFIG, rk)) {
      const resetErrors = Object.create(null);
      resetErrors[rk] = 'Unknown configuration key.';
      return {
        ok: false,
        status: 400,
        error: `Unknown key in resetKeys: "${rk}".`,
        errors: resetErrors,
      };
    }
  }

  const validation = validateSettingsPayload(updates ?? {});
  if (!validation.ok) {
    return {
      ok: false,
      status: 400,
      error: 'Settings validation failed. Fix highlighted fields and retry.',
      errors: validation.errors,
    };
  }

  const changedKeys = [
    ...new Set([...Object.keys(validation.normalized), ...resetList]),
  ];
  const policyChanged =
    doResetAllLocal || changedKeys.some((k) => POLICY_SETTING_KEYS.has(k));

  if (demo) {
    if (cleanTarget === 'repo') {
      Object.assign(demoSettingsState.repo, cloneJson(validation.normalized));
    } else {
      if (doResetAllLocal) {
        demoSettingsState.local = {};
      }
      for (const rk of resetList) {
        delete demoSettingsState.local[rk];
      }
      Object.assign(demoSettingsState.local, cloneJson(validation.normalized));
    }
    invalidateStateSnapshotCache();
    return {
      ...getProjectSettings('', { demo: true }),
      ok: true,
      status: 200,
      target: cleanTarget,
      policyChanged,
      changedKeys,
      message: doResetAllLocal
        ? '[Demo Mode] Simulated resetting all local overrides.'
        : resetList.length > 0
        ? `[Demo Mode] Simulated resetting ${resetList.join(', ')}.`
        : `[Demo Mode] Simulated saving settings to ${cleanTarget === 'repo' ? 'coordinator.json' : 'coordinator.local.json'}.`,
    };
  }

  const root = String(repoRoot || '').trim();
  if (!root || !runtimeStateDir(root)) {
    return {
      ok: false,
      status: 400,
      initialized: false,
      error:
        'This project is not set up for the Coordinator yet, so nothing was changed. Run `coord_cli.py init` in it first.',
    };
  }

  if (
    !doResetAllLocal &&
    resetList.length === 0 &&
    Object.keys(validation.normalized).length === 0
  ) {
    return {
      ...getProjectSettings(root),
      ok: true,
      status: 200,
      target: cleanTarget,
      policyChanged: false,
      changedKeys: [],
      message: 'No settings changes to save.',
    };
  }

  return await withProjectStoreLock(root, async () => {
    const paths = resolveConfigLayerPaths(root);
    const targetPath = cleanTarget === 'repo' ? paths.repoConfig : paths.localConfig;
    const layerLabel = cleanTarget === 'repo' ? 'coordinator.json' : 'coordinator.local.json';
    const currentLayer = readJsonLayerSafe(targetPath, layerLabel);

    if (currentLayer.exists && !currentLayer.valid && !doResetAllLocal) {
      return {
        ok: false,
        status: 409,
        error: `Refusing to overwrite ${layerLabel} because it currently contains malformed JSON. Fix or reset local overrides first.`,
      };
    }

    let nextObj = doResetAllLocal && cleanTarget === 'local' ? {} : { ...currentLayer.data };
    if (cleanTarget === 'local') {
      for (const rk of resetList) {
        delete nextObj[rk];
      }
    }
    nextObj = { ...nextObj, ...cloneJson(validation.normalized) };

    if (cleanTarget === 'local') {
      ensureCoordinatorGitignore(root);
    }
    writeFileAtomicSync(targetPath, `${JSON.stringify(nextObj, null, 2)}\n`);

    fileCache.delete(paths.repoConfig);
    fileCache.delete(paths.localConfig);
    refreshRepoInfoFromDisk(root);
    invalidateStateSnapshotCache();

    if (policyChanged) {
      const notifyKeys = doResetAllLocal
        ? Object.keys(currentLayer.data).filter((k) => POLICY_SETTING_KEYS.has(k))
        : changedKeys.filter((k) => POLICY_SETTING_KEYS.has(k));
      if (notifyKeys.length > 0) {
        await notifyCoordinatorPolicyChange(root, {
          changedKeys: notifyKeys,
          target: cleanTarget,
          swarmId,
          conversationId,
          sendToConversation,
          appDataDirs,
        });
      }
    }

    return {
      ...getProjectSettings(root),
      ok: true,
      status: 200,
      target: cleanTarget,
      policyChanged,
      changedKeys,
      message: doResetAllLocal
        ? 'Reset all local overrides in .agents/coordinator/coordinator.local.json.'
        : resetList.length > 0
        ? `Reset ${resetList.join(', ')} in coordinator.local.json.`
        : `Saved settings to ${cleanTarget === 'repo' ? '.agents/coordinator/coordinator.json' : '.agents/coordinator/coordinator.local.json'}.`,
    };
  });
}

export async function resetProjectSettings(repoRoot = '', opts = {}) {
  return saveProjectSettings(repoRoot, {
    ...opts,
    target: 'local',
    updates: {},
  });
}
