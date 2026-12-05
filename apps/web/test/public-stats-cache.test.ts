import { describe, expect, it, vi } from 'vitest';

import { getTopSkillsPaginated } from '../src/lib/server/db/business/lists';
import { getStats } from '../src/lib/server/db/business/stats';

function createR2(entries: Record<string, string> = {}): R2Bucket {
  const store = new Map(Object.entries(entries));

  return {
    get: vi.fn(async (key: string) => {
      const value = store.get(key);
      if (value === undefined) return null;

      return {
        text: async () => value,
        json: async () => JSON.parse(value),
      } as R2ObjectBody;
    }),
    put: vi.fn(async (key: string, value: string | ReadableStream | ArrayBuffer) => {
      store.set(key, typeof value === 'string' ? value : String(value));
      return null;
    }),
    delete: vi.fn(async (key: string) => {
      store.delete(key);
    }),
  } as unknown as R2Bucket;
}

function createSkill(index: number) {
  return {
    id: `skill-${index}`,
    name: `Cached Skill ${index}`,
    slug: `owner/cached-skill-${index}`,
    description: null,
    repoOwner: 'owner',
    repoName: `repo-${index}`,
    stars: 120 - index,
    forks: 3,
    trendingScore: 8,
    updatedAt: Date.now(),
    authorAvatar: null,
  };
}

