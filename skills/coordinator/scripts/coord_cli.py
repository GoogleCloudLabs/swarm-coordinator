#!/usr/bin/env python3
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

"""Portable stdlib CLI for Swarm Coordinator backlog, PR, worktree, gate, and board ops."""

from __future__ import annotations

import argparse
import contextlib
import fcntl
import hashlib
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
import unicodedata
from collections.abc import Iterator
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any
from urllib import request as urllib_request
from urllib.parse import urlparse

_SCRIPTS_DIR = str(Path(__file__).resolve().parent)
if _SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, _SCRIPTS_DIR)

# isort: off
from coord_lib import register_cli_module, use_cli_module  # noqa: E402
from coord_lib.backlog import (  # noqa: E402
    _CODE_VERIFICATION_RE as _CODE_VERIFICATION_RE,
    _DEPENDS_ON_REF_RE as _DEPENDS_ON_REF_RE,
    _DOC_CREATE_VERB_RE as _DOC_CREATE_VERB_RE,
    _DOC_DELIVERABLE_RE as _DOC_DELIVERABLE_RE,
    _DOC_EDIT_VERB_RE as _DOC_EDIT_VERB_RE,
    _GIT_VERSION_CACHE as _GIT_VERSION_CACHE,
    _INVOKED_SCRIPT_RE as _INVOKED_SCRIPT_RE,
    _LEAF_INDEX_CACHE as _LEAF_INDEX_CACHE,
    _LINE_LEAD_RE as _LINE_LEAD_RE,
    _MANIFEST_BASENAMES as _MANIFEST_BASENAMES,
    _MERGE_CHECK_MIN_GIT as _MERGE_CHECK_MIN_GIT,
    _NON_CODE_PROSE_RE as _NON_CODE_PROSE_RE,
    _NON_CODE_TICKET_LABEL_RE as _NON_CODE_TICKET_LABEL_RE,
    _NON_CODE_TITLE_RE as _NON_CODE_TITLE_RE,
    _OLD_GIT_NOTICE_SHOWN as _OLD_GIT_NOTICE_SHOWN,
    _PATH_LIKE_RE as _PATH_LIKE_RE,
    _READ_FIRST_RE as _READ_FIRST_RE,
    _READ_ONLY_HEADING_RE as _READ_ONLY_HEADING_RE,
    _READ_ONLY_LABEL_RE as _READ_ONLY_LABEL_RE,
    _READ_ONLY_PAREN_RE as _READ_ONLY_PAREN_RE,
    _READ_ONLY_VERB_RE as _READ_ONLY_VERB_RE,
    _REFERENCE_DOC_BASENAMES as _REFERENCE_DOC_BASENAMES,
    _SENTENCE_SPLIT_RE as _SENTENCE_SPLIT_RE,
    _SOURCE_FILE_EXTS as _SOURCE_FILE_EXTS,
    _TOP_LEVEL_FILE_EXTS as _TOP_LEVEL_FILE_EXTS,
    _TRACKED_FILES_CACHE as _TRACKED_FILES_CACHE,
    _TRACKED_FILES_LIMIT as _TRACKED_FILES_LIMIT,
    MAX_INFERRED_SHARED_FILES as MAX_INFERRED_SHARED_FILES,
    _bundle_group_keys as _bundle_group_keys,
    _canonicalize_mentioned_files as _canonicalize_mentioned_files,
    _classify_overlap_file as _classify_overlap_file,
    _coerce_ticket_int as _coerce_ticket_int,
    _compute_bundle_candidates as _compute_bundle_candidates,
    _config_str_list as _config_str_list,
    _extract_dependency_refs as _extract_dependency_refs,
    _extract_invoked_script_files as _extract_invoked_script_files,
    _extract_mentioned_files as _extract_mentioned_files,
    _find_mentioned_locked_files as _find_mentioned_locked_files,
    _find_mentioned_settled_files as _find_mentioned_settled_files,
    _git_too_old_for_merge_check as _git_too_old_for_merge_check,
    _git_version as _git_version,
    _infer_shared_code_surface as _infer_shared_code_surface,
    _is_non_code_ticket as _is_non_code_ticket,
    _is_read_only_sentence as _is_read_only_sentence,
    _list_tracked_repo_files as _list_tracked_repo_files,
    _parse_int_refs_from_text as _parse_int_refs_from_text,
    _path_named_in as _path_named_in,
    _path_tokens as _path_tokens,
    _reference_docs_with_edit_intent as _reference_docs_with_edit_intent,
    _strip_invocations as _strip_invocations,
    cmd_backlog as cmd_backlog,
    cmd_ticket as cmd_ticket,
    collect_local_worktree_locks as collect_local_worktree_locks,
    edit_intent_text as edit_intent_text,
    find_edit_target_locked_files as find_edit_target_locked_files,
    find_edit_target_settled_files as find_edit_target_settled_files,
    inspect_main_relation as inspect_main_relation,
    is_pure_main_merge_since_adv_lgtm as is_pure_main_merge_since_adv_lgtm,
    load_command_tickets as load_command_tickets,
    load_local_markdown_tickets as load_local_markdown_tickets,
    parse_markdown_ticket_file as parse_markdown_ticket_file,
    set_local_ticket_state as set_local_ticket_state,
    split_code_and_reference_files as split_code_and_reference_files,
)
from coord_lib.config import (  # noqa: E402
    _BOARD_MAP_FIELD_QUERY as _BOARD_MAP_FIELD_QUERY,
    _BOARD_MAP_ITEMS_QUERY_FULL as _BOARD_MAP_ITEMS_QUERY_FULL,
    _BOARD_MAP_ITEMS_QUERY_LITE as _BOARD_MAP_ITEMS_QUERY_LITE,
    _CI_OFF_VALUES as _CI_OFF_VALUES,
    _GENERIC_TITLE_RE as _GENERIC_TITLE_RE,
    _REMOTE_NOTICES_SHOWN as _REMOTE_NOTICES_SHOWN,
    _SYNC_BOARD_OPEN_PRS_QUERY as _SYNC_BOARD_OPEN_PRS_QUERY,
    _TIMESTAMP_TITLE_RE as _TIMESTAMP_TITLE_RE,
    _URL_CREDENTIALS_RE as _URL_CREDENTIALS_RE,
    _WWW_PREFIX_RE as _WWW_PREFIX_RE,
    BOUNCE_ORIGIN_BUCKETS as BOUNCE_ORIGIN_BUCKETS,
    DEFAULT_CONFIG as DEFAULT_CONFIG,
    DEFAULT_CONFIG_REL as DEFAULT_CONFIG_REL,
    DEFAULT_GRAPHQL_COOLDOWN_FALLBACK_SECONDS as DEFAULT_GRAPHQL_COOLDOWN_FALLBACK_SECONDS,
    DEFAULT_GRAPHQL_MIN_REMAINING as DEFAULT_GRAPHQL_MIN_REMAINING,
    DEFAULT_LOCAL_CONFIG_REL as DEFAULT_LOCAL_CONFIG_REL,
    DEFAULT_PITFALLS_REL as DEFAULT_PITFALLS_REL,
    DEFAULT_PR_COMMIT_SETS_TTL_SECONDS as DEFAULT_PR_COMMIT_SETS_TTL_SECONDS,
    DEFAULT_PRS_SNAPSHOT_TTL_SECONDS as DEFAULT_PRS_SNAPSHOT_TTL_SECONDS,
    DEFAULT_RATE_LIMIT_PROBE_TTL_SECONDS as DEFAULT_RATE_LIMIT_PROBE_TTL_SECONDS,
    DEFAULT_READY_LABEL as DEFAULT_READY_LABEL,
    DEFAULT_RUNTIME_REL as DEFAULT_RUNTIME_REL,
    DEFAULT_TICKETS_REL as DEFAULT_TICKETS_REL,
    GATE_RAM_RESERVE_GB as GATE_RAM_RESERVE_GB,
    GATE_SLOT_CPUS as GATE_SLOT_CPUS,
    GATE_SLOT_RAM_GB as GATE_SLOT_RAM_GB,
    LOW_AVAILABLE_RAM_GB as LOW_AVAILABLE_RAM_GB,
    MAX_AUTO_PARALLEL_GATES as MAX_AUTO_PARALLEL_GATES,
    MAX_AUTO_WAVE_LANES as MAX_AUTO_WAVE_LANES,
    ORIGIN_TAG_RE as ORIGIN_TAG_RE,
    READY_LABELS_LINE as READY_LABELS_LINE,
    REPO_VISIBILITY_TIMEOUT_SECONDS as REPO_VISIBILITY_TIMEOUT_SECONDS,
    SCRIPT_DIR as SCRIPT_DIR,
    TEMPLATES_DIR as TEMPLATES_DIR,
    UTC as UTC,
    GraphQLRateLimitError as GraphQLRateLimitError,
    RemoteRepoInfo as RemoteRepoInfo,
    _ci_required as _ci_required,
    _coerce_epoch_float as _coerce_epoch_float,
    _compute_auto_max_parallel_gates as _compute_auto_max_parallel_gates,
    _compute_auto_wave_lanes as _compute_auto_wave_lanes,
    _configured_base_branch as _configured_base_branch,
    _format_graphql_fallback_warning as _format_graphql_fallback_warning,
    _get_graphql_cooldown_state as _get_graphql_cooldown_state,
    _get_graphql_cooldown_until as _get_graphql_cooldown_until,
    _gh_env as _gh_env,
    _gh_meta_cache_paths as _gh_meta_cache_paths,
    _host_cache_slug as _host_cache_slug,
    _is_bot_login as _is_bot_login,
    _is_graphql_cooldown_active as _is_graphql_cooldown_active,
    _is_graphql_rate_limit_error as _is_graphql_rate_limit_error,
    _is_inside_temp_dir as _is_inside_temp_dir,
    _is_real_title as _is_real_title,
    _load_config as _load_config,
    _merge_board_warnings as _merge_board_warnings,
    _merge_config_layer as _merge_config_layer,
    _nit_tracker_numbers as _nit_tracker_numbers,
    _observe_graphql_rate_limit as _observe_graphql_rate_limit,
    _parse_linux_meminfo_gb as _parse_linux_meminfo_gb,
    _parse_macos_vm_stat_avail_gb as _parse_macos_vm_stat_avail_gb,
    _parse_max_parallel_gates_arg as _parse_max_parallel_gates_arg,
    _persist_graphql_quota_state as _persist_graphql_quota_state,
    _probe_graphql_budget_if_needed as _probe_graphql_budget_if_needed,
    _read_config_layer as _read_config_layer,
    _record_graphql_cooldown as _record_graphql_cooldown,
    _remote_cache_key as _remote_cache_key,
    _resolve_graphql_min_remaining as _resolve_graphql_min_remaining,
    _resolve_max_parallel_gates as _resolve_max_parallel_gates,
    _resolve_max_parallel_gates_with_source as _resolve_max_parallel_gates_with_source,
    _resolve_recommended_wave_lanes_with_source as _resolve_recommended_wave_lanes_with_source,
    _resolve_settle_seconds as _resolve_settle_seconds,
    _runtime_context as _runtime_context,
    _shared_quota_cache_paths as _shared_quota_cache_paths,
    _show_remote_host_notice as _show_remote_host_notice,
    _split_git_remote_url as _split_git_remote_url,
    _try_git_origin as _try_git_origin,
    _utc_now as _utc_now,
    _view_only as _view_only,
    cmd_info as cmd_info,
    cmd_init as cmd_init,
    config_files_in_use as config_files_in_use,
    detect_default_branch as detect_default_branch,
    detect_default_gate_command as detect_default_gate_command,
    detect_host_capacity as detect_host_capacity,
    discover_remote_repo as discover_remote_repo,
    discover_repo_root as discover_repo_root,
    discover_worktree_root as discover_worktree_root,
    estimate_graphql_query_cost as estimate_graphql_query_cost,
    extract_pr_issue_refs as extract_pr_issue_refs,
    extract_text_blockers as extract_text_blockers,
    fetch_board_map as fetch_board_map,
    gh_rest_json as gh_rest_json,
    gql as gql,
    load_config_layers_leniently as load_config_layers_leniently,
    load_coordinator_config as load_coordinator_config,
    matches_any_pattern as matches_any_pattern,
    matches_path_pattern as matches_path_pattern,
    normalized_label_names as normalized_label_names,
    normalized_ready_labels as normalized_ready_labels,
    not_ready_note as not_ready_note,
    parse_git_remote_url as parse_git_remote_url,
    parse_iso_timestamp as parse_iso_timestamp,
    read_gh_meta_cache as read_gh_meta_cache,
    read_shared_quota_cache as read_shared_quota_cache,
    ready_labels_warning as ready_labels_warning,
    redact_remote_url as redact_remote_url,
    remote_host_notice as remote_host_notice,
    repo_visibility as repo_visibility,
    resolve_backlog_source as resolve_backlog_source,
    resolve_config_path as resolve_config_path,
    resolve_gh_cli as resolve_gh_cli,
    resolve_local_config_path as resolve_local_config_path,
    resolve_pitfalls_path as resolve_pitfalls_path,
    resolve_tickets_dir as resolve_tickets_dir,
    run_gh_cli as run_gh_cli,
    update_gh_meta_cache as update_gh_meta_cache,
    update_shared_quota_cache as update_shared_quota_cache,
)
from coord_lib.pr_enrichment import (  # noqa: E402
    _compute_pr_rows as _compute_pr_rows,
    _default_worktree as _default_worktree,
    _enrich_open_pr_node as _enrich_open_pr_node,
    _fetch_ready_for_review_at as _fetch_ready_for_review_at,
    _git_fetch_origin as _git_fetch_origin,
    _projects_v2_skip_warning as _projects_v2_skip_warning,
    _read_takeover_times as _read_takeover_times,
    _resolve_nit_collector_issue as _resolve_nit_collector_issue,
    _resolve_repo_dir as _resolve_repo_dir,
    _set_project_status as _set_project_status,
    cmd_append_nits as cmd_append_nits,
    cmd_prs as cmd_prs,
    cmd_set_status as cmd_set_status,
    cmd_sync_board as cmd_sync_board,
)
from coord_lib.pr_queries import (  # noqa: E402
    FETCH_GAP_CHECKS as FETCH_GAP_CHECKS,
    FETCH_GAP_COMMENTS as FETCH_GAP_COMMENTS,
    FETCH_GAP_DETAILS as FETCH_GAP_DETAILS,
    FETCH_GAP_REVIEWS as FETCH_GAP_REVIEWS,
    FETCH_GAP_REVIEW_THREADS as FETCH_GAP_REVIEW_THREADS,
    _OPEN_PRS_GQL_QUERY as _OPEN_PRS_GQL_QUERY,
    _REST_EPIC_HINT_RE as _REST_EPIC_HINT_RE,
    _REST_MAX_PAGES as _REST_MAX_PAGES,
    _REST_MERGEABLE_STATE_MAP as _REST_MERGEABLE_STATE_MAP,
    _REST_PAGE_SIZE as _REST_PAGE_SIZE,
    _REST_PARENT_ISSUE_URL_RE as _REST_PARENT_ISSUE_URL_RE,
    _REVIEW_THREADS_MAX_PAGES as _REVIEW_THREADS_MAX_PAGES,
    _REVIEW_THREADS_PAGE_QUERY as _REVIEW_THREADS_PAGE_QUERY,
    _apply_rest_suite_workflows as _apply_rest_suite_workflows,
    _build_single_open_pr_node_via_rest as _build_single_open_pr_node_via_rest,
    _check_context_kind_and_name as _check_context_kind_and_name,
    _check_run_suite_scope as _check_run_suite_scope,
    _check_run_workflow_name as _check_run_workflow_name,
    _complete_rich_pr_node as _complete_rich_pr_node,
    _derive_rest_review_decision as _derive_rest_review_decision,
    _fetch_all_review_threads as _fetch_all_review_threads,
    _fetch_open_issues_via_rest as _fetch_open_issues_via_rest,
    _fetch_open_issues_via_rest_with_meta as _fetch_open_issues_via_rest_with_meta,
    _fetch_open_prs_via_rest as _fetch_open_prs_via_rest,
    _fetch_open_prs_with_fallback as _fetch_open_prs_with_fallback,
    _fetch_rest_issue_blocked_by as _fetch_rest_issue_blocked_by,
    _fill_base_branch as _fill_base_branch,
    _fill_review_threads as _fill_review_threads,
    _is_settled_gate5_review_pr as _is_settled_gate5_review_pr,
    _mark_truncated_connections as _mark_truncated_connections,
    _needs_suite_workflow_lookup as _needs_suite_workflow_lookup,
    _normalize_rest_issue_to_gql_node as _normalize_rest_issue_to_gql_node,
    _note_fetch_gap as _note_fetch_gap,
    _parse_numeric_check_id as _parse_numeric_check_id,
    _read_bot_pr_transition_map as _read_bot_pr_transition_map,
    _rest_check_contexts as _rest_check_contexts,
    _rest_comment_to_node as _rest_comment_to_node,
    _rest_issue_has_open_blockers as _rest_issue_has_open_blockers,
    _rest_list_all_pages as _rest_list_all_pages,
    _rest_review_to_node as _rest_review_to_node,
    _safe_parse_iso_timestamp as _safe_parse_iso_timestamp,
    _suite_workflows_from_actions_runs as _suite_workflows_from_actions_runs,
    deduplicate_check_contexts as deduplicate_check_contexts,
)
from coord_lib.ready_watch import (  # noqa: E402
    ACTIONABLE_NEXT_ACTIONS as ACTIONABLE_NEXT_ACTIONS,
    WATCH_STATE_VERSION as WATCH_STATE_VERSION,
    _MERGEABILITY_RETRY_DELAYS as _MERGEABILITY_RETRY_DELAYS,
    _MIN_COMMIT_PREFIX as _MIN_COMMIT_PREFIX,
    _check_transition_order_warnings as _check_transition_order_warnings,
    _collect_unit_prior_cycle as _collect_unit_prior_cycle,
    _is_default_transitions_file as _is_default_transitions_file,
    _read_prior_transitions_for_order_check as _read_prior_transitions_for_order_check,
    _same_commit as _same_commit,
    _wait_for_mergeability as _wait_for_mergeability,
    _watch_clock as _watch_clock,
    _watch_compact_row as _watch_compact_row,
    _watch_diff as _watch_diff,
    _watch_fetch as _watch_fetch,
    _watch_fingerprint as _watch_fingerprint,
    _watch_load_state as _watch_load_state,
    _watch_poll_once as _watch_poll_once,
    _watch_rest_get as _watch_rest_get,
    _watch_save_state as _watch_save_state,
    _watch_sleep as _watch_sleep,
    _watch_state_path as _watch_state_path,
    _watch_summarize as _watch_summarize,
    cmd_board as cmd_board,
    cmd_promote_ready as cmd_promote_ready,
    cmd_transition as cmd_transition,
    cmd_watch as cmd_watch,
    find_recorded_takeover as find_recorded_takeover,
    forced_takeover_reason as forced_takeover_reason,
    promote_ready_blockers as promote_ready_blockers,
    run_ready_check as run_ready_check,
    takeover_preflight as takeover_preflight,
)
from coord_lib.reviews import (  # noqa: E402
    _LIFECYCLE_SCRIPT_ADDED_RE as _LIFECYCLE_SCRIPT_ADDED_RE,
    _LOCKFILE_NAMES as _LOCKFILE_NAMES,
    _MANIFEST_NAMES as _MANIFEST_NAMES,
    _SEMVER_ARROW_RE as _SEMVER_ARROW_RE,
    _SEMVER_FROM_TO_RE as _SEMVER_FROM_TO_RE,
    _UNPINNED_DEP_URL_RE as _UNPINNED_DEP_URL_RE,
    _WORKFLOW_HAZARD_ADDED_RE as _WORKFLOW_HAZARD_ADDED_RE,
    _classify_bot_pr_file as _classify_bot_pr_file,
    _classify_semver_bump as _classify_semver_bump,
    _extract_semver_bumps as _extract_semver_bumps,
    _fetch_pr_unified_diff as _fetch_pr_unified_diff,
    _run_bot_pr_trial_gate as _run_bot_pr_trial_gate,
    _scan_bot_pr_diff_concerns as _scan_bot_pr_diff_concerns,
    bot_pr_state_concerns as bot_pr_state_concerns,
    cmd_assess_bot_pr as cmd_assess_bot_pr,
    cmd_resolve_thread as cmd_resolve_thread,
)
from coord_lib.transitions import (  # noqa: E402
    CAUSE_ORDER as CAUSE_ORDER,
    CHANGE_REQUEST_EVENTS as CHANGE_REQUEST_EVENTS,
    MAX_REVIEW_ROUND as MAX_REVIEW_ROUND,
    MENTION_RE as MENTION_RE,
    REVIEW_ROUND_EVENTS as REVIEW_ROUND_EVENTS,
    TRANSITION_EVENTS as TRANSITION_EVENTS,
    _CAUSE_HELP as _CAUSE_HELP,
    _NAMES_A_THING_RE as _NAMES_A_THING_RE,
    _append_board_entry as _append_board_entry,
    _append_transition_entry as _append_transition_entry,
    _board_file_path as _board_file_path,
    _format_default_transition_message as _format_default_transition_message,
    _runtime_dir_path as _runtime_dir_path,
    _transitions_file_path as _transitions_file_path,
    names_a_finding as names_a_finding,
)
from coord_lib.verdicts import (  # noqa: E402
    VERDICT_CHANGES_NEEDED as VERDICT_CHANGES_NEEDED,
    VERDICT_LGTM as VERDICT_LGTM,
    VERDICT_UNCLEAR as VERDICT_UNCLEAR,
    _ADV_NAME as _ADV_NAME,
    _ADV_REJECT_CORE as _ADV_REJECT_CORE,
    _ADV_REJECT_EVENT as _ADV_REJECT_EVENT,
    _ADV_REJECT_MORE as _ADV_REJECT_MORE,
    _APPROVAL_BRACKET_ITEM_RE as _APPROVAL_BRACKET_ITEM_RE,
    _APPROVAL_MARKS as _APPROVAL_MARKS,
    _APPROVAL_ON_COMMIT_RE as _APPROVAL_ON_COMMIT_RE,
    _COMMIT_LABEL_LINE_RE as _COMMIT_LABEL_LINE_RE,
    _COMMIT_STATEMENT_RE as _COMMIT_STATEMENT_RE,
    _ENDING_FILLER_RE as _ENDING_FILLER_RE,
    _FENCE_RE as _FENCE_RE,
    _FIRST_VERDICT_LINE_RE as _FIRST_VERDICT_LINE_RE,
    _LOOSE_NOT_CLEAN_RE as _LOOSE_NOT_CLEAN_RE,
    _LOOSE_VERDICT_LINE_RE as _LOOSE_VERDICT_LINE_RE,
    _MARKDOWN_HEADING_RE as _MARKDOWN_HEADING_RE,
    _MAX_TITLE_LENGTH as _MAX_TITLE_LENGTH,
    _NEGATED_LEAD_RE as _NEGATED_LEAD_RE,
    _NEUTRAL_TITLE_WORDS as _NEUTRAL_TITLE_WORDS,
    _NOT_APPROVED as _NOT_APPROVED,
    _OTHER_REVIEW_WORDS_RE as _OTHER_REVIEW_WORDS_RE,
    _REPLY_HEADING_RE as _REPLY_HEADING_RE,
    _SECTION_NONE_RE as _SECTION_NONE_RE,
    _TAIL_COMMITS_RE as _TAIL_COMMITS_RE,
    _TAIL_NUMBER_RE as _TAIL_NUMBER_RE,
    _TITLE_ROUND_RE as _TITLE_ROUND_RE,
    _VALUE_LEAD as _VALUE_LEAD,
    _VERDICT_FIELD_RE as _VERDICT_FIELD_RE,
    _VERDICT_HEADER_LINES as _VERDICT_HEADER_LINES,
    _VERDICT_KINDS as _VERDICT_KINDS,
    _VERDICT_NEGATED_FINDING_RE as _VERDICT_NEGATED_FINDING_RE,
    _VERDICT_SHA_RE as _VERDICT_SHA_RE,
    _VERDICT_TAIL_BARE_PARTS as _VERDICT_TAIL_BARE_PARTS,
    _VERDICT_TAIL_CHARS_RE as _VERDICT_TAIL_CHARS_RE,
    _VERDICT_TAIL_START_RE as _VERDICT_TAIL_START_RE,
    _VERDICT_TAIL_WORDS as _VERDICT_TAIL_WORDS,
    _apply_marker as _apply_marker,
    _approval_ending_ok as _approval_ending_ok,
    _approval_ending_span as _approval_ending_span,
    _approval_words as _approval_words,
    _approving_prefix_end as _approving_prefix_end,
    _comment_time as _comment_time,
    _has_reply_after as _has_reply_after,
    _ids_in as _ids_in,
    _loose_rejection as _loose_rejection,
    _other_review_heading as _other_review_heading,
    _parse_review_section as _parse_review_section,
    _review_title_kind as _review_title_kind,
    _tail_names_commit as _tail_names_commit,
    _tail_value as _tail_value,
    _title_approves as _title_approves,
    _title_middle_is_neutral as _title_middle_is_neutral,
    _title_rejects as _title_rejects,
    _title_rest_is_neutral as _title_rest_is_neutral,
    _title_says_review as _title_says_review,
    _value_approves as _value_approves,
    _verdict_comments_in_order as _verdict_comments_in_order,
    _verdict_commit_for_head as _verdict_commit_for_head,
    _verdict_line_opening as _verdict_line_opening,
    _verdict_tail_is_neutral as _verdict_tail_is_neutral,
    _words_are_neutral as _words_are_neutral,
    parse_adversarial_verdict as parse_adversarial_verdict,
    parse_review_sections as parse_review_sections,
    parse_review_verdict as parse_review_verdict,
    strip_quotes_and_code as strip_quotes_and_code,
    summarize_adversarial_reviews as summarize_adversarial_reviews,
)
from coord_lib.worktrees_gates import (  # noqa: E402
    DEFAULT_GATE_TIMEOUT_SECONDS as DEFAULT_GATE_TIMEOUT_SECONDS,
    DEFAULT_WORKTREE_PRUNE_MIN_AGE_MINUTES as DEFAULT_WORKTREE_PRUNE_MIN_AGE_MINUTES,
    GATE_TIMEOUT_EXIT_CODE as GATE_TIMEOUT_EXIT_CODE,
    _CI_PARITY_TOOL_PROBES as _CI_PARITY_TOOL_PROBES,
    _COORD_HOOK_MARKER as _COORD_HOOK_MARKER,
    _GATE_KILL_GRACE_SECONDS as _GATE_KILL_GRACE_SECONDS,
    _GATE_TAIL_MAX_CHARS as _GATE_TAIL_MAX_CHARS,
    _GATE_TAIL_READ_BYTES as _GATE_TAIL_READ_BYTES,
    _GHES_BAD_ARTIFACT_RE as _GHES_BAD_ARTIFACT_RE,
    _GIT_DIFF_NAME_ONLY_RE as _GIT_DIFF_NAME_ONLY_RE,
    _HEX_LITERAL_RE as _HEX_LITERAL_RE,
    _SECRET_TOKEN_PREFIX_RE as _SECRET_TOKEN_PREFIX_RE,
    _WORKER_LOCAL_BRANCH_RE as _WORKER_LOCAL_BRANCH_RE,
    _collect_branch_diff_entries as _collect_branch_diff_entries,
    _commits_past_base as _commits_past_base,
    _configure_worktree_git_defaults as _configure_worktree_git_defaults,
    _dir_size_mb as _dir_size_mb,
    _exit_cleanly_on_termination as _exit_cleanly_on_termination,
    _fetch_pr_commit_sets as _fetch_pr_commit_sets,
    _find_live_processes_in_paths as _find_live_processes_in_paths,
    _gate_queue_paths as _gate_queue_paths,
    _install_worktree_push_guard as _install_worktree_push_guard,
    _is_commit_accounted_for as _is_commit_accounted_for,
    _is_pid_alive as _is_pid_alive,
    _prune_dead_gate_queue_entries as _prune_dead_gate_queue_entries,
    _prune_safe_local_branches as _prune_safe_local_branches,
    _read_gate_queue_unlocked as _read_gate_queue_unlocked,
    _resolve_gate_timeout_seconds as _resolve_gate_timeout_seconds,
    _resolve_git_base_ref as _resolve_git_base_ref,
    _resolve_worktree_prune_min_age as _resolve_worktree_prune_min_age,
    _sanitize_slug as _sanitize_slug,
    _scan_branch_diff_for_secret_leaks as _scan_branch_diff_for_secret_leaks,
    _scan_workflow_files_for_hazards as _scan_workflow_files_for_hazards,
    _split_glob_patterns as _split_glob_patterns,
    _stop_process_group as _stop_process_group,
    _verify_gate_fifo_slot as _verify_gate_fifo_slot,
    _worktree_age_minutes as _worktree_age_minutes,
    _write_gate_queue_unlocked as _write_gate_queue_unlocked,
    cmd_audit_ci_parity as cmd_audit_ci_parity,
    cmd_check_push_receipt as cmd_check_push_receipt,
    cmd_verify_gate as cmd_verify_gate,
    cmd_worktrees as cmd_worktrees,
    run_gate_command as run_gate_command,
)
# isort: on


AREA_TAG_RE = re.compile(
    r"(?:\[\s*)?\barea:([a-z0-9][a-z0-9_-]*)\b(?:\s*\])?",
    re.IGNORECASE,
)
GLOBAL_HEADING_HINTS: tuple[str, ...] = (
    "global",
    "general",
    "common",
    "secret",
    "scrub",
    "gitleaks",
    "security",
    "git",
    "worktree",
    "venv",
    "cleanup",
    "module constant",
    "setting",
    "hygiene",
)


def _normalize_area_slug(raw: str) -> str:
    cleaned = raw.strip().lower()
    if cleaned.startswith("area:"):
        cleaned = cleaned[5:]
    cleaned = re.sub(r"[\s_]+", "-", cleaned).strip("-")
    return cleaned


def _escapes_file_path(
    repo_root: Path, explicit_path: str | None = None, *, ensure_dir: bool = False
) -> Path:
    if explicit_path:
        path = Path(explicit_path).expanduser().resolve()
        if ensure_dir:
            path.parent.mkdir(parents=True, exist_ok=True)
        return path
    if ensure_dir:
        return _runtime_dir_path(repo_root) / "human_escapes.jsonl"
    return (repo_root / DEFAULT_RUNTIME_REL / "human_escapes.jsonl").resolve()


