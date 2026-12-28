import { firstPublishedSql } from '$lib/server/seo/freshness';
import { diversify } from '$lib/server/ranking/diversity';
import type { D1Database } from '@cloudflare/workers-types';
import type { SkillCardData } from '$lib/types';
import { getCached } from '$lib/server/cache';
import { addAuthorAvatarsToSkills, addCategoriesToSkills } from '$lib/server/db/shared/skills';
import { timedTask } from '$lib/server/db/shared/timing';
import type { DbEnv, SkillListRow, TimingCollector } from '$lib/server/db/shared/types';

interface TagRow {
  tag: string;
}

interface OverlapCountRow {
  skill_id: string;
  cnt: number;
}

interface CategoryStatRow {
  categorySlug: string;
  publicSkillCount: number;
  topSkillIdsJson: string | null;
}

interface RecommendCategoryDiscovery {
  orderedCategories: string[];
  publicSkillCounts: Map<string, number>;
  seedSharedCategoryCounts: Map<string, number>;
  seedSkillIds: string[];
  fallbackCategories: string[];
  hasMissingStats: boolean;
  estimatedPoolSize: number;
}

interface RecommendSkillCandidateRow extends SkillListRow {
  lastCommitAt: number | null;
  sharedCategoryCount?: number;
  sharedTagCount?: number;
}

interface RecommendCategorySeedCandidate {
  skillId: string;
  sharedCategoryCount: number;
  rarityScore: number;
  bestRank: number;
  firstCategoryIndex: number;
}

interface RecommendCategoryPair {
  firstCategory: string;
  secondCategory: string;
  pairOrder: number;
}

const EXACT_CATEGORY_OVERLAP_POOL_MAX = 2000;
const MAX_CATEGORY_SEED_IDS = 192;
const D1_SAFE_VARIABLE_LIMIT = 90;
const MAX_RECOMMEND_SIGNAL_CATEGORIES = 12;
const MAX_RECOMMEND_SIGNAL_TAGS = 32;
const MAX_RECOMMEND_CATEGORY_PAIRS = 3;
const MAX_RECOMMEND_PAIR_TRENDING_POOL = 2048;
// Category-pair intersection results are shared across every skill in the same
// pair, so they are cached per pair instead of re-scanned per recommend compute.
const RECOMMEND_PAIR_CACHE_KEY_VERSION = 'v2';
const RECOMMEND_PAIR_CACHE_TTL_SECONDS = 6 * 60 * 60;
// Pairs only run when seeds left < MIN_CANDIDATES exclusions, so a modest margin
// over perPairLimit absorbs the exclusions that are filtered out after the read.
const RECOMMEND_PAIR_CACHE_FETCH_LIMIT = 48;
const SKILL_CARD_COLUMNS = `
  s.id, s.name, s.slug, s.description,
  s.repo_owner as repoOwner, s.repo_name as repoName,
  s.stars, s.forks, s.trending_score as trendingScore,
  COALESCE(s.last_commit_at, s.updated_at) as updatedAt`;
const SKILL_COLUMNS_BASE = `${SKILL_CARD_COLUMNS}, s.last_commit_at as lastCommitAt`;

type PublicCandidateCache = { waitUntil?: (task: Promise<unknown>) => void; revision?: number };

async function findFreshRelatedIds(
  db: D1Database, categories: string[], publicCache?: PublicCandidateCache
) {
  const categoryJson = JSON.stringify([...new Set(categories.slice(0, 3))].sort());
  const cutoff = Date.now() - 14 * 86400000;
  // The same category set serves many source skills. Keep one extra ID so
  // excluding the source still leaves the original twelve highest-ranked matches.
  const findIds = async () => {
    const matches = await db.prepare(`
      WITH recent AS (
        SELECT id, trending_score, origin_relation_type FROM skills INDEXED BY skills_catalog_recent_idx
        WHERE visibility = 'public' AND license_status NOT IN ('restricted', 'unavailable') AND github_hidden_visibility IS NULL AND quality_status = 'eligible' AND (${firstPublishedSql()}) >= ?
        ORDER BY (${firstPublishedSql()}) DESC, id LIMIT 48
      )
      SELECT r.id FROM recent r
      WHERE COALESCE(r.origin_relation_type, '') <> 'historical_copy_of'
        AND EXISTS (SELECT 1 FROM skill_categories sc WHERE sc.skill_id = r.id
          AND sc.category_slug IN (SELECT value FROM json_each(?)))
      ORDER BY r.trending_score DESC, r.id LIMIT 13
    `).bind(cutoff, categoryJson).all<{ id: string }>();
    return matches.results.map((row) => row.id);
  };
  const ids = publicCache
    ? (await getCached(`recommend:fresh-ids:v2:${encodeURIComponent(categoryJson)}`, findIds, 300,
      { ...publicCache, allowLegacyFallback: false })).data
    : await findIds();
  return { ids, cutoff, categoryJson };
}

// Cached IDs are hints. Both ranking paths recheck eligibility, category,
// recency and the source exclusion before taking the best twelve.
const FRESH_RELATED_FROM = `
    FROM json_each(?) candidate CROSS JOIN skills s INDEXED BY skills_visibility_id_idx
    WHERE s.visibility = 'public' AND s.license_status NOT IN ('restricted', 'unavailable') AND s.github_hidden_visibility IS NULL AND s.quality_status = 'eligible'
      AND s.id = candidate.value AND s.id <> ?
      AND (${firstPublishedSql('s')}) >= ? AND EXISTS (
      SELECT 1 FROM skill_categories sc WHERE sc.skill_id = s.id
        AND sc.category_slug IN (SELECT value FROM json_each(?))
    ) AND COALESCE(s.origin_relation_type, '') <> 'historical_copy_of'
    ORDER BY s.trending_score DESC, s.id LIMIT 12`;

