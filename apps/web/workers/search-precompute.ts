/**
 * Search/Recommend Precompute Worker
 *
 * Dedicated offline worker for:
 * 1) recommend skills precompute refresh
 * 2) search quality score precompute refresh
 *
 * This keeps the trending worker focused on list/trending updates and reduces
 * per-worker CPU pressure.
 */

import type { ExecutionContext, ScheduledController, SearchPrecomputeEnv } from './shared/types';
import { invalidateCache } from '../src/lib/server/cache';
import { getLicenseDiscoveryRevision } from '../src/lib/server/cache/license-discovery';
import { getRecommendedSkills } from '../src/lib/server/db/business/recommend';
import { buildRecommendPrecomputedCacheKey } from '../src/lib/server/ranking/recommend-cache';
import {
  buildRecommendPrecomputedPayload,
  normalizeRecommendAlgoVersion,
  upsertRecommendStateFailure,
  upsertRecommendStateSuccess,
  writeRecommendPrecomputedPayload,
  RECOMMEND_PRECOMPUTE_COOL_RECENT_ACCESS_WINDOW_MS,
} from '../src/lib/server/ranking/recommend-precompute';
import {
  buildReplaceSearchPrefixesStatements,
  buildReplaceSearchTermsStatements,
  buildSearchDocumentVersion,
  buildSearchTermAndPrefixEntries,
  buildSearchTermEntries,
  buildUpsertSearchStateSuccessStatement,
  computeSearchScore,
  normalizeSearchAlgoVersion,
  upsertSearchStateFailure,
} from '../src/lib/server/ranking/search-precompute';
import {
  refreshAllSitemapSnapshots,
  refreshPrioritySitemapSnapshots,
  shouldRunSitemapFullRefresh,
} from '../src/lib/server/seo/sitemap';

const DEFAULT_RECOMMEND_PRECOMPUTE_MAX_PER_RUN = 500;
const DEFAULT_RECOMMEND_PRECOMPUTE_TIME_BUDGET_MS = 25_000;
const DEFAULT_RECOMMEND_PRECOMPUTE_REQUEST_TIMEOUT_MS = 2_500;
const RECOMMEND_PRECOMPUTE_CONCURRENCY = 4;
const RECOMMEND_PRECOMPUTE_CANDIDATE_LIMIT = 10;
const DEFAULT_SEARCH_PRECOMPUTE_MAX_PER_RUN = 500;
const DEFAULT_SEARCH_PRECOMPUTE_TIME_BUDGET_MS = 10_000;
const STATE_WRITE_BATCH_SIZE = 50;
const DEFAULT_SITEMAP_PREWARM_TIMEOUT_MS = 20_000;
const DEFAULT_SITEMAP_PREWARM_MAX_PATHS = 24;
const DEFAULT_SITEMAP_PREWARM_TIME_BUDGET_MS = 8_000;
const DEFAULT_SITEMAP_FULL_REFRESH_HOUR_UTC = 3;
const SITEMAP_PREWARM_CONCURRENCY = 4;
const DEFAULT_MISSING_STATE_SCAN_HOUR_UTC = 3;
const DEFAULT_MISSING_STATE_SCAN_LIMIT = 500;

interface RecommendPrecomputeCandidate {
  id: string;
  visibility: string;
  github_hidden_visibility: string | null;
  slug: string;
  repo_owner: string | null;
  categories_json: string | null;
  tags_json: string | null;
  tier: string;
  trending_score: number;
  last_accessed_at: number | null;
  dirty: number | null;
  next_update_at: number | null;
  precomputed_at: number | null;
  algo_version: string | null;
}

interface SearchPrecomputeCandidate {
  id: string;
  visibility: string;
  name: string;
  slug: string;
  repo_owner: string | null;
  repo_name: string | null;
  description: string | null;
  categories_json: string | null;
  tags_json: string | null;
  tier: string;
  stars: number;
  trending_score: number | null;
  download_count_30d: number | null;
  download_count_90d: number | null;
  access_count_30d: number | null;
  last_commit_at: number | null;
  updated_at: number | null;
  dirty: number | null;
  next_update_at: number | null;
  precomputed_at: number | null;
  algo_version: string | null;
}

interface SitemapRefreshResult {
  status: 'refreshed' | 'disabled' | 'failed';
  paths: string[];
  changedPaths: string[];
}

function isRecommendPrecomputeEnabled(env: SearchPrecomputeEnv): boolean {
  return (env.RECOMMEND_PRECOMPUTE_ENABLED || '1').trim() !== '0';
}

