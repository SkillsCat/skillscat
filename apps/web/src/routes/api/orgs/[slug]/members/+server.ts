import { MEMBER_AUTHOR_USERNAME_SQL } from '$lib/server/org/members';
import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { invalidateCache } from '$lib/server/cache';
import { getOrgPageSnapshotCacheKey } from '$lib/server/cache/keys';
import { PENDING_ORG_FILTER, retireInvitations } from '$lib/server/org/invitations';
import { touchOrganizationUpdatedAt } from '$lib/server/org/mutations';

function inviteConflict(code: 'already_member' | 'pending_invite', message: string): never {
  const details = { code, message };
  throw error(409, details);
}

async function readMemberRequest(request: Request): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    throw error(400, 'Invalid JSON body');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw error(400, 'Member request must be a JSON object');
  }
  return body as Record<string, unknown>;
}

function normalizeInviteRole(value: unknown): 'member' {
  if (value === undefined || value === null || value === '') {
    return 'member';
  }
  if (value === 'member') {
    return value;
  }
  throw error(400, 'role must be "member"');
}

/**
 * GET /api/orgs/[slug]/members - List organization members
 */
export const GET: RequestHandler = async ({ locals, platform, params }) => {
  const db = platform?.env?.DB;
  if (!db) {
    throw error(500, 'Database not available');
  }

  const slug = params.slug?.trim().toLowerCase();
  if (!slug) {
    throw error(400, 'Organization slug is required');
  }

  // Get org ID
  const org = await db.prepare(`
    SELECT id, visibility FROM organizations WHERE slug = ? COLLATE NOCASE
  `)
    .bind(slug)
    .first<{ id: string; visibility: 'public' | 'private' }>();

  if (!org) {
    throw error(404, 'Organization not found');
  }

  const session = await locals.auth?.();
  let requesterRole: string | null = null;
  if (session?.user?.id) {
    const membership = await db.prepare(`
      SELECT role FROM org_members WHERE org_id = ? AND user_id = ?
    `)
      .bind(org.id, session.user.id)
      .first<{ role: string }>();
    requesterRole = membership?.role || null;
  }
  if (org.visibility === 'private' && !requesterRole) throw error(404, 'Organization not found');
  const canViewEmails = requesterRole === 'owner';

  const results = await db.prepare(`
    SELECT om.user_id, om.role, om.joined_at, u.name, ${canViewEmails ? 'u.email' : 'NULL AS email'}, u.image,
           ${MEMBER_AUTHOR_USERNAME_SQL} AS github_username
    FROM org_members om
    LEFT JOIN user u ON om.user_id = u.id
    WHERE om.org_id = ?
    ORDER BY om.joined_at
  `)
    .bind(org.id)
    .all<{
      user_id: string;
      role: string;
      joined_at: number;
      name: string | null;
      email: string | null;
      image: string | null;
      github_username: string | null;
    }>();

  return json({
    success: true,
    members: results.results.map(m => ({
      userId: m.user_id,
      role: m.role === 'owner' ? 'owner' : 'member',
      joinedAt: m.joined_at,
      name: m.name,
      githubUsername: m.github_username,
      email: canViewEmails ? m.email : null,
      image: m.image,
    })),
  });
};

/**
 * POST /api/orgs/[slug]/members - Invite a member by GitHub username or SkillsCat ID
 */
