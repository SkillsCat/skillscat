import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMigratedDb } from './helpers/migrated-db';

const mocks = vi.hoisted(() => ({
  deleteSkillArtifactsAndInvalidateCaches: vi.fn(),
  invalidateOpenClawSkillCaches: vi.fn(),
}));

vi.mock('$lib/server/cache', () => ({ invalidateCache: vi.fn() }));

vi.mock('$lib/server/skill/delete', () => ({
  deleteSkillArtifactsAndInvalidateCaches: mocks.deleteSkillArtifactsAndInvalidateCaches,
}));

vi.mock('$lib/server/openclaw/cache', () => ({
  invalidateOpenClawSkillCaches: mocks.invalidateOpenClawSkillCaches,
}));

interface RecordedStatement {
  sql: string;
  bindings: unknown[];
}

function createDb() {
  const runs: RecordedStatement[] = [];
  const personalSkills = [
    {
      id: 'personal-private',
      slug: 'alice/personal-private',
      visibility: 'private',
      source_type: 'upload',
      repo_owner: 'alice',
      repo_name: 'personal-private',
      skill_path: '',
      org_id: null,
    },
    {
      id: 'personal-public',
      slug: 'alice/personal-public',
      visibility: 'public',
      source_type: 'github',
      repo_owner: 'alice',
      repo_name: 'personal-public',
      skill_path: '',
      org_id: null,
    },
  ];
  const organizationSkills = [
    {
      id: 'transferred-private',
      slug: 'transfer/private-skill',
      visibility: 'private',
      source_type: 'upload',
      repo_owner: 'transfer',
      repo_name: 'private-skill',
      skill_path: '',
      org_id: 'org-transfer',
    },
    {
      id: 'deleted-private',
      slug: 'deleted/private-skill',
      visibility: 'private',
      source_type: 'upload',
      repo_owner: 'deleted',
      repo_name: 'private-skill',
      skill_path: '',
      org_id: 'org-delete',
    },
    {
      id: 'detached-public',
      slug: 'deleted/public-skill',
      visibility: 'public',
      source_type: 'upload',
      repo_owner: 'deleted',
      repo_name: 'public-skill',
      skill_path: '',
      org_id: 'org-delete',
    },
  ];

  const db = {
    prepare: vi.fn((sql: string) => ({
      bind: (...bindings: unknown[]) => ({
        first: async () => {
          if (sql.includes('SELECT account_id FROM account')) {
            return { account_id: '123' };
          }
          throw new Error(`Unexpected first query: ${sql}`);
        },
        all: async () => {
          if (sql.includes('FROM skills') && sql.includes('owner_id = ?') && sql.includes('org_id IS NULL')) {
            return { results: personalSkills };
          }
          if (sql.includes('FROM organizations o')) {
            return {
              results: [
                { id: 'org-transfer', slug: 'transfer' },
                { id: 'org-delete', slug: 'deleted' },
              ],
            };
          }
          if (sql.includes('WITH ranked_members')) {
            return { results: [{ org_id: 'org-transfer', user_id: 'replacement-user' }] };
          }
          if (sql.includes('WHERE org_id IN')) {
            return { results: organizationSkills };
          }
          throw new Error(`Unexpected all query: ${sql}`);
        },
        run: async () => {
          runs.push({ sql, bindings });
          return { meta: { changes: 1 } };
        },
      }),
    })),
    batch: vi.fn(async (statements: Array<{ run: () => Promise<unknown> }>) => {
      const results = [];
      for (const statement of statements) {
        results.push(await statement.run());
      }
      return results;
    }),
  };

  return { db, runs };
}

beforeEach(() => {
  mocks.deleteSkillArtifactsAndInvalidateCaches.mockResolvedValue(undefined);
  mocks.invalidateOpenClawSkillCaches.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.clearAllMocks();
});

function confirmAccount(id?: string) {
  return new Request('https://skills.cat/api/account', {
    method: 'DELETE',
    headers: id ? { 'X-SkillsCat-Account-Id': id } : {},
  });
}

function ownershipFixture() {
  const { db, sqlite, queries } = createMigratedDb();
  sqlite.exec(`
    INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES
      ('a','Alice','a@example.test',1,1,1),('b','Bob','b@example.test',1,1,1),
      ('c','Cat','c@example.test',1,1,1);
    INSERT INTO organizations(id,name,slug,owner_id) VALUES
      ('one','One','one','a'),('two','Two','two','a'),('three','Three','three','b');
    INSERT INTO org_members(org_id,user_id,role) VALUES
      ('one','a','owner'),('one','b','member'),('two','a','owner'),
      ('three','b','owner'),('three','a','owner');
    INSERT INTO notifications(id,user_id,type,title,metadata) VALUES
      ('transfer','c','org_invite','Transfer','{"orgId":"one","inviterId":"a"}'),
      ('removed','c','org_invite','Removed','{"orgId":"two"}'),
      ('co-owner','c','org_invite','Co-owner','{"orgId":"three","inviterId":"a"}'),
      ('keep','c','org_invite','Keep','{"orgId":"three","inviterId":"b"}'),
      ('old','c','org_invite','Old','malformed');
  `);
  const perform = async () => {
    const { DELETE } = await import('../src/routes/api/account/+server');
    return DELETE({
      request: confirmAccount('a'),
      locals: { auth: async () => ({ user: { id: 'a' } }) },
      platform: { env: { DB: db } },
    } as never);
  };
  return { sqlite, queries, perform };
}

