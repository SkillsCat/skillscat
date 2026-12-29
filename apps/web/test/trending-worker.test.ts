import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { syncCategoryPublicStatsMock } = vi.hoisted(() => ({
  syncCategoryPublicStatsMock: vi.fn(async () => {}),
}));

vi.mock('../src/lib/server/db/business/stats', () => ({
  syncCategoryPublicStats: syncCategoryPublicStatsMock,
}));

import { changedContentHead, changedLicenseHead, getSkillRefreshSelectColumns, resolveRefreshRepoMetrics, resolveUpstreamContentRefresh } from '../workers/shared/trending/refresh';
import { reconcileRepositoryVisibility } from '../workers/shared/trending/repo-visibility';
import { createMemoryKv, createMigratedDb } from './helpers/migrated-db';
import {
  calculateTrendingScore,
  detectReclassificationNeeded,
  loadRepoSiblingRefreshUpdates,
  queueChangedContentRefreshes,
  queueTrendingHeadSecurityPremium,
  shouldRegenerateTrendingListCaches,
  syncUpdatedSkillCategoryStats,
  syncUpdatedSkillCategoryStatsOncePerDay,
} from '../workers/trending';
import { buildTrendingSnapshot } from '../src/lib/server/ranking/trending-snapshot';
import type { SkillRecord } from '../workers/shared/types';

type RefreshSkill = Pick<SkillRecord, 'id' | 'stars' | 'forks' | 'last_commit_at'>;

const baseSkill: RefreshSkill = {
  id: 'skill-1',
  stars: 123,
  forks: 17,
  last_commit_at: 1_700_000_000_000,
};

beforeEach(() => {
  syncCategoryPublicStatsMock.mockClear();
});

describe('early license review on a metrics refresh', () => {
  it('only advances a future review for the same public repository when its default head changed', () => {
    const skill = { repo_owner: 'org', repo_name: 'repo', license_checked_head: 'old', license_next_check_at: 999 };
    const data = { nameWithOwner: 'Org/Repo', visibility: 'PUBLIC', defaultBranchRef: { target: { oid: 'changed' } } };
    expect(changedLicenseHead(skill, data, 100)).toBe('changed');
    expect(changedLicenseHead(skill, { ...data, visibility: 'PRIVATE' }, 100)).toBeUndefined();
    expect(changedLicenseHead(skill, { ...data, nameWithOwner: 'Org/Renamed' }, 100)).toBeUndefined();
    expect(changedLicenseHead({ ...skill, license_checked_head: 'changed' }, data, 100)).toBeUndefined();
    expect(changedLicenseHead({ ...skill, license_next_check_at: 1 }, data, 100)).toBeUndefined();
    const now = 2_000_000_000;
    const recentSkill = {
      ...skill,
      license_status: 'redistributable',
      license_label: 'MIT',
      license_checked_at: now - 3_600_000,
      license_next_check_at: now + 86_400_000,
    };
    expect(changedLicenseHead(recentSkill, { ...data, licenseInfo: { spdxId: 'MIT' } }, now)).toBeUndefined();
    expect(changedLicenseHead(recentSkill, { ...data, licenseInfo: { spdxId: 'NOASSERTION' } }, now)).toBe('changed');
    expect(changedLicenseHead(recentSkill, { ...data, licenseInfo: { spdxId: 'Apache-2.0' } }, now)).toBe('changed');
  });
});

describe('getSkillRefreshSelectColumns', () => {
  it('selects forks and commit_sha for refresh fallbacks and upstream change checks', () => {
    const cols = getSkillRefreshSelectColumns();
    expect(cols).toContain('forks');
    expect(cols).toContain('commit_sha');
  });
});

