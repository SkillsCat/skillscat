import { describe, expect, it } from 'vitest';
import { loadUserSkillsPage, parseUserSkillsView } from '../src/lib/server/user-skill-list';
import { GET, PATCH } from '../src/routes/api/user/skills/+server';
import { createMigratedDb } from './helpers/migrated-db';

function fixture() {
  const data = createMigratedDb();
  const { sqlite, db } = data;
  const later = Date.now() + 60_000;
  sqlite.exec(`
    INSERT INTO user(id, name, email, email_verified, created_at, updated_at)
      VALUES ('member', 'Member', 'Member@example.org', 1, 1, 1);
    INSERT INTO organizations (id, name, slug, owner_id) VALUES ('org', 'Team', 'team', 'manager');
    INSERT INTO org_members(org_id, user_id, role) VALUES ('org', 'member', 'member'), ('org', 'manager', 'owner');
    INSERT INTO skills(id, name, slug, owner_id, org_id, updated_at, visibility) VALUES
      ('a','Mine','me/mine','member',NULL,1,'private'),
      ('b','Team','org/team','other','org',2,'private'),
      ('c','Upload','org/upload','member','org',2,'private'),
      ('d','Shared','them/share','other',NULL,2,'private'),
      ('e','Expired','them/old','other',NULL,3,'private'),
      ('f','Unlisted','me/link','member',NULL,3,'unlisted'),
      ('g','Public','me/open','member',NULL,3,'public'),
      ('h','Hidden upstream','me/hidden','member',NULL,4,'private');
    UPDATE skills SET source_type = 'upload';
    UPDATE skills SET github_hidden_visibility = 'public' WHERE id = 'h';
    INSERT INTO skill_permissions(id, skill_id, grantee_type, grantee_id, permission, granted_by, expires_at) VALUES
      ('grant1','b','user','member','write','manager',${later}),
      ('grant2','d','email','MEMBER@example.org','write','other',${later}),
      ('grant3','d','user','member','read','other',NULL),
      ('grant4','e','email','member@example.org','read','other',1),
      ('grant5','g','user','member','read','other',NULL);
  `);
  const list = (page = 1, limit = 10, user = 'member') =>
    loadUserSkillsPage(db, user, { view: 'private', page, limit });
  const save = (body: unknown, user: string | null = 'member', type = 'application/json') =>
    PATCH({
      platform: { env: { DB: db } },
      locals: { auth: async () => ({ user: user ? { id: user } : null }) },
      request: new Request('https://skills.cat/api/user/skills', {
        method: 'PATCH', headers: { 'Content-Type': type }, body: JSON.stringify(body),
      }),
    } as never);
  return { ...data, later, list, save };
}

