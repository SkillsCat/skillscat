import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  authorizeCliSession,
  createCliAuthSession,
  exchangeCliAuthCode,
} from '../src/lib/server/auth/cli';
import { load } from '../src/routes/registry/auth/login/+page.server';
import { POST as init } from '../src/routes/registry/auth/init/+server';
import { POST as authorize } from '../src/routes/registry/auth/authorize/+server';
import { POST as token } from '../src/routes/registry/auth/token/+server';
import { createMigratedDb } from './helpers/migrated-db';

let fixture: ReturnType<typeof createMigratedDb>;
const callback = 'http://localhost:9876/callback';
const state = 'a'.repeat(32);

beforeEach(() => {
  fixture = createMigratedDb();
  fixture.sqlite.exec(`
    INSERT INTO user(id, name, email, email_verified, created_at, updated_at)
    VALUES ('local', 'Test', 'test@example.com', 1, 0, 0);
  `);
});

afterEach(() => {
  fixture.sqlite.close();
  vi.restoreAllMocks();
});

function event(body: unknown) {
  return {
    request: new Request('https://skills.cat/registry/auth/', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }),
    platform: { env: { DB: fixture.db } },
    locals: { auth: async () => ({ user: { id: 'local' } }) },
  } as never;
}

async function pending() {
  const result = await createCliAuthSession(fixture.db, callback, state);
  if (!result.success) throw new Error('Expected a pending session');
  return result.session.session_id;
}

async function approved() {
  const id = await pending();
  const result = await authorizeCliSession(fixture.db, id, 'local', 'approve');
  if (!result.success) throw new Error('Expected approval');
  const url = new URL(result.redirectUrl);
  expect(url.searchParams.get('state')).toBe(state);
  const code = url.searchParams.get('code');
  if (!code) throw new Error('Expected an authorization code');
  return { id, code };
}

function counts() {
  return fixture.sqlite.prepare(`
    SELECT (SELECT COUNT(*) FROM api_tokens) AS access,
           (SELECT COUNT(*) FROM refresh_tokens) AS refresh,
           (SELECT status FROM cli_auth_sessions LIMIT 1) AS status
  `).get();
}