describe('upstream content refresh detection and queueing', () => {
  it('detects public GitHub repos whose default head moved past the indexed commit_sha', () => {
    const skill = {
      source_type: 'github',
      repo_owner: 'org',
      repo_name: 'repo',
      commit_sha: 'old-sha',
      license_status: 'redistributable',
    };
    const data = {
      nameWithOwner: 'Org/Repo',
      visibility: 'PUBLIC',
      defaultBranchRef: { target: { oid: 'new-sha' } },
    };

    expect(changedContentHead(skill, data)).toBe('new-sha');
    expect(changedContentHead({ ...skill, commit_sha: 'new-sha' }, data)).toBeUndefined();
    expect(changedContentHead({ ...skill, commit_sha: null }, data)).toBeUndefined();
    expect(changedContentHead({ ...skill, source_type: 'upload' }, data)).toBeUndefined();
    expect(changedContentHead({ ...skill, license_status: 'restricted' }, data)).toBeUndefined();
    // An 'unavailable' skill whose commit_sha lags behind HEAD must still trigger a repo scan
    // so moved SKILL.md paths can be discovered (processed-candidate KV markers stop loops).
    expect(changedContentHead({ ...skill, license_status: 'unavailable' }, data)).toBe('new-sha');
    expect(changedContentHead(skill, { ...data, visibility: 'PRIVATE' })).toBeUndefined();
    expect(changedContentHead(skill, { ...data, nameWithOwner: 'Org/Renamed' })).toBeUndefined();
    expect(resolveUpstreamContentRefresh(skill, { ...data, nameWithOwner: 'NewOrg/Renamed' })).toEqual({
      owner: 'NewOrg',
      name: 'Renamed',
      headSha: 'new-sha',
      renamedFrom: { owner: 'org', name: 'repo' },
    });
  });

  it('skips queueing repos already marked processed at the target headSha in KV', async () => {
    const { kv } = createMemoryKv();
    await kv.put('indexing:processed:acme/done::sha-done', '1');
    const sent: unknown[] = [];
    const env = {
      KV: kv,
      INDEXING_QUEUE: { send: vi.fn(async (msg: unknown) => { sent.push(msg); }) } as never,
    };
    const queued = await queueChangedContentRefreshes(env, [
      { owner: 'Acme', name: 'Done', headSha: 'sha-done' },
      { owner: 'Acme', name: 'Fresh', headSha: 'sha-fresh' },
    ], 1_700_000_000_000);
    expect(queued).toBe(1);
    expect(sent).toEqual([expect.objectContaining({ repoOwner: 'Acme', repoName: 'Fresh', headSha: 'sha-fresh' })]);
  });

  it('deduplicates by repo@headSha across runs and enforces per-run cap', async () => {
    const { kv } = createMemoryKv();
    const sent: unknown[] = [];
    const env = {
      KV: kv,
      INDEXING_QUEUE: { send: vi.fn(async (msg: unknown) => { sent.push(msg); }) } as never,
      TRENDING_CONTENT_REFRESH_MAX_REPOS: '2',
    };

    const repos = [
      { owner: 'Acme', name: 'One', headSha: 'sha-1' },
      { owner: 'acme', name: 'one', headSha: 'sha-1' },
      { owner: 'Acme', name: 'Two', headSha: 'sha-2' },
      { owner: 'Acme', name: 'Three', headSha: 'sha-3' },
    ];

    const first = await queueChangedContentRefreshes(env, repos, 1_700_000_000_000);
    expect(first).toBe(2);
    expect(sent).toEqual([
      {
        type: 'check_skill',
        repoOwner: 'Acme',
        repoName: 'One',
        headSha: 'sha-1',
        submittedBy: 'trending-content-refresh',
        submittedAt: new Date(1_700_000_000_000).toISOString(),
      },
      {
        type: 'check_skill',
        repoOwner: 'Acme',
        repoName: 'Two',
        headSha: 'sha-2',
        submittedBy: 'trending-content-refresh',
        submittedAt: new Date(1_700_000_000_000).toISOString(),
      },
    ]);

    // Second run skips already-queued repo@headSha and picks up the capped third repo
    const second = await queueChangedContentRefreshes(env, repos, 1_700_000_060_000);
    expect(second).toBe(1);
    expect(sent).toHaveLength(3);
    expect(sent[2]).toMatchObject({ repoOwner: 'Acme', repoName: 'Three', headSha: 'sha-3' });
  });
});

describe('resolveRefreshRepoMetrics', () => {
  it('keeps stored metrics when GitHub metadata is unavailable', () => {
    expect(resolveRefreshRepoMetrics(baseSkill, null)).toEqual({
      stars: 123,
      forks: 17,
      lastCommitAt: 1_700_000_000_000,
    });
  });

  it('keeps the stored last commit timestamp when pushedAt is null', () => {
    expect(resolveRefreshRepoMetrics(baseSkill, {
      stargazerCount: 150,
      forkCount: 23,
      pushedAt: null,
    })).toEqual({
      stars: 150,
      forks: 23,
      lastCommitAt: 1_700_000_000_000,
    });
  });

  it('refuses to build an update when fallback metrics are missing', () => {
    const incompleteSkill = {
      ...baseSkill,
      forks: undefined,
    } as unknown as RefreshSkill;

    expect(resolveRefreshRepoMetrics(incompleteSkill, null)).toBeNull();
  });
});

