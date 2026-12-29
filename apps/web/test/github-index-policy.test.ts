import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMigratedDb, createMemoryKv } from './helpers/migrated-db';
import { linkAuthorToUser } from '../src/lib/server/auth';
import { getGithubIndexDefault, githubManagementActions } from '../src/lib/server/skill/github-management';
import { SkillscatStateDurableObject } from '../src/lib/server/state/durable-object';
import { PublicGitHubRepositoryReader } from '../src/lib/server/github-client/public-web';
import { getSkillBySlug } from '../src/lib/server/db/business/detail';
import { resolveSkillFiles } from '../src/lib/server/skill/files';
import { resolveRegistryRepo } from '../src/lib/server/registry/repo';
import { GET as download } from '../src/routes/api/skills/[slug]/download/+server';
import { PUT as changeVisibility } from '../src/routes/api/skills/[id]/visibility/+server';
import { loadUserSkillsPage } from '../src/lib/server/user-skill-list';
import { createSkill } from '../workers/indexing';
import { reconcileRepositoryVisibility, removeUnavailableSkills } from '../workers/shared/trending/repo-visibility';
import { checkPublicRepository } from '../workers/shared/github-availability';
import { confirmMissingIndexedRepository, getRepositoryExclusion, markRepositoryUnavailable, reopenPublicRepository } from '../workers/shared/repository-removal';

type Fixture = ReturnType<typeof createMigratedDb>;
const sha = 'a'.repeat(40);
const repoCreatedAt = Date.UTC(2024, 1, 5);
const structure = { files: [{ path: 'SKILL.md', type: 'text' as const, size: 8, sha }], fileTree: [], commitSha: sha, indexedAt: new Date().toISOString() };

function signUp({ sqlite }: Fixture, id: string, githubId: number) {
  sqlite.prepare('INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,1,0,0)')
    .run(id, id, id + '@example.test');
  sqlite.prepare("INSERT INTO account(id,user_id,provider_id,account_id,created_at,updated_at) VALUES (?,?,'github',?,0,0)")
    .run(id, id, String(githubId));
}

function formEvent(db: D1Database, userId: string | null, values: Record<string,string>, slug?: string, bindings = {}) {
  const body = new FormData();
  for (const [key, value] of Object.entries(values)) body.set(key, value);
  return { locals: { auth: async () => userId ? { user: { id: userId } } : null },
    platform: { env: { DB: db, ...bindings } }, request: new Request('https://skills.test', { method: 'POST', body }), params: { slug } } as never;
}

function index(db: D1Database, path: string, login = 'Alice', id = 42, type = 'User') {
  const repo = { id: 8, owner: { id, login, type }, name: 'Kit', html_url: `https://github.com/${login}/Kit`,
    stargazers_count: 10, forks_count: 1 } as Parameters<typeof createSkill>[0];
  return createSkill(repo, { name: 'Demo', description: null }, { DB: db } as Parameters<typeof createSkill>[2],
    { contentHash: 'h', lastCommitAt: null, skillMdFirstCommitAt: null, repoCreatedAt }, sha, structure, path);
}

function setVisibility(db: D1Database, userId: string, id: string, visibility: string) {
  return changeVisibility({ locals: { auth: async () => ({ user: { id: userId } }) }, platform: { env: { DB: db } },
    params: { id }, request: new Request('https://skills.test', { method: 'PUT', body: JSON.stringify({ visibility }) }) } as never);
}

