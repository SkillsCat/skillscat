import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { Script } from 'node:vm';
import { transformSync } from 'esbuild';
import { describe, expect, it, vi } from 'vitest';

// Exercise the actual worker template, including the cache in front of Kit's hooks.
const adapter = createRequire(import.meta.url).resolve('@sveltejs/adapter-cloudflare/package.json');
const template = readFileSync(join(dirname(adapter), 'files/worker.js'), 'utf8');
const workerScript = new Script(transformSync(template, { format: 'cjs' }).code);

function createWorker() {
  const cache = {
    match: vi.fn(async (): Promise<Response | undefined> => new Response('URL cache')),
    put: vi.fn(async () => {}),
  };
  const respond = vi.fn(async () => new Response('Kit response', {
    headers: { 'cache-control': 'public, max-age=60', 'set-cookie': 'example=1' },
  }));
  const env = { ASSETS: { fetch: vi.fn(async () => new Response('asset response')) } };
  const ctx = { waitUntil: vi.fn() };
  const imports: Record<string, unknown> = {
    SERVER: { Server: class { init() {} respond = respond; } },
    MANIFEST: {
      base_path: '',
      manifest: { appPath: '_app', assets: new Set(['skills/acme/logo.svg']), _: { server_assets: {} } },
      prerendered: new Set(['/skills/acme/prerendered/']),
    },
    'cloudflare:workers': { env },
  };
  const module = { exports: {} as { default: { fetch(request: Request, env: unknown, ctx: unknown): Promise<Response> } } };
  workerScript.runInNewContext({ module, require: (id: string) => imports[id], caches: { default: cache }, URL, Request, Response });
  const fetch = (path: string, init?: RequestInit) =>
    module.exports.default.fetch(new Request(new URL(path, 'https://skills.cat'), init), env, ctx);
  return { cache, respond, env, fetch };
}

describe('Cloudflare adapter URL cache', () => {
  it.each(['/skills/acme/demo', '/skills/acme/docs/setup', '/ca/skills/acme/demo?view=1', '/zh-CN/skills/acme/%E7%A4%BA%E4%BE%8B'])(
    'lets the application check access and choose the representation for %s', async (path) => {
      const { cache, fetch } = createWorker();
      const response = await fetch(path);
      expect(await response.text()).toBe('Kit response');
      expect(response.headers.get('set-cookie')).toBe('example=1');
      expect(response.headers.get('cache-control')).toContain('private=Set-Cookie');
      expect(cache.match).not.toHaveBeenCalled();
      expect(cache.put).not.toHaveBeenCalled();
    }
  );

  it.each(['/skills/acme', '/api/skills/acme/demo', '/skills/acme/demo/__data.json', '/skills/acme/demo.html__data.json',
    '/skills/acme/demo/__route.js', '/skills/acme/logo.svg', '/skills/acme/prerendered/', '/skills/acme/prerendered'])(
    'retains the adapter cache for %s', async (path) => {
      const { cache, fetch, respond } = createWorker();
      expect(await (await fetch(path)).text()).toBe('URL cache');
      expect(cache.match).toHaveBeenCalledOnce();
      expect(respond).not.toHaveBeenCalled();
    }
  );

  it('keeps HEAD, asset misses and writes for other routes working', async () => {
    const { cache, fetch, respond } = createWorker();
    await fetch('/skills/acme/demo', { method: 'HEAD' });
    expect(respond).toHaveBeenCalledOnce();
    expect(cache.match).not.toHaveBeenCalled();
    expect((await fetch('/api/skills/acme/demo', { method: 'HEAD' })).body).toBeNull();
    cache.match.mockResolvedValue(undefined);
    expect(await (await fetch('/skills/acme/logo.svg')).text()).toBe('asset response');
    expect((await fetch('/skills/acme/prerendered')).headers.get('location')).toBe('/skills/acme/prerendered/');
    await fetch('/api/skills/acme/demo');
    expect(cache.put).toHaveBeenCalledOnce();
  });
});
