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
 * Dynamic model family classification, quota window grouping, and cross-family reserve state.
 */

// ---------------------------------------------------------------------------
// Dynamic Model Family & Quota Pool Grouping
// ---------------------------------------------------------------------------

function slugifyModelLabel(label) {
  return String(label || 'model')
    .toLowerCase()
    .replace(/\([^)]*\)/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

// A model setting that names no model: the worker inherits its model, or the host picks
// one. Nothing can be said about the family that ran, so it is shown as unknown.
const UNSET_MODEL_RE = /^(?:auto|automatic|inherit|inherited|default|unknown|none)$/i;
export function isUnsetModelName(rawModelOrLabel) {
  const raw = String(rawModelOrLabel || '').trim();
  if (!raw) return true;
  if (UNSET_MODEL_RE.test(raw)) return true;
  // A catalog label for such a setting, for example "Host Default (auto)".
  return /\((?:auto|automatic|inherit|inherited|default)\)\s*$/i.test(raw) || /^host default\b/i.test(raw);
}

function catalogModelFor(raw, catalogModels) {
  if (!Array.isArray(catalogModels) || catalogModels.length === 0) return null;
  const lower = String(raw || '').trim().toLowerCase();
  return (
    catalogModels.find((m) => {
      const slug = String(m?.slug || m?.catalog_id || '').trim().toLowerCase();
      const label = String(m?.label || '').trim().toLowerCase();
      return (slug && slug === lower) || (label && label === lower);
    }) || null
  );
}

// The family of a model name. The vendor is tested first: a name that holds a vendor and
// a tier word ("gpt-9-pro") belongs to its vendor. Only a name with no vendor word is
// placed by a model or tier word ("opus", "flash", "pro").
export function classifyModelFamily(rawModelOrLabel) {
  const raw = String(rawModelOrLabel || '').trim();
  if (!raw) {
    return { idPrefix: 'other', family: 'Other', vendor: 'other', tier: 'standard' };
  }
  // Word boundaries matter: a bare /mini/ also matches "gemini".
  const tier = /\b(?:lite|haiku|mini|nano)\b/i.test(raw)
    ? 'lite'
    : /flash/i.test(raw)
    ? 'flash'
    : /opus|pro|ultra|sonnet|high|thinking/i.test(raw)
    ? 'frontier'
    : 'standard';

  const claude = { idPrefix: 'claude', family: 'Claude', vendor: 'anthropic', tier };
  const geminiFlash = { idPrefix: 'gemini-flash', family: 'Gemini Flash', vendor: 'google', tier };
  const geminiPro = { idPrefix: 'gemini-pro', family: 'Gemini Pro', vendor: 'google', tier };
  const openai = { idPrefix: 'openai', family: 'OpenAI', vendor: 'openai', tier };
  if (/claude|anthropic/i.test(raw)) return claude;
  if (/gemini|google/i.test(raw)) return /flash/i.test(raw) ? geminiFlash : geminiPro;
  if (/gpt|openai|\bo[134]\b/i.test(raw)) return openai;
  if (/opus|sonnet|haiku/i.test(raw)) return claude;
  if (/flash/i.test(raw)) return geminiFlash;
  if (/\bpro\b|ultra/i.test(raw)) return geminiPro;
  const cleaned = raw.replace(/\([^)]*\)/g, '').trim().split(/\s+/).slice(0, 2).join(' ') || 'Custom';
  return {
    idPrefix: slugifyModelLabel(cleaned) || 'custom',
    family: cleaned,
    vendor: 'other',
    tier,
  };
}

// The family a model name or label belongs to, looked up in the model catalog first.
// "Unknown" for an inherited or automatic setting, whatever the catalog lists it under.
export function resolveModelFamily(rawModelOrLabel, catalogModels = null) {
  const raw = String(rawModelOrLabel || '').trim();
  if (isUnsetModelName(raw)) return 'Unknown';
  const hit = catalogModelFor(raw, catalogModels);
  if (hit) {
    if (isUnsetModelName(hit.slug || hit.catalog_id)) return 'Unknown';
    return classifyModelFamily(hit.family || hit.label || raw).family;
  }
  return classifyModelFamily(raw).family;
}

const COARSE_FAMILY_BY_VENDOR = { anthropic: 'Claude', google: 'Gemini', openai: 'OpenAI' };

