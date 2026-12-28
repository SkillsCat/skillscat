import { firstPublishedSql } from '$lib/server/seo/freshness';
import { loadTrendingSnapshot } from '$lib/server/ranking/trending-snapshot';
import type { SkillCardData } from '$lib/types';
import { buildRecentActivitySortSql, buildTopRatedSortScoreSql } from '$lib/server/ranking';
import { GLOBAL_RANK_SCAN_MIN_CATEGORY_SKILLS, LIST_CACHE_MAX_AGE_MS } from '$lib/server/db/shared/constants';
import { buildListCacheKeys } from '$lib/server/db/shared/cache';
import { addCategoriesToSkills, hydrateCachedSkills, normalizeCachedSkill } from '$lib/server/db/shared/skills';
import type { CachedSkillCardRaw, DbEnv, SkillListRow } from '$lib/server/db/shared/types';
import { getCached } from '$lib/server/cache';
import { countQualityEligibleSkills, QUALITY_DISCOVERY_COUNT_KEY } from '$lib/server/skill/quality-discovery';
import {
  filterUnblockedSkills,
  queryAllWithSecurityGate,
  type SecurityGateJoinColumns,
} from '$lib/server/security/gate';

interface CategoryListSnapshotRow {
  publicSkillCount: number;
  topRankedSkillIdsJson?: string | null;
}

const categoryRankSql = `CASE WHEN s.classification_method = 'direct' THEN 0
  WHEN s.classification_method = 'ai' THEN 1 WHEN s.classification_method = 'keyword' THEN 2 ELSE 3 END`;

const categoryTopRankedSkillIdsColumnSupportCache = new WeakMap<object, boolean>();

function parseSkillIdsJson(value: string | null | undefined): string[] {
  if (!value) return [];

  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string' && item.length > 0);
  } catch {
    return [];
  }
}

async function readCategoryListSnapshot(
  db: D1Database,
  categorySlug: string
): Promise<{ total: number | null; topRankedSkillIds: string[] }> {
  const supportsTopRankedSkillIdsColumn = categoryTopRankedSkillIdsColumnSupportCache.get(db as object);

  if (supportsTopRankedSkillIdsColumn !== false) {
    try {
      const row = await db.prepare(`
        SELECT
          public_skill_count as publicSkillCount,
          top_ranked_skill_ids_json as topRankedSkillIdsJson
        FROM category_public_stats
        WHERE license_reviewed = 1 AND category_slug = ?
        LIMIT 1
      `)
        .bind(categorySlug)
        .first<CategoryListSnapshotRow>();

      categoryTopRankedSkillIdsColumnSupportCache.set(db as object, true);
      return {
        total: row ? Number(row.publicSkillCount) || 0 : null,
        topRankedSkillIds: parseSkillIdsJson(row?.topRankedSkillIdsJson),
      };
    } catch {
      categoryTopRankedSkillIdsColumnSupportCache.set(db as object, false);
    }
  }

  const row = await db.prepare(`
    SELECT public_skill_count as publicSkillCount
    FROM category_public_stats
    WHERE license_reviewed = 1 AND category_slug = ?
    LIMIT 1
  `)
    .bind(categorySlug)
    .first<Pick<CategoryListSnapshotRow, 'publicSkillCount'>>();

  return {
    total: row ? Number(row.publicSkillCount) || 0 : null,
    topRankedSkillIds: [],
  };
}

async function loadCategorySkillsByIds(
  db: D1Database,
  categorySlug: string,
  skillIds: string[]
): Promise<SkillListRow[]> {
  if (skillIds.length === 0) return [];

  const placeholders = skillIds.map(() => '?').join(',');
  const result = await db.prepare(`
    SELECT
      s.id,
      s.name,
      s.slug,
      s.description,
      s.repo_owner as repoOwner,
      s.repo_name as repoName,
      s.stars,
      s.forks,
      s.trending_score as trendingScore,
      COALESCE(s.last_commit_at, s.updated_at) as updatedAt,
      a.avatar_url as authorAvatar
    FROM skill_categories sc INDEXED BY skill_categories_category_skill_idx
    CROSS JOIN skills s INDEXED BY skills_visibility_id_idx
    LEFT JOIN authors a INDEXED BY authors_username_idx
      ON s.repo_owner = a.username
    WHERE sc.category_slug = ?
      AND sc.skill_id IN (${placeholders})
      AND s.id = sc.skill_id
      AND s.visibility = 'public' AND s.license_status NOT IN ('restricted', 'unavailable') AND s.github_hidden_visibility IS NULL
  `)
    .bind(categorySlug, ...skillIds)
    .all<SkillListRow>();

  const rowMap = new Map((result.results || []).map((row) => [row.id, row] as const));
  return skillIds
    .map((skillId) => rowMap.get(skillId))
    .filter((row): row is SkillListRow => Boolean(row));
}