def cmd_record_escape(args: argparse.Namespace) -> int:
    repo_root, cfg, remote, gh_cli, _ = _runtime_context(args)
    pr_num = int(args.pr)
    if pr_num <= 0:
        raise SystemExit("record-escape requires --pr > 0")

    bot_logins = {str(x) for x in (cfg.get("bot_logins") or [])}
    nit_nums = _nit_tracker_numbers(cfg)

    pr_resp = gql(
        """
        query($o:String!, $r:String!, $pr:Int!) {
          repository(owner: $o, name: $r) {
            pullRequest(number: $pr) {
              number
              title
              body
              state
              merged
              headRefName
              headRefOid
              author { login }
              comments(last: 50) {
                nodes { author { login } createdAt body }
              }
              reviews(last: 40) {
                nodes { author { login } state submittedAt commit { oid } body }
              }
              reviewThreads(first: 100) {
                nodes {
                  id
                  isResolved
                  isOutdated
                  path
                  line
                  comments(first: 20) {
                    nodes { author { login } body createdAt pullRequestReview { state } }
                  }
                }
              }
              mergedAt
              commits(last: 100) {
                nodes {
                  commit { oid committedDate parents(first: 5) { totalCount nodes { oid } } }
                }
              }
              files(first: 100) {
                nodes { path }
              }
            }
          }
        }
        """,
        gh_cli=gh_cli,
        host=remote.host,
        o=remote.owner,
        r=remote.name,
        pr=pr_num,
    )
    pr_node = ((pr_resp.get("data") or {}).get("repository") or {}).get("pullRequest")
    if not pr_node:
        raise SystemExit(f"Pull request #{pr_num} not found in {remote.repo_slug}")

    author_login = ((pr_node.get("author") or {}).get("login") or "").strip()
    merged_head_oid = str(pr_node.get("headRefOid") or "")

    adv = summarize_adversarial_reviews(
        list((pr_node.get("comments") or {}).get("nodes") or []), merged_head_oid
    )
    had_prior_adv_lgtm = bool(adv["had_prior_adv_lgtm"])
    first_adv_lgtm_dt: datetime | None = adv["first_adv_lgtm_dt"]
    adv_lgtm_short_oids: list[str] = list(adv["adv_lgtm_short_oids"])

    human_reviewers_set: set[str] = set()
    reviewer_comments: list[dict[str, Any]] = []
    seen_comments: set[tuple[str, str | None, int | None, str]] = set()
    escaped_adv_oid: str | None = None
    changes_requested_by: set[str] = set()
    approved_at: dict[str, datetime] = {}
    record_extras: dict[str, Any] = {}

    if had_prior_adv_lgtm:
        for rev in (pr_node.get("reviews") or {}).get("nodes") or []:
            r_author = ((rev.get("author") or {}).get("login") or "").strip()
            if not r_author or r_author == author_login or _is_bot_login(r_author, bot_logins):
                continue
            r_state = (rev.get("state") or "").upper()
            if r_state == "APPROVED":
                app_dt = parse_iso_timestamp(rev.get("submittedAt"))
                if app_dt and (r_author not in approved_at or app_dt > approved_at[r_author]):
                    approved_at[r_author] = app_dt
            if r_state != "CHANGES_REQUESTED":
                continue
            rev_dt = parse_iso_timestamp(rev.get("submittedAt"))
            rev_short = (((rev.get("commit") or {}).get("oid")) or "")[:7]
            if (
                (rev_short and rev_short in adv_lgtm_short_oids)
                or (rev_dt and first_adv_lgtm_dt and rev_dt >= first_adv_lgtm_dt)
                or (first_adv_lgtm_dt is None)
            ):
                human_reviewers_set.add(r_author)
                changes_requested_by.add(r_author)
                if rev_short and rev_short in adv_lgtm_short_oids and escaped_adv_oid is None:
                    escaped_adv_oid = rev_short
                r_body = " ".join((rev.get("body") or "").split())[:500]
                if r_body:
                    sig = (r_author, None, None, r_body)
                    if sig not in seen_comments:
                        seen_comments.add(sig)
                        reviewer_comments.append(
                            {"author": r_author, "path": None, "line": None, "body": r_body}
                        )

        # With the commit times at hand, the shared rules decide which inline notes led
        # to work: a note that is not part of an approval, with a commit after it.
        commit_nodes = (pr_node.get("commits") or {}).get("nodes")
        inline_escape_by: set[str] | None = None
        if isinstance(commit_nodes, list) and first_adv_lgtm_dt is not None:
            feedback = detect_post_ready_human_feedback(
                {
                    "reviewThreads": pr_node.get("reviewThreads") or {},
                    "reviews": pr_node.get("reviews") or {},
                },
                author_login=author_login,
                owner_login=str(cfg.get("owner_login") or "").strip(),
                workers_share_owner_login=workers_share_owner_login_setting(cfg),
                bot_logins=bot_logins,
                ready_at=first_adv_lgtm_dt - timedelta(seconds=1),
                head_committed_at=None,
                head_is_merge_sync=False,
                commits=pr_commit_facts(commit_nodes, merged_head_oid),
                merged_at=parse_iso_timestamp(pr_node.get("mergedAt")),
            )
            record_extras = escape_record_extras(
                feedback, read_agent_approvals(repo_root).get(pr_num)
            )
            inline_escape_by = (
                set(feedback["reviewers"]) if feedback["classification"] == "escape" else set()
            )
        for th in (pr_node.get("reviewThreads") or {}).get("nodes") or []:
            t_comments = ((th.get("comments") or {}).get("nodes")) or []
            if not t_comments:
                continue
            first = t_comments[0]
            c_author = ((first.get("author") or {}).get("login") or "").strip()
            if not c_author or c_author == author_login or _is_bot_login(c_author, bot_logins):
                continue
            c_dt = parse_iso_timestamp(first.get("createdAt"))
            if first_adv_lgtm_dt is not None and c_dt is not None and c_dt < first_adv_lgtm_dt:
                continue
            # A note sent with or before the person's approval is part of the approval, not
            # an escape. So is a note when no commit followed an adversarial approval:
            # nothing was changed because of it. After a fix the new head gets its own
            # adversarial approval, so "a commit followed" means an approved commit exists
            # that is not the merged head.
            head_moved = any(o and not merged_head_oid.startswith(o) for o in adv_lgtm_short_oids)
            with_approval = bool(
                c_author in approved_at
                and c_dt is not None
                and c_dt <= approved_at[c_author] + timedelta(seconds=60)
            )
            if inline_escape_by is not None:
                if c_author not in changes_requested_by and c_author not in inline_escape_by:
                    continue
            elif c_author not in changes_requested_by and (with_approval or not head_moved):
                continue
            human_reviewers_set.add(c_author)
            c_body = " ".join((first.get("body") or "").split())[:500]
            c_path = th.get("path") if th.get("path") is not None else first.get("path")
            c_line = th.get("line") if th.get("line") is not None else first.get("line")
            if c_body:
                sig = (c_author, c_path, c_line, c_body)
                if sig not in seen_comments:
                    seen_comments.add(sig)
                    reviewer_comments.append(
                        {"author": c_author, "path": c_path, "line": c_line, "body": c_body}
                    )

    if not human_reviewers_set:
        noop_payload = {"recorded": False, "pr": pr_num, "reason": "no_human_escape"}
        if args.json:
            print(json.dumps(noop_payload, indent=2))
        else:
            print(f"PR #{pr_num}: no post-Adv-LGTM human escape detected (no-op).")
        return 0

    closing_issues, related_issues = extract_pr_issue_refs(
        pr_node.get("title") or "",
        pr_node.get("body") or "",
        pr_node.get("headRefName") or "",
        nit_nums,
    )
    issue_num: int | None = int(args.issue) if args.issue is not None else None
    if issue_num is None:
        if closing_issues:
            issue_num = sorted(closing_issues)[0]
        elif related_issues:
            issue_num = sorted(related_issues)[0]

    area_label = "unscoped"
    area_matches: list[str] = []
    if issue_num is not None:
        try:
            iss_resp = gql(
                """
                query($o:String!, $r:String!, $i:Int!) {
                  repository(owner: $o, name: $r) {
                    issue(number: $i) {
                      number
                      labels(first: 20) { nodes { name } }
                    }
                  }
                }
                """,
                gh_cli=gh_cli,
                host=remote.host,
                o=remote.owner,
                r=remote.name,
                i=issue_num,
            )
            iss_node = ((iss_resp.get("data") or {}).get("repository") or {}).get("issue") or {}
            iss_labels = [
                str(lbl.get("name") or "")
                for lbl in ((iss_node.get("labels") or {}).get("nodes") or [])
            ]
            area_matches = [lbl for lbl in iss_labels if lbl.lower().startswith("area:")]
        except (Exception, SystemExit):
            pass

    adv_lgtm_oid = escaped_adv_oid or (adv_lgtm_short_oids[0] if adv_lgtm_short_oids else "")
    escape_class = "escape"
    escape_rule = "changes_requested" if changes_requested_by else "comment_then_commit"
    pr_changed_files = sorted(
        {
            str(n["path"])
            for n in (((pr_node.get("files") or {}).get("nodes")) or [])
            if n.get("path")
        }
    )
    fix_files = pr_changed_files
    if adv_lgtm_oid and merged_head_oid and repo_root.exists() and (repo_root / ".git").exists():
        diff_proc = subprocess.run(
            [
                "git",
                "-C",
                str(repo_root),
                "diff",
                "--name-only",
                f"{adv_lgtm_oid}..{merged_head_oid}",
            ],
            capture_output=True,
            text=True,
        )
        if diff_proc.returncode == 0:
            diff_files = sorted({ln.strip() for ln in diff_proc.stdout.splitlines() if ln.strip()})
            if diff_files:
                fix_files = diff_files

    if area_matches:
        area_label = choose_area_label(area_matches, fix_files or pr_changed_files)

    escapes_path = _escapes_file_path(repo_root, args.escapes_file, ensure_dir=True)
    now_iso = _utc_now().strftime("%Y-%m-%dT%H:%M:%SZ")
    with escapes_path.open("a+", encoding="utf-8") as fh:
        fcntl.flock(fh.fileno(), fcntl.LOCK_EX)
        try:
            fh.seek(0)
            # Every other line is written back as it was, readable or not.
            kept_lines: list[str] = []
            prev_match: dict[str, Any] | None = None
            for ln in fh:
                if not ln.strip():
                    continue
                try:
                    obj = json.loads(ln)
                except json.JSONDecodeError:
                    obj = None
                if (
                    isinstance(obj, dict)
                    and (not obj.get("repo_slug") or obj.get("repo_slug") == remote.repo_slug)
                    and _int_or_zero(obj.get("pr")) == pr_num
                ):
                    prev_match = obj
                else:
                    kept_lines.append(ln.rstrip("\n"))

            dev_model = str(args.dev_model or "").strip() or str(
                (prev_match or {}).get("dev_model") or ""
            )
            adv_model = str(args.adv_model or "").strip() or str(
                (prev_match or {}).get("adv_model") or ""
            )
            distilled = bool((prev_match or {}).get("distilled", False))

            escape_record: dict[str, Any] = {
                "ts": (prev_match or {}).get("ts") or now_iso,
                "updated_at": now_iso,
                "repo_slug": remote.repo_slug,
                "pr": pr_num,
                "issue": issue_num,
                "title": str(pr_node.get("title") or ""),
                "area": area_label,
                "dev_model": dev_model,
                "adv_model": adv_model,
                "human_reviewers": sorted(human_reviewers_set),
                "adv_lgtm_oid": adv_lgtm_oid,
                "merged_head_oid": merged_head_oid,
                "reviewer_comments": reviewer_comments,
                "fix_files": fix_files,
                "distilled": distilled,
                "classification": escape_class,
                "rule": escape_rule,
                "classifier": ESCAPE_CLASSIFIER_VERSION,
            }
            if (prev_match or {}).get("distilled_at"):
                escape_record["distilled_at"] = prev_match["distilled_at"]

            for key in ("cause", "found_by", "sweep_classifier"):
                # What the coordinator or the sweep noted on the record stays on it.
                if (prev_match or {}).get(key):
                    escape_record[key] = prev_match[key]
            # The deciding commit and the agent approval before the review, when known.
            escape_record.update(record_extras)

            kept_lines.append(json.dumps(escape_record))
            fh.seek(0)
            fh.truncate()
            for kept in kept_lines:
                fh.write(kept + "\n")
            fh.flush()
        finally:
            fcntl.flock(fh.fileno(), fcntl.LOCK_UN)

    out_payload = {"recorded": True, "escape": escape_record}
    if args.json:
        print(json.dumps(out_payload, indent=2))
    else:
        print(
            f"Captured human escape on PR #{pr_num} (#{issue_num}, {area_label}): "
            f"reviewers={escape_record['human_reviewers']} fix_files={fix_files}"
        )
    return 0


def fetch_pr_escape_facts(
    remote: RemoteRepoInfo, gh_cli: str, pr_num: int
) -> dict[str, Any] | None:
    """Read one pull request again for a re-check of its escape record. None when unreadable.

    `{"missing": True}` when the code host answers that there is no such pull request: that
    is an answer, not a failed read, and asking again would not change it.

    Returns the reviews, comments and inline comments, the time it was last marked ready
    (its creation time when it never was a draft), the merge time and every commit as
    (time, is a merge commit).
    """
    resp: dict[str, Any] | None = None
    for attempt in range(1, ESCAPE_FACTS_ATTEMPTS + 1):
        resp = _fetch_pr_escape_facts_once(remote, gh_cli, pr_num)
        if resp is not None:
            break
        if attempt < ESCAPE_FACTS_ATTEMPTS:
            # The code host fails a read now and then under many reads in a row.
            time.sleep(1.5 * attempt)
    if resp is None:
        return None
    if resp.get("missing"):
        return {"missing": True}
    return _escape_facts_from_response(resp)


def _says_pull_request_is_gone(message: str) -> bool:
    """True when a failed query's errors say there is no such pull request."""
    if re.search(r"Could not resolve to a PullRequest with the number of \d+", message or ""):
        return True
    _, _, tail = (message or "").partition("GraphQL failed: ")
    try:
        errors = json.loads(tail)
    except ValueError:
        return False
    return isinstance(errors, list) and any(
        isinstance(err, dict)
        and err.get("type") == "NOT_FOUND"
        and "pullRequest" in (err.get("path") or [])
        for err in errors
    )


ESCAPE_FACTS_ATTEMPTS = 3
# After this many pull requests in a row that could not be read, the code host is taken
# to be down and the rest are not asked for.
ESCAPE_GIVE_UP_AFTER = 3


def _fetch_pr_escape_facts_once(
    remote: RemoteRepoInfo, gh_cli: str, pr_num: int
) -> dict[str, Any] | None:
    try:
        resp = gql(
            """
            query($o:String!, $r:String!, $pr:Int!) {
              repository(owner: $o, name: $r) {
                pullRequest(number: $pr) {
                  number
                  title
                  headRefOid
                  createdAt
                  mergedAt
                  author { login }
                  comments(last: 100) { nodes { author { login } createdAt body } }
                  reviews(last: 100) {
                    nodes { author { login } state submittedAt commit { oid } body }
                  }
                  reviewThreads(first: 100) {
                    nodes {
                      path
                      line
                      comments(first: 20) {
                        nodes { author { login } body createdAt pullRequestReview { state } }
                      }
                    }
                  }
                  commits(last: 100) {
                    nodes {
                      commit { oid committedDate parents(first: 5) { totalCount nodes { oid } } }
                    }
                  }
                  timelineItems(itemTypes: [READY_FOR_REVIEW_EVENT], last: 1) {
                    nodes { ... on ReadyForReviewEvent { createdAt } }
                  }
                }
              }
            }
            """,
            gh_cli=gh_cli,
            host=remote.host,
            o=remote.owner,
            r=remote.name,
            pr=pr_num,
        )
    except RuntimeError as exc:
        return {"missing": True} if _says_pull_request_is_gone(str(exc)) else None
    except (Exception, SystemExit):  # noqa: BLE001 - any failure means "could not be read"
        return None
    repo_node = (resp.get("data") or {}).get("repository") if isinstance(resp, dict) else None
    if isinstance(repo_node, dict) and repo_node.get("pullRequest", 0) is None:
        return {"missing": True}
    return resp


def _escape_facts_from_response(resp: dict[str, Any]) -> dict[str, Any] | None:
    node = ((resp.get("data") or {}).get("repository") or {}).get("pullRequest")
    if not isinstance(node, dict):
        return None
    ready_nodes = ((node.get("timelineItems") or {}).get("nodes")) or []
    ready_at = (
        parse_iso_timestamp((ready_nodes[-1] or {}).get("createdAt")) if ready_nodes else None
    )
    return {
        "pr": node,
        "author_login": str((node.get("author") or {}).get("login") or ""),
        "ready_at": ready_at or parse_iso_timestamp(node.get("createdAt")),
        "merged_at": parse_iso_timestamp(node.get("mergedAt")),
        "commits": pr_commit_facts(
            ((node.get("commits") or {}).get("nodes")) or [], str(node.get("headRefOid") or "")
        ),
        "title": str(node.get("title") or ""),
        "head_oid": str(node.get("headRefOid") or ""),
    }


def pr_commit_facts(commit_nodes: list[Any], head_oid: str) -> list[dict[str, Any]]:
    """The commits of a pull request, each with whether it came in by a merge.

    Each entry holds `oid`, `at`, `is_merge` (two or more parents) and `via_merge`. A pull
    request's own line is its head commit, that commit's first parent, that one's first
    parent, and so on: what `git log --first-parent` lists. A merge of the base branch, or
    of the branch the pull request is stacked on, has the pull request's own previous
    commit as its first parent, so everything the merge brought in hangs off its other
    parents and is not on that line. `via_merge` is True for a commit off the line and
    False for one on it.

    `via_merge` is None, for every commit, when that cannot be told: a commit has no id or
    no parent ids in the answer, or the head commit is not in the list. It is None for one
    commit when the head does not lead back to it through the commits in the list, as
    happens when the list is cut short and a commit in between is missing. A branch that was
    rebased onto, or fast-forwarded to, another branch has no merge commit to show where
    its commits came from, so those commits read as its own.
    """
    commits: list[dict[str, Any]] = []
    parents_of: dict[str, list[str]] = {}
    complete = True
    for item in commit_nodes or []:
        commit = (item or {}).get("commit") or {}
        oid = str(commit.get("oid") or "")
        parents = commit.get("parents") or {}
        total = int(parents.get("totalCount") or 1)
        nodes = parents.get("nodes")
        ids = [str((n or {}).get("oid") or "") for n in nodes] if isinstance(nodes, list) else []
        if not oid or not ids or not all(ids) or len(ids) < min(total, 2):
            complete = False
        else:
            parents_of[oid] = ids
        commits.append(
            {
                "oid": oid,
                "at": parse_iso_timestamp(commit.get("committedDate")),
                "is_merge": total >= 2,
                "via_merge": None,
            }
        )
    if not complete or not head_oid or head_oid not in parents_of:
        return commits
    own_line: set[str] = set()
    cur = head_oid
    while cur in parents_of and cur not in own_line:
        own_line.add(cur)
        cur = parents_of[cur][0]
    # Everything the head leads back to through the commits in the list. A commit the
    # walk cannot reach, because a commit between it and the head is not in the list,
    # cannot be placed: it is left as not told.
    reachable: set[str] = set()
    stack = [head_oid]
    while stack:
        oid = stack.pop()
        if oid in reachable or oid not in parents_of:
            continue
        reachable.add(oid)
        stack.extend(parents_of[oid])
    for entry in commits:
        if entry["oid"] in own_line:
            entry["via_merge"] = False
        elif entry["oid"] in reachable:
            entry["via_merge"] = True
    return commits


def read_agent_approvals(repo_root: Path) -> dict[int, list[dict[str, Any]]]:
    """Every adversarial approval in the transition records, per pull request, oldest first."""
    found: dict[int, list[dict[str, Any]]] = {}
    rt_dir = (repo_root / DEFAULT_RUNTIME_REL).resolve()
    for fname in ("archive.jsonl", "transitions.jsonl"):
        fpath = rt_dir / fname
        if not fpath.is_file():
            continue
        for ln in fpath.read_text(encoding="utf-8", errors="replace").splitlines():
            if AGENT_APPROVAL_EVENT not in ln.upper():
                continue
            try:
                row = json.loads(ln)
            except json.JSONDecodeError:
                continue
            if (
                not isinstance(row, dict)
                or str(row.get("event") or "").upper() != AGENT_APPROVAL_EVENT
            ):
                continue
            if fname == "archive.jsonl" and str(
                row.get("archive_kind") or row.get("record_type") or ""
            ) not in ("transition", ""):
                continue
            pr_num = _int_or_zero(row.get("pr"))
            when = parse_iso_timestamp(row.get("ts")) if row.get("ts") else None
            if pr_num <= 0 or when is None:
                continue
            found.setdefault(pr_num, []).append(
                {
                    "event": AGENT_APPROVAL_EVENT,
                    "at": when.strftime("%Y-%m-%dT%H:%M:%SZ"),
                    "commit": str(row.get("head_oid") or ""),
                    "agent": str(row.get("agent") or ""),
                    "_when": when,
                }
            )
    for rows in found.values():
        rows.sort(key=lambda r: r["_when"])
    return found


AGENT_APPROVAL_EVENT = "ADV_REVIEW_CLEAN"
# What an escape record keeps beside its evidence, so it can be checked from the file.
ESCAPE_RECORD_EXTRAS = ("fix_commit", "fix_commit_at", "fix_commit_checked", "agent_approval")


def escape_record_extras(
    feedback: dict[str, Any], approvals: list[dict[str, Any]] | None
) -> dict[str, Any]:
    """The deciding commit and the agent approval before the review, for the record.

    `feedback` is the answer of `detect_post_ready_human_feedback`. The agent approval is
    the last adversarial approval in the transition records at or before the deciding
    review. A key is left out when there is nothing on record for it.
    """
    extras: dict[str, Any] = {}
    fix = feedback.get("fix") or {}
    if fix:
        extras["fix_commit"] = str(fix.get("commit") or "")
        extras["fix_commit_at"] = str(fix.get("at") or "")
        extras["fix_commit_checked"] = bool(fix.get("checked"))
    review_at = parse_iso_timestamp(feedback["review_at"]) if feedback.get("review_at") else None
    if review_at is not None:
        before = [a for a in approvals or [] if a["_when"] <= review_at]
        if before:
            extras["agent_approval"] = {k: v for k, v in before[-1].items() if k != "_when"}
    return extras


def classify_stored_escape(row: dict[str, Any]) -> tuple[str, str]:
    """Classify an escape record from what the record itself holds. Returns (class, rule).

    A record with saved evidence is decided from the evidence. A record from before 0.5.0
    has only the comment text and how it was detected: an approval that the old phrase
    match took for a request is not an escape; a comment the old detection saw followed by
    a commit is an escape, or a follow-up when the comment was an approval.
    """
    evidence = row.get("evidence")
    if (
        "classifier" in row
        and not isinstance(evidence, list)
        and str(row.get("classification") or "") in _ESCAPE_RANK
    ):
        # Decided by this version from facts the row does not hold, such as a formal
        # request for changes with no text.
        return str(row["classification"]), str(row.get("rule") or "")
    if isinstance(evidence, list) and "classifier" in row:
        # Saved by this version. An empty list means nobody but workers wrote anything.
        classification, rule = classify_escape_evidence(evidence)
        if classification != "none":
            return classification, rule
        approved = any(e.get("approval") for e in evidence)
        return "not_escape", "approval" if approved else "no_feedback_led_to_work"
    human = [
        str(c.get("body") or "")
        for c in (row.get("reviewer_comments") or [])
        if isinstance(c, dict) and not _is_worker_comment(str(c.get("body") or ""))
    ]
    if not human:
        return "not_escape", "worker_comment_only"
    detection = str(row.get("detection") or "")
    had_commit = "comment_then_commit" in detection
    approvals = [b for b in human if _is_approval_text(b)]
    feedback = [b for b in human if not _is_approval_text(b)]
    if not detection and not row.get("auto_detected"):
        # Written by `record-escape` at merge time, which looked for a review that asked
        # for changes after the adversarial approval.
        if feedback:
            return "escape", "recorded_changes_requested"
        return "not_escape", "approval"
    if feedback and had_commit:
        return "escape", "comment_then_commit"
    if approvals and had_commit:
        return "follow_up", "commit_after_approval"
    if approvals:
        return "not_escape", "approval"
    return "not_escape", "no_feedback_led_to_work"


def _int_or_zero(value: Any) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return 0


def read_merged_prs(repo_root: Path) -> tuple[set[int], set[int]]:
    """Merged work in the transition records, archived ones included.

    Returns (merged pull request numbers, tickets merged with no pull request on record).
    A ticket that has a merge row with a pull request and one without counts once.
    """
    prs, issues_only, _, _ = read_merge_records(repo_root)
    return prs, issues_only


def read_merge_records(
    repo_root: Path,
) -> tuple[set[int], set[int], dict[int, int], dict[int, datetime]]:
    """What the transition records say about merges and hand-overs.

    Returns (merged pull requests, tickets merged with no pull request on record, the
    ticket of each merged pull request, the first TAKEOVER time of each pull request).
    The first TAKEOVER is when the pipeline first handed the pull request to people: human
    feedback before it is not an escape, because nothing had been handed over yet.
    """
    prs: set[int] = set()
    issue_of: dict[int, int] = {}
    first_takeover: dict[int, datetime] = {}
    issues_with_pr: set[int] = set()
    issues_only: set[int] = set()
    rt_dir = (repo_root / DEFAULT_RUNTIME_REL).resolve()
    for fname in ("archive.jsonl", "transitions.jsonl"):
        fpath = rt_dir / fname
        if not fpath.is_file():
            continue
        for ln in fpath.read_text(encoding="utf-8", errors="replace").splitlines():
            if not ln.strip():
                continue
            try:
                row = json.loads(ln)
            except json.JSONDecodeError:
                continue
            event = str(row.get("event") or "").upper() if isinstance(row, dict) else ""
            if event not in ("MERGED", "TAKEOVER"):
                continue
            if fname == "archive.jsonl" and str(
                row.get("archive_kind") or row.get("record_type") or ""
            ) not in ("transition", ""):
                continue
            pr_num, issue_num = _int_or_zero(row.get("pr")), _int_or_zero(row.get("issue"))
            if event == "TAKEOVER":
                when = parse_iso_timestamp(row.get("ts")) if row.get("ts") else None
                if (
                    pr_num > 0
                    and when
                    and (pr_num not in first_takeover or when < first_takeover[pr_num])
                ):
                    first_takeover[pr_num] = when
                continue
            if pr_num > 0:
                prs.add(pr_num)
                if issue_num > 0:
                    issues_with_pr.add(issue_num)
                    issue_of.setdefault(pr_num, issue_num)
            elif issue_num > 0:
                issues_only.add(issue_num)
    return prs, issues_only - issues_with_pr, issue_of, first_takeover


def reclassify_escapes(
    repo_root: Path,
    cfg: dict[str, Any],
    remote: RemoteRepoInfo,
    gh_cli: str,
    escapes_path: Path,
    *,
    dry_run: bool,
    offline: bool,
    all_merged: bool = False,
    leave_unhandled: bool = False,
) -> dict[str, Any]:
    """Re-check every stored escape record against the current rules.

    With `all_merged` it also reads every merged pull request on record that has no stored
    record, and adds one for each escape or follow-up it finds. Those records are marked as
    found by the sweep and, unless `leave_unhandled` is set, as already handled, so that old
    pull requests are not handed out for distilling.

    Each pull request is read again from the code host unless `offline` is set or it cannot
    be read; then the record is decided from what it holds. No line of the file is ever
    removed: a record that is not an escape stays, classified as such, so it can be audited;
    a line that cannot be read is kept as it is. Before a save the file is copied to
    `<name>.before-reclassify.bak`.
    """
    bot_logins = {str(x) for x in (cfg.get("bot_logins") or [])}
    owner_login = str(cfg.get("owner_login") or "").strip()
    merged_prs, merged_issues, issue_of_pr, first_takeover = read_merge_records(repo_root)
    agent_approvals = read_agent_approvals(repo_root)
    shared_setting = workers_share_owner_login_setting(cfg)

    def classify_from_facts(pr_num: int, facts: dict[str, Any]) -> dict[str, Any]:
        return detect_post_ready_human_feedback(
            facts["pr"],
            author_login=facts["author_login"],
            owner_login=owner_login,
            bot_logins=bot_logins,
            # Ready means the pipeline's first hand-over when it is on record, else the
            # code host's own Ready time.
            ready_at=first_takeover.get(pr_num) or facts["ready_at"],
            head_committed_at=None,
            head_is_merge_sync=False,
            commits=facts["commits"],
            merged_at=facts["merged_at"],
            workers_share_owner_login=shared_setting,
        )

    report: dict[str, Any] = {
        "dry_run": dry_run,
        "changed": 0,
        "unreadable_lines": 0,
        "records": [],
    }
    missing_prs: set[int] = set()
    reading = {"failed_in_a_row": 0, "gave_up": False}

    def read_pr(pr_num: int) -> dict[str, Any] | None:
        """One pull request's facts; None when it could not be read or is gone."""
        if reading["gave_up"]:
            return None
        facts = fetch_pr_escape_facts(remote, gh_cli, pr_num)
        if facts is None:
            reading["failed_in_a_row"] += 1
            reading["gave_up"] = reading["failed_in_a_row"] >= ESCAPE_GIVE_UP_AFTER
            return None
        reading["failed_in_a_row"] = 0
        if facts.get("missing"):
            missing_prs.add(pr_num)
            return None
        return facts

    def is_mine(row: dict[str, Any]) -> bool:
        return not (
            remote.repo_slug and row.get("repo_slug") and row.get("repo_slug") != remote.repo_slug
        )

    def parse(line: str) -> dict[str, Any] | None:
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            return None
        return obj if isinstance(obj, dict) else None

    # First pass, without the file lock: read the records and the pull requests.
    # Decisions are kept per line of the file, so two rows for one pull request are each
    # decided on their own, and a row another writer changes meanwhile is left to it.
    decisions: dict[str, dict[str, Any]] = {}
    lines = escapes_path.read_text(encoding="utf-8").splitlines() if escapes_path.is_file() else []
    by_class: dict[str, set[str]] = {"escape": set(), "follow_up": set(), "not_escape": set()}
    escapes_merged: set[str] = set()
    unread_stored: list[int] = []
    for line in lines:
        if not line.strip():
            continue
        row = parse(line)
        if row is None:
            report["unreadable_lines"] += 1
            continue
        if not is_mine(row):
            continue
        pr_num = _int_or_zero(row.get("pr"))
        before = str(row.get("classification") or "") or "unclassified"
        before_rule = str(row.get("rule") or "")
        facts = None if offline or pr_num <= 0 else read_pr(pr_num)
        if facts is None and not offline and pr_num > 0 and pr_num not in missing_prs:
            unread_stored.append(pr_num)
        evidence: list[dict[str, Any]] | None = None
        extras: dict[str, Any] | None = None
        if facts is not None:
            res = classify_from_facts(pr_num, facts)
            evidence = res["evidence"]
            extras = escape_record_extras(res, agent_approvals.get(pr_num))
            after, rule = res["classification"], res["rule"]
            if after == "none":
                approved = any(e.get("approval") for e in evidence)
                after = "not_escape"
                rule = "approval" if approved else "no_feedback_led_to_work"
            basis = "pull request"
        else:
            after, rule = classify_stored_escape(row)
            basis = "stored record"
        changed = (before, before_rule) != (after, rule)
        evidence_changed = evidence is not None and (
            row.get("evidence") != evidence
            or {k: row[k] for k in ESCAPE_RECORD_EXTRAS if k in row} != extras
        )
        pr_key = str(row.get("pr"))
        decisions[line] = {
            "after": after,
            "rule": rule,
            "basis": basis,
            "changed": changed,
            "evidence": evidence if (changed or evidence_changed) else None,
            "extras": extras if (changed or evidence_changed) else None,
            "touch": changed or evidence_changed,
        }
        report["changed"] += int(changed)
        by_class[after].add(pr_key)
        if after == "escape" and (
            pr_num in merged_prs or _int_or_zero(row.get("issue")) in merged_issues
        ):
            escapes_merged.add(pr_key)
        report["records"].append(
            {
                "pr": row.get("pr") if pr_num <= 0 else pr_num,
                "before": before,
                "after": after,
                "rule": rule,
                "basis": basis,
                "changed": changed,
            }
        )

    # The sweep: merged pull requests on record that have no stored record at all.
    additions: list[dict[str, Any]] = []
    report["added"] = []
    if all_merged:
        known = {
            _int_or_zero(parse(ln).get("pr"))
            for ln in lines
            if ln.strip() and parse(ln) and is_mine(parse(ln))
        }
        sweep_now = _utc_now().strftime("%Y-%m-%dT%H:%M:%SZ")
        unreadable_prs: list[int] = []
        for pr_num in sorted(merged_prs - known):
            facts = read_pr(pr_num)
            if facts is None:
                if pr_num not in missing_prs:
                    unreadable_prs.append(pr_num)
                continue
            res = classify_from_facts(pr_num, facts)
            if res["classification"] == "none":
                continue
            record: dict[str, Any] = {
                "ts": sweep_now,
                "updated_at": sweep_now,
                "repo_slug": remote.repo_slug,
                "pr": pr_num,
                "issue": issue_of_pr.get(pr_num),
                "title": str(facts.get("title") or ""),
                "area": "unscoped",
                "dev_model": "",
                "adv_model": "",
                "human_reviewers": res["reviewers"],
                "adv_lgtm_oid": "",
                "merged_head_oid": str(facts.get("head_oid") or ""),
                "reviewer_comments": res["comments"],
                "fix_files": [],
                "distilled": not leave_unhandled,
                "auto_detected": True,
                "detection": res["rule"],
                "classification": res["classification"],
                "rule": res["rule"],
                "classifier": ESCAPE_CLASSIFIER_VERSION,
                "evidence": res["evidence"],
                "classified_at": sweep_now,
                "classified_from": "pull request",
                "found_by": "sweep",
                # From 0.5.1 on. A record of a sweep by 0.5.0 has no such key, and is how
                # the board knows a project that 0.5.0 swept; a sweep by this version is
                # known by the file it writes when it finishes.
                "sweep_classifier": ESCAPE_CLASSIFIER_VERSION,
                **escape_record_extras(res, agent_approvals.get(pr_num)),
            }
            if not leave_unhandled:
                record["distilled_at"] = sweep_now
            additions.append(record)
            by_class[res["classification"]].add(str(pr_num))
            if res["classification"] == "escape":
                escapes_merged.add(str(pr_num))
            report["added"].append(
                {"pr": pr_num, "after": res["classification"], "rule": res["rule"]}
            )
        report["unreadable_prs"] = sorted({*unread_stored, *unreadable_prs})
    else:
        report["unreadable_prs"] = sorted(set(unread_stored))
    report["missing_prs"] = sorted(missing_prs)
    report["gave_up"] = bool(reading["gave_up"])

    # Second pass, under the lock: apply the decisions to the file as it is now. Only the
    # changed rows are rewritten; every other line keeps its bytes. Records the sweep found
    # go at the end, unless a record for that pull request has appeared meanwhile.
    if not dry_run and (additions or any(d["touch"] for d in decisions.values())):
        if not escapes_path.exists():
            escapes_path.parent.mkdir(parents=True, exist_ok=True)
            escapes_path.touch()
        now_iso = _utc_now().strftime("%Y-%m-%dT%H:%M:%SZ")
        with escapes_path.open("r+", encoding="utf-8") as fh:
            fcntl.flock(fh.fileno(), fcntl.LOCK_EX)
            try:
                current = fh.read()
                # Every save keeps the file as it was, under a name of its own.
                stamp = _utc_now().strftime("%Y%m%dT%H%M%SZ")
                backup = escapes_path.with_name(
                    f"{escapes_path.name}.before-reclassify.{stamp}.bak"
                )
                serial = 1
                while backup.exists():
                    serial += 1
                    backup = escapes_path.with_name(
                        f"{escapes_path.name}.before-reclassify.{stamp}-{serial}.bak"
                    )
                backup.write_text(current, encoding="utf-8")
                report["backup"] = str(backup)
                out_lines: list[str] = []
                for line in current.splitlines():
                    row = parse(line) if line.strip() else None
                    decision = decisions.get(line) if row is not None and is_mine(row) else None
                    if row is None or decision is None or not decision["touch"]:
                        out_lines.append(line)
                        continue
                    if decision["changed"]:
                        row["classification"] = decision["after"]
                        row["rule"] = decision["rule"]
                        row["classified_at"] = now_iso
                        row["classified_from"] = decision["basis"]
                    row["classifier"] = ESCAPE_CLASSIFIER_VERSION
                    if decision["evidence"] is not None:
                        row["evidence"] = decision["evidence"]
                    if decision["extras"] is not None:
                        # What the pull request shows now replaces what was kept before.
                        for key in ESCAPE_RECORD_EXTRAS:
                            row.pop(key, None)
                        row.update(decision["extras"])
                    out_lines.append(json.dumps(row))
                present = {
                    _int_or_zero(r.get("pr")) for r in map(parse, out_lines) if r and is_mine(r)
                }
                for record in additions:
                    if record["pr"] not in present:
                        out_lines.append(json.dumps(record))
                text = "".join(f"{ln}\n" for ln in out_lines)
                fh.seek(0)
                fh.write(text)
                fh.truncate()
                fh.flush()
                os.fsync(fh.fileno())
            finally:
                fcntl.flock(fh.fileno(), fcntl.LOCK_UN)

    merged_total = len(merged_prs) + len(merged_issues)
    report["rate"] = {
        "escapes": len(escapes_merged),
        "escapes_not_merged": len(by_class["escape"] - escapes_merged),
        "follow_ups": len(by_class["follow_up"]),
        "not_escapes": len(by_class["not_escape"]),
        "merged_prs": merged_total,
        "rate_pct": round(100 * len(escapes_merged) / merged_total) if merged_total else 0,
    }
    # A sweep that read every merged pull request on record is noted in a file of its own,
    # also when it found nothing to add. Until then the Scorecard shows no escape rate: a
    # project that was never swept has no records, and that is not the same as no escapes.
    report["sweep_recorded"] = False
    if all_merged and not dry_run and not report["unreadable_prs"] and not report["gave_up"]:
        write_escape_sweep_file(
            escapes_path.with_name(ESCAPE_SWEEP_FILE), remote.repo_slug, merged_total
        )
        report["sweep_recorded"] = True
    return report


