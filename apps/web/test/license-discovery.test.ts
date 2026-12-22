import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMigratedDb } from './helpers/migrated-db';
import { discoveryCdnCacheControl, getLicenseDiscoveryRevision, LICENSE_REVISION_TTL_MS, licenseChangeStatements } from '../src/lib/server/cache/license-discovery';
import { getCached } from '../src/lib/server/cache';
import { getRecentSkills, getTopSkills, getTrendingSkills, getSkillsByCategory } from '../src/lib/server/db/business/lists';
import { getLightweightRecommendedSkills, getRecommendedSkills } from '../src/lib/server/db/business/recommend';
import { getStats, syncCategoryPublicStats } from '../src/lib/server/db/business/stats';
import { resolveRegistrySearch } from '../src/lib/server/registry/search';
import { GET as suggestions } from '../src/routes/api/search/+server';
import { getHomeSnapshotR2Key, readHomeSnapshot } from '../src/lib/server/cache/home-snapshot';
import { createSkill } from '../workers/indexing';
import { getSkillBySlug } from '../src/lib/server/db/business/detail';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('licensed public discovery', () => {
  it('writes the GitHub license alongside the indexed revision and exposes the label in skill details', async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      const repo = { id: 42, owner: { login: 'demo', id: 10, type: 'User' }, name: 'tools',
        html_url: 'https://github.com/demo/tools', stargazers_count: 3, forks_count: 0 } as Parameters<typeof createSkill>[0];
      const skill = await createSkill(repo, { name: 'Tool', description: null }, { DB: db } as Parameters<typeof createSkill>[2],
        { contentHash: 'hash', lastCommitAt: null, skillMdFirstCommitAt: null, repoCreatedAt: null }, 'indexed',
        { files: [], fileTree: [], commitSha: 'indexed', indexedAt: new Date().toISOString() }, 'tool', null,
        { status: 'restricted', label: 'Proprietary', source: 'tool/LICENSE' });
      expect(await getSkillBySlug({ DB: db }, skill.slug)).toMatchObject({ licenseStatus: 'restricted', license: 'Proprietary' });
      expect(sqlite.prepare('SELECT commit_sha, license_source, license_checked_at, license_next_check_at FROM skills WHERE id=?').get(skill.id))
        .toMatchObject({ commit_sha: 'indexed', license_source: 'tool/LICENSE', license_checked_at: expect.any(Number), license_next_check_at: expect.any(Number) });
      expect(await getStats({ DB: db })).toEqual({ totalSkills: 0 });
    } finally { sqlite.close(); }
  });
  it('hides only restricted, unavailable, and non-public entries across lists, counts, categories, recommendations and search', async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      const add = sqlite.prepare(`INSERT INTO skills(id, name, slug, repo_owner, repo_name, description,
        stars, trending_score, visibility, quality_status, license_status) VALUES (?, ?, ?, 'example', ?, 'A tool', ?, ?, ?, 'eligible', ?)`);
      const rows = [
        ['banned', 'public', 'restricted'],
        ['missing', 'public', 'unavailable'],
        ['unreviewed', 'public', 'pending'],
        ['custom', 'public', 'unknown'],
        ['unlisted', 'unlisted', 'redistributable'],
        ['private', 'private', 'redistributable'],
        ['allowed', 'public', 'redistributable'],
      ] as const;
      for (const [i, [id, visibility, status]] of rows.entries()) {
        add.run(id, 'License test ' + id, 'example/' + id, id, 100 - i, 100 - i, visibility, status);
        sqlite.prepare("INSERT INTO skill_categories(skill_id,category_slug) VALUES (?, 'development')").run(id);
      }
      sqlite.exec(`INSERT INTO category_public_stats(category_slug, public_skill_count, top_ranked_skill_ids_json)
        VALUES ('development', 999, '["banned","missing","custom","allowed"]')`);
      const env = { DB: db };
      const ids = (cards: Array<{ id: string }>) => cards.map(card => card.id);
      const expectedIds = ['unreviewed', 'custom', 'allowed'];
      expect(ids(await getTopSkills(env))).toEqual(expectedIds);
      expect(ids(await getRecentSkills(env)).sort()).toEqual([...expectedIds].sort());
      expect(ids(await getTrendingSkills(env))).toEqual(expectedIds);
      expect(await getStats(env)).toEqual({ totalSkills: 3 });
      const category = () => getSkillsByCategory(env, 'development', 5);
      expect(await category()).toMatchObject({ total: 3, skills: expectedIds.map(id => ({ id })) });
      await syncCategoryPublicStats(db, ['development']);
      expect(sqlite.prepare('SELECT license_reviewed, public_skill_count, top_ranked_skill_ids_json FROM category_public_stats').get())
        .toEqual({ license_reviewed: 1, public_skill_count: 3, top_ranked_skill_ids_json: JSON.stringify(expectedIds) });
      expect(ids(await getLightweightRecommendedSkills(env, 'source', ['development']))).toEqual(expectedIds);
      expect(ids(await getRecommendedSkills(env, 'source', ['development']))).toEqual(expectedIds);
      const registry = () => resolveRegistrySearch({ db, request: new Request('https://example.test'), locals: {} as App.Locals },
        { query: 'license', category: '', offset: 0, limit: 10, includePrivate: false });
      expect((await registry()).data).toMatchObject({ total: 3, skills: expectedIds.map(id => ({ id })) });
      const suggest = () => suggestions({ url: new URL('https://example.test/api/search?q=license'), platform: { env } } as never);
      expect(await (await suggest()).json()).toMatchObject({ data: { skills: expectedIds.map(id => ({ id })) } });

      // Restricting or marking unavailable hides the affected skills and bumps discovery invalidation.
      await db.batch([
        ...licenseChangeStatements(db, 'allowed', 'restricted'),
        db.prepare("UPDATE skills SET license_status='restricted' WHERE id='allowed'"),
        ...licenseChangeStatements(db, 'custom', 'unavailable'),
        db.prepare("UPDATE skills SET license_status='unavailable' WHERE id='custom'"),
        ...licenseChangeStatements(db, 'unreviewed', 'restricted'),
        db.prepare("UPDATE skills SET license_status='restricted' WHERE id='unreviewed'"),
      ]);
      expect(await category()).toEqual({ skills: [], total: 0 });
      expect(sqlite.prepare('SELECT license_reviewed FROM category_public_stats').get()?.license_reviewed).toBe(0);
      expect((await registry()).data.skills).toEqual([]);
      expect(await getRecommendedSkills(env, 'source', ['development'])).toEqual([]);
      expect(await (await suggest()).json()).toMatchObject({ data: { skills: [] } });
    } finally { sqlite.close(); }
  });

  it('coalesces independent requests and keeps the CDN deadline fixed even on slow responses and database errors', async () => {
    const { sqlite, db, queries } = createMigratedDb();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(10_000);
    try {
      const requests = Array.from({ length: 100 }, () => new Request('https://example.test/'));
      expect(new Set(await Promise.all(requests.map(request => getLicenseDiscoveryRevision(db, request))))).toEqual(new Set([0]));
      expect(queries).toHaveLength(1);
      clock.mockReturnValue(35_000);
      const hot = new Request('https://example.test/top');
      await getLicenseDiscoveryRevision(db, hot);
      expect(discoveryCdnCacheControl(hot)).toBe('public, s-maxage=5, must-revalidate');
      expect(queries).toHaveLength(1);
      clock.mockReturnValue(40_000);
      expect(discoveryCdnCacheControl(requests[0])).toBe('no-store');
      sqlite.exec('DROP TABLE license_discovery_state');
      await expect(getLicenseDiscoveryRevision(db, new Request('https://example.test/new'))).rejects.toThrow();
      sqlite.exec('CREATE TABLE license_discovery_state(id INTEGER PRIMARY KEY, revision INTEGER); INSERT INTO license_discovery_state VALUES(1,5)');
      expect(await getLicenseDiscoveryRevision(db, new Request('https://example.test/retry'))).toBe(5);
    } finally { sqlite.close(); }
  });

  it('rejects stored edge data and R2 homepage snapshots produced before a license transition', async () => {
    const { sqlite, db } = createMigratedDb();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(100_000);
    const edge = new Map<string, Response>();
    vi.stubGlobal('caches', { default: {
      put: async (r: Request, v: Response) => { edge.set(r.url, v.clone()); },
      match: async (r: Request) => edge.get(r.url)?.clone(),
    } });
    try {
      sqlite.exec(`INSERT INTO skills(id,name,slug,license_status) VALUES('previous','Previous','org/previous','redistributable')`);
      const reads = () => getLicenseDiscoveryRevision(db, new Request('https://example.test/'));
      const previousRevision = await reads();
      const options = { revision: previousRevision };
      expect((await getCached('test:licensed', async () => ['previous'], 3600, options)).data).toEqual(['previous']);
      expect((await getCached('test:licensed', async () => [], 3600, options)).hit).toBe(true);
      await db.batch([...licenseChangeStatements(db, 'previous', 'restricted'),
        db.prepare("UPDATE skills SET license_status='restricted' WHERE id='previous'")]);
      expect(await reads()).toBe(previousRevision);
      clock.mockReturnValue(100_000 + LICENSE_REVISION_TTL_MS);
      const revision = await reads();
      expect(revision).toBe(previousRevision + 1);
      expect(await getCached('test:licensed', async () => [], 3600, { revision })).toMatchObject({ data: [], hit: false });

      const snapshot = { licenseRevision: previousRevision, generatedAt: Date.now(), stats: { totalSkills: 1 }, trending: [], top: [], recent: [] };
      const get = vi.fn(async () => ({ json: async () => snapshot }));
      expect(await readHomeSnapshot({ DB: db, R2: { get } as unknown as R2Bucket, licenseRevision: revision })).toBeNull();
      expect(get).toHaveBeenCalledWith(getHomeSnapshotR2Key());
    } finally { sqlite.close(); }
  });
});
