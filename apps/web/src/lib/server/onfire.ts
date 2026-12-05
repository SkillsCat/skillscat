interface OnFireConfig {
  ONFIRE_PORTAL_ORIGIN?: string;
  ONFIRE_PRODUCT_API_KEY?: string;
  ONFIRE_SUPPORT_TYPE_ID?: string;
}

export function getOnFireOrigin(env?: OnFireConfig): string | null {
  if (!env?.ONFIRE_PRODUCT_API_KEY?.trim() || !env.ONFIRE_PORTAL_ORIGIN?.trim()) return null;
  try {
    const url = new URL(env.ONFIRE_PORTAL_ORIGIN.trim());
    return url.protocol === 'https:' && !url.username && !url.password &&
      url.pathname === '/' && !url.search && !url.hash ? url.origin : null;
  } catch {
    return null;
  }
}

async function issueCustomerToken(env: OnFireConfig, userId: string) {
  const origin = getOnFireOrigin(env);
  const apiKey = env.ONFIRE_PRODUCT_API_KEY?.trim();
  if (!origin || !apiKey) return null;
  try {
    const response = await fetch(new URL('/api/toc/tokens', origin), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKey, externalId: userId }),
      redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      return null;
    }
    const payload = await response.json() as { ok?: boolean; data?: { productId?: unknown; token?: unknown } };
    const data = payload.data;
    if (!payload.ok || typeof data?.productId !== 'string' || !data.productId ||
      typeof data.token !== 'string' || !data.token) return null;
    return { origin, productId: data.productId, token: data.token };
  } catch {
    return null;
  }
}

export async function openSupportPortal(env: OnFireConfig, userId: string): Promise<string | null> {
  const session = await issueCustomerToken(env, userId);
  if (!session) return null;
  const portal = new URL('/', session.origin);
  portal.searchParams.set('productId', session.productId);
  portal.hash = new URLSearchParams({ token: session.token }).toString();
  return portal.href;
}

export function isSupportFormEnabled(env?: OnFireConfig): boolean {
  return Boolean(getOnFireOrigin(env) && env?.ONFIRE_SUPPORT_TYPE_ID?.trim());
}

export type SupportResult =
  | { ok: true; ticketNumber: number }
  | { ok: false; reason: 'unavailable' | 'rejected' | 'uncertain' };

/** A dedicated OnFire type uses its standard subject/content fields, with no custom fields. */
export async function submitSupportTicket(
  env: OnFireConfig,
  userId: string,
  input: { subject: string; content: string; locale: string; turnstileToken?: string },
): Promise<SupportResult> {
  if (!isSupportFormEnabled(env)) return { ok: false, reason: 'unavailable' };
  const session = await issueCustomerToken(env, userId);
  if (!session) return { ok: false, reason: 'unavailable' };
  const language = input.locale === 'zh-CN' ? 'zh' : input.locale;
  const headers = { Authorization: `Bearer ${session.token}`, 'Content-Type': 'application/json' };
  const ticketTypeId = env.ONFIRE_SUPPORT_TYPE_ID!.trim();
  let templateVersionId: string;
  try {
    const url = new URL(`/api/toc/ticket-types/${encodeURIComponent(ticketTypeId)}/form`, session.origin);
    url.searchParams.set('lang', language);
    const response = await fetch(url, {
      headers, redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      return { ok: false, reason: 'unavailable' };
    }
    const payload = await response.json() as {
      ok?: boolean; data?: { ticketTypeId?: unknown; templateVersionId?: unknown; formSchema?: { fields?: unknown } };
    };
    const data = payload.data;
    // Fail closed if operators change this dedicated type to require a different form.
    if (!payload.ok || data?.ticketTypeId !== ticketTypeId ||
      typeof data.templateVersionId !== 'string' || !data.templateVersionId ||
      !Array.isArray(data.formSchema?.fields) || data.formSchema.fields.length !== 0) {
      return { ok: false, reason: 'unavailable' };
    }
    templateVersionId = data.templateVersionId;
  } catch {
    return { ok: false, reason: 'unavailable' };
  }
  try {
    const url = new URL('/api/toc/tickets', session.origin);
    url.searchParams.set('lang', language);
    const response = await fetch(url, {
      method: 'POST', headers, redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(15000),
      body: JSON.stringify({
        ticketTypeId, templateVersionId, subject: input.subject, content: input.content,
        turnstileToken: input.turnstileToken,
      }),
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      return { ok: false, reason: response.status >= 500 ? 'uncertain' : 'rejected' };
    }
    const payload = await response.json() as { ok?: boolean; data?: { ticketNumber?: unknown } };
    const number = payload.data?.ticketNumber;
    if (!payload.ok || typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1) {
      return { ok: false, reason: 'uncertain' };
    }
    return { ok: true, ticketNumber: number };
  } catch {
    // Never retry a write automatically: OnFire may already have created the ticket.
    return { ok: false, reason: 'uncertain' };
  }
}
