import { beforeEach, describe, expect, it, vi } from 'vitest';

const { getCached } = vi.hoisted(() => ({ getCached: vi.fn() }));
vi.mock('$lib/server/cache', () => ({ getCached, invalidateCache: vi.fn() }));

beforeEach(() => vi.clearAllMocks());

describe('missing category status', () => {
  it.each([false, true])('returns the not-found payload without duplicate headers (cache hit: %s)', async (hit) => {
    const payload = { category: null, skills: [], pagination: null, isDynamic: false };
    getCached.mockImplementation(async (_key: string, load: () => Promise<unknown>) => ({
      data: hit ? payload : await load(),
      hit,
    }));
    const headers = new Map<string, string>();
    const { load } = await import('../src/routes/category/[slug]/+page.server');
    const result = await load({
      params: { slug: 'missing-category' },
      url: new URL('https://skills.cat/category/missing-category'),
      request: new Request('https://skills.cat/category/missing-category'),
      locals: { user: null },
      setHeaders(next: Record<string, string>) {
        for (const [key, value] of Object.entries(next)) {
          if (headers.has(key)) throw new Error(`"${key}" header is already set`);
          headers.set(key, value);
        }
      },
    } as never);
    expect(result).toEqual(payload);
    expect(headers.get('X-Skillscat-Status-Override')).toBe('404');
  });
});

it('does not turn a dynamic category outage into a cacheable 404', async () => {
  const { load } = await import('../src/routes/category/[slug]/+page.server');
  const { withDiscoveryAvailability } = await import('../src/lib/server/db/shared/discovery-load');
  const locals = { user: null };
  const prepare = vi.fn((query: string) => {
    if (query.includes('license_discovery_state')) return { first: async () => ({ revision: 0 }) };
    throw new Error('D1_ERROR: D1 Database is overloaded. Requests queued for too long.');
  });
  getCached.mockImplementationOnce(async (_key: string, loader: () => Promise<unknown>) => ({
    data: await loader(), hit: false,
  }));
  const url = new URL('https://skills.cat/category/testing-dynamic');
  const event = { url, request: new Request(url), params: { slug: 'testing-dynamic' },
    locals, platform: { env: { DB: { prepare } } }, setHeaders: vi.fn() };
  await expect(load(event as never)).rejects.toMatchObject({ status: 503 });
  expect(locals).toMatchObject({ discoveryUnavailable: true });
  expect(event.setHeaders).not.toHaveBeenCalledWith(expect.objectContaining({ 'X-Skillscat-Status-Override': '404' }));
  const loadData = vi.fn(async () => ({ skills: ['never'] }));
  await expect(withDiscoveryAvailability(loadData)(event as never)).rejects.toMatchObject({ status: 503 });
  expect(loadData).not.toHaveBeenCalled();
});
