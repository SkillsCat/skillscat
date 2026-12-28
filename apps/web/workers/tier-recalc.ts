/**
 * Tier Recalculation Worker
 *
 * Runs daily to recalculate skill tiers based on:
 * - Star count
 * - Access patterns (7d, 30d, 90d windows)
 *
 * Also resets access counters for expired windows
 */

import type { BaseEnv, SkillTier } from './shared/types';
import { TIER_CONFIG } from './shared/types';
import { buildMarkSearchDirtyStatements } from '../src/lib/server/ranking/search-precompute';
import { getNextRecommendUpdateAt } from '../src/lib/server/ranking/recommend-precompute';
import { isImmediateRefreshNextUpdateAt } from '../src/lib/server/db/business/access';

interface TierRecalcEnv extends BaseEnv {}

const TIER_RECALC_BATCH_SIZE = 500;
const TIER_RECALC_MAX_ROWS_PER_RUN = 10_000;
export const TIER_RECALC_CURSOR_KEY = 'tier-recalc:cursor';
const TIER_RECALC_RESET_DATE_KEY = 'tier-recalc:last-reset-date';

interface TierRecalcCursor {
  v: 2;
  id: string;
}

interface SkillForTierCalc {
  id: string;
  stars: number;
  tier: SkillTier;
  next_update_at: number | null;
  last_accessed_at: number | null;
}

/**
 * Calculate the appropriate tier for a skill
 */
export function calculateTier(skill: SkillForTierCalc): SkillTier {
  const now = Date.now();
  const lastAccess = skill.last_accessed_at || 0;

  // Archived rows are restored only through the resurrection flow, which also
  // restores their R2 content and category relations.
  if (skill.tier === 'archived') {
    return 'archived';
  }

  // Only the archive Worker can suspend indexing. It persists a
  // recoverable snapshot before atomically changing the tier.

  // Hot: stars >= 1000 OR accessed in last 7 days
  if (
    skill.stars >= TIER_CONFIG.hot.minStars ||
    (now - lastAccess) < TIER_CONFIG.hot.accessWindow
  ) {
    return 'hot';
  }

  // Warm: stars >= 100 OR accessed in last 30 days
  if (
    skill.stars >= TIER_CONFIG.warm.minStars ||
    (now - lastAccess) < TIER_CONFIG.warm.accessWindow
  ) {
    return 'warm';
  }

  // Cool: stars >= 10 OR accessed in last 90 days
  if (
    skill.stars >= TIER_CONFIG.cool.minStars ||
    (now - lastAccess) < TIER_CONFIG.cool.accessWindow
  ) {
    return 'cool';
  }

  // Cold: everything else
  return 'cold';
}

/**
 * Get next update time based on tier
 */
function getNextUpdateTime(tier: SkillTier): number | null {
  const interval = TIER_CONFIG[tier].updateInterval;
  if (interval === 0) return null;
  return Date.now() + interval;
}

export function resolveTierRecalcNextUpdateAt(
  currentNextUpdateAt: number | null,
  nextTier: SkillTier
): number | null {
  if (isImmediateRefreshNextUpdateAt(currentNextUpdateAt)) {
    return currentNextUpdateAt;
  }

  return getNextUpdateTime(nextTier);
}

/**
 * Reset access counts for expired windows
 */
async function resetAccessCounts(env: TierRecalcEnv): Promise<void> {
  const now = Date.now();
  const sevenDaysAgo = now - 7 * 24 * 60 * 60 * 1000;
  const thirtyDaysAgo = now - 30 * 24 * 60 * 60 * 1000;

  // Reset 7-day counts for skills not accessed in 7 days
  await env.DB.prepare(`
    UPDATE skills
    SET access_count_7d = 0
    WHERE access_count_7d != 0
      AND (last_accessed_at IS NULL OR last_accessed_at < ?)
  `)
    .bind(sevenDaysAgo)
    .run();

  // Reset 30-day counts for skills not accessed in 30 days
  await env.DB.prepare(`
    UPDATE skills
    SET access_count_30d = 0
    WHERE access_count_30d != 0
      AND (last_accessed_at IS NULL OR last_accessed_at < ?)
  `)
    .bind(thirtyDaysAgo)
    .run();

  // Note: download_count_7d and download_count_30d are computed as true rolling
  // window sums by the trending worker's flushDownloadCounts() — no decay needed here.

  console.log('Access counts reset completed');
}

