import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openSupportPortal, submitSupportTicket } from '../src/lib/server/onfire';
import { load as userLayoutLoad } from '../src/routes/user/+layout.server';
import { actions, load } from '../src/routes/user/feedback/+page.server';
import { load as publicSupportLoad } from '../src/routes/support/+page.server';

vi.mock('../src/lib/server/security/ratelimit', () => ({
  checkRateLimit: vi.fn(async () => ({ allowed: true })),
  checkDurableRateLimit: vi.fn(async () => ({ allowed: true })),
}));
import { checkRateLimit } from '../src/lib/server/security/ratelimit';

const env = { ONFIRE_PORTAL_ORIGIN: 'https://support.example.test', ONFIRE_PRODUCT_API_KEY: 'test-product-key', ONFIRE_SUPPORT_TYPE_ID: 'support-type', KV: {} };
const event = (config: object, user: string | null, setHeaders = vi.fn(), fields = { subject: 'Help', content: 'Something broke' }) => ({
  request: new Request('https://skillscat.test/user/feedback?/submit', { method: 'POST', body: new URLSearchParams(fields) }),
  platform: { env: config }, locals: { locale: 'zh-CN', auth: async () => user ? { user: { id: user } } : null }, setHeaders,
}) as never;

beforeEach(() => vi.mocked(checkRateLimit).mockResolvedValue({ allowed: true } as never));
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe('OnFire support', () => {
  it('works without a configured product and keeps anonymous visitors on the public support page', async () => {
    const outbound = vi.fn(); vi.stubGlobal('fetch',outbound);
    const headers = vi.fn();
    expect(await publicSupportLoad(event({},null,headers))).toEqual({});
    await expect(userLayoutLoad({
      locals: { auth: async () => null },
      url: new URL('https://skillscat.test/user/feedback'),
      setHeaders: headers,
    } as never)).rejects.toMatchObject({ status: 302, location: '/support' });
    await expect(userLayoutLoad({
      locals: { auth: async () => null },
      url: new URL('https://skillscat.test/user/skills'),
      setHeaders: headers,
    } as never)).rejects.toMatchObject({ status: 302, location: '/' });
    await expect(load(event(env, null))).rejects.toMatchObject({ status: 302, location: '/support' });
    await expect(publicSupportLoad(event(env, 'user-42'))).rejects.toMatchObject({ status: 302, location: '/user/feedback' });
    expect(await load(event({}, 'user-42'))).toEqual({ portalEnabled: false, supportEnabled: false, turnstileSiteKey: null });
    expect(headers).toHaveBeenCalledWith({ 'Cache-Control':'private, no-store', 'Referrer-Policy':'no-referrer' });
    expect(await actions.portal(event(env,null))).toMatchObject({status:401});
    expect(await actions.portal(event({},'user-42'))).toMatchObject({status:503});
    expect(outbound).not.toHaveBeenCalled();
  });
  it('exchanges a signed-in SkillsCat id for an OnFire customer session via a server-side request', async () => {
    const outbound = vi.fn(async () => Response.json({ ok:true, data:{productId:'skills',token:'signed-test-ticket'} }));
    vi.stubGlobal('fetch',outbound);
    const headers = vi.fn();
    await expect(actions.portal(event(env,'user-42',headers))).rejects.toMatchObject({
      status:303, location:'https://support.example.test/?productId=skills#token=signed-test-ticket',
    });
    expect(headers).toHaveBeenCalledWith({ 'Cache-Control':'private, no-store', 'Referrer-Policy':'no-referrer' });
    expect(outbound).toHaveBeenCalledWith(new URL('/api/toc/tokens',env.ONFIRE_PORTAL_ORIGIN), expect.objectContaining({
      method:'POST', redirect:'error', body:JSON.stringify({apiKey:env.ONFIRE_PRODUCT_API_KEY,externalId:'user-42'}),
    }));
  });
  it('handles a rejected product key, malformed response and invalid target without leaking credentials', async () => {
    const outbound = vi.fn().mockResolvedValueOnce(new Response(null,{status:403})).mockResolvedValueOnce(Response.json({ok:true,data:{}}));
    vi.stubGlobal('fetch',outbound);
    expect(await openSupportPortal(env,'uid')).toBeNull();
    expect(await openSupportPortal(env,'uid')).toBeNull();
    expect(await openSupportPortal({...env, ONFIRE_PORTAL_ORIGIN:'http://support.example.test'},'uid')).toBeNull();
    expect(outbound).toHaveBeenCalledTimes(2);
  });
});


