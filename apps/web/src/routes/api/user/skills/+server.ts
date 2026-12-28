import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { buildPrivateSkillGrants } from '$lib/server/auth/private-skills';
import { canWriteSkill } from '$lib/server/auth/permissions';
import { getAuthContext, requireScope } from '$lib/server/auth/middleware';
import {
  loadUserSkillsPage,
  parseUserSkillsLimit,
  parseUserSkillsPage,
  parseUserSkillsView,
} from '$lib/server/user-skill-list';

export const GET: RequestHandler = async ({ locals, platform, request, url }) => {
  const db = platform?.env?.DB;
  if (!db) {
    throw error(500, 'Database not available');
  }

  const auth = await getAuthContext(request, locals, db);
  if (!auth.userId || !auth.user) {
    throw error(401, 'Authentication required');
  }
  requireScope(auth, 'read');

  const page = parseUserSkillsPage(url.searchParams.get('page'));
  const limit = parseUserSkillsLimit(url.searchParams.get('pageSize') ?? url.searchParams.get('limit'));
  const view = parseUserSkillsView(url.searchParams.get('view'));
  const result = await loadUserSkillsPage(db, auth.userId, { page, limit, view, query: url.searchParams.get('q') });

  return json({
    skills: result.skills,
    total: result.pagination.totalItems,
    page,
    totalPages: result.pagination.totalPages,
    totalSubmitted: result.totalSubmitted,
    view: result.view,
  }, {
    headers: {
      'cache-control': 'private, no-store',
    },
  });
};

/** Update just the private library description. Never change the installed
 * bundle, its review state or publication settings from this route. */
export const PATCH: RequestHandler = async ({ locals, platform, request }) => {
  const db = platform?.env?.DB;
  if (!db) throw error(500, 'Database not available');
  const auth = await getAuthContext(request, locals, db);
  if (!auth.userId || !auth.user) throw error(401, 'User authentication required');
  requireScope(auth, 'read');
  requireScope(auth, 'write');
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw error(415, 'Expected a JSON request');
  }
  const body: unknown = await request.json().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw error(400, 'Expected a JSON object');
  const { skillId, description, updatedAt } = body as Record<string, unknown>;
  if (typeof skillId !== 'string' || !skillId.trim() || skillId.length > 256
    || typeof updatedAt !== 'number' || !Number.isSafeInteger(updatedAt)
    || typeof description !== 'string' || !description.trim() || description.length > 1000
    || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(description)) {
    throw error(400, 'Provide the skill ID, current timestamp and a description of up to 1000 characters');
  }

  const now = Date.now();
  const grants = buildPrivateSkillGrants({ userId: auth.userId, orgId: null }, now);
  if (!grants) throw error(403, 'Private skill access required');
  // Recheck the effective grant and revision in the mutation itself. A
  // concurrent revocation, publication or newer edit must win. Private uploads
  // bypass all shared caches and do not populate public search or R2 snapshots.
  const result = await db.prepare(`
    UPDATE skills SET description = ?, updated_at = MAX(updated_at + 1, ?)
    WHERE id = ? AND updated_at = ? AND source_type = 'upload'
      AND visibility = 'private' AND github_hidden_visibility IS NULL
      AND EXISTS (
        SELECT 1 FROM (${grants.sql}) WHERE skill_id = ? AND access IN ('write', 'manage')
      )
  `).bind(description.trim(), now, skillId, updatedAt, ...grants.params, skillId).run();
  if (result.meta.changes === 0) {
    if (!await canWriteSkill(skillId, auth.userId, db)) throw error(403, 'Write access required');
    throw error(409, 'The skill changed or is no longer a private upload');
  }
  return json({ success: true }, { headers: { 'Cache-Control': 'private, no-store' } });
};
