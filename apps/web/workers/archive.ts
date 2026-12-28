import { LEGACY_MARKDOWN_HASH_SQL } from '../src/lib/server/skill/markdown-hash';
import { monthlyArchiveKey, PUBLIC_ARCHIVE_SOURCE } from '../src/lib/server/skill/archive';
import { computeSha256Hex } from '../src/lib/server/skill/dedup';
import { readSkillObject } from '../src/lib/server/skill/r2-object';
/**
 * Archive Worker
 *
 * Runs monthly to archive cold/inactive skills:
 * - 1 year no access
 * - stars < 5
 * - 2 years no commit
 *
 * Archives to R2 and updates tier to 'archived'
 */

import type { BaseEnv } from './shared/types';
import { buildGithubSkillR2Keys } from '../src/lib/skill-path';
import { invalidateCategoryCaches } from '../src/lib/server/cache/categories';
import { syncCategoryPublicStats } from '../src/lib/server/db/business/stats';

interface ArchiveEnv extends BaseEnv {}

interface SkillToArchive {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  source_type: string;
  repo_owner: string;
  repo_name: string;
  skill_path: string | null;
  stars: number;
  forks: number;
  star_snapshots: string | null;
  trending_score: number;
  last_commit_at: number | null;
  last_accessed_at: number | null;
  created_at: number;
  indexed_at: number;
  updated_at: number;
  commit_sha: string | null;
  content_hash: string | null;
  legacy_markdown_hash: string | null;
}

const D1_SAFE_IN_CLAUSE_BATCH_SIZE = 90;

export async function loadArchiveCategorySlugsBySkillId(
  env: Pick<ArchiveEnv, 'DB'>,
  skillIds: string[]
): Promise<Map<string, string[]>> {
  if (skillIds.length === 0) {
    return new Map();
  }

  const categorySlugsBySkillId = new Map<string, string[]>();
  for (let offset = 0; offset < skillIds.length; offset += D1_SAFE_IN_CLAUSE_BATCH_SIZE) {
    const chunk = skillIds.slice(offset, offset + D1_SAFE_IN_CLAUSE_BATCH_SIZE);
    const placeholders = chunk.map(() => '?').join(',');
    const result = await env.DB.prepare(`
      SELECT skill_id, category_slug
      FROM skill_categories
      WHERE skill_id IN (${placeholders})
    `)
      .bind(...chunk)
      .all<{ skill_id: string; category_slug: string }>();

    for (const row of result.results || []) {
      const existing = categorySlugsBySkillId.get(row.skill_id);
      if (existing) {
        existing.push(row.category_slug);
      } else {
        categorySlugsBySkillId.set(row.skill_id, [row.category_slug]);
      }
    }
  }

  return categorySlugsBySkillId;
}

// Automatic restoration depends on an upstream repository. Uploaded
// publications have no such signal and must keep their active files.
const ARCHIVE_ELIGIBLE = `
  ${PUBLIC_ARCHIVE_SOURCE}
  AND stars < 5 AND (next_update_at IS NULL OR next_update_at >= 0)
  AND CASE WHEN last_accessed_at IS NULL THEN 0 ELSE last_accessed_at END < ?
  AND created_at > 0 AND created_at < ? AND indexed_at > 0 AND indexed_at < ?
  AND COALESCE(first_published_at, 0) < ? AND COALESCE(content_updated_at, 0) < ?
  AND COALESCE(NULLIF(last_commit_at, 0), created_at) < ?
  AND access_count_7d = 0 AND access_count_30d = 0
  AND download_count_7d = 0 AND download_count_30d = 0 AND download_count_90d = 0
`;

function ageLimits(now: number) {
  const year = 365 * 86_400_000;
  const cutoff = now - year;
  return [cutoff, cutoff, cutoff, cutoff, cutoff, now - 2 * year];
}

const ARCHIVE_COLUMNS = `id, name, slug, description, source_type, repo_owner, repo_name, skill_path, stars, forks,
  star_snapshots, trending_score, last_commit_at, last_accessed_at, created_at, indexed_at, updated_at, commit_sha, content_hash`;

async function findArchiveCandidates(env: ArchiveEnv): Promise<SkillToArchive[]> {
  const limits = ageLimits(Date.now());
  const tiers = ['hot', 'warm', 'cool', 'cold'];
  const select = `SELECT ${ARCHIVE_COLUMNS}, legacy_markdown_hash FROM (
    SELECT ${ARCHIVE_COLUMNS}, ${LEGACY_MARKDOWN_HASH_SQL} AS legacy_markdown_hash
    FROM skills INDEXED BY skills_public_archive_candidates_idx
    WHERE tier = ? AND ${ARCHIVE_ELIGIBLE}
    LIMIT 40
  )`;
  const result = await env.DB.prepare(tiers.map(() => select).join(' UNION ALL '))
    .bind(...tiers.flatMap(tier => [tier, ...limits]))
    .all<SkillToArchive>();
  return result.results;
}

