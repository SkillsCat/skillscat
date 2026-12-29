import { buildListCacheKeys } from '../src/lib/server/db/shared/cache';
import { readLicenseDiscoveryRevision } from '../src/lib/server/cache/license-discovery';
import { observeRepositoryAvailability } from './shared/repository-removal';
import { reconcileRepositoryVisibility } from './shared/trending/repo-visibility';
import { writeHomeSnapshot } from '../src/lib/server/cache/home-snapshot';
import { GITHUB_REPO_FILTER, prepareGithubRepoMetricSync } from '../src/lib/server/skill/repo-metrics';
import { findDivergentGithubRepos } from './shared/trending/repo-metrics-repair';
import { backfillSkillQuality } from './shared/quality-backfill';
import { countQualityEligibleSkills, QUALITY_DISCOVERY_COUNT_KEY } from '../src/lib/server/skill/quality-discovery';
import { firstPublishedSql } from '../src/lib/server/seo/freshness';
import { buildTrendingSnapshot, TRENDING_SNAPSHOT_KEY } from '../src/lib/server/ranking/trending-snapshot';
import { invalidateCategoryCaches } from '../src/lib/server/cache/categories';
import { invalidateCache } from '../src/lib/server/cache';
/**
 * Trending Worker
 *
 * Cost-optimized trending score calculation with tiered updates:
 * - Hot tier (stars>=1000 or 7d access): every 3 hours
 * - Warm tier (stars>=100 or 30d access): every 12 hours
 * - Cool tier (stars>=10 or 90d access): every 3 days
 * - Cold tier: only on user access
 * - Archived: never updated
 *
 * Uses GitHub GraphQL API for batch queries (50 repos per request) and
 * enqueues upstream content refreshes when a repository's HEAD commit advances.
 */

import type { D1Database } from '@cloudflare/workers-types';
import type {
  TrendingEnv,
  StarSnapshot,
  SkillRecord,
  SkillListItem,
  SkillTier,
  GitHubGraphQLRepoData,
  ClassificationMessage,
} from './shared/types';
import { TIER_CONFIG } from './shared/types';
import { buildProcessedCandidateKey } from './shared/indexing-candidate';
import { changedLicenseHead, getSkillRefreshSelectColumns, resolveRefreshRepoMetrics, resolveUpstreamContentRefresh } from './shared/trending/refresh';
import { buildGithubSkillR2Key } from '../src/lib/skill-path';
import {
  loadPublicStatsLive,
  syncCategoryPublicStats,
  writeCachedPublicStats,
} from '../src/lib/server/db/business/stats';
import {
  estimateGraphqlBatchRepoMetadataCalls,
  graphqlBatchRepoMetadata,
} from '../src/lib/server/github-client/queries';
import { buildRecentActivitySortSql, getNonlinearStarScore, buildTopRatedSortScoreSql } from '../src/lib/server/ranking';
import { prepareTrendingSearchScores, type SearchMetrics } from './shared/trending/search-score';
import {
  buildSecurityAnalysisMessage,
  markSkillSecurityPremiumDue,
  queueSecurityAnalysis,
} from '../src/lib/server/security/state';
import { filterUnblockedSkills } from '../src/lib/server/security/gate';
import {
  buildSkillMetricDate,
} from '../src/lib/server/skill/metrics';
import {
  getGitHubRateLimitKVFromEnv,
  getGitHubRequestAuthFromEnv,
  hasGitHubAuthConfigured,
  withGitHubRateLimitKVOverride,
} from '../src/lib/server/github-client/env';
import {
  createMemoizedDurableObjectKvStore,
  isDurableObjectKvStore,
} from '../src/lib/server/state/client';

const DEFAULT_MAX_SKILLS_PER_RUN = 800; // Limit per cron run to control D1/CPU costs
const MAX_SKILLS_PER_RUN_CAP = 1500;
const DEFAULT_CONTENT_REFRESH_MAX_REPOS = 60;
const MAX_CONTENT_REFRESH_REPOS_PER_RUN = 200;
const CONTENT_REFRESH_DEDUP_KEY_PREFIX = 'trending:content-refresh:';
const CONTENT_REFRESH_DEDUP_TTL_SECONDS = 24 * 60 * 60;
const MARKED_SKILLS_LIMIT = 200;
const SKILL_REFRESH_SELECT_COLUMNS = getSkillRefreshSelectColumns();
const DAILY_METRICS_RETENTION_DAYS = 95;
const D1_SAFE_IN_CLAUSE_BATCH_SIZE = 90;
const CATEGORY_STATS_SYNC_SKILL_BATCH_SIZE = D1_SAFE_IN_CLAUSE_BATCH_SIZE;
const CATEGORY_STATS_LAST_SYNC_KEY = 'category-stats:last-sync-day';
const CATEGORY_STATS_DIRTY_SLUGS_KEY = 'category-stats:dirty-slugs';
const CATEGORY_STATS_STATE_TTL_SECONDS = 3 * 86400;
const D1_SKILL_UPDATE_BATCH_SIZE = 50;
// workerd limits compound SELECTs to five terms (stricter than stock SQLite).
// Each repository contributes one UNION ALL branch to the sibling lookup.
const D1_REPO_REFRESH_LOOKUP_BATCH_SIZE = 5;
const MAX_SIBLINGS_PER_REPO = 100;
const MAX_SIBLING_ROWS_SCANNED_PER_RUN = 800;
const MAX_SECURITY_PREMIUM_TOP_N = 100;

function getTrendingStateStore(env: TrendingEnv): KVNamespace {
  return env.KV;
}

function withMemoizedGitHubRateLimitEnv(env: TrendingEnv): TrendingEnv {
  const sharedRateLimitKV = getGitHubRateLimitKVFromEnv(env);
  return withGitHubRateLimitKVOverride(
    env,
    isDurableObjectKvStore(sharedRateLimitKV)
      ? createMemoizedDurableObjectKvStore(sharedRateLimitKV)
      : sharedRateLimitKV
  );
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(raw || '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function calculateTrendingScore(skill: {
  stars: number;
  starSnapshots: StarSnapshot[];
  indexedAt: number;
  lastCommitAt: number | null;
  downloadCount7d?: number;
}): number {
  const now = Date.now();

  const stars7dAgo = getStarsAtDaysAgo(skill.starSnapshots, 7, skill.stars);
  const stars30dAgo = getStarsAtDaysAgo(skill.starSnapshots, 30, skill.stars);

  // Compress marginal star advantage for very large repos. This reduces the
  // chance that many sub-skills from a single fast-growing monorepo dominate
  // trending purely because they inherit the same repo star trajectory.
  const weightedStars = getNonlinearStarScore(skill.stars);
  const weightedStars7dAgo = getNonlinearStarScore(stars7dAgo);
  const weightedStars30dAgo = getNonlinearStarScore(stars30dAgo);

  const baseScore = Math.log10(weightedStars + 1) * 10;

  const dailyGrowth7d = Math.max(0, (weightedStars - weightedStars7dAgo) / 7);
  const dailyGrowth30d = Math.max(0, (weightedStars - weightedStars30dAgo) / 30);

  const acceleration =
    dailyGrowth30d > 0.1
      ? dailyGrowth7d / dailyGrowth30d
      : dailyGrowth7d > 0
        ? 2
        : 1;

  const velocityMultiplier = Math.min(
    5.0,
    Math.max(1.0, 1.0 + Math.log2(dailyGrowth7d + 1) * Math.min(acceleration, 3) * 0.4)
  );

  // Use last commit time as the primary time anchor for trending decay.
  // Fall back to indexedAt only when commit time is unavailable.
  const activityAnchor = skill.lastCommitAt ?? skill.indexedAt;
  const daysSinceActivity = Math.max(0, (now - activityAnchor) / 86400000);

  // Time watershed decay: fresher repositories get explicit boost bands.
  let recencyBoost = 1.0;
  if (daysSinceActivity <= 7) recencyBoost = 1.5;
  else if (daysSinceActivity <= 30) recencyBoost = 1.25;
  else if (daysSinceActivity <= 90) recencyBoost = 1.1;

  let activityPenalty = 1.0;
  if (daysSinceActivity > 365) activityPenalty = 0.3;
  else if (daysSinceActivity > 180) activityPenalty = 0.5;
  else if (daysSinceActivity > 90) activityPenalty = 0.7;
  else if (daysSinceActivity > 30) activityPenalty = 0.9;

  // Download/install boost: cap installScore and attenuate telemetry impact for
  // low-star repositories so artificial install bursts cannot push brand-new
  // 0-star repos to the top of trending leaderboards.
  const downloads7d = skill.downloadCount7d ?? 0;
  const starTrustFactor = Math.min(1.0, Math.log2(Math.max(0, skill.stars) + 1) / Math.log2(11));
  const downloadBoost = Math.min(2.0, 1.0 + Math.log2(downloads7d + 1) * 0.15 * starTrustFactor);

  const ageSinceDiscovery = Math.max(0, (now - skill.indexedAt) / 86400000);
  const discoveryBoost = ageSinceDiscovery <= 14 ? 4 * (1 - ageSinceDiscovery / 14) : 0;
  const installScore = Math.min(36, Math.log2(Math.max(0, downloads7d) + 1) * 6) * starTrustFactor;
  const growthScore = Math.log2(dailyGrowth7d + 1) * 12;
  const score = (baseScore * 0.2 + growthScore * velocityMultiplier + installScore)
    * recencyBoost * activityPenalty * downloadBoost + discoveryBoost;
  return Math.round(score * 100) / 100;
}

