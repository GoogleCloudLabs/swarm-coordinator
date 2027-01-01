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
import json
import os
import re
import shutil as shutil
import subprocess
import sys
import time as time
from pathlib import Path
from typing import Any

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
from coord_lib.path_policy import (  # noqa: E402
    DEFAULT_FAST_TRACK_GLOBS as DEFAULT_FAST_TRACK_GLOBS,
    DEFAULT_SENSITIVE_PATH_GLOBS as DEFAULT_SENSITIVE_PATH_GLOBS,
    HARD_FLOOR_SENSITIVE_PATHS as HARD_FLOOR_SENSITIVE_PATHS,
    collect_changed_dest_paths as collect_changed_dest_paths,
    collect_touched_paths as collect_touched_paths,
    evaluate_verify_gate_policy as evaluate_verify_gate_policy,
    fast_track_globs_warnings as fast_track_globs_warnings,
    find_legacy_fast_track_globs as find_legacy_fast_track_globs,
    is_effective_sensitive_path as is_effective_sensitive_path,
    is_path_fast_track_eligible as is_path_fast_track_eligible,
    resolve_effective_sensitive_paths as resolve_effective_sensitive_paths,
    split_glob_patterns as split_glob_patterns,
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
    _select_pr_next_action as _select_pr_next_action,
    _set_project_status as _set_project_status,
    cmd_append_nits as cmd_append_nits,
    cmd_prs as cmd_prs,
    cmd_set_status as cmd_set_status,
    cmd_sync_board as cmd_sync_board,
    normalized_human_review_labels as normalized_human_review_labels,
)
from coord_lib.pr_queries import (  # noqa: E402
    FETCH_GAP_CHECKS as FETCH_GAP_CHECKS,
    FETCH_GAP_COMMENTS as FETCH_GAP_COMMENTS,
    FETCH_GAP_DETAILS as FETCH_GAP_DETAILS,
    FETCH_GAP_LABELS as FETCH_GAP_LABELS,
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
    _classify_open_pr_file_locks as _classify_open_pr_file_locks,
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
from coord_lib.reading_guide import (  # noqa: E402
    DEFAULT_GENERATED_FILE_GLOBS as DEFAULT_GENERATED_FILE_GLOBS,
    DEFAULT_LOCKFILE_GLOBS as DEFAULT_LOCKFILE_GLOBS,
    DEFAULT_SENSITIVE_PATHS as DEFAULT_SENSITIVE_PATHS,
    MAX_PAST_ESCAPES_SHOWN as MAX_PAST_ESCAPES_SHOWN,
    READING_GUIDE_MARKER as READING_GUIDE_MARKER,
    build_reading_guide_data as build_reading_guide_data,
    cmd_reading_guide as cmd_reading_guide,
    escape_markdown_text as escape_markdown_text,
    format_markdown_code_span as format_markdown_code_span,
    publish_reading_guide as publish_reading_guide,
    render_reading_guide_markdown as render_reading_guide_markdown,
    resolve_generated_file_globs as resolve_generated_file_globs,
    resolve_sensitive_paths_config as resolve_sensitive_paths_config,
    upsert_reading_guide_comment as upsert_reading_guide_comment,
)
from coord_lib.risk_band import (  # noqa: E402
    ADV_ROUNDS_HIGH as ADV_ROUNDS_HIGH,
    ADV_ROUNDS_MEDIUM as ADV_ROUNDS_MEDIUM,
    AREA_ESCAPE_MIN_MERGED_PRS as AREA_ESCAPE_MIN_MERGED_PRS,
    AREA_ESCAPE_RATE_MEDIUM_PCT as AREA_ESCAPE_RATE_MEDIUM_PCT,
    BOUNCES_HIGH as BOUNCES_HIGH,
    RISK_BANDS_FILENAME as RISK_BANDS_FILENAME,
    RISK_BAND_VALUES as RISK_BAND_VALUES,
    SOURCE_LINES_HIGH as SOURCE_LINES_HIGH,
    SOURCE_LINES_MEDIUM_MIN as SOURCE_LINES_MEDIUM_MIN,
    evaluate_risk_band as evaluate_risk_band,
    format_risk_band_banner as format_risk_band_banner,
    record_risk_band as record_risk_band,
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
    FOCUS_EVENTS as FOCUS_EVENTS,
    GATE2_ORIGIN_BUCKETS as GATE2_ORIGIN_BUCKETS,
    MAX_FOCUS_ITEMS as MAX_FOCUS_ITEMS,
    MAX_FOCUS_NOTE_LEN as MAX_FOCUS_NOTE_LEN,
    MAX_REVIEW_ROUND as MAX_REVIEW_ROUND,
    MENTION_RE as MENTION_RE,
    REVIEW_ROUND_EVENTS as REVIEW_ROUND_EVENTS,
    TRANSITION_EVENTS as TRANSITION_EVENTS,
    _CAUSE_HELP as _CAUSE_HELP,
    _NAMES_A_THING_RE as _NAMES_A_THING_RE,
    _append_board_entry as _append_board_entry,
    _append_transition_entry as _append_transition_entry,
    _board_file_path as _board_file_path,
    _compact_expired_runtime_records as _compact_expired_runtime_records,
    _format_default_transition_message as _format_default_transition_message,
    _runtime_dir_path as _runtime_dir_path,
    _transitions_file_path as _transitions_file_path,
    clean_focus_note as clean_focus_note,
    names_a_finding as names_a_finding,
    normalize_focus_path as normalize_focus_path,
    parse_focus_arg as parse_focus_arg,
    parse_focus_args as parse_focus_args,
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
    _gate_receipts_file_path as _gate_receipts_file_path,
    _install_worktree_push_guard as _install_worktree_push_guard,
    _is_commit_accounted_for as _is_commit_accounted_for,
    _is_pid_alive as _is_pid_alive,
    _is_worktree_clean_for_receipt as _is_worktree_clean_for_receipt,
    _prune_dead_gate_queue_entries as _prune_dead_gate_queue_entries,
    _prune_safe_local_branches as _prune_safe_local_branches,
    _read_gate_queue_unlocked as _read_gate_queue_unlocked,
    _read_gate_receipt_map as _read_gate_receipt_map,
    _read_verified_gate_shas as _read_verified_gate_shas,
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
from coord_lib.wave_gate import (  # noqa: E402
    cmd_verify_wave as cmd_verify_wave,
)
from coord_lib.wave_handoff import (  # noqa: E402
    WAVE_HANDOFF_FILENAME as WAVE_HANDOFF_FILENAME,
    WAVE_HANDOFF_MAX_LINES as WAVE_HANDOFF_MAX_LINES,
    WAVE_HANDOFF_STATE_FILENAME as WAVE_HANDOFF_STATE_FILENAME,
    apply_wave_handoff_info as apply_wave_handoff_info,
    cmd_wave_handoff as cmd_wave_handoff,
    evaluate_handoff_holds as evaluate_handoff_holds,
    inspect_wave_handoff_status as inspect_wave_handoff_status,
    resolve_fresh_coordinator_per_wave as resolve_fresh_coordinator_per_wave,
    wave_handoff_paths as wave_handoff_paths,
)
from coord_lib.wave_review_ledger import (  # noqa: E402
    COMMENT_KINDS as COMMENT_KINDS,
    WAVE_REVIEWS_NAME as WAVE_REVIEWS_NAME,
    compute_wave_review_status as compute_wave_review_status,
)
from coord_lib.wave_review import (  # noqa: E402
    build_wave_review_payload as build_wave_review_payload,
    cmd_wave_review as cmd_wave_review,
)
from coord_lib.ci_failures import (  # noqa: E402
    CI_FAILURE_CATEGORIES as CI_FAILURE_CATEGORIES,
    CI_RESOLUTION_KINDS as CI_RESOLUTION_KINDS,
    _FAILED_TEST_ID_RE as _FAILED_TEST_ID_RE,
    _LOCAL_GAP_CI_RE as _LOCAL_GAP_CI_RE,
    _TRANSIENT_CI_LOG_RE as _TRANSIENT_CI_LOG_RE,
    _ci_failures_file_path as _ci_failures_file_path,
    _classify_ci_failure as _classify_ci_failure,
    _fetch_pr_ci_failure_details as _fetch_pr_ci_failure_details,
    _ingest_pr_ci_failures as _ingest_pr_ci_failures,
    _is_failing_deduped_check_context as _is_failing_deduped_check_context,
    _normalize_ci_signature as _normalize_ci_signature,
    _read_existing_ci_failure_ids as _read_existing_ci_failure_ids,
    cmd_ci_failures as cmd_ci_failures,
    cmd_record_ci_failure as cmd_record_ci_failure,
)
from coord_lib.escapes import (  # noqa: E402
    AGENT_APPROVAL_EVENT as AGENT_APPROVAL_EVENT,
    AGENT_COMMENT_MARKER_RE as AGENT_COMMENT_MARKER_RE,
    ESCAPE_CLASSIFIER_VERSION as ESCAPE_CLASSIFIER_VERSION,
    ESCAPE_FACTS_ATTEMPTS as ESCAPE_FACTS_ATTEMPTS,
    ESCAPE_GIVE_UP_AFTER as ESCAPE_GIVE_UP_AFTER,
    ESCAPE_RECORD_EXTRAS as ESCAPE_RECORD_EXTRAS,
    ESCAPE_SWEEP_FILE as ESCAPE_SWEEP_FILE,
    HUMAN_ACTION_PHRASE_RE as HUMAN_ACTION_PHRASE_RE,
    _APPROVAL_CONDITION_RE as _APPROVAL_CONDITION_RE,
    _APPROVAL_OPENING_RE as _APPROVAL_OPENING_RE,
    _ESCAPE_RANK as _ESCAPE_RANK,
    _INLINE_CODE_RE as _INLINE_CODE_RE,
    _NEGATION_AFTER_RE as _NEGATION_AFTER_RE,
    _NEGATION_BEFORE_RE as _NEGATION_BEFORE_RE,
    _NO_CHANGE_NOTE_RE as _NO_CHANGE_NOTE_RE,
    _NOTHING_TO_DO_RE as _NOTHING_TO_DO_RE,
    _PROSE_QUESTION_IN_CODE_RE as _PROSE_QUESTION_IN_CODE_RE,
    _QUESTION_MARK_RE as _QUESTION_MARK_RE,
    _READY_BODY_REQUEST_RE as _READY_BODY_REQUEST_RE,
    _READY_HELD_BACK_RE as _READY_HELD_BACK_RE,
    _READY_QUALIFIER_RE as _READY_QUALIFIER_RE,
    _READY_TO_MERGE_RE as _READY_TO_MERGE_RE,
    _WEB_ADDRESS_RE as _WEB_ADDRESS_RE,
    _asks_a_question as _asks_a_question,
    _asks_for_change as _asks_for_change,
    _escape_facts_from_response as _escape_facts_from_response,
    _escapes_file_path as _escapes_file_path,
    _fetch_pr_escape_facts_once as _fetch_pr_escape_facts_once,
    _int_or_zero as _int_or_zero,
    _is_approval_text as _is_approval_text,
    _is_worker_comment as _is_worker_comment,
    _says_pull_request_is_gone as _says_pull_request_is_gone,
    _text_under_title_asks_for_work as _text_under_title_asks_for_work,
    _title_says_ready_to_merge as _title_says_ready_to_merge,
    _without_code_and_addresses as _without_code_and_addresses,
    auto_record_human_escape as auto_record_human_escape,
    classify_escape_evidence as classify_escape_evidence,
    classify_stored_escape as classify_stored_escape,
    cmd_escapes as cmd_escapes,
    cmd_record_escape as cmd_record_escape,
    detect_post_ready_human_feedback as detect_post_ready_human_feedback,
    escape_record_extras as escape_record_extras,
    fetch_pr_escape_facts as fetch_pr_escape_facts,
    pr_commit_facts as pr_commit_facts,
    project_has_no_merges_on_record as project_has_no_merges_on_record,
    read_agent_approvals as read_agent_approvals,
    read_merge_records as read_merge_records,
    read_merged_prs as read_merged_prs,
    reclassify_escapes as reclassify_escapes,
    workers_share_owner_login_setting as workers_share_owner_login_setting,
    write_escape_sweep_file as write_escape_sweep_file,
)
from coord_lib.telemetry import (  # noqa: E402
    EVIDENCE_CLASSES as EVIDENCE_CLASSES,
    TELEMETRY_ACTIONS as TELEMETRY_ACTIONS,
    TELEMETRY_CONFLICT_CONTEXTS as TELEMETRY_CONFLICT_CONTEXTS,
    TELEMETRY_DEFAULT_LOCK_TIMEOUT_S as TELEMETRY_DEFAULT_LOCK_TIMEOUT_S,
    TELEMETRY_FILENAME as TELEMETRY_FILENAME,
    TELEMETRY_KINDS as TELEMETRY_KINDS,
    TELEMETRY_LOCK_MODES as TELEMETRY_LOCK_MODES,
    TELEMETRY_MAX_BYTES as TELEMETRY_MAX_BYTES,
    TELEMETRY_MAX_DEDUP_KEYS as TELEMETRY_MAX_DEDUP_KEYS,
    TELEMETRY_MAX_ROTATIONS as TELEMETRY_MAX_ROTATIONS,
    TELEMETRY_REBASE_OUTCOMES as TELEMETRY_REBASE_OUTCOMES,
    TELEMETRY_SCHEMA_VERSION as TELEMETRY_SCHEMA_VERSION,
    TELEMETRY_STATE_FILENAME as TELEMETRY_STATE_FILENAME,
    append_telemetry_event as append_telemetry_event,
    cmd_telemetry as cmd_telemetry,
    emit_telemetry_best_effort as emit_telemetry_best_effort,
    read_telemetry_events as read_telemetry_events,
    record_ci_checks_snapshot as record_ci_checks_snapshot,
    record_spawn_capacity_snapshot as record_spawn_capacity_snapshot,
    record_transition_lock_released as record_transition_lock_released,
    record_workspace_pruned as record_workspace_pruned,
    record_workspace_ready as record_workspace_ready,
    telemetry_file_path as telemetry_file_path,
    telemetry_state_path as telemetry_state_path,
)
from coord_lib.models import (  # noqa: E402
    _MODEL_QUOTA_KEYS as _MODEL_QUOTA_KEYS,
    _QUOTA_UNIT_HOURS as _QUOTA_UNIT_HOURS,
    MODEL_RISK_LEVELS as MODEL_RISK_LEVELS,
    MODEL_ROUTING_ROLES as MODEL_ROUTING_ROLES,
    QUOTA_FIVE_HOUR_MAX_HOURS as QUOTA_FIVE_HOUR_MAX_HOURS,
    QUOTA_WEEKLY_MIN_HOURS as QUOTA_WEEKLY_MIN_HOURS,
    resolve_routing_tier as resolve_routing_tier,
    _call_ls_rpc as _call_ls_rpc,
    _classify_vendor_and_tier as _classify_vendor_and_tier,
    _exec_agentapi as _exec_agentapi,
    _extract_trailing_json as _extract_trailing_json,
    _ls_base_url as _ls_base_url,
    _members_file_path as _members_file_path,
    _model_quota_fields as _model_quota_fields,
    _normalize_quota_summary as _normalize_quota_summary,
    _parse_quota_window_hours as _parse_quota_window_hours,
    _quota_pool_for_model as _quota_pool_for_model,
    _read_runtime_members as _read_runtime_members,
    _resolve_agentapi_bin as _resolve_agentapi_bin,
    _resolve_dev_model_for_issue as _resolve_dev_model_for_issue,
    _upsert_runtime_member as _upsert_runtime_member,
    classify_quota_window_kind as classify_quota_window_kind,
    cmd_models as cmd_models,
    cmd_register_worker as cmd_register_worker,
    cmd_spawn_reviewer as cmd_spawn_reviewer,
    compute_cross_family_status as compute_cross_family_status,
    discover_available_models as discover_available_models,
    effective_quota as effective_quota,
    quota_window_label as quota_window_label,
    select_reviewer_model as select_reviewer_model,
    urllib_request as urllib_request,
)
from coord_lib.scorecard_ops import (  # noqa: E402
    _AREA_DIR_HINTS as _AREA_DIR_HINTS,
    _AREA_EXT_HINTS as _AREA_EXT_HINTS,
    _AREA_TITLE_HINTS as _AREA_TITLE_HINTS,
    AREA_TAG_RE as AREA_TAG_RE,
    GLOBAL_HEADING_HINTS as GLOBAL_HEADING_HINTS,
    OPERATOR_ACTION_REPORT_STATES as OPERATOR_ACTION_REPORT_STATES,
    PITFALL_CATCH_ALL_PATTERNS as PITFALL_CATCH_ALL_PATTERNS,
    PITFALL_GENERIC_WORDS as PITFALL_GENERIC_WORDS,
    PITFALL_MAX_BULLETS as PITFALL_MAX_BULLETS,
    PITFALL_MAX_BYTES as PITFALL_MAX_BYTES,
    PITFALL_RAW_NOTE_PATTERNS as PITFALL_RAW_NOTE_PATTERNS,
    PITFALL_TARGET_BYTES as PITFALL_TARGET_BYTES,
    _board_action_measure as _board_action_measure,
    _clean_audit_text as _clean_audit_text,
    _cmd_pitfalls_add as _cmd_pitfalls_add,
    _collect_merged_prs as _collect_merged_prs,
    _insert_pitfall_bullet_markdown as _insert_pitfall_bullet_markdown,
    _iter_stored_review_notes as _iter_stored_review_notes,
    _normalize_area_slug as _normalize_area_slug,
    _prefix_reference_regex as _prefix_reference_regex,
    _scoped_gate_prefixes as _scoped_gate_prefixes,
    _strip_pitfall_prefix as _strip_pitfall_prefix,
    audit_pitfalls_markdown as audit_pitfalls_markdown,
    choose_area_label as choose_area_label,
    cmd_audit_project_data as cmd_audit_project_data,
    cmd_label_areas as cmd_label_areas,
    cmd_operator_action as cmd_operator_action,
    cmd_pitfalls as cmd_pitfalls,
    cmd_scorecard as cmd_scorecard,
    data_warning_lines as data_warning_lines,
    file_matches_area_slug as file_matches_area_slug,
    filter_pitfalls_markdown as filter_pitfalls_markdown,
    find_scoped_gate_blind_spots as find_scoped_gate_blind_spots,
    infer_area_slug as infer_area_slug,
    validate_pitfall_addition as validate_pitfall_addition,
)
# isort: on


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
    sp_init.add_argument(
        "--profile",
        choices=("traditional", "agent-optimized"),
        default=None,
        help="Settings preset (default: traditional); agent-optimized also writes AGENTS.md",
    )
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
    sp_b.add_argument(
        "--wave-issues", nargs="+", type=int, help="Active ticket numbers in the current wave"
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
    sp_wt.add_argument(
        "--reset",
        action="store_true",
        help="With --create: reset an existing local ticket branch back to base_ref",
    )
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
        "--install-hooks",
        default=None,
        metavar="WORKTREE_PATH",
        help="Install worktree pre-push receipt hooks on a linked worker worktree",
    )
    sp_wt.add_argument(
        "--no-install-hooks",
        action="store_true",
        help="Skip installing worktree pre-push receipt hooks during --create",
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
    sp_vg.add_argument(
        "--locked-files", nargs="*", default=None, help="File locks held by other wave tickets"
    )
    sp_vg.add_argument(
        "--exclusive-locked-files", nargs="*", default=None, help="Locks kept in both overlap modes"
    )
    sp_vg.add_argument("--allow-test-deletion", action="store_true")
    sp_vg.add_argument("--allow-secret-literals", action="store_true")
    sp_vg.add_argument(
        "--allow-wiring-edit",
        action="store_true",
        help="Allow changes to files listed in protected_wiring_files",
    )
    sp_vg.add_argument(
        "--allow-test-sleep",
        action="store_true",
        help="Skip the check for wall-clock sleep calls added to test files",
    )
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

    sp_vw = sub.add_parser(
        "verify-wave",
        help="Run wave_gate_command once on a combined wave branch and record a wave receipt",
    )
    sp_vw.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_vw.add_argument("--worktree", default=None, help="Checkout of the preview or base branch")
    sp_vw.add_argument(
        "--branch", default=None, help="Refuse unless this branch is checked out there"
    )
    sp_vw.add_argument(
        "--timeout-seconds",
        type=int,
        default=None,
        help="Stop the wave command after this many seconds (default: gate_timeout_seconds)",
    )
    sp_vw.add_argument("--wave", type=int, default=None, help="Wave number for the joint review")
    sp_vw.add_argument("--issue", type=int, action="append", help="Wave ticket (repeatable)")
    sp_vw.add_argument("--joint-clean", metavar="SHA", help="Record a clean joint review of SHA")
    sp_vw.add_argument("--reviewer", help="Joint reviewer name, joint-rev-w<W>[-<K>]")
    sp_vw.add_argument("--json", action="store_true")
    sp_vw.set_defaults(func=cmd_verify_wave)

    sp_wh = sub.add_parser(
        "wave-handoff",
        help="Write, read, or launch a wave-boundary coordinator handoff note",
    )
    sp_wh.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_wh.add_argument(
        "--write",
        action="store_true",
        help="Write a <100-line handoff note in .agents/coordinator/runtime/ from recorded state",
    )
    sp_wh.add_argument(
        "--read",
        action="store_true",
        help="Output the handoff note and mark it read so info --json stops reporting it unread",
    )
    sp_wh.add_argument(
        "--launch",
        action="store_true",
        help="Launch the next wave in a new conversation via agentapi or continue in place",
    )
    sp_wh.add_argument("--wave", type=int, default=None, help="Optional current wave number")
    sp_wh.add_argument("--issue", type=int, action="append", help="Wave ticket (repeatable)")
    sp_wh.add_argument(
        "--decision",
        action="append",
        default=None,
        help="Coordinator decision to include in the handoff note (repeatable)",
    )
    sp_wh.add_argument(
        "--open-item",
        action="append",
        default=None,
        help="Open item to include in the handoff note (repeatable)",
    )
    sp_wh.add_argument(
        "--owner-request",
        action="append",
        default=None,
        help="Owner request outside tickets to include in the handoff note (repeatable)",
    )
    sp_wh.add_argument(
        "--owner-question-pending",
        action="store_true",
        help="Hold handoff because an unanswered question to the owner is open",
    )
    sp_wh.add_argument(
        "--merge-in-progress",
        action="store_true",
        help="Hold handoff because a merge is actively in progress",
    )
    sp_wh.add_argument(
        "--model",
        default="",
        help="Optional model ID to pass when launching a fresh coordinator conversation",
    )
    sp_wh.add_argument("--json", action="store_true")
    sp_wh.set_defaults(func=cmd_wave_handoff)

    sp_wr = sub.add_parser(
        "wave-review",
        help="Structured review payload for a wave branch, and the human wave review ledger",
    )
    sp_wr.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_wr.add_argument("--base", default=None, help="Base ref (default: base_branch)")
    sp_wr.add_argument(
        "--head", default=None, help="Head ref (default: preview/wave-<N> with --wave, else HEAD)"
    )
    sp_wr.add_argument("--wave", type=int, default=None, help="Wave number N")
    sp_wr.add_argument(
        "--workflow-profile",
        choices=("traditional", "agent_optimized"),
        default=None,
        help="Virtual file projection (default: workflow_profile in coordinator.json)",
    )
    sp_wr.add_argument("--comment", action="store_true", help="Record a review comment")
    sp_wr.add_argument("--approve", action="store_true", help="Approve the wave at its head")
    sp_wr.add_argument("--request-fixes", action="store_true", help="Send the wave back for fixes")
    sp_wr.add_argument("--status", action="store_true", help="Show the wave's review state")
    sp_wr.add_argument("--file", default=None, help="Comment: repo-relative file")
    sp_wr.add_argument("--line", type=int, default=None, help="Comment: line number")
    sp_wr.add_argument("--ticket", type=int, default=None, help="Comment: ticket number")
    sp_wr.add_argument("--body", default=None, help="Comment: text")
    sp_wr.add_argument("--kind", choices=COMMENT_KINDS, default=None, help="Comment kind")
    sp_wr.add_argument(
        "--defer-nit",
        action="store_true",
        help="With --kind nit: also hand the nit to append-nits (never blocks the wave)",
    )
    sp_wr.add_argument("--reviewer", default=None, help="Approve/request-fixes: reviewer name")
    sp_wr.add_argument("--summary", default=None, help="Request-fixes: what must change")
    sp_wr.add_argument("--json", action="store_true")
    sp_wr.set_defaults(func=cmd_wave_review)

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
    sp_bd.add_argument(
        "--focus",
        action="append",
        default=None,
        metavar="PATH:LINE:TEXT",
        help=(
            "Repeatable (up to 3) for ADV_REVIEW_CLEAN / ADV_CHANGES_NEEDED: "
            "'path:line: what to check'"
        ),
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
        "--focus",
        action="append",
        default=None,
        metavar="PATH:LINE:TEXT",
        help=(
            "Repeatable (up to 3) for ADV_REVIEW_CLEAN / ADV_CHANGES_NEEDED: "
            "'path:line: what to check'"
        ),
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

    sp_rg = sub.add_parser(
        "reading-guide",
        help="Build and optionally post/update the deterministic reviewer reading guide comment",
    )
    sp_rg.add_argument("--pr", type=int, required=True, help="Pull request number")
    sp_rg.add_argument("--issue", type=int, default=None, help="Optional ticket issue number")
    sp_rg.add_argument(
        "--post",
        action="store_true",
        help="Post or update the reading guide comment on the pull request",
    )
    sp_rg.add_argument(
        "--record",
        action="store_true",
        help="Persist this risk band evaluation in runtime/risk_bands.jsonl",
    )
    sp_rg.add_argument("--repo-dir", dest="sub_repo_dir", default=None)
    sp_rg.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_rg.add_argument("--json", action="store_true")
    sp_rg.set_defaults(func=cmd_reading_guide)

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
        "--primary-model",
        default="",
        help="Optional primary model ID, label, or bucket to check against quota_threshold_pct",
    )
    sp_md.add_argument(
        "--issue", type=int, default=None, help="Infer dev-<issue> model if recorded"
    )
    sp_md.add_argument(
        "--role",
        choices=list(MODEL_ROUTING_ROLES),
        default="adv-rev",
    )
    sp_md.add_argument(
        "--risk",
        choices=list(MODEL_RISK_LEVELS),
        default=None,
        help="Optional ticket risk level (low, standard, high) for tiered routing",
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
        choices=["test-rev", "adv-rev", "adv-rerev", "adv-rev-wave"],
        required=True,
        help="Reviewer gate role",
    )
    sp_sr.add_argument(
        "--risk",
        choices=list(MODEL_RISK_LEVELS),
        default=None,
        help="Optional ticket risk level (low, standard, high) for tiered routing",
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

    sp_tel = sub.add_parser(
        "telemetry",
        help=(
            "Record bounded, non-blocking operational telemetry "
            "(.agents/coordinator/runtime/telemetry.jsonl)"
        ),
    )
    sp_tel.add_argument("action", choices=list(TELEMETRY_ACTIONS), help="Telemetry event action")
    sp_tel.add_argument("--config-file", dest="sub_config_file", default=None)
    sp_tel.add_argument("--issue", type=int, default=None, help="Optional issue number")
    sp_tel.add_argument("--pr", type=int, default=None, help="Optional pull request number")
    sp_tel.add_argument("--wave", type=int, default=None, help="Optional wave number")
    sp_tel.add_argument("--agent", default="coordinator", help="Emitting role handle")
    sp_tel.add_argument("--idempotency-key", default=None, help="Optional deduplication key")
    sp_tel.add_argument("--correlation-id", default=None, help="Optional shared correlation ID")
    sp_tel.add_argument("--telemetry-file", default=None, help="Override path to telemetry.jsonl")
    sp_tel.add_argument(
        "--lock-timeout-ms",
        type=int,
        default=50,
        help="Bounded wait in milliseconds when telemetry.jsonl.lock is contended",
    )
    sp_tel.add_argument("--ready", action="append", default=None, help="Ready issue numbers (CSV)")
    sp_tel.add_argument(
        "--chosen", action="append", default=None, help="Chosen issue numbers (CSV)"
    )
    sp_tel.add_argument("--held-json", default=None, help="JSON list of held issue entries")
    sp_tel.add_argument("--tie-break", default=None, help="Tie-break policy name")
    sp_tel.add_argument("--active-lanes", type=int, default=None, help="Active lane count")
    sp_tel.add_argument("--files", action="append", default=None, help="File paths (CSV)")
    sp_tel.add_argument("--mode", choices=list(TELEMETRY_LOCK_MODES), default="exclusive")
    sp_tel.add_argument("--reason", default="", help="Optional short reason")
    sp_tel.add_argument("--quota-json", default=None, help="Manual quota JSON (skips RPC probe)")
    sp_tel.add_argument(
        "--no-quota-probe",
        action="store_true",
        help="Skip live model quota discovery RPC probe",
    )
    sp_tel.add_argument(
        "--backlog-json",
        default=None,
        help="Path to saved backlog JSON (or '-' for stdin); tagged agent_reported",
    )
    sp_tel.add_argument("--branch", default=None, help="Source branch name")
    sp_tel.add_argument("--target-branch", default=None, help="Target branch name")
    sp_tel.add_argument("--head-oid", default=None, help="Head commit SHA")
    sp_tel.add_argument("--base-oid", default=None, help="Base commit SHA")
    sp_tel.add_argument("--new-head-oid", default=None, help="New head commit SHA after rebase")
    sp_tel.add_argument("--conflict-count", type=int, default=None, help="Conflict count")
    sp_tel.add_argument("--hunk-count", type=int, default=None, help="Conflicting hunk count")
    sp_tel.add_argument("--duration-ms", type=int, default=None, help="Elapsed duration in ms")
    sp_tel.add_argument("--context", choices=list(TELEMETRY_CONFLICT_CONTEXTS), default=None)
    sp_tel.add_argument("--outcome", choices=list(TELEMETRY_REBASE_OUTCOMES), default=None)
    sp_tel.add_argument("--conflict-files-count", type=int, default=None)
    sp_tel.add_argument("--json", action="store_true")
    sp_tel.set_defaults(func=cmd_telemetry)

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
