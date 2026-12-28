import type { PageServerLoad } from './$types';
import { getCliAuthSession } from '$lib/server/auth/cli';

export const load: PageServerLoad = async ({ url, platform, locals }) => {
  const session = await locals.auth?.();
  const sessionId = url.searchParams.get('session');
  const db = platform?.env?.DB;
  const info = sessionId && db ? await getCliAuthSession(db, sessionId) : null;
  const user = session?.user;

  return {
    user: user ? { id: user.id, name: user.name, email: user.email, image: user.image } : null,
    cliSession: info?.status === 'pending' ? {
      sessionId: info.id,
      scopes: info.scopes,
      remainingMs: Math.max(0, info.expiresAt - Date.now()),
    } : null,
    processed: Boolean(info && info.status !== 'pending'),
  };
};
