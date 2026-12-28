import { DatabaseSync } from 'node:sqlite';
import { wrapSqliteD1 } from './helpers/migrated-db';

import { describe, expect, it, vi } from 'vitest';

import {
  getCategoryStats,
  getDynamicCategories,
  syncCategoryPublicStats,
} from '../src/lib/server/db/business/stats';

function createCategoryStatsDb(): DatabaseSync {
  const sqlite = new DatabaseSync(':memory:');

  sqlite.exec(`
    CREATE TABLE license_discovery_state (id INTEGER PRIMARY KEY, revision INTEGER NOT NULL);
    CREATE TABLE skills (
      github_hidden_visibility TEXT,
      license_status TEXT NOT NULL DEFAULT 'redistributable',
      id TEXT PRIMARY KEY NOT NULL,
      visibility TEXT NOT NULL,
      classification_method TEXT,
      trending_score REAL NOT NULL DEFAULT 0,
      last_commit_at INTEGER,
      updated_at INTEGER,
      indexed_at INTEGER
    );

    CREATE TABLE skill_categories (
      skill_id TEXT NOT NULL,
      category_slug TEXT NOT NULL,
      PRIMARY KEY (skill_id, category_slug)
    );

    CREATE TABLE categories (
      id TEXT PRIMARY KEY NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      description TEXT,
      type TEXT NOT NULL,
      suggested_by_skill_id TEXT,
      skill_count INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE category_public_stats (
      license_sync_token TEXT,
      refresh_requested_at INTEGER,
      license_reviewed INTEGER NOT NULL DEFAULT 0,
      category_slug TEXT PRIMARY KEY NOT NULL,
      public_skill_count INTEGER NOT NULL DEFAULT 0,
      top_skill_ids_json TEXT,
      top_ranked_skill_ids_json TEXT,
      max_freshness_ts INTEGER,
      updated_at INTEGER NOT NULL DEFAULT 0
    );

    CREATE INDEX skill_categories_category_skill_idx
      ON skill_categories (category_slug, skill_id);
    CREATE INDEX skills_visibility_id_idx
      ON skills (visibility, id);
    CREATE INDEX skills_visibility_trending_desc_idx
      ON skills (visibility, trending_score DESC);
    CREATE INDEX skills_catalog_public_rank_idx
      ON skills (trending_score DESC, id, license_status, visibility)
      WHERE visibility = 'public' AND license_status NOT IN ('restricted', 'unavailable');
    CREATE INDEX skills_catalog_category_rank_idx
      ON skills (
        CASE
          WHEN classification_method = 'direct' THEN 0
          WHEN classification_method = 'ai' THEN 1
          WHEN classification_method = 'keyword' THEN 2
          ELSE 3
        END ASC,
        trending_score DESC,
        id,
        license_status,
        visibility
      )
      WHERE visibility = 'public' AND license_status NOT IN ('restricted', 'unavailable');
  `);

  return sqlite;
}

