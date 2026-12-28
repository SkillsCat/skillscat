import { describe, expect, it, vi } from 'vitest';
import { createMigratedDb } from './helpers/migrated-db';
import { sanitizeSummary } from '../src/lib/seo/summary';
import { getRecommendedSkills } from '../src/lib/server/db/business/recommend';
import {
  markRecommendDirty,
  readRecommendPrecomputedPayload,
} from '../src/lib/server/ranking/recommend-precompute';
import {
  buildSearchDocumentVersion,
  buildSearchPrefixEntries,
  buildSearchTermAndPrefixEntries,
  buildSearchTermEntries,
  markSearchDirtyBatch,
  matchesSearchAlgoVersion,
} from '../src/lib/server/ranking/search-precompute';
import {
  hasValidZhSitemapSummary,
  refreshAllSitemapSnapshots,
  refreshPrioritySitemapSnapshots,
} from '../src/lib/server/seo/sitemap';
import searchPrecomputeWorker, {
  processRecommendPrecomputeBatch,
  processSearchPrecomputeBatch,
} from '../workers/search-precompute';

function createMemoryR2() {
  const objects = new Map<
    string,
    { body: string; customMetadata?: Record<string, string>; uploaded: Date }
  >();
  const puts: string[] = [];
  const heads: string[] = [];

  const r2 = {
    objects,
    puts,
    heads,
    head: vi.fn(async (key: string) => {
      heads.push(key);
      const entry = objects.get(key);
      if (!entry) return null;
      return {
        key,
        uploaded: entry.uploaded,
        customMetadata: entry.customMetadata,
      };
    }),
    get: vi.fn(async (key: string) => {
      const entry = objects.get(key);
      if (!entry) return null;
      return {
        key,
        uploaded: entry.uploaded,
        customMetadata: entry.customMetadata,
        text: async () => entry.body,
        json: async <T>() => JSON.parse(entry.body) as T,
      };
    }),
    put: vi.fn(
      async (
        key: string,
        value: string,
        options?: { customMetadata?: Record<string, string> }
      ) => {
        puts.push(key);
        objects.set(key, {
          body: String(value),
          customMetadata: options?.customMetadata,
          uploaded: new Date(),
        });
        return null;
      }
    ),
    delete: vi.fn(async (key: string) => {
      objects.delete(key);
    }),
    list: vi.fn(async (options?: { prefix?: string }) => {
      const prefix = options?.prefix ?? '';
      const matched = Array.from(objects.keys())
        .filter((key) => key.startsWith(prefix))
        .map((key) => ({ key }));
      return { objects: matched, truncated: false };
    }),
  };

  return r2;
}

