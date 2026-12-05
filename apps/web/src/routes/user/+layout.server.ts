import type { LayoutServerLoad } from './$types';
import { redirect } from '@sveltejs/kit';

export const load: LayoutServerLoad = async ({ locals, url }) => {
  const session = await locals.auth?.();
  if (!session?.user) {
    throw redirect(302, url.pathname === '/user/feedback' ? '/support' : '/');
  }

  return {};
};
