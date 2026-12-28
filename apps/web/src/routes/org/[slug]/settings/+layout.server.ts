import type { LayoutServerLoad } from './$types';
import { error, redirect } from '@sveltejs/kit';
import { getOrgVisibilityCopy } from '$lib/i18n/org-visibility';

export const load: LayoutServerLoad = async ({ locals, platform, params }) => {
  const session = await locals.auth?.();
  if (!session?.user) {
    throw redirect(302, '/');
  }

  const db = platform?.env?.DB;
  if (!db) {
    throw error(500, 'Database not available');
  }

  const slug = params.slug?.trim().toLowerCase();
  if (!slug) {
    throw error(400, 'Organization slug is required');
  }

  const membership = await db.prepare(`
    SELECT om.role, o.id, o.slug, o.name, o.visibility, o.owner_id AS ownerId, o.owner_id = om.user_id AS primaryOwner, o.display_name AS displayName, o.avatar_url AS avatarUrl
    FROM org_members om
    INNER JOIN organizations o ON om.org_id = o.id
    WHERE o.slug = ? COLLATE NOCASE AND om.user_id = ?
  `)
    .bind(slug, session.user.id)
    .first<{
      role: string;
      id: string;
      ownerId: string;
      primaryOwner: number;
      slug: string;
      name: string;
      visibility: 'public' | 'private';
      displayName: string | null;
      avatarUrl: string | null;
    }>();

  if (membership?.role !== 'owner') {
    throw error(403, getOrgVisibilityCopy(locals.locale ?? 'en').ownerRequired);
  }

  return {
    orgRole: 'owner' as const,
    settingsOrg: {
      id: membership.id,
      ownerId: membership.ownerId,
      primaryOwner: Boolean(membership.primaryOwner),
      name: membership.name,
      visibility: membership.visibility,
      slug: membership.slug,
      displayName: membership.displayName,
      avatarUrl: membership.avatarUrl,
    },
  };
};