function mockIntake(final: Response | Error = Response.json({ ok: true, data: { ticketNumber: 42 } }), fields: unknown[] = []) {
  const outbound = vi.fn()
    .mockResolvedValueOnce(Response.json({ ok: true, data: { productId: 'skills', token: 'customer-token' } }))
    .mockResolvedValueOnce(Response.json({ ok: true, data: {
      ticketTypeId: 'support-type', templateVersionId: 'version-2', formSchema: { version: '1.0', fields },
    } }));
  if (final instanceof Error) outbound.mockRejectedValueOnce(final);
  else outbound.mockResolvedValueOnce(final);
  vi.stubGlobal('fetch', outbound);
  return outbound;
}

describe('embedded support form', () => {
  it('never contacts OnFire while viewing a configured page', async () => {
    const outbound = vi.fn(); vi.stubGlobal('fetch', outbound);
    expect(await load(event(env, 'user-42'))).toMatchObject({ supportEnabled: true });
    expect(outbound).not.toHaveBeenCalled();
  });
  it('rejects anonymous, disabled, invalid, captcha-free and rate-limited submissions before contacting OnFire', async () => {
    const outbound = vi.fn(); vi.stubGlobal('fetch', outbound);
    expect(await actions.submit(event(env, null))).toMatchObject({ status: 401 });
    expect(await actions.submit(event({}, 'user-42'))).toMatchObject({ status: 503 });
    expect(await actions.submit(event(env, 'user-42', vi.fn(), { subject: ' ', content: 'x' }))).toMatchObject({ status: 400 });
    expect(await actions.submit(event(env, 'user-42', vi.fn(), { subject: 'a'.repeat(501), content: 'x' }))).toMatchObject({ status: 400 });
    expect(await actions.submit(event({ ...env, ONFIRE_TURNSTILE_SITE_KEY: 'site-key' }, 'user-42'))).toMatchObject({ status: 400, data: { supportError: 'captcha' } });
    vi.mocked(checkRateLimit).mockResolvedValue({ allowed: false } as never);
    expect(await actions.submit(event(env, 'user-42'))).toMatchObject({ status: 429 });
    expect(outbound).not.toHaveBeenCalled();
  });
  it('takes identity and ticket type from the server, sends current template and returns only a ticket number', async () => {
    const outbound = mockIntake();
    const headers = vi.fn();
    expect(await actions.submit(event(env, 'user-42', headers))).toEqual({ ticketNumber: 42 });
    expect(headers).toHaveBeenCalledWith({ 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' });
    expect(JSON.parse(outbound.mock.calls[0][1].body)).toEqual({ apiKey: 'test-product-key', externalId: 'user-42' });
    const [url, options] = outbound.mock.calls[2];
    expect(url.href).toBe('https://support.example.test/api/toc/tickets?lang=zh');
    expect(options.headers.Authorization).toBe('Bearer customer-token');
    expect(options.cache).toBe('no-store');
    expect(options.redirect).toBe('error');
    expect(JSON.parse(options.body)).toEqual({ ticketTypeId: 'support-type', templateVersionId: 'version-2', subject: 'Help', content: 'Something broke' });
  });
  it('forwards a verification token for OnFire validation', async () => {
    const outbound = mockIntake();
    await submitSupportTicket(env, 'u', { subject: 'Help', content: 'Details', locale: 'en', turnstileToken: 'captcha-token' });
    expect(JSON.parse(outbound.mock.calls[2][1].body).turnstileToken).toBe('captcha-token');
  });
  it('stops before writing if the configured form acquires custom fields', async () => {
    const outbound = mockIntake(undefined, [{ key: 'evidence', required: true }]);
    expect(await actions.submit(event(env, 'u'))).toMatchObject({ data: { supportError: 'unavailable' } });
    expect(outbound).toHaveBeenCalledTimes(2);
  });
  it.each([
    new Error('connection lost'),
    new Response(null, { status: 502 }),
    Response.json({ ok: true, data: {} }),
  ])('preserves entered text and never retries an uncertain ticket write', async (response) => {
    const outbound = mockIntake(response);
    expect(await actions.submit(event(env, 'u'))).toMatchObject({ status: 503, data: {
      supportError: 'uncertain', values: { subject: 'Help', content: 'Something broke' },
    } });
    expect(outbound).toHaveBeenCalledTimes(3);
  });
  it('reports rejection as 400 without exposing upstream error details and preserves draft on validation errors', async () => {
    mockIntake(Response.json({ ok: false, error: 'internal-secret' }, { status: 400 }));
    const result = await actions.submit(event(env, 'u'));
    expect(result).toMatchObject({ status: 400, data: { supportError: 'rejected', values: { subject: 'Help', content: 'Something broke' } } });
    expect(JSON.stringify(result)).not.toContain('internal-secret');

    const invalid = await actions.submit(event(env, 'u', vi.fn(), { subject: ' ', content: 'keep draft' }));
    expect(invalid).toMatchObject({ status: 400, data: { supportError: 'invalid', values: { subject: ' ', content: 'keep draft' } } });
  });
});
