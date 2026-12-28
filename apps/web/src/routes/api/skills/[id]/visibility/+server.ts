import { buildMarkSearchDocumentDirtyStatement, buildRemoveSearchDocumentStatements } from '$lib/server/ranking/search-precompute';
import { getHomeSnapshotR2Key } from '$lib/server/cache/home-snapshot';
import { revokePublicDiscoveryStatements } from '$lib/server/cache/license-discovery';
import { ACTIVE_GITHUB_SOURCE_SQL, saveSkillVisibilityPreference } from '$lib/server/skill/github-index-policy';
import { TRENDING_SNAPSHOT_KEY } from '$lib/server/ranking/trending-snapshot';
import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getGitHubRateLimitKVFromEnv, getGitHubRequestAuthFromEnv } from '$lib/server/github-client/env';
import { invalidateCache } from '$lib/server/cache';
import { getCategoryPageCacheInvalidationKeys } from '$lib/server/cache/categories';
import { getAuthContext, requireSubmitPublishScope } from '$lib/server/auth/middleware';
import { canManageSkill } from '$lib/server/auth/permissions';
import { getRepo } from '$lib/server/github-client/rest';
import {
  buildIndexNowSkillUrls,
  resolveIndexNowOwnerHandle,
  scheduleIndexNowSubmission,
} from '$lib/server/seo/indexnow';
import { isSeoIndexableSkill } from '$lib/seo/indexability';
import { syncCategoryPublicStats } from '$lib/server/db/business/stats';
import { invalidateOpenClawSkillCaches } from '$lib/server/openclaw/cache';

async function readVisibilityBody(request: Request): Promise<{
  visibility?: unknown;
  repoUrl?: unknown;
}> {
  let value: unknown;
  try {
    value = await request.json();
  } catch {
    throw error(400, 'Invalid JSON body');
  }

  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw error(400, 'JSON body must be an object');
  }

  return value as { visibility?: unknown; repoUrl?: unknown };
}

async function runVisibilityUpdate(
  db: D1Database,
  statement: D1PreparedStatement,
  skillId: string,
  orgId: string | null,
  now: number,
  extraStatements: D1PreparedStatement[] = [],
  preStatements: D1PreparedStatement[] = []
): Promise<void> {
  // Keep all visibility mutations in one atomic D1 batch, while guarding every
  // follow-up statement with ACTIVE_GITHUB_SOURCE_SQL so a 409 conflict never
  // commits side-effect mutations.
  const statements = [...preStatements, statement, ...extraStatements];
  if (orgId) {
    statements.push(db.prepare(`
      UPDATE organizations SET updated_at = ?
      WHERE EXISTS (SELECT 1 FROM skills WHERE id = ? AND ${ACTIVE_GITHUB_SOURCE_SQL}) AND id = ?
    `).bind(now, skillId, orgId));
  }
  const updateIndex = preStatements.length;
  const result = statements.length === 1 ? await statement.run() : (await db.batch(statements))[updateIndex];
  if (result?.meta?.changes === 0) throw error(409, 'This source is no longer available.');
}

/**
 * Keep VirusTotal processing in sync with visibility changes. Leaving public
 * stops any queued VT work so private bundles are never uploaded; returning to
 * public re-arms the state so security analysis re-evaluates eligibility.
 * Historical VT fields (analysis id, bundle sha256, stats) are preserved.
 */
function buildVirusTotalStateStatement(
  db: D1Database,
  skillId: string,
  previousVisibility: string,
  nextVisibility: 'public' | 'private' | 'unlisted',
  now: number
): D1PreparedStatement | null {
  if (previousVisibility === 'public' && nextVisibility !== 'public') {
    return db.prepare(`
      UPDATE skill_security_state
      SET vt_eligibility = 'skipped_visibility',
          vt_status = 'skipped',
          vt_priority = 0,
          vt_next_attempt_at = NULL,
          updated_at = ?
      WHERE skill_id = ?
        AND EXISTS (SELECT 1 FROM skills WHERE id = ? AND ${ACTIVE_GITHUB_SOURCE_SQL})
    `).bind(now, skillId, skillId);
  }

  if (previousVisibility !== 'public' && nextVisibility === 'public') {
    return db.prepare(`
      UPDATE skill_security_state
      SET dirty = 1,
          status = 'pending',
          next_update_at = NULL,
          vt_eligibility = 'unknown',
          vt_status = 'pending',
          vt_priority = 0,
          vt_next_attempt_at = NULL,
          updated_at = ?
      WHERE skill_id = ?
        AND EXISTS (SELECT 1 FROM skills WHERE id = ? AND ${ACTIVE_GITHUB_SOURCE_SQL})
    `).bind(now, skillId, skillId);
  }

  return null;
}

