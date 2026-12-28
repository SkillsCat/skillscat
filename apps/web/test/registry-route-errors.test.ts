import { describe, expect, it, vi, afterEach } from 'vitest';
import { error as httpError } from '@sveltejs/kit';

afterEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.doUnmock('../src/lib/server/registry/repo');
  vi.doUnmock('../src/lib/server/registry/search');
});

describe('registry route error handling', () => {
  it('preserves 403 for registry repo scope failures', async () => {
    vi.doMock('../src/lib/server/registry/repo', () => ({
      parseRegistryRepoInput: () => ({ owner: 'testowner', repo: 'testrepo', pathFilter: null }),
      resolveRegistryRepo: async () => {
        throw httpError(403, "Scope 'read' required");
      },
    }));

    const { GET } = await import('../src/routes/registry/repo/[owner]/[repo]/+server');
    const response = await GET({
      params: { owner: 'testowner', repo: 'testrepo' },
      platform: undefined,
      request: new Request('https://skills.cat/registry/repo/testowner/testrepo'),
      locals: {},
      url: new URL('https://skills.cat/registry/repo/testowner/testrepo'),
    } as never);

    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('vary')).toContain('Authorization');
    expect(response.headers.get('x-cache')).toBe('BYPASS');
    await expect(response.json()).resolves.toEqual({ error: "Scope 'read' required" });
  });

  it('reports missing search storage as an uncached outage across registry and tool endpoints', async () => {
    const { GET } = await import('../src/routes/registry/search/+server');
    const { POST } = await import('../src/routes/api/tools/search-skills/+server');
    const { GET: tool } = await import('../src/routes/registry/search/tool/+server');
    for (const [handler, endpoint, init] of [
      [GET, '/registry/search?q=demo', {}],
      [tool, '/registry/search/tool?private_only=true', {}],
      [POST, '/api/tools/search-skills', { method: 'POST', body: '{"query":"demo"}' }],
    ] as const) {
      const url = new URL(endpoint, 'https://skills.cat');
      const response = await handler({ url, request: new Request(url, init), locals: {} } as never);
      expect(response.status).toBe(503);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('x-cache')).toBe('BYPASS');
      expect(await response.text()).toContain('temporarily unavailable');
    }
  });

  it('preserves 403 for registry search scope failures', async () => {
    vi.doMock('../src/lib/server/registry/search', () => ({
      parseRegistrySearchInput: () => ({
        query: 'Public',
        category: '',
        limit: 20,
        offset: 0,
        includePrivate: true,
      }),
      resolveRegistrySearch: async () => {
        throw httpError(403, "Scope 'read' required");
      },
    }));

    const { GET } = await import('../src/routes/registry/search/+server');
    const response = await GET({
      platform: undefined,
      request: new Request('https://skills.cat/registry/search?q=Public&include_private=true'),
      locals: {},
      url: new URL('https://skills.cat/registry/search?q=Public&include_private=true'),
    } as never);

    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('vary')).toContain('Authorization');
    expect(response.headers.get('x-cache')).toBe('BYPASS');
    await expect(response.json()).resolves.toEqual({ error: "Scope 'read' required" });
  });
});

it.each([
  'D1_ERROR: D1 DB is overloaded. Too many requests queued.',
  'D1_ERROR: Network connection lost.',
])('returns a retryable error without registry or suggestion results (%s)', async (failure) => {
  const { GET } = await import('../src/routes/registry/search/+server');
  const { POST } = await import('../src/routes/api/tools/search-skills/+server');
  const { GET: tool } = await import('../src/routes/registry/search/tool/+server');
  const { GET: suggest } = await import('../src/routes/api/search/+server');
  for (const [handler, endpoint, init] of [
    [GET, '/registry/search?q=demo', {}],
    [tool, '/registry/search/tool?q=demo', {}],
    [POST, '/api/tools/search-skills', { method: 'POST', body: '{"query":"demo"}' }],
    [suggest, '/api/search?q=demo', {}],
  ] as const) {
    const url = new URL(endpoint, 'https://skills.cat');
    const db = { prepare() { throw new Error(failure); } };
    const response = await handler({ url, request: new Request(url, init), locals: {},
      platform: { env: { DB: db } } } as never);
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('retry-after')).toBe('10');
    expect(response.headers.get('x-cache')).toBe('BYPASS');
    expect(response.headers.get('vary')).toBe('Authorization');
    const message = { error: 'Search temporarily unavailable' };
    if (handler !== suggest) expect(response.headers.get('access-control-allow-origin')).toBe('*');
    await expect(response.json()).resolves.toEqual(handler === suggest ? { success: false, ...message } : message);
  }
});
