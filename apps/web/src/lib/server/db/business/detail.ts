import { MEMBER_AUTHOR_USERNAME_SQL } from '$lib/server/org/members';
import { README_OPENING_LIMIT } from '$lib/markdown/readme-opening';
import { parseLocalizedSummaries, sanitizeSummary, SUMMARY_GENERATION_VERSION } from '$lib/seo/summary';
import type { SkillDetail } from '$lib/types';
import { buildSkillSecuritySummary } from '$lib/server/skill/security-summary';
import { loadSkillReadmeFromR2 } from '$lib/server/db/business/readme';
import { collectTiming, timedTask } from '$lib/server/db/shared/timing';
import type { DbEnv, TimingCollector } from '$lib/server/db/shared/types';
import type { SkillAccessPrincipal } from '$lib/server/auth/permissions';

interface SkillDetailRow {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  repo_owner: string;
  repo_name: string;
  github_url: string | null;
  skill_path: string | null;
  summary: string | null;
  content_hash: string | null;
  readmeOpening?: string | null;
  introductionsJson?: string | null;
  stars: number | null;
  forks: number | null;
  trending_score: number | null;
  download_count_90d: number | null;
  access_count_30d: number | null;
  last_commit_at: number | null;
  updated_at: number;
  created_at: number | null;
  indexed_at: number;
  readme: string | null;
  fileTreeJson: unknown;
  visibility: SkillDetail['visibility'] | null;
  source_type: SkillDetail['sourceType'] | null;
  source_id: string | null;
  current_snapshot_id: string | null;
  current_version_id: string | null;
  origin_skill_id: string | null;
  origin_slug: string | null;
  origin_repo_owner: string | null;
  origin_repo_name: string | null;
  origin_skill_path: string | null;
  origin_commit_sha: string | null;
  origin_relation_type: SkillDetail['originRelationType'] | null;
  quality_status: string;
  license_label: string | null;
  license_status: SkillDetail['licenseStatus'];
  tier: string | null;
  owner_id: string | null;
  org_id: string | null;
  authorAvatar: string | null;
  authorUsername: string | null;
  authorDisplayName: string | null;
  authorBio: string | null;
  authorSkillsCount: number | null;
  authorTotalStars: number | null;
  ownerName: string | null;
  ownerAvatar: string | null;
  orgName: string | null;
  orgSlug: string | null;
  orgAvatar: string | null;
  categoriesJson: string | null;
  classification_method: SkillDetail['classificationMethod'];
  currentRiskLevel: string | null;
  vtLastStats: string | null;
  aiSummary: string | null;
  aiFindingsJson: string | null;
  aiDimensionsJson: string | null;
}

function parseFileTreeJson(fileTreeJson: unknown): SkillDetail['fileStructure'] {
  if (Array.isArray(fileTreeJson)) {
    return fileTreeJson as SkillDetail['fileStructure'];
  }

  if (typeof fileTreeJson !== 'string' || !fileTreeJson) {
    return [];
  }

  try {
    const parsed = JSON.parse(fileTreeJson) as unknown;
    return Array.isArray(parsed) ? parsed as SkillDetail['fileStructure'] : [];
  } catch {
    return [];
  }
}

/**
 * 获取 skill 详情
 */
