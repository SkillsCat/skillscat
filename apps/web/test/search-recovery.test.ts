import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMigratedDb } from './helpers/migrated-db';
import { processRecommendPrecomputeBatch, processSearchPrecomputeBatch, seedMissingPrecomputeState } from '../workers/search-precompute';
import {
  buildMarkSearchDocumentDirtyStatement,
  buildRemoveSearchDocumentStatements,
  buildSearchWriteBatch,
  markSearchDirty,
  markSearchDirtyBatch,
} from '../src/lib/server/ranking/search-precompute';
import { resolveRegistrySearch } from '../src/lib/server/registry/search';
import { GET as suggest } from '../src/routes/api/search/+server';
import { licenseChangeStatements } from '../src/lib/server/cache/license-discovery';
import { loadSkillSecurityGateMap } from '../src/lib/server/security/gate';

function worker(db: D1Database, limit: number) {
  return processSearchPrecomputeBatch({
    DB: db, SEARCH_PRECOMPUTE_MAX_PER_RUN: String(limit),
    SEARCH_MISSING_STATE_SCAN_HOUR_UTC: String((new Date().getUTCHours() + 1) % 24),
  } as never);
}

function registry(db: D1Database, query: string, overrides = {}, user?: string) {
  return resolveRegistrySearch({
    db, request: new Request('https://skills.cat/registry/search'),
    locals: (user ? { auth: async () => ({ user: { id: user } }) } : {}) as App.Locals,
  }, { query, category: '', limit: 10, offset: 0, includePrivate: Boolean(user), ...overrides });
}

function suggestions(db: D1Database, query: string) {
  const url = new URL('https://skills.cat/api/search');
  url.searchParams.set('q', query);
  return suggest({ url, request: new Request(url), platform: { env: { DB: db } } } as never);
}