def write_escape_sweep_file(
    marker: Path, repo_slug: str, merged_total: int, *, written_by: str = ""
) -> None:
    """Note that every merged pull request on record has been looked at for escapes."""
    marker.parent.mkdir(parents=True, exist_ok=True)
    note: dict[str, Any] = {
        "swept_at": _utc_now().strftime("%Y-%m-%dT%H:%M:%SZ"),
        "repo_slug": repo_slug,
        "merged_prs": merged_total,
        "classifier": ESCAPE_CLASSIFIER_VERSION,
    }
    if written_by:
        note["written_by"] = written_by
    tmp = marker.with_name(f".{marker.name}.tmp.{os.getpid()}")
    tmp.write_text(json.dumps(note, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, marker)


def project_has_no_merges_on_record(repo_root: Path) -> bool:
    """True when nothing in the project's runtime folder records a merge.

    Looks at the transition records, live and archived, and at the board history. A file
    that is there but cannot be read, or that holds a line that cannot be read, is not
    taken for "no merges": the answer is then False.
    """
    rt_dir = (repo_root / DEFAULT_RUNTIME_REL).resolve()
    for name in ("archive.jsonl", "transitions.jsonl", "board_ledger.jsonl"):
        fpath = rt_dir / name
        if not fpath.exists():
            continue
        if not fpath.is_file():
            return False
        try:
            text = fpath.read_text(encoding="utf-8", errors="replace")
        except OSError:
            return False
        for ln in text.splitlines():
            try:
                row = json.loads(ln) if ln.strip() else None
            except json.JSONDecodeError:
                # A line that cannot be read may be a merge.
                return False
            if name != "board_ledger.jsonl" or not isinstance(row, dict):
                continue
            if row.get("merged") or _int_or_zero(row.get("gate")) == 6:
                return False
    merged_prs, merged_issues, _, _ = read_merge_records(repo_root)
    return not merged_prs and not merged_issues


# Written beside human_escapes.jsonl by a finished `escapes --reclassify --all-merged`.
ESCAPE_SWEEP_FILE = "escape_sweep.json"


def cmd_escapes(args: argparse.Namespace) -> int:
    repo_root, cfg, remote, gh_cli, _ = _runtime_context(args)
    escapes_path = _escapes_file_path(repo_root, args.escapes_file, ensure_dir=False)

    if (
        args.dry_run or args.offline or args.all_merged or args.leave_unhandled
    ) and not args.reclassify:
        raise SystemExit(
            "escapes: --dry-run, --offline, --all-merged and --leave-unhandled are only "
            "for use with --reclassify"
        )
    if args.leave_unhandled and not args.all_merged:
        raise SystemExit("escapes: --leave-unhandled is only for use with --all-merged")
    if args.all_merged and args.offline:
        raise SystemExit(
            "escapes: --all-merged reads pull requests from the code host and cannot run --offline"
        )
    if args.reclassify and (
        args.mark_distilled is not None or args.set_cause is not None or args.cause
    ):
        raise SystemExit(
            "escapes: --reclassify cannot be combined with --mark-distilled, --set-cause or --cause"
        )
    if args.mark_distilled is not None and args.set_cause is not None:
        raise SystemExit(
            "escapes: give --mark-distilled or --set-cause, not both "
            "(--mark-distilled takes --cause too)"
        )
    for flag, value in (("--mark-distilled", args.mark_distilled), ("--set-cause", args.set_cause)):
        if value is not None and int(value) <= 0:
            raise SystemExit(f"escapes: {flag} needs a pull request number above 0")
    if getattr(args, "reclassify", False):
        report = reclassify_escapes(
            repo_root,
            cfg,
            remote,
            gh_cli,
            escapes_path,
            dry_run=bool(args.dry_run),
            offline=bool(args.offline),
            all_merged=bool(args.all_merged),
            leave_unhandled=bool(args.leave_unhandled),
        )
        # A real run that could not read every pull request has saved what it could. It
        # ends with a failure code so that the caller runs it again to finish the job.
        unfinished = bool(report.get("unreadable_prs")) and not report["dry_run"]
        if args.json:
            print(json.dumps(report, indent=2))
            return 3 if unfinished else 0
        for rec in report["records"]:
            if rec["changed"]:
                print(
                    f"PR #{rec['pr']}: {rec['before']} -> {rec['after']} ({rec['rule']})"
                    f" [from the {rec['basis']}]"
                )
            else:
                print(f"PR #{rec['pr']}: {rec['after']} ({rec['rule']}), unchanged")
        # A dry run saves nothing, so it says what would be added and what would change.
        dry = bool(report["dry_run"])
        for rec in report.get("added") or []:
            lead = "Would be added by the sweep" if dry else "Added by the sweep"
            print(f"{lead}: PR #{rec['pr']}: {rec['after']} ({rec['rule']})")
        if report.get("added"):
            how = "left to be handled" if args.leave_unhandled else "marked as already handled"
            count = len(report["added"])
            noun = "record" if count == 1 else "records"
            verb = "would be added" if dry else "added"
            print(f"{count} {noun} {verb} by the sweep and {how}.")
        if report.get("unreadable_prs"):
            print(
                "Could not be read from the code host: "
                + ", ".join(f"#{n}" for n in report["unreadable_prs"])
                + ". They were not swept; a stored record among them was judged from what it holds."
            )
            if report.get("gave_up"):
                print(
                    f"The code host did not answer for {ESCAPE_GIVE_UP_AFTER} pull requests in "
                    "a row, so reading stopped there and the rest were not asked for."
                )
            if unfinished:
                print(
                    "What could be classified was saved. Run the command again to finish: "
                    "each run only adds or re-checks what is missing."
                )
        if report.get("missing_prs"):
            print(
                "No longer on the code host: "
                + ", ".join(f"#{n}" for n in report["missing_prs"])
                + ". Nothing to sweep there; a stored record among them was judged "
                "from what it holds."
            )
        rate = report["rate"]
        stored = len(report["records"])
        noun = "stored record" if stored == 1 else "stored records"
        if dry:
            print(
                f"{report['changed']} of {stored} {noun} would change (dry run: nothing was saved)."
            )
        else:
            print(f"{report['changed']} of {stored} {noun} changed.")
        if report.get("sweep_recorded"):
            print(
                "Every merged pull request on record has been swept, so the Scorecard now "
                "shows the escape rate."
            )
        if report.get("backup"):
            print(f"The file as it was before this save is kept as {report['backup']}")
        if report["unreadable_lines"]:
            print(
                f"{report['unreadable_lines']} lines could not be read and were left as they are."
            )
        if rate["merged_prs"]:
            print(
                f"Human escapes: {rate['escapes']} of {rate['merged_prs']} merged PRs "
                f"({rate['rate_pct']}%)"
            )
        else:
            print(f"Human escapes: {rate['escapes']} (no merged PRs on record, so no rate)")
        if rate["escapes_not_merged"]:
            one = rate["escapes_not_merged"] == 1
            print(
                f"{rate['escapes_not_merged']} more on "
                f"{'a pull request' if one else 'pull requests'} with no merge on record "
                "(not in the rate)."
            )
        print(
            f"Follow-ups after an approval: {rate['follow_ups']} (not in the rate). "
            f"Not escapes: {rate['not_escapes']}."
        )
        return 3 if unfinished else 0

    if args.cause and args.mark_distilled is None and args.set_cause is None:
        raise SystemExit("escapes: --cause is for use with --mark-distilled or --set-cause")
    if args.set_cause is not None and not args.cause:
        raise SystemExit("escapes: --set-cause needs --cause code or --cause process")
    if args.mark_distilled is not None or args.set_cause is not None:
        marking = args.mark_distilled is not None
        target_pr = int(args.mark_distilled if marking else args.set_cause)
        if not escapes_path.is_file():
            payload = {"updated": False, "pr": target_pr, "escape": None}
            if args.json:
                print(json.dumps(payload, indent=2))
            else:
                print(f"No human_escapes.jsonl found for PR #{target_pr}.")
            return 0

        matched: dict[str, Any] | None = None
        now_iso = _utc_now().strftime("%Y-%m-%dT%H:%M:%SZ")
        with escapes_path.open("r+", encoding="utf-8") as fh:
            fcntl.flock(fh.fileno(), fcntl.LOCK_EX)
            try:
                # Only the matching record is rewritten; every other line, readable or
                # not, is written back as it was.
                out_lines: list[str] = []
                for ln in fh.read().splitlines():
                    try:
                        obj = json.loads(ln) if ln.strip() else None
                    except json.JSONDecodeError:
                        obj = None
                    same_repo = isinstance(obj, dict) and (
                        not remote.repo_slug
                        or not obj.get("repo_slug")
                        or obj.get("repo_slug") == remote.repo_slug
                    )
                    if (
                        isinstance(obj, dict)
                        and same_repo
                        and _int_or_zero(obj.get("pr")) == target_pr
                    ):
                        if marking:
                            obj["distilled"] = True
                            obj["distilled_at"] = now_iso
                        if args.cause:
                            # Whether the escape was about the code or about the process
                            # (wrong base branch, a stacked pull request, a merge conflict).
                            obj["cause"] = args.cause
                        matched = obj
                        out_lines.append(json.dumps(obj))
                    else:
                        out_lines.append(ln)
                if matched is not None:
                    fh.seek(0)
                    fh.truncate()
                    fh.write("".join(f"{ln}\n" for ln in out_lines))
                    fh.flush()
            finally:
                fcntl.flock(fh.fileno(), fcntl.LOCK_UN)

        payload = {"updated": matched is not None, "pr": target_pr, "escape": matched}
        if args.json:
            print(json.dumps(payload, indent=2))
        elif matched is not None and marking:
            cause_note = f" Cause: {args.cause}." if args.cause else ""
            print(f"Marked human escape on PR #{target_pr} as distilled.{cause_note}")
        elif matched is not None:
            print(f"Set the cause of the human escape on PR #{target_pr} to {args.cause}.")
        else:
            print(f"No captured escape found for PR #{target_pr}.")
        return 0

    rows_out: list[dict[str, Any]] = []
    if escapes_path.is_file():
        for ln in escapes_path.read_text(encoding="utf-8").splitlines():
            if not ln.strip():
                continue
            try:
                obj = json.loads(ln)
            except json.JSONDecodeError:
                continue
            if (
                remote.repo_slug
                and obj.get("repo_slug")
                and obj.get("repo_slug") != remote.repo_slug
            ):
                continue
            if args.undistilled and obj.get("distilled"):
                continue
            rows_out.append(obj)

    if args.json:
        print(json.dumps(rows_out, indent=2))
    elif not rows_out:
        print("No matching human review escapes.")
    else:
        for r in rows_out:
            status = "distilled" if r.get("distilled") else "UNDISTILLED"
            print(
                f"PR #{r.get('pr')} (#{r.get('issue') or '-'}, {r.get('area') or 'unscoped'}) "
                f"[{r.get('classification') or 'not re-checked'}] "
                f"{'cause=' + str(r.get('cause')) + ' ' if r.get('cause') else ''}"
                f"[{status}] reviewers={r.get('human_reviewers', [])} "
                f"files={r.get('fix_files', [])}"
            )
    return 0


CI_FAILURE_CATEGORIES: tuple[str, ...] = (
    "TRANSIENT_INFRA",
    "LOCAL_CI_GAP",
    "REPEATABLE_PITFALL",
    "UNRELATED_REPO_BUG",
)
CI_RESOLUTION_KINDS: tuple[str, ...] = ("pitfall", "gate_check", "issue", "transient")

_TRANSIENT_CI_LOG_RE = re.compile(
    r"(?:ETIMEDOUT|ECONNRESET|EAI_AGAIN|502 Bad Gateway|503 Service Unavailable"
    r"|TLS handshake timeout|runner lost communication|Connection timed out"
    r"|Temporary failure in name resolution)",
    re.IGNORECASE,
)
_LOCAL_GAP_CI_RE = re.compile(
    r"(?:gitleaks|leaks found|secret scan|hygiene|ruff|mypy|typecheck|eslint"
    r"|hadolint|terraform\s+(?:fmt|validate)|catalog\s+validate|verify-views|semgrep)",
    re.IGNORECASE,
)
_FAILED_TEST_ID_RE = re.compile(r"\bFAILED\s+([^\s:]+\.(?:py|ts|tsx|js|mjs))(?:::([A-Za-z0-9_]+))?")


def _gate_receipts_file_path(repo_root: Path, *, ensure_dir: bool = True) -> Path:
    if ensure_dir:
        return _runtime_dir_path(repo_root) / "gate_receipts.jsonl"
    return (repo_root / DEFAULT_RUNTIME_REL / "gate_receipts.jsonl").resolve()


def _read_gate_receipt_map(repo_root: Path) -> dict[str, dict[str, Any]]:
    p = _gate_receipts_file_path(repo_root, ensure_dir=False)
    if not p.exists():
        return {}
    by_oid: dict[str, dict[str, Any]] = {}
    for ln in p.read_text(encoding="utf-8", errors="replace").splitlines():
        if not ln.strip():
            continue
        try:
            row = json.loads(ln)
        except json.JSONDecodeError:
            continue
        oid = str(row.get("head_oid") or "").strip()
        if row.get("passed") is True and oid:
            raw_files = row.get("changed_files")
            changed_files = [str(f) for f in raw_files if f] if isinstance(raw_files, list) else []
            raw_issue = row.get("issue")
            issue_num = int(raw_issue) if str(raw_issue or "").isdigit() else None
            by_oid[oid] = {
                "passed": True,
                "ts": str(row.get("ts") or ""),
                "issue": issue_num,
                "duration_seconds": round(float(row.get("duration_seconds") or 0.0), 2),
                "gate_cmd_seconds": round(float(row.get("gate_cmd_seconds") or 0.0), 2),
                "path_gates_seconds": round(float(row.get("path_gates_seconds") or 0.0), 2),
                "scoped_gate_pattern": row.get("scoped_gate_pattern"),
                "changed_files": changed_files,
            }
    return by_oid


def _read_verified_gate_shas(repo_root: Path) -> set[str]:
    return set(_read_gate_receipt_map(repo_root).keys())


def _is_worktree_clean_for_receipt(target_wt: Path) -> bool:
    st = subprocess.run(
        ["git", "-C", str(target_wt), "status", "--porcelain"],
        capture_output=True,
        text=True,
    )
    if st.returncode != 0:
        return False
    for ln in st.stdout.splitlines():
        if len(ln) < 4:
            continue
        raw_path = ln[3:].strip()
        candidates = [p.strip().strip('"') for p in raw_path.split(" -> ")]
        for cand in candidates:
            norm = cand.rstrip("/")
            if (
                norm
                and norm != ".agents/coordinator"
                and not norm.startswith(".agents/coordinator/")
            ):
                return False
    return True


def _ci_failures_file_path(
    repo_root: Path, explicit_path: str | None = None, *, ensure_dir: bool = True
) -> Path:
    if explicit_path:
        p = Path(explicit_path).expanduser().resolve()
        if ensure_dir:
            p.parent.mkdir(parents=True, exist_ok=True)
        return p
    if ensure_dir:
        return _runtime_dir_path(repo_root) / "ci_failures.jsonl"
    return (repo_root / DEFAULT_RUNTIME_REL / "ci_failures.jsonl").resolve()


def _read_existing_ci_failure_ids(repo_root: Path, repo_slug: str) -> set[str]:
    ci_path = _ci_failures_file_path(repo_root, None, ensure_dir=False)
    if not ci_path.exists():
        return set()
    seen: set[str] = set()
    for ln in ci_path.read_text(encoding="utf-8", errors="replace").splitlines():
        if not ln.strip():
            continue
        try:
            row = json.loads(ln)
        except json.JSONDecodeError:
            continue
        if repo_slug and row.get("repo_slug") and row.get("repo_slug") != repo_slug:
            continue
        rid = str(row.get("id") or "").strip()
        if rid:
            seen.add(rid)
    return seen


def _is_failing_deduped_check_context(chk: dict[str, Any]) -> bool:
    kind, _ = _check_context_kind_and_name(chk)
    if (
        kind == "CheckRun"
        and "status" in chk
        and str(chk.get("status") or "").upper() != "COMPLETED"
    ):
        return False
    concl = str(chk.get("conclusion") or chk.get("state") or "").upper()
    return concl in {"FAILURE", "TIMED_OUT", "STARTUP_FAILURE", "ERROR"}


def _fetch_pr_ci_failure_details(
    remote: RemoteRepoInfo, pr_num: int, *, gh_cli: str
) -> tuple[dict[str, Any], dict[str, str]]:
    pr_raw = subprocess.run(
        [
            gh_cli,
            "pr",
            "view",
            str(pr_num),
            "-R",
            remote.gh_repo_arg,
            "--json",
            "number,title,headRefName,headRefOid,statusCheckRollup,files,labels",
        ],
        capture_output=True,
        text=True,
        check=True,
    ).stdout
    node = json.loads(pr_raw)
    logs_by_check: dict[str, str] = {}
    seen_runs: dict[str, str] = {}
    for chk in deduplicate_check_contexts(node.get("statusCheckRollup") or []):
        if not _is_failing_deduped_check_context(chk):
            continue
        name = str(chk.get("name") or chk.get("context") or "ci-check")
        url = str(chk.get("detailsUrl") or chk.get("targetUrl") or "")
        run_match = re.search(r"/actions/runs/(\d+)", url)
        if not run_match:
            continue
        run_id = run_match.group(1)
        if run_id not in seen_runs:
            log_proc = subprocess.run(
                [gh_cli, "run", "view", run_id, "-R", remote.gh_repo_arg, "--log-failed"],
                capture_output=True,
                text=True,
                timeout=25,
            )
            tail_lines = (log_proc.stdout or "").splitlines()[-45:]
            seen_runs[run_id] = "\n".join(tail_lines)
        logs_by_check[name] = seen_runs[run_id]
    return node, logs_by_check


def _normalize_ci_signature(check_name: str, workflow_name: str, log_snippet: str) -> str:
    combined = f"{check_name}\n{log_snippet}"
    if re.search(r"gitleaks|leaks found", combined, re.IGNORECASE):
        return "secret-scan:gitleaks"
    t_match = _FAILED_TEST_ID_RE.search(log_snippet)
    if t_match:
        t_file = t_match.group(1)
        t_fn = t_match.group(2) or ""
        return f"test:{t_file}::{t_fn}" if t_fn else f"test:{t_file}"
    tr_match = _TRANSIENT_CI_LOG_RE.search(log_snippet)
    if tr_match:
        tok = re.sub(r"[^a-z0-9]+", "-", tr_match.group(0).lower()).strip("-")
        return f"infra:{tok}"
    wf_slug = re.sub(r"[^a-z0-9]+", "-", (workflow_name or "ci").lower()).strip("-")
    chk_slug = re.sub(r"\(\d+\)$", "", check_name.strip())
    chk_slug = re.sub(r"[^a-z0-9]+", "-", chk_slug.lower()).strip("-")
    return f"{wf_slug}:{chk_slug}"


def _classify_ci_failure(
    *,
    check_name: str,
    log_snippet: str,
    changed_files: list[str],
    prior_occurrences: int,
    explicit_category: str = "",
) -> tuple[str, str]:
    if explicit_category and explicit_category in CI_FAILURE_CATEGORIES:
        cat = explicit_category
    else:
        combined = f"{check_name}\n{log_snippet}"
        t_match = _FAILED_TEST_ID_RE.search(log_snippet)
        if _TRANSIENT_CI_LOG_RE.search(log_snippet):
            cat = "UNRELATED_REPO_BUG" if prior_occurrences >= 1 else "TRANSIENT_INFRA"
        elif _LOCAL_GAP_CI_RE.search(combined):
            cat = "LOCAL_CI_GAP"
        elif t_match:
            fail_path = t_match.group(1)
            fail_stem = Path(fail_path).stem.removeprefix("test_")
            touches_related = any(
                fail_path == cf or (fail_stem and fail_stem in Path(cf).stem)
                for cf in changed_files
            )
            cat = "REPEATABLE_PITFALL" if touches_related else "UNRELATED_REPO_BUG"
        elif prior_occurrences >= 1:
            cat = "UNRELATED_REPO_BUG"
        else:
            cat = "REPEATABLE_PITFALL"

    action_map = {
        "TRANSIENT_INFRA": "RERUN_ONCE",
        "LOCAL_CI_GAP": "ADD_GATE_OR_PITFALL",
        "REPEATABLE_PITFALL": "ADD_PITFALL",
        "UNRELATED_REPO_BUG": "FILE_ISSUE",
    }
    return cat, action_map[cat]


def _ingest_pr_ci_failures(
    repo_root: Path,
    remote: RemoteRepoInfo,
    pr_num: int,
    *,
    gh_cli: str,
    issue_num: int | None = None,
    explicit_category: str = "",
    ci_file: str | None = None,
) -> dict[str, Any]:
    pr_node, logs_by_check = _fetch_pr_ci_failure_details(remote, pr_num, gh_cli=gh_cli)
    head_oid = str(pr_node.get("headRefOid") or "")
    head_short = head_oid[:7]
    branch = str(pr_node.get("headRefName") or "")
    changed_files = [str(f.get("path")) for f in (pr_node.get("files") or []) if f.get("path")]
    labels = [str(lb.get("name")) for lb in (pr_node.get("labels") or []) if lb.get("name")]
    area_label = next((lb for lb in labels if lb.startswith("area:")), "area:global")

    resolved_issue = issue_num
    if resolved_issue is None:
        m_br = re.search(r"(?:^|/|-)(?P<num>\d+)(?:-|$)", branch)
        if m_br:
            resolved_issue = int(m_br.group("num"))

    failing_checks = [
        chk
        for chk in deduplicate_check_contexts(pr_node.get("statusCheckRollup") or [])
        if _is_failing_deduped_check_context(chk)
    ]

    ci_path = _ci_failures_file_path(repo_root, ci_file, ensure_dir=True)
    now_iso = _utc_now().strftime("%Y-%m-%dT%H:%M:%SZ")
    explicit_cat = str(explicit_category or "").upper()
    if explicit_cat == "AUTO":
        explicit_cat = ""

    recorded: list[dict[str, Any]] = []
    newly_added = 0

    with ci_path.open("a+", encoding="utf-8") as fh:
        fcntl.flock(fh.fileno(), fcntl.LOCK_EX)
        try:
            fh.seek(0)
            existing: list[dict[str, Any]] = []
            for ln in fh:
                if ln.strip():
                    try:
                        existing.append(json.loads(ln))
                    except json.JSONDecodeError:
                        continue

            for chk in failing_checks:
                chk_name = str(chk.get("name") or chk.get("context") or "ci-check")
                wf_name = str(chk.get("workflowName") or "ci")
                url = str(chk.get("detailsUrl") or chk.get("targetUrl") or "")
                chk_id_slug = re.sub(r"[^a-z0-9]+", "-", chk_name.lower()).strip("-")
                dedup_id = f"{pr_num}:{head_short}:{chk_id_slug}"

                dup = next(
                    (
                        row
                        for row in existing
                        if (not remote.repo_slug or row.get("repo_slug") == remote.repo_slug)
                        and row.get("id") == dedup_id
                    ),
                    None,
                )
                if dup is not None:
                    recorded.append(dup)
                    continue

                raw_log = logs_by_check.get(chk_name, "")
                clean_snip = "\n".join(raw_log.strip().splitlines()[-8:])[:600]
                sig = _normalize_ci_signature(chk_name, wf_name, raw_log)
                prior_count = sum(
                    1
                    for row in existing
                    if (not remote.repo_slug or row.get("repo_slug") == remote.repo_slug)
                    and row.get("signature") == sig
                )
                cat, rec_action = _classify_ci_failure(
                    check_name=chk_name,
                    log_snippet=raw_log,
                    changed_files=changed_files,
                    prior_occurrences=prior_count,
                    explicit_category=explicit_cat,
                )
                occurrences = prior_count + 1
                auto_resolved = bool(cat == "TRANSIENT_INFRA" and occurrences == 1)

                entry: dict[str, Any] = {
                    "id": dedup_id,
                    "recorded_at": now_iso,
                    "repo_slug": remote.repo_slug,
                    "pr": pr_num,
                    "issue": resolved_issue,
                    "area": area_label,
                    "branch": branch,
                    "head_oid": head_short,
                    "workflow": wf_name,
                    "check_name": chk_name,
                    "details_url": url,
                    "signature": sig,
                    "occurrences": occurrences,
                    "category": cat,
                    "recommended_action": rec_action,
                    "log_snippet": clean_snip,
                    "resolved": auto_resolved,
                    "resolution_kind": "transient" if auto_resolved else None,
                    "resolution_ref": (
                        "single-occurrence transient infra" if auto_resolved else None
                    ),
                    "resolved_at": now_iso if auto_resolved else None,
                }
                existing.append(entry)
                recorded.append(entry)
                newly_added += 1

            if newly_added > 0:
                fh.seek(0)
                fh.truncate()
                for row in existing:
                    fh.write(json.dumps(row) + "\n")
                fh.flush()
        finally:
            fcntl.flock(fh.fileno(), fcntl.LOCK_UN)

    return {
        "pr": pr_num,
        "issue": resolved_issue,
        "head_oid": head_short,
        "newly_added": newly_added,
        "recorded": recorded,
    }


def cmd_record_ci_failure(args: argparse.Namespace) -> int:
    repo_root, _, remote, gh_cli, _ = _runtime_context(args)
    pr_num = int(args.pr)
    if pr_num <= 0:
        raise SystemExit("record-ci-failure requires --pr > 0")

    payload = _ingest_pr_ci_failures(
        repo_root,
        remote,
        pr_num,
        gh_cli=gh_cli,
        issue_num=int(args.issue) if args.issue else None,
        explicit_category=str(args.category or ""),
        ci_file=args.ci_file,
    )
    recorded = payload["recorded"]
    if args.json:
        print(json.dumps(payload, indent=2))
    else:
        for r in recorded:
            print(
                f"[CI {r['category']} · {r['occurrences']}x · {r['recommended_action']}] "
                f"PR #{r['pr']} ({r['check_name']}) sig={r['signature']}"
            )
    return 0


def cmd_ci_failures(args: argparse.Namespace) -> int:
    repo_root, _, remote, _, _ = _runtime_context(args)
    ci_path = _ci_failures_file_path(repo_root, args.ci_file, ensure_dir=False)

    if args.mark_resolved:
        target = str(args.mark_resolved).strip()
        res_kind = str(args.resolution_kind or "pitfall")
        res_ref = str(args.resolution_ref or "").strip()
        if not ci_path.is_file():
            payload = {"updated": False, "id": target, "record": None}
            if args.json:
                print(json.dumps(payload, indent=2))
            return 0

        matched: dict[str, Any] | None = None
        now_iso = _utc_now().strftime("%Y-%m-%dT%H:%M:%SZ")
        with ci_path.open("r+", encoding="utf-8") as fh:
            fcntl.flock(fh.fileno(), fcntl.LOCK_EX)
            try:
                rows: list[dict[str, Any]] = []
                for ln in fh:
                    if not ln.strip():
                        continue
                    try:
                        obj = json.loads(ln)
                    except json.JSONDecodeError:
                        continue
                    same_repo = (
                        not remote.repo_slug
                        or not obj.get("repo_slug")
                        or obj.get("repo_slug") == remote.repo_slug
                    )
                    matches_id_or_pr = str(obj.get("id")) == target or (
                        target.isdigit() and int(obj.get("pr") or 0) == int(target)
                    )
                    if same_repo and matches_id_or_pr:
                        obj["resolved"] = True
                        obj["resolution_kind"] = res_kind
                        obj["resolution_ref"] = res_ref
                        obj["resolved_at"] = now_iso
                        matched = obj
                    rows.append(obj)
                if matched is not None:
                    fh.seek(0)
                    fh.truncate()
                    for row in rows:
                        fh.write(json.dumps(row) + "\n")
                    fh.flush()
            finally:
                fcntl.flock(fh.fileno(), fcntl.LOCK_UN)

        out = {"updated": matched is not None, "id": target, "record": matched}
        if args.json:
            print(json.dumps(out, indent=2))
        elif matched is not None:
            print(f"Marked CI failure {matched['id']} resolved ({res_kind}: {res_ref}).")
        return 0

    rows_out: list[dict[str, Any]] = []
    if ci_path.is_file():
        for ln in ci_path.read_text(encoding="utf-8").splitlines():
            if not ln.strip():
                continue
            try:
                obj = json.loads(ln)
            except json.JSONDecodeError:
                continue
            if (
                remote.repo_slug
                and obj.get("repo_slug")
                and obj.get("repo_slug") != remote.repo_slug
            ):
                continue
            if args.undistilled and obj.get("resolved"):
                continue
            rows_out.append(obj)

    if args.json:
        print(json.dumps(rows_out, indent=2))
    elif not rows_out:
        print("No matching CI failure records.")
    else:
        for r in rows_out:
            st = "RESOLVED" if r.get("resolved") else "UNRESOLVED"
            print(
                f"[{st}] {r.get('id')} | {r.get('category')} ({r.get('occurrences')}x -> "
                f"{r.get('recommended_action')}) | sig={r.get('signature')}"
            )
    return 0


def filter_pitfalls_markdown(
    markdown_text: str,
    areas: list[str],
    *,
    include_all: bool = False,
) -> dict[str, Any]:
    """Return global/cross-cutting sections + sections/bullets matching requested area:* slugs."""
    requested_slugs = {_normalize_area_slug(a) for a in areas if _normalize_area_slug(a)} - {"all"}

    lines = markdown_text.splitlines()
    preamble: list[str] = []
    raw_sections: list[tuple[str, list[str]]] = []
    cur_heading: str | None = None
    cur_body: list[str] = []

    for ln in lines:
        if ln.startswith("## "):
            if cur_heading is not None:
                raw_sections.append((cur_heading, cur_body))
            cur_heading = ln
            cur_body = []
        else:
            if cur_heading is None:
                preamble.append(ln)
            else:
                cur_body.append(ln)
    if cur_heading is not None:
        raw_sections.append((cur_heading, cur_body))

    if include_all or not requested_slugs:
        return {
            "filtered": False,
            "sections_kept": len(raw_sections),
            "sections_total": len(raw_sections),
            "markdown": markdown_text,
        }

    kept_chunks: list[str] = []
    preamble_str = "\n".join(preamble).strip()
    if preamble_str:
        kept_chunks.append(preamble_str)

    sections_kept = 0
    for heading_line, body_lines in raw_sections:
        heading_tags = {
            _normalize_area_slug(m.group(1)) for m in AREA_TAG_RE.finditer(heading_line)
        }
        heading_clean = AREA_TAG_RE.sub("", heading_line[3:]).strip().lower()
        heading_words = re.sub(r"[^a-z0-9]+", " ", heading_clean).strip()

        section_is_global = "global" in heading_tags or (
            not heading_tags and any(hint in heading_clean for hint in GLOBAL_HEADING_HINTS)
        )
        section_matches_area = bool(heading_tags & requested_slugs)
        if not section_matches_area and not heading_tags:
            for slug in requested_slugs:
                phrase = slug.replace("-", " ")
                if phrase and re.search(rf"\b{re.escape(phrase)}\b", heading_words):
                    section_matches_area = True
                    break

        # Group body into bullet blocks (`- ` / `* `) or standalone prose lines
        blocks: list[tuple[bool, list[str]]] = []
        for bln in body_lines:
            stripped = bln.lstrip()
            if stripped.startswith("- ") or stripped.startswith("* "):
                blocks.append((True, [bln]))
            elif blocks and blocks[-1][0] and (bln.startswith("  ") or bln.startswith("\t")):
                blocks[-1][1].append(bln)
            elif stripped:
                blocks.append((False, [bln]))

        kept_block_lines: list[str] = []
        for is_bullet, blk_lines in blocks:
            blk_text = "\n".join(blk_lines)
            bullet_tags = (
                {_normalize_area_slug(m.group(1)) for m in AREA_TAG_RE.finditer(blk_text)}
                if is_bullet
                else set()
            )
            if bullet_tags:
                include_blk = "global" in bullet_tags or bool(bullet_tags & requested_slugs)
            else:
                include_blk = section_is_global or section_matches_area
            if include_blk:
                kept_block_lines.extend(blk_lines)

        if kept_block_lines:
            sections_kept += 1
            kept_chunks.append("\n".join([heading_line, *kept_block_lines]))

    out_md = ("\n\n".join(kept_chunks).rstrip() + "\n") if kept_chunks else ""
    return {
        "filtered": True,
        "sections_kept": sections_kept,
        "sections_total": len(raw_sections),
        "markdown": out_md,
    }


# ---------------------------------------------------------------------------
# Scorecard support: auto-detected human escapes, area inference, pitfalls budget,
# scoped-gate blind spots, and the `scorecard` command
# ---------------------------------------------------------------------------

GATE2_ORIGIN_BUCKETS = ("MOCK_DRIFT", "MISSING_AC", "WEAK_ASSERTION", "ASYMMETRY", "RACE_CLOCK")
AGENT_COMMENT_MARKER_RE = re.compile(
    r"(?-i:^ORIGIN:\s*[A-Z][A-Z_]+)"
    r"|^\s{0,3}#{1,6}\s*(?:Adversarial\s+Review|Test\s+Review|Fix\s+Round|Bot\s+PR\s+Assessment)",
    re.IGNORECASE | re.MULTILINE,
)
HUMAN_ACTION_PHRASE_RE = re.compile(
    r"\bchanges?\s+requested\b|\bneeds?\s+an?\s+update\b|\bbefore\s+merg(?:e|ing)\b|"
    r"\bplease\s+fix\b|\bmust\s+fix\b|\bblocking\b",
    re.IGNORECASE,
)
PITFALL_MAX_BULLETS = 35
PITFALL_MAX_BYTES = 12 * 1024
PITFALL_TARGET_BYTES = 10 * 1024


# What a human escape record is classified as. An escape is human review feedback, after
# the pull request was marked ready, that led to more work. A follow-up is a commit that
# came after an approval: it is recorded and kept out of the headline rate.
ESCAPE_CLASSIFIER_VERSION = 3
_ESCAPE_RANK = {"escape": 3, "follow_up": 2, "not_escape": 1}
_NEGATION_BEFORE_RE = re.compile(
    r"(?:\b(?:no|not|non|none|never|nothing|without|zero)\b|n't)(?:\W+\w+){0,4}\W*$",
    re.IGNORECASE,
)
_NEGATION_AFTER_RE = re.compile(r"\W*(?:none|nothing|no|n/a|0)\b", re.IGNORECASE)
_APPROVAL_OPENING_RE = re.compile(
    r"^(?:approved|approving|approve|lgtm|looks\s+good|ship\s+it)\b", re.IGNORECASE
)
_APPROVAL_CONDITION_RE = re.compile(
    r"\b(?:once|after|when|if|but|pending|except|until|unless|provided|however|though|"
    r"just|fix|needs?|should|must)\b",
    re.IGNORECASE,
)


def _asks_for_change(text: str) -> bool:
    """Action wording such as "please fix" or "blocking", unless it is negated.

    "non-blocking", "not blocking", "no changes requested", "nothing needs an update before
    merge" and "Blocking: none" say the opposite of the words they hold. A phrase is negated
    by a negating word shortly before it in the same clause, or by "none" right after it. A
    negating word elsewhere does not cancel a request: "the lock is not released, please
    fix" asks for a change. This is only a hint that a person is waiting for a change:
    wording alone never makes an escape.
    """
    for sentence in re.split(r"[.!?;\n]+", text):
        for m in HUMAN_ACTION_PHRASE_RE.finditer(sentence):
            clause = re.split(r"[,:(]|\s[-\u2013\u2014]\s", sentence[: m.start()])[-1]
            if _NEGATION_BEFORE_RE.search(clause):
                continue
            if _NEGATION_AFTER_RE.match(sentence[m.end() :]):
                continue
            return True
    return False


def _is_approval_text(body: str) -> bool:
    """An approval written as a comment: it opens with an approval word and asks for nothing.

    On a single-owner project the owner cannot approve their own pull request, so the
    approval arrives as a plain comment. "LGTM once the check is added", "Looks good, just
    fix the null check" and "LGTM. Please fix the typo before merging" are not approvals.
    """
    lines = [ln.strip() for ln in strip_quotes_and_code(body) if ln.strip()]
    first = re.sub(r"^[\W_]+", "", lines[0]) if lines else ""
    if not _APPROVAL_OPENING_RE.match(first):
        return False
    sentence = re.split(r"(?<=[.!?])\s", first, maxsplit=1)[0]
    if _APPROVAL_CONDITION_RE.search(sentence):
        return False
    return not _asks_for_change(" ".join(" ".join(lines).split()))


_READY_TO_MERGE_RE = re.compile(r"\bready\s+(?:to|for)\s+merge\b", re.IGNORECASE)
_READY_HELD_BACK_RE = re.compile(
    r"(?:\b(?:no|not|non|never|nearly|almost|isn't|hardly)\b|n't)(?:\W+\w+){0,3}\W*$",
    re.IGNORECASE,
)
_NO_CHANGE_NOTE_RE = re.compile(
    r"\b(?:no|without|zero)\s+(?:\w+\s+){0,2}"
    r"(?:changes?|corrections?|fix(?:es)?|nits?|comments?|notes?|edits?|updates?|concerns?)"
    r"(?:\s+(?:needed|required|requested|left))?\b",
    re.IGNORECASE,
)
_READY_QUALIFIER_RE = re.compile(
    r"\b(?:corrections?|changes?|fix(?:es|ed)?|nits?|tweaks?|edits?|updates?|comments?|"
    r"notes?|suggestions?|concerns?|with|after|once|when|if|but|except|pending|until|"
    r"unless|minus|modulo|one|two|three|few|small|minor|too|early|prematurely|yet|"
    r"wrongly|mistakenly)\b",
    re.IGNORECASE,
)
_NOTHING_TO_DO_RE = re.compile(r"\bnothing\s+(?:to|needs?|needed|left)\b[^.!?;]*", re.IGNORECASE)
# Wording under a "ready to merge" title that asks for work, checked sentence by sentence.
_READY_BODY_REQUEST_RE = re.compile(
    r"\bplease\b|\b(?:must|needs?|ha(?:s|ve)\s+to|ought\s+to)\b|"
    r"\bshould\s+(?:be\s+)?(?:fix|chang|add|remov|renam|updat|correct|handl|us|mov|drop)\w*|"
    r"\b(?:corrections?|nits?|typos?|todo)\b|"
    r"\bbefore\s+(?:merg\w+|this\s+(?:goes|lands))\b|\bfirst\W*$|"
    r"^\W*(?:fix|add|remove|rename|change|correct|update|replace|move|drop|revert|handle|"
    r"use|make|ensure|split|delete|restore)\b|"
    r"^\W*(?:check|test)\s+(?:the|that|this|these|those|an?|for|with|it|whether|if|how)\b",
    re.IGNORECASE,
)


# A code span opens and closes with backtick runs of the same length.
_INLINE_CODE_RE = re.compile(r"(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)")
# Prose inside what looks like a code span: a word, a question mark, then more words.
# Backticks that do not pair up as the writer meant must not hide a question.
_PROSE_QUESTION_IN_CODE_RE = re.compile(r"\w\?\s+\S")
_WEB_ADDRESS_RE = re.compile(r"(?:\bhttps?://|\bwww\.)[^\s<>]+", re.IGNORECASE)
# A "?" that opens a query string, "?source=" or "?page=2", has a name and "=" after it.
_QUESTION_MARK_RE = re.compile(r"\?(?![A-Za-z0-9_.\-\[\]%]*=)")


def _without_code_and_addresses(text: str) -> str:
    """The text with inline code and web addresses blanked out.

    Punctuation that closes the sentence after a web address is kept: in "did you open
    https://example.com/items?page=2?" the last "?" belongs to the sentence.
    """

    def keep_closing_punctuation(m: re.Match[str]) -> str:
        address = m.group(0)
        return " " + address[len(address.rstrip("?.,;:!)]}\"'*_")) :]

    def blank_code(m: re.Match[str]) -> str:
        return m.group(0) if _PROSE_QUESTION_IN_CODE_RE.search(m.group(2)) else " "

    return _WEB_ADDRESS_RE.sub(keep_closing_punctuation, _INLINE_CODE_RE.sub(blank_code, text))


def _asks_a_question(text: str) -> bool:
    """True when the text holds a "?" that a person wrote as a question mark.

    A "?" inside inline code, inside a web address, or at the start of a bare query string
    such as "?source=" is not a question.
    """
    return bool(_QUESTION_MARK_RE.search(_without_code_and_addresses(text)))


def _text_under_title_asks_for_work(body: str) -> bool:
    """True when the text under a review's first line asks for something to be done.

    Wider than `_asks_for_change`, and used only to hold back an approval read from a
    "ready to merge" title: "Please add a test", "Fix the typo first", "One small
    correction: ..." and "the empty cart case needs a test" all ask for work, and so does
    any question (see `_asks_a_question` for what counts as one). "Nothing to change" and
    "No nits" do not. A defect stated with none of these words is not caught.
    """
    lines = [ln.strip() for ln in strip_quotes_and_code(body) if ln.strip()]
    for line in lines[1:]:
        if _asks_a_question(line):
            # A question under the verdict waits for an answer or a change.
            return True
        for sentence in re.split(r"[.!;]+(?:\s|$)", line):
            cleaned = _NOTHING_TO_DO_RE.sub(" ", _NO_CHANGE_NOTE_RE.sub(" ", sentence)).strip()
            if cleaned and _READY_BODY_REQUEST_RE.search(cleaned):
                return True
    return False


def _title_says_ready_to_merge(body: str) -> bool:
    """The first line of a review says "ready to merge" and holds nothing back.

    An owner who reviews their own pull request cannot approve it formally, so the verdict
    is in the title of a plain comment review. "Not ready to merge", "Ready to merge once
    the test is added" and "Ready to merge, one small correction" are not approvals. Only
    the first line the reviewer wrote is read: the words further down do not make a title.
    A question ("Ready to merge?") and a complaint ("marked ready to merge too early") are
    not approvals either.
    """
    lines = [ln.strip() for ln in strip_quotes_and_code(body) if ln.strip()]
    if not lines:
        return False
    if _asks_a_question(lines[0]):
        return False
    # Every word of the title counts, also inside inline code or a web address: "`not`
    # ready to merge" and "ready to merge (`1 nit`)" are not approvals.
    title = lines[0]
    m = _READY_TO_MERGE_RE.search(title)
    if not m or _READY_HELD_BACK_RE.search(title[: m.start()]):
        return False
    if _APPROVAL_CONDITION_RE.search(title[: m.start()]):
        return False
    if re.search(r"\b(?:marked|flagged|called|yet)\b", title[: m.start()], re.IGNORECASE):
        return False
    tail = _NO_CHANGE_NOTE_RE.sub(" ", title[m.end() :])
    return not _READY_QUALIFIER_RE.search(tail) and not _APPROVAL_CONDITION_RE.search(tail)


def _is_worker_comment(body: str) -> bool:
    """A comment a worker wrote: a review verdict, a fix-round note or another marked note.

    Workers post under the owner's login on a single-owner project, so the login cannot
    tell them apart. The review verdict parser can: anything it reads as a review is a
    worker's.
    """
    if AGENT_COMMENT_MARKER_RE.search(body):
        return True
    # A status note opens with one of the plugin's own event words, such as
    # "TESTS_APPROVED @ abc1234" or "[#12] TAKEOVER PR #12".
    first = next((ln.strip() for ln in strip_quotes_and_code(body) if ln.strip()), "")
    word = re.match(r"(?:\[#?\d+\]\s*)?[\W_]*([A-Z][A-Z0-9_]+)\b", first)
    if word and word.group(1) in TRANSITION_EVENTS:
        # People do not type TESTS_APPROVED. They do start sentences with MERGED or BOUNCE:
        # a plain event word is a status note only when no sentence follows it.
        rest = first[word.end() :]
        if "_" in word.group(1) or len(re.findall(r"\b[a-z]{2,}\b", rest)) <= 1:
            return True
    try:
        return bool(parse_review_sections(body, "adversarial"))
    except Exception:  # noqa: BLE001 - a comment the parser cannot read is not a review
        return False


def workers_share_owner_login_setting(cfg: dict[str, Any]) -> bool | None:
    """The `workers_post_as_owner` setting: true, false, or None to decide per pull request."""
    value = cfg.get("workers_post_as_owner")
    return value if isinstance(value, bool) else None


def classify_escape_evidence(evidence: list[dict[str, Any]]) -> tuple[str, str]:
    """Decide from the facts about each human comment or review. Returns (class, rule).

    The rules, in order:
    1. a review that asks for changes is an escape;
    2. feedback that is not an approval, followed by a new commit that is not a merge of
       the base branch, is an escape;
    3. an approval is not an escape, and a commit after it is a follow-up.
    Wording alone decides nothing: a request with no commit after it has led to no work.
    """
    if any(str(e.get("state") or "") == "CHANGES_REQUESTED" for e in evidence):
        return "escape", "changes_requested"
    feedback = [e for e in evidence if not e.get("approval")]
    if any(e.get("followed_by_fix") for e in feedback):
        return "escape", "comment_then_commit"
    if any(e.get("approval") and e.get("followed_by_fix") for e in evidence):
        return "follow_up", "commit_after_approval"
    return "none", ""


def detect_post_ready_human_feedback(
    pr: dict[str, Any],
    *,
    author_login: str,
    owner_login: str,
    bot_logins: set[str],
    ready_at: datetime | None,
    head_committed_at: datetime | None,
    head_is_merge_sync: bool,
    commits: list[Any] | None = None,
    merged_at: datetime | None = None,
    workers_share_owner_login: bool | None = None,
    head_oid: str = "",
) -> dict[str, Any]:
    """Classify what people said on a pull request after it was marked ready.

    Workers and the owner can share one login. That is taken to be so when the pull request
    was opened under the owner's login, unless `workers_share_owner_login` says otherwise
    (the `workers_post_as_owner` setting). A plain comment from a shared login may be a
    worker's, so it is never feedback: the owner's feedback then counts only as a review
    with text or as the comment that opens an inline thread.

    Looks at reviews, comments and inline comments left after the Ready flip by a person:
    not a bot, not a worker (see `_is_worker_comment`), and not the pull request's author
    unless the author is the project owner. `commits` are the pull request's commits as
    `pr_commit_facts` gives them, or as (time, is a merge) pairs; when only the head commit
    is known, pass it as `head_committed_at` and `head_is_merge_sync`. The result's
    `classification` is "escape", "follow_up" or "none" (see `classify_escape_evidence`
    for the rules), and `detected` is true for an escape only.

    A following commit is a commit on the pull request's own line that is not a merge. A
    commit that came in by a merge, of the base branch or of the branch the pull request is
    stacked on, is not a fix to this pull request. Where it cannot be told how a commit
    came in, the commit counts, as it did before, and the evidence says it was not checked.
    """
    out: dict[str, Any] = {
        "detected": False,
        "reviewers": [],
        "comments": [],
        "detection": "",
        "classification": "none",
        "rule": "",
        "evidence": [],
        "pending_request": False,
        "review_at": "",
        "fix": {},
    }
    if ready_at is None:
        return out
    owner = owner_login.strip()
    shared_login = (
        bool(owner) and author_login == owner
        if workers_share_owner_login is None
        else bool(workers_share_owner_login)
    )
    commit_list: list[dict[str, Any]] = []
    for entry in commits or []:
        if isinstance(entry, dict):
            commit_list.append(entry)
        else:
            commit_list.append(
                {"oid": "", "at": entry[0], "is_merge": bool(entry[1]), "via_merge": None}
            )
    if not commit_list and head_committed_at is not None:
        commit_list = [
            {
                "oid": str(head_oid or ""),
                "at": head_committed_at,
                "is_merge": bool(head_is_merge_sync),
                "via_merge": None,
            }
        ]
    fix_commits = sorted(
        (
            c
            for c in commit_list
            if c.get("at") is not None
            and not c.get("is_merge")
            and c.get("via_merge") is not True
            and (merged_at is None or c["at"] <= merged_at)
        ),
        key=lambda c: c["at"],
    )

    candidates: list[tuple[str, str, str, str, datetime | None, str | None, int | None]] = []
    for rev in (pr.get("reviews") or {}).get("nodes") or []:
        candidates.append(
            (
                "review",
                str((rev.get("author") or {}).get("login") or ""),
                str(rev.get("state") or "").upper(),
                str(rev.get("body") or ""),
                parse_iso_timestamp(rev.get("submittedAt")),
                None,
                None,
            )
        )
    for cm in (pr.get("comments") or {}).get("nodes") or []:
        candidates.append(
            (
                "comment",
                str((cm.get("author") or {}).get("login") or ""),
                "",
                str(cm.get("body") or ""),
                parse_iso_timestamp(cm.get("createdAt")),
                None,
                None,
            )
        )
    for th in (pr.get("reviewThreads") or {}).get("nodes") or []:
        # Only the comment that opens an inline thread is feedback. Replies are discussion
        # of it: a reply under the owner's login in a thread a review bot opened is triage
        # of the bot's finding, not a person's review.
        for cm in (((th.get("comments") or {}).get("nodes")) or [])[:1]:
            candidates.append(
                (
                    "inline",
                    str((cm.get("author") or {}).get("login") or ""),
                    # The state of the review this note was sent with, when the code host
                    # told us. An inline note has no verdict of its own.
                    "WITH_" + str((cm.get("pullRequestReview") or {}).get("state") or "").upper(),
                    str(cm.get("body") or ""),
                    parse_iso_timestamp(cm.get("createdAt")),
                    th.get("path") if th.get("path") is not None else cm.get("path"),
                    th.get("line") if th.get("line") is not None else cm.get("line"),
                )
            )

    items: list[dict[str, Any]] = []
    for kind, login, state, body, when, path, line in candidates:
        text = " ".join(body.split())
        sent_with_approval = state == "WITH_APPROVED"
        if state.startswith("WITH_"):
            state = ""
        verdict_review = state in {"APPROVED", "CHANGES_REQUESTED"}
        if not login or when is None or when <= ready_at or (not text and not verdict_review):
            continue
        if merged_at is not None and when > merged_at:
            continue
        if shared_login and login == owner and kind == "comment":
            continue
        if _is_bot_login(login, bot_logins) or _is_worker_comment(body):
            continue
        # The PR author only counts when they are the configured repo owner (solo-owner mode).
        if login == author_login and login != owner:
            continue
        asks = _asks_for_change(text)
        approval_basis = ""
        if state == "APPROVED":
            approval_basis = "review state"
        elif sent_with_approval:
            approval_basis = "sent with an approval"
        elif state != "CHANGES_REQUESTED" and _is_approval_text(body):
            approval_basis = "wording"
        elif (
            # Only a review by the pull request's own author, who is the project owner:
            # the code host stores that review as a comment review whatever it says.
            kind == "review"
            and state != "CHANGES_REQUESTED"
            and bool(owner)
            and login == owner
            and login == author_login
            and not asks
            and _title_says_ready_to_merge(body)
            and not _text_under_title_asks_for_work(body)
        ):
            approval_basis = "title says ready to merge"
        approval = bool(approval_basis)
        items.append(
            {
                "kind": kind,
                "author": login,
                "state": state,
                "when": when,
                "approval": approval,
                "approval_basis": approval_basis,
                "asks_for_change": bool(not approval and asks),
                "text": text,
                "path": path,
                "line": line,
            }
        )
    items.sort(key=lambda it: it["when"])

    grace = timedelta(seconds=60)
    for it in items:
        # The first commit that answers this item, when there is one.
        if it["approval"]:
            answers = [c for c in fix_commits if c["at"] > it["when"]]
        else:
            # A commit answers this feedback unless the same person approved in between:
            # then the commit followed the approval, and notes sent with an approval
            # belong to it.
            answers = [
                c
                for c in fix_commits
                if c["at"] > it["when"]
                and not any(
                    a["approval"]
                    and a["author"] == it["author"]
                    and it["when"] - grace <= a["when"] <= c["at"]
                    for a in items
                )
            ]
        it["fix"] = answers[0] if answers else None
        it["followed_by_fix"] = bool(answers)

    evidence: list[dict[str, Any]] = []
    for it in items:
        entry: dict[str, Any] = {
            "kind": it["kind"],
            "author": it["author"],
            "state": it["state"],
            "at": it["when"].strftime("%Y-%m-%dT%H:%M:%SZ"),
            "approval": it["approval"],
            "approval_basis": it["approval_basis"],
            "asks_for_change": it["asks_for_change"],
            "followed_by_fix": it["followed_by_fix"],
        }
        if it["fix"] is not None:
            # The commit that followed, so the record can be checked without the code
            # host. `fix_commit_checked` is true when the commit is known to be on the
            # pull request's own line, and false when that could not be told.
            entry["fix_commit"] = str(it["fix"].get("oid") or "")
            entry["fix_commit_at"] = it["fix"]["at"].strftime("%Y-%m-%dT%H:%M:%SZ")
            entry["fix_commit_checked"] = it["fix"].get("via_merge") is False
        evidence.append(entry)
    classification, rule = classify_escape_evidence(evidence)
    out["evidence"] = evidence
    out["classification"] = classification
    out["rule"] = rule
    # A person asked for a change and no commit has answered yet. Shown on the open pull
    # request; it becomes an escape when the fix lands.
    out["pending_request"] = bool(
        classification == "none"
        and any(it["asks_for_change"] and not it["followed_by_fix"] for it in items)
    )
    # The review the answer rests on, for looking up what the agents had said before it.
    out["review_at"] = evidence[0]["at"] if evidence else ""
    out["fix"] = {}
    if classification == "none":
        return out
    if rule == "changes_requested":
        deciding = [it for it in items if it["state"] == "CHANGES_REQUESTED" or not it["approval"]]
    elif rule == "comment_then_commit":
        deciding = [it for it in items if not it["approval"] and it["followed_by_fix"]]
    else:
        deciding = [it for it in items if it["approval"] and it["followed_by_fix"]]
    # The review the answer rests on: the first request for changes, or the first item
    # that a commit answered.
    if rule == "changes_requested":
        resting_on = [it for it in items if it["state"] == "CHANGES_REQUESTED"]
    else:
        resting_on = deciding
    if resting_on:
        out["review_at"] = resting_on[0]["when"].strftime("%Y-%m-%dT%H:%M:%SZ")
    first_fixed = next((it for it in resting_on if it["fix"] is not None), None)
    if first_fixed is not None:
        out["fix"] = {
            "commit": str(first_fixed["fix"].get("oid") or ""),
            "at": first_fixed["fix"]["at"].strftime("%Y-%m-%dT%H:%M:%SZ"),
            "checked": first_fixed["fix"].get("via_merge") is False,
        }
    comments: list[dict[str, Any]] = []
    seen: set[tuple[str, str]] = set()
    for it in deciding:
        sig = (it["author"], it["text"][:200])
        if it["text"] and sig not in seen:
            seen.add(sig)
            comments.append(
                {
                    "author": it["author"],
                    "path": it["path"],
                    "line": it["line"],
                    "body": it["text"][:500],
                }
            )
    out.update(
        {
            "detected": classification == "escape",
            "reviewers": sorted({it["author"] for it in deciding}),
            "comments": comments,
            "detection": rule,
        }
    )
    return out


def auto_record_human_escape(
    repo_root: Path,
    repo_slug: str,
    *,
    pr_num: int,
    issue_num: int | None,
    title: str,
    area: str,
    head_oid: str,
    adv_lgtm_oid: str,
    reviewers: list[str],
    comments: list[dict[str, Any]],
    fix_files: list[str],
    detection: str,
    classification: str = "escape",
    rule: str = "",
    evidence: list[dict[str, Any]] | None = None,
    extras: dict[str, Any] | None = None,
) -> bool:
    """Add or extend the human_escapes.jsonl row for a PR. Returns True when the file changed.

    `extras` are the deciding commit and the agent approval before the review (see
    `escape_record_extras`); they are saved with the classification they belong to.

    A row's classification only ever rises: a pull request seen as an escape stays one when
    a later look, after the approval, would call the newest commit a follow-up.
    """
    escapes_path = _runtime_dir_path(repo_root) / "human_escapes.jsonl"
    now_iso = _utc_now().strftime("%Y-%m-%dT%H:%M:%SZ")
    with escapes_path.open("a+", encoding="utf-8") as fh:
        fcntl.flock(fh.fileno(), fcntl.LOCK_EX)
        try:
            fh.seek(0)
            # Every other line is written back as it was, readable or not.
            rows: list[str] = []
            prev: dict[str, Any] | None = None
            for ln in fh:
                if not ln.strip():
                    continue
                try:
                    obj = json.loads(ln)
                except json.JSONDecodeError:
                    obj = None
                if (
                    isinstance(obj, dict)
                    and (not obj.get("repo_slug") or obj.get("repo_slug") == repo_slug)
                    and _int_or_zero(obj.get("pr")) == pr_num
                ):
                    prev = obj
                else:
                    rows.append(ln.rstrip("\n"))
            prev_comments = list((prev or {}).get("reviewer_comments") or [])
            known = {(str(c.get("author")), str(c.get("body"))[:200]) for c in prev_comments}
            new_comments = [
                c for c in comments if (str(c.get("author")), str(c.get("body"))[:200]) not in known
            ]
            merged_reviewers = sorted({*((prev or {}).get("human_reviewers") or []), *reviewers})
            prev_class = str((prev or {}).get("classification") or "")
            keep_prev = _ESCAPE_RANK.get(prev_class, 0) >= _ESCAPE_RANK.get(classification, 0)
            if (
                prev is not None
                and not new_comments
                and merged_reviewers == sorted(prev.get("human_reviewers") or [])
                and keep_prev
            ):
                return False
            record: dict[str, Any] = {
                **(prev or {}),
                "ts": (prev or {}).get("ts") or now_iso,
                "updated_at": now_iso,
                "repo_slug": repo_slug,
                "pr": pr_num,
                "issue": (prev or {}).get("issue") or issue_num,
                "title": title or str((prev or {}).get("title") or ""),
                "area": (prev or {}).get("area") or area,
                "dev_model": str((prev or {}).get("dev_model") or ""),
                "adv_model": str((prev or {}).get("adv_model") or ""),
                "human_reviewers": merged_reviewers,
                "adv_lgtm_oid": (prev or {}).get("adv_lgtm_oid") or adv_lgtm_oid,
                "merged_head_oid": head_oid,
                "reviewer_comments": [*prev_comments, *new_comments],
                "fix_files": sorted({*((prev or {}).get("fix_files") or []), *fix_files}),
                "distilled": bool((prev or {}).get("distilled", False)),
                "auto_detected": bool((prev or {}).get("auto_detected", prev is None)),
                "detection": detection or str((prev or {}).get("detection") or ""),
                "classification": prev_class if keep_prev else classification,
                "rule": str((prev or {}).get("rule") or "") if keep_prev else rule,
                "classifier": ESCAPE_CLASSIFIER_VERSION,
                "evidence": (
                    list((prev or {}).get("evidence") or []) if keep_prev else list(evidence or [])
                ),
            }
            if not keep_prev:
                for key in ESCAPE_RECORD_EXTRAS:
                    record.pop(key, None)
                record.update(extras or {})
            rows.append(json.dumps(record))
            fh.seek(0)
            fh.truncate()
            for row in rows:
                fh.write(row + "\n")
            fh.flush()
            return True
        finally:
            fcntl.flock(fh.fileno(), fcntl.LOCK_UN)


_AREA_DIR_HINTS: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("docs", ("docs", "doc", "documentation")),
    ("infra", (".github", "infra", "terraform", "deploy", "ops", "ci", "k8s", "helm")),
    ("mobile", ("ios", "android", "mobile")),
    ("frontend", ("frontend", "web", "ui", "dashboard", "client", "components", "pages", "styles")),
    ("server", ("server", "backend", "api", "services", "worker", "workers", "db", "migrations")),
    ("tests", ("tests", "test", "e2e", "__tests__")),
)
_AREA_EXT_HINTS: dict[str, str] = {
    "md": "docs",
    "mdx": "docs",
    "rst": "docs",
    "tf": "infra",
    "tsx": "frontend",
    "jsx": "frontend",
    "css": "frontend",
    "scss": "frontend",
    "html": "frontend",
    "vue": "frontend",
    "svelte": "frontend",
    "swift": "mobile",
    "kt": "mobile",
    "py": "server",
    "go": "server",
    "rs": "server",
    "java": "server",
    "rb": "server",
    "sql": "server",
}
_AREA_TITLE_HINTS: tuple[tuple[str, str], ...] = (
    ("docs", r"\b(?:docs?|documentation|readme|guide|glossary)\b"),
    ("infra", r"\b(?:ci|deploy(?:ment)?|terraform|pipeline|workflow|docker)\b"),
    ("mobile", r"\b(?:ios|android|mobile)\b"),
    ("frontend", r"\b(?:ui|screen|button|page|layout|css|component|dashboard|theme)\b"),
    ("server", r"\b(?:api|endpoint|server|backend|database|migration|queue|worker)\b"),
)