function currentSource(login = 'Alice', id = 42, type = 'User') {
  const metadata = { name: 'Kit', ownerLogin: login, ownerId: id, ownerType: type, createdAt: new Date(repoCreatedAt).toISOString(), headSha: sha };
  return vi.spyOn(PublicGitHubRepositoryReader.prototype, 'getMetadata').mockResolvedValue(metadata as never);
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('GitHub account control of automatically indexed skills', () => {
  it('links pre-signup items, verifies historical rows with incomplete metadata, and preserves individual choices on reindex', async () => {
    const f = createMigratedDb();
    const { db, sqlite } = f;
    try {
      const beforeLogin = await index(db, 'new-index-format');
      sqlite.exec(`INSERT INTO skills(id,name,slug,source_type,repo_owner,repo_name,skill_path,visibility,repo_created_at,created_at) VALUES
        ('dated','D','alice/dated','github','Alice','Kit','dated','public',${repoCreatedAt},${repoCreatedAt+1}),
        ('undated','U','alice/undated','github','Alice','Kit','undated','public',NULL,${repoCreatedAt+1}),
        ('unlisted','L','alice/unlisted','github','Alice','Kit','unlisted','unlisted',NULL,${repoCreatedAt+1}),
        ('old-private','P','alice/private','github','Alice','Kit','hidden','private',NULL,${repoCreatedAt+1}),
        ('old-namespace','O','alice/old','github','Alice','Kit','old','public',NULL,${repoCreatedAt-1}),
        ('upload','X','alice/upload','upload','Alice','Kit','upload','private',NULL,${repoCreatedAt+1});
        UPDATE skills SET commit_sha='${sha}' WHERE id='unlisted';
        INSERT INTO authors(id,github_id,username,type) VALUES ('gh42',42,'Alice','User')`);
      signUp(f, 'alice', 42); signUp(f, 'submitter', 13);
      await linkAuthorToUser(db, 'alice', 42);
      expect(sqlite.prepare('SELECT owner_id FROM skills WHERE id=?').get(beforeLogin.id)?.owner_id).toBe('alice');
      const verify = currentSource();
      const repo = { repository: 'https://github.com/Alice/Kit' };
      const denied = await githubManagementActions.claim(formEvent(db, 'submitter', repo));
      expect(denied).toMatchObject({ status: 403 });
      expect(await githubManagementActions.claim(formEvent(db, 'alice', repo))).toEqual({ claim: 'linked', ...repo });
      expect(await githubManagementActions.claim(formEvent(db, 'alice', repo))).toEqual({ claim: 'noMatches', ...repo });
      expect(verify).toHaveBeenCalledTimes(3);
      const managed = await loadUserSkillsPage(db, 'alice', { view: 'owned', page: 1, limit: 20 });
      expect(managed.skills.map(s => s.id).sort()).toEqual([beforeLogin.id, 'dated', 'unlisted', 'undated'].sort());

      const outbound = vi.fn(() => { throw new Error('unexpected network request'); }); vi.stubGlobal('fetch', outbound);
      expect(await getGithubIndexDefault(db, 'alice')).toBe('public');
      expect(await githubManagementActions.indexDefault(formEvent(db, 'alice', { visibility: 'private' }))).toEqual({ preference: 'saved' });
      expect(await githubManagementActions.indexDefault(formEvent(db, null, { visibility: 'public' }))).toMatchObject({ status: 403 });
      expect(await getGithubIndexDefault(db, 'submitter')).toBe('public');
      expect((await getSkillBySlug({ DB: db }, 'alice/undated'))?.visibility).toBe('public');
      await expect(setVisibility(db, 'submitter', 'undated', 'private')).rejects.toMatchObject({ status: 403 });
      await setVisibility(db, 'alice', 'undated', 'private');
      expect(await getSkillBySlug({ DB: db }, 'alice/undated')).toBeNull();
      expect((await getSkillBySlug({ DB: db }, 'alice/undated', 'alice'))?.visibility).toBe('private');
      const automatic = await index(db, 'new-path');
      expect(sqlite.prepare('SELECT visibility,owner_id FROM skills WHERE id=?').get(automatic.id)).toEqual({ visibility: 'private', owner_id: 'alice' });
      await githubManagementActions.indexDefault(formEvent(db, 'alice', { visibility: 'public' }));
      sqlite.exec("DELETE FROM skills WHERE id='undated'");
      const again = await index(db, 'undated');
      expect(sqlite.prepare('SELECT visibility FROM skills WHERE id=?').get(again.id)?.visibility).toBe('private');
      expect(sqlite.prepare('SELECT visibility FROM skills WHERE id=?').get(automatic.id)?.visibility).toBe('private');
      const other = await index(db, 'new-path', 'Bob', 13);
      expect(sqlite.prepare('SELECT visibility FROM skills WHERE id=?').get(other.id)?.visibility).toBe('public');
      expect(outbound).not.toHaveBeenCalled();
    } finally { sqlite.close(); }
  });

  it('separates personal preferences, verified organization owners, ordinary members and private uploads', async () => {
    const f = createMigratedDb();
    const { db, sqlite } = f;
    try {
      signUp(f, 'alice', 42); signUp(f, 'member', 65);
      sqlite.exec(`INSERT INTO organizations(id,name,slug,owner_id,github_org_id,verified_at)
        VALUES ('o','Studio','studio','alice',200,1),('pending','Other','other','alice',300,NULL);
        INSERT INTO org_members(org_id,user_id,role) VALUES ('o','alice','owner'),('o','member','member'),('pending','alice','owner');
        INSERT INTO skills(id,name,slug,repo_owner,repo_name,skill_path,visibility) VALUES ('legacy-org','L','studio/legacy','Studio','Kit','legacy','public')`);
      currentSource('Studio', 200, 'Organization');
      const repo = { repository: 'https://github.com/Studio/Kit' };
      expect(await githubManagementActions.claim(formEvent(db, 'alice', repo))).toMatchObject({ status: 403 });
      expect(await githubManagementActions.claim(formEvent(db, 'member', repo, 'studio'))).toMatchObject({ status: 403 });
      expect(await githubManagementActions.claim(formEvent(db, 'alice', repo, 'studio'))).toEqual({ claim: 'linked', ...repo });
      expect(await githubManagementActions.indexDefault(formEvent(db, 'alice', { visibility: 'private' }, 'other'))).toMatchObject({ status: 403 });
      expect(await githubManagementActions.indexDefault(formEvent(db, 'member', { visibility: 'private' }, 'studio'))).toMatchObject({ status: 403 });
      await githubManagementActions.indexDefault(formEvent(db, 'alice', { visibility: 'private' }, 'studio'));
      expect(await getGithubIndexDefault(db, 'alice')).toBe('public');
      const next = await index(db, 'team', 'Studio', 200, 'Organization');
      expect(sqlite.prepare('SELECT visibility,owner_id,org_id FROM skills WHERE id=?').get(next.id)).toEqual({visibility:'private',owner_id:null,org_id:'o'});
      await expect(setVisibility(db, 'member', 'legacy-org', 'private')).rejects.toMatchObject({ status: 403 });
      await setVisibility(db, 'alice', 'legacy-org', 'private');

      sqlite.exec("INSERT INTO skills(id,name,slug,source_type,visibility,owner_id) VALUES ('uploaded','U','alice/u','upload','private','alice')");
      await githubManagementActions.indexDefault(formEvent(db, 'alice', { visibility: 'private' }));
      const independent = await index(db, 'copy');
      expect(independent.id).not.toBe('uploaded');
      expect(sqlite.prepare('SELECT visibility FROM skills WHERE id=?').get(independent.id)).toEqual({ visibility: 'private' });
      expect(sqlite.prepare("SELECT source_type,visibility FROM skills WHERE id='uploaded'").get()).toEqual({source_type:'upload',visibility:'private'});
    } finally { sqlite.close(); }
  });
});

describe('GitHub repository refresh from skill settings', () => {
  it.each([
    { type: 'User', login: 'Alice', githubId: 42, userId: 'alice', orgId: null, slug: undefined },
    { type: 'Organization', login: 'Studio', githubId: 200, userId: null, orgId: 'o', slug: 'studio' },
  ])('verifies a legacy $type link before allowing refresh without reassigning other listings', async ({
    type, login, githubId, userId, orgId, slug,
  }) => {
    const f = createMigratedDb();
    const { db, sqlite } = f;
    try {
      signUp(f, 'alice', 42);
      sqlite.exec(`INSERT INTO organizations(id,name,slug,owner_id,github_org_id,verified_at)
        VALUES ('o','Studio','studio','alice',200,1);
        INSERT INTO org_members(org_id,user_id,role) VALUES ('o','alice','owner')`);
      const insert = sqlite.prepare(`
        INSERT INTO skills(id,name,slug,repo_owner,repo_name,skill_path,owner_id,org_id,github_owner_id,repo_created_at)
        VALUES (?, 'Kit', ?, ?, 'Kit', ?, ?, ?, ?, ?)
      `);
      insert.run('legacy', 'legacy', login, 'legacy', userId, orgId, null, repoCreatedAt);
      insert.run('other', 'other', login, 'other', orgId ? 'alice' : null, orgId ? null : 'o', null, repoCreatedAt);
      insert.run('prior', 'prior', login, 'prior', userId, orgId, null, repoCreatedAt - 1);
      insert.run('conflict', 'conflict', login, 'conflict', userId, orgId, 999, repoCreatedAt);
      const send = vi.fn();
      const bindings = { KV: createMemoryKv().kv, PRIORITY_INDEXING_QUEUE: { send } };
      const repository = `https://github.com/${login}/Kit`;
      const event = () => formEvent(db, 'alice', { repository }, slug, bindings);
      currentSource(login, githubId, type);

      expect(await githubManagementActions.refresh(event())).toMatchObject({ status: 403, data: { refresh: 'notLinked' } });
      expect(send).not.toHaveBeenCalled();
      expect(await githubManagementActions.claim(event())).toEqual({ claim: 'linked', repository });
      expect(await githubManagementActions.claim(event())).toEqual({ claim: 'noMatches', repository });
      expect(sqlite.prepare('SELECT id,owner_id,org_id FROM skills WHERE github_owner_id = ?').all(githubId))
        .toEqual([{ id: 'legacy', owner_id: userId, org_id: orgId }]);
      expect(await githubManagementActions.refresh(event())).toEqual({ refresh: 'queued', repository });
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ refreshOwnerId: githubId, refreshActorId: 'alice' }));
    } finally { sqlite.close(); }
  });

  it('reserves a rolling 15-minute cooldown on the shared Durable Object and releases it on queue failure', async () => {
    const f = createMigratedDb();
    const { db, sqlite } = f;
    const values = new Map<string, unknown>();
    const state = new SkillscatStateDurableObject({ storage: {
      get: (key: string | string[]) => Array.isArray(key)
        ? new Map(key.map(k => [k, values.get(k)])) : values.get(key),
      put: (key: string, value: unknown) => values.set(key, value),
      delete: (key: string) => values.delete(key),
    } } as never);
    const namespace = {
      idFromName: vi.fn((name: string) => name),
      get: () => ({ fetch: (url: string, init: RequestInit) => state.fetch(new Request(url, init)) }),
    };
    const send = vi.fn().mockRejectedValueOnce(new Error('queue unavailable'));
    const submit = () => githubManagementActions.refresh(formEvent(db, 'alice',
      { repository: 'https://github.com/Alice/Kit' }, undefined, { STATE_DO: namespace, PRIORITY_INDEXING_QUEUE: { send } }));
    try {
      signUp(f, 'alice', 42);
      await index(db, '');
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-01-01T03:14:59Z'));
      expect(await submit()).toMatchObject({ status: 503 });
      expect(await submit()).toMatchObject({ refresh: 'queued' });
      vi.advanceTimersByTime(899_999);
      expect(await submit()).toMatchObject({ status: 429 });
      vi.advanceTimersByTime(1);
      expect(await submit()).toMatchObject({ refresh: 'queued' });
      expect(send).toHaveBeenCalledTimes(3);
      expect(new Set(namespace.idFromName.mock.calls.flat())).toEqual(new Set(['rate-limit-global']));
    } finally { sqlite.close(); vi.useRealTimers(); }
  });

  it('uses the linked identity, bypasses the tier schedule, and shares the cooldown across URL variants', async () => {
    const f = createMigratedDb();
    const { db, sqlite } = f;
    const send = vi.fn();
    const bindings = { KV: createMemoryKv().kv, PRIORITY_INDEXING_QUEUE: { send } };
    const submit = (user: string | null, repository = 'https://github.com/ALICE/kit.git/') =>
      githubManagementActions.refresh(formEvent(db, user, { repository, refreshAuth: 'github', refreshActorId: 'other' }, undefined, bindings));
    try {
      signUp(f, 'alice', 42);
      signUp(f, 'other', 12);
      await index(db, 'skills/a');
      await index(db, 'skills/b');
      sqlite.exec("UPDATE skills SET tier='cold', next_update_at=9999999999999");
      const outbound = vi.fn();
      vi.stubGlobal('fetch', outbound);
      const regular = vi.fn();
      const missingPriority = await githubManagementActions.refresh(formEvent(db, 'alice',
        { repository: 'https://github.com/Alice/Kit' }, undefined, { INDEXING_QUEUE: { send: regular } }));
      expect(missingPriority).toMatchObject({ status: 503, data: { refresh: 'unavailable' } });
      expect(regular).not.toHaveBeenCalled();
      expect(await submit(null)).toMatchObject({ status: 403 });
      expect(await submit('other')).toMatchObject({ status: 403, data: { refresh: 'notLinked' } });
      expect(await submit('alice', 'https://github.com/Alice/Kit/tree/main')).toMatchObject({ status: 400 });
      expect(await submit('alice', 'https://github.com/Alice/..')).toMatchObject({ status: 400 });
      expect(send).not.toHaveBeenCalled();
      send.mockRejectedValueOnce(new Error('unavailable'));
      expect(await submit('alice')).toMatchObject({ status: 503, data: { refresh: 'unavailable' } });
      expect(await submit('alice')).toEqual({ refresh: 'queued', repository: 'https://github.com/ALICE/kit.git/' });
      expect(await submit('alice', 'https://github.com/Alice/Kit')).toMatchObject({ status: 429 });
      expect(send).toHaveBeenCalledTimes(2);
      expect(send).toHaveBeenLastCalledWith({
        type: 'check_skill', repoOwner: 'Alice', repoName: 'Kit', refreshOwnerId: 42, refreshActorId: 'alice', refreshWithGithub: true,
      });
      expect(outbound).not.toHaveBeenCalled();
      const lookup = f.queries.find(q => q.sql.includes('AND owner_id IS ? AND org_id IS ?'))!;
      const plan = sqlite.prepare('EXPLAIN QUERY PLAN ' + lookup.sql).all(...lookup.params);
      expect(plan.some(row => String(row.detail).includes('skills_github_repo_metrics_idx'))).toBe(true);
    } finally { sqlite.close(); }
  });

  it('queues every stored spelling of one linked repository under a shared cooldown', async () => {
    const f = createMigratedDb();
    const { db, sqlite } = f;
    try {
      signUp(f, 'alice', 42);
      await index(db, 'one');
      await index(db, 'two');
      await index(db, 'three');
      sqlite.exec("UPDATE skills SET repo_owner='ALICE', repo_name='kit' WHERE skill_path='two'");
      const sendBatch = vi.fn();
      const bindings = { KV: createMemoryKv().kv, PRIORITY_INDEXING_QUEUE: { sendBatch } };
      const submit = (name: string) => githubManagementActions.refresh(formEvent(db, 'alice',
        { repository: 'https://github.com/' + name, refreshAuth: 'github' }, undefined, bindings));
      expect(await submit('alice/KIT')).toMatchObject({ refresh: 'queued' });
      expect(await submit('Alice/Kit')).toMatchObject({ status: 429 });
      expect(sendBatch).toHaveBeenCalledOnce();
      const [jobs] = sendBatch.mock.calls[0];
      expect(jobs).toHaveLength(2);
      expect(jobs).toEqual(expect.arrayContaining([['Alice','Kit'], ['ALICE','kit']].map(([repoOwner,repoName]) => ({
        body: { type: 'check_skill', repoOwner, repoName, refreshOwnerId: 42, refreshActorId: 'alice', refreshWithGithub: true },
      }))));
    } finally { sqlite.close(); }
  });

  it('requires a verified organization owner and an active public listing linked to that GitHub identity', async () => {
    const f = createMigratedDb();
    const { db, sqlite } = f;
    const send = vi.fn();
    const bindings = { KV: createMemoryKv().kv, PRIORITY_INDEXING_QUEUE: { send } };
    const submit = (user: string, slug?: string) => githubManagementActions.refresh(
      formEvent(db, user, { repository: 'https://github.com/Studio/Kit' }, slug, bindings));
    try {
      signUp(f, 'alice', 42);
      signUp(f, 'member', 12);
      sqlite.exec(`INSERT INTO organizations(id,name,slug,owner_id,github_org_id,verified_at)
        VALUES ('o','Studio','studio','alice',200,1);
        INSERT INTO org_members(org_id,user_id,role) VALUES ('o','alice','owner'),('o','member','member')`);
      await index(db, '', 'Studio', 200, 'Organization');
      expect(await submit('alice')).toMatchObject({ status: 403 });
      expect(await submit('member', 'studio')).toMatchObject({ status: 403 });
      for (const field of ["visibility='private'", "visibility='unlisted'", "github_hidden_visibility='public'",
        "source_type='upload'", "tier='archived'", 'github_owner_id=201', 'org_id=NULL']) {
        sqlite.exec(`SAVEPOINT change; UPDATE skills SET ${field}`);
        expect(await submit('alice', 'studio')).toMatchObject({ status: 403 });
        sqlite.exec('ROLLBACK TO change; RELEASE change');
      }
      sqlite.exec("INSERT INTO github_index_exclusions(repository, reason) VALUES ('studio/kit','reviewed')");
      expect(await submit('alice', 'studio')).toMatchObject({ status: 403 });
      sqlite.exec("DELETE FROM github_index_exclusions; UPDATE organizations SET verified_at=NULL");
      expect(await submit('alice', 'studio')).toMatchObject({ status: 403 });
      sqlite.exec('UPDATE organizations SET verified_at=1');
      expect(send).not.toHaveBeenCalled();
      expect(await submit('alice', 'studio')).toMatchObject({ refresh: 'queued' });
      expect(send).toHaveBeenCalledWith({
        type: 'check_skill', repoOwner: 'Studio', repoName: 'Kit', refreshOwnerId: 200, refreshOrgId: 'o', refreshActorId: 'alice', refreshWithGithub: false,
      });
    } finally { sqlite.close(); }
  });
});

