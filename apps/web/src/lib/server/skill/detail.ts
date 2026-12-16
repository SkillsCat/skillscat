import { filterQualityEligibleSkills } from '$lib/server/skill/quality-discovery';
import { getLicenseDiscoveryRevision } from '$lib/server/cache/license-discovery';
import type { D1Database } from '@cloudflare/workers-types';
import type { FileNode, SkillCardData, SkillDetail, SkillInstallData } from '$lib/types';
import { getCached } from '$lib/server/cache';
import { getAuthContext } from '$lib/server/auth/middleware';
import { checkSkillAccess } from '$lib/server/auth/permissions';
import { getLightweightRecommendedSkills, getRecommendedSkills } from '$lib/server/db/business/recommend';
import { buildSkillInstallData } from '$lib/skill-install';
import {
  readCachedRecommendSkills,
  RECOMMEND_ONLINE_CACHE_TTL_SECONDS,
} from '$lib/server/ranking/recommend-cache';
import {
  buildOnlineRecommendCacheKey,
  getRealtimeRecommendMode,
  shouldLoadRecommendSignals,
  type RealtimeRecommendMode,
} from '$lib/server/ranking/recommend-runtime';
import { getCurrentSkillVisibility } from '$lib/server/skill/visibility';

const PUBLIC_CACHE_TTL_SECONDS = 300;
const NO_RECOMMEND_SKILL_DETAIL_CACHE_SUFFIX = ':norecommend:v1';

type WaitUntilFn = (promise: Promise<unknown>) => void;

interface SkillDetailRow {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  repoOwner: string;
  repoName: string;
  githubUrl: string;
  skillPath: string;
  stars: number;
  forks: number;
  trendingScore: number;
  updatedAt: number;
  readme: string | null;
  fileStructure: string | null;
  lastCommitAt: number | null;
  createdAt: number;
  indexedAt: number;
  sourceType: string;
  license: string | null;
  licenseStatus: SkillDetail['licenseStatus'];
  visibility: string;
  tier: string | null;
  categories: string | null;
  authorUsername: string | null;
  authorDisplayName: string | null;
  authorAvatar: string | null;
  authorBio: string | null;
  authorSkillsCount: number | null;
  authorTotalStars: number | null;
}

export interface SkillDetailPayload {
  skill: SkillDetail;
  recommendSkills: SkillCardData[];
  install: SkillInstallData;
}

export interface ResolvedSkillDetail {
  data: SkillDetailPayload | null;
  cacheControl: string;
  cacheStatus: 'HIT' | 'MISS' | 'BYPASS';
  error?: string;
  status: number;
}

class PublicSkillDetailCacheBypass extends Error {
  data: SkillDetailPayload | null;
  reason: 'not_found' | 'private' | 'unlisted';

  constructor(reason: 'not_found' | 'private' | 'unlisted', data: SkillDetailPayload | null = null) {
    super(reason);
    this.reason = reason;
    this.data = data;
  }
}

function hasNonEmptyRecommendSkills(recommendSkills: SkillCardData[] | null | undefined): recommendSkills is SkillCardData[] {
  return Array.isArray(recommendSkills) && recommendSkills.length > 0;
}

export function getSkillDetailCacheKey(slug: string, options?: { includeRecommendSkills?: boolean }): string {
  return options?.includeRecommendSkills === false
    ? `api:skill:${slug}${NO_RECOMMEND_SKILL_DETAIL_CACHE_SUFFIX}`
    : `api:skill:${slug}`;
}

export function getSkillDetailCacheKeys(slug: string): string[] {
  return [
    getSkillDetailCacheKey(slug),
    getSkillDetailCacheKey(slug, { includeRecommendSkills: false }),
  ];
}

function parseFileStructure(fileStructure: string | null): FileNode[] | null {
  if (!fileStructure) {
    return null;
  }

  try {
    const parsed = JSON.parse(fileStructure);
    return parsed.fileTree && Array.isArray(parsed.fileTree) ? parsed.fileTree : null;
  } catch {
    return null;
  }
}

async function fetchRecommendedSkills(
  db: D1Database,
  skill: SkillDetail,
  mode: RealtimeRecommendMode,
  waitUntil?: WaitUntilFn,
  licenseRevision?: number
): Promise<SkillCardData[]> {
  const publicCache = skill.visibility === 'public' ? { waitUntil, revision: licenseRevision } : undefined;
  const recommendEnv = licenseRevision !== undefined ? { DB: db, licenseRevision } : { DB: db };
  if (mode === 'lightweight') {
    return getLightweightRecommendedSkills(
      recommendEnv,
      skill.id,
      skill.categories,
      skill.repoOwner || '',
      6,
      undefined,
      true,
      publicCache
    );
  }

  const shouldUseSignals = shouldLoadRecommendSignals(mode);
  return getRecommendedSkills(
    recommendEnv,
    skill.id,
    shouldUseSignals ? skill.categories : [],
    skill.repoOwner || '',
    6,
    undefined,
    true,
    shouldUseSignals ? null : [],
    publicCache
  );
}