// The vendor-level family (Claude, Gemini, OpenAI) used to tell whether a reviewer is of
// another family than the developer. A name of no known vendor is returned as it is.
export function coarseModelFamily(rawFamOrModel, catalogModels = null) {
  const raw = String(rawFamOrModel || '').trim();
  if (isUnsetModelName(raw)) return 'Unknown';
  const hit = catalogModelFor(raw, catalogModels);
  if (hit) {
    if (isUnsetModelName(hit.slug || hit.catalog_id)) return 'Unknown';
    return coarseModelFamily(hit.family || hit.label || raw);
  }
  return COARSE_FAMILY_BY_VENDOR[classifyModelFamily(raw).vendor] || raw;
}

// True for a family of a known vendor, as against "Unknown" or a raw model name that no
// rule and no catalog entry could place.
export function isKnownModelFamily(family) {
  return !isUnsetModelName(family) && classifyModelFamily(family).vendor !== 'other';
}

// The family to show for a saved history row: its stored family, re-read through the
// catalog (an older row may hold a raw model name, or the name of an automatic setting),
// else the family of its stored model.
export function familyOfSavedRow(storedFamily, storedModel, catalogModels = null) {
  const candidates = [
    resolveModelFamily(storedFamily, catalogModels),
    resolveModelFamily(storedModel, catalogModels),
  ];
  return candidates.find(isKnownModelFamily) || candidates.find((f) => f !== 'Unknown') || 'Unknown';
}

// ---------------------------------------------------------------------------
// Quota windows (weekly + five-hour), shared pools, and cross-family reserve state
// ---------------------------------------------------------------------------

const QUOTA_FIVE_HOUR_MAX_HOURS = 6;
const QUOTA_WEEKLY_MIN_HOURS = 120;
const QUOTA_UNIT_HOURS = { w: 168, d: 24, h: 1, m: 1 / 60, s: 1 / 3600 };

export function parseQuotaWindowHours(raw) {
  const text = String(raw || '').trim().toLowerCase();
  if (!text) return null;
  const m = /^p?t?(\d+(?:\.\d+)?)\s*(w|d|h|m|s)[a-z]*$/.exec(text);
  if (m) return Number(m[1]) * QUOTA_UNIT_HOURS[m[2]];
  if (/\bweek/.test(text)) return 168;
  if (/\bfive[\s_-]*hour|\b5[\s_-]*h(?:ou)?r?s?\b/.test(text)) return 5;
  if (/\b(?:daily|day)\b/.test(text)) return 24;
  return null;
}

// Returns '5h', '7d', another horizon such as '20h', or '' when nothing is known.
// A declared window wins. Without one the reset horizon decides: more than six hours
// away is treated as the weekly window and anything sooner as the five-hour window.
export function classifyQuotaWindowKind(windowRaw, displayName, resetTime, nowMs = Date.now()) {
  let hours = parseQuotaWindowHours(windowRaw);
  if (hours === null) hours = parseQuotaWindowHours(displayName);
  if (hours !== null) {
    if (hours <= QUOTA_FIVE_HOUR_MAX_HOURS) return '5h';
    if (hours >= QUOTA_WEEKLY_MIN_HOURS) return '7d';
    return `${Number(hours.toFixed(2))}h`;
  }
  const resetMs = resetTime ? Date.parse(resetTime) : NaN;
  if (!Number.isFinite(resetMs)) return '';
  return resetMs - nowMs > QUOTA_FIVE_HOUR_MAX_HOURS * 3600 * 1000 ? '7d' : '5h';
}

export function quotaWindowLabel(kind) {
  if (kind === '7d') return 'Weekly';
  return kind || 'quota';
}

// Flattens RetrieveUserQuotaSummary into pools with one entry per quota window.
export function normalizeQuotaSummary(resp, nowMs = Date.now()) {
  const inner =
    resp && typeof resp === 'object' && resp.response && typeof resp.response === 'object'
      ? resp.response
      : resp && typeof resp === 'object'
      ? resp
      : {};
  let rawGroups = Array.isArray(inner.groups) ? inner.groups : [];
  if (rawGroups.length === 0 && Array.isArray(inner.buckets)) {
    rawGroups = [{ displayName: '', buckets: inner.buckets }];
  }
  const pools = [];
  for (const group of rawGroups) {
    if (!group || typeof group !== 'object') continue;
    const windows = [];
    for (const bucket of Array.isArray(group.buckets) ? group.buckets : []) {
      if (!bucket || typeof bucket !== 'object' || bucket.disabled) continue;
      if (typeof bucket.remainingFraction !== 'number') continue;
      const resetTime = bucket.resetTime || null;
      const kind = classifyQuotaWindowKind(bucket.window, bucket.displayName, resetTime, nowMs);
      windows.push({
        bucketId: String(bucket.bucketId || ''),
        kind,
        label: quotaWindowLabel(kind),
        pct: Math.round(bucket.remainingFraction * 100),
        resetTime,
      });
    }
    if (windows.length === 0) continue;
    const mMembers = /models within this group:\s*(.+)$/i.exec(String(group.description || ''));
    const members = mMembers
      ? mMembers[1]
          .split(', ')
          .map((part) => part.trim())
          .filter(Boolean)
      : [];
    pools.push({ displayName: String(group.displayName || '').trim(), members, windows });
  }
  return pools;
}

