import { describe, expect, it } from 'vitest';
import { createMigratedDb } from './helpers/migrated-db';
import { createApiToken, listOrgTokens, revokeOrgApiToken, validateApiToken } from '../src/lib/server/auth/api';
import { GET, POST } from '../src/routes/api/tokens/+server';
import { DELETE } from '../src/routes/api/tokens/[id]/+server';
import { GET as orgList, POST as orgPost } from '../src/routes/api/orgs/[slug]/tokens/+server';
import { DELETE as orgRevoke } from '../src/routes/api/orgs/[slug]/tokens/[id]/+server';
import { load } from '../src/routes/user/tokens/+page.server';

function setup() {
  const { db, sqlite } = createMigratedDb();
  sqlite.exec(`
    INSERT INTO user (id,name,email,email_verified,created_at,updated_at)
    VALUES ('o','Owner','o@example.org',1,1,1),('m','Member','m@example.org',1,1,1);
    INSERT INTO organizations(id, name, slug, visibility, owner_id)
    VALUES ('a','Alpha','alpha','private','o'), ('b','Beta','beta','private','o');
    INSERT INTO org_members(org_id,user_id,role)
    VALUES ('a','o','owner'),('a','m','member'),('b','o','owner');
  `);
  const event = (actor = 'o', body: unknown = {}, id?: string, slug = 'alpha') => ({
    locals: { auth: async () => ({ user: { id: actor } }) },
    platform: { env: { DB: db } },
    params: { slug, id },
    request: new Request('https://skills.cat/api/tokens', {
      method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
  } as never);
  return { db, sqlite, event };
}

describe('credential settings with migrated data', () => {
  it.each(['malformed', { name: '   ' }, { name: 'x', scopes: [] }, { name: 'x', scopes: ['invalid'] },
    { name: 'x', expiresInDays: null }, { name: 'x', expiresInDays: 0 }, { name: 'x', expiresInDays: 366 },
    { name: 'x', expiresInDays: 1.3 }, { name: 'x', requestId: 'oops' },
  ])('rejects invalid inputs on both endpoints %#', async (body) => {
    const { sqlite, event } = setup();
    for (const post of [POST, orgPost]) {
      await expect(post(event('o', body))).rejects.toMatchObject({ status: 400 });
    }
    expect(sqlite.prepare('SELECT id FROM api_tokens LIMIT 1').get()).toBeUndefined();
    sqlite.close();
  });

  it('issues once per principal even if a response is lost and never returns secrets in lists', async () => {
    const { db, event, sqlite } = setup();
    const body = { name: '  Kit  ', requestId: crypto.randomUUID() };
    const created = await POST(event('o', body));
    expect(created.headers.get('Cache-Control')).toContain('no-store');
    const { token, tokenId, metadata } = await created.json();
    expect(metadata).toMatchObject({ id: tokenId, name: 'Kit', scopes: ['read'], expiresAt: null });
    expect((await validateApiToken(token, db, { updateLastUsedAt: false }))?.userId).toBe('o');
    await expect(POST(event('o', body))).rejects.toMatchObject({ status: 409 });
    expect((await GET(event())).status).toBe(200);
    const data = await (await GET(event())).json();
    expect(data.tokens).toEqual([metadata]);
    expect(JSON.stringify(data).includes(token)).toBe(false);
    expect((await (await GET(event('m'))).json()).tokens).toEqual([]);
    await expect(DELETE(event('m', {}, tokenId))).rejects.toMatchObject({ status: 404 });
    await expect(orgRevoke(event('o', {}, tokenId))).rejects.toMatchObject({ status: 404 });
    expect((await orgPost(event('o', body))).status).toBe(200);
    expect((await DELETE(event('o', {}, tokenId))).status).toBe(200);
    expect(await validateApiToken(token, db)).toBeNull();
    await expect(POST(event('o', body))).rejects.toMatchObject({ status: 409 });
    sqlite.close();
  });

  it('enforces scope, expiry, owner and organization boundaries at write time', async () => {
    const { db, event, sqlite } = setup();
    const body = { name: 'Builder', requestId: crypto.randomUUID(), scopes: ['read', 'publish', 'read'], expiresInDays: 90 };
    for (const call of [orgList, orgPost, orgRevoke]) {
      await expect(call(event('m', body, 'x'))).rejects.toMatchObject({ status: 403 });
    }
    const { token, tokenId, metadata } = await (await orgPost(event('o', body))).json();
    await expect(orgPost(event('o', body))).rejects.toMatchObject({ status: 409 });
    expect(metadata.expiresAt - metadata.createdAt).toBe(90 * 86_400_000);
    expect(metadata.scopes).toEqual(['read', 'publish']);
    expect((await (await orgList(event())).json()).tokens).toEqual([metadata]);
    expect((await (await GET(event())).json()).tokens).toEqual([]);
    await expect(DELETE(event('o', {}, tokenId))).rejects.toMatchObject({ status: 404 });
    await expect(orgRevoke(event('o', {}, tokenId, 'beta'))).rejects.toMatchObject({ status: 404 });
    expect((await validateApiToken(token, db))?.orgId).toBe('a');
    sqlite.exec("UPDATE org_members SET role = 'member' WHERE org_id = 'a' AND user_id = 'o'");
    expect(await listOrgTokens('a', 'o', db)).toEqual([]);
    expect(await createApiToken({ actorId: 'o', orgId: 'a', name: 'Stale owner', scopes: ['read'] }, db)).toBeNull();
    expect(await revokeOrgApiToken(tokenId, 'a', 'o', db)).toBe(false);
    sqlite.exec("UPDATE org_members SET role = 'owner' WHERE org_id = 'a' AND user_id = 'o'");
    expect((await orgRevoke(event('o', {}, tokenId))).status).toBe(200);
    expect(await validateApiToken(token, db)).toBeNull();
    sqlite.close();
  });

  it('limits validation reuse to one request, even when revocation happens elsewhere', async () => {
    const { db, event, sqlite } = setup();
    const { token } = await (await POST(event('o', { name: 'Read' }))).json();
    const request = new Request('https://skills.cat/api/favorites');
    expect((await validateApiToken(token, db, { updateLastUsedAt: false, request }))?.userId).toBe('o');
    sqlite.exec('UPDATE api_tokens SET revoked_at = 1');
    expect(await validateApiToken(token, db)).toBeNull();
    expect(await validateApiToken(token, db, { request: request.clone() })).toBeNull();
    sqlite.close();
  });

  it('loads legacy token rows with invalid scopes without breaking the settings page', async () => {
    const { db, event, sqlite } = setup();
    const { token } = await (await POST(event('o', { name: 'Legacy' }))).json();
    sqlite.exec("UPDATE api_tokens SET scopes = '{bad'");
    expect(await validateApiToken(token, db)).toBeNull();
    expect(await load(event())).toMatchObject({ tokens: [{ name: 'Legacy', scopes: [] }] });
    sqlite.close();
  });
});
