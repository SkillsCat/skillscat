import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMigratedDb } from './helpers/migrated-db';

const mocks = vi.hoisted(() => ({
  getAuthContext: vi.fn(),
  requireSubmitPublishScope: vi.fn(),
  findSkillsByExactHashGroup: vi.fn(),
  storeSkillHashes: vi.fn(),
  invalidateCache: vi.fn(),
  invalidateCategoryCaches: vi.fn(),
  markSkillSecurityDirty: vi.fn(),
  queueSecurityAnalysis: vi.fn(),
  loadIndexNowSkillTarget: vi.fn(),
  scheduleIndexNowSubmission: vi.fn(),
}));

vi.mock('../src/lib/server/auth/middleware', () => ({
  getAuthContext: mocks.getAuthContext,
  requireSubmitPublishScope: mocks.requireSubmitPublishScope,
}));

vi.mock('../src/lib/server/skill/dedup', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/server/skill/dedup')>();
  return {
    ...actual,
    findSkillsByExactHashGroup: mocks.findSkillsByExactHashGroup,
    storeSkillHashes: mocks.storeSkillHashes,
  };
});

vi.mock('../src/lib/server/cache', () => ({
  invalidateCache: mocks.invalidateCache,
  putCachedText: vi.fn().mockResolvedValue(undefined),
  peekCachedText: vi.fn().mockResolvedValue(null),
}));

vi.mock('../src/lib/server/cache/categories', () => ({
  invalidateCategoryCaches: mocks.invalidateCategoryCaches,
}));

vi.mock('../src/lib/server/security/state', () => ({
  buildSecurityAnalysisMessage: vi.fn(() => ({ skillId: 'skill-id' })),
  markSkillSecurityDirty: mocks.markSkillSecurityDirty,
  queueSecurityAnalysis: mocks.queueSecurityAnalysis,
}));

vi.mock('../src/lib/server/security', () => ({
  buildSecurityContentFingerprint: vi.fn(async () => 'security-fingerprint'),
}));

vi.mock('../src/lib/server/seo/indexnow', () => ({
  buildIndexNowSkillUrls: vi.fn(() => []),
  loadIndexNowSkillTarget: mocks.loadIndexNowSkillTarget,
  scheduleIndexNowSubmission: mocks.scheduleIndexNowSubmission,
}));

interface PreparedStatement {
  sql: string;
  bindings: unknown[];
  first<T>(): Promise<T | null>;
  run(): Promise<{ meta: { changes: number } }>;
}

interface UploadDbOptions {
  profile?: { name: string; username?: string };
  org?: {
    id: string;
    slug: string;
    github_org_id: number | null;
    verified_at: number | null;
  } | null;
  categoryBatchError?: Error;
}

function createUploadDb(options: UploadDbOptions = {}) {
  const statements: PreparedStatement[] = [];
  const insertedSkills: unknown[][] = [];
  const categoryBindings: unknown[][] = [];
  const deletedSkillIds: unknown[] = [];
  const touchedOrgIds: unknown[] = [];

  const db = {
    prepare: vi.fn((sql: string): Omit<PreparedStatement, 'bindings'> & { bind: (...bindings: unknown[]) => PreparedStatement } => ({
      sql,
      first: async () => null,
      run: async () => ({ meta: { changes: 0 } }),
      bind: (...bindings: unknown[]) => {
        const statement: PreparedStatement = {
          sql,
          bindings,
          first: async <T>() => {
            if (sql.includes('SELECT u.name') && sql.includes('FROM authors')) {
              return (options.profile ?? { name: 'Alice' }) as T;
            }
            if (sql.includes('FROM organizations')) {
              return (options.org ?? null) as T | null;
            }
            if (sql.includes('SELECT id FROM skills WHERE slug')) {
              return null;
            }
            if (sql.includes('SELECT id, visibility FROM skills WHERE slug')) {
              return null;
            }
            throw new Error(`Unexpected first SQL: ${sql}`);
          },
          run: async () => {
            if (sql.includes('INSERT INTO skills')) {
              insertedSkills.push(bindings);
              return { meta: { changes: 1 } };
            }
            if (sql.includes('INSERT INTO skill_search_state')) return { meta: { changes: 1 } };
            if (sql.includes('DELETE FROM skills')) {
              deletedSkillIds.push(bindings[0]);
              return { meta: { changes: 1 } };
            }
            if (sql.includes('UPDATE organizations')) {
              touchedOrgIds.push(bindings[2]);
              return { meta: { changes: 1 } };
            }
            throw new Error(`Unexpected run SQL: ${sql}`);
          },
        };
        statements.push(statement);
        return statement;
      },
    })),
    batch: vi.fn(async (batchStatements: PreparedStatement[]) => {
      if (
        options.categoryBatchError
        && batchStatements.some((statement) => statement.sql.includes('INSERT INTO skill_categories'))
      ) {
        throw options.categoryBatchError;
      }
      for (const statement of batchStatements) {
        if (statement.sql.includes('INSERT INTO skill_categories')) {
          categoryBindings.push(statement.bindings);
        } else {
          await statement.run();
        }
      }
      return batchStatements.map(() => ({ meta: { changes: 1 } }));
    }),
  };

  return {
    db,
    statements,
    insertedSkills,
    categoryBindings,
    deletedSkillIds,
    touchedOrgIds,
  };
}