export async function getSkillBySlug(
  env: DbEnv,
  slug: string,
  principalInput?: string | null | SkillAccessPrincipal,
  timingCollector?: TimingCollector,
  forPageRender = false
): Promise<(SkillDetail & { readmeOpening?: string; introductions?: ReturnType<typeof parseLocalizedSummaries> }) | null> {
  if (!env.DB) return null;

  // One slug lookup also retrieves the two current public introductions for
  // page rendering. The (skill_id, locale) primary key bounds the subquery.
  const pageColumns = forPageRender ? `
        CASE WHEN s.visibility = 'public' AND json_valid(s.file_structure) THEN
          CASE WHEN json_extract(s.file_structure, '$.readmeOpening.hash') = s.content_hash
            THEN substr(json_extract(s.file_structure, '$.readmeOpening.markdown'), 1, ${README_OPENING_LIMIT})
          END
        END AS readmeOpening,
        CASE WHEN s.visibility = 'public' THEN (
          SELECT json_group_object(l.locale, l.summary)
          FROM skill_localizations l
          WHERE l.skill_id = s.id AND l.locale IN ('en', 'zh-CN')
            AND l.source_hash = COALESCE(s.content_hash, s.commit_sha, CAST(s.indexed_at AS TEXT))
            AND l.generation_version = ? AND l.summary IS NOT NULL
        ) END AS introductionsJson,` : '';

  const result = await timedTask(
    timingCollector,
    'sd_row',
    () => env.DB!.prepare(`
      SELECT
        s.id,
        s.name,
        s.slug,
        s.description,
        s.repo_owner,
        s.repo_name,
        s.github_url,
        s.skill_path,
        s.summary,${pageColumns}
        COALESCE(s.content_hash, s.commit_sha, CAST(s.indexed_at AS TEXT)) AS content_hash,
        s.stars,
        s.forks,
        s.trending_score,
        s.download_count_90d,
        s.access_count_30d,
        s.last_commit_at,
        s.updated_at,
        s.created_at,
        s.indexed_at,
        s.readme,
        CASE
          WHEN s.file_structure IS NOT NULL AND json_valid(s.file_structure)
          THEN json_extract(s.file_structure, '$.fileTree')
          ELSE NULL
        END as fileTreeJson,
        s.visibility,
        s.source_type,
        s.source_id,
        s.current_snapshot_id,
        s.current_version_id,
        s.origin_skill_id,
        s.origin_slug,
        s.origin_repo_owner,
        s.origin_repo_name,
        s.origin_skill_path,
        s.origin_commit_sha,
        s.origin_relation_type,
        s.quality_status, s.license_label, s.license_status,
        s.tier,
        s.owner_id,
        s.org_id,
        s.classification_method,
        (
          SELECT json_group_array(sc.category_slug)
          FROM skill_categories sc
          WHERE sc.skill_id = s.id
        ) as categoriesJson,
        CASE WHEN s.source_type = 'upload' AND s.org_id IS NULL
          THEN ${MEMBER_AUTHOR_USERNAME_SQL} ELSE a.username END AS authorUsername,
        a.display_name as authorDisplayName,
        a.avatar_url as authorAvatar,
        a.bio as authorBio,
        a.skills_count as authorSkillsCount,
        a.total_stars as authorTotalStars,
        u.name as ownerName,
        u.image as ownerAvatar,
        COALESCE(NULLIF(o.display_name, ''), o.name) AS orgName,
        o.slug as orgSlug,
        o.avatar_url as orgAvatar,
        ss.current_risk_level as currentRiskLevel,
        ss.vt_last_stats as vtLastStats,
        scan.summary as aiSummary,
        scan.findings as aiFindingsJson,
        (
          SELECT json_group_array(json_object(
            'dimension', dim.dimension,
            'score', dim.score,
            'reason', dim.reason,
            'findingCount', dim.finding_count
          ))
          FROM skill_security_scan_dimensions dim
          WHERE dim.scan_id = scan.id
        ) as aiDimensionsJson
      FROM skills s
      LEFT JOIN authors a ON s.repo_owner = a.username
      LEFT JOIN user u ON s.owner_id = u.id AND s.org_id IS NULL
      LEFT JOIN organizations o ON s.org_id = o.id AND o.visibility = 'public'
      LEFT JOIN skill_security_state ss ON ss.skill_id = s.id
      LEFT JOIN skill_security_scans scan
        ON scan.id = COALESCE(ss.current_premium_scan_id, ss.current_free_scan_id)
      WHERE s.slug = ? AND s.github_hidden_visibility IS NULL
      LIMIT 1
    `)
      .bind(...(forPageRender ? [SUMMARY_GENERATION_VERSION, slug] : [slug]))
      .first<SkillDetailRow>(),
    'skill row'
  );

  if (!result) return null;

  const skillData = result;
  const principal = typeof principalInput === 'string' || principalInput == null
    ? { userId: principalInput ?? null, orgId: null }
    : principalInput;

  // 权限检查
  if (skillData.visibility === 'private') {
    if (!principal.userId && !principal.orgId) {
      return null; // 未登录用户无法访问私有 skill
    }

    // 检查是否是所有者
    const isOwner = Boolean(
      principal.userId
      && !skillData.org_id
      && skillData.owner_id === principal.userId
    );
    const isOrgPrincipal = Boolean(principal.orgId && skillData.org_id === principal.orgId);

    // A grant for one skill does not include access to its private team.
    // Resolve the team link in the existing live membership check.
    let isOrgMember = false;
    if (skillData.org_id && (principal.userId || isOrgPrincipal)) {
      const profile = await timedTask(
        timingCollector,
        'sd_perm_org',
        () => env.DB!.prepare(`
          SELECT COALESCE(NULLIF(o.display_name, ''), o.name) AS orgName,
                 o.slug AS orgSlug, o.avatar_url AS orgAvatar
          FROM organizations o
          WHERE o.id = ? AND (o.id = ? OR EXISTS (
            SELECT 1 FROM org_members m WHERE m.org_id = o.id AND m.user_id = ?
          ))
          LIMIT 1
        `)
          .bind(skillData.org_id, principal.orgId ?? null, principal.userId ?? null)
          .first<Pick<SkillDetailRow, 'orgName' | 'orgSlug' | 'orgAvatar'>>(),
        'private org membership'
      );
      isOrgMember = Boolean(profile);
      if (profile) Object.assign(skillData, profile);
    }

    // 检查是否有显式权限
    let hasPermission = false;
    if (!isOwner && !isOrgPrincipal && !isOrgMember && principal.userId) {
      const permission = await timedTask(
        timingCollector,
        'sd_perm_user',
        () => env.DB!.prepare(`
          SELECT 1 FROM skill_permissions
          WHERE skill_id = ?
            AND (
              (grantee_type = 'user' AND grantee_id = ?)
              OR (
                grantee_type = 'email'
                AND LOWER(grantee_id) = (
                  SELECT LOWER(email) FROM user WHERE id = ? AND email_verified = 1 LIMIT 1
                )
              )
            )
            AND (expires_at IS NULL OR expires_at > ?)
        `)
          .bind(skillData.id, principal.userId, principal.userId, Date.now())
          .first(),
        'private explicit permission'
      );
      hasPermission = !!permission;
    }

    if (!isOwner && !isOrgPrincipal && !isOrgMember && !hasPermission) {
      return null; // 无权限访问
    }
  }

  const readmePromise = (async (): Promise<string | null> => {
    let readme = skillData.readme;
    if (!env.R2 || readme || forPageRender) return readme;

    const r2Start = performance.now();
    try {
      readme = await loadSkillReadmeFromR2(env, {
        id: skillData.id,
        slug: skillData.slug,
        name: skillData.name,
        repoOwner: skillData.repo_owner,
        repoName: skillData.repo_name,
        skillPath: skillData.skill_path || '',
        sourceType: skillData.source_type || 'github',
      });
    } catch (error) {
      console.error('Error reading SKILL.md from R2:', error);
    } finally {
      collectTiming(timingCollector, 'sd_readme_r2', r2Start, 'readme R2');
    }

    return readme;
  })();

  const readme = await readmePromise;

  let categories: string[] = [];
  if (skillData.categoriesJson) {
    try {
      const parsed = JSON.parse(skillData.categoriesJson) as unknown;
      if (Array.isArray(parsed)) {
        categories = parsed.filter((value): value is string => typeof value === 'string');
      }
    } catch {
      categories = [];
    }
  }

  // 解析文件结构 (直接使用预构建的 fileTree)
  const fileTreeParseStart = performance.now();
  const fileStructure = parseFileTreeJson(skillData.fileTreeJson);
  collectTiming(timingCollector, 'sd_filetree', fileTreeParseStart, 'file tree parse');
  const security = buildSkillSecuritySummary({
    aiRiskLevel: skillData.currentRiskLevel,
    vtLastStats: skillData.vtLastStats,
    aiSummary: skillData.aiSummary,
    aiDimensionsJson: skillData.aiDimensionsJson,
    aiFindingsJson: skillData.aiFindingsJson,
  });

  return {
    id: skillData.id,
    name: skillData.name,
    slug: skillData.slug,
    description: skillData.description,
    repoOwner: skillData.repo_owner,
    repoName: skillData.repo_name,
    githubUrl: skillData.github_url || (skillData.repo_owner ? `https://github.com/${skillData.repo_owner}/${skillData.repo_name}` : null),
    skillPath: skillData.skill_path || '',
    summary: sanitizeSummary(skillData.summary),
    contentHash: skillData.content_hash,
    ...(typeof skillData.readmeOpening === 'string' ? { readmeOpening: skillData.readmeOpening } : {}),
    ...(skillData.introductionsJson
      ? { introductions: parseLocalizedSummaries(JSON.parse(skillData.introductionsJson)) }
      : {}),
    stars: skillData.stars || 0,
    forks: skillData.forks || 0,
    trendingScore: skillData.trending_score || 0,
    downloadCount90d: skillData.download_count_90d || 0,
    accessCount30d: skillData.access_count_30d || 0,
    updatedAt: skillData.last_commit_at ?? skillData.updated_at,
    lastCommitAt: skillData.last_commit_at || null,
    createdAt: skillData.created_at || skillData.indexed_at,
    indexedAt: skillData.indexed_at,
    readme,
    fileStructure,
    categories,
    classificationMethod: skillData.classification_method ?? null,
    security,
    authorAvatar: skillData.authorAvatar,
    authorUsername: skillData.authorUsername,
    authorDisplayName: skillData.authorDisplayName,
    authorBio: skillData.authorBio,
    authorSkillsCount: skillData.authorSkillsCount,
    authorTotalStars: skillData.authorTotalStars,
    // 新增字段
    visibility: skillData.visibility || 'public',
    sourceType: skillData.source_type || 'github',
    sourceId: skillData.source_id,
    currentSnapshotId: skillData.current_snapshot_id,
    currentVersionId: skillData.current_version_id,
    originSkillId: skillData.origin_skill_id,
    originSlug: skillData.origin_slug,
    originRepoOwner: skillData.origin_repo_owner,
    originRepoName: skillData.origin_repo_name,
    originSkillPath: skillData.origin_skill_path,
    originCommitSha: skillData.origin_commit_sha,
    originRelationType: skillData.origin_relation_type,
    qualityStatus: skillData.quality_status,
    license: skillData.license_label,
    licenseStatus: skillData.license_status,
    tier: skillData.tier,
    ownerId: skillData.org_id ? null : skillData.owner_id,
    ownerName: skillData.ownerName,
    ownerAvatar: skillData.ownerAvatar,
    orgId: skillData.orgSlug ? skillData.org_id : null,
    orgName: skillData.orgName,
    orgSlug: skillData.orgSlug,
    orgAvatar: skillData.orgAvatar,
  };
}
