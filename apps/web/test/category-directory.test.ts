import { describe, expect, it, vi } from 'vitest';

import { CATEGORIES } from '../src/lib/constants/categories';
import { load } from '../src/routes/categories/+page.server';
import { createMigratedDb } from './helpers/migrated-db';

vi.mock('$lib/server/cache', () => ({
  getCached: async (_key: string, build: () => Promise<unknown>) => ({ hit: false, data: await build() }),
}));

describe('category directory on a cache miss', () => {
  it.each([0, 20, CATEGORIES.length])('can render with %i pending snapshots without rebuilding counters', async pending => {
    const { sqlite, db, queries, batches } = createMigratedDb();
    try {
      const insert = sqlite.prepare(`
        INSERT INTO category_public_stats (category_slug, public_skill_count, license_reviewed)
        VALUES (?, 8, ?)
      `);
      CATEGORIES.forEach((cat, i) => insert.run(cat.slug, Number(i >= pending)));
      sqlite.exec(`
        INSERT INTO categories (id, slug, name, type)
        VALUES ('reviewed', 'reviewed', 'Reviewed', 'ai-suggested'),
               ('pending', 'pending', 'Pending', 'ai-suggested');
      `);
      insert.run('reviewed', 1);
      insert.run('pending', 0);
      const before = sqlite.prepare('SELECT total_changes() AS n').get();
      const result = await load({
        request: new Request('https://skills.cat/categories'),
        platform: { env: { DB: db } },
        locals: {},
        setHeaders: vi.fn(),
      } as never);
      expect(result.categories.map(c => c.slug)).toEqual(CATEGORIES.map(c => c.slug));
      expect(result.dynamicCategories.map(c => c.slug)).toEqual(['reviewed']);
      const after = sqlite.prepare('SELECT total_changes() AS n').get();
      expect(after).toEqual(before);
      expect(batches).toEqual([]);
      expect(queries).toHaveLength(2); // License revision and the bounded dynamic list.
      expect(queries.some(({ sql }) => /\b(?:skills|skill_categories)\b/.test(sql))).toBe(false);
    } finally {
      sqlite.close();
    }
  });
});
