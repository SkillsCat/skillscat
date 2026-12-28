import { invalidateCache } from '$lib/server/cache';
import { arePublicSkillsCurrent } from '$lib/server/security/discovery';

// Cache API invalidation is local to one data center. Recheck only the cached
// IDs before returning metadata, even when waitUntil is available.
export async function isSearchPageCurrent(
  db: D1Database,
  cacheKey: string,
  skills: readonly { id: string }[],
  waitUntil?: (promise: Promise<unknown>) => void
): Promise<boolean> {
  if (await arePublicSkillsCurrent(db, skills)) return true;
  const invalidation = invalidateCache(cacheKey).catch(() => {});
  if (waitUntil) waitUntil(invalidation);
  else await invalidation;
  return false;
}
