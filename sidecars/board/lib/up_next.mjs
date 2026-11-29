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

/**
 * Gate 5 human review queue sorting/formatting and Gate 0 Up Next queue building.
 */

export function sortHumanReviewQueue(tickets = []) {
  const readyTickets = (tickets || []).filter(
    (t) => t.gate === 5 && t.pr && !t.pr.isDraft && !t.pr.isStub
  );

  const scored = readyTickets.map((t) => {
    const pr = t.pr;
    const overlaps = Array.isArray(pr.overlappingOpenPrs) ? pr.overlappingOpenPrs.length : 0;
    const settled = Boolean(pr.ciSettled5m) && (pr.failingCount || 0) === 0;
    const isBotReadyMerge = pr.nextAction === 'BOT_PR_READY_FOR_SELF_APPROVE_AND_MERGE';
    const isReadyMerge = pr.nextAction === 'READY_TO_MERGE' || isBotReadyMerge;
    const shared = Boolean(pr.touchesSharedContract);

    let priorityBucket = 5;
    let tier = 'SETTLING_CI';
    let tierLabel = '5 · Settling / CI Running';

    if (settled && overlaps === 0 && !shared && isReadyMerge) {
      priorityBucket = 1;
      tier = isBotReadyMerge ? 'BOT_PR_READY' : 'READY_LEAF';
      tierLabel = isBotReadyMerge
        ? '1 · 🤖 Bot PR Assessed · Ready to Approve & Merge'
        : '1 · Ready Leaf (Drain First)';
    } else if (settled && overlaps === 0 && !shared) {
      priorityBucket = 2;
      tier = 'REVIEW_LEAF';
      tierLabel = '2 · Disjoint Leaf (Fast Unblocker)';
    } else if (settled && overlaps === 0 && shared) {
      priorityBucket = 3;
      tier = 'SHARED_CONTRACT';
      tierLabel = '3 · Shared Contract (Merge After Leaves)';
    } else if (overlaps > 0) {
      priorityBucket = 4;
      tier = 'OVERLAPPING_FILES';
      tierLabel = `4 · Shares Files (${overlaps} Sibling PR${overlaps === 1 ? '' : 's'})`;
    }

    return {
      priorityBucket,
      isReadyMerge,
      tier,
      tierLabel,
      issue: t.issue,
      displayId: t.displayId || '',
      prNumber: pr.number,
      title: t.title,
      url: pr.url,
      issueUrl: t.issueUrl,
      touchesSharedContract: shared,
      overlappingCount: overlaps,
      ciSettled5m: settled,
      settleActive: Boolean(pr.settleActive),
      settleRemaining: pr.settleRemaining ?? 0,
      advLgtm: Boolean(pr.advLgtmOnHead || pr.pureMainMergeSinceAdvLgtm),
      nextAction: pr.nextAction || '',
      reviewers: pr.approvedBy?.length ? pr.approvedBy : pr.requestedReviewers || [],
    };
  });

  scored.sort((a, b) => {
    if (a.priorityBucket !== b.priorityBucket) return a.priorityBucket - b.priorityBucket;
    if (a.isReadyMerge !== b.isReadyMerge) return a.isReadyMerge ? -1 : 1;
    return a.prNumber - b.prNumber;
  });

  return scored.map((item, idx) => {
    const { priorityBucket: _pb, isReadyMerge: _rm, ...rest } = item;
    return { rank: idx + 1, ...rest };
  });
}

export function formatReviewDigestMarkdown(queueItems = [], repoInfo = {}) {
  const slug = repoInfo?.repoSlug || 'repository';
  const base = repoInfo?.webBaseUrl || '';
  if (!queueItems.length) {
    return `### Gate 5 Human Review Queue — ${slug}\n_No Ready PRs currently waiting in Gate 5._`;
  }
  const lines = [`### Gate 5 Human Review Queue — ${slug}`];
  for (const q of queueItems) {
    const prLink = q.url ? `[PR #${q.prNumber}](${q.url})` : `PR #${q.prNumber}`;
    const issUrl = q.issueUrl || (base ? `${base}/issues/${q.issue}` : '');
    const issLabel = q.displayId || `#${q.issue}`;
    const issLink = issUrl ? `[${issLabel}](${issUrl})` : issLabel;
    const advTxt = q.advLgtm ? 'Adv LGTM ✓' : 'Adv pending';
    const settleTxt = q.ciSettled5m ? 'Settled ✓' : `Settle ${q.settleRemaining}s left`;
    lines.push(`- [ ] ${prLink} — ${q.title} (${issLink}) · **${q.tierLabel}** · ${advTxt} · ${settleTxt}`);
  }
  return lines.join('\n');
}

// Keeps the CLI's snake_case host capacity fields and adds camelCase lane fields for the UI.
export function shapeHostCapacity(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const lanes = Number(raw.recommended_wave_lanes ?? raw.recommendedWaveLanes);
  return {
    ...raw,
    recommendedWaveLanes: Number.isFinite(lanes) && lanes > 0 ? Math.trunc(lanes) : null,
    recommendedWaveLanesSource: String(
      raw.recommended_wave_lanes_source ?? raw.recommendedWaveLanesSource ?? ''
    ),
  };
}

