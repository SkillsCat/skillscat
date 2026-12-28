import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { listUserTokens } from '$lib/server/auth/api';
import { issueToken } from '$lib/server/auth/token-request';

/**
 * POST /api/tokens - Create a new API token
 */
export const POST: RequestHandler = async ({ locals, platform, request }) => {
  const session = await locals.auth?.();
  if (!session?.user) {
    throw error(401, 'Authentication required');
  }

  const db = platform?.env?.DB;
  if (!db) {
    throw error(500, 'Database not available');
  }

  return issueToken(request, db, session.user.id);
};

/**
 * GET /api/tokens - List user's API tokens
 */
export const GET: RequestHandler = async ({ locals, platform }) => {
  const session = await locals.auth?.();
  if (!session?.user) {
    throw error(401, 'Authentication required');
  }

  const db = platform?.env?.DB;
  if (!db) {
    throw error(500, 'Database not available');
  }

  const tokens = await listUserTokens(session.user.id, db);

  return json({
    success: true,
    tokens,
  });
};