function getStarsAtDaysAgo(
  snapshots: StarSnapshot[],
  daysAgo: number,
  currentStars: number
): number {
  if (!snapshots || snapshots.length === 0) return currentStars;

  const targetDate = new Date();
  targetDate.setDate(targetDate.getDate() - daysAgo);
  const target = targetDate.toISOString().split('T')[0];

  for (let i = snapshots.length - 1; i >= 0; i--) {
    if (snapshots[i].d <= target) {
      return snapshots[i].s;
    }
  }

  return snapshots[0]?.s ?? currentStars;
}

function compressSnapshots(snapshots: StarSnapshot[]): StarSnapshot[] {
  if (snapshots.length <= 20) return snapshots;

  const result: StarSnapshot[] = [];
  const now = new Date();

  for (let i = 0; i < snapshots.length; i++) {
    const snap = snapshots[i];
    const date = new Date(snap.d);
    const daysAgo = (now.getTime() - date.getTime()) / 86400000;

    const isFirst = i === 0;
    const isLast = i === snapshots.length - 1;
    const isRecent = daysAgo <= 7;
    const isWeekly = daysAgo <= 56 && date.getDay() === 0;
    const isMonthly = daysAgo > 56 && date.getDate() === 1;

    const prev = snapshots[i - 1];
    const isSignificant =
      prev && prev.s > 0 && Math.abs(snap.s - prev.s) / prev.s > 0.1;

    if (isFirst || isLast || isRecent || isWeekly || isMonthly || isSignificant) {
      result.push(snap);
    }
  }

  return result.slice(-20);
}

/**
 * Batch fetch GitHub repo data using GraphQL API
 * Reduces API calls by 98% (50 repos per request vs 1)
 */
async function batchFetchGitHubRepos(
  repos: Array<{ owner: string; name: string; id: string }>,
  env: TrendingEnv
): Promise<Map<string, GitHubGraphQLRepoData>> {
  const results = new Map<string, GitHubGraphQLRepoData>();

  if (!hasGitHubAuthConfigured(env) || repos.length === 0) {
    return results;
  }

  try {
    const batch = await graphqlBatchRepoMetadata(repos, {
      ...getGitHubRequestAuthFromEnv(env),
      userAgent: 'SkillsCat-Trending-Worker/2.0',
      includeExtendedMetadata: false, includePublicHead: true, includeLicenseHints: true,
      onUnavailable: observeRepositoryAvailability(env.DB, undefined, { maxChecks: 50 }),
      continueOnChunkError: true,
    });
    batch.forEach((value, key) => {
      if (Number.isSafeInteger(value.stargazerCount) && value.stargazerCount >= 0
        && Number.isSafeInteger(value.forkCount) && value.forkCount >= 0) {
        results.set(key, value as GitHubGraphQLRepoData);
      }
    });
  } catch (error) {
    console.error('GitHub GraphQL batch fetch failed:', error);
  }

  return results;
}

interface SkillRefreshUpdate {
  searchMetrics?: SearchMetrics;
  changedLicenseHead?: string;
  id: string;
  stars: number;
  forks: number;
  starSnapshots: string;
  score: number;
  tier: SkillTier;
  nextUpdateAt: number | null;
}

interface RepoMetricSync {
  owner: string;
  name: string;
  stars: number;
  forks: number;
  pushedAt: string | null;
}

export interface ChangedContentRepo {
  owner: string;
  name: string;
  headSha: string;
  renamedFrom?: { owner: string; name: string };
}

interface SkillRefreshRunResult {
  count: number;
  updatedIds: string[];
  githubApiCalls: number;
  changedContentRepos: ChangedContentRepo[];
}

function collectChangedContentRepo(
  target: Map<string, ChangedContentRepo>,
  skill: SkillRecord,
  ghData: GitHubGraphQLRepoData | undefined
): void {
  const refreshTarget = resolveUpstreamContentRefresh(skill, ghData);
  if (!refreshTarget) return;
  const key = getRepoMetricSyncKey(refreshTarget.owner, refreshTarget.name);
  if (!target.has(key)) {
    target.set(key, refreshTarget);
  }
}

export async function queueChangedContentRefreshes(
  env: Pick<TrendingEnv, 'INDEXING_QUEUE' | 'KV' | 'TRENDING_CONTENT_REFRESH_MAX_REPOS'> & { DB?: D1Database },
  repos: ChangedContentRepo[],
  now = Date.now()
): Promise<number> {
  if (!env.INDEXING_QUEUE || repos.length === 0) {
    return 0;
  }

  const maxRepos = Math.min(
    parsePositiveInt(env.TRENDING_CONTENT_REFRESH_MAX_REPOS, DEFAULT_CONTENT_REFRESH_MAX_REPOS),
    MAX_CONTENT_REFRESH_REPOS_PER_RUN
  );
  const submittedAt = new Date(now).toISOString();
  const seen = new Set<string>();
  let queued = 0;

  for (const repo of repos) {
    if (queued >= maxRepos) break;
    const repoKey = getRepoMetricSyncKey(repo.owner, repo.name);
    if (seen.has(repoKey)) continue;
    seen.add(repoKey);

    const dedupeKey = `${CONTENT_REFRESH_DEDUP_KEY_PREFIX}${repoKey}:${repo.headSha}`;
    const processedKey = buildProcessedCandidateKey(repo.owner, repo.name, null, repo.headSha);
    try {
      if (await env.KV.get(dedupeKey) || await env.KV.get(processedKey)) {
        continue;
      }

      await env.INDEXING_QUEUE.send({
        type: 'check_skill',
        repoOwner: repo.owner,
        repoName: repo.name,
        headSha: repo.headSha,
        submittedBy: 'trending-content-refresh',
        submittedAt,
      });
      await env.KV.put(dedupeKey, '1', {
        expirationTtl: CONTENT_REFRESH_DEDUP_TTL_SECONDS,
      });
      if (repo.renamedFrom && env.DB) {
        await env.DB.prepare(`
          UPDATE skills INDEXED BY skills_github_repo_metrics_idx
          SET license_next_check_at = ?
          WHERE source_type = 'github'
            AND repo_owner = ? COLLATE NOCASE AND repo_name = ? COLLATE NOCASE
            AND github_hidden_visibility IS NULL
            AND (license_next_check_at IS NULL OR license_next_check_at > ?)
        `).bind(now + 15 * 60_000, repo.renamedFrom.owner, repo.renamedFrom.name, now + 15 * 60_000).run();
      }
      queued += 1;
    } catch (error) {
      console.warn(`Failed to queue upstream content refresh for ${repo.owner}/${repo.name}:`, error);
    }
  }

  return queued;
}

