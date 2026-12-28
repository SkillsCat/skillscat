import { matchesSkillObject } from '$lib/server/skill/r2-object';
import { getHomeSnapshotR2Key } from '$lib/server/cache/home-snapshot';
import { revokePublicDiscoveryStatements } from '$lib/server/cache/license-discovery';
import { getPublicSkillDownloadCacheKey, getPublicSkillFileCacheKey } from '$lib/server/cache/keys';
import { TRENDING_SNAPSHOT_KEY } from '$lib/server/ranking/trending-snapshot';
import {
  buildGithubSkillR2Key,
  buildGithubSkillR2Prefix,
  buildGithubSkillR2Keys,
  buildUploadSkillR2Prefix,
} from '$lib/skill-path';
import { invalidateCache } from '$lib/server/cache';
import { getCategoryPageCacheInvalidationKeys } from '$lib/server/cache/categories';
import { buildHighlightedReadmeR2Prefix } from '$lib/server/skill/highlighted-readme';
import { invalidateOpenClawSkillCaches } from '$lib/server/openclaw/cache';
import {
  acquireOpenClawPublishLock,
  buildOpenClawManifestKey,
  buildOpenClawVersionsPrefix,
  deleteOpenClawPrefix,
  releaseOpenClawPublishLock,
} from '$lib/server/openclaw/compat-store';
import { encodeClawHubCompatSlug } from '$lib/server/openclaw/clawhub-compat';
import {
  buildIndexNowSkillUrls,
  resolveIndexNowOwnerHandle,
  scheduleIndexNowSubmission,
} from '$lib/server/seo/indexnow';
import { syncCategoryPublicStats } from '$lib/server/db/business/stats';
import { buildTouchOrganizationStatement } from '$lib/server/org/mutations';

export interface DeleteSkillArtifactsInput {
  db: D1Database;
  r2: R2Bucket | undefined;
  upstreamRemoval?: boolean;
  indexNow?: {
    env:
      | {
          PUBLIC_APP_URL?: string;
          INDEXNOW_ENABLED?: string;
          INDEXNOW_KEY?: string;
          INDEXNOW_KEY_LOCATION?: string;
          INDEXNOW_API_URL?: string;
          INDEXNOW_DEDUPE_TTL_SECONDS?: string;
          CACHE_VERSION?: string;
          KV?: KVNamespace;
        }
      | undefined;
    waitUntil?: (promise: Promise<unknown>) => void;
  };
  skill: {
    id: string;
    slug: string;
    sourceType: string;
    repoOwner: string | null;
    repoName: string | null;
    skillPath: string | null;
  };
}

export class SkillMutationConflictError extends Error {
  constructor(slug: string) {
    super(`Another mutation is already in progress for ${slug}`);
    this.name = 'SkillMutationConflictError';
  }
}

function buildSkillR2Prefix(skill: DeleteSkillArtifactsInput['skill']): string {
  if (skill.sourceType === 'upload') {
    return buildUploadSkillR2Prefix(skill.slug);
  }

  if (!skill.repoOwner || !skill.repoName) {
    return '';
  }

  return buildGithubSkillR2Prefix(skill.repoOwner, skill.repoName, skill.skillPath);
}

function parseCachedFilePaths(fileStructureRaw: string | null): string[] {
  if (!fileStructureRaw) {
    return ['SKILL.md'];
  }

  try {
    const parsed = JSON.parse(fileStructureRaw) as {
      files?: Array<{ path?: string | null }>;
    };
    const filePaths = new Set<string>();

    for (const file of parsed.files || []) {
      const normalizedPath = String(file.path || '').trim().replace(/^\/+/, '');
      if (normalizedPath) {
        filePaths.add(normalizedPath);
      }
    }

    if (filePaths.size === 0) {
      filePaths.add('SKILL.md');
    }

    return [...filePaths];
  } catch {
    return ['SKILL.md'];
  }
}

