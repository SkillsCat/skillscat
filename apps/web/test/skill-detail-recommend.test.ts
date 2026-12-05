import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('$lib/server/cache/license-discovery', () => ({ getLicenseDiscoveryRevision: async () => 0 }));

vi.mock('$lib/server/skill/quality-discovery', () => ({
  filterQualityEligibleSkills: vi.fn(async (_db: unknown, rows: unknown[]) => rows),
}));

const getCached = vi.fn();
const getAuthContext = vi.fn();
const checkSkillAccess = vi.fn();
const getRecommendedSkills = vi.fn();
const getLightweightRecommendedSkills = vi.fn();
const readCachedRecommendSkills = vi.fn();

vi.mock('$lib/server/cache', () => ({
  getCached,
}));

vi.mock('$lib/server/auth/middleware', () => ({
  getAuthContext,
}));

vi.mock('$lib/server/auth/permissions', () => ({
  checkSkillAccess,
}));

vi.mock('$lib/server/db/business/recommend', () => ({
  getRecommendedSkills,
  getLightweightRecommendedSkills,
}));

vi.mock('$lib/server/ranking/recommend-cache', () => ({
  readCachedRecommendSkills,
  RECOMMEND_ONLINE_CACHE_TTL_SECONDS: 6 * 60 * 60,
}));

beforeEach(() => {
  vi.clearAllMocks();
  getCached.mockImplementation(async (_cacheKey: string, fetcher: () => Promise<unknown>) => ({
    data: await fetcher(),
    hit: false,
  }));
  getAuthContext.mockResolvedValue({ userId: null, scopes: [] });
  checkSkillAccess.mockResolvedValue(false);
  getRecommendedSkills.mockResolvedValue([]);
  getLightweightRecommendedSkills.mockResolvedValue([]);
  readCachedRecommendSkills.mockResolvedValue({
    recommendSkills: null,
    hit: false,
    algoVersion: 'v1',
  });
});

