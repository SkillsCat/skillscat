import { afterEach, describe, expect, it, vi } from 'vitest';
import { computeSha256Hex } from '../src/lib/server/skill/dedup';
import { createMemoryKv, createMigratedDb } from './helpers/migrated-db';
import classification, { ensureSkillSummary } from '../workers/classification';
import security from '../workers/security-analysis';
import { SECURITY_MISSING_SEED_CURSOR_KEY } from '../workers/shared/security';
import virusTotal, { loadPendingSkills, tryClaimVirusTotalWork } from '../workers/virustotal';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function setup(visibility: 'private' | 'unlisted' | 'public', hideDuringRead = false) {
  const { sqlite, db } = createMigratedDb();
  const { kv, values } = createMemoryKv();
  const content = 'Notes for reviewing a project.';
  sqlite.prepare(`INSERT INTO skills(id,name,slug,source_type,visibility,content_hash,readme,file_structure,tier)
    VALUES('one','One','team/one','upload',?,'rev1',?,?,'hot')`)
    .run(visibility, content, JSON.stringify({ files: [{ path: 'SKILL.md', size: content.length, type: 'text' }] }));
  const request = vi.fn(async () => { throw new Error('External requests are disabled in this test'); });
  vi.stubGlobal('fetch', request);
  const get = vi.fn(async () => {
    if (hideDuringRead) sqlite.exec("UPDATE skills SET visibility='private' WHERE id='one'");
    return { text: async () => content, arrayBuffer: async () => new TextEncoder().encode(content).buffer };
  });
  const message = {
    id: 'fixture', ack: vi.fn(), retry: vi.fn(),
    body: { skillId: 'one', skillSlug: 'team/one', requestedTier: 'premium', trigger: 'trending_head',
      skillMdPath: 'team/one/SKILL.md', stars: 10000, tier: 'hot', tags: [], isReclassification: true },
  };
  const env = {
    DB: db, R2: { get }, KV: kv, OPENROUTER_API_KEY: 'fixture', TYPESAFE_API_KEY: 'fixture',
    AI_MODEL: 'openrouter/free', SECURITY_DECISION_MODEL: 'fixture', INDEXNOW_ENABLED: '0',
  };
  return { sqlite, db, values, request, get, message, batch: { messages: [message] } as never, env: env as never };
}

