import { error, json } from '@sveltejs/kit';
import { PENDING_ORG_FILTER } from '$lib/server/org/invitations';
import type { RequestHandler } from './$types';

export const DELETE: RequestHandler = async ({ params, locals, platform }) => {
  const session = await locals.auth?.();
  if (!session?.user) throw error(401, 'Authentication required');
  const db = platform?.env?.DB;
  if (!db) throw error(503, 'Organization settings unavailable');

  // Use the same pending flag as accept and reject. Only one action can win.
  const result = await db.prepare(`
    UPDATE notifications SET processed = 1, processed_at = ?, read = 1
    WHERE id = ? AND ${PENDING_ORG_FILTER} = (
      SELECT o.id FROM organizations o JOIN org_members m ON m.org_id = o.id
      WHERE o.slug = ? COLLATE NOCASE AND m.user_id = ? AND m.role = 'owner' LIMIT 1
    )
  `).bind(Date.now(), params.id, params.slug, session.user.id).run();

  if (!result.meta.changes) throw error(404, 'Pending invitation not found');
  return json({ success: true });
};
