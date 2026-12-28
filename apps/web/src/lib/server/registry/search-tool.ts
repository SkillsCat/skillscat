import { isD1ReadUnavailable } from '$lib/server/db/shared/overload';
import { searchUnavailableResponse } from '$lib/server/registry/search-unavailable';
import { isHttpError, json, type RequestHandler } from '@sveltejs/kit';
import { parseRegistrySearchInput, resolveRegistrySearch } from './search';

const cors = { 'Access-Control-Allow-Origin': '*', Vary: 'Authorization' };
const uncached = { ...cors, 'Cache-Control': 'no-store', 'X-Cache': 'BYPASS' };

export const handleSearchTool: RequestHandler = async ({ url, platform, request, locals }) => {
  const db = platform?.env?.DB;
  const waitUntil = platform?.context?.waitUntil?.bind(platform.context);
  const post = request.method === 'POST';
  let payload: Record<string, unknown>;
  if (post) {
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return json({ error: 'Expected a JSON object' }, { status: 400, headers: uncached });
    }
    payload = body as Record<string, unknown>;
  } else {
    payload = Object.fromEntries(url.searchParams);
  }
  try {
    const result = await resolveRegistrySearch({ db, request, locals, waitUntil }, parseRegistrySearchInput(payload));
    return json(result.data, {
      headers: post ? uncached : { ...cors, 'Cache-Control': result.cacheControl, 'X-Cache': result.cacheStatus },
    });
  } catch (err) {
    if (isD1ReadUnavailable(err)) return searchUnavailableResponse('registry');
    if (isHttpError(err)) return json(err.body, { status: err.status, headers: uncached });
    console.error('Error executing registry search tool:', err);
    return json({ skills: [], total: 0 }, { status: 500, headers: uncached });
  }
};

export const searchToolOptions: RequestHandler = () => new Response(null, {
  headers: {
    ...cors,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, User-Agent, Authorization',
    'Access-Control-Max-Age': '86400',
  },
});
