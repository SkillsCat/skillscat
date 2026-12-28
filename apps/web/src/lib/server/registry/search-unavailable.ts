import { json } from '@sveltejs/kit';
import { D1_RETRY_AFTER_SECONDS } from '../db/shared/overload';

// Preserve the registry/tool and suggestion error envelopes. An unavailable
// result must never look like a successful search without matches.
export function searchUnavailableResponse(surface: 'registry' | 'suggestions'): Response {
  const message = 'Search temporarily unavailable';
  return json(surface === 'registry' ? { error: message } : { success: false, error: message }, {
    status: 503,
    headers: {
      ...(surface === 'registry' && { 'Access-Control-Allow-Origin': '*' }),
      Vary: 'Authorization',
      'Cache-Control': 'no-store',
      'CDN-Cache-Control': 'no-store',
      'X-Cache': 'BYPASS',
      'Retry-After': String(D1_RETRY_AFTER_SECONDS),
    },
  });
}
