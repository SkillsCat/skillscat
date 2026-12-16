import { DatabaseSync } from 'node:sqlite';

import { strToU8, zipSync } from 'fflate';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  default as indexingWorker,
  computeIndexingRateLimitAdmission,
  determineSkillVersionRelationType,
  extractStoredFileShas,
  findSkillMdFilePathFromTree,
  getExistingSkillSnapshot,
  getGitHubPathCommitCreatedAt,
  getLatestCommitSha,
  getRepositoryTree,
  getSkillCommitDates,
  getSkillMd,
  getStoredSourceCommitSha,
  mergeSkillPersistenceMetadata,
  queueDiscoveredSkillPaths,
  resolveVisibleSkillOriginMetadata,
  scanRepositorySkillPathsFromTree,
} from '../workers/indexing';
import { buildRepositoryTreeIndex } from '../workers/shared/github-license';
import type { GitHubTreeResponse, IndexingMessage } from '../workers/shared/types';
import { PublicGitHubRepositoryReader } from '../src/lib/server/github-client/public-web';
import { createMigratedDb } from './helpers/migrated-db';

afterEach(() => {
  vi.restoreAllMocks();
});

class SqliteD1Statement {
  private params: unknown[] = [];

  constructor(
    private readonly db: DatabaseSync,
    private readonly sql: string
  ) {}

  bind(...params: unknown[]) {
    this.params = params;
    return this;
  }

  async first<T>() {
    return (this.db.prepare(this.sql).get(...this.params) as T | undefined) ?? null;
  }
}

class SqliteD1Database {
  public prepareCalls = 0;

  constructor(private readonly db: DatabaseSync) {}

  prepare(sql: string) {
    this.prepareCalls += 1;
    return new SqliteD1Statement(this.db, sql);
  }
}

class MemoryKv {
  private readonly store = new Map<string, string>();
  putCalls = 0;
  deleteCalls = 0;

  async get(key: string) {
    return this.store.get(key) ?? null;
  }

  async put(key: string, value: string) {
    this.putCalls += 1;
    this.store.set(key, value);
  }

  async delete(key: string) {
    this.deleteCalls += 1;
    this.store.delete(key);
  }
}

function createRateLimitReservationNamespace(result: {
  allowed: boolean;
  status: 'allowed' | 'insufficient' | 'missing' | 'stale' | 'unavailable';
  remaining: number | null;
  required: number | null;
  resetAtEpochSec: number | null;
  retryAtEpochSec: number | null;
}) {
  const fetch = vi.fn(async () => new Response(JSON.stringify(result), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  }));
  const namespace = {
    idFromName: vi.fn(() => ({ name: 'github-rate-limit' })),
    get: vi.fn(() => ({ fetch })),
  };
  return { namespace, fetch };
}

function createIndexingMessage(): IndexingMessage {
  return {
    type: 'check_skill',
    repoOwner: 'backrunner',
    repoName: 'skillscat',
  };
}

describe('indexing GitHub budget admission', () => {
  it('fails closed when no managed GitHub rate-limit snapshot is available', () => {
    expect(computeIndexingRateLimitAdmission(null, 1, {
      restReserve: 500,
      estimatedRequestsPerMessage: 60,
    })).toMatchObject({
      allowed: false,
      status: 'unavailable',
    });
  });

  it('reserves capacity for every token and every message in the batch', () => {
    const now = Date.now();
    const snapshot = {
      bucket: 'rest' as const,
      limit: 10_000,
      remaining: 1_300,
      used: 8_700,
      resetAtEpochSec: Math.floor(now / 1000) + 600,
      updatedAtEpochMs: now,
      source: 'aggregate' as const,
      tokenCount: 2,
      knownTokenCount: 2,
    };

    expect(computeIndexingRateLimitAdmission(snapshot, 5, {
      restReserve: 500,
      estimatedRequestsPerMessage: 60,
    })).toMatchObject({
      allowed: true,
      required: 1_300,
    });

    expect(computeIndexingRateLimitAdmission({ ...snapshot, remaining: 1_299 }, 5, {
      restReserve: 500,
      estimatedRequestsPerMessage: 60,
    })).toMatchObject({
      allowed: false,
      required: 1_300,
    });
  });

  it('requeues budget deferrals with delay and acknowledges the original message', async () => {
    const resetAtEpochSec = Math.floor(Date.now() / 1000) + 600;
    const { namespace } = createRateLimitReservationNamespace({
      allowed: false,
      status: 'insufficient',
      remaining: 500,
      required: 560,
      resetAtEpochSec,
      retryAtEpochSec: resetAtEpochSec,
    });
    const sendBatch = vi.fn(async () => undefined);
    const ack = vi.fn();
    const retry = vi.fn();

    await indexingWorker.queue({
      queue: 'skillscat-indexing',
      messages: [{
        id: 'msg-budget',
        timestamp: new Date(),
        attempts: 1,
        body: createIndexingMessage(),
        ack,
        retry,
      }],
      ackAll: vi.fn(),
      retryAll: vi.fn(),
    }, {
      GITHUB_TOKEN: 'token-a',
      STATE_DO: namespace,
      INDEXING_QUEUE: { sendBatch },
    } as never, {} as never);

    expect(sendBatch).toHaveBeenCalledWith([
      expect.objectContaining({
        body: expect.objectContaining({
          repoOwner: 'backrunner',
          repoName: 'skillscat',
          rateLimitDeferrals: 1,
        }),
        delaySeconds: expect.any(Number),
      }),
    ]);
    expect(ack).toHaveBeenCalledOnce();
    expect(retry).not.toHaveBeenCalled();
  });

  it('backs off stale budget state per message without inheriting another message deferral count', async () => {
    const nowEpochSec = Math.floor(Date.now() / 1000);
    const { namespace } = createRateLimitReservationNamespace({
      allowed: false,
      status: 'stale',
      remaining: 500,
      required: 620,
      resetAtEpochSec: nowEpochSec,
      retryAtEpochSec: nowEpochSec,
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'x-ratelimit-limit': '5000',
        'x-ratelimit-remaining': '4000',
        'x-ratelimit-reset': String(nowEpochSec + 3600),
      },
    }));
    const sendBatch = vi.fn(async () => undefined);
    const firstAck = vi.fn();
    const secondAck = vi.fn();

    await indexingWorker.queue({
      queue: 'skillscat-indexing',
      messages: [
        {
          id: 'msg-new',
          timestamp: new Date(),
          attempts: 1,
          body: createIndexingMessage(),
          ack: firstAck,
          retry: vi.fn(),
        },
        {
          id: 'msg-old',
          timestamp: new Date(),
          attempts: 1,
          body: {
            ...createIndexingMessage(),
            repoName: 'skillscat-old',
            rateLimitDeferrals: 5,
          },
          ack: secondAck,
          retry: vi.fn(),
        },
      ],
      ackAll: vi.fn(),
      retryAll: vi.fn(),
    }, {
      GITHUB_TOKEN: 'token-a',
      STATE_DO: namespace,
      INDEXING_QUEUE: { sendBatch },
    } as never, {} as never);

    const replayed = sendBatch.mock.calls[0]?.[0] as Array<{
      body: IndexingMessage;
      delaySeconds: number;
    }>;
    expect(replayed).toHaveLength(2);
    expect(replayed[0].body.rateLimitDeferrals).toBe(1);
    expect(replayed[0].delaySeconds).toBeGreaterThanOrEqual(60);
    expect(replayed[0].delaySeconds).toBeLessThan(90);
    expect(replayed[1].body.rateLimitDeferrals).toBe(6);
    expect(replayed[1].delaySeconds).toBeGreaterThanOrEqual(1_920);
    expect(replayed[1].delaySeconds).toBeLessThan(1_950);
    expect(firstAck).toHaveBeenCalledOnce();
    expect(secondAck).toHaveBeenCalledOnce();
  });

  it('uses native Queue retries after the bounded self-requeue window', async () => {
    const resetAtEpochSec = Math.floor(Date.now() / 1000) + 600;
    const { namespace } = createRateLimitReservationNamespace({
      allowed: false,
      status: 'insufficient',
      remaining: 500,
      required: 560,
      resetAtEpochSec,
      retryAtEpochSec: resetAtEpochSec,
    });
    const sendBatch = vi.fn(async () => undefined);
    const ack = vi.fn();
    const retry = vi.fn();

    await indexingWorker.queue({
      queue: 'skillscat-indexing',
      messages: [{
        id: 'msg-budget-cap',
        timestamp: new Date(),
        attempts: 1,
        body: {
          ...createIndexingMessage(),
          rateLimitDeferrals: 12,
        },
        ack,
        retry,
      }],
      ackAll: vi.fn(),
      retryAll: vi.fn(),
    }, {
      GITHUB_TOKEN: 'token-a',
      STATE_DO: namespace,
      INDEXING_QUEUE: { sendBatch },
    } as never, {} as never);

    expect(sendBatch).not.toHaveBeenCalled();
    expect(ack).not.toHaveBeenCalled();
    expect(retry).toHaveBeenCalledOnce();
    expect(retry).toHaveBeenCalledWith({ delaySeconds: expect.any(Number) });
  });
});