/**
 * Verify that a GitHub repo exists and belongs to the user
 */
async function verifyGitHubRepo(
  repoUrl: string,
  userGithubId: number,
  githubToken?: string,
  githubRateLimitKV?: KVNamespace
): Promise<
  | { valid: true; normalizedUrl: string }
  | { valid: false; error: string }
> {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(repoUrl);
  } catch {
    return { valid: false, error: 'Invalid GitHub repository URL' };
  }

  const hostname = parsedUrl.hostname.toLowerCase();
  const pathParts = parsedUrl.pathname.split('/').filter(Boolean);
  if (
    parsedUrl.protocol !== 'https:'
    || (hostname !== 'github.com' && hostname !== 'www.github.com')
    || pathParts.length !== 2
  ) {
    return { valid: false, error: 'Invalid GitHub repository URL' };
  }

  const owner = pathParts[0];
  const repo = pathParts[1].replace(/\.git$/, '');
  if (
    !/^[a-zA-Z0-9-]{1,39}$/.test(owner)
    || !repo
    || !/^[a-zA-Z0-9._-]+$/.test(repo)
  ) {
    return { valid: false, error: 'Invalid GitHub repository URL' };
  }

  const response = await getRepo(owner, repo, {
    token: githubToken,
    rateLimitKV: githubRateLimitKV,
    rateLimitWritePolicy: 'rate_limit_only',
    publicCatalog: true,
    userAgent: 'SkillsCat/1.0',
  });

  if (!response.ok) {
    return { valid: false, error: 'Repository not found or not accessible' };
  }

  const data = await response.json() as {
    owner: { id: number; type: string };
    fork: boolean;
    private: boolean;
    visibility?: string;
  };

  if (data.private !== false || (data.visibility && data.visibility !== 'public')) {
    return { valid: false, error: 'Repository must be public' };
  }

  // Check if repo is owned by the user (not an org)
  if (data.owner.type !== 'User') {
    return { valid: false, error: 'Repository must be owned by a user, not an organization' };
  }

  if (data.owner.id !== userGithubId) {
    return { valid: false, error: 'Repository must be owned by you' };
  }

  if (data.fork) {
    return { valid: false, error: 'Forked repositories are not accepted' };
  }

  return {
    valid: true,
    normalizedUrl: `https://github.com/${owner}/${repo}`,
  };
}

/**
 * PUT /api/skills/[id]/visibility - Change skill visibility
 */