async function countSkillsByCategory(
  db: D1Database,
  categorySlug: string
): Promise<number> {
  const countResult = await db.prepare(`
    SELECT COUNT(*) as total
    FROM skill_categories sc INDEXED BY skill_categories_category_skill_idx
    CROSS JOIN skills s INDEXED BY skills_visibility_id_idx
    WHERE sc.category_slug = ?
      AND s.id = sc.skill_id
      AND s.visibility = 'public' AND s.license_status NOT IN ('restricted', 'unavailable') AND s.github_hidden_visibility IS NULL
  `)
    .bind(categorySlug)
    .first<{ total: number }>();

  return countResult?.total || 0;
}

function skillCardsToRows(skills: SkillCardData[]): SkillListRow[] {
  return skills.map((skill) => ({
    id: skill.id,
    name: skill.name,
    slug: skill.slug,
    description: skill.description,
    repoOwner: skill.repoOwner,
    repoName: skill.repoName,
    stars: skill.stars,
    forks: skill.forks,
    trendingScore: skill.trendingScore,
    updatedAt: skill.updatedAt,
    authorAvatar: skill.authorAvatar ?? null,
  }));
}

async function getPublicSkillTotal(env: DbEnv): Promise<number> {
  if (!env.DB) return 0;
  const db = env.DB;
  return (await getCached('quality:discovery-total:v3', async () => {
    try {
      const object = await env.R2?.get(QUALITY_DISCOVERY_COUNT_KEY);
      if (object) {
        const cached = await object.json<{ total: number; generatedAt: number; licenseRevision?: number }>();
        const age = Date.now() - cached.generatedAt;
        if ((env.licenseRevision === undefined || cached.licenseRevision === env.licenseRevision)
          && Number.isInteger(cached.total) && cached.total >= 0 && cached.total <= 2400 && age >= 0 && age < 7_200_000) return cached.total;
      }
    } catch { /* A missing/broken snapshot uses a bounded covering-index count. */ }
    return countQualityEligibleSkills(db);
  }, 300, { revision: env.licenseRevision })).data;
}

async function getCachedPage(
  env: DbEnv,
  cacheKey: string,
  page: number,
  limit: number
): Promise<{ skills: SkillCardData[]; total: number } | null> {
  if (page <= 0 || limit <= 0) return null;
  const offset = (page - 1) * limit;

  const cached = await getCachedList(env.R2, cacheKey, env.CACHE_VERSION, {
    maxAgeMs: LIST_CACHE_MAX_AGE_MS, licenseRevision: env.licenseRevision,
  });

  if (!cached?.data || cached.data.length === 0) return null;

  if (!env.DB) return null;

  const total = await getPublicSkillTotal(env);
  if (offset >= total) {
    return { skills: [], total };
  }

  const requestedEnd = Math.min(offset + limit, total);
  const canServeFullPage = cached.data.length >= requestedEnd;
  if (!canServeFullPage) return null;

  const pageSkills = cached.data.slice(offset, requestedEnd);
  const currentPublicSkills = await hydrateCachedSkills(env.DB, pageSkills, true);
  if (currentPublicSkills.length !== pageSkills.length) {
    return null;
  }

  const skills = await addCategoriesToSkills(env.DB, skillCardsToRows(currentPublicSkills));

  return {
    skills,
    total: Math.max(total, pageSkills.length),
  };
}

