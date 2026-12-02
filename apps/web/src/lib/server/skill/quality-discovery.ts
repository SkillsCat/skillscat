import { getCached } from '$lib/server/cache';

export const QUALITY_DISCOVERY_COUNT_KEY = 'cache/lists/discovery-count-v1.json';
export async function countQualityEligibleSkills(db: D1Database): Promise<number> {
  // Public list browsing is capped at 100 pages of 24 items.
  const row = await db.prepare(`
    SELECT COUNT(*) AS total FROM (
      SELECT id FROM skills INDEXED BY skills_discovery_trending_idx
      WHERE visibility = 'public' AND quality_status = 'eligible' LIMIT 2400
    )
  `).first<{ total: number }>();
  return row?.total ?? 0;
}

/** Recheck eligibility and replace stale R2 card metrics in the same bounded lookup. */
export async function filterQualityEligibleSkills<T extends { id: string; stars?: number; forks?: number }>(
  db: D1Database | undefined, skills: T[]
): Promise<T[]> {
  if (!db || !skills.length) return [];
  const ids = [...new Set(skills.map((skill) => skill.id))].sort();
  const serialized = JSON.stringify(ids);
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(serialized));
  const key = Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
  const { data } = await getCached(`quality:eligible:v2:${key}`, async () => {
    // Pin both equality keys: the planner can otherwise choose the quality review
    // index and scan every eligible skill before checking this small ID list.
    const rows = await db.prepare(`
      SELECT id, stars, forks FROM skills INDEXED BY skills_visibility_id_idx
      WHERE id IN (SELECT value FROM json_each(?))
        AND visibility = 'public' AND quality_status = 'eligible'
    `).bind(serialized).all<{ id: string; stars: number | null; forks: number | null }>();
    return rows.results;
  }, 60, { allowLegacyFallback: false });
  const eligible = new Map(data.map(row => [row.id, row]));
  return skills.flatMap(skill => {
    const current = eligible.get(skill.id);
    if (!current) return [];
    const card = { ...skill };
    if ('stars' in card) card.stars = current.stars ?? 0;
    if ('forks' in card) card.forks = current.forks ?? 0;
    return [card];
  });
}
