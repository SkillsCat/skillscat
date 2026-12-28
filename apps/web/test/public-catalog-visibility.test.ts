import { POST as trackAccess } from '../src/routes/api/skills/access/+server';
import { getCurrentPublicSkillSlugs } from '../src/lib/server/skill/visibility';
import { describe, expect, it } from 'vitest';
import { getRecentSkillsPaginated, getTopSkillsPaginated, getSkillsByCategory } from '../src/lib/server/db/business/lists';
import { hydrateCachedSkills } from '../src/lib/server/db/shared/skills';
import { createMigratedDb } from './helpers/migrated-db';

describe('catalogue rows hidden at the source', () => {
  it('validates warmed OpenClaw lists in a single query even above 100 native slugs', async () => {
    const { sqlite, db, queries } = createMigratedDb();
    try {
      sqlite.exec(`
        INSERT INTO skills(id,name,slug,visibility) VALUES
          ('ok','ok','demo/ok','public'),('hidden','hidden','demo/hidden','public'),
          ('withdrawn','withdrawn','demo/withdrawn','private'),('bad','bad','demo/bad','public');
        UPDATE skills SET github_hidden_visibility='public' WHERE id='hidden';
        INSERT INTO skill_security_state(skill_id,report_risk_level) VALUES ('bad','fatal');
      `);
      const slugs = ['demo/ok', 'demo/hidden', 'demo/withdrawn', 'demo/bad',
        ...Array.from({ length: 120 }, (_, i) => 'demo/absent' + i)];
      expect(await getCurrentPublicSkillSlugs(db, slugs)).toEqual(new Set(['demo/ok']));
      expect(queries).toHaveLength(1);
      expect(queries[0].params).toHaveLength(1);
      const plan = sqlite.prepare('EXPLAIN QUERY PLAN ' + queries[0].sql).all(...queries[0].params);
      expect(JSON.stringify(plan)).toContain('skills_visibility_slug_idx (visibility=? AND slug=?)');
    } finally { sqlite.close(); }
  });

  it('returns 400 for invalid access payloads before any tracking', async () => {
    for (const body of ['{bad', 'null', '{"skillId":2}', '{"skillId":"   "}']) {
      const request = new Request('https://skills.cat/api/skills/access', { method: 'POST', body });
      await expect(trackAccess({ request } as never)).rejects.toMatchObject({ status: 400 });
    }
  });

  it('filters upstream-hidden rows before paging, including cached and categorical IDs', async () => {
    const { sqlite, db } = createMigratedDb();
    try {
      sqlite.exec(`INSERT INTO categories(id,name,slug) VALUES ('test','Test','test')`);
      for (let i = 1; i <= 6; i++) {
        const id = 'skill-' + i;
        sqlite.prepare(`INSERT INTO skills(id,name,slug,visibility,quality_status,stars,trending_score,indexed_at,updated_at,first_published_at,github_hidden_visibility)
          VALUES (?,?,?,'public','eligible',?,?,?,?,?,?)`).run(id, id, 'demo/' + id, i, i, i, i, i, i === 2 ? 'public' : null);
        sqlite.prepare("INSERT INTO skill_categories(skill_id,category_slug) VALUES (?, 'test')").run(id);
      }
      const env = { DB: db };
      const pages = [
        await getRecentSkillsPaginated(env, 2, 3),
        await getTopSkillsPaginated(env, 2, 3),
        await getSkillsByCategory(env, 'test', 3, 3),
      ];
      for (const page of pages) {
        expect(page.skills.map(skill => skill.id)).not.toContain('skill-2');
        expect(page.skills).toHaveLength(2);
        expect(page.total).toBe(5);
      }
      sqlite.exec("UPDATE skills SET github_hidden_visibility = 'public' WHERE id = 'skill-1'");
      expect((await hydrateCachedSkills(db, pages[0].skills, true)).map(s => s.id)).not.toContain('skill-1');
    } finally { sqlite.close(); }
  });
});