function createVerifiedOrganization() {
  const { sqlite, db } = createMigratedDb();
  sqlite.exec(`
    INSERT INTO user(id, name, email, email_verified, created_at, updated_at) VALUES
      ('owner','Ann','ann@example.org',1,1,1), ('user-1','Alice','alice@example.org',1,1,1);
    INSERT INTO organizations(id,name,slug,display_name,owner_id,github_org_id,verified_at,updated_at)
      VALUES ('org-1','acme','acme','Acme','owner',42,1,10);
    INSERT INTO org_members(org_id,user_id,role) VALUES ('org-1','owner','owner'),('org-1','user-1','member');
  `);
  return { sqlite, db };
}

function orgPrincipal(orgId = 'org-1') {
  return {
    userId: null,
    orgId,
    principalType: 'org',
    principalId: orgId,
    user: null,
    authMethod: 'token',
    tokenInfo: null,
    scopes: ['read', 'write', 'publish'],
  };
}

function userPrincipal() {
  return {
    userId: 'user-1',
    orgId: null,
    principalType: 'user',
    principalId: 'user-1',
    user: { id: 'user-1', name: 'Alice' },
    authMethod: 'session',
    tokenInfo: null,
    scopes: ['read', 'write', 'publish'],
  };
}

function uploadRequest(content: string, fields: Record<string, string> = {}) {
  const form = new FormData();
  form.set('skill_md', content);
  for (const [key, value] of Object.entries(fields)) {
    form.set(key, value);
  }
  return new Request('https://skills.cat/api/skills/upload', {
    method: 'POST',
    body: form,
  });
}

function createR2(putImplementation: () => Promise<void | null> = async () => {}) {
  return {
    put: vi.fn(putImplementation),
    head: vi.fn(async () => null),
    delete: vi.fn(async () => {}),
  };
}

