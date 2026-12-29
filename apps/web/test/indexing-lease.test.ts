import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as budgets from '../src/lib/server/github-client/rate-limit-kv';
import { SkillscatStateDurableObject } from '../src/lib/server/state/durable-object';
import indexingWorker from '../workers/indexing';
import { PRIORITY_INDEXING_QUEUE } from '../workers/shared/owner-refresh';
import type { IndexingMessage } from '../workers/shared/types';
import { createMemoryKv, createMigratedDb } from './helpers/migrated-db';

afterEach(() => vi.restoreAllMocks());

const automatic: IndexingMessage = { type: 'check_skill', repoOwner: 'Alice', repoName: 'Kit' };
const fallback = { ...automatic, refreshActorId: 'alice', refreshOwnerId: 42, refreshWithGithub: false };
const manual = { ...fallback, refreshWithGithub: true };
const fork = () => Response.json({ private: false, visibility: 'public', fork: true });

function fixture() {
  const { db, sqlite } = createMigratedDb();
  onTestFinished(() => sqlite.close());
  sqlite.exec(`
    INSERT INTO user(id,name,email,email_verified,created_at,updated_at)
      VALUES ('alice','Alice','alice@example.test',1,0,0);
    INSERT INTO account(id,user_id,provider_id,account_id,access_token,scope,created_at,updated_at)
      VALUES ('alice','alice','github','42','test-grant','read:org',0,0);
    INSERT INTO skills(id,name,slug,repo_owner,repo_name,owner_id,github_owner_id)
      VALUES ('kit','Kit','alice/kit','Alice','Kit','alice',42);
  `);

  const values = new Map<string, unknown>();
  const state = new SkillscatStateDurableObject({ storage: {
    get: (key: string | string[]) => Array.isArray(key)
      ? new Map(key.map(k => [k, values.get(k)])) : values.get(key),
    put: (key: string, value: unknown) => values.set(key, value),
    delete: (key: string) => values.delete(key),
  } } as never);
  const normal = vi.fn();
  const priority = vi.fn();
  const env = {
    DB: db, KV: createMemoryKv().kv, GITHUB_TOKEN: 'test-platform',
    STATE_DO: {
      idFromName: (name: string) => name,
      get: () => ({ fetch: (url: string, init: RequestInit) => state.fetch(new Request(url, init)) }),
    },
    INDEXING_QUEUE: { sendBatch: normal }, PRIORITY_INDEXING_QUEUE: { sendBatch: priority },
  };
  const outbound = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => fork());
  let remaining = 1000;
  const reserve = vi.spyOn(budgets, 'reserveGitHubRateLimitBudget')
    .mockImplementation(async (_, { requestCost, reservePerToken }) => {
      const required = requestCost + reservePerToken;
      const allowed = remaining >= required;
      if (allowed) remaining -= requestCost;
      return {
        allowed, status: allowed ? 'allowed' : 'insufficient', remaining, required,
        resetAtEpochSec: null, retryAtEpochSec: null,
      };
    });
  async function consume(...jobs: IndexingMessage[]) {
    const queue = jobs[0].refreshActorId ? PRIORITY_INDEXING_QUEUE : 'skillscat-indexing';
    const messages = jobs.map((body, i) => ({
      id: String(i), body, timestamp: new Date(), attempts: 1, ack: vi.fn(), retry: vi.fn(),
    }));
    await indexingWorker.queue({ queue, messages, ackAll: vi.fn(), retryAll: vi.fn() },
      env as never, { waitUntil: vi.fn() } as never);
    return messages;
  }
  // Hold the real repository lease mid-request without reserving platform quota.
  async function whileBusy(...jobs: IndexingMessage[]) {
    const started = Promise.withResolvers<void>();
    const response = Promise.withResolvers<Response>();
    outbound.mockImplementationOnce(() => {
      started.resolve();
      return response.promise;
    });
    const running = consume(manual);
    await started.promise;
    try {
      return await consume(...jobs);
    } finally {
      response.resolve(fork());
      await running;
    }
  }
  return { consume, whileBusy, outbound, reserve, normal, priority };
}

describe('indexing repository leases', () => {
  it.each([
    { source: 'automatic', job: automatic, count: 8 },
    { source: 'manual platform fallback', job: fallback, count: 10 },
  ])('does not reserve budget for a blocked $source batch', async ({ job, count }) => {
    const { whileBusy, consume, reserve, outbound, normal, priority } = fixture();
    const jobs = Array.from({ length: count }, (_, i) => ({ ...job, skillPath: 'path-' + i }));
    const waiting = await whileBusy(...jobs);
    for (const message of waiting) {
      expect(message.retry).toHaveBeenCalledOnce();
      expect(message.ack).not.toHaveBeenCalled();
    }
    expect(reserve).not.toHaveBeenCalled();
    expect(outbound).toHaveBeenCalledOnce();

    // Reserving twice would exhaust the snapshot and defer the first actual attempt.
    const completed = await consume(...jobs);
    expect(reserve).toHaveBeenCalledOnce();
    expect(outbound).toHaveBeenCalledTimes(2);
    for (const message of completed) expect(message.ack).toHaveBeenCalledOnce();
    expect(normal).not.toHaveBeenCalled();
    expect(priority).not.toHaveBeenCalled();
  });

  it('charges only the free repository in a mixed automatic batch', async () => {
    const { whileBusy, reserve } = fixture();
    const [waiting, free] = await whileBusy(automatic, { ...automatic, repoName: 'Other' });
    expect(waiting.retry).toHaveBeenCalledOnce();
    expect(free.ack).toHaveBeenCalledOnce();
    expect(reserve).toHaveBeenCalledExactlyOnceWith('rest', expect.objectContaining({ requestCost: 60 }));
  });

  it('releases a lease when platform admission fails and defers only the original job', async () => {
    const { consume, reserve, outbound, priority } = fixture();
    reserve.mockRejectedValueOnce(new Error('budget unavailable'));
    const [deferred] = await consume(fallback);
    expect(deferred.ack).toHaveBeenCalledOnce();
    expect(outbound).not.toHaveBeenCalled();
    expect(priority).toHaveBeenCalledWith([{
      body: { ...fallback, rateLimitDeferrals: 1 }, delaySeconds: expect.any(Number),
    }]);
    const [next] = await consume(automatic);
    expect(next.ack).toHaveBeenCalledOnce();
    expect(outbound).toHaveBeenCalledOnce();
  });

  it('releases a rejected OAuth request before the platform fallback tries the same repository', async () => {
    const { consume, reserve, outbound, priority } = fixture();
    outbound.mockResolvedValueOnce(new Response(null, { status: 401 }));
    const [rejected] = await consume(manual);
    expect(rejected.ack).toHaveBeenCalledOnce();
    expect(priority).toHaveBeenCalledWith([{ body: fallback }]);
    expect(reserve).not.toHaveBeenCalled();
    const [next] = await consume(fallback);
    expect(next.ack).toHaveBeenCalledOnce();
    expect(reserve).toHaveBeenCalledOnce();
    expect(outbound).toHaveBeenCalledTimes(2);
  });
});
