import { createMigratedDb, createMemoryKv } from './helpers/migrated-db';
import { persistSkillLocalizations } from '../src/lib/server/seo/localizations';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/lib/server/cache/categories', () => ({
  invalidateCategoryCaches: vi.fn(async () => {}),
}));

import classificationWorker, {
  classifyWithAI,
  classifyByKeywords,
  determineClassificationMethod,
  getFreeModelCandidates,
  loadSkillMdForClassification,
  buildSkillSummaryPrompt,
  sanitizeSkillSummary,
  generateSkillSummary,
  ensureSkillSummary,
  normalizeSummaryBackfillBatchSize,
  runSummaryBackfill,
} from '../workers/classification';
import {
  getOpenRouterJsonGenerationOptions,
  getDefaultOpenRouterFreeModel,
  getOpenRouterProviderRouting,
  normalizeOpenRouterModelId,
} from '../workers/shared/ai/openrouter';
import {
  KEYWORD_SCAN_MAX_CHARS,
  PRECOMPILED_KEYWORD_PATTERNS,
  countKeywordMatches,
} from '../workers/shared/classification/deterministic';

function isRefreshStatement(sql: string): boolean {
  return /INSERT INTO (?:category_public_stats|skill_(?:recommend|search)_state)\b/.test(sql);
}