describe('CLI login lifecycle', () => {
  it('only exposes the current decision, account display and lifetime to the browser', async () => {
    const id = await pending();
    const url = new URL('https://skills.cat/registry/auth/login');
    url.searchParams.set('session', id);
    const loadPage = () => load({
      url, platform: { env: { DB: fixture.db } },
      locals: { auth: async () => ({ user: { id: 'local', name: 'Test', email: 'test@example.com' } }) },
    } as never);
    expect(await loadPage()).toEqual({
      user: { id: 'local', name: 'Test', email: 'test@example.com' },
      cliSession: { sessionId: id, scopes: ['read', 'write', 'publish'], remainingMs: expect.any(Number) },
      processed: false,
    });
    await authorizeCliSession(fixture.db, id, 'local', 'deny');
    expect(await loadPage()).toMatchObject({ cliSession: null, processed: true });
    url.searchParams.delete('session');
    expect(await loadPage()).toMatchObject({ cliSession: null, processed: false });
  });

  it('leaves pending sessions unchanged if the user signs out before submitting', async () => {
    const id = await pending();
    const request = new Request('https://skills.cat/registry/auth/authorize', {
      method: 'POST', body: JSON.stringify({ session_id: id, action: 'approve' }),
    });
    await expect(authorize({
      request, locals: { auth: async () => null }, platform: { env: { DB: fixture.db } },
    } as never)).rejects.toMatchObject({ status: 401 });
    expect(counts()).toEqual({ access: 0, refresh: 0, status: 'pending' });
  });

  it.each(['approve', 'deny'])('keeps %s pending if the account changed after opening the page', async action => {
    const id = await pending();
    const result = await authorize(event({ session_id: id, action, expected_user_id: 'previous' }));
    expect(result.status).toBe(409);
    expect(await result.json()).toEqual({ error: expect.any(String) });
    expect(counts()).toEqual({ access: 0, refresh: 0, status: 'pending' });

    // Only a new decision, made after reviewing the current account, may proceed.
    const confirmed = await authorize(event({ session_id: id, action, expected_user_id: 'local' }));
    expect(confirmed.status).toBe(200);
    expect(counts()).toEqual({ access: 0, refresh: 0, status: action === 'approve' ? 'authorized' : 'denied' });
  });

  it.each([undefined, '', null, ['local'], 42])('rejects a missing or invalid expected account (%j)', async value => {
    const id = await pending();
    const result = await authorize(event({ session_id: id, action: 'approve', expected_user_id: value }));
    expect(result.status).toBe(400);
    expect(counts()).toEqual({ access: 0, refresh: 0, status: 'pending' });
  });

  it('keeps the first decision when two open tabs submit together', async () => {
    const id = await pending();
    const [first, second] = await Promise.all([
      authorizeCliSession(fixture.db, id, 'local', 'deny'),
      authorizeCliSession(fixture.db, id, 'local', 'approve'),
    ]);
    expect(first.success).toBe(true);
    if (first.success) expect(new URL(first.redirectUrl).searchParams.get('error')).toBe('access_denied');
    expect(second.success).toBe(false);
    expect(counts()).toEqual({ access: 0, refresh: 0, status: 'denied' });
  });

  it('issues one matching token pair for concurrent submissions from the same CLI', async () => {
    const { id, code } = await approved();
    const results = await Promise.all([1, 2].map(() => exchangeCliAuthCode(fixture.db, code, id)));
    expect(results.filter(r => r.success)).toHaveLength(1);
    expect(counts()).toEqual({ access: 1, refresh: 1, status: 'used' });
    const pair = fixture.sqlite.prepare(`
      SELECT a.user_id AS account, r.user_id AS owner FROM api_tokens a
      INNER JOIN refresh_tokens r ON r.access_token_id = a.id
    `).get();
    expect(pair).toEqual({ account: 'local', owner: 'local' });
  });

  it('rolls back both tokens and keeps authorization usable on a storage failure', async () => {
    const { id, code } = await approved();
    fixture.sqlite.exec(`
      CREATE TEMP TRIGGER unavailable BEFORE INSERT ON refresh_tokens
      BEGIN SELECT RAISE(ABORT, 'unavailable'); END;
    `);
    await expect(exchangeCliAuthCode(fixture.db, code, id)).rejects.toThrow('unavailable');
    expect(counts()).toEqual({ access: 0, refresh: 0, status: 'authorized' });
    fixture.sqlite.exec('DROP TRIGGER unavailable');
    expect((await exchangeCliAuthCode(fixture.db, code, id)).success).toBe(true);
    expect(counts()).toEqual({ access: 1, refresh: 1, status: 'used' });
  });

  it('stops accepting decisions and codes at the session deadline', async () => {
    const id = await pending();
    const accepted = await approved();
    const end = Date.now();
    fixture.sqlite.prepare('UPDATE cli_auth_sessions SET expires_at = ?').run(end);
    vi.spyOn(Date, 'now').mockReturnValue(end);
    expect((await authorizeCliSession(fixture.db, id, 'local', 'approve')).success).toBe(false);
    expect((await exchangeCliAuthCode(fixture.db, accepted.code, accepted.id)).success).toBe(false);
  });

  it('returns an actionable client error for a processed session without a second callback', async () => {
    const { id } = await approved();
    const result = await authorize(event({ session_id: id, action: 'deny', expected_user_id: 'local' }));
    expect(result.status).toBe(400);
    expect(await result.json()).toEqual({ error: expect.any(String) });
  });

  it('returns a client error for an incomplete init request', async () => {
    const result = await init(event({ callback_url: callback, state: 'short' }));
    expect(result.status).toBe(400);
    expect(await result.json()).toEqual({ error: expect.any(String) });
  });

  it.each([['init', init], ['authorize', authorize], ['token', token]] as const)(
    'rejects an empty JSON value on %s as a client error', async (_, handler) => {
      await expect(handler(event(null))).rejects.toMatchObject({ status: 400 });
    }
  );
});
