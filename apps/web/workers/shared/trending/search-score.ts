import { computeSearchScore, INDEXABLE_SEARCH_SKILL } from '../../../src/lib/server/ranking/search-precompute';
import type { SkillRecord, SkillTier } from '../types';

export type SearchMetrics = Pick<SkillRecord, 'download_count_30d' | 'download_count_90d' | 'access_count_30d'
  | 'last_commit_at' | 'updated_at'>;

interface RankingUpdate {
  id: string;
  stars: number;
  score: number;
  tier: SkillTier;
  searchMetrics?: SearchMetrics;
}

// Updating an already indexed score does not require another rebuild. Never
// clear a pending document, consume a retry, or postpone the full review.
const KEEP_SCHEDULE = `excluded.score IS NOT NULL AND prior.dirty = 0 AND prior.precomputed_at IS NOT NULL
  AND prior.algo_version IS NOT NULL AND prior.next_update_at IS NOT NULL`;

export function prepareTrendingSearchScores(db: D1Database, updates: RankingUpdate[], now = Date.now()) {
  const rows = updates.map(({ id, stars, score, tier, searchMetrics: metrics }) => {
    if (!metrics) return { id };
    const rank = computeSearchScore({
      stars, trendingScore: score, tier,
      downloadCount30d: metrics.download_count_30d, downloadCount90d: metrics.download_count_90d,
      accessCount30d: metrics.access_count_30d, lastCommitAt: metrics.last_commit_at, updatedAt: metrics.updated_at,
    }, now);
    return { id, stars, score, tier, rank, ...metrics };
  });

  // GitHub reads can take seconds. Revalidate every score input inside the
  // batch that publishes the trend. A stale input leaves the score queued.
  return db.prepare(`
    INSERT INTO skill_search_state AS prior (skill_id, dirty, next_update_at, score, created_at, updated_at)
    SELECT s.id, 1, ?,
      CASE WHEN s.tier = json_extract(r.value, '$.tier')
        AND s.stars IS json_extract(r.value, '$.stars')
        AND s.trending_score = json_extract(r.value, '$.score')
        AND s.download_count_30d IS json_extract(r.value, '$.download_count_30d')
        AND s.download_count_90d IS json_extract(r.value, '$.download_count_90d')
        AND s.access_count_30d IS json_extract(r.value, '$.access_count_30d')
        AND s.last_commit_at IS json_extract(r.value, '$.last_commit_at')
        AND s.updated_at IS json_extract(r.value, '$.updated_at')
      THEN json_extract(r.value, '$.rank') END, ?, ?
    FROM json_each(?) r CROSS JOIN skills s ON s.id = json_extract(r.value, '$.id')
    WHERE ${INDEXABLE_SEARCH_SKILL}
    ON CONFLICT(skill_id) DO UPDATE SET
      score = COALESCE(excluded.score, prior.score),
      dirty = CASE WHEN ${KEEP_SCHEDULE} THEN 0 ELSE 1 END,
      next_update_at = CASE
        WHEN ${KEEP_SCHEDULE} THEN prior.next_update_at
        WHEN prior.next_update_at IS NULL THEN excluded.next_update_at
        WHEN prior.fail_count > 0 OR prior.next_update_at <= excluded.next_update_at THEN prior.next_update_at
        ELSE excluded.next_update_at END,
      updated_at = MAX(prior.updated_at + 1, excluded.updated_at)
    WHERE (excluded.score IS NOT NULL AND prior.score IS NOT excluded.score)
      OR (NOT (${KEEP_SCHEDULE}) AND (
        prior.dirty = 0 OR prior.next_update_at IS NULL
        OR (prior.fail_count = 0 AND prior.next_update_at > excluded.next_update_at)
      ))
  `).bind(now, now, now, JSON.stringify(rows));
}
