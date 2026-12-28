import { LEGACY_MARKDOWN_HASH_SQL } from './markdown-hash';
import { buildMarkSearchDocumentDirtyStatement } from '$lib/server/ranking/search-precompute';
import { buildGithubSkillR2Key } from '$lib/skill-path';
import { invalidateCategoryCaches } from '$lib/server/cache/categories';
import { syncCategoryPublicStats } from '$lib/server/db/business/stats';
import { readSkillObject } from './r2-object';
import { computeSha256Hex } from './dedup';
import { findSkillArchiveObjectKey, monthlyArchiveKey, PUBLIC_ARCHIVE_SOURCE } from '$lib/server/skill/archive';
import { prepareGithubRepoMetricSync } from './repo-metrics';

interface SkillStorageLocation {
  slug: string;
  source_type: 'github';
  repo_owner: string;
  repo_name: string;
  skill_path: string | null;
  updated_at: number;
  created_at: number;
  has_categories: number;
  content_hash: string | null;
  legacy_markdown_hash: string | null;
  commit_sha: string | null;
}

interface ArchiveData extends Partial<SkillStorageLocation> {
  id?: string;
  categories?: string[];
  skillMdContent?: string | null;
}

async function prepareRestoration(
  r2: R2Bucket,
  skillId: string,
  location: SkillStorageLocation,
  now: number
): Promise<{ archivePath: string | null; categorySlugs: string[] } | null> {
  const path = buildGithubSkillR2Key(location.repo_owner, location.repo_name, location.skill_path, 'SKILL.md');
  if (!path) return null;
  const expected = location.legacy_markdown_hash ?? location.content_hash;

  // New archives use the same timestamp in D1 and the UTC month key. Older
  // archives may have had their updated_at changed by later maintenance.
  let archivePath = monthlyArchiveKey(skillId, location.updated_at);
  let archiveObj = await r2.get(archivePath);
  // A previous tier job could suspend indexing without ever creating a
  // snapshot. Accept only an intact, too-young publication with its original
  // categories and the exact canonical file. This path never writes to R2.
  if (!archiveObj && location.has_categories && location.created_at > now - 365 * 86_400_000 && expected) {
    const current = await readSkillObject(r2, path, 'github', skillId);
    const text = await current?.text();
    if (!text?.trim() || await computeSha256Hex(text) !== expected) return null;
    return { archivePath: null, categorySlugs: [] };
  }
  if (!archiveObj) {
    const legacyPath = await findSkillArchiveObjectKey(r2, skillId);
    if (!legacyPath || legacyPath === archivePath) return null;
    archivePath = legacyPath;
    archiveObj = await r2.get(archivePath);
  }
  if (!archiveObj) return null;
  const data = await archiveObj.json<ArchiveData>();
  if (!data || (data.id !== undefined && data.id !== skillId)) return null;
  for (const key of ['slug', 'source_type', 'repo_owner', 'repo_name', 'skill_path', 'content_hash', 'legacy_markdown_hash', 'commit_sha'] as const) {
    if (data[key] !== undefined && data[key] !== location[key]) return null;
  }
  const content = data.skillMdContent;
  if (typeof content !== 'string' || !content.trim()) return null;
  if (expected && await computeSha256Hex(content) !== expected) return null;
  const categorySlugs = Array.isArray(data.categories)
    ? [...new Set(data.categories.filter(slug => typeof slug === 'string' && slug.length > 0))]
    : [];
  // A previous attempt can have copied the file before D1 rolled back. The
  // only reusable file is one belonging to this publication with identical text.
  const written = await r2.put(path, content, {
    onlyIf: { etagDoesNotMatch: '*' },
    httpMetadata: { contentType: 'text/markdown' },
    customMetadata: { skillId, sourceType: 'github' },
  });
  if (written === null) {
    const existing = await readSkillObject(r2, path, 'github', skillId);
    if (!existing || await existing.text() !== content) return null;
  }
  return { archivePath, categorySlugs };
}

export async function restoreArchivedSkillFromR2(params: {
  db: D1Database;
  r2: R2Bucket;
  skillId: string;
  now?: number;
  nextTier?: 'cold' | 'cool' | 'warm' | 'hot';
  stars?: number | null;
}): Promise<boolean> {
  const {
    db,
    r2,
    skillId,
    now = Date.now(),
    nextTier = 'cold',
    stars = null,
  } = params;

  const location = await db.prepare(`
    SELECT slug, source_type, repo_owner, repo_name, skill_path, updated_at, content_hash, commit_sha, created_at,
           ${LEGACY_MARKDOWN_HASH_SQL} AS legacy_markdown_hash,
           EXISTS (SELECT 1 FROM skill_categories WHERE skill_id = skills.id) AS has_categories
    FROM skills WHERE id = ? AND tier = 'archived' AND ${PUBLIC_ARCHIVE_SOURCE}
    LIMIT 1
  `).bind(skillId).first<SkillStorageLocation>();
  if (!location) return false;

  const prepared = await prepareRestoration(r2, skillId, location, now);
  if (!prepared) return false;
  const { archivePath, categorySlugs } = prepared;

  const [updated] = await db.batch([
    db.prepare(`
      UPDATE skills SET tier = ?, last_accessed_at = ?, updated_at = ?, next_update_at = ?
      WHERE id = ? AND tier = 'archived' AND ${PUBLIC_ARCHIVE_SOURCE}
        AND updated_at = ? AND slug = ? AND content_hash IS ? AND commit_sha IS ?
        AND repo_owner = ? AND repo_name = ? AND skill_path IS ? AND ${LEGACY_MARKDOWN_HASH_SQL} IS ?
        AND (? OR EXISTS (SELECT 1 FROM skill_categories WHERE skill_id = skills.id))
    `).bind(nextTier, now, now, now, skillId, location.updated_at, location.slug,
      location.content_hash, location.commit_sha, location.repo_owner, location.repo_name, location.skill_path,
      location.legacy_markdown_hash, Number(archivePath !== null)),
    db.prepare(`
      INSERT OR IGNORE INTO skill_categories (skill_id, category_slug)
      SELECT ?, value FROM json_each(?)
      WHERE EXISTS (SELECT 1 FROM skills WHERE id = ? AND tier = ? AND updated_at = ? AND ${PUBLIC_ARCHIVE_SOURCE})
    `).bind(skillId, JSON.stringify(categorySlugs), skillId, nextTier, now),
    buildMarkSearchDocumentDirtyStatement(db, skillId, now, {
      sql: `tier = ? AND updated_at = ? AND ${PUBLIC_ARCHIVE_SOURCE}`, values: [nextTier, now],
    }),
  ]);
  if (!updated.meta.changes) return false;

  if (stars !== null) {
    await prepareGithubRepoMetricSync(db, location.repo_owner, location.repo_name, stars).run();
  }
  if (categorySlugs.length > 0) {
    await syncCategoryPublicStats(db, categorySlugs, now);
    await invalidateCategoryCaches(categorySlugs);
  }
  if (archivePath) await r2.delete(archivePath);
  return true;
}
