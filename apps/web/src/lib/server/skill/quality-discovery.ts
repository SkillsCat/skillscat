import { getCached } from '$lib/server/cache';
import { getLicenseDiscoveryRevision } from '$lib/server/cache/license-discovery';
import { computeSha256Hex } from './dedup';

export const QUALITY_DISCOVERY_COUNT_KEY = 'cache/lists/discovery-count-v3.json';
export async function countQualityEligibleSkills(db: D1Database): Promise<number> {
  // Public list browsing is capped at 100 pages of 24 items.
  const row = await db.prepare(`
    SELECT COUNT(*) AS total FROM (
      SELECT id FROM skills INDEXED BY skills_catalog_trending_idx
      WHERE visibility = 'public' AND license_status NOT IN ('restricted', 'unavailable') AND github_hidden_visibility IS NULL AND quality_status = 'eligible' LIMIT 2400
    )
  `).first<{ total: number }>();
  return row?.total ?? 0;
}

/** Recheck eligibility and replace stale R2 card metrics in the same bounded lookup. */
export async function filterQualityEligibleSkills<T extends { id: string; stars?: number; forks?: number }>(
  db: D1Database | undefined, skills: T[], waitUntil?: (promise: Promise<unknown>) => void
): Promise<T[]> {
  if (!db || !skills.length) return [];
  const ids = [...new Set(skills.map((skill) => skill.id))].sort();
  const serialized = JSON.stringify(ids);
  const load = async () => {
    const rows = await db.prepare(`
      SELECT id, stars, forks FROM skills INDEXED BY skills_visibility_id_idx
      WHERE id IN (SELECT value FROM json_each(?))
        AND visibility = 'public' AND license_status NOT IN ('restricted', 'unavailable') AND github_hidden_visibility IS NULL AND quality_status = 'eligible'
    `).bind(serialized).all<{ id: string; stars: number | null; forks: number | null }>();
    return rows.results;
  };
  const rows = !waitUntil || typeof caches === 'undefined' ? await load() : (await getCached(
    'quality:eligible:catalog:v2:' + await computeSha256Hex(serialized), load, 60,
    { waitUntil, allowLegacyFallback: false, revision: await getLicenseDiscoveryRevision(db) }
  )).data;
  const eligible = new Map(rows.map(row => [row.id, row]));
  return skills.flatMap(skill => {
    const current = eligible.get(skill.id);
    if (!current) return [];
    const card = { ...skill };
    if ('stars' in card) card.stars = current.stars ?? 0;
    if ('forks' in card) card.forks = current.forks ?? 0;
    return [card];
  });
}