describe('indexing worker snapshot lookup', () => {
  it('loads the stored skill snapshot in one query and reuses file_structure data', async () => {
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(`
      CREATE TABLE skills (
        license_status TEXT, license_source TEXT, tier TEXT,
        id TEXT PRIMARY KEY NOT NULL,
        slug TEXT NOT NULL,
        source_type TEXT NOT NULL,
        visibility TEXT NOT NULL,
        repo_owner TEXT,
        repo_name TEXT,
        skill_path TEXT,
        stars INTEGER NOT NULL,
        commit_sha TEXT,
        file_structure TEXT,
        last_commit_at INTEGER,
        skill_md_first_commit_at INTEGER,
        repo_created_at INTEGER,
        created_at INTEGER NOT NULL,
        indexed_at INTEGER
      );
    `);
    sqlite.prepare(`
      INSERT INTO skills (
        id, slug, source_type, visibility, repo_owner, repo_name, skill_path, stars,
        commit_sha, file_structure, last_commit_at, skill_md_first_commit_at,
        repo_created_at, created_at, indexed_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'skill-1',
      'backrunner/skillscat/cursor',
      'github',
      'public',
      'backrunner',
      'skillscat',
      'agents/cursor',
      42,
      'sha-123',
      JSON.stringify({
        files: [
          { path: 'SKILL.md', sha: 'blob-skill' },
          { path: 'README.md', sha: 'blob-readme' },
        ],
      }),
      1710000000000,
      1700000000000,
      1690000000000,
      1680000000000,
      1715000000000
    );

    const db = new SqliteD1Database(sqlite);
    const snapshot = await getExistingSkillSnapshot(
      'backrunner',
      'skillscat',
      'agents/cursor',
      { DB: db } as never
    );

    expect(db.prepareCalls).toBe(1);
    expect(snapshot).toEqual(expect.objectContaining({
      id: 'skill-1',
      slug: 'backrunner/skillscat/cursor',
      sourceType: 'github',
      visibility: 'public',
      repoOwner: 'backrunner',
      repoName: 'skillscat',
      skillPath: 'agents/cursor',
      stars: 42,
      commitSha: 'sha-123',
      lastCommitAt: 1710000000000,
      skillMdFirstCommitAt: 1700000000000,
      repoCreatedAt: 1690000000000,
      createdAt: 1680000000000,
      indexedAt: 1715000000000,
      fileStructure: JSON.stringify({
        files: [
          { path: 'SKILL.md', sha: 'blob-skill' },
          { path: 'README.md', sha: 'blob-readme' },
        ],
      }),
    }));

    expect(
      Array.from(extractStoredFileShas(snapshot?.fileStructure || null, 'backrunner/skillscat').entries())
    ).toEqual([
      ['SKILL.md', 'blob-skill'],
      ['README.md', 'blob-readme'],
    ]);
  });
});

describe('indexing worker commit timestamp selection', () => {
  it('prefers author date when deriving the first SKILL.md commit timestamp', () => {
    expect(getGitHubPathCommitCreatedAt({
      commit: {
        author: { date: '2024-01-02T03:04:05Z' },
        committer: { date: '2024-02-03T04:05:06Z' },
      },
    })).toBe(Date.parse('2024-01-02T03:04:05Z'));
  });

  it('falls back to committer date when author date is missing', () => {
    expect(getGitHubPathCommitCreatedAt({
      commit: {
        author: null,
        committer: { date: '2024-02-03T04:05:06Z' },
      },
    })).toBe(Date.parse('2024-02-03T04:05:06Z'));
  });
});

describe('indexing worker commit pinning', () => {
  it('pins Contents, Tree, and commit history requests to the same commit SHA', async () => {
    const commitSha = '0123456789abcdef0123456789abcdef01234567';
    const calls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
      calls.push(url);

      if (url === `https://api.github.com/repos/octocat/skills/contents/demo/SKILL.md?ref=${commitSha}`) {
        return new Response(JSON.stringify({
          name: 'SKILL.md',
          path: 'demo/SKILL.md',
          sha: 'blob-sha',
          size: 7,
          url,
          html_url: '',
          git_url: '',
          download_url: '',
          type: 'file',
          content: 'IyBEZW1v',
          encoding: 'base64',
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url === `https://api.github.com/repos/octocat/skills/git/trees/${commitSha}?recursive=1`) {
        return new Response(JSON.stringify({
          sha: 'tree-sha',
          tree: [],
          truncated: false,
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url === `https://api.github.com/repos/octocat/skills/commits?sha=${commitSha}&per_page=1&path=demo%2FSKILL.md`) {
        return new Response(JSON.stringify([{
          sha: commitSha,
          commit: {
            author: { date: '2026-01-02T03:04:05Z' },
            committer: { date: '2026-02-03T04:05:06Z' },
          },
        }]), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      throw new Error(`Unexpected GitHub request: ${url}`);
    });

    const env = { GITHUB_TOKEN: 'test-token' } as never;
    await getSkillMd('octocat', 'skills', commitSha, env, 'demo');
    await getRepositoryTree('octocat', 'skills', commitSha, env);
    await getSkillCommitDates('octocat', 'skills', 'demo/SKILL.md', commitSha, env);

    expect(calls).toEqual([
      `https://api.github.com/repos/octocat/skills/contents/demo/SKILL.md?ref=${commitSha}`,
      `https://api.github.com/repos/octocat/skills/git/trees/${commitSha}?recursive=1`,
      `https://api.github.com/repos/octocat/skills/commits?sha=${commitSha}&per_page=1&path=demo%2FSKILL.md`,
    ]);
  });

  it('downloads the pinned ZIP before falling back to raw file reads', async () => {
    const commitSha = '0123456789abcdef0123456789abcdef01234567';
    const apiCalls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
      apiCalls.push(url);
      return new Response(JSON.stringify({ message: 'rate limited' }), {
        status: 429,
        headers: {
          'content-type': 'application/json',
          'retry-after': '60',
          'x-ratelimit-remaining': '0',
        },
      });
    });

    const repositoryHtml = `<script type="application/json" data-target="react-app.embeddedData">${JSON.stringify({
      payload: {
        codeViewRepoRoute: {
          refInfo: { name: 'main', refType: 'branch', currentOid: commitSha },
          tree: {
            items: [{ path: 'demo', contentType: 'directory' }],
            totalCount: 1,
          },
        },
        codeViewLayoutRoute: {
          repo: {
            id: 123,
            name: 'skills',
            ownerLogin: 'octocat',
            defaultBranch: 'main',
            createdAt: '2026-01-02T03:04:05Z',
            private: false,
            public: true,
            isOrgOwned: false,
            isFork: false,
          },
        },
        sidebarAbout: {
          repoName: 'skills',
          ownerLogin: 'octocat',
          stargazerCount: 0,
          forksCount: 0,
          repo: {
            ownerId: 456,
            ownerAvatarUrl: 'https://avatars.githubusercontent.com/u/456?v=4',
            isPrivate: false,
            isFork: false,
          },
        },
      },
    })}</script>`;
    const archive = zipSync({
      [`skills-${commitSha}/demo/SKILL.md`]: strToU8('# Demo\n'),
    });
    const publicCalls: string[] = [];
    const publicReader = new PublicGitHubRepositoryReader('octocat', 'skills', {
      cache: false,
      expectedHeadSha: commitSha,
      fetch: vi.fn(async (input) => {
        const url = typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
        publicCalls.push(url);
        if (url === 'https://github.com/octocat/skills') {
          return new Response(repositoryHtml);
        }
        if (url === `https://codeload.github.com/octocat/skills/zip/${commitSha}`) {
          return new Response(Uint8Array.from(archive).buffer);
        }
        throw new Error(`Unexpected public GitHub request: ${url}`);
      }) as typeof fetch,
    });

    const skillMd = await getSkillMd(
      'octocat',
      'skills',
      commitSha,
      { GITHUB_TOKEN: 'test-token' } as never,
      'demo',
      publicReader
    );

    expect(skillMd).toMatchObject({ path: 'demo/SKILL.md', type: 'file' });
    expect(skillMd?.content ? atob(skillMd.content) : '').toBe('# Demo\n');
    expect(apiCalls).toEqual([
      `https://api.github.com/repos/octocat/skills/contents/demo/SKILL.md?ref=${commitSha}`,
      'https://api.github.com/graphql',
    ]);
    expect(publicCalls).toEqual([
      'https://github.com/octocat/skills',
      `https://codeload.github.com/octocat/skills/zip/${commitSha}`,
    ]);
  });

  it('propagates failure when both latest-commit sources are unavailable', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(
      JSON.stringify({ message: 'rate limited' }),
      {
        status: 429,
        headers: {
          'content-type': 'application/json',
          'retry-after': '60',
          'x-ratelimit-remaining': '0',
        },
      }
    ));
    const publicReader = new PublicGitHubRepositoryReader('octocat', 'skills', {
      cache: false,
      fetch: vi.fn(async () => new Response('unavailable', { status: 503 })) as typeof fetch,
    });

    await expect(getLatestCommitSha(
      'octocat',
      'skills',
      { GITHUB_TOKEN: 'test-token' } as never,
      'main',
      publicReader
    )).rejects.toMatchObject({ reason: 'request_failed' });
  });

  it('serves sha-pinned commit history through the GraphQL fallback when REST is rate limited', async () => {
    const commitSha = '0123456789abcdef0123456789abcdef01234567';
    const calls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
      calls.push(url);

      if (url === 'https://api.github.com/graphql') {
        return new Response(JSON.stringify({
          data: {
            repository: {
              object: {
                __typename: 'Commit',
                history: {
                  nodes: [{ oid: commitSha, committedDate: '2026-02-03T04:05:06Z' }],
                },
              },
            },
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ message: 'rate limited' }), {
        status: 429,
        headers: {
          'content-type': 'application/json',
          'retry-after': '60',
          'x-ratelimit-remaining': '0',
        },
      });
    });

    const result = await getSkillCommitDates(
      'octocat',
      'skills',
      'demo/SKILL.md',
      commitSha,
      { GITHUB_TOKEN: 'test-token' } as never
    );

    expect(calls).toEqual([
      `https://api.github.com/repos/octocat/skills/commits?sha=${commitSha}&per_page=1&path=demo%2FSKILL.md`,
      'https://api.github.com/graphql',
    ]);
    // The GraphQL fallback only exposes the committer date, so the first
    // commit timestamp stays unknown instead of being guessed.
    expect(result).toEqual({
      lastCommitAt: Date.parse('2026-02-03T04:05:06Z'),
      firstCommitAt: null,
    });
  });

  it('captures ZIP contents per basePath when one reader serves multiple skill paths', async () => {
    const commitSha = '0123456789abcdef0123456789abcdef01234567';
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(
      JSON.stringify({ message: 'rate limited' }),
      {
        status: 429,
        headers: {
          'content-type': 'application/json',
          'retry-after': '60',
          'x-ratelimit-remaining': '0',
        },
      }
    ));

    const repositoryHtml = `<script type="application/json" data-target="react-app.embeddedData">${JSON.stringify({
      payload: {
        codeViewRepoRoute: {
          refInfo: { name: 'main', refType: 'branch', currentOid: commitSha },
          tree: {
            items: [{ path: 'skills', contentType: 'directory' }],
            totalCount: 1,
          },
        },
        codeViewLayoutRoute: {
          repo: {
            id: 123,
            name: 'skills',
            ownerLogin: 'octocat',
            defaultBranch: 'main',
            createdAt: '2026-01-02T03:04:05Z',
            private: false,
            public: true,
            isOrgOwned: false,
            isFork: false,
          },
        },
        sidebarAbout: {
          repoName: 'skills',
          ownerLogin: 'octocat',
          stargazerCount: 0,
          forksCount: 0,
          repo: {
            ownerId: 456,
            ownerAvatarUrl: 'https://avatars.githubusercontent.com/u/456?v=4',
            isPrivate: false,
            isFork: false,
          },
        },
      },
    })}</script>`;
    const archive = zipSync({
      [`skills-${commitSha}/skills/alpha/SKILL.md`]: strToU8('# Alpha\n'),
      [`skills-${commitSha}/skills/beta/SKILL.md`]: strToU8('# Beta\n'),
    });
    const publicCalls: string[] = [];
    const publicReader = new PublicGitHubRepositoryReader('octocat', 'skills', {
      cache: false,
      expectedHeadSha: commitSha,
      fetch: vi.fn(async (input) => {
        const url = typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
        publicCalls.push(url);
        if (url === 'https://github.com/octocat/skills') {
          return new Response(repositoryHtml);
        }
        if (url === `https://codeload.github.com/octocat/skills/zip/${commitSha}`) {
          return new Response(Uint8Array.from(archive).buffer);
        }
        throw new Error(`Unexpected public GitHub request: ${url}`);
      }) as typeof fetch,
    });

    const env = { GITHUB_TOKEN: 'test-token' } as never;
    const alphaTree = await getRepositoryTree('octocat', 'skills', commitSha, env, publicReader, 'skills/alpha');
    const betaTree = await getRepositoryTree('octocat', 'skills', commitSha, env, publicReader, 'skills/beta');

    expect(alphaTree.publicSnapshot?.capturedFiles.has('skills/alpha/SKILL.md')).toBe(true);
    expect(alphaTree.publicSnapshot?.capturedFiles.has('skills/beta/SKILL.md')).toBe(false);
    expect(betaTree.publicSnapshot?.capturedFiles.has('skills/beta/SKILL.md')).toBe(true);
    // One metadata page plus one ZIP download per capture scope.
    expect(publicCalls).toEqual([
      'https://github.com/octocat/skills',
      `https://codeload.github.com/octocat/skills/zip/${commitSha}`,
      `https://codeload.github.com/octocat/skills/zip/${commitSha}`,
    ]);
  });
});

describe('indexing worker persistence metadata merge', () => {
  it('keeps the earliest known creation timestamps for an existing skill', () => {
    expect(mergeSkillPersistenceMetadata({
      lastCommitAt: 1_710_000_000_000,
      skillMdFirstCommitAt: 1_700_000_000_000,
      repoCreatedAt: 1_690_000_000_000,
    }, {
      contentHash: 'hash-next',
      lastCommitAt: null,
      skillMdFirstCommitAt: 1_720_000_000_000,
      repoCreatedAt: 1_695_000_000_000,
    })).toEqual({
      contentHash: 'hash-next',
      lastCommitAt: 1_710_000_000_000,
      skillMdFirstCommitAt: 1_700_000_000_000,
      repoCreatedAt: 1_690_000_000_000,
    });
  });

  it('accepts newly discovered earlier timestamps from a reindex', () => {
    expect(mergeSkillPersistenceMetadata({
      lastCommitAt: 1_710_000_000_000,
      skillMdFirstCommitAt: 1_700_000_000_000,
      repoCreatedAt: 1_690_000_000_000,
    }, {
      contentHash: 'hash-next',
      lastCommitAt: 1_715_000_000_000,
      skillMdFirstCommitAt: 1_680_000_000_000,
      repoCreatedAt: 1_685_000_000_000,
    })).toEqual({
      contentHash: 'hash-next',
      lastCommitAt: 1_715_000_000_000,
      skillMdFirstCommitAt: 1_680_000_000_000,
      repoCreatedAt: 1_685_000_000_000,
    });
  });
});

describe('indexing worker lineage helpers', () => {
  it('prefers the source current commit sha over the last version commit sha', () => {
    expect(getStoredSourceCommitSha({
      currentCommitSha: 'sha-current',
      latestVersionCommitSha: 'sha-old-version',
    })).toBe('sha-current');
  });

  it('marks a source as modified when its current snapshot differs from the lineage root', () => {
    expect(determineSkillVersionRelationType({
      sourceId: 'source-copy',
      currentSnapshotId: 'snapshot-modified',
      lineageRootSnapshotId: 'snapshot-origin',
      canonicalSourceId: 'source-copy',
    })).toBe('modified_from');
  });

  it('marks an unchanged copied snapshot as a historical copy', () => {
    expect(determineSkillVersionRelationType({
      sourceId: 'source-copy',
      currentSnapshotId: 'snapshot-origin',
      lineageRootSnapshotId: 'snapshot-origin',
      canonicalSourceId: 'source-original',
    })).toBe('historical_copy_of');
  });

  it('returns canonical when the source still owns its root snapshot', () => {
    expect(determineSkillVersionRelationType({
      sourceId: 'source-original',
      currentSnapshotId: 'snapshot-origin',
      lineageRootSnapshotId: 'snapshot-origin',
      canonicalSourceId: 'source-original',
    })).toBe('canonical');
  });

  it('only surfaces origin metadata when the visible skill truly derives from another source', () => {
    expect(resolveVisibleSkillOriginMetadata({
      sourceId: 'source-copy',
      currentSnapshotId: 'snapshot-modified',
      lineageRootSnapshotId: 'snapshot-origin',
      lineageRootSnapshot: {
        canonicalSourceId: 'source-original',
        canonicalSkillId: 'skill-original',
        canonicalSlug: 'origin/toolbox/claude',
        canonicalRepoOwner: 'origin',
        canonicalRepoName: 'toolbox',
        canonicalSkillPath: '.claude',
        canonicalCommitSha: 'sha-origin',
      },
    })).toEqual({
      originSkillId: 'skill-original',
      originSlug: 'origin/toolbox/claude',
      originRepoOwner: 'origin',
      originRepoName: 'toolbox',
      originSkillPath: '.claude',
      originCommitSha: 'sha-origin',
      originRelationType: 'modified_from',
    });

    expect(resolveVisibleSkillOriginMetadata({
      sourceId: 'source-original',
      currentSnapshotId: 'snapshot-origin',
      lineageRootSnapshotId: 'snapshot-origin',
      lineageRootSnapshot: {
        canonicalSourceId: 'source-original',
        canonicalSkillId: 'skill-original',
        canonicalSlug: 'origin/toolbox/claude',
        canonicalRepoOwner: 'origin',
        canonicalRepoName: 'toolbox',
        canonicalSkillPath: '.claude',
        canonicalCommitSha: 'sha-origin',
      },
    })).toEqual({
      originSkillId: null,
      originSlug: null,
      originRepoOwner: null,
      originRepoName: null,
      originSkillPath: null,
      originCommitSha: null,
      originRelationType: null,
    });
  });
});

describe('queueDiscoveredSkillPaths', () => {
  it('preserves the exact SKILL.md casing discovered in the repository tree', async () => {
    const kv = new MemoryKv();
    const send = vi.fn(async () => undefined);

    await queueDiscoveredSkillPaths(
      createIndexingMessage(),
      'backrunner',
      'skillscat',
      'sha-123',
      ['agents/cursor'],
      {
        KV: kv,
        INDEXING_QUEUE: { send },
      } as never,
      {
        sha: 'sha-123',
        truncated: false,
        tree: [{
          path: 'agents/cursor/skill.md',
          type: 'blob',
          sha: 'blob-123',
          mode: '100644',
        }],
      }
    );

    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      skillPath: 'agents/cursor',
      skillFilePath: 'agents/cursor/skill.md',
    }));
  });

  it('suppresses duplicate discovered path enqueues while the first batch is still pending', async () => {
    const kv = new MemoryKv();
    const send = vi.fn(async () => undefined);

    const queuedFirst = await queueDiscoveredSkillPaths(
      createIndexingMessage(),
      'backrunner',
      'skillscat',
      'sha-123',
      ['agents/cursor', 'agents/opencode'],
      {
        KV: kv,
        INDEXING_QUEUE: { send },
      } as never
    );

    const queuedSecond = await queueDiscoveredSkillPaths(
      createIndexingMessage(),
      'backrunner',
      'skillscat',
      'sha-123',
      ['agents/cursor', 'agents/opencode'],
      {
        KV: kv,
        INDEXING_QUEUE: { send },
      } as never
    );

    expect(queuedFirst).toBe(2);
    expect(queuedSecond).toBe(0);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenNthCalledWith(1, expect.objectContaining({
      skillPath: 'agents/cursor',
      queuedAsPending: true,
    }));
    expect(send).toHaveBeenNthCalledWith(2, expect.objectContaining({
      skillPath: 'agents/opencode',
      queuedAsPending: true,
    }));
  });

  it('clears the pending marker when enqueue fails so the path can be retried', async () => {
    const kv = new MemoryKv();
    const send = vi.fn()
      .mockRejectedValueOnce(new Error('queue unavailable'))
      .mockResolvedValueOnce(undefined);

    await expect(
      queueDiscoveredSkillPaths(
        createIndexingMessage(),
        'backrunner',
        'skillscat',
        'sha-123',
        ['agents/cursor'],
        {
          KV: kv,
          INDEXING_QUEUE: { send },
        } as never
      )
    ).rejects.toThrow('queue unavailable');

    await expect(
      queueDiscoveredSkillPaths(
        createIndexingMessage(),
        'backrunner',
        'skillscat',
        'sha-123',
        ['agents/cursor'],
        {
          KV: kv,
          INDEXING_QUEUE: { send },
        } as never
      )
    ).resolves.toBe(1);

    expect(send).toHaveBeenCalledTimes(2);
  });

  it('skips pending KV markers for force reindex discovered paths', async () => {
    const kv = new MemoryKv();
    const send = vi.fn(async () => undefined);

    const queued = await queueDiscoveredSkillPaths(
      {
        ...createIndexingMessage(),
        forceReindex: true,
      },
      'backrunner',
      'skillscat',
      'sha-123',
      ['agents/cursor'],
      {
        KV: kv,
        INDEXING_QUEUE: { send },
      } as never
    );

    expect(queued).toBe(1);
    expect(kv.putCalls).toBe(0);
    expect(kv.deleteCalls).toBe(0);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      skillPath: 'agents/cursor',
      forceReindex: true,
      queuedAsPending: false,
    }));
  });

  it('lets a pending-backed duplicate clean up its marker after a non-pending message processed first', async () => {
    const kv = new MemoryKv();
    const processedKey = 'indexing:processed:backrunner/skillscat:agents/cursor:sha-123';
    const pendingKey = 'indexing:pending:backrunner/skillscat:agents/cursor:sha-123';
    await kv.put(processedKey, '1');
    await kv.put(pendingKey, '1');
    kv.putCalls = 0;
    kv.deleteCalls = 0;

    const repoResponse = {
      fork: false,
      owner: { login: 'backrunner' },
      name: 'skillscat',
      stargazers_count: 10,
      forks_count: 1,
      default_branch: 'main',
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const rawUrl = typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

      if (rawUrl === 'https://api.github.com/repos/backrunner/skillscat') {
        return new Response(JSON.stringify(repoResponse), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      if (rawUrl === 'https://api.github.com/repos/backrunner/skillscat/commits/main') {
        return new Response(JSON.stringify({ sha: 'sha-123' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      throw new Error(`Unexpected GitHub request: ${rawUrl}`);
    });

    const ackFirst = vi.fn();
    const ackSecond = vi.fn();
    const retryFirst = vi.fn();
    const retrySecond = vi.fn();

    const { namespace } = createRateLimitReservationNamespace({
      allowed: true,
      status: 'allowed',
      remaining: 4000,
      required: 620,
      resetAtEpochSec: Math.floor(Date.now() / 1000) + 3600,
      retryAtEpochSec: Math.floor(Date.now() / 1000) + 600,
    });

    await indexingWorker.queue({
      messages: [
        {
          id: 'msg-non-pending',
          body: {
            type: 'check_skill',
            repoOwner: 'backrunner',
            repoName: 'skillscat',
            skillPath: 'agents/cursor',
          },
          ack: ackFirst,
          retry: retryFirst,
        },
        {
          id: 'msg-pending',
          body: {
            type: 'check_skill',
            repoOwner: 'backrunner',
            repoName: 'skillscat',
            skillPath: 'agents/cursor',
            queuedAsPending: true,
          },
          ack: ackSecond,
          retry: retrySecond,
        },
      ],
    } as never, {
      DB: { prepare: () => ({ bind: () => ({ first: async () => null }) }) },
      KV: kv,
      GITHUB_TOKEN: 'token-a',
      STATE_DO: namespace,
    } as never, {} as never);

    expect(ackFirst).toHaveBeenCalledTimes(1);
    expect(ackSecond).toHaveBeenCalledTimes(1);
    expect(retryFirst).not.toHaveBeenCalled();
    expect(retrySecond).not.toHaveBeenCalled();
    await expect(kv.get(pendingKey)).resolves.toBeNull();
    expect(kv.deleteCalls).toBe(1);
  });
});

describe('indexing worker negative repository path', () => {
  it('resolves the current default-branch head instead of trusting a stale PushEvent SHA', async () => {
    const requestedUrls: string[] = [];
    const currentHead = 'b'.repeat(40);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
      requestedUrls.push(url);

      if (url === 'https://api.github.com/repos/noise/unrelated') {
        return new Response(JSON.stringify({
          fork: false,
          owner: { login: 'noise' },
          name: 'unrelated',
          stargazers_count: 0,
          forks_count: 0,
          default_branch: 'main',
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }

      if (url === 'https://api.github.com/repos/noise/unrelated/commits/main') {
        return new Response(JSON.stringify({ sha: currentHead }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      if (url === `https://api.github.com/repos/noise/unrelated/git/trees/${currentHead}?recursive=1`) {
        return new Response(JSON.stringify({
          sha: 'tree-sha',
          truncated: false,
          tree: [{ path: 'README.md', type: 'blob', sha: 'readme', mode: '100644' }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }

      throw new Error(`Unexpected request: ${url}`);
    });

    const ack = vi.fn();
    const retry = vi.fn();
    const { namespace } = createRateLimitReservationNamespace({
      allowed: true,
      status: 'allowed',
      remaining: 4000,
      required: 560,
      resetAtEpochSec: Math.floor(Date.now() / 1000) + 3600,
      retryAtEpochSec: Math.floor(Date.now() / 1000) + 600,
    });
    await indexingWorker.queue({
      queue: 'skillscat-indexing',
      messages: [{
        id: 'msg-no-skill',
        timestamp: new Date(),
        body: {
          type: 'check_skill',
          repoOwner: 'noise',
          repoName: 'unrelated',
          headSha: 'a'.repeat(40),
          gitRef: 'refs/heads/main',
          discoverySource: 'github-events',
        },
        ack,
        retry,
      }],
      ackAll: vi.fn(),
      retryAll: vi.fn(),
    }, {
      DB: { prepare: () => ({ bind: () => ({ first: async () => null, run: async () => ({ success: true }) }) }) },
      KV: new MemoryKv(),
      GITHUB_TOKEN: 'token-a',
      STATE_DO: namespace,
      GITHUB_HTML_INDEXING_FALLBACK_ENABLED: '1',
    } as never, {
      waitUntil: vi.fn(),
      passThroughOnException: vi.fn(),
    });

    expect(ack).toHaveBeenCalledOnce();
    expect(retry).not.toHaveBeenCalled();
    expect(requestedUrls).toEqual([
      'https://api.github.com/repos/noise/unrelated',
      'https://api.github.com/repos/noise/unrelated/commits/main',
      `https://api.github.com/repos/noise/unrelated/git/trees/${currentHead}?recursive=1`,
    ]);
  });
});

async function computeGitBlobShaHex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const header = new TextEncoder().encode(`blob ${bytes.byteLength}\0`);
  const payload = new Uint8Array(header.byteLength + bytes.byteLength);
  payload.set(header);
  payload.set(bytes, header.byteLength);
  const digest = await crypto.subtle.digest('SHA-1', payload);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

describe('single-pass RepositoryTreeIndex & inline deterministic classification', () => {
  it('indexes SKILL.md paths, license files, and prefix-scoped directory blobs in one pass without prefix leakage', () => {
    const tree: GitHubTreeResponse = {
      sha: 'tree-sha',
      truncated: false,
      tree: [
        { path: 'LICENSE', type: 'blob', sha: 'lic-root', mode: '100644', size: 20 },
        { path: 'skills/alpha-extra/SKILL.md', type: 'blob', sha: 'md-extra', mode: '100644', size: 12 },
        { path: 'skills/alpha/SKILL.md', type: 'blob', sha: 'md-alpha', mode: '100644', size: 10 },
        { path: 'skills/alpha/COPYING', type: 'blob', sha: 'lic-alpha', mode: '100644', size: 15 },
        { path: 'skills/alpha/scripts/run.sh', type: 'blob', sha: 'sh-alpha', mode: '100755', size: 30 },
        { path: 'skills/alpha0/SKILL.md', type: 'blob', sha: 'md-alpha0', mode: '100644', size: 10 },
        { path: 'SKILL.md', type: 'blob', sha: 'md-root', mode: '100644', size: 8 },
      ],
    };

    const index = buildRepositoryTreeIndex(tree);
    expect(findSkillMdFilePathFromTree(tree, null, index)).toBe('SKILL.md');
    expect(findSkillMdFilePathFromTree(tree, 'skills/alpha', index)).toBe('skills/alpha/SKILL.md');
    expect(findSkillMdFilePathFromTree(tree, 'skills/missing', index)).toBeUndefined();
    expect(scanRepositorySkillPathsFromTree(tree, index)).toEqual([
      '',
      'skills/alpha',
      'skills/alpha-extra',
      'skills/alpha0',
    ]);
    expect(index.licenseBlobsByDir.get('')?.map((entry) => entry.path)).toEqual(['LICENSE']);
    expect(index.licenseBlobsByDir.get('skills/alpha')?.map((entry) => entry.path)).toEqual(['skills/alpha/COPYING']);
    expect(index.getBlobsForSkillPath('skills/alpha').map((entry) => entry.normPath)).toEqual([
      'skills/alpha/SKILL.md',
      'skills/alpha/COPYING',
      'skills/alpha/scripts/run.sh',
    ]);
  });

  it('fetches SKILL.md via raw.githubusercontent.com without /contents, shares one tree across sibling messages, and classifies deterministically inline', async () => {
    const { db, sqlite, queries } = createMigratedDb();
    const commitSha = 'c'.repeat(40);
    const alphaMd = `---\nname: Alpha Git Skill\ndescription: Automates git commit and branch workflows\ntags: git, branch\n---\n# Alpha Git Skill\n\nDetailed instructions for git commit and branch automation.\n`;
    const betaMd = `---\nname: Beta Direct Skill\ndescription: Reviews security posture\ncategories: [security]\n---\n# Beta Direct Skill\n\nDetailed instructions for security auditing.\n`;
    const licenseText = 'SPDX-License-Identifier: MIT';

    const alphaSha = await computeGitBlobShaHex(alphaMd);
    const betaSha = await computeGitBlobShaHex(betaMd);
    const licenseSha = await computeGitBlobShaHex(licenseText);

    const requestedUrls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
      requestedUrls.push(url);

      if (url === 'https://api.github.com/repos/acme/monorepo') {
        return Response.json({
          id: 901,
          name: 'monorepo',
          full_name: 'acme/monorepo',
          fork: false,
          owner: { id: 77, login: 'acme', avatar_url: 'https://avatars.example/77', type: 'User' },
          html_url: 'https://github.com/acme/monorepo',
          description: 'Acme skills monorepo',
          created_at: '2026-01-01T00:00:00Z',
          stargazers_count: 25,
          watchers_count: 25,
          forks_count: 2,
          default_branch: 'main',
        });
      }
      if (url === 'https://api.github.com/repos/acme/monorepo/commits/main') {
        return Response.json({ sha: commitSha });
      }
      if (url === `https://api.github.com/repos/acme/monorepo/git/trees/${commitSha}?recursive=1`) {
        return Response.json({
          sha: 'tree-sha',
          truncated: false,
          tree: [
            { path: 'LICENSE', type: 'blob', sha: licenseSha, mode: '100644', size: licenseText.length },
            { path: 'skills/alpha/SKILL.md', type: 'blob', sha: alphaSha, mode: '100644', size: alphaMd.length },
            { path: 'skills/beta/SKILL.md', type: 'blob', sha: betaSha, mode: '100644', size: betaMd.length },
          ],
        });
      }
      if (url.startsWith(`https://api.github.com/repos/acme/monorepo/commits?sha=${commitSha}&per_page=1&path=`)) {
        return Response.json([{
          sha: commitSha,
          commit: {
            author: { date: '2026-01-05T00:00:00Z' },
            committer: { date: '2026-01-06T00:00:00Z' },
          },
        }]);
      }
      if (url === `https://api.github.com/repos/acme/monorepo/license?ref=${commitSha}`) {
        return Response.json({
          path: 'LICENSE',
          sha: licenseSha,
          size: licenseText.length,
          encoding: 'base64',
          content: btoa(licenseText),
          license: { spdx_id: 'MIT' },
        });
      }
      if (url === `https://raw.githubusercontent.com/acme/monorepo/${commitSha}/skills/alpha/SKILL.md`) {
        return new Response(alphaMd, { status: 200 });
      }
      if (url === `https://raw.githubusercontent.com/acme/monorepo/${commitSha}/skills/beta/SKILL.md`) {
        return new Response(betaMd, { status: 200 });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const classificationSend = vi.fn(async () => undefined);
    const securitySend = vi.fn(async () => undefined);
    const r2Store = new Map<string, string>();
    const { namespace } = createRateLimitReservationNamespace({
      allowed: true,
      status: 'allowed',
      remaining: 4000,
      required: 620,
      resetAtEpochSec: Math.floor(Date.now() / 1000) + 3600,
      retryAtEpochSec: Math.floor(Date.now() / 1000) + 600,
    });

    try {
      const ackAlpha = vi.fn();
      const ackBeta = vi.fn();
      await indexingWorker.queue({
        queue: 'skillscat-indexing',
        messages: [
          {
            id: 'msg-alpha',
            timestamp: new Date(),
            body: { type: 'check_skill', repoOwner: 'acme', repoName: 'monorepo', skillPath: 'skills/alpha' },
            ack: ackAlpha,
            retry: vi.fn(),
          },
          {
            id: 'msg-beta',
            timestamp: new Date(),
            body: { type: 'check_skill', repoOwner: 'acme', repoName: 'monorepo', skillPath: 'skills/beta' },
            ack: ackBeta,
            retry: vi.fn(),
          },
        ],
        ackAll: vi.fn(),
        retryAll: vi.fn(),
      } as never, {
        DB: db,
        KV: new MemoryKv(),
        R2: {
          get: vi.fn(async (key: string) => r2Store.has(key) ? { text: async () => r2Store.get(key)! } : null),
          put: vi.fn(async (key: string, value: string) => { r2Store.set(key, value); }),
          delete: vi.fn(async (key: string) => { r2Store.delete(key); }),
        },
        GITHUB_TOKEN: 'token-a',
        STATE_DO: namespace,
        INDEXING_QUEUE: { send: vi.fn(), sendBatch: vi.fn() },
        CLASSIFICATION_QUEUE: { send: classificationSend },
        SECURITY_ANALYSIS_QUEUE: { send: securitySend },
      } as never, {
        waitUntil: vi.fn(),
        passThroughOnException: vi.fn(),
      } as never);

      expect(ackAlpha).toHaveBeenCalledOnce();
      expect(ackBeta).toHaveBeenCalledOnce();
      // Zero /contents Base64 REST calls and only one shared /git/trees call across both sibling skills.
      expect(requestedUrls.some((url) => url.includes('/contents/'))).toBe(false);
      expect(requestedUrls.filter((url) => url.includes('/git/trees/'))).toHaveLength(1);
      // Both low-star skills are classified inline without enqueueing to CLASSIFICATION_QUEUE.
      expect(classificationSend).not.toHaveBeenCalled();
      // Redundant standalone updateSkillMetadata UPDATE is removed.
      expect(queries.some(({ sql }) => sql.includes('UPDATE skills SET') && sql.includes('file_structure = ?') && !sql.includes('license_status'))).toBe(false);

      const persistedSkills = sqlite.prepare(
        'SELECT skill_path, classification_method FROM skills ORDER BY skill_path'
      ).all() as Array<{ skill_path: string; classification_method: string }>;
      expect(persistedSkills).toEqual([
        { skill_path: 'skills/alpha', classification_method: 'keyword' },
        { skill_path: 'skills/beta', classification_method: 'direct' },
      ]);
      expect(sqlite.prepare('SELECT COUNT(*) AS n FROM skill_categories').get()).toMatchObject({ n: 2 });
      expect(sqlite.prepare('SELECT COUNT(*) AS n FROM skill_search_state WHERE dirty = 1').get()).toMatchObject({ n: 2 });
    } finally {
      sqlite.close();
    }
  });

  it('still enqueues hot-worthy skills without direct frontmatter categories to CLASSIFICATION_QUEUE with stars', async () => {
    const { db, sqlite } = createMigratedDb();
    const commitSha = 'd'.repeat(40);
    const hotMd = `---\nname: Hot Skill\ndescription: Popular automation workflow\n---\n# Hot Skill\n\nDetailed instructions for running the workflow.\n`;
    const licenseText = 'SPDX-License-Identifier: MIT';
    const hotSha = await computeGitBlobShaHex(hotMd);
    const licenseSha = await computeGitBlobShaHex(licenseText);

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

      if (url === 'https://api.github.com/repos/acme/hot-skill') {
        return Response.json({
          id: 902,
          name: 'hot-skill',
          full_name: 'acme/hot-skill',
          fork: false,
          owner: { id: 77, login: 'acme', avatar_url: 'https://avatars.example/77', type: 'User' },
          html_url: 'https://github.com/acme/hot-skill',
          description: 'Hot repo',
          created_at: '2026-01-01T00:00:00Z',
          stargazers_count: 1500,
          watchers_count: 1500,
          forks_count: 50,
          default_branch: 'main',
        });
      }
      if (url === 'https://api.github.com/repos/acme/hot-skill/commits/main') {
        return Response.json({ sha: commitSha });
      }
      if (url === `https://api.github.com/repos/acme/hot-skill/git/trees/${commitSha}?recursive=1`) {
        return Response.json({
          sha: 'tree-sha',
          truncated: false,
          tree: [
            { path: 'LICENSE', type: 'blob', sha: licenseSha, mode: '100644', size: licenseText.length },
            { path: 'SKILL.md', type: 'blob', sha: hotSha, mode: '100644', size: hotMd.length },
          ],
        });
      }
      if (url.startsWith(`https://api.github.com/repos/acme/hot-skill/commits?sha=${commitSha}`)) {
        return Response.json([{
          sha: commitSha,
          commit: {
            author: { date: '2026-01-05T00:00:00Z' },
            committer: { date: '2026-01-06T00:00:00Z' },
          },
        }]);
      }
      if (url === `https://api.github.com/repos/acme/hot-skill/license?ref=${commitSha}`) {
        return Response.json({
          path: 'LICENSE',
          sha: licenseSha,
          size: licenseText.length,
          encoding: 'base64',
          content: btoa(licenseText),
          license: { spdx_id: 'MIT' },
        });
      }
      if (url === `https://raw.githubusercontent.com/acme/hot-skill/${commitSha}/LICENSE`) {
        return new Response(licenseText, { status: 200 });
      }
      if (url === `https://raw.githubusercontent.com/acme/hot-skill/${commitSha}/SKILL.md`) {
        return new Response(hotMd, { status: 200 });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const classificationSend = vi.fn(async () => undefined);
    const { namespace } = createRateLimitReservationNamespace({
      allowed: true,
      status: 'allowed',
      remaining: 4000,
      required: 560,
      resetAtEpochSec: Math.floor(Date.now() / 1000) + 3600,
      retryAtEpochSec: Math.floor(Date.now() / 1000) + 600,
    });

    try {
      await indexingWorker.queue({
        queue: 'skillscat-indexing',
        messages: [{
          id: 'msg-hot',
          timestamp: new Date(),
          body: { type: 'check_skill', repoOwner: 'acme', repoName: 'hot-skill' },
          ack: vi.fn(),
          retry: vi.fn(),
        }],
        ackAll: vi.fn(),
        retryAll: vi.fn(),
      } as never, {
        DB: db,
        KV: new MemoryKv(),
        R2: {
          get: vi.fn(async () => null),
          put: vi.fn(async () => undefined),
          delete: vi.fn(async () => undefined),
        },
        GITHUB_TOKEN: 'token-a',
        STATE_DO: namespace,
        INDEXING_QUEUE: { send: vi.fn(), sendBatch: vi.fn() },
        CLASSIFICATION_QUEUE: { send: classificationSend },
        SECURITY_ANALYSIS_QUEUE: { send: vi.fn(async () => undefined) },
      } as never, {
        waitUntil: vi.fn(),
        passThroughOnException: vi.fn(),
      } as never);

      expect(classificationSend).toHaveBeenCalledOnce();
      expect(classificationSend).toHaveBeenCalledWith(expect.objectContaining({
        type: 'classify',
        repoOwner: 'acme',
        repoName: 'hot-skill',
        stars: 1500,
      }));
    } finally {
      sqlite.close();
    }
  });

  it('shares a single public ZIP snapshot across multiple sibling skillPaths in one batch when REST is rate limited', async () => {
    const { db, sqlite } = createMigratedDb();
    const commitSha = 'f'.repeat(40);
    const alphaMd = `---\nname: Zip Alpha\ndescription: Git helper\n---\n# Zip Alpha\n\nInstructions for git workflow.\n`;
    const betaMd = `---\nname: Zip Beta\ndescription: Testing helper\n---\n# Zip Beta\n\nInstructions for unit test suite.\n`;

    const repositoryHtml = `<script type="application/json" data-target="react-app.embeddedData">${JSON.stringify({
      payload: {
        codeViewRepoRoute: {
          refInfo: { name: 'main', refType: 'branch', currentOid: commitSha },
          tree: {
            items: [{ path: 'skills', contentType: 'directory' }],
            totalCount: 1,
          },
        },
        codeViewLayoutRoute: {
          repo: {
            id: 950,
            name: 'zip-monorepo',
            ownerLogin: 'acme',
            defaultBranch: 'main',
            createdAt: '2026-01-02T03:04:05Z',
            private: false,
            public: true,
            isOrgOwned: false,
            isFork: false,
          },
        },
        sidebarAbout: {
          repoName: 'zip-monorepo',
          ownerLogin: 'acme',
          stargazerCount: 12,
          forksCount: 1,
          repo: {
            ownerId: 456,
            ownerAvatarUrl: 'https://avatars.githubusercontent.com/u/456?v=4',
            isPrivate: false,
            isFork: false,
          },
        },
      },
    })}</script>`;

    const archive = zipSync({
      [`zip-monorepo-${commitSha}/skills/alpha/SKILL.md`]: strToU8(alphaMd),
      [`zip-monorepo-${commitSha}/skills/beta/SKILL.md`]: strToU8(betaMd),
    });

    const zipDownloadUrls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

      if (url === 'https://github.com/acme/zip-monorepo') {
        return new Response(repositoryHtml, { status: 200 });
      }
      if (url === `https://codeload.github.com/acme/zip-monorepo/zip/${commitSha}`) {
        zipDownloadUrls.push(url);
        return new Response(Uint8Array.from(archive).buffer, { status: 200 });
      }
      if (url.startsWith(`https://github.com/acme/zip-monorepo/commits/${commitSha}/`) && url.endsWith('.atom')) {
        return new Response('<feed><entry><updated>2026-01-05T00:00:00Z</updated></entry></feed>', {
          status: 200,
          headers: { 'content-type': 'application/atom+xml' },
        });
      }
      return new Response(JSON.stringify({ message: 'rate limited' }), {
        status: 429,
        headers: {
          'content-type': 'application/json',
          'retry-after': '60',
          'x-ratelimit-remaining': '0',
        },
      });
    });

    const { namespace } = createRateLimitReservationNamespace({
      allowed: true,
      status: 'allowed',
      remaining: 4000,
      required: 620,
      resetAtEpochSec: Math.floor(Date.now() / 1000) + 3600,
      retryAtEpochSec: Math.floor(Date.now() / 1000) + 600,
    });

    try {
      const ack1 = vi.fn();
      const ack2 = vi.fn();
      await indexingWorker.queue({
        queue: 'skillscat-indexing',
        messages: [
          {
            id: 'zip-1',
            timestamp: new Date(),
            body: { type: 'check_skill', repoOwner: 'acme', repoName: 'zip-monorepo', skillPath: 'skills/alpha' },
            ack: ack1,
            retry: vi.fn(),
          },
          {
            id: 'zip-2',
            timestamp: new Date(),
            body: { type: 'check_skill', repoOwner: 'acme', repoName: 'zip-monorepo', skillPath: 'skills/beta' },
            ack: ack2,
            retry: vi.fn(),
          },
        ],
        ackAll: vi.fn(),
        retryAll: vi.fn(),
      } as never, {
        DB: db,
        KV: new MemoryKv(),
        R2: {
          get: vi.fn(async () => null),
          put: vi.fn(async () => undefined),
          delete: vi.fn(async () => undefined),
        },
        GITHUB_TOKEN: 'token-a',
        STATE_DO: namespace,
        GITHUB_HTML_INDEXING_FALLBACK_ENABLED: '1',
        INDEXING_QUEUE: { send: vi.fn(), sendBatch: vi.fn() },
        CLASSIFICATION_QUEUE: { send: vi.fn(async () => undefined) },
        SECURITY_ANALYSIS_QUEUE: { send: vi.fn(async () => undefined) },
      } as never, {
        waitUntil: vi.fn(),
        passThroughOnException: vi.fn(),
      } as never);

      expect(ack1).toHaveBeenCalledOnce();
      expect(ack2).toHaveBeenCalledOnce();
      expect(zipDownloadUrls).toEqual([`https://codeload.github.com/acme/zip-monorepo/zip/${commitSha}`]);
      expect(sqlite.prepare('SELECT COUNT(*) AS n FROM skills').get()).toMatchObject({ n: 2 });
    } finally {
      sqlite.close();
    }
  });
});
