import { describe, expect, it, vi } from 'vitest';

import {
  calculateTier,
  recalculateTiers,
  resetAccessCountsIfDue,
  resolveTierRecalcNextUpdateAt,
} from '../workers/tier-recalc';
import { createMemoryKv, createMigratedDb } from './helpers/migrated-db';

const TIER_RECALC_CURSOR_KEY = 'tier-recalc:cursor';

const oldSkill = {
  id: 'skill-1',
  stars: 0,
  tier: 'cold' as const,
  next_update_at: null,
  last_accessed_at: null,
  access_count_7d: 0,
  access_count_30d: 0,
  download_count_7d: 0,
  download_count_30d: 0,
  download_count_90d: 0,
  last_commit_at: null,
};

describe('tier recalculation scheduling', () => {
  it('leaves archiving to the Worker that writes a recoverable snapshot', async () => {
    const { db, sqlite } = createMigratedDb();
    const { kv } = createMemoryKv();
    try {
      sqlite.exec(`
        INSERT INTO skills (id, name, slug, visibility, source_type, tier, created_at, indexed_at)
        VALUES ('fresh', 'Fresh', 'acme/fresh', 'public', 'upload', 'cold', unixepoch() * 1000, unixepoch() * 1000),
               ('old', 'Old', 'acme/old', 'public', 'github', 'warm', 1, 1),
               ('saved', 'Saved', 'acme/saved', 'public', 'github', 'archived', 1, 1);
      `);
      const result = await recalculateTiers({ DB: db, KV: kv, R2: {} as R2Bucket });
      expect(result).toMatchObject({ total: 3, changed: 1, byTier: { cold: 2, archived: 1 } });
      expect(sqlite.prepare('SELECT id, tier FROM skills ORDER BY id').all()).toEqual([
        { id: 'fresh', tier: 'cold' }, { id: 'old', tier: 'cold' }, { id: 'saved', tier: 'archived' },
      ]);
      expect(sqlite.prepare('SELECT skill_id, dirty FROM skill_search_state').all()).toEqual([{ skill_id: 'old', dirty: 1 }]);
    } finally {
      sqlite.close();
    }
  });

  it('rolls back tier and recommendation updates if the search marker cannot be saved', async () => {
    const { db, sqlite } = createMigratedDb();
    const { kv } = createMemoryKv();
    try {
      sqlite.exec(`
        INSERT INTO skills(id, name, slug, stars, tier) VALUES ('busy', 'Busy', 'acme/busy', 1500, 'cold');
        CREATE TRIGGER fail_search BEFORE INSERT ON skill_search_state BEGIN SELECT RAISE(ABORT, 'test search unavailable'); END;
      `);
      await expect(recalculateTiers({ DB: db, KV: kv, R2: {} as R2Bucket })).rejects.toThrow('test search unavailable');
      expect(sqlite.prepare("SELECT tier FROM skills WHERE id = 'busy'").get()).toEqual({ tier: 'cold' });
      expect(sqlite.prepare("SELECT 1 FROM skill_recommend_state WHERE skill_id = 'busy'").get()).toBeUndefined();
    } finally {
      sqlite.close();
    }
  });

  it('preserves concurrent promotions, visibility, immediate refresh and recommendation backoff', async () => {
    const { db, sqlite } = createMigratedDb();
    const { kv } = createMemoryKv();
    try {
      sqlite.exec(`
        INSERT INTO skills(id, name, slug, stars, tier)
        VALUES ('visit','Visit','acme/visit',120,'cold'), ('hidden','Hidden','acme/hidden',130,'cold'),
               ('retry','Retry','acme/retry',110,'cold');
        INSERT INTO skill_recommend_state(skill_id, fail_count, next_update_at, created_at, updated_at)
        VALUES ('retry', 2, 99, 1, 1);
      `);
      const batch = db.batch.bind(db);
      vi.spyOn(db, 'batch').mockImplementationOnce(statements => {
        sqlite.exec(`
          UPDATE skills SET tier='hot', last_accessed_at=123, next_update_at=-456 WHERE id='visit';
          UPDATE skills SET visibility='private' WHERE id='hidden';
        `);
        return batch(statements);
      });
      const stats = await recalculateTiers({ DB: db, KV: kv, R2: {} as R2Bucket });
      expect(stats.changed).toBe(1);
      expect(sqlite.prepare('SELECT id, tier, next_update_at FROM skills WHERE id != ? ORDER BY id').all('retry')).toEqual([
        { id: 'hidden', tier: 'cold', next_update_at: null },
        { id: 'visit', tier: 'hot', next_update_at: -456 },
      ]);
      expect(sqlite.prepare('SELECT skill_id, next_update_at FROM skill_recommend_state').all()).toEqual([
        { skill_id: 'retry', next_update_at: 99 },
      ]);
      expect(sqlite.prepare("SELECT skill_id FROM skill_search_state WHERE skill_id='hidden'").get()).toBeUndefined();
    } finally {
      sqlite.close();
    }
  });

  it('uses bounded batches and indexed lookups even when a full page changes tier', async () => {
    const { db, sqlite, batches, queries } = createMigratedDb();
    const { kv } = createMemoryKv();
    try {
      sqlite.exec(`
        WITH RECURSIVE ids(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM ids WHERE i < 500)
        INSERT INTO skills(id, name, slug, stars, tier)
        SELECT 's' || i, 'Item ' || i, 'acme/' || i, 110, 'cold' FROM ids
      `);
      const stats = await recalculateTiers({ DB: db, KV: kv, R2: {} as R2Bucket });
      expect(stats.changed).toBe(500);
      expect(batches).toEqual([3, 3, 3, 3, 3]);
      for (const query of queries.filter(q => q.sql.includes('json_each'))) {
        const plan = sqlite.prepare(`EXPLAIN QUERY PLAN ${query.sql}`).all(...query.params);
        expect(JSON.stringify(plan)).toMatch(/SEARCH s USING (?:COVERING )?INDEX \w+ \((?:visibility=\? AND )?id=\?\)/);
        expect(JSON.stringify(plan)).not.toMatch(/SCAN (?:skills|s)\b/);
      }
    } finally {
      sqlite.close();
    }
  });

  it('does not archive skills with recent download activity', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-11T00:00:00.000Z'));

    const recentDownload = { ...oldSkill, download_count_90d: 1 };
    expect(calculateTier(recentDownload)).toBe('cold');

    vi.useRealTimers();
  });

  it('keeps archived skills archived until the resurrection flow restores them', () => {
    expect(calculateTier({ ...oldSkill, tier: 'archived' })).toBe('archived');
  });

  it('preserves immediate refresh markers across tier changes', () => {
    expect(resolveTierRecalcNextUpdateAt(-1_234, 'cool')).toBe(-1_234);
  });

  it('computes a fresh schedule when no immediate refresh is pending', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-11T00:00:00.000Z'));

    expect(resolveTierRecalcNextUpdateAt(null, 'warm')).toBe(
      Date.parse('2026-04-11T12:00:00.000Z')
    );

    vi.useRealTimers();
  });

  it('scans public skills via skills_visibility_id_idx without temp B-tree sorting and resets legacy cursors', async () => {
    const { db, sqlite, queries } = createMigratedDb();
    const { kv, values } = createMemoryKv();
    try {
      // Seed a legacy { createdAt, id } cursor whose id ('z-mid') would have skipped 'a-early'
      // if sort order switched without resetting legacy cursors.
      values.set(TIER_RECALC_CURSOR_KEY, JSON.stringify({ createdAt: 100, id: 'z-mid' }));
      sqlite.exec(`
        INSERT INTO skills (id, name, slug, visibility, stars, tier, created_at) VALUES
          ('a-early', 'Early', 'acme/early', 'public', 1500, 'cold', 9999),
          ('b-private', 'Private', 'acme/private', 'private', 1500, 'cold', 1000),
          ('z-mid', 'Mid', 'acme/mid', 'public', 120, 'cold', 100);
      `);

      const deleteSpy = vi.spyOn(kv, 'delete');
      const putSpy = vi.spyOn(kv, 'put');

      const stats = await recalculateTiers({ DB: db, KV: kv, R2: {} as R2Bucket });
      expect(stats).toMatchObject({
        total: 2,
        changed: 2,
        byTier: { hot: 1, warm: 1, cool: 0, cold: 0, archived: 0 },
      });
      expect(putSpy).not.toHaveBeenCalled();
      expect(deleteSpy).toHaveBeenCalledOnce();
      expect(values.has(TIER_RECALC_CURSOR_KEY)).toBe(false);

      const scanQuery = queries.find((entry) => entry.sql.includes('FROM skills INDEXED BY skills_visibility_id_idx'))!;
      const plan = sqlite.prepare(`EXPLAIN QUERY PLAN ${scanQuery.sql}`).all(...scanQuery.params);
      expect(JSON.stringify(plan)).toContain('skills_visibility_id_idx');
      expect(JSON.stringify(plan)).not.toContain('TEMP B-TREE');
    } finally {
      sqlite.close();
    }
  });

  it('persists KV cursor only once per cron run across 20 batches and clears on wraparound', async () => {
    const { kv, values } = createMemoryKv();
    const putSpy = vi.spyOn(kv, 'put');
    const deleteSpy = vi.spyOn(kv, 'delete');

    // Simulate 10,200 public skills so run 1 scans 20 batches of 500 (10,000 rows)
    // and run 2 scans the remaining 200 rows and wraps around.
    const allSkills = Array.from({ length: 10_200 }, (_, index) => ({
      ...oldSkill,
      id: `skill-${String(index).padStart(5, '0')}`,
      stars: 20,
      tier: 'cool' as const,
    }));

    const db = {
      prepare: (sql: string) => ({
        bind: (...args: unknown[]) => ({
          all: async () => {
            if (sql.includes('AND id > ?')) {
              const [afterId, limit] = args as [string, number];
              const startIdx = allSkills.findIndex((item) => item.id > afterId);
              return {
                results: startIdx === -1 ? [] : allSkills.slice(startIdx, startIdx + limit),
              };
            }
            const [limit] = args as [number];
            return { results: allSkills.slice(0, limit) };
          },
        }),
      }),
      batch: vi.fn(async () => []),
    } as unknown as D1Database;

    const firstRun = await recalculateTiers({ DB: db, KV: kv, R2: {} as R2Bucket });
    expect(firstRun.total).toBe(10_000);
    expect(putSpy).toHaveBeenCalledTimes(1);
    expect(deleteSpy).not.toHaveBeenCalled();
    expect(JSON.parse(values.get(TIER_RECALC_CURSOR_KEY)!)).toEqual({
      v: 2,
      id: 'skill-09999',
    });

    const secondRun = await recalculateTiers({ DB: db, KV: kv, R2: {} as R2Bucket });
    expect(secondRun.total).toBe(200);
    expect(putSpy).toHaveBeenCalledTimes(1);
    expect(deleteSpy).toHaveBeenCalledTimes(1);
    expect(values.has(TIER_RECALC_CURSOR_KEY)).toBe(false);
  });
});

