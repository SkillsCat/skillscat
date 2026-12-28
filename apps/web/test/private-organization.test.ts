import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMigratedDb } from './helpers/migrated-db';
import { GET as listOrgs, POST as createOrg } from '../src/routes/api/orgs/+server';
import { GET as getOrg, PUT as editOrg } from '../src/routes/api/orgs/[slug]/+server';
import { load as loadProfile } from '../src/routes/org/[slug]/+page.server';
import { load as loadOrgSettings } from '../src/routes/org/[slug]/settings/+layout.server';
import { load as loadSettingsSkills } from '../src/routes/org/[slug]/settings/skills/+page.server';
import { load as loadMembers } from '../src/routes/org/[slug]/settings/members/+page.server';
import { load as loadBookmarks } from '../src/routes/bookmarks/+page.server';
import { GET as getFavorites } from '../src/routes/api/favorites/+server';
import { GET as getPage } from '../src/routes/api/orgs/[slug]/page/+server';
import { GET as members } from '../src/routes/api/orgs/[slug]/members/+server';
import { GET as skills } from '../src/routes/api/orgs/[slug]/skills/+server';
import { POST as verify } from '../src/routes/api/orgs/[slug]/verify/+server';
import { PUT as setVisibility } from '../src/routes/api/skills/[id]/visibility/+server';
import { POST as upload } from '../src/routes/api/skills/upload/+server';
import { resolveOpenClawOwnerContext } from '../src/lib/server/openclaw/identity';
import { getSkillBySlug } from '../src/lib/server/db/business/detail';
import { loadUserSkillsPage } from '../src/lib/server/user-skill-list';

function scenario() {
  const { db, sqlite } = createMigratedDb();
  const cache = new Map<string, Response>();
  const put = vi.fn(async (req: Request, data: Response) => { cache.set(req.url, data); });
  vi.stubGlobal('caches', { default: {
    match: async (req: Request) => cache.get(req.url)?.clone(), put,
    delete: async (req: Request) => cache.delete(req.url),
  } });
  const network = vi.fn(async () => { throw new Error('External requests are disabled in this test'); });
  vi.stubGlobal('fetch', network);
  sqlite.exec(`
    INSERT INTO user(id, name, email, email_verified, created_at, updated_at)
      VALUES ('owner','Ann','ann@example.org',1,1,1), ('member','Bob','bob@example.org',1,1,1),
        ('reader','Read','reader@example.org',1,1,1);
    INSERT INTO organizations(id, name, slug, display_name, owner_id) VALUES ('before','original','original','Original','owner');
    INSERT INTO org_members(org_id, user_id, role) VALUES ('before','owner','owner');
  `);
  const event = (slug: string, user: string | null, init: RequestInit = {}) => {
    const url = new URL('https://skills.cat/api/orgs/' + slug);
    return {
      url, params: { slug, id: 'upload' }, request: new Request(url, init),
      platform: { env: { DB: db, R2: {}, GITHUB_TOKEN: 'local-fixture' } },
      locals: { auth: async () => user ? { user: { id: user } } : null },
    } as never;
  };
  const create = (user = 'owner', visibility = 'private') => createOrg(event('', user, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Internal design', slug: '', visibility, requestId: 'aaaaaaaa-bbbb-4ccc-9ddd-eeeeeeeeeeee' }),
  }));
  const team = async () => {
    const result = await create();
    const data = await result.json() as { slug: string; orgId: string; visibility: string };
    sqlite.prepare("INSERT INTO org_members(org_id,user_id,role) VALUES (?, 'member','member')").run(data.orgId);
    sqlite.prepare(`INSERT INTO skills(id,name,slug,org_id,owner_id,visibility,source_type)
      VALUES ('upload','Internal review',?,?,'owner','private','upload')`).run(data.slug + '/review', data.orgId);
    return data;
  };
  return { db, sqlite, cache, put, network, event, create, team };
}

afterEach(() => vi.unstubAllGlobals());

