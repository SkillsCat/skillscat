import { redirect } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { getSupportSettings, supportActions, supportPrivateHeaders } from '$lib/server/support';

export const load: PageServerLoad = async ({ platform, locals, setHeaders }) => {
  setHeaders(supportPrivateHeaders);
  const session = await locals.auth?.();
  if (!session?.user) redirect(302, '/support');
  return getSupportSettings(platform?.env);
};

export const actions = supportActions;
