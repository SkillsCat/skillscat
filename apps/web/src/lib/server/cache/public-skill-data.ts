import { getLicenseDiscoveryRevision } from '$lib/server/cache/license-discovery';
import type { SkillCardData } from '$lib/types';
import { getCached, invalidateCache } from '$lib/server/cache';
import { schedulePublicSkillVisibilityRecheck } from '$lib/server/skill/visibility';

type WaitUntilFn = (promise: Promise<unknown>) => void;

export async function resolvePublicSkillDataCache<T>(input: {
  db: D1Database | undefined;
  request?: Request;
  requireQuality?: boolean;
  cacheKey: string;
  load: (licenseRevision: number) => Promise<T>;
  ttlSeconds: number;
  getSkills: (data: T) => SkillCardData[];
  waitUntil?: WaitUntilFn;
}): Promise<{ data: T; hit: boolean; stale?: boolean }> {
  const revision = await getLicenseDiscoveryRevision(input.db, input.request);
  const cached = await getCached(
    input.cacheKey,
    () => input.load(revision),
    input.ttlSeconds,
    { revision, waitUntil: input.waitUntil, staleWhileRevalidate: Math.min(input.ttlSeconds * 2, 120) }
  );

  const skills = input.getSkills(cached.data);
  if (!cached.hit || !input.db || skills.length === 0) {
    return cached;
  }

  // Serve the cached payload immediately and re-confirm visibility off the
  // critical path. A stale entry is invalidated so the next request reloads.
  schedulePublicSkillVisibilityRecheck({
    db: input.db,
    requireQuality: input.requireQuality,
    waitUntil: input.waitUntil,
    entries: [{
      ids: skills.map((skill) => skill.id),
      invalidate: () => invalidateCache(input.cacheKey),
    }],
  });

  return cached;
}
