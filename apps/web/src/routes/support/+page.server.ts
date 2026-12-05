import { redirect } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { supportActions, supportPrivateHeaders } from '$lib/server/support';

export const load: PageServerLoad = async ({ locals, setHeaders }) => {
  setHeaders(supportPrivateHeaders);
  const session = await locals.auth?.();
  if (session?.user) redirect(302, '/user/feedback');
  return {};
};

// Preserve existing form submissions while the support entry moves into settings.
export const actions = supportActions;