async function loadCategorySkillsLive(
  db: D1Database,
  categorySlug: string,
  queryLimit: number,
  offset: number
): Promise<{ rows: SkillListRow[]; total: number }> {
  const result = await db.prepare(`
    WITH members AS MATERIALIZED (
      SELECT s.id, ${categoryRankSql} AS classificationRank, s.trending_score AS score
      FROM skill_categories sc INDEXED BY skill_categories_category_skill_idx
      CROSS JOIN skills s INDEXED BY skills_visibility_id_idx
      WHERE sc.category_slug = ? AND s.id = sc.skill_id AND s.visibility = 'public' AND s.license_status NOT IN ('restricted', 'unavailable') AND s.github_hidden_visibility IS NULL
    ), page AS MATERIALIZED (
      SELECT id, classificationRank, score FROM members
      ORDER BY classificationRank, score DESC, id LIMIT ? OFFSET ?
    )
    SELECT totals.total, s.id, s.name, s.slug, s.description, s.repo_owner AS repoOwner,
      s.repo_name AS repoName, s.stars, s.forks, s.trending_score AS trendingScore,
      COALESCE(s.last_commit_at, s.updated_at) AS updatedAt, a.avatar_url AS authorAvatar
    FROM (SELECT COUNT(*) AS total FROM members) totals
    LEFT JOIN page ON 1
    LEFT JOIN skills s ON s.id = page.id
    LEFT JOIN authors a INDEXED BY authors_username_idx ON a.username = s.repo_owner
    ORDER BY page.classificationRank, page.score DESC, page.id
  `).bind(categorySlug, queryLimit, offset).all<(SkillListRow | { id: null }) & { total: number }>();

  // The count row survives even when the offset is past the last skill.
  const rows: SkillListRow[] = [];
  for (const { total: _total, ...row } of result.results) {
    if (row.id !== null) rows.push(row);
  }
  return { rows, total: result.results[0]?.total ?? 0 };
}

// Probe a bounded prefix of the public ranking for broad categories. If the
// prefix cannot fill this page, the category-first query supplies the exact page.
async function loadCategoryRankHeadPage(
  db: D1Database, slug: string, limit: number, offset: number
): Promise<SkillListRow[] | null> {
  const headLimit = Math.min(2048, (offset + limit) * 8);
  const result = await db.prepare(`
    WITH head AS (
      SELECT s.id, ${categoryRankSql} AS rank, s.trending_score AS score
      FROM skills s INDEXED BY skills_catalog_category_rank_idx WHERE s.visibility = 'public' AND s.license_status NOT IN ('restricted', 'unavailable') AND s.github_hidden_visibility IS NULL
      ORDER BY rank, score DESC, s.id LIMIT ?
    )
    SELECT h.id FROM head h
    WHERE EXISTS (SELECT 1 FROM skill_categories sc WHERE sc.skill_id = h.id AND sc.category_slug = ?)
    ORDER BY h.rank, h.score DESC, h.id LIMIT ? OFFSET ?
  `).bind(headLimit, slug, limit, offset).all<{ id: string }>();
  if (result.results.length !== limit) return null;
  const rows = await loadCategorySkillsByIds(db, slug, result.results.map((row) => row.id));
  return rows.length === limit ? rows : null;
}

/**
 * 从 R2 缓存读取列表数据
 */
export async function getCachedList(
  r2: R2Bucket | undefined,
  key: string,
  cacheVersion?: string,
  options?: {
    licenseRevision?: number;
    maxAgeMs?: number;
  }
): Promise<{ data: SkillCardData[]; generatedAt: number } | null> {
  if (!r2) return null;

  try {
    const cacheKeys = buildListCacheKeys(key, cacheVersion);
    const primaryKey = cacheKeys[0];

    for (const cacheKey of cacheKeys) {
      const object = await r2.get(cacheKey);
      if (!object) continue;

      const text = await object.text();
      const parsed = JSON.parse(text) as {
        licenseRevision?: number;
        data?: CachedSkillCardRaw[];
        generatedAt?: number;
      };

      if ((options?.licenseRevision !== undefined && parsed.licenseRevision !== options.licenseRevision) || !Array.isArray(parsed.data)) {
        continue;
      }

      const generatedAt = Number(parsed.generatedAt);
      if (!Number.isFinite(generatedAt) || generatedAt <= 0) {
        continue;
      }

      const maxAgeMs = options?.maxAgeMs;
      if (typeof maxAgeMs === 'number' && maxAgeMs > 0) {
        const ageMs = Date.now() - generatedAt;
        if (ageMs > maxAgeMs) {
          // Remove stale list cache so future requests don't keep probing old payloads.
          void r2.delete(cacheKey);
          continue;
        }
      }

      // If we read from legacy key, promote to versioned key asynchronously.
      if (cacheKey !== primaryKey) {
        void r2.put(primaryKey, text, {
          httpMetadata: { contentType: 'application/json' },
        });
      }

      return {
        data: parsed.data.map(normalizeCachedSkill),
        generatedAt,
      };
    }
    return null;
  } catch (error) {
    console.error(`Error reading cache ${key}:`, error);
    return null;
  }
}

