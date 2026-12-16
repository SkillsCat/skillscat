import type { RequestHandler } from './$types';
import {
  API_CATALOG_CONTENT_TYPE,
  API_CATALOG_LINK_HEADER,
  buildApiCatalog,
} from '$lib/server/agent/discovery-links';

const CACHE_CONTROL = 'public, max-age=3600, stale-while-revalidate=86400';
const CDN_CACHE_CONTROL = 'public, max-age=3600, s-maxage=3600, stale-while-revalidate=86400';

let serializedApiCatalog: string | null = null;

function getSerializedApiCatalog(): string {
  return (serializedApiCatalog ??= JSON.stringify(buildApiCatalog()));
}

function responseHeaders(): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': CACHE_CONTROL,
    'Cloudflare-CDN-Cache-Control': CDN_CACHE_CONTROL,
    'Content-Type': API_CATALOG_CONTENT_TYPE,
    Link: API_CATALOG_LINK_HEADER,
    'X-Cache': 'STATIC',
  };
}

export const GET: RequestHandler = async () => new Response(getSerializedApiCatalog(), {
  status: 200,
  headers: responseHeaders(),
});

export const HEAD: RequestHandler = async () => new Response(null, {
  status: 200,
  headers: responseHeaders(),
});
