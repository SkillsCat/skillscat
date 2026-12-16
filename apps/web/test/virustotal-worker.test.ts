import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import worker, {
  loadPendingSkills,
  parseRetryAfterMs,
  toZipBlobPart,
  tryClaimVirusTotalWork,
  tryConsumeBudget,
} from '../workers/virustotal';
import { createMigratedDb } from './helpers/migrated-db';

function createKv(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));

  return {
    store,
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    put: vi.fn(async (key: string, value: string) => {
      store.set(key, value);
    }),
  };
}

describe('virustotal worker helpers', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-17T10:20:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('consumes minute and daily VT budget under the configured limits', async () => {
    const kv = createKv();
    const allowed = await tryConsumeBudget({
      DB: {} as never,
      KV: kv as never,
      R2: {} as never,
      VT_DAILY_REQUEST_BUDGET: '300',
      VT_MINUTE_REQUEST_BUDGET: '4',
    } as never);

    expect(allowed).toBe(true);
    expect(kv.put).toHaveBeenCalledTimes(2);
    expect(JSON.parse(kv.store.get('vt:budget:day') || '{}')).toEqual({
      bucket: '2026-03-17',
      count: 1,
    });
    expect(JSON.parse(kv.store.get('vt:budget:minute') || '{}')).toEqual({
      bucket: '2026-03-17T10:20',
      count: 1,
    });
  });

  it('refuses VT work when the minute budget is exhausted', async () => {
    const kv = createKv({
      'vt:budget:day': JSON.stringify({ bucket: '2026-03-17', count: 10 }),
      'vt:budget:minute': JSON.stringify({ bucket: '2026-03-17T10:20', count: 4 }),
    });

    const allowed = await tryConsumeBudget({
      DB: {} as never,
      KV: kv as never,
      R2: {} as never,
      VT_DAILY_REQUEST_BUDGET: '300',
      VT_MINUTE_REQUEST_BUDGET: '4',
    } as never);

    expect(allowed).toBe(false);
    expect(kv.put).not.toHaveBeenCalled();
  });

  it('parses Retry-After seconds and date values for VT backoff', () => {
    expect(parseRetryAfterMs(new Response(null, {
      headers: { 'retry-after': '120' },
    }))).toBe(120_000);

    const dateHeader = new Date(Date.now() + 60_000).toUTCString();
    const parsed = parseRetryAfterMs(new Response(null, {
      headers: { 'retry-after': dateHeader },
    }));

    expect(parsed).toBeGreaterThanOrEqual(15_000);
    expect(parsed).toBeLessThanOrEqual(60_000);
  });

  it('stops after the bounded queue lookup when there is no due work', async () => {
    let capturedSql = '';
    let capturedBindings: unknown[] = [];
    const db = {
      prepare: (sql: string) => {
        capturedSql = sql;
        return {
          bind: (...args: unknown[]) => {
            capturedBindings = args;
            return {
              all: async () => ({ results: [] }),
            };
          },
        };
      },
    };

    const rows = await loadPendingSkills(db as never, 1_234);

    expect(rows).toEqual([]);
    expect(capturedSql).toContain("vt_eligibility = 'eligible'");
    expect(capturedSql).toContain('skill_security_state_vt_queue_due_idx');
    expect(capturedBindings).toEqual([1_234]);
  });

  it.each(['day', 'minute'])('does not query D1 after the VT %s budget is exhausted', async (period) => {
    const kv = createKv({
      'vt:budget:day': JSON.stringify({ bucket: '2026-03-17', count: period === 'day' ? 300 : 0 }),
      'vt:budget:minute': JSON.stringify({ bucket: '2026-03-17T10:20', count: period === 'minute' ? 4 : 0 }),
    });
    const prepare = vi.fn();
    await worker.scheduled({} as never, {
      DB: { prepare }, KV: kv, VIRUSTOTAL_API_KEY: 'test-only',
    } as never, {} as never);
    expect(prepare).not.toHaveBeenCalled();
    expect(kv.put).not.toHaveBeenCalled();
  });

  it('claims VT work only when the row is due and unchanged', async () => {
    const runs: unknown[][] = [];
    const db = {
      prepare: (sql: string) => {
        expect(sql).toContain('UPDATE skill_security_state');
        expect(sql).toContain('vt_status = ?');
        expect(sql).toContain('vt_next_attempt_at IS NULL OR vt_next_attempt_at <= ?');
        return {
          bind: (...args: unknown[]) => {
            runs.push(args);
            return {
              run: async () => ({ meta: { changes: runs.length === 1 ? 1 : 0 } }),
            };
          },
        };
      },
    };

    expect(await tryClaimVirusTotalWork(db as never, {
      skillId: 'skill-1',
      status: 'pending_lookup',
      now: 2_000,
      leaseMs: 4_000,
    })).toBe(true);

    expect(await tryClaimVirusTotalWork(db as never, {
      skillId: 'skill-1',
      status: 'pending_lookup',
      now: 2_100,
      leaseMs: 4_000,
    })).toBe(false);

    expect(runs[0]).toEqual([6_000, 2_000, 'skill-1', 'pending_lookup', 2_000]);
  });

  it('avoids cloning full Uint8Array buffers in toZipBlobPart while slicing offset subviews', () => {
    const fullBytes = new Uint8Array([1, 2, 3, 4]);
    expect(toZipBlobPart(fullBytes)).toBe(fullBytes);

    const subView = fullBytes.subarray(1, 3);
    const sliced = toZipBlobPart(subView);
    expect(sliced).toBeInstanceOf(ArrayBuffer);
    expect(Array.from(new Uint8Array(sliced as ArrayBuffer))).toEqual([2, 3]);
  });

  it('forwards commit_sha to fetchRawGitHubBytes, caps hydration to remaining budget, and memoizes KV budget state per tick', async () => {
    const { db, sqlite, queries } = createMigratedDb();
    const kv = createKv();
    const commitSha = 'e'.repeat(40);
    const binaryPayload = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const header = new TextEncoder().encode(`blob ${binaryPayload.byteLength}\0`);
    const gitBlob = new Uint8Array(header.byteLength + binaryPayload.byteLength);
    gitBlob.set(header);
    gitBlob.set(binaryPayload, header.byteLength);
    const digest = await crypto.subtle.digest('SHA-1', gitBlob);
    const blobSha = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');

    const now = Date.now();
    for (let i = 1; i <= 5; i++) {
      const id = `skill-vt-${i}`;
      sqlite.prepare(`
        INSERT INTO skills (id, name, slug, visibility, source_type, repo_owner, repo_name, skill_path, commit_sha, file_structure, stars, updated_at)
        VALUES (?, ?, ?, 'public', 'github', 'acme', 'tools', ?, ?, ?, 10, ?)
      `).run(
        id,
        `VT ${i}`,
        `acme/vt-${i}`,
        `pkg-${i}`,
        commitSha,
        JSON.stringify({
          files: [{ path: 'asset.bin', sha: blobSha, size: binaryPayload.byteLength, type: 'binary' }],
        }),
        now
      );
      sqlite.prepare(`
        INSERT INTO skill_security_state (skill_id, vt_eligibility, vt_status, vt_priority, vt_next_attempt_at, updated_at)
        VALUES (?, 'eligible', 'pending_lookup', 100, ?, ?)
      `).run(id, now, now);
    }

    const requestedUrls: string[] = [];
    const originalFetch = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
      requestedUrls.push(url);

      if (url.startsWith(`https://raw.githubusercontent.com/acme/tools/${commitSha}/pkg-`) && url.endsWith('/asset.bin')) {
        return new Response(binaryPayload, { status: 200 });
      }
      if (url.startsWith('https://www.virustotal.com/api/v3/files/')) {
        return Response.json({
          data: { attributes: { last_analysis_stats: { harmless: 60, malicious: 0 } } },
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    }));

    try {
      await worker.scheduled({} as never, {
        DB: db,
        KV: kv as never,
        R2: { get: vi.fn(async () => null) } as never,
        VIRUSTOTAL_API_KEY: 'vt-test-key',
        VT_DAILY_REQUEST_BUDGET: '300',
        VT_MINUTE_REQUEST_BUDGET: '2',
      } as never, {} as never);

      // commit_sha was forwarded so raw.githubusercontent.com succeeded with 0 REST /git/blobs calls.
      expect(requestedUrls.filter((url) => url.includes('raw.githubusercontent.com'))).toHaveLength(2);
      expect(requestedUrls.some((url) => url.includes('api.github.com'))).toBe(false);

      // Hydration query capped to remaining minute budget (2) instead of hydrating all 5 rows.
      const hydrationQuery = queries.find(({ sql }) => sql.includes('s.commit_sha') && sql.includes('s.file_structure'));
      expect(hydrationQuery).toBeDefined();
      expect(JSON.parse(String(hydrationQuery?.params[0]))).toHaveLength(2);

      // Budget KV read once at tick start (2 keys) and flushed once at tick end (2 keys).
      expect(kv.get).toHaveBeenCalledTimes(2);
      expect(kv.put).toHaveBeenCalledTimes(2);
      expect(JSON.parse(kv.store.get('vt:budget:minute') || '{}')).toEqual({
        bucket: '2026-03-17T10:20',
        count: 2,
      });
    } finally {
      vi.stubGlobal('fetch', originalFetch);
      sqlite.close();
    }
  });
});