function getRepoMetricSyncKey(owner: string, name: string): string {
  return `${owner.toLowerCase()}/${name.toLowerCase()}`;
}

async function repairStoredRepoMetrics(env: TrendingEnv) {
  const skipped = { repaired: 0, githubApiCalls: 0 };
  if (!hasGitHubAuthConfigured(env)) return skipped;
  const key = 'trending:repo-metrics-repair:v1';
  const cursor = await env.KV.get(key);
  if (cursor === 'done') return skipped;
  const [owner, name] = cursor?.split('/') ?? [];
  const page = await findDivergentGithubRepos(env.DB, owner && name ? { owner, name } : null);
  const requests = page.repos.map(repo => ({ ...repo, id: getRepoMetricSyncKey(repo.owner, repo.name) }));
  const observations = await batchFetchGitHubRepos(requests, env);
  const writes = requests.flatMap(repo => {
    const data = observations.get(repo.id);
    return data ? [prepareGithubRepoMetricSync(env.DB, repo.owner, repo.name, data.stargazerCount, data.forkCount)] : [];
  });
  if (writes.length) await env.DB.batch(writes);
  if (page.cursor) await env.KV.put(key, getRepoMetricSyncKey(page.cursor.owner, page.cursor.name));
  else await env.KV.put(key, 'done', { expirationTtl: 7 * 86400 });
  return { repaired: writes.length, githubApiCalls: estimateGraphqlBatchRepoMetadataCalls(requests) };
}

function parseStoredStarSnapshots(skill: Pick<SkillRecord, 'id' | 'star_snapshots'>): StarSnapshot[] {
  if (!skill.star_snapshots) return [];

  try {
    const parsed = JSON.parse(skill.star_snapshots) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.filter((entry): entry is StarSnapshot => (
        typeof entry === 'object'
        && entry !== null
        && typeof (entry as { d?: unknown }).d === 'string'
        && typeof (entry as { s?: unknown }).s === 'number'
        && Number.isFinite((entry as { s: number }).s)
      ));
    }
  } catch {
    // Invalid legacy snapshots are replaced on the next successful refresh.
  }

  console.warn(`Ignoring invalid star snapshots for skill ${skill.id}`);
  return [];
}

function buildSkillRefreshUpdate(
  skill: SkillRecord,
  ghData: GitHubGraphQLRepoData | undefined,
  options: { requireGithubData: boolean }
): SkillRefreshUpdate | null {
  if (options.requireGithubData && !ghData) {
    return null;
  }

  const repoMetrics = resolveRefreshRepoMetrics(skill, ghData);
  if (!repoMetrics) {
    return null;
  }

  const snapshots = parseStoredStarSnapshots(skill);

  if (ghData && snapshots.at(-1)?.s !== repoMetrics.stars) {
    snapshots.push({
      d: new Date().toISOString().split('T')[0],
      s: repoMetrics.stars,
    });
  }

  const compressed = compressSnapshots(snapshots);

  const score = calculateTrendingScore({
    stars: repoMetrics.stars,
    starSnapshots: compressed,
    indexedAt: skill.first_published_at ?? skill.created_at ?? skill.indexed_at,
    lastCommitAt: repoMetrics.lastCommitAt,
    downloadCount7d: skill.download_count_7d,
  });

  const tier = calculateTier({
    stars: repoMetrics.stars,
    lastAccessedAt: skill.last_accessed_at,
    accessCount7d: skill.access_count_7d,
  });

  return {
    changedLicenseHead: changedLicenseHead(skill, ghData),
    searchMetrics: {
      download_count_30d: skill.download_count_30d, download_count_90d: skill.download_count_90d,
      access_count_30d: skill.access_count_30d, last_commit_at: skill.last_commit_at, updated_at: skill.updated_at,
    },
    id: skill.id,
    stars: repoMetrics.stars,
    forks: repoMetrics.forks,
    starSnapshots: JSON.stringify(compressed),
    score,
    tier,
    nextUpdateAt: getNextUpdateTime(tier),
  };
}

function rememberRepoMetricSync(
  syncs: Map<string, RepoMetricSync>,
  skill: SkillRecord,
  ghData: GitHubGraphQLRepoData | undefined
): void {
  if (!ghData) return;

  syncs.set(getRepoMetricSyncKey(skill.repo_owner, skill.repo_name), {
    owner: skill.repo_owner,
    name: skill.repo_name,
    stars: ghData.stargazerCount,
    forks: ghData.forkCount,
    pushedAt: ghData.pushedAt,
  });
}

export async function loadRepoSiblingRefreshUpdates(
  db: D1Database,
  repoMetricSyncs: RepoMetricSync[],
  selectedSkillIds: string[]
): Promise<SkillRefreshUpdate[]> {
  const siblingUpdates: SkillRefreshUpdate[] = [];
  if (repoMetricSyncs.length === 0) {
    return siblingUpdates;
  }

  const selectedIds = new Set(selectedSkillIds);
  const syncByRepo = new Map(
    repoMetricSyncs.map((sync) => [getRepoMetricSyncKey(sync.owner, sync.name), sync])
  );
  let siblingRowsScanned = 0;

  for (let i = 0; i < repoMetricSyncs.length; i += D1_REPO_REFRESH_LOOKUP_BATCH_SIZE) {
    if (siblingRowsScanned >= MAX_SIBLING_ROWS_SCANNED_PER_RUN) break;
    const chunk = repoMetricSyncs.slice(i, i + D1_REPO_REFRESH_LOOKUP_BATCH_SIZE);
    // Limit each repository independently before the outer scan. A global
    // LIMIT (or a window function) still requires D1 to materialize every
    // sibling row first, defeating the scan budget for large repositories.
    const siblingCtes = chunk.map((_, index) => `repo_${index} AS (
      SELECT ${SKILL_REFRESH_SELECT_COLUMNS}
      FROM skills
      WHERE ${GITHUB_REPO_FILTER} AND tier != 'archived'
      LIMIT ${MAX_SIBLINGS_PER_REPO}
    )`).join(',');
    const siblingUnion = chunk.map((_, index) =>
      `SELECT ${SKILL_REFRESH_SELECT_COLUMNS} FROM repo_${index}`
    ).join(' UNION ALL ');
    const remainingScanBudget = MAX_SIBLING_ROWS_SCANNED_PER_RUN - siblingRowsScanned;
    const result = await db.prepare(`
      WITH ${siblingCtes}
      ${siblingUnion}
      LIMIT ?
    `)
      .bind(
        ...chunk.flatMap((sync) => [sync.owner, sync.name]),
        remainingScanBudget
      )
      .all<SkillRecord>();

    siblingRowsScanned += (result.results || []).length;

    for (const skill of result.results || []) {
      if (selectedIds.has(skill.id)) continue;

      const sync = syncByRepo.get(getRepoMetricSyncKey(skill.repo_owner, skill.repo_name));
      if (!sync || (skill.stars === sync.stars && skill.forks === sync.forks)) continue;

      const update = buildSkillRefreshUpdate(skill, {
        stargazerCount: sync.stars,
        forkCount: sync.forks,
        pushedAt: sync.pushedAt,
        description: null,
        repositoryTopics: { nodes: [] },
      }, { requireGithubData: true });
      if (update) {
        siblingUpdates.push(update);
      }
    }
  }

  return siblingUpdates;
}

