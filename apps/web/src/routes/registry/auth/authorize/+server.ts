import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { authorizeCliSession } from '$lib/server/auth/cli';

/**
 * POST /registry/auth/authorize - Authorize or deny a CLI auth session
 *
 * Requires authenticated session.
 *
 * Request body:
 * {
 *   session_id: string,           // CLI auth session ID
 *   expected_user_id: string,     // Account displayed on the decision page
 *   action: 'approve' | 'deny'    // User's decision
 * }
 *
 * Response:
 * {
 *   redirect_url: string          // Localhost callback URL with code/state or error
 * }
 */
export const POST: RequestHandler = async ({ request, platform, locals }) => {
  const db = platform?.env?.DB;
  if (!db) {
    throw error(500, 'Database not available');
  }

  const session = await locals.auth?.();
  if (!session?.user?.id) {
    throw error(401, 'Authentication required');
  }

  let body: { session_id?: string; action?: 'approve' | 'deny'; expected_user_id?: string };

  try {
    body = await request.json();
  } catch {
    throw error(400, 'Invalid JSON body');
  }

  if (typeof body?.session_id !== 'string' || !body.session_id) {
    throw error(400, 'session_id is required');
  }

  if (typeof body?.action !== 'string' || !body.action || !['approve', 'deny'].includes(body.action)) {
    throw error(400, 'action must be "approve" or "deny"');
  }

  // A different tab can switch accounts while the prompt stays open.
  // Only the authenticated session supplies the identity for the decision.
  if (typeof body.expected_user_id !== 'string' || !body.expected_user_id.trim()) {
    return json({ error: 'Reload the authorization page to check your account.' }, { status: 400 });
  }
  if (body.expected_user_id !== session.user.id) {
    return json({ error: 'Your account changed. Reload the authorization page.' }, { status: 409 });
  }

  try {
    const result = await authorizeCliSession(db, body.session_id, session.user.id, body.action);

    if (!result.success) {
      return json({ error: result.error }, { status: 400 });
    }

    return json({ redirect_url: result.redirectUrl });
  } catch (e) {
    console.error('Failed to authorize CLI session:', e);
    throw error(500, 'Failed to authorize CLI session');
  }
};
