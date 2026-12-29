import { afterEach, describe, expect, it, vi } from 'vitest';
import { auditSkillLicenses, LICENSE_AUDIT_BATCH, LICENSE_AUDIT_GITHUB_REQUESTS } from '../workers/shared/license-audit';
import { observeRootLicense } from '../workers/shared/repository-license';
import { createSkill } from '../workers/indexing';
import { readLicenseDiscoveryRevision } from '../src/lib/server/cache/license-discovery';
import { createMigratedDb } from './helpers/migrated-db';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function upstream(paths: string[], indexed = 'original') {
  let head = indexed;
  let root = 'MIT';
  let scoped = '';
  let hiddenRoot = false;
  const calls: string[] = [];
  const markdown = '---\nname: same\n---\nUnchanged instructions';
  const blob = (value: string) => ({ content: btoa(value), encoding: 'base64', size: value.length });
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    calls.push(url.pathname + url.search);
    if (url.pathname === '/graphql') return Response.json({ data: { repo0: {
      stargazerCount: 1, forkCount: 0, pushedAt: null, visibility: 'PUBLIC',
      nameWithOwner: 'Org/Repo', defaultBranchRef: { target: { oid: head } },
    } } });
    if (url.pathname.endsWith('/license')) {
      const licence = url.searchParams.get('ref') === indexed ? 'MIT' : root;
      if (!licence || hiddenRoot) return new Response(null, { status: 404 });
      return Response.json({ ...blob(licence), path: 'LICENSE', sha: 'root-' + licence, license: { spdx_id: 'NOASSERTION' } });
    }
    if (url.pathname.includes('/git/trees/')) {
      const current = !url.pathname.endsWith('/' + indexed);
      const tree = [
        ...(!current || root ? [{ path: 'LICENSE', sha: 'root-' + (current ? root : 'MIT'), size: 3 }] : []),
        ...paths.map(path => ({ path: path + '/SKILL.md', sha: 'md', size: markdown.length })),
        ...(current && scoped ? [{ path: scoped + '/COPYING', sha: 'scoped', size: 11 }] : []),
      ].map(entry => ({ ...entry, mode: '100644', type: 'blob' }));
      return Response.json({ tree, truncated: false });
    }
    if (url.pathname.includes('/blobs/root-')) return Response.json(blob(decodeURIComponent(url.pathname.split('/blobs/root-')[1])));
    if (url.pathname.endsWith('/blobs/md')) return Response.json(blob(markdown));
    if (url.pathname.endsWith('/blobs/scoped')) return Response.json(blob('Proprietary'));
    throw new Error('Unexpected request ' + url);
  }));
  return { calls, hideLicenseEndpoint() { hiddenRoot = true; }, setHead(revision: string, license: string, restrictedPath = '') {
    head = revision; root = license; scoped = restrictedPath;
  } };
}

function githubEnv(db: D1Database) {
  return { DB: db, GITHUB_TOKEN: 'test',
    R2: { get() { throw new Error('Unexpected R2 read'); }, list() { throw new Error('Unexpected R2 list'); } } as unknown as R2Bucket };
}

