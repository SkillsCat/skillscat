import { PUBLIC_DISCOVERY_SKILL_SQL } from '$lib/server/security/discovery';

export type SkillVisibility = 'public' | 'private' | 'unlisted';

/**
 * Shared Cache API entries are local to a Cloudflare data center. Always
 * confirm the authoritative visibility before serving cached skill content so
 * a public-to-private transition cannot be bypassed by a stale edge entry.
 */
export async function getCurrentSkillVisibility(
  db: D1Database,
  slug: string
): Promise<SkillVisibility | null> {
  const row = await db.prepare(`
    SELECT visibility
    FROM skills
    WHERE slug = ? AND github_hidden_visibility IS NULL
    LIMIT 1
  `)
    .bind(slug)
    .first<{ visibility: string | null }>();

  if (!row) {
    return null;
  }

  if (row.visibility === 'public' || row.visibility === 'private' || row.visibility === 'unlisted') {
    return row.visibility;
  }

  return null;
}

export async function getCurrentPublicSkillSlugs(
  db: D1Database,
  slugs: string[]
): Promise<Set<string>> {
  const uniqueSlugs = Array.from(new Set(slugs.filter(Boolean)));
  if (uniqueSlugs.length === 0) {
    return new Set();
  }

  const result = await db.prepare(`
    SELECT s.slug
    FROM skills s INDEXED BY skills_visibility_slug_idx
    WHERE ${PUBLIC_DISCOVERY_SKILL_SQL}
      AND s.slug IN (SELECT value FROM json_each(?))
  `)
    .bind(JSON.stringify(uniqueSlugs))
    .all<{ slug: string }>();

  return new Set((result.results || []).map((row) => row.slug));
}

type WaitUntilFn = (promise: Promise<unknown>) => void;

const VISIBILITY_RECHECK_COOLDOWN_MS = 5_000;
const MAX_VISIBILITY_COOLDOWN_ENTRIES = 500;
const visibilityRecheckCooldownByDb = new WeakMap<D1Database, Map<string, number>>();

function pruneCooldownMap(cooldowns: Map<string, number>, now: number): void {
  if (cooldowns.size <= MAX_VISIBILITY_COOLDOWN_ENTRIES) {
    return;
  }
  for (const [key, expiresAt] of cooldowns) {
    if (now >= expiresAt) {
      cooldowns.delete(key);
    }
  }
  while (cooldowns.size > MAX_VISIBILITY_COOLDOWN_ENTRIES) {
    const oldestKey = cooldowns.keys().next().value;
    if (oldestKey === undefined) break;
    cooldowns.delete(oldestKey);
  }
}

/**
 * Schedule a best-effort async visibility recheck for cached public skill
 * lists. Cached data is served immediately; this runs off the critical path
 * (via waitUntil) and invalidates the affected cache entries when a skill has
 * since become non-public or been deleted, so the next request reloads fresh
 * data. Failures are swallowed: they must never affect the response or cause
 * an unhandled rejection.
 */
export function schedulePublicSkillVisibilityRecheck(input: {
  db: D1Database;
  requireQuality?: boolean;
  cacheKeys?: string[];
  skills?: Array<{ id: string }>;
  entries?: Array<{
    ids: string[];
    invalidate: () => Promise<unknown>;
  }>;
  waitUntil?: WaitUntilFn;
}): void {
  const resolvedEntries: Array<{
    ids: string[];
    invalidate: () => Promise<unknown>;
  }> = input.entries
    ? input.entries.filter((entry) => entry.ids.length > 0)
    : input.skills?.length && input.cacheKeys?.length
      ? [{
          ids: input.skills.map((skill) => skill.id).filter(Boolean),
          invalidate: async () => {
            const { invalidateCache } = await import('$lib/server/cache');
            await Promise.all((input.cacheKeys ?? []).map((key) => invalidateCache(key)));
          },
        }].filter((entry) => entry.ids.length > 0)
      : [];

  if (resolvedEntries.length === 0) {
    return;
  }

  const allIds = Array.from(new Set(resolvedEntries.flatMap((entry) => entry.ids)));
  if (allIds.length === 0) {
    return;
  }

  const cooldownBaseKey = input.cacheKeys?.length
    ? input.cacheKeys.join('|')
    : resolvedEntries.map((entry) => entry.ids.join(',')).join('|');
  const cooldownKey = `${Boolean(input.requireQuality)}:${cooldownBaseKey}`;
  const now = Date.now();

  let cooldowns = visibilityRecheckCooldownByDb.get(input.db);
  if (!cooldowns) {
    cooldowns = new Map();
    visibilityRecheckCooldownByDb.set(input.db, cooldowns);
  }

  const nextAllowedAt = cooldowns.get(cooldownKey);
  if (nextAllowedAt !== undefined && now < nextAllowedAt) {
    return;
  }

  cooldowns.set(cooldownKey, now + VISIBILITY_RECHECK_COOLDOWN_MS);
  pruneCooldownMap(cooldowns, now);

  const task = (async () => {
    try {
      const currentPublicIds = await getCurrentPublicSkillIds(input.db, allIds, input.requireQuality);
      let invalidatedAny = false;
      await Promise.all(
        resolvedEntries.map(async (entry) => {
          if (entry.ids.some((id) => !currentPublicIds.has(id))) {
            invalidatedAny = true;
            await entry.invalidate();
          }
        })
      );
      if (invalidatedAny) {
        cooldowns.delete(cooldownKey);
      }
    } catch (error) {
      cooldowns.delete(cooldownKey);
      console.warn('Async public skill visibility recheck failed:', error);
    }
  })();

  if (input.waitUntil) {
    input.waitUntil(task);
    return;
  }

  void task;
}

export async function getCurrentPublicSkillIds(
  db: D1Database,
  ids: string[],
  requireQuality = false
): Promise<Set<string>> {
  const uniqueIds = Array.from(new Set(ids.filter(Boolean)));
  if (uniqueIds.length === 0) {
    return new Set();
  }

  const placeholders = uniqueIds.map(() => '?').join(',');
  const result = await db.prepare(`
    SELECT id
    FROM skills INDEXED BY skills_visibility_id_idx
    WHERE visibility = 'public' AND license_status NOT IN ('restricted', 'unavailable') AND github_hidden_visibility IS NULL
      AND id IN (${placeholders})
      ${requireQuality ? "AND quality_status = 'eligible'" : ''}
  `)
    .bind(...uniqueIds)
    .all<{ id: string }>();

  return new Set((result.results || []).map((row) => row.id));
}