describe('account deletion organization ownership', () => {
  it('retires invitations on transfer, dissolution and co-owner departure using indexed lookups', async () => {
    const { sqlite, queries, perform } = ownershipFixture();
    expect((await perform()).status).toBe(200);
    expect(sqlite.prepare('SELECT id, owner_id FROM organizations ORDER BY id').all())
      .toEqual([{ id: 'one', owner_id: 'b' }, { id: 'three', owner_id: 'b' }]);
    expect(sqlite.prepare("SELECT role FROM org_members WHERE org_id='one' AND user_id='b'").get())
      .toEqual({ role: 'owner' });
    expect(sqlite.prepare('SELECT id FROM notifications WHERE processed=0 ORDER BY id').all())
      .toEqual([{ id: 'keep' }, { id: 'old' }]);
    expect(sqlite.prepare('SELECT count(*) n FROM notifications WHERE processed=1 AND read=1 AND processed_at IS NOT NULL').get()).toEqual({ n: 3 });
    const writes = queries.filter(({ sql }) => sql.includes('UPDATE notifications'));
    expect(writes).toHaveLength(2);
    for (const { sql, params } of writes) {
      const plan = JSON.stringify(sqlite.prepare('EXPLAIN QUERY PLAN ' + sql).all(...params));
      expect(plan).toContain('notifications_pending_org_idx');
      expect(plan).not.toContain('SCAN notifications');
    }
  });

  it('rolls back the owner change when the matching membership promotion fails', async () => {
    const { sqlite, perform } = ownershipFixture();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    sqlite.exec(`CREATE TRIGGER fail_promotion BEFORE UPDATE OF role ON org_members
      BEGIN SELECT RAISE(ABORT,'local failure'); END;`);
    try {
      await expect(perform()).rejects.toMatchObject({ status: 500 });
      expect(sqlite.prepare("SELECT owner_id FROM organizations WHERE id='one'").get()).toEqual({ owner_id: 'a' });
      expect(sqlite.prepare("SELECT role FROM org_members WHERE org_id='one' AND user_id='b'").get()).toEqual({ role: 'member' });
      expect(sqlite.prepare("SELECT id FROM user WHERE id='a'").get()).toBeTruthy();
    } finally {
      log.mockRestore();
    }
  });

  it('keeps the account and organization when another member joins before dissolution', async () => {
    const { sqlite, perform } = ownershipFixture();
    sqlite.exec(`
      CREATE TRIGGER late_join AFTER UPDATE OF owner_id ON organizations WHEN NEW.id='one'
      BEGIN INSERT INTO org_members (org_id,user_id,role) VALUES ('two','c','member'); END;
    `);
    expect((await perform()).status).toBe(409);
    expect(sqlite.prepare("SELECT id FROM user WHERE id='a'").get()).toBeTruthy();
    expect(sqlite.prepare("SELECT owner_id FROM organizations WHERE id='two'").get()).toEqual({ owner_id: 'a' });
    expect(sqlite.prepare("SELECT user_id FROM org_members WHERE org_id='two' AND user_id='c'").get()).toBeTruthy();
    expect(sqlite.prepare("SELECT processed FROM notifications WHERE id='removed'").get()).toEqual({ processed: 0 });
    expect((await perform()).status).toBe(200);
    expect(sqlite.prepare("SELECT owner_id FROM organizations WHERE id='two'").get()).toEqual({ owner_id: 'c' });
  });

  it('keeps membership and outstanding invites together when account finalization fails', async () => {
    const { sqlite, perform } = ownershipFixture();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    sqlite.exec(`CREATE TRIGGER fail_final BEFORE DELETE ON user
      BEGIN SELECT RAISE(ABORT,'local failure'); END;`);
    try {
      await expect(perform()).rejects.toMatchObject({ status: 500 });
      expect(sqlite.prepare("SELECT role FROM org_members WHERE org_id='three' AND user_id='a'").get()).toEqual({ role: 'owner' });
      expect(sqlite.prepare("SELECT processed FROM notifications WHERE id='co-owner'").get()).toEqual({ processed: 0 });
      sqlite.exec('DROP TRIGGER fail_final');
      expect((await perform()).status).toBe(200);
      expect(sqlite.prepare("SELECT processed FROM notifications WHERE id='co-owner'").get()).toEqual({ processed: 1 });
    } finally {
      log.mockRestore();
    }
  });

  it('keeps parameter counts bounded for accounts with over 100 organizations', async () => {
    const { sqlite, queries, perform } = ownershipFixture();
    sqlite.exec(`WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<102)
      INSERT INTO organizations (id,name,slug,owner_id) SELECT 'o'||i,'Team '||i,'t'||i,'a' FROM ids;`);
    expect((await perform()).status).toBe(200);
    expect(Math.max(...queries.map(({ params }) => params.length))).toBeLessThan(10);
    expect(sqlite.prepare('SELECT COUNT(*) n FROM organizations').get()).toEqual({ n: 2 });
  });

  it.each([undefined, 'another-user'])('rejects missing or stale confirmation before cleanup (%s)', async (id) => {
    const { DELETE } = await import('../src/routes/api/account/+server');
    const { db, runs } = createDb();
    await expect(DELETE({
      request: confirmAccount(id),
      locals: { auth: async () => ({ user: { id: 'user-1' } }) },
      platform: { env: { DB: db } },
    } as never)).rejects.toMatchObject({ status: 409 });
    expect(runs).toHaveLength(0);
    expect(db.batch).not.toHaveBeenCalled();
    expect(mocks.deleteSkillArtifactsAndInvalidateCaches).not.toHaveBeenCalled();
  });

  it('does not authorize a confirmation without a session', async () => {
    const { DELETE } = await import('../src/routes/api/account/+server');
    await expect(DELETE({
      request: confirmAccount('user-1'),
      locals: { auth: async () => null },
    } as never)).rejects.toMatchObject({ status: 401 });
  });

  it('preserves transferred org skills and fully cleans only deleted private skills', async () => {
    const { db, runs } = createDb();
    const r2 = { delete: vi.fn() };
    const { DELETE } = await import('../src/routes/api/account/+server');

    const response = await DELETE({
      request: confirmAccount('user-1'),
      locals: { auth: vi.fn(async () => ({ user: { id: 'user-1' } })) },
      platform: { env: { DB: db, R2: r2 } },
    } as never);

    expect(response.status).toBe(200);
    expect(mocks.deleteSkillArtifactsAndInvalidateCaches).toHaveBeenCalledTimes(2);
    expect(mocks.deleteSkillArtifactsAndInvalidateCaches.mock.calls.map((call) => call[0].skill.id))
      .toEqual(['personal-private', 'deleted-private']);
    expect(mocks.deleteSkillArtifactsAndInvalidateCaches.mock.calls[0]?.[0]?.r2).toBe(r2);

    expect(runs.some(({ sql, bindings }) => (
      sql.includes('UPDATE organizations')
      && bindings[0] === 'replacement-user'
      && bindings[3] === 'org-transfer'
    ))).toBe(true);
    expect(runs.some(({ sql, bindings }) => (
      sql.includes("WHERE org_id = ? AND (visibility = 'public' OR github_hidden_visibility IS NOT NULL)")
      && bindings[0] === 'org-delete'
    ))).toBe(true);
    expect(runs.some(({ sql, bindings }) => (
      sql.includes('DELETE FROM organizations WHERE id = ?')
      && bindings[0] === 'org-delete'
    ))).toBe(true);
    expect(runs.some(({ sql, bindings }) => (
      sql.includes('DELETE FROM organizations WHERE id = ?')
      && bindings[0] === 'org-transfer'
    ))).toBe(false);
    expect(runs.some(({ sql }) => sql.includes('DELETE FROM skills'))).toBe(false);
    expect(runs.some(({ sql }) => sql.includes('UPDATE user_actions SET user_id = NULL'))).toBe(true);
    expect(runs.some(({ sql }) => sql.includes('DELETE FROM session WHERE user_id = ?'))).toBe(true);

    expect(mocks.invalidateOpenClawSkillCaches).toHaveBeenCalledWith(
      'personal-public',
      'alice/personal-public'
    );
    expect(mocks.invalidateOpenClawSkillCaches).toHaveBeenCalledWith(
      'detached-public',
      'deleted/public-skill',
      'deleted'
    );
  });

  it('keeps the session available when resource cleanup fails before finalization', async () => {
    const { db, runs } = createDb();
    mocks.deleteSkillArtifactsAndInvalidateCaches.mockRejectedValueOnce(new Error('R2 unavailable'));
    const { DELETE } = await import('../src/routes/api/account/+server');

    await expect(DELETE({
      request: confirmAccount('user-1'),
      locals: { auth: vi.fn(async () => ({ user: { id: 'user-1' } })) },
      platform: { env: { DB: db, R2: {} } },
    } as never)).rejects.toMatchObject({ status: 500 });

    expect(db.batch).not.toHaveBeenCalled();
    expect(runs.some(({ sql }) => sql.includes('DELETE FROM session'))).toBe(false);
    expect(runs.some(({ sql }) => sql.includes('DELETE FROM user WHERE id'))).toBe(false);
  });
});
