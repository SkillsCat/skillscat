import type { RequestHandler } from './$types';
import { SITE_URL } from '$lib/seo/constants';
import { OPENCLAW_REGISTRY_BASE_PATH } from '$lib/server/openclaw/registry';

const CACHE_CONTROL = 'public, max-age=3600, stale-while-revalidate=86400';
const CDN_CACHE_CONTROL = 'public, max-age=3600, s-maxage=3600, stale-while-revalidate=86400';

const SERIALIZED_PAYLOAD = JSON.stringify({
  apiBase: `${SITE_URL}${OPENCLAW_REGISTRY_BASE_PATH}`,
  authBase: SITE_URL,
  minCliVersion: '0.0.5',
});

const RESPONSE_HEADERS = {
  'Content-Type': 'application/json',
  'Cache-Control': CACHE_CONTROL,
  'Cloudflare-CDN-Cache-Control': CDN_CACHE_CONTROL,
  'X-Cache': 'STATIC',
};

export const GET: RequestHandler = async () =>
  new Response(SERIALIZED_PAYLOAD, {
    status: 200,
    headers: RESPONSE_HEADERS,
  });

export const HEAD: RequestHandler = async () =>
  new Response(null, {
    status: 200,
    headers: RESPONSE_HEADERS,
  });