/**
 * 获取 trending skills
 */
export async function getTrendingSkills(env: DbEnv, limit = 12): Promise<SkillCardData[]> {
  return (await getTrendingSkillsPaginated(env, 1, limit)).skills;
}

export async function getTrendingSkillsPaginated(
  env: DbEnv, page = 1, limit = 24
): Promise<{ skills: SkillCardData[]; total: number; totalPages?: number }> {
  if (!env.DB || page < 1 || limit < 1) return { skills: [], total: 0, totalPages: 0 };
  // The first page always needs both reads; later pages check the bound first
  // so an invalid page never starts an unnecessary snapshot/R2 query.
  const [total, firstPageSnapshot] = await Promise.all([
    getPublicSkillTotal(env),
    page === 1 ? loadTrendingSnapshot(env) : null,
  ]);
  // Even a completely empty first page can add at most one page of padding.
  if ((page - 1) * limit >= total + limit) return { skills: [], total };
  const snapshot = firstPageSnapshot ?? await loadTrendingSnapshot(env);
  const offset = (page - 1) * limit;
  const head = snapshot.data;
  // A deliberately short first page still consumes one pagination slot. Keep
  // the actual item count separate so the final tail items remain reachable.
  const reservedGap = head.length < 24 ? Math.max(0, limit - head.length) : 0;
  const totalPages = total > 0 ? Math.ceil((total + reservedGap) / limit) : 0;
  if (page > totalPages) return { skills: [], total, totalPages };
  const rows: SkillListRow[] = head.slice(offset, offset + limit);
  if (rows.length < limit && offset + rows.length < total + reservedGap && !(page === 1 && head.length < 24)) {
    const remaining = await env.DB.prepare(`
      SELECT id, name, slug, description, repo_owner AS repoOwner, repo_name AS repoName,
        stars, forks, trending_score AS trendingScore,
        COALESCE(last_commit_at, updated_at) AS updatedAt, NULL AS authorAvatar
      FROM skills INDEXED BY skills_catalog_trending_idx
      WHERE visibility = 'public' AND license_status NOT IN ('restricted', 'unavailable') AND github_hidden_visibility IS NULL AND quality_status = 'eligible' AND id NOT IN (SELECT value FROM json_each(?))
      ORDER BY trending_score DESC, id ASC LIMIT ? OFFSET ?
    `).bind(JSON.stringify(head.map((row) => row.id)), limit - rows.length,
      Math.max(0, offset - Math.max(head.length, limit))).all<SkillListRow>();
    rows.push(...remaining.results);
  }
  return { skills: await hydrateCachedSkills(env.DB, await addCategoriesToSkills(env.DB, rows), true), total, totalPages };
}

/**
 * 获取最近添加的 skills
 */