async function loadFreshRelatedCandidates(
  db: D1Database, skillId: string, categories: string[], publicCache?: PublicCandidateCache
): Promise<RecommendSkillCandidateRow[]> {
  if (!categories.length) return [];
  const { ids, cutoff, categoryJson } = await findFreshRelatedIds(db, categories, publicCache);
  if (!ids.length) return [];
  const result = await db.prepare(`
    SELECT ${SKILL_COLUMNS_BASE}, NULL AS authorAvatar ${FRESH_RELATED_FROM}
  `).bind(JSON.stringify(ids), skillId, cutoff, categoryJson).all<RecommendSkillCandidateRow>();
  return result.results || [];
}

function normalizeRecommendSignalList(values: string[], limit: number): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];

  for (const value of values) {
    const item = typeof value === 'string' ? value.trim() : '';
    if (!item || seen.has(item)) continue;
    seen.add(item);
    normalized.push(item);
    if (normalized.length >= limit) break;
  }

  return normalized;
}

function getD1SafeValues<T>(values: T[], reservedVariables: number = 0): T[] {
  const limit = Math.max(0, D1_SAFE_VARIABLE_LIMIT - reservedVariables);
  return values.slice(0, limit);
}

function parseRecommendSeedSkillIds(value: string | null): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string' && item.length > 0);
  } catch {
    return [];
  }
}

function buildRecommendCategorySeedCandidates(
  orderedCategories: string[],
  categorySeedIds: ReadonlyMap<string, string[]>,
  maxIds: number = MAX_CATEGORY_SEED_IDS
): RecommendCategorySeedCandidate[] {
  const seedCandidates = new Map<string, RecommendCategorySeedCandidate>();

  for (const [categoryIndex, category] of orderedCategories.entries()) {
    const seedIds = categorySeedIds.get(category) || [];
    const rarityScoreBase = orderedCategories.length - categoryIndex;

    for (const [rank, skillId] of seedIds.entries()) {
      const existing = seedCandidates.get(skillId);
      if (existing) {
        existing.sharedCategoryCount += 1;
        existing.rarityScore += rarityScoreBase;
        existing.bestRank = Math.min(existing.bestRank, rank);
        continue;
      }

      seedCandidates.set(skillId, {
        skillId,
        sharedCategoryCount: 1,
        rarityScore: rarityScoreBase,
        bestRank: rank,
        firstCategoryIndex: categoryIndex,
      });
    }
  }

  return Array.from(seedCandidates.values())
    .sort((a, b) =>
      b.sharedCategoryCount - a.sharedCategoryCount
      || b.rarityScore - a.rarityScore
      || a.bestRank - b.bestRank
      || a.firstCategoryIndex - b.firstCategoryIndex
      || a.skillId.localeCompare(b.skillId)
    )
    .slice(0, maxIds);
}

export function mergeRecommendCategorySeedSkillIds(
  orderedCategories: string[],
  categorySeedIds: ReadonlyMap<string, string[]>,
  maxIds: number = MAX_CATEGORY_SEED_IDS
): string[] {
  return buildRecommendCategorySeedCandidates(orderedCategories, categorySeedIds, maxIds)
    .map((candidate) => candidate.skillId);
}

function buildRecommendCategoryPairs(categories: string[]): RecommendCategoryPair[] {
  const pairs: RecommendCategoryPair[] = [];
  let pairOrder = 0;

  for (let i = 0; i < categories.length - 1; i++) {
    for (let j = i + 1; j < categories.length; j++) {
      pairs.push({
        firstCategory: categories[i],
        secondCategory: categories[j],
        pairOrder,
      });
      pairOrder += 1;
    }
  }

  return pairs;
}

export function orderRecommendDiscoveryCategories(
  categories: string[],
  publicSkillCounts: ReadonlyMap<string, number | null | undefined>
): string[] {
  const seen = new Set<string>();
  return categories
    .filter((category): category is string => {
      if (typeof category !== 'string' || category.length === 0 || seen.has(category)) {
        return false;
      }
      seen.add(category);
      return true;
    })
    .map((category, index) => ({
      category,
      index,
      publicSkillCount: publicSkillCounts.get(category),
    }))
    .sort((a, b) => {
      const aCount = Number.isFinite(a.publicSkillCount) ? Number(a.publicSkillCount) : Number.MAX_SAFE_INTEGER;
      const bCount = Number.isFinite(b.publicSkillCount) ? Number(b.publicSkillCount) : Number.MAX_SAFE_INTEGER;
      return aCount - bCount || a.index - b.index;
    })
    .map((entry) => entry.category);
}

interface CategoryStatsCacheSidecar {
  seeds: Map<string, string[] | null>;
  inflight: Map<string, Promise<void>>;
}

const categorySeedIdsSidecar = new WeakMap<Map<string, number>, CategoryStatsCacheSidecar>();

function getCategorySeedIdsSidecar(
  countsCache: Map<string, number>
): CategoryStatsCacheSidecar {
  let sidecar = categorySeedIdsSidecar.get(countsCache);
  if (!sidecar) {
    sidecar = {
      seeds: new Map<string, string[] | null>(),
      inflight: new Map<string, Promise<void>>(),
    };
    categorySeedIdsSidecar.set(countsCache, sidecar);
  }
  return sidecar;
}

