import { describe, expect, it, vi } from 'vitest';
import { getSkillsByCategory } from '../src/lib/server/db/business/lists';
import { getLightweightRecommendedSkills } from '../src/lib/server/db/business/recommend';
import { resolveRegistrySearch } from '../src/lib/server/registry/search';
import { markSearchDirty, markSearchDirtyBatch } from '../src/lib/server/ranking/search-precompute';
import { loadRecentSkillsSitemapPages } from '../src/lib/server/seo/sitemap';
import { GET as search } from '../src/routes/api/search/+server';
import { createMigratedDb } from './helpers/migrated-db';

function fixture() {
  const context = createMigratedDb();
  context.sqlite.exec(`
    WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n < 100)
    INSERT INTO skills(id, name, slug, repo_owner, repo_name, stars, trending_score, classification_method, description, quality_status, license_status)
    SELECT printf('s%03d',n), 'Skill '||n, 'example/'||n, 'example', 'repo-'||n, n, n, 'direct', 'Useful instructions', 'eligible', 'redistributable'
    FROM seq;
  `);
  return context;
}

describe('public query cost regressions', () => {
  it('avoids writes to already pending search work and preserves retry deadlines', async () => {
    const { db, sqlite } = fixture();
    try {
      const state = () => sqlite.prepare('SELECT dirty, next_update_at, updated_at FROM skill_search_state WHERE skill_id = ?').get('s001');
      await markSearchDirty(db, 's001', 100);
      await markSearchDirtyBatch(db, ['s001', 's001'], 200);
      expect(sqlite.prepare('SELECT changes() AS n').get()?.n).toBe(0);
      expect(state()).toEqual({ dirty: 1, next_update_at: 100, updated_at: 100 });
      sqlite.exec("UPDATE skill_search_state SET next_update_at = 900, fail_count = 1");
      await markSearchDirty(db, 's001', 300);
      expect(sqlite.prepare('SELECT changes() AS n').get()?.n).toBe(0);
      expect(state()?.next_update_at).toBe(900);
      sqlite.exec("UPDATE skill_search_state SET fail_count = 0");
      await markSearchDirty(db, 's001', 400);
      expect(state()?.next_update_at).toBe(400);
      sqlite.exec("UPDATE skill_search_state SET dirty = 0, next_update_at = NULL");
      await markSearchDirtyBatch(db, ['s001'], 500);
      expect(state()).toEqual({ dirty: 1, next_update_at: 500, updated_at: 500 });
    } finally {
      sqlite.close();
    }
  });

  it.each([false, true])('keeps category paging exact with a stale count and a skewed ranking (%s)', async (tailOnly) => {
    const { sqlite, db, queries } = fixture();
    try {
      sqlite.exec(`INSERT INTO skill_categories(skill_id, category_slug)
        SELECT id, 'dev' FROM skills WHERE ${tailOnly ? 'stars <= 25' : 'stars % 2 = 0'};
        UPDATE skills SET visibility = 'unlisted' WHERE stars % 5 = 0;
        INSERT INTO category_public_stats(category_slug, public_skill_count, license_reviewed) VALUES ('dev', 9000, 1);`);
      const liveIds = sqlite.prepare(`SELECT s.id FROM skills s JOIN skill_categories sc ON sc.skill_id = s.id
        WHERE sc.category_slug = 'dev' AND s.visibility = 'public' ORDER BY s.trending_score DESC, s.id`).all().map(r => r.id);
      const page = await getSkillsByCategory({ DB: db }, 'dev', 3, 2);
      expect(page.skills.map(r => r.id)).toEqual(liveIds.slice(2, 5));
      expect(page.total).toBe(liveIds.length);
      expect(queries.some(q => q.sql.includes('WITH head AS'))).toBe(true);
      expect(queries.some(q => q.sql.includes('WITH members AS MATERIALIZED'))).toBe(tailOnly);
      expect(await getSkillsByCategory({ DB: db }, 'dev', 3, 200)).toEqual({ skills: [], total: liveIds.length });
    } finally {
      sqlite.close();
    }
  });

  it('shares fresh IDs across source skills and rechecks current cards on a cache hit', async () => {
    const { sqlite, db, queries } = fixture();
    const cache = new Map<string, Response>();
    vi.stubGlobal('caches', { default: {
      match: async (r: Request) => cache.get(r.url)?.clone(),
      put: async (r: Request, response: Response) => { cache.set(r.url, response); },
    } });
    try {
      sqlite.exec("INSERT INTO skill_categories(skill_id, category_slug) SELECT id, 'dev' FROM skills WHERE stars <= 16");
      const read = (id: string, categories: string[], publicSource = true) =>
        getLightweightRecommendedSkills({ DB: db }, id, categories, '', 12, undefined, false, publicSource ? {} : undefined);
      const first = await read('s016', ['dev', 'tools']);
      expect(first).toHaveLength(12);
      expect(first.map(r => r.id)).not.toContain('s016');
      expect(first[0].id).toBe('s015');
      sqlite.exec(`UPDATE skills SET visibility = 'private' WHERE id = 's015';
        UPDATE skills SET quality_status = 'low_quality' WHERE id = 's014';
        UPDATE skills SET origin_relation_type = 'historical_copy_of' WHERE id = 's013';
        DELETE FROM skill_categories WHERE skill_id = 's012';
        UPDATE skills SET name = 'Current title' WHERE id = 's016';`);
      queries.length = 0;
      const second = await read('s011', ['tools', 'dev']);
      expect(second[0]).toMatchObject({ id: 's016', name: 'Current title' });
      expect(second.some(r => ['s015','s014','s013','s012','s011'].includes(r.id))).toBe(false);
      expect(queries.some(q => q.sql.includes('WITH recent AS'))).toBe(false);
      await read('s011', ['tools', 'dev'], false);
      expect(queries.some(q => q.sql.includes('WITH recent AS'))).toBe(true);
    } finally {
      vi.unstubAllGlobals();
      sqlite.close();
    }
  });

  it('hydrates only the final recommendations after overlap, freshness and repo diversity are applied', async () => {
    const { sqlite, db, queries } = fixture();
    try {
      sqlite.exec(`
        UPDATE skills SET created_at = 1, indexed_at = 1;
        UPDATE skills SET visibility = 'private' WHERE id = 's002';
        UPDATE skills SET quality_status = 'low_quality' WHERE id = 's003';
        UPDATE skills SET repo_name = 'shared', skill_path = id, trending_score = 100 WHERE id IN ('s004','s005','s006');
        UPDATE skills SET repo_owner = 'another', created_at = unixepoch() * 1000 WHERE id = 's080';
        INSERT INTO skill_categories(skill_id, category_slug) SELECT id, 'dev' FROM skills;
        INSERT INTO skill_categories(skill_id, category_slug) SELECT id, 'ops' FROM skills WHERE stars BETWEEN 2 AND 6;
        INSERT INTO category_public_stats(category_slug, public_skill_count, license_reviewed, top_skill_ids_json)
        VALUES ('dev', 100, 1, (SELECT json_group_array(id) FROM (SELECT id FROM skills ORDER BY id LIMIT 24))),
          ('ops', 5, 1, '["s002","s003","s004","s005","s006"]');
        INSERT INTO authors(id, github_id, username, avatar_url) VALUES
          ('first', 1, 'example', 'old.png'), ('second', 2, 'example', 'current.png'), ('last', 3, 'example', '');
      `);
      const cards = await getLightweightRecommendedSkills({ DB: db }, 's001', ['dev', 'ops'], '', 3);
      const expectedIds = ['s004', 's005', 's080'];
      expect(cards.map(card => card.id)).toEqual(expectedIds);
      expect(cards.map(card => card.authorAvatar)).toEqual(['current.png', 'current.png', undefined]);
      expect(cards.map(card => card.categories)).toEqual([['dev', 'ops'], ['dev', 'ops'], ['dev']]);
      const cardQueries = queries.filter(query => query.sql.includes('s.description'));
      expect(cardQueries).toHaveLength(1);
      expect(cardQueries[0].params).toEqual(expectedIds);
      const plan = sqlite.prepare('EXPLAIN QUERY PLAN ' + cardQueries[0].sql).all(...cardQueries[0].params);
      expect(plan.map(row => row.detail).join('\n')).toMatch(/SEARCH s USING INDEX skills_visibility_id_idx \(visibility=\? AND id=\?\)/);
    } finally {
      sqlite.close();
    }
  });

  it('seeks matching IDs for search and sitemap, and uses all four public registry prefix indexes', async () => {
    const { sqlite, db, queries } = fixture();
    const plan = (fragment: string) => {
      const query = queries.find(q => q.sql.includes(fragment))!;
      return sqlite.prepare('EXPLAIN QUERY PLAN ' + query.sql).all(...query.params).map(row => row.detail).join('\n');
    };
    try {
      sqlite.exec("INSERT INTO skill_search_prefixes(skill_id, prefix, weight) VALUES ('s001', 'dep', 5)");
      const url = new URL('http://localhost/api/search?q=dep&limit=10');
      expect((await search({ url, platform: { env: { DB: db } } } as never)).status).toBe(200);
      expect(plan('WITH matched_prefixes')).toMatch(/SEARCH s USING INDEX .*id=\?/);
      expect(await loadRecentSkillsSitemapPages(db)).not.toHaveLength(0);
      expect(plan('WITH candidates AS MATERIALIZED')).toMatch(/SEARCH s USING INDEX .*id=\?/);
      const registry = await resolveRegistrySearch({ db, request: new Request('http://localhost'), locals: {} as App.Locals },
        { query: 'missing', offset: 0, limit: 10, category: '', includePrivate: false });
      expect(registry.data.skills).toEqual([]);
      const prefixPlan = plan('WITH raw_candidates');
      for (const col of ['name','slug','repo_owner','repo_name']) {
        expect(prefixPlan).toContain(`skills_visibility_lower_${col}_idx (visibility=? AND <expr>>?`);
      }
    } finally {
      sqlite.close();
    }
  });
});