export const PUT: RequestHandler = async ({ locals, platform, request, params }) => {
  const db = platform?.env?.DB;
  if (!db) {
    throw error(500, 'Database not available');
  }

  const auth = await getAuthContext(request, locals, db);
  if (!auth.userId && !auth.orgId) {
    throw error(401, 'Authentication required');
  }
  requireSubmitPublishScope(auth);

  const { id: skillId } = params;
  if (!skillId) {
    throw error(400, 'Skill ID is required');
  }

  const canManage = await canManageSkill(skillId, {
    userId: auth.userId,
    orgId: auth.orgId,
  }, db);
  if (!canManage) {
    throw error(403, 'You do not have permission to change visibility');
  }

  const body = await readVisibilityBody(request);

  const { visibility, repoUrl } = body;

  if (visibility !== 'public' && visibility !== 'private' && visibility !== 'unlisted') {
    throw error(400, 'Invalid visibility. Must be public, private, or unlisted');
  }
  if (repoUrl !== undefined && typeof repoUrl !== 'string') {
    throw error(400, 'repoUrl must be a string');
  }

  // Get current skill info
  const skill = await db.prepare(`
    SELECT
      s.slug AS slug,
      s.visibility AS visibility,
      s.source_type AS source_type,
      s.org_id AS org_id,
      s.repo_owner AS repo_owner,
      s.repo_name AS repo_name,
      s.description AS description,
      s.quality_status AS qualityStatus,
      s.origin_relation_type AS originRelationType,
      s.tier AS tier,
      s.indexed_at AS indexed_at,
      (TRIM(COALESCE(s.readme, '')) <> '') AS has_readme,
      o.slug AS org_slug,
      o.visibility AS org_visibility,
      o.github_org_id AS github_org_id,
      o.verified_at AS org_verified_at,
      a.username AS owner_username
    FROM skills s
    LEFT JOIN organizations o ON o.id = s.org_id
    LEFT JOIN authors a ON a.user_id = s.owner_id
    WHERE s.id = ? AND s.github_hidden_visibility IS NULL
  `)
    .bind(skillId)
    .first<{
      slug: string;
      visibility: string;
      source_type: string;
      org_id: string | null;
      repo_owner: string | null;
      repo_name: string | null;
      description: string | null;
      qualityStatus: string;
      originRelationType: string | null;
      tier: string | null;
      indexed_at: number | null;
      has_readme: number | null;
      org_slug: string | null;
      org_visibility: 'public' | 'private' | null;
      github_org_id: number | null;
      org_verified_at: number | null;
      owner_username: string | null;
    }>();

  if (!skill) {
    throw error(404, 'Skill not found');
  }

  if (skill.org_visibility === 'private' && visibility !== 'private') {
    throw error(403, 'Skills in private organizations must remain private');
  }

  const previousIndexNowUrls = buildIndexNowSkillUrls({
    slug: skill.slug,
    visibility: skill.visibility,
    orgSlug: skill.org_slug,
    ownerHandle: skill.org_slug ? null : resolveIndexNowOwnerHandle(skill.repo_owner, skill.owner_username),
  }, platform?.env);
  const becamePublic = skill.visibility !== 'public' && visibility === 'public';
  const leftPublic = skill.visibility === 'public' && visibility !== 'public';
  const now = Date.now();
  const vtStateStatement = buildVirusTotalStateStatement(db, skillId, skill.visibility, visibility, now);
  const vtExtraStatements = vtStateStatement ? [vtStateStatement] : [];
  if (becamePublic) vtExtraStatements.push(buildMarkSearchDocumentDirtyStatement(db, skillId, now));
  if (leftPublic) vtExtraStatements.push(...buildRemoveSearchDocumentStatements(db, skillId));
  const preStatements: D1PreparedStatement[] = leftPublic
    ? revokePublicDiscoveryStatements(
        db,
        `SELECT id FROM skills WHERE id = ? AND visibility = 'public' AND license_status NOT IN ('restricted', 'unavailable') AND ${ACTIVE_GITHUB_SOURCE_SQL}`,
        [skillId]
      )
    : becamePublic
      ? [
          db.prepare(`
            UPDATE category_public_stats SET license_reviewed = 0, license_sync_token = NULL
            WHERE category_slug IN (
              SELECT category_slug FROM skill_categories WHERE skill_id IN (
                SELECT id FROM skills WHERE id = ? AND visibility <> 'public' AND license_status NOT IN ('restricted', 'unavailable') AND ${ACTIVE_GITHUB_SOURCE_SQL}
              )
            )
              AND (license_reviewed = 1 OR license_sync_token IS NOT NULL)
          `).bind(skillId),
        ]
      : [];

  if (skill.source_type === 'github') vtExtraStatements.push(saveSkillVisibilityPreference(db, skillId));

  // Every transition into public requires verification for uploaded skills.
  if (becamePublic && skill.source_type === 'upload') {
    if (skill.org_id) {
      if (skill.github_org_id === null || skill.org_verified_at === null) {
        throw error(403, 'Public organization skills require a verified GitHub organization');
      }

      await runVisibilityUpdate(db, db.prepare(`
        UPDATE skills SET first_published_at = COALESCE(first_published_at, CASE WHEN visibility = 'public' THEN COALESCE(created_at, indexed_at) WHEN ? = 'public' THEN ? ELSE NULL END), visibility = ?, updated_at = ?, indexed_at = ? WHERE id = ?
      `)
        .bind(visibility, now, visibility, now, now, skillId), skillId, skill.org_id, now, vtExtraStatements, preStatements);
    } else {
      if (!auth.userId) {
        throw error(400, 'A user account is required to verify this uploaded skill');
      }
      if (!repoUrl) {
        throw error(400, 'A GitHub repository URL is required to make an uploaded skill public');
      }

      // Get user's GitHub ID for verification
      const account = await db.prepare(`
        SELECT account_id FROM account
        WHERE user_id = ? AND provider_id = 'github'
      `)
        .bind(auth.userId)
        .first<{ account_id: string }>();

      const userGithubId = account ? Number(account.account_id) : Number.NaN;
      if (!Number.isSafeInteger(userGithubId) || userGithubId <= 0) {
        throw error(400, 'GitHub account not linked. Please sign in with GitHub first.');
      }
      const githubToken = getGitHubRequestAuthFromEnv(platform?.env, { interactive: true }).token as string | undefined;

      const verification = await verifyGitHubRepo(
        repoUrl,
        userGithubId,
        githubToken,
        getGitHubRateLimitKVFromEnv(platform?.env)
      );
      if (!verification.valid) {
        throw error(400, verification.error!);
      }

      // Update with the canonical verified repository URL.
      await runVisibilityUpdate(db, db.prepare(`
        UPDATE skills
        SET first_published_at = COALESCE(first_published_at, CASE WHEN visibility = 'public' THEN COALESCE(created_at, indexed_at) WHEN ? = 'public' THEN ? ELSE NULL END), visibility = ?, verified_repo_url = ?, updated_at = ?, indexed_at = ?
        WHERE id = ?
      `)
        .bind(visibility, now, visibility, verification.normalizedUrl, now, now, skillId), skillId, skill.org_id, now, vtExtraStatements, preStatements);
    }
  } else {
    // GitHub-sourced skills and transitions away from public do not need
    // upload ownership verification.
    await runVisibilityUpdate(db, db.prepare(`
      UPDATE skills SET first_published_at = COALESCE(first_published_at, CASE WHEN visibility = 'public' THEN COALESCE(created_at, indexed_at) WHEN ? = 'public' THEN ? ELSE NULL END), visibility = ?, updated_at = ?, indexed_at = ? WHERE id = ? AND ${ACTIVE_GITHUB_SOURCE_SQL}
    `)
      .bind(visibility, now, visibility, now, becamePublic ? now : skill.indexed_at, skillId), skillId, skill.org_id, now, vtExtraStatements, preStatements);
  }

  const categoryRows = await db.prepare(`
    SELECT category_slug FROM skill_categories WHERE skill_id = ?
  `)
    .bind(skillId)
    .all<{ category_slug: string }>();

  const categorySlugs = (categoryRows.results || [])
    .map((row) => row.category_slug)
    .filter((slug): slug is string => typeof slug === 'string' && slug.length > 0);

  if (categorySlugs.length > 0) {
    try {
      await syncCategoryPublicStats(db, categorySlugs);
    } catch (statsError) {
      console.error(`Failed to sync category stats for visibility change ${skill.slug}:`, statsError);
    }
  }

  const categoryCacheKeys = new Set<string>();

  for (const categorySlug of categorySlugs) {
    for (const cacheKey of getCategoryPageCacheInvalidationKeys(categorySlug)) {
      categoryCacheKeys.add(cacheKey);
    }
  }

  try {
    await Promise.all([
      platform?.env?.R2?.delete(TRENDING_SNAPSHOT_KEY),
      platform?.env?.R2?.delete(getHomeSnapshotR2Key(platform?.env?.CACHE_VERSION)),
      invalidateCache('lists:trending:snapshot:v4'),
      ...Array.from(categoryCacheKeys, (cacheKey) => invalidateCache(cacheKey)),
      invalidateOpenClawSkillCaches(skillId, skill.slug, skill.org_slug, {
        owner: skill.repo_owner,
        name: skill.repo_name,
      }),
    ]);
  } catch (cacheError) {
    console.error(`Failed to invalidate caches for visibility change ${skill.slug}:`, cacheError);
  }

  try {
    if (visibility === 'public') {
      const nextIndexNowUrls = buildIndexNowSkillUrls({
        slug: skill.slug,
        visibility,
        seoIndexable: isSeoIndexableSkill({
          visibility,
          description: skill.description,
          qualityStatus: skill.qualityStatus,
          originRelationType: skill.originRelationType,
          tier: skill.tier,
          readme: skill.has_readme ? 'present' : null,
        }),
        orgSlug: skill.org_slug,
        ownerHandle: skill.org_slug ? null : resolveIndexNowOwnerHandle(skill.repo_owner, skill.owner_username),
      }, platform?.env);
      const indexNowTask = scheduleIndexNowSubmission({
        env: platform?.env,
        waitUntil: platform?.context?.waitUntil?.bind(platform.context),
        urls: nextIndexNowUrls,
        action: 'update',
        source: `skill-visibility:${skill.slug}:public`,
      });

      if (indexNowTask) {
        await indexNowTask;
      }
    } else if (skill.visibility === 'public') {
      const indexNowTask = scheduleIndexNowSubmission({
        env: platform?.env,
        waitUntil: platform?.context?.waitUntil?.bind(platform.context),
        urls: previousIndexNowUrls,
        action: 'delete',
        source: `skill-visibility:${skill.slug}:${visibility}`,
      });

      if (indexNowTask) {
        await indexNowTask;
      }
    }
  } catch (indexNowError) {
    console.error(`Failed to enqueue IndexNow update for visibility change ${skill.slug}:`, indexNowError);
  }

  return json({
    success: true,
    message: `Skill visibility changed to ${visibility}`,
  });
};