describe('repository availability in background workers', () => {
  it.each([403, 429, 500, 502, 301])('keeps the index on an inconclusive HTTP %s', async status => {
    const { db, sqlite } = createMigratedDb();
    try {
      await index(db, '');
      vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status })));
      expect(await confirmMissingIndexedRepository(db, 'Alice','Kit')).toBe(0);
      expect(await getRepositoryExclusion(db,'Alice','Kit')).toBeNull();
    } finally { sqlite.close(); }
  });

  it('classifies timeouts as unknown and ignores API 404s for public or never-indexed repositories', async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      const fetcher = vi.fn(async () => new Response(null, { headers: { 'content-type':'text/html' } }));
      vi.stubGlobal('fetch',fetcher);
      expect(await confirmMissingIndexedRepository(db,'Alice','Kit')).toBe(0);
      expect(fetcher).not.toHaveBeenCalled();
      await index(db,'');
      expect(await confirmMissingIndexedRepository(db,'Alice','Kit')).toBe(0);
      fetcher.mockRejectedValueOnce(new Error('timeout'));
      expect(await checkPublicRepository('Alice','Kit')).toBe('unknown');
      expect(await getRepositoryExclusion(db,'Alice','Kit')).toBeNull();
    } finally { sqlite.close(); }
  });

  it('withdraws all 85 siblings together and drains them across hourly batches', async () => {
    const { db, sqlite } = createMigratedDb();
    const { kv } = createMemoryKv();
    const r2 = { head: async () => null, put: async () => ({ etag: 'lock' }),
      delete: async () => {}, list: async () => ({ objects: [], truncated: false }) };
    const env = { DB: db, R2: r2, KV: kv } as unknown as Parameters<typeof removeUnavailableSkills>[0];
    try {
      sqlite.exec(`WITH RECURSIVE paths(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM paths WHERE i<85)
        INSERT INTO skills(id,name,slug,repo_owner,repo_name,skill_path) SELECT 's'||i,'S','owner/s'||i,'Owner','Kit','s'||i FROM paths`);
      expect(await markRepositoryUnavailable(db, 'owner', 'kit')).toBe(85);
      expect(await markRepositoryUnavailable(db, 'OWNER', 'KIT')).toBe(0);
      expect(sqlite.prepare("SELECT COUNT(*) AS n FROM skills WHERE visibility='public'").get()?.n).toBe(0);
      const counts = [];
      for (let i = 0; i < 4; i++) counts.push(await removeUnavailableSkills(env));
      expect(counts).toEqual([24, 24, 24, 13]);
      expect(sqlite.prepare('SELECT COUNT(*) AS n FROM skills').get()?.n).toBe(0);
    } finally { sqlite.close(); }
  });

  it('serves cached detail, Registry, files and ZIP offline, then removes confirmed missing sources and retries failed storage cleanup', async () => {
    const { db, sqlite } = createMigratedDb();
    const { kv } = createMemoryKv();
    const cache = new Map<string,Response>();
    vi.stubGlobal('caches', { default: {
      match: async (req: Request) => cache.get(req.url)?.clone(),
      put: async (req: Request, res: Response) => { cache.set(req.url,res.clone()); },
      delete: async (req: Request) => cache.delete(req.url),
    }});
    const contents = new Map<string,string>();
    const r2 = {
      head: async () => null, put: async () => ({ etag:'etag' }),
      list: async ({prefix}: {prefix:string}) => ({objects: [...contents.keys()].filter(k=>k.startsWith(prefix)).map(key=>({key})),truncated:false}),
      get: async (key:string) => contents.has(key) ? { text:async()=>contents.get(key) } : null,
      delete: vi.fn(async (key:string|string[])=>{for(const k of [key].flat()) contents.delete(k);}),
    };
    const env = { DB: db, KV:kv, R2:r2 } as unknown as Parameters<typeof removeUnavailableSkills>[0];
    try {
      sqlite.exec(`INSERT INTO skills(id,name,slug,source_type,repo_owner,repo_name,skill_path,visibility)
        VALUES ('manual','U','alice/kit','upload','ALICE','Kit','uploaded','private')`);
      const source = await index(db,'');
      const prefix = 'skills/github/Alice/Kit/_root_/'.toLowerCase();
      const { buildGithubSkillR2Key } = await import('../src/lib/skill-path');
      const file = buildGithubSkillR2Key('Alice','Kit','','SKILL.md');
      contents.set(file, '# Cached');
      const uploaded = 'skills/alice/kit/SKILL.md';
      contents.set(uploaded, '# Independent upload');
      const now = new Date();
      const arch = `archive/${now.getUTCFullYear()}/${String(now.getUTCMonth()+1).padStart(2,'0')}/${source.id}.json`;
      contents.set(arch,'archived');
      sqlite.prepare("UPDATE skills SET tier='archived', readme='# Cached' WHERE id=?").run(source.id);
      sqlite.exec(`INSERT INTO skills(id,name,slug,source_type,repo_owner,repo_name,skill_path,visibility) VALUES
        ('legacy','L','alice/legacy','github','ALICE','Kit','legacy','unlisted');
        INSERT INTO skill_sources(id,repo_owner,repo_name,skill_path,visible_skill_id,current_commit_sha,latest_version_id)
          VALUES ('src','Alice','Kit','','${source.id}','${sha}','previous')`);
      const request = new Request('https://skills.test');
      const ctx = { db, request, locals:{} as App.Locals, r2:env.R2 };
      const registry = () => resolveRegistryRepo(ctx, {owner:'Alice',repo:'Kit',pathFilter:null});
      const zip = () => download({ params:{slug:source.slug},platform:{env},request,locals:{} } as never);
      const fetcher = vi.fn(async () => { throw new Error('offline'); }); vi.stubGlobal('fetch',fetcher);
      for (let i=0; i<2; i++) {
        expect((await getSkillBySlug({DB:db},source.slug))?.id).toBe(source.id);
        expect((await registry()).data.skills.some(s=>s.slug===source.slug)).toBe(true);
        const files = await resolveSkillFiles(ctx,{slug:source.slug});
        expect(files.data.files).toContainEqual({path:'SKILL.md',content:'# Cached'});
        const response = await zip();
        expect(response.headers.get('content-type')).toBe('application/zip');
        if (i) expect(response.headers.get('X-Cache')).toBe('HIT');
      }
      expect(fetcher).not.toHaveBeenCalled();
      vi.stubGlobal('fetch', vi.fn(async () => new Response(null,{status:404})));
      r2.delete.mockRejectedValueOnce(new Error('temporary object storage error'));
      vi.spyOn(console, 'error').mockImplementation(() => {});
      await reconcileRepositoryVisibility(env);
      expect(await getRepositoryExclusion(db,'alice','KIT')).toEqual({reason:'upstream'});
      expect(await getSkillBySlug({DB:db},source.slug)).toBeNull();
      expect((await registry()).data.skills.some(s=>s.slug===source.slug)).toBe(false);
      await expect(resolveSkillFiles(ctx,{slug:source.slug})).rejects.toMatchObject({status:404});
      await expect(zip()).rejects.toMatchObject({status:404});
      await expect(index(db,'queued')).rejects.toThrow(/excluded/);
      expect(sqlite.prepare('SELECT count(*) AS n FROM skills WHERE github_hidden_visibility IS NOT NULL').get()?.n).toBe(1);
      vi.stubGlobal('fetch', vi.fn(async()=>new Response(null,{headers:{'content-type':'text/html'}})));
      expect(await reopenPublicRepository(db,'alice','kit')).toBe(false);
      await removeUnavailableSkills(env);
      expect(contents.has(file) || contents.has(arch)).toBe(false);
      expect(contents.get(uploaded)).toBe('# Independent upload');
      expect([...contents.keys()].some(k=>k.toLowerCase().startsWith(prefix))).toBe(false);
      expect(sqlite.prepare('SELECT id FROM skills').all()).toEqual([{id:'manual'}]);
      expect(sqlite.prepare("SELECT current_commit_sha,latest_version_id,visible_skill_id FROM skill_sources WHERE id='src'").get())
        .toEqual({current_commit_sha:null,latest_version_id:null,visible_skill_id:null});
      expect(await reopenPublicRepository(db,'Alice','Kit')).toBe(true);
      const legacy = await index(db,'legacy');
      expect(sqlite.prepare('SELECT visibility FROM skills WHERE id=?').get(legacy.id)?.visibility).toBe('unlisted');
      await markRepositoryUnavailable(db,'Alice','Kit');
      sqlite.exec("UPDATE github_index_exclusions SET reason='reviewed'");
      await removeUnavailableSkills(env);
      expect(await reopenPublicRepository(db,'Alice','Kit')).toBe(false);
      await expect(index(db,'future')).rejects.toThrow(/excluded/);
    } finally { sqlite.close(); }
  });

  it('queues canonical reindexing on 301 repository redirects during the visibility sweep without hiding the source', async () => {
    const { db, sqlite } = createMigratedDb();
    const { kv } = createMemoryKv();
    const queued: unknown[] = [];
    const r2 = { head: async () => null, put: async () => ({ etag: 'lock' }),
      delete: async () => {}, list: async () => ({ objects: [], truncated: false }) };
    const env = {
      DB: db,
      KV: kv,
      R2: r2,
      INDEXING_QUEUE: { send: vi.fn(async (msg: unknown) => { queued.push(msg); }) },
    } as unknown as Parameters<typeof reconcileRepositoryVisibility>[0];
    try {
      const created = await index(db, '');
      sqlite.prepare('UPDATE skills SET license_next_check_at = ? WHERE id = ?').run(Date.now() + 14 * 86_400_000, created.id);
      vi.stubGlobal('fetch', vi.fn(async () => new Response(null, {
        status: 301,
        headers: { location: 'https://github.com/NewAlice/NewKit' },
      })));
      expect(await reconcileRepositoryVisibility(env)).toBe(0);
      expect(await getRepositoryExclusion(db, 'Alice', 'Kit')).toBeNull();
      expect(queued).toEqual([expect.objectContaining({
        type: 'check_skill',
        repoOwner: 'NewAlice',
        repoName: 'NewKit',
      })]);
      // Second sweep deduplicates via KV
      await reconcileRepositoryVisibility(env);
      expect(queued).toHaveLength(1);
    } finally {
      sqlite.close();
    }
  });
});