export async function applySkillRefreshUpdates(
  env: TrendingEnv,
  updates: SkillRefreshUpdate[],
  repoMetricSyncs: RepoMetricSync[]
): Promise<string[]> {
  const siblingUpdates = await loadRepoSiblingRefreshUpdates(
    env.DB,
    repoMetricSyncs,
    updates.map((update) => update.id)
  );
  const allUpdates = [...updates, ...siblingUpdates];
  const updatedIds = allUpdates.map((update) => update.id);

  // The sibling budget bounds score and tier work. Repository counts are
  // published atomically for every GitHub path, including archived rows.
  for (let i = 0; i < repoMetricSyncs.length; i += D1_SKILL_UPDATE_BATCH_SIZE) {
    await env.DB.batch(repoMetricSyncs.slice(i, i + D1_SKILL_UPDATE_BATCH_SIZE).map((repo) =>
      prepareGithubRepoMetricSync(env.DB, repo.owner, repo.name, repo.stars, repo.forks)
    ));
  }
  if (allUpdates.length > 0) {
    const statement = env.DB.prepare(`
      UPDATE skills
      SET star_snapshots = ?,
          trending_score = ?, tier = ?, next_update_at = ?
      WHERE id = ? AND tier <> 'archived'
    `);

    for (let i = 0; i < allUpdates.length; i += D1_SKILL_UPDATE_BATCH_SIZE) {
      const chunk = allUpdates.slice(i, i + D1_SKILL_UPDATE_BATCH_SIZE);
      // A later tier or API call may fail. Never advance next_update_at
      // without publishing the matching score or queuing a retry.
      await env.DB.batch([
        ...chunk.flatMap(u => {
          const score = statement.bind(u.starSnapshots, u.score, u.tier, u.nextUpdateAt, u.id);
          return u.changedLicenseHead ? [score, env.DB.prepare(`
            UPDATE skills SET license_next_check_at = 1 WHERE id = ? AND source_type = 'github'
              AND license_checked_head IS NOT NULL AND license_checked_head <> ? AND license_next_check_at > ?
          `).bind(u.id, u.changedLicenseHead, Date.now())] : [score];
        }),
        prepareTrendingSearchScores(env.DB, chunk),
      ]);
    }
  }

  return Array.from(new Set(updatedIds));
}

/**
 * Calculate the appropriate tier for a skill based on stars and access patterns
 */
export function calculateTier(skill: {
  stars: number;
  lastAccessedAt: number | null;
  accessCount7d: number;
}): SkillTier {
  const now = Date.now();
  const lastAccess = skill.lastAccessedAt || 0;

  // Hot: stars >= 1000 OR accessed in last 7 days
  if (skill.stars >= TIER_CONFIG.hot.minStars ||
      (now - lastAccess) < TIER_CONFIG.hot.accessWindow) {
    return 'hot';
  }

  // Warm: stars >= 100 OR accessed in last 30 days
  if (skill.stars >= TIER_CONFIG.warm.minStars ||
      (now - lastAccess) < TIER_CONFIG.warm.accessWindow) {
    return 'warm';
  }

  // Cool: stars >= 10 OR accessed in last 90 days
  if (skill.stars >= TIER_CONFIG.cool.minStars ||
      (now - lastAccess) < TIER_CONFIG.cool.accessWindow) {
    return 'cool';
  }

  // Cold: everything else
  return 'cold';
}

/**
 * Get next update time based on tier
 */
function getNextUpdateTime(tier: SkillTier): number | null {
  const interval = TIER_CONFIG[tier].updateInterval;
  if (interval === 0) return null;
  return Date.now() + interval;
}

/**
 * Update skills explicitly marked for immediate refresh by access traffic.
 * These rows store a negative next_update_at sentinel so we can avoid a
 * separate KV marker while still preserving backlog order across runs.
 */
async function updateMarkedSkills(
  env: TrendingEnv
): Promise<SkillRefreshRunResult> {
  const skills = await env.DB.prepare(`
    SELECT ${SKILL_REFRESH_SELECT_COLUMNS}
    FROM skills INDEXED BY skills_next_update_idx
    WHERE visibility = 'public' AND github_hidden_visibility IS NULL AND tier <> 'archived'
      AND next_update_at < 0
    ORDER BY next_update_at DESC
    LIMIT ${MARKED_SKILLS_LIMIT}
  `)
    .all<SkillRecord>();

  if (skills.results.length === 0) {
    return { count: 0, updatedIds: [], githubApiCalls: 0, changedContentRepos: [] };
  }

  // Batch fetch from GitHub
  const reposToFetch = skills.results.filter(s => s.source_type === 'github' && s.repo_owner && s.repo_name).map(s => ({
    owner: s.repo_owner,
    name: s.repo_name,
    id: s.id,
  }));

  const githubData = await batchFetchGitHubRepos(reposToFetch, env);
  const githubApiCalls = hasGitHubAuthConfigured(env)
    ? estimateGraphqlBatchRepoMetadataCalls(reposToFetch)
    : 0;

  const updates: SkillRefreshUpdate[] = [];
  const repoMetricSyncs = new Map<string, RepoMetricSync>();
  const changedContentRepos = new Map<string, ChangedContentRepo>();

  for (const skill of skills.results) {
    const ghData = githubData.get(skill.id);
    const update = buildSkillRefreshUpdate(skill, ghData, { requireGithubData: skill.source_type === 'github' });
    if (!update) {
      console.warn(`Skipping marked skill ${skill.id}: repo metrics unavailable`);
      continue;
    }

    updates.push(update);
    rememberRepoMetricSync(repoMetricSyncs, skill, ghData);
    collectChangedContentRepo(changedContentRepos, skill, ghData);
  }

  const updatedIds = await applySkillRefreshUpdates(env, updates, Array.from(repoMetricSyncs.values()));

  return {
    count: updatedIds.length,
    updatedIds,
    githubApiCalls,
    changedContentRepos: Array.from(changedContentRepos.values()),
  };
}

interface UpdatedSkillCategoryRow {
  categorySlug: string;
}

async function loadUpdatedSkillCategorySlugs(
  db: D1Database,
  skillIds: string[]
): Promise<string[]> {
  const uniqueSkillIds = Array.from(new Set(skillIds.filter(Boolean)));
  if (uniqueSkillIds.length === 0) {
    return [];
  }

  const categorySlugs = new Set<string>();

  for (let i = 0; i < uniqueSkillIds.length; i += CATEGORY_STATS_SYNC_SKILL_BATCH_SIZE) {
    const chunk = uniqueSkillIds.slice(i, i + CATEGORY_STATS_SYNC_SKILL_BATCH_SIZE);
    const placeholders = chunk.map(() => '?').join(',');
    const result = await db.prepare(`
      SELECT DISTINCT category_slug as categorySlug
      FROM skill_categories
      WHERE skill_id IN (${placeholders})
    `)
      .bind(...chunk)
      .all<UpdatedSkillCategoryRow>();

    for (const row of result.results || []) {
      if (typeof row.categorySlug === 'string' && row.categorySlug.length > 0) {
        categorySlugs.add(row.categorySlug);
      }
    }
  }

  return Array.from(categorySlugs);
}

export async function syncUpdatedSkillCategoryStats(
  db: D1Database,
  skillIds: string[]
): Promise<string[]> {
  const categorySlugs = await loadUpdatedSkillCategorySlugs(db, skillIds);
  if (categorySlugs.length === 0) {
    return [];
  }

  await syncCategoryPublicStats(db, categorySlugs);
  return categorySlugs;
}

