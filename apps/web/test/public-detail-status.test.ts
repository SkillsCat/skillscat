import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { filterQualityEligibleSkills } from '$lib/server/skill/quality-discovery';

vi.mock('$lib/server/skill/quality-discovery', () => ({
  filterQualityEligibleSkills: vi.fn(async (_db: unknown, rows: unknown[]) => rows),
}));

const setPublicPageCache = vi.fn();
const resolveOrgPagePayload = vi.fn();
const getSkillBySlug = vi.fn();
const getRecommendedSkills = vi.fn();
const getLightweightRecommendedSkills = vi.fn();
const loadSkillReadmeFromR2 = vi.fn();
const getCached = vi.fn();
const peekCachedText = vi.fn();
const putCachedText = vi.fn();
const invalidateCache = vi.fn();
const renderReadmeMarkdown = vi.fn((value: string) => value);
const readCachedRecommendSkills = vi.fn();
const readRecommendRefreshState = vi.fn();
const shouldRefreshPrecomputedRecommend = vi.fn();
const writeRecommendPrecomputedPayload = vi.fn();
const upsertRecommendStateSuccess = vi.fn();
const upsertRecommendStateFailure = vi.fn();

vi.mock('$lib/server/cache/page', () => ({
  setPublicPageCache,
}));

vi.mock('$lib/server/org/page', () => ({
  ORG_PAGE_SKILLS_LIMIT: 20,
  resolveOrgPagePayload,
}));

vi.mock('$lib/server/db/business/detail', () => ({
  getSkillBySlug,
}));

vi.mock('$lib/server/db/business/recommend', () => ({
  getRecommendedSkills,
  getLightweightRecommendedSkills,
}));

vi.mock('$lib/server/db/business/readme', () => ({
  loadSkillReadmeFromR2,
}));

vi.mock('$lib/server/cache', () => ({
  getCached,
  peekCachedText,
  putCachedText,
  invalidateCache,
}));

vi.mock('$lib/server/ranking/recommend-cache', () => ({
  buildRecommendPrecomputedCacheKey: (skillId: string, algoVersion: string) => `recommend:precomputed:${skillId}:${algoVersion}`,
  readCachedRecommendSkills,
  readRecommendRefreshState,
  shouldRefreshPrecomputedRecommend,
  RECOMMEND_ONLINE_CACHE_TTL_SECONDS: 6 * 60 * 60,
}));

vi.mock('$lib/server/ranking/recommend-precompute', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/lib/server/ranking/recommend-precompute')>(),
  writeRecommendPrecomputedPayload,
  upsertRecommendStateSuccess,
  upsertRecommendStateFailure,
}));

vi.mock('$lib/server/text/markdown', () => ({
  renderReadmeMarkdown,
}));

const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

function createHeadersRecorder() {
  const headers = new Map<string, string>();
  const setHeaders = vi.fn((next: Record<string, string>) => {
    for (const [key, value] of Object.entries(next)) {
      if (headers.has(key)) throw new Error(`"${key}" header is already set`);
      headers.set(key, value);
    }
  });

  return { headers, setHeaders };
}