async function resetAccessCountsIfDue(env: TierRecalcEnv): Promise<void> {
  const today = new Date().toISOString().slice(0, 10);
  if (await env.KV.get(TIER_RECALC_RESET_DATE_KEY) === today) {
    return;
  }

  await resetAccessCounts(env);
  await env.KV.put(TIER_RECALC_RESET_DATE_KEY, today, { expirationTtl: 172_800 });
}

/**
 * Recalculate a bounded slice of skills and persist the cursor for the next run.
 */
export async function recalculateTiers(env: TierRecalcEnv): Promise<{
  total: number;
  changed: number;
  byTier: Record<SkillTier, number>;
}> {
  const rawCursor = await env.KV.get(TIER_RECALC_CURSOR_KEY);
  const hadStoredCursor = rawCursor !== null;
  let cursor: TierRecalcCursor | null = null;
  if (rawCursor) {
    try {
      const parsed = JSON.parse(rawCursor) as { v?: unknown; id?: unknown };
      if (parsed.v === 2 && typeof parsed.id === 'string' && parsed.id.length > 0) {
        cursor = { v: 2, id: parsed.id };
      }
    } catch {
      // Discard legacy or malformed cursors; restarting from id='' avoids skipping rows.
    }
  }
  let scanned = 0;
  let total = 0;
  let changed = 0;
  const byTier: Record<SkillTier, number> = {
    hot: 0,
    warm: 0,
    cool: 0,
    cold: 0,
    archived: 0,
  };

  const startedAt = Date.now();
  while (scanned < TIER_RECALC_MAX_ROWS_PER_RUN) {
    const batchSize = Math.min(TIER_RECALC_BATCH_SIZE, TIER_RECALC_MAX_ROWS_PER_RUN - scanned);
    let rows: SkillForTierCalc[] = [];
    if (cursor) {
      const result = await env.DB.prepare(`
        SELECT id, stars, tier, next_update_at, last_accessed_at
        FROM skills INDEXED BY skills_visibility_id_idx
        WHERE visibility = 'public'
          AND id > ?
        ORDER BY id ASC
        LIMIT ?
      `)
        .bind(cursor.id, batchSize)
        .all<SkillForTierCalc>();
      rows = result.results || [];
    } else {
      const result = await env.DB.prepare(`
        SELECT id, stars, tier, next_update_at, last_accessed_at
        FROM skills INDEXED BY skills_visibility_id_idx
        WHERE visibility = 'public'
        ORDER BY id ASC
        LIMIT ?
      `)
        .bind(batchSize)
        .all<SkillForTierCalc>();
      rows = result.results || [];
    }

    if (rows.length === 0) {
      cursor = null;
      break;
    }
    scanned += rows.length;

    const now = Date.now();
    const updates = [];
    for (const skill of rows) {
      const newTier = calculateTier(skill);
      byTier[newTier]++;
      total++;

      if (newTier !== skill.tier) {
        updates.push({
          ...skill,
          newTier,
          nextUpdate: resolveTierRecalcNextUpdateAt(skill.next_update_at, newTier),
          nextRecommend: getNextRecommendUpdateAt(newTier, now),
        });
      }
    }

    // A concurrent visit can promote a skill or request an immediate refresh.
    // Compare the inputs, then schedule both derived scores in the same batch.
    for (let i = 0; i < updates.length; i += 100) {
      const chunk = updates.slice(i, i + 100);
      const payload = JSON.stringify(chunk);
      const [applied] = await env.DB.batch([
        env.DB.prepare(`
          WITH transitions AS MATERIALIZED (
            SELECT s.id, json_extract(d.value, '$.newTier') AS new_tier,
                   json_extract(d.value, '$.nextUpdate') AS next_update
            FROM json_each(?) d CROSS JOIN skills s ON s.id = json_extract(d.value, '$.id')
            WHERE s.visibility = 'public' AND s.github_hidden_visibility IS NULL
              AND s.tier = json_extract(d.value, '$.tier')
              AND s.stars IS json_extract(d.value, '$.stars')
              AND s.next_update_at IS json_extract(d.value, '$.next_update_at')
              AND s.last_accessed_at IS json_extract(d.value, '$.last_accessed_at')
          )
          UPDATE skills SET tier = t.new_tier, next_update_at = t.next_update, updated_at = ?
          FROM transitions t WHERE skills.id = t.id
        `).bind(payload, now),
        env.DB.prepare(`
          INSERT INTO skill_recommend_state (
            skill_id, dirty, next_update_at, precomputed_at, algo_version,
            fail_count, last_error_at, last_fallback_at, created_at, updated_at
          )
          SELECT s.id, 0, json_extract(d.value, '$.nextRecommend'), NULL, NULL, 0, NULL, NULL, ?, ?
          FROM json_each(?) d CROSS JOIN skills s ON s.id = json_extract(d.value, '$.id')
          WHERE s.visibility = 'public' AND s.github_hidden_visibility IS NULL
            AND s.tier = json_extract(d.value, '$.newTier') AND s.updated_at = ?
          ON CONFLICT(skill_id) DO UPDATE SET
            next_update_at = excluded.next_update_at, updated_at = excluded.updated_at
          WHERE skill_recommend_state.dirty = 0 AND skill_recommend_state.fail_count = 0
            AND (skill_recommend_state.next_update_at IS NULL OR skill_recommend_state.next_update_at > excluded.next_update_at)
        `).bind(now, now, payload, now),
        ...buildMarkSearchDirtyStatements(env.DB, chunk.map(row => row.id), now),
      ]);
      changed += applied.meta.changes;
    }

    if (rows.length < batchSize) {
      cursor = null;
      break;
    }

    const lastRow = rows[rows.length - 1];
    if (lastRow) {
      cursor = { v: 2, id: lastRow.id };
    }
  }

  if (cursor) {
    await env.KV.put(TIER_RECALC_CURSOR_KEY, JSON.stringify(cursor), { expirationTtl: 7 * 86400 });
  } else if (hadStoredCursor) {
    await env.KV.delete(TIER_RECALC_CURSOR_KEY);
  }

  console.log(`Tier recalculation slice scanned ${scanned} skills in ${Date.now() - startedAt}ms`);

  return { total, changed, byTier };
}

