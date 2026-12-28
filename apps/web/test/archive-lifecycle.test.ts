import { describe, expect, it, vi } from 'vitest';
import { createMemoryKv, createMigratedDb } from './helpers/migrated-db';
import archive from '../workers/archive';
import resurrection from '../workers/resurrection';
import { monthlyArchiveKey } from '../src/lib/server/skill/archive';
import { computeSha256Hex } from '../src/lib/server/skill/dedup';
import { restoreArchivedSkillFromR2 } from '../src/lib/server/skill/resurrection';
import { buildGithubSkillR2Key } from '../src/lib/skill-path';

function fixture() {
  const { db, sqlite, queries } = createMigratedDb();
  const { kv } = createMemoryKv();
  const content = new Map<string, string>();
  const keys = (id: string) => buildGithubSkillR2Key('demo', id, null, 'SKILL.md');
  const r2 = {
    list: vi.fn(async () => ({ objects: [...content.keys()].map(key => ({ key })), truncated: false })),
    get: vi.fn(async (key: string) => {
      const value = content.get(key);
      return value === undefined ? null : {
        text: async () => value, json: async () => JSON.parse(value), version: '1',
      };
    }),
    head: vi.fn(async (key: string) => content.has(key) ? { version: '1' } : null),
    put: vi.fn(async (key: string, body: string, options?: R2PutOptions) => {
      if (content.has(key) && (options?.onlyIf as R2Conditional | undefined)?.etagDoesNotMatch === '*') return null;
      content.set(key, body);
      return { version: '1' };
    }),
    delete: vi.fn(async (key: string) => { content.delete(key); }),
  };
  const env = { DB: db, KV: kv, R2: r2 as unknown as R2Bucket };
  const run = () => archive.scheduled({} as ScheduledController, env, {} as ExecutionContext);
  const seed = (id: string, age: number, source = 'github') => {
    const created = Date.now() - age * 86_400_000;
    sqlite.prepare(`INSERT INTO skills (id, name, slug, source_type, repo_owner, repo_name, visibility, tier,
      created_at, updated_at, indexed_at) VALUES (?, ?, ?, ?, ?, ?, 'public', 'cold', ?, ?, ?)`)
      .run(id, id, 'demo/' + id, source, source === 'upload' ? null : 'demo', source === 'upload' ? null : id, created, created, created);
    content.set(keys(id), '# ' + id);
  };
  const restore = (skillId: string) => restoreArchivedSkillFromR2({ db, r2: env.R2, skillId });
  const tier = (id: string) => (sqlite.prepare('SELECT tier FROM skills WHERE id = ?').get(id) as { tier: string }).tier;
  return { run, seed, sqlite, r2, keys, content, tier, restore, queries, env };
}