function createPlatform() {
  return {
    env: {
      DB: undefined,
      R2: undefined,
      KV: undefined,
    },
    context: {
      waitUntil: vi.fn(),
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  consoleErrorSpy.mockClear();
  getCached.mockImplementation(async (_cacheKey: string, fetcher: () => Promise<unknown>) => ({
    data: await fetcher(),
    hit: false,
  }));
  peekCachedText.mockResolvedValue(null);
  putCachedText.mockResolvedValue(undefined);
  invalidateCache.mockResolvedValue(undefined);
  writeRecommendPrecomputedPayload.mockResolvedValue(undefined);
  upsertRecommendStateSuccess.mockResolvedValue(undefined);
  upsertRecommendStateFailure.mockResolvedValue(undefined);
  readCachedRecommendSkills.mockResolvedValue({
    recommendSkills: null,
    hit: false,
    algoVersion: 'v1',
  });
  getRecommendedSkills.mockResolvedValue([]);
  getLightweightRecommendedSkills.mockResolvedValue([]);
  readRecommendRefreshState.mockResolvedValue(null);
  shouldRefreshPrecomputedRecommend.mockReturnValue(false);
  renderReadmeMarkdown.mockImplementation((value: string) => value);
});

describe('lazy skill README loading', () => {
  it.each([null, ''])('loads an R2 README on a render miss when the D1 value is %s', async (readme) => {
    getSkillBySlug.mockResolvedValue({
      id: 'r2-readme', name: 'R2', slug: 'acme/r2', description: 'Stored in R2',
      repoOwner: 'acme', repoName: 'r2', skillPath: '', sourceType: 'github',
      visibility: 'public', categories: [], readme, indexedAt: 123, updatedAt: 123,
      stars: 1, forks: 0, contentHash: 'content-version',
    });
    loadSkillReadmeFromR2.mockResolvedValue('# R2 instructions');
    const { load } = await import('../src/routes/skills/[owner]/[...name]/+page.server');
    const { setHeaders } = createHeadersRecorder();
    const result = await load({
      params: { owner: 'acme', name: 'r2' }, platform: createPlatform(),
      locals: { user: null, locale: 'en' }, request: new Request('https://skills.cat/skills/acme/r2'),
      fetch: vi.fn(), setHeaders, isDataRequest: false,
    } as never);
    expect(loadSkillReadmeFromR2).toHaveBeenCalledOnce();
    expect(result.readme).toEqual({ html: '# R2 instructions' });
    expect(result.skill?.readme).toBeNull();
  });

  it.each([false, true])('uses rendered HTML without reading raw R2 Markdown (data request: %s)', async (isDataRequest) => {
    getSkillBySlug.mockResolvedValue({
      id: 'cached-readme', name: 'Cached', slug: 'acme/cached', description: 'Cached README',
      repoOwner: 'acme', repoName: 'cached', skillPath: '', sourceType: 'github',
      visibility: 'public', categories: [], readme: null, indexedAt: 123, updatedAt: 123,
      stars: 1, forks: 0, contentHash: 'content-version',
    });
    peekCachedText.mockImplementation(async (key: string) =>
      key.startsWith('readme:html:display:v3:') ? '<h1>Cached README</h1>' : null);
    const { load } = await import('../src/routes/skills/[owner]/[...name]/+page.server');
    const { setHeaders } = createHeadersRecorder();
    const result = await load({
      params: { owner: 'acme', name: 'cached' }, platform: createPlatform(),
      locals: { user: null, locale: 'en' }, request: new Request('https://skills.cat/skills/acme/cached'),
      fetch: vi.fn(), setHeaders, isDataRequest,
    } as never);
    expect(getSkillBySlug).toHaveBeenCalledWith(expect.anything(), 'acme/cached', null, expect.any(Function), true);
    expect(loadSkillReadmeFromR2).not.toHaveBeenCalled();
    expect(renderReadmeMarkdown).not.toHaveBeenCalled();
    expect(await result.readme).toEqual({ html: '<h1>Cached README</h1>' });
    if (isDataRequest) expect(result).toMatchObject({ hasReadme: true, renderedReadme: '<h1>Cached README</h1>' });
    expect(result.skill?.readme).toBeNull();
  });

  it('returns the public skill before either its README or its recommendations resolve', async () => {
    const skill = {
      id: 'early', name: 'Early', slug: 'acme/early', description: 'Description',
      repoOwner: 'acme', repoName: 'early', visibility: 'public', categories: [],
      readme: null, indexedAt: 123, updatedAt: 123, stars: 0,
    };
    getSkillBySlug.mockResolvedValue(skill);
    const markdown = Promise.withResolvers<string>();
    loadSkillReadmeFromR2.mockReturnValue(markdown.promise);
    const pending = Promise.withResolvers<{ recommendSkills: typeof skill[] }>();
    readCachedRecommendSkills.mockReturnValue(pending.promise);
    const { load } = await import('../src/routes/skills/[owner]/[...name]/+page.server');
    const result = await load({
      params: { owner: 'acme', name: 'early' }, platform: createPlatform(),
      locals: { user: null, locale: 'en' }, request: new Request('https://skills.cat/skills/acme/early/__data.json?sc_readme=1'),
      fetch: vi.fn(), setHeaders: createHeadersRecorder().setHeaders, isDataRequest: true,
    } as never);
    expect(result.skill?.slug).toBe('acme/early');
    expect(result.readme).toBeInstanceOf(Promise);
    markdown.resolve('Read this first.');
    await expect(result.readme).resolves.toEqual({ html: 'Read this first.' });
    expect(result.recommendSkills).toEqual([]);
    const related = { ...skill, id: 'related', slug: 'acme/related' };
    pending.resolve({ recommendSkills: [related] });
    await expect(result.streamedRecommendations).resolves.toEqual([related]);
  });

  it('preserves README-based indexability when there is no description', async () => {
    getSkillBySlug.mockResolvedValue({
      id: 'no-description', name: 'Cached', slug: 'acme/cached', description: null,
      repoOwner: 'acme', repoName: 'cached', skillPath: '', sourceType: 'github',
      visibility: 'public', categories: [], readme: null, indexedAt: 123, updatedAt: 123,
      stars: 1, forks: 0, contentHash: 'content-version',
    });
    loadSkillReadmeFromR2.mockResolvedValue('# Instructions');
    peekCachedText.mockImplementation(async (key: string) =>
      key.startsWith('readme:html:display:v3:') ? '<h1>Instructions</h1>' : null);
    const { load } = await import('../src/routes/skills/[owner]/[...name]/+page.server');
    const { setHeaders } = createHeadersRecorder();
    const result = await load({
      params: { owner: 'acme', name: 'cached' }, platform: createPlatform(),
      locals: { user: null, locale: 'en' }, request: new Request('https://skills.cat/skills/acme/cached'),
      fetch: vi.fn(), setHeaders, isDataRequest: false,
    } as never);
    expect(loadSkillReadmeFromR2).toHaveBeenCalledOnce();
    expect(result.seoIndexable).toBe(true);
    expect(result.readme).toEqual({ html: '<h1>Instructions</h1>' });
  });
});

afterAll(() => {
  consoleErrorSpy.mockRestore();
});

describe('public detail status overrides', () => {
  it('preserves a 503 and retry guidance on temporary organization failures', async () => {
    const { headers, setHeaders } = createHeadersRecorder();
    const fetch = vi.fn();
    resolveOrgPagePayload.mockResolvedValue({
      status: 503,
      cacheControl: 'no-store',
      cacheStatus: 'BYPASS',
      data: {
        slug: 'acme',
        org: null,
        members: [],
        skills: [],
        error: 'Failed to load organization',
        errorKind: 'temporary_failure',
      },
    });
    const { load } = await import('../src/routes/org/[slug]/+page.server');

    const result = await load({
      params: { slug: 'acme' },
      url: new URL('https://skills.cat/org/acme'),
      fetch,
      setHeaders,
      locals: { user: null },
      request: new Request('https://skills.cat/org/acme'),
      platform: createPlatform(),
    } as never);

    expect(result).toMatchObject({
      slug: 'acme',
      org: null,
      errorKind: 'temporary_failure',
      error: 'Failed to load organization',
    });
    expect(result).toMatchObject({ unavailable: true });
    expect(headers.get('X-Skillscat-Status-Override')).toBe('503');
    expect(headers.get('Retry-After')).toBe('10');
    expect(headers.get('Cache-Control')).toBe('no-store');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('keeps org not-found responses as 404 overrides', async () => {
    const { headers, setHeaders } = createHeadersRecorder();
    const fetch = vi.fn();
    resolveOrgPagePayload.mockResolvedValue({
      status: 404,
      cacheControl: 'no-store',
      cacheStatus: 'BYPASS',
      data: {
        slug: 'missing-org',
        org: null,
        members: [],
        skills: [],
        error: 'Organization not found',
        errorKind: 'not_found',
      },
    });
    const { load } = await import('../src/routes/org/[slug]/+page.server');

    const result = await load({
      params: { slug: 'missing-org' },
      url: new URL('https://skills.cat/org/missing-org'),
      fetch,
      setHeaders,
      locals: { user: null },
      request: new Request('https://skills.cat/org/missing-org'),
      platform: createPlatform(),
    } as never);

    expect(result).toMatchObject({
      slug: 'missing-org',
      org: null,
      errorKind: 'not_found',
      error: 'Organization not found',
    });
    expect(headers.get('X-Skillscat-Status-Override')).toBe('404');
    expect(headers.get('Cache-Control')).toBe('no-store');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('resolves the org page payload in-process through the shared resolver', async () => {
    const { headers, setHeaders } = createHeadersRecorder();
    const fetch = vi.fn();
    const db = { prepare: vi.fn() };
    const platform = {
      ...createPlatform(),
      env: { ...createPlatform().env, DB: db },
    };
    const locals = { user: null };
    resolveOrgPagePayload.mockResolvedValue({
      status: 200,
      cacheControl: 'private, no-cache',
      cacheStatus: 'MISS',
      data: {
        slug: 'acme',
        org: {
          id: 'org-1',
          name: 'acme',
          slug: 'acme',
          displayName: 'Acme',
          description: null,
          avatarUrl: null,
          verified: false,
          memberCount: 1,
          skillCount: 1,
          userRole: null,
        },
        members: [{ userId: 'user-1', name: 'Ada', image: null, role: 'owner' }],
        skills: [{
          id: 'skill-1',
          name: 'Demo Skill',
          slug: 'acme/demo-skill',
          description: null,
          visibility: 'public',
          stars: 3,
        }],
        error: null,
        errorKind: null,
      },
    });
    const { load } = await import('../src/routes/org/[slug]/+page.server');

    const result = await load({
      params: { slug: 'acme' },
      url: new URL('https://skills.cat/org/acme'),
      fetch,
      setHeaders,
      locals,
      request: new Request('https://skills.cat/org/acme'),
      platform,
    } as never);

    expect(resolveOrgPagePayload).toHaveBeenCalledWith(
      {
        db,
        locals,
        waitUntil: expect.any(Function),
        skillPage: 1,
      },
      'acme'
    );
    expect(result).toMatchObject({
      slug: 'acme',
      org: { id: 'org-1', slug: 'acme' },
      members: [{ userId: 'user-1', role: 'owner' }],
      skills: [{ id: 'skill-1', slug: 'acme/demo-skill' }],
      error: null,
      errorKind: null,
    });
    expect(headers.has('X-Skillscat-Status-Override')).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('falls back to a 500 override when the org page resolver throws', async () => {
    const { headers, setHeaders } = createHeadersRecorder();
    const fetch = vi.fn();
    resolveOrgPagePayload.mockRejectedValue(new Error('D1 unavailable'));
    const { load } = await import('../src/routes/org/[slug]/+page.server');

    const result = await load({
      params: { slug: 'acme' },
      url: new URL('https://skills.cat/org/acme'),
      fetch,
      setHeaders,
      locals: { user: null },
      request: new Request('https://skills.cat/org/acme'),
      platform: createPlatform(),
    } as never);

    expect(result).toMatchObject({
      slug: 'acme',
      org: null,
      errorKind: 'temporary_failure',
      error: 'Failed to load organization',
    });
    expect(headers.get('X-Skillscat-Status-Override')).toBe('500');
    expect(headers.get('Cache-Control')).toBe('no-store');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('returns a rendered skill fallback with 500 override on temporary detail failures', async () => {
    getSkillBySlug.mockRejectedValue(new Error('D1 unavailable'));

    const { headers, setHeaders } = createHeadersRecorder();
    const { load } = await import('../src/routes/skills/[owner]/[...name]/+page.server');

    const result = await load({
      params: { owner: 'acme', name: 'demo-skill' },
      platform: createPlatform(),
      locals: { user: null },
      request: new Request('https://skills.cat/skills/acme/demo-skill'),
      fetch: vi.fn(),
      setHeaders,
      isDataRequest: false,
    } as never);

    expect(result).toMatchObject({
      skill: null,
      recommendSkills: [],
      errorKind: 'temporary_failure',
      error: 'Failed to load skill',
    });
    expect(headers.get('X-Skillscat-Status-Override')).toBe('500');
    expect(headers.get('Cache-Control')).toBe('no-store');
  });

  it.each([
    { isDataRequest: false, reason: 'D1 DB is overloaded. Too many requests queued.' },
    { isDataRequest: true, reason: 'D1 DB is overloaded. Too many requests queued.' },
    { isDataRequest: false, reason: 'Network connection lost.' },
    { isDataRequest: true, reason: 'D1 DB reset because its code was updated.' },
  ])('returns 503 without retrying a failed read ($reason, data: $isDataRequest)', async ({ isDataRequest, reason }) => {
    getSkillBySlug.mockRejectedValue(new Error('query failed', { cause: new Error(`D1_ERROR: ${reason}`) }));
    const { headers, setHeaders } = createHeadersRecorder();
    const { load } = await import('../src/routes/skills/[owner]/[...name]/+page.server');
    const result = await load({
      params: { owner: 'acme', name: 'demo' }, platform: createPlatform(),
      locals: { user: null }, request: new Request('https://skills.cat/skills/acme/demo'),
      fetch: vi.fn(), setHeaders, isDataRequest,
    } as never);
    expect(getSkillBySlug).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ skill: null, unavailable: true, errorKind: 'temporary_failure' });
    expect(headers.get('X-Skillscat-Status-Override')).toBe('503');
    expect(headers.get('Cache-Control')).toBe('no-store');
    expect(headers.get('Retry-After')).toBe('10');
  });

  it.each(['private', 'unlisted'])('keeps %s skill responses out of browser and CDN caches', async (visibility) => {
    getSkillBySlug.mockResolvedValue({
      id: 'demo', name: 'Demo', slug: 'acme/demo', description: 'Demo',
      repoOwner: 'acme', repoName: 'demo', skillPath: '', sourceType: 'upload',
      visibility, categories: [], readme: null, indexedAt: 123, updatedAt: 123, stars: 0, forks: 0,
    });
    loadSkillReadmeFromR2.mockResolvedValue(null);
    getLightweightRecommendedSkills.mockResolvedValue([]);
    const { headers, setHeaders } = createHeadersRecorder();
    const { load } = await import('../src/routes/skills/[owner]/[...name]/+page.server');
    const result = await load({
      params: { owner: 'acme', name: 'demo' }, platform: createPlatform(),
      locals: { user: { id: 'member' }, locale: 'en', authPrincipal: { userId: 'member', scopes: ['read'] } },
      request: new Request('https://skills.cat/skills/acme/demo'), fetch: vi.fn(), setHeaders, isDataRequest: true,
    } as never);
    expect(result.skill?.visibility).toBe(visibility);
    expect(setPublicPageCache).not.toHaveBeenCalled();
    expect(headers.get('Cache-Control')).toBe('private, no-store');
    expect(headers.get('CDN-Cache-Control')).toBe('no-store');
  });

  it('keeps skill not-found responses as 404 overrides', async () => {
    getSkillBySlug.mockResolvedValue(null);

    const { headers, setHeaders } = createHeadersRecorder();
    const { load } = await import('../src/routes/skills/[owner]/[...name]/+page.server');

    const result = await load({
      params: { owner: 'acme', name: 'missing-skill' },
      platform: createPlatform(),
      locals: { user: null },
      request: new Request('https://skills.cat/skills/acme/missing-skill'),
      fetch: vi.fn(),
      setHeaders,
      isDataRequest: false,
    } as never);

    expect(result).toMatchObject({
      skill: null,
      recommendSkills: [],
      errorKind: 'not_found',
      error: 'Skill not found or you do not have permission to view it.',
    });
    expect(headers.get('X-Skillscat-Status-Override')).toBe('404');
    expect(headers.has('Cache-Control')).toBe(false);
  });

  it('uses prevalidated cached related skills without repeating the quality query', async () => {
    getSkillBySlug.mockResolvedValue({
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
      lastCommitAt: null,
      createdAt: Date.now(),
      indexedAt: Date.now(),
      readme: '# Demo',
      fileStructure: null,
      categories: ['automation'],
      classificationMethod: null,
      authorAvatar: null,
      authorUsername: 'acme',
      authorDisplayName: 'Acme',
      authorBio: null,
      authorSkillsCount: 1,
      authorTotalStars: 10,
      visibility: 'public',
      sourceType: 'github',
      ownerId: null,
      ownerName: null,
      ownerAvatar: null,
      orgId: null,
      orgName: null,
      orgSlug: null,
      orgAvatar: null,
    });
    readCachedRecommendSkills.mockResolvedValue({
      recommendSkills: [{
        id: 'skill_2',
        name: 'Related Skill',
        slug: 'acme/related-skill',
        description: 'Related',
        repoOwner: 'acme',
        repoName: 'related-skill',
        stars: 5,
        forks: 0,
        trendingScore: 2,
        updatedAt: Date.now(),
        categories: ['automation'],
        authorAvatar: undefined,
      }],
      hit: true,
      algoVersion: 'v1',
    });

    const { headers, setHeaders } = createHeadersRecorder();
    const fetch = vi.fn();
    const { load } = await import('../src/routes/skills/[owner]/[...name]/+page.server');

    const result = await load({
      params: { owner: 'acme', name: 'demo-skill' },
      platform: createPlatform(),
      locals: { user: null },
      request: new Request('https://skills.cat/skills/acme/demo-skill'),
      fetch,
      setHeaders,
      isDataRequest: false,
    } as never);

    expect(result.recommendSkills).toHaveLength(1);
    expect(filterQualityEligibleSkills).not.toHaveBeenCalled();
    expect(result.skill?.id).toBe('skill_1');
    expect(headers.has('X-Skillscat-Status-Override')).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
    expect(getRecommendedSkills).not.toHaveBeenCalled();
    expect(getLightweightRecommendedSkills).not.toHaveBeenCalled();
    expect(headers.get('X-Skillscat-Public-Skill-Cache')).toBe('1');
    expect(readRecommendRefreshState).toHaveBeenCalledWith(undefined, 'skill_1');
  });

  it('schedules a background refresh when cached related skills are stale', async () => {
    getSkillBySlug.mockResolvedValue({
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
      lastCommitAt: null,
      createdAt: Date.now(),
      indexedAt: Date.now(),
      readme: '# Demo',
      fileStructure: null,
      categories: ['automation'],
      classificationMethod: null,
      authorAvatar: null,
      authorUsername: 'acme',
      authorDisplayName: 'Acme',
      authorBio: null,
      authorSkillsCount: 1,
      authorTotalStars: 10,
      visibility: 'public',
      sourceType: 'github',
      ownerId: null,
      ownerName: null,
      ownerAvatar: null,
      orgId: null,
      orgName: null,
      orgSlug: null,
      orgAvatar: null,
    });
    readCachedRecommendSkills.mockResolvedValue({
      recommendSkills: [{
        id: 'skill_2',
        name: 'Related Skill',
        slug: 'acme/related-skill',
        description: 'Related',
        repoOwner: 'acme',
        repoName: 'related-skill',
        stars: 5,
        forks: 0,
        trendingScore: 2,
        updatedAt: Date.now(),
        categories: ['automation'],
        authorAvatar: undefined,
      }],
      hit: true,
      algoVersion: 'v1',
    });
    readRecommendRefreshState.mockResolvedValue({
      recommendDirty: 1,
      recommendNextUpdateAt: null,
      recommendPrecomputedAt: Date.now(),
      recommendAlgoVersion: 'v1',
    });
    shouldRefreshPrecomputedRecommend.mockReturnValue(true);

    const { setHeaders } = createHeadersRecorder();
    const fetch = vi.fn();
    const tasks: Promise<unknown>[] = [];
    const platform = {
      ...createPlatform(),
      context: {
        waitUntil: vi.fn((promise: Promise<unknown>) => {
          tasks.push(promise);
        }),
      },
    };
    const { load } = await import('../src/routes/skills/[owner]/[...name]/+page.server');

    const result = await load({
      params: { owner: 'acme', name: 'demo-skill' },
      platform,
      locals: { user: null },
      request: new Request('https://skills.cat/skills/acme/demo-skill'),
      fetch,
      setHeaders,
      isDataRequest: false,
    } as never);

    await Promise.all(tasks);
    expect(result.recommendSkills).toHaveLength(1);
    expect(platform.context.waitUntil).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();
    expect(getRecommendedSkills).toHaveBeenCalledTimes(1);
    expect(writeRecommendPrecomputedPayload).toHaveBeenCalledTimes(1);
    expect(upsertRecommendStateSuccess).toHaveBeenCalledTimes(1);
    expect(invalidateCache).toHaveBeenCalledWith('recommend:precomputed:skill_1:v2');
  });

  it('computes related skills inline when the precomputed cache misses', async () => {
    getSkillBySlug.mockResolvedValue({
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
      lastCommitAt: null,
      createdAt: Date.now(),
      indexedAt: Date.now(),
      readme: '# Demo',
      fileStructure: null,
      categories: ['automation'],
      classificationMethod: null,
      authorAvatar: null,
      authorUsername: 'acme',
      authorDisplayName: 'Acme',
      authorBio: null,
      authorSkillsCount: 1,
      authorTotalStars: 10,
      visibility: 'public',
      sourceType: 'github',
      ownerId: null,
      ownerName: null,
      ownerAvatar: null,
      orgId: null,
      orgName: null,
      orgSlug: null,
      orgAvatar: null,
    });

    getLightweightRecommendedSkills.mockResolvedValue([{
      id: 'skill_2',
      name: 'Related Skill',
      slug: 'acme/related-skill',
      description: 'Related',
      repoOwner: 'acme',
      repoName: 'related-skill',
      stars: 5,
      forks: 0,
      trendingScore: 2,
      updatedAt: Date.now(),
      categories: ['automation'],
    }]);

    const { setHeaders } = createHeadersRecorder();
    const fetch = vi.fn();
    const { load } = await import('../src/routes/skills/[owner]/[...name]/+page.server');

    const result = await load({
      params: { owner: 'acme', name: 'demo-skill' },
      platform: createPlatform(),
      locals: { user: null },
      request: new Request('https://skills.cat/skills/acme/demo-skill'),
      fetch,
      setHeaders,
      isDataRequest: false,
    } as never);

    expect(result.recommendSkills).toHaveLength(1);
    expect(result.recommendSkills[0]?.slug).toBe('acme/related-skill');
    expect(fetch).not.toHaveBeenCalled();
    expect(getLightweightRecommendedSkills).toHaveBeenCalledTimes(1);
    expect(getRecommendedSkills).not.toHaveBeenCalled();
  });

  it('passes the AI summary through to the page data when present', async () => {
    getSkillBySlug.mockResolvedValue({
      id: 'skill_1',
      name: 'Demo Skill',
      slug: 'acme/demo-skill',
      description: 'Demo',
      summary: 'This skill audits dependencies for known vulnerabilities. Use it before releases.',
      repoOwner: 'acme',
      repoName: 'demo-skill',
      githubUrl: 'https://github.com/acme/demo-skill',
      skillPath: 'SKILL.md',
      stars: 10,
      forks: 1,
      trendingScore: 5,
      updatedAt: Date.now(),
      lastCommitAt: null,
      createdAt: Date.now(),
      indexedAt: Date.now(),
      readme: '# Demo',
      fileStructure: null,
      categories: ['automation'],
      classificationMethod: null,
      authorAvatar: null,
      authorUsername: 'acme',
      authorDisplayName: 'Acme',
      authorBio: null,
      authorSkillsCount: 1,
      authorTotalStars: 10,
      visibility: 'public',
      sourceType: 'github',
      ownerId: null,
      ownerName: null,
      ownerAvatar: null,
      orgId: null,
      orgName: null,
      orgSlug: null,
      orgAvatar: null,
    });

    const { setHeaders } = createHeadersRecorder();
    const { load } = await import('../src/routes/skills/[owner]/[...name]/+page.server');

    const result = await load({
      params: { owner: 'acme', name: 'demo-skill' },
      platform: createPlatform(),
      locals: { user: null },
      request: new Request('https://skills.cat/skills/acme/demo-skill'),
      fetch: vi.fn(),
      setHeaders,
      isDataRequest: false,
    } as never);

    expect(result.skill?.summary).toBe(
      'This skill audits dependencies for known vulnerabilities. Use it before releases.'
    );
  });

  it('treats empty cached related skills as a miss and computes inline', async () => {
    getSkillBySlug.mockResolvedValue({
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
      lastCommitAt: null,
      createdAt: Date.now(),
      indexedAt: Date.now(),
      readme: '# Demo',
      fileStructure: null,
      categories: ['automation'],
      classificationMethod: null,
      authorAvatar: null,
      authorUsername: 'acme',
      authorDisplayName: 'Acme',
      authorBio: null,
      authorSkillsCount: 1,
      authorTotalStars: 10,
      visibility: 'public',
      sourceType: 'github',
      ownerId: null,
      ownerName: null,
      ownerAvatar: null,
      orgId: null,
      orgName: null,
      orgSlug: null,
      orgAvatar: null,
    });
    readCachedRecommendSkills.mockResolvedValue({
      recommendSkills: [],
      hit: true,
      algoVersion: 'v1',
    });
    getLightweightRecommendedSkills.mockResolvedValue([{
      id: 'skill_2',
      name: 'Related Skill',
      slug: 'acme/related-skill',
      description: 'Related',
      repoOwner: 'acme',
      repoName: 'related-skill',
      stars: 5,
      forks: 0,
      trendingScore: 2,
      updatedAt: Date.now(),
      categories: ['automation'],
    }]);

    const { setHeaders } = createHeadersRecorder();
    const fetch = vi.fn();
    const tasks: Promise<unknown>[] = [];
    const platform = {
      ...createPlatform(),
      context: {
        waitUntil: vi.fn((promise: Promise<unknown>) => {
          tasks.push(promise);
        }),
      },
    };
    const { load } = await import('../src/routes/skills/[owner]/[...name]/+page.server');

    const result = await load({
      params: { owner: 'acme', name: 'demo-skill' },
      platform,
      locals: { user: null },
      request: new Request('https://skills.cat/skills/acme/demo-skill'),
      fetch,
      setHeaders,
      isDataRequest: false,
    } as never);

    await Promise.all(tasks);
    expect(result.recommendSkills).toHaveLength(1);
    expect(result.recommendSkills[0]?.slug).toBe('acme/related-skill');
    expect(getLightweightRecommendedSkills).toHaveBeenCalledTimes(1);
    expect(platform.context.waitUntil).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();
    expect(getRecommendedSkills).not.toHaveBeenCalled();
    expect(writeRecommendPrecomputedPayload).not.toHaveBeenCalled();
  });
});