// Keep the license repair budget independent. Repeated classification of a
// popular category preserves the first request time, so older work drains.
export async function refreshPendingCategoryStats(
  env: Pick<TrendingEnv, 'DB' | 'KV'>,
  skillIds: string[]
): Promise<number> {
  const repairs = await env.DB.prepare(`
    SELECT category_slug FROM category_public_stats WHERE license_reviewed = 0 ORDER BY updated_at, category_slug LIMIT 4
  `).all<{ category_slug: string }>();
  const pending = await env.DB.prepare(`
    SELECT category_slug FROM category_public_stats WHERE refresh_requested_at IS NOT NULL
    ORDER BY refresh_requested_at, category_slug LIMIT 12
  `).all<{ category_slug: string }>();
  const synced = await syncUpdatedSkillCategoryStatsOncePerDay(env, skillIds);
  const refreshed = new Set(synced);
  const requested = new Set([...repairs.results, ...pending.results].map(row => row.category_slug));
  const remaining = [...requested].filter(slug => !refreshed.has(slug));
  if (remaining.length) await syncCategoryPublicStats(env.DB, remaining);
  if (requested.size) {
    await invalidateCategoryCaches(requested).catch(error => {
      console.error('Failed to invalidate refreshed category caches:', error);
    });
  }
  if (synced.length || remaining.length) {
    console.log(`Refreshed category stats for ${synced.length + remaining.length} categories`);
  }
  return repairs.results.length;
}

export async function syncUpdatedSkillCategoryStatsOncePerDay(
  env: Pick<TrendingEnv, 'DB' | 'KV'>,
  skillIds: string[],
  now: number = Date.now()
): Promise<string[]> {
  const currentCategorySlugs = await loadUpdatedSkillCategorySlugs(env.DB, skillIds);
  const syncDay = new Date(now).toISOString().slice(0, 10);
  const lastSyncDay = await env.KV.get(CATEGORY_STATS_LAST_SYNC_KEY);

  if (lastSyncDay === syncDay && currentCategorySlugs.length === 0) {
    return [];
  }

  const storedDirtySlugs = await env.KV.get<string[]>(CATEGORY_STATS_DIRTY_SLUGS_KEY, 'json');
  const dirtyCategorySlugs = Array.from(new Set([
    ...(Array.isArray(storedDirtySlugs) ? storedDirtySlugs : []),
    ...currentCategorySlugs,
  ])).filter(Boolean);

  if (lastSyncDay === syncDay) {
    await env.KV.put(CATEGORY_STATS_DIRTY_SLUGS_KEY, JSON.stringify(dirtyCategorySlugs), {
      expirationTtl: CATEGORY_STATS_STATE_TTL_SECONDS,
    });
    return [];
  }

  if (dirtyCategorySlugs.length === 0) {
    return [];
  }

  await syncCategoryPublicStats(env.DB, dirtyCategorySlugs);
  await Promise.all([
    env.KV.put(CATEGORY_STATS_LAST_SYNC_KEY, syncDay, {
      expirationTtl: CATEGORY_STATS_STATE_TTL_SECONDS,
    }),
    env.KV.put(CATEGORY_STATS_DIRTY_SLUGS_KEY, JSON.stringify([]), {
      expirationTtl: CATEGORY_STATS_STATE_TTL_SECONDS,
    }),
  ]);
  return dirtyCategorySlugs;
}

/**
 * Update skills by tier - only processes skills where next_update_at < now
 * This replaces the old recalculateAllScores() which read ALL skills
 * Returns both count and list of updated skill IDs for reclassification detection
 */
async function updateSkillsByTier(
  env: TrendingEnv,
  tiers: SkillTier[],
  limit: number
): Promise<SkillRefreshRunResult> {
  const now = Date.now();
  const tierPlaceholders = tiers.map(() => '?').join(',');
  const skillSelectSql = `
    SELECT ${SKILL_REFRESH_SELECT_COLUMNS}
    FROM skills
    WHERE tier IN (${tierPlaceholders})`;

  // Keep old ordering semantics: NULL next_update_at first, then due timestamps ascending.
  const dueWithoutSchedule = await env.DB.prepare(`
    ${skillSelectSql}
      AND next_update_at IS NULL
      AND visibility = 'public'
    ORDER BY tier ASC, next_update_at ASC
    LIMIT ?
  `)
    .bind(...tiers, limit)
    .all<SkillRecord>();

  const selectedSkills = [...dueWithoutSchedule.results];

  if (selectedSkills.length < limit && tiers.length > 0) {
    const remaining = limit - selectedSkills.length;
    const dueByTierSql = tiers.map(() => `
      SELECT * FROM (
        SELECT ${SKILL_REFRESH_SELECT_COLUMNS}
        FROM skills INDEXED BY skills_public_tier_due_idx
        WHERE tier = ?
          AND next_update_at < ?
          AND visibility = 'public'
        ORDER BY next_update_at ASC
        LIMIT ?
      )
    `).join('\nUNION ALL\n');

    const dueByTimestamp = await env.DB.prepare(`
      WITH due_by_tier AS (
        ${dueByTierSql}
      )
      SELECT ${SKILL_REFRESH_SELECT_COLUMNS}
      FROM due_by_tier
      ORDER BY next_update_at ASC
      LIMIT ?
    `)
      .bind(...tiers.flatMap((tier) => [tier, now, remaining]), remaining)
      .all<SkillRecord>();

    selectedSkills.push(...dueByTimestamp.results);
  }

  if (selectedSkills.length === 0) {
    return { count: 0, updatedIds: [], githubApiCalls: 0, changedContentRepos: [] };
  }

  console.log(`Processing ${selectedSkills.length} skills from tiers: ${tiers.join(', ')}`);

  const reposToFetch = selectedSkills.filter(s => s.source_type === 'github' && s.repo_owner && s.repo_name).map(s => ({
    owner: s.repo_owner,
    name: s.repo_name,
    id: s.id,
  }));

  const githubData = await batchFetchGitHubRepos(reposToFetch, env);
  const githubApiCalls = hasGitHubAuthConfigured(env)
    ? estimateGraphqlBatchRepoMetadataCalls(reposToFetch)
    : 0;
  const updates: SkillRefreshUpdate[] = [];
  const repoMetricSyncs = new Map<string, RepoMetricSync>();
  const changedContentRepos = new Map<string, ChangedContentRepo>();

  for (const skill of selectedSkills) {
    const ghData = githubData.get(skill.id);
    const update = buildSkillRefreshUpdate(skill, ghData, { requireGithubData: false });
    if (!update) {
      console.warn(`Skipping tier refresh for ${skill.id}: repo metrics unavailable`);
      continue;
    }

    updates.push(update);
    rememberRepoMetricSync(repoMetricSyncs, skill, ghData);
    collectChangedContentRepo(changedContentRepos, skill, ghData);
  }

  const allUpdatedIds = await applySkillRefreshUpdates(env, updates, Array.from(repoMetricSyncs.values()));

  return {
    count: allUpdatedIds.length,
    updatedIds: allUpdatedIds,
    githubApiCalls,
    changedContentRepos: Array.from(changedContentRepos.values()),
  };
}

/**
 * Detect skills that need AI reclassification
 * Triggers when:
 * - A skill becomes hot-worthy
 * - Current classification_method is 'keyword' (not 'ai' or 'direct')
 */