describe('classification model helpers', () => {
  it('honors a rate limit reported inside an HTTP 200 response without forwarding provider text to logs', async () => {
    const { kv, values } = createMemoryKv();
    const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({ error: { code: 429, message: 'fixture-echoed-source' } }, { headers: { 'Retry-After': '120' } }));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await classifyWithAI('Example', { KV: kv, AI_MODEL: 'openrouter/free', OPENROUTER_API_KEY: 'fixture' } as never);
      expect(Number(values.get('openrouter:free:paused_until'))).toBeGreaterThan(Date.now());
      expect(request).toHaveBeenCalledTimes(1); // no paid eligibility
      expect(errors.mock.calls.flat().map(String).join(' ')).not.toContain('fixture-echoed-source');
    } finally {
      request.mockRestore();
      errors.mockRestore();
    }
  });

  it('never logs HTTP response bodies or invalid model output during classification retries', async () => {
    const { kv } = createMemoryKv();
    const request = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('fixture-echoed-source', { status: 503 }))
      .mockResolvedValueOnce(Response.json({ choices: [], echo: 'fixture-echoed-source' }))
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: '{fixture-echoed-source}' } }] }));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await classifyWithAI('Example', { KV: kv, AI_MODEL: 'openrouter/free', OPENROUTER_API_KEY: 'fixture' } as never, undefined, undefined, true);
      expect(request).toHaveBeenCalledTimes(3);
      expect(errors.mock.calls.flat().map(String).join(' ')).not.toContain('fixture-echoed-source');
    } finally {
      request.mockRestore();
      errors.mockRestore();
    }
  });

  it('keeps the existing retry as a compatibility path when the free model exhausts its budget', async () => {
    const { kv } = createMemoryKv();
    const request = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ choices: [{ finish_reason: 'length', message: { content: '', reasoning: 'fixture-reasoning' } }] }))
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: '{"categories":["automation"],"confidence":0}' } }] }));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = await classifyWithAI('Example', { KV: kv, AI_MODEL: 'openrouter:free', OPENROUTER_API_KEY: 'fixture' } as never);
      expect(result).toMatchObject({ categories: ['automation'], confidence: 0 });
      expect(request).toHaveBeenCalledTimes(2);
      const bodies = request.mock.calls.map(([,init]) => JSON.parse(String(init?.body)));
      expect(bodies[0]).toMatchObject({ reasoning: { enabled: false }, model: 'openrouter/free', max_tokens: 500 });
      expect(bodies[1]).not.toHaveProperty('reasoning');
      const log = errors.mock.calls.flat().map(String).join(' ');
      expect(log).toContain('output limit');
      expect(log).not.toContain('fixture-reasoning');
    } finally { request.mockRestore(); errors.mockRestore(); }
  });

  it('records a real keyword fallback when no model returned usable categories', async () => {
    const { db, sqlite } = createMigratedDb();
    const { kv } = createMemoryKv();
    const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({ choices: [{ message: { content: '{"categories":[]}' } }] }));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const ack = vi.fn();
    const writeDataPoint = vi.fn();
    try {
      sqlite.exec(`INSERT INTO skills(id, name, slug, readme, tier, content_hash, source_type)
        VALUES ('s', 'Helper', 'owner/helper', '# Git commit helper', 'hot', 'test', 'github');`);
      await classificationWorker.queue({ messages: [{
        id: 'm', ack, retry: vi.fn(), body: { type: 'classify', skillId: 's', skillSlug: 'owner/helper',
          repoOwner: 'owner', repoName: 'helper', skillMdPath: 'path/SKILL.md', stars: 1500, isReclassification: true },
      }] } as never, {
        DB: db, KV: kv, R2: { get: async () => null }, AI_MODEL: 'vendor/model:free',
        OPENROUTER_API_KEY: 'fixture', INDEXNOW_ENABLED: '0', CLASSIFICATION_ANALYTICS: { writeDataPoint },
      } as never, {} as never);
      expect(ack).toHaveBeenCalledOnce();
      expect(request).toHaveBeenCalledTimes(3);
      for (const [,init] of request.mock.calls.slice(0, 2)) expect(JSON.parse(String(init?.body))).not.toHaveProperty('reasoning');
      expect(sqlite.prepare('SELECT classification_method FROM skills').get()).toEqual({ classification_method: 'keyword' });
      expect(writeDataPoint.mock.calls[0][0].doubles).toEqual([1, 1, 0, 0, 0, 0, 1]);
    } finally { sqlite.close(); request.mockRestore(); errors.mockRestore(); }
  });

  it('filters legacy paid IDs and preserves the order of distinct free models', () => {
    const base = { DB: {} as never, KV: {} as never, R2: {} as never };
    expect(getFreeModelCandidates({
      ...base, AI_MODEL: 'deepseek-v4-flash',
      FREE_MODELS: 'openrouter:free,deepseek/deepseek-v4-flash,vendor/paid-model',
    })).toEqual(['openrouter/free']);
    expect(getFreeModelCandidates({
      ...base, AI_MODEL: 'vendor/paid-model',
      FREE_MODELS: 'custom/model:free,deepseek-v4-flash, openrouter:free,openrouter/free,custom/model:free',
    })).toEqual(['custom/model:free', 'openrouter/free']);
    expect(getFreeModelCandidates({ ...base, AI_MODEL: 'deepseek-ai/DeepSeek-V4-Flash' })).toEqual(['openrouter/free']);
    expect(getFreeModelCandidates(base)).toEqual(['openrouter/free']);
  });

  it('keeps DeepSeek aliases separate from the default free router', () => {
    expect(normalizeOpenRouterModelId('deepseek-v4-flash')).toBe('deepseek/deepseek-v4.1-flash-1214');
    expect(normalizeOpenRouterModelId('deepseek-flash')).toBe('deepseek/deepseek-v4.1-flash-1214');
    expect(normalizeOpenRouterModelId('deepseek-v4.1-flash')).toBe('deepseek/deepseek-v4.1-flash-1214');
    expect(normalizeOpenRouterModelId('deepseek/deepseek-v4-flash')).toBe('deepseek/deepseek-v4-flash');
    expect(normalizeOpenRouterModelId('openrouter:free')).toBe('openrouter/free');
    expect(getDefaultOpenRouterFreeModel()).toBe('openrouter/free');
  });

  it('uses DeepSeek-compatible generation parameters', () => {
    expect(getOpenRouterJsonGenerationOptions('deepseek/deepseek-v4.1-flash-1214', 'classification')).toEqual({
      temperature: 0.3,
      response_format: { type: 'json_object' },
    });
    expect(getOpenRouterJsonGenerationOptions('deepseek/deepseek-v4.1-flash-1214', 'security')).toEqual({
      temperature: 0.2,
      response_format: { type: 'json_object' },
    });
    expect(getOpenRouterJsonGenerationOptions('deepseek/deepseek-v4-flash-0731', 'classification')).toEqual({
      temperature: 0.3,
      response_format: { type: 'json_object' },
    });
    expect(getOpenRouterJsonGenerationOptions('deepseek/deepseek-v4-flash', 'classification')).toEqual({
      temperature: 0.3,
      response_format: { type: 'json_object' },
    });
    expect(getOpenRouterJsonGenerationOptions('openrouter/free', 'security')).toEqual({
      temperature: 0.2,
    });
  });

  it('sorts both current paid models by price and leaves the free pool unrouted', () => {
    const gmiRouting = {
      provider: { order: ['GMICloud'], allow_fallbacks: true },
    };
    const cheapest = { provider: { sort: { by: 'price', partition: 'none' }, allow_fallbacks: false } };
    expect(getOpenRouterProviderRouting('deepseek/deepseek-v4.1-flash-1214')).toEqual(cheapest);
    expect(getOpenRouterProviderRouting('tencent/hy4.1-flash')).toEqual(cheapest);
    expect(getOpenRouterProviderRouting('deepseek/deepseek-v4-flash-0731')).toEqual(gmiRouting);
    expect(getOpenRouterProviderRouting('deepseek/deepseek-v4-flash')).toEqual(gmiRouting);
    expect(getOpenRouterProviderRouting('deepseek-v4-flash')).toEqual(cheapest);
    expect(getOpenRouterProviderRouting('openrouter/free')).toEqual({});
    expect(getOpenRouterProviderRouting('vendor/paid-model')).toEqual({});
  });

  it('respects the configured free-model order before the paid fallback', async () => {
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn(async () => {
      if (fetchMock.mock.calls.length < 3) {
        return new Response('temporarily unavailable', { status: 503 });
      }

      return new Response(JSON.stringify({
        choices: [{
          message: {
            content: '{"categories":["automation"],"confidence":0.9,"reasoning":"Automates workflows"}',
          },
        }],
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    try {
      const result = await classifyWithAI('This skill automates workflows.', {
        DB: {} as never,
        KV: {
          get: vi.fn(async () => null),
          put: vi.fn(async () => {}),
        } as never,
        R2: {} as never,
        OPENROUTER_API_KEY: 'or-key',
        AI_MODEL: 'openrouter/free',
        FREE_MODELS: 'deepseek/deepseek-v4-flash,openrouter/free',
        CLASSIFICATION_PAID_MODEL: 'deepseek-v4-flash',
      }, undefined, undefined, true);

      expect(result.categories).toEqual(['automation']);
    } finally {
      vi.stubGlobal('fetch', originalFetch);
    }

    expect(fetchMock).toHaveBeenCalledTimes(3);
    const requestBodies = fetchMock.mock.calls.map((call) => JSON.parse(
      String((call[1] as RequestInit | undefined)?.body)
    ) as {
      model: string;
      response_format?: { type: string };
      provider?: { order: string[]; allow_fallbacks: boolean };
    });
    expect(requestBodies.map((body) => body.model)).toEqual([
      'openrouter/free',
      'openrouter/free',
      'deepseek/deepseek-v4.1-flash-1214',
    ]);
    expect(requestBodies[0]).toMatchObject({ reasoning: { enabled: false }, max_tokens: 500 });
    expect(requestBodies[1]).not.toHaveProperty('reasoning');
    expect(requestBodies[2]).toMatchObject({ reasoning: { enabled: false } });
    expect(requestBodies[0]?.response_format).toBeUndefined();
    expect(requestBodies[1]?.response_format).toBeUndefined();
    expect(requestBodies[2]?.response_format).toEqual({ type: 'json_object' });
    expect(requestBodies[0]?.provider).toBeUndefined();
    expect(requestBodies[1]?.provider).toBeUndefined();
    expect(requestBodies[2]?.provider).toEqual({ sort: { by: 'price', partition: 'none' }, allow_fallbacks: false });
  });

  it('uses the free router with attribution even when the legacy primary is paid', async () => {
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      choices: [{
        message: {
          content: '{"categories":["automation"],"confidence":0.9,"reasoning":"Automates workflows"}',
        },
      }],
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);

    try {
      const result = await classifyWithAI('This skill automates workflows.', {
        DB: {} as never,
        KV: {
          get: vi.fn(async () => null),
          put: vi.fn(async () => {}),
        } as never,
        R2: {} as never,
        OPENROUTER_API_KEY: 'or-key',
        AI_MODEL: 'deepseek/deepseek-v4.1-flash-1214',
      });

      expect(result.categories).toEqual(['automation']);
    } finally {
      vi.stubGlobal('fetch', originalFetch);
    }

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://openrouter.ai/api/v1/chat/completions');
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer or-key');
    expect(headers['HTTP-Referer']).toBe('https://skills.cat');
    expect(headers['X-Title']).toBe('SkillsCat Classification Worker');

    const requestBody = JSON.parse(String(init.body)) as {
      model: string;
      response_format?: { type: string };
      provider?: { order: string[]; allow_fallbacks: boolean };
    };
    expect(requestBody.model).toBe('openrouter/free');
    expect(requestBody.response_format).toBeUndefined();
    expect(requestBody.provider).toBeUndefined();
  });

  it('uses AI classification only for hot-worthy skills', () => {
    expect(determineClassificationMethod(3, 'hot')).toBe('ai');
    expect(determineClassificationMethod(1200, null)).toBe('ai');
    expect(determineClassificationMethod(999, null)).toBe('keyword');
    expect(determineClassificationMethod(3, 'warm')).toBe('keyword');
    expect(determineClassificationMethod(2000, 'archived')).toBe('keyword');
  });

  it.each([
    ['hot', 0, true], ['cold', 1000, true], ['warm', 999, false], ['cold', 0, false],
  ] as const)('checks D1 tier %s and %i stars before spending during a pause', async (tier, stars, paid) => {
    const { db, sqlite } = createMigratedDb();
    const { kv, values } = createMemoryKv();
    values.set('openrouter:free:paused_until', String(Date.now() + 60_000));
    const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({
        model: 'tencent/hy4.1-flash', provider: 'fixture', usage: { total_tokens: 128, cost: 0.00001 },
        choices: [{ message: { content: '{"categories":["git"]}' } }],
      }));
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const ack = vi.fn();
    try {
      sqlite.prepare(`INSERT INTO skills(id, name, slug, readme, tier, stars, content_hash)
        VALUES ('s', 'Git', 'team/git', 'Git commit helper', ?, ?, 'current')`).run(tier, stars);
      await classificationWorker.queue({ messages: [{
        id: 'm', ack, retry: vi.fn(), body: { type: 'classify', skillId: 's', sourceHash: 'current',
          skillMdPath: 'SKILL.md', stars: paid ? 0 : 5000, tier: paid ? 'cold' : 'hot' },
      }] } as never, {
        DB: db, KV: kv, R2: { get: async () => null }, OPENROUTER_API_KEY: 'fixture', INDEXNOW_ENABLED: '0',
      } as never, {} as never);
      expect(ack).toHaveBeenCalledOnce();
      expect(request).toHaveBeenCalledTimes(paid ? 1 : 0);
      expect(sqlite.prepare('SELECT classification_method FROM skills').get())
        .toEqual({ classification_method: paid ? 'ai' : 'keyword' });
      if (paid) {
        const body = JSON.parse(String(request.mock.calls[0][1]?.body));
        expect(body).not.toHaveProperty('model');
        expect(body).toMatchObject({
          models: ['deepseek/deepseek-v4.1-flash-1214', 'tencent/hy4.1-flash'],
          provider: { sort: { by: 'price', partition: 'none' }, allow_fallbacks: false },
          reasoning: { enabled: false }, response_format: { type: 'json_object' }, max_tokens: 500,
        });
        expect(info).toHaveBeenCalledWith(expect.stringContaining('Paid classification usage'), {
          model: 'tencent/hy4.1-flash', provider: 'fixture', tokens: 128, costUsd: 0.00001,
        });
      }
    } finally { info.mockRestore(); request.mockRestore(); sqlite.close(); }
  });

  it('tries the named free fallback before either paid provider, stopping immediately on success', async () => {
    const { kv } = createMemoryKv();
    const request = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: '{"categories":["git"]}' } }] }));
    try {
      const result = await classifyWithAI('Git commit helper', {
        KV: kv, AI_MODEL: 'openrouter/free', FREE_MODELS: 'google/gemma-4-31b-it:free',
        OPENROUTER_API_KEY: 'fixture', TYPESAFE_API_KEY: 'fixture',
      } as never, undefined, undefined, true);
      expect(result.categories).toEqual(['git']);
      expect(request.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).model))
        .toEqual(['openrouter/free', 'openrouter/free', 'google/gemma-4-31b-it:free']);
    } finally { request.mockRestore(); }
  });
});

