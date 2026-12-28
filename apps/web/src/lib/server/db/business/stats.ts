import { isD1ReadUnavailable } from '$lib/server/db/shared/overload';
import { GLOBAL_RANK_SCAN_MIN_CATEGORY_SKILLS, PREDEFINED_CATEGORY_SLUGS } from '$lib/server/db/shared/constants';
import { buildListCacheKeys } from '$lib/server/db/shared/cache';
import type { DbEnv } from '$lib/server/db/shared/types';
import { MIN_INDEXABLE_DYNAMIC_CATEGORY_SKILLS } from '$lib/seo/constants';

interface CategoryCountRow {
  category_slug: string;
  count: number;
  max_ts?: number | null;
}

interface CategoryAggregateRow {
  category_slug: string;
  count: number;
  max_ts: number | null;
}

interface CategoryTopSkillRow {
  skillId: string;
}

interface TableInfoRow {
  name: string;
}

interface CategoryPublicStatsColumnSupport {
  topSkillIdsJson: boolean;
  topRankedSkillIdsJson: boolean;
}

export interface DynamicCategoryStat {
  slug: string;
  name: string;
  description: string | null;
  type: string;
  skillCount: number;
}

export interface PublicStats {
  totalSkills: number;
}

interface PublicStatsCachePayload {
  licenseRevision?: number;
  data?: PublicStats;
  generatedAt?: number;
}

const pendingPredefinedCategoryStatsSync = new WeakMap<D1Database, Promise<void>>();
const CATEGORY_PUBLIC_TOP_SKILL_IDS_LIMIT = 96;
// A daily refresh can cover more than D1's 100 parameters. Keep the
// aggregate small and claim only the categories we're ready to publish.
const CATEGORY_STATS_BATCH_SIZE = 8;
const PUBLIC_STATS_CACHE_KEY = 'stats/catalog-public-v1';
// This is the homepage's display count. The trending cron refreshes it hourly.
const PUBLIC_STATS_CACHE_MAX_AGE_MS = 60 * 60 * 1000;
const categoryPublicStatsColumnSupportCache = new WeakMap<object, CategoryPublicStatsColumnSupport>();

function normalizeCategorySlugs(categorySlugs: Iterable<string>): string[] {
  return Array.from(
    new Set(
      Array.from(categorySlugs).filter((slug): slug is string => typeof slug === 'string' && slug.length > 0)
    )
  );
}

async function readStoredCategoryStats(
  db: D1Database,
  categorySlugs: string[]
): Promise<CategoryCountRow[]> {
  if (categorySlugs.length === 0) return [];

  const placeholders = categorySlugs.map(() => '?').join(',');
  const result = await db.prepare(`
    SELECT category_slug, public_skill_count AS count
    FROM category_public_stats
    WHERE license_reviewed = 1 AND category_slug IN (${placeholders})
  `)
    .bind(...categorySlugs)
    .all<CategoryCountRow>();

  return result.results || [];
}

async function loadCategoryAggregates(
  db: D1Database,
  categorySlugs: string[]
): Promise<Map<string, { count: number; maxTs: number | null }>> {
  if (categorySlugs.length === 0) {
    return new Map();
  }

  const placeholders = categorySlugs.map(() => '?').join(',');
  const aggregated = await db.prepare(`
    SELECT
      sc.category_slug AS category_slug,
      COUNT(*) AS count,
      MAX(CASE WHEN s.last_commit_at IS NULL THEN s.updated_at ELSE s.last_commit_at END) AS max_ts
    FROM skill_categories sc INDEXED BY skill_categories_category_skill_idx
    JOIN skills s
      ON s.id = sc.skill_id
     AND s.visibility = 'public' AND s.license_status NOT IN ('restricted', 'unavailable') AND s.github_hidden_visibility IS NULL
    WHERE sc.category_slug IN (${placeholders})
    GROUP BY sc.category_slug
  `)
    .bind(...categorySlugs)
    .all<CategoryAggregateRow>();

  return new Map(
    (aggregated.results || []).map((row) => [
      row.category_slug,
      {
        count: Number(row.count) || 0,
        maxTs: row.max_ts == null ? null : Number(row.max_ts),
      },
    ])
  );
}

