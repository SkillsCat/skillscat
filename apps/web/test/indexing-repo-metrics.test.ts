import { describe, expect, it } from 'vitest';
import { createMigratedDb } from './helpers/migrated-db';
import { createSkill, syncRepoMetricsForGithubSkills } from '../workers/indexing';
import { getSkillBySlug } from '../src/lib/server/db/business/detail';
import { applySkillRefreshUpdates, loadRepoSiblingRefreshUpdates } from '../workers/trending';
import { computeSearchScore } from '../src/lib/server/ranking/search-precompute';
import { findDivergentGithubRepos } from '../workers/shared/trending/repo-metrics-repair';

describe('GitHub repository metrics', () => {
  it('indexes a first skill and shows the same refreshed count on a later sibling and both detail pages', async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      const repo = { id: 3, owner: { login: 'Owner', id: 17, type: 'User' }, name: 'Repo', html_url: 'https://github.com/Owner/Repo',
        stargazers_count: 80, forks_count: 8 } as Parameters<typeof createSkill>[0];
      const create = (path: string) => createSkill(repo, { name: path, description: null },
        { DB: db } as Parameters<typeof createSkill>[2],
        { contentHash: path, lastCommitAt: null, skillMdFirstCommitAt: null, repoCreatedAt: null }, 'sha',
        { files: [], fileTree: [], commitSha: 'sha', indexedAt: new Date().toISOString() }, path);
      const root = await create('');
      expect((await getSkillBySlug({ DB: db }, root.slug))?.stars).toBe(80);
      await syncRepoMetricsForGithubSkills(db, 'owner', 'repo', 72, 7);
      const nested = await create('tools/parser'); // same indexing job still has the old repo response
      for (const { slug } of [root, nested]) {
        expect(await getSkillBySlug({ DB: db }, slug)).toMatchObject({ stars: 72, forks: 7 });
      }
    } finally { sqlite.close(); }
  });
  it('synchronizes every path and visibility, including decreases, zero and legacy NULLs, in one indexed write', async () => {
    const { sqlite, db, queries } = createMigratedDb();
    try {
      sqlite.exec(`INSERT INTO skills(id,name,slug,repo_owner,repo_name,skill_path,stars,forks,visibility,source_type) VALUES
        ('root','n','root','Owner','Repo','',80,8,'public','github'),
        ('nested','n','nested','owner','REPO','a',0,NULL,'private','github'),
        ('unlisted','n','unlisted','owner','repo','b',NULL,5,'unlisted','github'),
        ('fork','n','fork','someone','Repo','',42,6,'public','github'),
        ('upload','n','upload','Owner','Repo','manual',90,9,'public','upload')`);
      await syncRepoMetricsForGithubSkills(db, 'OWNER', 'repo', 0, 1);
      expect(queries).toHaveLength(1);
      const { sql, params } = queries[0];
      const plan = sqlite.prepare('EXPLAIN QUERY PLAN ' + sql).all(...params).map(row => String(row.detail));
      expect(plan.filter(line => line.includes('skills_github_repo_metrics_idx'))).toHaveLength(6);
      expect(plan.some(line => line.startsWith('SCAN skills'))).toBe(false);
      expect(sqlite.prepare('SELECT id,stars,forks FROM skills ORDER BY id').all()).toEqual([
        { id: 'fork', stars: 42, forks: 6 }, { id: 'nested', stars: 0, forks: 1 },
        { id: 'root', stars: 0, forks: 1 }, { id: 'unlisted', stars: 0, forks: 1 },
        { id: 'upload', stars: 90, forks: 9 }
      ]);
      await syncRepoMetricsForGithubSkills(db, 'OWNER', 'repo', 0, 1);
      expect(sqlite.prepare('SELECT changes() AS n').get()?.n).toBe(0);
    } finally { sqlite.close(); }
  });

  it('publishes counts beyond the sibling budget and prevents a stale score refresh from writing them back', async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      sqlite.exec(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<610)
        INSERT INTO skills(id,name,slug,repo_owner,repo_name,skill_path,stars,forks,tier,download_count_7d)
        SELECT 's'||i,'n','slug'||i,'a','r',i,100,0,CASE WHEN i=610 THEN 'archived' ELSE 'cool' END,i FROM seq`);
      const env = { DB: db } as Parameters<typeof applySkillRefreshUpdates>[0];
      const repo = { owner: 'A', name: 'R', stars: 42, forks: 8, pushedAt: null };
      await applySkillRefreshUpdates(env, [], [repo]);
      const stale = { id: 's1', stars: 100, forks: 0, starSnapshots: '[]', score: 5, tier: 'cool' as const, nextUpdateAt: 123 };
      await applySkillRefreshUpdates(env, [stale], []);
      expect(sqlite.prepare('SELECT COUNT(*) AS n FROM skills WHERE stars=42 AND forks=8').get()?.n).toBe(610);
      expect(sqlite.prepare("SELECT tier,download_count_7d FROM skills WHERE id='s610'").get())
        .toEqual({ tier: 'archived', download_count_7d: 610 });
    } finally { sqlite.close(); }
  });

  it('refreshes live search scores without delaying builds, retries or the scheduled full review', async () => {
    const { db, sqlite, queries } = createMigratedDb();
    const env = { DB: db } as Parameters<typeof applySkillRefreshUpdates>[0];
    try {
      const now = Date.now();
      const deadline = now + 120_000;
      for (const id of ['clean','edit','due','retry','raced','new','withdrawn','archiving']) {
        sqlite.prepare(`INSERT INTO skills(id,name,slug,repo_owner,repo_name,skill_path,tier,stars,download_count_30d,
          download_count_90d,access_count_30d,last_commit_at) VALUES (?,'Tool',?,'example','repo',?,'warm',150,21,32,10,?)`)
          .run(id,'example/'+id,id,now-10_000);
        if (id === 'new') continue;
        sqlite.prepare(`INSERT INTO skill_search_state(skill_id,dirty,precomputed_at,algo_version,score,fail_count,next_update_at,updated_at)
          VALUES (?,?,?,'v1:doc',0,?,?,1)`)
          .run(id, ['due','edit','retry'].includes(id) ? 1 : 0, id === 'edit' ? null : 1, id==='retry'?1:0,
            id==='due'||id==='edit' ? 10 : deadline);
      }
      const candidates = await loadRepoSiblingRefreshUpdates(db, [{ owner: 'example', name: 'repo', stars: 150, forks: 3, pushedAt: null }], []);
      sqlite.exec(`UPDATE skills SET download_count_30d=100 WHERE id='raced';
        UPDATE skills SET visibility='private' WHERE id='withdrawn';
        UPDATE skills SET tier='archived' WHERE id='archiving';`);
      await applySkillRefreshUpdates(env, candidates, []);
      const state = sqlite.prepare(`SELECT score,dirty,next_update_at AS due,precomputed_at AS computed,fail_count AS failures
        FROM skill_search_state WHERE skill_id=?`);
      const score = computeSearchScore({
        stars:150, trendingScore:candidates.find(u => u.id==='clean')!.score, tier:'warm',
        downloadCount30d:21, downloadCount90d:32, accessCount30d:10,lastCommitAt:now-10_000,updatedAt:now,
      });
      expect(score).toBeGreaterThan(0);
      expect(state.get('clean')).toEqual({ score, dirty:0, due:deadline, computed:1, failures:0 });
      expect(state.get('due')).toMatchObject({ score, dirty:1, due:10 });
      expect(state.get('edit')).toMatchObject({ score, dirty:1, due:10, computed:null });
      expect(state.get('retry')).toMatchObject({ score, dirty:1, due:deadline, failures:1 });
      expect(state.get('raced')).toMatchObject({ score:0, dirty:1 });
      expect(state.get('withdrawn')).toMatchObject({ score:0, dirty:0 });
      expect(state.get('archiving')).toMatchObject({ score:0, dirty:0 });
      expect(sqlite.prepare("SELECT tier FROM skills WHERE id='archiving'").get()).toEqual({tier:'archived'});
      expect(state.get('new')).toMatchObject({ score, dirty:1, computed:null });
      const q = queries.find(item => item.sql.includes('INSERT INTO skill_search_state'))!;
      const plan = sqlite.prepare('EXPLAIN QUERY PLAN ' + q.sql).all(...q.params).map(r => r.detail).join('\n');
      expect(plan).toContain('id=?');
      expect(plan).not.toMatch(/SCAN (?:s|skills|skill_search_state)\b/);
    } finally { sqlite.close(); }
  });

  it('keeps score changes and search scheduling together across a failed refresh batch', async () => {
    const { db, sqlite } = createMigratedDb();
    const env = { DB: db } as Parameters<typeof applySkillRefreshUpdates>[0];
    const updates = Array.from({ length: 60 }, (_, i) => ({
      id: 's' + i, stars: 24, forks: 1, starSnapshots: '[]', score: 7, tier: 'warm' as const, nextUpdateAt: 900,
    }));
    try {
      sqlite.exec(`
        WITH RECURSIVE seq(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM seq WHERE i<59)
        INSERT INTO skills (id,name,slug,visibility,trending_score,next_update_at)
        SELECT 's'||i,'name','team/s'||i,CASE WHEN i=1 THEN 'private' ELSE 'public' END,1,100 FROM seq;
        CREATE TRIGGER reject_search BEFORE INSERT ON skill_search_state WHEN NEW.skill_id='s55'
        BEGIN SELECT RAISE(ABORT, 'synthetic write failure'); END;
      `);
      const state = sqlite.prepare(`
        SELECT s.trending_score AS score, s.next_update_at AS due, ss.dirty
        FROM skills s LEFT JOIN skill_search_state ss ON ss.skill_id=s.id WHERE s.id=?
      `);
      await expect(applySkillRefreshUpdates(env, updates, [])).rejects.toThrow('synthetic write failure');
      expect(state.get('s0')).toEqual({ score: 7, due: 900, dirty: 1 });
      expect(state.get('s1')).toEqual({ score: 7, due: 900, dirty: null });
      expect(state.get('s55')).toEqual({ score: 1, due: 100, dirty: null });
      sqlite.exec('DROP TRIGGER reject_search');
      await applySkillRefreshUpdates(env, updates, []);
      expect(state.get('s55')).toEqual({ score: 7, due: 900, dirty: 1 });
      expect(sqlite.prepare('SELECT COUNT(*) AS n FROM skill_search_state WHERE dirty=1').get()).toEqual({ n: 59 });
    } finally { sqlite.close(); }
  });

  it('finds divergent cold repositories across a page boundary and advances past a large repository', async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      sqlite.exec(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<127)
        INSERT INTO skills(id,name,slug,repo_owner,repo_name,skill_path)
        SELECT 'a'||i,'n','a'||i,'a','first',i FROM seq;
        WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<600)
        INSERT INTO skills(id,name,slug,repo_owner,repo_name,skill_path,stars,forks)
        SELECT 'b'||i,'n','b'||i,CASE WHEN i=600 THEN 'A' ELSE 'a' END,'middle',i,3,CASE WHEN i=600 THEN 9 ELSE 5 END FROM seq;
        INSERT INTO skills(id,name,slug,repo_owner,repo_name,skill_path,stars) VALUES
          ('z1','n','z1','a','z','1',9),('z2','n','z2','a','z','2',8)`);
      const first = await findDivergentGithubRepos(db, null);
      expect(first).toEqual({ repos: [{ owner: 'a', name: 'middle' }], cursor: { owner: 'a', name: 'middle' } });
      expect(await findDivergentGithubRepos(db, first.cursor)).toEqual({ repos: [{ owner: 'a', name: 'z' }], cursor: null });
    } finally { sqlite.close(); }
  });
});