describe('resolveSkillDetail recommend fallback', () => {
  it('does not load private recommendations before authentication succeeds', async () => {
    const detailRow = {
      id: 'private_1',
      name: 'Private Skill',
      slug: 'acme/private-skill',
      description: 'Private',
      repoOwner: 'acme',
      repoName: 'private-skill',
      githubUrl: '',
      skillPath: '',
      stars: 0,
      forks: 0,
      trendingScore: 0,
      updatedAt: Date.now(),
      readme: '# Private',
      fileStructure: null,
      lastCommitAt: null,
      createdAt: Date.now(),
      indexedAt: Date.now(),
      sourceType: 'upload',
      visibility: 'private',
      tier: 'cold',
      categories: null,
      authorUsername: null,
      authorDisplayName: null,
      authorAvatar: null,
      authorBio: null,
      authorSkillsCount: null,
      authorTotalStars: null,
    };
    const db = {
      prepare: vi.fn((sql: string) => ({
        bind: vi.fn(() => ({
          first: vi.fn(async () => sql.includes('SELECT visibility')
            ? { visibility: 'private' }
            : detailRow),
        })),
      })),
    };

    const { resolveSkillDetail } = await import('../src/lib/server/skill/detail');
    const result = await resolveSkillDetail({
      db: db as never,
      request: new Request('https://skills.cat/api/skills/acme/private-skill'),
      locals: {} as App.Locals,
    }, 'acme/private-skill');

    expect(result.status).toBe(401);
    expect(getCached).not.toHaveBeenCalled();
    expect(getRecommendedSkills).not.toHaveBeenCalled();
    expect(getLightweightRecommendedSkills).not.toHaveBeenCalled();
  });

  it('loads private recommendations only after read access succeeds', async () => {
    const detailRow = {
      id: 'private_1',
      name: 'Private Skill',
      slug: 'acme/private-skill',
      description: 'Private',
      repoOwner: 'acme',
      repoName: 'private-skill',
      githubUrl: '',
      skillPath: '',
      stars: 0,
      forks: 0,
      trendingScore: 0,
      updatedAt: Date.now(),
      readme: '# Private',
      fileStructure: null,
      lastCommitAt: null,
      createdAt: Date.now(),
      indexedAt: Date.now(),
      sourceType: 'upload',
      visibility: 'private',
      tier: 'cold',
      categories: null,
      authorUsername: null,
      authorDisplayName: null,
      authorAvatar: null,
      authorBio: null,
      authorSkillsCount: null,
      authorTotalStars: null,
    };
    const db = {
      prepare: vi.fn((sql: string) => ({
        bind: vi.fn(() => ({
          first: vi.fn(async () => sql.includes('SELECT visibility')
            ? { visibility: 'private' }
            : detailRow),
        })),
      })),
    };
    getAuthContext.mockResolvedValue({
      userId: null,
      orgId: 'org-1',
      scopes: ['read'],
    });
    checkSkillAccess.mockResolvedValue(true);

    const { resolveSkillDetail } = await import('../src/lib/server/skill/detail');
    const result = await resolveSkillDetail({
      db: db as never,
      request: new Request('https://skills.cat/api/skills/acme/private-skill'),
      locals: {} as App.Locals,
    }, 'acme/private-skill');

    expect(result.status).toBe(200);
    expect(checkSkillAccess).toHaveBeenCalled();
    expect(getLightweightRecommendedSkills).toHaveBeenCalledTimes(1);
    expect(getRecommendedSkills).not.toHaveBeenCalled();
    expect(checkSkillAccess.mock.invocationCallOrder[0]).toBeLessThan(
      getLightweightRecommendedSkills.mock.invocationCallOrder[0]
    );
  });

  it('reuses lightweight recommend mode for cool public skills', async () => {
    const detailRow = {
      id: 'skill_1',
      name: 'Demo Skill',
      slug: 'acme/demo-skill',
      description: 'Demo',
      repoOwner: 'acme',
      repoName: 'demo-skill',
      githubUrl: 'https://github.com/acme/demo-skill',
      skillPath: 'SKILL.md',
      stars: 10,
      forks: 1,
      trendingScore: 5,
      updatedAt: Date.now(),
      readme: '# Demo',
      fileStructure: null,
      lastCommitAt: null,
      createdAt: Date.now(),
      indexedAt: Date.now(),
      sourceType: 'github',
      visibility: 'public',
      tier: 'cool',
      categories: 'automation',
      authorUsername: 'acme',
      authorDisplayName: 'Acme',
      authorAvatar: null,
      authorBio: null,
      authorSkillsCount: 1,
      authorTotalStars: 10,
    };

    const db = {
      prepare: vi.fn(() => ({
        bind: vi.fn(() => ({
          first: vi.fn(async () => detailRow),
        })),
      })),
    };

    const { resolveSkillDetail } = await import('../src/lib/server/skill/detail');
    const result = await resolveSkillDetail({
      db: db as never,
      r2: undefined,
      request: new Request('https://skills.cat/api/skills/acme/demo-skill'),
      locals: {},
      waitUntil: undefined,
      recommendAlgoVersion: 'v1',
    }, 'acme/demo-skill');

    expect(result.status).toBe(200);
    expect(getRecommendedSkills).not.toHaveBeenCalled();
    expect(getLightweightRecommendedSkills).toHaveBeenCalledTimes(1);
    expect(getLightweightRecommendedSkills.mock.calls[0]?.[2]).toEqual(['automation']);
    expect(getCached.mock.calls.map((call) => call[0])).toContain('recommend:online:v4:skill_1:lightweight');
  });

  it('ignores empty precomputed payloads and recomputes lightweight results', async () => {
    readCachedRecommendSkills.mockResolvedValue({
      recommendSkills: [],
      hit: true,
      algoVersion: 'v1',
    });
    getLightweightRecommendedSkills.mockResolvedValue([
      {
        id: 'rec_1',
        name: 'Fallback Related',
        slug: 'acme/fallback-related',
        description: 'fallback',
        repoOwner: 'acme',
        repoName: 'fallback-related',
        stars: 3,
        forks: 0,
        trendingScore: 4,
        updatedAt: Date.now(),
        categories: [],
      },
    ]);

    const detailRow = {
      id: 'skill_1',
      name: 'Demo Skill',
      slug: 'acme/demo-skill',
      description: 'Demo',
      repoOwner: 'acme',
      repoName: 'demo-skill',
      githubUrl: 'https://github.com/acme/demo-skill',
      skillPath: 'SKILL.md',
      stars: 10,
      forks: 1,
      trendingScore: 5,
      updatedAt: Date.now(),
      readme: '# Demo',
      fileStructure: null,
      lastCommitAt: null,
      createdAt: Date.now(),
      indexedAt: Date.now(),
      sourceType: 'github',
      visibility: 'public',
      tier: 'cool',
      categories: 'automation',
      authorUsername: 'acme',
      authorDisplayName: 'Acme',
      authorAvatar: null,
      authorBio: null,
      authorSkillsCount: 1,
      authorTotalStars: 10,
    };

    const db = {
      prepare: vi.fn(() => ({
        bind: vi.fn(() => ({
          first: vi.fn(async () => detailRow),
        })),
      })),
    };

    const { resolveSkillDetail } = await import('../src/lib/server/skill/detail');
    const result = await resolveSkillDetail({
      db: db as never,
      r2: undefined,
      request: new Request('https://skills.cat/api/skills/acme/demo-skill'),
      locals: {},
      waitUntil: undefined,
      recommendAlgoVersion: 'v1',
    }, 'acme/demo-skill');

    expect(result.status).toBe(200);
    expect(getLightweightRecommendedSkills).toHaveBeenCalledTimes(1);
  });
});
