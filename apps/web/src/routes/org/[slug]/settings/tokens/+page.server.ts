import type { PageServerLoad } from './$types';
import { error } from '@sveltejs/kit';
import { listOrgTokens } from '$lib/server/auth/api';

export const load: PageServerLoad = async ({ locals, platform, parent }) => {
  const session = await locals.auth?.();
  if (!session?.user) {
    throw error(401, 'Authentication required');
  }

  const db = platform?.env?.DB;
  if (!db) {
    throw error(500, 'Database not available');
  }

  const { settingsOrg } = await parent();
  return { tokens: await listOrgTokens(settingsOrg.id, session.user.id, db) };
};