describe('category public stats', () => {
  it('does not fall back to live aggregation on a disconnected database', async () => {
    const cause = new Error('D1_ERROR: Network connection lost.');
    const prepare = vi.fn(() => { throw cause; });
    await expect(getCategoryStats({ DB: { prepare } as never })).rejects.toBe(cause);
    expect(prepare).toHaveBeenCalledOnce();
  });

  it('keeps an unavailable directory out of the API cache', async () => {
    const { GET } = await import('../src/routes/api/categories/+server');
    const prepare = vi.fn(() => { throw new Error('D1_ERROR: Replica disconnected from primary.'); });
    const response = await GET({
      platform: { env: { DB: { prepare } } }, request: new Request('https://skills.cat/api/categories'),
    } as never);
    expect(prepare).toHaveBeenCalledOnce();
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('10');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('X-Cache')).toBe('BYPASS');
    expect(await response.json()).toEqual({ success: false, error: 'Failed to fetch categories' });
  });

  it('refreshes more categories than D1 can bind at once and keeps public counts scoped to each batch', async () => {
    const sqlite = createCategoryStatsDb();
    try {
      const slugs = Array.from({ length: 115 }, (_, i) => `topic-${i}`);
      const insert = sqlite.prepare('INSERT INTO skill_categories (skill_id, category_slug) VALUES (?, ?)');
      sqlite.exec(`INSERT INTO skills (id, visibility) VALUES ('visible', 'public'), ('hidden', 'private')`);
      for (const slug of slugs) insert.run('hidden', slug);
      insert.run('visible', slugs[0]);
      insert.run('visible', slugs[slugs.length - 1]);

      const { db, batches, queries } = wrapSqliteD1(sqlite);
      await syncCategoryPublicStats(db, [...slugs, slugs[0]], 1234);
      const counts = queries.filter(query => query.sql.includes('GROUP BY sc.category_slug'));
      expect(counts.length).toBeGreaterThan(1);
      expect(batches).toHaveLength(counts.length);
      expect(batches.reduce((n, size) => n + size, 0)).toBe(slugs.length * 2);
      expect(counts.length).toBeLessThan(slugs.length);
      for (const query of counts) expect(query.params.length).toBeLessThanOrEqual(100);
      expect(sqlite.prepare(`
        SELECT COUNT(*) AS n, SUM(public_skill_count) AS total
        FROM category_public_stats
        WHERE license_reviewed = 1 AND license_sync_token IS NULL AND updated_at = 1234
      `).get()).toEqual({ n: 115, total: 2 });
      expect(sqlite.prepare(`
        SELECT category_slug FROM category_public_stats WHERE public_skill_count > 0 ORDER BY category_slug
      `).all()).toEqual([{ category_slug: 'topic-0' }, { category_slug: 'topic-114' }]);
    } finally {
      sqlite.close();
    }
  });

  it('does not republish a category invalidated between aggregation and the batch write', async () => {
    const sqlite = createCategoryStatsDb();
    try {
      sqlite.exec(`
        INSERT INTO skills (id, visibility) VALUES ('item', 'public');
        INSERT INTO categories (id, slug, name, type) VALUES
          ('a', 'first', 'A', 'predefined'), ('b', 'second', 'B', 'predefined');
        INSERT INTO skill_categories (skill_id, category_slug) VALUES ('item', 'first'), ('item', 'second');
      `);
      const { db } = wrapSqliteD1(sqlite);
      const batch = db.batch.bind(db);
      db.batch = (statements) => {
        sqlite.exec(`
          DELETE FROM skill_categories WHERE category_slug = 'first';
          UPDATE category_public_stats SET license_reviewed = 0, license_sync_token = NULL WHERE category_slug = 'first';
        `);
        return batch(statements);
      };
      await syncCategoryPublicStats(db, ['first', 'second']);
      expect(sqlite.prepare(`
        SELECT c.slug, c.skill_count, s.license_reviewed
        FROM categories c JOIN category_public_stats s ON s.category_slug = c.slug ORDER BY c.slug
      `).all()).toEqual([
        { slug: 'first', skill_count: 0, license_reviewed: 0 },
        { slug: 'second', skill_count: 1, license_reviewed: 1 },
      ]);
    } finally {
      sqlite.close();
    }
  });

  it('syncs snapshot rows and dynamic category counters from public skills only', async () => {
    const sqlite = createCategoryStatsDb();
    sqlite.exec(`
      INSERT INTO categories (id, slug, name, description, type)
      VALUES
        ('cat-custom-a', 'custom-a', 'Custom A', NULL, 'ai-suggested'),
        ('cat-custom-b', 'custom-b', 'Custom B', NULL, 'ai-suggested');

      INSERT INTO skills (
        id, visibility, classification_method, trending_score, last_commit_at, updated_at, indexed_at
      )
      VALUES
        ('skill-1', 'public', 'direct', 10, 2000, 1500, 1400),
        ('skill-2', 'private', 'direct', 999, 9000, 9000, 9000),
        ('skill-3', 'public', 'ai', 100, NULL, 4000, 3500);

      INSERT INTO skill_categories (skill_id, category_slug)
      VALUES
        ('skill-1', 'custom-a'),
        ('skill-1', 'custom-b'),
        ('skill-2', 'custom-a'),
        ('skill-3', 'custom-a');
    `);

    const { db } = wrapSqliteD1(sqlite);
    await syncCategoryPublicStats(db, ['custom-a', 'custom-b'], 5000);

    expect(sqlite.prepare(`
      SELECT
        category_slug,
        public_skill_count,
        top_skill_ids_json,
        top_ranked_skill_ids_json,
        max_freshness_ts,
        updated_at
      FROM category_public_stats
      ORDER BY category_slug ASC
    `).all()).toEqual([
      {
        category_slug: 'custom-a',
        public_skill_count: 2,
        top_skill_ids_json: '["skill-3","skill-1"]',
        top_ranked_skill_ids_json: '["skill-1","skill-3"]',
        max_freshness_ts: 4000,
        updated_at: 5000,
      },
      {
        category_slug: 'custom-b',
        public_skill_count: 1,
        top_skill_ids_json: '["skill-1"]',
        top_ranked_skill_ids_json: '["skill-1"]',
        max_freshness_ts: 2000,
        updated_at: 5000,
      },
    ]);

    expect(sqlite.prepare(`
      SELECT slug, skill_count, updated_at
      FROM categories
      ORDER BY slug ASC
    `).all()).toEqual([
      {
        slug: 'custom-a',
        skill_count: 2,
        updated_at: 5000,
      },
      {
        slug: 'custom-b',
        skill_count: 1,
        updated_at: 5000,
      },
    ]);

    // Both dynamic categories fall below the indexation threshold (8 skills).
    await expect(getDynamicCategories(db)).resolves.toEqual([]);
  });

  it('lists dynamic categories only once they reach the indexation threshold', async () => {
    const sqlite = createCategoryStatsDb();
    sqlite.exec(`
      INSERT INTO categories (id, slug, name, description, type)
      VALUES
        ('cat-big', 'big-cat', 'Big Cat', NULL, 'ai-suggested'),
        ('cat-small', 'small-cat', 'Small Cat', NULL, 'ai-suggested');

      INSERT INTO skills (
        id, visibility, classification_method, trending_score, last_commit_at, updated_at, indexed_at
      )
      VALUES
        ('skill-1', 'public', 'ai', 10, 2000, 1500, 1400),
        ('skill-2', 'public', 'ai', 10, 2000, 1500, 1400),
        ('skill-3', 'public', 'ai', 10, 2000, 1500, 1400),
        ('skill-4', 'public', 'ai', 10, 2000, 1500, 1400),
        ('skill-5', 'public', 'ai', 10, 2000, 1500, 1400),
        ('skill-6', 'public', 'ai', 10, 2000, 1500, 1400),
        ('skill-7', 'public', 'ai', 10, 2000, 1500, 1400),
        ('skill-8', 'public', 'ai', 10, 2000, 1500, 1400);

      INSERT INTO skill_categories (skill_id, category_slug)
      VALUES
        ('skill-1', 'big-cat'),
        ('skill-2', 'big-cat'),
        ('skill-3', 'big-cat'),
        ('skill-4', 'big-cat'),
        ('skill-5', 'big-cat'),
        ('skill-6', 'big-cat'),
        ('skill-7', 'big-cat'),
        ('skill-8', 'big-cat'),
        ('skill-1', 'small-cat'),
        ('skill-2', 'small-cat'),
        ('skill-3', 'small-cat'),
        ('skill-4', 'small-cat'),
        ('skill-5', 'small-cat'),
        ('skill-6', 'small-cat'),
        ('skill-7', 'small-cat');
    `);

    const { db } = wrapSqliteD1(sqlite);
    await syncCategoryPublicStats(db, ['big-cat', 'small-cat'], 5000);

    await expect(getDynamicCategories(db)).resolves.toEqual([
      {
        slug: 'big-cat',
        name: 'Big Cat',
        description: null,
        type: 'ai-suggested',
        skillCount: 8,
      },
    ]);
  });

  it('uses ordered public-skill indexes for large category snapshots', async () => {
    const sqlite = createCategoryStatsDb();
    sqlite.exec(`
      INSERT INTO categories (id, slug, name, description, type)
      VALUES ('cat-broad', 'broad', 'Broad', NULL, 'ai-suggested');

      WITH RECURSIVE seq(n) AS (
        SELECT 1
        UNION ALL
        SELECT n + 1 FROM seq WHERE n < 4096
      )
      INSERT INTO skills (
        id, visibility, classification_method, trending_score,
        last_commit_at, updated_at, indexed_at
      )
      SELECT
        printf('skill-%05d', n),
        'public',
        CASE n % 3 WHEN 0 THEN 'direct' WHEN 1 THEN 'ai' ELSE 'keyword' END,
        5000 - n,
        1000,
        1000,
        1000
      FROM seq;

      INSERT INTO skill_categories (skill_id, category_slug)
      SELECT id, 'broad' FROM skills;
    `);

    const { db, queries } = wrapSqliteD1(sqlite);
    await syncCategoryPublicStats(db, ['broad'], 5000);

    expect(queries.some(({ sql }) => sql.includes('INDEXED BY skills_catalog_public_rank_idx'))).toBe(true);
    expect(queries.some(({ sql }) => sql.includes('INDEXED BY skills_catalog_category_rank_idx'))).toBe(true);

    const trendingPlan = sqlite.prepare(`
      EXPLAIN QUERY PLAN
      SELECT s.id
      FROM skills s INDEXED BY skills_catalog_public_rank_idx
      WHERE s.visibility = 'public' AND s.license_status NOT IN ('restricted', 'unavailable')
        AND EXISTS (
          SELECT 1
          FROM skill_categories sc
          WHERE sc.skill_id = s.id AND sc.category_slug = 'broad'
        )
      ORDER BY s.trending_score DESC
      LIMIT 96
    `).all() as { detail: string }[];
    expect(trendingPlan.some((row) => (
      row.detail.includes('COVERING INDEX skills_catalog_public_rank_idx')
    ))).toBe(true);
    expect(trendingPlan.some((row) => row.detail.includes('TEMP B-TREE'))).toBe(false);

    const plan = sqlite.prepare(`
      EXPLAIN QUERY PLAN
      SELECT s.id
      FROM skills s INDEXED BY skills_catalog_category_rank_idx
      WHERE s.visibility = 'public' AND s.license_status NOT IN ('restricted', 'unavailable')
        AND EXISTS (
          SELECT 1
          FROM skill_categories sc
          WHERE sc.skill_id = s.id AND sc.category_slug = 'broad'
        )
      ORDER BY CASE
        WHEN s.classification_method = 'direct' THEN 0
        WHEN s.classification_method = 'ai' THEN 1
        WHEN s.classification_method = 'keyword' THEN 2
        ELSE 3
      END ASC,
      s.trending_score DESC
      LIMIT 96
    `).all() as { detail: string }[];

    expect(plan.some((row) => row.detail.includes('skills_catalog_category_rank_idx'))).toBe(true);
    expect(plan.some((row) => row.detail.includes('TEMP B-TREE'))).toBe(false);
  });

  it('backfills predefined category snapshot rows on first read', async () => {
    const sqlite = createCategoryStatsDb();
    sqlite.exec(`
      INSERT INTO skills (
        id, visibility, classification_method, trending_score, last_commit_at, updated_at, indexed_at
      )
      VALUES
        ('skill-1', 'public', 'direct', 50, 2200, 2100, 2000),
        ('skill-2', 'public', 'ai', 80, NULL, 3200, 3000),
        ('skill-3', 'private', 'direct', 999, 9999, 9999, 9999),
        ('skill-4', 'public', 'keyword', 30, 2600, 2500, 2400);

      INSERT INTO skill_categories (skill_id, category_slug)
      VALUES
        ('skill-1', 'git'),
        ('skill-2', 'git'),
        ('skill-3', 'git'),
        ('skill-4', 'security');
    `);

    const { db } = wrapSqliteD1(sqlite);
    const stats = await getCategoryStats({
      DB: db,
      R2: undefined,
    });

    expect(stats.git).toBe(2);
    expect(stats.security).toBe(1);
    expect(sqlite.prepare(`
      SELECT category_slug, public_skill_count
      FROM category_public_stats
      WHERE category_slug IN ('git', 'security')
      ORDER BY category_slug ASC
    `).all()).toEqual([
      {
        category_slug: 'git',
        public_skill_count: 2,
      },
      {
        category_slug: 'security',
        public_skill_count: 1,
      },
    ]);
  });

  it('resyncs predefined category snapshot rows that exist with license_reviewed = 0', async () => {
    const sqlite = createCategoryStatsDb();
    sqlite.exec(`
      INSERT INTO skills (id, visibility, classification_method, trending_score, updated_at, indexed_at)
      VALUES ('skill-1', 'public', 'direct', 50, 2000, 2000);
      INSERT INTO skill_categories (skill_id, category_slug) VALUES ('skill-1', 'git');
      INSERT INTO category_public_stats (category_slug, public_skill_count, license_reviewed, updated_at)
      VALUES ('git', 99, 0, 1000);
    `);
    const { db } = wrapSqliteD1(sqlite);
    const stats = await getCategoryStats({ DB: db, R2: undefined });
    expect(stats.git).toBe(1);
    expect(sqlite.prepare("SELECT license_reviewed, public_skill_count FROM category_public_stats WHERE category_slug = 'git'").get())
      .toEqual({ license_reviewed: 1, public_skill_count: 1 });
  });
});