describe('search precompute tokenization & content fingerprinting', () => {
  it('produces byte-for-byte identical terms and prefixes across Unicode edge cases without per-token NFKC loops', () => {
    const documents = [
      {
        name: 'React™ Toolkit ﬁleﬀow',
        slug: 'react-toolkit-𠀀𠀁',
        repoOwner: 'ＡＣＭＥ',
        repoName: 'ab𠀀cd-㍱',
        description: `Café résumé İstanbul straße ${'a'.repeat(47)}𠀀x hidden helper`,
        categories: ['automation', 'AI-Agents'],
        tags: ['agentic-workflows', '㉐℡', '中文自动化'],
      },
      {
        name: 'Cloudflare Workers SDK',
        slug: 'cloudflare/workers-sdk',
        repoOwner: 'cloudflare',
        repoName: 'workers-sdk',
        description: 'Build durable edge agents workflows queues storage cache search',
        categories: ['development', 'cloud'],
        tags: ['workers', 'd1', 'r2', 'typescript'],
      },
      {
        name: '',
        slug: null,
        repoOwner: undefined,
        repoName: null,
        description: null,
        categories: [],
        tags: null,
      },
    ];

    for (const doc of documents) {
      const combined = buildSearchTermAndPrefixEntries(doc);
      expect(combined.terms).toEqual(buildSearchTermEntries(doc));
      expect(combined.prefixes).toEqual(buildSearchPrefixEntries(doc));
    }

    const normalizeSpy = vi.spyOn(String.prototype, 'normalize');
    try {
      const asciiDoc = documents[1];
      const result = buildSearchTermAndPrefixEntries(asciiDoc);
      expect(result.terms.length).toBeGreaterThan(5);
      expect(result.prefixes.length).toBeGreaterThan(20);
      // 5 scalar text fields + 2 categories + 4 tags = 11 field normalizations total (not hundreds of per-token/per-prefix calls).
      expect(normalizeSpy.mock.calls.length).toBeLessThanOrEqual(11);
    } finally {
      normalizeSpy.mockRestore();
    }
  });

  it('computes collision-resistant length-delimited 64-bit FNV-1a document versions', () => {
    const base = {
      name: 'React Toolkit',
      slug: 'acme/react-toolkit',
      repoOwner: 'acme',
      repoName: 'react-toolkit',
      description: 'Toolkit for React apps',
      categoriesJson: '["development"]',
      tagsJson: '["react","ui"]',
    };

    const v1 = buildSearchDocumentVersion('v1', base);
    expect(v1).toMatch(/^v1:[0-9a-f]{16}$/);
    expect(buildSearchDocumentVersion('v1', { ...base })).toBe(v1);
    expect(buildSearchDocumentVersion('v2', base)).not.toBe(v1);
    expect(buildSearchDocumentVersion('v1', { ...base, description: 'Updated description' })).not.toBe(v1);
    expect(buildSearchDocumentVersion('v1', { ...base, tagsJson: '["react","ui","new"]' })).not.toBe(v1);

    // Length-delimited boundary check: ["ab", "c"] !== ["a", "bc"]
    const leftBoundary = buildSearchDocumentVersion('v1', { name: 'ab', slug: 'c' });
    const rightBoundary = buildSearchDocumentVersion('v1', { name: 'a', slug: 'bc' });
    expect(leftBoundary).not.toBe(rightBoundary);

    expect(matchesSearchAlgoVersion(v1, 'v1')).toBe(true);
    expect(matchesSearchAlgoVersion('v1', 'v1')).toBe(true);
    expect(matchesSearchAlgoVersion(v1, 'v2')).toBe(false);
    expect(matchesSearchAlgoVersion(null, 'v1')).toBe(false);
  });

  it('does not re-select v1:<hash> skills as algo mismatches, short-circuits unchanged-text score refreshes, and memoizes sqlite_master checks', async () => {
    const { sqlite, db, queries } = createMigratedDb();
    const r2 = createMemoryR2();
    try {
      const now = Date.now();
      sqlite.exec(`
        INSERT INTO skills (
          id, name, slug, repo_owner, repo_name, description,
          visibility, tier, stars, trending_score, indexed_at, updated_at
        ) VALUES
          ('s1', 'Alpha Agent', 'acme/alpha-agent', 'acme', 'alpha-agent', 'Alpha agent workflow', 'public', 'hot', 50, 10, ${now}, ${now}),
          ('s2', 'Beta Builder', 'acme/beta-builder', 'acme', 'beta-builder', 'Beta builder toolkit', 'public', 'warm', 30, 6, ${now}, ${now}),
          ('s3', 'Gamma Guide', 'acme/gamma-guide', 'acme', 'gamma-guide', 'Gamma guide helper', 'public', 'hot', 20, 4, ${now}, ${now});

        INSERT INTO categories (id, name, slug, type, skill_count)
        VALUES ('c1', 'Automation', 'automation', 'predefined', 3);

        INSERT INTO skill_categories (skill_id, category_slug)
        VALUES ('s1', 'automation'), ('s2', 'automation'), ('s3', 'automation');

        INSERT INTO skill_tags (skill_id, tag)
        VALUES ('s1', 'workflow'), ('s2', 'builder'), ('s3', 'guide');
      `);

      await markSearchDirtyBatch(db, ['s1', 's2', 's3'], now - 1000);
      expect(
        sqlite.prepare('SELECT COUNT(*) AS count FROM skill_search_state WHERE dirty = 1').get()
      ).toEqual({ count: 3 });

      queries.length = 0;
      const env = {
        DB: db,
        R2: r2 as unknown as R2Bucket,
        SEARCH_PRECOMPUTE_ALGO_VERSION: 'v1',
        SEARCH_MISSING_STATE_SCAN_HOUR_UTC: String((new Date().getUTCHours() + 12) % 24),
      };

      // Run 1: Initial index build stamps algo_version = "v1:<fnv1a64Hex>" in a single atomic batch per skill.
      const firstRun = await processSearchPrecomputeBatch(env as never);
      expect(firstRun).toMatchObject({ attempted: 3, succeeded: 3, failed: 0, skipped: 0 });

      const firstRunSqliteMasterChecks = queries.filter((q) => q.sql.includes('sqlite_master'));
      expect(firstRunSqliteMasterChecks).toHaveLength(2);

      const statesAfterFirst = sqlite
        .prepare('SELECT skill_id, dirty, next_update_at, algo_version, score FROM skill_search_state ORDER BY skill_id')
        .all() as Array<{
        skill_id: string;
        dirty: number;
        next_update_at: number;
        algo_version: string;
        score: number;
      }>;
      expect(statesAfterFirst).toHaveLength(3);
      for (const state of statesAfterFirst) {
        expect(state.dirty).toBe(0);
        expect(state.next_update_at).toBeGreaterThan(now);
        expect(state.algo_version).toMatch(/^v1:[0-9a-f]{16}$/);
        expect(matchesSearchAlgoVersion(state.algo_version, 'v1')).toBe(true);
      }

      const initialTermCount = (
        sqlite.prepare('SELECT COUNT(*) AS count FROM skill_search_terms').get() as { count: number }
      ).count;
      const initialPrefixCount = (
        sqlite.prepare('SELECT COUNT(*) AS count FROM skill_search_prefixes').get() as { count: number }
      ).count;
      expect(initialTermCount).toBeGreaterThan(0);
      expect(initialPrefixCount).toBeGreaterThan(0);

      // Run 2 (CRITICAL CHECK): Immediately running again with SEARCH_PRECOMPUTE_ALGO_VERSION = "v1"
      // must NOT re-select v1:<hash> rows as algo mismatches, and must NOT re-query sqlite_master.
      queries.length = 0;
      const secondRun = await processSearchPrecomputeBatch(env as never);
      expect(secondRun).toMatchObject({ attempted: 0, succeeded: 0, failed: 0, skipped: 0 });
      expect(queries.filter((q) => q.sql.includes('sqlite_master'))).toHaveLength(0);

      // Run 3: Metrics change (stars + trending refresh) marks skills dirty, while text/categories/tags stay unchanged.
      sqlite.exec(`
        UPDATE skills SET stars = stars + 500, trending_score = trending_score + 40;
      `);
      await markSearchDirtyBatch(db, ['s1', 's2', 's3'], Date.now() - 500);

      queries.length = 0;
      const changes = () => Number(sqlite.prepare('SELECT total_changes() AS count').get()?.count);
      const beforeRefresh = changes();
      const normalizeSpy = vi.spyOn(String.prototype, 'normalize');
      let thirdRun;
      try {
        thirdRun = await processSearchPrecomputeBatch(env as never);
        expect(normalizeSpy).not.toHaveBeenCalled();
      } finally {
        normalizeSpy.mockRestore();
      }

      expect(thirdRun).toMatchObject({ attempted: 3, succeeded: 3, failed: 0, skipped: 0 });
      // The single candidate query checks for missing entries by skill ID.
      // Healthy documents only update their three state rows, with no
      // additional lookups, tokenization or writes to either posting table.
      const postingQueries = queries.filter(q => /skill_search_(terms|prefixes)/.test(q.sql));
      expect(postingQueries).toHaveLength(1);
      expect(postingQueries[0].sql).toContain('WITH work AS');
      expect(postingQueries[0].sql).not.toMatch(/\b(?:INSERT|UPDATE|DELETE)\b/i);
      expect(changes() - beforeRefresh).toBe(3);

      const statesAfterThird = sqlite
        .prepare('SELECT skill_id, dirty, algo_version, score FROM skill_search_state ORDER BY skill_id')
        .all() as Array<{ skill_id: string; dirty: number; algo_version: string; score: number }>;
      for (let i = 0; i < statesAfterThird.length; i++) {
        expect(statesAfterThird[i].dirty).toBe(0);
        expect(statesAfterThird[i].algo_version).toBe(statesAfterFirst[i].algo_version);
        expect(statesAfterThird[i].score).toBeGreaterThan(statesAfterFirst[i].score);
      }
      expect(
        (sqlite.prepare('SELECT COUNT(*) AS count FROM skill_search_terms').get() as { count: number }).count
      ).toBe(initialTermCount);
      expect(
        (sqlite.prepare('SELECT COUNT(*) AS count FROM skill_search_prefixes').get() as { count: number }).count
      ).toBe(initialPrefixCount);

      // Run 4: Text change on s1 invalidates fingerprint and triggers atomic term + prefix + state rewrite.
      sqlite.exec(`
        UPDATE skills SET description = 'Alpha agent workflow with brand new quantum search token' WHERE id = 's1';
      `);
      await markSearchDirtyBatch(db, ['s1'], Date.now() - 500);
      queries.length = 0;

      const fourthRun = await processSearchPrecomputeBatch(env as never);
      expect(fourthRun).toMatchObject({ attempted: 1, succeeded: 1, failed: 0, skipped: 0 });
      expect(queries.some((q) => q.sql.includes('INSERT INTO skill_search_terms'))).toBe(true);
      expect(queries.some((q) => q.sql.includes('INSERT INTO skill_search_prefixes'))).toBe(true);
      const quantumTerm = sqlite
        .prepare("SELECT term FROM skill_search_terms WHERE skill_id = 's1' AND term = 'quantum'")
        .get();
      expect(quantumTerm).toEqual({ term: 'quantum' });
    } finally {
      sqlite.close();
    }
  });
});

