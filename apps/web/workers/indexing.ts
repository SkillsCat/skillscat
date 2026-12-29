import { matchesSkillObject, readSkillObject } from '../src/lib/server/skill/r2-object';
import {
  authorizeOwnerRefresh, PRIORITY_INDEXING_QUEUE, REFRESH_TARGET_SQL, refreshTargetBindings, type OwnerRefreshAuth,
} from './shared/owner-refresh';
import { buildProcessedCandidateKey } from './shared/indexing-candidate';
import { fetchRawGitHubText } from '../src/lib/server/github-client/raw-file';
import { getRepositoryExclusion, reopenPublicRepository, markRepositoryUnavailable, confirmMissingIndexedRepository } from './shared/repository-removal';
import { GITHUB_INDEX_VISIBILITY_SQL, githubVisibilityBindings } from '../src/lib/server/skill/github-index-policy';
import { licenseChangeStatements } from '../src/lib/server/cache/license-discovery';
import { getReadmeOpeningSource } from '../src/lib/markdown/readme-opening';
import { CURRENT_REPO_METRICS_CTE, prepareGithubRepoMetricSync } from '../src/lib/server/skill/repo-metrics';
import { TRENDING_SNAPSHOT_KEY } from '../src/lib/server/ranking/trending-snapshot';
import { recordDiscoveryStats, reserveDiscoveryAllowance, releaseDiscoveryAllowance, DiscoveryBudgetExhausted } from './shared/discovery-budget';
/**
 * Indexing Worker
 *
 * 消费 indexing 队列，获取 GitHub 仓库信息并入库
 * - 检查仓库是否包含 SKILL.md
 * - 获取仓库元数据
 * - 存储到 D1 数据库
 * - 缓存 SKILL.md 及目录下所有文本文件到 R2
 * - 发送到 classification 队列
 */

import type {
  IndexingEnv as WorkerEnv,
  IndexingMessage,
  ClassificationMessage,
  GitHubRepo,
  GitHubContent,
  Message,
  MessageBatch,
  ExecutionContext,
  GitHubTreeResponse,
  DirectoryFile,
  FileStructure,
  SkillTier,
} from './shared/types';
import {
  githubFetch,
  getRepoApiUrl,
  getContentsApiUrl,
  generateId,
  generateSlug,
  createLogger,
  isTextFile,
  decodeBase64ToUtf8,
  buildFileTree,
} from './shared/utils';
import { githubRequest } from '../src/lib/server/github-client/request';
import {
  getGitHubRateLimitKVFromEnv,
  getGitHubRequestAuthFromEnv,
  withGitHubRateLimitKVOverride,
} from '../src/lib/server/github-client/env';
import { getRateLimit } from '../src/lib/server/github-client/rest';
import {
  reserveGitHubRateLimitBudget as reserveSharedGitHubRateLimitBudget,
  type GitHubRateLimitReservationStatus,
  type GitHubRateLimitSnapshot,
} from '../src/lib/server/github-client/rate-limit-kv';
import {
  getGitHubTokenInputFromEnv,
  resolveGitHubTokenCandidates,
} from '../src/lib/server/github-client/token-pool';
import {
  createDurableObjectKvStore,
  createMemoizedDurableObjectKvStore,
  isDurableObjectKvStore,
} from '../src/lib/server/state/client';
import { invalidateCache, setCacheVersion } from '../src/lib/server/cache';
import { invalidateCategoryCaches } from '../src/lib/server/cache/categories';
import {
  getPublicSkillDownloadCacheKey,
  getPublicSkillFileCacheKey,
  getRegistryRepoCacheKey,
  getRegistrySkillCacheInvalidationKeys,
  getSkillFilesCacheKey,
  getSkillPageCacheInvalidationKeys,
  getSkillSourceCacheKey,
  PUBLIC_DISCOVERY_PAGE_INVALIDATION_KEYS,
} from '../src/lib/server/cache/keys';
import { markSearchDirty } from '../src/lib/server/ranking/search-precompute';
import { markRecommendDirty } from '../src/lib/server/ranking/recommend-precompute';
import { deleteSkillArtifactsAndInvalidateCaches } from '../src/lib/server/skill/delete';
import { getSkillDetailCacheKeys } from '../src/lib/server/skill/detail';
import {
  compareCanonicalSkillCandidates,
  computeBundleHashes,
  computeSkillMdHashes,
  storeSkillHashes,
  type CanonicalSkillCandidate,
} from '../src/lib/server/skill/dedup';
import { normalizeExtractedSkillTitle, stripYamlInlineComment } from '../src/lib/server/skill/title';
import {
  buildSecurityContentFingerprint,
  classifySecurityFileKind,
  isBundledDependencyPath,
} from '../src/lib/server/security';
import {
  buildSecurityAnalysisMessage,
  markSkillSecurityDirty,
  queueSecurityAnalysis,
} from '../src/lib/server/security/state';
import {
  buildIndexNowCategoryUrls,
  buildIndexNowSkillUrls,
  isIndexNowEnabled,
  loadIndexNowSkillTarget,
  scheduleIndexNowSubmission,
} from '../src/lib/server/seo/indexnow';
import {
  buildGithubSkillR2Key,
  buildGithubSkillR2Keys,
  buildGithubSkillR2Prefix,
} from '../src/lib/skill-path';
import { canonicalizeCategorySlug } from './shared/classification/categories';
import {
  normalizeSkillTier,
  persistSkillClassification,
  resolveDeterministicClassification,
  runStatementsBatchedOrSequential,
} from './shared/classification/deterministic';
import {
  GithubLicenseReader,
  getOrBuildRepositoryTreeIndex,
  type RepositoryTreeIndex,
} from './shared/github-license';
import { GITHUB_LICENSE_GRANT_SQL, nextLicenseCheck, type LicenseAssessment } from '../src/lib/server/skill/license';
import {
  assessSkillQuality,
  QUALITY_MAX_CONTENT_CHARS,
  type SkillQualityAssessment,
} from '../src/lib/server/skill/quality';
import {
  isGitHubPublicFallbackEnabled,
  PublicGitHubRepositoryReader,
  PublicRepositoryFileTooLargeError,
  type PublicGitHubRepositoryMetadata,
  type PublicRepositoryCaptureOptions,
  type PublicRepositoryFile,
  type PublicRepositorySnapshot,
} from '../src/lib/server/github-client/public-web';

const log = createLogger('Indexing');

type IndexingEnv = WorkerEnv & { ownerAuth?: OwnerRefreshAuth };

function getIndexingAuth(env: IndexingEnv) {
  return env.ownerAuth?.options ?? getGitHubRequestAuthFromEnv(env);
}

function getIndexingStateStore(env: IndexingEnv): KVNamespace {
  return env.KV;
}

// ============================================
// Configuration Constants
// ============================================

const MAX_FILES = 50;              // 最大文件数
const MAX_FILE_SIZE = 512 * 1024;  // 单文件最大 512KB
const MAX_TOTAL_SIZE = 5 * 1024 * 1024; // 总大小最大 5MB
const R2_CACHE_CONCURRENCY = 6;
const MAX_DISCOVERED_SKILLS_PER_REPO = 100;
const INDEXING_PROCESSED_TTL_SECONDS = 30 * 24 * 60 * 60;
const INDEXING_PENDING_TTL_SECONDS = 6 * 60 * 60;
const DEFAULT_INDEXING_REST_RESERVE = 500;
// A new skill can require repo + commit + tree + history requests and up to
// MAX_FILES blob reads. Keep admission conservative so one dense repository
// cannot consume the reserve that protects submit and other interactive paths.
const DEFAULT_INDEXING_ESTIMATED_REQUESTS_PER_MESSAGE = 60;
const DEFAULT_INDEXING_RATE_LIMIT_MAX_AGE_SECONDS = 10 * 60;
const DEFAULT_INDEXING_RETRY_DELAY_SECONDS = 60;
const MAX_QUEUE_RETRY_DELAY_SECONDS = 12 * 60 * 60;
const MAX_INDEXING_RATE_LIMIT_DEFERRALS = 12;
const NON_USER_SUBMITTERS = new Set(['anonymous_cli', 'security-analysis-backfill', 'trending-content-refresh']);

interface UserSubmissionContext {
  userId: string;
  submittedAt: number;
}

export function getUserSubmissionContext(message: IndexingMessage): UserSubmissionContext | null {
  const explicitUserId = message.submissionUserId?.trim();
  const legacySubmitter = message.submittedBy?.trim();
  const userId = explicitUserId || (
    legacySubmitter
    && !legacySubmitter.startsWith('org:')
    && !NON_USER_SUBMITTERS.has(legacySubmitter)
      ? legacySubmitter
      : null
  );
  const submittedAt = message.submittedAt ? Date.parse(message.submittedAt) : Number.NaN;

  if (!userId || !Number.isFinite(submittedAt)) {
    return null;
  }

  return { userId, submittedAt };
}

export async function recordPersistedUserSubmission(
  db: IndexingEnv['DB'],
  message: IndexingMessage,
  skillId: string
): Promise<void> {
  const submission = getUserSubmissionContext(message);
  if (!submission) return;

  // indexed_at stores skills.created_at (the time the skill was first
  // persisted), not the time this submission row was written.
  await db.prepare(`
    INSERT OR IGNORE INTO skill_submissions (user_id, skill_id, submitted_at, indexed_at)
    SELECT ?, s.id, ?, s.created_at
    FROM skills s
    WHERE s.id = ?
      AND s.created_at >= ?
      AND EXISTS (SELECT 1 FROM user WHERE id = ?)
    LIMIT 1
  `)
    .bind(
      submission.userId,
      submission.submittedAt,
      skillId,
      submission.submittedAt,
      submission.userId
    )
    .run();
}

async function recordPersistedUserSubmissionForSource(
  db: IndexingEnv['DB'],
  message: IndexingMessage,
  owner: string,
  repo: string,
  skillPath: string | null
): Promise<void> {
  const submission = getUserSubmissionContext(message);
  if (!submission) return;

  await db.prepare(`
    INSERT OR IGNORE INTO skill_submissions (user_id, skill_id, submitted_at, indexed_at)
    SELECT ?, s.id, ?, s.created_at
    FROM skills s
    WHERE s.repo_owner = ?
      AND s.repo_name = ?
      AND COALESCE(s.skill_path, '') = ?
      AND s.created_at >= ?
      AND EXISTS (SELECT 1 FROM user WHERE id = ?)
    LIMIT 1
  `)
    .bind(
      submission.userId,
      submission.submittedAt,
      owner,
      repo,
      skillPath || '',
      submission.submittedAt,
      submission.userId
    )
    .run();
}

async function invalidatePublicDiscoveryCaches(reason: string): Promise<void> {
  try {
    await Promise.all(
      PUBLIC_DISCOVERY_PAGE_INVALIDATION_KEYS.map((cacheKey) => invalidateCache(cacheKey))
    );
  } catch (error) {
    log.error(`Failed to invalidate public discovery caches after ${reason}`, error);
  }
}

async function loadSkillSlugById(db: IndexingEnv['DB'], skillId: string): Promise<string | null> {
  const row = await db.prepare('SELECT slug FROM skills WHERE id = ? LIMIT 1')
    .bind(skillId)
    .first<{ slug: string }>();
  return row?.slug || null;
}

async function invalidateSkillCaches(
  skillId: string,
  slug: string | null,
  env: IndexingEnv,
  owner: string,
  repo: string,
  reusedVersion: { updatedAt: number; paths: string[] } | null
): Promise<void> {
  const resolvedSlug = slug || await loadSkillSlugById(env.DB, skillId);
  if (!resolvedSlug) {
    return;
  }

  try {
    const cacheKeys = new Set<string>([
      getRegistryRepoCacheKey(owner, repo),
      ...getRegistrySkillCacheInvalidationKeys(resolvedSlug),
      ...getSkillDetailCacheKeys(resolvedSlug),
      getSkillFilesCacheKey(resolvedSlug),
      `api:skill-files:${resolvedSlug}`,
      `skill:${skillId}`,
      getSkillSourceCacheKey(resolvedSlug),
      ...getSkillPageCacheInvalidationKeys(resolvedSlug),
    ]);

    // A resource-only update or a forced repair can reuse the SKILL.md timestamp.
    // Other updates rotate these keys through the source metadata above.
    if (reusedVersion) {
      cacheKeys.add(getPublicSkillDownloadCacheKey(resolvedSlug, reusedVersion.updatedAt));
      for (const path of reusedVersion.paths) {
        cacheKeys.add(getPublicSkillFileCacheKey(resolvedSlug, path, reusedVersion.updatedAt));
      }
    }

    await Promise.all([...cacheKeys].map((cacheKey) => invalidateCache(cacheKey)));
  } catch (error) {
    log.error(`Failed to invalidate skill caches after GitHub content update for ${resolvedSlug}`, error);
  }
}

// ============================================
// YAML Frontmatter Parsing
// ============================================

interface SkillFrontmatter {
  name?: string;
  description?: string;
  category?: string;           // Single category slug
  categories?: string;         // Comma-separated category slugs
  keywords?: string;           // Alias for tags
  metadata?: {
    tags?: string; // comma-separated string
    category?: string;         // Also check nested
    categories?: string;
  };
}

interface ParsedSkillMd {
  frontmatter: SkillFrontmatter | null;
  body: string;
}

interface ResolvedSkillMetadata {
  name: string;
  description: string | null;
}

interface IndexingBatchContext {
  startedAt: number;
  licenseReaders: Map<string, GithubLicenseReader>;
  repoInfoByRepo: Map<string, Promise<GitHubRepo | null>>;
  syncedRepoMetrics: Map<string, Promise<void>>;
  latestCommitByRepoRef: Map<string, Promise<{ sha: string; branch: string } | null>>;
  repositoryTreeByRepoRef: Map<string, Promise<RepositoryTreeData>>;
  repositoryTreeIndexByRepoRef: Map<string, RepositoryTreeIndex>;
  repoMessageCounts: Map<string, number>;
  skillCommitDatesByPath: Map<string, Promise<{ lastCommitAt: number | null; firstCommitAt: number | null }>>;
  publicRepositoryReaders: Map<string, PublicGitHubRepositoryReader>;
  indexNowUrls: Set<string>;
  affectedCategorySlugs: Set<string>;
  pendingDiscoveryInvalidation: boolean;
  newSkillsBySource: Map<string, number>;
  waitUntil?: (promise: Promise<unknown>) => void;
}

interface IndexingRateLimitConfig {
  restReserve: number;
  estimatedRequestsPerMessage: number;
  maxAgeMs: number;
}

interface IndexingRateLimitAdmission {
  allowed: boolean;
  status: GitHubRateLimitReservationStatus | 'error';
  remaining: number | null;
  required: number | null;
  resetAtEpochSec: number | null;
  retryAtEpochSec: number | null;
}

function parseNonNegativeInt(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return fallback;
  return Math.floor(value);
}

function getIndexingRateLimitConfig(env: IndexingEnv): IndexingRateLimitConfig {
  return {
    restReserve: parseNonNegativeInt(
      env.GITHUB_INDEXING_REST_RESERVE,
      DEFAULT_INDEXING_REST_RESERVE
    ),
    estimatedRequestsPerMessage: Math.max(1, parseNonNegativeInt(
      env.GITHUB_INDEXING_ESTIMATED_REQUESTS_PER_MESSAGE,
      DEFAULT_INDEXING_ESTIMATED_REQUESTS_PER_MESSAGE
    )),
    maxAgeMs: Math.max(60, parseNonNegativeInt(
      env.GITHUB_INDEXING_RATE_LIMIT_MAX_AGE_SECONDS,
      DEFAULT_INDEXING_RATE_LIMIT_MAX_AGE_SECONDS
    )) * 1000,
  };
}

export function computeIndexingRateLimitAdmission(
  snapshot: GitHubRateLimitSnapshot | null,
  messageCount: number,
  config: Pick<IndexingRateLimitConfig, 'restReserve' | 'estimatedRequestsPerMessage'>
): IndexingRateLimitAdmission {
  if (!snapshot) {
    return {
      allowed: false,
      status: 'unavailable',
      remaining: null,
      required: null,
      resetAtEpochSec: null,
      retryAtEpochSec: null,
    };
  }

  const tokenCount = Math.max(1, snapshot.tokenCount ?? snapshot.knownTokenCount ?? 1);
  const required = (config.restReserve * tokenCount)
    + (Math.max(0, messageCount) * config.estimatedRequestsPerMessage);

  return {
    allowed: snapshot.remaining >= required,
    status: snapshot.remaining >= required ? 'allowed' : 'insufficient',
    remaining: snapshot.remaining,
    required,
    resetAtEpochSec: snapshot.resetAtEpochSec,
    retryAtEpochSec: snapshot.resetAtEpochSec,
  };
}

async function reserveIndexingRateLimitBudget(
  env: IndexingEnv,
  messageCount: number,
): Promise<IndexingRateLimitAdmission> {
  const config = getIndexingRateLimitConfig(env);
  const candidates = await resolveGitHubTokenCandidates(getGitHubTokenInputFromEnv(env));
  if (candidates.length === 0) {
    return computeIndexingRateLimitAdmission(null, messageCount, config);
  }

  const rateLimitKV = getGitHubRateLimitKVFromEnv(env);
  const reservationOptions = {
    namespace: env.STATE_DO,
    tokenIds: candidates.map((candidate) => candidate.id),
    requestCost: Math.max(0, messageCount) * config.estimatedRequestsPerMessage,
    reservePerToken: config.restReserve,
    maxAgeMs: config.maxAgeMs,
  };
  let reservation = await reserveSharedGitHubRateLimitBudget('rest', reservationOptions);

  if (reservation.status === 'missing' || reservation.status === 'stale') {
    for (const candidate of candidates) {
      try {
        const response = await getRateLimit({
          token: candidate.value,
          userAgent: 'SkillsCat-Indexing-Worker/1.0',
          rateLimitKV,
          rateLimitWritePolicy: 'always',
        });
        if (!response.ok) {
          log.warn(`Failed to refresh GitHub rate limit for token ${candidate.id}: ${response.status}`);
        }
      } catch (error) {
        log.warn(`Failed to refresh GitHub rate limit for token ${candidate.id}`, error);
      }
    }

    reservation = await reserveSharedGitHubRateLimitBudget('rest', reservationOptions);
  }

  return reservation;
}

function getQueueRetryDelaySeconds(
  retryAtEpochSec: number | null,
  priorDeferrals: number = 0
): number {
  const nowEpochSec = Math.floor(Date.now() / 1000);
  const normalizedDeferrals = Number.isFinite(priorDeferrals)
    ? Math.max(0, Math.floor(priorDeferrals))
    : 0;
  const fallbackDelay = DEFAULT_INDEXING_RETRY_DELAY_SECONDS
    * (2 ** Math.min(9, normalizedDeferrals));
  const targetDelay = retryAtEpochSec
    ? Math.max(DEFAULT_INDEXING_RETRY_DELAY_SECONDS, retryAtEpochSec - nowEpochSec)
    : fallbackDelay;
  const jitterBytes = new Uint32Array(1);
  crypto.getRandomValues(jitterBytes);
  const jitter = jitterBytes[0] % 30;
  return Math.min(MAX_QUEUE_RETRY_DELAY_SECONDS, targetDelay + jitter);
}

async function deferIndexingMessagesForBudget(
  messages: Message<IndexingMessage>[],
  env: IndexingEnv,
  retryAtEpochSec: number | null
): Promise<number> {
  const replayable: Array<{
    message: Message<IndexingMessage>;
    delaySeconds: number;
    nextDeferral: number;
  }> = [];
  const queueRetries: Array<{
    message: Message<IndexingMessage>;
    delaySeconds: number;
  }> = [];
  let maxDelaySeconds = DEFAULT_INDEXING_RETRY_DELAY_SECONDS;

  for (const message of messages) {
    const rawDeferrals = message.body.rateLimitDeferrals ?? 0;
    const priorDeferrals = Number.isFinite(rawDeferrals)
      ? Math.max(0, Math.floor(rawDeferrals))
      : 0;
    const delaySeconds = getQueueRetryDelaySeconds(retryAtEpochSec, priorDeferrals);
    maxDelaySeconds = Math.max(maxDelaySeconds, delaySeconds);

    if (priorDeferrals >= MAX_INDEXING_RATE_LIMIT_DEFERRALS) {
      queueRetries.push({ message, delaySeconds });
      continue;
    }

    replayable.push({
      message,
      delaySeconds,
      nextDeferral: priorDeferrals + 1,
    });
  }

  if (replayable.length > 0) {
    try {
      await env.INDEXING_QUEUE.sendBatch(replayable.map((entry) => ({
        body: {
          ...entry.message.body,
          rateLimitDeferrals: entry.nextDeferral,
        },
        delaySeconds: entry.delaySeconds,
      })));
      for (const { message } of replayable) {
        message.ack();
      }
    } catch (error) {
      log.error('Failed to requeue indexing messages after budget deferral', error);
      for (const { message, delaySeconds } of replayable) {
        message.retry({ delaySeconds });
      }
    }
  }

  // Self-requeueing resets Queue attempts. Once the bounded preservation
  // window is exhausted, use native retries so max_retries and the DLQ apply.
  for (const { message, delaySeconds } of queueRetries) {
    message.retry({ delaySeconds });
  }

  return maxDelaySeconds;
}

