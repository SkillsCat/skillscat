import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ parent, platform }) => {
  // The parent checks the owner's live membership. Keep the profile in the
  // same SSR response and use the same existence check as the delete route.
  const { settingsOrg } = await parent();
  const db = platform?.env?.DB;
  if (!db) throw error(503, 'Organization settings unavailable');
  const profile = await db.prepare(`
    SELECT o.description, o.github_org_id IS NOT NULL AS connected, o.verified_at IS NOT NULL AS verified,
      EXISTS (SELECT 1 FROM skills s WHERE s.org_id = o.id LIMIT 1) AS hasSkills
    FROM organizations o WHERE o.id = ?
  `).bind(settingsOrg.id).first<{ description: string | null; connected: number; verified: number; hasSkills: number }>();
  if (!profile) throw error(404, 'Organization not found');
  return {
    profile: {
      description: profile.description,
      githubConnected: Boolean(profile.connected),
      verified: Boolean(profile.verified),
      hasSkills: Boolean(profile.hasSkills),
    },
  };
};
