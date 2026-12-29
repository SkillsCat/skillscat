import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main } from '../../../scripts/summary-backfill.mjs';
import { TIER_CONFIG } from '../workers/shared/types/trending';
import { createMigratedDb } from './helpers/migrated-db';

const exec = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ execFileSync: exec }));

const summary = "Reviews a project's dependencies and checks for outdated versions.";
const success = () => Response.json({ choices: [{ message: { content: summary } }] });
const args = ['--request-delay', '0', '--verbose'];
const fetchMock = vi.fn<typeof fetch>();
let sqlite: ReturnType<typeof createMigratedDb>['sqlite'];

beforeEach(() => {
  ({ sqlite } = createMigratedDb());
  sqlite.exec(`INSERT INTO skills (id, name, slug, readme, content_hash)
    VALUES ('s', 'Sample', 'owner/sample', 'Review dependencies', 'rev1')`);
  exec.mockImplementation((_file: string, argv: string[]) => {
    const sql = argv[argv.indexOf('--command') + 1];
    if (argv.includes('--json')) return JSON.stringify([{ results: sqlite.prepare(sql).all() }]);
    sqlite.exec(sql);
  });
  vi.stubEnv('OPENROUTER_API_KEY', 'fixture');
  vi.stubGlobal('fetch', fetchMock.mockReset().mockImplementation(async () => success()));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  sqlite.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('manual summary backfill', () => {
  it('defaults to the free router and sends only visible, current source text', async () => {
    sqlite.exec(`INSERT INTO skills (id, name, slug, visibility, github_hidden_visibility, readme, content_hash)
      VALUES ('u', 'Unlisted', 'o/u', 'unlisted', NULL, 'unlisted', 'rev1'),
             ('p', 'Private', 'o/p', 'private', NULL, 'private', 'rev1'),
             ('h', 'Hidden', 'o/h', 'public', 'public', 'hidden', 'rev1'),
             ('m', 'Mismatch', 'o/m', 'public', NULL, 'stale', lower(hex(zeroblob(32))))`);
    await main(args);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(body).toMatchObject({ model: 'openrouter/free', reasoning: { enabled: false } });
    expect(body.messages[0].content).toContain('Review dependencies');
    expect(sqlite.prepare('SELECT id, summary FROM skills WHERE summary IS NOT NULL').all())
      .toEqual([{ id: 's', summary }]);
    expect(vi.mocked(console.log).mock.calls.flat().join(' ')).not.toContain(summary);
  });

  it('limits paid dry runs to hot or high-star skills before pagination and selects the cheapest 1214 endpoint', async () => {
    const min = TIER_CONFIG.hot.minStars;
    sqlite.exec(`UPDATE skills SET tier = 'warm', stars = ${min - 1};
      INSERT INTO skills (id, name, slug, tier, stars, readme) VALUES
        ('a', 'Archived', 'o/a', 'archived', ${min + 1}, 'Archived'),
        ('h', 'Hot', 'o/h', 'hot', 5, 'Hot skill'),
        ('w', 'Warm', 'o/w', 'warm', ${min}, 'High-star skill')`);
    await main([...args, '--model', 'deepseek-v4.1-flash-1214', '--limit', '2', '--dry-run']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const bodies = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
    for (const body of bodies) {
      expect(body.model).toBe('deepseek/deepseek-v4.1-flash-1214');
      expect(body.provider).toEqual({ sort: { by: 'price', partition: 'none' }, allow_fallbacks: false });
      expect(body.reasoning).toEqual({ enabled: false });
    }
    expect(bodies[0].messages[0].content).toContain('Hot skill');
    expect(bodies[1].messages[0].content).toContain('High-star skill');
    expect(sqlite.prepare('SELECT id FROM skills WHERE summary IS NOT NULL').all()).toEqual([]);
  });

  it('rechecks paid eligibility on dispatch, retry and write', async () => {
    vi.useFakeTimers();
    sqlite.exec(`UPDATE skills SET tier = 'hot';
      INSERT INTO skills (id, name, slug, tier, readme) VALUES
        ('next', 'Next', 'o/next', 'hot', 'Queued for analysis'),
        ('last', 'Last', 'o/last', 'hot', 'Already generated')`);
    fetchMock.mockImplementationOnce(async () => {
      sqlite.exec("UPDATE skills SET tier = 'cold' WHERE id IN ('s', 'next')");
      return new Response(null, { status: 429 });
    }).mockImplementationOnce(async () => {
      sqlite.exec("UPDATE skills SET tier = 'archived' WHERE id = 'last'");
      return success();
    });
    const job = main([...args, '--model', 'vendor/paid']);
    await vi.runAllTimersAsync();
    await job;
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body)).messages[0].content).toContain('Already generated');
    expect(sqlite.prepare('SELECT id FROM skills WHERE summary IS NOT NULL').all()).toEqual([]);
  });

  it('rechecks visibility before dispatching a scanned row and before retrying a 429', async () => {
    vi.useFakeTimers();
    sqlite.exec(`INSERT INTO skills (id, name, slug, readme) VALUES ('next', 'Next', 'o/next', 'Also queued')`);
    fetchMock.mockImplementationOnce(async () => {
      sqlite.exec(`UPDATE skills SET visibility = 'unlisted' WHERE id = 's';
        UPDATE skills SET github_hidden_visibility = 'public' WHERE id = 'next'`);
      return Response.json({ error: { code: 429, message: 'provider-echo' } });
    });
    const job = main(args);
    await vi.runAllTimersAsync();
    await job;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sqlite.prepare('SELECT id FROM skills WHERE summary IS NOT NULL').all()).toEqual([]);
    expect(vi.mocked(console.warn).mock.calls.flat().join(' ')).not.toContain('provider-echo');
  });

  it.each(["content_hash = 'rev2'", "visibility = 'private'", "github_hidden_visibility = 'public'"])(
    'guards pending writes if %s changes while generating',
    async (change) => {
      fetchMock.mockImplementationOnce(async () => {
        sqlite.exec(`UPDATE skills SET ${change}`);
        return success();
      });
      await main(args);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(sqlite.prepare('SELECT summary FROM skills').get()).toEqual({ summary: null });
    }
  );

  it('does not log provider errors verbatim or escalate to a paid model', async () => {
    fetchMock.mockResolvedValueOnce(new Response('provider-echo', { status: 503 }));
    await main(args);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const warnings = vi.mocked(console.warn).mock.calls.flat().join(' ');
    expect(warnings).toContain('503');
    expect(warnings).not.toContain('provider-echo');
  });

  it('stops the batch after persistent 429 and keeps previously generated summaries', async () => {
    vi.useFakeTimers();
    sqlite.exec(`INSERT INTO skills (id, name, slug, readme) VALUES
      ('next', 'Next', 'o/next', 'Queued'), ('last', 'Last', 'o/last', 'Not sent')`);
    fetchMock.mockImplementationOnce(async () => success())
      .mockImplementation(async () => new Response(null, { status: 429 }));
    const job = expect(main(args)).rejects.toThrow('still rate limited');
    await vi.runAllTimersAsync();
    await job;
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(sqlite.prepare('SELECT id FROM skills WHERE summary IS NOT NULL').all()).toEqual([{ id: 's' }]);
  });
});