async function loadRecommendDiscoveryCategories(
  db: D1Database,
  categories: string[],
  timingCollector?: TimingCollector,
  categoryCountsCache?: Map<string, number>
): Promise<RecommendCategoryDiscovery> {
  const normalizedCategories = orderRecommendDiscoveryCategories(categories, new Map());
  if (normalizedCategories.length === 0) {
    return {
      orderedCategories: normalizedCategories,
      publicSkillCounts: new Map(),
      seedSharedCategoryCounts: new Map(),
      seedSkillIds: [],
      fallbackCategories: [],
      hasMissingStats: false,
      estimatedPoolSize: 0,
    };
  }

  try {
    const publicSkillCounts = new Map<string, number>();
    const categorySeedIds = new Map<string, string[]>();
    const sidecar = categoryCountsCache ? getCategorySeedIdsSidecar(categoryCountsCache) : undefined;

    if (sidecar) {
      const pendingPromises = new Set<Promise<void>>();
      for (const category of normalizedCategories) {
        const pending = sidecar.inflight.get(category);
        if (pending) pendingPromises.add(pending);
      }
      if (pendingPromises.size > 0) {
        await Promise.all(pendingPromises);
      }
    }

    const missingCategories = categoryCountsCache && sidecar
      ? normalizedCategories.filter((category) => !categoryCountsCache.has(category) && !sidecar.seeds.has(category))
      : normalizedCategories;

    if (missingCategories.length > 0) {
      const fetchMissing = async (): Promise<void> => {
        const placeholders = missingCategories.map(() => '?').join(',');
        const result = await timedTask(
          timingCollector,
          'rel_t1_stats',
          () => db.prepare(`
            SELECT
              category_slug as categorySlug,
              public_skill_count as publicSkillCount,
              top_skill_ids_json as topSkillIdsJson
            FROM category_public_stats
            WHERE license_reviewed = 1 AND category_slug IN (${placeholders})
          `).bind(...missingCategories).all<CategoryStatRow>(),
          'category rarity'
        );

        const foundCategories = new Set<string>();
        for (const row of result.results) {
          const count = Number(row.publicSkillCount) || 0;
          const seeds = parseRecommendSeedSkillIds(row.topSkillIdsJson);
          foundCategories.add(row.categorySlug);
          if (categoryCountsCache && sidecar) {
            categoryCountsCache.set(row.categorySlug, count);
            sidecar.seeds.set(row.categorySlug, seeds);
          } else {
            publicSkillCounts.set(row.categorySlug, count);
            categorySeedIds.set(row.categorySlug, seeds);
          }
        }

        if (sidecar) {
          for (const category of missingCategories) {
            if (!foundCategories.has(category)) {
              sidecar.seeds.set(category, null);
            }
          }
        }
      };

      if (sidecar) {
        const loadPromise = fetchMissing().finally(() => {
          for (const category of missingCategories) {
            if (sidecar.inflight.get(category) === loadPromise) {
              sidecar.inflight.delete(category);
            }
          }
        });
        for (const category of missingCategories) {
          sidecar.inflight.set(category, loadPromise);
        }
        await loadPromise;
      } else {
        await fetchMissing();
      }
    } else {
      timingCollector?.('rel_t1_stats', 0, 'cached category rarity');
    }

    if (categoryCountsCache && sidecar) {
      for (const category of normalizedCategories) {
        const cachedCount = categoryCountsCache.get(category);
        if (cachedCount !== undefined) {
          publicSkillCounts.set(category, cachedCount);
          categorySeedIds.set(category, sidecar.seeds.get(category) ?? []);
        }
      }
    }

    const orderedCategories = orderRecommendDiscoveryCategories(normalizedCategories, publicSkillCounts);
    const hasMissingStats = orderedCategories.some((category) => !publicSkillCounts.has(category));
    const estimatedPoolSize = orderedCategories.reduce((sum, category) => (
      sum + (publicSkillCounts.get(category) ?? 0)
    ), 0);
    const fallbackCategories = orderedCategories.filter((category) => {
      const count = publicSkillCounts.get(category);
      const hasStats = count !== undefined;
      const seedIds = categorySeedIds.get(category) || [];
      const hasPotentialMatches = !hasStats || count > 0;
      return hasPotentialMatches && seedIds.length === 0;
    });
    const seedCandidates = buildRecommendCategorySeedCandidates(orderedCategories, categorySeedIds);
    const seedSharedCategoryCounts = new Map(
      seedCandidates.map((candidate) => [candidate.skillId, candidate.sharedCategoryCount] as const)
    );
    const seedSkillIds = seedCandidates.map((candidate) => candidate.skillId);

    return {
      orderedCategories,
      publicSkillCounts,
      seedSharedCategoryCounts,
      seedSkillIds,
      fallbackCategories,
      hasMissingStats,
      estimatedPoolSize,
    };
  } catch (error) {
    console.warn('Failed to load recommend category stats, using original order:', error);
    return {
      orderedCategories: normalizedCategories,
      publicSkillCounts: new Map(),
      seedSharedCategoryCounts: new Map(),
      seedSkillIds: [],
      fallbackCategories: normalizedCategories,
      hasMissingStats: true,
      estimatedPoolSize: Number.MAX_SAFE_INTEGER,
    };
  }
}

function buildRecommendPairCacheKey(firstCategory: string, secondCategory: string): string {
  const [first, second] = firstCategory <= secondCategory
    ? [firstCategory, secondCategory]
    : [secondCategory, firstCategory];
  return `recommend:pair:${RECOMMEND_PAIR_CACHE_KEY_VERSION}:${first}/${second}`;
}

/**
 * Top skills of a category-pair intersection, ordered by trending score.
 *
 * The result is per-pair (not per-skill), so it is cached and shared by every
 * recommend compute touching the same pair. Per-request exclusions are applied
 * in JS afterwards, which keeps the expensive scan out of the request path.
 */