export const POST: RequestHandler = async ({ locals, platform, params, request }) => {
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

  // Check if user is the organization owner and get org info.
  const orgData = await db.prepare(`
    SELECT o.id as org_id, o.name as org_name, o.slug as org_slug, o.display_name, o.visibility, om.role
    FROM org_members om
    INNER JOIN organizations o ON om.org_id = o.id
    WHERE o.slug = ? COLLATE NOCASE AND om.user_id = ?
  `)
    .bind(slug, session.user.id)
    .first<{ org_id: string; org_name: string; org_slug: string; display_name: string | null; visibility: string; role: string }>();

  if (orgData?.role !== 'owner') {
    throw error(403, 'Only the organization owner can invite members');
  }

  const body = await readMemberRequest(request);

  const role = normalizeInviteRole(body.role);
  const username = typeof body.githubUsername === 'string' ? body.githubUsername.trim().replace(/^@/, '') : '';
  const memberId = typeof body.memberId === 'string' ? body.memberId.trim() : '';
  if (Boolean(username) === Boolean(memberId)) {
    throw error(400, 'Provide a GitHub username or a SkillsCat ID');
  }

  let recipientId: string;
  let invitedAs: string;
  if (memberId) {
    // A recipient can share their exact account ID without an indexed public
    // GitHub repository. The ID itself is never sufficient to join a team.
    if (!/^user:[a-zA-Z0-9_-]{1,128}$/.test(memberId)) throw error(400, 'Invalid SkillsCat ID');
    const user = await db.prepare('SELECT id FROM user WHERE id = ? LIMIT 1')
      .bind(memberId.slice(5)).first<{ id: string }>();
    if (!user) throw error(404, 'SkillsCat account not found');
    recipientId = user.id;
    invitedAs = memberId;
  } else {
    if (!/^[a-zA-Z0-9-]{1,39}$/.test(username)) throw error(400, 'Invalid GitHub username format');
    const matches = await db.prepare(`
      SELECT user_id FROM authors
      WHERE username = ? COLLATE NOCASE AND user_id IS NOT NULL LIMIT 2
    `).bind(username).all<{ user_id: string }>();
    if (!matches.results.length) throw error(404, 'No linked author found. Ask for their SkillsCat ID.');
    if (matches.results.length !== 1) throw error(409, 'Ambiguous author. Use their SkillsCat ID.');
    recipientId = matches.results[0].user_id;
    invitedAs = `@${username}`;
  }

  // Create notification for the invited user
  const notificationId = crypto.randomUUID();
  const orgDisplayName = orgData.display_name || orgData.org_name;
  const inviterName = session.user.name?.trim() || session.user.id;
  const metadata = JSON.stringify({
    orgId: orgData.org_id,
    orgSlug: orgData.org_slug,
    orgName: orgDisplayName,
    orgVisibility: orgData.visibility,
    invitedAs,
    inviterId: session.user.id,
    inviterName,
    role,
  });

  const inserted = await db.prepare(`
    INSERT INTO notifications (id, user_id, type, title, message, metadata, read, processed, created_at)
    SELECT ?, ?, 'org_invite', ?, ?, ?, 0, 0, ?
    WHERE EXISTS (
      SELECT 1 FROM org_members WHERE org_id = ? AND user_id = ? AND role = 'owner'
    ) AND NOT EXISTS (
      SELECT 1 FROM org_members WHERE org_id = ? AND user_id = ?
    ) AND NOT EXISTS (
      SELECT 1 FROM notifications WHERE user_id = ? AND ${PENDING_ORG_FILTER} = ?
    )
  `)
    .bind(
      notificationId,
      recipientId,
      `Invitation to join ${orgDisplayName}`,
      `${inviterName} invited you to join ${orgDisplayName} as a member.`,
      metadata,
      Date.now(),
      orgData.org_id, session.user.id,
      orgData.org_id, recipientId,
      recipientId,
      orgData.org_id
    )
    .run();

  if (inserted.meta.changes === 0) {
    // The roster can change after the owner check. Only pay for the detailed
    // explanation when the guarded insert did not send an invitation.
    const state = await db.prepare(`
      SELECT
        EXISTS (SELECT 1 FROM org_members WHERE org_id = ? AND user_id = ? AND role = 'owner') AS authorized,
        EXISTS (SELECT 1 FROM org_members WHERE org_id = ? AND user_id = ?) AS is_member,
        EXISTS (SELECT 1 FROM notifications WHERE user_id = ? AND ${PENDING_ORG_FILTER} = ?) AS pending
    `)
      .bind(orgData.org_id, session.user.id, orgData.org_id, recipientId, recipientId, orgData.org_id)
      .first<{ authorized: number; is_member: number; pending: number }>();

    if (!state?.authorized) throw error(403, 'Only the organization owner can invite members');
    if (state.is_member) inviteConflict('already_member', `${invitedAs} is already a member of this organization`);
    if (state.pending) inviteConflict('pending_invite', 'Invitation already pending');
    throw error(409, 'Membership or invitation changed. Check the current list.');
  }

  return json({
    success: true,
    message: `Invitation sent to ${invitedAs}`,
  });
};