// Collapses quota windows to the tightest one while keeping weekly and five-hour values.
export function effectiveQuota(windows = []) {
  const out = {
    pct: null,
    resetTime: null,
    windowKind: '',
    weeklyPct: null,
    weeklyResetTime: null,
    fiveHourPct: null,
    fiveHourResetTime: null,
  };
  const known = windows.filter((w) => typeof w?.pct === 'number');
  if (known.length === 0) return out;
  const resetMs = (w) => {
    const ms = w.resetTime ? Date.parse(w.resetTime) : NaN;
    return Number.isFinite(ms) ? ms : 0;
  };
  // On a tie the window that resets later is the one that holds work back longer.
  const binding = [...known].sort((a, b) => a.pct - b.pct || resetMs(b) - resetMs(a))[0];
  out.pct = binding.pct;
  out.resetTime = binding.resetTime || null;
  out.windowKind = binding.kind || '';
  for (const [prefix, kind] of [
    ['weekly', '7d'],
    ['fiveHour', '5h'],
  ]) {
    const matches = known.filter((w) => w.kind === kind).sort((a, b) => a.pct - b.pct);
    if (matches.length > 0) {
      out[`${prefix}Pct`] = matches[0].pct;
      out[`${prefix}ResetTime`] = matches[0].resetTime || null;
    }
  }
  return out;
}

function shortFamilyName(coarse) {
  return coarse === 'OpenAI' ? 'GPT' : coarse;
}

function defaultPoolHint(family) {
  if (family === 'Claude') {
    return 'Anthropic model pool used for vertical ticket slices and cross-family adversarial reviews of non-Claude PRs (>=15% reserved for reviews).';
  }
  if (family === 'Gemini Pro') {
    return 'Google Pro model pool used for vertical ticket slices, Gate 1 Plan-of-3, and cross-family adversarial reviews of non-Gemini PRs.';
  }
  if (family === 'Gemini Flash') {
    return 'High-throughput Flash pool powering standing daemons (@pr-mgr, @monitor) and Fast-Track docs/config tasks.';
  }
  return `${family} model quota pool discovered from the host language server.`;
}