def infer_area_slug(paths: list[str], title: str = "") -> str:
    """Guess a subsystem slug (docs, frontend, server, ...) from file paths, then the title."""
    votes: dict[str, int] = {}
    for raw in paths or []:
        norm = str(raw or "").strip().lower()
        while norm.startswith("./"):
            norm = norm[2:]
        if not norm:
            continue
        parts = norm.split("/")
        slug = ""
        for seg in parts[:-1]:
            hit = next((area for area, names in _AREA_DIR_HINTS if seg in names), "")
            if hit:
                slug = hit
            if slug and slug != "tests":
                break
        if not slug or slug == "tests":
            ext = parts[-1].rsplit(".", 1)[-1] if "." in parts[-1] else ""
            slug = _AREA_EXT_HINTS.get(ext, slug)
        if slug:
            votes[slug] = votes.get(slug, 0) + 1
    if votes:
        # Tests ride along with the code they cover, so they only win when alone.
        non_test = {k: v for k, v in votes.items() if k != "tests"}
        pool = non_test or votes
        return sorted(pool.items(), key=lambda kv: (-kv[1], kv[0]))[0][0]
    for area, pattern in _AREA_TITLE_HINTS:
        if re.search(pattern, title or "", re.IGNORECASE):
            return area
    return ""


def file_matches_area_slug(file_path: str, slug: str) -> bool:
    """Return True when slug is a folder segment of file_path or single-file inference matches."""
    clean_slug = str(slug or "").strip().lower()
    norm = str(file_path or "").strip().lower()
    while norm.startswith("./"):
        norm = norm[2:]
    if not norm or not clean_slug:
        return False
    parts = [p for p in norm.split("/") if p]
    if clean_slug in parts[:-1]:
        return True
    return infer_area_slug([norm], "") == clean_slug


def choose_area_label(labels: list[str], files: list[str]) -> str:
    """Pick one area:* label using changed-file matches, breaking ties lexicographically."""
    seen_lower: set[str] = set()
    candidates: list[str] = []
    for raw in labels or []:
        lbl = str(raw or "").strip()
        if not lbl.lower().startswith("area:"):
            continue
        key = lbl.lower()
        if key not in seen_lower:
            seen_lower.add(key)
            candidates.append(lbl)
    if not candidates:
        return ""
    if len(candidates) == 1:
        return candidates[0]
    unique_files: list[str] = []
    seen_files: set[str] = set()
    for raw_f in files or []:
        norm = str(raw_f or "").strip().lower()
        while norm.startswith("./"):
            norm = norm[2:]
        if norm and norm not in seen_files:
            seen_files.add(norm)
            unique_files.append(norm)

    def _score(lbl: str) -> tuple[int, str]:
        slug = lbl[5:].strip().lower()
        matches = sum(1 for f in unique_files if file_matches_area_slug(f, slug))
        return (-matches, lbl)

    return min(candidates, key=_score)


def audit_pitfalls_markdown(markdown_text: str) -> dict[str, Any]:
    """Size and tag health of review-pitfalls.md.

    Every bullet is prompt text that workers read, so the file has a budget: at most 35
    bullets and 12 KiB. Bullets need an [area:<slug>] tag (on the bullet or its heading) so
    `pitfalls --area` can leave out rules that do not apply to a ticket.
    """
    bullet_count = 0
    untagged = 0
    by_area: dict[str, int] = {}
    heading_tags: list[str] = []
    for line in (markdown_text or "").splitlines():
        if line.startswith("## "):
            heading_tags = [_normalize_area_slug(m.group(1)) for m in AREA_TAG_RE.finditer(line)]
            if not heading_tags:
                clean = line[3:].strip().lower()
                if any(hint in clean for hint in GLOBAL_HEADING_HINTS):
                    heading_tags = ["global"]
            continue
        if not re.match(r"^ ?[-*]\s+\S", line):
            continue
        bullet_count += 1
        tags = [
            _normalize_area_slug(m.group(1)) for m in AREA_TAG_RE.finditer(line)
        ] or heading_tags
        if not tags:
            untagged += 1
            by_area["untagged"] = by_area.get("untagged", 0) + 1
        for tag in tags:
            by_area[tag] = by_area.get(tag, 0) + 1
    byte_size = len((markdown_text or "").encode("utf-8"))
    bloated = bullet_count > PITFALL_MAX_BULLETS or byte_size > PITFALL_MAX_BYTES
    return {
        "bulletCount": bullet_count,
        "byteSize": byte_size,
        "approxTokens": byte_size // 4,
        "byAreaCounts": dict(sorted(by_area.items(), key=lambda kv: (-kv[1], kv[0]))),
        "untaggedBullets": untagged,
        "status": "bloated" if bloated else "healthy",
        "maxBullets": PITFALL_MAX_BULLETS,
        "maxBytes": PITFALL_MAX_BYTES,
        "targetBytes": PITFALL_TARGET_BYTES,
    }


PITFALL_RAW_NOTE_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(
        r"\b(?:ADV_LGTM|ADV_CHANGES_NEEDED|TESTS_APPROVED|TESTS_CHANGES_NEEDED|LGTM|CHANGES_REQUESTED)\b"
    ),
    re.compile(r"\bRound\s+\d+\b", re.IGNORECASE),
    re.compile(r"(?:^|\s)(?:\*\*)?B\d+(?:\*\*)?\s*[:.—)-]"),
    re.compile(r"\bBlocking\s+#?\d+\b", re.IGNORECASE),
    re.compile(r"\(\s*seen\s+in\s+PR\b", re.IGNORECASE),
    re.compile(r"\b(?:PR|pull\s+request)\s*#\d+\b", re.IGNORECASE),
    re.compile(r"#issuecomment-\d+|#discussion_r\d+|\[bot\]", re.IGNORECASE),
    re.compile(
        r"\b(?:please\s+fix|nits?:|looks\s+good|nice\s+progress|great\s+work|thanks\s+for|"
        r"addressed\s+in\s+[0-9a-f]{7}|(?:i|we)\s+found\s+that)\b",
        re.IGNORECASE,
    ),
    re.compile(r"@@\s+-\d+|Traceback \(most recent call last\)"),
)

PITFALL_CATCH_ALL_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(
        r"^(?:always\s+|never\s+)?(?:"
        r"be\s+careful\b|"
        r"check\s+(?:all|every|everything)\b|"
        r"verify\s+(?:all|everything)\b|"
        r"ensure\s+(?:all\s+|proper\s+)?(?:correctness|quality|everything)\b|"
        r"avoid\s+(?:all\s+)?(?:bugs|regressions|errors|mistakes|issues)\b|"
        r"follow\s+best\s+practices\b|"
        r"review\s+.*\bcarefully$|"
        r"handle\s+(?:all\s+)?(?:errors|edge\s+cases)\s*(?:properly|carefully|correctly)?$"
        r")",
        re.IGNORECASE,
    ),
)

PITFALL_GENERIC_WORDS: frozenset[str] = frozenset(
    {
        "a",
        "an",
        "the",
        "and",
        "or",
        "of",
        "in",
        "on",
        "to",
        "for",
        "with",
        "when",
        "while",
        "before",
        "after",
        "from",
        "by",
        "as",
        "at",
        "is",
        "are",
        "be",
        "do",
        "not",
        "dont",
        "all",
        "any",
        "every",
        "each",
        "more",
        "good",
        "better",
        "proper",
        "properly",
        "careful",
        "carefully",
        "thorough",
        "thoroughly",
        "correct",
        "correctly",
        "always",
        "never",
        "make",
        "sure",
        "ensure",
        "verify",
        "check",
        "test",
        "tests",
        "testing",
        "review",
        "handle",
        "avoid",
        "prevent",
        "watch",
        "out",
        "follow",
        "best",
        "practices",
        "quality",
        "correctness",
        "edge",
        "case",
        "cases",
        "bug",
        "bugs",
        "error",
        "errors",
        "issue",
        "issues",
        "regression",
        "regressions",
        "mistake",
        "mistakes",
        "code",
        "change",
        "changes",
        "changing",
        "edit",
        "editing",
        "touching",
        "modifying",
        "opening",
        "pr",
        "prs",
        "pull",
        "request",
        "requests",
        "area",
        "module",
        "files",
        "file",
    }
)