describe('classifyByKeywords', () => {
  it('prefers design over embeddings for UI/UX direction skills', () => {
    const result = classifyByKeywords(
      `
      This skill reviews UI/UX direction for product teams.
      It critiques layout, typography, spacing, color palette, user flow, and Figma prototypes.
      It can also suggest semantic HTML improvements and better search results UX.
      `
    );

    expect(result.categories[0]).toBe('design');
    expect(result.categories).not.toContain('embeddings');
  });

  it('prefers design over ui-components for design-direction frontend skills', () => {
    const result = classifyByKeywords(
      `
      This skill creates distinctive frontend interfaces with strong UI/UX direction.
      It focuses on visual design, typography, brand identity, color palettes, design systems,
      mockups, art direction, and interface critique before generating React and HTML/CSS components.
      `
    );

    expect(result.categories[0]).toBe('design');
    expect(result.categories).not.toContain('productivity');
  });

  it('keeps weak secondary keyword matches out of the assigned categories', () => {
    const result = classifyByKeywords(
      `
      This skill improves SEO for websites.
      It updates sitemap files, canonical tags, metadata, and search ranking signals.
      The workflow audits SEO metadata and generates sitemap improvements for better search visibility.
      It can also review a page before publishing.
      `,
      ['seo']
    );

    expect(result.categories).toEqual(['seo']);
  });

  it('keeps strong secondary categories when evidence is comparable', () => {
    const result = classifyByKeywords(
      `
      This skill audits application security and authentication flows.
      It checks oauth login, session handling, authorization rules, and vulnerability findings.
      The workflow reviews auth configuration and security issues before release.
      `
    );

    expect(result.categories).toContain('auth');
    expect(result.categories).toContain('security');
  });

  it('classifies practical research and information gathering workflows', () => {
    const result = classifyByKeywords(
      `
      This skill performs market research and competitive intelligence.
      It runs knowledge retrieval across sources, synthesizes findings with source attribution,
      and creates a news digest for sales intelligence and account research.
      `
    );

    expect(result.categories[0]).toBe('research');
    expect(result.categories).not.toContain('academic');
  });
});