describe('archive lifecycle', () => {
  it('does not interpret missing activity timestamps as years of inactivity', async () => {
    const { run, seed, sqlite, content, tier } = fixture();
    try {
      seed('new-upload', 1, 'upload');
      seed('old-upload', 1500, 'upload');
      seed('new-import', 2);
      seed('recent-publication', 1100);
      seed('unknown-commit', 400);
      seed('inactive', 1100);
      sqlite.exec(`UPDATE skills SET last_commit_at=1 WHERE id='new-import';
        UPDATE skills SET indexed_at=unixepoch()*1000 WHERE id='recent-publication'`);
      await run();
      expect([...content.keys()].filter(key => key.startsWith('archive/'))).toEqual([expect.stringMatching(/\/inactive\.json$/)]);
      expect(tier('new-upload')).toBe('cold');
      expect(tier('old-upload')).toBe('cold');
      expect(tier('new-import')).toBe('cold');
      expect(tier('unknown-commit')).toBe('cold');
      expect(tier('recent-publication')).toBe('cold');
    } finally { sqlite.close(); }
  });

  it('keeps the active file and categories if the database rejects the archive', async () => {
    const { run, seed, sqlite, content, keys, tier } = fixture();
    try {
      seed('inactive', 1100);
      sqlite.exec(`INSERT INTO categories (id,slug,name) VALUES ('cat','testing','Testing');
        INSERT INTO skill_categories(skill_id,category_slug) VALUES ('inactive','testing');
        CREATE TRIGGER interrupt BEFORE DELETE ON skill_categories BEGIN SELECT RAISE(ABORT,'test rollback'); END;`);
      await run();
      expect(tier('inactive')).toBe('cold');
      expect(content.get(keys('inactive'))).toBe('# inactive');
      expect(sqlite.prepare("SELECT category_slug FROM skill_categories WHERE skill_id='inactive'").get()).toEqual({ category_slug: 'testing' });
    } finally { sqlite.close(); }
  });

  it('checks visibility again after copying and does not remove the original on a stale selection', async () => {
    const { run, seed, sqlite, content, keys, tier, r2 } = fixture();
    try {
      seed('race', 1100);
      r2.put.mockImplementationOnce(async (key, value) => {
        content.set(key, value);
        sqlite.exec("UPDATE skills SET visibility='private' WHERE id='race'");
        return { version: '1' };
      });
      await run();
      expect(tier('race')).toBe('cold');
      expect(content.get(keys('race'))).toBe('# race');
    } finally { sqlite.close(); }
  });

  it('does not replay a stale archive over an active or private publication', async () => {
    const { seed, sqlite, r2, content, keys, restore } = fixture();
    try {
      seed('current', 1000);
      content.set('archive/2026/02/current.json', JSON.stringify({ skillMdContent: 'old' }));
      expect(await restore('current')).toBe(false);
      sqlite.exec("UPDATE skills SET visibility='private',tier='archived' WHERE id='current'");
      expect(await restore('current')).toBe(false);
      expect(content.get(keys('current'))).toBe('# current');
      expect(r2.put).not.toHaveBeenCalled();
    } finally { sqlite.close(); }
  });

  it('restores a snapshot with categories and a fresh search document after a transactional retry', async () => {
    const { run, seed, sqlite, content, keys, tier, restore, r2, queries } = fixture();
    try {
      seed('inactive', 1100);
      sqlite.prepare('UPDATE skills SET content_hash=? WHERE id=?').run(await computeSha256Hex('# inactive'), 'inactive');
      sqlite.exec(`
        INSERT INTO categories(id, slug, name) VALUES ('cat', 'testing', 'Testing');
        INSERT INTO skill_categories(skill_id, category_slug) VALUES ('inactive', 'testing');
        INSERT INTO skill_search_state(skill_id, dirty, precomputed_at, created_at, updated_at)
          VALUES ('inactive', 0, 1, 1, 1);
      `);
      await run();
      expect(tier('inactive')).toBe('archived');
      const candidates = queries.find(q => q.sql.includes('skills_public_archive_candidates_idx'))!;
      const plan = sqlite.prepare(`EXPLAIN QUERY PLAN ${candidates.sql}`).all(...candidates.params);
      expect(JSON.stringify(plan).match(/SEARCH skills USING INDEX skills_public_archive_candidates_idx/g)).toHaveLength(4);
      expect(sqlite.prepare('SELECT category_slug FROM skill_categories').all()).toEqual([]);
      const snapshot = [...content.keys()].find(k => k.startsWith('archive/'))!;
      content.delete(keys('inactive'));
      sqlite.exec(`CREATE TRIGGER interrupt_restore BEFORE UPDATE ON skill_search_state
        BEGIN SELECT RAISE(ABORT,'test restore rollback'); END;`);
      await expect(restore('inactive')).rejects.toThrow('test restore rollback');
      expect(tier('inactive')).toBe('archived');
      expect(content.has(snapshot)).toBe(true);
      expect(sqlite.prepare('SELECT category_slug FROM skill_categories').all()).toEqual([]);
      sqlite.exec('DROP TRIGGER interrupt_restore');
      expect(await restore('inactive')).toBe(true);
      expect(tier('inactive')).toBe('cold');
      expect(r2.list).not.toHaveBeenCalled();
      expect(content.has(snapshot)).toBe(false);
      expect(content.get(keys('inactive'))).toBe('# inactive');
      expect(sqlite.prepare('SELECT category_slug FROM skill_categories').all()).toEqual([{ category_slug: 'testing' }]);
      expect(sqlite.prepare('SELECT dirty, precomputed_at FROM skill_search_state').get()).toEqual({ dirty: 1, precomputed_at: null });
    } finally { sqlite.close(); }
  });

  it('supports verified legacy bundles and restores predefined categories without a custom category row', async () => {
    const { run, seed, sqlite, content, keys, tier, restore } = fixture();
    try {
      seed('bundle', 1250);
      const revision = 'e'.repeat(64);
      const markdownHash = await computeSha256Hex('# bundle');
      sqlite.prepare("UPDATE skills SET content_hash=? WHERE id='bundle'").run(revision);
      sqlite.prepare(`INSERT INTO content_hashes(id,skill_id,hash_type,hash_value,created_at)
        VALUES ('f','bundle','full',?,1), ('c','bundle','combined',?,1)`).run(markdownHash, revision);
      sqlite.exec("INSERT INTO skill_categories(skill_id,category_slug) VALUES ('bundle','testing')");
      content.set('skills/demo/bundle/SKILL.md', '# bundle');
      content.delete(keys('bundle'));
      await run();
      expect(tier('bundle')).toBe('archived');
      expect(await restore('bundle')).toBe(true);
      expect(sqlite.prepare("SELECT category_slug FROM skill_categories WHERE skill_id='bundle'").get())
        .toEqual({ category_slug: 'testing' });
      expect(content.get(keys('bundle'))).toBe('# bundle');
    } finally { sqlite.close(); }
  });

  it('leaves missing, mismatched, excluded or edited sources and their files untouched', async () => {
    const { run, seed, sqlite, content, keys, tier, r2 } = fixture();
    try {
      for (const id of ['gone','stale','blocked','pending','edited','downloaded','recent','reclassified']) seed(id, 1100);
      content.delete(keys('gone'));
      sqlite.exec(`
        UPDATE skills SET content_hash='mismatch' WHERE id='stale';
        UPDATE skills SET next_update_at=-1 WHERE id='pending';
        UPDATE skills SET download_count_90d=1 WHERE id='downloaded';
        UPDATE skills SET content_updated_at=unixepoch()*1000 WHERE id='recent';
        INSERT INTO github_index_exclusions(repository) VALUES ('demo/blocked');
        INSERT INTO categories(id,slug,name) VALUES ('cat','testing','Testing');
      `);
      const put = r2.put.getMockImplementation()!;
      r2.put.mockImplementation(async (key, value, options) => {
        if (key.endsWith('/edited.json')) sqlite.exec("UPDATE skills SET commit_sha='revision-2' WHERE id='edited'");
        if (key.endsWith('/reclassified.json')) sqlite.exec("INSERT INTO skill_categories(skill_id,category_slug) VALUES ('reclassified','testing')");
        return put(key, value, options);
      });
      await run();
      expect([...content.keys()].filter(k => k.startsWith('archive/'))).toEqual([]);
      expect(sqlite.prepare("SELECT id FROM skills WHERE tier='archived'").all()).toEqual([]);
      expect(tier('edited')).toBe('cold');
      expect(sqlite.prepare('SELECT category_slug FROM skill_categories').all()).toEqual([{ category_slug: 'testing' }]);
    } finally { sqlite.close(); }
  });

  it('recovers an early tier-only archive through normal restoration only with a verified live file and categories', async () => {
    const { seed, sqlite, content, keys, tier, restore, r2 } = fixture();
    try {
      sqlite.exec("INSERT INTO categories(id, slug, name) VALUES ('cat','testing','Testing')");
      for (const id of ['valid', 'changed', 'older', 'no-hash', 'no-category', 'missing']) {
        seed(id, id === 'older' ? 1000 : 75);
        const hash = id === 'no-hash' ? null : await computeSha256Hex('# ' + id);
        sqlite.prepare("UPDATE skills SET tier='archived',content_hash=? WHERE id=?").run(hash, id);
        if (id !== 'no-category') {
          sqlite.prepare("INSERT INTO skill_categories(skill_id,category_slug) VALUES (?,'testing')").run(id);
        }
      }
      content.set(keys('changed'), 'replaced');
      content.delete(keys('missing'));
      expect(await restore('valid')).toBe(true);
      expect(tier('valid')).toBe('cold');
      expect(r2.list).not.toHaveBeenCalled();
      for (const id of ['changed', 'older', 'no-hash', 'no-category', 'missing']) {
        expect(await restore(id)).toBe(false);
        expect(tier(id)).toBe('archived');
      }
      expect(sqlite.prepare('SELECT skill_id, dirty FROM skill_search_state').all()).toEqual([{ skill_id: 'valid', dirty: 1 }]);
      expect(r2.put).not.toHaveBeenCalled();
      expect(r2.delete).not.toHaveBeenCalled();
    } finally { sqlite.close(); }
  });

  it('rejects foreign or stale snapshots and never clobbers a newer active file', async () => {
    const { seed, sqlite, content, keys, tier, restore } = fixture();
    try {
      seed('source', 1100);
      const now = Date.now();
      sqlite.prepare("UPDATE skills SET tier='archived', updated_at=? WHERE id='source'").run(now);
      const key = monthlyArchiveKey('source', now);
      for (const data of [{ id: 'other' }, { slug: 'other/skill' }, { source_type: 'upload' }, { skillMdContent: 'old' }]) {
        content.set(key, JSON.stringify({ skillMdContent: '# source', ...data }));
        expect(await restore('source')).toBe(false);
        expect(content.get(keys('source'))).toBe('# source');
        expect(content.has(key)).toBe(true);
        expect(tier('source')).toBe('archived');
      }
    } finally { sqlite.close(); }
  });

  it('does not restore a skill withdrawn during the R2 copy', async () => {
    const { seed, run, sqlite, content, keys, r2, tier, restore } = fixture();
    try {
      seed('hidden', 1100);
      await run();
      r2.put.mockImplementationOnce(async () => {
        sqlite.exec("UPDATE skills SET visibility='private' WHERE id='hidden'");
        return null;
      });
      expect(await restore('hidden')).toBe(false);
      expect(tier('hidden')).toBe('archived');
      expect(content.get(keys('hidden'))).toBe('# hidden');
      expect(sqlite.prepare('SELECT skill_id FROM skill_search_state').all()).toEqual([]);
    } finally { sqlite.close(); }
  });

  it('excludes private and non-GitHub records before on-demand or scheduled repository checks', async () => {
    const { seed, sqlite, env, r2, queries } = fixture();
    try {
      seed('personal', 1100, 'upload');
      for (const id of ['private','removed','blocked','restricted','unlisted']) seed(id, 1100);
      sqlite.exec(`
        UPDATE skills SET tier='archived';
        UPDATE skills SET visibility=id WHERE id IN ('private','unlisted');
        UPDATE skills SET github_hidden_visibility='public' WHERE id='removed';
        UPDATE skills SET license_status='restricted' WHERE id='restricted';
        INSERT INTO github_index_exclusions(repository) VALUES ('demo/blocked');
      `);
      const wrapped = { ...env, WORKER_SECRET: 'fixture' };
      const check = (id: unknown) => resurrection.fetch(new Request('https://local.test/check', {
        method: 'POST', body: JSON.stringify({ skillId: id }), headers: { Authorization: 'Bearer fixture' },
      }), wrapped);
      expect((await check({})).status).toBe(400);
      for (const id of ['personal','private','removed','blocked','restricted','unlisted']) {
        expect(await (await check(id)).json()).toEqual({ resurrected: false, reason: 'skill_not_found' });
      }
      await resurrection.scheduled({} as ScheduledController, wrapped, {} as ExecutionContext);
      const page = queries.find(q => q.sql.includes('ORDER BY updated_at, id'))!;
      expect(sqlite.prepare(page.sql).all(...page.params)).toEqual([]);
      expect(r2.get).not.toHaveBeenCalled();
    } finally { sqlite.close(); }
  });
});
