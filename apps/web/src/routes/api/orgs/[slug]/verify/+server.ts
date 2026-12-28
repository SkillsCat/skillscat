import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getOrgByLogin, getViewerOrgMembership } from '$lib/server/github-client/rest';
import { invalidateCache } from '$lib/server/cache';
import { getOrgPageSnapshotCacheKey } from '$lib/server/cache/keys';

/**
 * POST /api/orgs/[slug]/verify - Verify organization with GitHub
 */
export const POST: RequestHandler = async ({ locals, platform, params }) => {
  const session = await locals.auth?.();
  if (!session?.user) {
    throw error(401, 'Authentication required');
  }

  const db = platform?.env?.DB;
  if (!db) {
    throw error(500, 'Database not available');
  }

  const slug = params.slug?.trim().toLowerCase();
  if (!slug) {
    throw error(400, 'Organization slug is required');
  }

  // Check if user is owner
  const org = await db.prepare(`
    SELECT o.id, o.name, o.owner_id, o.visibility FROM organizations o
      WHERE o.slug = ? COLLATE NOCASE
  `)
    .bind(slug)
    .first<{ id: string; name: string; owner_id: string; visibility: 'public' | 'private' }>();

  if (!org || (org.visibility === 'private' && org.owner_id !== session.user.id)) {
    throw error(404, 'Organization not found');
  }

  if (org.owner_id !== session.user.id) {
    throw error(403, 'Only the organization owner can verify it');
  }

  if (org.visibility === 'private') throw error(403, 'Private organizations cannot connect to GitHub');

  // Get user's GitHub access token from Better Auth account
  const account = await db.prepare(`
    SELECT access_token FROM account
    WHERE user_id = ? AND provider_id = 'github'
  `)
    .bind(session.user.id)
    .first<{ access_token: string }>();

  if (!account?.access_token) {
    throw error(400, 'GitHub account not linked. Please sign in with GitHub first.');
  }

  // Check if GitHub org exists with same name
  const orgResponse = await getOrgByLogin(org.name, {
    token: account.access_token,
    userAgent: 'SkillsCat/1.0',
  });

  if (!orgResponse.ok) {
    throw error(400, `GitHub organization '${org.name}' not found`);
  }

  const githubOrg = await orgResponse.json() as {
    id: number;
    login: string;
    avatar_url: string;
  };

  // Check if authenticated user is an admin of the GitHub org.
  // Use /user/memberships/orgs/:org to avoid relying on local display names.
  const membershipResponse = await getViewerOrgMembership(org.name, {
    token: account.access_token,
    userAgent: 'SkillsCat/1.0',
  });

  if (!membershipResponse.ok) {
    if (membershipResponse.status === 404) {
      throw error(403, `You are not a member of the GitHub organization '${org.name}'`);
    }
    throw error(400, 'Failed to verify organization membership');
  }

  const membership = await membershipResponse.json() as { role: string; state: string };

  if (membership.state !== 'active') {
    throw error(403, `Your membership in '${org.name}' is pending. Please accept the invitation first.`);
  }

  if (membership.role !== 'admin') {
    throw error(403, 'You must be an admin or owner of the GitHub organization to connect it');
  }

  // Update organization with verification
  const verifiedAt = Date.now();
  await db.prepare(`
    UPDATE organizations
    SET github_org_id = ?,
        avatar_url = ?,
        verified_at = ?,
        updated_at = CASE WHEN updated_at >= ? THEN updated_at + 1 ELSE ? END
    WHERE id = ? AND visibility = 'public'
  `)
    .bind(githubOrg.id, githubOrg.avatar_url, verifiedAt, verifiedAt, verifiedAt, org.id)
    .run();
  await invalidateCache(getOrgPageSnapshotCacheKey(slug));

  return json({
    success: true,
    message: 'Organization verified successfully',
    githubOrgId: githubOrg.id,
  });
};
