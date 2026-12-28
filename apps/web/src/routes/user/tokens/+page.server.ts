import type { PageServerLoad } from './$types';
import { error } from '@sveltejs/kit';
import { listUserTokens } from '$lib/server/auth/api';

export const load: PageServerLoad = async ({ locals, platform }) => {
  const session = await locals.auth?.();
  if (!session?.user) {
    throw error(401, 'Authentication required');
  }

  const db = platform?.env?.DB;
  if (!db) {
    throw error(500, 'Database not available');
  }

  return { tokens: await listUserTokens(session.user.id, db) };
};