describe('private organizations', () => {
  it('keeps the second skill page member-only and counts one seat per account even with two linked authors', async () => {
    const { sqlite, db, team, put } = scenario();
    try {
      const { slug, orgId } = await team();
      sqlite.exec(`INSERT INTO authors(id, github_id, username, user_id)
        VALUES ('a1',111,'author-one','member'),('a2',222,'author-two','member')`);
      const insert = sqlite.prepare(`INSERT INTO skills(id,name,slug,org_id,visibility,source_type,stars)
        VALUES (?, 'Example', ?, ?, 'private', 'upload', ?)`);
      for (let i = 1; i <= 22; i++) insert.run(`test-${i}`, `${slug}/test-${i}`, orgId, i);

      const load = (page: number) => loadProfile({
        url: new URL(`https://skills.cat/org/${slug}?page=${page}`),
        params: { slug }, locals: { auth: async () => ({ user: { id: 'member' } }) },
        platform: { env: { DB: db } }, setHeaders: vi.fn(),
      } as never);
      const first = await load(1);
      const second = await load(2);
      expect(first.members).toHaveLength(2);
      expect(first.members.find(m => m.userId === 'member')?.githubUsername).toBeNull();
      expect(first.org).toMatchObject({ skillCount: 23, memberCount: 2 });
      expect(first.skills).toHaveLength(20);
      expect(second.skills.map(s => s.id)).toEqual(['test-2', 'test-1', 'upload']);
      expect(new Set([...first.skills, ...second.skills].map(s => s.id)).size).toBe(23);
      const roster = await loadMembers({
        url: new URL(`https://skills.cat/org/${slug}/settings/members`),
        parent: async () => ({ settingsOrg: { id: orgId }, orgRole: 'owner' }),
        locals: { auth: async () => ({ user: { id: 'owner' } }) }, platform: { env: { DB: db } },
      } as never);
      expect(roster.members).toHaveLength(2);
      expect(put).not.toHaveBeenCalled();
      await expect(load(3)).rejects.toMatchObject({ status: 302, location: `/org/${slug}` });
      sqlite.prepare("DELETE FROM org_members WHERE org_id = ? AND user_id = 'member'").run(orgId);
      expect(await load(2)).toMatchObject({ org: null, members: [], skills: [], errorKind: 'not_found' });
    } finally {
      sqlite.close();
    }
  });

  it('keeps tied rows stable across public pages and isolates private member results from the first page cache', async () => {
    const { sqlite, db, cache, put } = scenario();
    try {
      const insert = sqlite.prepare(`INSERT INTO skills(id,name,slug,org_id,visibility,source_type,stars,created_at)
        VALUES (?, 'Example', ?, 'before', ?, 'upload', 0, 100)`);
      insert.run('internal', 'original/internal', 'private');
      for (let i = 1; i <= 21; i++) insert.run(`skill-${i}`, `original/skill-${i}`, 'public');
      const load = (page: string, user?: string) => loadProfile({
        url: new URL(`https://skills.cat/org/original?page=${page}`),
        params: { slug: 'original' },
        locals: { auth: async () => user ? { user: { id: user } } : null },
        platform: { env: { DB: db } }, setHeaders: vi.fn(),
      } as never);

      const first = await load('1');
      const next = await load('2');
      expect(first.org?.skillCount).toBe(21);
      expect(first.skills).toHaveLength(20);
      expect(next.skills.map(item => item.id)).toEqual(['skill-1']);
      expect(new Set([...first.skills, ...next.skills].map(item => item.id)).size).toBe(21);
      expect((await load('2', 'owner')).skills.map(item => item.id)).toEqual(['skill-1', 'internal']);
      expect((await load('2', 'reader')).skills).toEqual(next.skills);
      expect((await load('2.5')).skills).toEqual(first.skills);
      expect(cache.size).toBe(1);
      expect(put).toHaveBeenCalledTimes(1);
      sqlite.exec("DELETE FROM skills WHERE id = 'skill-1'");
      await expect(load('2')).rejects.toMatchObject({ status: 302, location: '/org/original' });
      await expect(load('2&tab=members')).rejects.toMatchObject({ status: 302, location: '/org/original?tab=members' });
    } finally {
      sqlite.close();
    }
  });

  it('matches settings search across SSR and continuation pages without crossing organizations or stale roles', async () => {
    const { sqlite, event, team } = scenario();
    try {
      const { slug, orgId } = await team();
      const insert = sqlite.prepare(`INSERT INTO skills(id,name,slug,org_id,description,visibility,source_type,stars)
        VALUES (?, 'Duplicate name', ?, ?, ?, 'private', 'upload', ?)`);
      insert.run('outside', 'original/other', 'before', '检查 100%', 50);
      for (let i = 0; i < 22; i++) {
        insert.run(`local-${i}`, `${slug}/example-${i}`, orgId, i === 0 ? '检查 100%' : '检查', i);
      }
      const request = (query: string, page: number, user = 'owner') => {
        const url = new URL('https://skills.cat/api/orgs/' + slug + '/skills');
        url.search = new URLSearchParams({ view: 'settings', page: String(page), q: query }).toString();
        const ctx = event(slug, user);
        return Object.assign({}, ctx as object, {
          url, request: new Request(url), parent: () => loadOrgSettings(ctx),
        }) as never;
      };
      const first = await loadSettingsSkills(request('检查', 1));
      expect(first).toMatchObject({ totalItems: 22, totalPages: 2, currentPage: 1, query: '检查' });
      expect(first.skills).toHaveLength(20);
      const response = await skills(request('检查', 2));
      expect(response.headers.get('cache-control')).toContain('no-store');
      const next = await response.json() as { skills: { id: string }[]; total: number };
      expect(next.total).toBe(22);
      expect(next.skills.map(s => s.id)).toEqual(['local-1', 'local-0']);
      const second = await loadSettingsSkills(request('检查', 2));
      expect(second.skills.map(s => s.id)).toEqual(next.skills.map(s => s.id));
      expect((await loadSettingsSkills(request('%', 1))).skills.map(s => s.id)).toEqual(['local-0']);
      expect((await loadSettingsSkills(request('EXAMPLE-21', 1))).skills).toHaveLength(1);
      expect((await loadSettingsSkills(request('outside', 1))).totalItems).toBe(0);
      await expect(loadSettingsSkills(request('100%', 2))).rejects.toMatchObject({
        status: 302, location: `/org/${slug}/settings/skills?q=100%25`,
      });
      sqlite.prepare("UPDATE org_members SET role = 'member' WHERE org_id = ? AND user_id = 'owner'").run(orgId);
      await expect(loadSettingsSkills(request('检查', 1))).rejects.toMatchObject({ status: 403 });
      await expect(skills(request('检查', 2))).rejects.toMatchObject({ status: 403 });
      await expect(skills(request('检查', 2, 'reader'))).rejects.toMatchObject({ status: 404 });
      expect((await skills(event(slug, 'owner'))).status).toBe(200);
    } finally {
      sqlite.close();
    }
  });

  it('preserves existing public profiles and makes a retried private creation idempotent for that owner only', async () => {
    const { sqlite, network, event, team, create } = scenario();
    try {
      const original = await getOrg(event('original', null));
      expect(await original.json()).toMatchObject({ organization: { visibility: 'public' } });
      await expect(create('owner', 'maybe')).rejects.toMatchObject({ status: 400 });
      const first = await team();
      expect(first.slug).toMatch(/^team_[a-f0-9]{16}$/);
      expect(first.visibility).toBe('private');
      const retry = await create();
      expect(await retry.json()).toMatchObject({ slug: first.slug, orgId: first.orgId, visibility: 'private' });
      const other = await create('reader');
      expect((await other.json() as { slug: string }).slug).not.toBe(first.slug);
      expect(sqlite.prepare("SELECT COUNT(*) AS n FROM organizations WHERE visibility='private'").get()?.n).toBe(2);
      const orgList = await listOrgs(event('', 'member'));
      expect(await orgList.json()).toMatchObject({ organizations: [{ slug: first.slug, visibility: 'private', role: 'member' }] });
      expect(await (await listOrgs(event('', 'reader'))).text()).not.toContain(first.slug);
      await expect(editOrg(event(first.slug, 'owner', { method: 'PUT',
        body: JSON.stringify({ visibility: 'public' }) }))).rejects.toMatchObject({ status: 400 });
      expect(network).not.toHaveBeenCalled();
    } finally { sqlite.close(); }
  });

  it('shows the team attribution only to a live member or its own token, never to an individual grantee', async () => {
    const { sqlite, db, team } = scenario();
    try {
      const { slug, orgId } = await team();
      const fullSlug = slug + '/review';
      const memberResult = { orgId, orgSlug: slug, orgName: 'Internal design', ownerName: null, ownerAvatar: null };
      expect(await getSkillBySlug({ DB: db }, fullSlug, 'member')).toMatchObject(memberResult);
      expect(await getSkillBySlug({ DB: db }, fullSlug, { orgId, userId: null })).toMatchObject(memberResult);
      expect(await getSkillBySlug({ DB: db }, fullSlug, { orgId: 'before', userId: null })).toBeNull();
      sqlite.exec(`DELETE FROM org_members WHERE user_id = 'member';
        INSERT INTO skill_permissions (id,skill_id,grantee_type,grantee_id,permission,granted_by)
          VALUES ('reader-share','upload','user','reader','read','owner');`);
      expect(await getSkillBySlug({ DB: db }, fullSlug, 'member')).toBeNull();
      const shared = await getSkillBySlug({ DB: db }, fullSlug, 'reader');
      expect(shared).toMatchObject({
        name: 'Internal review', orgSlug: null, orgId: null, orgName: null, orgAvatar: null,
        ownerId: null, ownerName: null, ownerAvatar: null,
      });
      expect(JSON.stringify(shared)).not.toContain('Internal design');
    } finally { sqlite.close(); }
  });

  it('shows the current audience for each bookmark after its visibility changes', async () => {
    const { sqlite, team, event } = scenario();
    try {
      await team();
      sqlite.exec(`
        INSERT INTO skills(id,name,slug,owner_id,visibility,source_type)
          VALUES ('personal','Personal','test/personal','owner','unlisted','upload');
        INSERT INTO favorites(user_id,skill_id,created_at)
          VALUES ('owner','upload',2),('owner','personal',1);
      `);
      const list = async () => (await getFavorites(event('', 'owner'))).json();
      expect(await list()).toMatchObject({ favorites: [
        { id: 'upload', visibility: 'private', repoOwner: null },
        { id: 'personal', visibility: 'unlisted', repoOwner: null },
      ] });
      sqlite.exec("UPDATE skills SET visibility = 'public' WHERE id = 'personal'");
      expect(await list()).toMatchObject({ favorites: [
        { id: 'upload', visibility: 'private' },
        { id: 'personal', visibility: 'public' },
      ] });
    } finally { sqlite.close(); }
  });

  it('paginates only readable bookmarks and rechecks access on the last page', async () => {
    const { sqlite, db, team, put } = scenario();
    try {
      const { orgId } = await team();
      const save = sqlite.prepare('INSERT INTO favorites(user_id, skill_id, created_at) VALUES (?,?,?)');
      const add = sqlite.prepare(`INSERT INTO skills(id,name,slug,owner_id,visibility,source_type)
        VALUES (?, 'Personal draft', ?, ?, 'private', 'upload')`);
      // Equal timestamps must not repeat an item at a page boundary.
      save.run('member', 'upload', 1);
      for (let n = 1; n <= 50; n++) {
        add.run(`mark-${n}`, `notes/draft-${n}`, 'member');
        save.run('member', `mark-${n}`, 1);
      }
      add.run('other', 'other/hidden', 'reader');
      save.run('member', 'other', 2);
      const locals = { auth: async () => ({ user: { id: 'member' } }) };
      const fetch = vi.fn((path: string) => getFavorites({
        url: new URL(path, 'https://skills.cat'), locals, platform: { env: { DB: db } },
      } as never));
      const load = (page: string) => loadBookmarks({
        url: new URL(`https://skills.cat/bookmarks?page=${page}`), locals, fetch,
      } as never);

      const first = await load('1');
      expect(first).toMatchObject({
        isAuthenticated: true, pagination: { currentPage: 1, totalPages: 2, totalItems: 51 },
      });
      expect(first?.favorites).toHaveLength(50);
      expect(new Set(first?.favorites?.map(row => row.id))).toEqual(
        new Set(Array.from({ length: 50 }, (_, i) => `mark-${i + 1}`))
      );
      expect(await load('2')).toMatchObject({
        favorites: [{ id: 'upload', visibility: 'private' }], pagination: { currentPage: 2, totalItems: 51 },
      });

      sqlite.prepare("DELETE FROM org_members WHERE user_id='member' AND org_id=?").run(orgId);
      await expect(load('2')).rejects.toMatchObject({ status: 302, location: '/bookmarks' });
      expect(await load('9007199254740991')).toMatchObject({
        pagination: { currentPage: 1, totalPages: 1, totalItems: 50 },
      });
      expect(fetch).toHaveBeenCalledTimes(4);
      expect(put).not.toHaveBeenCalled();
    } finally { sqlite.close(); }
  });

  it('keeps the login prompt, empty list and unavailable bookmarks distinct', async () => {
    const locals = { auth: async () => ({ user: { id: 'member' } }) };
    const url = new URL('https://skills.cat/bookmarks');
    const fetch = vi.fn();
    const setHeaders = vi.fn();
    const load = () => loadBookmarks({ url, locals, fetch, setHeaders } as never);
    expect(await loadBookmarks({ locals: {}, fetch } as never)).toEqual({ isAuthenticated: false });
    expect(fetch).not.toHaveBeenCalled();
    fetch.mockResolvedValueOnce(new Response(null, { status: 401 }));
    expect(await load()).toEqual({ isAuthenticated: false });
    fetch.mockResolvedValueOnce(Response.json({ favorites: [], total: 0 }));
    expect(await load()).toMatchObject({ isAuthenticated: true, favorites: [] });
    fetch.mockResolvedValueOnce(new Response('Fixture failure', { status: 500 }));
    await expect(load()).rejects.toMatchObject({ status: 500 });
    expect(setHeaders).not.toHaveBeenCalled();

    const db = { prepare: () => { throw new Error('D1_ERROR: Network connection lost.'); } };
    for (const DB of [undefined, db]) {
      const result = await getFavorites({ url, locals, platform: { env: { DB } } } as never);
      expect(result.status).toBe(503);
      expect(result.headers.get('Cache-Control')).toContain('no-store');
      expect(result.headers.get('Retry-After')).toBe('10');
      expect(await result.clone().text()).not.toContain('D1_ERROR');
      fetch.mockResolvedValueOnce(result);
      await expect(load()).rejects.toMatchObject({ status: 503 });
      expect(setHeaders).toHaveBeenCalledWith({ 'Retry-After': '10' });
    }
  });

  it('keeps GitHub avatars off private bookmarks even for a matching repository owner', async () => {
    const { sqlite, team, event, network } = scenario();
    try {
      await team();
      sqlite.exec(`
        UPDATE skills SET repo_owner = 'design' WHERE id = 'upload';
        INSERT INTO authors(id,github_id,username,avatar_url) VALUES ('a',5,'design','https://example.org/public.png');
        INSERT INTO skills(id,name,slug,repo_owner,visibility,source_type)
          VALUES ('pub','Public','design/public','design','public','github');
        INSERT INTO favorites(user_id,skill_id,created_at) VALUES ('member','upload',2),('member','pub',1);
      `);
      const list = async () => (await getFavorites(event('', 'member'))).json();
      expect(await list()).toMatchObject({ favorites: [
        { id: 'upload', authorAvatar: null },
        { id: 'pub', authorAvatar: 'https://example.org/public.png' },
      ], total: 2 });
      sqlite.exec("DELETE FROM org_members WHERE user_id = 'member'");
      expect(await list()).toMatchObject({ favorites: [{ id: 'pub' }], total: 1 });
      expect(network).not.toHaveBeenCalled();
    } finally { sqlite.close(); }
  });

  it('uses a linked author for personal uploads only when there is a unique profile', async () => {
    const { db, sqlite } = scenario();
    try {
      sqlite.exec(`INSERT INTO skills(id,name,slug,owner_id,visibility,source_type)
        VALUES ('personal','Review','test/review','owner','private','upload');`);
      const load = () => getSkillBySlug({ DB: db }, 'test/review', 'owner');
      expect(await load()).toMatchObject({ ownerName: 'Ann', authorUsername: null });
      sqlite.exec("INSERT INTO authors(id,github_id,username,user_id) VALUES ('a',5,'ann-git','owner')");
      expect(await load()).toMatchObject({ ownerName: 'Ann', authorUsername: 'ann-git' });
      sqlite.exec("INSERT INTO authors(id,github_id,username,user_id) VALUES ('b',6,'ann-two','owner')");
      expect(await load()).toMatchObject({ ownerName: 'Ann', authorUsername: null });
    } finally { sqlite.close(); }
  });

  it('keeps profiles, rosters and lists member-only and checks live membership again after removal', async () => {
    const { sqlite, db, put, event, team } = scenario();
    try {
      const { slug } = await team();
      const memberPage = await getPage(event(slug, 'member'));
      expect(memberPage.status).toBe(200);
      expect(memberPage.headers.get('cache-control')).toContain('no-store');
      expect(memberPage.headers.get('x-cache')).toBe('BYPASS');
      expect(await memberPage.json()).toMatchObject({
        org: { visibility: 'private', userRole: 'member', displayName: 'Internal design', skillCount: 1, memberCount: 2 },
        skills: [{ name: 'Internal review' }],
      });
      expect(await (await members(event(slug, 'member'))).text()).not.toContain('@example.org');
      expect(await (await members(event(slug, 'owner'))).text()).toContain('bob@example.org');
      expect(await (await skills(event(slug, 'member'))).json()).toMatchObject({ skills: [{ privateOrganization: true }] });
      expect((await loadUserSkillsPage(db, 'owner', { view: 'private', page: 1, limit: 20 })).skills[0])
        .toMatchObject({ privateOrganization: true, access: { level: 'manage' } });
      sqlite.exec(`DELETE FROM org_members WHERE user_id='member';
        INSERT INTO skill_permissions(id,skill_id,grantee_type,grantee_id,permission,granted_by)
          VALUES ('reader-share','upload','user','reader','read','owner')`);
      for (const user of [null, 'reader', 'member']) {
        for (const handler of [getOrg, members, skills]) {
          await expect(handler(event(slug, user))).rejects.toMatchObject({ status: 404 });
        }
        const page = await getPage(event(slug, user));
        expect(page.status).toBe(404);
        expect(await page.text()).not.toMatch(/Internal|Bob|Ann/);
      }
      const scoped = await loadUserSkillsPage(db, 'reader', { view: 'private', page: 1, limit: 20 });
      expect(scoped.skills).toMatchObject([{ id: 'upload', access: { level: 'read', source: 'shared' } }]);
      expect(scoped.skills[0]).not.toHaveProperty('privateOrganization');
      expect(put).not.toHaveBeenCalled();
    } finally { sqlite.close(); }
  });

  it('rechecks a cached public profile before using it and never publishes a member overlay', async () => {
    const { sqlite, cache, event, put } = scenario();
    try {
      const initial = await getPage(event('original', null));
      expect(initial.status).toBe(200);
      expect(cache.size).toBe(1);
      // Simulate stale data in another point of presence.
      sqlite.exec("UPDATE organizations SET visibility='private', display_name='Internal' WHERE slug='original'");
      expect((await getPage(event('original', null))).status).toBe(404);
      expect(await (await getPage(event('original', 'owner'))).text()).toContain('Internal');
      expect(put).toHaveBeenCalledTimes(1);
    } finally { sqlite.close(); }
  });

  it('keeps withdrawn and blocked skills off cached profiles, public lists and counts', async () => {
    const { sqlite, event } = scenario();
    try {
      for (const id of ['available', 'restricted', 'hidden', 'blocked']) {
        sqlite.prepare(`INSERT INTO skills(id,name,slug,org_id,visibility,source_type,description)
          VALUES (?,?,?,'before','public','upload','Test entry')`).run(id, id, 'original/' + id);
      }
      const publicPage = async () => (await getPage(event('original', null))).json() as Promise<{
        org: { skillCount: number }; skills: { id: string }[];
      }>;
      expect((await publicPage()).org.skillCount).toBe(4);
      sqlite.exec(`
        UPDATE skills SET license_status='restricted' WHERE id='restricted';
        UPDATE skills SET github_hidden_visibility='public' WHERE id='hidden';
        INSERT INTO skill_security_state(skill_id, report_risk_level) VALUES ('blocked','fatal');
      `);
      const page = await publicPage();
      expect(page.skills.map(skill => skill.id)).toEqual(['available']);
      expect(page.org.skillCount).toBe(1);
      expect(await (await getOrg(event('original', null))).json()).toMatchObject({ organization: { skillCount: 1 } });
      expect(await (await skills(event('original', null))).json()).toMatchObject({ total: 1, skills: [{ id: 'available' }] });
    } finally { sqlite.close(); }
  });

  it('blocks external verification, public compatibility publishing, uploads and visibility changes', async () => {
    const { sqlite, db, network, team, event } = scenario();
    try {
      const { slug, orgId } = await team();
      await expect(verify(event(slug, 'owner', { method: 'POST' }))).rejects.toMatchObject({ status: 403 });
      await expect(verify(event(slug, 'reader', { method: 'POST' }))).rejects.toMatchObject({ status: 404 });
      expect(await resolveOpenClawOwnerContext(db, 'owner', slug)).toBeNull();
      expect(await resolveOpenClawOwnerContext(db, null, slug, orgId)).toBeNull();
      for (const visibility of ['unlisted', 'public']) {
        const body = new FormData();
        body.set('org', slug);
        body.set('skill_md', '# Internal review\n\nThis bundle is for members.');
        body.set('visibility', visibility);
        await expect(upload(event(slug, 'owner', { method: 'POST', body }))).rejects.toMatchObject({ status: 403 });
        await expect(setVisibility(event(slug, 'owner', { method: 'PUT', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ visibility }) }))).rejects.toMatchObject({ status: 403 });
      }
      expect(sqlite.prepare("SELECT visibility FROM skills WHERE id='upload'").get()?.visibility).toBe('private');
      expect(network).not.toHaveBeenCalled();
    } finally { sqlite.close(); }
  });
});