export async function getRecentSkills(
  env: DbEnv,
  limit: number = 12
): Promise<SkillCardData[]> {
  // 先尝试从 R2 缓存读取
  const cached = await getCachedList(env.R2, 'recent', env.CACHE_VERSION, {
    maxAgeMs: LIST_CACHE_MAX_AGE_MS, licenseRevision: env.licenseRevision,
  });
  if (cached?.data) {
    const top = cached.data.slice(0, limit);
    if (!env.DB) return [];
    const hydrated = await hydrateCachedSkills(env.DB, top, true);
    if (hydrated.length === limit) return hydrated;
  }

  // 从 D1 读取
  if (!env.DB) return [];

  type SecurityListRow = SkillListRow & SecurityGateJoinColumns;
  const rows = await queryAllWithSecurityGate<SecurityListRow>(
    env.DB,
    `
      SELECT
        s.id,
        s.name,
        s.slug,
        s.description,
        s.repo_owner as repoOwner,
        s.repo_name as repoName,
        s.stars,
        s.forks,
        s.trending_score as trendingScore,
        COALESCE(s.last_commit_at, s.updated_at) as updatedAt,
        a.avatar_url as authorAvatar,
        ss.current_risk_level as securityRiskLevel,
        ss.report_risk_level as securityReportRiskLevel,
        ss.vt_last_stats as securityVtLastStats
      FROM skills s INDEXED BY skills_catalog_recent_idx
      LEFT JOIN authors a ON s.repo_owner = a.username
      LEFT JOIN skill_security_state ss ON ss.skill_id = s.id
      WHERE s.visibility = 'public' AND s.license_status NOT IN ('restricted', 'unavailable') AND s.github_hidden_visibility IS NULL AND s.quality_status = 'eligible'
      ORDER BY (${firstPublishedSql('s')}) DESC, s.id ASC
      LIMIT ?
    `,
    `
      SELECT
        s.id,
        s.name,
        s.slug,
        s.description,
        s.repo_owner as repoOwner,
        s.repo_name as repoName,
        s.stars,
        s.forks,
        s.trending_score as trendingScore,
        COALESCE(s.last_commit_at, s.updated_at) as updatedAt,
        a.avatar_url as authorAvatar
      FROM skills s INDEXED BY skills_catalog_recent_idx
      LEFT JOIN authors a ON s.repo_owner = a.username
      WHERE s.visibility = 'public' AND s.license_status NOT IN ('restricted', 'unavailable') AND s.github_hidden_visibility IS NULL AND s.quality_status = 'eligible'
      ORDER BY (${firstPublishedSql('s')}) DESC, s.id ASC
      LIMIT ?
    `,
    [limit]
  );

  return addCategoriesToSkills(env.DB, rows);
}

/**
 * 获取最近添加的 skills (分页版本)
 */
export async function getRecentSkillsPaginated(
  env: DbEnv,
  page: number = 1,
  limit: number = 24
): Promise<{ skills: SkillCardData[]; total: number }> {
  const offset = (page - 1) * limit;
  const queryLimit = offset === 0 ? limit + 1 : limit;
  const cachedPage = await getCachedPage(env, 'recent', page, limit);
  if (cachedPage) return cachedPage;

  if (!env.DB) return { skills: [], total: 0 };

  const knownTotal = offset > 0 ? await getPublicSkillTotal(env) : null;
  if (knownTotal !== null && offset >= knownTotal) {
    return { skills: [], total: knownTotal };
  }

  const recentRankedCte = `
    WITH ranked AS (
      SELECT
        id,
        name,
        slug,
        description,
        repo_owner as repoOwner,
        repo_name as repoName,
        stars,
        forks,
        trending_score as trendingScore,
        COALESCE(last_commit_at, updated_at) as updatedAt
      FROM skills INDEXED BY skills_catalog_recent_idx
      WHERE visibility = 'public' AND license_status NOT IN ('restricted', 'unavailable') AND github_hidden_visibility IS NULL AND quality_status = 'eligible'
      ORDER BY (${firstPublishedSql()}) DESC, id ASC
      LIMIT ? OFFSET ?
    )
  `;
  const rows = await queryAllWithSecurityGate<SkillListRow & SecurityGateJoinColumns>(
    env.DB,
    `
      ${recentRankedCte}
      SELECT ranked.*, a.avatar_url as authorAvatar,
        ss.current_risk_level as securityRiskLevel,
        ss.report_risk_level as securityReportRiskLevel,
        ss.vt_last_stats as securityVtLastStats
      FROM ranked
      LEFT JOIN authors a INDEXED BY authors_username_idx
        ON ranked.repoOwner = a.username
      LEFT JOIN skill_security_state ss ON ss.skill_id = ranked.id
    `,
    `
      ${recentRankedCte}
      SELECT ranked.*, a.avatar_url as authorAvatar
      FROM ranked
      LEFT JOIN authors a INDEXED BY authors_username_idx
        ON ranked.repoOwner = a.username
    `,
    [queryLimit, offset]
  );

  const hasMoreOnFirstPage = offset === 0 && rows.length > limit;
  const pageRows = hasMoreOnFirstPage ? rows.slice(0, limit) : rows;

  // Category hydration is independent of the total. Keep the empty/short-page
  // fast path (no count query) and overlap the two reads on a full first page.
  const [total, skills] = await Promise.all([
    offset === 0 && !hasMoreOnFirstPage
      ? pageRows.length
      : knownTotal ?? getPublicSkillTotal(env),
    addCategoriesToSkills(env.DB, pageRows),
  ]);

  return {
    skills,
    total,
  };
}