/**
 * PATCH /api/orgs/[slug]/members - Change a member's role (member <-> owner)
 */
export const PATCH: RequestHandler = async ({ locals, platform, params, request }) => {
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

  const body = await readMemberRequest(request);
  const userId = typeof body.userId === 'string' ? body.userId.trim() : '';
  if (!userId) {
    throw error(400, 'userId is required');
  }
  const role = body.role;
  if (role !== 'owner' && role !== 'member') {
    throw error(400, 'role must be "owner" or "member"');
  }

  // Get org and check permissions
  const org = await db.prepare(`
    SELECT o.id, o.owner_id, m.role FROM organizations o
    JOIN org_members m ON m.org_id = o.id AND m.user_id = ?
    WHERE o.slug = ? COLLATE NOCASE LIMIT 1
  `).bind(session.user.id, slug).first<{ id: string; owner_id: string; role: string }>();
  if (!org) throw error(404, 'Organization not found');

  if (org.role !== 'owner') {
    throw error(403, 'Only the organization owner can change member roles');
  }

  if (userId === session.user.id) {
    throw error(400, 'You cannot change your own role');
  }

  // The member referenced by organizations.owner_id must always keep the owner role
  // so the organization never loses its creator-aligned owner.
  if (userId === org.owner_id && role !== 'owner') {
    throw error(400, 'Cannot demote the organization creator');
  }

  const [result] = await db.batch([
    db.prepare(`
      UPDATE org_members SET role = ? WHERE org_id = ? AND user_id = ?
      AND EXISTS (SELECT 1 FROM org_members WHERE org_id = ? AND user_id = ? AND role = 'owner')
    `).bind(role, org.id, userId, org.id, session.user.id),
    ...(role === 'member' ? [retireInvitations(db, org.id, userId)] : []),
  ]);

  if (result.meta.changes === 0) {
    throw error(404, 'Member not found');
  }

  await touchOrganizationUpdatedAt(db, org.id);

  await invalidateCache(getOrgPageSnapshotCacheKey(slug));

  return json({
    success: true,
    message: 'Member role updated successfully',
  });
};

/**
 * DELETE /api/orgs/[slug]/members - Remove a member
 */
export const DELETE: RequestHandler = async ({ locals, platform, params, request }) => {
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

  const body = await readMemberRequest(request);
  const requestedUserId = typeof body.userId === 'string' ? body.userId.trim() : '';
  const userId = requestedUserId || session.user.id;

  // Get org and check permissions
  const org = await db.prepare(`
    SELECT o.id, o.owner_id, m.role FROM organizations o
    JOIN org_members m ON m.org_id = o.id AND m.user_id = ?
    WHERE o.slug = ? COLLATE NOCASE LIMIT 1
  `).bind(session.user.id, slug).first<{ id: string; owner_id: string; role: string }>();
  if (!org) throw error(404, 'Organization not found');

  // Can't remove the owner
  if (userId === org.owner_id) {
    throw error(400, 'Cannot remove the organization owner');
  }

  // Users can remove themselves, or the owner can remove others.
  const isSelf = userId === session.user.id;
  const canManageMembers = org.role === 'owner';

  if (!isSelf && !canManageMembers) {
    throw error(403, 'Only the organization owner can remove members');
  }

  const [result] = await db.batch([
    db.prepare(`
      DELETE FROM org_members WHERE org_id = ? AND user_id = ?
      AND (user_id = ? OR EXISTS (
        SELECT 1 FROM org_members WHERE org_id = ? AND user_id = ? AND role = 'owner'
      ))
    `).bind(org.id, userId, session.user.id, org.id, session.user.id),
    retireInvitations(db, org.id, userId),
  ]);

  if (result.meta.changes === 0) {
    throw error(404, 'Member not found');
  }

  await touchOrganizationUpdatedAt(db, org.id);

  await invalidateCache(getOrgPageSnapshotCacheKey(slug));

  return json({
    success: true,
    message: 'Member removed successfully',
  });
};