interface RepositoryTreeData extends GitHubTreeResponse {
  publicSnapshot?: PublicRepositorySnapshot;
}

function createIndexingBatchContext(): IndexingBatchContext {
  return {
    startedAt: Date.now(),
    licenseReaders: new Map(),
    repoInfoByRepo: new Map(),
    syncedRepoMetrics: new Map(),
    latestCommitByRepoRef: new Map(),
    repositoryTreeByRepoRef: new Map(),
    repositoryTreeIndexByRepoRef: new Map(),
    repoMessageCounts: new Map(),
    skillCommitDatesByPath: new Map(),
    publicRepositoryReaders: new Map(),
    indexNowUrls: new Set(),
    affectedCategorySlugs: new Set(),
    pendingDiscoveryInvalidation: false,
    newSkillsBySource: new Map(),
  };
}

function getRepoCacheKey(owner: string, repo: string): string {
  return `${owner.toLowerCase()}/${repo.toLowerCase()}`;
}

function getRepoRefCacheKey(owner: string, repo: string, ref: string): string {
  return `${getRepoCacheKey(owner, repo)}#${ref.toLowerCase()}`;
}

function getSkillCommitDatesCacheKey(owner: string, repo: string, skillMdPath: string): string {
  return `${getRepoCacheKey(owner, repo)}:${skillMdPath.toLowerCase()}`;
}

function getPublicRepositoryReader(
  owner: string,
  repo: string,
  env: IndexingEnv,
  batchContext: IndexingBatchContext,
  expectedHeadSha?: string
): PublicGitHubRepositoryReader | undefined {
  if (env.ownerAuth || !isGitHubPublicFallbackEnabled(env.GITHUB_HTML_INDEXING_FALLBACK_ENABLED)) {
    return undefined;
  }
  if (expectedHeadSha && !/^[a-f0-9]{40,64}$/i.test(expectedHeadSha)) {
    return undefined;
  }

  const key = `${getRepoCacheKey(owner, repo)}@${expectedHeadSha?.toLowerCase() || 'head'}`;
  const existing = batchContext.publicRepositoryReaders.get(key);
  if (existing) return existing;

  const reader = new PublicGitHubRepositoryReader(owner, repo, {
    expectedHeadSha,
    waitUntil: batchContext.waitUntil,
  });
  batchContext.publicRepositoryReaders.set(key, reader);
  return reader;
}

function publicRepoToGitHubRepo(metadata: PublicGitHubRepositoryMetadata): GitHubRepo {
  return {
    id: metadata.id,
    name: metadata.name,
    full_name: `${metadata.ownerLogin}/${metadata.name}`,
    owner: {
      login: metadata.ownerLogin,
      id: metadata.ownerId,
      avatar_url: metadata.ownerAvatarUrl,
      type: metadata.ownerType,
    },
    html_url: metadata.htmlUrl,
    description: metadata.description,
    fork: metadata.isFork,
    created_at: metadata.createdAt,
    // The public HTML payload carries no pushed/updated timestamps. Keep
    // them null instead of fabricating createdAt: the fallback simply has
    // no real value here, and a fabricated one would risk misleading any
    // future reader (GitHubRepo.pushed_at is currently write-only —
    // trending/resurrection consume GraphQL pushedAt instead).
    updated_at: null,
    pushed_at: null,
    homepage: null,
    stargazers_count: metadata.stars,
    watchers_count: metadata.stars,
    forks_count: metadata.forks,
    language: null,
    license: null,
    topics: metadata.topics,
    default_branch: metadata.defaultBranch,
  };
}

function publicCaptureOptions(basePath: string | null): PublicRepositoryCaptureOptions {
  return {
    basePath,
    maxFiles: MAX_FILES,
    maxFileBytes: MAX_FILE_SIZE,
    maxTotalBytes: MAX_TOTAL_SIZE,
  };
}

function getOrCreateBatchPromise<T>(
  cache: Map<string, Promise<T>>,
  key: string,
  loader: () => Promise<T>
): Promise<T> {
  const existing = cache.get(key);
  if (existing) {
    return existing;
  }

  const pending = loader().catch((error) => {
    cache.delete(key);
    throw error;
  });
  cache.set(key, pending);
  return pending;
}

