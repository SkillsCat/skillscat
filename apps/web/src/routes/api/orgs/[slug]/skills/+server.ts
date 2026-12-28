import { readOrgSkills } from '$lib/server/org/skills';
import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getAuthContext, hasScope, requireScope } from '$lib/server/auth/middleware';

const DEFAULT_PAGE = 1;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

function parsePage(raw: string | null): number {
  const parsed = Number.parseInt(raw || String(DEFAULT_PAGE), 10);
  if (!Number.isSafeInteger(parsed * MAX_LIMIT) || parsed <= 0) return DEFAULT_PAGE;
  return parsed;
}

function parseLimit(raw: string | null): number {
  const parsed = Number.parseInt(raw || String(DEFAULT_LIMIT), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_LIMIT;
  return Math.min(parsed, MAX_LIMIT);
}

/**
 * GET /api/orgs/[slug]/skills - List organization skills
 */
export const GET: RequestHandler = async ({ locals, platform, request, params, url }) => {
  const db = platform?.env?.DB;
  if (!db) {
    throw error(500, 'Database not available');
  }

  const slug = params.slug?.trim().toLowerCase();
  if (!slug) {
    throw error(400, 'Organization slug is required');
  }

  const limit = parseLimit(url.searchParams.get('pageSize') ?? url.searchParams.get('limit'));
  const page = parsePage(url.searchParams.get('page'));
  const settings = url.searchParams.get('view') === 'settings';

  // Get org ID
  const org = await db.prepare(`
    SELECT id, visibility FROM organizations WHERE slug = ? COLLATE NOCASE
  `)
    .bind(slug)
    .first<{ id: string; visibility: 'public' | 'private' }>();

  if (!org) {
    throw error(404, 'Organization not found');
  }

  // Get current user/token for permission check
  const auth = await getAuthContext(request, locals, db);
  const userId = auth.userId;
  if (auth.userId || auth.orgId) {
    requireScope(auth, 'read');
  }
  const canUseReadScope = hasScope(auth, 'read');

  // Check if the requester is a member of the org or is using a token
  // issued directly for this organization. Organization tokens represent
  // the organization and may read all of its private skills with `read`.
  let isMember = auth.orgId === org.id && canUseReadScope;
  let isOwner = false;
  if (userId && canUseReadScope) {
    const membership = await db.prepare(`
      SELECT role FROM org_members WHERE org_id = ? AND user_id = ?
    `)
      .bind(org.id, userId)
      .first<{ role: string }>();
    isMember = !!membership;
    isOwner = membership?.role === 'owner';
  }

  if (org.visibility === 'private' && !isMember) throw error(404, 'Organization not found');
  // Continuations of the settings UI must not fall back to a public list
  // with management controls if the viewer has just lost their owner role.
  if (settings && !isOwner) throw error(403, 'Only the organization owner can view settings');

  const { skills, total, totalPages } = await readOrgSkills(db, org, {
    member: isMember, page, limit, query: settings ? url.searchParams.get('q') : null,
  });
  return json({ success: true, skills, total, page, totalPages }, {
    headers: { 'Cache-Control': 'private, no-store' },
  });
};
