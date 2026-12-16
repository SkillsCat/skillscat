import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OG_IMAGE_VERSION } from '../src/lib/seo/og';

vi.mock('$app/environment', () => ({ building: false, version: 'cpu-test-v1' }));
vi.mock('$env/dynamic/private', () => ({ env: {} }));
import {
  buildPublicAssetCacheKey,
  bytesToBase64,
} from '../src/lib/server/cache/public-assets';
import {
  highlightReadmeHtml,
  MAX_HIGHLIGHT_BLOCK_CHARS,
  MAX_HIGHLIGHT_BLOCKS,
} from '../src/lib/server/text/highlight';
import { renderReadmeMarkdown } from '../src/lib/server/text/markdown';
import { schedulePublicSkillVisibilityRecheck } from '../src/lib/server/skill/visibility';
import {
  revokeApiToken,
  validateApiToken,
} from '../src/lib/server/auth/api';
import { getAuthContext } from '../src/lib/server/auth/middleware';
import { runRequestSecurity } from '../src/lib/server/security/request';
import {
  deleteOpenClawManifest,
  readOpenClawManifest,
  writeOpenClawManifest,
  type OpenClawCompatManifest,
} from '../src/lib/server/openclaw/compat-store';

function createEdgeCacheStub() {
  const store = new Map<string, Response>();
  const cache = {
    match: vi.fn(async (req: Request | string) => {
      const key = typeof req === 'string' ? req : req.url;
      return store.get(key)?.clone();
    }),
    put: vi.fn(async (req: Request | string, res: Response) => {
      const key = typeof req === 'string' ? req : req.url;
      store.set(key, res.clone());
    }),
    delete: vi.fn(async (req: Request | string) => {
      const key = typeof req === 'string' ? req : req.url;
      return store.delete(key);
    }),
  };
  vi.stubGlobal('caches', { default: cache });
  return { store, cache };
}

