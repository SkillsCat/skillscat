import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveRegistrySearch } from '../src/lib/server/registry/search';
import { createMigratedDb } from './helpers/migrated-db';

function setup() {
  const { sqlite, db, queries } = createMigratedDb();
  sqlite.exec(`
    INSERT INTO skills(id, name, slug, trending_score) VALUES
      ('a', 'Demo One', 'example/first', 3),
      ('b', 'Demo Two', 'example/second', 2),
      ('c', 'Demo Three', 'example/third', 1);
  `);
  const entries = new Map<string, Response>();
  const remove = vi.fn(async (request: Request) => entries.delete(request.url));
  vi.stubGlobal('caches', { default: {
    match: async (req: Request) => entries.get(req.url)?.clone(),
    put: async (req: Request, response: Response) => { entries.set(req.url, response); },
    delete: remove,
  } });
  const read = async (query = 'demo') => {
    const tasks: Promise<unknown>[] = [];
    const result = await resolveRegistrySearch({
      db, request: new Request('https://skills.cat/registry/search'), locals: {} as App.Locals,
      waitUntil: promise => tasks.push(promise),
    }, { query, category: '', limit: 2, offset: 0, includePrivate: false });
    await Promise.all(tasks);
    return result;
  };
  return { sqlite, db, queries, read, remove, entries };
}

afterEach(() => vi.unstubAllGlobals());

describe('registry search cache visibility recheck', () => {
  it('confirms the cached IDs and gate in one bounded read', async () => {
    const { sqlite, queries, read, remove } = setup();
    try {
      expect((await read()).cacheStatus).toBe('MISS');
      queries.length = 0;
      const hit = await read();
      expect(hit.cacheStatus).toBe('HIT');
      expect(hit.data.skills.map(skill => skill.id)).toEqual(['a', 'b']);
      expect(queries).toHaveLength(1);
      expect(queries[0].sql).toContain('skills_visibility_id_idx');
      expect(queries[0].sql).toContain('skill_security_state');
      const plan = sqlite.prepare('EXPLAIN QUERY PLAN ' + queries[0].sql)
        .all(...queries[0].params).map(row => row.detail).join('\n');
      expect(plan).toContain('SEARCH gate USING INDEX skill_security_state_blocked_idx (skill_id=?)');
      expect(plan).not.toMatch(/SCAN (?:s|gate)\b/);
      expect(remove).not.toHaveBeenCalled();
    } finally { sqlite.close(); }
  });

  it.each([
    "UPDATE skills SET visibility = 'private' WHERE id = 'a'",
    "UPDATE skills SET license_status = 'unavailable' WHERE id = 'a'",
    "INSERT INTO skill_security_state(skill_id, report_risk_level) VALUES ('a', 'fatal')",
    "INSERT INTO skill_security_state(skill_id, vt_last_stats) VALUES ('a', json_object('malicious',1))"
  ])('replaces withdrawn entries on the first hit, even with waitUntil (%s)', async mutation => {
    const { sqlite, read, remove } = setup();
    try {
      expect((await read()).data.total).toBe(3);
      sqlite.exec(mutation);
      const result = await read();
      expect(result.cacheStatus).toBe('MISS');
      expect(result.data.total).toBe(2);
      expect(result.data.skills.map(skill => skill.id)).toEqual(['b', 'c']);
      expect(remove).toHaveBeenCalled();
    } finally { sqlite.close(); }
  });

  it('refreshes the public total for other pages when the first page loses a skill', async () => {
    const { sqlite, db, read } = setup();
    try {
      sqlite.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<21)
        INSERT INTO skills (id, name, slug) SELECT 'extra-'||i, 'Extra', 'ex/'||i FROM n`);
      expect((await read('')).data.total).toBe(24);
      sqlite.exec("UPDATE skills SET visibility='private' WHERE id='a'");
      expect((await read('')).data.total).toBe(23);
      const next = await resolveRegistrySearch({
        db, request: new Request('https://skills.cat/registry/search'), locals: {} as App.Locals,
      }, { query: '', category: '', limit: 10, offset: 10, includePrivate: false });
      expect(next.data.total).toBe(23);
    } finally { sqlite.close(); }
  });

  it('does not return cached metadata when the recheck fails', async () => {
    const { db, sqlite, read } = setup();
    try {
      await read();
      vi.spyOn(db, 'prepare').mockImplementationOnce(() => { throw new Error('D1 unavailable'); });
      await expect(read()).rejects.toThrow('D1 unavailable');
    } finally { sqlite.close(); }
  });

  it('merges the public index with live grants, caching only the public total', async () => {
    const { sqlite, db, entries, queries } = setup();
    try {
      sqlite.exec(`
        INSERT INTO skills(id, name, slug, trending_score, visibility, owner_id) VALUES
          ('mine', 'Private memo', 'me/memo', 4, 'private', 'me'),
          ('link', 'Link', 'me/link', 1, 'unlisted', 'me'),
          ('other', 'Other', 'them/other', 1, 'private', 'them'),
          ('shared', 'Share', 'them/share', 3, 'private', 'them'),
          ('blocked', 'Restricted', 'me/no', 5, 'private', 'me');
        INSERT INTO skill_security_state(skill_id, report_risk_level) VALUES ('blocked', 'fatal');
        INSERT INTO skill_permissions(id, skill_id, grantee_type, grantee_id, permission, granted_by)
          VALUES ('grant','shared','user','me','read','them');
      `);
      const readMixed = async (user: string, offset = 0) => {
        const tasks: Promise<unknown>[] = [];
        const result = await resolveRegistrySearch({
          db, request: new Request('https://skills.cat/registry/search?include_private=true'),
          locals: { auth: async () => ({ user: { id: user } }) } as App.Locals,
          waitUntil: promise => tasks.push(promise),
        }, { query: '', category: '', limit: 2, offset, includePrivate: true });
        await Promise.all(tasks);
        expect(result.cacheStatus).toBe('BYPASS');
        expect(result.cacheControl).toBe('no-store');
        return result.data;
      };
      const first = await readMixed('me');
      expect(first.total).toBe(6);
      expect(first.skills.map(s => s.id)).toEqual(['mine', 'a']);
      const page = queries.find(q => q.sql.includes('UNION ALL') && /ORDER BY\s+s\.trending_score/.test(q.sql))!;
      const plan = sqlite.prepare('EXPLAIN QUERY PLAN ' + page.sql).all(...page.params).map(r => r.detail).join('\n');
      expect(plan).toContain('skills_catalog_public_rank_idx');
      expect(plan).toContain('MERGE (UNION ALL)');
      expect(entries.size).toBe(1);
      const [[key, value]] = [...entries];
      expect(key).toContain('registry:public-search-count:v1');
      expect(await value.clone().json()).toBe(3);

      queries.length = 0;
      expect((await readMixed('me', 2)).skills.map(s => s.id)).toEqual(['shared', 'b']);
      sqlite.exec("DELETE FROM skill_permissions WHERE id='grant'");
      const revoked = await readMixed('me');
      expect(revoked.total).toBe(5);
      expect((await readMixed('no-grants')).total).toBe(3);
      expect(queries.some(q => q.sql.includes('COUNT(*) as total FROM skills s INDEXED BY'))).toBe(false);
      expect(entries.size).toBe(1);
    } finally { sqlite.close(); }
  });

  it('separates query fragments in Cache API keys', async () => {
    const { sqlite, read } = setup();
    try {
      await read('demo#alpha');
      expect((await read('demo#beta')).cacheStatus).toBe('MISS');
    } finally { sqlite.close(); }
  });
});