class SqliteD1Statement {
  private params: unknown[] = [];

  constructor(
    private readonly db: DatabaseSync,
    private readonly sql: string
  ) {}

  bind(...params: unknown[]) {
    this.params = params;
    return this;
  }

  async all<T>() {
    const results = this.db.prepare(this.sql).all(...this.params) as T[];
    return { results };
  }
}

class SqliteD1Database {
  constructor(private readonly db: DatabaseSync) {}

  prepare(sql: string) {
    return new SqliteD1Statement(this.db, sql);
  }

  async batch<T>(statements: SqliteD1Statement[]) {
    return Promise.all(statements.map((statement) => statement.all<T>()));
  }
}

function createRepoMetricsDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE skills (
      license_status TEXT, license_label TEXT, license_checked_at INTEGER,
      license_checked_head TEXT, license_next_check_at INTEGER,
      first_published_at INTEGER, created_at INTEGER, updated_at INTEGER,
      access_count_30d INTEGER DEFAULT 0, download_count_30d INTEGER DEFAULT 0, download_count_90d INTEGER DEFAULT 0,
      id TEXT PRIMARY KEY NOT NULL,
      repo_owner TEXT,
      repo_name TEXT,
      commit_sha TEXT,
      stars INTEGER DEFAULT 0,
      forks INTEGER DEFAULT 0,
      star_snapshots TEXT,
      indexed_at INTEGER NOT NULL,
      last_commit_at INTEGER,
      tier TEXT NOT NULL DEFAULT 'cold',
      last_accessed_at INTEGER,
      access_count_7d INTEGER NOT NULL DEFAULT 0,
      download_count_7d INTEGER NOT NULL DEFAULT 0,
      next_update_at INTEGER,
      source_type TEXT DEFAULT 'github'
    );
  `);
  return db;
}

describe('loadRepoSiblingRefreshUpdates', () => {
  it('splits repository lookups at the workerd compound SELECT limit', async () => {
    const sqlite = createRepoMetricsDb();
    try {
      const repos = Array.from({ length: 11 }, (_, index) => ({
        owner: 'owner', name: `repo-${index}`, stars: 42, forks: 8, pushedAt: null,
      }));
      for (const repo of repos) {
        sqlite.prepare(`INSERT INTO skills (id, repo_owner, repo_name, indexed_at, stars, forks, tier)
          VALUES (?, ?, ?, 1700000000000, 1, 1, 'cool')`).run(repo.name, repo.owner, repo.name);
      }
      const queries: string[] = [];
      const db = new SqliteD1Database(sqlite);
      const prepare = db.prepare.bind(db);
      vi.spyOn(db, 'prepare').mockImplementation((sql) => {
        queries.push(sql);
        // Stock SQLite allows 500 terms; workerd permits only five.
        if ((sql.match(/UNION ALL/g)?.length ?? 0) >= 5) {
          throw new Error('D1_ERROR: too many terms in compound SELECT: SQLITE_ERROR');
        }
        return prepare(sql);
      });
      const updates = await loadRepoSiblingRefreshUpdates(db as never, repos, ['repo-0']);
      expect(updates.map((update) => update.id).sort()).toEqual(repos.slice(1).map((repo) => repo.name).sort());
      expect(updates.every((update) => update.stars === 42 && update.forks === 8)).toBe(true);
      expect(queries).toHaveLength(3);
    } finally { sqlite.close(); }
  });

  it('recomputes all derived fields for changed skills from the same repository', async () => {
    const sqlite = createRepoMetricsDb();
    sqlite.exec(`
      INSERT INTO skills (
        id, repo_owner, repo_name, stars, forks, star_snapshots, indexed_at,
        last_commit_at, tier, last_accessed_at, access_count_7d,
        download_count_7d, next_update_at, source_type
      ) VALUES
        ('selected', 'backrunner', 'skillscat', 42, 8, '[]', 1700000000000, 1700000000000, 'cool', NULL, 0, 0, NULL, 'github'),
        ('nested', 'backrunner', 'skillscat', 17, 3, 'not-json', 1700000000000, 1700000000000, 'cool', NULL, 0, 0, NULL, 'github'),
        ('archived', 'backrunner', 'skillscat', 17, 3, '[]', 1700000000000, 1700000000000, 'archived', NULL, 0, 0, NULL, 'github'),
        ('upload', 'backrunner', 'skillscat', 99, 20, '[]', 1700000000000, 1700000000000, 'cool', NULL, 0, 0, NULL, 'upload'),
        ('other', 'backrunner', 'another', 5, 1, '[]', 1700000000000, 1700000000000, 'cold', NULL, 0, 0, NULL, 'github');
    `);

    const updates = await loadRepoSiblingRefreshUpdates(
      new SqliteD1Database(sqlite) as never,
      [{
        owner: 'backrunner',
        name: 'skillscat',
        stars: 42,
        forks: 8,
        pushedAt: '2026-07-15T00:00:00Z',
      }],
      ['selected']
    );

    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      id: 'nested',
      stars: 42,
      forks: 8,
      tier: 'cool',
    });
    expect(updates[0]?.score).toBeGreaterThan(0);
    expect(updates[0]?.nextUpdateAt).toBeGreaterThan(Date.now());
    expect(JSON.parse(updates[0]?.starSnapshots || '[]')).toContainEqual(
      expect.objectContaining({ s: 42 })
    );
  });
});

describe('queueTrendingHeadSecurityPremium', () => {
  it('skips queueing when the binding is unavailable', async () => {
    expect(await queueTrendingHeadSecurityPremium({
      DB: {} as never,
      KV: {} as never,
      R2: {} as never,
    } as never)).toBe(0);
  });

  it('queues premium analysis for trending head skills missing premium coverage', async () => {
    const sent: unknown[] = [];
    const premiumDueWrites: Array<{ skillId: string; contentFingerprint: string; reason: string }> = [];
    const env = {
      DB: {
        prepare: (sql: string) => ({
          bind: (...args: unknown[]) => {
            if (sql.includes('WITH trending_head AS')) {
              return {
                all: async () => ({
                  results: [
                    {
                      id: 'skill-a',
                      contentFingerprint: 'fp-a',
                      premiumRequestedFingerprint: null,
                      premiumLastAnalyzedFingerprint: null,
                    },
                    {
                      id: 'skill-b',
                      contentFingerprint: 'fp-b',
                      premiumRequestedFingerprint: null,
                      premiumLastAnalyzedFingerprint: null,
                    },
                  ],
                }),
              };
            }

            if (sql.includes('INSERT INTO skill_security_state')) {
              premiumDueWrites.push({
                skillId: String(args[0]),
                contentFingerprint: String(args[1]),
                reason: String(args[3]),
              });
              return {
                run: async () => ({ meta: { changes: 1 } }),
              };
            }

            throw new Error(`Unexpected SQL: ${sql}`);
          },
        }),
      },
      KV: {} as never,
      R2: {} as never,
      SECURITY_ANALYSIS_QUEUE: {
        send: async (message: unknown) => {
          sent.push(message);
        },
      },
      SECURITY_PREMIUM_TOP_N: '2',
    } as never;

    expect(await queueTrendingHeadSecurityPremium(env)).toBe(2);
    expect(sent).toEqual([
      {
        type: 'analyze_security',
        skillId: 'skill-a',
        trigger: 'trending_head',
        requestedTier: 'premium',
      },
      {
        type: 'analyze_security',
        skillId: 'skill-b',
        trigger: 'trending_head',
        requestedTier: 'premium',
      },
    ]);
    expect(premiumDueWrites).toEqual([
      { skillId: 'skill-a', contentFingerprint: 'fp-a', reason: 'trending_head' },
      { skillId: 'skill-b', contentFingerprint: 'fp-b', reason: 'trending_head' },
    ]);
  });

  it('skips rewrites when the current fingerprint is already queued for premium analysis', async () => {
    const sent: unknown[] = [];
    const premiumDueWrites: Array<{ skillId: string; contentFingerprint: string; reason: string }> = [];
    const env = {
      DB: {
        prepare: (sql: string) => ({
          bind: (...args: unknown[]) => {
            if (sql.includes('WITH trending_head AS')) {
              return {
                all: async () => ({
                  results: [
                    {
                      id: 'skill-a',
                      contentFingerprint: 'fp-a',
                      premiumRequestedFingerprint: 'fp-a',
                      premiumLastAnalyzedFingerprint: null,
                    },
                    {
                      id: 'skill-b',
                      contentFingerprint: 'fp-b',
                      premiumRequestedFingerprint: null,
                      premiumLastAnalyzedFingerprint: null,
                    },
                  ],
                }),
              };
            }

            if (sql.includes('INSERT INTO skill_security_state')) {
              premiumDueWrites.push({
                skillId: String(args[0]),
                contentFingerprint: String(args[1]),
                reason: String(args[3]),
              });
              return {
                run: async () => ({ meta: { changes: 1 } }),
              };
            }

            throw new Error(`Unexpected SQL: ${sql}`);
          },
        }),
      },
      KV: {} as never,
      R2: {} as never,
      SECURITY_ANALYSIS_QUEUE: {
        send: async (message: unknown) => {
          sent.push(message);
        },
      },
      SECURITY_PREMIUM_TOP_N: '2',
    } as never;

    expect(await queueTrendingHeadSecurityPremium(env)).toBe(1);
    expect(sent).toEqual([
      {
        type: 'analyze_security',
        skillId: 'skill-b',
        trigger: 'trending_head',
        requestedTier: 'premium',
      },
    ]);
    expect(premiumDueWrites).toEqual([
      { skillId: 'skill-b', contentFingerprint: 'fp-b', reason: 'trending_head' },
    ]);
  });
});

describe('detectReclassificationNeeded', () => {
  it('queues reclassification only for hot-worthy keyword-classified skills', async () => {
    const sent: unknown[] = [];
    const env = {
      DB: {
        prepare: (sql: string) => ({
          bind: (...args: unknown[]) => {
            if (sql.includes('SELECT id, repo_owner, repo_name, skill_path, stars, tier,') && sql.includes('AS sourceHash')) {
              expect(args).toEqual(['skill-hot', 'skill-warm', 'skill-star-hot', 1000]);
              return {
                all: async () => ({
                  results: [
                    {
                      id: 'skill-hot',
                      repo_owner: 'owner',
                      repo_name: 'repo-hot',
                      skill_path: null,
                      stars: 12,
                      tier: 'hot',
                      sourceHash: 'revision',
                    },
                    {
                      id: 'skill-star-hot',
                      repo_owner: 'owner',
                      repo_name: 'repo-star-hot',
                      skill_path: 'skills/alpha',
                      stars: 1200,
                      tier: 'warm',
                      sourceHash: 'revision',
                    },
                  ],
                }),
              };
            }

            throw new Error(`Unexpected SQL: ${sql}`);
          },
        }),
      },
      KV: {} as never,
      R2: {} as never,
      CLASSIFICATION_QUEUE: {
        send: async (message: unknown) => {
          sent.push(message);
        },
      },
    } as never;

    expect(await detectReclassificationNeeded(env, ['skill-hot', 'skill-warm', 'skill-star-hot'])).toBe(2);
    expect(sent).toEqual([
      {
        type: 'classify',
        skillId: 'skill-hot',
        sourceHash: 'revision',
        repoOwner: 'owner',
        repoName: 'repo-hot',
        skillMdPath: 'skills/github/owner/repo-hot/_root_/SKILL.md',
        stars: 12,
        tier: 'hot',
        isReclassification: true,
      },
      {
        type: 'classify',
        skillId: 'skill-star-hot',
        sourceHash: 'revision',
        repoOwner: 'owner',
        repoName: 'repo-star-hot',
        skillMdPath: 'skills/github/owner/repo-star-hot/p:skills%2Falpha/SKILL.md',
        stars: 1200,
        tier: 'warm',
        isReclassification: true,
      },
    ]);
  });

  it('chunks large reclassification scans to stay below D1 variable limits', async () => {
    const bindCalls: unknown[][] = [];
    const sent: unknown[] = [];
    const updatedSkillIds = Array.from({ length: 205 }, (_, index) => `skill-${index}`);
    const env = {
      DB: {
        prepare: (sql: string) => ({
          bind: (...args: unknown[]) => {
            if (sql.includes('SELECT id, repo_owner, repo_name, skill_path, stars, tier,') && sql.includes('AS sourceHash')) {
              bindCalls.push(args);
              return {
                all: async () => ({ results: [] }),
              };
            }

            throw new Error(`Unexpected SQL: ${sql}`);
          },
        }),
      },
      KV: {} as never,
      R2: {} as never,
      CLASSIFICATION_QUEUE: {
        send: async (message: unknown) => {
          sent.push(message);
        },
      },
    } as never;

    expect(await detectReclassificationNeeded(env, updatedSkillIds)).toBe(0);
    expect(sent).toEqual([]);
    expect(bindCalls).toHaveLength(3);
    expect(bindCalls.map((args) => args.length)).toEqual([91, 91, 26]);
    expect(bindCalls.every((args) => args.length <= 100)).toBe(true);
  });
});

describe('syncUpdatedSkillCategoryStats', () => {
  it('refreshes deduped category stats for updated skills', async () => {
    const db = {
      prepare: (sql: string) => ({
        bind: (...args: unknown[]) => {
          if (sql.includes('SELECT DISTINCT category_slug as categorySlug')) {
            expect(args).toEqual(['skill-1', 'skill-2']);
            return {
              all: async () => ({
                results: [
                  { categorySlug: 'agents' },
                  { categorySlug: 'automation' },
                  { categorySlug: 'agents' },
                ],
              }),
            };
          }

          throw new Error(`Unexpected SQL: ${sql}`);
        },
      }),
    } as never;

    await expect(syncUpdatedSkillCategoryStats(db, ['skill-1', 'skill-2', 'skill-1'])).resolves.toEqual([
      'agents',
      'automation',
    ]);
    expect(syncCategoryPublicStatsMock).toHaveBeenCalledTimes(1);
    expect(syncCategoryPublicStatsMock).toHaveBeenCalledWith(db, ['agents', 'automation']);
  });

  it('chunks large category scans to stay below D1 variable limits', async () => {
    const bindCalls: unknown[][] = [];
    const db = {
      prepare: (sql: string) => ({
        bind: (...args: unknown[]) => {
          if (sql.includes('SELECT DISTINCT category_slug as categorySlug')) {
            bindCalls.push(args);
            return {
              all: async () => ({ results: [] }),
            };
          }

          throw new Error(`Unexpected SQL: ${sql}`);
        },
      }),
    } as never;

    const skillIds = Array.from({ length: 205 }, (_, index) => `skill-${index}`);

    await expect(syncUpdatedSkillCategoryStats(db, skillIds)).resolves.toEqual([]);
    expect(bindCalls).toHaveLength(3);
    expect(bindCalls.map((args) => args.length)).toEqual([90, 90, 25]);
    expect(bindCalls.every((args) => args.length <= 90)).toBe(true);
    expect(syncCategoryPublicStatsMock).not.toHaveBeenCalled();
  });

  it('skips sync when no category rows are found', async () => {
    const db = {
      prepare: (sql: string) => ({
        bind: () => {
          if (sql.includes('SELECT DISTINCT category_slug as categorySlug')) {
            return {
              all: async () => ({ results: [] }),
            };
          }

          throw new Error(`Unexpected SQL: ${sql}`);
        },
      }),
    } as never;

    await expect(syncUpdatedSkillCategoryStats(db, ['skill-1'])).resolves.toEqual([]);
    expect(syncCategoryPublicStatsMock).not.toHaveBeenCalled();
  });
});

describe('syncUpdatedSkillCategoryStatsOncePerDay', () => {
  it('accumulates dirty categories and refreshes them at most once per UTC day', async () => {
    const categoriesBySkillId: Record<string, string> = {
      'skill-1': 'agents',
      'skill-2': 'automation',
      'skill-3': 'security',
    };
    const db = {
      prepare: () => ({
        bind: (...skillIds: string[]) => ({
          all: async () => ({
            results: skillIds.map((skillId) => ({
              categorySlug: categoriesBySkillId[skillId],
            })),
          }),
        }),
      }),
    };
    const values = new Map<string, string>();
    const kv = {
      get: async (key: string, type?: string) => {
        const value = values.get(key) ?? null;
        return type === 'json' && value ? JSON.parse(value) : value;
      },
      put: async (key: string, value: string) => {
        values.set(key, value);
      },
    };
    const env = { DB: db, KV: kv } as never;

    await expect(syncUpdatedSkillCategoryStatsOncePerDay(
      env,
      ['skill-1'],
      Date.UTC(2026, 7, 27, 1)
    )).resolves.toEqual(['agents']);
    await expect(syncUpdatedSkillCategoryStatsOncePerDay(
      env,
      ['skill-2'],
      Date.UTC(2026, 7, 27, 2)
    )).resolves.toEqual([]);
    await expect(syncUpdatedSkillCategoryStatsOncePerDay(
      env,
      ['skill-3'],
      Date.UTC(2026, 7, 28, 1)
    )).resolves.toEqual(['automation', 'security']);

    expect(syncCategoryPublicStatsMock).toHaveBeenCalledTimes(2);
    expect(syncCategoryPublicStatsMock).toHaveBeenNthCalledWith(1, db, ['agents']);
    expect(syncCategoryPublicStatsMock).toHaveBeenNthCalledWith(2, db, ['automation', 'security']);
  });

  it('flushes categories carried from the previous day without requiring another skill update', async () => {
    const db = {
      prepare: () => ({
        bind: () => ({
          all: async () => ({ results: [] }),
        }),
      }),
    };
    const values = new Map<string, string>([
      ['category-stats:last-sync-day', '2026-08-27'],
      ['category-stats:dirty-slugs', JSON.stringify(['automation'])],
    ]);
    const kv = {
      get: async (key: string, type?: string) => {
        const value = values.get(key) ?? null;
        return type === 'json' && value ? JSON.parse(value) : value;
      },
      put: async (key: string, value: string) => {
        values.set(key, value);
      },
    };

    await expect(syncUpdatedSkillCategoryStatsOncePerDay(
      { DB: db, KV: kv } as never,
      [],
      Date.UTC(2026, 7, 28, 1)
    )).resolves.toEqual(['automation']);

    expect(syncCategoryPublicStatsMock).toHaveBeenCalledWith(db, ['automation']);
    expect(values.get('category-stats:last-sync-day')).toBe('2026-08-28');
    expect(values.get('category-stats:dirty-slugs')).toBe('[]');
  });
});

describe('shouldRegenerateTrendingListCaches', () => {
  it('skips cache rebuilds when nothing changed', () => {
    expect(shouldRegenerateTrendingListCaches({
      markedUpdates: 0,
      hotUpdates: 0,
      warmUpdates: 0,
      coolUpdates: 0,
      downloadsFlushed: 0,
    })).toBe(false);
  });

  it('rebuilds caches when trending or download state changed', () => {
    expect(shouldRegenerateTrendingListCaches({
      markedUpdates: 0,
      hotUpdates: 1,
      warmUpdates: 0,
      coolUpdates: 0,
      downloadsFlushed: 0,
    })).toBe(true);

    expect(shouldRegenerateTrendingListCaches({
      markedUpdates: 0,
      hotUpdates: 0,
      warmUpdates: 0,
      coolUpdates: 0,
      downloadsFlushed: 3,
    })).toBe(true);
  });
});

describe('reconcileRepositoryVisibility', () => {
  it('sweeps 48 distinct repositories per run even when a single monorepo contains 30 skills', async () => {
    const { db, sqlite } = createMigratedDb();
    const { kv, values } = createMemoryKv();
    const checkedUrls: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      checkedUrls.push(String(input));
      return new Response('<html></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    });

    try {
      const insert = sqlite.prepare(`
        INSERT INTO skills (id, name, slug, source_type, repo_owner, repo_name, skill_path)
        VALUES (?, 'Skill', ?, 'github', ?, ?, ?)
      `);
      for (let i = 0; i < 30; i += 1) {
        insert.run(`mono-${i}`, `alice/monorepo/s${i}`, 'alice', 'monorepo', `skills/s${i}`);
      }
      for (let i = 1; i <= 50; i += 1) {
        const repoName = `repo-${String(i).padStart(2, '0')}`;
        insert.run(`other-${i}`, `bob/${repoName}`, 'bob', repoName, '');
      }

      const changed = await reconcileRepositoryVisibility({
        DB: db,
        KV: kv,
        R2: {} as R2Bucket,
      });

      expect(changed).toBe(0);
      expect(checkedUrls).toHaveLength(48);
      expect(new Set(checkedUrls).size).toBe(48);
      expect(values.get('github:visibility-sweep:v1')).toBe('bob/repo-47');
    } finally {
      fetchSpy.mockRestore();
      sqlite.close();
    }
  });
});

describe('anti-leaderboard-gaming and security gating', () => {
  it('attenuates artificial install spikes for 0-star repos and caps installScore', () => {
    const now = Date.now();
    const zeroStarFlood = calculateTrendingScore({
      stars: 0,
      starSnapshots: [],
      indexedAt: now - 30 * 86400000,
      lastCommitAt: now - 86400000,
      downloadCount7d: 100_000_000,
    });
    const starredHealthy = calculateTrendingScore({
      stars: 50,
      starSnapshots: [{ d: '2026-12-01', s: 40 }],
      indexedAt: now - 30 * 86400000,
      lastCommitAt: now - 86400000,
      downloadCount7d: 100,
    });
    const starredFlood = calculateTrendingScore({
      stars: 50,
      starSnapshots: [],
      indexedAt: now - 30 * 86400000,
      lastCommitAt: now - 86400000,
      downloadCount7d: 100_000_000,
    });

    expect(zeroStarFlood).toBe(0);
    expect(starredHealthy).toBeGreaterThan(zeroStarFlood);
    expect(starredFlood).toBeLessThan(130);
  });

  it('excludes fatal and VirusTotal-malicious skills from trending snapshots and keeps unscanned repos out of fresh discovery head', async () => {
    const { db, sqlite } = createMigratedDb();
    const now = Date.now();
    try {
      sqlite.prepare(`
        INSERT INTO skills (
          id, name, slug, description, repo_owner, repo_name, stars, forks,
          trending_score, visibility, license_status, quality_status, tier,
          first_published_at, created_at, indexed_at, updated_at
        ) VALUES
          ('safe-old', 'Safe Old', 'acme/safe-old', 'Safe', 'acme', 'safe-old', 100, 10, 50, 'public', 'redistributable', 'eligible', 'warm', ?, ?, ?, ?),
          ('fatal-skill', 'Fatal Skill', 'evil/fatal', 'Evil', 'evil', 'fatal', 500, 10, 200, 'public', 'redistributable', 'eligible', 'hot', ?, ?, ?, ?),
          ('vt-malicious', 'VT Malicious', 'evil/vt', 'Evil VT', 'evil', 'vt', 400, 10, 180, 'public', 'redistributable', 'eligible', 'hot', ?, ?, ?, ?),
          ('fresh-unscanned', 'Fresh Unscanned', 'new/unscanned', 'Unscanned', 'new', 'unscanned', 10, 1, 10, 'public', 'redistributable', 'eligible', 'cool', ?, ?, ?, ?),
          ('fresh-scanned', 'Fresh Scanned', 'new/scanned', 'Scanned', 'new', 'scanned', 10, 1, 9, 'public', 'redistributable', 'eligible', 'cool', ?, ?, ?, ?)
      `).run(
        now - 30 * 86400000, now - 30 * 86400000, now - 30 * 86400000, now - 30 * 86400000,
        now - 30 * 86400000, now - 30 * 86400000, now - 30 * 86400000, now - 30 * 86400000,
        now - 30 * 86400000, now - 30 * 86400000, now - 30 * 86400000, now - 30 * 86400000,
        now - 1 * 86400000, now - 1 * 86400000, now - 1 * 86400000, now - 1 * 86400000,
        now - 1 * 86400000, now - 1 * 86400000, now - 1 * 86400000, now - 1 * 86400000
      );
      sqlite.prepare(`
        INSERT INTO skill_security_state (
          skill_id, status, current_risk_level, report_risk_level, vt_last_stats
        ) VALUES
          ('safe-old', 'completed', 'low', 'low', NULL),
          ('fatal-skill', 'completed', 'fatal', 'low', NULL),
          ('vt-malicious', 'completed', 'mid', 'low', '{"malicious":3,"harmless":60}'),
          ('fresh-scanned', 'completed', 'low', 'low', NULL)
      `).run();

      const snapshot = await buildTrendingSnapshot(db, now);
      const ids = snapshot.data.map((item) => item.id);
      expect(ids).toContain('safe-old');
      expect(ids).toContain('fresh-scanned');
      expect(ids).not.toContain('fatal-skill');
      expect(ids).not.toContain('vt-malicious');
    } finally {
      sqlite.close();
    }
  });
});
