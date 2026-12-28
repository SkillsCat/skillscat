import { D1_RETRY_AFTER_SECONDS } from '$lib/server/db/shared/overload';
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { resolveOrgPagePayload } from '$lib/server/org/page';

/**
 * GET /api/orgs/[slug]/page - Get organization page snapshot
 */
export const GET: RequestHandler = async ({ params, platform, locals }) => {
  const slug = params.slug?.trim().toLowerCase();
  if (!slug) {
    return json(
      {
        slug: '',
        org: null,
        members: [],
        skills: [],
        error: 'Organization slug is required',
        errorKind: 'temporary_failure',
      },
      {
        status: 400,
        headers: {
          'Cache-Control': 'no-store',
          'X-Cache': 'BYPASS',
        },
      }
    );
  }

  const resolved = await resolveOrgPagePayload(
    {
      db: platform?.env?.DB,
      locals,
      waitUntil: platform?.context?.waitUntil?.bind(platform.context),
    },
    slug
  );

  return json(resolved.data, {
    status: resolved.status,
    headers: {
      'Cache-Control': resolved.cacheControl.trim().toLowerCase().startsWith('public')
        ? 'private, no-cache'
        : resolved.cacheControl,
      'CDN-Cache-Control': 'no-store',
      Vary: 'Cookie, Authorization',
      'X-Cache': resolved.cacheStatus,
      ...(resolved.status === 503 && { 'Retry-After': String(D1_RETRY_AFTER_SECONDS) }),
    },
  });
};