describe('in-process recommendation precompute & categoryCountsCache', () => {
  it('computes recommendations in-process without HTTP loopback and memoizes category_public_stats across the batch', async () => {
    const { sqlite, db, queries } = createMigratedDb();
    const r2 = createMemoryR2();
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    try {
      const now = Date.now();
      sqlite.exec(`
        INSERT INTO authors (id, github_id, username, avatar_url)
        VALUES
          ('a1', 1, 'owner1', 'https://avatars.example/1.png'),
          ('a2', 2, 'owner2', 'https://avatars.example/2.png'),
          ('a3', 3, 'owner3', 'https://avatars.example/3.png');

        INSERT INTO categories (id, name, slug, type, skill_count)
        VALUES
          ('c1', 'Automation', 'automation', 'predefined', 2500),
          ('c2', 'Agents', 'agents', 'predefined', 40);

        INSERT INTO skills (
          id, name, slug, description, repo_owner, repo_name,
          visibility, quality_status, license_status, tier,
          stars, forks, trending_score, last_commit_at, updated_at, indexed_at
        ) VALUES
          ('src-1', 'Source 1', 'owner1/source-1', 'Source one skill', 'owner1', 'source-1', 'public', 'eligible', 'redistributable', 'hot', 120, 10, 50, ${now}, ${now}, ${now}),
          ('src-2', 'Source 2', 'owner2/source-2', 'Source two skill', 'owner2', 'source-2', 'public', 'eligible', 'redistributable', 'warm', 90, 8, 35, ${now}, ${now}, ${now}),
          ('src-3', 'Source 3', 'owner3/source-3', 'Source three skill', 'owner3', 'source-3', 'public', 'eligible', 'redistributable', 'hot', 80, 6, 30, ${now}, ${now}, ${now}),
          ('cand-1', 'Candidate 1', 'owner2/cand-1', 'Candidate one', 'owner2', 'cand-1', 'public', 'eligible', 'redistributable', 'hot', 300, 20, 88, ${now}, ${now}, ${now}),
          ('cand-2', 'Candidate 2', 'owner3/cand-2', 'Candidate two', 'owner3', 'cand-2', 'public', 'eligible', 'redistributable', 'hot', 250, 15, 76, ${now}, ${now}, ${now});

        INSERT INTO skill_categories (skill_id, category_slug)
        VALUES
          ('src-1', 'automation'), ('src-1', 'agents'),
          ('src-2', 'automation'), ('src-2', 'agents'),
          ('src-3', 'automation'), ('src-3', 'agents'),
          ('cand-1', 'automation'), ('cand-1', 'agents'),
          ('cand-2', 'automation');

        INSERT INTO skill_tags (skill_id, tag)
        VALUES
          ('src-1', 'mcp'), ('src-2', 'mcp'), ('src-3', 'mcp'),
          ('cand-1', 'mcp'), ('cand-2', 'cli');

        INSERT INTO category_public_stats (
          category_slug, public_skill_count, top_skill_ids_json, license_reviewed, updated_at
        ) VALUES
          ('automation', 2500, '["cand-1","cand-2"]', 1, ${now}),
          ('agents', 40, '["cand-1"]', 1, ${now});
      `);

      await markRecommendDirty(db, 'src-1', now - 1000);
      await markRecommendDirty(db, 'src-2', now - 1000);
      await markRecommendDirty(db, 'src-3', now - 1000);

      queries.length = 0;
      const result = await processRecommendPrecomputeBatch({
        DB: db,
        R2: r2 as unknown as R2Bucket,
        APP_ORIGIN: 'https://skills.cat',
        RECOMMEND_ALGO_VERSION: 'v2',
        RECOMMEND_MISSING_STATE_SCAN_HOUR_UTC: String((new Date().getUTCHours() + 12) % 24),
      } as never);

      expect(result).toEqual({ attempted: 3, succeeded: 3, failed: 0, skipped: 0 });
      expect(fetchSpy).not.toHaveBeenCalled();

      // category_public_stats should only be queried once for ('automation', 'agents') across all 3 skills.
      const categoryStatsQueries = queries.filter((q) => q.sql.includes('FROM category_public_stats'));
      expect(categoryStatsQueries).toHaveLength(1);

      for (const skillId of ['src-1', 'src-2', 'src-3']) {
        const payload = await readRecommendPrecomputedPayload(
          r2 as unknown as R2Bucket,
          skillId,
          'v2'
        );
        expect(payload).not.toBeNull();
        expect(payload?.recommendSkills.length).toBeGreaterThan(0);
        expect(payload?.recommendSkills.length).toBeLessThanOrEqual(6);
        expect(payload?.recommendSkills[0].categories).toEqual([]);

        const state = sqlite
          .prepare('SELECT dirty, algo_version, next_update_at FROM skill_recommend_state WHERE skill_id = ?')
          .get(skillId) as { dirty: number; algo_version: string; next_update_at: number };
        expect(state.dirty).toBe(0);
        expect(state.algo_version).toBe('v2');
        expect(state.next_update_at).toBeGreaterThan(now);
      }

      // Direct unit check on categoryCountsCache sharing in getRecommendedSkills:
      const sharedCache = new Map<string, number>();
      queries.length = 0;
      const firstDirect = await getRecommendedSkills(
        { DB: db },
        'src-1',
        ['automation', 'agents'],
        'owner1',
        6,
        undefined,
        false,
        ['mcp'],
        undefined,
        sharedCache
      );
      const secondDirect = await getRecommendedSkills(
        { DB: db },
        'src-1',
        ['automation', 'agents'],
        'owner1',
        6,
        undefined,
        false,
        ['mcp'],
        undefined,
        sharedCache
      );
      expect(secondDirect).toEqual(firstDirect);
      expect(sharedCache.get('automation')).toBe(2500);
      expect(sharedCache.get('agents')).toBe(40);
      expect(queries.filter((q) => q.sql.includes('FROM category_public_stats'))).toHaveLength(1);
    } finally {
      fetchSpy.mockRestore();
      sqlite.close();
    }
  });
});

