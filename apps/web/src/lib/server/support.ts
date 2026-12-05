import { fail, redirect } from '@sveltejs/kit';
import type { Actions } from '@sveltejs/kit';
import { getOnFireOrigin, isSupportFormEnabled, openSupportPortal, submitSupportTicket } from '$lib/server/onfire';
import { checkDurableRateLimit, checkRateLimit } from '$lib/server/security/ratelimit';

export const supportPrivateHeaders = { 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' };

export function getSupportSettings(env: App.Platform['env'] | undefined) {
  const turnstileSiteKey = env?.ONFIRE_TURNSTILE_SITE_KEY?.trim() || null;
  return {
    portalEnabled: Boolean(getOnFireOrigin(env)),
    supportEnabled: isSupportFormEnabled(env),
    turnstileSiteKey,
  };
}

async function allowSupportAction(env: App.Platform['env'], userId: string): Promise<boolean> {
  const config = { limit: 5, windowSeconds: 60, prefix: 'support' };
  if (env.STATE_DO) return (await checkDurableRateLimit(env.STATE_DO, userId, config)).allowed;
  if (env.KV) return (await checkRateLimit(env.KV, userId, config)).allowed;
  return false;
}

export const supportActions = {
  portal: async ({ platform, locals, setHeaders }) => {
    setHeaders(supportPrivateHeaders);
    const session = await locals.auth?.();
    if (!session?.user) return fail(401, { portalError: true, portalAuthRequired: true });
    if (!getOnFireOrigin(platform?.env)) return fail(503, { portalError: true });
    if (platform?.env && !await allowSupportAction(platform.env, session.user.id)) return fail(429, { portalError: true });
    const portal = platform?.env && await openSupportPortal(platform.env, session.user.id);
    if (!portal) return fail(503, { portalError: true });
    redirect(303, portal);
  },
  submit: async ({ platform, locals, request, setHeaders }) => {
    setHeaders(supportPrivateHeaders);
    const session = await locals.auth?.();
    if (!session?.user) return fail(401, { supportError: 'signIn' as const });
    const env = platform?.env;
    const fields = await request.formData();
    const rawSubject = fields.get('subject');
    const rawContent = fields.get('content');
    const rawToken = fields.get('cf-turnstile-response');
    const subject = typeof rawSubject === 'string' ? rawSubject.replace(/\r\n/g, '\n') : null;
    const content = typeof rawContent === 'string' ? rawContent.replace(/\r\n/g, '\n') : null;
    const values = { subject: subject ?? '', content: content ?? '' };
    if (!env || !isSupportFormEnabled(env)) return fail(503, { supportError: 'unavailable' as const, values });
    if (subject === null || content === null ||
      !subject.trim() || !content.trim() || subject.length > 500 || content.length > 10000) {
      return fail(400, { supportError: 'invalid' as const, values });
    }
    const turnstileSiteKey = env.ONFIRE_TURNSTILE_SITE_KEY?.trim() || '';
    const token = typeof rawToken === 'string' ? rawToken.trim() : '';
    if (turnstileSiteKey && (!token || token.length > 2048)) {
      return fail(400, { supportError: 'captcha' as const, values });
    }
    if (!await allowSupportAction(env, session.user.id)) return fail(429, { supportError: 'rateLimit' as const, values });
    const result = await submitSupportTicket(env, session.user.id, {
      subject: subject.trim(), content: content.trim(), locale: locals.locale,
      turnstileToken: token || undefined,
    });
    if (!result.ok) return fail(result.reason === 'rejected' ? 400 : 503, { supportError: result.reason, values });
    return { ticketNumber: result.ticketNumber };
  },
} satisfies Actions;