describe('non-public content stays local in background workers', () => {
  it('finishes a slow security scan and resumes missing items next tick without an early cooldown', async () => {
    const { sqlite, env, values, get, request } = setup('private');
    const cursor = SECURITY_MISSING_SEED_CURSOR_KEY;
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      sqlite.exec(`
        INSERT INTO skills(id,name,slug,source_type,visibility,content_hash,readme,file_structure,tier)
        SELECT 'two','Two','team/two',source_type,visibility,'rev2',readme,file_structure,tier
        FROM skills WHERE id='one'
      `);
      const read = get.getMockImplementation()!;
      get.mockImplementationOnce(async () => {
        now += 10 * 60 * 1000;
        return read();
      });

      await security.scheduled({} as never, env, {} as never);
      const completed = sqlite.prepare(`SELECT skill_id FROM skill_security_state WHERE dirty=0 ORDER BY skill_id`);
      expect(completed.all()).toEqual([{ skill_id: 'one' }]);
      expect(values.has(cursor)).toBe(false);

      now += 60 * 60 * 1000;
      await security.scheduled({} as never, env, {} as never);
      expect(completed.all()).toEqual([{ skill_id: 'one' }, { skill_id: 'two' }]);
      expect(JSON.parse(values.get(cursor)!)).toEqual({ lastRowId: 0, completedAt: now });
      expect(get).toHaveBeenCalledTimes(2);
      expect(request).not.toHaveBeenCalled();
    } finally { sqlite.close(); }
  });

  it.each(['private', 'unlisted', 'public'] as const)('keeps the heuristic scan when a %s item is non-public by the end of the read', async (visibility) => {
    const { sqlite, get, request, env, batch, message } = setup(visibility, visibility === 'public');
    try {
      await security.queue(batch, env, {} as never);
      expect(get).toHaveBeenCalled();
      expect(request).not.toHaveBeenCalled();
      expect(message.retry).not.toHaveBeenCalled();
      expect(message.ack).toHaveBeenCalledOnce();
      expect(sqlite.prepare('SELECT provider, status, rounds FROM skill_security_scans WHERE skill_id = ?').get('one'))
        .toMatchObject({ provider: 'heuristic', status: 'completed', rounds: 0 });
      expect(sqlite.prepare('SELECT vt_eligibility, dirty FROM skill_security_state WHERE skill_id = ?').get('one'))
        .toMatchObject({ vt_eligibility: 'skipped_visibility', dirty: 0 });
    } finally { sqlite.close(); }
  });

  it.each(['private', 'unlisted', 'public'] as const)('keeps keyword classification active without sending %s content after a visibility change', async (visibility) => {
    const { sqlite, request, get, env, batch, message } = setup(visibility, visibility === 'public');
    try {
      await classification.queue(batch, env, {} as never);
      expect(get).toHaveBeenCalled();
      expect(request).not.toHaveBeenCalled();
      expect(message.retry).not.toHaveBeenCalled();
      expect(message.ack).toHaveBeenCalledOnce();
      expect(sqlite.prepare("SELECT classification_method FROM skills WHERE id='one'").get()?.classification_method).toBe('keyword');
      expect(sqlite.prepare("SELECT skill_id FROM skill_search_state WHERE skill_id='one'").get()).toBeUndefined();
    } finally { sqlite.close(); }
  });

  it('rechecks a preloaded summary candidate after reading the file and before sending it', async () => {
    const { sqlite, env, get, request } = setup('public', true);
    try {
      const result = await ensureSkillSummary(env, {
        skillId: 'one', skillMdPath: 'team/one/SKILL.md', preloadedSummaryState: {
          sourceHash: 'rev1', description: 'Writing', localizations: [],
        },
      });
      expect(get).toHaveBeenCalled();
      expect(result).toBeNull();
      expect(request).not.toHaveBeenCalled();
    } finally { sqlite.close(); }
  });

  it.each(['security', 'screening', 'classification', 'introduction'] as const)(
    'does not send a second %s request if the skill becomes private during the first one',
    async (stage) => {
      const { sqlite, env, batch, message } = setup('public');
      const request = vi.fn(async () => {
        sqlite.exec("UPDATE skills SET visibility='private' WHERE id='one'");
        if (stage === 'security') return Response.json({ choices: [{ message: { content: '{}' } }] });
        return new Response(null, { status: 503 });
      });
      vi.stubGlobal('fetch', request);
      try {
        if (stage === 'introduction') {
          await ensureSkillSummary(Object.assign(env, { FREE_MODELS: 'one:free,two:free' }), {
            skillId: 'one', skillMdContent: '# One',
          });
          expect(request).toHaveBeenCalledTimes(1);
          expect(sqlite.prepare('SELECT COUNT(*) AS n FROM skill_localizations').get()).toEqual({ n: 0 });
        } else {
          if (stage === 'classification') {
            await classification.queue(batch, env, {} as never);
          } else {
            if (stage === 'screening') {
              Object.assign(message.body, { requestedTier: 'free', trigger: 'manual' });
            } else {
              Object.assign(env, { SECURITY_PREMIUM_MODEL: 'fixture/premium' });
            }
            await security.queue(batch, env, {} as never);
            expect(request).toHaveBeenCalledTimes(1);
            expect(sqlite.prepare('SELECT dirty FROM skill_security_state').get()).toEqual({ dirty: 1 });
          }
          expect(message.ack).toHaveBeenCalledOnce();
          expect(message.retry).not.toHaveBeenCalled();
        }
        expect(request).toHaveBeenCalledTimes(1);
      } finally { sqlite.close(); }
    }
  );

  it('accepts matching content and skips a completed upgrade when the message is replayed', async () => {
    const { sqlite, env, batch, message } = setup('public');
    const sourceHash = await computeSha256Hex('Notes for reviewing a project.');
    sqlite.prepare("UPDATE skills SET content_hash = ? WHERE id = 'one'").run(sourceHash);
    Object.assign(message.body, { sourceHash });
    const request = vi.fn(async () => Response.json({ choices: [{ message: { content: JSON.stringify({
      categories: ['git'], confidence: 1,
      suggestedCategory: { slug: 'new-suggestion', name: 'Suggestion', description: 'Automatically suggested category' },
    }) } }] }));
    vi.stubGlobal('fetch', request);
    try {
      await classification.queue(batch, env, {} as never);
      await classification.queue(batch, env, {} as never);
      expect(request).toHaveBeenCalledTimes(1);
      expect(message.ack).toHaveBeenCalledTimes(2);
      // Regular content indexing still re-evaluates prior AI labels.
      message.body.isReclassification = false;
      await classification.queue(batch, env, {} as never);
      expect(request).toHaveBeenCalledTimes(2);
      expect(message.ack).toHaveBeenCalledTimes(3);
      expect(sqlite.prepare("SELECT classification_method FROM skills WHERE id='one'").get()?.classification_method).toBe('ai');
      expect(sqlite.prepare('SELECT category_slug FROM skill_categories ORDER BY category_slug').all())
        .toEqual([{ category_slug: 'git' }, { category_slug: 'new-suggestion' }]);
      expect(sqlite.prepare("SELECT COUNT(*) AS n FROM categories WHERE slug='new-suggestion'").get()).toEqual({ n: 1 });
      for (const table of ['skill_search_state', 'skill_recommend_state']) {
        expect(sqlite.prepare('SELECT dirty FROM ' + table).all()).toEqual([{ dirty: 1 }]);
      }
    } finally { sqlite.close(); }
  });

  it('pins the revision before the individual R2 read when the bulk query fails', async () => {
    const { sqlite, db, get, env, batch, message, request } = setup('public');
    const prepare = db.prepare.bind(db);
    vi.spyOn(db, 'prepare').mockImplementation(sql => {
      if (/FROM skills\s+WHERE id IN/.test(sql)) throw new Error('Temporary batch read failure');
      return prepare(sql);
    });
    const original = get.getMockImplementation()!;
    get.mockImplementationOnce(async () => {
      sqlite.exec("UPDATE skills SET content_hash='rev2' WHERE id='one'");
      return original();
    });
    try {
      await classification.queue(batch, env, {} as never);
      expect(get).toHaveBeenCalledOnce();
      expect(request).not.toHaveBeenCalled();
      expect(message.ack).toHaveBeenCalledOnce();
      expect(sqlite.prepare("SELECT classification_method FROM skills WHERE id='one'").get()?.classification_method).toBeNull();
    } finally { sqlite.close(); }
  });

  it('drops superseded category and tag hints before reading the latest file', async () => {
    const { sqlite, get, env, batch, message, request } = setup('public');
    Object.assign(message.body, { sourceHash: 'older', tags: ['stale-tag'] });
    try {
      await classification.queue(batch, env, {} as never);
      expect(get).not.toHaveBeenCalled();
      expect(request).not.toHaveBeenCalled();
      expect(message.ack).toHaveBeenCalledOnce();
    } finally { sqlite.close(); }
  });

  it.each(['classification', 'summary'])('rejects an R2 file that does not match the indexed %s input', async stage => {
    const { sqlite, get, env, batch, message, request } = setup('public');
    sqlite.prepare("UPDATE skills SET content_hash=? WHERE id='one'").run('f'.repeat(64));
    try {
      if (stage === 'classification') {
        await classification.queue(batch, env, {} as never);
        expect(message.retry).toHaveBeenCalledOnce();
      } else {
        await ensureSkillSummary(env, { skillId: 'one', skillMdPath: 'team/one/SKILL.md' });
      }
      expect(get).toHaveBeenCalledOnce();
      expect(request).not.toHaveBeenCalled();
      expect(sqlite.prepare("SELECT classification_method FROM skills WHERE id='one'").get()?.classification_method).toBeNull();
    } finally { sqlite.close(); }
  });

  it.each(['match', 'wrong-bundle', 'changed-file', 'upload'] as const)(
    'checks both hashes for legacy GitHub classifications (%s)', async variant => {
      const { sqlite, env, batch, message, get } = setup('public');
      const revision = 'b'.repeat(64);
      const fullHash = await computeSha256Hex('Notes for reviewing a project.');
      sqlite.prepare(`UPDATE skills SET source_type=?,repo_owner='team',repo_name='one',
        content_hash=?,classification_method='keyword' WHERE id='one'`).run(variant === 'upload' ? 'upload' : 'github', revision);
      sqlite.exec("INSERT INTO skill_categories(skill_id,category_slug) VALUES ('one','testing')");
      sqlite.prepare(`INSERT INTO content_hashes(id, skill_id, hash_type, hash_value, created_at)
        VALUES ('c','one','combined',?,1), ('f','one','full',?,1)`)
        .run(variant === 'wrong-bundle' ? 'a'.repeat(64) : revision, fullHash);
      Object.assign(message.body, { sourceHash: revision });
      if (variant === 'changed-file') {
        const original = get.getMockImplementation()!;
        get.mockImplementationOnce(async () => {
          sqlite.prepare("UPDATE content_hashes SET hash_value=? WHERE hash_type='full'").run('e'.repeat(64));
          return original();
        });
      }
      const external = vi.fn(async () => Response.json({ choices: [{ message: { content: JSON.stringify({
        categories: ['git'], confidence: 1,
      }) } }] }));
      vi.stubGlobal('fetch', external);
      try {
        await classification.queue(batch, env, {} as never);
        expect(external).toHaveBeenCalledTimes(variant === 'match' ? 1 : 0);
        expect(sqlite.prepare('SELECT category_slug FROM skill_categories').all())
          .toEqual([{ category_slug: variant === 'match' ? 'git' : 'testing' }]);
        expect(sqlite.prepare('SELECT content_hash FROM skills').get()).toEqual({ content_hash: revision });
        if (variant === 'upload') expect(message.retry).toHaveBeenCalledOnce();
        else expect(message.ack).toHaveBeenCalledOnce();
      } finally { sqlite.close(); }
    }
  );

  it('keeps existing keyword categories without retrying an optional upgrade on an obsolete GitHub copy', async () => {
    const { sqlite, env, batch, message, request } = setup('public');
    try {
      sqlite.prepare(`UPDATE skills SET source_type='github',repo_owner='team',repo_name='one',
        content_hash=?,classification_method='keyword' WHERE id='one'`).run('d'.repeat(64));
      sqlite.exec("INSERT INTO skill_categories(skill_id,category_slug) VALUES ('one','testing')");
      await classification.queue(batch, env, {} as never);
      expect(message.ack).toHaveBeenCalledOnce();
      expect(message.retry).not.toHaveBeenCalled();
      expect(request).not.toHaveBeenCalled();
      expect(sqlite.prepare('SELECT category_slug FROM skill_categories').all()).toEqual([{ category_slug: 'testing' }]);
      expect(sqlite.prepare('SELECT classification_method FROM skills').get()).toEqual({ classification_method: 'keyword' });
    } finally { sqlite.close(); }
  });

  it('still retries transient object storage failures during an optional upgrade', async () => {
    const { sqlite, env, batch, message, request, get } = setup('public');
    try {
      sqlite.exec(`UPDATE skills SET source_type='github', repo_owner='team', repo_name='one', classification_method='keyword';
        INSERT INTO skill_categories(skill_id,category_slug) VALUES ('one','testing')`);
      get.mockRejectedValueOnce(new Error('temporary R2 outage'));
      await classification.queue(batch, env, {} as never);
      expect(message.retry).toHaveBeenCalledOnce();
      expect(message.ack).not.toHaveBeenCalled();
      expect(request).not.toHaveBeenCalled();
    } finally { sqlite.close(); }
  });

  it.each(['private', 'updated'])('leaves the previous categories intact if the skill becomes %s at commit time', async change => {
    const { sqlite, db, env, batch, message } = setup('public');
    sqlite.exec("INSERT INTO skill_categories VALUES ('one','old');");
    const request = vi.fn(async () => Response.json({ choices: [{ message: { content: JSON.stringify({
      categories: ['git'], confidence: 1,
      suggestedCategory: { slug: 'new-suggestion', name: 'Suggestion', description: 'Automatically suggested category' },
    }) } }] }));
    vi.stubGlobal('fetch', request);
    const commit = db.batch.bind(db);
    vi.spyOn(db, 'batch').mockImplementationOnce(async statements => {
      sqlite.exec(change === 'private'
        ? "UPDATE skills SET visibility='private' WHERE id='one'"
        : "UPDATE skills SET content_hash='rev2' WHERE id='one'");
      return commit(statements);
    });
    try {
      await classification.queue(batch, env, {} as never);
      expect(request).toHaveBeenCalledOnce();
      expect(message.ack).toHaveBeenCalledOnce();
      expect(sqlite.prepare("SELECT classification_method FROM skills WHERE id='one'").get()?.classification_method).toBeNull();
      expect(sqlite.prepare("SELECT category_slug FROM skill_categories WHERE skill_id='one'").all()).toEqual([{ category_slug: 'old' }]);
      expect(sqlite.prepare("SELECT 1 FROM categories WHERE slug='new-suggestion'").get()).toBeUndefined();
      for (const table of ['category_public_stats', 'skill_search_state', 'skill_recommend_state']) {
        expect(sqlite.prepare('SELECT COUNT(*) AS n FROM ' + table).get()).toEqual({ n: 0 });
      }
    } finally { sqlite.close(); }
  });

  it('does not publish a stale classification after a revision change in flight', async () => {
    const { sqlite, env, batch, message } = setup('public');
    const request = vi.fn(async () => {
      sqlite.exec("UPDATE skills SET content_hash='rev2' WHERE id='one'");
      return Response.json({ choices: [{ message: { content: '{"categories":["code-review"],"confidence":1}' } }] });
    });
    vi.stubGlobal('fetch', request);
    try {
      await classification.queue(batch, env, {} as never);
      expect(request).toHaveBeenCalledOnce();
      expect(message.ack).toHaveBeenCalledOnce();
      expect(sqlite.prepare("SELECT classification_method FROM skills WHERE id='one'").get()?.classification_method).toBeNull();
    } finally { sqlite.close(); }
  });

  it.each(['private', 'updated'] as const)('rejects a late introduction when the skill is %s', async (change) => {
    const { sqlite, env } = setup('public');
    vi.stubGlobal('fetch', vi.fn(async () => {
      sqlite.exec(change === 'private'
        ? "UPDATE skills SET visibility='private' WHERE id='one'"
        : "UPDATE skills SET content_hash='rev2' WHERE id='one'");
      return Response.json({ choices: [{ message: { content: JSON.stringify({
        en: 'Review a project and produce a summary of the key changes for a release.',
      }) } }] });
    }));
    try {
      await ensureSkillSummary(env, { skillId: 'one', skillMdContent: '# One' });
      expect(fetch).toHaveBeenCalledOnce();
      expect(sqlite.prepare("SELECT summary FROM skills WHERE id='one'").get()?.summary).toBeNull();
      expect(sqlite.prepare('SELECT COUNT(*) AS n FROM skill_localizations').get()).toEqual({ n: 0 });
    } finally { sqlite.close(); }
  });

  it('retires stale VirusTotal candidates when upstream content has been hidden', async () => {
    const { sqlite, db } = setup('public');
    try {
      sqlite.exec(`UPDATE skills SET github_hidden_visibility='public' WHERE id='one';
        INSERT INTO skill_security_state(skill_id,vt_eligibility,vt_status)
        VALUES('one','eligible','pending_lookup')`);
      expect(await tryClaimVirusTotalWork(db, { skillId: 'one', status: 'pending_lookup' })).toBe(false);
      expect(await loadPendingSkills(db, Date.now())).toEqual([]);
      expect(sqlite.prepare("SELECT vt_eligibility FROM skill_security_state WHERE skill_id='one'").get())
        .toMatchObject({ vt_eligibility: 'skipped_visibility' });
    } finally { sqlite.close(); }
  });

  it.each([
    { stage: 'read', expected: [] },
    { stage: 'lookup', expected: ['GET'] },
    { stage: 'revision change', expected: ['GET'] },
    { stage: 'unchanged public skill', expected: ['GET', 'POST'] },
  ])('limits VirusTotal requests to current public content ($stage)', async ({ stage, expected }) => {
    const { sqlite, env, get } = setup('public', stage === 'read');
    try {
      sqlite.exec(`INSERT INTO skill_security_state(skill_id,vt_eligibility,vt_status)
        VALUES('one','eligible','pending_lookup')`);
      const request = vi.fn(async (_url: string, options?: RequestInit) => {
        if (options?.method === 'POST') return Response.json({ data: { id: 'scan' } });
        if (stage === 'lookup') sqlite.exec("UPDATE skills SET visibility='private' WHERE id='one'");
        if (stage === 'revision change') sqlite.exec("UPDATE skills SET updated_at=updated_at+1 WHERE id='one'");
        return new Response(null, { status: 404 });
      });
      vi.stubGlobal('fetch', request);
      await virusTotal.scheduled({} as never, { ...env, VIRUSTOTAL_API_KEY: 'fixture' } as never, {} as never);
      expect(get).toHaveBeenCalled();
      expect(request.mock.calls.map(([, options]) => options?.method || 'GET'))
        .toEqual(expected);
    } finally { sqlite.close(); }
  });

  it('does not claim stale VirusTotal work after the skill is hidden', async () => {
    const { sqlite, db } = setup('private');
    try {
      sqlite.exec(`INSERT INTO skill_security_state(skill_id,vt_eligibility,vt_status)
        VALUES('one','eligible','pending_upload')`);
      const params = { skillId: 'one', status: 'pending_upload' };
      expect(await tryClaimVirusTotalWork(db, params)).toBe(false);
      sqlite.exec("UPDATE skills SET visibility='public' WHERE id='one'");
      expect(await tryClaimVirusTotalWork(db, params)).toBe(true);
    } finally { sqlite.close(); }
  });
});