async function loadTopSkillIdsForCategory(
  db: D1Database,
  categorySlug: string,
  limit: number = CATEGORY_PUBLIC_TOP_SKILL_IDS_LIMIT,
  categorySkillCount: number = 0
): Promise<string[]> {
  if (!categorySlug || limit <= 0) return [];

  if (categorySkillCount >= GLOBAL_RANK_SCAN_MIN_CATEGORY_SKILLS) {
    const result = await db.prepare(`
      SELECT s.id as skillId
      FROM skills s INDEXED BY skills_catalog_public_rank_idx
      WHERE s.visibility = 'public' AND s.license_status NOT IN ('restricted', 'unavailable') AND s.github_hidden_visibility IS NULL
        AND EXISTS (
          SELECT 1
          FROM skill_categories sc
          WHERE sc.skill_id = s.id
            AND sc.category_slug = ?
        )
      ORDER BY s.trending_score DESC
      LIMIT ?
    `)
      .bind(categorySlug, limit)
      .all<CategoryTopSkillRow>();

    return (result.results || [])
      .map((row) => row.skillId)
      .filter((skillId): skillId is string => typeof skillId === 'string' && skillId.length > 0);
  }

  const result = await db.prepare(`
    SELECT sc.skill_id as skillId
    FROM skill_categories sc INDEXED BY skill_categories_category_skill_idx
    CROSS JOIN skills s INDEXED BY skills_visibility_id_idx
    WHERE sc.category_slug = ?
      AND s.id = sc.skill_id
      AND s.visibility = 'public' AND s.license_status NOT IN ('restricted', 'unavailable') AND s.github_hidden_visibility IS NULL
    ORDER BY s.trending_score DESC
    LIMIT ?
  `)
    .bind(categorySlug, limit)
    .all<CategoryTopSkillRow>();

  return (result.results || [])
    .map((row) => row.skillId)
    .filter((skillId): skillId is string => typeof skillId === 'string' && skillId.length > 0);
}

async function loadTopRankedSkillIdsForCategory(
  db: D1Database,
  categorySlug: string,
  limit: number = CATEGORY_PUBLIC_TOP_SKILL_IDS_LIMIT,
  categorySkillCount: number = 0
): Promise<string[]> {
  if (!categorySlug || limit <= 0) return [];

  if (categorySkillCount >= GLOBAL_RANK_SCAN_MIN_CATEGORY_SKILLS) {
    const result = await db.prepare(`
      SELECT s.id as skillId
      FROM skills s INDEXED BY skills_catalog_category_rank_idx
      WHERE s.visibility = 'public' AND s.license_status NOT IN ('restricted', 'unavailable') AND s.github_hidden_visibility IS NULL
        AND EXISTS (
          SELECT 1
          FROM skill_categories sc
          WHERE sc.skill_id = s.id
            AND sc.category_slug = ?
        )
      ORDER BY CASE
        WHEN s.classification_method = 'direct' THEN 0
        WHEN s.classification_method = 'ai' THEN 1
        WHEN s.classification_method = 'keyword' THEN 2
        ELSE 3
      END ASC,
      s.trending_score DESC
      LIMIT ?
    `)
      .bind(categorySlug, limit)
      .all<CategoryTopSkillRow>();

    return (result.results || [])
      .map((row) => row.skillId)
      .filter((skillId): skillId is string => typeof skillId === 'string' && skillId.length > 0);
  }

  const result = await db.prepare(`
    SELECT sc.skill_id as skillId
    FROM skill_categories sc INDEXED BY skill_categories_category_skill_idx
    CROSS JOIN skills s INDEXED BY skills_visibility_id_idx
    WHERE sc.category_slug = ?
      AND s.id = sc.skill_id
      AND s.visibility = 'public' AND s.license_status NOT IN ('restricted', 'unavailable') AND s.github_hidden_visibility IS NULL
    ORDER BY CASE
      WHEN s.classification_method = 'direct' THEN 0
      WHEN s.classification_method = 'ai' THEN 1
      WHEN s.classification_method = 'keyword' THEN 2
      ELSE 3
    END ASC,
    s.trending_score DESC
    LIMIT ?
  `)
    .bind(categorySlug, limit)
    .all<CategoryTopSkillRow>();

  return (result.results || [])
    .map((row) => row.skillId)
    .filter((skillId): skillId is string => typeof skillId === 'string' && skillId.length > 0);
}