function buildSkillR2DeletePlan(
  skill: DeleteSkillArtifactsInput['skill'],
  fileStructureRaw: string | null
): { prefixes: string[]; keys: string[] } {
  if (skill.sourceType === 'upload') {
    const prefix = buildUploadSkillR2Prefix(skill.slug);
    return {
      prefixes: prefix ? [prefix] : [],
      keys: [],
    };
  }

  if (!skill.repoOwner || !skill.repoName) {
    return { prefixes: [], keys: [] };
  }

  const prefixes = [buildGithubSkillR2Prefix(skill.repoOwner, skill.repoName, skill.skillPath)].filter(Boolean);
  const keys = new Set<string>();

  for (const filePath of parseCachedFilePaths(fileStructureRaw)) {
    for (const candidateKey of buildGithubSkillR2Keys(
      skill.repoOwner,
      skill.repoName,
      skill.skillPath,
      filePath
    )) {
      if (candidateKey !== buildGithubSkillR2Key(skill.repoOwner, skill.repoName, skill.skillPath, filePath)) {
        keys.add(candidateKey);
      }
    }
  }

  return {
    prefixes,
    keys: [...keys],
  };
}

// Old GitHub cache keys share the skills/<slug>/ prefix with uploads. A
// separately uploaded bundle can occupy that prefix even if its DB id differs.
async function excludeUploadKeys(db: D1Database, keys: string[]): Promise<string[]> {
  const prefixes = new Set<string>();
  for (const key of keys) {
    const segments = key.slice('skills/'.length).split('/');
    for (let length = 2; length < segments.length; length++) prefixes.add(segments.slice(0, length).join('/'));
  }
  const candidates = [...prefixes];
  const protectedPrefixes: string[] = [];
  for (let offset = 0; offset < candidates.length; offset += 80) {
    const batch = candidates.slice(offset, offset + 80);
    const uploads = await db.prepare(`SELECT slug FROM skills WHERE slug IN (${batch.map(() => '?').join(',')})
      AND source_type = 'upload'`).bind(...batch).all<{ slug: string }>();
    protectedPrefixes.push(...uploads.results.map(row => buildUploadSkillR2Prefix(row.slug)));
  }
  return keys.filter(key => !protectedPrefixes.some(prefix => key.startsWith(prefix)));
}

async function listAllObjects(r2: R2Bucket, prefix: string): Promise<R2Object[]> {
  const objects: R2Object[] = [];
  let cursor: string | undefined;

  do {
    const listed = await r2.list({ prefix, cursor, include: ['customMetadata'] });
    objects.push(...listed.objects);
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);

  return objects;
}

async function deleteR2Artifacts(
  r2: R2Bucket | undefined,
  plan: { prefixes: string[]; keys: string[] },
  skill?: DeleteSkillArtifactsInput['skill']
): Promise<void> {
  if (!r2) return;

  const keysToDelete = new Set<string>(plan.keys);

  for (const prefix of plan.prefixes) {
    if (!prefix) continue;
    const objects = await listAllObjects(r2, prefix);
    for (const object of objects) {
      if (!skill || matchesSkillObject(object, skill.sourceType, skill.id)) keysToDelete.add(object.key);
    }
  }

  const results = await Promise.allSettled([...keysToDelete].map((key) => r2.delete(key)));
  const failed = results.find((result) => result.status === 'rejected');
  if (failed?.status === 'rejected') {
    throw failed.reason;
  }
}

// Archives use predictable UTC month keys. Delete in a single R2 batch without listing other skills.
async function deleteGithubArchives(r2: R2Bucket, id: string, createdAt: number) {
  const now = new Date();
  const month = new Date(Math.max(Date.UTC(2008, 0), Math.min(createdAt || 0, now.getTime())));
  month.setUTCDate(1);
  const keys: string[] = [];
  while (month.getUTCFullYear() * 12 + month.getUTCMonth() <= now.getUTCFullYear() * 12 + now.getUTCMonth()) {
    keys.push(`archive/${month.getUTCFullYear()}/${String(month.getUTCMonth() + 1).padStart(2, '0')}/${id}.json`);
    month.setUTCMonth(month.getUTCMonth() + 1);
  }
  await r2.delete(keys);
}

