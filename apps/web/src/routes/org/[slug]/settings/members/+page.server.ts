import { MEMBER_AUTHOR_USERNAME_SQL } from '$lib/server/org/members';
import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { pendingInvitations } from '$lib/server/org/invitations';

export const load: PageServerLoad = async ({ locals, platform, parent, url }) => {
  const { settingsOrg, orgRole } = await parent();
  const session = await locals.auth?.();
  if (!session?.user || orgRole !== 'owner') throw error(403, 'Only owners can manage members');
  const db = platform?.env?.DB;
  if (!db) throw error(503, 'Organization settings unavailable');

  const [roster, pending] = await Promise.all([
    db.prepare(`
      SELECT m.user_id AS userId, m.role, m.joined_at AS joinedAt,
        u.name, u.email, u.image, ${MEMBER_AUTHOR_USERNAME_SQL} AS githubUsername
      FROM org_members m
      LEFT JOIN user u ON m.user_id = u.id
      WHERE m.org_id = ?
      ORDER BY m.joined_at, m.user_id
    `).bind(settingsOrg.id).all<{
      userId: string;
      role: string;
      joinedAt: number;
      name: string | null;
      email: string | null;
      image: string | null;
      githubUsername: string | null;
    }>(),
    pendingInvitations(db, settingsOrg.id, url.searchParams.get('invitePage')),
  ]);

  return {
    currentUserId: session.user.id,
    pending,
    members: roster.results.map(member => ({
      ...member,
      role: member.role === 'owner' ? 'owner' as const : 'member' as const,
      name: member.name || member.githubUsername || member.userId,
    })),
  };
};