describe('loadSkillMdForClassification', () => {
  it.each([
    'skills/Demo/Repo/.tools/check/skill.md',
    'skills/demo/repo/.tools/check/skill.md',
    'skills/github/Demo/Repo/p:.tools%2Fcheck/skill.md',
  ])('loads a verified lowercase GitHub file from %s', async (key) => {
    const { computeSha256Hex } = await import('../src/lib/server/skill/dedup');
    const valid = '# Current version';
    const metadata = {
      source_type: 'github', repo_owner: 'Demo', repo_name: 'Repo', skill_path: '.tools/check',
      slug: 'demo/check', readme: null, sourceHash: await computeSha256Hex(valid),
    };
    const get = vi.fn(async (path: string) => path === key
      ? { text: async () => valid, customMetadata: { skillId: 'current', sourceType: 'github' } }
      : null);
    const env = { DB: {} as D1Database, R2: { get } as unknown as R2Bucket };
    const loaded = await loadSkillMdForClassification(env, 'current', 'skills/Other/Repo/skill.md', metadata);
    expect(loaded).toBe(valid);
    expect(get).not.toHaveBeenCalledWith('skills/Other/Repo/skill.md');
    expect(new Set(get.mock.calls.map(([path]) => path)).size).toBe(get.mock.calls.length);
    expect(get.mock.calls.length).toBeLessThanOrEqual(6);
  });

  it('requires an exact file revision and matching provenance for legacy lowercase content', async () => {
    const { computeSha256Hex } = await import('../src/lib/server/skill/dedup');
    const content = '# Current version';
    const key = 'skills/demo/repo/skill.md';
    const metadata = {
      source_type: 'github', repo_owner: 'Demo', repo_name: 'Repo', skill_path: null,
      slug: 'demo/repo', readme: null, sourceHash: await computeSha256Hex(content),
    };
    let payload = content;
    let provenance: Record<string, string> = { uploadedAt: 'today' };
    const get = vi.fn(async (path: string) => path === key
      ? { text: async () => payload, customMetadata: provenance }
      : null);
    const env = { DB: {} as D1Database, R2: { get } as unknown as R2Bucket };
    const load = (sourceHash: string) => loadSkillMdForClassification(env, 'current', key, { ...metadata, sourceHash });
    expect(await load('commit-only')).toBeNull();
    expect(get).not.toHaveBeenCalledWith(key);
    expect(await load(metadata.sourceHash)).toBeNull();
    provenance = { skillId: 'different' };
    expect(await load(metadata.sourceHash)).toBeNull();
    provenance = { skillId: 'current' };
    payload = 'stale';
    expect(await load(metadata.sourceHash)).toBeNull();
    payload = content;
    expect(await load(metadata.sourceHash)).toBe(content);
  });

  it('checks the revision before preferring a canonical key over a current fallback', async () => {
    const { computeSha256Hex } = await import('../src/lib/server/skill/dedup');
    const valid = '# Current version';
    const canonical = 'skills/github/Demo/Repo/_root_/SKILL.md';
    const legacy = 'skills/Demo/Repo/SKILL.md';
    const metadata = {
      source_type: 'github', repo_owner: 'Demo', repo_name: 'Repo', skill_path: null,
      slug: 'demo/repo', readme: null, sourceHash: await computeSha256Hex(valid),
    };
    const files = new Map([[canonical, 'old'], [legacy, valid]]);
    const env = { DB: {} as D1Database, R2: {
      get: async (key: string) => files.has(key) ? { text: async () => files.get(key) } : null,
    } as unknown as R2Bucket };
    const load = (readme: string | null = null) => loadSkillMdForClassification(env, 'example', canonical, { ...metadata, readme });
    expect(await load()).toBe(valid);
    files.delete(legacy);
    expect(await load(valid)).toBe(valid);
    expect(await load('wrong')).toBeNull();
    files.set('skills/github/Demo/Repo/_root_/skill.md', valid);
    expect(await load()).toBe(valid);
  });

  it('falls back to legacy GitHub cache keys when the canonical key is missing', async () => {
    const legacyKey = 'skills/Demo/Repo/.claude/SKILL.md';
    const r2Get = vi.fn(async (key: string) => {
      if (key === legacyKey) {
        return {
          async text() {
            return '# Legacy cache';
          },
        } as R2ObjectBody;
      }

      return null;
    });
    const first = vi.fn(async () => ({
      slug: 'demo-owner/demo-skill',
      source_type: 'github',
      repo_owner: 'Demo',
      repo_name: 'Repo',
      skill_path: '.claude',
      readme: '# Readme fallback',
    }));
    const bind = vi.fn(() => ({ first }));
    const prepare = vi.fn(() => ({ bind }));

    const content = await loadSkillMdForClassification({
      DB: { prepare } as unknown as D1Database,
      R2: { get: r2Get } as unknown as R2Bucket,
    }, 'skill-1', 'skills/github/Demo/Repo/p:.claude/SKILL.md');

    expect(content).toBe('# Legacy cache');
    expect(first).toHaveBeenCalledTimes(1);
    expect(r2Get).toHaveBeenCalledWith(legacyKey);
  });

  it('uses preloaded storage metadata to avoid a fallback DB lookup', async () => {
    const legacyKey = 'skills/Demo/Repo/.claude/SKILL.md';
    const r2Get = vi.fn(async (key: string) => {
      if (key === legacyKey) {
        return {
          async text() {
            return '# Legacy cache';
          },
        } as R2ObjectBody;
      }

      return null;
    });
    const prepare = vi.fn();

    const content = await loadSkillMdForClassification({
      DB: { prepare } as unknown as D1Database,
      R2: { get: r2Get } as unknown as R2Bucket,
    }, 'skill-1', 'skills/github/Demo/Repo/p:.claude/SKILL.md', {
      slug: 'demo-owner/demo-skill',
      source_type: 'github',
      repo_owner: 'Demo',
      repo_name: 'Repo',
      skill_path: '.claude',
      readme: '# Readme fallback',
    });

    expect(content).toBe('# Legacy cache');
    expect(prepare).not.toHaveBeenCalled();
    expect(r2Get).toHaveBeenCalledWith(legacyKey);
  });
});

