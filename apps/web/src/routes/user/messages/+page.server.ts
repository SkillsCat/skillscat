import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';

interface OrgInviteMetadata {
  orgId: string;
  orgSlug: string;
  orgName: string;
  orgVisibility: 'public' | 'private' | null;
  inviterId: string;
  inviterName: string;
  role: 'member';
}

interface SkillShareMetadata {
  skillName: string;
  sharerName: string;
  permission: 'read' | 'write';
  privateSkill: boolean;
}

function parseMetadata(type: string, raw: string | null): OrgInviteMetadata | SkillShareMetadata | null {
  if (!raw) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== 'object') {
    return null;
  }

  const candidate = parsed as Record<string, unknown>;
  if (type === 'skill_shared') {
    const { skillName, sharerName, permission, privateSkill } = candidate;
    if (typeof skillName !== 'string' || typeof sharerName !== 'string'
      || (permission !== 'read' && permission !== 'write')) return null;
    return { skillName, sharerName, permission, privateSkill: privateSkill === true };
  }
  if (type !== 'org_invite') return null;
  const role = candidate.role === 'admin' || candidate.role === 'member' ? 'member' : null;

  if (
    typeof candidate.orgId !== 'string' ||
    typeof candidate.orgSlug !== 'string' ||
    typeof candidate.orgName !== 'string' ||
    typeof candidate.inviterId !== 'string' ||
    typeof candidate.inviterName !== 'string' ||
    role === null
  ) {
    return null;
  }

  return {
    orgId: candidate.orgId,
    orgSlug: candidate.orgSlug,
    orgName: candidate.orgName,
    orgVisibility: candidate.orgVisibility === 'private' || candidate.orgVisibility === 'public'
      ? candidate.orgVisibility
      : null,
    inviterId: candidate.inviterId,
    inviterName: candidate.inviterName,
    role,
  };
}

export const load: PageServerLoad = async ({ locals, platform }) => {
  const session = await locals.auth?.();
  if (!session?.user) {
    throw error(401, 'Authentication required');
  }

  const db = platform?.env?.DB;
  if (!db) {
    throw error(500, 'Database not available');
  }

  const results = await db.prepare(`
    SELECT id, type, title, message, metadata, read, processed, created_at, processed_at
    FROM notifications
    WHERE user_id = ?
    ORDER BY created_at DESC
    LIMIT 50
  `)
    .bind(session.user.id)
    .all<{
      id: string;
      type: string;
      title: string;
      message: string | null;
      metadata: string | null;
      read: number;
      processed: number;
      created_at: number;
      processed_at: number | null;
    }>();

  return {
    notifications: results.results.map((notification) => ({
      id: notification.id,
      type: notification.type,
      title: notification.title,
      message: notification.message,
      metadata: parseMetadata(notification.type, notification.metadata),
      read: Boolean(notification.read),
      processed: Boolean(notification.processed),
      createdAt: notification.created_at,
      processedAt: notification.processed_at,
    })),
  };
};