describe('public stats cache', () => {
  it('serves public skill totals from R2 without counting skills', async () => {
    const r2 = createR2({
      'cache/lists/test/stats/licensed-public-v1.json': JSON.stringify({
        data: { totalSkills: 42 },
        generatedAt: Date.now(),
      }),
    });
    const db = {
      prepare: vi.fn(() => {
        throw new Error('D1 count should not run');
      }),
    };

    await expect(getStats({ DB: db as never, R2: r2, CACHE_VERSION: 'test' }))
      .resolves.toEqual({ totalSkills: 42 });
    expect(db.prepare).not.toHaveBeenCalled();
  });

  it('serves public skill totals from R2 without a DB binding', async () => {
    const r2 = createR2({
      'cache/lists/test/stats/licensed-public-v1.json': JSON.stringify({
        data: { totalSkills: 42 },
        generatedAt: Date.now(),
      }),
    });

    await expect(getStats({ R2: r2, CACHE_VERSION: 'test' }))
      .resolves.toEqual({ totalSkills: 42 });
  });

  it('reuses the hourly display count and persists a fresh exact count after expiry', async () => {
    const generatedAt = Date.now();
    const now = vi.spyOn(Date, 'now').mockReturnValue(generatedAt + 59 * 60_000);
    try {
      const r2 = createR2({ 'cache/stats/licensed-public-v1.json': JSON.stringify({ data: { totalSkills: 42 }, generatedAt }) });
      const db = { prepare: vi.fn(() => ({ first: async () => ({ total: 43 }) })) };
      const env = { R2: r2, DB: db as never };
      expect(await getStats(env)).toEqual({ totalSkills: 42 });
      expect(db.prepare).not.toHaveBeenCalled();
      now.mockReturnValue(generatedAt + 61 * 60_000);
      const writes: Promise<unknown>[] = [];
      expect(await getStats(env, (task) => writes.push(task))).toEqual({ totalSkills: 43 });
      await Promise.all(writes);
      expect(await getStats(env)).toEqual({ totalSkills: 43 });
      expect(db.prepare).toHaveBeenCalledOnce();
      expect(r2.delete).not.toHaveBeenCalled();
    } finally {
      now.mockRestore();
    }
  });

  it('uses the R2 top list for the first top-rated page', async () => {
    const now = Date.now();
    const cachedSkills = Array.from({ length: 24 }, (_, index) => createSkill(index + 1));
    const r2 = createR2({
      'cache/lists/test/top-licensed-v1.json': JSON.stringify({
        data: cachedSkills,
        generatedAt: now,
      }),
      'cache/lists/discovery-count-v2.json': JSON.stringify({
        total: 42,
        generatedAt: now,
      }),
    });
    const db = {
      prepare: vi.fn((sql: string) => {
        if (sql.includes('FROM skills s INDEXED BY skills_visibility_id_idx')) {
          return {
            bind: () => ({
              all: async () => ({
                results: cachedSkills.map((skill) => ({
                  id: skill.id,
                  repoOwner: skill.repoOwner,
                  repoName: skill.repoName,
                  updatedAt: skill.updatedAt,
                  authorAvatar: skill.authorAvatar,
                })),
              }),
            }),
          };
        }

        if (sql.includes('FROM skill_categories')) {
          return {
            bind: () => ({
              all: async () => ({
                results: [
                  { skill_id: 'skill-1', category_slug: 'automation' },
                ],
              }),
            }),
          };
        }

        throw new Error(`Unexpected D1 query: ${sql}`);
      }),
    };

    const result = await getTopSkillsPaginated(
      { DB: db as never, R2: r2, CACHE_VERSION: 'test' },
      1,
      24
    );

    expect(result.total).toBe(42);
    expect(result.skills).toHaveLength(24);
    expect(result.skills[0].categories).toEqual(['automation']);
    expect(db.prepare).toHaveBeenCalledTimes(2);
  });

  it('falls back to live D1 results when an R2 item is no longer public', async () => {
    const now = Date.now();
    const cachedSkills = Array.from({ length: 24 }, (_, index) => createSkill(index + 1));
    const liveRows = Array.from({ length: 25 }, (_, index) => createSkill(index + 2));
    const r2 = createR2({
      'cache/lists/test/top-licensed-v1.json': JSON.stringify({
        data: cachedSkills,
        generatedAt: now,
      }),
      'cache/lists/discovery-count-v2.json': JSON.stringify({
        total: 42,
        generatedAt: now,
      }),
    });
    const db = {
      prepare: vi.fn((sql: string) => {
        if (sql.includes('FROM skills s INDEXED BY skills_visibility_id_idx')) {
          return {
            bind: () => ({
              all: async () => ({
                results: cachedSkills.slice(1).map((skill) => ({
                  id: skill.id,
                  repoOwner: skill.repoOwner,
                  repoName: skill.repoName,
                  updatedAt: skill.updatedAt,
                  authorAvatar: skill.authorAvatar,
                })),
              }),
            }),
          };
        }

        if (sql.includes('FROM skills INDEXED BY skills_licensed_top_idx')) {
          return {
            bind: () => ({
              all: async () => ({ results: liveRows }),
            }),
          };
        }

        if (sql.includes('FROM skill_categories')) {
          return {
            bind: () => ({
              all: async () => ({ results: [] }),
            }),
          };
        }

        throw new Error(`Unexpected D1 query: ${sql}`);
      }),
    };

    const result = await getTopSkillsPaginated(
      { DB: db as never, R2: r2, CACHE_VERSION: 'test' },
      1,
      24
    );

    expect(result.skills).toHaveLength(24);
    expect(result.skills.some((skill) => skill.id === 'skill-1')).toBe(false);
    expect(db.prepare).toHaveBeenCalledTimes(3);
  });

  it('falls back to D1 when a cached first page is incomplete', async () => {
    const now = Date.now();
    const liveRows = Array.from({ length: 25 }, (_, index) => createSkill(index + 1));
    const r2 = createR2({
      'cache/lists/test/top-licensed-v1.json': JSON.stringify({
        data: [createSkill(1)],
        generatedAt: now,
      }),
      'cache/lists/discovery-count-v2.json': JSON.stringify({
        total: 42,
        generatedAt: now,
      }),
    });
    const db = {
      prepare: vi.fn((sql: string) => {
        if (sql.includes('FROM skills INDEXED BY skills_licensed_top_idx')) {
          return {
            bind: () => ({
              all: async () => ({ results: liveRows }),
            }),
          };
        }

        if (sql.includes('FROM skill_categories')) {
          return {
            bind: () => ({
              all: async () => ({ results: [] }),
            }),
          };
        }

        throw new Error(`Unexpected D1 query: ${sql}`);
      }),
    };

    const result = await getTopSkillsPaginated(
      { DB: db as never, R2: r2, CACHE_VERSION: 'test' },
      1,
      24
    );

    expect(result.total).toBe(42);
    expect(result.skills).toHaveLength(24);
    expect(db.prepare).toHaveBeenCalledTimes(2);
  });
});