function getLineIndent(line: string): number {
  let indent = 0;
  while (indent < line.length) {
    const ch = line.charCodeAt(indent);
    if (ch !== 32 /* ' ' */ && ch !== 9 /* '\t' */ && ch !== 13 /* '\r' */) break;
    indent++;
  }
  return indent;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const PRECOMPILED_YAML_KEY_PATTERNS = new Map<string, RegExp>();

function getYamlKeyPattern(key: string): RegExp {
  let pattern = PRECOMPILED_YAML_KEY_PATTERNS.get(key);
  if (!pattern) {
    pattern = new RegExp(`^(\\s*)${escapeRegExp(key)}:\\s*(.*)$`);
    PRECOMPILED_YAML_KEY_PATTERNS.set(key, pattern);
  }
  return pattern;
}

for (const yamlKey of ['name', 'description', 'category', 'categories', 'keywords', 'tags', 'metadata']) {
  getYamlKeyPattern(yamlKey);
}

const YAML_LIST_ITEM_PATTERN = /^[-*]\s+(.+)$/;
const YAML_DESCRIPTION_BLOCK_SCALAR_PATTERN = /^([|>][-+]?)\s*$/;
const YAML_NAME_LINE_PATTERN = /^name:\s*(.+)$/m;
const YAML_DESC_LINE_PATTERN = /^description:\s*(.+)$/m;

function extractYamlFieldFromLines(
  lines: string[],
  key: string,
  startIndex: number,
  endIndex: number,
  minIndent: number,
  maxIndent: number | null
): string | null {
  const keyPattern = getYamlKeyPattern(key);

  for (let i = startIndex; i < endIndex; i++) {
    const match = lines[i].match(keyPattern);
    if (!match) continue;

    const indent = match[1].length;
    if (indent < minIndent) continue;
    if (maxIndent !== null && indent > maxIndent) continue;

    const inlineValue = match[2].trim();
    if (inlineValue.length > 0) {
      return inlineValue;
    }

    const values: string[] = [];
    for (let j = i + 1; j < endIndex; j++) {
      const nextLine = lines[j];
      if (nextLine.trim() === '') continue;

      const nextIndent = getLineIndent(nextLine);
      if (nextIndent <= indent) break;

      const trimmed = nextLine.trim();
      const listMatch = trimmed.match(YAML_LIST_ITEM_PATTERN);
      values.push((listMatch ? listMatch[1] : trimmed).trim());
    }

    return values.length > 0 ? values.join(',') : null;
  }

  return null;
}

function extractYamlRootFieldFromLines(lines: string[], key: string): string | null {
  return extractYamlFieldFromLines(lines, key, 0, lines.length, 0, 0);
}

function extractYamlNestedFieldFromLines(lines: string[], parentKey: string, key: string): string | null {
  const parentPattern = getYamlKeyPattern(parentKey);

  for (let i = 0; i < lines.length; i++) {
    const parentMatch = lines[i].match(parentPattern);
    if (!parentMatch) continue;

    const parentIndent = parentMatch[1].length;
    let endIndex = lines.length;

    for (let j = i + 1; j < lines.length; j++) {
      if (lines[j].trim() === '') continue;
      if (getLineIndent(lines[j]) <= parentIndent) {
        endIndex = j;
        break;
      }
    }

    const value = extractYamlFieldFromLines(
      lines,
      key,
      i + 1,
      endIndex,
      parentIndent + 1,
      null
    );
    if (value) return value;
  }

  return null;
}

function trimWrappingPairs(value: string): string {
  let output = value.trim();
  let changed = true;

  while (changed && output.length > 1) {
    changed = false;

    if (
      (output.startsWith('"') && output.endsWith('"'))
      || (output.startsWith("'") && output.endsWith("'"))
      || (output.startsWith('`') && output.endsWith('`'))
    ) {
      output = output.slice(1, -1).trim();
      changed = true;
      continue;
    }

    const first = output[0];
    const last = output[output.length - 1];
    if (
      (first === '[' && last === ']')
      || (first === '(' && last === ')')
      || (first === '{' && last === '}')
    ) {
      output = output.slice(1, -1).trim();
      changed = true;
    }
  }

  return output;
}

function normalizeTag(rawTag: string): string {
  let tag = trimWrappingPairs(rawTag);
  if (!tag) return '';

  // Support YAML list style tokens that leak into inline parsing (e.g. "- persona")
  tag = tag.replace(/^[-*]\s+/, '');
  tag = tag
    .replace(/^[\[\(\{]+/, '')
    .replace(/[\]\)\}]+$/, '')
    .replace(/^['"`]+/, '')
    .replace(/['"`]+$/, '');
  tag = trimWrappingPairs(tag);

  tag = tag
    .replace(/^[,;:]+/, '')
    .replace(/[,;:]+$/, '')
    .trim();

  return tag ? tag.toLowerCase() : '';
}

function normalizeTags(tagsString: string): string[] {
  const tags = trimWrappingPairs(tagsString.replace(/\r\n/g, '\n').trim())
    .split(/[,\n;，]/)
    .map((tag) => normalizeTag(tag))
    .filter(Boolean);

  return [...new Set(tags)];
}

/**
 * Parse YAML multi-line block scalar (| or >) and format for display
 * Joins all lines with spaces and removes extra whitespace
 */
function parseYamlBlockScalarFromLines(lines: string[], key: string): string | null {
  const keyPattern = getYamlKeyPattern(key);
  let blockStartLine = -1;

  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(keyPattern);
    if (!match || match[1].length !== 0) continue;
    if (YAML_DESCRIPTION_BLOCK_SCALAR_PATTERN.test(match[2])) {
      blockStartLine = i + 1;
    }
    break;
  }

  if (blockStartLine === -1) return null;

  const contentLines: string[] = [];
  let baseIndent: number | null = null;

  for (let i = blockStartLine; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === '') {
      if (baseIndent !== null) {
        contentLines.push('');
      }
      continue;
    }

    const indent = getLineIndent(line);

    if (baseIndent === null) {
      if (indent === 0) break;
      baseIndent = indent;
      contentLines.push(line.slice(baseIndent));
      continue;
    }

    if (indent < baseIndent) break;

    contentLines.push(line.slice(baseIndent));
  }

  if (contentLines.length === 0) return null;

  return contentLines
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function splitSkillFrontmatterDocument(content: string): { yamlContent: string; body: string } | null {
  if (!content.startsWith('---\n')) {
    return null;
  }

  let searchFrom = 4;
  while (searchFrom <= content.length) {
    const fenceIdx = content.indexOf('\n---', searchFrom);
    if (fenceIdx === -1) {
      return null;
    }
    const afterFence = fenceIdx + 4;
    if (afterFence === content.length) {
      return {
        yamlContent: content.slice(4, fenceIdx),
        body: '',
      };
    }
    if (content.charCodeAt(afterFence) === 10 /* '\n' */) {
      return {
        yamlContent: content.slice(4, fenceIdx),
        body: content.slice(afterFence + 1),
      };
    }
    searchFrom = fenceIdx + 1;
  }

  return null;
}

/**
 * Parse YAML frontmatter from SKILL.md content
 * Supports format:
 * ---
 * name: skill-name
 * description: Skill description
 * category: git
 * categories: git, automation
 * keywords: tag1, tag2
 * metadata:
 *   tags: tag1, tag2, tag3
 *   category: git
 *   categories: git, automation
 * ---
 */
export function parseSkillFrontmatter(content: string): ParsedSkillMd {
  const splitDoc = splitSkillFrontmatterDocument(content);
  if (!splitDoc) {
    return { frontmatter: null, body: content };
  }

  const { yamlContent, body } = splitDoc;
  const lines = yamlContent.split('\n');
  const frontmatter: SkillFrontmatter = {};

  // Parse name
  const nameMatch = yamlContent.match(YAML_NAME_LINE_PATTERN);
  if (nameMatch) frontmatter.name = stripYamlInlineComment(nameMatch[1]);

  // Parse description (supports multi-line block scalars)
  const blockDesc = parseYamlBlockScalarFromLines(lines, 'description');
  if (blockDesc) {
    frontmatter.description = blockDesc;
  } else {
    const descMatch = yamlContent.match(YAML_DESC_LINE_PATTERN);
    if (descMatch) frontmatter.description = descMatch[1].trim();
  }

  // Parse category (single, root level)
  const categoryValue = extractYamlRootFieldFromLines(lines, 'category');
  if (categoryValue) frontmatter.category = stripYamlInlineComment(categoryValue.trim());

  // Parse categories (multiple, root level)
  const categoriesValue = extractYamlRootFieldFromLines(lines, 'categories');
  if (categoriesValue) frontmatter.categories = stripYamlInlineComment(categoriesValue.trim());

  // Parse keywords (alias for tags, root level; supports inline and list formats)
  const keywordsValue = extractYamlRootFieldFromLines(lines, 'keywords');
  if (keywordsValue) frontmatter.keywords = keywordsValue.trim();

  // Parse tags (prefer metadata.tags, fallback to root tags)
  const metadataTags = extractYamlNestedFieldFromLines(lines, 'metadata', 'tags');
  const rootTags = metadataTags ? null : extractYamlRootFieldFromLines(lines, 'tags');
  const tagsValue = metadataTags || rootTags;
  if (tagsValue) {
    frontmatter.metadata = frontmatter.metadata || {};
    frontmatter.metadata.tags = tagsValue.trim();
  }

  // Parse metadata.category (nested)
  if (!frontmatter.category) {
    const metadataCategoryValue = extractYamlNestedFieldFromLines(lines, 'metadata', 'category');
    if (metadataCategoryValue) {
      frontmatter.metadata = frontmatter.metadata || {};
      frontmatter.metadata.category = stripYamlInlineComment(metadataCategoryValue.trim());
    }
  }

  // Parse metadata.categories (nested)
  if (!frontmatter.categories) {
    const metadataCategoriesValue = extractYamlNestedFieldFromLines(lines, 'metadata', 'categories');
    if (metadataCategoriesValue) {
      frontmatter.metadata = frontmatter.metadata || {};
      frontmatter.metadata.categories = stripYamlInlineComment(metadataCategoriesValue.trim());
    }
  }

  return { frontmatter, body };
}

export function resolveSkillMetadata(
  repo: Pick<GitHubRepo, 'name' | 'description'>,
  parsedSkillMd: ParsedSkillMd
): ResolvedSkillMetadata {
  let name = parsedSkillMd.frontmatter?.name
    ? normalizeExtractedSkillTitle(parsedSkillMd.frontmatter.name)
    : repo.name;
  let description = parsedSkillMd.frontmatter?.description || repo.description || null;

  if (!parsedSkillMd.frontmatter?.name) {
    const titleMatch = parsedSkillMd.body.match(/^#\s+(.+)$/m);
    if (titleMatch) {
      name = normalizeExtractedSkillTitle(titleMatch[1]);
    }
  }

  if (!parsedSkillMd.frontmatter?.description) {
    const descMatch = parsedSkillMd.body.match(/^#.+\n+(.+?)(?:\n\n|\n#|$)/s);
    if (descMatch) {
      description = descMatch[1].trim().slice(0, 500);
    }
  }

  return { name, description };
}

// ============================================
// Commit SHA & Directory Indexing Functions
// ============================================

/**
 * Get the latest commit SHA from GitHub repository
 */
export async function getLatestCommitSha(
  owner: string,
  name: string,
  env: IndexingEnv,
  defaultBranch?: string,
  publicReader?: PublicGitHubRepositoryReader
): Promise<{ sha: string; branch: string } | null> {
  const branch = defaultBranch || 'main';
  let apiError: unknown = null;

  try {
    const commitUrl = `https://api.github.com/repos/${owner}/${name}/commits/${encodeURIComponent(branch)}`;
    const commitInfo = await githubFetch<{ sha: string }>(commitUrl, {
      ...getIndexingAuth(env),
      apiVersion: env.GITHUB_API_VERSION,
      userAgent: 'SkillsCat-Indexing-Worker/1.0',
    });

    if (commitInfo?.sha) return { sha: commitInfo.sha, branch };
  } catch (error) {
    if (!publicReader) throw error;
    apiError = error;
    log.warn(`Latest commit API unavailable for ${owner}/${name}; using public repository HTML metadata`, error);
  }

  if (!publicReader) return null;
  let metadata: PublicGitHubRepositoryMetadata | null;
  try {
    metadata = await publicReader.getMetadata();
  } catch (error) {
    log.warn(`Public latest commit fallback failed for ${owner}/${name}`, error);
    if (apiError) throw error;
    return null;
  }
  if (metadata) {
    return { sha: metadata.headSha, branch: metadata.defaultBranch };
  }
  if (apiError) throw apiError;
  return null;
}

/**
 * Only carry the page number across pagination, never the authority or repository.
 */
function extractLastLinkUrl(linkHeader: string | null, commitsUrl: string): string | null {
  if (!linkHeader) return null;

  for (const part of linkHeader.split(',')) {
    const match = part.match(/<([^>]+)>;\s*rel="last"/);
    if (match?.[1]) {
      if (!URL.canParse(match[1])) continue;
      const page = new URL(match[1]).searchParams.get('page');
      if (page && /^[1-9]\d{0,8}$/.test(page)) return `${commitsUrl}&page=${page}`;
    }
  }

  return null;
}

/**
 * GitHub's commit payload exposes both authored time and committed time.
 * For canonical/original skill comparison we care about when the SKILL.md
 * content first came into existence, so we prefer author.date there.
 * For activity freshness we keep using committer.date.
 */
interface GitHubPathCommit {
  sha?: string;
  commit?: {
    author?: {
      date?: string | null;
    } | null;
    committer?: {
      date?: string | null;
    } | null;
  } | null;
}

function parseGitHubCommitDate(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function getGitHubPathCommitCreatedAt(commit: GitHubPathCommit | null | undefined): number | null {
  return parseGitHubCommitDate(commit?.commit?.author?.date)
    ?? parseGitHubCommitDate(commit?.commit?.committer?.date);
}

function getGitHubPathCommitUpdatedAt(commit: GitHubPathCommit | null | undefined): number | null {
  return parseGitHubCommitDate(commit?.commit?.committer?.date)
    ?? parseGitHubCommitDate(commit?.commit?.author?.date);
}

/**
 * Get the newest activity time and the earliest authored time for SKILL.md.
 */
export async function getSkillCommitDates(
  owner: string,
  name: string,
  skillMdPath: string,
  commitSha: string,
  env: IndexingEnv,
  publicReader?: PublicGitHubRepositoryReader,
  options?: { skipFirstCommit?: boolean }
): Promise<{ lastCommitAt: number | null; firstCommitAt: number | null }> {
  const commitsUrl = `https://api.github.com/repos/${owner}/${name}/commits?sha=${encodeURIComponent(commitSha)}&per_page=1&path=${encodeURIComponent(skillMdPath)}`;
  let newestResponse: Response;
  try {
    newestResponse = await githubRequest(commitsUrl, {
      ...getIndexingAuth(env),
      apiVersion: env.GITHUB_API_VERSION,
      userAgent: 'SkillsCat-Indexing-Worker/1.0',
    });
  } catch (error) {
    if (!publicReader) throw error;
    const lastCommitAt = await publicReader.getLatestCommitAt(skillMdPath);
    return { lastCommitAt, firstCommitAt: null };
  }

  if (newestResponse.status === 404) {
    log.log(`No commits found for path: ${skillMdPath}`);
    return { lastCommitAt: null, firstCommitAt: null };
  }

  if (!newestResponse.ok) {
    if (publicReader && (newestResponse.status === 401 || newestResponse.status === 403 || newestResponse.status === 429 || newestResponse.status >= 500)) {
      const lastCommitAt = await publicReader.getLatestCommitAt(skillMdPath);
      return { lastCommitAt, firstCommitAt: null };
    }
    throw new Error(`Failed to fetch commit history for ${owner}/${name}/${skillMdPath}: ${newestResponse.status}`);
  }

  const newestCommits = await newestResponse.json() as GitHubPathCommit[];

  if (!newestCommits || newestCommits.length === 0) {
    log.log(`No commits found for path: ${skillMdPath}`);
    return { lastCommitAt: null, firstCommitAt: null };
  }

  const lastCommitAt = getGitHubPathCommitUpdatedAt(newestCommits[0]);
  const graphqlFallback = newestResponse.headers.get('x-skillscat-github-fallback') === 'graphql';
  let firstCommitAt = graphqlFallback
    ? null
    : (getGitHubPathCommitCreatedAt(newestCommits[0]) ?? lastCommitAt);

  const lastPageUrl = options?.skipFirstCommit ? null : extractLastLinkUrl(newestResponse.headers.get('link'), commitsUrl);
  if (lastPageUrl) {
    const oldestResponse = await githubRequest(lastPageUrl, {
      ...getIndexingAuth(env),
      apiVersion: env.GITHUB_API_VERSION,
      userAgent: 'SkillsCat-Indexing-Worker/1.0',
    });

    if (oldestResponse.ok) {
      const oldestCommits = await oldestResponse.json() as GitHubPathCommit[];

      if (oldestCommits.length > 0) {
        firstCommitAt = getGitHubPathCommitCreatedAt(oldestCommits[oldestCommits.length - 1]) ?? firstCommitAt;
      }
    }
  }

  log.log(`Commit dates for ${skillMdPath}: first=${firstCommitAt}, last=${lastCommitAt}`);

  return { lastCommitAt, firstCommitAt };
}

function getSkillPathFromSkillMdPath(path: string): string | null {
  const normalizedPath = path.charCodeAt(0) === 47 /* '/' */ ? path.replace(/^\/+/, '') : path;
  const lastSlash = normalizedPath.lastIndexOf('/');
  if (lastSlash <= 0) return null;
  return normalizedPath.slice(0, lastSlash);
}

function normalizeSkillPath(path: string | null | undefined): string {
  if (!path) return '';
  if (path.charCodeAt(0) !== 47 /* '/' */ && path.charCodeAt(path.length - 1) !== 47 /* '/' */) {
    return path;
  }
  return path.replace(/^\/+|\/+$/g, '');
}

function getBatchRepositoryTreeIndex(
  treeData: GitHubTreeResponse,
  batchContext?: IndexingBatchContext,
  owner?: string,
  name?: string,
  commitSha?: string
): RepositoryTreeIndex {
  if (batchContext && owner && name && commitSha) {
    const key = getRepoRefCacheKey(owner, name, commitSha);
    let cached = batchContext.repositoryTreeIndexByRepoRef.get(key);
    if (!cached) {
      cached = getOrBuildRepositoryTreeIndex(treeData);
      batchContext.repositoryTreeIndexByRepoRef.set(key, cached);
    }
    return cached;
  }
  return getOrBuildRepositoryTreeIndex(treeData);
}

export function findSkillMdFilePathFromTree(
  treeData: GitHubTreeResponse,
  skillPath: string | null | undefined,
  treeIndex?: RepositoryTreeIndex
): string | undefined {
  const index = treeIndex ?? getOrBuildRepositoryTreeIndex(treeData);
  return index.skillMdByDir.get(normalizeSkillPath(skillPath))?.path;
}

export async function getRepositoryTree(
  owner: string,
  name: string,
  commitSha: string,
  env: IndexingEnv,
  publicReader?: PublicGitHubRepositoryReader,
  captureBasePath?: string | null
): Promise<RepositoryTreeData> {
  try {
    const treeUrl = `https://api.github.com/repos/${owner}/${name}/git/trees/${encodeURIComponent(commitSha)}?recursive=1`;
    const treeData = await githubFetch<GitHubTreeResponse>(treeUrl, {
      ...getIndexingAuth(env),
      apiVersion: env.GITHUB_API_VERSION,
      userAgent: 'SkillsCat-Indexing-Worker/1.0',
    });

    if (treeData) return treeData;
    throw new Error('Failed to fetch repository tree for skill path scan');
  } catch (error) {
    if (!publicReader) throw error;
    const snapshot = await publicReader.getSnapshot(
      captureBasePath === undefined ? undefined : publicCaptureOptions(captureBasePath ?? null)
    );
    return {
      sha: snapshot.metadata.headSha,
      tree: snapshot.entries.map((entry) => ({
        path: entry.path,
        type: entry.type,
        sha: entry.sha || '',
        mode: entry.type === 'tree' ? '040000' : '100644',
        ...(entry.size === undefined ? {} : { size: entry.size }),
      })),
      truncated: snapshot.truncated,
      publicSnapshot: snapshot,
    };
  }
}

async function getRepositoryTreeCached(
  owner: string,
  name: string,
  commitSha: string,
  env: IndexingEnv,
  batchContext: IndexingBatchContext,
  publicReader?: PublicGitHubRepositoryReader,
  captureBasePath?: string | null,
  requestedRepoKey?: string
): Promise<RepositoryTreeData> {
  // Share a single tree (and public ZIP download if fallback triggers) per
  // repo@commitSha across the entire batch. When multiple messages in the batch
  // target the same repository with different skillPaths, capture from the root
  // scope once so we never download & fflate-decompress a 20 MB ZIP N times.
  const canonicalKey = getRepoCacheKey(owner, name);
  const messageCount = Math.max(
    batchContext.repoMessageCounts.get(canonicalKey) ?? 0,
    requestedRepoKey ? (batchContext.repoMessageCounts.get(requestedRepoKey) ?? 0) : 0
  );
  const effectiveCaptureBasePath = messageCount > 1 ? null : captureBasePath;
  return getOrCreateBatchPromise(
    batchContext.repositoryTreeByRepoRef,
    getRepoRefCacheKey(owner, name, commitSha),
    () => getRepositoryTree(owner, name, commitSha, env, publicReader, effectiveCaptureBasePath)
  );
}

export function scanRepositorySkillPathsFromTree(
  treeData: GitHubTreeResponse,
  treeIndex?: RepositoryTreeIndex
): string[] {
  const index = treeIndex ?? getOrBuildRepositoryTreeIndex(treeData);
  if (index.discoveredSkillPaths.length <= MAX_DISCOVERED_SKILLS_PER_REPO) {
    return [...index.discoveredSkillPaths];
  }
  return index.discoveredSkillPaths.slice(0, MAX_DISCOVERED_SKILLS_PER_REPO);
}

async function scanRepositorySkillPaths(
  owner: string,
  name: string,
  commitSha: string,
  env: IndexingEnv,
  batchContext: IndexingBatchContext,
  publicReader?: PublicGitHubRepositoryReader,
  captureBasePath?: string | null,
  requestedRepoKey?: string
): Promise<string[]> {
  const treeData = await getRepositoryTreeCached(
    owner,
    name,
    commitSha,
    env,
    batchContext,
    publicReader,
    captureBasePath,
    requestedRepoKey
  );
  const treeIndex = getBatchRepositoryTreeIndex(treeData, batchContext, owner, name, commitSha);
  return scanRepositorySkillPathsFromTree(treeData, treeIndex);
}

/**
 * Get stored commit SHA from database
 */
export interface ExistingSkillSnapshot {
  inheritedLicenseSource?: string | null;
  tier?: string | null;
  id: string;
  slug: string;
  sourceType: string;
  visibility: string;
  repoOwner: string | null;
  repoName: string | null;
  skillPath: string | null;
  stars: number;
  commitSha: string | null;
  fileStructure: string | null;
  lastCommitAt: number | null;
  skillMdFirstCommitAt: number | null;
  repoCreatedAt: number | null;
  createdAt: number;
  indexedAt: number | null;
}

interface ExistingSourceState {
  id: string;
  visibleSkillId: string | null;
  currentSnapshotId: string | null;
  currentCommitSha: string | null;
  latestVersionId: string | null;
  latestVersionCommitSha: string | null;
  lineageRootSnapshotId: string | null;
  createdAt: number;
  updatedAt: number;
}

interface SkillSourceRecord {
  id: string;
  visibleSkillId: string | null;
  currentSnapshotId: string | null;
  currentCommitSha: string | null;
  latestVersionId: string | null;
  lineageRootSnapshotId: string | null;
  createdAt: number;
  updatedAt: number;
}

interface SnapshotCanonicalState {
  id: string;
  bundleExactFingerprint: string;
  bundleSemanticFingerprint: string | null;
  skillMdBlobSha: string | null;
  skillMdNormalizedSha256: string | null;
  canonicalSourceId: string | null;
  canonicalSkillId: string | null;
  canonicalSlug: string | null;
  canonicalRepoOwner: string | null;
  canonicalRepoName: string | null;
  canonicalSkillPath: string | null;
  canonicalVersionId: string | null;
  canonicalCommitSha: string | null;
  canonicalCommitAt: number | null;
  canonicalSourceLineageRootSnapshotId: string | null;
  canonicalSourceCurrentSnapshotId: string | null;
  canonicalSourceVisibleSkillId: string | null;
  candidateSkillId: string | null;
  candidateSlug: string | null;
  candidateRepoOwner: string | null;
  candidateRepoName: string | null;
  candidateSkillPath: string | null;
  candidateSourceType: string | null;
  candidateVisibility: string | null;
  candidateStars: number | null;
  candidateLastCommitAt: number | null;
  candidateSkillMdFirstCommitAt: number | null;
  candidateRepoCreatedAt: number | null;
  candidateCreatedAt: number | null;
  candidateIndexedAt: number | null;
}

interface SkillSnapshotRecord {
  id: string;
  bundleExactFingerprint: string;
  bundleSemanticFingerprint: string | null;
  skillMdBlobSha: string | null;
  skillMdNormalizedSha256: string | null;
  canonicalSourceId: string | null;
  canonicalSkillId: string | null;
  canonicalSlug: string | null;
  canonicalRepoOwner: string | null;
  canonicalRepoName: string | null;
  canonicalSkillPath: string | null;
  canonicalVersionId: string | null;
  canonicalCommitSha: string | null;
  canonicalCommitAt: number | null;
}

interface SkillVersionRecord {
  id: string;
  sourceId: string;
  snapshotId: string;
  previousVersionId: string | null;
  commitSha: string;
  relationType: string;
}

interface SkillOriginMetadata {
  originSkillId: string | null;
  originSlug: string | null;
  originRepoOwner: string | null;
  originRepoName: string | null;
  originSkillPath: string | null;
  originCommitSha: string | null;
  originRelationType: 'modified_from' | 'historical_copy_of' | 'canonical' | null;
}

interface SnapshotFingerprintInput {
  bundleExactFingerprint: string;
  bundleSemanticFingerprint: string;
  skillMdBlobSha: string | null;
  skillMdNormalizedSha256: string;
}

export async function getExistingSkillSnapshot(
  owner: string,
  name: string,
  skillPath: string | null,
  env: IndexingEnv,
  refresh?: IndexingMessage
): Promise<ExistingSkillSnapshot | null> {
  const normalizedPath = skillPath || '';

  const result = await env.DB.prepare(`
    SELECT
      id,
      slug,
      source_type AS sourceType,
      CASE WHEN license_status = 'redistributable' THEN license_source END AS inheritedLicenseSource,
      tier,
      visibility,
      repo_owner AS repoOwner,
      repo_name AS repoName,
      skill_path AS skillPath,
      stars,
      commit_sha AS commitSha,
      file_structure AS fileStructure,
      last_commit_at AS lastCommitAt,
      skill_md_first_commit_at AS skillMdFirstCommitAt,
      repo_created_at AS repoCreatedAt,
      created_at AS createdAt,
      indexed_at AS indexedAt
    FROM skills
    WHERE repo_owner = ? AND repo_name = ? AND COALESCE(skill_path, '') = ?
      ${refresh ? `AND ${REFRESH_TARGET_SQL}` : ''}
    LIMIT 1
  `)
    .bind(owner, name, normalizedPath, ...(refresh ? refreshTargetBindings(refresh) : []))
    .first<ExistingSkillSnapshot>();

  return result || null;
}

async function getExistingSourceState(
  owner: string,
  name: string,
  skillPath: string | null,
  env: IndexingEnv
): Promise<ExistingSourceState | null> {
  const normalizedPath = skillPath || '';

  return (await env.DB.prepare(`
    SELECT
      ss.id,
      ss.visible_skill_id AS visibleSkillId,
      ss.current_snapshot_id AS currentSnapshotId,
      ss.current_commit_sha AS currentCommitSha,
      ss.latest_version_id AS latestVersionId,
      lv.commit_sha AS latestVersionCommitSha,
      ss.lineage_root_snapshot_id AS lineageRootSnapshotId,
      ss.created_at AS createdAt,
      ss.updated_at AS updatedAt
    FROM skill_sources ss
    LEFT JOIN skill_versions lv ON lv.id = ss.latest_version_id
    WHERE ss.repo_owner = ?
      AND ss.repo_name = ?
      AND ss.skill_path = ?
    LIMIT 1
  `)
    .bind(owner, name, normalizedPath)
    .first<ExistingSourceState>()) || null;
}

export function getStoredSourceCommitSha(source: {
  currentCommitSha: string | null;
  latestVersionCommitSha?: string | null;
} | null): string | null {
  if (!source) return null;
  return source.currentCommitSha
    ?? ('latestVersionCommitSha' in source ? source.latestVersionCommitSha : null)
    ?? null;
}

async function loadSnapshotCanonicalState(
  db: D1Database,
  field: 'id' | 'bundle_exact_fingerprint',
  value: string
): Promise<SnapshotCanonicalState | null> {
  const fieldSql = field === 'id' ? 'ss.id' : 'ss.bundle_exact_fingerprint';

  return (await db.prepare(`
    SELECT
      ss.id,
      ss.bundle_exact_fingerprint AS bundleExactFingerprint,
      ss.bundle_semantic_fingerprint AS bundleSemanticFingerprint,
      ss.skill_md_blob_sha AS skillMdBlobSha,
      ss.skill_md_normalized_sha256 AS skillMdNormalizedSha256,
      ss.canonical_source_id AS canonicalSourceId,
      ss.canonical_skill_id AS canonicalSkillId,
      ss.canonical_slug AS canonicalSlug,
      ss.canonical_repo_owner AS canonicalRepoOwner,
      ss.canonical_repo_name AS canonicalRepoName,
      ss.canonical_skill_path AS canonicalSkillPath,
      ss.canonical_version_id AS canonicalVersionId,
      ss.canonical_commit_sha AS canonicalCommitSha,
      ss.canonical_commit_at AS canonicalCommitAt,
      cs.lineage_root_snapshot_id AS canonicalSourceLineageRootSnapshotId,
      cs.current_snapshot_id AS canonicalSourceCurrentSnapshotId,
      cs.visible_skill_id AS canonicalSourceVisibleSkillId,
      s.id AS candidateSkillId,
      s.slug AS candidateSlug,
      s.repo_owner AS candidateRepoOwner,
      s.repo_name AS candidateRepoName,
      s.skill_path AS candidateSkillPath,
      s.source_type AS candidateSourceType,
      s.visibility AS candidateVisibility,
      s.stars AS candidateStars,
      s.last_commit_at AS candidateLastCommitAt,
      s.skill_md_first_commit_at AS candidateSkillMdFirstCommitAt,
      s.repo_created_at AS candidateRepoCreatedAt,
      s.created_at AS candidateCreatedAt,
      s.indexed_at AS candidateIndexedAt
    FROM skill_snapshots ss
    LEFT JOIN skill_sources cs ON cs.id = ss.canonical_source_id
    LEFT JOIN skills s ON s.id = ss.canonical_skill_id
    WHERE ${fieldSql} = ?
    LIMIT 1
  `)
    .bind(value)
    .first<SnapshotCanonicalState>()) || null;
}

async function getSnapshotCanonicalStateByExactFingerprint(
  exactFingerprint: string,
  db: D1Database
): Promise<SnapshotCanonicalState | null> {
  return loadSnapshotCanonicalState(db, 'bundle_exact_fingerprint', exactFingerprint);
}

async function getSnapshotCanonicalStateById(
  snapshotId: string,
  db: D1Database
): Promise<SnapshotCanonicalState | null> {
  return loadSnapshotCanonicalState(db, 'id', snapshotId);
}

function buildSourceCandidateSlug(
  owner: string,
  repo: string,
  skillPath: string | null,
  existingSlug?: string | null
): string {
  if (existingSlug) return existingSlug;
  return generateSlug(owner, repo, skillPath || undefined);
}

function buildCanonicalCandidateForSource(params: {
  sourceId: string;
  slug: string;
  repo: GitHubRepo;
  skillPath: string | null;
  persistenceMetadata: SkillPersistenceMetadata;
  sourceCreatedAt: number;
  sourceIndexedAt: number;
}): CanonicalSkillCandidate {
  return {
    id: params.sourceId,
    slug: params.slug,
    repoOwner: params.repo.owner.login,
    repoName: params.repo.name,
    skillPath: params.skillPath,
    sourceType: 'github',
    visibility: 'public',
    stars: params.repo.stargazers_count,
    lastCommitAt: params.persistenceMetadata.lastCommitAt,
    skillMdFirstCommitAt: params.persistenceMetadata.skillMdFirstCommitAt,
    repoCreatedAt: params.persistenceMetadata.repoCreatedAt,
    createdAt: params.sourceCreatedAt,
    indexedAt: params.sourceIndexedAt,
  };
}

function buildCanonicalCandidateFromSnapshotState(
  snapshot: SnapshotCanonicalState | null
): CanonicalSkillCandidate | null {
  if (!snapshot?.canonicalSourceId) {
    return null;
  }

  return {
    id: snapshot.canonicalSourceId,
    slug: snapshot.candidateSlug
      || snapshot.canonicalSlug
      || buildSourceCandidateSlug(
        snapshot.canonicalRepoOwner || '',
        snapshot.canonicalRepoName || '',
        snapshot.canonicalSkillPath
      ),
    repoOwner: snapshot.candidateRepoOwner || snapshot.canonicalRepoOwner,
    repoName: snapshot.candidateRepoName || snapshot.canonicalRepoName,
    skillPath: snapshot.candidateSkillPath ?? snapshot.canonicalSkillPath,
    sourceType: snapshot.candidateSourceType || 'github',
    visibility: snapshot.candidateVisibility || 'public',
    stars: snapshot.candidateStars || 0,
    lastCommitAt: snapshot.candidateLastCommitAt,
    skillMdFirstCommitAt: snapshot.candidateSkillMdFirstCommitAt ?? snapshot.canonicalCommitAt,
    repoCreatedAt: snapshot.candidateRepoCreatedAt,
    createdAt: snapshot.candidateCreatedAt ?? Date.now(),
    indexedAt: snapshot.candidateIndexedAt,
  };
}

export function determineSkillVersionRelationType(params: {
  sourceId: string;
  currentSnapshotId: string;
  lineageRootSnapshotId: string | null;
  canonicalSourceId: string | null;
}): 'canonical' | 'modified_from' | 'historical_copy_of' {
  if (params.lineageRootSnapshotId && params.lineageRootSnapshotId !== params.currentSnapshotId) {
    return 'modified_from';
  }

  if (params.canonicalSourceId && params.canonicalSourceId !== params.sourceId) {
    return 'historical_copy_of';
  }

  return 'canonical';
}

export function resolveVisibleSkillOriginMetadata(params: {
  sourceId: string;
  currentSnapshotId: string;
  lineageRootSnapshotId: string | null;
  lineageRootSnapshot: Pick<
    SnapshotCanonicalState,
    | 'canonicalSourceId'
    | 'canonicalSkillId'
    | 'canonicalSlug'
    | 'canonicalRepoOwner'
    | 'canonicalRepoName'
    | 'canonicalSkillPath'
    | 'canonicalCommitSha'
  > | null;
}): SkillOriginMetadata {
  const rootSnapshot = params.lineageRootSnapshot;
  if (!params.lineageRootSnapshotId || !rootSnapshot?.canonicalSourceId) {
    return {
      originSkillId: null,
      originSlug: null,
      originRepoOwner: null,
      originRepoName: null,
      originSkillPath: null,
      originCommitSha: null,
      originRelationType: null,
    };
  }

  if (rootSnapshot.canonicalSourceId === params.sourceId) {
    return {
      originSkillId: null,
      originSlug: null,
      originRepoOwner: null,
      originRepoName: null,
      originSkillPath: null,
      originCommitSha: null,
      originRelationType: null,
    };
  }

  return {
    originSkillId: rootSnapshot.canonicalSkillId,
    originSlug: rootSnapshot.canonicalSlug,
    originRepoOwner: rootSnapshot.canonicalRepoOwner,
    originRepoName: rootSnapshot.canonicalRepoName,
    originSkillPath: rootSnapshot.canonicalSkillPath,
    originCommitSha: rootSnapshot.canonicalCommitSha,
    originRelationType: params.lineageRootSnapshotId === params.currentSnapshotId
      ? 'historical_copy_of'
      : 'modified_from',
  };
}

async function getOrCreateSkillSource(
  owner: string,
  repo: string,
  skillPath: string | null,
  env: IndexingEnv,
  seed?: {
    visibleSkillId?: string | null;
    currentCommitSha?: string | null;
  },
  knownExisting?: ExistingSourceState | null
): Promise<SkillSourceRecord> {
  const normalizedPath = skillPath || '';
  const existing = knownExisting !== undefined
    ? knownExisting
    : await getExistingSourceState(owner, repo, skillPath, env);
  if (existing) {
    return {
      id: existing.id,
      visibleSkillId: existing.visibleSkillId,
      currentSnapshotId: existing.currentSnapshotId,
      currentCommitSha: existing.currentCommitSha,
      latestVersionId: existing.latestVersionId,
      lineageRootSnapshotId: existing.lineageRootSnapshotId,
      createdAt: existing.createdAt,
      updatedAt: existing.updatedAt,
    };
  }

  const sourceId = generateId();
  const now = Date.now();
  let insertedCleanly = false;

  try {
    await env.DB.prepare(`
      INSERT INTO skill_sources (
        id,
        repo_owner,
        repo_name,
        skill_path,
        visible_skill_id,
        current_commit_sha,
        created_at,
        updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `)
      .bind(
        sourceId,
        owner,
        repo,
        normalizedPath,
        seed?.visibleSkillId ?? null,
        seed?.currentCommitSha ?? null,
        now,
        now
      )
      .run();
    insertedCleanly = true;
  } catch (error) {
    const message = String(error);
    if (!message.includes('skill_sources_repo_path_unique')) {
      throw error;
    }
  }

  if (insertedCleanly) {
    return {
      id: sourceId,
      visibleSkillId: seed?.visibleSkillId ?? null,
      currentSnapshotId: null,
      currentCommitSha: seed?.currentCommitSha ?? null,
      latestVersionId: null,
      lineageRootSnapshotId: null,
      createdAt: now,
      updatedAt: now,
    };
  }

  const created = await getExistingSourceState(owner, repo, skillPath, env);
  if (!created) {
    throw new Error(`Failed to create skill source for ${owner}/${repo}${normalizedPath ? `/${normalizedPath}` : ''}`);
  }

  return {
    id: created.id,
    visibleSkillId: created.visibleSkillId,
    currentSnapshotId: created.currentSnapshotId,
    currentCommitSha: created.currentCommitSha,
    latestVersionId: created.latestVersionId,
    lineageRootSnapshotId: created.lineageRootSnapshotId,
    createdAt: created.createdAt,
    updatedAt: created.updatedAt,
  };
}

async function getOrCreateSkillSnapshot(
  fingerprint: SnapshotFingerprintInput,
  db: D1Database
): Promise<{ snapshot: SkillSnapshotRecord; snapshotState: SnapshotCanonicalState }> {
  const existing = await getSnapshotCanonicalStateByExactFingerprint(
    fingerprint.bundleExactFingerprint,
    db
  );

  if (existing) {
    const needsMetadataBackfill =
      (!existing.bundleSemanticFingerprint && Boolean(fingerprint.bundleSemanticFingerprint))
      || (!existing.skillMdBlobSha && Boolean(fingerprint.skillMdBlobSha))
      || (!existing.skillMdNormalizedSha256 && Boolean(fingerprint.skillMdNormalizedSha256));

    if (needsMetadataBackfill) {
      await db.prepare(`
        UPDATE skill_snapshots
        SET
          bundle_semantic_fingerprint = COALESCE(bundle_semantic_fingerprint, ?),
          skill_md_blob_sha = COALESCE(skill_md_blob_sha, ?),
          skill_md_normalized_sha256 = COALESCE(skill_md_normalized_sha256, ?),
          updated_at = ?
        WHERE id = ?
      `)
        .bind(
          fingerprint.bundleSemanticFingerprint,
          fingerprint.skillMdBlobSha,
          fingerprint.skillMdNormalizedSha256,
          Date.now(),
          existing.id
        )
        .run();
    }

    const updatedState: SnapshotCanonicalState = {
      ...existing,
      bundleSemanticFingerprint: existing.bundleSemanticFingerprint ?? fingerprint.bundleSemanticFingerprint,
      skillMdBlobSha: existing.skillMdBlobSha ?? fingerprint.skillMdBlobSha,
      skillMdNormalizedSha256: existing.skillMdNormalizedSha256 ?? fingerprint.skillMdNormalizedSha256,
    };

    return {
      snapshot: {
        id: updatedState.id,
        bundleExactFingerprint: updatedState.bundleExactFingerprint,
        bundleSemanticFingerprint: updatedState.bundleSemanticFingerprint,
        skillMdBlobSha: updatedState.skillMdBlobSha,
        skillMdNormalizedSha256: updatedState.skillMdNormalizedSha256,
        canonicalSourceId: updatedState.canonicalSourceId,
        canonicalSkillId: updatedState.canonicalSkillId,
        canonicalSlug: updatedState.canonicalSlug,
        canonicalRepoOwner: updatedState.canonicalRepoOwner,
        canonicalRepoName: updatedState.canonicalRepoName,
        canonicalSkillPath: updatedState.canonicalSkillPath,
        canonicalVersionId: updatedState.canonicalVersionId,
        canonicalCommitSha: updatedState.canonicalCommitSha,
        canonicalCommitAt: updatedState.canonicalCommitAt,
      },
      snapshotState: updatedState,
    };
  }

  const snapshotId = generateId();
  const now = Date.now();
  let insertedCleanly = false;
  try {
    await db.prepare(`
      INSERT INTO skill_snapshots (
        id,
        bundle_exact_fingerprint,
        bundle_semantic_fingerprint,
        skill_md_blob_sha,
        skill_md_normalized_sha256,
        created_at,
        updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `)
      .bind(
        snapshotId,
        fingerprint.bundleExactFingerprint,
        fingerprint.bundleSemanticFingerprint,
        fingerprint.skillMdBlobSha,
        fingerprint.skillMdNormalizedSha256,
        now,
        now
      )
      .run();
    insertedCleanly = true;
  } catch (error) {
    if (!String(error).includes('UNIQUE')) {
      throw error;
    }
  }

  if (!insertedCleanly) {
    const raced = await getSnapshotCanonicalStateByExactFingerprint(
      fingerprint.bundleExactFingerprint,
      db
    );
    if (!raced) {
      throw new Error(`Failed to reload raced skill snapshot ${fingerprint.bundleExactFingerprint}`);
    }
    return {
      snapshot: {
        id: raced.id,
        bundleExactFingerprint: raced.bundleExactFingerprint,
        bundleSemanticFingerprint: raced.bundleSemanticFingerprint,
        skillMdBlobSha: raced.skillMdBlobSha,
        skillMdNormalizedSha256: raced.skillMdNormalizedSha256,
        canonicalSourceId: raced.canonicalSourceId,
        canonicalSkillId: raced.canonicalSkillId,
        canonicalSlug: raced.canonicalSlug,
        canonicalRepoOwner: raced.canonicalRepoOwner,
        canonicalRepoName: raced.canonicalRepoName,
        canonicalSkillPath: raced.canonicalSkillPath,
        canonicalVersionId: raced.canonicalVersionId,
        canonicalCommitSha: raced.canonicalCommitSha,
        canonicalCommitAt: raced.canonicalCommitAt,
      },
      snapshotState: raced,
    };
  }

  const freshSnapshot: SkillSnapshotRecord = {
    id: snapshotId,
    bundleExactFingerprint: fingerprint.bundleExactFingerprint,
    bundleSemanticFingerprint: fingerprint.bundleSemanticFingerprint,
    skillMdBlobSha: fingerprint.skillMdBlobSha,
    skillMdNormalizedSha256: fingerprint.skillMdNormalizedSha256,
    canonicalSourceId: null,
    canonicalSkillId: null,
    canonicalSlug: null,
    canonicalRepoOwner: null,
    canonicalRepoName: null,
    canonicalSkillPath: null,
    canonicalVersionId: null,
    canonicalCommitSha: null,
    canonicalCommitAt: null,
  };

  return {
    snapshot: freshSnapshot,
    snapshotState: {
      ...freshSnapshot,
      canonicalSourceLineageRootSnapshotId: null,
      canonicalSourceCurrentSnapshotId: null,
      canonicalSourceVisibleSkillId: null,
      candidateSkillId: null,
      candidateSlug: null,
      candidateRepoOwner: null,
      candidateRepoName: null,
      candidateSkillPath: null,
      candidateSourceType: null,
      candidateVisibility: null,
      candidateStars: null,
      candidateLastCommitAt: null,
      candidateSkillMdFirstCommitAt: null,
      candidateRepoCreatedAt: null,
      candidateCreatedAt: null,
      candidateIndexedAt: null,
    },
  };
}

async function getSourceLineageRootSnapshotId(
  sourceId: string,
  db: D1Database
): Promise<string | null> {
  const result = await db.prepare(`
    SELECT lineage_root_snapshot_id AS lineageRootSnapshotId
    FROM skill_sources
    WHERE id = ?
    LIMIT 1
  `)
    .bind(sourceId)
    .first<{ lineageRootSnapshotId: string | null }>();

  return result?.lineageRootSnapshotId ?? null;
}

async function syncSkillVersion(
  params: {
    db: D1Database;
    source: SkillSourceRecord;
    snapshotId: string;
    commitSha: string;
    commitAt: number | null;
    versionStartedAt: number | null;
    relationType: 'canonical' | 'modified_from' | 'historical_copy_of';
  }
): Promise<SkillVersionRecord> {
  const now = Date.now();

  if (params.source.currentSnapshotId === params.snapshotId && params.source.latestVersionId) {
    await params.db.prepare(`
      UPDATE skill_versions
      SET
        relation_type = ?,
        indexed_at = ?,
        is_provisional = 1
      WHERE id = ?
    `)
      .bind(params.relationType, now, params.source.latestVersionId)
      .run();

    return {
      id: params.source.latestVersionId,
      sourceId: params.source.id,
      snapshotId: params.snapshotId,
      previousVersionId: params.source.latestVersionId,
      commitSha: params.commitSha,
      relationType: params.relationType,
    };
  }

  const existing = await params.db.prepare(`
    SELECT
      id,
      previous_version_id AS previousVersionId
    FROM skill_versions
    WHERE source_id = ?
      AND commit_sha = ?
    LIMIT 1
  `)
    .bind(params.source.id, params.commitSha)
    .first<{ id: string; previousVersionId: string | null }>();

  if (existing) {
    await params.db.prepare(`
      UPDATE skill_versions
      SET
        snapshot_id = ?,
        previous_version_id = COALESCE(previous_version_id, ?),
        commit_at = COALESCE(?, commit_at),
        version_started_at = COALESCE(?, version_started_at),
        indexed_at = ?,
        relation_type = ?,
        is_provisional = 1
      WHERE id = ?
    `)
      .bind(
        params.snapshotId,
        params.source.latestVersionId,
        params.commitAt,
        params.versionStartedAt,
        now,
        params.relationType,
        existing.id
      )
      .run();

    return {
      id: existing.id,
      sourceId: params.source.id,
      snapshotId: params.snapshotId,
      previousVersionId: existing.previousVersionId,
      commitSha: params.commitSha,
      relationType: params.relationType,
    };
  }

  const versionId = generateId();
  await params.db.prepare(`
    INSERT INTO skill_versions (
      id,
      source_id,
      snapshot_id,
      previous_version_id,
      commit_sha,
      commit_at,
      version_started_at,
      indexed_at,
      relation_type,
      is_provisional,
      created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
  `)
    .bind(
      versionId,
      params.source.id,
      params.snapshotId,
      params.source.latestVersionId,
      params.commitSha,
      params.commitAt,
      params.versionStartedAt,
      now,
      params.relationType,
      now
    )
    .run();

  return {
    id: versionId,
    sourceId: params.source.id,
    snapshotId: params.snapshotId,
    previousVersionId: params.source.latestVersionId,
    commitSha: params.commitSha,
    relationType: params.relationType,
  };
}

async function updateSkillSourceState(
  db: D1Database,
  input: {
    sourceId: string;
    visibleSkillId: string | null;
    currentSnapshotId: string;
    currentCommitSha: string;
    latestVersionId: string;
    lineageRootSnapshotId: string | null;
  }
): Promise<void> {
  await db.prepare(`
    UPDATE skill_sources
    SET
      visible_skill_id = ?,
      current_snapshot_id = ?,
      current_commit_sha = ?,
      latest_version_id = ?,
      lineage_root_snapshot_id = ?,
      updated_at = ?
    WHERE id = ?
  `)
    .bind(
      input.visibleSkillId,
      input.currentSnapshotId,
      input.currentCommitSha,
      input.latestVersionId,
      input.lineageRootSnapshotId,
      Date.now(),
      input.sourceId
    )
    .run();
}

async function clearSkillSourceVisibleSkillId(
  db: D1Database,
  sourceId: string
): Promise<void> {
  await db.prepare(`
    UPDATE skill_sources
    SET
      visible_skill_id = NULL,
      updated_at = ?
    WHERE id = ?
  `)
    .bind(Date.now(), sourceId)
    .run();
}

async function updateSnapshotCanonicalState(
  db: D1Database,
  input: {
    snapshotId: string;
    canonicalSourceId: string;
    canonicalSkillId: string | null;
    canonicalSlug: string | null;
    canonicalRepoOwner: string;
    canonicalRepoName: string;
    canonicalSkillPath: string | null;
    canonicalVersionId: string;
    canonicalCommitSha: string;
    canonicalCommitAt: number | null;
  }
): Promise<void> {
  await db.prepare(`
    UPDATE skill_snapshots
    SET
      canonical_source_id = ?,
      canonical_skill_id = ?,
      canonical_slug = ?,
      canonical_repo_owner = ?,
      canonical_repo_name = ?,
      canonical_skill_path = ?,
      canonical_version_id = ?,
      canonical_commit_sha = ?,
      canonical_commit_at = ?,
      updated_at = ?
    WHERE id = ?
  `)
    .bind(
      input.canonicalSourceId,
      input.canonicalSkillId,
      input.canonicalSlug,
      input.canonicalRepoOwner,
      input.canonicalRepoName,
      input.canonicalSkillPath || '',
      input.canonicalVersionId,
      input.canonicalCommitSha,
      input.canonicalCommitAt,
      Date.now(),
      input.snapshotId
    )
    .run();
}

async function updateVisibleSkillLineageMetadata(
  db: D1Database,
  input: {
    skillId: string;
    sourceId: string;
    currentSnapshotId: string;
    currentVersionId: string;
    origin: SkillOriginMetadata;
    quality: SkillQualityAssessment;
    commitSha: string;
  }
): Promise<void> {
  await db.prepare(`
    UPDATE skills
    SET
      source_id = ?,
      current_snapshot_id = ?,
      current_version_id = ?,
      origin_skill_id = ?,
      origin_slug = ?,
      origin_repo_owner = ?,
      origin_repo_name = ?,
      origin_skill_path = ?,
      origin_commit_sha = ?,
      origin_relation_type = ?,
      quality_status = ?, quality_reason = ?, quality_version = ?, quality_next_review_at = ?
    WHERE id = ? AND commit_sha = ?
  `)
    .bind(
      input.sourceId,
      input.currentSnapshotId,
      input.currentVersionId,
      input.origin.originSkillId,
      input.origin.originSlug,
      input.origin.originRepoOwner,
      input.origin.originRepoName,
      input.origin.originSkillPath,
      input.origin.originCommitSha,
      input.origin.originRelationType,
      input.quality.status,
      input.quality.reason,
      input.quality.version,
      input.quality.status === 'pending' ? Date.now() + 86_400_000 : 0,
      input.skillId, input.commitSha
    )
    .run();
}

/**
 * Get stored blob SHAs from previous indexed file structure.
 */
export function extractStoredFileShas(
  fileStructure: string | null,
  repoLabel: string
): Map<string, string> {
  const shas = new Map<string, string>();

  if (!fileStructure) {
    return shas;
  }

  try {
    const parsed = JSON.parse(fileStructure) as { files?: Array<{ path?: string; sha?: string }> };
    for (const file of parsed.files || []) {
      if (file.path && file.sha) {
        shas.set(file.path, file.sha);
      }
    }
  } catch (err) {
    log.warn(`Failed to parse stored file_structure for ${repoLabel}:`, err);
  }

  return shas;
}

function getIndexedBlobSecurityPriority(relativePath: string): number {
  const normalized = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  const lower = normalized.toLowerCase();
  if (lower === 'skill.md') return 0;
  if (isBundledDependencyPath(normalized)) {
    const kind = classifySecurityFileKind(normalized, isTextFile(normalized) ? 'text' : 'binary');
    return kind === 'script' || kind === 'code' || kind === 'binary' ? 4 : 5;
  }
  const kind = classifySecurityFileKind(normalized, isTextFile(normalized) ? 'text' : 'binary');
  if (kind === 'script' || kind === 'code') return 1;
  if (kind === 'config' || kind === 'binary') return 2;
  return 3;
}

/**
 * Prioritize SKILL.md and first-party scripts/code/config ahead of bundled
 * dependencies (e.g. node_modules/) so large dependency trees cannot push
 * primary skill files past MAX_FILES while still preserving bundled-dependency
 * evidence in the trailing slots.
 */
export function prioritizeScopedBlobsForIndexing<T extends { normPath: string }>(
  scopedBlobs: readonly T[],
  prefixLength: number
): T[] {
  if (scopedBlobs.length <= 1) {
    return [...scopedBlobs];
  }
  return scopedBlobs
    .map((blob, index) => {
      const relativePath = prefixLength > 0 ? blob.normPath.slice(prefixLength) : blob.normPath;
      return {
        blob,
        index,
        priority: getIndexedBlobSecurityPriority(relativePath),
      };
    })
    .sort((left, right) => left.priority - right.priority || left.index - right.index)
    .map((entry) => entry.blob);
}

/**
 * Fetch all files from skill directory using GitHub Tree API
 */
async function fetchDirectoryFiles(
  owner: string,
  name: string,
  skillPath: string | null,
  treeData: RepositoryTreeData,
  env: IndexingEnv,
  previousFileShas?: Map<string, string>,
  publicReader?: PublicGitHubRepositoryReader,
  commitSha?: string,
  prefetchedSkillMd?: { path: string; content: string } | null,
  treeIndex?: RepositoryTreeIndex,
  previousSkillId?: string,
  verifyCachedBlobs = false
): Promise<{ files: DirectoryFile[]; textContents: Map<string, string> }> {
  const files: DirectoryFile[] = [];
  const textContents = new Map<string, string>();

  let fileCount = 0;
  let totalSize = 0;
  let reusedFromR2 = 0;

  const index = treeIndex ?? getOrBuildRepositoryTreeIndex(treeData);
  const normalizedScope = (skillPath || '').replace(/^\/+|\/+$/g, '').replace(/\/{2,}/g, '/');
  const prefixLength = normalizedScope ? normalizedScope.length + 1 : 0;
  const scopedBlobs = prioritizeScopedBlobsForIndexing(index.getBlobsForSkillPath(normalizedScope), prefixLength);

  for (let i = 0; i < scopedBlobs.length; i++) {
    if (fileCount >= MAX_FILES) {
      log.log(`Reached max file limit (${MAX_FILES})`);
      break;
    }

    const { item, normPath } = scopedBlobs[i];
    const relativePath = prefixLength > 0 ? normPath.slice(prefixLength) : normPath;
    if (!relativePath) continue;

    const capturedFile = treeData.publicSnapshot?.capturedFiles.get(item.path) ?? null;
    let publicFile: PublicRepositoryFile | null = capturedFile;
    let fileSize = capturedFile?.size ?? item.size ?? 0;
    let fileSha = capturedFile?.blobSha || item.sha;

    // Skip files larger than max size
    if (fileSize > MAX_FILE_SIZE) {
      log.log(`Skipping large file: ${relativePath} (${fileSize} bytes)`);
      continue;
    }

    // Check total size limit
    if (totalSize + fileSize > MAX_TOTAL_SIZE) {
      log.log(`Reached total size limit (${MAX_TOTAL_SIZE})`);
      break;
    }

    const isText = isTextFile(relativePath);
    const previousSha = previousFileShas?.get(relativePath);

    // A cached ZIP snapshot can retain blob SHAs even though captured bytes
    // are not stored in Cache API. Reuse R2 before issuing a raw file request.
    if (isText && fileSha && previousSha === fileSha) {
      for (const candidateKey of buildGithubSkillR2Keys(owner, name, skillPath, relativePath)) {
        const cachedObject = await readSkillObject(env.R2, candidateKey, 'github', previousSkillId);
        if (!cachedObject) continue;
        if ((verifyCachedBlobs || cachedObject.customMetadata?.blobSha) && cachedObject.customMetadata?.blobSha !== fileSha) {
          await cachedObject.body?.cancel().catch(() => {});
          continue;
        }
        textContents.set(relativePath, await cachedObject.text());
        reusedFromR2++;
        break;
      }

      if (textContents.has(relativePath)) {
        files.push({
          path: relativePath,
          sha: fileSha,
          size: fileSize,
          type: 'text',
        });
        fileCount++;
        totalSize += fileSize;
        continue;
      }
    }

    // A ZIP/HTML tree has no usable blob SHA for uncaptured files. Hydrate
    // missing SHAs and any text content that was not reusable from R2.
    if (
      treeData.publicSnapshot
      && publicReader
      && !publicFile
      && (!fileSha || isText)
    ) {
      try {
        publicFile = await publicReader.getFile(item.path, MAX_FILE_SIZE);
      } catch (error) {
        if (error instanceof PublicRepositoryFileTooLargeError) {
          log.log(`Skipping large public fallback file: ${relativePath}`);
          continue;
        }
        throw error;
      }
      if (!publicFile) continue;
      fileSize = publicFile.size;
      fileSha = publicFile.blobSha;
      if (fileSize > MAX_FILE_SIZE) {
        log.log(`Skipping large file: ${relativePath} (${fileSize} bytes)`);
        continue;
      }
      if (totalSize + fileSize > MAX_TOTAL_SIZE) {
        log.log(`Reached total size limit (${MAX_TOTAL_SIZE})`);
        break;
      }
    }

    if (!fileSha) {
      log.log(`Skipping file without a blob SHA: ${relativePath}`);
      continue;
    }

    const fileInfo: DirectoryFile = {
      path: relativePath,
      sha: fileSha,
      size: fileSize,
      type: isText ? 'text' : 'binary',
    };

    files.push(fileInfo);
    fileCount++;
    totalSize += fileSize;

    // Fetch content for text files only. Reuse already-fetched SKILL.md,
    // public fallback bytes, or commit-pinned raw.githubusercontent.com (0 API quota)
    // before falling back to the GitHub REST /git/blobs endpoint.
    if (isText) {
      if (prefetchedSkillMd && item.path.toLowerCase() === prefetchedSkillMd.path.toLowerCase()) {
        textContents.set(relativePath, prefetchedSkillMd.content);
        continue;
      }

      if (publicFile) {
        textContents.set(relativePath, new TextDecoder().decode(publicFile.bytes));
        continue;
      }

      const rawContent = await fetchRawGitHubText(owner, name, commitSha, item.path, {
        maxBytes: MAX_FILE_SIZE,
        expectedBlobSha: fileSha,
        userAgent: 'SkillsCat-Indexing-Worker/1.0',
      });
      if (rawContent !== null) {
        textContents.set(relativePath, rawContent);
        continue;
      }

      const blobUrl = `https://api.github.com/repos/${owner}/${name}/git/blobs/${fileSha}`;
      const blobData = await githubFetch<{ content: string; encoding: string }>(blobUrl, {
        ...getIndexingAuth(env),
        apiVersion: env.GITHUB_API_VERSION,
        userAgent: 'SkillsCat-Indexing-Worker/1.0',
      });

      if (typeof blobData?.content === 'string') {
        try {
          const content = decodeLimitedGitHubBase64Text(
            blobData.content,
            relativePath,
            MAX_FILE_SIZE
          );
          textContents.set(relativePath, content);
        } catch (err) {
          log.warn(`Failed to decode content for ${relativePath}:`, err);
        }
      }
    }
  }

  if (reusedFromR2 > 0) {
    log.log(`Reused ${reusedFromR2} text files from R2 cache by blob SHA`);
  }
  log.log(`Fetched ${files.length} files (${textContents.size} text, ${files.length - textContents.size} binary), total size: ${totalSize} bytes`);

  return { files, textContents };
}

/**
 * Cache directory files to R2 with bounded concurrency.
 */
export async function cacheDirectoryFiles(
  skillId: string,
  owner: string,
  name: string,
  skillPath: string | null,
  textContents: Map<string, string>,
  commitSha: string,
  directoryFiles: DirectoryFile[],
  env: IndexingEnv
): Promise<void> {
  const r2Prefix = buildGithubSkillR2Prefix(owner, name, skillPath);
  if (!r2Prefix) {
    throw new Error(`Unable to build GitHub skill R2 prefix for ${owner}/${name}`);
  }
  const fileByPath = new Map(directoryFiles.map((file) => [file.path, file]));
  const indexedAt = new Date().toISOString();
  const put = async (path: string, content: string, source = path) => {
    await env.R2.put(r2Prefix + path, content, {
      httpMetadata: { contentType: 'text/plain' },
      customMetadata: { skillId, commitSha, blobSha: fileByPath.get(source)?.sha || '', indexedAt },
    });
  };

  // The parent checks SKILL.md metadata to detect interrupted writes. Publish
  // that object last, after every companion write has completed successfully.
  // Drain pending writes on failure before the caller releases the repo lease.
  const companions = [...textContents.entries()].filter(([path]) => path !== 'SKILL.md');
  for (let i = 0; i < companions.length; i += R2_CACHE_CONCURRENCY) {
    const writes = companions.slice(i, i + R2_CACHE_CONCURRENCY).map(([path, content]) => put(path, content));
    const failed = (await Promise.allSettled(writes)).find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
  }

  const source = textContents.has('SKILL.md') ? 'SKILL.md'
    : [...textContents.keys()].find(path => path.toLowerCase() === 'skill.md') ?? 'SKILL.md';
  const markdown = textContents.get(source);
  if (markdown !== undefined) await put('SKILL.md', markdown, source);

  log.log(`Cached ${textContents.size} text files to R2 with prefix: ${r2Prefix}`);
}

async function getRepoInfo(
  owner: string,
  name: string,
  env: IndexingEnv,
  publicReader?: PublicGitHubRepositoryReader
): Promise<{ repo: GitHubRepo | null; markedUnavailable?: boolean }> {
  try {
    return {
      repo: await githubFetch<GitHubRepo>(getRepoApiUrl(owner, name), {
        ...getIndexingAuth(env),
        apiVersion: env.GITHUB_API_VERSION,
        userAgent: 'SkillsCat-Indexing-Worker/1.0',
      }),
    };
  } catch (error) {
    if (!publicReader) throw error;
    const metadata = await publicReader.getMetadata();
    if (!metadata) {
      // The anonymous repository page returned 404 (timeouts and throttling throw).
      await markRepositoryUnavailable(env.DB, owner, name);
      return { repo: null, markedUnavailable: true };
    }
    return { repo: publicRepoToGitHubRepo(metadata) };
  }
}

async function getRepoInfoCached(
  owner: string,
  name: string,
  env: IndexingEnv,
  batchContext: IndexingBatchContext,
  publicReader?: PublicGitHubRepositoryReader
): Promise<GitHubRepo | null> {
  return getOrCreateBatchPromise(
    batchContext.repoInfoByRepo,
    getRepoCacheKey(owner, name),
    async () => {
      const excluded = await getRepositoryExclusion(env.DB, owner, name);
      if (excluded && (excluded.reason !== 'upstream' || !await reopenPublicRepository(env.DB, owner, name))) return null;
      const { repo, markedUnavailable } = await getRepoInfo(owner, name, env, publicReader);
      // A viewer-only response must never update public availability or expose private metadata.
      if (env.ownerAuth && (repo?.private !== false || repo.visibility !== 'public')) return null;
      if (!repo) {
        if (!markedUnavailable) await confirmMissingIndexedRepository(env.DB, owner, name);
      } else if (repo.private === true || repo.visibility === 'private' || repo.visibility === 'internal') {
        await markRepositoryUnavailable(env.DB, owner, name);
        return null;
      }
      if (repo?.visibility && repo.visibility !== 'public') throw new Error('Unknown repository visibility');
      return repo;
    }
  );
}

function encodeBytesBase64(bytes: Uint8Array): string {
  let result = '';
  // Keep intermediate chunks divisible by three so concatenated base64 has
  // padding only on the final chunk.
  const chunkSize = 0x7ffe;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const chunk = bytes.subarray(offset, Math.min(bytes.length, offset + chunkSize));
    let binary = '';
    for (const byte of chunk) binary += String.fromCharCode(byte);
    result += btoa(binary);
  }
  return result;
}

function publicFileToGitHubContent(
  owner: string,
  name: string,
  commitSha: string,
  file: PublicRepositoryFile
): GitHubContent {
  const encodedPath = file.path.split('/').map(encodeURIComponent).join('/');
  return {
    name: file.path.split('/').pop() || file.path,
    path: file.path,
    sha: file.blobSha,
    size: file.size,
    url: `https://api.github.com/repos/${owner}/${name}/contents/${encodedPath}?ref=${encodeURIComponent(commitSha)}`,
    html_url: `https://github.com/${owner}/${name}/blob/${encodeURIComponent(commitSha)}/${encodedPath}`,
    git_url: `https://api.github.com/repos/${owner}/${name}/git/blobs/${file.blobSha}`,
    download_url: `https://raw.githubusercontent.com/${owner}/${name}/${encodeURIComponent(commitSha)}/${encodedPath}`,
    type: 'file',
    content: encodeBytesBase64(file.bytes),
    encoding: 'base64',
  };
}

function decodeLimitedGitHubBase64Text(
  content: string,
  path: string,
  maxBytes: number
): string {
  const encoded = content.replace(/\s/g, '');
  const padding = encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0;
  const decodedBytes = Math.max(0, Math.floor(encoded.length * 3 / 4) - padding);
  if (decodedBytes > maxBytes) {
    throw new Error(`GitHub blob exceeds ${maxBytes} bytes: ${path}`);
  }
  return decodeBase64ToUtf8(encoded);
}

export async function getSkillMd(
  owner: string,
  name: string,
  commitSha: string,
  env: IndexingEnv,
  skillPath?: string,
  publicReader?: PublicGitHubRepositoryReader,
  exactSkillMdPath?: string
): Promise<GitHubContent | null> {
  const basePath = skillPath ? `${skillPath}/` : '';
  const normalizedExactPath = exactSkillMdPath?.replace(/^\/+/, '');
  const exactPath = normalizedExactPath
    && normalizedExactPath.split('/').pop()?.toLowerCase() === 'skill.md'
    && normalizeSkillPath(getSkillPathFromSkillMdPath(normalizedExactPath)) === normalizeSkillPath(skillPath)
    ? normalizedExactPath
    : null;
  const paths: string[] = exactPath
    ? [exactPath]
    : [`${basePath}SKILL.md`, `${basePath}skill.md`];

  for (const path of paths) {
    let content: GitHubContent | null = null;
    try {
      content = await githubFetch<GitHubContent>(
        `${getContentsApiUrl(owner, name, path)}?ref=${encodeURIComponent(commitSha)}`,
        {
          ...getIndexingAuth(env),
          apiVersion: env.GITHUB_API_VERSION,
          userAgent: 'SkillsCat-Indexing-Worker/1.0',
        }
      );
    } catch (error) {
      if (!publicReader) throw error;
      if (!exactPath) {
        try {
          const snapshot = await publicReader.getSnapshot(publicCaptureOptions(skillPath || null));
          const publicPath = paths.find((candidatePath) => snapshot.entries.some(
            (entry) => entry.type === 'blob' && entry.path === candidatePath
          ));
          if (!publicPath) return null;
          const publicFile = await publicReader.getFile(publicPath, MAX_FILE_SIZE);
          return publicFile
            ? publicFileToGitHubContent(owner, name, commitSha, publicFile)
            : null;
        } catch {
          throw error;
        }
      }

      try {
        const publicFile = await publicReader.getFile(path, MAX_FILE_SIZE);
        if (publicFile) {
          return publicFileToGitHubContent(owner, name, commitSha, publicFile);
        }
      } catch {
        try {
          const snapshot = await publicReader.getSnapshot(publicCaptureOptions(skillPath || null));
          const publicPath = paths.find((candidatePath) => snapshot.entries.some(
            (entry) => entry.type === 'blob' && entry.path === candidatePath
          ));
          if (!publicPath) return null;
          const publicFile = await publicReader.getFile(publicPath, MAX_FILE_SIZE);
          return publicFile
            ? publicFileToGitHubContent(owner, name, commitSha, publicFile)
            : null;
        } catch {
          throw error;
        }
      }
    }
    if (content && content.type === 'file') {
      return content;
    }
  }

  return null;
}

interface SkillPersistenceMetadata {
  contentHash: string;
  lastCommitAt: number | null;
  skillMdFirstCommitAt: number | null;
  repoCreatedAt: number | null;
}

function preferEarlierTimestamp(existing: number | null, incoming: number | null): number | null {
  if (typeof existing !== 'number') return incoming;
  if (typeof incoming !== 'number') return existing;
  return Math.min(existing, incoming);
}

export function mergeSkillPersistenceMetadata(
  existing: Pick<ExistingSkillSnapshot, 'lastCommitAt' | 'skillMdFirstCommitAt' | 'repoCreatedAt'> | null,
  incoming: SkillPersistenceMetadata
): SkillPersistenceMetadata {
  return {
    contentHash: incoming.contentHash,
    lastCommitAt: incoming.lastCommitAt ?? existing?.lastCommitAt ?? null,
    skillMdFirstCommitAt: preferEarlierTimestamp(
      existing?.skillMdFirstCommitAt ?? null,
      incoming.skillMdFirstCommitAt
    ),
    repoCreatedAt: preferEarlierTimestamp(
      existing?.repoCreatedAt ?? null,
      incoming.repoCreatedAt
    ),
  };
}

async function upsertAuthor(
  repo: GitHubRepo,
  env: IndexingEnv
): Promise<string> {
  const authorId = `github-${repo.owner.id}`;
  const now = Date.now();

  await env.DB.prepare(`
    INSERT INTO authors (id, github_id, username, avatar_url, type, created_at, updated_at, user_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, (SELECT user_id FROM account WHERE provider_id = 'github' AND account_id = ? LIMIT 1))
    ON CONFLICT(id) DO UPDATE SET
      username = excluded.username,
      avatar_url = excluded.avatar_url,
      user_id = COALESCE(authors.user_id, excluded.user_id),
      updated_at = excluded.updated_at
  `)
    .bind(
      authorId,
      repo.owner.id,
      repo.owner.login,
      repo.owner.avatar_url,
      repo.owner.type,
      now,
      now,
      repo.owner.type === 'User' ? String(repo.owner.id) : null
    )
    .run();

  return authorId;
}

export async function createSkill(
  repo: GitHubRepo,
  skillMetadata: ResolvedSkillMetadata,
  env: IndexingEnv,
  persistenceMetadata: SkillPersistenceMetadata,
  commitSha: string,
  fileStructure: FileStructure,
  skillPath?: string,
  frontmatter?: SkillFrontmatter | null,
  license: LicenseAssessment = { status: 'pending', label: null, source: 'unreviewed' }
): Promise<{ id: string; slug: string; createdAt: number; existingSnapshot?: ExistingSkillSnapshot }> {
  const skillId = generateId();
  const now = Date.now();
  const updatedAt = persistenceMetadata.lastCommitAt ?? now;
  const serializedFileStructure = JSON.stringify(fileStructure);
  const { name, description } = skillMetadata;

  const normalizedPath = skillPath || '';
  const baseSlug = generateSlug(repo.owner.login, repo.name, normalizedPath || undefined);
  const slugCandidates: string[] = [];

  if (normalizedPath && frontmatter?.name) {
    slugCandidates.push(generateSlug(repo.owner.login, repo.name, normalizedPath, frontmatter.name));
  }
  slugCandidates.push(baseSlug);

  const repoSuffix = repo.id.toString(36);
  slugCandidates.push(`${baseSlug}-${repoSuffix}`);
  for (let i = 2; i <= 10; i++) {
    slugCandidates.push(`${baseSlug}-${repoSuffix}-${i}`);
  }

  const seen = new Set<string>();

  for (const candidateSlug of slugCandidates) {
    if (seen.has(candidateSlug)) continue;
    seen.add(candidateSlug);

    try {
      const inserted = await env.DB.prepare(`
        WITH ${CURRENT_REPO_METRICS_CTE}
        INSERT INTO skills (
          id, name, slug, description, repo_owner, repo_name, skill_path, github_url,
          stars, forks, trending_score, content_hash, commit_sha, file_structure,
          last_commit_at, skill_md_first_commit_at, repo_created_at, created_at, updated_at, indexed_at, github_owner_id, owner_id, org_id, visibility,
          license_status, license_label, license_source, license_checked_at, license_next_check_at, license_checked_head, license_checked_commit
        ) SELECT ?, ?, ?, ?, ?, ?, ?, ?,
          COALESCE((SELECT stars FROM repo_metrics), ?), COALESCE((SELECT forks FROM repo_metrics), ?),
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
          (SELECT user_id FROM account WHERE provider_id = 'github' AND account_id = ? LIMIT 1),
          (SELECT id FROM organizations WHERE github_org_id = ? AND verified_at IS NOT NULL LIMIT 1),
          ${GITHUB_INDEX_VISIBILITY_SQL}, ?, ?, ?, ?, ?, ?, ?
        WHERE NOT EXISTS (SELECT 1 FROM github_index_exclusions WHERE repository = ?)
          AND (? IN ('restricted', 'unavailable') OR ${GITHUB_LICENSE_GRANT_SQL})
      `)
        .bind(
          repo.owner.login, repo.name,
          skillId,
          name,
          candidateSlug,
          description,
          repo.owner.login,
          repo.name,
          normalizedPath,
          repo.html_url,
          repo.stargazers_count,
          repo.forks_count,
          0,
          persistenceMetadata.contentHash,
          commitSha,
          serializedFileStructure,
          persistenceMetadata.lastCommitAt,
          persistenceMetadata.skillMdFirstCommitAt,
          persistenceMetadata.repoCreatedAt,
          now,
          updatedAt,
          now,
          repo.owner.id,
          repo.owner.type === 'User' ? String(repo.owner.id) : null,
          repo.owner.type === 'Organization' ? repo.owner.id : null,
          ...githubVisibilityBindings(repo.owner.id, repo.owner.login, repo.name, normalizedPath),
          license.status, license.label, license.source, now, nextLicenseCheck(license, 'github', now), commitSha, commitSha,
          `${repo.owner.login}/${repo.name}`.toLowerCase(), license.status, `${repo.owner.login}/${repo.name}`.toLowerCase(), commitSha
        )
        .run();

      if (inserted.meta?.changes === 0) throw new Error('Repository excluded from indexing');
      return {
        id: skillId,
        slug: candidateSlug,
        createdAt: now,
      };
    } catch (error) {
      const message = String(error);

      if (message.includes('skills_repo_path_unique') || (message.includes('repo_owner') && message.includes('repo_name'))) {
        const existing = await getExistingSkillSnapshot(
          repo.owner.login,
          repo.name,
          normalizedPath,
          env
        );

        if (existing?.id) {
          return {
            id: existing.id,
            slug: existing.slug,
            createdAt: existing.createdAt,
            existingSnapshot: existing,
          };
        }
      }

      if (message.includes('skills_slug_unique') || message.includes('skills.slug')) {
        continue;
      }

      throw error;
    }
  }

  throw new Error(`Unable to create unique slug for ${repo.owner.login}/${repo.name}${normalizedPath ? `/${normalizedPath}` : ''}`);
}

async function updateSkill(
  skillId: string,
  skillMetadata: ResolvedSkillMetadata,
  persistenceMetadata: SkillPersistenceMetadata,
  commitSha: string,
  fileStructure: FileStructure,
  env: IndexingEnv,
  license: LicenseAssessment,
  repository: string,
  refresh?: IndexingMessage
): Promise<string | null> {
  const now = Date.now();
  const updatedAt = persistenceMetadata.lastCommitAt ?? now;
  const serializedFileStructure = JSON.stringify(fileStructure);

  const updateGuard: { sql: string; values: (string | number | null)[] } = {
    sql: `source_type = 'github' AND github_hidden_visibility IS NULL
      AND NOT EXISTS (SELECT 1 FROM github_index_exclusions WHERE repository = ?)
      AND (? IN ('restricted', 'unavailable') OR ${GITHUB_LICENSE_GRANT_SQL})`,
    values: [repository, license.status, repository, commitSha],
  };
  if (refresh) {
    updateGuard.sql += ` AND ${REFRESH_TARGET_SQL}`;
    updateGuard.values.push(...refreshTargetBindings(refresh));
  }

  const update = env.DB.prepare(`
    UPDATE skills SET
      name = ?,
      description = ?,
      quality_status = 'pending',
      license_status = ?, license_label = ?, license_source = ?, license_checked_at = ?, license_next_check_at = ?,
      license_checked_head = ?, license_checked_commit = ?,
      readme = NULL,
      summary = CASE WHEN content_hash IS NOT ? THEN NULL ELSE summary END,
      content_updated_at = CASE WHEN content_hash IS NOT ? THEN ? ELSE content_updated_at END,
      content_hash = ?,
      commit_sha = ?,
      file_structure = ?,
      last_commit_at = COALESCE(?, last_commit_at),
      skill_md_first_commit_at = ?,
      repo_created_at = ?,
      indexed_at = COALESCE(indexed_at, ?),
      updated_at = COALESCE(?, updated_at)
    WHERE id = ? AND ${updateGuard.sql}
  `)
    .bind(
      skillMetadata.name,
      skillMetadata.description,
      license.status, license.label, license.source, now, nextLicenseCheck(license, 'github', now), commitSha, commitSha,
      persistenceMetadata.contentHash,
      persistenceMetadata.contentHash,
      now,
      persistenceMetadata.contentHash,
      commitSha,
      serializedFileStructure,
      persistenceMetadata.lastCommitAt,
      persistenceMetadata.skillMdFirstCommitAt,
      persistenceMetadata.repoCreatedAt,
      now,
      updatedAt,
      skillId, ...updateGuard.values,
    );
  const results = await env.DB.batch([...licenseChangeStatements(env.DB, skillId, license.status, updateGuard), update]);
  return results.at(-1)?.meta.changes ? skillId : null;
}

export async function syncRepoMetricsForGithubSkills(
  db: IndexingEnv['DB'],
  owner: string,
  name: string,
  stars: number,
  forks: number
): Promise<void> {
  await prepareGithubRepoMetricSync(db, owner, name, stars, forks).run();
}

/**
 * Save skill tags from frontmatter to the database
 */
async function saveSkillTags(
  skillId: string,
  tagsString: string,
  env: IndexingEnv
): Promise<string[]> {
  const tags = normalizeTags(tagsString);

  if (tags.length === 0) return [];

  const now = Date.now();
  const statements = tags.map((tag) =>
    env.DB.prepare(`
      INSERT INTO skill_tags (skill_id, tag, created_at)
      VALUES (?, ?, ?)
      ON CONFLICT(skill_id, tag) DO NOTHING
    `).bind(skillId, tag, now)
  );

  await runStatementsBatchedOrSequential(env.DB, statements);

  log.log(`Saved ${tags.length} tags for skill ${skillId}: ${tags.join(', ')}`);
  return tags;
}

/**
 * Extract categories from frontmatter for direct classification
 * Checks category, categories, metadata.category, metadata.categories
 */
function normalizeFrontmatterCategories(rawValue: string): string[] {
  return normalizeTags(rawValue)
    .map((value) => canonicalizeCategorySlug(value) ?? value)
    .filter(Boolean);
}

export function extractFrontmatterCategories(frontmatter: SkillFrontmatter | null): string[] {
  if (!frontmatter) return [];

  const categories: string[] = [];

  // Check root level category (single)
  if (frontmatter.category) {
    categories.push(...normalizeFrontmatterCategories(frontmatter.category));
  }

  // Check root level categories (multiple)
  if (frontmatter.categories) {
    categories.push(...normalizeFrontmatterCategories(frontmatter.categories));
  }

  // Check metadata.category as fallback
  if (frontmatter.metadata?.category && categories.length === 0) {
    categories.push(...normalizeFrontmatterCategories(frontmatter.metadata.category));
  }

  // Check metadata.categories as fallback
  if (frontmatter.metadata?.categories && categories.length === 0) {
    categories.push(...normalizeFrontmatterCategories(frontmatter.metadata.categories));
  }

  // Deduplicate and return
  return [...new Set(categories)].filter(Boolean);
}

export function getMessageDedupKey(message: IndexingMessage): string {
  const owner = message.repoOwner.toLowerCase();
  const repo = message.repoName.toLowerCase();
  if (message.refreshOwnerId !== undefined) {
    const target = message.skillPath === undefined ? `page:${message.refreshAfterPath ?? ''}` : `path:${message.skillPath}`;
    return `${owner}/${repo}:refresh:${message.refreshOwnerId}:${target}`;
  }
  const path = (message.skillPath || '').toLowerCase();
  const submissionUserId = getUserSubmissionContext(message)?.userId;
  // Continuations enumerate a pinned tree. Different pages (or revisions) must
  // survive batch deduplication even when they share the root candidate path.
  const continuation = message.discoveryPathOffset
    ? `:page:${message.discoveryPathOffset}:${message.headSha || message.gitRef || ''}`
    : '';
  return `${owner}/${repo}:${path}${submissionUserId ? `:user:${submissionUserId}` : ''}${continuation}`;
}

function shouldProcessDuplicateBatchMessage(
  currentMessage: IndexingMessage,
  existingState: { queuedAsPending: boolean } | undefined
): boolean {
  if (!existingState || (currentMessage.forceReindex && currentMessage.refreshOwnerId === undefined)) {
    return true;
  }

  // Allow a pending-backed discovery message to run even when a non-pending
  // duplicate for the same candidate already appeared earlier in the batch.
  // This lets the pending-backed path clean up its KV marker or take over if
  // the earlier representative fails.
  if (currentMessage.queuedAsPending && !existingState.queuedAsPending) {
    return true;
  }

  return false;
}

function buildPendingCandidateKey(
  owner: string,
  repo: string,
  skillPath: string | null | undefined,
  headSha: string,
  message: IndexingMessage
): string {
  const submissionUserId = getUserSubmissionContext(message)?.userId;
  const submissionScope = submissionUserId ? `:user:${submissionUserId}` : '';
  return `indexing:pending:${owner.toLowerCase()}/${repo.toLowerCase()}:${(skillPath || '').toLowerCase()}:${headSha.toLowerCase()}${submissionScope}`;
}

async function wasCandidateProcessed(env: IndexingEnv, key: string): Promise<boolean> {
  return (await getIndexingStateStore(env).get(key)) !== null;
}

async function markCandidateProcessed(env: IndexingEnv, key: string): Promise<void> {
  await getIndexingStateStore(env).put(key, '1', {
    expirationTtl: INDEXING_PROCESSED_TTL_SECONDS,
  });
}

async function wasCandidatePending(env: IndexingEnv, key: string): Promise<boolean> {
  return (await getIndexingStateStore(env).get(key)) !== null;
}

async function markCandidatePending(env: IndexingEnv, key: string): Promise<void> {
  await getIndexingStateStore(env).put(key, '1', {
    expirationTtl: INDEXING_PENDING_TTL_SECONDS,
  });
}

async function clearCandidatePending(env: IndexingEnv, key: string): Promise<void> {
  await getIndexingStateStore(env).delete(key);
}

export async function queueDiscoveredSkillPaths(
  message: IndexingMessage,
  owner: string,
  repo: string,
  headSha: string,
  skillPaths: string[],
  env: IndexingEnv,
  treeData?: GitHubTreeResponse,
  treeIndex?: RepositoryTreeIndex
): Promise<number> {
  let queued = 0;
  const shouldUsePendingMarker = !message.forceReindex;

  const offset = Math.max(0, message.discoveryPathOffset ?? 0);
  const budgeted = Boolean(message.discoverySource && !message.submittedBy && !message.forceReindex);
  const budgetDay = Date.now();
  const needed = Math.min(25, skillPaths.length - offset) + (skillPaths.length > offset + 25 ? 1 : 0);
  if (needed <= 0) return 0;
  const dailyMax = Math.max(1, Math.min(5000, Number.parseInt(env.DISCOVERY_MAX_QUEUED_PER_DAY ?? '500', 10) || 500));
  const reserved = budgeted ? await reserveDiscoveryAllowance(env.DB, needed, dailyMax, budgetDay) : needed;
  if (reserved < Math.min(2, needed)) {
    if (budgeted) await releaseDiscoveryAllowance(env.DB, reserved, budgetDay);
    throw new DiscoveryBudgetExhausted('Daily discovery queue budget exhausted');
  }
  const pathLimit = Math.min(25, skillPaths.length - offset > reserved ? reserved - 1 : reserved);
  const batchPaths = skillPaths.slice(offset, offset + pathLimit);
  const resolvedTreeIndex = treeData ? (treeIndex ?? getOrBuildRepositoryTreeIndex(treeData)) : undefined;
  try {
  for (const discoveredSkillPath of batchPaths) {
    if (!discoveredSkillPath) continue;

    const processedKey = buildProcessedCandidateKey(owner, repo, discoveredSkillPath, headSha);
    const pendingKey = buildPendingCandidateKey(owner, repo, discoveredSkillPath, headSha, message);
    if (shouldUsePendingMarker && await wasCandidateProcessed(env, processedKey)) {
      await recordPersistedUserSubmissionForSource(
        env.DB,
        message,
        owner,
        repo,
        discoveredSkillPath
      );
      continue;
    }
    if (shouldUsePendingMarker && await wasCandidatePending(env, pendingKey)) {
      continue;
    }

    if (shouldUsePendingMarker) {
      await markCandidatePending(env, pendingKey);
    }

    try {
      const skillFilePath = treeData
        ? findSkillMdFilePathFromTree(treeData, discoveredSkillPath, resolvedTreeIndex)
        : undefined;
      await env.INDEXING_QUEUE.send({
        type: 'check_skill',
        repoOwner: owner,
        repoName: repo,
        skillPath: discoveredSkillPath,
        headSha, gitRef: headSha,
        ...(skillFilePath ? { skillFilePath } : {}),
        submittedBy: message.submittedBy,
        submittedAt: message.submittedAt,
        submissionUserId: message.submissionUserId,
        forceReindex: message.forceReindex,
        queuedAsPending: shouldUsePendingMarker,
        discoverySource: message.discoverySource,
        discoveryFingerprint: message.discoveryFingerprint,
      });
      queued++;
    } catch (error) {
      if (shouldUsePendingMarker) {
        await clearCandidatePending(env, pendingKey);
      }
      throw error;
    }
  }

  if (offset + batchPaths.length < skillPaths.length) {
    await env.INDEXING_QUEUE.send({ ...message, repoOwner: owner, repoName: repo,
      skillPath: undefined, skillFilePath: undefined, gitRef: headSha, headSha,
      discoveryPathOffset: offset + batchPaths.length });
    queued++;
  }
  return queued;
  } finally {
    if (budgeted) await releaseDiscoveryAllowance(env.DB, reserved - queued, budgetDay);
    if (queued && message.discoverySource) await recordDiscoveryStats(env.DB, message.discoverySource, { queued });
  }
}

// Use the existing repo/path index and a stable cursor. Never let an owner
// refresh turn into unrestricted discovery of newly added or hidden paths.
async function queueLinkedRefreshPaths(message: IndexingMessage, headSha: string, env: IndexingEnv) {
  const pageSize = 25;
  const { repoOwner, repoName, refreshOwnerId, refreshAfterPath } = message;
  const page = await env.DB.prepare(`
    SELECT id, COALESCE(skill_path, '') AS path, (commit_sha IS ? AND readme IS NULL) AS checkCache
    FROM skills WHERE repo_owner = ? AND repo_name = ? AND ${REFRESH_TARGET_SQL}
      ${refreshAfterPath === undefined ? '' : "AND COALESCE(skill_path, '') > ?"}
    ORDER BY COALESCE(skill_path, '') LIMIT ?
  `).bind(headSha, repoOwner, repoName, ...refreshTargetBindings(message),
    ...(refreshAfterPath === undefined ? [] : [refreshAfterPath]), pageSize + 1)
    .all<{ id: string; path: string; checkCache: number }>();

  // D1 may be ahead of R2 after an interrupted write. Check only metadata
  // for unchanged skills, in bounded groups, and leave healthy rows alone.
  const jobs: IndexingMessage[] = [];
  const refreshWithGithub = Boolean(env.ownerAuth);
  const rows = page.results.slice(0, pageSize);
  for (let i = 0; i < rows.length; i += R2_CACHE_CONCURRENCY) {
    const group = rows.slice(i, i + R2_CACHE_CONCURRENCY);
    const current = await Promise.all(group.map(async row => {
      if (!row.checkCache) return false;
      const stored = await env.R2.head(buildGithubSkillR2Key(repoOwner, repoName, row.path, 'SKILL.md'));
      return stored?.customMetadata?.commitSha === headSha && matchesSkillObject(stored, 'github', row.id);
    }));
    group.forEach(({ path }, index) => {
      if (!current[index]) jobs.push({
        type: 'check_skill', repoOwner, repoName, refreshOwnerId, skillPath: path, forceReindex: true,
        refreshActorId: message.refreshActorId, refreshOrgId: message.refreshOrgId, refreshWithGithub,
      });
    });
  }
  if (page.results.length > pageSize) {
    jobs.push({ ...message, refreshWithGithub, refreshAfterPath: page.results[pageSize - 1].path });
  }
  if (jobs.length) await env.INDEXING_QUEUE.sendBatch(jobs.map(body => ({ body })));
}

async function processMessage(
  message: IndexingMessage,
  env: IndexingEnv,
  batchContext: IndexingBatchContext
): Promise<void> {
  const { repoOwner, repoName, skillPath, forceReindex } = message;
  const ownerRefresh = message.refreshOwnerId !== undefined;
  const source = ownerRefresh
    ? 'owner-refresh'
    : message.submittedBy === 'trending-content-refresh'
      ? 'trending-content-refresh'
      : message.submittedBy
        ? 'user-submit'
        : (message.discoverySource || 'github-events');

  log.log(`Processing repo: ${repoOwner}/${repoName} (source: ${source}, skillPath: ${skillPath || 'root'})`, ownerRefresh ? '' : JSON.stringify(message));

  // Step 1: Get repository info. The public reader is request-scoped and is
  // only used when the authenticated GitHub path is unavailable.
  const requestedPublicReader = getPublicRepositoryReader(
    repoOwner,
    repoName,
    env,
    batchContext
  );
  const repo = await getRepoInfoCached(
    repoOwner,
    repoName,
    env,
    batchContext,
    requestedPublicReader
  );
  if (!repo) {
    log.log(`Repo not found: ${repoOwner}/${repoName}`);
    return;
  }

  if (repo.fork) {
    log.log(`Skipping fork: ${repoOwner}/${repoName}`);
    return;
  }

  // A repository may have been transferred or renamed while the job waited.
  if (ownerRefresh && (repo.owner?.id !== message.refreshOwnerId
    || repo.owner.login?.toLowerCase() !== repoOwner.toLowerCase()
    || repo.name?.toLowerCase() !== repoName.toLowerCase())) return;
  // Keep the exact D1/R2 identity after a case-only GitHub rename.
  const canonicalRepoOwner = ownerRefresh ? repoOwner : repo.owner?.login || repoOwner;
  const canonicalRepoName = ownerRefresh ? repoName : repo.name || repoName;
  const publicHeadReader = getPublicRepositoryReader(
    canonicalRepoOwner,
    canonicalRepoName,
    env,
    batchContext
  );

  if (canonicalRepoOwner !== repoOwner || canonicalRepoName !== repoName) {
    log.log(`Canonicalized repository identity: ${repoOwner}/${repoName} -> ${canonicalRepoOwner}/${canonicalRepoName}`);
    if (canonicalRepoOwner.toLowerCase() !== repoOwner.toLowerCase() || canonicalRepoName.toLowerCase() !== repoName.toLowerCase()) {
      const canonicalExcluded = await getRepositoryExclusion(env.DB, canonicalRepoOwner, canonicalRepoName);
      if (canonicalExcluded && (canonicalExcluded.reason !== 'upstream' || !await reopenPublicRepository(env.DB, canonicalRepoOwner, canonicalRepoName))) {
        log.log(`Skipping excluded canonical repository: ${canonicalRepoOwner}/${canonicalRepoName}`);
        return;
      }
    }
  }

  log.log(`Repo info fetched: ${canonicalRepoOwner}/${canonicalRepoName}, stars: ${repo.stargazers_count}, fork: ${repo.fork}`);

  // Step 2: Get latest commit SHA
  const defaultBranch = repo.default_branch || 'main';
  // Queue delivery is best-effort ordered. Always resolve the current branch
  // head so an older PushEvent cannot overwrite a newer indexed revision.
  const latestCommit = message.discoveryPathOffset && message.headSha
    ? { sha: message.headSha, branch: message.headSha }
    : await getOrCreateBatchPromise(
    batchContext.latestCommitByRepoRef,
    getRepoRefCacheKey(canonicalRepoOwner, canonicalRepoName, defaultBranch),
    () => getLatestCommitSha(
      canonicalRepoOwner,
      canonicalRepoName,
      env,
      defaultBranch,
      publicHeadReader
    )
  );
  if (!latestCommit) {
    log.log(`Failed to get latest commit SHA: ${canonicalRepoOwner}/${canonicalRepoName}`);
    return;
  }

  log.log(`Latest commit: ${latestCommit.sha} (branch: ${latestCommit.branch})`);
  if (ownerRefresh && skillPath === undefined) {
    await queueLinkedRefreshPaths(message, latestCommit.sha, env);
    return;
  }
  const publicReader = getPublicRepositoryReader(
    canonicalRepoOwner,
    canonicalRepoName,
    env,
    batchContext,
    latestCommit.sha
  );

  const processedCandidateKey = buildProcessedCandidateKey(
    canonicalRepoOwner,
    canonicalRepoName,
    skillPath || null,
    latestCommit.sha
  );
  const pendingCandidateKey = buildPendingCandidateKey(
    canonicalRepoOwner,
    canonicalRepoName,
    skillPath || null,
    latestCommit.sha,
    message
  );
  if (!forceReindex && !message.discoveryPathOffset && await wasCandidateProcessed(env, processedCandidateKey)) {
    await recordPersistedUserSubmissionForSource(
      env.DB,
      message,
      canonicalRepoOwner,
      canonicalRepoName,
      skillPath || null
    );
    if (message.queuedAsPending) {
      await clearCandidatePending(env, pendingCandidateKey);
    }
    log.log(`Skipping exact candidate already processed: ${processedCandidateKey}`);
    return;
  }

  let shouldMarkProcessed = false;
  let discoveredRepositorySkillPaths: string[] | null = null;
  let discoveredSkillFilePath = message.skillFilePath;
  let repositoryTree: RepositoryTreeData | null = null;
  let repositoryTreeIndex: RepositoryTreeIndex | null = null;
  const requestedRepoKey = getRepoCacheKey(repoOwner, repoName);

  try {
    if (!skillPath && !ownerRefresh) {
      try {
        repositoryTree = await getRepositoryTreeCached(
          canonicalRepoOwner,
          canonicalRepoName,
          latestCommit.sha,
          env,
          batchContext,
          publicReader,
          null,
          requestedRepoKey
        );
        repositoryTreeIndex = getBatchRepositoryTreeIndex(
          repositoryTree,
          batchContext,
          canonicalRepoOwner,
          canonicalRepoName,
          latestCommit.sha
        );
        discoveredRepositorySkillPaths = scanRepositorySkillPathsFromTree(repositoryTree, repositoryTreeIndex);
        discoveredSkillFilePath = findSkillMdFilePathFromTree(repositoryTree, null, repositoryTreeIndex);
        const queuedDiscoveredPaths = await queueDiscoveredSkillPaths(
          message,
          canonicalRepoOwner,
          canonicalRepoName,
          latestCommit.sha,
          discoveredRepositorySkillPaths.filter(Boolean),
          env,
          repositoryTree,
          repositoryTreeIndex
        );
        if (queuedDiscoveredPaths > 0) {
          log.log(`Queued ${queuedDiscoveredPaths} discovered nested skill paths for ${canonicalRepoOwner}/${canonicalRepoName}`);
        }

        if (message.discoveryPathOffset) { shouldMarkProcessed = true; return; }
        if (!discoveredRepositorySkillPaths.includes('')) {
          if (discoveredRepositorySkillPaths.length === 0) {
            log.log(`No SKILL.md found anywhere in repository: ${canonicalRepoOwner}/${canonicalRepoName}`);
          } else {
            log.log(`No root SKILL.md found in repository ${canonicalRepoOwner}/${canonicalRepoName}; nested skills were queued separately`);
          }
          shouldMarkProcessed = true;
          return;
        }
      } catch (scanError) {
        log.warn(`Failed to scan repository skill paths for ${canonicalRepoOwner}/${canonicalRepoName}`, scanError);
        throw scanError;
      }
    }

    // Step 3: Load the stored source/skill state once and derive update decisions from it.
    const existingSource = await getExistingSourceState(
      canonicalRepoOwner,
      canonicalRepoName,
      skillPath || null,
      env
    );
    const existingSkill = await getExistingSkillSnapshot(
      canonicalRepoOwner,
      canonicalRepoName,
      skillPath || null,
      env,
      ownerRefresh ? message : undefined
    );
    // OpenClaw uploads can occupy the same repository/path uniqueness key.
    if (existingSkill?.sourceType === 'upload') return;
    // The parent checks both commit and cache freshness. A child retry must repair
    // R2 or invalidate caches if the previous attempt already committed to D1.
    if (ownerRefresh && !existingSkill) return;
    const storedCommitSha = getStoredSourceCommitSha(existingSource) || existingSkill?.commitSha || null;
    const shouldFetchContent = forceReindex
      || !storedCommitSha
      || storedCommitSha !== latestCommit.sha;

    if (forceReindex) {
      log.log(`Force reindex requested for ${canonicalRepoOwner}/${canonicalRepoName}`);
    } else if (!storedCommitSha) {
      log.log(`No stored commit SHA for ${canonicalRepoOwner}/${canonicalRepoName}, needs full index`);
    } else if (storedCommitSha !== latestCommit.sha) {
      log.log(`Commit SHA changed: ${storedCommitSha} -> ${latestCommit.sha}`);
    } else {
      log.log(`Commit SHA unchanged: ${latestCommit.sha}, skipping content fetch`);
    }

    await getOrCreateBatchPromise(
      batchContext.syncedRepoMetrics,
      getRepoCacheKey(canonicalRepoOwner, canonicalRepoName),
      () => syncRepoMetricsForGithubSkills(env.DB, canonicalRepoOwner, canonicalRepoName,
        repo.stargazers_count, repo.forks_count)
    );

    if (!shouldFetchContent) {
      if (existingSkill) await recordPersistedUserSubmission(env.DB, message, existingSkill.id);
      shouldMarkProcessed = true;
      return;
    }

    // Step 4 & 5: Resolve SKILL.md from the single-pass repository tree index first
    // so we avoid a redundant Base64 JSON /contents REST call whenever the tree is available.
    if (!repositoryTree) {
      try {
        repositoryTree = await getRepositoryTreeCached(
          canonicalRepoOwner,
          canonicalRepoName,
          latestCommit.sha,
          env,
          batchContext,
          publicReader,
          skillPath || null,
          requestedRepoKey
        );
        repositoryTreeIndex = getBatchRepositoryTreeIndex(
          repositoryTree,
          batchContext,
          canonicalRepoOwner,
          canonicalRepoName,
          latestCommit.sha
        );
      } catch (treeLoadError) {
        if (env.ownerAuth?.unavailable()) throw treeLoadError;
        log.warn(`Tree lookup unavailable for ${canonicalRepoOwner}/${canonicalRepoName}; falling back to /contents`, treeLoadError);
        repositoryTree = null;
        repositoryTreeIndex = null;
      }
    }

    let skillMd: { path: string; sha: string; size: number; content?: string } | null = null;
    const normalizedRequestedPath = normalizeSkillPath(skillPath);
    const treeSkillMd = repositoryTreeIndex?.skillMdByDir.get(normalizedRequestedPath);

    if (
      treeSkillMd
      && (/^100(644|755)$/.test(treeSkillMd.mode) || Boolean(repositoryTree?.publicSnapshot))
    ) {
      skillMd = {
        path: treeSkillMd.path,
        sha: treeSkillMd.sha,
        size: treeSkillMd.size ?? 0,
      };
    } else if (repositoryTree && !repositoryTree.truncated) {
      log.log(`No SKILL.md found: ${canonicalRepoOwner}/${canonicalRepoName}${skillPath ? `/${skillPath}` : ''}`);
      shouldMarkProcessed = true;
      return;
    } else {
      const restSkillMd = await getSkillMd(
        canonicalRepoOwner,
        canonicalRepoName,
        latestCommit.sha,
        env,
        skillPath,
        publicReader,
        discoveredSkillFilePath
      );
      if (!restSkillMd && !skillPath && !ownerRefresh) {
        const repositorySkillPaths = discoveredRepositorySkillPaths || await scanRepositorySkillPaths(
          canonicalRepoOwner,
          canonicalRepoName,
          latestCommit.sha,
          env,
          batchContext,
          publicReader,
          null,
          requestedRepoKey
        );
        const discoveredSkillPaths = repositorySkillPaths.filter((candidatePath) => candidatePath);

        if (!repositorySkillPaths.includes('')) {
          if (discoveredRepositorySkillPaths === null && discoveredSkillPaths.length > 0) {
            const queuedDiscoveredPaths = await queueDiscoveredSkillPaths(
              message,
              canonicalRepoOwner,
              canonicalRepoName,
              latestCommit.sha,
              discoveredSkillPaths,
              env,
              repositoryTree || undefined,
              repositoryTreeIndex || undefined
            );
            if (queuedDiscoveredPaths > 0) {
              log.log(`Queued ${queuedDiscoveredPaths} discovered skill paths for ${canonicalRepoOwner}/${canonicalRepoName}`);
            }
          }

          if (discoveredSkillPaths.length === 0) {
            log.log(`No SKILL.md found anywhere in repository: ${canonicalRepoOwner}/${canonicalRepoName}`);
          } else {
            log.log(`No root SKILL.md found in repository ${canonicalRepoOwner}/${canonicalRepoName}; nested skills were queued separately`);
          }
          shouldMarkProcessed = true;
          return;
        }
      }

      if (restSkillMd) {
        skillMd = {
          path: restSkillMd.path,
          sha: restSkillMd.sha,
          size: restSkillMd.size,
          content: restSkillMd.content,
        };
      }
    }

    if (!skillMd) {
      log.log(`No SKILL.md found: ${canonicalRepoOwner}/${canonicalRepoName}${skillPath ? `/${skillPath}` : ''}`);
      shouldMarkProcessed = true;
      return;
    }

    log.log(`SKILL.md found: ${canonicalRepoOwner}/${canonicalRepoName}, path: ${skillMd.path}`);

    // Step 5: Fetch all files from directory using Tree API
    let directoryFiles: DirectoryFile[] = [];
    let textContents = new Map<string, string>();
    const previousFileShas = existingSkill
      ? extractStoredFileShas(
        existingSkill.fileStructure,
        `${canonicalRepoOwner}/${canonicalRepoName}${skillPath ? `/${skillPath}` : ''}`
      )
      : undefined;

    if (ownerRefresh) {
      // Do not re-use a stale legacy object when the D1 blob SHA has already advanced.
      previousFileShas?.delete('SKILL.md');
      previousFileShas?.delete('skill.md');
    }

    try {
      const treeForDirectory = repositoryTree || await getRepositoryTreeCached(
        canonicalRepoOwner,
        canonicalRepoName,
        latestCommit.sha,
        env,
        batchContext,
        publicReader,
        skillPath || null,
        requestedRepoKey
      );
      repositoryTree = treeForDirectory;
      if (!repositoryTreeIndex) {
        repositoryTreeIndex = getBatchRepositoryTreeIndex(
          treeForDirectory,
          batchContext,
          canonicalRepoOwner,
          canonicalRepoName,
          latestCommit.sha
        );
      }
      let prefetchedSkillMd: { path: string; content: string } | null = null;
      if (skillMd.content) {
        try {
          prefetchedSkillMd = {
            path: skillMd.path,
            content: decodeLimitedGitHubBase64Text(skillMd.content, skillMd.path, MAX_FILE_SIZE),
          };
        } catch {
          prefetchedSkillMd = null;
        }
      }
      const result = await fetchDirectoryFiles(
        canonicalRepoOwner,
        canonicalRepoName,
        skillPath || null,
        treeForDirectory,
        env,
        previousFileShas,
        publicReader,
        latestCommit.sha,
        prefetchedSkillMd,
        repositoryTreeIndex,
        existingSkill?.id,
        ownerRefresh
      );
      directoryFiles = result.files;
      textContents = result.textContents;
      if (!skillMd.sha) {
        const fetchedSkillMdMeta = directoryFiles.find((file) => file.path.toLowerCase() === 'skill.md');
        if (fetchedSkillMdMeta?.sha) {
          skillMd.sha = fetchedSkillMdMeta.sha;
        }
      }
    } catch (err) {
      // A transient upstream error must not replace a complete linked bundle
      // with only its markdown or mark the failed refresh as complete.
      if (ownerRefresh) throw err;
      log.error(`Failed to fetch directory files: ${canonicalRepoOwner}/${canonicalRepoName}`, err);
      // Fallback: just use SKILL.md content
      let skillMdContent = '';
      if (skillMd.content) {
        skillMdContent = decodeLimitedGitHubBase64Text(
          skillMd.content,
          skillMd.path,
          MAX_FILE_SIZE
        );
      } else {
        if (publicReader) {
          try {
            const publicFile = await publicReader.getFile(skillMd.path, MAX_FILE_SIZE);
            if (publicFile) {
              skillMdContent = new TextDecoder().decode(publicFile.bytes);
              if (!skillMd.sha) skillMd.sha = publicFile.blobSha;
            }
          } catch (publicError) {
            log.warn(`Public SKILL.md fallback failed for ${skillMd.path}`, publicError);
          }
        }

        if (!skillMdContent) {
          const rawSkillMd = await fetchRawGitHubText(
            canonicalRepoOwner,
            canonicalRepoName,
            latestCommit.sha,
            skillMd.path,
            {
              maxBytes: MAX_FILE_SIZE,
              expectedBlobSha: skillMd.sha || undefined,
              userAgent: 'SkillsCat-Indexing-Worker/1.0',
            }
          );
          if (rawSkillMd !== null) {
            skillMdContent = rawSkillMd;
          }
        }

        if (!skillMdContent && skillMd.sha) {
          if (skillMd.size > MAX_FILE_SIZE) {
            throw new Error(`GitHub blob exceeds ${MAX_FILE_SIZE} bytes: ${skillMd.path}`);
          }
          const blobData = await githubFetch<{ content: string; encoding: string }>(
            `https://api.github.com/repos/${canonicalRepoOwner}/${canonicalRepoName}/git/blobs/${encodeURIComponent(skillMd.sha)}`,
            {
              ...getIndexingAuth(env),
              apiVersion: env.GITHUB_API_VERSION,
              userAgent: 'SkillsCat-Indexing-Worker/1.0',
            }
          );
          if (blobData?.content && blobData.encoding === 'base64') {
            skillMdContent = decodeLimitedGitHubBase64Text(
              blobData.content,
              skillMd.path,
              MAX_FILE_SIZE
            );
          }
        }
      }
      if (!skillMdContent) {
        throw new Error(`SKILL.md content is unavailable: ${skillMd.path}`);
      }
      const fallbackFileSize = new TextEncoder().encode(skillMdContent).byteLength;
      if (fallbackFileSize > MAX_FILE_SIZE) {
        throw new Error(`SKILL.md exceeds ${MAX_FILE_SIZE} bytes: ${skillMd.path}`);
      }
      const lastSlash = skillMd.path.lastIndexOf('/');
      const fallbackFileName = lastSlash === -1 ? skillMd.path : skillMd.path.slice(lastSlash + 1);
      const fallbackRelativePath = fallbackFileName === 'skill.md' ? 'skill.md' : 'SKILL.md';
      textContents.set(fallbackRelativePath, skillMdContent);
      directoryFiles = [{
        path: fallbackRelativePath,
        sha: skillMd.sha,
        size: fallbackFileSize,
        type: 'text',
      }];
    }

    if (ownerRefresh && directoryFiles.some(file => file.type === 'text' && !textContents.has(file.path))) {
      throw new Error('Incomplete GitHub refresh bundle');
    }

    // Match the spelling selected by the Git tree, including mixed-case entry files.
    const markdownPath = skillMd.path.split('/').at(-1) || 'SKILL.md';
    const skillMdContent = textContents.get(markdownPath) || textContents.get('SKILL.md') || textContents.get('skill.md') || '';
    if (!skillMdContent) {
      log.error('SKILL.md content not found in fetched files');
      shouldMarkProcessed = true;
      return;
    }

    log.log(`SKILL.md content length: ${skillMdContent.length} chars`);

    // Step 6: Parse YAML frontmatter once and share pre-sliced body across downstream consumers
    const parsedSkillMd = parseSkillFrontmatter(skillMdContent);
    const { frontmatter } = parsedSkillMd;
    if (frontmatter) {
      log.log(`Frontmatter parsed: name=${frontmatter.name}, description=${frontmatter.description?.slice(0, 50)}..., tags=${frontmatter.metadata?.tags}`);
    }

    const canReusePreSlicedBody =
      frontmatter !== null
      && !skillMdContent.startsWith('\uFEFF')
      && !parsedSkillMd.body.trimStart().startsWith('---');

    const skillMetadata = resolveSkillMetadata(repo, parsedSkillMd);
    const { fullHash, normalizedHash } = await computeSkillMdHashes(skillMdContent);
    const { bundleExactHash: exactBundleFingerprint, bundleManifestHash } =
      await computeBundleHashes(directoryFiles, normalizedHash);
    const { lastCommitAt, firstCommitAt } = await getOrCreateBatchPromise(
      batchContext.skillCommitDatesByPath,
      getSkillCommitDatesCacheKey(canonicalRepoOwner, canonicalRepoName, skillMd.path),
      () => getSkillCommitDates(
        canonicalRepoOwner,
        canonicalRepoName,
        skillMd.path,
        latestCommit.sha,
        env,
        publicReader,
        { skipFirstCommit: existingSkill?.skillMdFirstCommitAt != null }
      )
    );
    const persistenceMetadata: SkillPersistenceMetadata = {
      contentHash: fullHash,
      lastCommitAt,
      skillMdFirstCommitAt: firstCommitAt,
      repoCreatedAt: repo.created_at ? new Date(repo.created_at).getTime() : null,
    };
    const mergedPersistenceMetadata = mergeSkillPersistenceMetadata(existingSkill, persistenceMetadata);
    const opening = getReadmeOpeningSource(
      canReusePreSlicedBody ? parsedSkillMd.body : skillMdContent,
      skillMdContent.length
    );
    const fileStructure: FileStructure = {
      ...(opening ? { readmeOpening: { hash: fullHash, markdown: opening } } : {}),
      commitSha: latestCommit.sha,
      indexedAt: new Date().toISOString(),
      files: directoryFiles,
      fileTree: buildFileTree(directoryFiles),
    };
    const securityContentFingerprint = await buildSecurityContentFingerprint(directoryFiles);

    const source = await getOrCreateSkillSource(
      canonicalRepoOwner,
      canonicalRepoName,
      skillPath || null,
      env,
      {
        visibleSkillId: existingSkill?.id ?? null,
        currentCommitSha: storedCommitSha,
      },
      existingSource
    );
    const { snapshot, snapshotState } = await getOrCreateSkillSnapshot({
      bundleExactFingerprint: exactBundleFingerprint,
      bundleSemanticFingerprint: bundleManifestHash,
      skillMdBlobSha: skillMd.sha || null,
      skillMdNormalizedSha256: normalizedHash,
    }, env.DB);

    const currentCanonicalCandidate = buildCanonicalCandidateForSource({
      sourceId: source.id,
      slug: buildSourceCandidateSlug(
        canonicalRepoOwner,
        canonicalRepoName,
        skillPath || null,
        existingSkill?.slug
      ),
      repo,
      skillPath: skillPath || null,
      persistenceMetadata: mergedPersistenceMetadata,
      sourceCreatedAt: source.createdAt,
      sourceIndexedAt: Date.now(),
    });
    const existingCanonicalCandidate = buildCanonicalCandidateFromSnapshotState(snapshotState);
    const currentOwnsSnapshot = !existingCanonicalCandidate
      || existingCanonicalCandidate.id === source.id
      || compareCanonicalSkillCandidates(currentCanonicalCandidate, existingCanonicalCandidate) < 0;

    let lineageRootSnapshotId = source.lineageRootSnapshotId;
    if (!lineageRootSnapshotId) {
      if (snapshotState.canonicalSourceId && snapshotState.canonicalSourceId !== source.id) {
        lineageRootSnapshotId = snapshotState.canonicalSourceLineageRootSnapshotId
          || await getSourceLineageRootSnapshotId(snapshotState.canonicalSourceId, env.DB)
          || snapshot.id;
      } else {
        lineageRootSnapshotId = snapshot.id;
      }
    }

    const versionRelationType = determineSkillVersionRelationType({
      sourceId: source.id,
      currentSnapshotId: snapshot.id,
      lineageRootSnapshotId,
      canonicalSourceId: currentOwnsSnapshot ? source.id : snapshotState.canonicalSourceId,
    });
    const versionRecord = await syncSkillVersion({
      db: env.DB,
      source,
      snapshotId: snapshot.id,
      commitSha: latestCommit.sha,
      commitAt: mergedPersistenceMetadata.lastCommitAt ?? mergedPersistenceMetadata.skillMdFirstCommitAt,
      versionStartedAt: mergedPersistenceMetadata.lastCommitAt ?? mergedPersistenceMetadata.skillMdFirstCommitAt,
      relationType: versionRelationType,
    });

    if (!currentOwnsSnapshot) {
      await updateSkillSourceState(env.DB, {
        sourceId: source.id,
        visibleSkillId: null,
        currentSnapshotId: snapshot.id,
        currentCommitSha: latestCommit.sha,
        latestVersionId: versionRecord.id,
        lineageRootSnapshotId,
      });

      if (existingSkill) {
        await deleteSkillArtifactsAndInvalidateCaches({
          db: env.DB,
          r2: env.R2,
          indexNow: {
            env,
          },
          skill: {
            id: existingSkill.id,
            slug: existingSkill.slug,
            sourceType: existingSkill.sourceType,
            repoOwner: existingSkill.repoOwner,
            repoName: existingSkill.repoName,
            skillPath: existingSkill.skillPath,
          },
        });
        log.log(`Removed duplicate visible skill ${existingSkill.slug}; kept snapshot history on source ${source.id}`);
      } else {
        log.log(`Recorded duplicate-only source history for ${canonicalRepoOwner}/${canonicalRepoName}${skillPath ? `/${skillPath}` : ''}`);
      }

      shouldMarkProcessed = true;
      return;
    }

    const repoKey = getRepoCacheKey(canonicalRepoOwner, canonicalRepoName);
    let reader = batchContext.licenseReaders.get(repoKey);
    if (!reader) {
      reader = new GithubLicenseReader(canonicalRepoOwner, canonicalRepoName, { ...getIndexingAuth(env), maxRetries: 0 });
      batchContext.licenseReaders.set(repoKey, reader);
    }
    const licenseTree = repositoryTree?.publicSnapshot ? null : repositoryTree;
    const licenseTreeIndex = licenseTree ? repositoryTreeIndex : null;
    const license = await reader.review(latestCommit.sha, skillPath || '', licenseTree ? {
      tree: licenseTree, treeIndex: licenseTreeIndex, markdown: skillMdContent, contents: textContents,
    } : undefined).catch((error): LicenseAssessment => {
      if (env.ownerAuth?.unavailable()) throw error;
      log.warn(`License review deferred for ${repoKey}`, error);
      return { status: 'pending', label: null, source: 'github_unavailable' };
    });

    if (env.ownerAuth?.unavailable()) throw new Error('GitHub refresh authorization unavailable');
    if (license.status !== 'pending') {
      await reader.observeCurrentRoot(
        env.DB,
        latestCommit.sha,
        batchContext.startedAt,
        existingSkill?.inheritedLicenseSource,
        licenseTree,
        licenseTreeIndex
      );
    }

    let skillId: string | null = existingSkill?.id ?? null;
    let skillSlug: string | null = existingSkill?.slug ?? null;
    let isBrandNewSkillRow = false;
    let resolvedExistingTier: string | null = existingSkill?.tier ?? null;

    if (existingSkill) {
      const updatedId = await updateSkill(
        existingSkill.id,
        skillMetadata,
        mergedPersistenceMetadata,
        latestCommit.sha,
        fileStructure,
        env, license, repoKey, ownerRefresh ? message : undefined
      );
      if (!updatedId) {
        const excluded = await getRepositoryExclusion(env.DB, canonicalRepoOwner, canonicalRepoName);
        if (excluded) {
          log.log(`Skipping excluded skill update: ${canonicalRepoOwner}/${canonicalRepoName}`);
          return;
        }
        throw new Error(`Deferred skill update for ${canonicalRepoOwner}/${canonicalRepoName} after concurrent license or visibility change`);
      }
      skillId = updatedId;
      skillSlug = existingSkill.slug;
      log.log(`Updated canonical skill: ${skillId}`);
    } else {
      // A matching GitHub bundle is a separate source. Never convert a private
      // upload or reuse its grants, even when both have the same author.
      const authorId = await upsertAuthor(repo, env);
      log.log(`Author upserted: ${authorId}`);
      let createResult;
      try {
        createResult = await createSkill(
          repo,
          skillMetadata,
          env,
          persistenceMetadata,
          latestCommit.sha,
          fileStructure,
          skillPath,
          frontmatter, license
        );
      } catch (err) {
        if (err instanceof Error && err.message === 'Repository excluded from indexing') {
          const excluded = await getRepositoryExclusion(env.DB, canonicalRepoOwner, canonicalRepoName);
          if (excluded) {
            log.log(`Skipping excluded skill creation: ${canonicalRepoOwner}/${canonicalRepoName}`);
            return;
          }
        }
        throw err;
      }
      skillId = createResult.id;
      skillSlug = createResult.slug;

      if (createResult.existingSnapshot) {
        if (createResult.existingSnapshot.sourceType === 'upload') return;
        resolvedExistingTier = createResult.existingSnapshot.tier ?? null;
        const createMergedPersistenceMetadata = mergeSkillPersistenceMetadata(
          createResult.existingSnapshot,
          persistenceMetadata
        );
        const updatedId = await updateSkill(
          createResult.id,
          skillMetadata,
          createMergedPersistenceMetadata,
          latestCommit.sha,
          fileStructure,
          env, license, repoKey
        );
        if (!updatedId) {
          const excluded = await getRepositoryExclusion(env.DB, canonicalRepoOwner, canonicalRepoName);
          if (excluded) {
            log.log(`Skipping excluded raced skill update: ${canonicalRepoOwner}/${canonicalRepoName}`);
            return;
          }
          throw new Error(`Deferred raced skill update for ${canonicalRepoOwner}/${canonicalRepoName} after concurrent license or visibility change`);
        }
        skillId = updatedId;
        skillSlug = createResult.existingSnapshot.slug;
      } else {
        isBrandNewSkillRow = true;
        const source = message.discoverySource ?? (message.submittedBy === 'trending-content-refresh' ? 'trending-content-refresh' : 'user-submit');
        batchContext.newSkillsBySource.set(source, (batchContext.newSkillsBySource.get(source) ?? 0) + 1);
        batchContext.pendingDiscoveryInvalidation = true;
      }

      log.log(`Created canonical skill: ${skillId}`);
    }

    if (!skillId) {
      throw new Error(`Visible canonical skill missing for ${canonicalRepoOwner}/${canonicalRepoName}`);
    }

    const lineageRootSnapshot = lineageRootSnapshotId === snapshot.id
      ? {
        canonicalSourceId: source.id,
        canonicalSkillId: skillId,
        canonicalSlug: skillSlug,
        canonicalRepoOwner: canonicalRepoOwner,
        canonicalRepoName: canonicalRepoName,
        canonicalSkillPath: skillPath || '',
        canonicalCommitSha: latestCommit.sha,
      }
      : await getSnapshotCanonicalStateById(lineageRootSnapshotId, env.DB);
    const originMetadata = resolveVisibleSkillOriginMetadata({
      sourceId: source.id,
      currentSnapshotId: snapshot.id,
      lineageRootSnapshotId,
      lineageRootSnapshot,
    });

    const qualityInput =
      canReusePreSlicedBody && skillMdContent.length <= QUALITY_MAX_CONTENT_CHARS
        ? parsedSkillMd.body
        : skillMdContent;

    await updateVisibleSkillLineageMetadata(env.DB, {
      skillId,
      sourceId: source.id,
      currentSnapshotId: snapshot.id,
      currentVersionId: versionRecord.id,
      origin: originMetadata,
      commitSha: latestCommit.sha,
      quality: assessSkillQuality(qualityInput, directoryFiles.map((file) => file.path)),
    });
    await updateSkillSourceState(env.DB, {
      sourceId: source.id,
      visibleSkillId: skillId,
      currentSnapshotId: snapshot.id,
      currentCommitSha: latestCommit.sha,
      latestVersionId: versionRecord.id,
      lineageRootSnapshotId,
    });
    await updateSnapshotCanonicalState(env.DB, {
      snapshotId: snapshot.id,
      canonicalSourceId: source.id,
      canonicalSkillId: skillId,
      canonicalSlug: skillSlug,
      canonicalRepoOwner: canonicalRepoOwner,
      canonicalRepoName: canonicalRepoName,
      canonicalSkillPath: skillPath || '',
      canonicalVersionId: versionRecord.id,
      canonicalCommitSha: latestCommit.sha,
      canonicalCommitAt: mergedPersistenceMetadata.skillMdFirstCommitAt,
    });
    await recordPersistedUserSubmission(env.DB, message, skillId);

    if (
      snapshotState.canonicalSourceId
      && snapshotState.canonicalSourceId !== source.id
      && snapshotState.candidateSkillId
      && snapshotState.candidateSlug
      && snapshotState.canonicalSourceCurrentSnapshotId === snapshot.id
      && snapshotState.canonicalSourceVisibleSkillId === snapshotState.candidateSkillId
    ) {
      await deleteSkillArtifactsAndInvalidateCaches({
        db: env.DB,
        r2: env.R2,
        indexNow: {
          env,
        },
        skill: {
          id: snapshotState.candidateSkillId,
          slug: snapshotState.candidateSlug,
          sourceType: snapshotState.candidateSourceType || 'github',
          repoOwner: snapshotState.candidateRepoOwner,
          repoName: snapshotState.candidateRepoName,
          skillPath: snapshotState.candidateSkillPath,
        },
      });
      await clearSkillSourceVisibleSkillId(env.DB, snapshotState.canonicalSourceId);
      log.log(`Replaced canonical duplicate source ${snapshotState.canonicalSourceId} with ${source.id}`);
    }

    await storeSkillHashes(env.DB, skillId, {
      fullHash,
      normalizedHash,
      bundleExactHash: exactBundleFingerprint,
      bundleManifestHash,
    });
    log.log(`Stored skill hashes for ${skillId}`);

    // Save tags from frontmatter (including keywords alias)
    let tags: string[] = [];
    const tagsString = frontmatter?.metadata?.tags || frontmatter?.keywords;
    if (tagsString) {
      tags = await saveSkillTags(skillId, tagsString, env);
    }

    // Extract categories from frontmatter for direct classification
    const frontmatterCategories = extractFrontmatterCategories(frontmatter);
    if (frontmatterCategories.length > 0) {
      log.log(`Frontmatter categories extracted: ${frontmatterCategories.join(', ')}`);
    }

    // Step 8: Cache all text files to R2
    const r2Path = buildGithubSkillR2Key(
      canonicalRepoOwner,
      canonicalRepoName,
      skillPath || null,
      'SKILL.md'
    );

    try {
      await cacheDirectoryFiles(
        skillId,
        canonicalRepoOwner,
        canonicalRepoName,
        skillPath || null,
        textContents,
        latestCommit.sha,
        directoryFiles,
        env
      );
      log.log(`Cached ${textContents.size} files to R2`);
    } catch (r2Error) {
      log.error(`Failed to cache files to R2: ${canonicalRepoOwner}/${canonicalRepoName}`, r2Error);
      throw r2Error;
    }

    // Step 9: Run deterministic classification inline when no AI generation is needed
    const deterministicClassification = resolveDeterministicClassification({
      frontmatterCategories,
      stars: repo.stargazers_count,
      tier: resolvedExistingTier,
      skillMdContent,
      tags,
    });

    if (deterministicClassification) {
      const affectedCategorySlugs = await persistSkillClassification(
        env.DB,
        skillId,
        deterministicClassification.result,
        deterministicClassification.method,
        {
          sourceHash: fullHash,
          updatedAt: mergedPersistenceMetadata.lastCommitAt ?? Date.now(),
          skipPreviousCategoriesRead: isBrandNewSkillRow,
          skipMarkRecommendDirty: true,
        }
      );
      for (const categorySlug of affectedCategorySlugs) {
        batchContext.affectedCategorySlugs.add(categorySlug);
      }
      if (isIndexNowEnabled(env) && affectedCategorySlugs.length > 0) {
        for (const url of buildIndexNowCategoryUrls(affectedCategorySlugs, env)) {
          batchContext.indexNowUrls.add(url);
        }
      }
      log.log(
        `Saved inline ${deterministicClassification.method} classification for ${skillId}: ${deterministicClassification.result.categories.join(', ')}`
      );
    }

    const version = mergedPersistenceMetadata.lastCommitAt;
    await invalidateSkillCaches(
      skillId,
      skillSlug,
      env,
      canonicalRepoOwner,
      canonicalRepoName,
      version !== null && version === existingSkill?.lastCommitAt ? {
        updatedAt: version,
        paths: [
          'SKILL.md',
          ...(forceReindex && previousFileShas ? previousFileShas.keys() : []),
          ...directoryFiles
            .filter(file => file.type === 'text' && (forceReindex || previousFileShas?.get(file.path) !== file.sha))
            .map(file => file.path),
        ],
      } : null
    );

    if (isIndexNowEnabled(env)) {
      try {
        const indexNowTarget = await loadIndexNowSkillTarget(env.DB, skillId);
        if (indexNowTarget) {
          for (const url of buildIndexNowSkillUrls(indexNowTarget, env)) {
            batchContext.indexNowUrls.add(url);
          }
        }
      } catch (indexNowError) {
        log.error(`Failed to prepare IndexNow update for ${skillId}`, indexNowError);
      }
    }

    // Mark recommend candidates dirty after content/tags/metadata updates.
    await markRecommendDirty(env.DB, skillId);
    await markSkillSecurityDirty(env.DB, {
      skillId,
      contentFingerprint: securityContentFingerprint,
    });

    // Step 10: Only enqueue to classification worker when AI inference is required
    if (!deterministicClassification) {
      // Make text discoverable even if AI classification is delayed or unavailable.
      // Saving categories will mark the document again if it has since been indexed.
      await markSearchDirty(env.DB, skillId);
      const normalizedExistingTier = normalizeSkillTier(resolvedExistingTier);
      const classificationMessage: ClassificationMessage & {
        tags?: string[];
        stars?: number;
        tier?: SkillTier | null;
      } = {
        type: 'classify',
        skillId,
        ...(skillSlug ? { skillSlug } : {}),
        repoOwner: canonicalRepoOwner,
        repoName: canonicalRepoName,
        skillMdPath: r2Path,
        sourceHash: fullHash,
        stars: repo.stargazers_count,
        ...(normalizedExistingTier ? { tier: normalizedExistingTier } : {}),
      };

      if (frontmatterCategories.length > 0) {
        classificationMessage.frontmatterCategories = frontmatterCategories;
      }

      if (tags.length > 0) {
        classificationMessage.tags = tags;
      }

      log.log(`Sending to classification queue: ${skillId}`);
      try {
        await env.CLASSIFICATION_QUEUE.send(classificationMessage);
        log.log(`Successfully sent to classification queue: ${skillId}`);
      } catch (classificationError) {
        log.error(`Failed to send to classification queue: ${skillId}`, classificationError);
        throw classificationError;
      }
    }

    try {
      await queueSecurityAnalysis(
        env.SECURITY_ANALYSIS_QUEUE,
        buildSecurityAnalysisMessage(skillId, 'content_update', 'free')
      );
      log.log(`Successfully queued security analysis for: ${skillId}`);
    } catch (securityError) {
      log.error(`Failed to queue security analysis: ${skillId}`, securityError);
      throw securityError;
    }

    shouldMarkProcessed = true;
  } finally {
    if (shouldMarkProcessed && !forceReindex) {
      if (message.queuedAsPending) {
        await clearCandidatePending(env, pendingCandidateKey);
      }
      await markCandidateProcessed(env, processedCandidateKey);
    }
  }
}

export default {
  async queue(
    batch: MessageBatch<IndexingMessage>,
    env: WorkerEnv,
    ctx: ExecutionContext
  ): Promise<void> {
    setCacheVersion(env.CACHE_VERSION);
    if (batch.queue !== PRIORITY_INDEXING_QUEUE) {
      // A misrouted refresh must never bypass the owner's authorization check.
      const messages = batch.messages.filter(message => {
        if (message.body.refreshOwnerId === undefined && message.body.refreshActorId === undefined) return true;
        log.error('Owner refresh received outside priority queue');
        message.ack();
        return false;
      });
      if (messages.length) await runIndexingBatch({ messages }, env, ctx);
      return;
    }

    // Only the dedicated consumer may use a user's grant. Keep tree, license
    // and metadata memoization scoped to the requester and repository.
    const groups = new Map<string, Message<IndexingMessage>[]>();
    for (const message of batch.messages) {
      const job = message.body;
      if (!job.refreshActorId || !job.refreshOwnerId || job.type !== 'check_skill') {
        message.ack();
        continue;
      }
      const key = JSON.stringify([job.refreshActorId, job.refreshOrgId, job.refreshOwnerId, job.repoOwner, job.repoName, job.refreshWithGithub]);
      const group = groups.get(key) ?? [];
      group.push(message);
      groups.set(key, group);
    }
    for (const messages of groups.values()) {
      try {
        const authorization = await authorizeOwnerRefresh(env, messages[0].body);
        if (authorization === 'denied') {
          for (const message of messages) message.ack();
          continue;
        }
        // Children, cursor continuations and quota deferrals stay on this queue.
        await runIndexingBatch({ messages }, {
          ...env,
          INDEXING_QUEUE: env.PRIORITY_INDEXING_QUEUE,
          ownerAuth: authorization === 'platform' ? undefined : authorization,
          // The reserve held back from discovery is available to manual requests.
          GITHUB_INDEXING_REST_RESERVE: '0',
        }, ctx);
      } catch {
        log.error('Priority refresh group could not run');
        for (const message of messages) message.retry({ delaySeconds: getQueueRetryDelaySeconds(null) });
      }
    }
  },
};

async function runIndexingBatch(
  batch: Pick<MessageBatch<IndexingMessage>, 'messages'>,
  env: IndexingEnv,
  ctx: ExecutionContext
): Promise<void> {
  log.log(`Processing batch of ${batch.messages.length} messages`);
  const sharedRateLimitKV = getGitHubRateLimitKVFromEnv(env);
  const runtimeEnv = withGitHubRateLimitKVOverride(
    env,
    isDurableObjectKvStore(sharedRateLimitKV)
      ? createMemoizedDurableObjectKvStore(sharedRateLimitKV)
      : sharedRateLimitKV
  );
  const seenInBatch = new Map<string, { queuedAsPending: boolean }>();
  const messagesToProcess: Message<IndexingMessage>[] = [];
  const duplicateCompletions = new Map<string, number>();

  for (const message of batch.messages) {
    const dedupKey = getMessageDedupKey(message.body);
    const seenState = seenInBatch.get(dedupKey);

    if (!shouldProcessDuplicateBatchMessage(message.body, seenState)) {
      log.log(`Skipping duplicate message in batch: ${dedupKey}`);
      if (message.body.discoverySource) duplicateCompletions.set(message.body.discoverySource, (duplicateCompletions.get(message.body.discoverySource) ?? 0) + 1);
      message.ack();
      continue;
    }

    seenInBatch.set(dedupKey, {
      queuedAsPending: Boolean(seenState?.queuedAsPending || message.body.queuedAsPending),
    });
    messagesToProcess.push(message);
  }

  for (const [source, completed] of duplicateCompletions) await recordDiscoveryStats(env.DB, source, { completed });
  if (messagesToProcess.length === 0) {
    return;
  }

  const batchContext = createIndexingBatchContext();
  batchContext.waitUntil = ctx?.waitUntil?.bind(ctx);
  const byRepo = new Map<string, Message<IndexingMessage>[]>();
  for (const message of messagesToProcess) {
    const key = getRepoCacheKey(message.body.repoOwner, message.body.repoName);
    const group = byRepo.get(key) ?? [];
    group.push(message);
    byRepo.set(key, group);
    batchContext.repoMessageCounts.set(key, group.length);
  }

  // Hold only the repository currently being processed. Reserve platform
  // quota after acquiring the lease so a competing consumer costs no budget.
  // Cloudflare caps queue invocations at 15 minutes, shorter than the lease.
  const leases = createDurableObjectKvStore(env.STATE_DO, { objectName: 'rate-limit-global' });
  const leaseSeconds = 16 * 60;
  const completedBySource = new Map<string, number>();
  const failedBySource = new Map<string, number>();
  const fallback: Message<IndexingMessage>[] = [];
  for (const [repo, group] of byRepo) {
    const leaseKey = 'indexing-lease:v1:' + repo;
    if (leases) {
      const lease = await leases.putIfChanged(leaseKey, JSON.stringify({ updatedAtEpochMs: Date.now() }), {
        expirationTtl: leaseSeconds, noopWithinMs: leaseSeconds * 1000, ignoreFields: ['updatedAtEpochMs'],
      }).catch(() => null);
      if (!lease?.written) {
        for (const message of group) {
          const attempt = message.attempts ?? 1;
          message.retry({ delaySeconds: attempt === 1 ? 5 : attempt === 2 ? 60 : leaseSeconds });
        }
        byRepo.delete(repo);
        continue;
      }
    }
    try {
      if (!env.ownerAuth) {
        let admission: IndexingRateLimitAdmission;
        try {
          admission = await reserveIndexingRateLimitBudget(runtimeEnv, group.length);
        } catch (error) {
          log.warn('GitHub rate limit admission check failed; deferring the batch', error);
          admission = {
            allowed: false,
            status: 'error',
            remaining: null,
            required: null,
            resetAtEpochSec: null,
            retryAtEpochSec: null,
          };
        }
        if (!admission.allowed) {
          // Preserve per-message backoff in a single send for all remaining repositories.
          const pending = [...byRepo.values()].flat();
          const retryAt = admission.status === 'insufficient' ? admission.retryAtEpochSec : null;
          const delay = await deferIndexingMessagesForBudget(pending, runtimeEnv, retryAt);
          log.warn(`Deferring indexing for GitHub core budget: status=${admission.status}, remaining=${admission.remaining}, required=${admission.required}, retry_in=${delay}s`);
          break;
        }
      }
      for (const message of group) {
        if (env.ownerAuth?.unavailable()) {
          fallback.push(message);
          continue;
        }
        try {
          if (!message.body.forceReindex) {
            log.log(`Processing deduped queue candidate: ${getMessageDedupKey(message.body)}`);
          }
          log.log(`Processing message ID: ${message.id}`);
          await processMessage(message.body, runtimeEnv, batchContext);
          if (env.ownerAuth?.unavailable()) {
            fallback.push(message);
            continue;
          }
          message.ack();
          if (message.body.discoverySource) completedBySource.set(message.body.discoverySource, (completedBySource.get(message.body.discoverySource) ?? 0) + 1);
          log.log(`Message acknowledged: ${message.id}`);
        } catch (error) {
          if (env.ownerAuth?.unavailable()) {
            fallback.push(message);
            continue;
          }
          if (message.body.discoverySource) failedBySource.set(message.body.discoverySource, (failedBySource.get(message.body.discoverySource) ?? 0) + 1);
          log.error(`Error processing message ${message.id}:`, error);
          const delaySeconds = error instanceof DiscoveryBudgetExhausted
            ? Math.min(43200, Math.max(60, Math.ceil((86400000 - Date.now() % 86400000) / 1000)))
            : getQueueRetryDelaySeconds(null);
          message.retry({ delaySeconds });
          log.log(`Message scheduled for retry in ${delaySeconds}s: ${message.id}`);
        }
      }
    } finally {
      byRepo.delete(repo);
      if (leases) await leases.delete(leaseKey).catch(() => log.warn('Could not release indexing lease', repo));
    }
  }

  if (fallback.length) {
    // Switch only once. The new delivery will recheck ownership and use
    // platform admission without hitting a revoked or rate-limited grant again.
    try {
      await env.PRIORITY_INDEXING_QUEUE.sendBatch(fallback.map(({ body }) => ({
        body: { ...body, refreshWithGithub: false },
      })));
      for (const message of fallback) message.ack();
    } catch {
      for (const message of fallback) message.retry({ delaySeconds: getQueueRetryDelaySeconds(null) });
    }
  }
  if (batchContext.pendingDiscoveryInvalidation) {
    await invalidatePublicDiscoveryCaches(`indexing batch (${batch.messages.length} messages)`);
  }
  if (batchContext.affectedCategorySlugs.size > 0) {
    try {
      await invalidateCategoryCaches(batchContext.affectedCategorySlugs);
    } catch (error) {
      log.error('Failed to invalidate category caches after inline classification:', error);
    }
  }
  if (batchContext.newSkillsBySource.size && env.R2) await env.R2.delete(TRENDING_SNAPSHOT_KEY);
  for (const source of new Set([...completedBySource.keys(), ...failedBySource.keys(), ...batchContext.newSkillsBySource.keys()])) {
    await recordDiscoveryStats(env.DB, source, { completed: completedBySource.get(source), failed: failedBySource.get(source), indexed: batchContext.newSkillsBySource.get(source) });
  }
  log.log(JSON.stringify({ event: 'indexing_yield', indexed: Object.fromEntries(batchContext.newSkillsBySource), completed: Object.fromEntries(completedBySource), failed: Object.fromEntries(failedBySource) }));
  if (isIndexNowEnabled(env) && batchContext.indexNowUrls.size > 0) {
    scheduleIndexNowSubmission({
      env: runtimeEnv,
      urls: [...batchContext.indexNowUrls],
      source: `indexing:batch:${batch.messages.length}`,
      waitUntil: ctx.waitUntil.bind(ctx),
    });
  }
}