async function deleteOpenClawArtifacts(r2: R2Bucket | undefined, nativeSlug: string): Promise<void> {
  if (!r2) return;
  const compatSlug = encodeClawHubCompatSlug(nativeSlug);
  await Promise.all([
    r2.delete(buildOpenClawManifestKey(compatSlug)),
    deleteOpenClawPrefix(r2, buildOpenClawVersionsPrefix(compatSlug)),
  ]);
}

export async function deleteSkillArtifactsAndInvalidateCaches(
  input: DeleteSkillArtifactsInput
): Promise<void> {
  const { db, r2, skill, indexNow } = input;
  if (input.upstreamRemoval && !r2) throw new Error('R2 is required for repository cleanup');
  let skillRow:
    | {
        file_structure: string | null;
        created_at: number;
        updated_at: number;
        visibility: string | null;
        org_id: string | null;
        repo_owner: string | null;
        org_slug: string | null;
        owner_username: string | null;
      }
    | null = null;
  try {
    skillRow = await db.prepare(`
      SELECT
        s.file_structure AS file_structure,
        COALESCE(s.github_hidden_visibility, s.visibility) AS visibility,
        s.created_at AS created_at, s.updated_at AS updated_at,
        s.org_id AS org_id,
        s.repo_owner AS repo_owner,
        o.slug AS org_slug,
        a.username AS owner_username
      FROM skills s
      LEFT JOIN organizations o ON o.id = s.org_id
      LEFT JOIN authors a ON a.user_id = s.owner_id
      WHERE s.id = ?
      LIMIT 1
    `)
      .bind(skill.id)
      .first<{
        file_structure: string | null;
        created_at: number;
        updated_at: number;
        visibility: string | null;
        org_id: string | null;
        repo_owner: string | null;
        org_slug: string | null;
        owner_username: string | null;
      }>();
  } catch (error) {
    if (input.upstreamRemoval) throw error;
    console.error(`Failed to load IndexNow metadata for deleted skill ${skill.id}:`, error);
  }
  if (input.upstreamRemoval && !skillRow) return;
  const categoryResult = await db
    .prepare('SELECT category_slug FROM skill_categories WHERE skill_id = ?')
    .bind(skill.id)
    .all<{ category_slug: string }>();
  const categorySlugs = (categoryResult.results || []).map((row) => row.category_slug);
  const indexNowUrls = skillRow?.visibility === 'public'
    ? buildIndexNowSkillUrls({
        slug: skill.slug,
        visibility: skillRow.visibility,
        orgSlug: skillRow.org_slug,
        ownerHandle: skillRow.org_slug ? null : resolveIndexNowOwnerHandle(skillRow.repo_owner, skillRow.owner_username),
      }, indexNow?.env)
    : [];

  const compatSlug = encodeClawHubCompatSlug(skill.slug);
  const mutationLock = r2
    ? await acquireOpenClawPublishLock(r2, compatSlug)
    : null;
  if (r2 && !mutationLock) {
    throw new SkillMutationConflictError(skill.slug);
  }

  try {
    // Clear mutable objects while the authoritative slug still exists. The
    // shared publish lock serializes concurrent hard deletes and OpenClaw
    // publishes, preventing old cleanup from deleting a newly recreated skill.
    const plan = buildSkillR2DeletePlan(skill, skillRow?.file_structure || null);
    if (input.upstreamRemoval) {
      const pending = await db.prepare('SELECT 1 FROM skills WHERE id = ? AND github_hidden_visibility IS NOT NULL')
        .bind(skill.id).first();
      if (!pending) return;
      plan.keys = await excludeUploadKeys(db, plan.keys);
    }
    const cleanupResults = await Promise.allSettled([
      deleteR2Artifacts(r2, plan, skill),
      // Derived highlighted README HTML (all versions) for this skill.
      deleteR2Artifacts(r2, { prefixes: [buildHighlightedReadmeR2Prefix(skill.id)], keys: [] }),
      ...(input.upstreamRemoval && r2 && skillRow ? [deleteGithubArchives(r2, skill.id, skillRow.created_at)] : []),
      ...(skill.sourceType === 'upload' ? [deleteOpenClawArtifacts(r2, skill.slug)] : []),
    ]);
    let cleanupFailure: unknown = null;
    for (const cleanupResult of cleanupResults) {
      if (cleanupResult.status === 'rejected') {
        console.error(`Failed to delete R2 artifacts for skill ${skill.id}:`, cleanupResult.reason);
        cleanupFailure ||= cleanupResult.reason;
      }
    }
    if (cleanupFailure) {
      throw cleanupFailure;
    }

    const deletedAt = Date.now();
    const deleteStatement = db.prepare('DELETE FROM skills WHERE id = ?').bind(skill.id);
    const statements = [
      ...revokePublicDiscoveryStatements(
        db,
        "SELECT id FROM skills WHERE id = ? AND visibility = 'public' AND license_status NOT IN ('restricted', 'unavailable')",
        [skill.id]
      ),
      deleteStatement,
    ];
    if (input.upstreamRemoval) {
      // Keep immutable fingerprints/version history, but discard references that
      // would skip a fresh index if the same public commit is discovered later.
      statements.push(
        db.prepare(`UPDATE skill_sources SET visible_skill_id = NULL, current_commit_sha = NULL,
          latest_version_id = NULL, current_snapshot_id = NULL WHERE visible_skill_id = ?`).bind(skill.id),
        db.prepare(`UPDATE skill_snapshots SET canonical_skill_id = NULL, canonical_source_id = NULL,
          canonical_slug = NULL, canonical_repo_owner = NULL, canonical_repo_name = NULL, canonical_skill_path = NULL,
          canonical_version_id = NULL, canonical_commit_sha = NULL, canonical_commit_at = NULL WHERE canonical_skill_id = ?`).bind(skill.id),
      );
    }
    if (skillRow?.org_id) statements.push(buildTouchOrganizationStatement(db, skillRow.org_id, deletedAt));
    if (statements.length > 1) await db.batch(statements);
    else await deleteStatement.run();
  } finally {
    if (r2 && mutationLock) {
      try {
        await releaseOpenClawPublishLock(r2, mutationLock);
      } catch (error) {
        console.error(`Failed to release mutation lock for skill ${skill.id}:`, error);
      }
    }
  }

  if (categorySlugs.length > 0) {
    try {
      await syncCategoryPublicStats(db, categorySlugs);
    } catch (error) {
      console.error(`Failed to sync category public stats for deleted skill ${skill.id}:`, error);
    }
  }

  try {
    const cacheKeys = new Set<string>();

    for (const categorySlug of categorySlugs) {
      for (const cacheKey of getCategoryPageCacheInvalidationKeys(categorySlug)) {
        cacheKeys.add(cacheKey);
      }
    }

    if (input.upstreamRemoval && skillRow) {
      cacheKeys.add(getPublicSkillDownloadCacheKey(skill.slug, skillRow.updated_at));
      for (const path of parseCachedFilePaths(skillRow.file_structure)) {
        cacheKeys.add(getPublicSkillFileCacheKey(skill.slug, path, skillRow.updated_at));
      }
    }
    await Promise.all([
      r2?.delete(TRENDING_SNAPSHOT_KEY),
      r2?.delete(getHomeSnapshotR2Key(indexNow?.env?.CACHE_VERSION)),
      invalidateCache('lists:trending:snapshot:v4'),
      ...Array.from(cacheKeys, (cacheKey) => invalidateCache(cacheKey)),
      invalidateOpenClawSkillCaches(skill.id, skill.slug, skillRow?.org_slug, {
        owner: skill.repoOwner,
        name: skill.repoName,
      }),
    ]);
  } catch (error) {
    console.error(`Failed to invalidate caches for deleted skill ${skill.id}:`, error);
  }

  if (indexNowUrls.length > 0) {
    try {
      const indexNowTask = scheduleIndexNowSubmission({
        env: indexNow?.env,
        waitUntil: indexNow?.waitUntil,
        urls: indexNowUrls,
        action: 'delete',
        source: `delete-skill:${skill.slug}`,
      });

      if (indexNowTask) {
        await indexNowTask;
      }
    } catch (error) {
      console.error(`Failed to enqueue IndexNow deletion for skill ${skill.slug}:`, error);
    }
  }
}