beforeEach(() => {
  mocks.getAuthContext.mockResolvedValue(orgPrincipal());
  mocks.findSkillsByExactHashGroup.mockResolvedValue([]);
  mocks.storeSkillHashes.mockResolvedValue(undefined);
  mocks.markSkillSecurityDirty.mockResolvedValue(undefined);
  mocks.queueSecurityAnalysis.mockResolvedValue(undefined);
  mocks.loadIndexNowSkillTarget.mockResolvedValue(null);
  mocks.scheduleIndexNowSubmission.mockReturnValue(null);
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('private skill upload', () => {
  it.each([
    [{ name: '李 / 王', username: 'linked-user' }, /^linked-user\/skill-[a-f0-9]{16}$/],
    [{ name: 'Alice Smith' }, /^user-[a-f0-9]{16}\/skill-[a-f0-9]{16}$/],
    [{ name: 'Alice' }, /^Alice\/skill-[a-f0-9]{16}$/],
  ] as const)('uses the same installable slug for preview and publishing with %j', async (profile, pattern) => {
    mocks.getAuthContext.mockResolvedValue(userPrincipal());
    const { db, insertedSkills } = createUploadDb({ profile });
    const platform = { env: { DB: db, R2: createR2() } };
    const content = '---\nname: 审核文档\n---\n# 审核文档\n\n核对文档是否齐全以及格式是否一致。';
    const preview = await import('../src/routes/api/skills/upload/preview/+server');
    const { POST } = await import('../src/routes/api/skills/upload/+server');
    const response = await preview.POST({
      locals: {}, platform,
      request: new Request('https://skills.cat/api/skills/upload/preview', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content }),
      }),
    } as never);
    const result = await response.json() as { preview: { slug: string } };
    expect(result.preview.slug).toMatch(pattern);
    expect(result).toMatchObject({ preview: { ownerType: 'user', name: '审核文档' }, canPublishPublic: false });

    await expect(POST({
      locals: {}, platform, request: uploadRequest(content, { expected_slug: 'previous/preview' }),
    } as never)).rejects.toMatchObject({ status: 409 });
    expect(insertedSkills).toHaveLength(0);
    expect(platform.env.R2.put).not.toHaveBeenCalled();

    const saved = await POST({
      locals: {}, platform, request: uploadRequest(content, { expected_slug: result.preview.slug }),
    } as never);
    expect(await saved.json()).toMatchObject({ slug: result.preview.slug, name: '审核文档' });
    expect(insertedSkills).toHaveLength(1);
  });

  it.each([null, { content: '# Preview', org: 7 }, { content: '# Preview', name: {} }])(
    'rejects malformed preview fields before computing a slug (%j)', async payload => {
      const { POST } = await import('../src/routes/api/skills/upload/preview/+server');
      await expect(POST({
        locals: {}, platform: { env: { DB: {} } },
        request: new Request('https://skills.cat/api/skills/upload/preview', {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
        }),
      } as never)).rejects.toMatchObject({ status: 400 });
    }
  );

  it('returns 400 when metadata fields are uploaded as files', async () => {
    const form = new FormData();
    form.set('skill_md', '# Valid Skill\n\nValid private content.');
    form.set('name', new File(['not text metadata'], 'name.txt'));
    const { POST } = await import('../src/routes/api/skills/upload/+server');

    await expect(POST({
      locals: {},
      platform: { env: { DB: {}, R2: createR2() } },
      request: new Request('https://skills.cat/api/skills/upload', {
        method: 'POST',
        body: form,
      }),
    } as never)).rejects.toMatchObject({ status: 400 });
  });

  it.each(['removed', 'unverified', 'member', 'team token'])('checks the organization at insert time (%s)', async (change) => {
    const { sqlite, db } = createVerifiedOrganization();
    const r2 = createR2();
    const { POST } = await import('../src/routes/api/skills/upload/+server');
    try {
      if (change !== 'team token') mocks.getAuthContext.mockResolvedValue(userPrincipal());
      mocks.findSkillsByExactHashGroup.mockImplementationOnce(async () => {
        if (change === 'removed') sqlite.exec("DELETE FROM org_members WHERE user_id='user-1'");
        if (change === 'unverified') sqlite.exec("UPDATE organizations SET verified_at=NULL WHERE id='org-1'");
        return [];
      });
      const result = POST({
        locals: {},
        platform: { env: { DB: db, R2: r2 } },
        request: uploadRequest('# Team skill\n\nTest publishing.', {
          org: 'acme', visibility: change === 'unverified' ? 'public' : 'private',
        }),
      } as never);
      const skill = () => sqlite.prepare("SELECT org_id, owner_id FROM skills WHERE org_id='org-1' LIMIT 1").get();
      if (change === 'removed' || change === 'unverified') {
        await expect(result).rejects.toMatchObject({ status: 403 });
        expect(skill()).toBeUndefined();
        expect(sqlite.prepare("SELECT updated_at FROM organizations WHERE id='org-1'").get()).toMatchObject({ updated_at: 10 });
        expect(r2.put).not.toHaveBeenCalled();
        expect(mocks.storeSkillHashes).not.toHaveBeenCalled();
        expect(mocks.queueSecurityAnalysis).not.toHaveBeenCalled();
      } else {
        expect((await result).ok).toBe(true);
        expect(skill()).toMatchObject({ org_id: 'org-1', owner_id: change === 'member' ? 'user-1' : null });
        expect(r2.put).toHaveBeenCalledOnce();
      }
    } finally { sqlite.close(); }
  });

  it('stores an org-token upload under the organization and persists normalized categories', async () => {
    const { db, insertedSkills, categoryBindings, touchedOrgIds } = createUploadDb({
      org: { id: 'org-1', slug: 'acme', github_org_id: null, verified_at: null },
    });
    const r2 = createR2();
    const content = [
      '---\r',
      'name: Release Helper\r',
      'categories: Dev Tools, dev_tools, AI & ML\r',
      '---\r',
      '# Release Helper\r',
      'Ship releases safely.\r',
    ].join('\n');
    const { POST } = await import('../src/routes/api/skills/upload/+server');

    const response = await POST({
      locals: {},
      platform: { env: { DB: db, R2: r2 } },
      request: uploadRequest(content, { visibility: 'private', org: 'ACME' }),
    } as never);

    expect(await response.json()).toMatchObject({
      success: true,
      slug: 'acme/release-helper',
      categories: ['dev-tools', 'ai-ml'],
    });
    expect(insertedSkills).toHaveLength(1);
    expect(insertedSkills[0][5]).toBeNull();
    expect(insertedSkills[0][6]).toBe('org-1');
    expect(touchedOrgIds).toEqual(['org-1']);
    expect(categoryBindings.map((bindings) => bindings[1])).toEqual(['dev-tools', 'ai-ml']);
    expect(r2.put).toHaveBeenCalledOnce();
  });

  it('stores companion files as a bounded upload bundle', async () => {
    const { db, insertedSkills } = createUploadDb({
      org: { id: 'org-1', slug: 'acme', github_org_id: null, verified_at: null },
    });
    const r2 = createR2();
    const form = new FormData();
    form.set('skill_md', '# Bundle Skill\n\nPrivate bundle content.');
    form.append('files', new File(['Prompt template'], 'templates/prompt.txt', { type: 'text/plain' }));
    const { POST } = await import('../src/routes/api/skills/upload/+server');

    const response = await POST({
      locals: {},
      platform: { env: { DB: db, R2: r2 } },
      request: new Request('https://skills.cat/api/skills/upload', {
        method: 'POST',
        body: form,
      }),
    } as never);

    expect(response.status).toBe(200);
    expect(r2.put.mock.calls.map((call) => call[0])).toEqual([
      'skills/acme/bundle-skill/SKILL.md',
      'skills/acme/bundle-skill/templates/prompt.txt',
    ]);
    expect(JSON.parse(String(insertedSkills[0][8]))).toMatchObject({
      files: [
        { path: 'SKILL.md', sha: expect.any(String), type: 'text' },
        { path: 'templates/prompt.txt', sha: expect.any(String), type: 'text' },
      ],
      fileTree: expect.arrayContaining([
        expect.objectContaining({ name: 'SKILL.md', type: 'file' }),
        expect.objectContaining({ name: 'templates', type: 'directory' }),
      ]),
    });
    expect(mocks.storeSkillHashes).toHaveBeenCalledWith(
      db,
      expect.any(String),
      expect.objectContaining({
        fullHash: expect.any(String),
        bundleExactHash: expect.any(String),
        bundleManifestHash: expect.any(String),
      })
    );
  });

  it('rolls back only the newly stored objects on a path conflict', async () => {
    const { db, deletedSkillIds } = createUploadDb({
      org: { id: 'org-1', slug: 'acme', github_org_id: null, verified_at: null },
    });
    const r2 = createR2();
    r2.put.mockResolvedValueOnce(undefined).mockResolvedValueOnce(null);
    const form = new FormData();
    form.set('skill_md', '# Bundle Skill\n\nPrivate bundle content.');
    form.append('files', new File(['keep existing'], 'templates/prompt.txt', { type: 'text/plain' }));
    const { POST } = await import('../src/routes/api/skills/upload/+server');
    await expect(POST({
      locals: {},
      platform: { env: { DB: db, R2: r2 } },
      request: new Request('https://skills.cat/api/skills/upload', { method: 'POST', body: form }),
    } as never)).rejects.toMatchObject({ status: 409 });
    expect(r2.delete).toHaveBeenCalledExactlyOnceWith('skills/acme/bundle-skill/SKILL.md');
    expect(deletedSkillIds).toHaveLength(1);
  });

  it('rejects public personal uploads', async () => {
    mocks.getAuthContext.mockResolvedValue(userPrincipal());
    const { db, insertedSkills } = createUploadDb();
    const { POST } = await import('../src/routes/api/skills/upload/+server');

    await expect(POST({
      locals: {},
      platform: { env: { DB: db, R2: createR2() } },
      request: uploadRequest('# Personal Skill\n\nPrivate content.', { visibility: 'public' }),
    } as never)).rejects.toMatchObject({ status: 403 });
    expect(insertedSkills).toHaveLength(0);
  });

  it('rejects public uploads for an unverified organization', async () => {
    const { db, insertedSkills } = createUploadDb({
      org: { id: 'org-1', slug: 'acme', github_org_id: 123, verified_at: null },
    });
    const { POST } = await import('../src/routes/api/skills/upload/+server');

    await expect(POST({
      locals: {},
      platform: { env: { DB: db, R2: createR2() } },
      request: uploadRequest('# Org Skill\n\nPublic content.', { visibility: 'public' }),
    } as never)).rejects.toMatchObject({ status: 403 });
    expect(insertedSkills).toHaveLength(0);
  });

  it.each([
    { content: '# Org Skill\n\nPublic content.', status: 'unknown', label: null },
    { content: '---\nname: Private terms\nlicense: Proprietary\n---\n# Instructions\n\nA shared skill.', status: 'restricted', label: 'Proprietary' },
  ])('persists the $status license on verified public organization uploads', async ({ content, status, label }) => {
    const { db, sqlite } = createVerifiedOrganization();
    const { POST } = await import('../src/routes/api/skills/upload/+server');
    try {
      const response = await POST({
        locals: {},
        platform: { env: { DB: db, R2: createR2() } },
        request: uploadRequest(content, { visibility: 'public' }),
      } as never);
      expect(response.status).toBe(200);
      const skill = sqlite.prepare(`
        SELECT visibility, license_status, license_label, license_source
        FROM skills WHERE org_id = 'org-1' LIMIT 1
      `).get();
      expect(skill).toMatchObject({
        visibility: 'public', license_status: status, license_label: label, license_source: 'SKILL.md',
      });
      expect(mocks.invalidateCache).toHaveBeenCalled();
    } finally { sqlite.close(); }
  });

  it('rolls back the skill when hash metadata storage fails', async () => {
    mocks.storeSkillHashes.mockRejectedValueOnce(new Error('hash write failed'));
    const { db, deletedSkillIds } = createUploadDb({
      org: { id: 'org-1', slug: 'acme', github_org_id: null, verified_at: null },
    });
    const r2 = createR2();
    const { POST } = await import('../src/routes/api/skills/upload/+server');

    await expect(POST({
      locals: {},
      platform: { env: { DB: db, R2: r2 } },
      request: uploadRequest('# Rollback Skill\n\nPrivate content.'),
    } as never)).rejects.toMatchObject({ status: 500 });

    expect(deletedSkillIds).toHaveLength(1);
    expect(r2.put).not.toHaveBeenCalled();
  });

  it('rolls back the skill when R2 storage fails', async () => {
    const { db, deletedSkillIds } = createUploadDb({
      org: { id: 'org-1', slug: 'acme', github_org_id: null, verified_at: null },
    });
    const r2 = createR2(async () => {
      throw new Error('R2 unavailable');
    });
    const { POST } = await import('../src/routes/api/skills/upload/+server');

    await expect(POST({
      locals: {},
      platform: { env: { DB: db, R2: r2 } },
      request: uploadRequest('# Rollback Skill\n\nPrivate content.'),
    } as never)).rejects.toMatchObject({ status: 500 });

    expect(deletedSkillIds).toHaveLength(1);
    expect(r2.head).toHaveBeenCalled();
    expect(r2.delete).not.toHaveBeenCalled();
  });
});

describe('private skill upload preview', () => {
  it('parses CRLF frontmatter and keeps an unverified org private', async () => {
    const { db } = createUploadDb({
      org: { id: 'org-1', slug: 'acme', github_org_id: 123, verified_at: null },
    });
    const content = '---\r\nname: Preview Skill\r\ncategories: Dev Tools, AI & ML\r\n---\r\n# Preview Skill\r\nBody';
    const { POST } = await import('../src/routes/api/skills/upload/preview/+server');

    const response = await POST({
      locals: {},
      platform: { env: { DB: db } },
      request: new Request('https://skills.cat/api/skills/upload/preview', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content, name: 'CLI Override' }),
      }),
    } as never);

    expect(await response.json()).toMatchObject({
      preview: {
        name: 'CLI Override',
        slug: 'acme/cli-override',
        ownerType: 'org',
        categories: ['dev-tools', 'ai-ml'],
      },
      suggestedVisibility: 'private',
      slugTaken: false,
      canPublishPublic: false,
      canPublishPrivate: true,
    });
  });
});