async function loadRecommendPairSkillIds(
  db: D1Database,
  pair: RecommendCategoryPair,
  publicSkillCounts: ReadonlyMap<string, number>
): Promise<string[]> {
  const firstCategoryCount = publicSkillCounts.get(pair.firstCategory);
  const useBoundedTrendingPool = firstCategoryCount === undefined
    || firstCategoryCount > EXACT_CATEGORY_OVERLAP_POOL_MAX;

  const result = useBoundedTrendingPool
    ? await db.prepare(`
        WITH trending_pool AS MATERIALIZED (
          SELECT id, trending_score as trendingScore
          FROM skills INDEXED BY skills_catalog_trending_idx
          WHERE visibility = 'public' AND license_status NOT IN ('restricted', 'unavailable') AND github_hidden_visibility IS NULL AND quality_status = 'eligible'
          ORDER BY trending_score DESC
          LIMIT ?
        )
        SELECT pool.id
        FROM trending_pool pool
        WHERE EXISTS (
          SELECT 1
          FROM skill_categories sc1
          WHERE sc1.skill_id = pool.id
            AND sc1.category_slug = ?
        )
        AND EXISTS (
          SELECT 1
          FROM skill_categories sc2
          WHERE sc2.skill_id = pool.id
            AND sc2.category_slug = ?
        )
        ORDER BY pool.trendingScore DESC
        LIMIT ?
      `).bind(
        MAX_RECOMMEND_PAIR_TRENDING_POOL,
        pair.firstCategory,
        pair.secondCategory,
        RECOMMEND_PAIR_CACHE_FETCH_LIMIT
      ).all<{ id: string }>()
    : await db.prepare(`
        SELECT s.id
        FROM skill_categories sc1 INDEXED BY skill_categories_category_skill_idx
        JOIN skill_categories sc2 INDEXED BY skill_categories_category_skill_idx
          ON sc2.skill_id = sc1.skill_id
         AND sc2.category_slug = ?
        CROSS JOIN skills s INDEXED BY skills_visibility_id_idx
        WHERE sc1.category_slug = ?
          AND s.id = sc1.skill_id
          AND s.visibility = 'public' AND s.license_status NOT IN ('restricted', 'unavailable') AND s.github_hidden_visibility IS NULL AND s.quality_status = 'eligible'
        ORDER BY s.trending_score DESC
        LIMIT ?
      `).bind(pair.secondCategory, pair.firstCategory, RECOMMEND_PAIR_CACHE_FETCH_LIMIT).all<{ id: string }>();

  return result.results
    .map((row) => row.id)
    .filter((id): id is string => typeof id === 'string' && id.length > 0);
}

async function loadRecommendMultiCategoryCandidates(
  db: D1Database,
  orderedCategories: string[],
  publicSkillCounts: ReadonlyMap<string, number>,
  excludeIds: string[],
  skillColumnsBase: string,
  limit: number,
  timingCollector?: TimingCollector,
  publicCache?: PublicCandidateCache
): Promise<RecommendSkillCandidateRow[]> {
  if (orderedCategories.length < 2 || limit <= 0) return [];

  const categoryPairs = buildRecommendCategoryPairs(orderedCategories)
    .slice(0, MAX_RECOMMEND_CATEGORY_PAIRS);
  if (categoryPairs.length === 0) return [];

  const perPairLimit = Math.max(4, Math.min(12, limit * 2));
  const initiallyExcludedIds = new Set(excludeIds);
  const merged = new Map<string, { row: RecommendSkillCandidateRow; pairOrder: number }>();
  let newCandidateCount = 0;

  for (const pair of categoryPairs) {
    // Later pairs sort after earlier ones (pairOrder wins the final sort), so
    // once enough new candidates are collected, remaining pairs cannot make
    // the cut and their scans/hydration are skipped entirely.
    if (newCandidateCount >= limit) break;

    const rows = await timedTask(
      timingCollector,
      'rel_t1_pairs',
      async (): Promise<RecommendSkillCandidateRow[]> => {
        const { data } = await getCached<string[]>(
          buildRecommendPairCacheKey(pair.firstCategory, pair.secondCategory),
          () => loadRecommendPairSkillIds(db, pair, publicSkillCounts),
          RECOMMEND_PAIR_CACHE_TTL_SECONDS,
          { ...publicCache, allowLegacyFallback: false }
        );
        const pairIds = Array.isArray(data) ? data : [];
        const neededIds = pairIds
          .filter((id) => !initiallyExcludedIds.has(id) && !merged.has(id))
          .slice(0, perPairLimit);
        if (neededIds.length === 0) return [];

        const idPh = neededIds.map(() => '?').join(',');
        // Hydration re-checks visibility, so ids that went private since the
        // pair cache was written simply drop out here.
        const hydrated = await db.prepare(`
          SELECT
            ${skillColumnsBase}
          FROM skills s INDEXED BY skills_visibility_id_idx
          WHERE s.visibility = 'public' AND s.license_status NOT IN ('restricted', 'unavailable') AND s.github_hidden_visibility IS NULL AND s.quality_status = 'eligible'
            AND s.id IN (${idPh})
        `).bind(...neededIds).all<RecommendSkillCandidateRow>();
        return hydrated.results;
      },
      `tier1 multi-category supplement (${pair.firstCategory}+${pair.secondCategory})`
    );

    for (const row of rows) {
      const existing = merged.get(row.id);
      if (existing) continue;

      merged.set(row.id, {
        row: {
          ...row,
          sharedCategoryCount: 2,
        },
        pairOrder: pair.pairOrder,
      });
      newCandidateCount += 1;
    }
  }

  return Array.from(merged.values())
    .sort((a, b) =>
      a.pairOrder - b.pairOrder
      || (b.row.trendingScore || 0) - (a.row.trendingScore || 0)
      || (b.row.stars || 0) - (a.row.stars || 0)
      || a.row.id.localeCompare(b.row.id)
    )
    .slice(0, limit)
    .map(({ row }) => row);
}

type LightweightCandidate = Pick<SkillCardData, 'id' | 'repoOwner' | 'repoName' | 'trendingScore'> & {
  fresh: number;
  sharedCategoryCount: number;
};

const LIGHTWEIGHT_RANK_COLUMNS = 's.id, s.repo_owner AS repoOwner, s.repo_name AS repoName, s.trending_score AS trendingScore';

// Keep the ordered input in the query as constants. Each ID is a bound value.
function rankedIdValues(ids: string[]): string {
  return ids.map((_, index) => `(${index}, ?)`).join(',') || '(0, NULL)';
}

