import type { RequestHandler } from './$types';
import { buildOpenApiDocument, isPublicApiKey } from '$lib/server/agent/openapi';

const CACHE_CONTROL = 'public, max-age=3600, stale-while-revalidate=86400';
const CDN_CACHE_CONTROL = 'public, max-age=3600, s-maxage=3600, stale-while-revalidate=86400';
const CONTENT_TYPE = 'application/vnd.oai.openapi+json;version=3.1; charset=utf-8';
const INVALID_API_BODY = JSON.stringify({ error: 'Unknown public API' });
const SERIALIZED_OPENAPI_BY_KEY = new Map<string, string>();

function getSerializedOpenApiDocument(requestedApi: Parameters<typeof buildOpenApiDocument>[0]): string {
  const cacheKey = requestedApi ?? '__all__';
  let serialized = SERIALIZED_OPENAPI_BY_KEY.get(cacheKey);
  if (!serialized) {
    serialized = JSON.stringify(buildOpenApiDocument(requestedApi));
    SERIALIZED_OPENAPI_BY_KEY.set(cacheKey, serialized);
  }
  return serialized;
}

function responseHeaders(cacheControl = CACHE_CONTROL): Record<string, string> {
  const isPublic = cacheControl === CACHE_CONTROL;
  return {
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': cacheControl,
    'Cloudflare-CDN-Cache-Control': isPublic ? CDN_CACHE_CONTROL : 'no-store',
    'Content-Type': CONTENT_TYPE,
    'X-Cache': isPublic ? 'STATIC' : 'BYPASS',
    'X-Robots-Tag': 'noindex, follow, noarchive',
  };
}

export const GET: RequestHandler = async ({ url }) => {
  const requestedApi = url.searchParams.get('api');

  if (requestedApi !== null && !isPublicApiKey(requestedApi)) {
    return new Response(INVALID_API_BODY, {
      status: 400,
      headers: responseHeaders('no-store'),
    });
  }

  return new Response(getSerializedOpenApiDocument(requestedApi ?? undefined), {
    status: 200,
    headers: responseHeaders(),
  });
};

export const HEAD: RequestHandler = async ({ url }) => {
  const requestedApi = url.searchParams.get('api');

  return new Response(null, {
    status: requestedApi === null || isPublicApiKey(requestedApi) ? 200 : 400,
    headers: responseHeaders(requestedApi === null || isPublicApiKey(requestedApi) ? CACHE_CONTROL : 'no-store'),
  });
};