def _iter_stored_review_notes(repo_root: Path) -> Iterator[str]:
    """Yield stored review-note lines from runtime JSONL files for verbatim-copy detection."""
    runtime_dir = repo_root / DEFAULT_RUNTIME_REL
    if not runtime_dir.is_dir():
        return
    for fname in ("transitions.jsonl", "archive.jsonl"):
        fpath = runtime_dir / fname
        if not fpath.is_file():
            continue
        try:
            with fpath.open(encoding="utf-8", errors="replace") as fh:
                for raw in fh:
                    raw = raw.strip()
                    if not raw:
                        continue
                    try:
                        obj = json.loads(raw)
                    except json.JSONDecodeError:
                        continue
                    reason = str(obj.get("reason") or "").strip()
                    for ln in reason.splitlines():
                        ln = ln.strip()
                        if len(ln) >= 25:
                            yield ln
        except OSError:
            continue
    escapes_path = runtime_dir / "human_escapes.jsonl"
    if escapes_path.is_file():
        try:
            with escapes_path.open(encoding="utf-8", errors="replace") as fh:
                for raw in fh:
                    raw = raw.strip()
                    if not raw:
                        continue
                    try:
                        obj = json.loads(raw)
                    except json.JSONDecodeError:
                        continue
                    for field in ("reviewer_comments", "inline_threads"):
                        for cm in obj.get(field) or []:
                            if not isinstance(cm, dict):
                                continue
                            body = str(cm.get("body") or cm.get("line") or "").strip()
                            for ln in body.splitlines():
                                ln = ln.strip()
                                if len(ln) >= 25:
                                    yield ln
        except OSError:
            pass


def _strip_pitfall_prefix(text: str) -> tuple[str, str]:
    """Return (origin_tag, clean_body) from a candidate bullet line."""
    body = re.sub(r"^\s*[-*]\s+", "", text.strip())
    found_origin = ""
    origin_m = re.match(r"^\*\*\[([A-Za-z_]+)\]\*\*\s*", body)
    if origin_m:
        found_origin = origin_m.group(1).upper()
        body = body[origin_m.end() :].strip()
    body = re.sub(r"^\[area:[a-z0-9][a-z0-9_-]*\]\s*", "", body, flags=re.IGNORECASE).strip()
    return found_origin, body


def validate_pitfall_addition(
    raw_rule: str,
    raw_areas: list[str] | None,
    *,
    origin: str = "",
    repo_root: Path | None = None,
) -> dict[str, Any]:
    """Validate a single-line pitfall rule before touching review-pitfalls.md."""
    # One line only. Unicode line and paragraph separators and other control characters
    # would turn into real line breaks the next time the file is read and written.
    if len(raw_rule.splitlines()) > 1 or any(
        unicodedata.category(ch) in {"Cc", "Zl", "Zp"} for ch in raw_rule
    ):
        return {
            "ok": False,
            "reason": "multiline",
            "error": "Pitfall bullet must be a single line (newlines are not allowed).",
        }
    slugs: list[str] = []
    for raw_item in raw_areas or []:
        if len(str(raw_item).splitlines()) > 1:
            return {
                "ok": False,
                "reason": "invalid_area",
                "error": "--area must be one area slug on one line.",
            }
        for part in str(raw_item).split(","):
            norm = _normalize_area_slug(part)
            # The board shows an area it worked out from the changed files as
            # "inferred:<slug>", and work with no area as "repo-wide".
            if norm.startswith("inferred:"):
                norm = norm[len("inferred:") :]
            if norm in {"repo-wide", "repo"}:
                norm = "global"
            if not norm or norm in {"unscoped", "untagged"}:
                continue
            if not re.fullmatch(r"[a-z0-9][a-z0-9_-]*", norm):
                return {
                    "ok": False,
                    "reason": "invalid_area",
                    "error": (
                        f"--area {part.strip()!r} is not an area slug. Use letters, digits "
                        "and dashes, as in the ticket's area:<slug> label."
                    ),
                }
            if norm not in slugs:
                slugs.append(norm)
    if not slugs:
        return {
            "ok": False,
            "reason": "missing_area",
            "error": "Pass exactly one concrete --area <slug> when adding a pitfall bullet.",
        }
    if len(slugs) > 1:
        return {
            "ok": False,
            "reason": "multiple_areas",
            "error": "Pass a single --area <slug> per bullet so each rule belongs to one section.",
        }
    area_slug = slugs[0]

    parsed_origin, clean_body = _strip_pitfall_prefix(raw_rule)
    eff_origin = (origin or parsed_origin or "").strip().upper()
    if eff_origin and eff_origin not in BOUNCE_ORIGIN_BUCKETS:
        return {
            "ok": False,
            "reason": "invalid_origin",
            "error": f"--origin must be one of {', '.join(BOUNCE_ORIGIN_BUCKETS)}.",
        }
    if len(clean_body) < 15:
        return {
            "ok": False,
            "reason": "too_short",
            "error": "Pitfall bullet is too short to state a concrete checkable rule.",
        }
    if len(clean_body) > 240:
        return {
            "ok": False,
            "reason": "too_long",
            "error": (
                "Pitfall bullet exceeds 240 characters; keep each bullet to one concise sentence."
            ),
        }
    if clean_body.startswith("#"):
        return {
            "ok": False,
            "reason": "invalid_format",
            "error": "Pitfall bullet cannot start with a markdown heading marker ('#').",
        }

    for pat in PITFALL_RAW_NOTE_PATTERNS:
        if pat.search(clean_body):
            return {
                "ok": False,
                "reason": "raw_review_note",
                "error": (
                    "Refusing raw review-note text (PR numbers, round labels, or verdict prose). "
                    "Distill the general checkable rule in plain words."
                ),
            }

    if repo_root is not None:
        norm_candidate = " ".join(clean_body.lower().split())
        cand_tokens = set(re.findall(r"[a-z0-9_]{3,}", norm_candidate))
        for note_line in _iter_stored_review_notes(repo_root):
            norm_note = " ".join(note_line.lower().split())
            if len(norm_candidate) >= 25 and (
                norm_candidate in norm_note or norm_note in norm_candidate
            ):
                return {
                    "ok": False,
                    "reason": "raw_review_note",
                    "error": (
                        "Refusing verbatim copy of a stored review comment. "
                        "Rewrite the lesson as a concise general guardrail."
                    ),
                }
            if len(cand_tokens) >= 6:
                note_tokens = set(re.findall(r"[a-z0-9_]{3,}", norm_note))
                if note_tokens:
                    shared = len(cand_tokens & note_tokens)
                    if shared / len(cand_tokens) >= 0.85 and shared / len(note_tokens) >= 0.65:
                        return {
                            "ok": False,
                            "reason": "raw_review_note",
                            "error": (
                                "Refusing near-verbatim copy of a stored review comment. "
                                "Rewrite the lesson as a concise general guardrail."
                            ),
                        }

    for pat in PITFALL_CATCH_ALL_PATTERNS:
        if pat.search(clean_body):
            return {
                "ok": False,
                "reason": "catch_all",
                "error": (
                    "Refusing whole-area catch-all exhortation. Name the specific invariant, "
                    "input, or state transition to check."
                ),
            }
    area_parts = set(re.findall(r"[a-z0-9]+", area_slug.lower())) | {area_slug.lower()}
    substantive_tokens = [
        tok
        for tok in re.findall(r"[a-z0-9_]{3,}", clean_body.lower())
        if tok not in PITFALL_GENERIC_WORDS and tok not in area_parts and not tok.isdigit()
    ]
    if len(set(substantive_tokens)) < 3:
        return {
            "ok": False,
            "reason": "catch_all",
            "error": (
                "Refusing vague whole-area catch-all. Name the specific technical invariant "
                "instead of general advice."
            ),
        }

    bullet_line = f"- **[{eff_origin}]** {clean_body}" if eff_origin else f"- {clean_body}"
    return {
        "ok": True,
        "areaSlug": area_slug,
        "areaTag": f"[area:{area_slug}]",
        "origin": eff_origin,
        "cleanBody": clean_body,
        "bulletLine": bullet_line,
    }


def _insert_pitfall_bullet_markdown(
    existing_md: str, area_slug: str, clean_body: str, bullet_line: str
) -> tuple[str, bool]:
    """Insert `bullet_line` under `## [area:<slug>]` (or return `(existing_md, True)` if dup)."""
    section_tag = "[area:global] Repo-wide" if area_slug == "global" else f"[area:{area_slug}]"
    norm_target = " ".join(clean_body.lower().split())
    if not existing_md.strip():
        return f"# Review Pitfalls\n\n## {section_tag}\n\n{bullet_line}\n", False

    lines = existing_md.splitlines()
    sec_start: int | None = None
    sec_end = len(lines)
    for idx, ln in enumerate(lines):
        if not ln.startswith("## "):
            continue
        tags = [_normalize_area_slug(m.group(1)) for m in AREA_TAG_RE.finditer(ln)]
        if not tags and area_slug == "global":
            clean_h = ln[3:].strip().lower()
            if any(hint in clean_h for hint in GLOBAL_HEADING_HINTS):
                tags = ["global"]
        if sec_start is None:
            if area_slug in tags:
                sec_start = idx
        else:
            sec_end = idx
            break

    if sec_start is None:
        base = existing_md.rstrip()
        return f"{base}\n\n## {section_tag}\n\n{bullet_line}\n", False

    last_bullet_idx: int | None = None
    for idx in range(sec_start + 1, sec_end):
        ln = lines[idx]
        if re.match(r"^ ?[-*]\s+\S", ln):
            last_bullet_idx = idx
            _, existing_body = _strip_pitfall_prefix(ln)
            if " ".join(existing_body.lower().split()) == norm_target:
                return existing_md, True

    insert_at = (last_bullet_idx + 1) if last_bullet_idx is not None else (sec_start + 1)
    updated_lines = lines[:insert_at] + [bullet_line] + lines[insert_at:]
    return "\n".join(updated_lines) + "\n", False


def _cmd_pitfalls_add(args: argparse.Namespace, *, repo_root: Path, pitfalls_path: Path) -> int:
    def _emit_err(payload: dict[str, Any]) -> int:
        if args.json:
            print(json.dumps(payload, indent=2))
        else:
            print(payload.get("error", "Refused pitfall addition."), file=sys.stderr)
        return 2

    check = validate_pitfall_addition(
        str(args.add),
        args.area,
        origin=str(getattr(args, "origin", "") or ""),
        repo_root=repo_root,
    )
    if not check.get("ok"):
        return _emit_err(check)

    pitfalls_path.parent.mkdir(parents=True, exist_ok=True)
    lock_path = pitfalls_path.with_name(f"{pitfalls_path.name}.lock")
    with lock_path.open("a+", encoding="utf-8") as lock_fh:
        fcntl.flock(lock_fh.fileno(), fcntl.LOCK_EX)
        existing_md = pitfalls_path.read_text(encoding="utf-8") if pitfalls_path.is_file() else ""
        candidate_md, is_dup = _insert_pitfall_bullet_markdown(
            existing_md,
            check["areaSlug"],
            check["cleanBody"],
            check["bulletLine"],
        )
        post_health = audit_pitfalls_markdown(candidate_md)
        if post_health["status"] == "bloated":
            return _emit_err(
                {
                    "ok": False,
                    "reason": "over_budget",
                    "error": (
                        f"Refusing to exceed review-pitfalls.md budget after insertion: "
                        f"{post_health['bulletCount']}/{post_health['maxBullets']} bullets, "
                        f"{post_health['byteSize']}/{post_health['maxBytes']} bytes. "
                        "Compact or graduate old bullets first."
                    ),
                    **post_health,
                }
            )
        if not is_dup:
            with tempfile.NamedTemporaryFile(
                "w",
                encoding="utf-8",
                dir=str(pitfalls_path.parent),
                prefix=f".{pitfalls_path.name}.",
                suffix=".tmp",
                delete=False,
            ) as tf:
                tf.write(candidate_md)
                tf.flush()
                os.fsync(tf.fileno())
                tmp_name = tf.name
            os.replace(tmp_name, pitfalls_path)

    result = {
        "ok": True,
        "added": not is_dup,
        "duplicate": is_dup,
        "path": str(pitfalls_path),
        "area": f"area:{check['areaSlug']}" if check["areaSlug"] != "global" else "global",
        "bullet": check["bulletLine"],
        **post_health,
    }
    if args.json:
        print(json.dumps(result, indent=2))
    else:
        verb = "Already present in" if is_dup else "Added bullet to"
        print(
            f"{verb} {pitfalls_path.name} ({result['bulletCount']}/{result['maxBullets']} bullets, "
            f"{result['byteSize']}/{result['maxBytes']} bytes)."
        )
    return 0


OPERATOR_ACTION_REPORT_STATES = ("acknowledged", "done", "declined")


def _collect_merged_prs(repo_root: Path) -> list[int]:
    """Every merged pull request on record: MERGED events and merged board history rows.

    The list is stored when a fix is marked done. The Scorecard counts only pull requests
    that are not in it as merged after the fix, and sorts them by area itself.
    """
    runtime_dir = repo_root / DEFAULT_RUNTIME_REL
    merged_prs: set[int] = set()

    def _rows(path: Path) -> Iterator[dict[str, Any]]:
        if not path.is_file():
            return
        try:
            with path.open(encoding="utf-8", errors="replace") as fh:
                for raw in fh:
                    raw = raw.strip()
                    if not raw:
                        continue
                    try:
                        row = json.loads(raw)
                    except json.JSONDecodeError:
                        continue
                    if isinstance(row, dict):
                        yield row
        except OSError:
            return

    def _num(value: Any) -> int:
        try:
            return int(value or 0)
        except (TypeError, ValueError):
            return 0

    for fname in ("archive.jsonl", "transitions.jsonl"):
        for tr in _rows(runtime_dir / fname):
            if str(tr.get("event") or "").upper() == "MERGED" and _num(tr.get("pr")) > 0:
                merged_prs.add(_num(tr.get("pr")))
    for row in _rows(runtime_dir / "board_ledger.jsonl"):
        if not (row.get("merged") or _num(row.get("gate")) >= 6):
            continue
        pr_num = _num(row.get("prNumber"))
        if pr_num > 0:
            merged_prs.add(pr_num)
    return sorted(merged_prs)


def _board_action_measure(repo_root: Path, slot_id: str) -> float | None:
    """What a requested fix measures right now, as the board calculates it.

    None when the board code or Node.js is missing, the run fails, or there is nothing to
    measure yet.
    """
    board_main = SCRIPT_DIR.parents[2] / "sidecars" / "board" / "main.mjs"
    node_bin = shutil.which("node")
    if not node_bin or not board_main.is_file():
        return None
    cmd = [node_bin, str(board_main), "--scorecard", "--repo-dir", str(repo_root)]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=180, check=False)
        card = json.loads(proc.stdout) if proc.returncode == 0 else {}
    except (OSError, subprocess.TimeoutExpired, json.JSONDecodeError):
        return None
    measures = card.get("actionMeasures") if isinstance(card, dict) else None
    value = measures.get(slot_id) if isinstance(measures, dict) else None
    return float(value) if isinstance(value, (int, float)) and not isinstance(value, bool) else None


def cmd_operator_action(args: argparse.Namespace) -> int:
    """List or update Scorecard operator action outcomes in runtime/operator_state.json."""
    repo_root, _, _, _, _ = _runtime_context(args)
    state_path = (
        Path(args.state_file).expanduser().resolve()
        if getattr(args, "state_file", None)
        else (repo_root / DEFAULT_RUNTIME_REL / "operator_state.json")
    )

    def _fail(reason: str, message: str) -> int:
        if args.json:
            print(json.dumps({"ok": False, "reason": reason, "error": message}, indent=2))
        else:
            print(message, file=sys.stderr)
        return 2

    if getattr(args, "list_actions", False):
        if not state_path.is_file():
            payload = {"ok": True, "path": str(state_path), "actions": []}
            print(json.dumps(payload, indent=2) if args.json else "No recorded operator actions.")
            return 0
        try:
            parsed = json.loads(state_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            return _fail("unreadable_state", f"Could not read {state_path}: {exc}")
        raw_map = parsed.get("scorecardActions") if isinstance(parsed, dict) else {}
        items = [
            v
            for v in (raw_map.values() if isinstance(raw_map, dict) else [])
            if isinstance(v, dict)
        ]
        items.sort(
            key=lambda x: str(x.get("updatedAt") or x.get("requestedAt") or ""), reverse=True
        )
        if args.json:
            print(json.dumps({"ok": True, "path": str(state_path), "actions": items}, indent=2))
        elif not items:
            print("No recorded operator actions.")
        else:
            for item in items:
                extra = item.get("link") or item.get("reason") or ""
                suffix = f" -> {extra}" if extra else ""
                print(f"[{item.get('state', 'unknown')}] {item.get('id', '')}{suffix}")
        return 0

    target_state = str(getattr(args, "state", "") or "").strip()
    if target_state not in OPERATOR_ACTION_REPORT_STATES:
        return _fail(
            "missing_state",
            "Pass --list or --state <acknowledged|done|declined>.",
        )
    link_val = str(getattr(args, "link", "") or "").strip()
    reason_val = str(getattr(args, "reason", "") or "").strip()
    if target_state == "done" and not link_val:
        return _fail(
            "missing_link",
            "Reporting --state done requires --link <artifact-path-or-url>.",
        )
    if target_state == "declined" and not reason_val:
        return _fail(
            "missing_reason",
            "Reporting --state declined requires --reason <why>.",
        )

    # The measure is taken before the lock: the board code reads the same file.
    measured_now: float | None = None
    measure_slot = str(getattr(args, "action_id", "") or "").strip() or (
        f"{getattr(args, 'action_name', '')}::{getattr(args, 'item_key', '')}"
    )
    if (
        target_state == "done"
        and getattr(args, "baseline_value", None) is None
        and not getattr(args, "state_file", None)
    ):
        measured_now = _board_action_measure(repo_root, measure_slot)

    state_path.parent.mkdir(parents=True, exist_ok=True)
    lock_path = state_path.with_name(f"{state_path.name}.lock")
    with lock_path.open("a+", encoding="utf-8") as lock_fh:
        fcntl.flock(lock_fh.fileno(), fcntl.LOCK_EX)
        doc: dict[str, Any]
        if state_path.is_file():
            try:
                loaded = json.loads(state_path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError) as exc:
                return _fail("corrupt_state", f"Could not parse {state_path}: {exc}")
            if not isinstance(loaded, dict):
                return _fail("corrupt_state", f"{state_path} root must be a JSON object.")
            doc = dict(loaded)
        else:
            doc = {}

        for dict_field in (
            "pausedIssues",
            "dismissedEscalations",
            "promotedPitfalls",
            "scorecardActions",
        ):
            existing_sub = doc.get(dict_field)
            doc[dict_field] = dict(existing_sub) if isinstance(existing_sub, dict) else {}

        actions_map: dict[str, Any] = doc["scorecardActions"]
        raw_id = str(getattr(args, "action_id", "") or "").strip()
        raw_action = str(getattr(args, "action_name", "") or "").strip()
        raw_key = str(getattr(args, "item_key", "") or "").strip()

        slot_id = ""
        act_name = raw_action
        item_key = raw_key
        if raw_id:
            slot_id = raw_id
            if "::" in raw_id:
                head, tail = raw_id.split("::", 1)
                act_name = act_name or head
                item_key = item_key or tail
        elif raw_action and raw_key:
            slot_id = f"{raw_action}::{raw_key}"
        elif raw_key:
            matches = [
                sid
                for sid, rec in actions_map.items()
                if (isinstance(rec, dict) and str(rec.get("key") or "") == raw_key)
                or sid.endswith(f"::{raw_key}")
            ]
            if len(matches) == 1:
                slot_id = matches[0]
                if "::" in slot_id:
                    act_name, item_key = slot_id.split("::", 1)
            elif len(matches) > 1:
                return _fail(
                    "ambiguous_key",
                    f"Multiple actions match --key {raw_key!r}: {', '.join(matches)}. "
                    "Pass --id or --action.",
                )
            else:
                return _fail(
                    "missing_action",
                    f"No recorded action matches --key {raw_key!r}; "
                    "pass --id or both --action and --key.",
                )
        else:
            return _fail("missing_id", "Pass --id <action::key> or both --action and --key.")

        now_dt = datetime.now(UTC)
        now_iso = now_dt.strftime("%Y-%m-%dT%H:%M:%SZ")
        now_ms = int(now_dt.timestamp() * 1000)

        prev = actions_map.get(slot_id)
        entry: dict[str, Any] = dict(prev) if isinstance(prev, dict) else {}
        entry["id"] = slot_id
        entry["action"] = act_name or str(entry.get("action") or "")
        entry["key"] = item_key or str(entry.get("key") or "")
        if not entry.get("requestedAt"):
            entry["requestedAt"] = now_iso
        if not entry.get("requestedAtMs"):
            entry["requestedAtMs"] = now_ms
        if getattr(args, "area", None):
            norm_a = _normalize_area_slug(str(args.area))
            if norm_a:
                entry["area"] = "global" if norm_a == "global" else f"area:{norm_a}"
        entry["state"] = target_state
        entry["updatedAt"] = now_iso
        entry["updatedAtMs"] = now_ms

        if target_state == "acknowledged":
            entry["acknowledgedAt"] = now_iso
            if reason_val:
                entry["reason"] = reason_val
        elif target_state == "done":
            entry["completedAt"] = now_iso
            entry["link"] = link_val
            entry["declinedAt"] = ""
            if reason_val:
                entry["reason"] = reason_val
            baseline = dict(entry["baseline"]) if isinstance(entry.get("baseline"), dict) else {}
            eff_area = str(entry.get("area") or baseline.get("area") or "").strip()
            prior_prs = {
                int(p)
                for p in (baseline.get("mergedPrsAtApply") or [])
                if str(p).isdigit() and int(p) > 0
            }
            if getattr(args, "metric", ""):
                baseline["metric"] = str(args.metric).strip()
            if eff_area and not baseline.get("area"):
                baseline["area"] = eff_area
            # Only a fix with a named measure is checked later. The measure and the pull
            # requests merged so far are stored now, when the fix is applied.
            if baseline.get("metric"):
                if getattr(args, "baseline_value", None) is not None:
                    baseline["value"] = float(args.baseline_value)
                elif measured_now is not None and slot_id == measure_slot:
                    baseline["value"] = measured_now
                baseline["appliedAt"] = now_iso
                baseline["mergedPrsAtApply"] = sorted(
                    prior_prs | set(_collect_merged_prs(repo_root))
                )
                entry["baseline"] = baseline
        elif target_state == "declined":
            entry["declinedAt"] = now_iso
            entry["reason"] = reason_val
            entry["completedAt"] = ""
            entry["link"] = ""
            eff_key = entry["key"]
            for legacy_k in (eff_key, f"brief:{eff_key}", f"analyze:{eff_key}", slot_id):
                doc["promotedPitfalls"].pop(legacy_k, None)

        actions_map[slot_id] = entry
        with tempfile.NamedTemporaryFile(
            "w",
            encoding="utf-8",
            dir=str(state_path.parent),
            prefix=f".{state_path.name}.",
            suffix=".tmp",
            delete=False,
        ) as tf:
            json.dump(doc, tf, indent=2)
            tf.write("\n")
            tf.flush()
            os.fsync(tf.fileno())
            tmp_name = tf.name
        os.replace(tmp_name, state_path)

    out = {"ok": True, "path": str(state_path), "action": entry}
    if args.json:
        print(json.dumps(out, indent=2))
    else:
        detail = entry.get("link") or entry.get("reason") or ""
        suffix = f" ({detail})" if detail else ""
        print(f"Operator action {slot_id} -> {target_state}{suffix}")
    return 0


def _scoped_gate_prefixes(pattern_key: str) -> list[str]:
    """Literal directory prefixes governed by one scoped_gates key ("docs/**, web/**")."""
    out: list[str] = []
    for glob in str(pattern_key).split(","):
        literal = re.split(r"[*?\[]", glob.strip().lstrip("./"), maxsplit=1)[0].strip("/")
        if literal and literal not in out:
            out.append(literal)
    return out


def _prefix_reference_regex(prefix: str) -> re.Pattern[str]:
    """Match a path prefix written as a literal ("docs/x") or joined ("a" / "b", join("a", "b"))."""
    segs = [re.escape(s) for s in prefix.split("/") if s]
    quoted = [rf"[\"']{s}[\"']" for s in segs]
    joined = r"\s*(?:/|,)\s*".join(quoted)
    literal = rf"[\"'`](?:\./)?{'/'.join(segs)}(?:/|[\"'`])"
    if len(segs) == 1:
        joined = rf"(?:/|,|\()\s*{quoted[0]}\s*(?:/|,|\))"
    return re.compile(rf"(?:{literal})|(?:{joined})")


def find_scoped_gate_blind_spots(
    repo_root: Path, cfg: dict[str, Any], tracked_files: list[str] | None = None
) -> list[dict[str, Any]]:
    """Test files that read a path governed by a scoped gate whose command does not run them.

    A scoped gate replaces the full gate when every changed file matches its globs. If a
    test elsewhere in the repo reads those files (a contract test over docs or a config
    folder, say), the fast gate would skip the one test that the change can break.
    """
    scoped = cfg.get("scoped_gates")
    if not isinstance(scoped, dict) or not scoped:
        return []
    files = tracked_files if tracked_files is not None else _list_tracked_repo_files(repo_root)
    test_globs = _config_str_list(cfg, "test_file_globs") or list(
        DEFAULT_CONFIG.get("test_file_globs") or []
    )
    test_files = [f for f in files if matches_any_pattern(f, test_globs)]
    texts: dict[str, str] = {}
    spots: list[dict[str, Any]] = []
    for pattern_key, command in scoped.items():
        cmd = str(command or "")
        cmd_tokens = {tok.strip("\"'").lstrip("./").rstrip("/") for tok in cmd.split()}
        for prefix in _scoped_gate_prefixes(str(pattern_key)):
            ref_re = _prefix_reference_regex(prefix)
            for test_file in test_files:
                if test_file.startswith(prefix + "/"):
                    continue
                # The command already runs this test when it names the file or a folder above it.
                if any(
                    tok and (test_file == tok or test_file.startswith(tok + "/"))
                    for tok in cmd_tokens
                ):
                    continue
                if test_file not in texts:
                    try:
                        texts[test_file] = (repo_root / test_file).read_text(
                            encoding="utf-8", errors="replace"
                        )[:400_000]
                    except OSError:
                        texts[test_file] = ""
                match = ref_re.search(texts[test_file])
                if not match:
                    continue
                spots.append(
                    {
                        "pattern": str(pattern_key),
                        "prefix": prefix,
                        "command": cmd,
                        "test_file": test_file,
                        "reference": " ".join(match.group(0).split())[:80],
                        "fix": (
                            f'Extend scoped_gates["{pattern_key}"] so it also runs {test_file} '
                            f"(for example: {cmd} && <test runner> {test_file})."
                        ),
                    }
                )
    return spots


def cmd_label_areas(args: argparse.Namespace) -> int:
    """Propose (and with --apply, add) area:* labels for open issues that have none."""
    repo_root, cfg, remote, gh_cli, _ = _runtime_context(args)
    tracked = frozenset(_list_tracked_repo_files(repo_root))
    backlog_source = resolve_backlog_source(repo_root, cfg)
    issues: list[dict[str, Any]] = []
    if backlog_source == "local":
        for t in load_local_markdown_tickets(repo_root, cfg):
            issues.append(
                {
                    "number": t["number"],
                    "title": t.get("title") or "",
                    "body": t.get("body") or "",
                    "labels": list(t.get("labels") or []),
                }
            )
    elif backlog_source == "command":
        for t in load_command_tickets(repo_root, cfg):
            issues.append(
                {
                    "number": t["number"],
                    "title": t.get("title") or "",
                    "body": t.get("body") or "",
                    "labels": list(t.get("labels") or []),
                }
            )
    else:
        for page in range(1, 6):
            batch = gh_rest_json(
                gh_cli,
                f"repos/{remote.owner}/{remote.name}/issues?state=open&per_page=100&page={page}",
                host=remote.host,
            )
            if not isinstance(batch, list) or not batch:
                break
            for it in batch:
                if not isinstance(it, dict) or it.get("pull_request"):
                    continue
                issues.append(
                    {
                        "number": int(it.get("number") or 0),
                        "title": str(it.get("title") or ""),
                        "body": str(it.get("body") or ""),
                        "labels": [
                            str(lbl.get("name") if isinstance(lbl, dict) else lbl)
                            for lbl in (it.get("labels") or [])
                        ],
                    }
                )
            if len(batch) < 100:
                break

    proposals: list[dict[str, Any]] = []
    labeled = 0
    for iss in issues:
        if any(str(lbl).lower().startswith("area:") for lbl in iss["labels"]):
            labeled += 1
            continue
        text = f"{iss['title']}\n{iss['body']}"
        files = _extract_mentioned_files(text, tracked)
        code_files = split_code_and_reference_files(files, cfg, text=text)
        slug = infer_area_slug(code_files["code"] or code_files["docs"], iss["title"])
        proposals.append(
            {
                "number": iss["number"],
                "title": iss["title"],
                "proposed_label": f"area:{slug}" if slug else None,
                "basis": "files"
                if (code_files["code"] or code_files["docs"]) and slug
                else "title",
                "files": (code_files["code"] or code_files["docs"])[:8],
            }
        )

    can_apply = (
        bool(args.apply) and backlog_source == "github" and not bool(cfg.get("dry_run", False))
    )
    applied: list[int] = []
    errors: list[str] = []
    if can_apply:
        for label in sorted({p["proposed_label"] for p in proposals if p["proposed_label"]}):
            try:
                run_gh_cli(
                    gh_cli,
                    [
                        "label",
                        "create",
                        label,
                        "-R",
                        remote.gh_repo_arg,
                        "--force",
                        "--color",
                        "5319e7",
                    ],
                    retries=1,
                )
            except RuntimeError as exc:
                errors.append(f"{label}: {str(exc)[:120]}")
        for p in proposals:
            if not p["proposed_label"]:
                continue
            try:
                run_gh_cli(
                    gh_cli,
                    [
                        "issue",
                        "edit",
                        str(p["number"]),
                        "-R",
                        remote.gh_repo_arg,
                        "--add-label",
                        p["proposed_label"],
                    ],
                    retries=1,
                )
                applied.append(p["number"])
            except RuntimeError as exc:
                errors.append(f"#{p['number']}: {str(exc)[:120]}")

    total = len(issues)
    payload = {
        "open_issues": total,
        "already_labeled": labeled,
        "unlabeled": total - labeled,
        "unlabeled_pct": round(100 * (total - labeled) / total) if total else 0,
        "proposals": proposals,
        "applied": applied,
        "apply_requested": bool(args.apply),
        "apply_skipped_reason": (
            ""
            if can_apply or not args.apply
            else "dry_run is on"
            if cfg.get("dry_run")
            else f"backlog_source is {backlog_source}; add the labels in that tracker"
        ),
        "errors": errors,
    }
    if args.json:
        print(json.dumps(payload, indent=2))
    else:
        print(
            f"{payload['unlabeled']} of {total} open issues have no area:* label "
            f"({payload['unlabeled_pct']}%)."
        )
        for p in proposals:
            mark = "applied" if p["number"] in applied else "proposed"
            print(
                f"  #{p['number']:<5} {p['proposed_label'] or '(no guess)':<18} [{mark}] "
                f"{p['title'][:60]}"
            )
        if args.apply and payload["apply_skipped_reason"]:
            print(f"Not applied: {payload['apply_skipped_reason']}.")
    return 0


def data_warning_lines(warning: dict[str, Any]) -> list[str]:
    """One board warning or notice as lines of plain text.

    On the board a notice is one short line with the rest under a toggle. Here there is no
    toggle, so the details are printed too: a conversion this command did itself is not
    reported again by the board.
    """
    label = "Note" if warning.get("level") == "info" else "Warning"
    lines = [f"{label}: {warning.get('message')}"]
    if warning.get("details"):
        lines.append(f"  {warning['details']}")
    return lines


def cmd_scorecard(args: argparse.Namespace) -> int:
    """Print the same Scorecard the board shows, by running the board's own calculation.

    The board code reads the same files the board does: the history file and the operator
    state in the project's runtime folder. The default answer keeps every number and cuts
    the long lists to their first items; --full gives every item.
    """
    repo_root, cfg, _, _, _ = _runtime_context(args)
    board_main = SCRIPT_DIR.parents[2] / "sidecars" / "board" / "main.mjs"
    node_bin = shutil.which("node")
    problem = ""
    if not board_main.is_file():
        problem = (
            f"The board sidecar was not found at {board_main}. The scorecard command needs "
            "the full plugin checkout, not the skill folder alone."
        )
    elif not node_bin:
        problem = "Node.js was not found on PATH. The scorecard is calculated by the board sidecar."
    if problem:
        if args.json:
            print(json.dumps({"ok": False, "error": problem}, indent=2))
        else:
            print(problem, file=sys.stderr)
        return 2
    cmd = [
        str(node_bin),
        str(board_main),
        "--scorecard",
        "--repo-dir",
        str(repo_root),
        "--window",
        "last20" if str(args.window) == "last20" else "all",
    ]
    if getattr(args, "ledger_file", None):
        cmd += ["--ledger-file", str(Path(args.ledger_file).expanduser().resolve())]
    if getattr(args, "full", False):
        cmd.append("--full")
    # The scoped-gate blind-spot scan lives in this CLI; hand its result to the board code.
    spots_path = ""
    try:
        spots = find_scoped_gate_blind_spots(repo_root, cfg)
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as tf:
            json.dump(spots, tf)
            spots_path = tf.name
        cmd += ["--blind-spots-file", spots_path]
    except OSError:
        spots_path = ""
    try:
        # The first run after an upgrade may read a large history file from where older
        # versions kept it, once, so the limit is generous.
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=180, check=False)
    except subprocess.TimeoutExpired:
        problem = "The board sidecar did not answer within 180 seconds."
        if args.json:
            print(json.dumps({"ok": False, "error": problem}, indent=2))
        else:
            print(problem, file=sys.stderr)
        return 2
    finally:
        if spots_path:
            Path(spots_path).unlink(missing_ok=True)
    if proc.returncode != 0:
        msg = (proc.stderr or proc.stdout).strip()[:500]
        if args.json:
            print(json.dumps({"ok": False, "error": msg}, indent=2))
        else:
            print(msg, file=sys.stderr)
        return 2
    try:
        card = json.loads(proc.stdout)
    except json.JSONDecodeError:
        print(json.dumps({"ok": False, "error": "The board sidecar did not return JSON."}))
        return 2
    if args.json:
        print(json.dumps(card, indent=2))
        return 0
    # Runtime files that could not be read, were skipped or could not be saved. A number
    # built without them is never printed without saying so.
    for warning in card.get("dataWarnings") or []:
        for line in data_warning_lines(warning):
            print(line)
    kpis = card.get("kpis") or {}
    esc = kpis.get("humanEscapes") or {}
    work = kpis.get("workingMinutes") or {}
    paused = kpis.get("pausedOrOfflineMinutes") or {}

    def _pct_text(val: Any) -> str:
        return "—" if val is None else f"{val}%"

    print(
        f"Scorecard ({card.get('window')}, {kpis.get('trackedTickets', 0)} tickets): "
        f"clean first pass {_pct_text(kpis.get('cleanPassRatePct', 0))}, "
        f"bounce {_pct_text(kpis.get('bounceRatePct', 0))}, "
        + (
            "human escapes: no rate yet"
            if esc.get("ratePct") is None and "ratePct" in esc
            else f"human escapes {esc.get('ratePct', 0)}% "
            f"({esc.get('escapes', 0)} of {esc.get('mergedPrs', 0)} merged PRs)"
        )
    )
    if esc.get("rateReason"):
        print(esc["rateReason"])
    # Time figures are medians with their sample size, never bare averages. Time with no
    # sign of worker activity is counted apart as paused or offline.
    print(
        f"Working time per merged ticket: median {work.get('median', 0)}m, "
        f"p90 {work.get('p90', 0)}m (n={work.get('n', 0)}). "
        f"Paused or offline: median {paused.get('median', 0)}m, "
        f"p90 {paused.get('p90', 0)}m (n={paused.get('n', 0)})."
    )
    tokens = kpis.get("tokens") or {}
    if not tokens.get("known"):
        print("Token use: not known.")
    else:
        unc = tokens.get("uncached") or {}
        cache = tokens.get("cacheRead") or {}
        no_rec = int(tokens.get("noRecordCount") or 0)
        rec_units = int(tokens.get("recordedUnitCount") or unc.get("n") or 0)
        if rec_units == 0:
            no_rec_note = f" ({no_rec} no record)" if no_rec > 0 else ""
            print(f"Token use per merged unit: no record{no_rec_note}.")
            print("Token totals: no record.")
        else:
            no_rec_note = f"; {no_rec} no record" if no_rec > 0 else ""
            unc_med = int(round(unc.get("median") or 0))
            unc_p90 = int(round(unc.get("p90") or 0))
            cache_med = int(round(cache.get("median") or 0))
            cache_p90 = int(round(cache.get("p90") or 0))
            print(
                f"Token use per merged unit: median {unc_med:,} uncached "
                f"(p90 {unc_p90:,}), "
                f"median {cache_med:,} cache read "
                f"(p90 {cache_p90:,}, n={rec_units}{no_rec_note})."
            )
            tots = tokens.get("totals") or {}
            roles = tokens.get("byRole") or {}

            def _role_uncached_txt(role_key: str) -> str:
                r = roles.get(role_key) or {}
                if int(r.get("unitCount") or 0) <= 0:
                    return "no record"
                return f"{int(r.get('uncached_tokens') or 0):,}"

            print(
                f"Token totals: input {int(tots.get('input_tokens') or 0):,}, "
                f"output {int(tots.get('output_tokens') or 0):,}, "
                f"cache_read {int(tots.get('cache_read_tokens') or 0):,}, "
                f"uncached {int(tots.get('uncached_tokens') or 0):,} "
                f"(dev {_role_uncached_txt('developer')}, "
                f"test-rev {_role_uncached_txt('testReviewer')}, "
                f"adv-rev {_role_uncached_txt('codeReviewer')})."
            )
        coord_tok = tokens.get("coordinator")
        prmgr_tok = tokens.get("prMgr")
        coord_txt = (
            f"{int(coord_tok.get('uncached_tokens') or 0):,} uncached "
            f"({int(coord_tok.get('cache_read_tokens') or 0):,} cache read)"
            if coord_tok and coord_tok.get("known")
            else "no record"
        )
        prmgr_txt = (
            f"{int(prmgr_tok.get('uncached_tokens') or 0):,} uncached "
            f"({int(prmgr_tok.get('cache_read_tokens') or 0):,} cache read)"
            if prmgr_tok and prmgr_tok.get("known")
            else "no record"
        )
        print(f"Daemon tokens (apart, all time): coordinator {coord_txt}; pr-mgr {prmgr_txt}.")
    if esc.get("followUps"):
        print(f"Follow-ups after an approval: {esc.get('followUps')} (not in the escape rate).")
    if esc.get("unclassified"):
        print(
            f"{esc.get('unclassified')} escape records from an older version are not in the "
            "rate yet. Run: coord_cli.py escapes --reclassify"
        )
    forced = kpis.get("forcedReady") or {}
    forced_events = card.get("forcedReadyEvents") or []
    forced_prs = int(forced.get("forcedPrs") or 0)
    ready_prs = int(forced.get("readyPrs") or 0)
    forced_evt_count = int(forced.get("forcedEvents") or len(forced_events))
    min_merged = int(forced.get("minMergedPrs") or 5)
    unmatched_count = int(forced.get("unmatchedCount") or 0)
    unmatched_suffix = f"; {unmatched_count} could not be matched" if unmatched_count > 0 else ""
    if forced_prs == 0:
        print(f"Forced Ready checks: none (0 of {ready_prs} PRs marked Ready{unmatched_suffix}).")
    else:
        print(
            f"Forced Ready checks: {forced_prs} of {ready_prs} PRs marked Ready "
            f"({forced_evt_count} event(s){unmatched_suffix})."
        )

    def _ready_escape_text(grp: dict[str, Any] | None) -> str:
        g = grp or {}
        e_cnt = int(g.get("escapes") or 0)
        m_cnt = int(g.get("mergedPrs") or 0)
        rate_val = g.get("ratePct")
        if rate_val is not None:
            return f"{rate_val}% ({e_cnt} of {m_cnt} merged PRs)"
        if esc.get("ratePct") is None and "ratePct" in esc:
            return f"— ({e_cnt} of {m_cnt} merged PRs)"
        return f"— ({e_cnt} of {m_cnt} merged PRs; too few for rate, need {min_merged})"

    def _clean_scorecard_text(raw: Any) -> str:
        out_chars: list[str] = []
        for ch in str(raw or ""):
            if ch in ("\n", "\r", "\t"):
                out_chars.append(" ")
            elif unicodedata.category(ch) in {"Cc", "Cf", "Zl", "Zp"}:
                out_chars.append("?")
            else:
                out_chars.append(ch)
        return re.sub(r"\s+", " ", "".join(out_chars)).strip()

    no_ready = forced.get("noReadyRecord") or {}
    no_ready_merged = int(no_ready.get("mergedPrs") or 0)
    no_ready_note = (
        f"; no Ready record: {int(no_ready.get('escapes') or 0)} of {no_ready_merged} merged PRs"
        if no_ready_merged > 0
        else ""
    )
    print(
        f"Escapes by Ready check: forced {_ready_escape_text(forced.get('forcedEscapes'))}; "
        f"checked {_ready_escape_text(forced.get('checkedEscapes'))}{no_ready_note}."
    )
    for ev in forced_events:
        pr_num = int(ev.get("pr") or 0)
        iss_num = int(ev.get("issue") or 0)
        ref = f"PR #{pr_num}" if pr_num > 0 else f"#{iss_num}"
        ts_txt = _clean_scorecard_text(ev.get("ts")) or "—"
        reason_txt = _clean_scorecard_text(ev.get("reason"))
        print(f"  - {ref} ({ts_txt}): {reason_txt}")
    omitted_forced = int((card.get("omitted") or {}).get("forcedReadyEvents") or 0)
    if omitted_forced > 0:
        print(
            f"  … showing {len(forced_events)} of {forced_evt_count} forced events; "
            f"run with --full to list all {forced_evt_count}."
        )
    gate_order = kpis.get("gateOrder") or {}
    gate_order_violations = card.get("gateOrderViolations") or []
    checked_units = int(gate_order.get("checkedUnits") or 0)
    viol_units = int(gate_order.get("violationUnits") or len(gate_order_violations))
    no_rec_units = int(gate_order.get("noRecordUnits") or 0)
    no_rec_suffix = f"; {no_rec_units} no record" if no_rec_units > 0 else ""
    if viol_units == 0:
        print(f"Gate event order: none (0 of {checked_units} merged units{no_rec_suffix}).")
    else:
        print(f"Gate event order: {viol_units} of {checked_units} merged units{no_rec_suffix}.")
    for item in gate_order_violations:
        issues_list = [int(x) for x in (item.get("issues") or []) if int(x or 0) > 0]
        issues_txt = ", ".join(f"#{n}" for n in issues_list) if issues_list else "#0"
        pr_num = int(item.get("pr") or 0)
        pr_txt = f" (PR#{pr_num})" if pr_num > 0 else ""
        rules_txt = "; ".join(
            _clean_scorecard_text(r.get("label") or r.get("detail") or f"Rule {r.get('rule')}")
            for r in (item.get("failedRules") or [])
        )
        ev_names = item.get("eventNames") or [
            e.get("event") for e in (item.get("events") or []) if isinstance(e, dict)
        ]
        events_txt = " -> ".join(_clean_scorecard_text(n) for n in ev_names if n)
        print(f"  - {issues_txt}{pr_txt}: {rules_txt} | events: {events_txt}")
    omitted_order = int((card.get("omitted") or {}).get("gateOrderViolations") or 0)
    if omitted_order > 0:
        print(
            f"  … showing {len(gate_order_violations)} of {viol_units} out-of-order units; "
            f"run with --full to list all {viol_units}."
        )
    health = card.get("pitfallHealth") or {}
    if health:
        print(
            f"Pitfalls file: {health.get('bulletCount', 0)} bullets, "
            f"{health.get('byteSize', 0)} bytes -> {health.get('status', 'unknown')}"
        )
    for idx, item in enumerate(card.get("operatorBrief") or [], start=1):
        print(f"\n{idx}. [{item.get('tierLabel')}] {item.get('title')}")
        print(f"   Saw: {item.get('evidence')}")
        print(f"   Do: {item.get('action')}")
        print(f"   Impact: {item.get('impact')}")
        print(f"   Why not the alternative: {item.get('risk')}")
    return 0