export async function getLightweightRecommendedSkills(
  env: DbEnv,
  skillId: string,
  categories: string[],
  repoOwner: string = '',
  limit: number = 8,
  timingCollector?: TimingCollector,
  includeCategories: boolean = true,
  publicCache?: PublicCandidateCache
): Promise<SkillCardData[]> {
  const db = env.DB;
  if (!db || limit <= 0) return [];

  const normalizedCategories = Array.from(new Set(
    categories
      .map((category) => category.trim())
      .filter((category) => category.length > 0)
  )).slice(0, Math.min(3, MAX_RECOMMEND_SIGNAL_CATEGORIES));

  void repoOwner;
  if (!normalizedCategories.length) return [];
  const candidateCache = publicCache
    ? { ...publicCache, revision: publicCache.revision ?? env.licenseRevision }
    : env.licenseRevision === undefined ? undefined : { revision: env.licenseRevision };
  const [discovery, fresh] = await Promise.all([
    loadRecommendDiscoveryCategories(db, normalizedCategories, timingCollector),
    findFreshRelatedIds(db, normalizedCategories, candidateCache),
  ]);
  const seedIds = discovery.seedSkillIds.filter((id) => id !== skillId)
    .slice(0, Math.min(Math.max(limit * 4, 24), D1_SAFE_VARIABLE_LIMIT));
  if (!seedIds.length && !fresh.ids.length) return [];
  const seedLimit = Math.ceil(Math.min(limit * 4, 80));

  // Apply the seed cap *after* dropping unavailable skills, in original seed
  // priority order. Read only ranking fields until diversity selects the cards.
  const rankedRows = await timedTask(timingCollector, 'rel_lw_seed', () => db.prepare(`
    WITH seed_ids(priority, id) AS (VALUES ${rankedIdValues(seedIds)}), seeds AS (
      SELECT ${LIGHTWEIGHT_RANK_COLUMNS}
      FROM seed_ids seed CROSS JOIN skills s INDEXED BY skills_visibility_id_idx
      WHERE s.visibility = 'public' AND s.license_status NOT IN ('restricted', 'unavailable') AND s.github_hidden_visibility IS NULL AND s.quality_status = 'eligible' AND s.id = seed.id
      ${seedIds.length > seedLimit ? 'ORDER BY seed.priority LIMIT ?' : ''}
    ), fresh AS (
      SELECT ${LIGHTWEIGHT_RANK_COLUMNS} ${FRESH_RELATED_FROM}
    )
    SELECT id, repoOwner, repoName, trendingScore, 0 AS fresh FROM seeds
    UNION ALL
    SELECT id, repoOwner, repoName, trendingScore, 1 AS fresh FROM fresh
  `).bind(...seedIds, ...(seedIds.length > seedLimit ? [seedLimit] : []),
    JSON.stringify(fresh.ids), skillId, fresh.cutoff, fresh.categoryJson)
    .all<Omit<LightweightCandidate, 'sharedCategoryCount'>>(), 'lightweight category seeds and fresh matches');

  const candidates = new Map<string, LightweightCandidate>();
  for (const row of rankedRows.results) {
    const candidate = candidates.get(row.id) ?? { ...row, sharedCategoryCount: 1 };
    if (row.fresh) candidate.fresh = 1;
    else candidate.sharedCategoryCount = discovery.seedSharedCategoryCounts.get(row.id) ?? 0;
    candidates.set(row.id, candidate);
  }
  const ranked = [...candidates.values()].sort((a, b) =>
    b.sharedCategoryCount - a.sharedCategoryCount || b.fresh - a.fresh
    || b.trendingScore - a.trendingScore || a.id.localeCompare(b.id)
  );
  const top = diversify(ranked, limit);
  if (!top.length) return [];

  const topIds = top.map((row) => row.id);
  const cards = await timedTask(timingCollector, 'rel_add_auth', () => db.prepare(`
    WITH ranked(priority, id) AS (VALUES ${rankedIdValues(topIds)})
    SELECT ${SKILL_CARD_COLUMNS}, (
      SELECT a.avatar_url FROM authors a INDEXED BY authors_username_idx
      WHERE a.username = s.repo_owner AND a.username <> '' AND a.avatar_url <> ''
      ORDER BY a.rowid DESC LIMIT 1
    ) AS authorAvatar
    FROM ranked CROSS JOIN skills s INDEXED BY skills_visibility_id_idx
    WHERE s.visibility = 'public' AND s.license_status NOT IN ('restricted', 'unavailable') AND s.github_hidden_visibility IS NULL AND s.quality_status = 'eligible' AND s.id = ranked.id
    ORDER BY ranked.priority
  `).bind(...topIds).all<SkillListRow>(), 'hydrate selected cards and avatars');

  const rows = cards.results;
  const skills = includeCategories
    ? await timedTask(timingCollector, 'rel_add_cats', () => addCategoriesToSkills(db, rows), 'hydrate categories')
    : rows.map((row) => ({ ...row, categories: [] }));
  if (!includeCategories) timingCollector?.('rel_add_cats', 0, 'skipped');
  // Match the existing card contract for missing avatars, including ownerless uploads.
  return rows.some((row) => row.repoOwner)
    ? skills.map((skill) => ({ ...skill, authorAvatar: skill.authorAvatar ?? undefined }))
    : skills;
}

/**
 * 获取相关 skills (tiered candidate discovery + adaptive scoring)
 *
 * Tiered discovery ensures results even when a skill has no categories/tags:
 *   Tier 1: Category overlap | Tier 2: Tag overlap | Tier 3: Same author | Tier 4: Trending fallback
 *
 * Adaptive weights adjust based on available signals (categories, tags, both, neither).
 */