export async function detectReclassificationNeeded(
  env: TrendingEnv,
  updatedSkillIds: string[]
): Promise<number> {
  if (!env.CLASSIFICATION_QUEUE || updatedSkillIds.length === 0) {
    return 0;
  }

  // Find skills that are worth AI classification and still only have keyword classification.
  const uniqueSkillIds = Array.from(new Set(updatedSkillIds.filter(Boolean)));
  const skills: Array<{
    id: string;
    repo_owner: string;
    repo_name: string;
    skill_path: string | null;
    stars: number;
    tier: SkillTier;
    sourceHash: string;
  }> = [];

  for (let i = 0; i < uniqueSkillIds.length; i += D1_SAFE_IN_CLAUSE_BATCH_SIZE) {
    const chunk = uniqueSkillIds.slice(i, i + D1_SAFE_IN_CLAUSE_BATCH_SIZE);
    const placeholders = chunk.map(() => '?').join(',');
    const result = await env.DB.prepare(`
      SELECT id, repo_owner, repo_name, skill_path, stars, tier,
        COALESCE(content_hash, commit_sha, CAST(indexed_at AS TEXT)) AS sourceHash
      FROM skills
      WHERE id IN (${placeholders})
        AND classification_method = 'keyword'
        AND visibility = 'public' AND github_hidden_visibility IS NULL AND tier <> 'archived'
        AND license_status NOT IN ('restricted', 'unavailable')
        AND (tier = 'hot' OR stars >= ?)
    `)
      .bind(...chunk, TIER_CONFIG.hot.minStars)
      .all<{
        id: string;
        repo_owner: string;
        repo_name: string;
        skill_path: string | null;
        stars: number;
        tier: SkillTier;
        sourceHash: string;
      }>();

    skills.push(...(result.results || []));
  }

  if (skills.length === 0) {
    return 0;
  }

  console.log(`Found ${skills.length} skills needing AI reclassification`);

  // Queue reclassification messages
  for (const skill of skills) {
    const skillMdPath = buildGithubSkillR2Key(
      skill.repo_owner,
      skill.repo_name,
      skill.skill_path,
      'SKILL.md'
    );

    const message: ClassificationMessage & { stars: number; tier: SkillTier; isReclassification: boolean } = {
      type: 'classify',
      skillId: skill.id,
      sourceHash: skill.sourceHash,
      repoOwner: skill.repo_owner,
      repoName: skill.repo_name,
      skillMdPath,
      stars: skill.stars,
      tier: skill.tier,
      isReclassification: true,
    };

    await env.CLASSIFICATION_QUEUE.send(message);
    console.log(`Queued reclassification for ${skill.id} (stars: ${skill.stars}, tier: ${skill.tier})`);
  }

  return skills.length;
}

/**
 * Flush download/install counts from user_actions to skills rolling counters.
 * Also records 90-day download/install rolling count for top-rated ranking stability.
 *
 * This avoids per-request KV read/write amplification by writing events directly
 * to D1 (`user_actions`) and running one daily aggregation job.
 */
async function flushDownloadCounts(env: TrendingEnv): Promise<number> {
  try {
    // Guard: only flush once per day
    const stateStore = getTrendingStateStore(env);
    const lastFlush = await stateStore.get('dl:last_flush_actions');
    const today = new Date().toISOString().slice(0, 10);
    if (lastFlush === today) return 0;
    await env.DB.prepare('DELETE FROM discovery_daily_stats WHERE day < ?')
      .bind(new Date(Date.now() - 90 * 86400000).toISOString().slice(0, 10)).run();

    const now = Date.now();
    const sevenDaysAgo = now - 7 * 86400000;
    const thirtyDaysAgo = now - 30 * 86400000;
    const ninetyDaysAgo = now - 90 * 86400000;
    const sevenDaysAgoDate = buildSkillMetricDate(sevenDaysAgo);
    const thirtyDaysAgoDate = buildSkillMetricDate(thirtyDaysAgo);
    const ninetyDaysAgoDate = buildSkillMetricDate(ninetyDaysAgo);
    const cleanupBefore = now - DAILY_METRICS_RETENTION_DAYS * 86400000;
    const cleanupBeforeDate = buildSkillMetricDate(cleanupBefore);
    const rateLimitedCleanupBefore = now - 7 * 86400000;
    const hasFallbackDownloadActions = Boolean(await env.DB.prepare(`
      SELECT 1 as hasFallbackActions
      FROM user_actions
      WHERE action_type IN ('download', 'install')
        AND skill_id IS NOT NULL
        AND created_at >= ?
      LIMIT 1
    `)
      .bind(ninetyDaysAgo)
      .first<{ hasFallbackActions: number }>());

    // Keep event table bounded so daily aggregation stays cheap.
    await env.DB.prepare(`
      DELETE FROM user_actions
      WHERE action_type IN ('download', 'install')
        AND created_at < ?
    `)
      .bind(cleanupBefore)
      .run();

    await env.DB.prepare(`
      DELETE FROM user_actions
      WHERE action_type = 'github_client_rate_limited'
        AND created_at < ?
    `)
      .bind(rateLimitedCleanupBefore)
      .run();

    await env.DB.prepare(`
      DELETE FROM skill_daily_metrics
      WHERE metric_date < ?
    `)
      .bind(cleanupBeforeDate)
      .run();

    const aggregated = hasFallbackDownloadActions
      ? await env.DB.prepare(`
        WITH combined AS (
          SELECT
            skill_id as skillId,
            SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) as sum7d,
            SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) as sum30d,
            COUNT(*) as sum90d
          FROM user_actions
          WHERE action_type IN ('download', 'install')
            AND skill_id IS NOT NULL
            AND created_at >= ?
          GROUP BY skill_id

          UNION ALL

          SELECT
            skill_id as skillId,
            SUM(CASE WHEN metric_date >= ? THEN download_count + install_count ELSE 0 END) as sum7d,
            SUM(CASE WHEN metric_date >= ? THEN download_count + install_count ELSE 0 END) as sum30d,
            SUM(download_count + install_count) as sum90d
          FROM skill_daily_metrics
          WHERE metric_date >= ?
            AND (download_count != 0 OR install_count != 0)
          GROUP BY skill_id
        )
        SELECT
          skillId,
          SUM(sum7d) as sum7d,
          SUM(sum30d) as sum30d,
          SUM(sum90d) as sum90d
        FROM combined
        GROUP BY skillId
      `)
        .bind(
          sevenDaysAgo,
          thirtyDaysAgo,
          ninetyDaysAgo,
          sevenDaysAgoDate,
          thirtyDaysAgoDate,
          ninetyDaysAgoDate
        )
        .all<{ skillId: string; sum7d: number; sum30d: number; sum90d: number }>()
      : await env.DB.prepare(`
        SELECT
          skill_id as skillId,
          SUM(CASE WHEN metric_date >= ? THEN download_count + install_count ELSE 0 END) as sum7d,
          SUM(CASE WHEN metric_date >= ? THEN download_count + install_count ELSE 0 END) as sum30d,
          SUM(download_count + install_count) as sum90d
        FROM skill_daily_metrics
        WHERE metric_date >= ?
          AND (download_count != 0 OR install_count != 0)
        GROUP BY skill_id
      `)
        .bind(
          sevenDaysAgoDate,
          thirtyDaysAgoDate,
          ninetyDaysAgoDate
        )
        .all<{ skillId: string; sum7d: number; sum30d: number; sum90d: number }>();

    if ((aggregated.results || []).length === 0) {
      await env.DB.prepare(`
        UPDATE skills
        SET download_count_7d = 0, download_count_30d = 0, download_count_90d = 0
        WHERE download_count_7d != 0 OR download_count_30d != 0 OR download_count_90d != 0
      `).run();
      await stateStore.put('dl:last_flush_actions', today, { expirationTtl: 86400 });
      return 0;
    }

    const entries = aggregated.results || [];
    const BATCH_SIZE = 100;
    for (let i = 0; i < entries.length; i += BATCH_SIZE) {
      const chunk = entries.slice(i, i + BATCH_SIZE);
      const stmts = chunk.map((entry) =>
        env.DB.prepare(`
          UPDATE skills
          SET download_count_7d = ?, download_count_30d = ?, download_count_90d = ?
          WHERE id = ?
        `).bind(
          Number(entry.sum7d || 0),
          Number(entry.sum30d || 0),
          Number(entry.sum90d || 0),
          entry.skillId
        )
      );
      await env.DB.batch(stmts);
    }

    // Clear stale counters for skills with no download/install events in 90 days.
    if (hasFallbackDownloadActions) {
      await env.DB.prepare(`
        UPDATE skills
        SET download_count_7d = 0, download_count_30d = 0, download_count_90d = 0
        WHERE (download_count_7d != 0 OR download_count_30d != 0 OR download_count_90d != 0)
          AND NOT EXISTS (
            SELECT 1
            FROM user_actions ua
            WHERE ua.skill_id = skills.id
              AND ua.action_type IN ('download', 'install')
              AND ua.skill_id IS NOT NULL
              AND ua.created_at >= ?
          )
          AND NOT EXISTS (
            SELECT 1
            FROM skill_daily_metrics sdm
            WHERE sdm.skill_id = skills.id
              AND sdm.metric_date >= ?
              AND (sdm.download_count != 0 OR sdm.install_count != 0)
          )
      `)
        .bind(ninetyDaysAgo, ninetyDaysAgoDate)
        .run();
    } else {
      await env.DB.prepare(`
        UPDATE skills
        SET download_count_7d = 0, download_count_30d = 0, download_count_90d = 0
        WHERE (download_count_7d != 0 OR download_count_30d != 0 OR download_count_90d != 0)
          AND NOT EXISTS (
            SELECT 1
            FROM skill_daily_metrics sdm
            WHERE sdm.skill_id = skills.id
              AND sdm.metric_date >= ?
              AND (sdm.download_count != 0 OR sdm.install_count != 0)
          )
      `)
        .bind(ninetyDaysAgoDate)
        .run();
    }

    await stateStore.put('dl:last_flush_actions', today, { expirationTtl: 86400 });
    return entries.length;
  } catch (err) {
    console.error('Failed to flush download counts:', err);
    return 0;
  }
}

