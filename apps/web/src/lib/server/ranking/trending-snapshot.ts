import { firstPublishedSql } from '$lib/server/seo/freshness';
import { getCached } from '$lib/server/cache';
import type { DbEnv, SkillListRow } from '$lib/server/db/shared/types';
import { loadSkillSecurityGateMap } from '$lib/server/security/gate';
import { diversify } from './diversity';

export const TRENDING_SNAPSHOT_KEY = 'cache/lists/trending-v4.json';
export const TRENDING_HEAD_SIZE = 240;
interface TrendingCandidate extends SkillListRow { publishedAt: number }
export interface TrendingSnapshot { version: 'v4'; licenseRevision?: number; generatedAt: number; data: TrendingCandidate[] }

export function rankTrendingHead(
  rows: TrendingCandidate[],
  now: number,
  options?: { scannedFreshIds?: ReadonlySet<string> }
): TrendingCandidate[] {
  const sorted = [...new Map(rows.map((row) => [row.id, row])).values()]
    .sort((a, b) => b.trendingScore - a.trendingScore || a.id.localeCompare(b.id));
  const fresh = sorted.filter((row) => (
    row.publishedAt >= now - 14 * 86400000
    && (!options?.scannedFreshIds || options.scannedFreshIds.has(row.id))
  ));
  const freshHead = diversify(fresh, 5, 4);
  const front = diversify([...freshHead, ...sorted], 24, 4);
  // Interleave discovery picks rather than putting all of them above momentum.
  const freshIds = new Set(freshHead.map((row) => row.id));
  const regular = front.filter((row) => !freshIds.has(row.id));
  const first: TrendingCandidate[] = [];
  while (regular.length || freshHead.length) {
    first.push(...regular.splice(0, 4), ...freshHead.splice(0, 1));
  }
  const frontIds = new Set(first.map((row) => row.id));
  // Keep a short head when the pool cannot meet the first-screen caps.
  return first.length < 24 ? first : [...first, ...sorted.filter((row) => !frontIds.has(row.id))].slice(0, TRENDING_HEAD_SIZE);
}

export async function buildTrendingSnapshot(db: D1Database, now = Date.now(), licenseRevision?: number): Promise<TrendingSnapshot> {
  const rows = await db.prepare(`
    WITH ranked AS MATERIALIZED (
      SELECT id FROM skills INDEXED BY skills_catalog_trending_idx
      WHERE visibility = 'public' AND license_status NOT IN ('restricted', 'unavailable') AND github_hidden_visibility IS NULL AND quality_status = 'eligible' ORDER BY trending_score DESC, id LIMIT 240
    ), recent AS MATERIALIZED (
      SELECT id FROM skills INDEXED BY skills_catalog_recent_idx
      WHERE visibility = 'public' AND license_status NOT IN ('restricted', 'unavailable') AND github_hidden_visibility IS NULL AND quality_status = 'eligible' AND (${firstPublishedSql()}) >= ?
      ORDER BY (${firstPublishedSql()}) DESC, id LIMIT 48
    ), candidates AS (SELECT id FROM ranked UNION SELECT id FROM recent)
    SELECT s.id, s.name, s.slug, s.description, s.repo_owner AS repoOwner, s.repo_name AS repoName,
      s.stars, s.forks, s.trending_score AS trendingScore,
      COALESCE(s.last_commit_at, s.updated_at) AS updatedAt,
      (${firstPublishedSql('s')}) AS publishedAt,
      NULL AS authorAvatar
    FROM candidates c JOIN skills s ON s.id = c.id
    WHERE COALESCE(s.tier, 'cold') <> 'archived'
      AND COALESCE(s.origin_relation_type, '') <> 'historical_copy_of'
      AND (TRIM(COALESCE(s.description, '')) <> '' OR s.readme IS NOT NULL)
  `).bind(now - 14 * 86400000).all<TrendingCandidate>();
  const rawCandidates = rows.results || [];
  const securityGate = await loadSkillSecurityGateMap(
    db,
    rawCandidates.map((row) => row.id)
  );
  const candidates = securityGate.supported
    ? rawCandidates.filter((row) => !securityGate.map.get(row.id)?.blocked)
    : rawCandidates;
  const scannedFreshIds = securityGate.supported && securityGate.map.size > 0
    ? new Set(
      candidates
        .filter((row) => {
          const state = securityGate.map.get(row.id);
          return state?.status === 'completed' && state.riskLevel !== null && !state.blocked;
        })
        .map((row) => row.id)
    )
    : undefined;
  return {
    version: 'v4',
    licenseRevision,
    generatedAt: now,
    data: rankTrendingHead(candidates, now, { scannedFreshIds }),
  };
}

export async function loadTrendingSnapshot(env: DbEnv): Promise<TrendingSnapshot> {
  return (await getCached('lists:trending:snapshot:v4', async () => {
    if (env.R2) {
      const object = await env.R2.get(TRENDING_SNAPSHOT_KEY);
      if (object) {
        const snapshot = await object.json<TrendingSnapshot>();
        if (snapshot.version === 'v4' && (env.licenseRevision === undefined || env.licenseRevision === snapshot.licenseRevision) && Array.isArray(snapshot.data)) return snapshot;
      }
    }
    return env.DB ? buildTrendingSnapshot(env.DB, Date.now(), env.licenseRevision) : { version: 'v4' as const, generatedAt: Date.now(), data: [] };
  }, 300, { revision: env.licenseRevision })).data;
}
