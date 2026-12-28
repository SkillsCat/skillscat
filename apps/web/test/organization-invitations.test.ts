import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMigratedDb } from './helpers/migrated-db';
import { PENDING_ORG_FILTER, pendingInvitations } from '../src/lib/server/org/invitations';
import { POST, PATCH, DELETE as remove, GET as members } from '../src/routes/api/orgs/[slug]/members/+server';
import { DELETE as revoke } from '../src/routes/api/orgs/[slug]/invitations/[id]/+server';
import { DELETE as dissolve } from '../src/routes/api/orgs/[slug]/+server';
import { load as loadMessages } from '../src/routes/user/messages/+page.server';
import { POST as accept } from '../src/routes/api/notifications/[id]/accept/+server';
import { POST as reject } from '../src/routes/api/notifications/[id]/reject/+server';

vi.mock('../src/lib/server/cache', () => ({ invalidateCache: vi.fn() }));
afterEach(() => { vi.restoreAllMocks(); });

function fixture() {
  const { db, sqlite, queries } = createMigratedDb();
  sqlite.exec(`
    INSERT INTO user (id,name,email,email_verified,created_at,updated_at)
    VALUES ('o','Owner','o@example.org',1,1,1),('s','Second','s@example.org',1,1,1),
      ('m','Member','m@example.org',1,1,1),('new','New','someone@example.org',1,1,1);
    INSERT INTO organizations(id, name, slug, visibility, owner_id)
    VALUES ('a','Alpha','alpha','private','o'),('b','Beta','beta','private','o');
    INSERT INTO org_members (org_id,user_id,role) VALUES
      ('a','o','owner'),('b','o','owner'),('a','s','owner'),('a','m','member');
  `);
  const context = (actor: string, id?: string, body?: unknown, slug = 'alpha') => ({
    locals: { auth: async () => ({ user: { id: actor, name: actor } }) },
    platform: { env: { DB: db } },
    params: { slug, id },
    request: new Request('https://skills.cat/api/orgs/alpha/members', {
      method: 'POST', body: JSON.stringify(body),
    }),
  } as never);
  const issue = async (actor = 'o') => {
    await POST(context(actor, '', { memberId: 'user:new' }));
    return (await pendingInvitations(db, 'a', null)).items[0].id;
  };
  const isMember = () => Boolean(sqlite.prepare("SELECT 1 FROM org_members WHERE org_id = 'a' AND user_id = 'new'").get());
  return { db, sqlite, context, queries, issue, isMember };
}