async function regenerateListCaches(env: TrendingEnv): Promise<void> {
  const licenseRevision = await readLicenseDiscoveryRevision(env.DB);
  const total = await countQualityEligibleSkills(env.DB);
  await env.R2.put(QUALITY_DISCOVERY_COUNT_KEY, JSON.stringify({ total, licenseRevision, generatedAt: Date.now() }), {
    httpMetadata: { contentType: 'application/json' },
  });
  const now = Date.now();
  const topRatedSortScoreSql = buildTopRatedSortScoreSql('stars', 'download_count_90d', 'trending_score');
  const recentActivitySortSql = buildRecentActivitySortSql('last_commit_at', 'updated_at');

  const snapshot = await buildTrendingSnapshot(env.DB, now, licenseRevision);
  const previous = await env.R2.get(TRENDING_SNAPSHOT_KEY);
  const old = previous ? await previous.json<{ data: unknown; licenseRevision?: number }>() : null;
  const snapshotDataJson = JSON.stringify(snapshot.data);
  if (old?.licenseRevision !== licenseRevision || JSON.stringify(old.data) !== snapshotDataJson) {
    const licenseRevisionField = snapshot.licenseRevision !== undefined
      ? `,"licenseRevision":${JSON.stringify(snapshot.licenseRevision)}`
      : '';
    const snapshotJson = `{"version":${JSON.stringify(snapshot.version)}${licenseRevisionField},"generatedAt":${snapshot.generatedAt},"data":${snapshotDataJson}}`;
    await env.R2.put(TRENDING_SNAPSHOT_KEY, snapshotJson, { httpMetadata: { contentType: 'application/json' } });
    await invalidateCache('lists:trending:snapshot:v4');
  }

  const publicStats = await loadPublicStatsLive(env.DB);
  await writeCachedPublicStats(env.R2, publicStats, env.CACHE_VERSION, now, licenseRevision);

  const top = await env.DB.prepare(`
    WITH ranked AS (
      SELECT id, name, slug, description,
             repo_owner as repoOwner,
             repo_name as repoName,
             stars, forks,
             trending_score as trendingScore,
             COALESCE(last_commit_at, updated_at) as updatedAt
      FROM skills INDEXED BY skills_catalog_top_idx
      WHERE visibility = 'public' AND quality_status = 'eligible' AND license_status NOT IN ('restricted', 'unavailable') AND github_hidden_visibility IS NULL
      ORDER BY ${topRatedSortScoreSql} DESC, stars DESC,
               download_count_90d DESC, download_count_30d DESC, trending_score DESC,
               ${recentActivitySortSql} DESC
      LIMIT 100
    )
    SELECT ranked.*, a.avatar_url as authorAvatar
    FROM ranked
    LEFT JOIN authors a ON ranked.repoOwner = a.username
  `).all<SkillListItem>();

  const safeTopResults = await filterUnblockedSkills(env.DB, top.results || []);
  const topPayload = JSON.stringify({ data: safeTopResults, generatedAt: now, licenseRevision });
  await Promise.all(
    buildListCacheKeys('top', env.CACHE_VERSION).map((path) =>
      env.R2.put(path, topPayload, { httpMetadata: { contentType: 'application/json' } })
    )
  );

  const recent = await env.DB.prepare(`
    SELECT s.id, s.name, s.slug, s.description,
           s.repo_owner as repoOwner,
           s.repo_name as repoName,
           s.stars, s.forks,
           s.trending_score as trendingScore,
           COALESCE(s.last_commit_at, s.updated_at) as updatedAt,
           a.avatar_url as authorAvatar
    FROM skills s INDEXED BY skills_catalog_recent_idx
    LEFT JOIN authors a ON s.repo_owner = a.username
    WHERE s.visibility = 'public' AND s.quality_status = 'eligible' AND s.license_status NOT IN ('restricted', 'unavailable') AND s.github_hidden_visibility IS NULL
    ORDER BY (${firstPublishedSql('s')}) DESC, s.id ASC
    LIMIT 100
  `).all<SkillListItem>();

  const safeRecentResults = await filterUnblockedSkills(env.DB, recent.results || []);
  const recentPayload = JSON.stringify({ data: safeRecentResults, generatedAt: now, licenseRevision });
  await Promise.all(
    buildListCacheKeys('recent', env.CACHE_VERSION).map((path) =>
      env.R2.put(path, recentPayload, { httpMetadata: { contentType: 'application/json' } })
    )
  );

  await writeHomeSnapshot({ ...env, licenseRevision }, { stats: publicStats, trending: snapshot.data, recent: safeRecentResults, top: safeTopResults }, now);

  console.log('Cache lists regenerated');
}

export function shouldRegenerateTrendingListCaches(input: {
  markedUpdates: number;
  hotUpdates: number;
  warmUpdates: number;
  coolUpdates: number;
  downloadsFlushed: number;
}): boolean {
  return input.markedUpdates > 0
    || input.hotUpdates > 0
    || input.warmUpdates > 0
    || input.coolUpdates > 0
    || input.downloadsFlushed > 0;
}

