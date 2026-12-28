import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getAuthContext, requireScope } from '$lib/server/auth/middleware';
import {
  canManageSkill,
  grantSkillPermission,
  revokeSkillPermission,
  listSkillPermissions,
} from '$lib/server/auth/permissions';

async function readJsonObject(request: Request): Promise<Record<string, unknown>> {
  let value: unknown;
  try {
    value = await request.json();
  } catch {
    throw error(400, 'Invalid JSON body');
  }

  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw error(400, 'JSON body must be an object');
  }

  return value as Record<string, unknown>;
}

function readGrantee({ email, userId }: Record<string, unknown>): { granteeType: 'email' | 'user'; granteeId: string } {
  if ((email === undefined) === (userId === undefined)) throw error(400, 'Provide exactly one of email or userId');
  if (email !== undefined) {
    if (typeof email !== 'string' || email.trim().length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      throw error(400, 'Invalid email address');
    }
    return { granteeType: 'email', granteeId: email.trim().toLowerCase() };
  }
  if (typeof userId !== 'string' || !userId.trim() || userId.length > 256 || /[\x00-\x1f\x7f]/.test(userId)) {
    throw error(400, 'Invalid userId');
  }
  return { granteeType: 'user', granteeId: userId.trim() };
}

/**
 * POST /api/skills/[id]/share - Add a share permission
 */
export const POST: RequestHandler = async ({ locals, platform, request, params }) => {
  const db = platform?.env?.DB;
  if (!db) {
    throw error(500, 'Database not available');
  }

  const auth = await getAuthContext(request, locals, db);
  if (!auth.userId && !auth.orgId) {
    throw error(401, 'Authentication required');
  }
  requireScope(auth, 'write');

  const { id: skillId } = params;
  if (!skillId) {
    throw error(400, 'Skill ID is required');
  }

  // Only skill managers can change access or list recipients.
  const canManage = await canManageSkill(skillId, {
    userId: auth.userId,
    orgId: auth.orgId,
  }, db);
  if (!canManage) {
    throw error(403, 'You do not have permission to share this skill');
  }

  const body = await readJsonObject(request);
  const { granteeType, granteeId } = readGrantee(body);
  const { permission = 'read', expiresInDays } = body;
  if (permission !== 'read' && permission !== 'write') throw error(400, 'permission must be read or write');
  if (expiresInDays !== undefined && (typeof expiresInDays !== 'number'
    || !Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > 365)) {
    throw error(400, 'expiresInDays must be an integer between 1 and 365');
  }

  const permissionId = await grantSkillPermission(
    skillId,
    granteeType,
    granteeId,
    permission,
    auth.principalId!,
    db,
    expiresInDays
  );

  // Best-effort: notify the grantee in-app if they are a registered user.
  // Notification failures must not fail the share itself.
  try {
    const granteeUser = granteeType === 'user'
      ? await db.prepare(`
          SELECT id FROM user WHERE id = ? LIMIT 1
        `).bind(granteeId).first<{ id: string }>()
      : await db.prepare(`
          SELECT id FROM user WHERE email_verified = 1 AND LOWER(email) = ? LIMIT 1
        `).bind(granteeId).first<{ id: string }>();

    // Never notify the sharer about their own share
    if (granteeUser && granteeUser.id !== auth.userId) {
      const skill = await db.prepare(`
        SELECT name, slug, visibility FROM skills WHERE id = ? LIMIT 1
      `).bind(skillId).first<{ name: string; slug: string; visibility: string }>();

      let sharerName = auth.user?.name || auth.user?.email || null;
      if (!sharerName && auth.userId) {
        const sharer = await db.prepare(`
          SELECT name, email FROM user WHERE id = ? LIMIT 1
        `).bind(auth.userId).first<{ name: string | null; email: string | null }>();
        sharerName = sharer?.name || sharer?.email || null;
      }
      if (!sharerName) {
        sharerName = 'Someone';
      }

      const skillName = skill?.name || skillId;
      const expiresAt = expiresInDays === undefined
        ? null
        : Date.now() + expiresInDays * 24 * 60 * 60 * 1000;
      const metadata = JSON.stringify({
        skillId,
        skillSlug: skill?.slug ?? null,
        // This records the original share, not the recipient's current access.
        privateSkill: skill?.visibility === 'private',
        skillName,
        sharerId: auth.principalId,
        sharerName,
        permission,
        expiresAt,
      });

      await db.prepare(`
        INSERT INTO notifications (id, user_id, type, title, message, metadata, read, processed, created_at)
        VALUES (?, ?, 'skill_shared', ?, ?, ?, 0, 0, ?)
      `)
        .bind(
          crypto.randomUUID(),
          granteeUser.id,
          `Skill shared: ${skillName}`,
          `${sharerName} shared "${skillName}" with you with ${permission} access.`,
          metadata,
          Date.now()
        )
        .run();
    }
  } catch (notificationError) {
    console.error('Failed to create skill_shared notification:', notificationError);
  }

  return json({
    success: true,
    permissionId,
    message: `Permission granted to ${granteeId}`,
  });
};

/**
 * GET /api/skills/[id]/share - List share permissions
 */
export const GET: RequestHandler = async ({ locals, platform, request, params }) => {
  const db = platform?.env?.DB;
  if (!db) {
    throw error(500, 'Database not available');
  }

  const auth = await getAuthContext(request, locals, db);
  if (!auth.userId && !auth.orgId) {
    throw error(401, 'Authentication required');
  }
  requireScope(auth, 'read');

  const { id: skillId } = params;
  if (!skillId) {
    throw error(400, 'Skill ID is required');
  }

  // Only skill managers can change access or list recipients.
  const canManage = await canManageSkill(skillId, {
    userId: auth.userId,
    orgId: auth.orgId,
  }, db);
  if (!canManage) {
    throw error(403, 'You do not have permission to view shares for this skill');
  }

  const permissions = await listSkillPermissions(skillId, db);

  return json({
    success: true,
    permissions,
  });
};

/**
 * DELETE /api/skills/[id]/share - Remove a share permission
 */
export const DELETE: RequestHandler = async ({ locals, platform, request, params }) => {
  const db = platform?.env?.DB;
  if (!db) {
    throw error(500, 'Database not available');
  }

  const auth = await getAuthContext(request, locals, db);
  if (!auth.userId && !auth.orgId) {
    throw error(401, 'Authentication required');
  }
  requireScope(auth, 'write');

  const { id: skillId } = params;
  if (!skillId) {
    throw error(400, 'Skill ID is required');
  }

  // Only skill managers can change access or list recipients.
  const canManage = await canManageSkill(skillId, {
    userId: auth.userId,
    orgId: auth.orgId,
  }, db);
  if (!canManage) {
    throw error(403, 'You do not have permission to manage shares for this skill');
  }

  const { granteeType, granteeId } = readGrantee(await readJsonObject(request));
  const revoked = await revokeSkillPermission(skillId, granteeType, granteeId, db);

  if (!revoked) {
    throw error(404, 'Permission not found');
  }

  return json({
    success: true,
    message: `Permission revoked from ${granteeId}`,
  });
};