export function resolveRecommendedWaveLanes(repoInfo) {
  const cap = repoInfo?.hostCapacity;
  const lanes = Number(cap?.recommendedWaveLanes ?? cap?.recommended_wave_lanes);
  return Number.isFinite(lanes) && lanes > 0 ? Math.trunc(lanes) : 0;
}

// Open issues the backlog command left out because they carry no ready label: how many,
// the labels that make one ready, and one line to show. No item is made for them, so the
// board draws no card and counts none of them as ready.
function shapeNotReady(backlogData) {
  const rows = Array.isArray(backlogData?.not_ready) ? backlogData.not_ready : [];
  const labels = Array.isArray(backlogData?.ready_labels)
    ? backlogData.ready_labels.map((l) => String(l || '').trim()).filter(Boolean)
    : [];
  const count = rows.length;
  if (count === 0) return { count: 0, labels, note: '' };
  const given = typeof backlogData.not_ready_note === 'string' ? backlogData.not_ready_note.trim() : '';
  const how =
    labels.length === 1
      ? `the label: ${labels[0]}`
      : labels.length > 1
      ? `one of the labels: ${labels.join(', ')}`
      : 'a ready label';
  const note =
    given ||
    `${count === 1 ? '1 open issue is' : `${count} open issues are`} not marked ready. An issue becomes ready with ${how}.`;
  return { count, labels, note };
}