async function getCategoryPublicStatsColumnSupport(
  db: D1Database
): Promise<CategoryPublicStatsColumnSupport> {
  const cached = categoryPublicStatsColumnSupportCache.get(db as object);
  if (cached) {
    return cached;
  }

  try {
    const result = await db.prepare(`PRAGMA table_info(category_public_stats)`).all<TableInfoRow>();
    const columns = new Set((result.results || []).map((row) => row.name));
    const support = {
      topSkillIdsJson: columns.has('top_skill_ids_json'),
      topRankedSkillIdsJson: columns.has('top_ranked_skill_ids_json'),
    };
    categoryPublicStatsColumnSupportCache.set(db as object, support);
    return support;
  } catch {
    const support = {
      topSkillIdsJson: false,
      topRankedSkillIdsJson: false,
    };
    categoryPublicStatsColumnSupportCache.set(db as object, support);
    return support;
  }
}

function buildCategoryStatsRecord(rows: Iterable<CategoryCountRow>): Record<string, number> {
  const stats: Record<string, number> = {};

  for (const row of rows) {
    if (typeof row.category_slug === 'string' && row.category_slug.length > 0) {
      stats[row.category_slug] = Number(row.count) || 0;
    }
  }

  return stats;
}

function buildCategoryStatsRecordFromAggregates(
  categorySlugs: Iterable<string>,
  aggregateMap: Map<string, { count: number }>
): Record<string, number> {
  const stats: Record<string, number> = {};

  for (const slug of categorySlugs) {
    if (typeof slug === 'string' && slug.length > 0) {
      stats[slug] = aggregateMap.get(slug)?.count ?? 0;
    }
  }

  return stats;
}

export async function readCachedPublicStats(
  r2: R2Bucket | undefined,
  cacheVersion?: string,
  maxAgeMs: number = PUBLIC_STATS_CACHE_MAX_AGE_MS,
  licenseRevision?: number
): Promise<PublicStats | null> {
  if (!r2) return null;

  try {
    const cacheKeys = buildListCacheKeys(PUBLIC_STATS_CACHE_KEY, cacheVersion);
    const primaryKey = cacheKeys[0];

    for (const cacheKey of cacheKeys) {
      const object = await r2.get(cacheKey);
      if (!object) continue;

      const text = await object.text();
      const parsed = JSON.parse(text) as PublicStatsCachePayload;
      if (licenseRevision !== undefined && parsed.licenseRevision !== licenseRevision) continue;
      const totalSkills = Number(parsed.data?.totalSkills);
      const generatedAt = Number(parsed.generatedAt);

      if (!Number.isFinite(totalSkills) || totalSkills < 0) continue;
      if (!Number.isFinite(generatedAt) || generatedAt <= 0) continue;

      const ageMs = Date.now() - generatedAt;
      if (ageMs < 0 || (maxAgeMs > 0 && ageMs > maxAgeMs)) continue;

      if (cacheKey !== primaryKey) {
        void r2.put(primaryKey, text, {
          httpMetadata: { contentType: 'application/json' },
        });
      }

      return { totalSkills };
    }
  } catch (error) {
    console.error('Failed to read cached public stats:', error);
  }

  return null;
}