def cmd_pitfalls(args: argparse.Namespace) -> int:
    repo_root, cfg, remote, gh_cli, _ = _runtime_context(args)
    pitfalls_path = resolve_pitfalls_path(repo_root, args.pitfalls_file)
    raw_md = pitfalls_path.read_text(encoding="utf-8") if pitfalls_path.is_file() else ""
    if getattr(args, "add", None) is not None:
        return _cmd_pitfalls_add(args, repo_root=repo_root, pitfalls_path=pitfalls_path)
    if not pitfalls_path.is_file():
        if getattr(args, "audit", False):
            missing = {"path": str(pitfalls_path), "exists": False, **audit_pitfalls_markdown("")}
            print(json.dumps(missing, indent=2) if args.json else "No review-pitfalls.md yet.")
            return 0
        payload = {
            "path": str(pitfalls_path),
            "exists": False,
            "issue": args.issue,
            "areas": [],
            "filtered": False,
            "sections_kept": 0,
            "sections_total": 0,
            "markdown": "",
        }
        if args.json:
            print(json.dumps(payload, indent=2))
        return 0

    if getattr(args, "audit", False):
        health = {"path": str(pitfalls_path), "exists": True, **audit_pitfalls_markdown(raw_md)}
        if args.json:
            print(json.dumps(health, indent=2))
        else:
            print(
                f"{pitfalls_path.name}: {health['bulletCount']} bullets "
                f"(budget {health['maxBullets']}), {health['byteSize']} bytes "
                f"(budget {health['maxBytes']}), {health['untaggedBullets']} without an "
                f"[area:*] tag -> {health['status']}"
            )
            for area, count in health["byAreaCounts"].items():
                print(f"  {area}: {count}")
        return 0
    area_list: list[str] = []
    for raw_item in args.area or []:
        for part in str(raw_item).split(","):
            norm = _normalize_area_slug(part)
            if norm:
                label = f"area:{norm}"
                if label not in area_list:
                    area_list.append(label)

    include_all = bool(args.all)
    if not include_all and not area_list and args.issue is not None:
        backlog_source = resolve_backlog_source(repo_root, cfg)
        if backlog_source in {"local", "command"}:
            try:
                tickets = (
                    load_local_markdown_tickets(repo_root, cfg)
                    if backlog_source == "local"
                    else load_command_tickets(repo_root, cfg)
                )
                match = next((t for t in tickets if t["number"] == int(args.issue)), None)
                for lname in (match or {}).get("labels") or []:
                    if str(lname).strip().lower().startswith("area:"):
                        norm = f"area:{_normalize_area_slug(str(lname))}"
                        if norm not in area_list:
                            area_list.append(norm)
                if not area_list:
                    include_all = True
            except Exception:
                include_all = True
        else:
            # 1. Reuse cached issue labels from gh_meta_cache.json when available (0 API calls).
            raw_labels_found: list[str] | None = None
            cached_issue = read_gh_meta_cache(repo_root).get("issues", {}).get(str(int(args.issue)))
            if isinstance(cached_issue, dict) and isinstance(cached_issue.get("labels"), list):
                raw_labels_found = [str(lbl or "").strip() for lbl in cached_issue["labels"]]

            # 2. Otherwise query GitHub REST directly (0 GraphQL points).
            if raw_labels_found is None:
                try:
                    rest_iss = gh_rest_json(
                        gh_cli,
                        f"repos/{remote.owner}/{remote.name}/issues/{int(args.issue)}",
                        host=remote.host,
                    )
                    if isinstance(rest_iss, dict) and isinstance(rest_iss.get("labels"), list):
                        raw_labels_found = [
                            str(lbl.get("name") if isinstance(lbl, dict) else lbl).strip()
                            for lbl in rest_iss["labels"]
                        ]
                except Exception:
                    raw_labels_found = None

            # 3. Only fall back to GraphQL if REST failed and GraphQL budget/cooldown is clear.
            if raw_labels_found is None:
                min_remaining = _resolve_graphql_min_remaining(cfg)
                budget_state = _probe_graphql_budget_if_needed(
                    repo_root,
                    remote,
                    gh_cli=gh_cli,
                    min_remaining=min_remaining,
                )
                if not budget_state["active"]:
                    try:
                        iss_resp = gql(
                            """
                            query($o:String!, $r:String!, $i:Int!) {
                              rateLimit { limit remaining resetAt }
                              repository(owner: $o, name: $r) {
                                issue(number: $i) {
                                  number
                                  labels(first: 25) { nodes { name } }
                                }
                              }
                            }
                            """,
                            gh_cli=gh_cli,
                            host=remote.host,
                            o=remote.owner,
                            r=remote.name,
                            i=int(args.issue),
                        )
                        _observe_graphql_rate_limit(
                            iss_resp,
                            host=remote.host,
                            repo_root=repo_root,
                            min_remaining=min_remaining,
                        )
                        iss_node = ((iss_resp.get("data") or {}).get("repository") or {}).get(
                            "issue"
                        ) or {}
                        raw_labels_found = [
                            str(lbl.get("name") or "").strip()
                            for lbl in ((iss_node.get("labels") or {}).get("nodes") or [])
                        ]
                    except RuntimeError as exc:
                        if isinstance(exc, GraphQLRateLimitError) or _is_graphql_rate_limit_error(
                            str(exc)
                        ):
                            _record_graphql_cooldown(repo_root, remote, gh_cli=gh_cli)
                        include_all = True
                    except (Exception, SystemExit):
                        include_all = True
                else:
                    include_all = True

            if raw_labels_found is not None:
                for lname in raw_labels_found:
                    if lname.lower().startswith("area:"):
                        norm = f"area:{_normalize_area_slug(lname)}"
                        if norm not in area_list:
                            area_list.append(norm)
                if not area_list:
                    include_all = True

    res = filter_pitfalls_markdown(raw_md, area_list, include_all=include_all)
    payload = {
        "path": str(pitfalls_path),
        "exists": True,
        "issue": args.issue,
        "areas": area_list,
        **res,
    }
    if args.json:
        print(json.dumps(payload, indent=2))
    else:
        print(res["markdown"], end="")
    return 0


def _clean_audit_text(raw: Any) -> str:
    out_chars: list[str] = []
    for ch in str(raw or ""):
        if ch in ("\n", "\r", "\t"):
            out_chars.append(" ")
        elif unicodedata.category(ch) in {"Cc", "Cf", "Zl", "Zp"}:
            out_chars.append("?")
        else:
            out_chars.append(ch)
    return re.sub(r"\s+", " ", "".join(out_chars)).strip()