describe('classification queue preloading', () => {
  it('uses AI classification for hot-worthy repos when a free OpenRouter model is configured', async () => {
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      choices: [{
        message: {
          content: '{"categories":["code-review"],"confidence":0.92,"reasoning":"Reviews PRs and code quality"}',
        },
      }],
    }), {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
      },
    }));
    vi.stubGlobal('fetch', fetchMock);

    const updatedMethods: string[] = [];
    const env = {
      DB: {
        prepare: (sql: string) => {
          if (sql.includes('AS sourceHash FROM skills')) return { bind: () => ({ first: async () => ({ sourceHash: 'test-hash' }) }) };
          if (sql.includes('FROM skills') && sql.includes('WHERE id IN')) {
            return {
              bind: (...args: unknown[]) => {
                expect(args).toEqual(['skill-ai']);
                return {
                  all: async () => ({
                    results: [{
                      id: 'skill-ai',
                      slug: 'owner/skill-ai',
                      source_type: 'github',
                      repo_owner: 'owner',
                      repo_name: 'repo',
                      skill_path: null,
                      readme: null,
                      tier: 'hot',
                    }],
                  }),
                };
              },
            };
          }

          if (sql === 'SELECT category_slug FROM skill_categories WHERE skill_id = ?') {
            return {
              bind: () => ({
                all: async () => ({ results: [] }),
              }),
            };
          }

          if (sql.startsWith('DELETE FROM skill_categories WHERE skill_id = ?') || isRefreshStatement(sql)) {
            return {
              bind: () => ({
                run: async () => ({ success: true }),
              }),
            };
          }

          if (sql.includes('INSERT OR IGNORE INTO skill_categories')) {
            return {
              bind: () => ({
                run: async () => ({ success: true }),
              }),
            };
          }

          if (sql.startsWith('UPDATE skills SET classification_method = ?, updated_at = ? WHERE id = ?')) {
            return {
              bind: (method: string) => ({
                run: async () => {
                  updatedMethods.push(method);
                  return { success: true };
                },
              }),
            };
          }

          throw new Error(`Unexpected SQL: ${sql}`);
        },
      },
      KV: {
        get: vi.fn(async () => null),
        put: vi.fn(async () => {}),
      },
      R2: {
        get: vi.fn(async (key: string) => {
          if (key === 'skills/github/owner/repo/SKILL.md') {
            return {
              async text() {
                return 'This skill reviews pull requests, writes review comments, and audits code quality.';
              },
            } as R2ObjectBody;
          }

          return null;
        }),
      },
      OPENROUTER_API_KEY: 'or-key',
      AI_MODEL: 'deepseek-v4-flash',
    } as never;

    try {
      await classificationWorker.queue({
        messages: [{
          id: 'msg-ai',
          body: {
            type: 'classify',
            skillId: 'skill-ai',
            repoOwner: 'owner',
            repoName: 'repo',
            skillMdPath: 'skills/github/owner/repo/SKILL.md',
            stars: 1200,
          },
          ack: vi.fn(),
          retry: vi.fn(),
        }],
      } as never, env, {} as never);
    } finally {
      vi.stubGlobal('fetch', originalFetch);
    }

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(updatedMethods).toEqual(['ai']);
    const requestBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as {
      model: string;
      messages: Array<{ content: string }>;
    };
    expect(requestBody).toMatchObject({
      model: 'openrouter/free',
    });
    expect(requestBody.messages[0]?.content).toContain('Use design for UI/UX direction');
    expect(requestBody.messages[0]?.content).toContain('Use embeddings only for real vector retrieval');
  });

  it('folds AI-suggested design variants back into the canonical design category', async () => {
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      choices: [{
        message: {
          content: JSON.stringify({
            categories: ['ui-components', 'code-generation'],
            confidence: 0.91,
            reasoning: 'Design-heavy frontend skill',
            suggestedCategory: {
              slug: 'creative-design',
              name: 'Creative Design',
              description: 'Creative direction and visual styling for interfaces',
            },
          }),
        },
      }],
    }), {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
      },
    }));
    vi.stubGlobal('fetch', fetchMock);

    const insertedCategories: string[] = [];
    const env = {
      DB: {
        prepare: (sql: string) => {
          if (sql.includes('AS sourceHash FROM skills')) return { bind: () => ({ first: async () => ({ sourceHash: 'test-hash' }) }) };
          if (sql.includes('FROM skills') && sql.includes('WHERE id IN')) {
            return {
              bind: (...args: unknown[]) => {
                expect(args).toEqual(['skill-ai-alias']);
                return {
                  all: async () => ({
                    results: [{
                      id: 'skill-ai-alias',
                      slug: 'owner/skill-ai-alias',
                      source_type: 'github',
                      repo_owner: 'owner',
                      repo_name: 'repo',
                      skill_path: null,
                      readme: null,
                      tier: 'hot',
                    }],
                  }),
                };
              },
            };
          }

          if (sql === 'SELECT category_slug FROM skill_categories WHERE skill_id = ?') {
            return {
              bind: () => ({
                all: async () => ({ results: [] }),
              }),
            };
          }

          if (sql.startsWith('DELETE FROM skill_categories WHERE skill_id = ?') || isRefreshStatement(sql)) {
            return {
              bind: () => ({
                run: async () => ({ success: true }),
              }),
            };
          }

          if (sql.includes('INSERT OR IGNORE INTO skill_categories')) {
            return {
              bind: (_skillId: string, categorySlug: string) => ({
                run: async () => {
                  insertedCategories.push(categorySlug);
                  return { success: true };
                },
              }),
            };
          }

          if (sql.startsWith('UPDATE skills SET classification_method = ?, updated_at = ? WHERE id = ?')) {
            return {
              bind: () => ({
                run: async () => ({ success: true }),
              }),
            };
          }

          throw new Error(`Unexpected SQL: ${sql}`);
        },
      },
      KV: {
        get: vi.fn(async () => null),
        put: vi.fn(async () => {}),
      },
      R2: {
        get: vi.fn(async (key: string) => {
          if (key === 'skills/github/owner/repo/SKILL.md') {
            return {
              async text() {
                return 'This skill defines creative frontend direction, typography, branding, and visual design while generating components.';
              },
            } as R2ObjectBody;
          }

          return null;
        }),
      },
      OPENROUTER_API_KEY: 'or-key',
      AI_MODEL: 'deepseek-v4-flash',
    } as never;

    try {
      await classificationWorker.queue({
        messages: [{
          id: 'msg-ai-alias',
          body: {
            type: 'classify',
            skillId: 'skill-ai-alias',
            repoOwner: 'owner',
            repoName: 'repo',
            skillMdPath: 'skills/github/owner/repo/SKILL.md',
            stars: 1200,
          },
          ack: vi.fn(),
          retry: vi.fn(),
        }],
      } as never, env, {} as never);
    } finally {
      vi.stubGlobal('fetch', originalFetch);
    }

    expect(insertedCategories).toEqual(['ui-components', 'design', 'code-generation']);
  });

  it('keeps low-priority repos on keyword classification even when free OpenRouter models are available', async () => {
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const updatedMethods: string[] = [];
    const env = {
      DB: {
        prepare: (sql: string) => {
          if (sql.includes('AS sourceHash FROM skills')) return { bind: () => ({ first: async () => ({ sourceHash: 'test-hash' }) }) };
          if (sql.includes('FROM skills') && sql.includes('WHERE id IN')) {
            return {
              bind: (...args: unknown[]) => {
                expect(args).toEqual(['skill-keyword-free']);
                return {
                  all: async () => ({
                    results: [{
                      id: 'skill-keyword-free',
                      slug: 'owner/skill-keyword-free',
                      source_type: 'github',
                      repo_owner: 'owner',
                      repo_name: 'repo',
                      skill_path: null,
                      readme: null,
                      tier: 'cold',
                    }],
                  }),
                };
              },
            };
          }

          if (sql === 'SELECT category_slug FROM skill_categories WHERE skill_id = ?') {
            return {
              bind: () => ({
                all: async () => ({ results: [] }),
              }),
            };
          }

          if (sql.startsWith('DELETE FROM skill_categories WHERE skill_id = ?') || isRefreshStatement(sql)) {
            return {
              bind: () => ({
                run: async () => ({ success: true }),
              }),
            };
          }

          if (sql.includes('INSERT OR IGNORE INTO skill_categories')) {
            return {
              bind: () => ({
                run: async () => ({ success: true }),
              }),
            };
          }

          if (sql.startsWith('UPDATE skills SET classification_method = ?, updated_at = ? WHERE id = ?')) {
            return {
              bind: (method: string) => ({
                run: async () => {
                  updatedMethods.push(method);
                  return { success: true };
                },
              }),
            };
          }

          throw new Error(`Unexpected SQL: ${sql}`);
        },
      },
      KV: {
        get: vi.fn(async () => null),
        put: vi.fn(async () => {}),
      },
      R2: {
        get: vi.fn(async (key: string) => {
          if (key === 'skills/github/owner/repo/SKILL.md') {
            return {
              async text() {
                return 'This skill reviews pull requests, writes review comments, and audits code quality.';
              },
            } as R2ObjectBody;
          }

          return null;
        }),
      },
      OPENROUTER_API_KEY: 'or-key',
      AI_MODEL: 'deepseek-v4-flash',
    } as never;

    try {
      await classificationWorker.queue({
        messages: [{
          id: 'msg-keyword-free',
          body: {
            type: 'classify',
            skillId: 'skill-keyword-free',
            repoOwner: 'owner',
            repoName: 'repo',
            skillMdPath: 'skills/github/owner/repo/SKILL.md',
            stars: 3,
          },
          ack: vi.fn(),
          retry: vi.fn(),
        }],
      } as never, env, {} as never);
    } finally {
      vi.stubGlobal('fetch', originalFetch);
    }

    expect(fetchMock).not.toHaveBeenCalled();
    expect(updatedMethods).toEqual(['keyword']);
  });

  it('writes one analytics datapoint per processed batch', async () => {
    const writeDataPoint = vi.fn();
    const originalFetch = globalThis.fetch;
    const indexNowFetch = vi.fn(async () => new Response(null, { status: 200 }));
    const waitUntilTasks: Promise<unknown>[] = [];
    vi.stubGlobal('fetch', indexNowFetch);
    const env = {
      DB: {
        prepare: (sql: string) => {
          if (sql.includes('AS sourceHash FROM skills')) return { bind: () => ({ first: async () => ({ sourceHash: 'test-hash' }) }) };
          if (sql.includes('FROM skills') && sql.includes('WHERE id IN')) {
            return {
              bind: (...args: unknown[]) => {
                expect(args).toEqual(['skill-keyword']);
                return {
                  all: async () => ({
                    results: [{
                      id: 'skill-keyword',
                      slug: 'owner/skill-keyword',
                      source_type: 'github',
                      repo_owner: 'owner',
                      repo_name: 'repo',
                      skill_path: null,
                      readme: null,
                    }],
                  }),
                };
              },
            };
          }

          if (sql === 'SELECT category_slug FROM skill_categories WHERE skill_id = ?') {
            return {
              bind: () => ({
                all: async () => ({ results: [] }),
              }),
            };
          }

          if (sql.startsWith('DELETE FROM skill_categories WHERE skill_id = ?') || isRefreshStatement(sql)) {
            return {
              bind: () => ({
                run: async () => ({ success: true }),
              }),
            };
          }

          if (sql.includes('INSERT OR IGNORE INTO skill_categories')) {
            return {
              bind: () => ({
                run: async () => ({ success: true }),
              }),
            };
          }

          if (sql.startsWith('UPDATE skills SET classification_method = ?, updated_at = ? WHERE id = ?')) {
            return {
              bind: () => ({
                run: async () => ({ success: true }),
              }),
            };
          }

          throw new Error(`Unexpected SQL: ${sql}`);
        },
      },
      KV: {
        get: vi.fn(async () => null),
        put: vi.fn(async () => {}),
      },
      R2: {
        get: vi.fn(async (key: string) => {
          if (key === 'skills/github/owner/repo/SKILL.md') {
            return {
              async text() {
                return 'This skill automates git workflows and repository maintenance.';
              },
            } as R2ObjectBody;
          }

          return null;
        }),
      },
      CLASSIFICATION_ANALYTICS: {
        writeDataPoint,
      },
      AI_MODEL: 'openrouter/free',
      INDEXNOW_KEY: 'secret-key',
    } as never;

    try {
      await classificationWorker.queue({
        messages: [
          {
            id: 'msg-direct',
            body: {
              type: 'classify',
              skillId: 'skill-direct',
              repoOwner: 'owner',
              repoName: 'repo',
              skillMdPath: 'skills/github/owner/repo/SKILL.md',
              frontmatterCategories: ['automation'],
            },
            ack: vi.fn(),
            retry: vi.fn(),
          },
          {
            id: 'msg-keyword',
            body: {
              type: 'classify',
              skillId: 'skill-keyword',
              repoOwner: 'owner',
              repoName: 'repo',
              skillMdPath: 'skills/github/owner/repo/SKILL.md',
            },
            ack: vi.fn(),
            retry: vi.fn(),
          },
        ],
      } as never, env, {
        waitUntil(promise: Promise<unknown>) {
          waitUntilTasks.push(promise);
        },
      } as never);
      await Promise.all(waitUntilTasks);
    } finally {
      vi.stubGlobal('fetch', originalFetch);
    }

    expect(writeDataPoint).toHaveBeenCalledTimes(1);
    expect(writeDataPoint).toHaveBeenCalledWith({
      blobs: ['succeeded', 'openrouter/free', 'deepseek/deepseek-v4.1-flash-1214,tencent/hy4.1-flash'],
      doubles: [2, 2, 0, 0, 1, 0, 1],
      indexes: ['classification-batch'],
    });
    expect(indexNowFetch).toHaveBeenCalledTimes(1);
    const indexNowBody = JSON.parse(String(indexNowFetch.mock.calls[0]?.[1]?.body)) as {
      urlList: string[];
    };
    expect(indexNowBody.urlList).toContain('https://skills.cat/category/automation');
    expect(new Set(indexNowBody.urlList).size).toBe(indexNowBody.urlList.length);
  });

  it('skips storage preload for direct frontmatter matches', async () => {
    const sqls: string[] = [];
    const env = {
      DB: {
        prepare: (sql: string) => {
          if (sql.includes('AS sourceHash FROM skills')) return { bind: () => ({ first: async () => ({ sourceHash: 'test-hash' }) }) };
          sqls.push(sql);

          if (sql === 'SELECT category_slug FROM skill_categories WHERE skill_id = ?') {
            return {
              bind: () => ({
                all: async () => ({ results: [] }),
              }),
            };
          }

          if (sql.startsWith('DELETE FROM skill_categories WHERE skill_id = ?') || isRefreshStatement(sql)) {
            return {
              bind: () => ({
                run: async () => ({ success: true }),
              }),
            };
          }

          if (sql.includes('INSERT OR IGNORE INTO skill_categories')) {
            return {
              bind: () => ({
                run: async () => ({ success: true }),
              }),
            };
          }

          if (sql.startsWith('UPDATE skills SET classification_method = ?, updated_at = ? WHERE id = ?')) {
            return {
              bind: () => ({
                run: async () => ({ success: true }),
              }),
            };
          }

          throw new Error(`Unexpected SQL: ${sql}`);
        },
      },
      KV: {
        get: vi.fn(async () => null),
        put: vi.fn(async () => {}),
      },
      R2: { get: vi.fn(async () => null) },
    } as never;

    let acked = 0;
    let retried = 0;
    await classificationWorker.queue({
      messages: [{
        id: 'msg-direct',
        body: {
          type: 'classify',
          skillId: 'skill-direct',
          repoOwner: 'owner',
          repoName: 'repo',
          skillMdPath: 'skills/github/owner/repo/SKILL.md',
          frontmatterCategories: ['automation'],
        },
        ack: () => {
          acked += 1;
        },
        retry: () => {
          retried += 1;
        },
      }],
    } as never, env, {} as never);

    expect(acked).toBe(1);
    expect(retried).toBe(0);
    expect(sqls.some((sql) => sql.includes('FROM skills') && sql.includes('WHERE id IN'))).toBe(false);
  });

  it('treats canonicalized frontmatter aliases as direct category matches', async () => {
    const insertedCategories: string[] = [];
    const updatedMethods: string[] = [];
    const env = {
      DB: {
        prepare: (sql: string) => {
          if (sql.includes('AS sourceHash FROM skills')) return { bind: () => ({ first: async () => ({ sourceHash: 'test-hash' }) }) };
          if (sql === 'SELECT category_slug FROM skill_categories WHERE skill_id = ?') {
            return {
              bind: () => ({
                all: async () => ({ results: [] }),
              }),
            };
          }

          if (sql.startsWith('DELETE FROM skill_categories WHERE skill_id = ?') || isRefreshStatement(sql)) {
            return {
              bind: () => ({
                run: async () => ({ success: true }),
              }),
            };
          }

          if (sql.includes('INSERT OR IGNORE INTO skill_categories')) {
            return {
              bind: (_skillId: string, categorySlug: string) => ({
                run: async () => {
                  insertedCategories.push(categorySlug);
                  return { success: true };
                },
              }),
            };
          }

          if (sql.startsWith('UPDATE skills SET classification_method = ?, updated_at = ? WHERE id = ?')) {
            return {
              bind: (method: string) => ({
                run: async () => {
                  updatedMethods.push(method);
                  return { success: true };
                },
              }),
            };
          }

          throw new Error(`Unexpected SQL: ${sql}`);
        },
      },
      KV: {
        get: vi.fn(async () => null),
        put: vi.fn(async () => {}),
      },
      R2: { get: vi.fn(async () => null) },
    } as never;

    await classificationWorker.queue({
      messages: [{
        id: 'msg-direct-alias',
        body: {
          type: 'classify',
          skillId: 'skill-direct-alias',
          repoOwner: 'owner',
          repoName: 'repo',
          skillMdPath: 'skills/github/owner/repo/SKILL.md',
          frontmatterCategories: ['UI/UX', 'design-systems', 'responsive-design'],
        },
        ack: vi.fn(),
        retry: vi.fn(),
      }],
    } as never, env, {} as never);

    expect(updatedMethods).toEqual(['direct']);
    expect(insertedCategories).toEqual(['design', 'responsive']);
  });

  it('falls back to per-message processing when preload fails', async () => {
    const sqls: string[] = [];
    const env = {
      DB: {
        prepare: (sql: string) => {
          if (sql.includes('AS sourceHash FROM skills')) return { bind: () => ({ first: async () => ({ sourceHash: 'test-hash' }) }) };
          sqls.push(sql);

          if (sql.includes('FROM skills') && sql.includes('WHERE id IN')) {
            throw new Error('preload failed');
          }
          if (!isRefreshStatement(sql) && sql.includes('FROM skills') && sql.includes('WHERE id = ?')) {
            return {
              bind: () => ({ first: async () => ({
                slug: 'owner/skill-fallback', source_type: 'github', repo_owner: 'owner', repo_name: 'repo',
                skill_path: null, readme: null, tier: 'cold',
              }) }),
            };
          }

          if (sql === 'SELECT category_slug FROM skill_categories WHERE skill_id = ?') {
            return {
              bind: () => ({
                all: async () => ({ results: [] }),
              }),
            };
          }

          if (sql.startsWith('DELETE FROM skill_categories WHERE skill_id = ?') || isRefreshStatement(sql)) {
            return {
              bind: () => ({
                run: async () => ({ success: true }),
              }),
            };
          }

          if (sql.includes('INSERT OR IGNORE INTO skill_categories')) {
            return {
              bind: () => ({
                run: async () => ({ success: true }),
              }),
            };
          }

          if (sql.startsWith('UPDATE skills SET classification_method = ?, updated_at = ? WHERE id = ?')) {
            return {
              bind: () => ({
                run: async () => ({ success: true }),
              }),
            };
          }

          throw new Error(`Unexpected SQL: ${sql}`);
        },
      },
      KV: {
        get: vi.fn(async () => null),
        put: vi.fn(async () => {}),
      },
      R2: {
        get: vi.fn(async (key: string) => {
          if (key === 'skills/github/owner/repo/SKILL.md') {
            return {
              async text() {
                return 'This skill automates git workflows and repository maintenance.';
              },
            } as R2ObjectBody;
          }

          return null;
        }),
      },
    } as never;

    let acked = 0;
    let retried = 0;
    await classificationWorker.queue({
      messages: [{
        id: 'msg-fallback',
        body: {
          type: 'classify',
          skillId: 'skill-fallback',
          repoOwner: 'owner',
          repoName: 'repo',
          skillMdPath: 'skills/github/owner/repo/SKILL.md',
        },
        ack: () => {
          acked += 1;
        },
        retry: () => {
          retried += 1;
        },
      }],
    } as never, env, {} as never);

    expect(acked).toBe(1);
    expect(retried).toBe(0);
    expect(sqls.some((sql) => sql.includes('FROM skills') && sql.includes('WHERE id IN'))).toBe(true);
  });
});