export async function archiveSkill(
  env: ArchiveEnv,
  skill: SkillToArchive,
  preloadedCategorySlugs: string[] = []
): Promise<{ archived: boolean; categorySlugs: string[] }> {
  const skipped = { archived: false, categorySlugs: [] };
  if (skill.source_type !== 'github' || !skill.repo_owner || !skill.repo_name) return skipped;
  const now = Date.now();
  const archivePath = monthlyArchiveKey(skill.id, now);
  const categorySlugs = [...new Set(preloadedCategorySlugs)];
  try {
    let skillMdContent: string | undefined;
    const expected = skill.legacy_markdown_hash ?? skill.content_hash;
    const keys = buildGithubSkillR2Keys(skill.repo_owner, skill.repo_name, skill.skill_path, 'SKILL.md');
    if (expected && keys[0]) keys.push(keys[0].replace(/SKILL\.md$/, 'skill.md'));
    for (const key of keys) {
      const file = await readSkillObject(env.R2, key, 'github', skill.id);
      if (!file) continue;
      const content = await file.text();
      if (expected && await computeSha256Hex(content) !== expected) continue;
      skillMdContent = content;
      break;
    }
    if (!skillMdContent?.trim()) return skipped;

    const archiveData = { ...skill, categories: categorySlugs, skillMdContent, archivedAt: new Date(now).toISOString() };
    const snapshot = await env.R2.put(archivePath, JSON.stringify(archiveData), {
      onlyIf: { etagDoesNotMatch: '*' },
      httpMetadata: { contentType: 'application/json' },
    });
    if (!snapshot) return skipped;

    // Recheck the exact revision, activity and category set inside the write
    // transaction. Never delete the live key: a concurrent reindex or upload
    // can claim it between a HEAD and an unconditional R2 delete.
    const [updated] = await env.DB.batch([
      env.DB.prepare(`
        UPDATE skills SET tier = 'archived', updated_at = ?, next_update_at = NULL
        WHERE id = ? AND tier <> 'archived' AND updated_at = ? AND slug = ?
          AND commit_sha IS ? AND content_hash IS ? AND indexed_at = ?
          AND repo_owner = ? AND repo_name = ? AND skill_path IS ? AND ${LEGACY_MARKDOWN_HASH_SQL} IS ?
          AND ${ARCHIVE_ELIGIBLE}
          AND (SELECT count(*) FROM skill_categories WHERE skill_id = skills.id) = ?
          AND NOT EXISTS (SELECT 1 FROM skill_categories WHERE skill_id = skills.id
            AND category_slug NOT IN (SELECT value FROM json_each(?)))
      `).bind(now, skill.id, skill.updated_at, skill.slug, skill.commit_sha, skill.content_hash, skill.indexed_at,
        skill.repo_owner, skill.repo_name, skill.skill_path, skill.legacy_markdown_hash,
        ...ageLimits(now), categorySlugs.length, JSON.stringify(categorySlugs)),
      env.DB.prepare(`
        DELETE FROM skill_categories WHERE skill_id = ? AND EXISTS (
          SELECT 1 FROM skills WHERE id = ? AND tier = 'archived' AND updated_at = ? AND visibility = 'public'
        )
      `).bind(skill.id, skill.id, now),
    ]);
    if (!updated.meta.changes) {
      await env.R2.delete(archivePath);
      return skipped;
    }
    return { archived: true, categorySlugs };
  } catch (error) {
    console.error(`Failed to archive skill ${skill.id}:`, error);
    return skipped;
  }
}

function recordMetrics(
  env: ArchiveEnv,
  stats: { total: number; archived: number; failed: number }
): void {
  if (!env.WORKER_ANALYTICS) {
    return;
  }

  try {
    env.WORKER_ANALYTICS.writeDataPoint({
      blobs: ['scheduled'],
      doubles: [stats.total, stats.archived, stats.failed],
      indexes: ['archive-run'],
    });
  } catch (error) {
    console.error('Failed to write archive analytics datapoint:', error);
  }
}

export default {
  async scheduled(
    _controller: ScheduledController,
    env: ArchiveEnv,
    _ctx: ExecutionContext
  ): Promise<void> {
    console.log('Archive Worker triggered at:', new Date().toISOString());

    // Find archive candidates
    const candidates = await findArchiveCandidates(env);
    console.log(`Found ${candidates.length} archive candidates`);

    if (candidates.length === 0) {
      console.log('No skills to archive');
      return;
    }

    let archived = 0;
    let failed = 0;
    const affectedCategorySlugs = new Set<string>();
    const categorySlugsBySkillId = await loadArchiveCategorySlugsBySkillId(
      env,
      candidates.map((skill) => skill.id)
    );

    // Archive each skill
    for (const skill of candidates) {
      const result = await archiveSkill(env, skill, categorySlugsBySkillId.get(skill.id) || []);
      if (result.archived) {
        archived++;
        for (const categorySlug of result.categorySlugs) {
          if (categorySlug) {
            affectedCategorySlugs.add(categorySlug);
          }
        }
        console.log(`Archived skill: ${skill.slug}`);
      } else {
        failed++;
      }
    }

    if (affectedCategorySlugs.size > 0) {
      try {
        await syncCategoryPublicStats(env.DB, affectedCategorySlugs);
      } catch (error) {
        console.error('Failed to sync category public stats after archive run:', error);
      }

      try {
        await invalidateCategoryCaches(affectedCategorySlugs);
      } catch (error) {
        console.error('Failed to invalidate category caches after archive run:', error);
      }
    }

    console.log(`Archive complete: ${archived} archived, ${failed} failed`);

    // Record metrics
    await recordMetrics(env, {
      total: candidates.length,
      archived,
      failed,
    });

    console.log('Archive Worker completed');
  },
};