/**
 * 获取 top skills (momentum-adjusted weighted ranking)
 */
export async function getTopSkills(
  env: DbEnv,
  limit: number = 12
): Promise<SkillCardData[]> {
  const topRatedSortScoreSql = buildTopRatedSortScoreSql('stars', 'download_count_90d', 'trending_score');
  const recentActivitySortSql = buildRecentActivitySortSql('last_commit_at', 'updated_at');
  // 先尝试从 R2 缓存读取
  const cached = await getCachedList(env.R2, 'top', env.CACHE_VERSION, {
    maxAgeMs: LIST_CACHE_MAX_AGE_MS, licenseRevision: env.licenseRevision,
  });
  if (cached?.data) {
    const top = cached.data.slice(0, limit);
    if (!env.DB) return [];
    const hydrated = await hydrateCachedSkills(env.DB, top, true);
    if (hydrated.length === limit) return hydrated;
  }

  // 从 D1 读取
  if (!env.DB) return [];

  const topRankedCte = `
    WITH ranked AS (
      SELECT
        id,
        name,
        slug,
        description,
        repo_owner as repoOwner,
        repo_name as repoName,
        stars,
        forks,
        trending_score as trendingScore,
        COALESCE(last_commit_at, updated_at) as updatedAt
      FROM skills INDEXED BY skills_catalog_top_idx
      WHERE visibility = 'public' AND license_status NOT IN ('restricted', 'unavailable') AND github_hidden_visibility IS NULL AND quality_status = 'eligible'
      ORDER BY ${topRatedSortScoreSql} DESC, stars DESC,
               download_count_90d DESC, download_count_30d DESC, trending_score DESC,
               ${recentActivitySortSql} DESC
      LIMIT ?
    )
  `;
  const rows = await queryAllWithSecurityGate<SkillListRow & SecurityGateJoinColumns>(
    env.DB,
    `
      ${topRankedCte}
      SELECT ranked.*, a.avatar_url as authorAvatar,
        ss.current_risk_level as securityRiskLevel,
        ss.report_risk_level as securityReportRiskLevel,
        ss.vt_last_stats as securityVtLastStats
      FROM ranked
      LEFT JOIN authors a ON ranked.repoOwner = a.username
      LEFT JOIN skill_security_state ss ON ss.skill_id = ranked.id
    `,
    `
      ${topRankedCte}
      SELECT ranked.*, a.avatar_url as authorAvatar
      FROM ranked
      LEFT JOIN authors a ON ranked.repoOwner = a.username
    `,
    [limit]
  );

  return addCategoriesToSkills(env.DB, rows);
}

/**
 * 获取 top skills (分页版本)
 */
export async function getTopSkillsPaginated(
  env: DbEnv,
  page: number = 1,
  limit: number = 24
): Promise<{ skills: SkillCardData[]; total: number }> {
  const offset = (page - 1) * limit;
  const queryLimit = offset === 0 ? limit + 1 : limit;
  const cachedPage = await getCachedPage(env, 'top', page, limit);
  if (cachedPage) return cachedPage;

  if (!env.DB) return { skills: [], total: 0 };

  const knownTotal = offset > 0 ? await getPublicSkillTotal(env) : null;
  if (knownTotal !== null && offset >= knownTotal) {
    return { skills: [], total: knownTotal };
  }

  const topRatedSortScoreSql = buildTopRatedSortScoreSql('stars', 'download_count_90d', 'trending_score');
  const recentActivitySortSql = buildRecentActivitySortSql('last_commit_at', 'updated_at');

  const topPaginatedCte = `
    WITH ranked AS (
      SELECT
        id,
        name,
        slug,
        description,
        repo_owner as repoOwner,
        repo_name as repoName,
        stars,
        forks,
        trending_score as trendingScore,
        COALESCE(last_commit_at, updated_at) as updatedAt
      FROM skills INDEXED BY skills_catalog_top_idx
      WHERE visibility = 'public' AND license_status NOT IN ('restricted', 'unavailable') AND github_hidden_visibility IS NULL AND quality_status = 'eligible'
      ORDER BY ${topRatedSortScoreSql} DESC, stars DESC,
               download_count_90d DESC, download_count_30d DESC, trending_score DESC,
               ${recentActivitySortSql} DESC
      LIMIT ? OFFSET ?
    )
  `;
  const rows = await queryAllWithSecurityGate<SkillListRow & SecurityGateJoinColumns>(
    env.DB,
    `
      ${topPaginatedCte}
      SELECT ranked.*, a.avatar_url as authorAvatar,
        ss.current_risk_level as securityRiskLevel,
        ss.report_risk_level as securityReportRiskLevel,
        ss.vt_last_stats as securityVtLastStats
      FROM ranked
      LEFT JOIN authors a ON ranked.repoOwner = a.username
      LEFT JOIN skill_security_state ss ON ss.skill_id = ranked.id
    `,
    `
      ${topPaginatedCte}
      SELECT ranked.*, a.avatar_url as authorAvatar
      FROM ranked
      LEFT JOIN authors a ON ranked.repoOwner = a.username
    `,
    [queryLimit, offset]
  );

  const hasMoreOnFirstPage = offset === 0 && rows.length > limit;
  const pageRows = hasMoreOnFirstPage ? rows.slice(0, limit) : rows;

  // Category hydration is independent of the total. Keep the empty/short-page
  // fast path (no count query) and overlap the two reads on a full first page.
  const [total, skills] = await Promise.all([
    offset === 0 && !hasMoreOnFirstPage
      ? pageRows.length
      : knownTotal ?? getPublicSkillTotal(env),
    addCategoriesToSkills(env.DB, pageRows),
  ]);

  return {
    skills,
    total,
  };
}