export async function queueTrendingHeadSecurityPremium(env: TrendingEnv): Promise<number> {
  if (!env.SECURITY_ANALYSIS_QUEUE) {
    return 0;
  }

  const limit = Math.min(
    parsePositiveInt(env.SECURITY_PREMIUM_TOP_N, 50),
    MAX_SECURITY_PREMIUM_TOP_N
  );
  const rows = await env.DB.prepare(`
    WITH trending_head AS (
      SELECT id, trending_score
      FROM skills INDEXED BY skills_public_trending_id_idx
      WHERE visibility = 'public'
      ORDER BY trending_score DESC
      LIMIT ?
    )
    SELECT
      th.id,
      ss.content_fingerprint AS contentFingerprint,
      ss.premium_requested_fingerprint AS premiumRequestedFingerprint,
      ss.premium_last_analyzed_fingerprint AS premiumLastAnalyzedFingerprint
    FROM trending_head th
    INNER JOIN skill_security_state ss ON ss.skill_id = th.id
    WHERE ss.content_fingerprint IS NOT NULL
      AND (
        ss.premium_last_analyzed_fingerprint IS NULL
        OR ss.premium_last_analyzed_fingerprint != ss.content_fingerprint
      )
    ORDER BY th.trending_score DESC
  `)
    .bind(limit)
    .all<{
      id: string;
      contentFingerprint: string;
      premiumRequestedFingerprint: string | null;
      premiumLastAnalyzedFingerprint: string | null;
    }>();

  let queued = 0;
  for (const row of rows.results || []) {
    const premiumAlreadyRequestedForCurrentFingerprint =
      row.premiumRequestedFingerprint === row.contentFingerprint
      && row.premiumLastAnalyzedFingerprint !== row.contentFingerprint;

    if (premiumAlreadyRequestedForCurrentFingerprint) {
      continue;
    }

    await markSkillSecurityPremiumDue(env.DB, {
      skillId: row.id,
      contentFingerprint: row.contentFingerprint,
      reason: 'trending_head',
    });
    await queueSecurityAnalysis(
      env.SECURITY_ANALYSIS_QUEUE,
      buildSecurityAnalysisMessage(row.id, 'trending_head', 'premium')
    );
    queued += 1;
  }

  return queued;
}

function recordMetrics(
  env: TrendingEnv,
  metrics: {
    markedUpdates: number;
    hotUpdates: number;
    warmUpdates: number;
    coolUpdates: number;
    githubApiCalls: number;
    downloadsFlushed: number;
    premiumSecurityQueued: number;
    durationMs: number;
  }
): void {
  if (!env.WORKER_ANALYTICS) {
    return;
  }

  try {
    env.WORKER_ANALYTICS.writeDataPoint({
      blobs: ['scheduled', env.CACHE_VERSION?.trim() || 'default'],
      doubles: [
        metrics.markedUpdates,
        metrics.hotUpdates,
        metrics.warmUpdates,
        metrics.coolUpdates,
        metrics.githubApiCalls,
        metrics.downloadsFlushed,
        metrics.premiumSecurityQueued,
        metrics.durationMs,
      ],
      indexes: ['trending-run'],
    });
  } catch (error) {
    console.error('Failed to write trending analytics datapoint:', error);
  }
}

export default {
  async scheduled(
    _controller: ScheduledController,
    rawEnv: TrendingEnv,
    _ctx: ExecutionContext
  ): Promise<void> {
    const env = withMemoizedGitHubRateLimitEnv(rawEnv);
    const startedAt = Date.now();
    console.log('Trending Worker triggered at:', new Date().toISOString());

    // Collect all updated skill IDs for reclassification detection
    const allUpdatedIds: string[] = [];

    const maxSkillsPerRun = Math.min(
      parsePositiveInt(env.TRENDING_MAX_SKILLS_PER_RUN, DEFAULT_MAX_SKILLS_PER_RUN),
      MAX_SKILLS_PER_RUN_CAP
    );

    // 1. Process user-marked skills first (highest priority)
    const markedResult = await updateMarkedSkills(env);
    console.log(`Updated ${markedResult.count} marked skills`);
    allUpdatedIds.push(...markedResult.updatedIds);

    // 2. Update hot tier skills (every 3 hours, checked every hour)
    const hotResult = await updateSkillsByTier(env, ['hot'], maxSkillsPerRun);
    console.log(`Updated ${hotResult.count} hot tier skills`);
    allUpdatedIds.push(...hotResult.updatedIds);

    // 3. Update warm tier skills (every 12 hours)
    const warmResult = await updateSkillsByTier(env, ['warm'], maxSkillsPerRun);
    console.log(`Updated ${warmResult.count} warm tier skills`);
    allUpdatedIds.push(...warmResult.updatedIds);

    // 4. Update cool tier skills (every 3 days, process every 2 hours)
    const coolResult = new Date().getUTCHours() % 2 === 0
      ? await updateSkillsByTier(env, ['cool'], Math.floor(maxSkillsPerRun / 2))
      : { count: 0, updatedIds: [], githubApiCalls: 0, changedContentRepos: [] };
    console.log(`Updated ${coolResult.count} cool tier skills`);
    allUpdatedIds.push(...coolResult.updatedIds);

    // 4b. Queue upstream content refreshes for repositories whose HEAD commit changed
    const contentRefreshesQueued = await queueChangedContentRefreshes(env, [
      ...markedResult.changedContentRepos,
      ...hotResult.changedContentRepos,
      ...warmResult.changedContentRepos,
      ...coolResult.changedContentRepos,
    ], startedAt);
    if (contentRefreshesQueued > 0) {
      console.log(`Queued ${contentRefreshesQueued} repositories for upstream content refresh`);
    }

    const uniqueUpdatedIds = Array.from(new Set(allUpdatedIds));

    const licenseRepairs = await refreshPendingCategoryStats(env, uniqueUpdatedIds);

    // 5. Detect skills needing AI reclassification (stars crossed threshold)
    const reclassifications = await detectReclassificationNeeded(env, uniqueUpdatedIds);
    if (reclassifications > 0) {
      console.log(`Queued ${reclassifications} skills for AI reclassification`);
    }

    // 6. Flush download/install rolling counts from user_actions to skills
    const downloadsFlushed = await flushDownloadCounts(env);
    if (downloadsFlushed > 0) {
      console.log(`Flushed download counts for ${downloadsFlushed} skills`);
    }

    // Reuse the existing hourly cron; the repair has fixed I/O limits.
    const visibilityChanges = await reconcileRepositoryVisibility(env);
    const qualityUpdates = await backfillSkillQuality(env);

    // 7. Regenerate list caches
    const repoRepair = await repairStoredRepoMetrics(env);
    let shouldRegenerate = visibilityChanges > 0
      || qualityUpdates > 0
      || repoRepair.repaired > 0
      || licenseRepairs > 0
      || shouldRegenerateTrendingListCaches({
        markedUpdates: markedResult.count,
        hotUpdates: hotResult.count,
        warmUpdates: warmResult.count,
        coolUpdates: coolResult.count,
        downloadsFlushed,
      });
    if (!shouldRegenerate) {
      const [currentRevision, previousSnapshotObj] = await Promise.all([
        readLicenseDiscoveryRevision(env.DB),
        env.R2.get(TRENDING_SNAPSHOT_KEY),
      ]);
      const previousSnapshot = previousSnapshotObj
        ? await previousSnapshotObj.json<{ licenseRevision?: number }>().catch(() => null)
        : null;
      if (!previousSnapshot || previousSnapshot.licenseRevision !== currentRevision) {
        shouldRegenerate = true;
      }
    }
    if (shouldRegenerate) {
      await regenerateListCaches(env);
    } else {
      console.log('Skipped list cache regeneration: no trending or download changes');
    }

    // 7b. Queue premium security reanalysis for trending head skills.
    const premiumSecurityQueued = await queueTrendingHeadSecurityPremium(env);
    if (premiumSecurityQueued > 0) {
      console.log(`Queued ${premiumSecurityQueued} trending-head skills for premium security analysis`);
    }

    // 8. Record metrics
    const totalBatches = markedResult.githubApiCalls
      + hotResult.githubApiCalls
      + warmResult.githubApiCalls
      + coolResult.githubApiCalls + repoRepair.githubApiCalls;
    await recordMetrics(env, {
      markedUpdates: markedResult.count,
      hotUpdates: hotResult.count,
      warmUpdates: warmResult.count,
      coolUpdates: coolResult.count,
      githubApiCalls: totalBatches,
      downloadsFlushed,
      premiumSecurityQueued,
      durationMs: Date.now() - startedAt,
    });

    console.log('Trending update completed');
  },
};