describe('daily access counter reset', () => {
  const day = 86_400_000;
  const now = Date.parse('2026-04-11T03:00:00Z');
  const resetKey = 'tier-recalc:last-reset-date';

  it('resets both windows from one bounded index walk, including null dates and exact cutoffs', async () => {
    const { db, sqlite, queries } = createMigratedDb();
    const { kv, values } = createMemoryKv();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      sqlite.exec(`
        WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM ids WHERE n < 1024)
        INSERT INTO skills (id, name, slug, created_at, last_accessed_at, access_count_7d, access_count_30d)
        SELECT printf('a%04d', n), 'A', 'a/' || n, 1, ${now}, 1, 2 FROM ids;
      `);
      const insert = sqlite.prepare(`
        INSERT INTO skills (id, name, slug, visibility, created_at, last_accessed_at,
          access_count_7d, access_count_30d, download_count_7d, download_count_30d)
        VALUES (?, 'Example', ?, 'private', 1, ?, ?, ?, 7, 30)
      `);
      insert.run('b', 'test/b', now - 7 * day, 4, 5);
      insert.run('c', 'test/c', now - 7 * day - 1, 4, 5);
      insert.run('d', 'test/d', now - 30 * day, 4, 5);
      insert.run('e', 'test/e', now - 30 * day - 1, 0, 5);
      insert.run('f', 'test/f', null, 4, 5);
      insert.run('g', 'test/g', 1, 4, 0);
      insert.run('h', 'test/h', 1, 0, 0);
      const env = { DB: db, KV: kv, R2: {} as R2Bucket };
      await resetAccessCountsIfDue(env);
      expect(values.get(resetKey)).toBe('2026-04-11');
      expect(queries).toHaveLength(4); // Two active-only pages, then one page with work.
      for (const { sql, params } of queries) {
        const plan = JSON.stringify(sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params));
        expect(plan).not.toMatch(/SCAN skills|TEMP B-TREE/);
        if (sql.includes('UPDATE skills')) {
          expect(plan).toMatch(/SEARCH skills USING INDEX \w+ \(id=\?\)/);
          expect(JSON.parse(String(params[1])).sort()).toEqual(['c', 'd', 'e', 'f', 'g']);
        } else {
          expect(plan).toContain('SEARCH skills USING INDEX skills_nonzero_access_counts_idx');
          expect(params.at(-1)).toBe(512);
        }
      }
      const rows = sqlite.prepare(`
        SELECT id, access_count_7d, access_count_30d, download_count_7d, download_count_30d
        FROM skills WHERE id >= 'b' ORDER BY id
      `);
      rows.setReturnArrays(true);
      expect(rows.all()).toEqual([
        ['b', 4, 5, 7, 30], ['c', 0, 5, 7, 30], ['d', 0, 5, 7, 30],
        ['e', 0, 0, 7, 30], ['f', 0, 0, 7, 30], ['g', 0, 0, 7, 30], ['h', 0, 0, 7, 30],
      ]);
      await resetAccessCountsIfDue(env);
      expect(queries).toHaveLength(4);
    } finally {
      clock.mockRestore();
      sqlite.close();
    }
  });

  it('preserves concurrent visits and retries a failed page without marking the date complete', async () => {
    const { db, sqlite } = createMigratedDb();
    const { kv, values } = createMemoryKv();
    try {
      sqlite.exec(`
        INSERT INTO skills (id, name, slug, created_at, access_count_7d, access_count_30d)
        VALUES ('a', 'A', 'test/a', 1, 1, 2), ('b', 'B', 'test/b', 1, 1, 2);
        CREATE TRIGGER fail_reset BEFORE UPDATE ON skills BEGIN SELECT RAISE(ABORT, 'busy'); END;
      `);
      const env = { DB: db, KV: kv, R2: {} as R2Bucket };
      await expect(resetAccessCountsIfDue(env)).rejects.toThrow('busy');
      expect(values.has(resetKey)).toBe(false);
      sqlite.exec('DROP TRIGGER fail_reset');
      const prepare = db.prepare.bind(db);
      vi.spyOn(db, 'prepare').mockImplementation(sql => {
        if (sql.includes('UPDATE skills')) {
          sqlite.exec(`UPDATE skills SET access_count_7d = 2, access_count_30d = 3,
            last_accessed_at = ${Date.now()} WHERE id = 'b'`);
        }
        return prepare(sql);
      });
      await resetAccessCountsIfDue(env);
      expect(sqlite.prepare('SELECT id, access_count_7d, access_count_30d FROM skills ORDER BY id').all()).toEqual([
        { id: 'a', access_count_7d: 0, access_count_30d: 0 },
        { id: 'b', access_count_7d: 2, access_count_30d: 3 },
      ]);
    } finally {
      sqlite.close();
    }
  });

  it('resumes capped runs across days without using the tier cursor', async () => {
    const { kv, values } = createMemoryKv();
    const first = vi.fn(async () => ({ last_id: 'end', scanned: 0, expired: '[]' }));
    for (let n = 1; n <= 256; n++) {
      first.mockResolvedValueOnce({ last_id: String(n).padStart(5, '0'), scanned: 512, expired: '[]' });
    }
    const bind = vi.fn(() => ({ first }));
    const db = { prepare: () => ({ bind }) } as unknown as D1Database;
    const env = { DB: db, KV: kv, R2: {} as R2Bucket };
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      values.set(TIER_RECALC_CURSOR_KEY, 'different');
      await resetAccessCountsIfDue(env);
      expect(first).toHaveBeenCalledTimes(256);
      expect(values.get(resetKey)).toBe('after:00256');
      clock.mockReturnValue(now + day);
      await resetAccessCountsIfDue(env);
      expect(bind).toHaveBeenLastCalledWith(now - 6 * day, now - 29 * day, '00256', 512);
      expect(values.get(resetKey)).toBe('2026-04-12');
      expect(values.get(TIER_RECALC_CURSOR_KEY)).toBe('different');
    } finally {
      clock.mockRestore();
    }
  });
});