export async function writeCachedPublicStats(
  r2: R2Bucket | undefined,
  stats: PublicStats,
  cacheVersion?: string,
  generatedAt: number = Date.now(),
  licenseRevision?: number
): Promise<void> {
  if (!r2) return;

  const payload = JSON.stringify({ data: stats, generatedAt, licenseRevision });
  await Promise.all(
    buildListCacheKeys(PUBLIC_STATS_CACHE_KEY, cacheVersion).map((cacheKey) =>
      r2.put(cacheKey, payload, { httpMetadata: { contentType: 'application/json' } })
    )
  );
}

export async function loadPublicStatsLive(db: D1Database): Promise<PublicStats> {
  const result = await db.prepare("SELECT COUNT(*) as total FROM skills INDEXED BY skills_catalog_public_rank_idx WHERE visibility = 'public' AND license_status NOT IN ('restricted', 'unavailable')")
    .first<{ total: number }>();

  return {
    totalSkills: result?.total || 0,
  };
}

async function ensurePredefinedCategoryStats(db: D1Database): Promise<void> {
  if (PREDEFINED_CATEGORY_SLUGS.length === 0) return;

  const placeholders = PREDEFINED_CATEGORY_SLUGS.map(() => '?').join(',');
  const { results } = await db.prepare(`
    SELECT category_slug FROM category_public_stats WHERE license_reviewed = 1 AND category_slug IN (${placeholders})
  `).bind(...PREDEFINED_CATEGORY_SLUGS).all<{ category_slug: string }>();
  const present = new Set(results.map(row => row.category_slug));
  const missing = PREDEFINED_CATEGORY_SLUGS.filter(slug => !present.has(slug));
  if (!missing.length) return;
  let pending = pendingPredefinedCategoryStatsSync.get(db);
  if (!pending) {
    pending = syncCategoryPublicStats(db, missing).finally(() => pendingPredefinedCategoryStatsSync.delete(db));
    pendingPredefinedCategoryStatsSync.set(db, pending);
  }
  await pending;
}

/**
 * 获取统计数据
 */
export async function getStats(env: DbEnv, waitUntil?: (task: Promise<unknown>) => void): Promise<PublicStats> {
  const cached = await readCachedPublicStats(env.R2, env.CACHE_VERSION, PUBLIC_STATS_CACHE_MAX_AGE_MS, env.licenseRevision);
  if (cached) return cached;

  if (!env.DB) return { totalSkills: 0 };

  const stats = await loadPublicStatsLive(env.DB);
  const write = writeCachedPublicStats(env.R2, stats, env.CACHE_VERSION, Date.now(), env.licenseRevision)
    .catch((error) => {
      console.error('Failed to write cached public stats:', error);
    });
  if (waitUntil) waitUntil(write);
  else await write;
  return stats;
}

/**
 * 获取分类统计
 */
export async function getCategoryStats(
  env: DbEnv
): Promise<Record<string, number>> {
  if (!env.DB || PREDEFINED_CATEGORY_SLUGS.length === 0) return {};

  try {
    await ensurePredefinedCategoryStats(env.DB);
    const rows = await readStoredCategoryStats(env.DB, PREDEFINED_CATEGORY_SLUGS);
    return buildCategoryStatsRecord(rows);
  } catch (error) {
    if (isD1ReadUnavailable(error)) throw error;
    console.error('Failed to load cached category public stats, falling back to live aggregation:', error);
    const aggregateMap = await loadCategoryAggregates(env.DB, PREDEFINED_CATEGORY_SLUGS);
    return buildCategoryStatsRecordFromAggregates(PREDEFINED_CATEGORY_SLUGS, aggregateMap);
  }
}

