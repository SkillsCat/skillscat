import { describe, expect, it, vi } from 'vitest';
import { syncCategoryPublicStats } from '../src/lib/server/db/business/stats';
import { persistSkillClassification } from '../workers/shared/classification/deterministic';
import { detectReclassificationNeeded, refreshPendingCategoryStats } from '../workers/trending';
import { createMemoryKv, createMigratedDb } from './helpers/migrated-db';

vi.mock('../src/lib/server/cache/categories', () => ({
  invalidateCategoryCaches: vi.fn(async () => {}),
}));

describe('bounded category refresh', () => {
  it('coalesces a burst, accounts for removals and additions exactly once and clears completed work', async () => {
    const { db, sqlite, queries, batches } = createMigratedDb();
    const { kv } = createMemoryKv();
    try {
      sqlite.exec(`
        WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM ids WHERE i < 218)
        INSERT INTO skills (id, name, slug, classification_method)
          SELECT 's' || i, 'name', 'owner/s' || i, 'keyword' FROM ids;
        INSERT INTO skill_categories SELECT id, 'before' FROM skills;
        INSERT INTO skill_categories SELECT id, 'same' FROM skills;
        INSERT INTO category_public_stats(category_slug, public_skill_count, license_reviewed)
          VALUES ('before',218,1), ('same',218,1), ('after',0,1);
      `);
      const result = { categories: ['same', 'after'], confidence: 1 };
      for (let i = 1; i <= 218; i++) {
        await persistSkillClassification(db, 's' + i, result, 'ai', { now: 100 + i });
      }
      await persistSkillClassification(db, 's1', result, 'ai', { now: 1000 });
      expect(batches.length).toBe(219);
      expect(queries.some(({ sql }) => /GROUP BY|ORDER BY|COUNT\s*\(/i.test(sql))).toBe(false);
      const marker = queries.find(({ sql }) => sql.includes('INSERT INTO category_public_stats'))!;
      const plan = sqlite.prepare('EXPLAIN QUERY PLAN ' + marker.sql).all(...marker.params as string[]);
      expect(plan.map(row => row.detail).join(' ')).not.toMatch(/SCAN (skill_categories|skills|category_public_stats)\b/);
      expect(sqlite.prepare(`SELECT category_slug, public_skill_count, refresh_requested_at
        FROM category_public_stats ORDER BY category_slug`).all()).toEqual([
        { category_slug: 'after', public_skill_count: 218, refresh_requested_at: 101 },
        { category_slug: 'before', public_skill_count: 0, refresh_requested_at: 101 },
        { category_slug: 'same', public_skill_count: 218, refresh_requested_at: 101 },
      ]);
      for (const table of ['skill_search_state', 'skill_recommend_state']) {
        expect(sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE dirty = 1`).get()).toEqual({ n: 218 });
      }
      await refreshPendingCategoryStats({ DB: db, KV: kv }, []);
      const jobs = queries.filter(({ sql }) => sql.includes('GROUP BY sc.category_slug'));
      expect(jobs).toHaveLength(1);
      expect(jobs[0].params).toHaveLength(3);
      expect(sqlite.prepare(`SELECT COUNT(*) AS n FROM category_public_stats WHERE refresh_requested_at IS NOT NULL`).get())
        .toEqual({ n: 0 });
      expect(sqlite.prepare(`SELECT public_skill_count, json_array_length(top_ranked_skill_ids_json) AS ranked
        FROM category_public_stats WHERE category_slug = 'after'`).get()).toEqual({ public_skill_count: 218, ranked: 96 });
    } finally { sqlite.close(); }
  });

  it('preserves pending work across a race with a snapshot and during license withdrawal', async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      sqlite.exec(`INSERT INTO skills (id, name, slug) VALUES ('s','Skill','owner/s');
        INSERT INTO skill_categories VALUES ('s','old');
        INSERT INTO category_public_stats(category_slug, public_skill_count, license_reviewed, license_sync_token)
          VALUES ('old',1,1,'stale'), ('blocked',99,0,'other');`);
      await persistSkillClassification(db, 's', { categories: ['new', 'blocked'], confidence: 1 }, 'keyword', { now: 777 });
      expect(sqlite.prepare(`UPDATE category_public_stats SET license_reviewed = 1, refresh_requested_at = NULL
        WHERE license_sync_token IN ('stale', 'other')`).run().changes).toBe(0);
      expect(sqlite.prepare(`SELECT category_slug, license_reviewed FROM category_public_stats
        WHERE refresh_requested_at = 777 ORDER BY category_slug`).all()).toEqual([
        { category_slug: 'blocked', license_reviewed: 0 },
        { category_slug: 'new', license_reviewed: 0 },
        { category_slug: 'old', license_reviewed: 1 },
      ]);
      await syncCategoryPublicStats(db, ['new']);
      expect(sqlite.prepare(`SELECT public_skill_count, license_reviewed, refresh_requested_at
        FROM category_public_stats WHERE category_slug = 'new'`).get())
        .toEqual({ public_skill_count: 1, license_reviewed: 1, refresh_requested_at: null });
    } finally { sqlite.close(); }
  });

  it('rolls back the categories, counts and recommendation when the search marker fails', async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      sqlite.exec(`INSERT INTO skills(id, name, slug, classification_method) VALUES ('s','Skill','owner/s','keyword');
        INSERT INTO skill_categories VALUES ('s','old');
        INSERT INTO category_public_stats(category_slug, public_skill_count, license_reviewed) VALUES ('old',1,1);
        CREATE TRIGGER interrupt_search BEFORE INSERT ON skill_search_state BEGIN
          SELECT RAISE(ABORT,'interrupted search'); END;`);
      await expect(persistSkillClassification(db, 's', { categories: ['new'], confidence: 1 }, 'ai'))
        .rejects.toThrow('interrupted search');
      expect(sqlite.prepare('SELECT category_slug FROM skill_categories').all()).toEqual([{ category_slug: 'old' }]);
      expect(sqlite.prepare('SELECT public_skill_count, refresh_requested_at FROM category_public_stats').all())
        .toEqual([{ public_skill_count: 1, refresh_requested_at: null }]);
      expect(sqlite.prepare('SELECT classification_method FROM skills').get()).toEqual({ classification_method: 'keyword' });
      expect(sqlite.prepare('SELECT 1 FROM skill_recommend_state').all()).toEqual([]);
    } finally { sqlite.close(); }
  });

  it('drains the oldest twelve jobs and four independent license repairs using the partial indexes', async () => {
    const { db, sqlite, queries } = createMigratedDb();
    const { kv } = createMemoryKv();
    try {
      sqlite.exec(`WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM ids WHERE i < 21)
        INSERT INTO category_public_stats(category_slug, license_reviewed, refresh_requested_at, updated_at)
        SELECT 'c' || i, i <= 15, CASE WHEN i <= 15 THEN i END, i FROM ids;`);
      expect(await refreshPendingCategoryStats({ DB: db, KV: kv }, [])).toBe(4);
      expect(sqlite.prepare(`SELECT category_slug FROM category_public_stats
        WHERE refresh_requested_at IS NOT NULL OR license_reviewed = 0 ORDER BY category_slug`).all())
        .toEqual(['c13','c14','c15','c20','c21'].map(category_slug => ({ category_slug })));
      for (const idx of ['category_refresh_requested_idx', 'category_license_review_age_idx']) {
        const query = queries.find(({ sql }) => sql.includes('SELECT category_slug FROM category_public_stats WHERE')
          && sql.includes(idx.startsWith('category_refresh') ? 'refresh_requested_at' : 'license_reviewed'));
        expect(sqlite.prepare('EXPLAIN QUERY PLAN ' + query!.sql).all().map(row => row.detail).join(' ')).toContain(idx);
      }
      await refreshPendingCategoryStats({ DB: db, KV: kv }, []);
      expect(sqlite.prepare('SELECT 1 FROM category_public_stats WHERE refresh_requested_at IS NOT NULL OR license_reviewed = 0').all())
        .toEqual([]);
    } finally { sqlite.close(); }
  });

  it('keeps private, hidden, unlisted, unlicensed and archived records out of the reclassification queue', async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      sqlite.exec(`INSERT INTO skills (id, name, slug, repo_owner, repo_name, classification_method, tier, visibility, license_status, github_hidden_visibility)
        VALUES ('a','a','o/a','o','a','keyword','hot','public','pending',NULL),
          ('b','b','o/b','o','b','keyword','hot','private','pending',NULL),
          ('c','c','o/c','o','c','keyword','hot','unlisted','pending',NULL),
          ('d','d','o/d','o','d','keyword','hot','public','pending','public'),
          ('e','e','o/e','o','e','keyword','hot','public','restricted',NULL),
          ('f','f','o/f','o','f','keyword','archived','public','pending',NULL);
        UPDATE skills SET stars = 1200;`);
      const send = vi.fn();
      expect(await detectReclassificationNeeded({ DB: db, CLASSIFICATION_QUEUE: { send } } as never, ['a','b','c','d','e','f']))
        .toBe(1);
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ skillId: 'a' }));
    } finally { sqlite.close(); }
  });
});
