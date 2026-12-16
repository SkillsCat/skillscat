import { createMigratedDb } from './helpers/migrated-db';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { peekCachedResponse, peekCachedText, putCachedText } = vi.hoisted(() => ({
  peekCachedResponse: vi.fn(),
  peekCachedText: vi.fn(),
  putCachedText: vi.fn(),
}));

vi.mock('$lib/server/cache', () => ({
  invalidateCache: vi.fn(),
  peekCachedResponse,
  peekCachedText,
  putCachedText,
}));

import {
  bootstrapSitemapIndex,
  createCachedSitemapResponse,
  missingScheduledSitemap,
  hasCompletedSitemapFullRefresh,
  refreshAllSitemapSnapshots,
  refreshPrioritySitemapSnapshots,
  shouldRunSitemapFullRefresh,
} from '../src/lib/server/seo/sitemap';

function createRefreshDbMock() {
  return {
    prepare(query: string) {
      const normalized = query.replace(/\s+/g, ' ').trim();
      return {
        bind() {
          return {
            first: async () => {
              const isSkillCount = normalized.includes('FROM skills s')
                && normalized.includes('COUNT(*) AS count')
                && !normalized.includes('skill_freshness')
                && !normalized.includes('>= ?');
              return isSkillCount ? { count: 1, max_ts: 1000 } : { count: 0, max_ts: null };
            },
            all: async () => {
              if (normalized.includes('FROM category_public_stats')) {
                return { results: [] };
              }
              if (normalized.includes('ORDER BY s.slug') && !normalized.includes('sort_ts')) {
                return {
                  results: [{
                    slug: 'acme/demo-skill', freshness: 1000, eligible: 1,
                    updated_at: 1000,
                    indexed_at: 1000,
                    last_commit_at: null,
                  }],
                };
              }
              return { results: [] };
            },
          };
        },
      };
    },
  };
}

function createRefreshR2Mock(putKeys: string[]) {
  return {
    put: vi.fn(async (key: string) => {
      putKeys.push(key);
    }),
    list: vi.fn(async () => ({ objects: [], truncated: false })),
    delete: vi.fn(async () => undefined),
  } as unknown as R2Bucket;
}