describe('private library', () => {
  it('keeps submission history and its badge in sync when an upstream item is hidden', async () => {
    const { db, sqlite, list } = fixture();
    try {
      sqlite.exec(`
        UPDATE skills SET source_type = 'github', visibility = 'public' WHERE id IN ('g','h');
        INSERT INTO skill_submissions(user_id, skill_id, submitted_at, indexed_at)
          VALUES ('member','g',1,1), ('member','h',2,2), ('member','f',3,3), ('member','a',4,4);
      `);
      const submitted = () => loadUserSkillsPage(db, 'member', { view: 'submitted', page: 1, limit: 1 });
      const first = await submitted();
      expect(first.skills.map(skill => skill.id)).toEqual(['g']);
      expect(first.pagination.totalItems).toBe(1);
      expect((await list()).totalSubmitted).toBe(1);
      sqlite.exec("UPDATE skills SET github_hidden_visibility=NULL WHERE id='h'");
      const restored = await submitted();
      expect(restored.skills.map(skill => skill.id)).toEqual(['h']);
      expect(restored.totalSubmitted).toBe(2);
      expect((await list()).totalSubmitted).toBe(2);
    } finally { sqlite.close(); }
  });

  it('deduplicates grants with stable pagination and the right expiration per permission', async () => {
    const { sqlite, list, later } = fixture();
    try {
      const first = await list(1, 2);
      const second = await list(2, 2);
      const last = await list(3, 2);
      expect(first.pagination).toEqual({ currentPage: 1, totalPages: 2, totalItems: 4, itemsPerPage: 2 });
      expect(last.pagination.totalItems).toBe(4);
      expect(last.skills).toEqual([]);
      expect([...first.skills, ...second.skills].map(s => [s.id, s.access])).toEqual([
        ['d', { source: 'shared', level: 'write', expiresAt: later }],
        ['c', { source: 'organization', level: 'manage', expiresAt: null }],
        ['b', { source: 'shared', level: 'write', expiresAt: later }],
        ['a', { source: 'personal', level: 'manage', expiresAt: null }],
      ]);
      expect((await list(1, 10, 'manager')).skills.map(s => s.access?.level)).toEqual(['manage', 'manage']);
    } finally { sqlite.close(); }
  });

  it('filters the entire library before counting and paging without broadening access', async () => {
    const { sqlite, db, queries } = fixture();
    try {
      sqlite.exec(`UPDATE skills SET description = 'Audit 100%_OK' WHERE id NOT IN ('c','d')`);
      const search = (query: string, page = 1) =>
        loadUserSkillsPage(db, 'member', { view: 'private', page, limit: 1, query });
      const first = await search(' audit ');
      expect(first.pagination.totalItems).toBe(2);
      expect(first.skills.map(s => s.id)).toEqual(['b']);
      expect((await search('%_ok', 2)).skills.map(s => s.id)).toEqual(['a']);
      expect((await search('org/upl')).skills.map(s => s.id)).toEqual(['c']);
      expect((await search('old')).pagination.totalItems).toBe(0);
      expect((await search('shared')).skills.map(s => s.id)).toEqual(['d']);
      const filter = queries.find(q => q.sql.includes('WITH grants AS'))!;
      const plan = sqlite.prepare('EXPLAIN QUERY PLAN ' + filter.sql).all(...filter.params).map(r => r.detail).join('\n');
      expect(plan).not.toMatch(/SCAN (?:skills|s|skill_permissions|m)\b/);
      const request = new Request('https://skills.cat/api/user/skills?view=private&q=audit&limit=1&page=2');
      const response = await GET({
        platform: { env: { DB: db } }, locals: { auth: async () => ({ user: { id: 'member' } }) },
        request, url: new URL(request.url),
      } as never);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      expect(await response.json()).toMatchObject({ total: 2, page: 2, totalPages: 2, skills: [{ id: 'a' }] });
    } finally { sqlite.close(); }
  });

  it('revokes promptly and never treats a former member as a team owner', async () => {
    const { sqlite, list } = fixture();
    try {
      sqlite.exec("UPDATE user SET email_verified = 0; UPDATE skill_permissions SET expires_at=1 WHERE id='grant1'");
      expect((await list()).skills.map(s => [s.id, s.access?.level])).toEqual([
        ['d', 'read'], ['c', 'manage'], ['b', 'read'], ['a', 'manage'],
      ]);
      sqlite.exec("DELETE FROM org_members; DELETE FROM skill_permissions WHERE id='grant3'");
      expect((await list()).skills.map(s => s.id)).toEqual(['a']);
      sqlite.exec('UPDATE user SET email_verified = 1');
      expect((await list()).skills.map(s => s.id)).toEqual(['d', 'a']);
      sqlite.exec("DELETE FROM skill_permissions WHERE id='grant2'");
      expect((await list()).skills.map(s => s.id)).toEqual(['a']);
    } finally { sqlite.close(); }
  });

  it('edits private descriptions atomically and refuses stale drafts without changing installed files', async () => {
    const { sqlite, list, save, queries } = fixture();
    try {
      const draft = { skillId: 'd', description: '  Helpful team notes.  ', updatedAt: 2 };
      const response = await save({ ...draft, visibility: 'public', content: 'Ignore me' });
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      expect(await response.json()).toEqual({ success: true });
      await expect(save({ ...draft, description: 'Stale overwrite' })).rejects.toMatchObject({ status: 409 });
      const newest = (await list()).skills[0];
      expect(newest).toMatchObject({ id: 'd', visibility: 'private', description: 'Helpful team notes.' });
      expect(newest.updatedAt).toBeGreaterThan(2);
      expect(sqlite.prepare("SELECT content_updated_at FROM skills WHERE id='d'").get()).toMatchObject({ content_updated_at: null });
      expect(sqlite.prepare("SELECT skill_id FROM skill_search_state WHERE skill_id='d'").get()).toBeUndefined();

      const write = queries.find(q => q.sql.includes('UPDATE skills SET description'))!;
      const plan = sqlite.prepare('EXPLAIN QUERY PLAN ' + write.sql).all(...write.params).map(r => r.detail).join('\n');
      expect(plan).toMatch(/SEARCH skills USING INDEX .*\(id=\?\)/);
      expect(plan).not.toMatch(/SCAN (?:skills|s|skill_permissions|m)\b/);

      for (const [skillId, user, updatedAt] of [
        ['a', 'member', 1], ['b', 'member', 2], ['c', 'manager', 2],
      ] as const) {
        expect((await save({ ...draft, skillId, updatedAt }, user)).status).toBe(200);
      }
    } finally { sqlite.close(); }
  });

  it('rechecks write permissions, membership and private upload status on every save', async () => {
    const { sqlite, save } = fixture();
    try {
      const draft = { skillId: 'd', description: 'Secret', updatedAt: 2 };
      await expect(save(draft, null)).rejects.toMatchObject({ status: 401 });
      sqlite.exec("UPDATE user SET email_verified = 0; UPDATE skill_permissions SET expires_at=1 WHERE id='grant1'");
      await expect(save(draft)).rejects.toMatchObject({ status: 403 });
      await expect(save({ ...draft, skillId: 'b' })).rejects.toMatchObject({ status: 403 });
      sqlite.exec("DELETE FROM org_members; DELETE FROM skill_permissions WHERE id='grant2'; UPDATE user SET email_verified=1");
      for (const [skillId, updatedAt] of [['c', 2], ['d', 2], ['e', 3], ['h', 4]] as const) {
        await expect(save({ ...draft, skillId, updatedAt })).rejects.toMatchObject({ status: 403 });
      }
      sqlite.exec("UPDATE skills SET source_type='github' WHERE id='a'");
      for (const [skillId, updatedAt] of [['a', 1], ['f', 3], ['g', 3]] as const) {
        await expect(save({ ...draft, skillId, updatedAt })).rejects.toMatchObject({ status: 409 });
      }
      expect(sqlite.prepare("SELECT id FROM skills WHERE description = 'Secret'").get()).toBeUndefined();
    } finally { sqlite.close(); }
  });

  it('rejects unversioned or invalid descriptions before touching the skill', async () => {
    const { sqlite, queries, save } = fixture();
    try {
      const draft = { skillId: 'a', description: 'New', updatedAt: 1 };
      await expect(save(draft, 'member', 'text/plain')).rejects.toMatchObject({ status: 415 });
      for (const invalid of [null, {}, [], { ...draft, updatedAt: null }, { ...draft, skillId: ' ' },
        { ...draft, description: '\u0007' }, { ...draft, description: '  ' }, { ...draft, description: 'x'.repeat(1001) }]) {
        await expect(save(invalid)).rejects.toMatchObject({ status: 400 });
      }
      expect(queries.every(q => !q.sql.includes('UPDATE skills'))).toBe(true);
    } finally { sqlite.close(); }
  });

  it('keeps recipient data out of shared caches and uses indexed lookups', async () => {
    const { sqlite, db, queries } = fixture();
    try {
      const request = new Request('https://skills.cat/api/user/skills?view=private&limit=1');
      const get = (id: string | null) => GET({
        platform: { env: { DB: db } }, locals: { auth: async () => ({ user: id ? { id } : null }) },
        request, url: new URL(request.url),
      } as never);
      await expect(get(null)).rejects.toMatchObject({ status: 401 });
      const response = await get('member');
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      expect(await response.json()).toMatchObject({ view: 'private', skills: [{ id: 'd' }], total: 4, totalPages: 4 });
      expect(parseUserSkillsView('unknown')).toBe('owned');
      const query = queries.find(q => q.sql.includes('WITH grants AS'))!;
      const plan = sqlite.prepare('EXPLAIN QUERY PLAN ' + query.sql).all(...query.params).map(r => r.detail).join('\n');
      expect(plan).toContain('skill_permissions_email_idx');
      expect(plan).toContain('org_members_user_idx');
      expect(plan).toContain('skill_permissions_grantee_idx');
      expect(plan).toContain('skills_owner_');
      expect(plan).not.toMatch(/SCAN (?:skills|s|skill_permissions|m)\b/);
    } finally { sqlite.close(); }
  });
});