function getRecommendPrecomputeMaxPerRun(env: SearchPrecomputeEnv): number {
  const parsed = Number.parseInt(env.RECOMMEND_PRECOMPUTE_MAX_PER_RUN || '', 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_RECOMMEND_PRECOMPUTE_MAX_PER_RUN;
  return Math.min(parsed, 2000);
}

function getRecommendPrecomputeTimeBudgetMs(env: SearchPrecomputeEnv): number {
  const parsed = Number.parseInt(env.RECOMMEND_PRECOMPUTE_TIME_BUDGET_MS || '', 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_RECOMMEND_PRECOMPUTE_TIME_BUDGET_MS;
  return Math.min(parsed, 120_000);
}

function getRecommendPrecomputeRequestTimeoutMs(env: SearchPrecomputeEnv): number {
  const parsed = Number.parseInt(env.RECOMMEND_PRECOMPUTE_REQUEST_TIMEOUT_MS || '', 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_RECOMMEND_PRECOMPUTE_REQUEST_TIMEOUT_MS;
  return Math.min(Math.max(parsed, 300), 10_000);
}

function getAppOrigin(env: SearchPrecomputeEnv): string | null {
  const origin = (env.APP_ORIGIN || '').trim();
  if (!origin) return null;
  return origin.replace(/\/+$/, '');
}

function getSitemapPrewarmMaxPaths(env: SearchPrecomputeEnv): number {
  const parsed = Number.parseInt(env.SITEMAP_PREWARM_MAX_PATHS || '', 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_SITEMAP_PREWARM_MAX_PATHS;
  return Math.min(parsed, 100);
}

function getSitemapPrewarmTimeBudgetMs(env: SearchPrecomputeEnv): number {
  const parsed = Number.parseInt(env.SITEMAP_PREWARM_TIME_BUDGET_MS || '', 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_SITEMAP_PREWARM_TIME_BUDGET_MS;
  return Math.min(parsed, 30_000);
}

function buildRecommendRefreshUrl(appOrigin: string, slug: string): string | null {
  const parts = slug.split('/').filter(Boolean);
  if (parts.length < 2) return null;
  const [owner, ...nameParts] = parts;
  const encodedOwner = encodeURIComponent(owner);
  const encodedName = nameParts.map((part) => encodeURIComponent(part)).join('/');
  return `${appOrigin}/api/skills/${encodedOwner}/${encodedName}/recommend?refresh=1`;
}


/** Walk missing state with a bounded cursor; successful rows advance, failures do not. */
export async function seedMissingPrecomputeState(env: SearchPrecomputeEnv, kind: 'search' | 'recommend', scanLimit: number, writeLimit: number, now: number): Promise<void> {
  const key = `maintenance/precompute-missing-v2-${kind}.json`;
  const object = await env.R2.get(key);
  const state = object ? await object.json<{ cursor: number; nextRunAt: number }>() : null;
  if (state && state.nextRunAt > now) return;
  const cursor = state?.cursor && Number.isSafeInteger(state.cursor) ? state.cursor : Number.MAX_SAFE_INTEGER;
  const table = kind === 'search' ? 'skill_search_state' : 'skill_recommend_state';
  const rows = await env.DB.prepare(`WITH candidates AS MATERIALIZED (
    SELECT rowid, id, visibility, tier, last_accessed_at FROM skills WHERE rowid < ? ORDER BY rowid DESC LIMIT ?
  ) SELECT c.rowid, c.id, c.visibility, c.tier, c.last_accessed_at, state.skill_id AS existing
    FROM candidates c LEFT JOIN ${table} state ON state.skill_id = c.id ORDER BY c.rowid DESC`)
    .bind(cursor, Math.max(1, Math.min(2000, scanLimit))).all<{ rowid: number; id: string; visibility: string; tier: string; last_accessed_at: number; existing: string | null }>();
  const statements: D1PreparedStatement[] = [];
  let nextCursor = rows.results.length ? cursor : 0;
  for (const row of rows.results) {
    nextCursor = row.rowid;
    const eligible = row.visibility === 'public' && row.tier !== 'archived'
      && (kind === 'search' || row.tier === 'hot' || row.tier === 'warm'
        || (row.tier === 'cool' && row.last_accessed_at >= now - RECOMMEND_PRECOMPUTE_COOL_RECENT_ACCESS_WINDOW_MS));
    if (eligible && !row.existing) statements.push(env.DB.prepare(`INSERT INTO ${table} (skill_id, dirty, next_update_at)
      VALUES (?, 1, ?) ON CONFLICT(skill_id) DO NOTHING`).bind(row.id, now));
    if (statements.length >= writeLimit) break;
  }
  for (let i = 0; i < statements.length; i += 50) await env.DB.batch(statements.slice(i, i + 50));
  await env.R2.put(key, JSON.stringify({ cursor: nextCursor, nextRunAt: now + 86400000 }), { httpMetadata: { contentType: 'application/json' } });
}

export async function processRecommendPrecomputeBatch(
  env: SearchPrecomputeEnv
): Promise<{ attempted: number; succeeded: number; failed: number; skipped: number }> {
  if (!isRecommendPrecomputeEnabled(env)) {
    return { attempted: 0, succeeded: 0, failed: 0, skipped: 0 };
  }

  const useInProcessCompute = Boolean(env.DB && env.R2);
  const appOrigin = useInProcessCompute ? null : getAppOrigin(env);
  if (!useInProcessCompute && !appOrigin) {
    console.warn('Recommend precompute enabled but neither R2 nor APP_ORIGIN is configured');
    return { attempted: 0, succeeded: 0, failed: 0, skipped: 0 };
  }

  const now = Date.now();
  const algoVersion = normalizeRecommendAlgoVersion(env.RECOMMEND_ALGO_VERSION);
  const limit = getRecommendPrecomputeMaxPerRun(env);
  const timeBudgetMs = getRecommendPrecomputeTimeBudgetMs(env);
  const requestTimeoutMs = getRecommendPrecomputeRequestTimeoutMs(env);
  const recommendMissingScanHour = parseMissingStateScanHour(env.RECOMMEND_MISSING_STATE_SCAN_HOUR_UTC);
  const recommendMissingScanLimit = parseMissingStateScanLimit(env.RECOMMEND_MISSING_STATE_SCAN_LIMIT);
  const recommendRecentCoolAccessAfter = now - RECOMMEND_PRECOMPUTE_COOL_RECENT_ACCESS_WINDOW_MS;
  const includeRecommendMissingStateScan = shouldRunMissingStateScan(now, recommendMissingScanHour);

  let candidatesResult;
  try {
    // Avoid version-mismatch inequality scans here: `algo_version != ?` forces a
    // full scan of the state table in SQLite/D1. Dirty/null/due state still
    // drives background refresh, and recommend requests can backfill on access.
    if (includeRecommendMissingStateScan && env.R2) {
      await seedMissingPrecomputeState(env, 'recommend', recommendMissingScanLimit, limit, now);
    }

    candidatesResult = await env.DB.prepare(`
      WITH state_candidates AS MATERIALIZED (
        SELECT skill_id FROM (
          SELECT skill_id FROM skill_recommend_state INDEXED BY skill_recommend_state_due_idx
          WHERE next_update_at <= ? ORDER BY next_update_at, skill_id LIMIT ${limit}
        )
        UNION
        SELECT skill_id FROM (
          SELECT skill_id FROM skill_recommend_state INDEXED BY skill_recommend_state_dirty_due_idx
          WHERE next_update_at IS NULL AND dirty = 1
          ORDER BY skill_id LIMIT ${limit}
        )
      ),
      ranked_candidates AS MATERIALIZED (
        SELECT
          s.id,
          s.visibility,
          s.github_hidden_visibility,
          s.slug,
          s.repo_owner,
          s.tier,
          s.trending_score,
          s.last_accessed_at,
          rs.dirty,
          rs.next_update_at,
          rs.precomputed_at,
          rs.algo_version
        FROM state_candidates c
        JOIN skills s ON s.id = c.skill_id
        LEFT JOIN skill_recommend_state rs ON rs.skill_id = s.id
        ORDER BY
          COALESCE(rs.dirty, 1) DESC,
          CASE s.tier
            WHEN 'hot' THEN 0
            WHEN 'warm' THEN 1
            WHEN 'cool' THEN 2
            WHEN 'cold' THEN 3
            ELSE 4
          END ASC,
          s.trending_score DESC,
          CASE WHEN s.last_accessed_at IS NULL THEN 1 ELSE 0 END ASC,
          s.last_accessed_at DESC,
          COALESCE(rs.next_update_at, 0) ASC
        LIMIT ?
      )
      SELECT
        rc.*,
        (
          SELECT json_group_array(sc.category_slug)
          FROM skill_categories sc
          WHERE sc.skill_id = rc.id
        ) as categories_json,
        (
          SELECT json_group_array(st.tag)
          FROM skill_tags st
          WHERE st.skill_id = rc.id
        ) as tags_json
      FROM ranked_candidates rc
      ORDER BY
        COALESCE(rc.dirty, 1) DESC,
        CASE rc.tier
          WHEN 'hot' THEN 0
          WHEN 'warm' THEN 1
          WHEN 'cool' THEN 2
          WHEN 'cold' THEN 3
          ELSE 4
        END ASC,
        rc.trending_score DESC,
        CASE WHEN rc.last_accessed_at IS NULL THEN 1 ELSE 0 END ASC,
        rc.last_accessed_at DESC,
        COALESCE(rc.next_update_at, 0) ASC
    `)
      .bind(now, limit)
      .all<RecommendPrecomputeCandidate>();
  } catch (err) {
    console.warn('Recommend precompute query failed (migration may not be applied yet):', err);
    return { attempted: 0, succeeded: 0, failed: 0, skipped: 0 };
  }

  const candidates = candidatesResult.results || [];
  if (candidates.length === 0) {
    return { attempted: 0, succeeded: 0, failed: 0, skipped: 0 };
  }

  let attempted = 0;
  let succeeded = 0;
  let failed = 0;
  let skipped = 0;
  const startedAt = Date.now();
  const eligibleCandidates: RecommendPrecomputeCandidate[] = [];
  const skippedStatements: D1PreparedStatement[] = [];

  for (const candidate of candidates) {
    const isEligible = candidate.visibility === 'public'
      && candidate.github_hidden_visibility == null
      && (
        candidate.tier === 'hot'
        || candidate.tier === 'warm'
        || (candidate.tier === 'cool' && (candidate.last_accessed_at ?? 0) >= recommendRecentCoolAccessAfter)
      );
    if (!isEligible) {
      skippedStatements.push(
        env.DB.prepare('UPDATE skill_recommend_state SET dirty = 0, next_update_at = ? WHERE skill_id = ?')
          .bind(now + 7 * 86400000, candidate.id)
      );
      skipped += 1;
      continue;
    }
    eligibleCandidates.push(candidate);
  }

  for (let i = 0; i < skippedStatements.length; i += STATE_WRITE_BATCH_SIZE) {
    await env.DB.batch(skippedStatements.slice(i, i + STATE_WRITE_BATCH_SIZE));
  }

  if (eligibleCandidates.length === 0) {
    return { attempted, succeeded, failed, skipped };
  }

  if (useInProcessCompute) {
    const categoryCountsCache = new Map<string, number>();
    const licenseRevision = await getLicenseDiscoveryRevision(env.DB).catch(() => undefined);
    const recommendEnv = licenseRevision !== undefined ? { DB: env.DB, licenseRevision } : { DB: env.DB };
    const publicCache = licenseRevision !== undefined ? { revision: licenseRevision } : undefined;
    let nextIndex = 0;
    const workerCount = Math.min(RECOMMEND_PRECOMPUTE_CONCURRENCY, eligibleCandidates.length);

    await Promise.all(Array.from({ length: workerCount }, async () => {
      while (nextIndex < eligibleCandidates.length) {
        if (Date.now() - startedAt >= timeBudgetMs) {
          break;
        }
        const currentIndex = nextIndex;
        nextIndex += 1;
        const candidate = eligibleCandidates[currentIndex];
        if (!candidate) break;

        attempted += 1;
        try {
          const categories = parseJsonStringArray(candidate.categories_json);
          const tags = parseJsonStringArray(candidate.tags_json);
          const recommendSkills = await getRecommendedSkills(
            recommendEnv,
            candidate.id,
            categories,
            candidate.repo_owner || '',
            RECOMMEND_PRECOMPUTE_CANDIDATE_LIMIT,
            undefined,
            false,
            tags,
            publicCache,
            categoryCountsCache
          );
          const computedAt = Date.now();
          const payload = buildRecommendPrecomputedPayload({
            skillId: candidate.id,
            algoVersion,
            computedAt,
            recommendSkills,
          });
          await writeRecommendPrecomputedPayload(env.R2, payload);
          await upsertRecommendStateSuccess(env.DB, {
            skillId: candidate.id,
            tier: candidate.tier,
            algoVersion,
            now: computedAt,
          });
          await invalidateCache(buildRecommendPrecomputedCacheKey(candidate.id, algoVersion)).catch(() => undefined);
          succeeded += 1;
        } catch (err) {
          failed += 1;
          try {
            await upsertRecommendStateFailure(env.DB, { skillId: candidate.id });
          } catch (stateErr) {
            console.warn(`Failed to record recommend precompute failure for ${candidate.slug}:`, stateErr);
          }
          console.warn(`Recommend precompute error for ${candidate.slug}:`, err);
        }
      }
    }));

    if (nextIndex < eligibleCandidates.length) {
      skipped += eligibleCandidates.length - nextIndex;
    }

    return { attempted, succeeded, failed, skipped };
  }

  for (const candidate of eligibleCandidates) {
    if (Date.now() - startedAt >= timeBudgetMs) {
      break;
    }

    const refreshUrl = buildRecommendRefreshUrl(appOrigin!, candidate.slug);
    if (!refreshUrl) {
      skipped++;
      continue;
    }

    attempted++;

    try {
      const headers: HeadersInit = {};
      if (env.WORKER_SECRET) {
        headers.Authorization = `Bearer ${env.WORKER_SECRET}`;
      }

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), requestTimeoutMs);
      let response: Response;
      try {
        response = await fetch(refreshUrl, { method: 'GET', headers, signal: controller.signal });
      } finally {
        clearTimeout(timeout);
      }
      if (!response.ok) {
        failed++;
        await upsertRecommendStateFailure(env.DB, { skillId: candidate.id });
        const body = await response.text();
        console.warn(`Recommend precompute refresh failed for ${candidate.slug}: ${response.status} ${body.slice(0, 200)}`);
        continue;
      }

      succeeded++;
    } catch (err) {
      failed++;
      await upsertRecommendStateFailure(env.DB, { skillId: candidate.id });
      console.warn(`Recommend precompute request error for ${candidate.slug}:`, err);
    }
  }

  return { attempted, succeeded, failed, skipped };
}

function isSearchPrecomputeEnabled(env: SearchPrecomputeEnv): boolean {
  return (env.SEARCH_PRECOMPUTE_ENABLED || '1').trim() !== '0';
}

function getSearchPrecomputeMaxPerRun(env: SearchPrecomputeEnv): number {
  const parsed = Number.parseInt(env.SEARCH_PRECOMPUTE_MAX_PER_RUN || '', 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_SEARCH_PRECOMPUTE_MAX_PER_RUN;
  return Math.min(parsed, 5000);
}

function getSearchPrecomputeTimeBudgetMs(env: SearchPrecomputeEnv): number {
  const parsed = Number.parseInt(env.SEARCH_PRECOMPUTE_TIME_BUDGET_MS || '', 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_SEARCH_PRECOMPUTE_TIME_BUDGET_MS;
  return Math.min(parsed, 120_000);
}

function parseMissingStateScanHour(raw: string | undefined): number {
  const parsed = Number.parseInt(raw || '', 10);
  if (!Number.isFinite(parsed)) return DEFAULT_MISSING_STATE_SCAN_HOUR_UTC;
  return Math.min(23, Math.max(0, parsed));
}

function parseMissingStateScanLimit(raw: string | undefined): number {
  const parsed = Number.parseInt(raw || '', 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_MISSING_STATE_SCAN_LIMIT;
  return Math.min(parsed, 2000);
}

function isSitemapRefreshEnabled(env: SearchPrecomputeEnv): boolean {
  return (env.SITEMAP_REFRESH_ENABLED || '1').trim() !== '0';
}

function getSitemapFullRefreshHourUtc(env: SearchPrecomputeEnv): number {
  const parsed = Number.parseInt(env.SITEMAP_FULL_REFRESH_HOUR_UTC || '', 10);
  if (!Number.isFinite(parsed)) return DEFAULT_SITEMAP_FULL_REFRESH_HOUR_UTC;
  return Math.min(23, Math.max(0, parsed));
}

function normalizeSitemapPaths(paths: unknown): string[] {
  if (!Array.isArray(paths)) {
    return [];
  }

  return Array.from(new Set(
    paths.filter((path): path is string => typeof path === 'string' && /^\/[^\s]*$/.test(path))
  ));
}

export async function refreshSitemaps(env: SearchPrecomputeEnv): Promise<SitemapRefreshResult> {
  if (!isSitemapRefreshEnabled(env)) {
    return { status: 'disabled', paths: [], changedPaths: [] };
  }

  if (!env.R2) {
    console.warn('Sitemap refresh enabled but R2 is not configured');
    return { status: 'failed', paths: [], changedPaths: [] };
  }

  try {
    const shouldRunFullRefresh = await shouldRunSitemapFullRefresh(env.R2, {
      scheduledHourUtc: getSitemapFullRefreshHourUtc(env),
    });
    const payload = shouldRunFullRefresh
      ? await refreshAllSitemapSnapshots({ db: env.DB, r2: env.R2 })
      : await refreshPrioritySitemapSnapshots({ db: env.DB, r2: env.R2 });
    const paths = normalizeSitemapPaths(payload.paths);
    const changedPaths = Array.isArray(payload.changedPaths)
      ? normalizeSitemapPaths(payload.changedPaths)
      : paths;
    return {
      status: 'refreshed',
      paths,
      changedPaths,
    };
  } catch (err) {
    console.warn('Sitemap refresh error:', err);
    return { status: 'failed', paths: [], changedPaths: [] };
  }
}

export async function prewarmSitemapRoutes(
  env: SearchPrecomputeEnv,
  paths: string[]
): Promise<{ attempted: number; succeeded: number; failed: number }> {
  const appOrigin = getAppOrigin(env);
  if (!appOrigin) {
    return { attempted: 0, succeeded: 0, failed: 0 };
  }

  const sitemapPaths = normalizeSitemapPaths(paths).slice(0, getSitemapPrewarmMaxPaths(env));
  if (sitemapPaths.length === 0) {
    return { attempted: 0, succeeded: 0, failed: 0 };
  }

  const timeBudgetMs = getSitemapPrewarmTimeBudgetMs(env);
  const startedAt = Date.now();
  const deadline = startedAt + timeBudgetMs;
  let attempted = 0;
  let succeeded = 0;
  let failed = 0;

  for (let index = 0; index < sitemapPaths.length; index += SITEMAP_PREWARM_CONCURRENCY) {
    if (Date.now() - startedAt >= timeBudgetMs) break;
    const batch = sitemapPaths.slice(index, index + SITEMAP_PREWARM_CONCURRENCY);

    await Promise.all(batch.map(async (path) => {
      const remainingMs = Math.max(1, deadline - Date.now());
      const requestTimeoutMs = Math.min(DEFAULT_SITEMAP_PREWARM_TIMEOUT_MS, remainingMs);
      attempted += 1;

      // Force a revalidation so the public HTTP cache sees the fresh snapshot as soon as it lands.
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), requestTimeoutMs);

      try {
        const response = await fetch(`${appOrigin}${path}`, {
          method: 'GET',
          headers: {
            'Cache-Control': 'no-cache',
            Pragma: 'no-cache',
            'User-Agent': 'SkillsCat-Sitemap-Prewarm/1.0',
            'X-Sitemap-Prewarm': '1',
          },
          signal: controller.signal,
        });

        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`);
        }

        await response.arrayBuffer();
        succeeded += 1;
      } catch (error) {
        failed += 1;
        console.warn(`Sitemap prewarm failed for ${path}:`, error);
      } finally {
        clearTimeout(timeout);
      }
    }));
  }

  return { attempted, succeeded, failed };
}

function shouldRunMissingStateScan(now: number, hourUtc: number): boolean {
  return new Date(now).getUTCHours() === hourUtc;
}

const tablePresenceCache = new WeakMap<D1Database, Map<string, boolean>>();

async function hasTable(db: D1Database, tableName: string): Promise<boolean> {
  let perDb = tablePresenceCache.get(db);
  if (perDb?.has(tableName)) {
    return perDb.get(tableName)!;
  }
  const row = await db.prepare(`
    SELECT 1 as has_table
    FROM sqlite_master
    WHERE type = 'table' AND name = ?
    LIMIT 1
  `)
    .bind(tableName)
    .first<{ has_table: number }>();
  const exists = Boolean(row);
  if (!perDb) {
    perDb = new Map<string, boolean>();
    tablePresenceCache.set(db, perDb);
  }
  perDb.set(tableName, exists);
  return exists;
}

function parseJsonStringArray(value: string | null | undefined): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string' && item.length > 0);
  } catch {
    return [];
  }
}

export async function processSearchPrecomputeBatch(
  env: SearchPrecomputeEnv
): Promise<{ attempted: number; succeeded: number; failed: number; skipped: number }> {
  if (!isSearchPrecomputeEnabled(env)) {
    return { attempted: 0, succeeded: 0, failed: 0, skipped: 0 };
  }

  const now = Date.now();
  const algoVersion = normalizeSearchAlgoVersion(env.SEARCH_PRECOMPUTE_ALGO_VERSION);
  const limit = getSearchPrecomputeMaxPerRun(env);
  const timeBudgetMs = getSearchPrecomputeTimeBudgetMs(env);
  const searchMissingScanHour = parseMissingStateScanHour(env.SEARCH_MISSING_STATE_SCAN_HOUR_UTC);
  const searchMissingScanLimit = parseMissingStateScanLimit(env.SEARCH_MISSING_STATE_SCAN_LIMIT);
  const includeSearchMissingStateScan = shouldRunMissingStateScan(now, searchMissingScanHour);
  const searchTermsEnabled = await hasTable(env.DB, 'skill_search_terms').catch(() => false);
  const searchPrefixesEnabled = await hasTable(env.DB, 'skill_search_prefixes').catch(() => false);
  if (!searchTermsEnabled) {
    console.warn('Search precompute term index table missing; quality score precompute will continue without terms');
  }
  if (!searchPrefixesEnabled) {
    console.warn('Search precompute prefix index table missing; suggestion precompute will continue without prefixes');
  }

  let candidatesResult;
  try {
    if (includeSearchMissingStateScan && env.R2) {
      await seedMissingPrecomputeState(env, 'search', searchMissingScanLimit, limit, now);
    }

    // Note: Skills stamped with `${algoVersion}:<fnv1a64Hex>` set dirty = 0 and
    // next_update_at > now, so they are never re-selected as algo mismatches.
    candidatesResult = await env.DB.prepare(`
      WITH state_candidates AS MATERIALIZED (
        SELECT skill_id FROM (
          SELECT skill_id FROM skill_search_state INDEXED BY skill_search_state_due_idx
          WHERE next_update_at <= ? ORDER BY next_update_at, skill_id LIMIT ${limit}
        )
        UNION
        SELECT skill_id FROM (
          SELECT skill_id FROM skill_search_state INDEXED BY skill_search_state_dirty_due_idx
          WHERE next_update_at IS NULL AND dirty = 1
          ORDER BY skill_id LIMIT ${limit}
        )
      ),
      ranked_candidates AS MATERIALIZED (
        SELECT
          s.id,
          s.visibility,
          s.name,
          s.slug,
          s.repo_owner,
          s.repo_name,
          s.description,
          s.tier,
          s.stars,
          s.trending_score,
          s.download_count_30d,
          s.download_count_90d,
          s.access_count_30d,
          s.last_commit_at,
          s.updated_at,
          ss.dirty,
          ss.next_update_at,
          ss.precomputed_at,
          ss.algo_version
        FROM state_candidates c
        JOIN skills s ON s.id = c.skill_id
        LEFT JOIN skill_search_state ss ON ss.skill_id = s.id
        ORDER BY
          COALESCE(ss.dirty, 1) DESC,
          CASE s.tier
            WHEN 'hot' THEN 0
            WHEN 'warm' THEN 1
            WHEN 'cool' THEN 2
            WHEN 'cold' THEN 3
            ELSE 4
          END ASC,
          s.trending_score DESC,
          COALESCE(ss.next_update_at, 0) ASC
        LIMIT ?
      )
      SELECT
        rc.*,
        (
          SELECT json_group_array(sc.category_slug)
          FROM skill_categories sc
          WHERE sc.skill_id = rc.id
        ) as categories_json,
        (
          SELECT json_group_array(st.tag)
          FROM skill_tags st
          WHERE st.skill_id = rc.id
        ) as tags_json
      FROM ranked_candidates rc
      ORDER BY
        COALESCE(rc.dirty, 1) DESC,
        CASE rc.tier
          WHEN 'hot' THEN 0
          WHEN 'warm' THEN 1
          WHEN 'cool' THEN 2
          WHEN 'cold' THEN 3
          ELSE 4
        END ASC,
        rc.trending_score DESC,
        COALESCE(rc.next_update_at, 0) ASC
    `)
      .bind(now, limit)
      .all<SearchPrecomputeCandidate>();
  } catch (err) {
    console.warn('Search precompute query failed (migration may not be applied yet):', err);
    return { attempted: 0, succeeded: 0, failed: 0, skipped: 0 };
  }

  const candidates = candidatesResult.results || [];
  if (candidates.length === 0) {
    return { attempted: 0, succeeded: 0, failed: 0, skipped: 0 };
  }

  let attempted = 0;
  let succeeded = 0;
  let failed = 0;
  let skipped = 0;
  const startedAt = Date.now();
  const pendingSkippedStatements: D1PreparedStatement[] = [];
  const pendingScoreOnlyUpdates: Array<{ skillId: string; statement: D1PreparedStatement }> = [];

  const flushSkippedUpdates = async (): Promise<void> => {
    if (pendingSkippedStatements.length === 0) return;
    const chunk = pendingSkippedStatements.splice(0, pendingSkippedStatements.length);
    await env.DB.batch(chunk);
  };

  const flushScoreOnlyUpdates = async (): Promise<void> => {
    if (pendingScoreOnlyUpdates.length === 0) return;
    const chunk = pendingScoreOnlyUpdates.splice(0, pendingScoreOnlyUpdates.length);
    try {
      await env.DB.batch(chunk.map((item) => item.statement));
      succeeded += chunk.length;
    } catch (batchErr) {
      console.warn('Search precompute score-only batch failed; retrying individually:', batchErr);
      for (const item of chunk) {
        try {
          await item.statement.run();
          succeeded += 1;
        } catch (err) {
          failed += 1;
          console.warn(`Search precompute failed for skill ${item.skillId}:`, err);
          try {
            await upsertSearchStateFailure(env.DB, { skillId: item.skillId, now });
          } catch (stateErr) {
            console.warn(`Failed to record search precompute failure for ${item.skillId}:`, stateErr);
          }
        }
      }
    }
  };

  for (let i = 0; i < candidates.length; i++) {
    if (Date.now() - startedAt >= timeBudgetMs) {
      skipped += candidates.length - i;
      break;
    }

    const candidate = candidates[i];
    if (!candidate.id) {
      skipped++;
      continue;
    }

    if (candidate.visibility !== 'public' || candidate.tier === 'archived') {
      pendingSkippedStatements.push(
        env.DB.prepare('UPDATE skill_search_state SET dirty = 0, next_update_at = ? WHERE skill_id = ?')
          .bind(now + 7 * 86400000, candidate.id)
      );
      if (pendingSkippedStatements.length >= STATE_WRITE_BATCH_SIZE) {
        await flushSkippedUpdates();
      }
      skipped++;
      continue;
    }
    attempted++;

    try {
      const score = computeSearchScore({
        stars: candidate.stars,
        trendingScore: candidate.trending_score,
        downloadCount30d: candidate.download_count_30d,
        downloadCount90d: candidate.download_count_90d,
        accessCount30d: candidate.access_count_30d,
        lastCommitAt: candidate.last_commit_at,
        updatedAt: candidate.updated_at,
        tier: candidate.tier,
      }, now);

      const fullIndexesEnabled = searchTermsEnabled && searchPrefixesEnabled;
      const docVersion = buildSearchDocumentVersion(algoVersion, {
        name: candidate.name,
        slug: candidate.slug,
        repoOwner: candidate.repo_owner,
        repoName: candidate.repo_name,
        description: candidate.description,
        categoriesJson: candidate.categories_json,
        tagsJson: candidate.tags_json,
      });

      if (fullIndexesEnabled && candidate.algo_version === docVersion) {
        pendingScoreOnlyUpdates.push({
          skillId: candidate.id,
          statement: buildUpsertSearchStateSuccessStatement(env.DB, {
            skillId: candidate.id,
            tier: candidate.tier,
            algoVersion: docVersion,
            score,
            now,
          }),
        });
        if (pendingScoreOnlyUpdates.length >= STATE_WRITE_BATCH_SIZE) {
          await flushScoreOnlyUpdates();
        }
        continue;
      }

      if (!searchTermsEnabled && !searchPrefixesEnabled) {
        pendingScoreOnlyUpdates.push({
          skillId: candidate.id,
          statement: buildUpsertSearchStateSuccessStatement(env.DB, {
            skillId: candidate.id,
            tier: candidate.tier,
            algoVersion,
            score,
            now,
          }),
        });
        if (pendingScoreOnlyUpdates.length >= STATE_WRITE_BATCH_SIZE) {
          await flushScoreOnlyUpdates();
        }
        continue;
      }

      const categories = parseJsonStringArray(candidate.categories_json);
      const tags = parseJsonStringArray(candidate.tags_json);
      const doc = {
        name: candidate.name,
        slug: candidate.slug,
        repoOwner: candidate.repo_owner,
        repoName: candidate.repo_name,
        description: candidate.description,
        categories,
        tags,
      };

      const statements: D1PreparedStatement[] = [];
      if (fullIndexesEnabled) {
        const { terms, prefixes } = buildSearchTermAndPrefixEntries(doc);
        statements.push(
          ...buildReplaceSearchTermsStatements(env.DB, { skillId: candidate.id, terms, now }),
          ...buildReplaceSearchPrefixesStatements(env.DB, { skillId: candidate.id, prefixes, now }),
          buildUpsertSearchStateSuccessStatement(env.DB, {
            skillId: candidate.id,
            tier: candidate.tier,
            algoVersion: docVersion,
            score,
            now,
          })
        );
      } else {
        if (searchTermsEnabled) {
          const terms = buildSearchTermEntries(doc);
          statements.push(...buildReplaceSearchTermsStatements(env.DB, { skillId: candidate.id, terms, now }));
        }
        if (searchPrefixesEnabled) {
          const { prefixes } = buildSearchTermAndPrefixEntries(doc);
          statements.push(...buildReplaceSearchPrefixesStatements(env.DB, { skillId: candidate.id, prefixes, now }));
        }
        statements.push(
          buildUpsertSearchStateSuccessStatement(env.DB, {
            skillId: candidate.id,
            tier: candidate.tier,
            algoVersion,
            score,
            now,
          })
        );
      }

      await env.DB.batch(statements);
      succeeded++;
    } catch (err) {
      failed++;
      console.warn(`Search precompute failed for skill ${candidate.id}:`, err);
      try {
        await upsertSearchStateFailure(env.DB, { skillId: candidate.id, now });
      } catch (stateErr) {
        console.warn(`Failed to record search precompute failure for ${candidate.id}:`, stateErr);
      }
    }
  }

  await flushSkippedUpdates();
  await flushScoreOnlyUpdates();

  return { attempted, succeeded, failed, skipped };
}

export default {
  async scheduled(
    _controller: ScheduledController,
    env: SearchPrecomputeEnv,
    _ctx: ExecutionContext
  ): Promise<void> {
    console.log('Search/Recommend precompute worker triggered at:', new Date().toISOString());

    const sitemapRefreshResult = await refreshSitemaps(env);
    if (sitemapRefreshResult.status === 'refreshed') {
      console.log('Sitemap refresh completed');

      const sitemapPrewarm = await prewarmSitemapRoutes(env, sitemapRefreshResult.changedPaths);
      if (sitemapPrewarm.attempted > 0) {
        console.log(`Sitemap prewarm: attempted=${sitemapPrewarm.attempted}, succeeded=${sitemapPrewarm.succeeded}, failed=${sitemapPrewarm.failed}`);
      }
    } else if (sitemapRefreshResult.status === 'failed') {
      console.warn('Sitemap refresh failed; continuing search/recommend precompute');
    }

    const search = await processSearchPrecomputeBatch(env);
    if (search.attempted > 0 || search.skipped > 0) {
      console.log(`Search precompute: attempted=${search.attempted}, succeeded=${search.succeeded}, failed=${search.failed}, skipped=${search.skipped}`);
    }

    const recommend = await processRecommendPrecomputeBatch(env);
    if (recommend.attempted > 0 || recommend.skipped > 0) {
      console.log(`Recommend precompute: attempted=${recommend.attempted}, succeeded=${recommend.succeeded}, failed=${recommend.failed}, skipped=${recommend.skipped}`);
    }

  },
};