describe('validated bilingual introduction generation', () => {
  const en = 'This skill audits dependencies for known vulnerabilities. Use it before releases.';
  const zh = '检查项目依赖中的已知漏洞，帮助了解依赖风险。适用于准备版本发布或核查项目依赖的场景。';
  function setup() {
    const { db, sqlite, queries } = createMigratedDb();
    const { kv, values } = createMemoryKv();
    const now = Date.now();
    sqlite.prepare(`INSERT INTO skills (id, name, slug, description, readme, content_hash, indexed_at, created_at)
      VALUES ('skill-1', 'Audit', 'owner/audit', 'Dependency auditor', '# Audit dependencies', 'hash1', ?, ?)`)
      .run(now, now);
    return { db, sqlite, queries, values, env: { DB: db, KV: kv, R2: { get: async () => null }, OPENROUTER_API_KEY: 'test', AI_MODEL: 'openrouter/free' } as never };
  }
  it('caps input and asks for grounded bilingual JSON', () => {
    const prompt = buildSkillSummaryPrompt('header ' + 'x'.repeat(5000), 'Automates git chores');
    expect(prompt).toContain('Author-provided short description: Automates git chores');
    expect(prompt).toContain('no marketing language');
    expect(prompt).toContain('zh-CN');
    expect(prompt).not.toContain('x'.repeat(2500));
    expect(buildSkillSummaryPrompt('source')).not.toContain('Author-provided short description');
  });
  it('rejects unfinished, analysis and overlong output', () => {
    expect(sanitizeSkillSummary('  "This skill reviews pull requests. It posts inline comments."  ')).toBe('This skill reviews pull requests. It posts inline comments.');
    for (const value of [null, '', 'ok', 'a'.repeat(700), 'The user wants a summary. Let me analyze the skill.']) expect(sanitizeSkillSummary(value)).toBeNull();
  });
  it('makes no model request without a key', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch');
    expect(await generateSkillSummary('source', null, {} as never)).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    fetch.mockRestore();
  });
  it('stores both languages atomically and reuses a valid content version', async () => {
    const { env, db, sqlite } = setup();
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ en, 'zh-CN': zh }) } }] })));
    try {
      expect(await ensureSkillSummary(env, { skillId: 'skill-1', skillSlug: 'owner/audit', skillMdContent: 'source' })).toBe(en);
      expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toMatchObject({
        model: 'openrouter/free', max_tokens: 220, reasoning: { enabled: false },
      });
      expect(sqlite.prepare('SELECT summary FROM skills').get()).toMatchObject({ summary: en });
      expect(sqlite.prepare('SELECT COUNT(*) AS count FROM skill_localizations').get()).toMatchObject({ count: 2 });
      await ensureSkillSummary(env, { skillId: 'skill-1', skillMdContent: 'source' });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(await persistSkillLocalizations(db, 'skill-1', 'hash1', { en, 'zh-CN': zh })).toBe(false);
    } finally { fetch.mockRestore(); sqlite.close(); }
  });
  it('leaves valid source text untouched and backs off on model failure', async () => {
    const { env, sqlite } = setup();
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('unavailable', { status: 503 }));
    try {
      expect(await ensureSkillSummary(env, { skillId: 'skill-1', skillMdContent: 'source' })).toBeNull();
      expect(sqlite.prepare('SELECT description, summary FROM skills').get()).toMatchObject({ description: 'Dependency auditor', summary: null });
      expect(sqlite.prepare('SELECT next_attempt_at FROM skill_localizations').get()?.next_attempt_at).toBeGreaterThan(Date.now());
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally { fetch.mockRestore(); sqlite.close(); }
  });
  it('honors configured repair batch bounds', () => {
    expect(normalizeSummaryBackfillBatchSize(undefined)).toBe(40);
    expect(normalizeSummaryBackfillBatchSize('10')).toBe(10);
    expect(normalizeSummaryBackfillBatchSize('9999')).toBe(200);
  });
  it('advances the bounded repair cursor and does not regenerate completed rows', async () => {
    const { env, sqlite, values } = setup();
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ en, 'zh-CN': zh }) } }] })));
    try {
      const result = await runSummaryBackfill(env);
      expect(result.generated).toBe(1);
      expect(values.get('summary-backfill:cursor:v2')).toBe('1');
      await runSummaryBackfill(env);
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally { fetch.mockRestore(); sqlite.close(); }
  });

  it('resumes at the interrupted introduction without treating a shared 429 as a content failure', async () => {
    const { env, sqlite, values } = setup();
    sqlite.exec(`INSERT INTO skills (id, name, slug, readme, content_hash, indexed_at)
      SELECT 'second', 'Second', 'owner/second', '# Another skill', 'hash2', indexed_at FROM skills`);
    const success = () => Response.json({ choices: [{ message: { content: JSON.stringify({ en, 'zh-CN': zh }) } }] });
    const request = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(success())
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '120' } }))
      .mockResolvedValueOnce(success());
    try {
      expect(await runSummaryBackfill(env)).toEqual({ processed: 1, generated: 1, cursor: 2 });
      expect(sqlite.prepare("SELECT count(*) AS n FROM skill_localizations WHERE skill_id='skill-1'").get()).toEqual({ n: 0 });
      expect((await runSummaryBackfill(env)).processed).toBe(0);
      expect(request).toHaveBeenCalledTimes(2);
      values.delete('openrouter:free:paused_until');
      expect(await runSummaryBackfill(env)).toEqual({ processed: 1, generated: 1, cursor: 1 });
      expect(request).toHaveBeenCalledTimes(3);
      expect(sqlite.prepare("SELECT summary FROM skills WHERE id='skill-1'").get()).toEqual({ summary: en });
    } finally { request.mockRestore(); sqlite.close(); }
  });

  it('reuses preloaded summaries and rechecks only the public revision immediately before inference', async () => {
    const { env, sqlite, queries } = setup();
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ en, 'zh-CN': zh }) } }] })));
    try {
      queries.length = 0;
      const result = await runSummaryBackfill(env);
      expect(result.generated).toBe(1);
      // One indexed privacy check for the single candidate about to be sent to the provider.
      const selectQueries = queries.filter(({ sql }) => sql.trim().toUpperCase().startsWith('SELECT') || sql.trim().toUpperCase().startsWith('WITH'));
      expect(selectQueries).toHaveLength(2);
      expect(selectQueries[0]?.sql).toContain('WITH candidates AS MATERIALIZED');
      expect(selectQueries[1]?.sql).toContain("id = ? AND visibility = 'public'");
    } finally { fetch.mockRestore(); sqlite.close(); }
  });
});