export function groupQuotaPools(
  clientModelConfigs = [],
  catalogModels = null,
  quotaSummary = null,
  nowMs = Date.now()
) {
  const configs = Array.isArray(clientModelConfigs) ? clientModelConfigs : [];
  const summaryPools = normalizeQuotaSummary(quotaSummary, nowMs);
  const buckets = new Map();
  const models = [];
  const seenSlugs = new Set();

  // Map placeholder enums (e.g. MODEL_PLACEHOLDER_M*) to real enabled catalog IDs when available
  const catalogByEnum = new Map();
  if (catalogModels && typeof catalogModels === 'object') {
    for (const [catId, details] of Object.entries(catalogModels)) {
      if (!catId || !details || typeof details !== 'object' || details.disabled) continue;
      const enumName = String(details.model || '').trim();
      if (!enumName) continue;
      if (!catalogByEnum.has(enumName)) catalogByEnum.set(enumName, []);
      catalogByEnum.get(enumName).push(catId);
    }
  }

  const findSummaryPool = (label, resetTime) => {
    const wanted = label.toLowerCase();
    if (wanted) {
      const byLabel = summaryPools.findIndex((sp) =>
        sp.members.some((member) => member.toLowerCase() === wanted)
      );
      if (byLabel >= 0) return byLabel;
    }
    if (resetTime) {
      return summaryPools.findIndex((sp) => sp.windows.some((w) => w.resetTime === resetTime));
    }
    return -1;
  };

  for (const cfg of configs) {
    const label = String(cfg?.label || '').trim();
    const rawSlug =
      cfg?.modelOrAlias?.model ||
      cfg?.modelOrAlias?.alias ||
      cfg?.model ||
      slugifyModelLabel(label);
    if (!label && !rawSlug) continue;

    const info = classifyModelFamily(label || rawSlug);
    const remFrac =
      typeof cfg?.quotaInfo?.remainingFraction === 'number'
        ? cfg.quotaInfo.remainingFraction
        : null;
    const ownPct = remFrac !== null ? Math.round(remFrac * 100) : null;
    const ownResetTime = cfg?.quotaInfo?.resetTime || null;

    // 1. The quota summary names the shared pool and every window it has.
    // 2. Otherwise models with the same reset time and the same partly used fraction are
    //    one shared allowance. Untouched pools (100%) are not merged across families,
    //    because two separate fresh pools can look identical.
    // 3. Otherwise fall back to one pool per family and reset time.
    const summaryIdx = findSummaryPool(label, ownResetTime);
    let groupKey;
    if (summaryIdx >= 0) {
      groupKey = `summary::${summaryIdx}`;
    } else if (ownResetTime && remFrac !== null && remFrac < 1) {
      groupKey = `shared::${ownResetTime}::${remFrac}`;
    } else {
      groupKey = `${info.idPrefix}::${ownResetTime || 'shared'}`;
    }
    if (!buckets.has(groupKey)) {
      const kind = classifyQuotaWindowKind('', '', ownResetTime, nowMs);
      buckets.set(groupKey, {
        summary: summaryIdx >= 0 ? summaryPools[summaryIdx] : null,
        idPrefix: info.idPrefix,
        fineFamilies: [],
        coarseFamilies: [],
        labels: [],
        windows:
          summaryIdx >= 0
            ? summaryPools[summaryIdx].windows
            : [
                {
                  bucketId: '',
                  kind,
                  label: quotaWindowLabel(kind),
                  pct: ownPct,
                  resetTime: ownResetTime,
                },
              ],
      });
    }
    const b = buckets.get(groupKey);
    if (label) b.labels.push(label);
    if (!b.fineFamilies.includes(info.family)) b.fineFamilies.push(info.family);
    const coarse = coarseModelFamily(info.family);
    if (!b.coarseFamilies.includes(coarse)) b.coarseFamilies.push(coarse);
    if (!b.summary && ownPct !== null) {
      const w = b.windows[0];
      w.pct = w.pct === null ? ownPct : Math.min(w.pct, ownPct);
    }

    const quotaFields = () => effectiveQuota(b.windows);
    const mappedCatalogIds = catalogByEnum.get(rawSlug);
    if (mappedCatalogIds && mappedCatalogIds.length > 0) {
      for (const catId of mappedCatalogIds) {
        if (seenSlugs.has(catId)) continue;
        seenSlugs.add(catId);
        const catInfo = classifyModelFamily(`${catId} ${label}`);
        models.push({
          slug: catId,
          label: mappedCatalogIds.length > 1 ? `${label || catId} (${catId})` : label || catId,
          family: catInfo.family,
          tier: catInfo.tier,
          quotaFields,
          groupKey,
        });
      }
    } else if (rawSlug && !seenSlugs.has(rawSlug)) {
      seenSlugs.add(rawSlug);
      models.push({
        slug: rawSlug,
        label: label || rawSlug,
        family: info.family,
        tier: info.tier,
        quotaFields,
        groupKey,
      });
    }
  }

  const drafts = [];
  for (const [groupKey, b] of buckets.entries()) {
    const multiCoarse = b.coarseFamilies.length > 1;
    const multiFine = b.fineFamilies.length > 1;
    const family = multiCoarse
      ? b.coarseFamilies.map(shortFamilyName).join(' + ')
      : multiFine
      ? b.coarseFamilies[0]
      : b.fineFamilies[0];
    const summaryName = b.summary?.displayName || '';
    const baseTitle = summaryName || `${family} Pool`;
    const baseId = summaryName
      ? slugifyModelLabel(summaryName) || b.idPrefix
      : multiCoarse
      ? b.coarseFamilies.map((f) => slugifyModelLabel(f)).join('-')
      : multiFine
      ? slugifyModelLabel(b.coarseFamilies[0])
      : b.idPrefix;
    drafts.push({ groupKey, b, family, baseTitle, baseId, shared: multiCoarse || multiFine });
  }

  // Count pools per title so several pools of one family get numbered titles
  const titleCounts = new Map();
  for (const d of drafts) titleCounts.set(d.baseTitle, (titleCounts.get(d.baseTitle) || 0) + 1);
  const titleIndex = new Map();
  const poolIdByKey = new Map();
  const pools = [];
  for (const d of drafts) {
    const total = titleCounts.get(d.baseTitle) || 1;
    const idx = (titleIndex.get(d.baseTitle) || 0) + 1;
    titleIndex.set(d.baseTitle, idx);
    const id = total > 1 ? `${d.baseId}-${idx}` : d.baseId;
    const title = total > 1 ? `${d.baseTitle} #${idx}` : d.baseTitle;
    poolIdByKey.set(d.groupKey, id);
    const eff = effectiveQuota(d.b.windows);
    pools.push({
      id,
      title,
      family: d.family,
      families: [...d.b.coarseFamilies],
      memberFamilies: [...d.b.fineFamilies],
      members: [...d.b.labels],
      shared: d.shared,
      source: d.b.summary ? 'quota_summary' : 'model_config',
      ...eff,
      windowLabel: quotaWindowLabel(eff.windowKind),
      windows: d.b.windows.filter((w) => typeof w.pct === 'number').map((w) => ({ ...w })),
      modelCount: d.b.labels.length,
      hint: d.shared
        ? `Shared quota pool: ${d.b.fineFamilies.join(', ')} models all draw on this one allowance, so using any of them lowers it for the rest.`
        : defaultPoolHint(d.family),
    });
  }

  const finalModels = models.map(({ quotaFields, groupKey, ...rest }) => ({
    ...rest,
    ...quotaFields(),
    poolId: poolIdByKey.get(groupKey) || null,
  }));

  for (const fallback of [
    { slug: 'auto', label: 'Host Default (auto)', family: 'Gemini Pro', tier: 'frontier' },
    { slug: 'pro', label: 'Frontier Pro Alias (pro)', family: 'Gemini Pro', tier: 'frontier' },
    { slug: 'flash', label: 'Fast Tier Alias (flash)', family: 'Gemini Flash', tier: 'flash' },
  ]) {
    if (!seenSlugs.has(fallback.slug)) {
      finalModels.push({ ...fallback, pct: null });
    }
  }

  return { pools, models: finalModels };
}