describe('sitemap CPU & prewarm gating optimizations', () => {
  it('validates Chinese summaries with zero-allocation parity against sanitizeSummary', () => {
    const samples: unknown[] = [
      null,
      undefined,
      '',
      '太短的中文摘要。',
      '检查项目依赖中的已知漏洞，帮助在发布前了解依赖风险。适用于准备版本发布或核查项目依赖的场景。',
      '  "检查项目依赖中的已知漏洞，帮助在发布前了解依赖风险。适用于准备版本发布或核查项目依赖的场景。"  ',
      'Checks project dependencies for vulnerabilities. Use it before a release to review dependency risks.',
      '以下是用户要求的摘要。这个技能可以检查项目依赖是否存在已知安全风险。',
      '检查项目依赖中的已知漏洞 <script> 帮助在发布前了解依赖风险。适用于准备版本发布的场景。',
      '检查项目依赖中的已知漏洞，帮助在发布前了解依赖风险，但结尾缺少标点符号',
      '𠀀𠀁𠀂𠀃𠀄𠀅𠀆𠀇𠀈𠀉𠀊𠀋𠀌𠀍𠀎𠀏 supplementary Han summary text valid。',
      `一二三四五六七八九十甲乙${'a'.repeat(48)}。`, // 12 Han chars, length 61 -> 12 < 12.2 -> invalid
      `一二三四五六七八九十甲乙${'a'.repeat(47)}。`, // 12 Han chars, length 60 -> 12 >= 12.0 -> valid
    ];

    for (const sample of samples) {
      expect(hasValidZhSitemapSummary(sample)).toBe(Boolean(sanitizeSummary(sample, 'zh-CN')));
    }
  });

  it('tracks changedPaths by contentHash and emits zero HTTP prewarm requests when sitemaps are unchanged', async () => {
    const { sqlite, db } = createMigratedDb();
    const r2 = createMemoryR2();
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response('<xml/>', { status: 200 }));

    try {
      const now = Date.now();
      sqlite.exec(`
        INSERT INTO authors (id, github_id, username, updated_at)
        VALUES ('a1', 1, 'alpha', ${now}), ('a2', 2, 'beta', ${now});

        INSERT INTO skills (
          id, name, slug, repo_owner, repo_name, description,
          visibility, quality_status, license_status,
          created_at, updated_at, indexed_at, last_commit_at
        ) VALUES
          ('s1', 'Alpha', 'alpha/one', 'alpha', 'one', 'Valid public skill description', 'public', 'eligible', 'redistributable', ${now}, ${now}, ${now}, ${now}),
          ('s2', 'Beta', 'beta/two', 'beta', 'two', 'Second public skill description', 'public', 'eligible', 'redistributable', ${now - 1000}, ${now - 1000}, ${now - 1000}, ${now - 1000});
      `);

      // Full refresh writes all shards + marker and marks all public paths as changed.
      const fullFirst = await refreshAllSitemapSnapshots({ db, r2: r2 as unknown as R2Bucket });
      expect(fullFirst.changedPaths).toEqual(fullFirst.paths);
      expect(fullFirst.changedPaths).toContain('/sitemap.xml');
      expect(fullFirst.changedPaths).toContain('/sitemaps/recent-skills.xml');

      // Priority refresh right afterwards sees identical SHA-256 contentHashes in R2 -> changedPaths is empty!
      r2.puts.length = 0;
      const priorityUnchanged = await refreshPrioritySitemapSnapshots({
        db,
        r2: r2 as unknown as R2Bucket,
      });
      expect(priorityUnchanged.paths).toEqual(['/sitemaps/core.xml', '/sitemaps/recent-skills.xml']);
      expect(priorityUnchanged.changedPaths).toEqual([]);
      expect(r2.puts).toHaveLength(0);

      // Scheduled worker run outside full-refresh hour should emit ZERO HTTP prewarm fetches when unchanged.
      const nonFullRefreshHour = String((new Date().getUTCHours() + 6) % 24);
      fetchSpy.mockClear();
      await searchPrecomputeWorker.scheduled(
        { scheduledTime: Date.now(), cron: '10 * * * *', noRetry: () => undefined },
        {
          DB: db,
          R2: r2 as unknown as R2Bucket,
          APP_ORIGIN: 'https://skills.cat',
          SITEMAP_FULL_REFRESH_HOUR_UTC: nonFullRefreshHour,
          SEARCH_PRECOMPUTE_ENABLED: '0',
          RECOMMEND_PRECOMPUTE_ENABLED: '0',
        },
        { waitUntil: () => undefined, passThroughOnException: () => undefined }
      );
      expect(fetchSpy).not.toHaveBeenCalled();

      // Add a new skill with an older freshness timestamp within the 14-day window so recent-skills.xml changes
      // while core.xml (whose bounded max_ts is still `now` and count < 24 rows = 1 page) stays unchanged!
      const olderRecentTs = now - 60_000;
      sqlite.exec(`
        INSERT INTO skills (
          id, name, slug, repo_owner, repo_name, description,
          visibility, quality_status, license_status,
          created_at, updated_at, indexed_at, last_commit_at
        ) VALUES (
          's3', 'Gamma', 'alpha/three', 'alpha', 'three', 'Third public skill description',
          'public', 'eligible', 'redistributable',
          ${olderRecentTs}, ${olderRecentTs}, ${olderRecentTs}, ${olderRecentTs}
        );
      `);

      fetchSpy.mockClear();
      await searchPrecomputeWorker.scheduled(
        { scheduledTime: Date.now(), cron: '10 * * * *', noRetry: () => undefined },
        {
          DB: db,
          R2: r2 as unknown as R2Bucket,
          APP_ORIGIN: 'https://skills.cat',
          SITEMAP_FULL_REFRESH_HOUR_UTC: nonFullRefreshHour,
          SEARCH_PRECOMPUTE_ENABLED: '0',
          RECOMMEND_PRECOMPUTE_ENABLED: '0',
        },
        { waitUntil: () => undefined, passThroughOnException: () => undefined }
      );
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(fetchSpy.mock.calls[0][0]).toBe('https://skills.cat/sitemaps/recent-skills.xml');
    } finally {
      fetchSpy.mockRestore();
      sqlite.close();
    }
  });

  it('preserves recent entity ordering and tie-breaking across multi-batch entity scans (>2000 rows)', async () => {
    const { sqlite, db } = createMigratedDb();
    const r2 = createMemoryR2();
    try {
      const now = Date.now();
      sqlite.exec(`
        WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM seq WHERE n < 2100)
        INSERT INTO authors (id, github_id, username, updated_at)
        SELECT printf('a%04d', n), n, printf('user_%04d', n),
          CASE
            WHEN n IN (5, 1500) THEN ${now}
            ELSE ${now - 60_000} - (n * 10)
          END
        FROM seq;

        WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM seq WHERE n < 2100)
        INSERT INTO skills (
          id, name, slug, repo_owner, repo_name, description,
          visibility, quality_status, license_status,
          created_at, updated_at, indexed_at, last_commit_at
        )
        SELECT printf('s%04d', n), 'Skill', printf('user_%04d/skill', n), printf('user_%04d', n), 'skill',
          'Valid public skill description', 'public', 'eligible', 'redistributable',
          ${now - 120_000}, ${now - 120_000}, ${now - 120_000}, ${now - 120_000}
        FROM seq;
      `);

      await refreshAllSitemapSnapshots({ db, r2: r2 as unknown as R2Bucket });
      const recentProfilesXml = r2.objects.get('cache/sitemaps/v5/sitemap:v5:recent:profiles:xml.xml')?.body ?? '';
      const locs = Array.from(recentProfilesXml.matchAll(/<loc>https:\/\/skills\.cat\/u\/([^<]+)<\/loc>/g)).map(
        (match) => match[1]
      );
      expect(locs[0]).toBe('user_0005');
      expect(locs[1]).toBe('user_1500');
      expect(locs).toHaveLength(1000);
    } finally {
      sqlite.close();
    }
  });
});