export async function getRecommendedSkills(
  env: DbEnv,
  skillId: string,
  categories: string[],
  repoOwner: string = '',
  limit: number = 8,
  timingCollector?: TimingCollector,
  includeCategories: boolean = true,
  preloadedTags?: string[] | null,
  publicCache?: PublicCandidateCache,
  categoryCountsCache?: Map<string, number>
): Promise<SkillCardData[]> {
  const db = env.DB;
  if (!db) return [];

  const MIN_CANDIDATES = limit * 2;
  const MAX_SCORING_CANDIDATES = MIN_CANDIDATES + 4;
  const recommendCategories = normalizeRecommendSignalList(categories, MAX_RECOMMEND_SIGNAL_CATEGORIES);
  const hasCategories = recommendCategories.length > 0;

  // Step 1: Get current skill's tags
  let skillTags: string[];
  if (Array.isArray(preloadedTags)) {
    skillTags = normalizeRecommendSignalList(
      preloadedTags.filter((tag): tag is string => typeof tag === 'string'),
      MAX_RECOMMEND_SIGNAL_TAGS
    );
    timingCollector?.('rel_tags', 0, 'preloaded');
  } else {
    const tagsResult = await timedTask(
      timingCollector,
      'rel_tags',
      () => db.prepare(
        'SELECT tag FROM skill_tags WHERE skill_id = ?'
      ).bind(skillId).all<TagRow>(),
      'current skill tags'
    );
    skillTags = normalizeRecommendSignalList(
      tagsResult.results.map((row) => row.tag),
      MAX_RECOMMEND_SIGNAL_TAGS
    );
  }
  const hasTags = skillTags.length > 0;

  // Step 2: Tiered candidate discovery
  // Each candidate tracks which tier discovered it
  const candidateMap = new Map<string, { data: RecommendSkillCandidateRow; tier: number }>();
  const excludeIds: string[] = [skillId];

  const addCandidates = (rows: RecommendSkillCandidateRow[], tier: number) => {
    for (const row of rows) {
      const existing = candidateMap.get(row.id);
      if (existing) {
        existing.tier = Math.min(existing.tier, tier);
        if ((row.sharedCategoryCount || 0) > (existing.data.sharedCategoryCount || 0)) {
          existing.data.sharedCategoryCount = row.sharedCategoryCount;
        }
        if ((row.sharedTagCount || 0) > (existing.data.sharedTagCount || 0)) {
          existing.data.sharedTagCount = row.sharedTagCount;
        }
        continue;
      }

      candidateMap.set(row.id, { data: row, tier });
      excludeIds.push(row.id);
    }
  };

  const excludePlaceholders = () => excludeIds.map(() => '?').join(',');
  const getTierFetchLimit = (baseFloor: number, headroom: number, maxCap: number) => {
    const remaining = Math.max(MIN_CANDIDATES - candidateMap.size, 0);
    return Math.max(baseFloor, Math.min(maxCap, remaining + headroom));
  };

  // Tier 1: Category overlap
  if (hasCategories) {
    const discovery = await loadRecommendDiscoveryCategories(
      db,
      recommendCategories,
      timingCollector,
      categoryCountsCache
    );
    const categoryPlaceholders = discovery.orderedCategories.map(() => '?').join(',');

    if (!discovery.hasMissingStats && discovery.estimatedPoolSize <= EXACT_CATEGORY_OVERLAP_POOL_MAX) {
      const exPh = excludePlaceholders();
      const tier1Limit = getTierFetchLimit(limit, 4, 24);
      const result = await timedTask(
        timingCollector,
        'rel_t1',
        () => db.prepare(`
        WITH matched_ids AS (
          SELECT
            sc.skill_id as skillId,
            COUNT(*) as sharedCategoryCount
          FROM skill_categories sc INDEXED BY skill_categories_category_skill_idx
          WHERE sc.category_slug IN (${categoryPlaceholders})
            AND sc.skill_id NOT IN (${exPh})
          GROUP BY sc.skill_id
        )
        SELECT
          ${SKILL_COLUMNS_BASE},
          NULL as authorAvatar,
          matched.sharedCategoryCount
        FROM matched_ids matched
        CROSS JOIN skills s INDEXED BY skills_visibility_id_idx
        WHERE s.id = matched.skillId
          AND s.visibility = 'public' AND s.license_status NOT IN ('restricted', 'unavailable') AND s.github_hidden_visibility IS NULL AND s.quality_status = 'eligible'
        ORDER BY matched.sharedCategoryCount DESC, s.trending_score DESC
        LIMIT ?
      `).bind(...discovery.orderedCategories, ...excludeIds, tier1Limit).all<RecommendSkillCandidateRow>(),
        'tier1 category overlap'
      );
      addCandidates(result.results, 1);
    } else {
      let seededTier1Candidates = false;

      if (discovery.seedSkillIds.length > 0) {
        const exPh = excludePlaceholders();
        const seedSkillIds = getD1SafeValues(discovery.seedSkillIds, excludeIds.length);
        const seedPh = seedSkillIds.map(() => '?').join(',');
        const result = await timedTask(
          timingCollector,
          'rel_t1',
          () => db.prepare(`
        SELECT
          ${SKILL_COLUMNS_BASE}
        , NULL as authorAvatar
        FROM skills s INDEXED BY skills_visibility_id_idx
        WHERE s.visibility = 'public' AND s.license_status NOT IN ('restricted', 'unavailable') AND s.github_hidden_visibility IS NULL AND s.quality_status = 'eligible'
          AND s.id IN (${seedPh})
          AND s.id NOT IN (${exPh})
        ORDER BY s.trending_score DESC
      `).bind(...seedSkillIds, ...excludeIds).all<RecommendSkillCandidateRow>(),
          'tier1 precomputed category seeds'
        );
        addCandidates(
          result.results.map((row) => ({
            ...row,
            sharedCategoryCount: discovery.seedSharedCategoryCounts.get(row.id) || 0,
          })),
          1
        );
        seededTier1Candidates = true;
      }

      if (
        discovery.orderedCategories.length > 1
        && candidateMap.size < MIN_CANDIDATES
      ) {
        const multiCategoryLimit = Math.max(6, Math.min(MAX_SCORING_CANDIDATES, limit * 2));
        const multiCategoryRows = await loadRecommendMultiCategoryCandidates(
          db,
          discovery.orderedCategories,
          discovery.publicSkillCounts,
          excludeIds,
          SKILL_COLUMNS_BASE,
          multiCategoryLimit,
          timingCollector,
          publicCache
            ? { ...publicCache, revision: publicCache.revision ?? env.licenseRevision }
            : env.licenseRevision === undefined ? undefined : { revision: env.licenseRevision }
        );
        addCandidates(multiCategoryRows, 1);
      }

      if (discovery.fallbackCategories.length > 0) {
        const fallbackCategoryPlaceholders = discovery.fallbackCategories.map(() => '?').join(',');
        const exPh = excludePlaceholders();

        if (seededTier1Candidates) {
          const tier1SupplementLimit = Math.max(
            MAX_SCORING_CANDIDATES,
            Math.max(getTierFetchLimit(limit * 2, 8, 48), 24)
          );
          const result = await timedTask(
            timingCollector,
            'rel_t1',
            () => db.prepare(`
        WITH matched_ids AS (
          SELECT
            sc.skill_id as skillId,
            COUNT(*) as sharedCategoryCount
          FROM skill_categories sc INDEXED BY skill_categories_category_skill_idx
          WHERE sc.category_slug IN (${fallbackCategoryPlaceholders})
            AND sc.skill_id NOT IN (${exPh})
          GROUP BY sc.skill_id
        )
        SELECT
          ${SKILL_COLUMNS_BASE},
          NULL as authorAvatar,
          matched.sharedCategoryCount
        FROM matched_ids matched
        CROSS JOIN skills s INDEXED BY skills_visibility_id_idx
        WHERE s.id = matched.skillId
          AND s.visibility = 'public' AND s.license_status NOT IN ('restricted', 'unavailable') AND s.github_hidden_visibility IS NULL AND s.quality_status = 'eligible'
        ORDER BY matched.sharedCategoryCount DESC, s.trending_score DESC
        LIMIT ?
      `).bind(...discovery.fallbackCategories, ...excludeIds, tier1SupplementLimit).all<RecommendSkillCandidateRow>(),
            'tier1 supplemental category overlap'
          );
          addCandidates(result.results, 1);
        } else {
          const tier1Limit = Math.max(
            24,
            Math.max(getTierFetchLimit(limit * 3, 12, 48), MAX_SCORING_CANDIDATES * 2)
          );
          const result = await timedTask(
            timingCollector,
            'rel_t1',
            () => db.prepare(`
        SELECT
          ${SKILL_COLUMNS_BASE}
        , NULL as authorAvatar
        FROM skills s INDEXED BY skills_catalog_trending_idx
        WHERE s.visibility = 'public' AND s.license_status NOT IN ('restricted', 'unavailable') AND s.github_hidden_visibility IS NULL AND s.quality_status = 'eligible'
          AND s.id NOT IN (${exPh})
          AND EXISTS (
            SELECT 1
            FROM skill_categories sc
            WHERE sc.skill_id = s.id
              AND sc.category_slug IN (${fallbackCategoryPlaceholders})
          )
        ORDER BY s.trending_score DESC
        LIMIT ?
      `).bind(...excludeIds, ...discovery.fallbackCategories, tier1Limit).all<RecommendSkillCandidateRow>(),
            'tier1 seeded overlap fallback'
          );
          addCandidates(result.results, 1);
        }
      }
    }
  }

  // Tier 2: Tag overlap
  if (hasTags && candidateMap.size < MIN_CANDIDATES) {
    const tagPh = skillTags.map(() => '?').join(',');
    const exPh = excludePlaceholders();
    const tier2Limit = getTierFetchLimit(Math.max(5, Math.ceil(limit / 2)), 2, 12);
    const result = await timedTask(
      timingCollector,
      'rel_t2',
      () => db.prepare(`
      WITH matched_ids AS (
        SELECT
          st.skill_id as skillId,
          COUNT(*) as sharedTagCount
        FROM skill_tags st INDEXED BY skill_tags_tag_skill_idx
        WHERE st.tag IN (${tagPh})
          AND st.skill_id NOT IN (${exPh})
        GROUP BY st.skill_id
      )
      SELECT
        ${SKILL_COLUMNS_BASE},
        NULL as authorAvatar,
        matched.sharedTagCount
      FROM matched_ids matched
      CROSS JOIN skills s INDEXED BY skills_visibility_id_idx
      WHERE s.id = matched.skillId
        AND s.visibility = 'public' AND s.license_status NOT IN ('restricted', 'unavailable') AND s.github_hidden_visibility IS NULL AND s.quality_status = 'eligible'
      ORDER BY matched.sharedTagCount DESC, s.trending_score DESC
      LIMIT ?
    `).bind(...skillTags, ...excludeIds, tier2Limit).all<RecommendSkillCandidateRow>(),
      'tier2 tag overlap'
    );
    addCandidates(result.results, 2);
  }

  addCandidates(await loadFreshRelatedCandidates(
    db,
    skillId,
    recommendCategories,
    publicCache
      ? { ...publicCache, revision: publicCache.revision ?? env.licenseRevision }
      : env.licenseRevision === undefined ? undefined : { revision: env.licenseRevision }
  ), 1);
  if (candidateMap.size === 0) return [];

  const allCandidates = Array.from(candidateMap.values())
    .sort((a, b) =>
      a.tier - b.tier
      || (b.data.sharedCategoryCount || 0) - (a.data.sharedCategoryCount || 0)
      || (b.data.sharedTagCount || 0) - (a.data.sharedTagCount || 0)
      || (b.data.trendingScore || 0) - (a.data.trendingScore || 0)
      || (b.data.stars || 0) - (a.data.stars || 0)
    )
    .slice(0, MAX_SCORING_CANDIDATES);
  const allIds = allCandidates.map((c) => c.data.id);

  // Step 3: Batch enrichment queries
  const tagOverlapMap: Record<string, number> = {};
  const catOverlapMap: Record<string, number> = {};

  const nonTier2Ids = allCandidates
    .filter((c) => c.tier !== 2)
    .map((c) => c.data.id);

  const tagOverlapPromise = hasTags && nonTier2Ids.length > 0
    ? (async () => {
      const idPh = nonTier2Ids.map(() => '?').join(',');
      const tagPh = skillTags.map(() => '?').join(',');
      const tagResult = await timedTask(
        timingCollector,
        'rel_tag_ov',
        () => db.prepare(`
      SELECT skill_id, COUNT(*) as cnt
      FROM skill_tags
      WHERE skill_id IN (${idPh}) AND tag IN (${tagPh})
      GROUP BY skill_id
    `).bind(...nonTier2Ids, ...skillTags).all<OverlapCountRow>(),
        'tag overlap batch'
      );
      for (const row of tagResult.results) {
        tagOverlapMap[row.skill_id] = row.cnt;
      }
    })()
    : Promise.resolve();

  const categoryOverlapPromise = hasCategories && allIds.length > 0
    ? (async () => {
      const idPh = allIds.map(() => '?').join(',');
      const catPh = recommendCategories.map(() => '?').join(',');
      const catResult = await timedTask(
        timingCollector,
        'rel_cat_ov',
        () => db.prepare(`
      SELECT skill_id, COUNT(*) as cnt
      FROM skill_categories
      WHERE skill_id IN (${idPh}) AND category_slug IN (${catPh})
      GROUP BY skill_id
    `).bind(...allIds, ...recommendCategories).all<OverlapCountRow>(),
        'category overlap batch'
      );
      for (const row of catResult.results) {
        catOverlapMap[row.skill_id] = row.cnt;
      }
    })()
    : Promise.resolve();

  await Promise.all([tagOverlapPromise, categoryOverlapPromise]);

  // Step 4: Adaptive weight scoring
  const weights = hasCategories && hasTags
    ? { cat: 0.30, tag: 0.20, author: 0.10, pop: 0.15, fresh: 0.10, disc: 0.15 }
    : hasCategories
    ? { cat: 0.40, tag: 0.00, author: 0.10, pop: 0.20, fresh: 0.15, disc: 0.15 }
    : hasTags
    ? { cat: 0.00, tag: 0.40, author: 0.10, pop: 0.20, fresh: 0.15, disc: 0.15 }
    : { cat: 0.00, tag: 0.00, author: 0.20, pop: 0.35, fresh: 0.20, disc: 0.25 };

  const now = Date.now();
  const totalCategories = Math.max(recommendCategories.length, 1);
  const totalTags = Math.max(skillTags.length, 1);
  const tierDiscovery: Record<number, number> = { 1: 100, 2: 67, 3: 33, 4: 0 };

  const scoreStart = performance.now();
  const scored = allCandidates.map(({ data: c, tier }) => {
    const sharedCats = catOverlapMap[c.id] || 0;
    const categoryScore = (sharedCats / totalCategories) * 100;

    // Tag score: Tier 2 has sharedTagCount from query, others from batch
    const sharedTags = tier === 2
      ? (c.sharedTagCount || 0)
      : (tagOverlapMap[c.id] || 0);
    const tagScore = (sharedTags / totalTags) * 100;

    const authorScore = (repoOwner && c.repoOwner === repoOwner) ? 100 : 0;
    const stars = c.stars || 0;
    const trending = c.trendingScore || 0;
    const popularityScore = Math.min(100, Math.log10(stars + 1) * 20 + trending * 2);
    const commitTs = c.lastCommitAt || (now - 200 * 86400000);
    const daysSinceCommit = (now - commitTs) / 86400000;
    const freshnessScore = Math.max(0, 100 - daysSinceCommit * 0.5);
    const discoveryScore = tierDiscovery[tier] ?? 0;

    const relevanceScore =
      categoryScore * weights.cat +
      tagScore * weights.tag +
      authorScore * weights.author +
      popularityScore * weights.pop +
      freshnessScore * weights.fresh +
      discoveryScore * weights.disc;

    return { ...c, relevanceScore, trendingScore: trending, stars };
  });

  timingCollector?.('rel_score', Math.max(0, performance.now() - scoreStart), 'score candidates');

  // Step 5: Sort, slice, enrich with categories
  const sortSliceStart = performance.now();
  scored.sort((a, b) =>
    b.relevanceScore - a.relevanceScore
    || b.trendingScore - a.trendingScore
    || b.stars - a.stars
    || a.id.localeCompare(b.id)
  );

  const top = diversify(scored, limit).map(({
    relevanceScore, sharedCategoryCount, sharedTagCount, lastCommitAt, ...rest
  }) => rest);
  timingCollector?.('rel_sort', Math.max(0, performance.now() - sortSliceStart), 'sort and slice');

  if (!includeCategories) {
    timingCollector?.('rel_add_cats', 0, 'skipped');
    return timedTask(
      timingCollector,
      'rel_add_auth',
      () => addAuthorAvatarsToSkills(db, top.map((skill) => ({ ...skill, categories: [] }))),
      'hydrate author avatars'
    );
  }

  const skillsWithCategories = await timedTask(
    timingCollector,
    'rel_add_cats',
    () => addCategoriesToSkills(db, top),
    'hydrate categories'
  );

  return timedTask(
    timingCollector,
    'rel_add_auth',
    () => addAuthorAvatarsToSkills(db, skillsWithCategories),
    'hydrate author avatars'
  );
}