// Reports whether cross-family review is on, off, or on but held back by low quota.
// "reserve" means the policy is ON, at least one vendor family is under the floor, and
// fewer than two families are above it, so reviews fall back to the developer's family.
export function computeCrossFamilyStatus({
  crossFamilyReview = true,
  minCrossFamilyQuotaPct = 15,
  models = [],
  pools = [],
} = {}) {
  const floor = Number.isFinite(Number(minCrossFamilyQuotaPct))
    ? Number(minCrossFamilyQuotaPct)
    : 15;
  const vendors = new Set(['Claude', 'Gemini', 'OpenAI']);
  const familyPct = {};
  const familyReset = {};
  const note = (family, pct, resetTime) => {
    if (!vendors.has(family)) return;
    if (typeof pct !== 'number') {
      if (!(family in familyPct)) familyPct[family] = null;
      return;
    }
    if (familyPct[family] === null || familyPct[family] === undefined || pct > familyPct[family]) {
      familyPct[family] = pct;
      familyReset[family] = resetTime || null;
    }
  };
  const modelList = Array.isArray(models) ? models : [];
  const reviewTier = modelList.filter((m) => !/^(?:flash|lite)$/.test(String(m?.tier || '')));
  for (const m of reviewTier.length > 0 ? reviewTier : modelList) {
    note(coarseModelFamily(m?.family || m?.label || m?.slug), m?.pct, m?.resetTime);
  }
  if (Object.values(familyPct).every((v) => v === null)) {
    for (const p of Array.isArray(pools) ? pools : []) {
      const fams =
        Array.isArray(p?.families) && p.families.length > 0
          ? p.families
          : [coarseModelFamily(p?.family || p?.title)];
      for (const fam of fams) note(fam, p?.pct, p?.resetTime);
    }
  }
  const names = Object.keys(familyPct).sort();
  const healthyFamilies = names.filter((f) => familyPct[f] === null || familyPct[f] >= floor);
  const familiesBelowFloor = names.filter((f) => familyPct[f] !== null && familyPct[f] < floor);
  let state = 'on';
  if (!crossFamilyReview) state = 'off';
  else if (familiesBelowFloor.length > 0 && healthyFamilies.length < 2) state = 'reserve';
  const resets = familiesBelowFloor
    .map((f) => familyReset[f])
    .filter(Boolean)
    .sort();
  return {
    state,
    minCrossFamilyQuotaPct: floor,
    familyPct,
    healthyFamilies,
    familiesBelowFloor,
    nextResetTime: resets[0] || null,
  };
}
