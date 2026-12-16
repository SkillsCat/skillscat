import type { RequestHandler } from './$types';
import { getCachedText } from '$lib/server/cache';
import { buildLlmTxt } from '$lib/server/agent/llm-txt';

const CACHE_CONTROL = 'public, max-age=3600, stale-while-revalidate=86400';
const CDN_CACHE_CONTROL = 'public, max-age=3600, s-maxage=3600, stale-while-revalidate=86400';
const CACHE_TTL_SECONDS = 3600;

let cachedLlmTxt: string | null = null;

export const GET: RequestHandler = async ({ platform, request }) => {
  const waitUntil = platform?.context?.waitUntil?.bind(platform.context);
  const { data, hit } = await getCachedText(
    'llm.txt',
    async () => (cachedLlmTxt ??= buildLlmTxt()),
    CACHE_TTL_SECONDS,
    { waitUntil }
  );

  return new Response(request?.method === 'HEAD' ? null : data, {
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': CACHE_CONTROL,
      'Cloudflare-CDN-Cache-Control': CDN_CACHE_CONTROL,
      'X-Robots-Tag': 'noindex, follow, noarchive',
      'X-Cache': hit ? 'HIT' : 'MISS',
    }
  });
};

export const HEAD = GET;
