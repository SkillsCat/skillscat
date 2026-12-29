import * as yaml from 'yaml';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { auditSkillLicenses, LICENSE_AUDIT_BATCH } from '../workers/shared/license-audit';
import { GithubLicenseReader } from '../workers/shared/github-license';
import { graphqlBatchRepoMetadata } from '../src/lib/server/github-client/queries';
import { getLicenseDiscoveryRevision, readLicenseDiscoveryRevision } from '../src/lib/server/cache/license-discovery';
import { computeSha256Hex } from '../src/lib/server/skill/dedup';
import { createMemoryKv, createMigratedDb } from './helpers/migrated-db';

vi.mock('yaml', { spy: true });
vi.mock('../src/lib/server/github-client/queries', () => ({ graphqlBatchRepoMetadata: vi.fn() }));

function bucket(files: Record<string, string> = {}): R2Bucket {
  return {
    list: async ({ prefix }: { prefix: string }) => ({
      truncated: false,
      objects: Object.entries(files).filter(([key]) => key.startsWith(prefix)).map(([key, content]) => ({ key, size: content.length })),
    }),
    get: async (key: string) => key in files
      ? { size: files[key].length, text: async () => files[key], json: async () => JSON.parse(files[key]) } : null,
  } as unknown as R2Bucket;
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('bounded license review using the migrated catalog', () => {
  it('reviews expiring grants during backfill, checks missing bundle files and verifies archived upload content', async () => {
    const { sqlite, db } = createMigratedDb();
    const text = '---\nlicense: MIT\n---\nArchived skill';
    try {
      sqlite.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<36)
        INSERT INTO skills(id,slug,name,source_type) SELECT 'z'||i,'org/legacy-'||i,'Legacy','upload' FROM n`);
      sqlite.prepare(`INSERT INTO skills(id,slug,name,source_type,license_status,license_next_check_at,readme,file_structure)
        VALUES ('expiring','org/expiring','Expiring','upload','redistributable',100,?,?)`).run(text,
        JSON.stringify({ fileTree: [{ path: 'COPYING', type: 'file' }] }));
      sqlite.prepare(`INSERT INTO skills(id,slug,name,source_type,tier,updated_at,content_hash)
        VALUES ('archived','org/archived','Archived','upload','archived',100,?)`).run(await computeSha256Hex(text));
      const result = await auditSkillLicenses({ DB: db, R2: bucket({
        'archive/1970/01/archived.json': JSON.stringify({ slug: 'org/archived', skillMdContent: text }),
      }) }, 1000);
      expect(result.reviewed).toBe(LICENSE_AUDIT_BATCH);
      expect(sqlite.prepare("SELECT license_status, license_source FROM skills WHERE id='expiring'").get())
        .toEqual({ license_status: 'unknown', license_source: 'missing_license_file' });
      expect(sqlite.prepare("SELECT license_status FROM skills WHERE id='archived'").get()?.license_status).toBe('redistributable');
    } finally { sqlite.close(); }
  });
  it('visits legacy uploads across all tiers and visibilities, resumes and stops when caught up', async () => {
    const { sqlite, db, queries } = createMigratedDb();
    try {
      const add = sqlite.prepare(`INSERT INTO skills(id, slug, name, source_type, visibility, tier, readme)
        VALUES (?, ?, 'Tool', 'upload', ?, ?, ?)`);
      for (let n = 0; n < LICENSE_AUDIT_BATCH + 3; n++) {
        add.run(String(n), 'org/skill-' + n, n === 1 ? 'private' : 'public', n === 2 ? 'archived' : 'cold',
          n === 1 ? '# No declaration' : '---\nname: tool\nlicense: MIT\n---\nInstructions');
      }
      const env = { DB: db, R2: bucket({ 'skills/org/skill-0/LICENSE': 'Proprietary' }) };
      expect(sqlite.prepare("SELECT count(*) AS n FROM skills WHERE license_status='pending' AND license_next_check_at=0").get()?.n).toBe(LICENSE_AUDIT_BATCH + 3);
      const first = await auditSkillLicenses(env, 1000);
      expect(first.reviewed).toBe(LICENSE_AUDIT_BATCH);
      const read = queries.find(q => q.sql.includes('FROM skills INDEXED BY skills_license_review_idx'))!;
      expect(sqlite.prepare('EXPLAIN QUERY PLAN ' + read.sql).all(...read.params).map(r => r.detail).join('\n'))
        .toContain('SEARCH skills USING INDEX skills_license_review_idx');
      expect((await auditSkillLicenses(env, 2000)).reviewed).toBe(3);
      expect((await auditSkillLicenses(env, 3000)).reviewed).toBe(0);
      expect(sqlite.prepare("SELECT license_status,license_source FROM skills WHERE id='0'").get()).toEqual({ license_status: 'restricted', license_source: 'LICENSE' });
      expect(sqlite.prepare("SELECT license_status, license_checked_at FROM skills WHERE id='1'").get()).toMatchObject({ license_status: 'unknown', license_checked_at: 1000 });
      expect(sqlite.prepare("SELECT license_status FROM skills WHERE id='2'").get()?.license_status).toBe('redistributable');
      expect(await readLicenseDiscoveryRevision(db)).toBe(1);
    } finally { sqlite.close(); }
  });

  it('checks the live and indexed revisions, retries temporary failures, and cannot overwrite a racing reindex', async () => {
    const { sqlite, db } = createMigratedDb();
    try {
      const insert = sqlite.prepare(`INSERT INTO skills(id,name,slug,source_type,repo_owner,repo_name,skill_path,commit_sha)
        VALUES (?, 'Tool', ?, 'github','org','repo',?,'old')`);
      for (const id of ['allowed', 'downgrade', 'oldrestricted', 'failure', 'race']) insert.run(id, 'org/' + id, id);
      sqlite.exec("UPDATE skills SET license_status='redistributable' WHERE id='downgrade'");
      vi.mocked(graphqlBatchRepoMetadata).mockImplementation(async rows => new Map(rows.map(row => [row.id, {
        stargazerCount: 1, forkCount: 0, pushedAt: null, visibility: 'PUBLIC', nameWithOwner: 'ORG/REPO', defaultBranchRef: { target: { oid: 'head' } },
      }])));
      const review = vi.spyOn(GithubLicenseReader.prototype, 'review').mockImplementation(async (revision, path) => {
        if (path === 'failure') throw new Error('rate limit');
        if (path === 'race') sqlite.exec("UPDATE skills SET commit_sha='new', license_status='restricted' WHERE id='race'");
        const restricted = (path === 'oldrestricted' && revision === 'old') || path === 'downgrade';
        return { status: restricted ? 'restricted' : 'redistributable', label: restricted ? 'Proprietary' : 'MIT', source: 'LICENSE' };
      });
      const env = { DB: db, R2: bucket(), GITHUB_TOKEN: 'test-token' };
      const deferred = await auditSkillLicenses(env, 999, async () => false);
      expect(deferred).toMatchObject({ reviewed: 1, pending: 1, deferred: 5 });
      sqlite.exec("UPDATE skills SET license_next_check_at=1 WHERE id='downgrade'");
      expect(review).not.toHaveBeenCalled();
      const result = await auditSkillLicenses(env, 1000);
      expect(result).toMatchObject({ reviewed: 4, redistributable: 1, restricted: 2, pending: 1 });
      expect(review).toHaveBeenCalledWith('head', 'oldrestricted');
      expect(review).toHaveBeenCalledWith('old', 'oldrestricted');
      expect(review).not.toHaveBeenCalledWith('old', 'downgrade');
      expect(sqlite.prepare("SELECT commit_sha, license_status, license_checked_at FROM skills WHERE id='race'").get())
        .toMatchObject({ commit_sha: 'new', license_status: 'restricted', license_checked_at: null });
      expect(await getLicenseDiscoveryRevision(db)).toBe(2);
      expect(sqlite.prepare("SELECT license_next_check_at FROM skills WHERE id='allowed'").get()?.license_next_check_at).toBe(1000 + 14 * 86_400_000);
      expect(sqlite.prepare("SELECT license_next_check_at FROM skills WHERE id='failure'").get()?.license_next_check_at).toBe(3_601_000);
    } finally { sqlite.close(); }
  });

  it('preserves existing resolved statuses when GitHub GraphQL fails transiently and marks non-public repos unavailable', async () => {
    const { sqlite, db } = createMigratedDb();
    try {
      sqlite.prepare(`INSERT INTO skills(id,name,slug,source_type,repo_owner,repo_name,skill_path,commit_sha,
        license_status,license_label,license_source,license_checked_head,license_checked_commit,license_next_check_at)
        VALUES
          ('keep','Tool','org/keep','github','org','repo','','sha-1','redistributable','MIT','sha-1:LICENSE','sha-1','sha-1',1),
          ('stay-restricted','Tool','org/stay','github','org','repo','r','sha-1','restricted','Proprietary','sha-1:LICENSE','sha-1','sha-1',1)`).run();
      vi.mocked(graphqlBatchRepoMetadata).mockImplementation(async (rows, opts) => {
        opts.onChunkError?.(rows, new Error('503 transient'));
        return new Map();
      });
      const result = await auditSkillLicenses({ DB: db, R2: bucket(), GITHUB_TOKEN: 'test-token' }, 5_000);
      expect(result.deferred).toBe(2);
      expect(result.eligibilityChanges).toBe(0);
      expect(await getLicenseDiscoveryRevision(db)).toBe(0);
      expect(sqlite.prepare("SELECT license_status, license_checked_head, license_next_check_at FROM skills WHERE id='keep'").get())
        .toEqual({ license_status: 'redistributable', license_checked_head: 'sha-1', license_next_check_at: 5_000 + 3_600_000 });
      expect(sqlite.prepare("SELECT license_status, license_next_check_at FROM skills WHERE id='stay-restricted'").get())
        .toEqual({ license_status: 'restricted', license_next_check_at: 5_000 + 3_600_000 });

      sqlite.prepare(`INSERT INTO skills(id,name,slug,source_type,repo_owner,repo_name,skill_path,commit_sha,license_next_check_at)
        VALUES ('gone','Gone','org/gone','github','org','private-repo','','sha-2',1)`).run();
      vi.mocked(graphqlBatchRepoMetadata).mockResolvedValueOnce(new Map([['gone', {
        stargazerCount: 0, forkCount: 0, pushedAt: null, visibility: 'PRIVATE', nameWithOwner: 'org/private-repo', defaultBranchRef: { target: { oid: 'sha-2' } },
      }]]));
      const goneResult = await auditSkillLicenses({ DB: db, R2: bucket(), GITHUB_TOKEN: 'test-token' }, 6_000);
      expect(goneResult).toMatchObject({ reviewed: 1, unavailable: 1, eligibilityChanges: 1 });
      expect(sqlite.prepare("SELECT license_status, license_source FROM skills WHERE id='gone'").get())
        .toEqual({ license_status: 'unavailable', license_source: 'source_unavailable' });
      expect(await readLicenseDiscoveryRevision(db)).toBe(1);
    } finally { sqlite.close(); }
  });

  it('parses upload SKILL.md YAML frontmatter at most once per audited upload skill', async () => {
    const { sqlite, db } = createMigratedDb();
    const parseSpy = vi.mocked(yaml.parseDocument);
    parseSpy.mockClear();
    try {
      sqlite.prepare(`INSERT INTO skills(id,slug,name,source_type,readme)
        VALUES ('u1','org/u1','U1','upload',?),('u2','org/u2','U2','upload',?)`)
        .run('---\nname: u1\nlicense: MIT\n---\nBody', '---\nname: u2\n---\nNo license key');
      const result = await auditSkillLicenses({ DB: db, R2: bucket() }, 1_000);
      expect(result).toMatchObject({ reviewed: 2, redistributable: 1, unknown: 1 });
      expect(parseSpy).toHaveBeenCalledTimes(2);
    } finally {
      sqlite.close();
    }
  });

  it('queues canonical reindexing for renamed public repos and refactored skill paths, and rechecks policy-updated blocks', async () => {
    const { sqlite, db } = createMigratedDb();
    const { kv } = createMemoryKv();
    const queued: unknown[] = [];
    const queue = { send: vi.fn(async (msg: unknown) => { queued.push(msg); }) } as never;
    try {
      // 1. Previously blocked open-core repo in github_license_blocks gets scheduled for recheck once
      sqlite.prepare(`INSERT INTO github_license_blocks(repository, head, blocked, observed_at)
        VALUES ('opencore/db', 'sha-oc', 1, 500)`).run();
      sqlite.prepare(`INSERT INTO skills(id,name,slug,source_type,repo_owner,repo_name,skill_path,commit_sha,
        license_status,license_label,license_source,license_checked_head,license_checked_commit,license_next_check_at)
        VALUES ('oc','OpenCore','opencore/db/tool','github','OpenCore','db','skills/tool','sha-oc',
          'restricted','Proprietary','sha-oc:LICENSE-ENTERPRISE','sha-oc','sha-oc',999_999)`).run();

      // 2. Renamed public repo ('oldorg/oldrepo' -> 'neworg/newrepo') defers blackout while indexing runs
      sqlite.prepare(`INSERT INTO skills(id,name,slug,source_type,repo_owner,repo_name,skill_path,commit_sha,
        license_status,license_label,license_source,license_next_check_at)
        VALUES ('ren','Renamed','oldorg/oldrepo','github','oldorg','oldrepo','','sha-ren','redistributable','MIT','LICENSE',1)`).run();

      // 3. Refactored skill path ('moved/old' missing at sha-new, but repo still has skills) queues check_skill
      sqlite.prepare(`INSERT INTO skills(id,name,slug,source_type,repo_owner,repo_name,skill_path,commit_sha,
        license_status,license_next_check_at)
        VALUES ('mov','Moved','mover/repo/old','github','mover','repo','moved/old','sha-old','redistributable',2)`).run();

      vi.mocked(graphqlBatchRepoMetadata).mockImplementation(async (rows) => new Map(rows.map((row) => {
        if (row.id === 'oc') {
          return [row.id, { stargazerCount: 10, forkCount: 1, pushedAt: null, visibility: 'PUBLIC', nameWithOwner: 'OpenCore/db', defaultBranchRef: { target: { oid: 'sha-oc' } } }];
        }
        if (row.id === 'ren') {
          return [row.id, { stargazerCount: 50, forkCount: 2, pushedAt: null, visibility: 'PUBLIC', nameWithOwner: 'NewOrg/NewRepo', defaultBranchRef: { target: { oid: 'sha-ren' } } }];
        }
        return [row.id, { stargazerCount: 20, forkCount: 1, pushedAt: null, visibility: 'PUBLIC', nameWithOwner: 'mover/repo', defaultBranchRef: { target: { oid: 'sha-new' } } }];
      })));

      vi.spyOn(GithubLicenseReader.prototype, 'review').mockImplementation(async (_ref, path) => {
        if (path === 'skills/tool') return { status: 'unknown', label: null, source: 'LICENSE-ENTERPRISE' };
        return { status: 'unavailable', label: null, source: 'missing_skill' };
      });
      vi.spyOn(GithubLicenseReader.prototype, 'observeCurrentRoot').mockResolvedValue({
        withdrawn: 0,
        coversPreviousGrant: false,
      });
      vi.spyOn(GithubLicenseReader.prototype, 'hasDiscoverableSkills').mockResolvedValue(true);

      const env = { DB: db, R2: bucket(), KV: kv, INDEXING_QUEUE: queue, GITHUB_TOKEN: 'test-token' };
      const first = await auditSkillLicenses(env, 2_000);
      expect(first).toMatchObject({ reviewed: 2, unknown: 1, unavailable: 1, deferred: 1 });

      // OpenCore skill recovered from restricted -> unknown
      expect(sqlite.prepare("SELECT license_status FROM skills WHERE id='oc'").get()?.license_status).toBe('unknown');
      // Renamed skill kept discoverable for 1h while NewOrg/NewRepo was queued
      expect(sqlite.prepare("SELECT license_status, license_next_check_at FROM skills WHERE id='ren'").get())
        .toEqual({ license_status: 'redistributable', license_next_check_at: 2_000 + 3_600_000 });
      // Both NewOrg/NewRepo and mover/repo were queued for check_skill
      expect(queued).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: 'check_skill', repoOwner: 'NewOrg', repoName: 'NewRepo', headSha: 'sha-ren' }),
        expect.objectContaining({ type: 'check_skill', repoOwner: 'mover', repoName: 'repo', headSha: 'sha-new' }),
      ]));

      // Once NewOrg/NewRepo is indexed and discoverable, the next audit retires oldorg/oldrepo cleanly
      sqlite.prepare(`INSERT INTO skills(id,name,slug,source_type,repo_owner,repo_name,skill_path,commit_sha,visibility,license_status)
        VALUES ('new-ren','Renamed','neworg/newrepo','github','NewOrg','NewRepo','','sha-ren','public','redistributable')`).run();
      const second = await auditSkillLicenses(env, 2_000 + 3_600_000);
      expect(second).toMatchObject({ reviewed: 1, unavailable: 1 });
      expect(sqlite.prepare("SELECT license_status, license_source FROM skills WHERE id='ren'").get())
        .toEqual({ license_status: 'unavailable', license_source: 'source_unavailable' });
    } finally {
      sqlite.close();
    }
  });
});