export async function getDynamicCategories(
  db: D1Database | undefined,
  limit = 50
): Promise<DynamicCategoryStat[]> {
  if (!db || limit <= 0) return [];

  const result = await db.prepare(`
    SELECT
      c.slug,
      c.name,
      c.description,
      c.type,
      cps.public_skill_count AS skillCount
    FROM categories c
    JOIN category_public_stats cps
      ON cps.category_slug = c.slug AND cps.license_reviewed = 1
    WHERE c.type = 'ai-suggested'
      AND cps.public_skill_count >= ?
    ORDER BY cps.public_skill_count DESC, c.slug ASC
    LIMIT ?
  `)
    .bind(MIN_INDEXABLE_DYNAMIC_CATEGORY_SKILLS, limit)
    .all<DynamicCategoryStat>();

  return result.results || [];
}

export async function syncCategoryPublicStats(
  db: D1Database,
  categorySlugs: Iterable<string>,
  now = Date.now()
): Promise<void> {
  const normalizedSlugs = normalizeCategorySlugs(categorySlugs);
  for (let start = 0; start < normalizedSlugs.length; start += CATEGORY_STATS_BATCH_SIZE) {
    await syncCategoryStatsBatch(db, normalizedSlugs.slice(start, start + CATEGORY_STATS_BATCH_SIZE), now);
  }
}

async function syncCategoryStatsBatch(db: D1Database, slugs: string[], now: number): Promise<void> {
  // A concurrent eligibility change clears the token, including while an initial
  // aggregate is being built. Unrelated categories keep their current snapshots.
  const token = crypto.randomUUID();
  await db.prepare(`
    INSERT INTO category_public_stats (category_slug, license_reviewed, license_sync_token)
    SELECT value, 0, ? FROM json_each(?) WHERE true
    ON CONFLICT(category_slug) DO UPDATE SET license_sync_token = excluded.license_sync_token
  `).bind(token, JSON.stringify(slugs)).run();
  const aggregateMap = await loadCategoryAggregates(db, slugs);
  const columnSupport = await getCategoryPublicStatsColumnSupport(db);
  const includeTopSkillIds = columnSupport.topSkillIdsJson;
  const includeTopRankedSkillIds = columnSupport.topRankedSkillIdsJson;

  const writes: D1PreparedStatement[] = [];
  for (const slug of slugs) {
    const aggregate = aggregateMap.get(slug);
    const count = aggregate?.count ?? 0;
    const maxTs = aggregate?.maxTs ?? null;
    const topSkillIdsJson = includeTopSkillIds && count > 0
      ? JSON.stringify(await loadTopSkillIdsForCategory(db, slug, CATEGORY_PUBLIC_TOP_SKILL_IDS_LIMIT, count))
      : JSON.stringify([]);
    const topRankedSkillIdsJson = includeTopRankedSkillIds && count > 0
      ? JSON.stringify(await loadTopRankedSkillIdsForCategory(db, slug, CATEGORY_PUBLIC_TOP_SKILL_IDS_LIMIT, count))
      : JSON.stringify([]);

    const columns = ['public_skill_count', 'max_freshness_ts', 'updated_at'];
    const values: Array<string | number | null> = [count, maxTs, now];
    if (includeTopSkillIds) {
      columns.push('top_skill_ids_json');
      values.push(topSkillIdsJson);
    }
    if (includeTopRankedSkillIds) {
      columns.push('top_ranked_skill_ids_json');
      values.push(topRankedSkillIdsJson);
    }
    writes.push(db.prepare(`
      UPDATE category_public_stats SET license_reviewed = 1, license_sync_token = NULL, refresh_requested_at = NULL,
        ${columns.map(column => column + ' = ?').join(', ')}
      WHERE category_slug = ? AND license_sync_token = ?
    `).bind(...values, slug, token));

    writes.push(db.prepare(`
      UPDATE categories SET skill_count = ?, updated_at = ? WHERE slug = ?
        AND EXISTS (SELECT 1 FROM category_public_stats WHERE category_slug = ?
          AND license_reviewed = 1 AND updated_at = ? AND public_skill_count = ?)
    `).bind(count, now, slug, slug, now, count));
  }
  // Publish each snapshot and its matching counter atomically, with at
  // most two small writes per category and no per-counter round trips.
  await db.batch(writes);
}