function expectIndexedWindows(plan: string) {
  // Walking the beginning of each ordered index is intentional. A scan of
  // either base table or any unrelated index would scale with the catalogue.
  const scans = plan.split('\n').filter(line => /^SCAN (s|ss|skills|skill_search_state)\b/.test(line));
  expect(scans.sort()).toEqual([
    'SCAN s USING INDEX skills_public_non_archived_indexed_idx',
    'SCAN skills USING INDEX skills_catalog_top_idx',
    'SCAN skills USING INDEX skills_catalog_trending_idx',
  ]);
  expect(plan).toContain('SEARCH skills USING INDEX skills_public_tier_due_idx (tier=?)');
  expect(plan.match(/SEARCH ss .* \(skill_id=\?\)/g)).toHaveLength(5);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('search indexing under backlog', () => {
  it('indexes new documents, oldest work and undated markers together, without touching future retries', async () => {
    const { sqlite, db, queries } = createMigratedDb();
    try {
      sqlite.exec(`
        WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<1200)
        INSERT INTO skills(id,name,slug,description) SELECT 's'||n, 'Skill '||n, 'acme/'||n, 'quasar'||n FROM seq;
        INSERT INTO skill_search_state(skill_id, dirty, next_update_at, precomputed_at)
        SELECT id, 0, rowid, 1 FROM skills;
        UPDATE skill_search_state SET dirty=1, next_update_at=NULL WHERE skill_id='s99';
        UPDATE skill_search_state SET dirty=1, precomputed_at=NULL, fail_count=1, next_update_at=9999999999999 WHERE skill_id='s100';
      `);
      for (const id of ['s1199', 's1200']) await markSearchDirty(db, id);
      const batch = vi.spyOn(db, 'batch');
      const result = await worker(db, 8);
      expect(result).toEqual({
        attempted: 8, succeeded: 8, skipped: 0, failed: 0,
        skippedBy: { ineligible: 0, timeBudget: 0, superseded: 0, invalid: 0 },
      });
      expect(batch).toHaveBeenCalledTimes(1);
      const q = queries.find(item => item.sql.includes('WITH work AS'))!;
      const plan = sqlite.prepare('EXPLAIN QUERY PLAN ' + q.sql).all(...q.params).map(r => r.detail).join('\n');
      expect(plan).toContain('skill_search_state_pending_document_idx');
      expect(plan).toContain('skill_search_state_due_idx');
      expectIndexedWindows(plan);
      const indexed = sqlite.prepare('SELECT DISTINCT skill_id FROM skill_search_terms').all().map(r => r.skill_id);
      expect(indexed).toEqual(expect.arrayContaining(['s1199', 's1200', 's1', 's99']));
      expect(indexed).not.toContain('s100');
      expect((await registry(db, 'quasar1200')).data.skills[0].id).toBe('s1200');
      expect(sqlite.prepare("SELECT fail_count FROM skill_search_state WHERE skill_id = 's100'").get()?.fail_count).toBe(1);
    } finally { sqlite.close(); }
  });

  it('builds missing popular documents inside a backlog without preempting retries, arrivals or edits', async () => {
    const { db, sqlite, queries } = createMigratedDb();
    try {
      sqlite.exec(`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1500)
        INSERT INTO skills(id,name,slug,description,indexed_at,license_status,quality_status,tier)
          SELECT 's'||i,'Skill '||i,'owner/s'||i,'magnetar'||i,i,'permissive','pending','cold' FROM n;
        UPDATE skills SET quality_status='eligible' WHERE rowid IN (601,602,604);
        UPDATE skills SET trending_score=500 WHERE rowid IN (601,604);
        UPDATE skills SET stars=50000 WHERE rowid IN (602,604);
        UPDATE skills SET tier='hot',next_update_at=rowid WHERE rowid IN (603,604);
        UPDATE skills SET indexed_at=9000 WHERE rowid=620;

        UPDATE skills SET trending_score=5000,stars=90000,tier='hot',quality_status='eligible'
          WHERE rowid BETWEEN 605 AND 614;
        UPDATE skills SET visibility='private' WHERE rowid=605;
        UPDATE skills SET github_hidden_visibility='public' WHERE rowid=606;
        UPDATE skills SET tier='archived' WHERE rowid=607;
        UPDATE skills SET license_status='restricted' WHERE rowid=608;
        UPDATE skills SET license_status='unavailable' WHERE rowid=609;
        UPDATE skills SET visibility='unlisted' WHERE rowid=610;
        INSERT INTO skill_search_state(skill_id,dirty,next_update_at,precomputed_at,algo_version,fail_count)
          SELECT id,1,CASE WHEN rowid=611 THEN 9999999999999 ELSE rowid END,
            CASE WHEN rowid<=600 OR rowid=612 THEN 1 END,
            CASE WHEN rowid<>620 AND (rowid NOT BETWEEN 601 AND 614 OR rowid=613) THEN 'edited' END,
            CASE WHEN rowid=611 THEN 1 ELSE 0 END
          FROM skills;
        UPDATE skill_search_state SET dirty=0 WHERE skill_id='s614';
        INSERT INTO skill_search_terms(skill_id,term,source) VALUES ('s612','existing','name'),('s613','existing','name');
        INSERT INTO skill_search_prefixes(skill_id,prefix) VALUES ('s612','ex'),('s613','ex');
      `);
      const result = await worker(db, 24);
      expect(result).toMatchObject({ attempted: 24, succeeded: 24, failed: 0, skipped: 0 });
      const built = sqlite.prepare("SELECT DISTINCT skill_id FROM skill_search_terms WHERE term<>'existing'").all().map(r => r.skill_id);
      expect(built).toHaveLength(24);
      expect(built).toEqual(expect.arrayContaining(['s1', 's601', 's602', 's603', 's604', 's620', 's1500']));
      for (let n = 605; n <= 614; n++) expect(built).not.toContain('s' + n);
      expect(sqlite.prepare("SELECT fail_count,next_update_at FROM skill_search_state WHERE skill_id='s611'").get())
        .toMatchObject({ fail_count: 1, next_update_at: 9999999999999 });
      const [selection] = queries.filter(item => item.sql.includes('WITH work AS'));
      expect(selection.sql.match(/FROM skills INDEXED BY skills_(?:public_tier_due|catalog_trending|catalog_top)_idx[^;]*?LIMIT 24/g))
        .toHaveLength(3);
      expect((await registry(db, 'magnetar603')).data.skills[0]?.id).toBe('s603');
    } finally { sqlite.close(); }
  });

  it('builds a rotating hot window before it drops out of the next hourly selection', async () => {
    const { db, sqlite, queries } = createMigratedDb();
    try {
      // The hot window has no overlap with recent arrivals or the front
      // of either backlog. The next trending run selects a different set.
      sqlite.exec(`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1500)
        INSERT INTO skills(id, name, slug, indexed_at, tier, next_update_at, quality_status, license_status)
          SELECT 's'||i, 'Release '||i, 'acme/item-'||i, i,
            CASE WHEN i BETWEEN 701 AND 750 THEN 'hot' ELSE 'cool' END,
            i, CASE WHEN i BETWEEN 751 AND 810 THEN 'eligible' ELSE 'pending' END, 'permissive'
          FROM n;
        INSERT INTO skill_search_state(skill_id, dirty, next_update_at, precomputed_at, algo_version)
          SELECT id, 1, rowid, CASE WHEN rowid <= 700 THEN 1 END,
            CASE WHEN rowid <= 700 OR rowid BETWEEN 1001 AND 1200 THEN 'old' END
          FROM skills;
      `);
      const result = await worker(db, 350);
      expect(result).toMatchObject({ succeeded: 350, failed: 0, skipped: 0 });
      const ready = sqlite.prepare(`
        SELECT SUM(s.rowid BETWEEN 701 AND 750) AS hot, SUM(s.rowid <= 700) AS overdue,
          SUM(s.rowid BETWEEN 751 AND 810) AS catalog,
          SUM(s.rowid BETWEEN 1001 AND 1200) AS edits, SUM(s.rowid > 1250) AS recent
        FROM skills s JOIN skill_search_state ss ON ss.skill_id = s.id
        WHERE ss.dirty = 0 AND EXISTS (SELECT 1 FROM skill_search_terms WHERE skill_id = s.id)
          AND EXISTS (SELECT 1 FROM skill_search_prefixes WHERE skill_id = s.id)
      `).get();
      expect(ready?.hot).toBe(50);
      for (const group of ['overdue', 'catalog', 'edits', 'recent']) expect(ready?.[group]).toBeGreaterThan(0);
      const selection = queries.find(q => q.sql.includes('WITH work AS'))!;
      expectIndexedWindows(sqlite.prepare('EXPLAIN QUERY PLAN ' + selection.sql)
        .all(...selection.params).map(r => r.detail).join('\n'));
    } finally { sqlite.close(); }
  });

  it('repairs due popular and ordinary documents even when fingerprints still match', async () => {
    const { db, sqlite, queries } = createMigratedDb();
    try {
      sqlite.exec(`
        INSERT INTO skills(id,name,slug) VALUES ('t','Tangerine','acme/tangerine'),('p','Pear','acme/pear'),
          ('ordinary','Orange','acme/orange'),('retry','Mango','acme/mango'),('future','Plum','acme/plum'),
          ('normal','Melon','acme/melon'),('short','A','a/b');
        UPDATE skills SET quality_status='eligible',trending_score=200 WHERE id IN ('t','future','retry','normal');
        UPDATE skills SET tier='hot' WHERE id='p';
      `);
      await markSearchDirtyBatch(db, ['t', 'p', 'ordinary', 'retry', 'future', 'normal', 'short'], 1);
      expect((await worker(db, 10)).succeeded).toBe(7);
      sqlite.exec(`
        DELETE FROM skill_search_terms WHERE skill_id IN ('t','ordinary','retry');
        DELETE FROM skill_search_prefixes WHERE skill_id IN ('p','future');
        UPDATE skill_search_state SET next_update_at=500, dirty=1;
        UPDATE skill_search_state SET next_update_at=1 WHERE skill_id IN ('ordinary', 'short');
        UPDATE skill_search_state SET next_update_at=9999999999999 WHERE skill_id IN ('future','retry');
        UPDATE skill_search_state SET fail_count=2 WHERE skill_id='retry';
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<100)
          INSERT INTO skills(id,name,slug,indexed_at) SELECT 'old'||i,'Job '||i,'org/old'||i,i FROM n;
        INSERT INTO skill_search_state(skill_id,dirty,next_update_at,precomputed_at,algo_version)
          SELECT id,0,2,1,'older' FROM skills WHERE id LIKE 'old%';
      `);
      queries.length = 0;
      expect(await worker(db, 12)).toMatchObject({ attempted: 12, succeeded: 12, failed: 0, skipped: 0 });
      const present = (table: 'terms' | 'prefixes', id: string) => sqlite.prepare(
        `SELECT 1 FROM skill_search_${table} WHERE skill_id=? LIMIT 1`
      ).get(id);
      expect(present('terms', 't')).toBeTruthy();
      expect(present('terms', 'ordinary')).toBeTruthy();
      expect(present('prefixes', 'p')).toBeTruthy();
      expect(present('terms', 'retry')).toBeUndefined();
      expect(present('prefixes', 'future')).toBeUndefined();
      expect(present('terms', 'short')).toBeUndefined();
      expect(sqlite.prepare("SELECT next_update_at FROM skill_search_state WHERE skill_id='normal'").get()?.next_update_at).toBe(500);
      expect(sqlite.prepare("SELECT fail_count,next_update_at FROM skill_search_state WHERE skill_id='retry'").get())
        .toMatchObject({ fail_count: 2, next_update_at: 9999999999999 });
      const q = queries.find(item => item.sql.includes('WITH work AS'))!;
      const plan = sqlite.prepare('EXPLAIN QUERY PLAN ' + q.sql).all(...q.params).map(r => r.detail).join('\n');
      expect(plan).not.toMatch(/SCAN skill_search_(terms|prefixes)\b/);
      expect(plan).toMatch(/SEARCH skill_search_terms .*\(skill_id=\?\)/);
      expect(plan).toMatch(/SEARCH skill_search_prefixes .*\(skill_id=\?\)/);
    } finally { sqlite.close(); }
  });

  it('interleaves initial builds, overdue records and a newer burst of edits', async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      sqlite.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<30)
        INSERT INTO skills(id,name,slug) SELECT 's'||i,'Skill '||i,'owner/s'||i FROM n;
        INSERT INTO skill_search_state(skill_id,dirty,next_update_at,precomputed_at,algo_version)
          SELECT id,1,rowid,CASE WHEN rowid<=20 THEN 1 END,CASE WHEN rowid!=21 THEN 'existing' END FROM skills;`);
      expect((await worker(db, 10)).succeeded).toBe(10);
      const built = sqlite.prepare('SELECT skill_id FROM skill_search_state WHERE dirty=0').all().map(r => r.skill_id);
      expect(built).toEqual(expect.arrayContaining(['s21', 's30', 's1']));
    } finally { sqlite.close(); }
  });

  it('finds new skills even after edits fill the entire pending document window', async () => {
    const { db, sqlite, queries } = createMigratedDb();
    try {
      sqlite.exec(`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1200)
        INSERT INTO skills(id,name,slug,indexed_at)
          SELECT 's'||i,'Exercise '||i,'owner/s'||i, CASE WHEN i BETWEEN 401 AND 403 THEN 5000+i ELSE i END FROM n;
        INSERT INTO skill_search_state(skill_id, dirty, next_update_at, precomputed_at, algo_version)
          SELECT id,1,rowid,CASE WHEN rowid<=400 THEN 1 END,CASE WHEN rowid NOT BETWEEN 401 AND 403 THEN 'edited' END FROM skills;
        UPDATE skill_search_state SET fail_count=1, next_update_at=9999999999999 WHERE skill_id='s402';
        UPDATE skills SET visibility='private' WHERE id='s403';
      `);
      expect((await worker(db, 10)).succeeded).toBe(10);
      const built = sqlite.prepare('SELECT skill_id FROM skill_search_state WHERE dirty=0').all().map(r => r.skill_id);
      expect(built).toEqual(expect.arrayContaining(['s401', 's1200', 's1']));
      expect(built).not.toContain('s402');
      expect(built).not.toContain('s403');
      const q = queries.find(item => item.sql.includes('WITH work AS'))!;
      const plan = sqlite.prepare('EXPLAIN QUERY PLAN ' + q.sql).all(...q.params).map(r => r.detail).join('\n');
      expect(plan).toContain('skills_public_non_archived_indexed_idx');
      expectIndexedWindows(plan);
    } finally { sqlite.close(); }
  });

  it('retains unchanged postings while removing obsolete entries and revising weights', async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(100);
      sqlite.exec(`INSERT INTO skills(id,name,slug) VALUES ('a','Unchanged Oldalpha','one/fixed');
        INSERT INTO skill_categories VALUES ('a','git');`);
      await markSearchDirty(db, 'a');
      await worker(db, 10);
      sqlite.exec(`UPDATE skill_search_terms SET weight=0 WHERE term='git';
        UPDATE skill_search_prefixes SET source='stale' WHERE prefix='git';
        UPDATE skills SET name='Unchanged Newbeta';`);
      clock.mockReturnValue(200);
      await markSearchDirty(db, 'a');
      expect((await worker(db, 10)).succeeded).toBe(1);
      for (const [table, column] of [['terms','term'],['prefixes','prefix']]) {
        const find = sqlite.prepare(`SELECT created_at AS created, updated_at AS updated, source, weight
          FROM skill_search_${table} WHERE skill_id='a' AND ${column}=?`);
        expect(find.get(column === 'term' ? 'unchanged' : 'unch')).toMatchObject({ created: 100, updated: 100 });
        expect(find.get(column === 'term' ? 'oldalpha' : 'old')).toBeUndefined();
        expect(find.get(column === 'term' ? 'newbeta' : 'new')).toMatchObject({ created: 200, updated: 200 });
        const changed = find.get('git');
        expect(changed).toMatchObject({ created: 100, updated: 200 });
        expect(changed!.source).not.toBe('stale');
        expect(Number(changed!.weight)).toBeGreaterThan(0);
      }
    } finally { sqlite.close(); }
  });

  it('replaces postings using the entire skill and token pair and keeps stale or untouched rows intact', async () => {
    const { db, sqlite, queries } = createMigratedDb();
    try {
      const ids = ['a', 'ab', 'x"y', 'empty', 'stale', 'untouched'];
      const seed = sqlite.prepare('INSERT INTO skills(id,name,slug) VALUES (?,?,?)');
      for (const id of ids) seed.run(id, 'Example', 'owner/' + id);
      sqlite.exec(`
        INSERT INTO skill_search_state(skill_id,updated_at) SELECT id,100 FROM skills;
        INSERT INTO skill_search_terms(skill_id,term,created_at)
          SELECT id,'bc',1 FROM skills UNION ALL SELECT id,'shared',1 FROM skills;
        INSERT INTO skill_search_prefixes(skill_id,prefix,created_at)
          SELECT skill_id,term,1 FROM skill_search_terms;
      `);
      const byId: Record<string, string[]> = {
        a: ['shared'], ab: ['c'], 'x"y': ['shared', '123', '漢字', 'null', 'x"y'], empty: [], stale: ['discard'],
      };
      const writes = Object.entries(byId).map(([skillId, values]) => ({
        skillId, revision: skillId === 'stale' ? 99 : 100, tier: 'hot', algoVersion: 'v1', score: 1,
        document: {
          terms: values.map(term => ({ term, source: 'name', weight: 1 })),
          prefixes: values.map(prefix => ({ prefix, source: 'name', weight: 1 })),
        },
      }));
      await db.batch(buildSearchWriteBatch(db, writes, 200));
      for (const [table, key] of [['terms','term'], ['prefixes','prefix']]) {
        const values = sqlite.prepare(`SELECT ${key} AS value FROM skill_search_${table} WHERE skill_id=?`);
        for (const id of ids) {
          const expected = id === 'untouched' || id === 'stale' ? ['bc', 'shared'] : byId[id];
          expect(values.all(id).map(row => row.value).sort()).toEqual([...expected].sort());
        }
        expect(sqlite.prepare(`SELECT created_at FROM skill_search_${table}
          WHERE skill_id='a' AND ${key}='shared'`).get()?.created_at).toBe(1);
        const q = queries.find(item => item.sql.includes(`DELETE FROM skill_search_${table}`))!;
        const plan = sqlite.prepare('EXPLAIN QUERY PLAN ' + q.sql).all(...q.params).map(row => row.detail).join('\n');
        expect(plan).toContain(`SEARCH skill_search_${table} USING INDEX skill_search_${table}_skill_idx`);
        expect(q.sql).not.toMatch(/AND\s+\(skill_id, (term|prefix)\) NOT IN/);
      }
    } finally { sqlite.close(); }
  });

  it('bounds large transactions and spaces out slow D1 writes within the scheduled budget', async () => {
    const { db, sqlite, queries } = createMigratedDb();
    vi.useFakeTimers({ now: 1000 });
    try {
      const text = Array.from({ length: 110 }, (_, i) => 'complexity' + i).join(' ');
      const insert = sqlite.prepare('INSERT INTO skills(id,name,slug,description) VALUES (?,?,?,?)');
      const ids = Array.from({ length: 20 }, (_, i) => 'skill' + i);
      for (const id of ids) insert.run(id, 'Title ' + id, 'team/' + id, text);
      await markSearchDirtyBatch(db, ids);
      const original = db.batch.bind(db);
      const starts: number[] = [];
      vi.spyOn(db, 'batch').mockImplementation(async statements => {
        starts.push(Date.now());
        const result = await original(statements);
        vi.setSystemTime(Date.now() + 200);
        return result;
      });
      const pending = worker(db, 20);
      await vi.runAllTimersAsync();
      expect((await pending).succeeded).toBe(20);
      expect(starts.length).toBeGreaterThan(2);
      expect(starts[1] - starts[0]).toBe(500);
      const inserts = queries.filter(q => /INSERT INTO skill_search_(terms|prefixes) /.test(q.sql));
      const entries = inserts.map(q => (JSON.parse(String(q.params[0])) as [string, number, unknown[]][])
        .reduce((n, row) => n + row[2].length, 0));
      for (let i = 0; i < entries.length; i += 2) expect(entries[i] + entries[i+1]).toBeLessThan(576);
    } finally { vi.useRealTimers(); sqlite.close(); }
  });

  it('does not bisect overloaded writes or consume document retries', async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      sqlite.exec(`INSERT INTO skills(id,name,slug) VALUES ('a','First','test/a'),('b','Second','test/b');`);
      await markSearchDirtyBatch(db, ['a','b']);
      const batch = vi.spyOn(db, 'batch').mockRejectedValueOnce(new Error('D1_ERROR: D1 DB is overloaded. Too many requests queued.'));
      await expect(worker(db, 20)).rejects.toThrow('overloaded');
      expect(batch).toHaveBeenCalledOnce();
      expect(sqlite.prepare('SELECT COUNT(*) AS n FROM skill_search_state WHERE dirty=1 AND fail_count=0').get()).toEqual({ n: 2 });
      expect((await worker(db, 20)).succeeded).toBe(2);
    } finally { sqlite.close(); }
  });

  it.each([true, false])('retries one overloaded scheduled recommendation read after a cooldown (recovered: %s)', async recovered => {
    vi.useFakeTimers();
    try {
      const error = new Error('D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window');
      const all = vi.fn().mockRejectedValue(error);
      if (recovered) all.mockRejectedValueOnce(error).mockResolvedValueOnce({ results: [] });
      const read = processRecommendPrecomputeBatch({
        DB: { prepare: () => ({ bind: () => ({ all }) }) }, R2: {}, RECOMMEND_PRECOMPUTE_ENABLED: '1',
        RECOMMEND_MISSING_STATE_SCAN_HOUR_UTC: String((new Date().getUTCHours() + 1) % 24),
      } as never);
      const assertion = recovered ? expect(read).resolves.toMatchObject({ attempted: 0 })
        : expect(read).rejects.toThrow('Recommend precompute query failed');
      await vi.advanceTimersByTimeAsync(9999);
      expect(all).toHaveBeenCalledOnce();
      await vi.runAllTimersAsync();
      await assertion;
      expect(all).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it('distinguishes a spent time budget and resumes unattempted work next run', async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      sqlite.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<20)
        INSERT INTO skills(id,name,slug) SELECT 'a'||i,'Document'||i,'team/'||i FROM n`);
      await markSearchDirtyBatch(db, Array.from({ length: 20 }, (_, i) => 'a' + (i + 1)));
      const commit = db.batch.bind(db);
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
      vi.spyOn(db, 'batch').mockImplementationOnce(async statements => {
        const result = await commit(statements);
        clock.mockReturnValue(now + 61_000);
        return result;
      });
      const result = await worker(db, 20);
      expect(result).toMatchObject({ succeeded: 12, failed: 0, skipped: 8, skippedBy: { timeBudget: 8, ineligible: 0 } });
      expect((await worker(db, 20)).succeeded).toBe(8);
    } finally { sqlite.close(); }
  });

  it('bounds retries during a sustained D1 write outage and leaves remaining work pending', async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      const ids = Array.from({ length: 20 }, (_, i) => 'a' + i);
      for (const id of ids) sqlite.prepare('INSERT INTO skills(id,name,slug) VALUES (?,?,?)').run(id, id, 'team/' + id);
      await markSearchDirtyBatch(db, ids);
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const batch = vi.spyOn(db, 'batch').mockRejectedValue(new Error('D1 write unavailable'));
      await expect(worker(db, 20)).rejects.toThrow('repeatedly failed');
      expect(batch.mock.calls.length).toBeLessThan(15);
      expect(sqlite.prepare('SELECT COUNT(*) AS n FROM skill_search_state WHERE dirty=1').get()?.n).toBe(20);
      batch.mockRestore();
      expect((await worker(db, 20)).succeeded).toBe(15);
      sqlite.exec('UPDATE skill_search_state SET next_update_at=1 WHERE fail_count>0');
      expect((await worker(db, 20)).succeeded).toBe(5);
    } finally { sqlite.close(); }
  });

  it('isolates write failures and retains both old indexes until a successful retry', async () => {
    const { sqlite, db } = createMigratedDb();
    try {
      sqlite.exec("INSERT INTO skills(id,name,slug) VALUES('a','Oldalpha','one/a'), ('b','Oldbeta','two/b')");
      await markSearchDirtyBatch(db, ['a', 'b']);
      expect((await worker(db, 10)).succeeded).toBe(2);
      sqlite.exec(`
        UPDATE skills SET name='Fresh'||id;
        CREATE TRIGGER reject_beta BEFORE INSERT ON skill_search_prefixes WHEN NEW.skill_id='b'
          BEGIN SELECT RAISE(ABORT,'write failed'); END;
      `);
      await markSearchDirtyBatch(db, ['a', 'b']);
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect(await worker(db, 10)).toMatchObject({ attempted: 2, succeeded: 1, skipped: 0, failed: 1 });
      expect(sqlite.prepare("SELECT term FROM skill_search_terms WHERE skill_id='b' AND source='name'").get()?.term).toBe('oldbeta');
      expect(sqlite.prepare("SELECT prefix FROM skill_search_prefixes WHERE skill_id='b' AND prefix='old'").get()).toBeTruthy();
      expect(sqlite.prepare("SELECT term FROM skill_search_terms WHERE skill_id='a' AND source='name'").get()?.term).toBe('fresha');
      expect((await worker(db, 10)).attempted).toBe(0);
      sqlite.exec("DROP TRIGGER reject_beta; UPDATE skill_search_state SET next_update_at=1 WHERE skill_id='b'");
      expect((await worker(db, 10)).succeeded).toBe(1);
      expect(sqlite.prepare("SELECT term FROM skill_search_terms WHERE skill_id='b' AND source='name'").get()?.term).toBe('freshb');
    } finally { sqlite.close(); }
  });

  it('retires withdrawn documents and picks up a restored license without waiting for a full sweep', async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      sqlite.exec("INSERT INTO skills(id,name,slug) VALUES ('one','Falcon','acme/falcon')");
      await markSearchDirty(db, 'one');
      expect((await worker(db, 10)).succeeded).toBe(1);
      sqlite.exec(`UPDATE skills SET license_status = 'unavailable';
        UPDATE skill_search_state SET next_update_at=1`);
      expect(await worker(db, 10)).toMatchObject({ skipped: 1, skippedBy: { ineligible: 1 } });
      for (const table of ['terms','prefixes','state']) {
        expect(sqlite.prepare(`SELECT 1 FROM skill_search_${table} LIMIT 1`).get()).toBeUndefined();
      }
      // A stale license observation cannot re-arm the queue.
      await db.batch(licenseChangeStatements(db, 'one', 'unknown', { sql: 'slug = ?', values: ['old'] }));
      expect((await worker(db, 10)).attempted).toBe(0);
      await db.batch([
        ...licenseChangeStatements(db, 'one', 'redistributable', { sql: 'slug = ?', values: ['acme/falcon'] }),
        db.prepare("UPDATE skills SET license_status = 'redistributable' WHERE id='one'"),
      ]);
      expect((await worker(db, 10)).succeeded).toBe(1);
      expect(sqlite.prepare("SELECT term FROM skill_search_terms WHERE term = 'falcon'").get()).toBeTruthy();
    } finally { sqlite.close(); }
  });

  it('retains archived public text while excluding withdrawn rows from metric refreshes', async () => {
    const { db, sqlite, queries } = createMigratedDb();
    try {
      sqlite.exec(`INSERT INTO skills(id,name,slug,description) VALUES
        ('a','Archived','one/a','hummingbird'),('b','Private','two/b','confidential'),
        ('c','Unavailable','three/c','hidden'),('d','Active','four/d','current');
        UPDATE skills SET visibility='private' WHERE id='b';
        UPDATE skills SET license_status='unavailable' WHERE id='c'`);
      await markSearchDirtyBatch(db, ['a', 'b', 'c', 'd', 'a', 'gone']);
      expect((await worker(db, 10)).succeeded).toBe(2);
      sqlite.exec("UPDATE skills SET tier='archived' WHERE id='a'; UPDATE skill_search_state SET next_update_at=1 WHERE skill_id='a'");
      expect(await worker(db, 10)).toMatchObject({ skipped: 1, skippedBy: { ineligible: 1 } });
      queries.length = 0;
      await markSearchDirtyBatch(db, ['a', 'b', 'c', 'd']);
      expect(queries).toHaveLength(1);
      expect(sqlite.prepare('SELECT skill_id, dirty FROM skill_search_state').all()).toEqual([{ skill_id: 'd', dirty: 1 }]);
      expect((await registry(db, 'hummingbird')).data.skills.map(s => s.id)).toEqual(['a']);
      expect(sqlite.prepare("SELECT 1 FROM skill_search_prefixes WHERE skill_id='a' LIMIT 1").get()).toBeTruthy();
    } finally { sqlite.close(); }
  });

  it('leaves a newer content edit pending, without erasing the previous searchable version', async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      sqlite.exec("INSERT INTO skills(id,name,slug) VALUES ('one','Original','acme/name')");
      await markSearchDirty(db, 'one');
      await worker(db, 10);
      sqlite.exec("UPDATE skills SET name='Intermediate'");
      await markSearchDirty(db, 'one');
      const commit = db.batch.bind(db);
      vi.spyOn(db, 'batch').mockImplementationOnce(async statements => {
        sqlite.exec("UPDATE skills SET name='Latest'");
        await markSearchDirty(db, 'one');
        return commit(statements);
      });
      expect(await worker(db, 10)).toMatchObject({ succeeded: 0, skipped: 1, skippedBy: { superseded: 1 } });
      const name = () => sqlite.prepare("SELECT term FROM skill_search_terms WHERE skill_id='one' AND source='name'").get()?.term;
      expect(name()).toBe('original');
      expect(sqlite.prepare("SELECT dirty FROM skill_search_state WHERE skill_id='one'").get()?.dirty).toBe(1);
      expect((await worker(db, 10)).succeeded).toBe(1);
      expect(name()).toBe('latest');
    } finally { sqlite.close(); }
  });

  it('repairs missing terms or prefixes even with a matching fingerprint, without touching healthy scores or retries', async () => {
    const { db, sqlite, queries } = createMigratedDb();
    try {
      sqlite.exec(`
        INSERT INTO skills(id,name,slug) VALUES ('t','Tangerine','acme/tangerine'),('p','Pear','acme/pear'),
          ('ok','Orange','acme/orange'),('retry','Mango','acme/mango'),('short','A','a/b');
      `);
      await markSearchDirtyBatch(db, ['t', 'p', 'ok', 'retry', 'short'], 1);
      await worker(db, 10);
      sqlite.exec(`
        DELETE FROM skill_search_terms WHERE skill_id IN ('t','retry');
        DELETE FROM skill_search_prefixes WHERE skill_id = 'p';
        UPDATE skill_search_state SET fail_count=2, next_update_at=9999999999999, dirty=1 WHERE skill_id='retry';
        INSERT INTO skills(id,name,slug) VALUES ('new','Melon','acme/melon');
        INSERT INTO skills(id,name,slug,visibility) VALUES ('secret','Secret','acme/secret','private');
      `);
      const put = vi.fn();
      const env = { DB: db, R2: { get: async () => null, put } } as never;
      queries.length = 0;
      await seedMissingPrecomputeState(env, 'search', 500, 500, 2);
      expect(queries).toHaveLength(3);
      for (const q of queries) {
        const plan = sqlite.prepare('EXPLAIN QUERY PLAN ' + q.sql).all(...q.params).map(row => row.detail).join('\n');
        expect(plan).not.toMatch(/SCAN (?:skills|s|state|skill_search_state|skill_search_prefixes|skill_search_terms)\b/);
      }
      expect(put).toHaveBeenCalledTimes(1);
      expect(sqlite.prepare(`
        SELECT skill_id FROM skill_search_state WHERE dirty=1 AND algo_version IS NULL ORDER BY skill_id
      `).all().map(r => r.skill_id)).toEqual(['new', 'p', 't']);
      expect(sqlite.prepare("SELECT fail_count, next_update_at FROM skill_search_state WHERE skill_id='retry'").get())
        .toMatchObject({ fail_count: 2, next_update_at: 9999999999999 });
      expect(await worker(db, 10)).toMatchObject({ succeeded: 3, failed: 0 });
      expect(sqlite.prepare("SELECT term FROM skill_search_terms WHERE skill_id='t' AND term='tangerine'").get()).toBeTruthy();
      expect(sqlite.prepare("SELECT prefix FROM skill_search_prefixes WHERE skill_id='p' AND prefix='pe'").get()).toBeTruthy();
      queries.length = 0;
      await seedMissingPrecomputeState(env, 'search', 500, 500, 3);
      expect(queries).toHaveLength(1);
    } finally { sqlite.close(); }
  });

  it('advances only after a committed seed and runs on the next UTC date even if the cron is earlier', async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      sqlite.exec(`
        INSERT INTO skills(id,name,slug,tier) VALUES ('a','Apple','acme/apple','hot'),('b','Banana','acme/banana','hot');
      `);
      let cursor: string | null = null;
      const put = vi.fn(async (_: string, json: string) => { cursor = json; });
      const env = { DB: db, R2: { get: async () => cursor ? { json: () => JSON.parse(cursor!) } : null, put } } as never;
      const run = (at: number) => seedMissingPrecomputeState(env, 'recommend', 10, 1, at);
      const now = Date.UTC(2026, 11, 26, 3, 15, 25);
      vi.spyOn(db, 'batch').mockRejectedValueOnce(new Error('Write failed'));
      await expect(run(now)).rejects.toThrow('Write failed');
      expect(put).not.toHaveBeenCalled();
      await run(now);
      await run(now + 3000);
      expect(put).toHaveBeenCalledTimes(1);
      await run(now + 86_400_000 - 10_000);
      expect(put).toHaveBeenCalledTimes(2);
      expect(sqlite.prepare('SELECT COUNT(*) AS n FROM skill_recommend_state').get()?.n).toBe(2);
    } finally { sqlite.close(); }
  });

  it('processes the regular queue if the daily cursor is unavailable', async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      sqlite.exec("INSERT INTO skills(id,name,slug) VALUES ('a','Apple','acme/apple')");
      await markSearchDirty(db, 'a', 1);
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      const result = await processSearchPrecomputeBatch({
        DB: db, R2: { get: async () => { throw new Error('R2 unavailable'); } },
        SEARCH_MISSING_STATE_SCAN_HOUR_UTC: String(new Date().getUTCHours()),
      } as never);
      expect(result.succeeded).toBe(1);
      expect(log).toHaveBeenCalledWith(expect.stringContaining('maintenance failed'), expect.any(Error));
    } finally { sqlite.close(); }
  });

  it('does not acknowledge false success when a schema probe fails', async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      sqlite.exec("INSERT INTO skills(id,name,slug) VALUES ('one','Falcon','acme/falcon')");
      await markSearchDirty(db, 'one');
      vi.spyOn(db, 'prepare').mockImplementationOnce(() => { throw new Error('D1 unavailable'); });
      await expect(worker(db, 10)).rejects.toThrow('D1 unavailable');
      expect(sqlite.prepare("SELECT dirty FROM skill_search_state WHERE skill_id='one'").get()?.dirty).toBe(1);
      expect((await worker(db, 10)).succeeded).toBe(1);
    } finally { sqlite.close(); }
  });

  it('keeps grouped writes indexed even with many unrelated documents', async () => {
    const { db, sqlite, queries } = createMigratedDb();
    try {
      sqlite.exec(`WITH RECURSIVE seq(n) AS (VALUES (1) UNION ALL SELECT n+1 FROM seq WHERE n<1200)
        INSERT INTO skills(id,name,slug) SELECT 's'||n,'Skill '||n,'acme/'||n FROM seq;
        INSERT INTO skill_search_state(skill_id,dirty,next_update_at) SELECT id,1,rowid FROM skills`);
      await worker(db, 12);
      const writes = queries.filter(q => q.sql.includes('FROM json_each(?) d'));
      expect(writes.length).toBe(5);
      for (const q of writes) {
        const plan = sqlite.prepare('EXPLAIN QUERY PLAN ' + q.sql).all(...q.params).map(r => r.detail).join('\n');
        expect(plan).not.toMatch(/SCAN (?:skills|s|ss|skill_search_state|skill_search_prefixes|skill_search_terms)\b/);
      }
    } finally { sqlite.close(); }
  });

  it('withdraws indexes on unpublish and rebuilds on republication', async () => {
    const { sqlite, db } = createMigratedDb();
    try {
      sqlite.exec("INSERT INTO skills(id,name,slug) VALUES('a','Example','one/a')");
      await markSearchDirty(db, 'a');
      await worker(db, 10);
      await db.batch([db.prepare("UPDATE skills SET visibility='private' WHERE id='a'"), ...buildRemoveSearchDocumentStatements(db, 'a')]);
      await markSearchDirty(db, 'a');
      for (const table of ['terms','prefixes','state']) {
        expect(sqlite.prepare(`SELECT 1 FROM skill_search_${table} WHERE skill_id='a'`).get()).toBeUndefined();
      }
      await db.batch([db.prepare("UPDATE skills SET visibility='public' WHERE id='a'"), buildMarkSearchDocumentDirtyStatement(db, 'a', Date.now())]);
      expect((await worker(db, 10)).succeeded).toBe(1);
    } finally { sqlite.close(); }
  });
});