function recordMetrics(
  env: TierRecalcEnv,
  stats: { total: number; changed: number; durationMs: number; byTier: Record<SkillTier, number> }
): void {
  if (!env.WORKER_ANALYTICS) {
    return;
  }

  try {
    env.WORKER_ANALYTICS.writeDataPoint({
      blobs: ['scheduled'],
      doubles: [
        stats.total,
        stats.changed,
        stats.byTier.hot,
        stats.byTier.warm,
        stats.byTier.cool,
        stats.byTier.cold,
        stats.byTier.archived,
        stats.durationMs,
      ],
      indexes: ['tier-recalc-run'],
    });
  } catch (error) {
    console.error('Failed to write tier-recalc analytics datapoint:', error);
  }
}

export default {
  async scheduled(
    _controller: ScheduledController,
    env: TierRecalcEnv,
    _ctx: ExecutionContext
  ): Promise<void> {
    const startedAt = Date.now();
    console.log('Tier Recalculation Worker triggered at:', new Date().toISOString());

    // 1. Reset expired access counts once per day, independently of cursor slices.
    await resetAccessCountsIfDue(env);

    // 2. Recalculate all tiers
    const stats = await recalculateTiers(env);

    console.log(`Tier recalculation complete:
      Total: ${stats.total}
      Changed: ${stats.changed}
      Hot: ${stats.byTier.hot}
      Warm: ${stats.byTier.warm}
      Cool: ${stats.byTier.cool}
      Cold: ${stats.byTier.cold}
      Archived: ${stats.byTier.archived}
    `);

    // 3. Record metrics
    await recordMetrics(env, { ...stats, durationMs: Date.now() - startedAt });

    console.log('Tier recalculation completed');
  },
};
