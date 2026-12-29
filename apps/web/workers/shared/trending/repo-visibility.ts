import { buildProcessedCandidateKey } from '../indexing-candidate';
import { inspectPublicRepository } from '../github-availability';
import { getRepositoryExclusion, markRepositoryUnavailable } from '../repository-removal';
import { deleteSkillArtifactsAndInvalidateCaches } from '../../../src/lib/server/skill/delete';
import type { TrendingEnv } from '../types';

const CURSOR_KEY = 'github:visibility-sweep:v1';
const RENAME_REFRESH_DEDUP_PREFIX = 'trending:rename-refresh:';
const RENAME_REFRESH_DEDUP_TTL_SECONDS = 7 * 24 * 60 * 60;
const PAGE_SIZE = 48;
const VISIBILITY_CONCURRENCY = 6;
const CLEANUP_PAGE_SIZE = 24;

async function handleRedirectedPublicRepository(
  env: TrendingEnv,
  oldOwner: string,
  oldRepo: string,
  newOwner: string,
  newRepo: string
): Promise<void> {
  if (!env.INDEXING_QUEUE) return;
  const targetKey = `${newOwner}/${newRepo}`.toLowerCase();
  const dedupeKey = `${RENAME_REFRESH_DEDUP_PREFIX}${targetKey}`;
  try {
    if (await env.KV.get(dedupeKey)) return;
    if (await getRepositoryExclusion(env.DB, newOwner, newRepo)) return;
    const now = Date.now();
    await env.INDEXING_QUEUE.send({
      type: 'check_skill',
      repoOwner: newOwner,
      repoName: newRepo,
      submittedBy: 'trending-content-refresh',
      submittedAt: new Date(now).toISOString(),
    });
    await env.KV.put(dedupeKey, '1', { expirationTtl: RENAME_REFRESH_DEDUP_TTL_SECONDS });
    await env.DB.prepare(`
      UPDATE skills INDEXED BY skills_github_repo_metrics_idx
      SET license_next_check_at = ?
      WHERE source_type = 'github'
        AND repo_owner = ? COLLATE NOCASE AND repo_name = ? COLLATE NOCASE
        AND github_hidden_visibility IS NULL
        AND (license_next_check_at IS NULL OR license_next_check_at > ?)
    `).bind(now + 15 * 60_000, oldOwner, oldRepo, now + 15 * 60_000).run();
  } catch (error) {
    console.warn(`Failed to queue redirected repository ${oldOwner}/${oldRepo} -> ${newOwner}/${newRepo}:`, error);
  }
}

// Traverse the repository index even for archived skills with no recent traffic.
// A cursor points past the entire repository, including its remaining siblings.
export async function reconcileRepositoryVisibility(env: TrendingEnv): Promise<number> {
  const cursor = await env.KV.get(CURSOR_KEY);
  const [owner = '', repo = ''] = cursor?.split('/') ?? [];
  const rows = await env.DB.prepare(`
    SELECT repo_owner COLLATE NOCASE AS owner, repo_name COLLATE NOCASE AS repo FROM skills
    WHERE source_type = 'github' AND github_hidden_visibility IS NULL AND repo_owner = ? COLLATE NOCASE AND repo_name > ? COLLATE NOCASE
    GROUP BY repo_owner COLLATE NOCASE, repo_name COLLATE NOCASE
    UNION ALL
    SELECT repo_owner COLLATE NOCASE AS owner, repo_name COLLATE NOCASE AS repo FROM skills
    WHERE source_type = 'github' AND github_hidden_visibility IS NULL AND repo_owner > ? COLLATE NOCASE AND repo_name > '' COLLATE NOCASE
    GROUP BY repo_owner COLLATE NOCASE, repo_name COLLATE NOCASE
    ORDER BY owner COLLATE NOCASE, repo COLLATE NOCASE LIMIT ?
  `).bind(owner, repo, owner, PAGE_SIZE).all<{ owner: string; repo: string }>();
  const repos = new Map(rows.results.map(row => [`${row.owner}/${row.repo}`.toLowerCase(), row]));
  let changed = 0;
  const batch = [...repos.values()];
  for (let offset = 0; offset < batch.length; offset += VISIBILITY_CONCURRENCY) {
    const counts = await Promise.all(batch.slice(offset, offset + VISIBILITY_CONCURRENCY).map(async ({ owner, repo }) => {
      const inspection = await inspectPublicRepository(owner, repo);
      if (inspection.status === 'missing') {
        return markRepositoryUnavailable(env.DB, owner, repo);
      }
      if (inspection.status === 'redirected') {
        await handleRedirectedPublicRepository(env, owner, repo, inspection.owner, inspection.repo);
      }
      return 0;
    }));
    changed += counts.reduce((sum, count) => sum + count, 0);
  }
  const last = rows.results.at(-1);
  if (rows.results.length === PAGE_SIZE && last) await env.KV.put(CURSOR_KEY, `${last.owner}/${last.repo}`);
  else if (cursor) await env.KV.delete(CURSOR_KEY);
  return changed + await removeUnavailableSkills(env);
}

// Continue incomplete cleanup across cron runs, with a bounded number of R2 prefixes per run.
export async function removeUnavailableSkills(env: TrendingEnv): Promise<number> {
  const key = 'github:cleanup-cursor:v1';
  const cursor = await env.KV.get(key, 'json') as [string, string, number] | null;
  const order = 'repo_owner COLLATE NOCASE, repo_name COLLATE NOCASE, rowid';
  const page = env.DB.prepare(`
    SELECT id, rowid AS position, slug, source_type AS sourceType, repo_owner AS repoOwner, repo_name AS repoName,
      skill_path AS skillPath, commit_sha AS commitSha
    FROM skills INDEXED BY skills_hidden_github_repo_idx WHERE github_hidden_visibility IS NOT NULL
      ${cursor ? `AND (${order}) > (?, ?, ?)` : ''}
    ORDER BY ${order} LIMIT ${CLEANUP_PAGE_SIZE}
  `);
  const pending = await (cursor ? page.bind(...cursor) : page).all<{
    id: string; position: number; slug: string; sourceType: string; repoOwner: string; repoName: string;
    skillPath: string | null; commitSha: string | null;
  }>();
  let removed = 0;
  for (const skill of pending.results) {
    try {
      const commit = skill.commitSha;
      if (commit) {
        const paths = new Set(['', skill.skillPath || '']);
        await Promise.all([...paths].map(path => env.KV.delete(buildProcessedCandidateKey(skill.repoOwner, skill.repoName, path, commit))));
      }
      await deleteSkillArtifactsAndInvalidateCaches({ db: env.DB, r2: env.R2, skill, upstreamRemoval: true, indexNow: { env } });
      removed++;
    } catch (error) {
      console.error('Retrying GitHub source cleanup on the next sweep', skill.id, error);
    }
  }
  const last = pending.results.at(-1);
  if (last && pending.results.length === CLEANUP_PAGE_SIZE) {
    await env.KV.put(key, JSON.stringify([last.repoOwner, last.repoName, last.position]));
  } else if (cursor) {
    await env.KV.delete(key);
  }
  return removed;
}
