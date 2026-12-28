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
import { D1_RETRY_AFTER_SECONDS, isD1Overloaded } from '../src/lib/server/db/shared/overload';
import { invalidateCache } from '../src/lib/server/cache';
import { getLicenseDiscoveryRevision } from '../src/lib/server/cache/license-discovery';
import { getRecommendedSkills } from '../src/lib/server/db/business/recommend';
import { buildRecentActivitySortSql, buildTopRatedSortScoreSql } from '../src/lib/server/ranking';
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
  buildSearchRetirementBatch,
  buildSearchWriteBatch,
  INDEXABLE_SEARCH_SKILL,
  type SearchWrite,
  buildSearchDocumentVersion,
  buildSearchTermAndPrefixEntries,
  computeSearchScore,
  normalizeSearchAlgoVersion,
  recordSearchWriteFailure,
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
const DEFAULT_SEARCH_PRECOMPUTE_TIME_BUDGET_MS = 60_000;
const STATE_WRITE_BATCH_SIZE = 50;
// Cap the number of documents, not just statements. Each may contain
// up to 96 terms and 160 prefixes, all in the same short D1 transaction.
const SEARCH_DOCUMENT_BATCH_SIZE = 12;
// Flush after crossing this threshold. The last document contributes at
// most 256 entries. Keep transactions small even for long descriptions.
const SEARCH_INDEX_ENTRY_THRESHOLD = 320;

function pause(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}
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
  indexable: number;
  revision: number;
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
  algo_version: string | null;
  missing_entries: number;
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


// A saved fingerprint does not guarantee both posting tables survived.
// Probe by skill ID, stopping at the first entry in each table.
function missingSearchEntries(id: 'c.id' | 'ss.skill_id') {
  return `(NOT EXISTS (SELECT 1 FROM skill_search_terms WHERE skill_id = ${id})
    OR NOT EXISTS (SELECT 1 FROM skill_search_prefixes WHERE skill_id = ${id}))`;
}

function expectsSearchEntries(slug: string) {
  // Single-character words can intentionally produce an empty index.
  return /[\p{L}\p{N}]{2}/u.test(slug);
}