describe('organization invitation lifecycle', () => {
  it.each(['private', 'public'])('shows the %s roster audience to invitees and preserves legacy invites', async visibility => {
    const { sqlite, context, issue } = fixture();
    try {
      sqlite.prepare("UPDATE organizations SET visibility = ? WHERE id = 'a'").run(visibility);
      const id = await issue();
      const getInvite = async () => (await loadMessages(context('new'))).notifications[0].metadata;
      expect(await getInvite()).toMatchObject({ orgVisibility: visibility, orgName: 'Alpha', inviterName: 'o' });
      sqlite.prepare("UPDATE notifications SET metadata = json_remove(metadata, '$.orgVisibility') WHERE id = ?").run(id);
      expect(await getInvite()).toMatchObject({ orgVisibility: null, orgName: 'Alpha' });
      expect((await accept(context('new', id))).ok).toBe(true);
    } finally {
      sqlite.close();
    }
  });

  it('supports exact IDs without a public author and does not expose an unaccepted address', async () => {
    const { db, sqlite, context, issue, isMember, queries } = fixture();
    try {
      await expect(POST(context('m', '', { memberId: 'user:new' }))).rejects.toMatchObject({ status: 403 });
      for (const payload of [{ memberId: 'new' }, { memberId: 'user:new', githubUsername: 'other' },
        { memberId: 'user:new', role: 'owner' }, { memberId: 'user:../new' }]) {
        await expect(POST(context('o', '', payload))).rejects.toMatchObject({ status: 400 });
      }
      const id = await issue();
      expect(isMember()).toBe(false);
      await expect(issue()).rejects.toMatchObject({ status: 409, body: { code: 'pending_invite' } });
      const list = await pendingInvitations(db, 'a', null);
      expect(list.items).toEqual([{ id, recipient: 'user:new', sentAt: expect.any(Number) }]);
      expect((await pendingInvitations(db, 'b', null)).items).toEqual([]);
      await expect(accept(context('m', id))).rejects.toMatchObject({ status: 403 });
      expect((await accept(context('new', id))).ok).toBe(true);
      expect(isMember()).toBe(true);
      await expect(issue()).rejects.toMatchObject({ status: 409, body: { code: 'already_member' } });
      expect((await pendingInvitations(db, 'a', null)).items).toHaveLength(0);
      await expect(revoke(context('o', id))).rejects.toMatchObject({ status: 404 });
      const response = await members(context('new'));
      expect(JSON.stringify(await response.json())).not.toContain('@example.org');
      expect(queries.at(-1)?.sql).not.toContain('u.email');
      expect(isMember()).toBe(true);
    } finally { sqlite.close(); }
  });

  it('keeps revocation scoped to owners of this team and permits an explicit fresh invitation', async () => {
    const { sqlite, context, issue, isMember } = fixture();
    try {
      const id = await issue();
      for (const actor of ['new', 'm']) {
        await expect(revoke(context(actor, id))).rejects.toMatchObject({ status: 404 });
      }
      await expect(revoke(context('o', id, undefined, 'beta'))).rejects.toMatchObject({ status: 404 });
      expect((await revoke(context('s', id))).status).toBe(200);
      await expect(accept(context('new', id))).rejects.toMatchObject({ status: 400 });
      await expect(reject(context('new', id))).rejects.toMatchObject({ status: 400 });
      const fresh = await issue();
      expect(fresh).not.toBe(id);
      await reject(context('new', fresh));
      expect(isMember()).toBe(false);
    } finally { sqlite.close(); }
  });

  it.each(['demote', 'remove', 'dissolve'])('permanently retires invitations on %s', async change => {
    const { db, sqlite, context, issue, isMember } = fixture();
    try {
      const id = await issue('s');
      if (change === 'demote') {
        await PATCH(context('o', '', { userId: 's', role: 'member' }));
        await PATCH(context('o', '', { userId: 's', role: 'owner' }));
      } else if (change === 'remove') {
        await remove(context('o', '', { userId: 's' }));
      } else {
        await dissolve(context('o'));
      }
      expect((await pendingInvitations(db, 'a', null)).items).toEqual([]);
      await expect(accept(context('new', id))).rejects.toMatchObject({ status: 400 });
      expect(isMember()).toBe(false);
    } finally { sqlite.close(); }
  });

  it.each(['demotion', 'join'])('reports the current invitation state after a concurrent %s', async change => {
    const { db, sqlite, context } = fixture();
    try {
      const prepare = db.prepare.bind(db);
      vi.spyOn(db, 'prepare').mockImplementation(sql => {
        // Another owner changed the roster after lookup, before the guarded insert.
        if (sql.includes('INSERT INTO notifications')) {
          if (change === 'demotion') sqlite.exec("UPDATE org_members SET role='member' WHERE org_id='a' AND user_id='s'");
          else sqlite.exec("INSERT INTO org_members (org_id,user_id,role) VALUES ('a','new','member')");
        }
        return prepare(sql);
      });

      await expect(POST(context('s', '', { memberId: 'user:new' }))).rejects.toMatchObject(
        change === 'demotion' ? { status: 403 } : { status: 409, body: { code: 'already_member' } }
      );
      expect((await pendingInvitations(db, 'a', null)).items).toEqual([]);
    } finally { sqlite.close(); }
  });

  it.each(['revoke', 'demote'])('does not allow a late acceptance racing %s', async change => {
    const { db, sqlite, context, issue, isMember } = fixture();
    try {
      const id = await issue('s');
      const original = db.batch.bind(db);
      vi.spyOn(db, 'batch').mockImplementationOnce(async statements => {
        // Simulate a change between the authorization read and D1 transaction.
        if (change === 'revoke') await revoke(context('o', id));
        else sqlite.exec("UPDATE org_members SET role='member' WHERE org_id='a' AND user_id='s'");
        return original(statements);
      });
      await expect(accept(context('new', id))).rejects.toMatchObject({ status: change === 'revoke' ? 409 : 410 });
      expect(isMember()).toBe(false);
    } finally { sqlite.close(); }
  });

  it('uses the pending index, tolerates malformed legacy rows and paginates identical timestamps', async () => {
    const { db, sqlite, queries } = fixture();
    try {
      const insert = sqlite.prepare(`
        INSERT INTO notifications(id,user_id,type,title,metadata,created_at)
        VALUES (?, 'new', 'org_invite', 'Join', ?, 1)
      `);
      insert.run('invalid', '{');
      for (let i = 0; i < 21; i++) insert.run(String(i), '{"orgId":"a"}');
      const first = await pendingInvitations(db, 'a', null);
      const second = await pendingInvitations(db, 'a', '2');
      expect(first.more).toBe(true);
      expect(second.more).toBe(false);
      expect(new Set([...first.items, ...second.items].map(item => item.id)).size).toBe(21);
      const { sql, params } = queries.at(-1)!;
      expect(sql).toContain(PENDING_ORG_FILTER);
      const plan = sqlite.prepare('EXPLAIN QUERY PLAN ' + sql).all(...params);
      expect(JSON.stringify(plan)).toContain('notifications_pending_org_idx');
      expect(JSON.stringify(plan)).not.toContain('USE TEMP B-TREE');
    } finally { sqlite.close(); }
  });
});