describe('search admission, recall and D1 limits', () => {
  it('excludes blocked rows before pagination and applies the same rule to suggestions', async () => {
    const { sqlite, db, queries } = createMigratedDb();
    try {
      sqlite.exec(`
        WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<15)
        INSERT INTO skills(id,name,slug,trending_score) SELECT 's'||n,'Unique '||n,'acme/'||n,100-n FROM seq;
        INSERT INTO skills(id,name,slug,trending_score,github_hidden_visibility)
          VALUES('withdrawn', 'Unique repo', 'acme/old', 1000, 'public');
        INSERT INTO skill_security_state(skill_id,current_risk_level,report_risk_level,vt_last_stats) VALUES
          ('s1','fatal','low',NULL), ('s2',NULL,'fatal',NULL), ('s3',NULL,'low','{"malicious":1}'),
          ('s4','high','low','{"malicious":"1"}'), ('s5','low','low','broken');
      `);
      const result = await registry(db, 'unique');
      expect(result.data.total).toBe(12);
      expect(result.data.skills).toHaveLength(10);
      expect(result.data.skills[0].id).toBe('s4');
      const count = queries.find(q => q.sql.includes('COUNT(*) OVER () AS total'))!;
      expect(queries.filter(q => q.sql.includes('WITH raw_candidates'))).toHaveLength(1);
      const plan = sqlite.prepare('EXPLAIN QUERY PLAN ' + count.sql).all(...count.params).map(r => r.detail).join('\n');
      expect(plan).toContain('skill_security_state_blocked_idx');
      expect((await registry(db, '', { limit: 2 })).data.skills.map(s => s.id)).toEqual(['s4','s5']);
      const page = await registry(db, 'unique', { offset: 10 });
      expect(page.data.skills.map(s => s.id)).toEqual(['s14', 's15']);
      const suggested = await (await suggestions(db, 'unique')).json();
      const ids = suggested.data.skills.map((s: { id: string }) => s.id);
      expect(ids).toContain('s4');
      expect(ids).toContain('s5');
      for (const id of ['s1', 's2', 's3', 'withdrawn']) expect(ids).not.toContain(id);
    } finally { sqlite.close(); }
  });

  it('keeps an unindexed exact name or slug ahead of a full page of popular prefix matches', async () => {
    const { sqlite, db } = createMigratedDb();
    try {
      sqlite.exec(`
        WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<60)
        INSERT INTO skills(id,name,slug,stars,trending_score)
          SELECT 's'||n,'Atlas sample '||n,'apricot/atlas-'||n,70-n,70-n FROM seq;
        INSERT INTO skill_search_prefixes(skill_id,prefix) SELECT id,'atlas' FROM skills;
        INSERT INTO skills(id,name,slug) VALUES ('new','Atlas','apricot/atlas');
      `);
      for (const query of ['Atlas', 'apricot/atlas']) {
        expect((await registry(db, query)).data.skills[0].id).toBe('new');
        const response = await suggestions(db, query);
        expect((await response.json()).data.skills[0].id).toBe('new');
      }
    } finally { sqlite.close(); }
  });

  it('keeps slug paths out of common-term searches, including misses and suggestions', async () => {
    const { sqlite, db, queries } = createMigratedDb();
    try {
      sqlite.exec(`
        WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<250)
        INSERT INTO skills(id,name,slug,trending_score)
          SELECT 'noise'||n,'Popular '||n,'other/item-'||n,500-n FROM seq;
        INSERT INTO skill_search_terms(skill_id,term) SELECT id,'skills' FROM skills;
        INSERT INTO skill_search_prefixes(skill_id,prefix,weight) SELECT id,'skills',10 FROM skills;
        INSERT INTO skills(id,name,slug,trending_score) VALUES
          ('new','Skill Creator','acme/skills/skill-creator',0),
          ('next','Next','acme/skills/skill-creator-extra',500),
          ('hidden','Hidden','acme/skills/skill-creator-hidden',600);
        UPDATE skills SET visibility='private' WHERE id='hidden';
      `);
      const path = 'Acme/skills/skill-creator';
      const first = await registry(db, path, { limit: 1 });
      expect(first.data.total).toBe(2);
      expect(first.data.skills.map(row => row.id)).toEqual(['new']);
      expect((await registry(db, path, { offset: 1 })).data.skills.map(row => row.id)).toEqual(['next']);
      expect((await registry(db, 'acme/skills')).data.total).toBe(2);
      expect((await registry(db, 'acme/skills/missing')).data.total).toBe(0);
      expect((await (await suggestions(db, path)).json()).data.skills.map((row: { id: string }) => row.id))
        .toEqual(['new', 'next']);
      expect(queries.some(q => /FROM skill_search_(terms|prefixes)\b/i.test(q.sql))).toBe(false);
      const page = queries.find(q => q.sql.includes('raw_candidates'))!;
      const plan = sqlite.prepare('EXPLAIN QUERY PLAN ' + page.sql).all(...page.params);
      expect(plan.map(row => row.detail).join('\n')).toContain('skills_visibility_lower_slug_idx');
      expect((await registry(db, 'skills')).data.total).toBe(250);
      sqlite.exec("INSERT INTO skill_search_terms(skill_id,term) VALUES ('new','ci')");
      expect((await registry(db, 'CI/CD')).data.skills.map(row => row.id)).toEqual(['new']);
      expect((await registry(db, 'acme/skills tools')).data.total).toBe(250);
    } finally { sqlite.close(); }
  });

  it('finds long multibyte and 8-token queries and missing short names, with bounded bindings', async () => {
    const { sqlite, db, queries } = createMigratedDb();
    try {
      const name = '中文搜索'.repeat(8);
      sqlite.prepare("INSERT INTO skills(id,name,slug) VALUES ('a',?,'a/long')").run(name);
      sqlite.exec(`
        INSERT INTO skills(id,name,slug) VALUES ('b','Keyword','b/keyword'),('c','Key','c/key');
        INSERT INTO skill_search_prefixes(skill_id,prefix,weight) VALUES ('b','key',10);
        INSERT INTO skill_search_terms(skill_id,term) VALUES ('b','eight');
      `);
      expect((await registry(db, name)).data.skills[0].id).toBe('a');
      expect((await (await suggestions(db, name)).json()).data.skills[0].id).toBe('a');
      expect((await (await suggestions(db, 'key')).json()).data.skills[0].id).toBe('c');
      const long = 'one two three four five six seven eight';
      expect((await (await suggestions(db, long)).json()).data.skills[0].id).toBe('b');
      expect(queries.every(q => q.params.length <= 100 && !/\bLIKE \?/i.test(q.sql))).toBe(true);
    } finally { sqlite.close(); }
  });

  it('never caches a temporary suggestion failure or disables subsequent safety checks', async () => {
    const { sqlite, db } = createMigratedDb();
    try {
      const put = vi.fn(async () => undefined);
      vi.stubGlobal('caches', { default: { match: async () => undefined, put } });
      vi.spyOn(console, 'error').mockImplementation(() => {});
      sqlite.exec(`INSERT INTO skills(id,name,slug) VALUES ('a','Unique','a/one');
        INSERT INTO skill_security_state(skill_id,current_risk_level) VALUES ('a','fatal')`);
      const prepare = db.prepare.bind(db);
      const stub = vi.spyOn(db, 'prepare').mockImplementation(sql => {
        if (sql.includes('skill_security_state')) throw new Error('D1 unavailable');
        return prepare(sql);
      });
      await expect(loadSkillSecurityGateMap(db, ['a'])).rejects.toThrow('D1 unavailable');
      const failure = await suggestions(db, 'unique');
      expect(failure.status).toBe(500);
      expect(failure.headers.get('cache-control')).toBe('no-store');
      expect(put).not.toHaveBeenCalled();
      stub.mockRestore();
      expect((await loadSkillSecurityGateMap(db, ['a'])).map.get('a')?.blocked).toBe(true);
      expect((await suggestions(db, 'unique')).status).toBe(200);
    } finally { sqlite.close(); }
  });

  it('binds the category before private-only text filters for both page and count queries', async () => {
    const { sqlite, db } = createMigratedDb();
    try {
      sqlite.exec(`
        INSERT INTO skills(id,name,slug,description,visibility,owner_id) VALUES
          ('ok','Checklist','a/check','release notes','private','a'),
          ('wrong-tag','Checklist','a/other','release notes','private','a'),
          ('wrong-text','Other','a/docs','unrelated','private','a'),
          ('not-mine','Checklist','b/check','release notes','private','b'),
          ('open','Release Notes','a/public','','public','a');
        INSERT INTO skill_categories(skill_id,category_slug) VALUES
          ('ok','testing'),('wrong-tag','writing'),('wrong-text','testing'),
          ('not-mine','testing'),('open','testing');
      `);
      const input = { category: 'testing', privateOnly: true };
      const match = await registry(db, 'release notes', input, 'a');
      expect(match.data.skills.map(row => row.id)).toEqual(['ok']);
      expect(match.data.total).toBe(1);
      const end = await registry(db, 'release notes', { ...input, offset: 1 }, 'a');
      expect(end.data).toEqual({ skills: [], total: 1 });
      const all = await registry(db, '', input, 'a');
      expect(all.data.skills.map(row => row.id).sort()).toEqual(['ok', 'wrong-text']);
      const mixed = await registry(db, 'release notes', { category: 'testing' }, 'a');
      expect(mixed.data.skills.map(row => row.id).sort()).toEqual(['ok', 'open']);
    } finally { sqlite.close(); }
  });

  it('matches private descriptions only for active members, owners and explicit grantees', async () => {
    const { sqlite, db, queries } = createMigratedDb();
    try {
      sqlite.exec(`
        INSERT INTO user(id,name,email,email_verified,created_at,updated_at)
          VALUES('alice','A','alice@example.org',1,1,1);
        INSERT INTO organizations(id,name,slug,owner_id) VALUES ('org','Team','team','bob');
        INSERT INTO org_members(org_id,user_id) VALUES ('org','alice');
        INSERT INTO skills(id,name,slug,description,visibility,owner_id,org_id) VALUES
          ('mine','Own','alice/own','specialneedle','private','alice',NULL),
          ('team','Team','team/skill','specialneedle','private','bob','org'),
          ('shared','Shared','bob/share','specialneedle','private','bob',NULL),
          ('revoked','Other','bob/other','specialneedle','private','bob',NULL),
          ('link','Link','alice/link','specialneedle','unlisted','alice',NULL),
          ('public','specialneedle','acme/open','','public','alice',NULL);
        INSERT INTO skill_permissions(id,skill_id,grantee_type,grantee_id,granted_by,expires_at) VALUES
          ('ok','shared','email','ALICE@example.org','bob',NULL),
          ('expired','revoked','user','alice','bob',1);
      `);
      const list = async (privateOnly: boolean) => {
        const data = await registry(db, 'specialneedle', { privateOnly }, 'alice');
        expect(data.cacheStatus).toBe('BYPASS');
        expect(data.cacheControl).toBe('no-store');
        return data.data.skills.map(s => s.id).sort();
      };
      await expect(registry(db, '', { privateOnly: true })).rejects.toMatchObject({ status: 401 });
      expect((await registry(db, 'specialneedle')).data.skills.map(s => s.id)).toEqual(['public']);
      queries.length = 0;
      expect(await list(true)).toEqual(['mine', 'shared', 'team']);
      expect(queries.some(q => q.sql.includes('skill_search_terms'))).toBe(false);
      expect(await list(false)).toEqual(['link','mine','public','shared','team']);
      sqlite.exec('UPDATE user SET email_verified=0');
      expect(await list(true)).toEqual(['mine', 'team']);
      sqlite.exec("DELETE FROM org_members; DELETE FROM skill_permissions;");
      expect(await list(true)).toEqual(['mine']);
    } finally { sqlite.close(); }
  });
});