/** Walk one bounded slice per UTC day. Only advance after D1 commits. */
export async function seedMissingPrecomputeState(
  env: SearchPrecomputeEnv, kind: 'search' | 'recommend', scanLimit: number, writeLimit: number, now: number
): Promise<void> {
  const key = `maintenance/precompute-missing-v2-${kind}.json`;
  const object = await env.R2.get(key);
  const state = object ? await object.json<{ cursor: number; nextRunAt: number }>() : null;
  const day = 86_400_000;
  const nextRunAt = (Math.floor(now / day) + 1) * day;
  // Existing markers were set to the exact completion time plus 24 hours.
  // A slightly earlier cron the following day must not miss its only window.
  if (state && state.nextRunAt >= nextRunAt) return;
  const cursor = state?.cursor && Number.isSafeInteger(state.cursor) ? state.cursor : Number.MAX_SAFE_INTEGER;
  const table = kind === 'search' ? 'skill_search_state' : 'skill_recommend_state';
  const limit = Math.max(1, Math.min(2000, scanLimit));
  const eligible = kind === 'search' ? INDEXABLE_SEARCH_SKILL : `${INDEXABLE_SEARCH_SKILL}
    AND (s.tier IN ('hot', 'warm') OR (s.tier = 'cool' AND s.last_accessed_at >= ?))`;
  const accessParams = kind === 'search' ? [] : [now - RECOMMEND_PRECOMPUTE_COOL_RECENT_ACCESS_WINDOW_MS];
  // Probe at most two indexed rows per previously computed document. Keep this
  // off the hourly metrics path and never bypass a failed document's backoff.
  const needsRepair = kind === 'search' ? `CASE
    WHEN c.eligible AND state.precomputed_at IS NOT NULL AND state.fail_count = 0 THEN
      ${missingSearchEntries('c.id')}
    ELSE 0 END` : '0';
  const rows = await env.DB.prepare(`
    WITH candidates AS MATERIALIZED (
      SELECT s.rowid AS position, s.id, s.slug, (${eligible}) AS eligible
      FROM skills s WHERE s.rowid < ? ORDER BY s.rowid DESC LIMIT ?
    )
    SELECT c.position, c.id, c.slug, c.eligible, state.updated_at AS revision, ${needsRepair} AS repair
    FROM candidates c LEFT JOIN ${table} state ON state.skill_id = c.id ORDER BY c.position DESC
  `).bind(...accessParams, cursor, limit).all<{
    position: number; id: string; slug: string; eligible: number; revision: number | null; repair: number;
  }>();

  const missing: string[] = [];
  const damaged: Array<[string, number]> = [];
  let nextCursor = 0;
  for (const row of rows.results) {
    if (row.eligible && row.revision === null) missing.push(row.id);
    else if (row.repair && row.revision !== null && expectsSearchEntries(row.slug)) {
      damaged.push([row.id, row.revision]);
    }
    nextCursor = row.position;
    if (missing.length + damaged.length >= writeLimit) break;
  }
  if (rows.results.length < limit && rows.results.at(-1)?.position === nextCursor) nextCursor = 0;
  const statements: D1PreparedStatement[] = [];
  if (missing.length) {
    statements.push(env.DB.prepare(`
      INSERT INTO ${table} (skill_id, dirty, next_update_at, updated_at)
      SELECT s.id, 1, ?, ? FROM json_each(?) ids CROSS JOIN skills s ON s.id = ids.value
      WHERE ${eligible} ON CONFLICT(skill_id) DO NOTHING
    `).bind(now, now, JSON.stringify(missing), ...accessParams));
  }
  if (damaged.length) {
    statements.push(env.DB.prepare(`
      UPDATE skill_search_state
      SET dirty = 1, precomputed_at = NULL, algo_version = NULL,
          next_update_at = ?, updated_at = MAX(updated_at + 1, ?)
      FROM json_each(?) d
      WHERE skill_id = json_extract(d.value, '$[0]') AND updated_at = json_extract(d.value, '$[1]')
        AND fail_count = 0 AND EXISTS (SELECT 1 FROM skills s WHERE s.id = skill_id AND ${INDEXABLE_SEARCH_SKILL})
    `).bind(now, now, JSON.stringify(damaged)));
  }
  if (statements.length) {
    const writes = await env.DB.batch(statements);
    console.log(`${kind} index maintenance: scanned=${rows.results.length}, seeded=${missing.length ? writes[0].meta.changes : 0}, repairQueued=${damaged.length ? writes.at(-1)?.meta.changes : 0}`);
  }
  await env.R2.put(key, JSON.stringify({ cursor: nextCursor, nextRunAt }), {
    httpMetadata: { contentType: 'application/json' },
  });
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
      await seedMissingPrecomputeState(env, 'recommend', recommendMissingScanLimit, limit, now).catch(err => {
        console.error('Recommend index maintenance failed. Continuing pending work.', err);
      });
    }

    const readCandidates = () => env.DB.prepare(`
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
    candidatesResult = await readCandidates().catch(async error => {
      if (!isD1Overloaded(error)) throw error;
      // This is a single scheduled, bounded read, never a user request or a
      // write. Leave the current D1 resource window before a single retry.
      await pause(D1_RETRY_AFTER_SECONDS * 1000 + Math.floor(Math.random() * 1000));
      return readCandidates();
    });
  } catch (err) {
    throw new Error('Recommend precompute query failed', { cause: err });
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

const tablePresenceCache = new WeakMap<D1Database, Set<string>>();

async function hasTable(db: D1Database, tableName: string): Promise<boolean> {
  let perDb = tablePresenceCache.get(db);
  if (!perDb) {
    perDb = new Set<string>();
    tablePresenceCache.set(db, perDb);
  }
  if (perDb.has(tableName)) return true;
  const row = await db.prepare(`
    SELECT 1 as has_table
    FROM sqlite_master
    WHERE type = 'table' AND name = ?
    LIMIT 1
  `)
    .bind(tableName)
    .first<{ has_table: number }>();
  if (row) perDb.add(tableName);
  return Boolean(row);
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

// Older popular skills can fall between the newest arrivals and oldest due
// jobs. Interleave the public lists and recently refreshed hot skills with
// those jobs. Overlapping windows still count only once towards the limit.
const CATALOG_FILTER = `visibility = 'public' AND quality_status = 'eligible'
  AND license_status NOT IN ('restricted', 'unavailable')`;
const PRIORITY_WINDOWS = [
  {
    index: 'skills_catalog_trending_idx',
    filter: CATALOG_FILTER,
    order: 'trending_score DESC, id',
    first: 2, spacing: 6,
  },
  {
    index: 'skills_catalog_top_idx',
    filter: CATALOG_FILTER,
    order: `${buildTopRatedSortScoreSql('stars', 'download_count_90d', 'trending_score')} DESC,
      stars DESC, download_count_90d DESC, download_count_30d DESC, trending_score DESC,
      ${buildRecentActivitySortSql('last_commit_at', 'updated_at')} DESC`,
    first: 4, spacing: 8,
  },
  {
    // Unlike a stable public list, this window rotates at the next trending
    // run. Interleave its missing documents with overdue work before the
    // time cutoff. The same index walk still caps this source at 100 rows.
    index: 'skills_public_tier_due_idx',
    filter: "visibility = 'public' AND tier = 'hot'",
    order: 'next_update_at DESC',
    first: 6, spacing: 2,
  },
] as const;

function priorityWindowsSql(limit: number): string {
  // Limit each ordered index walk before joining, even when
  // almost every entry already has a document or is waiting for a retry.
  return PRIORITY_WINDOWS.map(({ index, filter, order, first, spacing }) => `
    SELECT ss.skill_id, ${first} + ${spacing} *
      (row_number() OVER (ORDER BY ss.next_update_at, ss.skill_id) - 1) AS slot
    FROM (
      SELECT id, tier, github_hidden_visibility, license_status
      FROM skills INDEXED BY ${index}
      WHERE ${filter} ORDER BY ${order} LIMIT ${Math.min(limit, 100)}
    ) listed
    CROSS JOIN skill_search_state ss ON ss.skill_id = listed.id
    WHERE listed.tier <> 'archived' AND listed.github_hidden_visibility IS NULL
      AND listed.license_status NOT IN ('restricted','unavailable')
      AND ss.next_update_at <= ?
      AND CASE
        WHEN ss.precomputed_at IS NULL THEN ss.dirty = 1 AND ss.algo_version IS NULL
        WHEN ss.fail_count = 0 THEN ${missingSearchEntries('ss.skill_id')}
        ELSE 0 END
  `).join(' UNION ALL ');
}

export async function processSearchPrecomputeBatch(
  env: SearchPrecomputeEnv
) {
  const skippedBy = { ineligible: 0, timeBudget: 0, superseded: 0, invalid: 0 };
  const empty = { attempted: 0, succeeded: 0, failed: 0, skipped: 0, skippedBy };
  if (!isSearchPrecomputeEnabled(env)) return empty;

  const now = Date.now();
  const algoVersion = normalizeSearchAlgoVersion(env.SEARCH_PRECOMPUTE_ALGO_VERSION);
  const limit = getSearchPrecomputeMaxPerRun(env);
  const timeBudgetMs = getSearchPrecomputeTimeBudgetMs(env);
  const searchMissingScanHour = parseMissingStateScanHour(env.SEARCH_MISSING_STATE_SCAN_HOUR_UTC);
  const searchMissingScanLimit = parseMissingStateScanLimit(env.SEARCH_MISSING_STATE_SCAN_LIMIT);
  const includeSearchMissingStateScan = shouldRunMissingStateScan(now, searchMissingScanHour);
  // A missing table or a transient schema probe failure must not be
  // recorded as a successful refresh. Leave the pending markers intact.
  const indexes = await Promise.all([
    hasTable(env.DB, 'skill_search_terms'),
    hasTable(env.DB, 'skill_search_prefixes'),
  ]);
  if (!indexes.every(Boolean)) throw new Error('Search index tables missing. Apply the D1 migrations first.');

  let candidatesResult;
  try {
    if (includeSearchMissingStateScan && env.R2) {
      await seedMissingPrecomputeState(env, 'search', searchMissingScanLimit, limit, now).catch(err => {
        console.error('Search index maintenance failed. Continuing pending work.', err);
      });
    }

    // Interleave fresh documents and the oldest overdue work. Ranking only
    // inside the oldest N let weeks of periodic refreshes starve new skills.
    // Edits can fill the entire pending window before first builds reach
    // ranking. Also check a bounded slice of actual arrivals, independently
    // of marker order. Both paths use the same due and revision checks.
    candidatesResult = await env.DB.prepare(`
      WITH work AS (
        SELECT ss.skill_id, 4 * row_number() OVER (ORDER BY recent.indexed_at DESC, recent.id) - 3 AS slot
        FROM (
          SELECT s.id, s.indexed_at, s.github_hidden_visibility, s.license_status
          FROM skills s INDEXED BY skills_public_non_archived_indexed_idx
          WHERE s.visibility = 'public' AND s.tier != 'archived'
          ORDER BY s.indexed_at DESC, s.id LIMIT ${Math.min(250, limit)}
        ) recent
        CROSS JOIN skill_search_state ss ON ss.skill_id = recent.id
        WHERE recent.github_hidden_visibility IS NULL AND recent.license_status NOT IN ('restricted','unavailable')
          AND ss.dirty = 1 AND ss.precomputed_at IS NULL AND ss.algo_version IS NULL AND ss.next_update_at <= ?
        UNION ALL
        SELECT skill_id, CASE WHEN initial THEN 2 * seq - 1 ELSE 6 * seq - 3 END AS slot
        FROM (
          SELECT skill_id, algo_version IS NULL AS initial,
            row_number() OVER (PARTITION BY algo_version IS NULL ORDER BY next_update_at DESC, skill_id DESC) AS seq
          FROM (
            SELECT skill_id, next_update_at, algo_version
            FROM skill_search_state INDEXED BY skill_search_state_pending_document_idx
            WHERE dirty = 1 AND precomputed_at IS NULL AND next_update_at <= ?
            ORDER BY next_update_at DESC, skill_id DESC LIMIT ${limit}
          )
        )
        UNION ALL
        SELECT skill_id, 2 * row_number() OVER (ORDER BY next_update_at, skill_id) AS slot
        FROM (
          SELECT skill_id, next_update_at FROM skill_search_state INDEXED BY skill_search_state_due_idx
          WHERE next_update_at <= ? ORDER BY next_update_at, skill_id LIMIT ${limit}
        )
        UNION ALL
        SELECT skill_id, 10 * row_number() OVER (ORDER BY skill_id) - 7 AS slot
        FROM (
          SELECT skill_id FROM skill_search_state INDEXED BY skill_search_state_dirty_due_idx
          WHERE next_update_at IS NULL AND dirty = 1
          ORDER BY skill_id LIMIT ${limit}
        )
        UNION ALL
        SELECT skill_id, slot FROM (${priorityWindowsSql(limit)})
      ),
      state_candidates AS MATERIALIZED (
        SELECT skill_id, MIN(slot) AS slot FROM work
        GROUP BY skill_id ORDER BY slot, skill_id LIMIT ?
      ),
      ranked_candidates AS MATERIALIZED (
        SELECT
          c.slot,
          s.id,
          (${INDEXABLE_SEARCH_SKILL}) AS indexable,
          ss.updated_at AS revision,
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
          ss.algo_version,
          CASE WHEN ss.algo_version IS NOT NULL
            THEN ${missingSearchEntries('ss.skill_id')} ELSE 0 END AS missing_entries
        FROM state_candidates c
        JOIN skills s ON s.id = c.skill_id
        JOIN skill_search_state ss ON ss.skill_id = s.id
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
      ORDER BY rc.slot, rc.id
    `)
      .bind(now, now, now, ...PRIORITY_WINDOWS.map(() => now), limit)
      .all<SearchPrecomputeCandidate>();
  } catch (err) {
    throw new Error('Search precompute query failed. Check pending D1 migrations.', { cause: err });
  }

  const candidates = candidatesResult.results || [];
  if (!candidates.length) return empty;

  let attempted = 0;
  let succeeded = 0;
  let failed = 0;
  let consecutiveWriteFailures = 0;
  const startedAt = Date.now();
  const retirement: Array<[string, number]> = [];
  const pendingWrites: SearchWrite[] = [];
  let documentCount = 0;
  let entryCount = 0;

  const recordFailure = async (skillId: string, revision: number, err: unknown): Promise<void> => {
    failed++;
    console.warn(`Search precompute failed for skill ${skillId}:`, err);
    try {
      await recordSearchWriteFailure(env.DB, skillId, revision, now);
    } catch (stateErr) {
      throw new Error('Search precompute retry state unavailable', { cause: stateErr });
    }
  };

  // A failed D1 batch leaves the previous indexes intact. Bisect failures
  // to isolate a bad document without retrying every good one separately.
  const commit = async (group: SearchWrite[]): Promise<void> => {
    try {
      const result = await env.DB.batch(buildSearchWriteBatch(env.DB, group, now));
      const written = result.at(-1)!.meta.changes;
      succeeded += written;
      skippedBy.superseded += group.length - written;
      consecutiveWriteFailures = 0;
    } catch (err) {
      // Do not fan a database outage out into hundreds of retries. Failed
      // D1 batches roll back, so untouched work remains eligible next run.
      if (isD1Overloaded(err)) throw err;
      if (Date.now() - startedAt >= timeBudgetMs) {
        throw new Error('Search write failed at the time limit', { cause: err });
      }
      if (group.length === 1) {
        await recordFailure(group[0].skillId, group[0].revision, err);
        if (++consecutiveWriteFailures >= 5) {
          throw new Error('Search writes repeatedly failed without progress', { cause: err });
        }
      } else {
        const middle = Math.floor(group.length / 2);
        await commit(group.slice(0, middle));
        await commit(group.slice(middle));
      }
    }
  };

  const flushWrites = async (): Promise<void> => {
    if (!pendingWrites.length) return;
    const beforeWrite = Date.now();
    await commit(pendingWrites.splice(0));
    // Yield to interactive reads between expensive writes. Include the
    // pause in the wall-clock budget, leaving untouched jobs pending.
    const elapsed = Date.now() - beforeWrite;
    if (documentCount && elapsed >= 40) {
      const remaining = timeBudgetMs - (Date.now() - startedAt);
      const delay = Math.min(remaining, 1500, Math.ceil(elapsed * 1.5));
      if (delay > 0) await pause(delay);
    }
    documentCount = 0;
    entryCount = 0;
  };

  for (let i = 0; i < candidates.length; i++) {
    if (Date.now() - startedAt >= timeBudgetMs) {
      skippedBy.timeBudget += candidates.length - i;
      break;
    }

    const candidate = candidates[i];
    if (!candidate.id) {
      skippedBy.invalid++;
      continue;
    }

    if (!candidate.indexable) {
      retirement.push([candidate.id, candidate.revision]);
      if (retirement.length >= STATE_WRITE_BATCH_SIZE) {
        await env.DB.batch(buildSearchRetirementBatch(env.DB, retirement.splice(0)));
      }
      skippedBy.ineligible++;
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

      const docVersion = buildSearchDocumentVersion(algoVersion, {
        name: candidate.name,
        slug: candidate.slug,
        repoOwner: candidate.repo_owner,
        repoName: candidate.repo_name,
        description: candidate.description,
        categoriesJson: candidate.categories_json,
        tagsJson: candidate.tags_json,
      });

      const write: SearchWrite = {
        skillId: candidate.id, revision: candidate.revision,
        tier: candidate.tier, algoVersion: docVersion, score,
      };
      if (candidate.algo_version !== docVersion || (candidate.missing_entries && expectsSearchEntries(candidate.slug))) {
        write.document = buildSearchTermAndPrefixEntries({
          name: candidate.name,
          slug: candidate.slug,
          repoOwner: candidate.repo_owner,
          repoName: candidate.repo_name,
          description: candidate.description,
          categories: parseJsonStringArray(candidate.categories_json),
          tags: parseJsonStringArray(candidate.tags_json),
        });
        documentCount++;
        entryCount += write.document.terms.length + write.document.prefixes.length;
      }
      pendingWrites.push(write);
    } catch (err) {
      await recordFailure(candidate.id, candidate.revision, err);
    }
    if (documentCount >= SEARCH_DOCUMENT_BATCH_SIZE || entryCount >= SEARCH_INDEX_ENTRY_THRESHOLD
        || pendingWrites.length >= STATE_WRITE_BATCH_SIZE) {
      await flushWrites();
    }
  }

  if (retirement.length) await env.DB.batch(buildSearchRetirementBatch(env.DB, retirement));
  await flushWrites();

  const skipped = Object.values(skippedBy).reduce((total, n) => total + n, 0);
  return { attempted, succeeded, failed, skipped, skippedBy };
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

    let searchFailure: unknown;
    try {
      const search = await processSearchPrecomputeBatch(env);
      if (search.attempted > 0 || search.skipped > 0) {
        const { ineligible, timeBudget, superseded, invalid } = search.skippedBy;
        console.log(`Search precompute: attempted=${search.attempted}, succeeded=${search.succeeded}, failed=${search.failed}, skipped=${search.skipped}`
          + `, ineligible=${ineligible}, timeBudget=${timeBudget}, superseded=${superseded}, invalid=${invalid}`);
      }
    } catch (err) {
      // Keep the independent recommendation job running, but fail the cron
      // so a broken index or a missing migration stays visible to operators.
      searchFailure = err;
      console.error('Search precompute unavailable', err);
      if (isD1Overloaded(err)) await pause(D1_RETRY_AFTER_SECONDS * 1000);
    }

    const recommend = await processRecommendPrecomputeBatch(env);
    if (recommend.attempted > 0 || recommend.skipped > 0) {
      console.log(`Recommend precompute: attempted=${recommend.attempted}, succeeded=${recommend.succeeded}, failed=${recommend.failed}, skipped=${recommend.skipped}`);
    }
    if (searchFailure) throw searchFailure;
  },
};