export function buildUpNextQueue(
  backlogData = null,
  tickets = [],
  webBaseUrl = 'https://github.com/local/repository',
  { recommendedWaveLanes = 0 } = {}
) {
  const laneCap =
    Number.isFinite(Number(recommendedWaveLanes)) && Number(recommendedWaveLanes) > 0
      ? Math.trunc(Number(recommendedWaveLanes))
      : 0;
  if (!backlogData || typeof backlogData !== 'object') {
    return {
      loaded: false,
      backlogSource: 'github',
      boardWarning: null,
      readyCount: 0,
      softReadyCount: 0,
      lockedFilesCount: 0,
      activeEditFilesCount: 0,
      settledReviewFilesCount: 0,
      bundleCandidates: [],
      disjointReadyIds: [],
      bundledReadyIds: [],
      waveDispatchIds: [],
      waveDeferredIds: [],
      recommendedWaveLanes: laneCap,
      notReady: shapeNotReady(null),
      items: [],
    };
  }

  const backlogSource = String(backlogData.backlog_source || 'github');
  const boardWarning = backlogData.board_warning ? String(backlogData.board_warning) : null;

  const activeIssueSet = new Set(
    (Array.isArray(tickets) ? tickets : []).map((t) => Number(t?.issue)).filter((n) => n > 0)
  );
  const inFlightFiles =
    backlogData.in_flight_files && typeof backlogData.in_flight_files === 'object'
      ? backlogData.in_flight_files
      : {};
  const activeEditFiles =
    backlogData.active_edit_files && typeof backlogData.active_edit_files === 'object'
      ? backlogData.active_edit_files
      : {};
  const settledReviewFiles =
    backlogData.settled_review_files && typeof backlogData.settled_review_files === 'object'
      ? backlogData.settled_review_files
      : {};
  const lockedFilesCount = Object.keys(inFlightFiles).length;
  const activeEditFilesCount = Object.keys(activeEditFiles).length;
  const settledReviewFilesCount = Object.keys(settledReviewFiles).length;
  const bundleCandidates = (Array.isArray(backlogData.bundle_candidates)
    ? backlogData.bundle_candidates
    : []
  )
    .map((bc) => {
      const issues = Array.isArray(bc?.issues)
        ? bc.issues.map((n) => Number(n)).filter((n) => n > 0 && !activeIssueSet.has(n))
        : [];
      if (issues.length < 2) return null;
      return {
        area: String(bc?.area || ''),
        issues,
        sharedFiles: Array.isArray(bc?.shared_files) ? bc.shared_files.map(String) : [],
        allMentionedFiles: Array.isArray(bc?.all_mentioned_files)
          ? bc.all_mentioned_files.map(String)
          : [],
        activeEditOverlaps: Array.isArray(bc?.active_edit_overlaps)
          ? bc.active_edit_overlaps.map(String)
          : [],
        branchSlug: `dev-${issues.join('-')}`,
        closesClause: issues.map((n) => `Closes #${n}`).join(', '),
        // 'explicit': the tickets name the same files. 'shared_contract': at least one
        // ticket names no code file and inherits the repo's shared core files.
        overlapSource: bc?.overlap_source === 'shared_contract' ? 'shared_contract' : 'explicit',
        inferredSharedFiles: Array.isArray(bc?.inferred_shared_files)
          ? bc.inferred_shared_files.map(String)
          : [],
        // Bundles with the same overlapGroup edit the same files and merge one after another.
        overlapGroup: Number(bc?.overlap_group) || 0,
      };
    })
    .filter(Boolean);
  const cleanBase = String(webBaseUrl || '').replace(/\/+$/, '');

  const shapeItem = (raw, isSoft) => {
    const issue = Number(raw?.number || 0);
    if (!issue || activeIssueSet.has(issue)) return null;
    const epicNum = Number(raw?.epic || raw?.parent || 0) || null;
    const labels = Array.isArray(raw?.labels) ? raw.labels.map((l) => String(l || '')) : [];
    const areas = labels.filter((l) => l.startsWith('area:'));
    const openBlockers = Array.isArray(raw?.open_blockers)
      ? raw.open_blockers.map((n) => Number(n)).filter(Boolean)
      : [];
    const blockerOpenPrs = Array.isArray(raw?.blocker_open_prs)
      ? raw.blocker_open_prs.map((n) => Number(n)).filter(Boolean)
      : [];
    const mentionedLockedFiles = Array.isArray(raw?.mentioned_locked_files)
      ? raw.mentioned_locked_files
          .filter((m) => m && m.path)
          .map((m) => ({
            path: String(m.path),
            prs: Array.isArray(m.prs) ? m.prs.map((p) => Number(p)).filter(Boolean) : [],
          }))
      : [];

    let statusKind = 'disjoint';
    let statusLabel = '⚡ Disjoint from open PRs';
    if (isSoft) {
      statusKind = 'soft_ready';
      const prHint = blockerOpenPrs.length
        ? blockerOpenPrs.map((p) => `PR #${p}`).join(', ')
        : openBlockers.map((b) => `#${b}`).join(', ');
      statusLabel = prHint ? `⏳ Soft-ready behind ${prHint}` : '⏳ Soft-ready';
    } else if (mentionedLockedFiles.length > 0) {
      statusKind = 'warn_locked';
      const prSet = [...new Set(mentionedLockedFiles.flatMap((m) => m.prs))];
      const prTxt = prSet.length ? ` (${prSet.map((p) => `PR #${p}`).join(', ')})` : '';
      statusLabel = `⚠ Mentions ${mentionedLockedFiles.length} locked file${
        mentionedLockedFiles.length === 1 ? '' : 's'
      }${prTxt}`;
    }

    return {
      issue,
      title: String(raw?.title || `Issue #${issue}`),
      bucket: isSoft ? 'soft_ready' : 'dispatchable_ready',
      statusKind,
      statusLabel,
      issueUrl: raw?.url ? String(raw.url) : cleanBase ? `${cleanBase}/issues/${issue}` : '',
      epic: epicNum,
      epicUrl: epicNum && cleanBase ? `${cleanBase}/issues/${epicNum}` : '',
      areas,
      labels,
      openBlockers,
      blockerOpenPrs,
      mentionedLockedFiles,
    };
  };

  const readyItems = (Array.isArray(backlogData.dispatchable_ready)
    ? backlogData.dispatchable_ready
    : []
  )
    .map((r) => shapeItem(r, false))
    .filter(Boolean)
    .sort((a, b) => {
      const aWarn = a.statusKind === 'disjoint' ? 0 : 1;
      const bWarn = b.statusKind === 'disjoint' ? 0 : 1;
      if (aWarn !== bWarn) return aWarn - bWarn;
      return a.issue - b.issue;
    });

  const softItems = (Array.isArray(backlogData.soft_ready) ? backlogData.soft_ready : [])
    .map((r) => shapeItem(r, true))
    .filter(Boolean)
    .sort((a, b) => a.issue - b.issue);

  const disjointReadyIds = readyItems
    .filter((it) => it.statusKind === 'disjoint')
    .map((it) => it.issue);
  // A raw wave launches one worker per ticket. Tickets that belong to a bundle candidate
  // edit the same files as their bundle mates, so they are left for a bundle dispatch, and
  // the wave is capped at the host's recommended lane count.
  const bundledIssueSet = new Set(bundleCandidates.flatMap((bc) => bc.issues));
  const bundledReadyIds = disjointReadyIds.filter((n) => bundledIssueSet.has(n));
  const unbundledDisjointIds = disjointReadyIds.filter((n) => !bundledIssueSet.has(n));
  const waveDispatchIds = laneCap > 0 ? unbundledDisjointIds.slice(0, laneCap) : unbundledDisjointIds;
  const waveDeferredIds = unbundledDisjointIds.slice(waveDispatchIds.length);

  return {
    loaded: true,
    backlogSource,
    boardWarning,
    readyCount: readyItems.length,
    softReadyCount: softItems.length,
    lockedFilesCount,
    activeEditFilesCount,
    settledReviewFilesCount,
    bundleCandidates,
    disjointReadyIds,
    bundledReadyIds,
    waveDispatchIds,
    waveDeferredIds,
    recommendedWaveLanes: laneCap,
    notReady: shapeNotReady(backlogData),
    items: [...readyItems, ...softItems],
  };
}