describe('sitemap snapshot policy', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    peekCachedResponse.mockResolvedValue(null);
    peekCachedText.mockResolvedValue(null);
    putCachedText.mockResolvedValue(undefined);
  });

  it('uses a dedicated versioned object as the completed full-refresh marker', async () => {
    const head = vi.fn(async () => ({ key: 'index' }));

    await expect(hasCompletedSitemapFullRefresh({ head } as unknown as R2Bucket)).resolves.toBe(true);
    expect(head).toHaveBeenCalledWith('cache/sitemaps/v5/full-refresh-complete');
    await expect(hasCompletedSitemapFullRefresh(undefined)).resolves.toBe(false);
  });

  it('retries a missing or stale full-refresh marker outside the scheduled hour', async () => {
    const head = vi.fn(async () => null);
    const r2 = { head } as unknown as R2Bucket;

    await expect(shouldRunSitemapFullRefresh(r2, {
      now: Date.parse('2026-07-18T04:15:00.000Z'),
      scheduledHourUtc: 3,
    })).resolves.toBe(true);

    head.mockResolvedValue({
      customMetadata: { generatedAt: String(Date.parse('2026-07-17T00:00:00.000Z')) },
    } as never);
    await expect(shouldRunSitemapFullRefresh(r2, {
      now: Date.parse('2026-07-18T04:15:00.000Z'),
      scheduledHourUtc: 3,
    })).resolves.toBe(true);
  });

  it('keeps a fresh marker on priority refreshes outside the scheduled hour', async () => {
    const head = vi.fn(async () => ({
      customMetadata: { generatedAt: String(Date.parse('2026-07-18T03:05:00.000Z')) },
    }));

    await expect(shouldRunSitemapFullRefresh({ head } as unknown as R2Bucket, {
      now: Date.parse('2026-07-18T04:15:00.000Z'),
      scheduledHourUtc: 3,
    })).resolves.toBe(false);
  });

  it('runs the scheduled full refresh even when the previous marker is fresh', async () => {
    const head = vi.fn(async () => ({
      customMetadata: { generatedAt: String(Date.parse('2026-07-18T02:15:00.000Z')) },
    }));

    await expect(shouldRunSitemapFullRefresh({ head } as unknown as R2Bucket, {
      now: Date.parse('2026-07-18T03:15:00.000Z'),
      scheduledHourUtc: 3,
    })).resolves.toBe(true);
  });

  it('serves a stale index snapshot without publishing an on-request rebuild', async () => {
    const fetcher = vi.fn(async () => '<new-index />');
    const r2 = {
      get: vi.fn(async () => ({
        text: async () => '<stable-index />',
        customMetadata: { generatedAt: '1' },
      })),
    } as unknown as R2Bucket;

    const response = await createCachedSitemapResponse({
      cacheKey: 'sitemap:v5:index:xml',
      ttl: 86400,
      cacheControl: 'public, max-age=300, s-maxage=3600',
      fetcher,
      debugTag: 'index',
      r2,
      snapshotMaxAgeSeconds: 1,
      refreshStaleSnapshot: false,
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('x-cache')).toBe('STALE');
    await expect(response.text()).resolves.toBe('<stable-index />');
    expect(fetcher).not.toHaveBeenCalled();
    expect(putCachedText).toHaveBeenCalledOnce();
    expect(peekCachedResponse).toHaveBeenCalledWith(
      'sitemap:v5:index:xml',
      expect.objectContaining({ allowLegacyFallback: false })
    );
  });

  it('streams cached sitemap responses directly without decoding or reading R2', async () => {
    const encoded = new TextEncoder().encode('<urlset />');
    const cachedResponse = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(encoded);
          controller.close();
        },
      }),
      { status: 200 }
    );
    const textSpy = vi.spyOn(cachedResponse, 'text');
    peekCachedResponse.mockResolvedValueOnce(cachedResponse);
    const r2Get = vi.fn();

    const response = await createCachedSitemapResponse({
      cacheKey: 'sitemap:v5:core:licensed-v1:xml',
      ttl: 86400,
      cacheControl: 'public, max-age=3600, s-maxage=86400',
      debugTag: 'core',
      r2: { get: r2Get } as unknown as R2Bucket,
      fetcher: async () => '<rebuilt />',
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('x-cache')).toBe('HIT');
    expect(response.headers.get('x-sitemap')).toBe('core');
    expect(textSpy).not.toHaveBeenCalled();
    expect(r2Get).not.toHaveBeenCalled();
    await expect(response.text()).resolves.toBe('<urlset />');
  });

  it('serves a short-lived cold index without saving it as a completed snapshot', async () => {
    const response = await createCachedSitemapResponse({
      cacheKey: 'sitemap:v5:index:xml', ttl: 86400, cacheControl: 'public', debugTag: 'index',
      r2: { get: vi.fn(async () => null) } as unknown as R2Bucket,
      onSnapshotMiss: bootstrapSitemapIndex,
    });
    expect(response.headers.get('x-cache')).toBe('BOOTSTRAP');
    expect(response.headers.get('cache-control')).toContain('s-maxage=60');
    expect(await response.text()).toContain('/sitemaps/recent-skills.xml');
    expect(putCachedText).not.toHaveBeenCalled();
  });

  it('distinguishes an unpublished shard from an unknown page without querying D1', async () => {
    const r2 = { get: vi.fn(async () => ({ text: async () =>
      '<loc>https://skills.cat/sitemaps/skills-1.xml</loc>' })) } as unknown as R2Bucket;
    expect((await missingScheduledSitemap(r2, 'skills-1')).status).toBe(503);
    expect((await missingScheduledSitemap(r2, 'skills-1000')).status).toBe(404);
  });

  it('stops publication when a referenced shard cannot be persisted', async () => {
    const keys: string[] = [];
    const r2 = createRefreshR2Mock(keys);
    vi.mocked(r2.put).mockImplementation(async (key: string) => {
      if (key.includes('skills:1:xml')) throw new Error('storage unavailable');
      keys.push(key);
      return null as never;
    });
    await expect(refreshAllSitemapSnapshots({ db: createRefreshDbMock() as never, r2 }))
      .rejects.toThrow('snapshot write failed');
    expect(keys.some((key) => key.includes(':index:') || key.includes('full-refresh-complete'))).toBe(false);
  });

  it('advances over an excluded batch, splits at 5000 skills and reuses the scan for entities', async () => {
    const { db, sqlite, queries } = createMigratedDb();
    try {
      sqlite.exec(`
        INSERT INTO authors(id,github_id,username) VALUES ('a',1,'owner'), ('b',2,'excluded');
        INSERT INTO organizations(id,name,slug,owner_id) VALUES ('org','Example','example','owner');
        WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<5513)
        INSERT INTO skills(id,name,slug,repo_owner,org_id,description,quality_status)
        SELECT printf('s%05d',n),'Skill',printf('owner/s%05d',n),
          CASE WHEN n<=512 THEN 'excluded' ELSE 'owner' END, 'org','Content',
          CASE WHEN n<=512 THEN 'low_quality' ELSE 'eligible' END FROM seq;
      `);
      const xml = new Map<string, string>();
      const r2 = createRefreshR2Mock([]);
      vi.mocked(r2.put).mockImplementation(async (key, body) => {
        xml.set(key, String(body));
        return null as never;
      });
      const result = await refreshAllSitemapSnapshots({ db, r2 });
      const shard = (key: string) => xml.get(`cache/sitemaps/v5/sitemap:v5:${key}:xml.xml`)!;
      expect(shard('skills:1').match(/<loc>/g)).toHaveLength(5000);
      expect(shard('skills:1')).toContain('/skills/owner/s00513<');
      expect(shard('skills:1')).not.toContain('/s00512<');
      expect(shard('skills:2').match(/<loc>/g)).toHaveLength(1);
      expect(shard('skills:2')).toContain('/skills/owner/s05513<');
      expect(shard('profiles:1')).toContain('/u/owner<');
      expect(shard('profiles:1')).not.toContain('/u/excluded<');
      expect(shard('orgs:1')).toContain('/org/example<');
      expect(result.paths).toContain('/sitemaps/skills-2.xml');
      const scans = queries.filter((q) => q.sql.includes('AS eligible'));
      expect(scans).toHaveLength(11);
      const plan = sqlite.prepare('EXPLAIN QUERY PLAN ' + scans[1].sql).all(...scans[1].params);
      expect(plan.map((r) => r.detail).join(' ')).toContain('skills_visibility_slug_idx (visibility=? AND slug>?)');
      expect(queries.some((q) => q.sql.includes('skill_freshness AS'))).toBe(false);
    } finally {
      sqlite.close();
    }
  });

  it('publishes the full sitemap index only after all referenced shards', async () => {
    const putKeys: string[] = [];

    await refreshAllSitemapSnapshots({
      db: createRefreshDbMock() as never,
      r2: createRefreshR2Mock(putKeys),
    });

    const shardIndex = putKeys.indexOf('cache/sitemaps/v5/sitemap:v5:skills:1:xml.xml');
    const indexIndex = putKeys.indexOf('cache/sitemaps/v5/sitemap:v5:index:xml.xml');
    expect(shardIndex).toBeGreaterThanOrEqual(0);
    expect(indexIndex).toBeGreaterThan(shardIndex);
    expect(putKeys).toContain('cache/sitemaps/v5/sitemap:v5:recent:skills:xml.xml');
    expect(putKeys).toContain('cache/sitemaps/v5/sitemap:v5:recent:profiles:xml.xml');
    expect(putKeys).toContain('cache/sitemaps/v5/sitemap:v5:recent:orgs:xml.xml');
    expect(putKeys.at(-1)).toBe('cache/sitemaps/v5/full-refresh-complete');
  });

  it('does not rewrite the full index during an hourly priority refresh', async () => {
    const putKeys: string[] = [];

    await refreshPrioritySitemapSnapshots({
      db: createRefreshDbMock() as never,
      r2: createRefreshR2Mock(putKeys),
    });

    expect(putKeys).not.toContain('cache/sitemaps/v5/sitemap:v5:index:xml.xml');
    expect(putKeys).toContain('cache/sitemaps/v5/sitemap:v5:recent:skills:xml.xml');
    expect(putKeys).not.toContain('cache/sitemaps/v5/sitemap:v5:recent:profiles:xml.xml');
    expect(putKeys).not.toContain('cache/sitemaps/v5/sitemap:v5:recent:orgs:xml.xml');
    expect(putCachedText).toHaveBeenCalledWith(
      'sitemap:v5:recent:skills:xml',
      expect.any(String),
      expect.any(Number),
      expect.objectContaining({ awaitWrite: true })
    );
  });
});