async function resolveRecommendSkills(
  db: D1Database,
  skill: SkillDetail,
  options?: {
    r2?: R2Bucket;
    waitUntil?: WaitUntilFn;
    recommendAlgoVersion?: string | null;
    tier?: string | null;
  }
): Promise<SkillCardData[]> {
  if (skill.visibility === 'public') {
    try {
      const cachedRecommendSkills = await readCachedRecommendSkills({
        db,
        skillId: skill.id,
        r2: options?.r2,
        algoVersion: options?.recommendAlgoVersion,
        waitUntil: options?.waitUntil,
      });

      if (hasNonEmptyRecommendSkills(cachedRecommendSkills.recommendSkills)) {
        return cachedRecommendSkills.recommendSkills;
      }
    } catch (error) {
      console.warn(`Failed to read cached recommend skills for ${skill.slug}:`, error);
    }

    const realtimeRecommendMode = getRealtimeRecommendMode(skill.visibility, options?.tier, false);
    const licenseRevision = await getLicenseDiscoveryRevision(db);
    const { data } = await getCached(
      buildOnlineRecommendCacheKey(skill.id, realtimeRecommendMode),
      () => fetchRecommendedSkills(db, skill, realtimeRecommendMode, options?.waitUntil, licenseRevision),
      RECOMMEND_ONLINE_CACHE_TTL_SECONDS,
      { waitUntil: options?.waitUntil, revision: licenseRevision }
    );
    return filterQualityEligibleSkills(db, data, options?.waitUntil);
  }

  return fetchRecommendedSkills(db, skill, getRealtimeRecommendMode(skill.visibility, options?.tier, false));
}

async function fetchSkillDetailPayload(
  db: D1Database,
  slug: string,
  options?: {
    r2?: R2Bucket;
    waitUntil?: WaitUntilFn;
    includeRecommendSkills?: boolean;
    recommendAlgoVersion?: string | null;
  }
): Promise<SkillDetailPayload | null> {
  const row = await db.prepare(`
    SELECT
      s.id,
      s.name,
      s.slug,
      s.description,
      s.repo_owner as repoOwner,
      s.repo_name as repoName,
      s.github_url as githubUrl,
      s.skill_path as skillPath,
      s.stars,
      s.forks,
      s.trending_score as trendingScore,
      COALESCE(s.last_commit_at, s.updated_at) as updatedAt,
      s.readme,
      s.file_structure as fileStructure,
      s.last_commit_at as lastCommitAt,
      s.created_at as createdAt,
      s.indexed_at as indexedAt,
      s.source_type as sourceType,
      s.license_label as license,
      s.license_status as licenseStatus,
      s.visibility,
      s.tier,
      GROUP_CONCAT(sc.category_slug) as categories,
      a.username as authorUsername,
      a.display_name as authorDisplayName,
      a.avatar_url as authorAvatar,
      a.bio as authorBio,
      a.skills_count as authorSkillsCount,
      a.total_stars as authorTotalStars
    FROM skills s
    LEFT JOIN skill_categories sc ON s.id = sc.skill_id
    LEFT JOIN authors a ON s.repo_owner = a.username
    WHERE s.slug = ? AND s.github_hidden_visibility IS NULL
    GROUP BY s.id
  `).bind(slug).first<SkillDetailRow>();

  if (!row) {
    return null;
  }

  const skill: SkillDetail = {
    id: row.id,
    name: row.name,
    slug: row.slug,
    description: row.description,
    repoOwner: row.repoOwner,
    repoName: row.repoName,
    githubUrl: row.githubUrl,
    skillPath: row.skillPath,
    stars: row.stars,
    forks: row.forks,
    trendingScore: row.trendingScore,
    updatedAt: row.updatedAt,
    readme: row.readme,
    fileStructure: parseFileStructure(row.fileStructure),
    lastCommitAt: row.lastCommitAt,
    createdAt: row.createdAt,
    indexedAt: row.indexedAt,
    categories: row.categories ? row.categories.split(',') : [],
    authorAvatar: row.authorAvatar || undefined,
    authorUsername: row.authorUsername || undefined,
    authorDisplayName: row.authorDisplayName || undefined,
    authorBio: row.authorBio || undefined,
    authorSkillsCount: row.authorSkillsCount || undefined,
    authorTotalStars: row.authorTotalStars || undefined,
    visibility: (row.visibility as 'public' | 'private' | 'unlisted') || 'public',
    sourceType: (row.sourceType as 'github' | 'upload') || 'github',
    license: row.license,
    licenseStatus: row.licenseStatus,
    tier: row.tier,
  };

  const includeRecommendSkills = options?.includeRecommendSkills !== false;

  return {
    skill,
    recommendSkills: includeRecommendSkills
      ? await resolveRecommendSkills(db, skill, { ...options, tier: row.tier })
      : [],
    install: buildSkillInstallData(skill),
  };
}