/**
 * 获取分类下的 skills
 */
export async function getSkillsByCategory(
  env: DbEnv,
  categorySlug: string,
  limit: number = 50,
  offset: number = 0
): Promise<{ skills: SkillCardData[]; total: number }> {
  if (!env.DB) return { skills: [], total: 0 };
  const queryLimit = offset === 0 ? limit + 1 : limit;
  const snapshot = await readCategoryListSnapshot(env.DB, categorySlug);
  const totalFromStats = snapshot.total;
  let verifiedTotal: number | null = null;
  if (typeof totalFromStats === 'number' && offset > 0 && offset >= totalFromStats) {
    verifiedTotal = await countSkillsByCategory(env.DB, categorySlug);
    if (offset >= verifiedTotal) {
      return { skills: [], total: verifiedTotal };
    }
  }
  const requestedIds = snapshot.topRankedSkillIds.slice(offset, offset + queryLimit);
  const canUsePrecomputedPage = typeof totalFromStats === 'number'
    && requestedIds.length === queryLimit
    && totalFromStats >= offset + requestedIds.length;

  if (canUsePrecomputedPage) {
    const precomputedRows = await loadCategorySkillsByIds(env.DB, categorySlug, requestedIds);
    if (precomputedRows.length === requestedIds.length) {
      const pageRows = await filterUnblockedSkills(
        env.DB,
        offset === 0 && typeof totalFromStats === 'number' && totalFromStats > limit
          ? precomputedRows.slice(0, limit)
          : precomputedRows
      );

      const skills = await addCategoriesToSkills(env.DB, pageRows);
      return {
        skills,
        total: totalFromStats ?? pageRows.length,
      };
    }
  }

  const useRankHead = (verifiedTotal ?? totalFromStats ?? 0) >= GLOBAL_RANK_SCAN_MIN_CATEGORY_SKILLS
    && queryLimit < 100 && offset + queryLimit <= 256;
  const headRows = useRankHead ? await loadCategoryRankHeadPage(env.DB, categorySlug, queryLimit, offset) : null;
  const live = headRows
    ? { rows: headRows, total: verifiedTotal ?? await countSkillsByCategory(env.DB, categorySlug) }
    : await loadCategorySkillsLive(env.DB, categorySlug, queryLimit, offset);
  const skills = await addCategoriesToSkills(env.DB, await filterUnblockedSkills(env.DB, live.rows.slice(0, limit)));
  return { skills, total: live.total };
}

/**
 * 获取分类下的 skills (分页版本)
 */
export async function getSkillsByCategoryPaginated(
  env: DbEnv,
  categorySlug: string,
  page: number = 1,
  limit: number = 24
): Promise<{ skills: SkillCardData[]; total: number }> {
  const offset = (page - 1) * limit;
  return getSkillsByCategory(env, categorySlug, limit, offset);
}