describe('precompiled deterministic classification and batched D1 persistence', () => {
  it('precompiles all predefined keyword and signal patterns at module load and caps scan length', () => {
    expect(PRECOMPILED_KEYWORD_PATTERNS.size).toBeGreaterThan(250);
    const initialSize = PRECOMPILED_KEYWORD_PATTERNS.size;

    const result = classifyByKeywords(
      'This skill automates git commit and branch workflows with vitest unit tests.',
      ['git', 'testing']
    );
    expect(result.categories).toContain('git');
    expect(PRECOMPILED_KEYWORD_PATTERNS.size).toBe(initialSize);

    // Content beyond 32 KiB is ignored so pathological files do not burn CPU.
    const beyondCap = `${'a'.repeat(KEYWORD_SCAN_MAX_CHARS + 32)} kubernetes helm pod deployment`;
    expect(classifyByKeywords(beyondCap).categories).toEqual(['productivity']);

    // countKeywordMatches resets lastIndex cleanly and caps matches per keyword.
    const gitPattern = PRECOMPILED_KEYWORD_PATTERNS.get('git')!;
    expect(countKeywordMatches('git git git git git', gitPattern, 3)).toBe(3);
    expect(gitPattern.lastIndex).toBe(0);
  });

  it('batches skill_categories and classification_method writes when D1 batch is available', async () => {
    const { db, sqlite } = createMigratedDb();
    const { kv } = createMemoryKv();
    const now = Date.now();
    const batchSpy = vi.spyOn(db, 'batch');

    try {
      sqlite.prepare(`
        INSERT INTO skills (id, name, slug, readme, content_hash, indexed_at, created_at)
        VALUES ('skill-batched', 'Git Helper', 'owner/git-helper', 'Automates git commit and branch management.', 'h1', ?, ?)
      `).run(now, now);

      await classificationWorker.queue({
        messages: [{
          id: 'msg-batched',
          body: {
            type: 'classify',
            skillId: 'skill-batched',
            skillSlug: 'owner/git-helper',
            repoOwner: 'owner',
            repoName: 'git-helper',
            skillMdPath: 'skills/github/owner/git-helper/SKILL.md',
            frontmatterCategories: ['git', 'automation'],
          },
          ack: vi.fn(),
          retry: vi.fn(),
        }],
      } as never, {
        DB: db,
        KV: kv,
        R2: { get: vi.fn(async () => null) } as unknown as R2Bucket,
      } as never, {} as never);

      expect(batchSpy).toHaveBeenCalledTimes(1);
      expect(sqlite.prepare('SELECT classification_method FROM skills WHERE id = ?').get('skill-batched'))
        .toEqual({ classification_method: 'direct' });
      expect(
        sqlite.prepare('SELECT category_slug FROM skill_categories WHERE skill_id = ? ORDER BY category_slug').all('skill-batched')
      ).toEqual([
        { category_slug: 'automation' },
        { category_slug: 'git' },
      ]);
    } finally {
      sqlite.close();
    }
  });
});