export async function resolveSkillDetail(
  {
    db,
    r2,
    request,
    locals,
    waitUntil,
    includeRecommendSkills = true,
    recommendAlgoVersion,
  }: {
    db: D1Database | undefined;
    r2?: R2Bucket;
    request: Request;
    locals: App.Locals;
    waitUntil?: WaitUntilFn;
    includeRecommendSkills?: boolean;
    recommendAlgoVersion?: string | null;
  },
  slug: string
): Promise<ResolvedSkillDetail> {
  if (!db) {
    return {
      data: null,
      cacheControl: 'no-store',
      cacheStatus: 'BYPASS',
      error: 'Database not available',
      status: 503,
    };
  }

  const currentVisibility = await getCurrentSkillVisibility(db, slug);
  if (!currentVisibility) {
    return {
      data: null,
      cacheControl: 'no-store',
      cacheStatus: 'BYPASS',
      error: 'Skill not found',
      status: 404,
    };
  }

  let data: SkillDetailPayload | null = null;
  let cacheStatus: 'HIT' | 'MISS' | 'BYPASS' = 'BYPASS';

  if (currentVisibility === 'public') {
    try {
      const cached = await getCached(
        getSkillDetailCacheKey(slug, { includeRecommendSkills }),
        async () => {
          const payload = await fetchSkillDetailPayload(db, slug, {
            r2,
            waitUntil,
            includeRecommendSkills,
            recommendAlgoVersion,
          });
          if (!payload) {
            throw new PublicSkillDetailCacheBypass('not_found');
          }
          if (payload.skill.visibility !== 'public') {
            throw new PublicSkillDetailCacheBypass(payload.skill.visibility, payload);
          }
          return payload;
        },
        PUBLIC_CACHE_TTL_SECONDS,
        { waitUntil, revision: await getLicenseDiscoveryRevision(db, request) }
      );

      data = cached.data;
      cacheStatus = cached.hit ? 'HIT' : 'MISS';
    } catch (err) {
      if (err instanceof PublicSkillDetailCacheBypass) {
        data = err.data;
      } else {
        throw err;
      }
    }
  } else {
    data = await fetchSkillDetailPayload(db, slug, {
      r2,
      waitUntil,
      includeRecommendSkills: false,
      recommendAlgoVersion,
    });
  }

  if (!data) {
    return {
      data: null,
      cacheControl: 'no-store',
      cacheStatus: 'BYPASS',
      error: 'Skill not found',
      status: 404,
    };
  }

  if (data.skill.visibility === 'private') {
    const auth = await getAuthContext(request, locals, db);
    if (!auth.userId && !auth.orgId) {
      return {
        data: null,
        cacheControl: 'no-store',
        cacheStatus: 'BYPASS',
        error: 'Authentication required',
        status: 401,
      };
    }
    if (!auth.scopes.includes('read')) {
      return {
        data: null,
        cacheControl: 'no-store',
        cacheStatus: 'BYPASS',
        error: "Scope 'read' required",
        status: 403,
      };
    }
    const hasAccess = await checkSkillAccess(data.skill.id, {
      userId: auth.userId,
      orgId: auth.orgId,
    }, db);
    if (!hasAccess) {
      return {
        data: null,
        cacheControl: 'no-store',
        cacheStatus: 'BYPASS',
        error: 'You do not have permission to access this skill',
        status: 403,
      };
    }

    if (includeRecommendSkills) {
      data = {
        ...data,
        recommendSkills: await resolveRecommendSkills(db, data.skill, {
          r2,
          waitUntil,
          recommendAlgoVersion,
          tier: data.skill.tier,
        }),
      };
    }

    return {
      data,
      cacheControl: 'private, no-cache',
      cacheStatus: 'BYPASS',
      status: 200,
    };
  }

  if (data.skill.visibility === 'unlisted') {
    if (includeRecommendSkills) {
      data = {
        ...data,
        recommendSkills: await resolveRecommendSkills(db, data.skill, {
          r2,
          waitUntil,
          recommendAlgoVersion,
          tier: data.skill.tier,
        }),
      };
    }

    return {
      data,
      cacheControl: 'private, no-cache',
      cacheStatus: 'BYPASS',
      status: 200,
    };
  }

  return {
    data: includeRecommendSkills && cacheStatus !== 'HIT'
      ? { ...data, recommendSkills: await filterQualityEligibleSkills(db, data.recommendSkills, waitUntil) }
      : data,
    cacheControl: `public, max-age=${PUBLIC_CACHE_TTL_SECONDS}, stale-while-revalidate=600`,
    cacheStatus,
    status: 200,
  };
}