afterEach(() => {
  vi.doUnmock('$lib/server/cache');
  vi.doUnmock('$lib/server/skill/quality-discovery');
  vi.doUnmock('$lib/server/cache/license-discovery');
  vi.doUnmock('$lib/server/auth');
  vi.doUnmock('better-auth/svelte-kit');
  vi.doUnmock('$lib/server/db/business/detail');
  vi.doUnmock('$lib/server/ranking/recommend-cache');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Track A Web CPU & Edge Cache Optimizations', () => {
  describe('public-assets synchronous FNV-1a key & chunked base64', () => {
    it('builds deterministic, header-order-invariant synchronous cache keys', () => {
      const h1 = new Headers({ Accept: 'image/webp', 'User-Agent': 'SkillsCat/1.0' });
      const h2 = new Headers({ 'User-Agent': 'SkillsCat/1.0', Accept: 'image/webp' });
      const h3 = new Headers({ Accept: 'image/png', 'User-Agent': 'SkillsCat/1.0' });

      const k1 = buildPublicAssetCacheKey('https://avatars.githubusercontent.com/u/1?s=96', h1, 'asset:avatar:96');
      const k2 = buildPublicAssetCacheKey('https://avatars.githubusercontent.com/u/1?s=96', h2, 'asset:avatar:96');
      const k3 = buildPublicAssetCacheKey('https://avatars.githubusercontent.com/u/1?s=96', h3, 'asset:avatar:96');

      expect(typeof k1).toBe('string');
      expect(k1).toBe(k2);
      expect(k1).not.toBe(k3);
      expect(k1.startsWith('asset:avatar:96:')).toBe(true);
    });

    it('encodes multi-chunk binary buffers to base64 accurately', () => {
      const size = 20_500; // spans 3 x 8 KiB chunks
      const bytes = new Uint8Array(size);
      for (let i = 0; i < size; i++) {
        bytes[i] = (i * 31 + 7) & 0xff;
      }

      const encoded = bytesToBase64(bytes);
      const decoded = Uint8Array.from(Buffer.from(encoded, 'base64'));
      expect(decoded.length).toBe(size);
      expect(decoded).toEqual(bytes);
      expect(bytesToBase64(new Uint8Array(0))).toBe('');
    });
  });

  describe('Pre-Worker Cloudflare-CDN-Cache-Control on machine & asset endpoints', () => {
    it('sets public Cloudflare-CDN-Cache-Control on discovery JSON/text endpoints and no-store on errors', async () => {
      const openapi = await import('../src/routes/openapi.json/+server');
      const okOpenApi = await openapi.GET({ url: new URL('https://skills.cat/openapi.json?api=registry') } as never);
      expect(okOpenApi.status).toBe(200);
      expect(okOpenApi.headers.get('Cloudflare-CDN-Cache-Control')).toContain('public');

      const badOpenApi = await openapi.GET({ url: new URL('https://skills.cat/openapi.json?api=invalid') } as never);
      expect(badOpenApi.status).toBe(400);
      expect(badOpenApi.headers.get('Cloudflare-CDN-Cache-Control')).toBe('no-store');

      const agentCard = await import('../src/routes/.well-known/agent-card.json/+server');
      const cardRes = await agentCard.GET({} as never);
      expect(cardRes.headers.get('Cloudflare-CDN-Cache-Control')).toContain('public');

      const apiCatalog = await import('../src/routes/.well-known/api-catalog/+server');
      const catalogRes = await apiCatalog.GET({} as never);
      expect(catalogRes.headers.get('Cloudflare-CDN-Cache-Control')).toContain('public');

      const clawhub = await import('../src/routes/.well-known/clawhub.json/+server');
      const clawdhub = await import('../src/routes/.well-known/clawdhub.json/+server');
      expect((await clawhub.GET({} as never)).headers.get('Cloudflare-CDN-Cache-Control')).toContain('public');
      expect((await clawdhub.GET({} as never)).headers.get('Cloudflare-CDN-Cache-Control')).toContain('public');

      const llm = await import('../src/routes/llm.txt/+server');
      const llmRes = await llm.GET({ platform: { context: {} }, request: new Request('https://skills.cat/llm.txt') } as never);
      expect(llmRes.headers.get('Cloudflare-CDN-Cache-Control')).toContain('public');

      const indexNow = await import('../src/routes/[key].txt/+server');
      const keyHit = await indexNow.GET({
        params: { key: 'valid-key' },
        platform: { env: { INDEXNOW_KEY: 'valid-key' } },
        request: new Request('https://skills.cat/valid-key.txt'),
      } as never);
      expect(keyHit.status).toBe(200);
      expect(keyHit.headers.get('Cloudflare-CDN-Cache-Control')).toBe('public, max-age=300, s-maxage=300');

      const keyMiss = await indexNow.GET({
        params: { key: 'wrong-key' },
        platform: { env: { INDEXNOW_KEY: 'valid-key' } },
        request: new Request('https://skills.cat/wrong-key.txt'),
      } as never);
      expect(keyMiss.status).toBe(404);
      expect(keyMiss.headers.get('Cloudflare-CDN-Cache-Control')).toBe('no-store');
    });
  });

  describe('/og Wasm cache-busting DoS hardening & edge cache policy', () => {
    it('collapses bogus types, unknown pages/categories and invalid versions into bounded cache keys', async () => {
      const { store } = createEdgeCacheStub();
      vi.stubGlobal('fetch', vi.fn(async () => new Response('not found', { status: 404 })));
      const { GET } = await import('../src/routes/og/+server');

      // 1. Invalid type collapses to page:home:OG_IMAGE_VERSION
      const bogusTypeUrl = 'https://skills.cat/og?type=attacker_random&slug=bust_12345&v=999';
      const r1 = await GET({
        url: new URL(bogusTypeUrl),
        request: new Request(bogusTypeUrl),
        platform: { env: {}, context: { waitUntil: vi.fn() } },
      } as never);
      expect(r1.status).toBe(200);
      expect(r1.headers.get('Content-Length')).toBeTruthy();
      expect(r1.headers.get('Cloudflare-CDN-Cache-Control')).toContain('public');
      expect([...store.keys()].some((k) => k.endsWith(`og:image:${OG_IMAGE_VERSION}:page:home:${OG_IMAGE_VERSION}`))).toBe(true);

      store.clear();

      // 2. Unknown page slug collapses to page:404:OG_IMAGE_VERSION
      const bogusPageUrl = 'https://skills.cat/og?type=page&slug=nonexistent_slug';
      await GET({
        url: new URL(bogusPageUrl),
        request: new Request(bogusPageUrl),
        platform: { env: {}, context: { waitUntil: vi.fn() } },
      } as never);
      expect([...store.keys()].some((k) => k.endsWith(`og:image:${OG_IMAGE_VERSION}:page:404:${OG_IMAGE_VERSION}`))).toBe(true);

      store.clear();

      // 3. Unknown category slug collapses to page:404:OG_IMAGE_VERSION
      const bogusCatUrl = 'https://skills.cat/og?type=category&slug=unknown_cat_xyz';
      await GET({
        url: new URL(bogusCatUrl),
        request: new Request(bogusCatUrl),
        platform: { env: {}, context: { waitUntil: vi.fn() } },
      } as never);
      expect([...store.keys()].some((k) => k.endsWith(`og:image:${OG_IMAGE_VERSION}:page:404:${OG_IMAGE_VERSION}`))).toBe(true);

      store.clear();

      // 4. Overlong ?v= parameter is sanitized to empty ('default' key segment) & skill CDN TTL is bounded to 60s
      const overlongVersion = 'a'.repeat(100);
      const skillUrl = `https://skills.cat/og?type=skill&slug=acme/demo&v=${overlongVersion}`;
      const db = {
        prepare: vi.fn(() => ({
          bind: vi.fn(() => ({
            first: vi.fn(async () => ({ visibility: 'public', name: 'Demo', slug: 'acme/demo', repo_owner: 'acme', repo_name: 'demo' })),
          })),
        })),
      };
      const skillRes = await GET({
        url: new URL(skillUrl),
        request: new Request(skillUrl),
        platform: { env: { DB: db }, context: { waitUntil: vi.fn() } },
      } as never);
      expect(skillRes.status).toBe(200);
      expect(skillRes.headers.get('Cloudflare-CDN-Cache-Control')).toBe('public, s-maxage=60, stale-while-revalidate=300');
      expect([...store.keys()].some((k) => k.endsWith(`og:image:${OG_IMAGE_VERSION}:skill:acme%2Fdemo:default`))).toBe(true);
    });
  });

  describe('Shiki CPU guardrails & >32 KiB R2-first README resolution', () => {
    it('skips code blocks exceeding MAX_HIGHLIGHT_BLOCK_CHARS or MAX_HIGHLIGHT_BLOCKS while highlighting normal blocks', async () => {
      const oversizedCode = `const huge = "${'x'.repeat(MAX_HIGHLIGHT_BLOCK_CHARS + 100)}";`;
      const smallCode = 'const ok = 42;';
      const md = `\`\`\`js\n${oversizedCode}\n\`\`\`\n\n\`\`\`ts\n${smallCode}\n\`\`\`\n`;
      const rendered = renderReadmeMarkdown(md);
      const highlighted = await highlightReadmeHtml(rendered);

      // Oversized block retains clean fallback <pre><code class="language-js"...>
      expect(highlighted).toContain('<pre><code class="language-js" data-language="js">');
      // Small block is highlighted by Shiki
      expect(highlighted).toContain('class="shiki shiki-themes github-light github-dark"');
      expect(highlighted).toContain('42');

      // Block count cap: > MAX_HIGHLIGHT_BLOCKS leaves trailing blocks as plain <pre><code ...>
      const manyBlocksMd = Array.from(
        { length: MAX_HIGHLIGHT_BLOCKS + 3 },
        (_, idx) => `\`\`\`js\nconst item_${idx} = ${idx};\n\`\`\``
      ).join('\n\n');
      const manyHighlighted = await highlightReadmeHtml(renderReadmeMarkdown(manyBlocksMd));
      const shikiCount = (manyHighlighted.match(/class="shiki /g) || []).length;
      expect(shikiCount).toBe(MAX_HIGHLIGHT_BLOCKS);
      expect(manyHighlighted).toContain(`item_${MAX_HIGHLIGHT_BLOCKS + 2}`);
    });

    it('checks R2 before parsing Markdown synchronously when inlineMarkdown exceeds 32 KiB', async () => {
      const { getPublicReadmeHtml } = await import('../src/lib/server/skill/highlighted-readme');
      const giantMarkdown = `# Giant Skill\n\n${'A'.repeat(35_000)}\n\n\`\`\`ts\nconst x = 1;\n\`\`\``;
      const r2Get = vi.fn(async () => ({
        text: async () => '<h1>Pre-rendered R2 Giant HTML</h1>',
      }));

      const result = await getPublicReadmeHtml({
        r2: { get: r2Get } as unknown as R2Bucket,
        skillId: 'giant-1',
        readmeVersion: 'v1',
        inlineMarkdown: giantMarkdown,
        loadMarkdown: vi.fn(async () => giantMarkdown),
      });

      expect(r2Get).toHaveBeenCalledOnce();
      expect(result).toEqual({
        html: '<h1>Pre-rendered R2 Giant HTML</h1>',
        highlighted: true,
      });
    });
  });

  describe('hooks.server.ts Markdown negotiation cache, auth skip & locale cookie optimization', () => {
    beforeEach(() => {
      vi.resetModules();
    });

    it('caches negotiated Markdown for public CDN-cacheable GET HTML responses and skips authHint deletion on sc_locale-only cached pages', async () => {
      createEdgeCacheStub();
      const { withAuthHintCookie, withMarkdownNegotiation, isStatelessPublicAssetOrDocEndpoint } = await import('../src/hooks.server');

      expect(isStatelessPublicAssetOrDocEndpoint('/avatar')).toBe(true);
      expect(isStatelessPublicAssetOrDocEndpoint('/og')).toBe(true);
      expect(isStatelessPublicAssetOrDocEndpoint('/llm.txt')).toBe(true);
      expect(isStatelessPublicAssetOrDocEndpoint('/llms.txt')).toBe(true);
      expect(isStatelessPublicAssetOrDocEndpoint('/openapi.json')).toBe(true);
      expect(isStatelessPublicAssetOrDocEndpoint('/.well-known/agent-card.json')).toBe(true);
      expect(isStatelessPublicAssetOrDocEndpoint('/.well-known/api-catalog')).toBe(true);
      expect(isStatelessPublicAssetOrDocEndpoint('/.well-known/clawhub.json')).toBe(true);
      expect(isStatelessPublicAssetOrDocEndpoint('/.well-known/clawdhub.json')).toBe(true);
      expect(isStatelessPublicAssetOrDocEndpoint('/sitemap.xml')).toBe(true);
      expect(isStatelessPublicAssetOrDocEndpoint('/sitemaps/skills-1.xml')).toBe(true);
      expect(isStatelessPublicAssetOrDocEndpoint('/abc.txt', '/[key].txt')).toBe(true);
      expect(isStatelessPublicAssetOrDocEndpoint('/trending')).toBe(false);

      const tasks: Promise<unknown>[] = [];
      const waitUntil = (p: Promise<unknown>) => {
        tasks.push(p);
      };

      const req = new Request('https://skills.cat/trending', {
        headers: { Accept: 'text/markdown' },
      });
      const firstHtml = new Response('<html><body><main><h1>First Render</h1></main></body></html>', {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cloudflare-CDN-Cache-Control': 'public, s-maxage=30, must-revalidate',
          Vary: 'Cookie, Host, Accept',
        },
      });
      const mdRes1 = await withMarkdownNegotiation(req, firstHtml, { waitUntil });
      await Promise.all(tasks);
      expect(await mdRes1.text()).toContain('# First Render');

      // Second request hits the negotiated Markdown cache instead of parsing the new HTML body
      const secondHtml = new Response('<html><body><main><h1>Should Not Re-parse</h1></main></body></html>', {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cloudflare-CDN-Cache-Control': 'public, s-maxage=30, must-revalidate',
          Vary: 'Cookie, Host, Accept',
        },
      });
      const mdRes2 = await withMarkdownNegotiation(req, secondHtml, { waitUntil });
      expect(await mdRes2.text()).toContain('# First Render');

      // sc_locale-only cookie on X-Cache HTML does not emit unnecessary Set-Cookie deletion
      const localeReq = new Request('https://skills.cat/trending', {
        headers: { cookie: 'sc_locale=zh-CN' },
      });
      const cachedHtml = new Response('<html></html>', {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'X-Cache': 'HIT',
        },
      });
      const hinted = withAuthHintCookie(localeReq, '/trending', cachedHtml);
      expect(hinted.headers.get('set-cookie')).toBeNull();
    });
  });

  describe('Hit-path D1 cooldowns, per-Request Bearer token reuse & OpenClaw manifest cache', () => {
    it('throttles burst schedulePublicSkillVisibilityRecheck D1 queries within 5s per DB instance', async () => {
      let queryCount = 0;
      const db = {
        prepare: vi.fn(() => ({
          bind: vi.fn((...ids: unknown[]) => ({
            all: vi.fn(async () => {
              queryCount += 1;
              return { results: ids.map((id) => ({ id: String(id) })) };
            }),
          })),
        })),
      } as unknown as D1Database;

      const tasks: Promise<unknown>[] = [];
      const waitUntil = (p: Promise<unknown>) => {
        tasks.push(p);
      };
      const invalidate = vi.fn(async () => undefined);

      for (let i = 0; i < 20; i++) {
        schedulePublicSkillVisibilityRecheck({
          db,
          cacheKeys: ['api:search:v10:0:react:_:10'],
          entries: [{ ids: ['skill-1', 'skill-2'], invalidate }],
          waitUntil,
        });
      }

      await Promise.all(tasks);
      expect(queryCount).toBe(1);
      expect(invalidate).not.toHaveBeenCalled();
    });

    it('reuses validated API token across runRequestSecurity and getAuthContext within the same Request and honors revocation on next Request', async () => {
      let selectCount = 0;
      let updateCount = 0;
      let revoked = false;

      const db = {
        prepare: vi.fn((sql: string) => ({
          bind: vi.fn(() => {
            if (sql.includes('SELECT id, user_id')) {
              return {
                first: vi.fn(async () => {
                  selectCount += 1;
                  if (revoked) return null;
                  return {
                    id: 'tok-1',
                    user_id: 'user-1',
                    org_id: null,
                    name: 'CLI',
                    scopes: '["read"]',
                    expires_at: null,
                    last_used_at: 1, // stale -> should update once when updateLastUsedAt is true
                  };
                }),
              };
            }
            if (sql.includes('SET revoked_at')) {
              return {
                run: vi.fn(async () => {
                  revoked = true;
                  return { meta: { changes: 1 } };
                }),
              };
            }
            return {
              run: vi.fn(async () => {
                updateCount += 1;
                return { meta: { changes: 1 } };
              }),
            };
          }),
        })),
      } as unknown as D1Database;

      const kv = {
        get: vi.fn(async () => null),
        put: vi.fn(async () => undefined),
      } as unknown as KVNamespace;

      const url = new URL('https://skills.cat/api/favorites');
      const request = new Request(url, {
        headers: {
          Authorization: 'Bearer sk_live_demo_token',
          'cf-connecting-ip': '198.51.100.42',
        },
      });

      const blocked = await runRequestSecurity({
        url,
        request,
        platform: { env: { DB: db, KV: kv } },
        route: { id: '/api/favorites' },
      } as never);
      expect(blocked).toBeNull();
      expect(selectCount).toBe(1);
      expect(updateCount).toBe(0);

      // Downstream route calls getAuthContext on the same request: 0 extra SELECTs, 1 last_used_at UPDATE
      const auth = await getAuthContext(request, {}, db);
      expect(auth.userId).toBe('user-1');
      expect(selectCount).toBe(1);
      expect(updateCount).toBe(1);

      // Revoking the token immediately rejects the next request
      await revokeApiToken('tok-1', 'user-1', db);
      const nextRequest = new Request(url, {
        headers: { Authorization: 'Bearer sk_live_demo_token' },
      });
      expect(await validateApiToken('sk_live_demo_token', db, { request: nextRequest })).toBeNull();
      expect(selectCount).toBe(2);
    });

    it('caches OpenClaw manifests including negative null misses and invalidates on write/delete', async () => {
      createEdgeCacheStub();
      const objects = new Map<string, string>();
      const r2 = {
        get: vi.fn(async (key: string) => {
          const text = objects.get(key);
          return text === undefined ? null : { text: async () => text };
        }),
        put: vi.fn(async (key: string, value: string) => {
          objects.set(key, value);
        }),
        delete: vi.fn(async (key: string) => {
          objects.delete(key);
        }),
      } as unknown as R2Bucket;

      // Negative miss cached
      expect(await readOpenClawManifest(r2, 'acme~missing')).toBeNull();
      expect(await readOpenClawManifest(r2, 'acme~missing')).toBeNull();
      expect(r2.get).toHaveBeenCalledTimes(1);

      // Write invalidates negative cache
      const manifest: OpenClawCompatManifest = {
        schemaVersion: 1,
        compatSlug: 'acme~missing',
        nativeSlug: 'acme/missing',
        ownerHandle: 'acme',
        createdAt: 100,
        updatedAt: 200,
        deleted: false,
        deletedAt: null,
        tags: { latest: '1.0.0' },
        versions: [
          {
            version: '1.0.0',
            createdAt: 100,
            changelog: 'init',
            changelogSource: 'user',
            license: 'MIT-0',
            fingerprint: 'fp1',
          },
        ],
      };
      await writeOpenClawManifest(r2, manifest);

      const loaded1 = await readOpenClawManifest(r2, 'acme~missing');
      const loaded2 = await readOpenClawManifest(r2, 'acme~missing');
      expect(loaded1?.nativeSlug).toBe('acme/missing');
      expect(loaded2?.nativeSlug).toBe('acme/missing');
      expect(r2.get).toHaveBeenCalledTimes(2);

      // Delete invalidates cached manifest
      await deleteOpenClawManifest(r2, 'acme~missing');
      expect(await readOpenClawManifest(r2, 'acme~missing')).toBeNull();
      expect(r2.get).toHaveBeenCalledTimes(3);
    });

    it('skips redundant filterQualityEligibleSkills on resolveSkillDetail cache HIT', async () => {
      vi.resetModules();
      const filterSpy = vi.fn(async (_db: unknown, rows: unknown[]) => rows);
      vi.doMock('$lib/server/skill/quality-discovery', () => ({
        filterQualityEligibleSkills: filterSpy,
      }));
      vi.doMock('$lib/server/cache/license-discovery', () => ({
        getLicenseDiscoveryRevision: async () => 0,
      }));
      vi.doMock('$lib/server/cache', () => ({
        getCached: vi.fn(async () => ({
          hit: true,
          data: {
            skill: {
              id: 'skill-hit',
              name: 'Hit Skill',
              slug: 'acme/hit-skill',
              visibility: 'public',
              categories: [],
            },
            recommendSkills: [{ id: 'rec-1', name: 'Rec', slug: 'acme/rec' }],
            install: {},
          },
        })),
      }));

      const db = {
        prepare: vi.fn(() => ({
          bind: vi.fn(() => ({
            first: vi.fn(async () => ({ visibility: 'public' })),
          })),
        })),
      } as unknown as D1Database;

      const { resolveSkillDetail } = await import('../src/lib/server/skill/detail');
      const resolved = await resolveSkillDetail(
        {
          db,
          request: new Request('https://skills.cat/api/skills/acme/hit-skill'),
          locals: {} as App.Locals,
        },
        'acme/hit-skill'
      );

      expect(resolved.status).toBe(200);
      expect(resolved.cacheStatus).toBe('HIT');
      expect(filterSpy).not.toHaveBeenCalled();
    });

    it('skips Better Auth on /avatar even with session cookies and caches /ca/blog/[slug] with benign marketing params', async () => {
      vi.resetModules();
      createEdgeCacheStub();
      const createAuthSpy = vi.fn(() => ({
        api: { getSession: vi.fn(async () => null) },
      }));
      vi.doMock('$app/environment', () => ({ building: false, version: 'cpu-test-v1' }));
      vi.doMock('$lib/server/auth', () => ({
        createAuth: createAuthSpy,
        linkAuthorToUser: vi.fn(),
      }));
      vi.doMock('better-auth/svelte-kit', () => ({
        svelteKitHandler: vi.fn(async ({ event, resolve }: { event: unknown; resolve: (e: unknown) => Promise<Response> }) => resolve(event)),
      }));

      const { handle } = await import('../src/hooks.server');
      const tasks: Promise<unknown>[] = [];
      const waitUntil = (p: Promise<unknown>) => {
        tasks.push(p);
      };

      // 1. /avatar with session cookie never invokes createAuth
      const avatarUrl = new URL('https://skills.cat/avatar?u=https%3A%2F%2Fgithub.com%2Foctocat.png&s=64');
      const avatarRes = await handle({
        event: {
          url: avatarUrl,
          request: new Request(avatarUrl, {
            headers: {
              cookie: '__Secure-better-auth.session_token=secret',
              'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
            },
          }),
          route: { id: '/avatar' },
          params: {},
          platform: { env: { DB: {} }, context: { waitUntil } },
          locals: {},
          cookies: { get: vi.fn(() => undefined), set: vi.fn() },
          isDataRequest: false,
        },
        resolve: vi.fn(async () => new Response('img', {
          headers: {
            'Content-Type': 'image/webp',
            'Cloudflare-CDN-Cache-Control': 'public, max-age=3600',
          },
        })),
      } as never);
      expect(avatarRes.status).toBe(200);
      expect(avatarRes.headers.get('Cloudflare-CDN-Cache-Control')).toBe('public, max-age=3600');
      expect(createAuthSpy).not.toHaveBeenCalled();

      // 2. /ca/blog/[slug] caches with utm_* and ref params, and bypasses with functional query param
      const renderBlog = vi.fn(async () => new Response('<html><main>Article</main></html>', {
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      }));
      const blogEvent = (search: string) => {
        const url = new URL(`https://skills.cat/ca/blog/demo-article${search}`);
        return {
          url,
          request: new Request(url),
          route: { id: '/ca/blog/[slug]' },
          params: { slug: 'demo-article' },
          platform: { env: { DB: {} }, context: { waitUntil } },
          locals: {},
          cookies: { get: vi.fn(() => undefined), set: vi.fn() },
          isDataRequest: false,
        };
      };

      const miss = await handle({ event: blogEvent('?utm_source=newsletter&ref=home'), resolve: renderBlog } as never);
      await Promise.all(tasks);
      expect(miss.headers.get('X-Cache')).toBe('MISS');

      const hit = await handle({ event: blogEvent('?gclid=abc&fbclid=def'), resolve: renderBlog } as never);
      expect(hit.headers.get('X-Cache')).toBe('HIT');
      expect(renderBlog).toHaveBeenCalledTimes(1);

      const bypass = await handle({ event: blogEvent('?preview=1'), resolve: renderBlog } as never);
      expect(bypass.headers.get('X-Cache')).toBeNull();
      expect(renderBlog).toHaveBeenCalledTimes(2);
    });

    it('caches unlisted skill README in R2 derived storage without Cache API, excludes private skills from R2, and throttles recommend refresh state reads', async () => {
      vi.resetModules();
      const { store } = createEdgeCacheStub();
      const r2Store = new Map<string, string>();
      const r2 = {
        get: vi.fn(async (key: string) => {
          const val = r2Store.get(key);
          return val === undefined ? null : { text: async () => val };
        }),
        put: vi.fn(async (key: string, val: string) => {
          r2Store.set(key, val);
        }),
      };

      const readRecommendRefreshState = vi.fn(async () => ({
        recommendDirty: 0,
        recommendNextUpdateAt: Date.now() + 3600_000,
        recommendPrecomputedAt: Date.now(),
        recommendAlgoVersion: 'v2',
      }));

      let currentSkill: Record<string, unknown> = {};
      vi.doMock('$lib/server/db/business/detail', () => ({
        getSkillBySlug: vi.fn(async () => currentSkill),
      }));
      vi.doMock('$lib/server/ranking/recommend-cache', async (importOriginal) => ({
        ...await importOriginal<typeof import('../src/lib/server/ranking/recommend-cache')>(),
        readCachedRecommendSkills: vi.fn(async () => ({
          recommendSkills: [{ id: 'r1', name: 'Rel', slug: 'acme/rel', repoOwner: 'acme', repoName: 'rel', stars: 1, forks: 0, trendingScore: 1, updatedAt: 1, categories: [] }],
          hit: true,
          algoVersion: 'v2',
        })),
        readRecommendRefreshState,
      }));

      const { load } = await import('../src/routes/skills/[owner]/[...name]/+page.server');
      const db = {
        prepare: vi.fn(() => ({
          first: vi.fn(async () => ({ revision: 0 })),
          bind: vi.fn(() => ({
            first: vi.fn(async () => null),
            all: vi.fn(async () => ({ results: [] })),
            run: vi.fn(async () => ({ success: true })),
          })),
        })),
      } as unknown as D1Database;
      const tasks: Promise<unknown>[] = [];
      const platform = {
        env: { DB: db, R2: r2 },
        context: { waitUntil: (p: Promise<unknown>) => { tasks.push(p); } },
      };

      // Unlisted skill writes derived HTML to R2 but never puts readme:html:display into caches.default
      currentSkill = {
        id: 'skill-unlisted',
        name: 'Unlisted',
        slug: 'acme/unlisted',
        description: 'Unlisted desc',
        repoOwner: 'acme',
        repoName: 'unlisted',
        visibility: 'unlisted',
        readme: '```js\nconst u = 1;\n```',
        contentHash: 'hash-u1',
        categories: [],
        stars: 0,
        forks: 0,
      };
      const unlistedRes = await load({
        params: { owner: 'acme', name: 'unlisted' },
        platform,
        locals: { user: null, locale: 'en' },
        request: new Request('https://skills.cat/skills/acme/unlisted'),
        setHeaders: vi.fn(),
        isDataRequest: false,
      } as never);
      await Promise.all(tasks);
      expect((unlistedRes.readme as { html: string })?.html).toContain('shiki');
      expect(r2Store.has('derived/readme-html/v1/skill-unlisted/hash-u1.html')).toBe(true);
      expect([...store.keys()].some((k) => k.includes('readme:html:display'))).toBe(false);

      // Private skill never writes to R2 derived storage
      r2.put.mockClear();
      currentSkill = {
        ...currentSkill,
        id: 'skill-private',
        slug: 'acme/private',
        repoName: 'private',
        visibility: 'private',
        contentHash: 'hash-p1',
      };
      await load({
        params: { owner: 'acme', name: 'private' },
        platform,
        locals: { user: { id: 'u1' }, authPrincipal: { userId: 'u1', orgId: null, scopes: ['read'] }, locale: 'en' },
        request: new Request('https://skills.cat/skills/acme/private'),
        setHeaders: vi.fn(),
        isDataRequest: false,
      } as never);
      await Promise.all(tasks);
      expect(r2.put).not.toHaveBeenCalled();

      // Public skill throttles readRecommendRefreshState within 60s cooldown on the same DB instance
      currentSkill = {
        ...currentSkill,
        id: 'skill-public',
        slug: 'acme/public',
        repoName: 'public',
        visibility: 'public',
        readme: '# Simple Public',
        contentHash: 'hash-pub1',
      };
      for (let i = 0; i < 5; i++) {
        await load({
          params: { owner: 'acme', name: 'public' },
          platform,
          locals: { user: null, locale: 'en' },
          request: new Request('https://skills.cat/skills/acme/public'),
          setHeaders: vi.fn(),
          isDataRequest: false,
        } as never);
      }
      await Promise.all(tasks);
      expect(readRecommendRefreshState).toHaveBeenCalledTimes(1);
      expect([...store.keys()].some((k) => k.includes('readme:html:display:v3:skill-public:hash-pub1'))).toBe(true);
    });
  });
});