describe('license-only upstream changes and Cloudflare work', () => {
  it('renews unchanged proofs in one GitHub request, without reading files or reserving a REST budget', async () => {
    const { db, sqlite, queries } = createMigratedDb();
    try {
      const paths = Array.from({ length: LICENSE_AUDIT_BATCH }, (_, i) => 'p' + i);
      const remote = upstream(paths);
      const insert = sqlite.prepare(`INSERT INTO skills(id,slug,name,repo_owner,repo_name,skill_path,commit_sha,license_status,
        license_checked_head,license_checked_commit,license_next_check_at) VALUES (?,?,'Test','org','repo',?,'original','redistributable','original','original',1)`);
      paths.forEach(path => insert.run(path, 'org/' + path, path));
      const reserve = vi.fn(async () => true);
      const audit = await auditSkillLicenses(githubEnv(db), 1000, reserve);
      expect(audit).toMatchObject({ reviewed: LICENSE_AUDIT_BATCH, unchanged: LICENSE_AUDIT_BATCH, githubRequests: 1, eligibilityChanges: 0 });
      expect(remote.calls).toEqual(['/graphql']);
      expect(reserve).not.toHaveBeenCalled();
      expect(queries.some(q => q.sql.includes('SET license_status'))).toBe(false);
      const before = queries.length;
      expect(await auditSkillLicenses(githubEnv(db), 2000)).toMatchObject({ reviewed: 0, githubRequests: 0 });
      expect(queries.slice(before)).toHaveLength(1);
    } finally { sqlite.close(); }
  });

  it('withdraws every granted sibling on one root change and only restores individually verified paths', async () => {
    const { db, sqlite, queries } = createMigratedDb();
    try {
      const paths = Array.from({ length: 85 }, (_, i) => 'p' + i);
      const remote = upstream(paths);
      const insert = sqlite.prepare(`INSERT INTO skills(id,slug,name,repo_owner,repo_name,skill_path,commit_sha,license_status,
        license_checked_head,license_checked_commit,license_next_check_at,quality_status)
        VALUES (?,?,'Test','org','repo',?,'original','redistributable','original','original',?, 'eligible')`);
      paths.forEach((path, i) => insert.run(path, 'org/' + path, path, i === 0 ? 1 : 999_999));
      sqlite.exec(`INSERT INTO skills(id,slug,name,repo_owner,repo_name,license_status,license_next_check_at)
        VALUES ('other','org/other','Unrelated','org','different','redistributable',999999);
        INSERT INTO category_public_stats(category_slug,license_reviewed) VALUES ('used',1),('unrelated',1);
        INSERT INTO skill_categories(skill_id,category_slug) VALUES ('p82','used');`);
      remote.setHead('closed', 'Proprietary');
      expect(await auditSkillLicenses(githubEnv(db), 1000)).toMatchObject({ repositoryWithdrawals: 85 });
      expect(remote.calls).toEqual(['/graphql', '/repos/org/repo/license?ref=closed']);
      expect(sqlite.prepare("SELECT COUNT(*) AS n FROM skills WHERE license_status='restricted'").get()?.n).toBe(85);
      expect(sqlite.prepare("SELECT id FROM skills WHERE license_status='redistributable'").all()).toEqual([{ id: 'other' }]);
      expect(sqlite.prepare('SELECT category_slug FROM category_public_stats WHERE license_reviewed=0').all()).toEqual([{ category_slug: 'used' }]);
      expect(await readLicenseDiscoveryRevision(db)).toBe(1);
      const bulk = queries.find(q => q.sql.includes('license_checked_commit = commit_sha, license_checked_at'))!;
      const plan = sqlite.prepare('EXPLAIN QUERY PLAN ' + bulk.sql).all(...bulk.params).map(row => row.detail).join('\n');
      expect(plan).toMatch(/SEARCH skills USING INDEX .*repo_owner=\? AND repo_name=\?/);
      await observeRootLicense(db, 'Org', 'Repo', 'older', null, 900);
      await observeRootLicense(db, 'Org', 'Repo', 'closed', null, 1100);
      expect(sqlite.prepare('SELECT blocked FROM github_license_blocks').get()?.blocked).toBe(1);
      const repo = { id: 92, owner: { login: 'org', id: 7 }, name: 'repo', html_url: 'https://github.com/org/repo',
        stargazers_count: 0, forks_count: 0 } as Parameters<typeof createSkill>[0];
      const staleGrant = () => createSkill(repo, { name: 'racing', description: null }, githubEnv(db) as Parameters<typeof createSkill>[2],
        { contentHash: 'abc', lastCommitAt: null, skillMdFirstCommitAt: null, repoCreatedAt: null }, 'original',
        { files: [], fileTree: [], commitSha: 'original', indexedAt: new Date().toISOString() }, 'racing', null,
        { status: 'redistributable', label: 'MIT', source: 'LICENSE' });
      await expect(staleGrant()).rejects.toThrow();
      remote.calls.length = 0;
      remote.setHead('reopened', 'MIT', 'p0');
      sqlite.exec("UPDATE skills SET license_next_check_at=1 WHERE id IN ('p0','p1')");
      await auditSkillLicenses(githubEnv(db), 2000);
      expect(sqlite.prepare("SELECT id FROM skills WHERE repo_name='repo' AND license_status='redistributable'").all()).toEqual([{ id: 'p1' }]);
      expect(sqlite.prepare("SELECT license_source FROM skills WHERE id='p0'").get()?.license_source).toBe('reopened:p0/COPYING');
      expect(remote.calls.filter(path => path.includes('/blobs/md'))).toHaveLength(1);
      expect(remote.calls).toContain('/repos/org/repo/license?ref=original');
      expect(await readLicenseDiscoveryRevision(db)).toBe(1);
      await expect(staleGrant()).rejects.toThrow();
    } finally { sqlite.close(); }
  });

  it('uses a restrictive root file from the Git tree when the license endpoint returns 404', async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      const remote = upstream(['first','sibling']);
      remote.setHead('custom','Proprietary');
      remote.hideLicenseEndpoint();
      sqlite.exec(`INSERT INTO skills(id,slug,name,repo_owner,repo_name,skill_path,commit_sha,license_status,license_next_check_at) VALUES
        ('first','org/first','First','org','repo','first','original','redistributable',1),
        ('sibling','org/sibling','Sibling','org','repo','sibling','original','redistributable',999999)`);
      expect(await auditSkillLicenses(githubEnv(db), 1000)).toMatchObject({ repositoryWithdrawals: 2 });
      expect(sqlite.prepare("SELECT count(*) AS n FROM skills WHERE license_status='restricted'").get()?.n).toBe(2);
    } finally { sqlite.close(); }
  });

  it('queues recheck for siblings that inherited a deleted root grant without busting discovery revision', async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      const remote = upstream(['one','two','independent']);
      remote.setHead('removed', '');
      const add = sqlite.prepare(`INSERT INTO skills(id,slug,name,repo_owner,repo_name,skill_path,commit_sha,license_source,
        license_status,license_checked_head,license_checked_commit,license_next_check_at)
        VALUES (?,?,'Test','org','repo',?,'original',?,'redistributable','original','original',?)`);
      for (const [path, source, next] of [['one','original:LICENSE',1],['two','LICENSE',9000],['independent','SKILL.md',9000]] as const) {
        add.run(path, 'org/' + path, path, source, next);
      }
      await auditSkillLicenses(githubEnv(db), 1000);
      expect(sqlite.prepare("SELECT id FROM skills WHERE license_status='redistributable'").all()).toEqual([{ id: 'independent' }]);
      expect(await readLicenseDiscoveryRevision(db)).toBe(0);
      await auditSkillLicenses(githubEnv(db), 2000);
      expect(sqlite.prepare("SELECT count(*) AS n FROM skills WHERE license_status='unknown'").get()?.n).toBe(2);
    } finally { sqlite.close(); }
  });

  it('caps outbound fetches across a batch and resumes deferred work on later ticks', async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      const paths = Array.from({ length: LICENSE_AUDIT_BATCH }, (_, i) => 'p' + i);
      const remote = upstream(paths);
      // Each entry has a different immutable indexed commit, so no historical
      // tree can be assumed equivalent even though the current head is shared.
      const insert = sqlite.prepare(`INSERT INTO skills(id,slug,name,repo_owner,repo_name,skill_path,commit_sha)
        VALUES (?,?,'Test','org','repo',?,?)`);
      paths.forEach((path, i) => insert.run(path, 'org/' + path, path, 'indexed-' + i));
      remote.setHead('main', 'MIT');
      const first = await auditSkillLicenses(githubEnv(db), 1000);
      expect(first.githubRequests).toBe(LICENSE_AUDIT_GITHUB_REQUESTS);
      expect(first.deferred).toBeGreaterThan(0);
      expect(remote.calls.filter(url => url.endsWith('/trees/main?recursive=1'))).toHaveLength(1);
      for (let tick = 2; tick <= 5; tick++) {
        const result = await auditSkillLicenses(githubEnv(db), tick * 1000);
        expect(result.githubRequests).toBeLessThanOrEqual(LICENSE_AUDIT_GITHUB_REQUESTS);
      }
      expect(sqlite.prepare("SELECT count(*) AS n FROM skills WHERE license_status='redistributable'").get()?.n).toBe(LICENSE_AUDIT_BATCH);
    } finally { sqlite.close(); }
  });
});