def cmd_audit_project_data(args: argparse.Namespace) -> int:
    """List (and optionally remove with verified copies) saved data with no local evidence."""
    remove_mode = bool(getattr(args, "remove", False))
    raw_fp = getattr(args, "report_fingerprint", None)
    raw_marks = list(getattr(args, "remove_mark", None) or [])
    raw_lanes = list(getattr(args, "remove_lane", None) or [])

    def _fail_msg(message: str, *, file_path: str = "") -> int:
        if args.json:
            err_payload: dict[str, Any] = {
                "ok": False,
                "errors": [{"file": file_path, "message": message}],
            }
            if remove_mode:
                err_payload["copies"] = []
            print(json.dumps(err_payload, indent=2))
        else:
            print(_clean_audit_text(message) if remove_mode else message, file=sys.stderr)
        return 2

    if not remove_mode and (raw_fp is not None or raw_marks or raw_lanes):
        return _fail_msg(
            "audit-project-data: --report-fingerprint, --remove-mark, and --remove-lane "
            "require --remove."
        )

    clean_fp = ""
    if remove_mode:
        if raw_fp is None or not str(raw_fp).strip():
            return _fail_msg(
                "audit-project-data --remove requires --report-fingerprint <sha256> from "
                "the read-only audit run."
            )
        clean_fp = str(raw_fp).strip().lower()
        if not re.fullmatch(r"[0-9a-f]{64}", clean_fp):
            return _fail_msg(
                "audit-project-data --remove: --report-fingerprint must be a 64-character "
                "hex SHA-256 fingerprint from the read-only audit run."
            )

    raw_dir = getattr(args, "sub_repo_dir", None) or getattr(args, "repo_dir", None)
    if raw_dir is not None and not str(raw_dir).strip():
        return _fail_msg("audit-project-data: --repo-dir was given an empty folder name.")
    if raw_dir is not None:
        target_path = Path(str(raw_dir)).expanduser().resolve()
        if not target_path.is_dir():
            return _fail_msg(
                f"Target folder does not exist or is not a directory: {target_path}",
                file_path=str(target_path),
            )
        repo_root = discover_repo_root(target_path)
    else:
        repo_root = discover_repo_root()

    board_main = SCRIPT_DIR.parents[2] / "sidecars" / "board" / "main.mjs"
    node_bin = shutil.which("node")
    if not board_main.is_file():
        return _fail_msg(
            f"The board sidecar was not found at {board_main}. The audit-project-data command "
            "needs the full plugin checkout, not the skill folder alone."
        )
    if not node_bin:
        return _fail_msg(
            "Node.js was not found on PATH. The project data audit is run by the board sidecar."
        )

    env = dict(os.environ)
    explicit_cfg = getattr(args, "sub_config_file", None) or getattr(args, "config_file", None)
    if explicit_cfg is not None and str(explicit_cfg).strip():
        cfg_candidate = Path(str(explicit_cfg).strip()).expanduser().resolve()
        if not cfg_candidate.is_file():
            return _fail_msg(
                f"Coordinator config file not found: {cfg_candidate}",
                file_path=str(cfg_candidate),
            )
        env["COORDINATOR_CONFIG_PATH"] = str(cfg_candidate)

    cmd = [
        str(node_bin),
        str(board_main),
        "--audit-project-data",
        "--repo-dir",
        str(repo_root),
    ]
    if remove_mode:
        cmd += ["--remove", "--report-fingerprint", clean_fp]
        for mark in raw_marks:
            cmd += ["--remove-mark", str(mark)]
        for lane in raw_lanes:
            cmd += ["--remove-lane", str(lane)]

    def _invoke_node() -> tuple[int, str, str]:
        try:
            proc = subprocess.run(
                cmd, capture_output=True, text=True, timeout=60, env=env, check=False
            )
            return proc.returncode, proc.stdout, proc.stderr
        except subprocess.TimeoutExpired:
            return -1, "", "The board sidecar did not answer within 60 seconds."

    if remove_mode:
        op_lock_path = repo_root / DEFAULT_RUNTIME_REL / "operator_state.json.lock"
        tmp_lock_name = (
            "swarm-coord-audit-remove-"
            + hashlib.sha256(str(repo_root).encode("utf-8")).hexdigest()[:16]
            + ".lock"
        )
        tmp_lock_path = Path(tempfile.gettempdir()) / tmp_lock_name
        with tmp_lock_path.open("a+", encoding="utf-8") as tmp_fh:
            try:
                fcntl.flock(tmp_fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return _fail_msg(
                    "Another audit-project-data --remove run is active on this project."
                )
            try:
                if op_lock_path.exists():
                    with op_lock_path.open("r+", encoding="utf-8") as op_fh:
                        try:
                            fcntl.flock(op_fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                        except BlockingIOError:
                            return _fail_msg(
                                "Another command holds runtime/operator_state.json.lock; "
                                "try again when it finishes.",
                                file_path=str(op_lock_path),
                            )
                        try:
                            rc, stdout_txt, stderr_txt = _invoke_node()
                        finally:
                            fcntl.flock(op_fh.fileno(), fcntl.LOCK_UN)
                else:
                    rc, stdout_txt, stderr_txt = _invoke_node()
            finally:
                fcntl.flock(tmp_fh.fileno(), fcntl.LOCK_UN)
                with contextlib.suppress(OSError):
                    tmp_lock_path.unlink()
    else:
        rc, stdout_txt, stderr_txt = _invoke_node()

    if rc == -1:
        return _fail_msg(stderr_txt)

    report: dict[str, Any] | None = None
    if stdout_txt.strip().startswith("{"):
        with contextlib.suppress(json.JSONDecodeError):
            parsed = json.loads(stdout_txt)
            if isinstance(parsed, dict):
                report = parsed

    if report is None:
        if rc != 0:
            msg = (stderr_txt or stdout_txt).strip()[:500] or "The board sidecar failed."
            return _fail_msg(msg)
        return _fail_msg("The board sidecar did not return JSON.")

    if remove_mode:
        if args.json:
            print(json.dumps(report, indent=2))
            return 0 if report.get("ok") else 2

        def _format_remove_row(row: dict[str, Any]) -> str:
            iss_num = int(row.get("issue") or 0)
            row_slug = _clean_audit_text(row.get("repoSlug")) or "unknown"
            title_txt = _clean_audit_text(row.get("title"))
            reason_txt = _clean_audit_text(row.get("reason"))
            if row.get("isWorkLane"):
                ws_slug = _clean_audit_text(row.get("workstreamSlug")) or "unknown"
                label_txt = f"lane {ws_slug} ({row_slug}#{iss_num})"
            else:
                key_txt = _clean_audit_text(row.get("key")) or f"{row_slug}#{iss_num}"
                label_txt = key_txt
            title_part = f" [{title_txt}]" if title_txt else ""
            return f"{label_txt}{title_part} — {reason_txt}"

        copies_list = report.get("copies") or []
        if not report.get("ok"):
            saw_board_running = False
            saw_review_hint = False
            for err in report.get("errors") or []:
                msg = _clean_audit_text(err.get("message") or err.get("file"))
                if "board sidecar" in msg.lower() or "main.mjs" in msg.lower():
                    saw_board_running = True
                if "Review & clean up" in msg:
                    saw_review_hint = True
                print(msg, file=sys.stderr)
            if saw_board_running and not saw_review_hint:
                print(
                    'Use "Review & clean up…" on the board notice, '
                    "or close the board and run again.",
                    file=sys.stderr,
                )
            if report.get("removed"):
                removed_items = report.get("removedItems") or {}
                print("Already removed from replaced file(s):", file=sys.stderr)
                for row in removed_items.get("historyRows") or []:
                    print(f"  - history row: {_format_remove_row(row)}", file=sys.stderr)
                for lane in removed_items.get("workLanes") or []:
                    print(f"  - work lane: {_format_remove_row(lane)}", file=sys.stderr)
                for banner in removed_items.get("dismissedBanners") or []:
                    b_key = _clean_audit_text(banner.get("key"))
                    b_reason = _clean_audit_text(banner.get("reason"))
                    print(f"  - dismissed banner: {b_key} — {b_reason}", file=sys.stderr)
                for mark in removed_items.get("scorecardMarks") or []:
                    m_field = _clean_audit_text(mark.get("field"))
                    m_key = _clean_audit_text(mark.get("key"))
                    m_reason = _clean_audit_text(mark.get("reason"))
                    print(
                        f"  - Scorecard mark: {m_field}: {m_key} — {m_reason}",
                        file=sys.stderr,
                    )
                unchanged = report.get("unchangedFiles") or []
                if unchanged:
                    print("Unchanged files:", file=sys.stderr)
                    for u_path in unchanged:
                        print(f"  - {_clean_audit_text(u_path)}", file=sys.stderr)
                print(
                    "Run audit-project-data again from a fresh report to finish.",
                    file=sys.stderr,
                )
            if copies_list:
                print("Copies kept:", file=sys.stderr)
                for copy_rec in copies_list:
                    c_path = _clean_audit_text(copy_rec.get("copy"))
                    o_path = _clean_audit_text(copy_rec.get("original"))
                    print(f"  - {c_path} (from {o_path})", file=sys.stderr)
            return 2

        if not report.get("removed"):
            print("Nothing to remove; no files changed and no copies made.")
        else:
            removed_items = report.get("removedItems") or {}
            for row in removed_items.get("historyRows") or []:
                print(f"Removed history row: {_format_remove_row(row)}")
            for lane in removed_items.get("workLanes") or []:
                print(f"Removed work lane: {_format_remove_row(lane)}")
            for banner in removed_items.get("dismissedBanners") or []:
                b_key = _clean_audit_text(banner.get("key"))
                b_reason = _clean_audit_text(banner.get("reason"))
                print(f"Removed dismissed banner: {b_key} — {b_reason}")
            for mark in removed_items.get("scorecardMarks") or []:
                m_field = _clean_audit_text(mark.get("field"))
                m_key = _clean_audit_text(mark.get("key"))
                m_reason = _clean_audit_text(mark.get("reason"))
                print(f"Removed Scorecard mark: {m_field}: {m_key} — {m_reason}")
            print("Copies kept:")
            for copy_rec in copies_list:
                c_path = _clean_audit_text(copy_rec.get("copy"))
                o_path = _clean_audit_text(copy_rec.get("original"))
                print(f"  - {c_path} (from {o_path})")

        for row in report.get("keptForManualCheck") or []:
            print(f"Kept for manual check: {_format_remove_row(row)}")
        untouched = report.get("untouched") or {}
        for lane in untouched.get("workLanes") or []:
            print(f"Untouched work lane (pass --remove-lane to remove): {_format_remove_row(lane)}")
        for mark in untouched.get("scorecardMarks") or []:
            m_field = _clean_audit_text(mark.get("field"))
            m_key = _clean_audit_text(mark.get("key"))
            print(f"Untouched Scorecard mark (pass --remove-mark to remove): {m_field}: {m_key}")
        return 0

    if args.json:
        print(json.dumps(report, indent=2))
        if not report.get("ok"):
            return 2
        return 1 if report.get("hasFindings") else 0

    if not report.get("ok"):
        for err in report.get("errors") or []:
            print(_clean_audit_text(err.get("message") or err.get("file")), file=sys.stderr)
        return 2

    repo_info = report.get("repo") or {}
    slug_txt = _clean_audit_text(repo_info.get("repoSlug")) or "unknown"
    root_txt = _clean_audit_text(repo_info.get("repoRoot") or repo_root)
    print(f"Audit for {slug_txt} ({root_txt})")

    sources = report.get("evidenceSources") or {}
    read_labels = ", ".join(
        _clean_audit_text(s.get("label")) for s in (sources.get("read") or []) if s.get("label")
    )
    absent_labels = ", ".join(
        _clean_audit_text(s.get("label")) for s in (sources.get("absent") or []) if s.get("label")
    )
    print(f"Evidence read: {read_labels or 'none'}")
    print(f"Evidence absent: {absent_labels or 'none'}")

    old_info = report.get("oldSharedFile") or {}
    if old_info.get("found"):
        had_state = old_info.get("hadStateFile")
        had_txt = (
            f" (hadStateFile: {'true' if had_state else 'false'})"
            if isinstance(had_state, bool)
            else ""
        )
        print(f"Old shared operator state: {_clean_audit_text(old_info.get('path'))}{had_txt}")
    else:
        print("Old shared operator state: absent")

    for skip in report.get("skippedLines") or []:
        print(
            f"Skipped malformed lines: {int(skip.get('count') or 0)} in "
            f"{_clean_audit_text(skip.get('file'))}"
        )

    def _format_row_line(row: dict[str, Any]) -> str:
        iss_num = int(row.get("issue") or 0)
        row_slug = _clean_audit_text(row.get("repoSlug")) or slug_txt
        title_txt = _clean_audit_text(row.get("title"))
        reason_txt = _clean_audit_text(row.get("reason"))
        if row.get("isWorkLane"):
            ws_slug = _clean_audit_text(row.get("workstreamSlug")) or "unknown"
            label_txt = f"lane {ws_slug} (#{iss_num}, {row_slug})"
        else:
            label_txt = f"#{iss_num} ({row_slug})"
        title_part = f" [{title_txt}]" if title_txt else ""
        return f"  - {label_txt}{title_part} — {reason_txt}"

    rows = report.get("historyRows") or []
    if not rows:
        print("History rows with no evidence: none")
    else:
        print(f"History rows with no evidence ({len(rows)}):")
        for row in rows:
            print(_format_row_line(row))

    diff_rows = report.get("nameDiffersWithEvidence") or []
    if not diff_rows:
        print("Rows whose project name differs with evidence here: none")
    else:
        print(
            "Rows whose project name differs with evidence here (check by hand) "
            f"({len(diff_rows)}):"
        )
        for row in diff_rows:
            print(_format_row_line(row))

    banners = report.get("dismissedBanners") or []
    if not banners:
        print("Dismissed banners for other or unknown swarms: none")
    else:
        print(f"Dismissed banners for other or unknown swarms ({len(banners)}):")
        for banner in banners:
            b_key = _clean_audit_text(banner.get("key"))
            b_reason = _clean_audit_text(banner.get("reason"))
            print(f"  - {b_key} — {b_reason}")

    marks = report.get("scorecardMarks") or []
    if not marks:
        print("Scorecard marks matching old shared file: none")
    else:
        print(f"Scorecard marks matching old shared file ({len(marks)}):")
        for mark in marks:
            m_field = _clean_audit_text(mark.get("field"))
            m_key = _clean_audit_text(mark.get("key"))
            m_reason = _clean_audit_text(mark.get("reason"))
            print(f"  - {m_field}: {m_key} — {m_reason}")

    print(f"Report fingerprint: {_clean_audit_text(report.get('reportFingerprint'))}")

    return 1 if report.get("hasFindings") else 0


def _compact_expired_runtime_records(repo_root: Path, cfg: dict[str, Any]) -> dict[str, int]:
    """Archive completed MERGED ticket rows older than merged_retention_hours into archive.jsonl."""
    raw_hours = cfg.get("merged_retention_hours", 24)
    try:
        retention_hours = float(raw_hours) if raw_hours is not None else 24.0
    except (TypeError, ValueError):
        retention_hours = 24.0
    if retention_hours <= 0:
        return {"archived_issues": 0, "archived_rows": 0}

    runtime_dir = (repo_root / DEFAULT_RUNTIME_REL).resolve()
    tr_path = runtime_dir / "transitions.jsonl"
    if not tr_path.is_file():
        return {"archived_issues": 0, "archived_rows": 0}

    now = _utc_now()
    cutoff_seconds = retention_hours * 3600.0

    tr_rows: list[tuple[str, dict[str, Any] | None]] = []
    latest_by_issue: dict[int, tuple[str, datetime | None, int]] = {}
    for idx, ln in enumerate(tr_path.read_text(encoding="utf-8").splitlines()):
        if not ln.strip():
            continue
        try:
            obj = json.loads(ln)
        except json.JSONDecodeError:
            tr_rows.append((ln, None))
            continue
        tr_rows.append((ln, obj))
        iss = int(obj.get("issue") or 0)
        if iss <= 0:
            continue
        ev = str(obj.get("event") or "").upper()
        dt = parse_iso_timestamp(str(obj.get("ts") or ""))
        seq = int(obj.get("seq") or idx)
        prev = latest_by_issue.get(iss)
        if prev is None or seq >= prev[2]:
            latest_by_issue[iss] = (ev, dt, seq)

    expired_issues: set[int] = set()
    for iss, (ev, dt, _) in latest_by_issue.items():
        if ev == "MERGED" and dt is not None and (now - dt).total_seconds() > cutoff_seconds:
            expired_issues.add(iss)

    if not expired_issues:
        return {"archived_issues": 0, "archived_rows": 0}

    archive_path = runtime_dir / "archive.jsonl"
    bd_path = runtime_dir / "board.jsonl"
    now_iso = now.strftime("%Y-%m-%dT%H:%M:%SZ")
    archived_entries: list[str] = []
    kept_tr_lines: list[str] = []

    tombstone_patch: dict[str, dict[str, Any]] = {}
    for raw_ln, obj in tr_rows:
        if obj is not None and int(obj.get("issue") or 0) in expired_issues:
            iss_num = int(obj["issue"])
            if str(obj.get("event") or "").upper() == "MERGED":
                tombstone_patch[str(iss_num)] = {
                    "terminal": True,
                    "merged_pr": obj.get("pr"),
                    "merged_at": obj.get("ts") or now_iso,
                    "seq": obj.get("seq"),
                }
            archived_entries.append(
                json.dumps({"archive_kind": "transition", "archived_at": now_iso, **obj})
            )
        else:
            kept_tr_lines.append(raw_ln)

    kept_bd_lines: list[str] = []
    has_bd = bd_path.is_file()
    if has_bd:
        for raw_ln in bd_path.read_text(encoding="utf-8").splitlines():
            if not raw_ln.strip():
                continue
            try:
                b_obj = json.loads(raw_ln)
            except json.JSONDecodeError:
                kept_bd_lines.append(raw_ln)
                continue
            b_iss = int(b_obj.get("issue") or 0)
            if b_iss in expired_issues:
                archived_entries.append(
                    json.dumps({"archive_kind": "board", "archived_at": now_iso, **b_obj})
                )
            else:
                kept_bd_lines.append(raw_ln)

    runtime_dir.mkdir(parents=True, exist_ok=True)
    with archive_path.open("a+", encoding="utf-8") as arch_fh:
        fcntl.flock(arch_fh.fileno(), fcntl.LOCK_EX)
        try:
            if archived_entries:
                arch_fh.seek(0, os.SEEK_END)
                arch_fh.write("\n".join(archived_entries) + "\n")
                arch_fh.flush()
            tr_tmp = runtime_dir / ".transitions.jsonl.tmp"
            tr_tmp.write_text(
                ("\n".join(kept_tr_lines) + "\n") if kept_tr_lines else "",
                encoding="utf-8",
            )
            tr_tmp.replace(tr_path)
            if has_bd:
                bd_tmp = runtime_dir / ".board.jsonl.tmp"
                bd_tmp.write_text(
                    ("\n".join(kept_bd_lines) + "\n") if kept_bd_lines else "",
                    encoding="utf-8",
                )
                bd_tmp.replace(bd_path)
        finally:
            fcntl.flock(arch_fh.fileno(), fcntl.LOCK_UN)

    if tombstone_patch:
        update_gh_meta_cache(repo_root, tombstones=tombstone_patch)

    return {"archived_issues": len(expired_issues), "archived_rows": len(archived_entries)}


def _ls_base_url(addr: str) -> str:
    """Normalize the Language Server address to `scheme://host[:port]`.

    Accepts bare `host:port` as well as full `http://` or `https://` URLs. HTTPS is used
    only when the address asks for it.
    """
    text = (addr or "").strip()
    if not text:
        return ""
    if not re.match(r"^[a-z][a-z0-9+.-]*://", text, re.IGNORECASE):
        text = f"http://{text}"
    try:
        parts = urlparse(text)
    except ValueError:
        return ""
    if not parts.netloc:
        return ""
    scheme = "https" if parts.scheme.lower() == "https" else "http"
    return f"{scheme}://{parts.netloc}"


def _call_ls_rpc(method: str, body: dict[str, Any] | None = None) -> dict[str, Any] | None:
    """Query the local host Language Server ConnectRPC JSON endpoint when env vars exist."""
    addr = (os.environ.get("ANTIGRAVITY_LS_ADDRESS") or "").strip()
    csrf = (os.environ.get("ANTIGRAVITY_CSRF_TOKEN") or "").strip()
    if not addr or not csrf:
        return None
    base_url = _ls_base_url(addr)
    if not base_url:
        return None
    url = f"{base_url}/exa.language_server_pb.LanguageServerService/{method}"
    payload = json.dumps(body or {}).encode("utf-8")
    req = urllib_request.Request(
        url,
        data=payload,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "x-codeium-csrf-token": csrf,
        },
    )
    try:
        with urllib_request.urlopen(req, timeout=4.0) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except Exception:
        return None


def _classify_vendor_and_tier(raw: str) -> tuple[str, str, int]:
    """Return (vendor_family, tier, cost_rank) for a model ID or label."""
    text = (raw or "").strip()
    lower = text.lower()
    if re.search(r"claude|anthropic|opus|sonnet|haiku", lower):
        vendor = "Claude"
    elif re.search(r"gemini|flash|\bpro\b|ultra", lower):
        vendor = "Gemini"
    elif re.search(r"gpt|openai|\bo[134]\b", lower):
        vendor = "OpenAI"
    else:
        vendor = "Other"

    if re.search(r"\b(?:lite|nano|mini|haiku)\b|flash[-_\s]?lite", lower):
        tier = "lite"
    elif re.search(r"\bflash\b", lower):
        tier = "flash"
    else:
        tier = "frontier"

    # Prefer newer frontier coding pools over Max thinking tiers and legacy 3.1-pro
    if re.search(r"\bmax\b", lower):
        cost_rank = 2
    elif (re.search(r"\bopus\b", lower) and "sonnet" not in lower) or re.search(
        r"gemini[-_.\s]*3\.1[-_.\s]*pro", lower
    ):
        cost_rank = 1
    else:
        cost_rank = 0
    return vendor, tier, cost_rank


QUOTA_FIVE_HOUR_MAX_HOURS = 6.0
QUOTA_WEEKLY_MIN_HOURS = 120.0
_QUOTA_UNIT_HOURS = {"w": 168.0, "d": 24.0, "h": 1.0, "m": 1.0 / 60.0, "s": 1.0 / 3600.0}


def _parse_quota_window_hours(raw: Any) -> float | None:
    """Parse a quota window such as '5h', '7d', '168h', 'PT5H', or 'Weekly limit' into hours."""
    text = str(raw or "").strip().lower()
    if not text:
        return None
    m = re.fullmatch(r"p?t?(\d+(?:\.\d+)?)\s*(w|d|h|m|s)[a-z]*", text)
    if m:
        return float(m.group(1)) * _QUOTA_UNIT_HOURS[m.group(2)]
    if re.search(r"\bweek", text):
        return 168.0
    if re.search(r"\bfive[\s_-]*hour|\b5[\s_-]*h(?:ou)?r?s?\b", text):
        return 5.0
    if re.search(r"\b(?:daily|day)\b", text):
        return 24.0
    return None


def classify_quota_window_kind(
    window: Any = "",
    display_name: Any = "",
    reset_time: Any = None,
    *,
    now_ts: float | None = None,
) -> str:
    """Return '5h', '7d', another horizon such as '20h', or '' when nothing is known.

    A declared window wins. Without one, the reset horizon decides: more than six hours
    away is treated as the weekly window and anything sooner as the five-hour window.
    """
    hours = _parse_quota_window_hours(window)
    if hours is None:
        hours = _parse_quota_window_hours(display_name)
    if hours is not None:
        if hours <= QUOTA_FIVE_HOUR_MAX_HOURS:
            return "5h"
        if hours >= QUOTA_WEEKLY_MIN_HOURS:
            return "7d"
        return f"{hours:g}h"
    reset_ts = _coerce_epoch_float(reset_time) if reset_time else 0.0
    if reset_ts <= 0:
        return ""
    now = time.time() if now_ts is None else float(now_ts)
    return "7d" if (reset_ts - now) > QUOTA_FIVE_HOUR_MAX_HOURS * 3600.0 else "5h"


def quota_window_label(kind: str) -> str:
    if kind == "7d":
        return "Weekly"
    return kind or "quota"


def _normalize_quota_summary(resp: Any, *, now_ts: float | None = None) -> list[dict[str, Any]]:
    """Flatten RetrieveUserQuotaSummary into pools, each with one entry per quota window."""
    inner = resp.get("response") if isinstance(resp, dict) else None
    if not isinstance(inner, dict):
        inner = resp if isinstance(resp, dict) else {}
    raw_groups = inner.get("groups")
    if not isinstance(raw_groups, list) or not raw_groups:
        legacy = inner.get("buckets")
        raw_groups = [{"displayName": "", "buckets": legacy}] if isinstance(legacy, list) else []
    pools: list[dict[str, Any]] = []
    for group in raw_groups:
        if not isinstance(group, dict):
            continue
        windows: list[dict[str, Any]] = []
        for bucket in group.get("buckets") or []:
            if not isinstance(bucket, dict) or bucket.get("disabled"):
                continue
            rem = bucket.get("remainingFraction")
            if not isinstance(rem, (int, float)) or isinstance(rem, bool):
                continue
            reset_time = bucket.get("resetTime") or None
            kind = classify_quota_window_kind(
                bucket.get("window"), bucket.get("displayName"), reset_time, now_ts=now_ts
            )
            windows.append(
                {
                    "bucket_id": str(bucket.get("bucketId") or ""),
                    "kind": kind,
                    "label": quota_window_label(kind),
                    "pct": round(float(rem) * 100),
                    "reset_time": reset_time,
                }
            )
        if not windows:
            continue
        description = str(group.get("description") or "")
        m_members = re.search(r"models within this group:\s*(.+)$", description, re.IGNORECASE)
        members = (
            [part.strip() for part in m_members.group(1).split(", ") if part.strip()]
            if m_members
            else []
        )
        pools.append(
            {
                "display_name": str(group.get("displayName") or "").strip(),
                "members": members,
                "windows": windows,
            }
        )
    return pools


def _quota_pool_for_model(
    pools: list[dict[str, Any]], label: str, reset_time: Any
) -> dict[str, Any] | None:
    wanted = (label or "").strip().lower()
    if wanted:
        for pool in pools:
            if any(wanted == str(member).strip().lower() for member in pool["members"]):
                return pool
    if reset_time:
        for pool in pools:
            if any(w.get("reset_time") == reset_time for w in pool["windows"]):
                return pool
    return None


def effective_quota(windows: list[dict[str, Any]]) -> dict[str, Any]:
    """Collapse quota windows to the tightest one while keeping weekly and five-hour values."""
    known = [w for w in windows if isinstance(w.get("pct"), (int, float))]
    out: dict[str, Any] = {
        "pct": None,
        "reset_time": None,
        "window_kind": "",
        "weekly_pct": None,
        "weekly_reset_time": None,
        "five_hour_pct": None,
        "five_hour_reset_time": None,
        "quota_windows": [dict(w) for w in windows],
    }
    if not known:
        return out
    # On a tie the window that resets later is the one that holds work back longer.
    binding = min(
        known, key=lambda w: (int(w["pct"]), -_coerce_epoch_float(w.get("reset_time") or 0))
    )
    out["pct"] = int(binding["pct"])
    out["reset_time"] = binding.get("reset_time")
    out["window_kind"] = str(binding.get("kind") or "")
    for key, kind in (("weekly", "7d"), ("five_hour", "5h")):
        matches = [w for w in known if w.get("kind") == kind]
        if matches:
            tight = min(matches, key=lambda w: int(w["pct"]))
            out[f"{key}_pct"] = int(tight["pct"])
            out[f"{key}_reset_time"] = tight.get("reset_time")
    return out


_MODEL_QUOTA_KEYS = (
    "pct",
    "reset_time",
    "window_kind",
    "weekly_pct",
    "weekly_reset_time",
    "five_hour_pct",
    "five_hour_reset_time",
    "quota_windows",
    "quota_pool",
    "quota_source",
)


def _model_quota_fields(q_meta: dict[str, Any]) -> dict[str, Any]:
    return {key: q_meta.get(key) for key in _MODEL_QUOTA_KEYS}


def compute_cross_family_status(
    models: list[dict[str, Any]],
    *,
    cross_family_review: bool = True,
    min_quota_pct: int = 15,
) -> dict[str, Any]:
    """Report whether cross-family review is on, off, or on but held back by low quota."""
    frontier = [m for m in models if m.get("tier") == "frontier"] or list(models)
    family_pct: dict[str, int | None] = {}
    family_reset: dict[str, Any] = {}
    for m in frontier:
        fam = str(m.get("vendor_family") or "")
        if fam not in {"Claude", "Gemini", "OpenAI"}:
            continue
        pct = m.get("pct")
        if not isinstance(pct, (int, float)):
            family_pct.setdefault(fam, None)
            continue
        prev = family_pct.get(fam)
        if prev is None or int(pct) > prev:
            family_pct[fam] = int(pct)
            family_reset[fam] = m.get("reset_time")
    healthy = sorted(f for f, v in family_pct.items() if v is None or v >= min_quota_pct)
    below = sorted(f for f, v in family_pct.items() if v is not None and v < min_quota_pct)
    if not cross_family_review:
        state = "off"
    elif below and len(healthy) < 2:
        state = "reserve"
    else:
        state = "on"
    resets = sorted(str(family_reset[f]) for f in below if family_reset.get(f))
    return {
        "state": state,
        "min_cross_family_quota_pct": min_quota_pct,
        "family_pct": family_pct,
        "healthy_families": healthy,
        "families_below_floor": below,
        "next_reset_time": resets[0] if resets else None,
    }


def discover_available_models() -> list[dict[str, Any]]:
    """Join GetAvailableModels catalog IDs with GetCascadeModelConfigData live quota pools."""
    avail_resp = _call_ls_rpc("GetAvailableModels", {}) or {}
    cascade_resp = _call_ls_rpc("GetCascadeModelConfigData", {}) or {}
    # The quota summary lists every window (for example weekly and five-hour) per shared pool,
    # while quotaInfo on a model carries only one of them.
    quota_pools = _normalize_quota_summary(_call_ls_rpc("RetrieveUserQuotaSummary", {}) or {})

    resp_inner = avail_resp.get("response") if isinstance(avail_resp, dict) else {}
    if not isinstance(resp_inner, dict):
        resp_inner = {}
    catalog_models = resp_inner.get("models") or {}
    if not isinstance(catalog_models, dict):
        catalog_models = {}

    ordered_ids: list[str] = []
    seen_ids: set[str] = set()
    for sort_entry in resp_inner.get("agentModelSorts") or []:
        for group in (sort_entry or {}).get("groups") or []:
            for mid in (group or {}).get("modelIds") or []:
                s_mid = str(mid or "").strip()
                if s_mid and s_mid not in seen_ids:
                    seen_ids.add(s_mid)
                    ordered_ids.append(s_mid)
    for mid in sorted(catalog_models):
        s_mid = str(mid or "").strip()
        if s_mid and s_mid not in seen_ids:
            seen_ids.add(s_mid)
            ordered_ids.append(s_mid)

    by_placeholder: dict[str, dict[str, Any]] = {}
    for cfg in (
        cascade_resp.get("clientModelConfigs") if isinstance(cascade_resp, dict) else []
    ) or []:
        if not isinstance(cfg, dict):
            continue
        moa = cfg.get("modelOrAlias") or {}
        enum_key = str(moa.get("model") or moa.get("alias") or cfg.get("model") or "").strip()
        if not enum_key:
            continue
        q_info = cfg.get("quotaInfo") or {}
        rem = q_info.get("remainingFraction")
        pct = round(float(rem) * 100) if isinstance(rem, (int, float)) else None
        cfg_label = str(cfg.get("label") or "").strip()
        reset_time = q_info.get("resetTime")
        pool = _quota_pool_for_model(quota_pools, cfg_label, reset_time)
        if pool is not None:
            quota = effective_quota(pool["windows"])
            quota["quota_pool"] = pool["display_name"]
            quota["quota_source"] = "quota_summary"
        else:
            single_kind = classify_quota_window_kind(reset_time=reset_time)
            quota = effective_quota(
                [
                    {
                        "bucket_id": "",
                        "kind": single_kind,
                        "label": quota_window_label(single_kind),
                        "pct": pct,
                        "reset_time": reset_time,
                    }
                ]
                if pct is not None
                else []
            )
            quota["quota_pool"] = ""
            quota["quota_source"] = "model_config"
        by_placeholder[enum_key] = {"label": cfg_label, **quota}

    results: list[dict[str, Any]] = []
    matched_placeholders: set[str] = set()
    for catalog_id in ordered_ids:
        details = catalog_models.get(catalog_id)
        if not isinstance(details, dict) or details.get("disabled"):
            continue
        placeholder = str(details.get("model") or "").strip()
        # The catalog also lists internal and unconfigured IDs (chat, tab, and legacy
        # models). Only models the host has a config entry for can be selected, so the
        # rest are left out whenever the config list is available.
        if by_placeholder and placeholder not in by_placeholder:
            continue
        matched_placeholders.add(placeholder)
        q_meta = by_placeholder.get(placeholder, {})
        label = str(q_meta.get("label") or catalog_id)
        vendor, tier, cost_rank = _classify_vendor_and_tier(f"{catalog_id} {label}")
        results.append(
            {
                "catalog_id": catalog_id,
                "label": label,
                "vendor_family": vendor,
                "tier": tier,
                "cost_rank": cost_rank,
                **_model_quota_fields(q_meta),
            }
        )

    # Fallback when GetAvailableModels is unavailable: surface non-placeholder slugs only
    if not results:
        for enum_key, q_meta in by_placeholder.items():
            if enum_key.startswith("MODEL_PLACEHOLDER_"):
                continue
            label = str(q_meta.get("label") or enum_key)
            vendor, tier, cost_rank = _classify_vendor_and_tier(f"{enum_key} {label}")
            results.append(
                {
                    "catalog_id": enum_key,
                    "label": label,
                    "vendor_family": vendor,
                    "tier": tier,
                    "cost_rank": cost_rank,
                    **_model_quota_fields(q_meta),
                }
            )
    return results


def _members_file_path(repo_root: Path, *, ensure_dir: bool = False) -> Path:
    if ensure_dir:
        return _runtime_dir_path(repo_root) / "members.json"
    return (repo_root / DEFAULT_RUNTIME_REL / "members.json").resolve()


def _read_runtime_members(repo_root: Path) -> dict[str, dict[str, Any]]:
    m_path = _members_file_path(repo_root)
    if not m_path.is_file():
        return {}
    try:
        parsed = json.loads(m_path.read_text(encoding="utf-8"))
        members = parsed.get("members") if isinstance(parsed, dict) else {}
        return dict(members) if isinstance(members, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def _upsert_runtime_member(
    repo_root: Path,
    *,
    title: str,
    name: str,
    model: str,
    role: str = "worker",
    conversation_id: str = "",
    state: str = "working",
) -> dict[str, Any]:
    m_path = _members_file_path(repo_root, ensure_dir=True)
    with m_path.open("a+", encoding="utf-8") as fh:
        fcntl.flock(fh.fileno(), fcntl.LOCK_EX)
        try:
            fh.seek(0)
            raw = fh.read().strip()
            doc: dict[str, Any] = {}
            if raw:
                try:
                    doc = json.loads(raw)
                except json.JSONDecodeError:
                    doc = {}
            if not isinstance(doc, dict):
                doc = {}
            members = doc.get("members")
            if not isinstance(members, dict):
                members = {}
            prev = members.get(name) if isinstance(members.get(name), dict) else {}
            norm_state = state.strip().lower()
            entry = {
                **prev,
                "conversation_id": conversation_id.strip()
                or str(prev.get("conversation_id") or ""),
                "role": role.strip() or str(prev.get("role") or "worker"),
                "model": model.strip() or str(prev.get("model") or "inherit"),
                "killed": norm_state == "killed",
                "wake_mode": "working" if norm_state == "working" else "waiting",
                "updated_at": _utc_now().strftime("%Y-%m-%dT%H:%M:%SZ"),
            }
            members[name] = entry
            doc["title"] = doc.get("title") or title
            doc["members"] = members
            fh.seek(0)
            fh.truncate()
            fh.write(json.dumps(doc, indent=2) + "\n")
            fh.flush()
            return entry
        finally:
            fcntl.flock(fh.fileno(), fcntl.LOCK_UN)


def select_reviewer_model(
    models: list[dict[str, Any]],
    *,
    dev_model: str = "",
    role: str = "adv-rev",
    cross_family_review: bool = True,
    min_quota_pct: int = 15,
) -> dict[str, Any]:
    """Select optimal model honoring cross-family review policy and operator quota overrides."""
    dev_clean = (dev_model or "").strip().lower()
    dev_vendor = "Other"
    if dev_clean:
        for m in models:
            cid = str(m.get("catalog_id") or "").strip().lower()
            lbl = str(m.get("label") or "").strip().lower()
            if dev_clean in {cid, lbl}:
                cand_vendor = str(m.get("vendor_family") or "")
                if cand_vendor in {"Claude", "Gemini", "OpenAI"}:
                    dev_vendor = cand_vendor
                    break
    if dev_vendor == "Other":
        dev_vendor, _, _ = _classify_vendor_and_tier(dev_model)
    if dev_vendor == "Other":
        dev_vendor = "Unknown"

    # Models of an unrecognized vendor are only candidates when no Claude, Gemini, or
    # OpenAI model is available at all.
    vendor_models = [m for m in models if m.get("vendor_family") in {"Claude", "Gemini", "OpenAI"}]
    candidates = vendor_models if vendor_models else list(models)
    frontier = [m for m in candidates if m.get("tier") == "frontier"]
    pool = frontier if frontier else candidates

    def known_pct(m: dict[str, Any]) -> int | None:
        pct_val = m.get("pct")
        if isinstance(pct_val, (int, float)) and not isinstance(pct_val, bool):
            return int(pct_val)
        return None

    any_known_pct = any(known_pct(m) is not None for m in pool)

    def rank_key(item_with_idx: tuple[int, dict[str, Any]]) -> tuple[float, int, int]:
        idx, m = item_with_idx
        pct_val = known_pct(m)
        if pct_val is not None:
            eff_pct = float(pct_val)
        elif any_known_pct:
            # Unknown quota ranks below any model with quota left, and above an empty one.
            eff_pct = 0.5
        else:
            eff_pct = 50.0
        return (-eff_pct, int(m.get("cost_rank", 0)), idx)

    is_review_role = role in {"test-rev", "adv-rev", "adv-rerev"}
    override_active = not cross_family_review
    quota_fallback = False
    reason = ""
    chosen: dict[str, Any] | None = None

    if not pool:
        fallback_tier = "pro" if dev_vendor == "Claude" and cross_family_review else "inherit"
        return {
            "cross_family_review": cross_family_review,
            "override_active": override_active,
            "quota_fallback": True,
            "dev_model": dev_model,
            "dev_family": dev_vendor,
            "min_cross_family_quota_pct": min_quota_pct,
            "recommended": {
                "catalog_id": fallback_tier,
                "label": fallback_tier,
                "vendor_family": "Gemini" if fallback_tier == "pro" else dev_vendor,
                "tier": "frontier",
                "pct": None,
            },
            "reason": "Language Server model catalog unavailable; falling back to subagent tier.",
            "cross_family_status": compute_cross_family_status(
                models, cross_family_review=cross_family_review, min_quota_pct=min_quota_pct
            ),
            "models": models,
        }

    if cross_family_review and is_review_role and dev_vendor != "Unknown":
        opposite = [
            (i, m)
            for i, m in enumerate(pool)
            if m.get("vendor_family") not in {dev_vendor, "Other", "Unknown"}
        ]
        # A family with a known pool under the floor is low; its models without a quota
        # reading are not assumed healthy.
        low_families = {
            str(m.get("vendor_family"))
            for _, m in opposite
            if known_pct(m) is not None and known_pct(m) < min_quota_pct
        }

        def is_healthy(m: dict[str, Any]) -> bool:
            pct_val = known_pct(m)
            if pct_val is None:
                return str(m.get("vendor_family")) not in low_families
            return pct_val >= min_quota_pct

        healthy_opposite = [(i, m) for i, m in opposite if is_healthy(m)]
        if healthy_opposite:
            healthy_opposite.sort(key=rank_key)
            chosen = healthy_opposite[0][1]
            reason = (
                f"Selected opposite vendor family ({chosen['vendor_family']}) "
                f"against {dev_vendor} developer."
            )
        else:
            quota_fallback = True
            ranked_all = sorted(enumerate(pool), key=rank_key)
            chosen = ranked_all[0][1]
            if opposite:
                reason = (
                    f"Opposite vendor family quota below {min_quota_pct}% floor; "
                    f"auto-falling back to {chosen['catalog_id']} ({chosen.get('pct')}%)."
                )
            else:
                reason = (
                    f"No enabled non-{dev_vendor} frontier model in catalog; "
                    f"falling back to {chosen['catalog_id']}."
                )
    else:
        ranked_all = sorted(enumerate(pool), key=rank_key)
        chosen = ranked_all[0][1]
        if override_active:
            reason = (
                f"Operator quota override active (cross_family_review=false); "
                f"selected highest-quota frontier model {chosen['catalog_id']}."
            )
        else:
            reason = f"Selected frontier model {chosen['catalog_id']}."

    return {
        "cross_family_review": cross_family_review,
        "override_active": override_active,
        "quota_fallback": quota_fallback,
        "dev_model": dev_model,
        "dev_family": dev_vendor,
        "min_cross_family_quota_pct": min_quota_pct,
        "recommended": chosen,
        "reason": reason,
        "cross_family_status": compute_cross_family_status(
            models, cross_family_review=cross_family_review, min_quota_pct=min_quota_pct
        ),
        "models": models,
    }


def _resolve_dev_model_for_issue(
    repo_root: Path, explicit_dev_model: str, issue: int | None
) -> str:
    if explicit_dev_model.strip():
        return explicit_dev_model.strip()
    if issue is not None and issue > 0:
        members = _read_runtime_members(repo_root)
        dev_entry = members.get(f"dev-{issue}") or {}
        if isinstance(dev_entry, dict) and str(dev_entry.get("model") or "").strip():
            return str(dev_entry["model"]).strip()
    return (os.environ.get("COORDINATOR_DEV_MODEL") or "").strip()


def _resolve_agentapi_bin() -> str | None:
    """Find the `agentapi` CLI the same way on every host.

    Search order: PATH, the app data directory, up to six ancestors of the sidecar's
    executable data directory, then every `~/.gemini/*/bin/agentapi`. The host's
    ANTIGRAVITY_AGENTAPI_EXE is never run directly: on some hosts it points at a server
    binary, not at the CLI.
    """
    found = shutil.which("agentapi")
    if found:
        return found
    candidates: list[Path] = []
    app_data = (os.environ.get("ANTIGRAVITY_APP_DATA_DIR") or "").strip()
    if app_data:
        candidates.append(Path(app_data) / "bin" / "agentapi")
    exec_data = (os.environ.get("ANTIGRAVITY_EXECUTABLE_DATA_DIR") or "").strip()
    if exec_data:
        cur = Path(exec_data)
        for _ in range(6):
            if cur.parent == cur:
                break
            cur = cur.parent
            candidates.append(cur / "bin" / "agentapi")
    gemini_root = Path.home() / ".gemini"
    try:
        host_dirs = sorted(p for p in gemini_root.iterdir() if p.is_dir())
    except OSError:
        host_dirs = []
    candidates.extend(host_dir / "bin" / "agentapi" for host_dir in host_dirs)
    candidates.append(gemini_root / "antigravity" / "bin" / "agentapi")
    for cand in candidates:
        if cand.is_file() and os.access(cand, os.X_OK):
            return str(cand)
    return None


def _exec_agentapi(cmd_args: list[str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        cmd_args,
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )


def _extract_trailing_json(raw_stdout: str) -> dict[str, Any]:
    text = (raw_stdout or "").strip()
    if not text:
        return {}
    for match in re.finditer(r"\{", text):
        idx = match.start()
        if idx > 0 and text[idx - 1] not in {"\n", "\r", " ", "\t"}:
            continue
        try:
            parsed = json.loads(text[idx:])
            if isinstance(parsed, dict):
                return parsed
        except json.JSONDecodeError:
            continue
    return {}


def cmd_models(args: argparse.Namespace) -> int:
    repo_root, cfg, _, _, _ = _runtime_context(args)
    cross_cfg = bool(cfg.get("cross_family_review", True))
    if getattr(args, "no_cross_family", False):
        cross_cfg = False
    elif getattr(args, "force_cross_family", False):
        cross_cfg = True
    min_pct = int(cfg.get("min_cross_family_quota_pct", 15))
    dev_model = _resolve_dev_model_for_issue(
        repo_root,
        str(args.dev_model or ""),
        args.issue,
    )
    models = discover_available_models()
    decision = select_reviewer_model(
        models,
        dev_model=dev_model,
        role=str(args.role or "adv-rev"),
        cross_family_review=cross_cfg,
        min_quota_pct=min_pct,
    )
    decision["agentapi_available"] = bool(_resolve_agentapi_bin())
    if args.json:
        print(json.dumps(decision, indent=2))
    else:
        rec = decision["recommended"]
        print(
            f"Recommended ({args.role}): {rec['catalog_id']} "
            f"[{rec['vendor_family']}, quota={rec.get('pct')}%] — {decision['reason']}"
        )
        status = decision["cross_family_status"]
        if status["state"] == "reserve":
            print(
                f"Cross-model reserve: {', '.join(status['families_below_floor'])} below "
                f"{status['min_cross_family_quota_pct']}% — reviews fall back until quota resets."
            )
        for m in models:
            windows = ", ".join(
                f"{w.get('label')}={w.get('pct')}%" for w in (m.get("quota_windows") or [])
            )
            print(
                f"  - {m['catalog_id']:<28} {m['vendor_family']:<8} "
                f"{m['tier']:<9} quota={m.get('pct')}%" + (f" ({windows})" if windows else "")
            )
    return 0


def cmd_register_worker(args: argparse.Namespace) -> int:
    repo_root, _, remote, _, _ = _runtime_context(args)
    entry = _upsert_runtime_member(
        repo_root,
        title=f"Local Board · {remote.repo_slug}",
        name=str(args.name).strip(),
        model=str(args.model or "inherit").strip(),
        role=str(args.role or "worker").strip(),
        conversation_id=str(args.conversation_id or "").strip(),
        state=str(args.state or "working").strip(),
    )
    payload = {"name": str(args.name).strip(), **entry}
    if args.json:
        print(json.dumps(payload, indent=2))
    else:
        print(f"Registered worker {payload['name']} (model={payload['model']})")
    return 0


def cmd_spawn_reviewer(args: argparse.Namespace) -> int:
    repo_root, cfg, remote, _, _ = _runtime_context(args)
    issue_num = int(args.issue)
    if issue_num <= 0:
        raise SystemExit("spawn-reviewer requires --issue > 0")
    role = str(args.role).strip()
    worker_name = str(args.name or f"{role}-{issue_num}").strip()

    prompt_body = str(args.prompt or "").strip()
    if args.prompt_file:
        prompt_body = Path(args.prompt_file).expanduser().read_text(encoding="utf-8").strip()
    if not prompt_body:
        raise SystemExit("spawn-reviewer requires --prompt or --prompt-file")

    cross_cfg = bool(cfg.get("cross_family_review", True))
    if getattr(args, "no_cross_family", False):
        cross_cfg = False
    elif getattr(args, "force_cross_family", False):
        cross_cfg = True
    min_pct = int(cfg.get("min_cross_family_quota_pct", 15))
    dev_model = _resolve_dev_model_for_issue(repo_root, str(args.dev_model or ""), issue_num)

    models = discover_available_models()
    decision = select_reviewer_model(
        models,
        dev_model=dev_model,
        role=role,
        cross_family_review=cross_cfg,
        min_quota_pct=min_pct,
    )
    selected_model = str(args.model or decision["recommended"]["catalog_id"]).strip()

    coord_conv = (
        str(args.coordinator_conv or "").strip()
        or (os.environ.get("ANTIGRAVITY_CONVERSATION_ID") or "").strip()
    )
    cli_path = Path(__file__).resolve()
    pr_flag = f" --pr {int(args.pr)}" if args.pr else ""
    if role == "test-rev":
        verdict_events = "TESTS_APPROVED or TESTS_CHANGES_NEEDED"
    else:
        verdict_events = "ADV_REVIEW_CLEAN or ADV_CHANGES_NEEDED"

    callback_lines = [
        "",
        "---",
        f"## Mandatory Reviewer Completion Callback ({worker_name})",
        f"Repository directory: `{repo_root}`",
        (
            "When your review is complete (and after posting your structured GitHub PR "
            "comment if reviewing a PR):"
        ),
        (
            f"1. Record your typed gate transition on the local board:\n"
            f"   `python3 {shlex.quote(str(cli_path))} --repo-dir {shlex.quote(str(repo_root))} "
            f"transition --issue {issue_num}{pr_flag} --agent {worker_name} "
            f'--event <{verdict_events}> --reason "<1-line summary>" --post`'
        ),
        (
            f"2. Mark `{worker_name}` idle in `members.json`:\n"
            f"   `python3 {shlex.quote(str(cli_path))} --repo-dir {shlex.quote(str(repo_root))} "
            f"register-worker --name {worker_name} --model {shlex.quote(selected_model)} "
            f"--role {role} --state waiting`"
        ),
    ]
    if coord_conv:
        callback_lines.append(
            f"3. Wake the Coordinator session immediately with your verdict:\n"
            f"   `agentapi send-message {shlex.quote(coord_conv)} "
            f'"[#{issue_num}] @{worker_name} completed ({selected_model}): <VERDICT + summary>"`'
        )
    full_prompt = prompt_body + "\n" + "\n".join(callback_lines) + "\n"

    agentapi_bin = _resolve_agentapi_bin()
    if not agentapi_bin or selected_model in {"inherit"}:
        fallback_payload = {
            "dispatched": False,
            "fallback": "invoke_subagent",
            "worker_name": worker_name,
            "selected_model": selected_model,
            "recommended_subagent_model": (
                "pro"
                if decision["recommended"].get("vendor_family") == "Gemini"
                and decision.get("dev_family") == "Claude"
                else "inherit"
            ),
            "decision": decision,
        }
        if args.json:
            print(json.dumps(fallback_payload, indent=2))
        else:
            print(
                f"agentapi unavailable; fall back to invoke_subagent "
                f"(Model={fallback_payload['recommended_subagent_model']!r})."
            )
        return 0

    proc = _exec_agentapi(
        [
            agentapi_bin,
            "new-conversation",
            f"--model={selected_model}",
            f"--title={worker_name} (#{issue_num})",
            full_prompt,
        ]
    )
    parsed = _extract_trailing_json(proc.stdout)
    if proc.returncode != 0 or parsed.get("error"):
        err_msg = str(parsed.get("error") or proc.stderr.strip() or proc.stdout.strip())
        raise SystemExit(f"agentapi new-conversation failed: {err_msg}")

    resp_obj = parsed.get("response") if isinstance(parsed.get("response"), dict) else {}
    new_conv = resp_obj.get("newConversation") or resp_obj.get("new_conversation") or {}
    conv_id = str(new_conv.get("conversationId") or new_conv.get("conversation_id") or "").strip()

    _upsert_runtime_member(
        repo_root,
        title=f"Local Board · {remote.repo_slug}",
        name=worker_name,
        model=selected_model,
        role=role,
        conversation_id=conv_id,
        state="working",
    )
    board_path = _board_file_path(repo_root, None)
    _append_board_entry(
        board_path,
        author="coordinator",
        message=(
            f"[#{issue_num}] Spawned @{worker_name} on `{selected_model}` "
            f"({decision['recommended']['vendor_family']}) — {decision['reason']}"
        ),
        issue_num=issue_num,
        kind="brief",
        channel="main",
    )

    out = {
        "dispatched": True,
        "worker_name": worker_name,
        "issue": issue_num,
        "role": role,
        "selected_model": selected_model,
        "vendor_family": decision["recommended"]["vendor_family"],
        "conversation_id": conv_id,
        "cross_family_review": decision["cross_family_review"],
        "override_active": decision["override_active"],
        "quota_fallback": decision["quota_fallback"],
        "reason": decision["reason"],
    }
    if args.json:
        print(json.dumps(out, indent=2))
    else:
        print(f"Spawned {worker_name} on {selected_model} (conversation_id={conv_id or 'unknown'})")
    return 0


PLUGIN_ROOT = SCRIPT_DIR.parents[2]
PLUGIN_DISPLAY_NAME = "Swarm Coordinator"
# Written into a release tarball by scripts/build_tarball.py: the short commit id.
BUILD_STAMP_FILE = "BUILD_COMMIT"
# Set by git while it runs a hook. Left in place they would point git at that repository
# instead of the plugin's own folder.
_HOOK_GIT_ENV = ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_PREFIX")


def _plugin_git(root: Path, *args: str) -> tuple[int | None, str]:
    """(exit code, output) of one git command run on the plugin's folder.

    The exit code is None when git could not be run at all.
    """
    env = {key: value for key, value in os.environ.items() if key not in _HOOK_GIT_ENV}
    try:
        res = subprocess.run(
            ["git", "-C", str(root), *args],
            capture_output=True,
            text=True,
            timeout=5,
            env=env,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None, ""
    return res.returncode, res.stdout.strip()


def _no_json_constants(name: str) -> Any:
    """Refuse NaN and Infinity, which the board's JSON reader refuses too."""
    raise ValueError(f"not valid JSON: {name}")


def _build_stamp(root: Path) -> str:
    """The commit id stamped into a release tarball, or "" when there is no valid stamp."""
    try:
        with (root / BUILD_STAMP_FILE).open("rb") as fh:
            text = fh.read(64).decode("ascii", "replace").strip()
    except OSError:
        return ""
    return text if re.fullmatch(r"[0-9a-f]{4,40}", text) else ""


def plugin_version_info(root: Path | None = None) -> dict[str, Any]:
    """The plugin's version number and the commit of its own checkout.

    `label` is the line `--version` prints and the board shows in its footer:
    "Swarm Coordinator 0.4.0 (abc1234)". The number is read from plugin.json. The commit
    id is the short id of the checkout whose top folder is the plugin folder itself.
    "modified" follows the id when tracked files have uncommitted changes, staged or not.

    A copy installed from a release tarball is not a git checkout. There the id comes
    from the `BUILD_COMMIT` file that `scripts/build_tarball.py` puts into the tarball.
    In a git checkout that file is never read, even when git fails: git stays the source.
    With neither, the id is left out. The board builds the same line the same way.
    """
    root = (root or PLUGIN_ROOT).resolve()
    version = ""
    try:
        manifest = json.loads(
            (root / "plugin.json").read_text(encoding="utf-8"),
            parse_constant=_no_json_constants,
        )
        # Only a text value counts, so that "1.0" is never shown as 1.
        if isinstance(manifest, dict) and isinstance(manifest.get("version"), str):
            version = manifest["version"].strip()
    except (OSError, ValueError, RecursionError):
        version = ""
    commit = ""
    modified = False
    code, top = _plugin_git(root, "rev-parse", "--show-toplevel")
    if code == 0 and top and Path(top).resolve() == root:
        code, short = _plugin_git(root, "rev-parse", "--short", "HEAD")
        if code == 0 and re.fullmatch(r"[0-9a-f]{4,40}", short):
            commit = short
            # Exit code 1 means tracked files differ from the commit. It prints nothing,
            # so the answer does not depend on how many files changed.
            modified = _plugin_git(root, "diff", "--quiet", "HEAD", "--")[0] == 1
    if not commit and not (root / ".git").exists():
        commit = _build_stamp(root)
    label = f"{PLUGIN_DISPLAY_NAME} (version unknown)"
    if version:
        label = f"{PLUGIN_DISPLAY_NAME} {version}"
        if commit:
            label += f" ({commit} modified)" if modified else f" ({commit})"
    return {"version": version, "commit": commit, "modified": modified, "label": label}


class _VersionAction(argparse.Action):
    """`--version`: print the version line and exit. Git is asked only when it is used."""

    def __init__(self, option_strings: list[str], dest: str, **kwargs: Any) -> None:
        kwargs.setdefault("nargs", 0)
        kwargs.setdefault("default", argparse.SUPPRESS)
        super().__init__(option_strings, argparse.SUPPRESS, **kwargs)

    def __call__(
        self,
        parser: argparse.ArgumentParser,
        namespace: argparse.Namespace,
        values: Any,
        option_string: str | None = None,
    ) -> None:
        print(plugin_version_info()["label"])
        parser.exit(0)


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument(
        "--version",
        action=_VersionAction,
        help="Print the plugin version and the commit of its checkout, then exit",
    )
    p.add_argument("--repo", default=None, help="Optional [HOST/]OWNER/REPO override")
    p.add_argument(
        "--repo-dir",
        default=None,
        help="Target git repository directory (accepted before or after the subcommand)",
    )
    p.add_argument(
        "--config-file",
        default=None,
        help="Optional path to coordinator.json override (or set COORDINATOR_CONFIG_PATH)",
    )
    p.add_argument("--project-id", default=None, help="Optional GitHub Projects V2 node ID")
    p.add_argument("--gh-cli", default=None, help="Optional GitHub CLI executable override")
    sub = p.add_subparsers(dest="cmd", required=True)

    sp_init = sub.add_parser("init", help="Scaffold .agents/coordinator/ config and pitfalls")
    sp_init.add_argument(
        "--repo",
        default=None,
        help="Target repository directory to initialize (same meaning as --repo-dir)",
    )
    sp_init.add_argument(
        "--local-tickets",
        action="store_true",
        help="Also create .agents/coordinator/tickets/ for local Markdown backlog slices",
    )
    sp_init.add_argument("--force", action="store_true", help="Overwrite existing starter files")
    sp_init.add_argument("--json", action="store_true")
    sp_init.set_defaults(func=cmd_init)

    sp_info = sub.add_parser("info", help="Print discovered repository and coordinator config")
    sp_info.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_info.add_argument("--json", action="store_true")
    sp_info.set_defaults(func=cmd_info)

    sp_b = sub.add_parser("backlog", help="Classify open backlog issues and file locks")
    sp_b.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_b.add_argument(
        "--no-cache",
        action="store_true",
        help="Bypass the short-lived open PR snapshot cache in gh_meta_cache.json",
    )
    sp_b.add_argument(
        "--force",
        action="store_true",
        help="Alias for --no-cache",
    )
    sp_b.add_argument("--json", action="store_true")
    sp_b.set_defaults(func=cmd_backlog)

    sp_tk = sub.add_parser(
        "ticket",
        help="Read or update a single ticket across github, local Markdown, or command backlogs",
    )
    sp_tk.add_argument("issue", type=int, help="Ticket / issue number")
    sp_tk.add_argument(
        "--set-state",
        choices=["open", "in-progress", "done"],
        default=None,
        help="Optional state update (supported for local Markdown and GitHub tickets)",
    )
    sp_tk.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_tk.add_argument("--json", action="store_true")
    sp_tk.set_defaults(func=cmd_ticket)

    sp_p = sub.add_parser("prs", help="Inspect open PRs with settle, bounce, and escape checks")
    sp_p.add_argument("--settle-seconds", type=int, default=None)
    sp_p.add_argument("--repo-dir", dest="sub_repo_dir", default=None)
    sp_p.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_p.add_argument("--no-fetch", action="store_true", help="Skip git fetch origin")
    sp_p.add_argument(
        "--no-cache",
        action="store_true",
        help="Bypass the short-lived open PR snapshot cache in gh_meta_cache.json",
    )
    sp_p.add_argument(
        "--force",
        action="store_true",
        help="Alias for --no-cache",
    )
    sp_p.add_argument(
        "--no-auto-record-ci",
        action="store_true",
        help="Skip auto-ingesting newly failing PR checks into runtime/ci_failures.jsonl",
    )
    sp_p.add_argument("--json", action="store_true")
    sp_p.set_defaults(func=cmd_prs)

    sp_abp = sub.add_parser(
        "assess-bot-pr",
        help="Analyze a bot-authored PR for version bumps, diff safety, and gate health",
    )
    sp_abp.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_abp.add_argument("--pr", type=int, required=True, help="Bot pull request number")
    sp_abp.add_argument(
        "--no-cache",
        action="store_true",
        help="Bypass the short-lived open PR snapshot cache in gh_meta_cache.json",
    )
    sp_abp.add_argument(
        "--force",
        action="store_true",
        help="Alias for --no-cache",
    )
    sp_abp.add_argument(
        "--run-gate",
        action="store_true",
        help="Run local verify-gate against a temporary detached checkout of the bot PR",
    )
    sp_abp.add_argument(
        "--record",
        action="store_true",
        help="Append BOT_PR_APPROVED or BOT_PR_CONCERNS to transitions.jsonl",
    )
    sp_abp.add_argument(
        "--post",
        action="store_true",
        help="When combined with --record, also post the transition to board.jsonl",
    )
    sp_abp.add_argument("--timeout-seconds", type=int, default=600)
    sp_abp.add_argument("--json", action="store_true")
    sp_abp.set_defaults(func=cmd_assess_bot_pr)

    sp_sb = sub.add_parser("sync-board", help="Sync Projects V2 board statuses")
    sp_sb.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_sb.add_argument("--apply", action="store_true")
    sp_sb.set_defaults(func=cmd_sync_board)

    sp_ss = sub.add_parser("set-status", help="Set a single issue's Projects V2 Status")
    sp_ss.add_argument("issue", type=int)
    sp_ss.add_argument("status", choices=["Blocked", "Ready", "In progress", "In review", "Done"])
    sp_ss.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_ss.set_defaults(func=cmd_set_status)

    sp_rt = sub.add_parser("resolve-thread", help="Resolve a GraphQL reviewThread node ID")
    sp_rt.add_argument("thread_id")
    sp_rt.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_rt.set_defaults(func=cmd_resolve_thread)

    sp_an = sub.add_parser(
        "append-nits",
        help="Append non-blocking nits to collector issue or .agents/coordinator/nit-backlog.md",
    )
    sp_an.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_an.add_argument("--issue", type=int, default=None, help="Originating issue number")
    sp_an.add_argument("--epic", default=None, help="Optional epic key or collector issue number")
    sp_an.add_argument("--collector-issue", type=int, default=None, help="Explicit GitHub issue #")
    sp_an.add_argument("--pr", type=int, default=None, help="Pull request number")
    sp_an.add_argument("--nit", action="append", required=True, help="Nit item text")
    sp_an.add_argument("--local-only", action="store_true", help="Force writing to local file")
    sp_an.add_argument("--json", action="store_true")
    sp_an.set_defaults(func=cmd_append_nits)

    sp_wt = sub.add_parser("worktrees", help="Create, audit, or prune git worktrees")
    sp_wt.add_argument("--repo-dir", dest="sub_repo_dir", default=None)
    sp_wt.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_wt.add_argument(
        "--create",
        nargs=2,
        metavar=("ISSUE", "SLUG"),
        default=None,
        help="Create isolated worktree for <ISSUE> <SLUG> with zdiff3 and rerere enabled",
    )
    sp_wt.add_argument("--base", default=None, help="Optional git base ref for --create")
    sp_wt.add_argument("--worktree-root", default=None, help="Override worktree parent directory")
    sp_wt.add_argument("--skip-sizes", action="store_true", help="Skip du -sm disk size scan")
    sp_wt.add_argument(
        "--prune-merged",
        action="store_true",
        help="Delete only SAFE_TO_REMOVE worktrees and run git worktree prune. A worktree "
        "with no commits past its base, uncommitted files, or less than the minimum age is "
        "never removed, and nothing is removed when open pull requests cannot be listed",
    )
    sp_wt.add_argument(
        "--gc-apply",
        action="store_true",
        help="Alias for --prune-merged",
    )
    sp_wt.add_argument(
        "--min-age-minutes",
        type=float,
        default=None,
        help="Never prune a worktree younger than this (default: "
        "worktree_prune_min_age_minutes in coordinator.json, else 30)",
    )
    sp_wt.add_argument("--offline", action="store_true", help="Skip network git/GitHub queries")
    sp_wt.add_argument(
        "--no-cache",
        action="store_true",
        help="Bypass the 60s REST PR commit-set cache in gh_meta_cache.json",
    )
    sp_wt.add_argument(
        "--force",
        action="store_true",
        help="Alias for --no-cache",
    )
    sp_wt.add_argument(
        "--no-install-hooks",
        action="store_true",
        help="Skip auto-installing worktree pre-push receipt hooks",
    )
    sp_wt.add_argument("--json", action="store_true")
    sp_wt.set_defaults(func=cmd_worktrees)

    sp_cpr = sub.add_parser(
        "check-push-receipt",
        help="Verify that a commit SHA has a verify-gate pass receipt before git push",
    )
    sp_cpr.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_cpr.add_argument("--sha", default="", help="Commit SHA being pushed (defaults to HEAD)")
    sp_cpr.add_argument("--ref", default="", help="Git ref being pushed")
    sp_cpr.add_argument("--worktree", default=None, help="Target worktree path")
    sp_cpr.add_argument("--json", action="store_true")
    sp_cpr.set_defaults(func=cmd_check_push_receipt)

    sp_acp = sub.add_parser(
        "audit-ci-parity",
        help="Audit .github/workflows/*.yml tools against local gate_command and path_gates",
    )
    sp_acp.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_acp.add_argument("--json", action="store_true")
    sp_acp.set_defaults(func=cmd_audit_ci_parity)

    sp_vg = sub.add_parser(
        "verify-gate",
        help="Run project gate_command plus assigned-file drift, lock, and test-deletion checks",
    )
    sp_vg.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_vg.add_argument("--issue", type=int, required=True)
    sp_vg.add_argument("--worktree", default=None, help="Target branch worktree path")
    sp_vg.add_argument("--base", default=None, help="Base git ref (defaults to origin/<base>)")
    sp_vg.add_argument("--assigned-files", nargs="*", default=None)
    sp_vg.add_argument("--locked-files", nargs="*", default=None)
    sp_vg.add_argument("--allow-test-deletion", action="store_true")
    sp_vg.add_argument("--allow-secret-literals", action="store_true")
    sp_vg.add_argument("--skip-command", action="store_true")
    sp_vg.add_argument("--gate-command", default=None)
    sp_vg.add_argument(
        "--max-parallel-gates",
        type=_parse_max_parallel_gates_arg,
        default=None,
        help="Max concurrent verify-gate executions across worktrees (positive integer or 'auto')",
    )
    sp_vg.add_argument(
        "--timeout-seconds",
        type=int,
        default=None,
        help="Stop a gate command, and every process it started, after this many seconds "
        "(default: gate_timeout_seconds in coordinator.json, else 900)",
    )
    sp_vg.add_argument("--json", action="store_true")
    sp_vg.set_defaults(func=cmd_verify_gate)

    sp_bd = sub.add_parser(
        "board",
        help="Local JSONL fallback board (.agents/coordinator/runtime/board.jsonl)",
    )
    sp_bd.add_argument(
        "board_action",
        nargs="?",
        choices=["post", "read"],
        default=None,
        help="Optional positional mode ('post' or 'read')",
    )
    mode = sp_bd.add_mutually_exclusive_group()
    mode.add_argument("--post", action="store_true", help="Append a message to the local board")
    mode.add_argument("--read", action="store_true", help="Read messages from the local board")
    sp_bd.add_argument("--author", default=None, help="Sender handle (e.g., coordinator, dev-42)")
    sp_bd.add_argument("--message", default=None, help="Message body for --post")
    sp_bd.add_argument("--issue", type=int, default=None, help="Issue number scope")
    sp_bd.add_argument("--pr", type=int, default=None, help="Optional PR number for --event")
    sp_bd.add_argument(
        "--event",
        type=str.upper,
        choices=TRANSITION_EVENTS,
        default=None,
        help="Optional typed gate transition to record in transitions.jsonl alongside board post",
    )
    sp_bd.add_argument("--head", default="", help="Optional commit SHA for --event")
    sp_bd.add_argument("--reason", default="", help="Optional transition reason for --event")
    sp_bd.add_argument("--origin", default="", help="Cause for --event (see transition --help)")
    sp_bd.add_argument(
        "--round", type=int, default=None, help="Review round number, kept in its own field"
    )
    sp_bd.add_argument(
        "--test-category",
        default="",
        help="For TESTS_CHANGES_NEEDED: MOCK_DRIFT|MISSING_AC|WEAK_ASSERTION|ASYMMETRY|RACE_CLOCK",
    )
    sp_bd.add_argument(
        "--trigger",
        default="",
        help="For BOUNCE: what set it off, as a short label (FAILING_CI, BOT_BLOCKER, ...)",
    )
    sp_bd.add_argument("--channel", default="main", help="Logical channel name")
    sp_bd.add_argument("--kind", default="post", help="Message kind (post or brief)")
    sp_bd.add_argument("--since", type=int, default=0, help="Return messages with seq > since")
    sp_bd.add_argument("--mentions", default=None, help="Filter messages mentioning @handle")
    sp_bd.add_argument("--board-file", default=None, help="Override path to board.jsonl")
    sp_bd.add_argument(
        "--transitions-file", default=None, help="Override path to transitions.jsonl"
    )
    sp_bd.add_argument(
        "--force",
        action="store_true",
        help="Record --event TAKEOVER without the Ready check. Needs --reason, and the "
        "record is marked as forced (manual recovery only; prefer promote-ready)",
    )
    sp_bd.add_argument("--json", action="store_true")
    sp_bd.set_defaults(func=cmd_board)

    sp_tr = sub.add_parser(
        "transition",
        help="Append typed gate transition (.agents/coordinator/runtime/transitions.jsonl)",
    )
    sp_tr.add_argument("--issue", type=int, required=True, help="Ticket issue number")
    sp_tr.add_argument("--pr", type=int, default=None, help="Optional pull request number")
    sp_tr.add_argument(
        "--event",
        type=str.upper,
        choices=TRANSITION_EVENTS,
        required=True,
        help="Typed gate transition event",
    )
    sp_tr.add_argument("--head", default="", help="Optional commit SHA")
    sp_tr.add_argument("--agent", default="coordinator", help="Emitting role handle")
    sp_tr.add_argument(
        "--reason",
        default="",
        help=(
            "Why. For TESTS_CHANGES_NEEDED, ADV_CHANGES_NEEDED and BOUNCE it is required: one "
            "sentence that names the finding"
        ),
    )
    sp_tr.add_argument(
        "--round", type=int, default=None, help="Review round number, kept in its own field"
    )
    sp_tr.add_argument(
        "--test-category",
        default="",
        help="For TESTS_CHANGES_NEEDED: MOCK_DRIFT|MISSING_AC|WEAK_ASSERTION|ASYMMETRY|RACE_CLOCK",
    )
    sp_tr.add_argument(
        "--trigger",
        default="",
        help="For BOUNCE: what set it off, as a short label (FAILING_CI, BOT_BLOCKER, ...)",
    )
    sp_tr.add_argument(
        "--origin",
        default="",
        help="Optional origin: SPEC|PLAN|WEAK_TESTS|CODE_BUG|INFRA, or for "
        "TESTS_CHANGES_NEEDED also MOCK_DRIFT|MISSING_AC|WEAK_ASSERTION|ASYMMETRY|RACE_CLOCK",
    )
    sp_tr.add_argument(
        "--post",
        action="store_true",
        help="Also append a matching message to .agents/coordinator/runtime/board.jsonl",
    )
    sp_tr.add_argument("--message", default=None, help="Optional board message override for --post")
    sp_tr.add_argument("--channel", default="main", help="Logical board channel for --post")
    sp_tr.add_argument("--board-file", default=None, help="Override path to board.jsonl")
    sp_tr.add_argument(
        "--transitions-file", default=None, help="Override path to transitions.jsonl"
    )
    sp_tr.add_argument(
        "--force",
        action="store_true",
        help="Record TAKEOVER without the Ready check. Needs --reason, and the record is "
        "marked as forced (manual recovery only; prefer promote-ready)",
    )
    sp_tr.add_argument("--json", action="store_true")
    sp_tr.set_defaults(func=cmd_transition)

    sp_pr = sub.add_parser(
        "promote-ready",
        help="Flip a Draft PR to Ready only when the local gate, adversarial LGTM, CI, and "
        "review threads are all clear, then record TAKEOVER",
    )
    sp_pr.add_argument("--pr", type=int, required=True, help="Pull request number")
    sp_pr.add_argument("--issue", type=int, default=None, help="Ticket issue number for TAKEOVER")
    sp_pr.add_argument("--agent", default="coordinator", help="Emitting role handle")
    sp_pr.add_argument(
        "--request-reviewers",
        action="store_true",
        help="Also request owner_login / default_reviewers (skipped when dry_run is on)",
    )
    sp_pr.add_argument("--repo-dir", dest="sub_repo_dir", default=None)
    sp_pr.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_pr.add_argument("--no-fetch", action="store_true", help="Skip git fetch origin")
    sp_pr.add_argument("--json", action="store_true")
    sp_pr.set_defaults(func=cmd_promote_ready)

    sp_w = sub.add_parser(
        "watch",
        help="Wait over REST (no GraphQL, no model tokens) until an open PR changes, a settle "
        "window ends, or --max-wait passes",
    )
    sp_w.add_argument("--interval", type=float, default=30.0, help="Seconds between polls")
    sp_w.add_argument(
        "--max-wait", type=float, default=1800.0, help="Give up after this many seconds"
    )
    sp_w.add_argument("--pr", type=int, action="append", default=None, help="Watch only this PR")
    sp_w.add_argument("--state-file", default=None, help="Override path to watch_state.json")
    sp_w.add_argument("--once", action="store_true", help="Poll one time and exit")
    sp_w.add_argument("--repo-dir", dest="sub_repo_dir", default=None)
    sp_w.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_w.add_argument("--json", action="store_true")
    sp_w.set_defaults(func=cmd_watch)

    sp_re = sub.add_parser(
        "record-escape",
        help="Capture post-Adv-LGTM human review escape substance to human_escapes.jsonl",
    )
    sp_re.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_re.add_argument("--pr", type=int, required=True, help="Pull request number")
    sp_re.add_argument("--issue", type=int, default=None, help="Optional originating issue number")
    sp_re.add_argument("--dev-model", default="", help="Optional developer worker model")
    sp_re.add_argument("--adv-model", default="", help="Optional adversarial reviewer model")
    sp_re.add_argument("--escapes-file", default=None, help="Override path to human_escapes.jsonl")
    sp_re.add_argument("--json", action="store_true")
    sp_re.set_defaults(func=cmd_record_escape)

    sp_es = sub.add_parser(
        "escapes",
        help="List or mark distilled human review escapes (human_escapes.jsonl)",
    )
    sp_es.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_es.add_argument(
        "--undistilled",
        action="store_true",
        help="List only escapes with distilled == false",
    )
    sp_es.add_argument(
        "--mark-distilled",
        type=int,
        default=None,
        metavar="PR",
        help="Mark PR's captured human escape as distilled: true",
    )
    sp_es.add_argument(
        "--cause",
        choices=("code", "process"),
        default=None,
        help="With --mark-distilled or --set-cause: what the escape was about",
    )
    sp_es.add_argument(
        "--set-cause",
        type=int,
        default=None,
        metavar="PR",
        help="Set or change the cause of PR's escape record (needs --cause)",
    )
    sp_es.add_argument("--escapes-file", default=None, help="Override path to human_escapes.jsonl")
    sp_es.add_argument(
        "--reclassify",
        action="store_true",
        help=(
            "Re-check every stored record against the current rules and print what changed. "
            "Each pull request is read again from the code host"
        ),
    )
    sp_es.add_argument(
        "--dry-run",
        action="store_true",
        help="With --reclassify: print what would change and save nothing",
    )
    sp_es.add_argument(
        "--all-merged",
        action="store_true",
        help=(
            "With --reclassify: also read every merged pull request on record and add a "
            "record for each escape or follow-up that has none"
        ),
    )
    sp_es.add_argument(
        "--leave-unhandled",
        action="store_true",
        help=(
            "With --all-merged: do not mark the added records as handled, so the "
            "coordinator is asked to distil them"
        ),
    )
    sp_es.add_argument(
        "--offline",
        action="store_true",
        help="With --reclassify: decide from the stored records alone, without the code host",
    )
    sp_es.add_argument("--json", action="store_true")
    sp_es.set_defaults(func=cmd_escapes)

    sp_rcf = sub.add_parser(
        "record-ci-failure",
        help="Capture and classify failing PR CI checks into ci_failures.jsonl",
    )
    sp_rcf.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_rcf.add_argument("--pr", type=int, required=True, help="Pull request number")
    sp_rcf.add_argument("--issue", type=int, default=None, help="Originating issue number")
    sp_rcf.add_argument(
        "--category",
        type=str.upper,
        choices=["AUTO", *CI_FAILURE_CATEGORIES],
        default="AUTO",
        help="Optional explicit classification override",
    )
    sp_rcf.add_argument("--ci-file", default=None, help="Override path to ci_failures.jsonl")
    sp_rcf.add_argument("--json", action="store_true")
    sp_rcf.set_defaults(func=cmd_record_ci_failure)

    sp_cif = sub.add_parser(
        "ci-failures",
        help="List or resolve captured CI failures (ci_failures.jsonl)",
    )
    sp_cif.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_cif.add_argument(
        "--undistilled",
        action="store_true",
        help="List only unresolved CI failures needing a pitfall, gate check, or filed issue",
    )
    sp_cif.add_argument(
        "--mark-resolved",
        default=None,
        metavar="ID_OR_PR",
        help="Mark CI failure record ID (or PR number) as resolved",
    )
    sp_cif.add_argument(
        "--resolution-kind",
        choices=CI_RESOLUTION_KINDS,
        default="pitfall",
        help="Durable artifact produced (pitfall, gate_check, issue, transient)",
    )
    sp_cif.add_argument(
        "--resolution-ref",
        default="",
        help="Issue number (e.g. '#340') or rule/check reference",
    )
    sp_cif.add_argument("--ci-file", default=None, help="Override path to ci_failures.jsonl")
    sp_cif.add_argument("--json", action="store_true")
    sp_cif.set_defaults(func=cmd_ci_failures)

    sp_pf = sub.add_parser(
        "pitfalls",
        help="Read area-scoped + global guardrails from review-pitfalls.md",
    )
    sp_pf.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_pf.add_argument(
        "--issue",
        type=int,
        default=None,
        help="Auto-fetch issue #<N>'s area:* labels (falls back to full file if offline)",
    )
    sp_pf.add_argument(
        "--area",
        action="append",
        default=None,
        help="Explicit area:<slug> filter (repeatable or comma-separated)",
    )
    sp_pf.add_argument(
        "--all",
        action="store_true",
        help="Return all sections of review-pitfalls.md without filtering",
    )
    sp_pf.add_argument(
        "--pitfalls-file",
        default=None,
        help="Override path to review-pitfalls.md (or set COORDINATOR_PITFALLS_PATH)",
    )
    sp_pf.add_argument(
        "--audit",
        action="store_true",
        help="Report bullet count, size, per-area counts, and untagged bullets against the budget",
    )
    sp_pf.add_argument(
        "--add",
        default=None,
        metavar="RULE",
        help="Add one validated single-line guardrail bullet under --area <slug> within budget",
    )
    sp_pf.add_argument(
        "--origin",
        default="",
        help="Optional bounce origin prefix for --add (SPEC, PLAN, WEAK_TESTS, CODE_BUG, INFRA)",
    )
    sp_pf.add_argument("--json", action="store_true")
    sp_pf.set_defaults(func=cmd_pitfalls)

    sp_oa = sub.add_parser(
        "operator-action",
        help="List or report Coordinator outcomes for Scorecard operator actions",
    )
    sp_oa.add_argument("--repo-dir", dest="sub_repo_dir", default=None)
    sp_oa.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_oa.add_argument("--list", dest="list_actions", action="store_true")
    sp_oa.add_argument("--id", dest="action_id", default="", help="Canonical <action>::<key> ID")
    sp_oa.add_argument("--action", dest="action_name", default="", help="Operator action name")
    sp_oa.add_argument("--key", dest="item_key", default="", help="Scorecard item key")
    sp_oa.add_argument(
        "--state",
        choices=OPERATOR_ACTION_REPORT_STATES,
        default=None,
        help="New state reported by the Coordinator (acknowledged, done, declined)",
    )
    sp_oa.add_argument(
        "--link",
        default="",
        help="Durable artifact path, PR/issue ref, or URL (required when --state done)",
    )
    sp_oa.add_argument(
        "--reason",
        default="",
        help="Why the action was declined (required when --state declined) or completion note",
    )
    sp_oa.add_argument("--area", default="", help="Optional area:<slug> for effect tracking")
    sp_oa.add_argument("--metric", default="", help="Optional baseline measure key")
    sp_oa.add_argument("--baseline-value", type=float, default=None)
    sp_oa.add_argument("--state-file", default=None, help="Override path to operator_state.json")
    sp_oa.add_argument("--json", action="store_true")
    sp_oa.set_defaults(func=cmd_operator_action)

    sp_la = sub.add_parser(
        "label-areas",
        help="Propose area:* labels for open issues that have none (add them with --apply)",
    )
    sp_la.add_argument("--apply", action="store_true", help="Create and add the proposed labels")
    sp_la.add_argument("--repo-dir", dest="sub_repo_dir", default=None)
    sp_la.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_la.add_argument("--json", action="store_true")
    sp_la.set_defaults(func=cmd_label_areas)

    sp_sc = sub.add_parser(
        "scorecard",
        help="Print the board Scorecard: KPIs, pitfalls file health, and the Do / Don't brief",
    )
    sp_sc.add_argument("--window", choices=("all", "last20"), default="all")
    sp_sc.add_argument(
        "--ledger-file",
        default=None,
        help="Read this board history file instead of the project's (it is never changed)",
    )
    sp_sc.add_argument(
        "--full",
        action="store_true",
        help="With --json, give every item of the long lists instead of the first few",
    )
    sp_sc.add_argument("--repo-dir", dest="sub_repo_dir", default=None)
    sp_sc.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_sc.add_argument("--json", action="store_true")
    sp_sc.set_defaults(func=cmd_scorecard)

    sp_ap = sub.add_parser(
        "audit-project-data",
        help=(
            "Audit saved board history and operator state with no evidence in this project, "
            "and optionally remove listed items after making verified copies"
        ),
    )
    sp_ap.add_argument("--repo-dir", dest="sub_repo_dir", default=None)
    sp_ap.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_ap.add_argument("--json", action="store_true")
    sp_ap.add_argument(
        "--remove",
        action="store_true",
        help="Remove listed items after copying each changed file (requires --report-fingerprint)",
    )
    sp_ap.add_argument(
        "--report-fingerprint",
        default=None,
        help="SHA-256 fingerprint printed by the read-only audit run",
    )
    sp_ap.add_argument(
        "--remove-mark",
        action="append",
        default=[],
        help="Remove one listed Scorecard mark (<field>:<key> or unique <key>; repeatable)",
    )
    sp_ap.add_argument(
        "--remove-lane",
        action="append",
        default=[],
        help="Remove one listed unknown work lane by slug (repeatable)",
    )
    sp_ap.set_defaults(func=cmd_audit_project_data)

    sp_md = sub.add_parser(
        "models",
        help="Discover live model quota pools and select cross-family or override reviewer model",
    )
    sp_md.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_md.add_argument("--dev-model", default="", help="Developer model ID or vendor family")
    sp_md.add_argument(
        "--issue", type=int, default=None, help="Infer dev-<issue> model if recorded"
    )
    sp_md.add_argument(
        "--role",
        choices=["test-rev", "adv-rev", "adv-rerev", "dev"],
        default="adv-rev",
    )
    cf_grp = sp_md.add_mutually_exclusive_group()
    cf_grp.add_argument(
        "--no-cross-family",
        action="store_true",
        help="One-off operator override disabling strict opposite-family selection",
    )
    cf_grp.add_argument(
        "--force-cross-family",
        action="store_true",
        help="Force cross-family selection even if coordinator.local.json disabled it",
    )
    sp_md.add_argument("--json", action="store_true")
    sp_md.set_defaults(func=cmd_models)

    sp_rw = sub.add_parser(
        "register-worker",
        help="Record or update a local worker in .agents/coordinator/runtime/members.json",
    )
    sp_rw.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_rw.add_argument("--name", required=True, help="Worker handle (e.g. dev-31, adv-rev-31)")
    sp_rw.add_argument("--model", required=True, help="Catalog model ID or tier")
    sp_rw.add_argument("--role", default="worker", help="Worker role (dev, test-rev, adv-rev)")
    sp_rw.add_argument("--conversation-id", default="", help="Optional conversation UUID")
    sp_rw.add_argument(
        "--state",
        choices=["working", "waiting", "killed"],
        default="working",
        help="Worker lifecycle state",
    )
    sp_rw.add_argument("--json", action="store_true")
    sp_rw.set_defaults(func=cmd_register_worker)

    sp_sr = sub.add_parser(
        "spawn-reviewer",
        help="Spawn a fresh-context cross-family reviewer conversation via agentapi",
    )
    sp_sr.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_sr.add_argument("--issue", type=int, required=True, help="Ticket issue number")
    sp_sr.add_argument("--pr", type=int, default=None, help="Optional pull request number")
    sp_sr.add_argument(
        "--role",
        choices=["test-rev", "adv-rev", "adv-rerev"],
        required=True,
        help="Reviewer gate role",
    )
    sp_sr.add_argument("--name", default="", help="Optional explicit worker handle override")
    sp_sr.add_argument("--dev-model", default="", help="Developer model ID or family")
    sp_sr.add_argument("--model", default="", help="Explicit catalog model ID override")
    sp_sr.add_argument("--prompt", default="", help="Blind reviewer brief text")
    sp_sr.add_argument("--prompt-file", default=None, help="Read reviewer brief from file")
    sp_sr.add_argument(
        "--coordinator-conv",
        default="",
        help="Coordinator conversation UUID for reactive wakeup on completion",
    )
    sr_cf = sp_sr.add_mutually_exclusive_group()
    sr_cf.add_argument("--no-cross-family", action="store_true")
    sr_cf.add_argument("--force-cross-family", action="store_true")
    sp_sr.add_argument("--json", action="store_true")
    sp_sr.set_defaults(func=cmd_spawn_reviewer)

    # --repo-dir is a global flag, but it is easy to type it after the subcommand. Accept
    # it in both places on every subcommand.
    for sub_parser in sub.choices.values():
        if "--repo-dir" not in sub_parser._option_string_actions:
            sub_parser.add_argument(
                "--repo-dir",
                dest="sub_repo_dir",
                default=None,
                help="Target git repository directory (same as the global --repo-dir)",
            )

    return p


def main(argv: list[str] | None = None) -> int:
    with use_cli_module(sys.modules[__name__]):
        parser = build_parser()
        args = parser.parse_args(argv)
        if getattr(args, "sub_repo_dir", None) and not getattr(args, "repo_dir", None):
            args.repo_dir = args.sub_repo_dir
        return int(args.func(args))


register_cli_module(sys.modules[__name__], dict(globals()))


if __name__ == "__main__":
    raise SystemExit(main())
