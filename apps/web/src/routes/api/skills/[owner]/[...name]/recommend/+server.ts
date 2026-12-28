import { filterQualityEligibleSkills } from '$lib/server/skill/quality-discovery';
import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import type { ApiResponse, SkillCardData } from '$lib/types';
import { getCached, invalidateCache } from '$lib/server/cache';
import { getLicenseDiscoveryRevision } from '$lib/server/cache/license-discovery';
import { getAuthContext, requireScope } from '$lib/server/auth/middleware';
import { checkSkillAccess } from '$lib/server/auth/permissions';
import { getLightweightRecommendedSkills, getRecommendedSkills } from '$lib/server/db/business/recommend';
import { isOpenClawUserAgent } from '$lib/server/openclaw/agent-markdown';
import { isCrawlerLikeRequest } from '$lib/server/request-client';
import { buildSkillSlug, normalizeSkillName, normalizeSkillOwner } from '$lib/skill-path';
import {
  buildRecommendPrecomputedCacheKey,
  type RecommendRefreshStateRow,
  readCachedRecommendSkills,
  RECOMMEND_ONLINE_CACHE_TTL_SECONDS,
  shouldRefreshPrecomputedRecommend,
} from '$lib/server/ranking/recommend-cache';
import {
  markRecommendDirty,
  markRecommendFallbackServed,
  normalizeRecommendAlgoVersion,
  upsertRecommendStateFailure,
  upsertRecommendStateSuccess,
  writeRecommendPrecomputedPayload,
} from '$lib/server/ranking/recommend-precompute';
import {
  buildOnlineRecommendCacheKey,
  getRealtimeRecommendMode,
  shouldLoadRecommendSignals,
  shouldMarkLightweightRecommendFallback,
  type RealtimeRecommendMode,
} from '$lib/server/ranking/recommend-runtime';

const RECOMMEND_RESPONSE_LIMIT = 6;
const RECOMMEND_CACHE_LIMIT = 10;
function shouldSuppressRealtimeFallback(request: Request, tier: string | null | undefined): boolean {
  if (!isCrawlerLikeRequest(request)) {
    return false;
  }

  return tier !== 'hot' && tier !== 'warm';
}

interface RuntimeEnv {
  DB?: D1Database;
  R2?: R2Bucket;
  WORKER_SECRET?: string;
  RECOMMEND_ALGO_VERSION?: string;
}

interface SkillContextRow {
  id: string;
  slug: string;
  repoOwner: string | null;
  visibility: 'public' | 'private' | 'unlisted' | null;
  tier: string | null;
  recommendDirty: RecommendRefreshStateRow['recommendDirty'];
  recommendNextUpdateAt: RecommendRefreshStateRow['recommendNextUpdateAt'];
  recommendPrecomputedAt: RecommendRefreshStateRow['recommendPrecomputedAt'];
  recommendAlgoVersion: RecommendRefreshStateRow['recommendAlgoVersion'];
  recommendLastFallbackAt: number | null;
}

function hasStatus(errorValue: unknown): errorValue is { status: number } {
  return typeof errorValue === 'object' && errorValue !== null && 'status' in errorValue;
}

function parseJsonStringArray(value: string | null): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    return [];
  }
}

function parseLightweightCategoryHints(url: URL): string[] {
  const seen = new Set<string>();

  return url.searchParams
    .getAll('category')
    .map((value) => value.trim().toLowerCase())
    .filter((value) => /^[a-z0-9-]{1,64}$/.test(value))
    .filter((value) => {
      if (seen.has(value)) return false;
      seen.add(value);
      return true;
    })
    .slice(0, 3);
}

function hasNonEmptyRecommendSkills(recommendSkills: SkillCardData[] | null | undefined): recommendSkills is SkillCardData[] {
  return Array.isArray(recommendSkills) && recommendSkills.length > 0;
}

function isAuthorizedWorkerRefresh(request: Request, env: RuntimeEnv | undefined): boolean {
  const secret = env?.WORKER_SECRET;
  if (!secret) return false;
  return request.headers.get('authorization') === `Bearer ${secret}`;
}

export const GET: RequestHandler = async ({ params, platform, request, locals, url }) => {
  const perfStart = performance.now();
  const serverTimings: Array<{ name: string; dur: number; desc?: string }> = [];
  const pushTiming = (name: string, start: number, desc?: string) => {
    serverTimings.push({ name, dur: Math.max(0, performance.now() - start), desc });
  };
  const timed = async <T>(name: string, fn: () => Promise<T>, desc?: string): Promise<T> => {
    const start = performance.now();
    try {
      return await fn();
    } finally {
      pushTiming(name, start, desc);
    }
  };
  const buildServerTimingHeader = () => {
    const entries = [
      ...serverTimings,
      { name: 'total', dur: Math.max(0, performance.now() - perfStart), desc: 'recommend api' }
    ];
    return entries
      .map((entry) => {
        const dur = Number(entry.dur.toFixed(1));
        const descPart = entry.desc ? `;desc="${entry.desc.replace(/"/g, '')}"` : '';
        return `${entry.name};dur=${dur}${descPart}`;
      })
      .join(', ');
  };

  const owner = normalizeSkillOwner(params.owner);
  const name = normalizeSkillName(params.name);
  if (!owner || !name) {
    throw error(400, 'Invalid skill identifier');
  }

  const env = platform?.env as RuntimeEnv | undefined;
  const db = env?.DB;
  if (!db) {
    return json({
      success: false,
      error: 'Database not available',
    } satisfies ApiResponse<never>, { status: 503 });
  }

  const slug = buildSkillSlug(owner, name);
  const forceRefresh = url.searchParams.get('refresh') === '1';
  const algoVersion = normalizeRecommendAlgoVersion(env?.RECOMMEND_ALGO_VERSION);
  const now = Date.now();
  const waitUntil = platform?.context?.waitUntil?.bind(platform.context);
  const isOpenClawRequest = isOpenClawUserAgent(request.headers.get('user-agent'));
  const lightweightCategoryHints = parseLightweightCategoryHints(url);

  if (forceRefresh && !isAuthorizedWorkerRefresh(request, env)) {
    return json({
      success: false,
      error: 'Forbidden',
    } satisfies ApiResponse<never>, { status: 403 });
  }

  try {
    const skill = await timed(
      'ctx_skill',
      () => db.prepare(`
      SELECT
        s.id,
        s.slug,
        s.repo_owner as repoOwner,
        s.visibility,
        s.tier,
        rs.dirty as recommendDirty,
        rs.next_update_at as recommendNextUpdateAt,
        rs.precomputed_at as recommendPrecomputedAt,
        rs.algo_version as recommendAlgoVersion,
        rs.last_fallback_at as recommendLastFallbackAt
      FROM skills s
      LEFT JOIN skill_recommend_state rs ON rs.skill_id = s.id
      WHERE s.slug = ? AND s.github_hidden_visibility IS NULL
      LIMIT 1
    `)
        .bind(slug)
        .first<SkillContextRow>(),
      'skill context + recommend state'
    );

    if (!skill) {
      return json({
        success: false,
        error: 'Skill not found',
      } satisfies ApiResponse<never>, { status: 404 });
    }

    if (skill.visibility === 'private') {
      const auth = await getAuthContext(request, locals, db);
      if (!auth.userId && !auth.orgId) {
        return json({
          success: false,
          error: 'Authentication required',
        } satisfies ApiResponse<never>, { status: 401 });
      }
      requireScope(auth, 'read');
      const hasAccess = await checkSkillAccess(skill.id, {
        userId: auth.userId,
        orgId: auth.orgId,
      }, db);
      if (!hasAccess) {
        return json({
          success: false,
          error: 'You do not have permission to access this skill',
        } satisfies ApiResponse<never>, { status: 403 });
      }
    }

    let skillCategories: string[] | null = null;
    let skillTags: string[] | null = null;
    const suppressRealtimeFallback = !forceRefresh
      && skill.visibility === 'public'
      && shouldSuppressRealtimeFallback(request, skill.tier);
    const loadSkillSignals = async (): Promise<{ categories: string[]; tags: string[] }> => {
      if (skillCategories && skillTags) {
        return { categories: skillCategories, tags: skillTags };
      }

      const signals = await timed(
        'ctx_signals',
        () => db.prepare(`
          SELECT
            (
              SELECT json_group_array(sc.category_slug)
              FROM skill_categories sc
              WHERE sc.skill_id = ?
            ) as categoriesJson,
            (
              SELECT json_group_array(st.tag)
              FROM skill_tags st
              WHERE st.skill_id = ?
            ) as tagsJson
        `)
          .bind(skill.id, skill.id)
          .first<{ categoriesJson: string | null; tagsJson: string | null }>(),
        'skill categories + tags'
      );

      skillCategories = parseJsonStringArray(signals?.categoriesJson ?? null);
      skillTags = parseJsonStringArray(signals?.tagsJson ?? null);
      return { categories: skillCategories, tags: skillTags };
    };

    const precomputedCacheKey = buildRecommendPrecomputedCacheKey(skill.id, algoVersion);

    const computeRecommendOnline = async (
      useOnlineCache: boolean,
      mode: RealtimeRecommendMode
    ): Promise<SkillCardData[]> => {
      const licenseRevision = skill.visibility === 'public'
        ? await getLicenseDiscoveryRevision(db, request)
        : undefined;
      const recommendEnv = licenseRevision !== undefined ? { DB: db, licenseRevision } : { DB: db };
      const runCompute = async () => {
        const publicCache = skill.visibility === 'public' && !forceRefresh
          ? { waitUntil, revision: licenseRevision }
          : undefined;
        if (mode === 'lightweight') {
          return getLightweightRecommendedSkills(
            recommendEnv,
            skill.id,
            lightweightCategoryHints,
            skill.repoOwner || '',
            RECOMMEND_CACHE_LIMIT,
            (name, dur, desc) => {
              serverTimings.push({ name, dur, desc });
            },
            false,
            publicCache
          );
        }

        const signals = shouldLoadRecommendSignals(mode)
          ? await loadSkillSignals()
          : { categories: [], tags: [] };
        return getRecommendedSkills(
          recommendEnv,
          skill.id,
          signals.categories,
          skill.repoOwner || '',
          RECOMMEND_CACHE_LIMIT,
          (name, dur, desc) => {
            serverTimings.push({ name, dur, desc });
          },
          false,
          signals.tags,
          publicCache
        );
      };

      if (!useOnlineCache) {
        return runCompute();
      }

      const { data } = await getCached(
        buildOnlineRecommendCacheKey(skill.id, mode),
        runCompute,
        RECOMMEND_ONLINE_CACHE_TTL_SECONDS,
        { waitUntil, revision: licenseRevision }
      );
      return data;
    };

    const persistPrecomputed = async (recommendSkills: SkillCardData[]): Promise<void> => {
      if (skill.visibility !== 'public') return;
      const computedAt = Date.now();

      try {
        await writeRecommendPrecomputedPayload(env?.R2, {
          version: 'v1',
          algoVersion,
          skillId: skill.id,
          computedAt,
          recommendSkills: recommendSkills.slice(0, RECOMMEND_RESPONSE_LIMIT).map((item) => ({
            id: item.id,
            name: item.name,
            slug: item.slug,
            description: item.description,
            repoOwner: item.repoOwner,
            repoName: item.repoName,
            stars: item.stars,
            forks: item.forks,
            trendingScore: item.trendingScore,
            updatedAt: item.updatedAt,
            authorAvatar: item.authorAvatar ?? null,
            categories: [],
          })),
        });
      } catch (persistError) {
        console.error('Failed to persist recommend precompute:', persistError);
        try {
          await upsertRecommendStateFailure(db, { skillId: skill.id, now: computedAt });
        } catch (stateFailureError) {
          console.warn('Failed to record recommend precompute failure state:', stateFailureError);
        }
        throw persistError;
      }

      try {
        await upsertRecommendStateSuccess(db, {
          skillId: skill.id,
          tier: skill.tier,
          algoVersion,
          now: computedAt,
        });
      } catch (stateError) {
        console.warn('Failed to update recommend precompute success state:', stateError);
      }

      try {
        await invalidateCache(precomputedCacheKey);
      } catch (cacheError) {
        console.warn('Failed to invalidate precomputed recommend cache:', cacheError);
      }
    };

    const refreshInBackground = (): void => {
      if (!waitUntil) return;
      serverTimings.push({ name: 'backfill_scheduled', dur: 0, desc: 'stale-hit' });
      waitUntil(
        (async () => {
          try {
            const refreshed = await computeRecommendOnline(false, 'full');
            await persistPrecomputed(refreshed);
          } catch (refreshError) {
            console.error('Failed background refresh for recommend precompute:', refreshError);
          }
        })()
      );
    };

    if (!forceRefresh && skill.visibility === 'public') {
      const { recommendSkills: precomputedRecommendSkills, hit: precomputedCacheHit } = await timed(
        'precomputed_read',
        async () => {
          try {
            return await readCachedRecommendSkills({
              db,
              skillId: skill.id,
              r2: env?.R2,
              algoVersion,
              waitUntil,
              limit: RECOMMEND_RESPONSE_LIMIT,
            });
          } catch (precomputedReadError) {
            console.warn('Failed to read precomputed recommend payload:', precomputedReadError);
            return {
              recommendSkills: null,
              hit: false,
              algoVersion,
            };
          }
        },
        'cache+r2'
      );

      const hasEmptyPrecomputedRecommend = Array.isArray(precomputedRecommendSkills)
        && precomputedRecommendSkills.length === 0;
      const shouldServePrecomputedRecommend = precomputedRecommendSkills !== null
        && (
          hasNonEmptyRecommendSkills(precomputedRecommendSkills)
          || isOpenClawRequest
          || suppressRealtimeFallback
        );

      if (shouldServePrecomputedRecommend) {
        if (
          shouldRefreshPrecomputedRecommend(skill, algoVersion, now)
          && !suppressRealtimeFallback
        ) {
          refreshInBackground();
        } else if (suppressRealtimeFallback) {
          serverTimings.push({ name: 'refresh_suppressed', dur: 0, desc: 'crawler-cold-skip' });
        }

        return json({
          success: true,
          data: {
            recommendSkills: precomputedRecommendSkills,
          },
        } satisfies ApiResponse<{ recommendSkills: SkillCardData[] }>, {
          headers: {
            'Cache-Control': 'private, no-cache',
            'X-Cache': precomputedCacheHit ? 'HIT' : 'MISS',
            'Server-Timing': buildServerTimingHeader(),
          },
        });
      }

      if (hasEmptyPrecomputedRecommend) {
        serverTimings.push({ name: 'precomputed_empty_bypass', dur: 0, desc: 'online-fallback' });
      }

      if (isOpenClawRequest || suppressRealtimeFallback) {
        const headers: Record<string, string> = {
          'Cache-Control': 'private, no-cache',
          'X-Cache': precomputedCacheHit ? 'HIT' : 'MISS',
          'Server-Timing': buildServerTimingHeader(),
        };
        if (suppressRealtimeFallback) {
          headers.Vary = 'User-Agent';
        }

        serverTimings.push({
          name: 'fallback_online',
          dur: 0,
          desc: isOpenClawRequest ? 'openclaw-cache-only' : 'crawler-cold-skip'
        });
        return json({
          success: true,
          data: {
            recommendSkills: [],
          },
        } satisfies ApiResponse<{ recommendSkills: SkillCardData[] }>, {
          headers,
        });
      }
    }

    const realtimeRecommendMode = getRealtimeRecommendMode(skill.visibility, skill.tier, forceRefresh);
    const shouldMarkLightweightFallback = realtimeRecommendMode === 'lightweight'
      && shouldMarkLightweightRecommendFallback(skill.recommendLastFallbackAt, now);
    const shouldQueueLightweightBackfill = skill.tier === 'cool';
    const recommendSkills = await timed(
      'fallback_online',
      () => computeRecommendOnline(!forceRefresh && skill.visibility === 'public', realtimeRecommendMode),
      forceRefresh
        ? 'force refresh'
        : realtimeRecommendMode === 'full'
          ? 'online fallback'
          : 'lightweight online fallback'
    );

    if (skill.visibility !== 'public') {
      serverTimings.push({ name: 'backfill_skipped', dur: 0, desc: 'non-public' });
    } else if (forceRefresh) {
      await persistPrecomputed(recommendSkills);
    } else if (realtimeRecommendMode === 'lightweight' && shouldMarkLightweightFallback) {
      const markPendingRefresh = async () => {
        try {
          if (shouldQueueLightweightBackfill) {
            await markRecommendDirty(db, skill.id);
          }
          await markRecommendFallbackServed(db, skill.id);
        } catch (backfillError) {
          console.error('Failed lightweight fallback recommend refresh mark:', backfillError);
        }
      };

      if (waitUntil) {
        serverTimings.push({
          name: 'backfill_scheduled',
          dur: 0,
          desc: shouldQueueLightweightBackfill ? 'lightweight-fallback' : 'lightweight-cold-skip'
        });
        waitUntil(markPendingRefresh());
      } else {
        await markPendingRefresh();
      }
    } else if (realtimeRecommendMode === 'lightweight') {
      serverTimings.push({ name: 'backfill_skipped', dur: 0, desc: 'lightweight-cooldown' });
    } else if (waitUntil) {
      serverTimings.push({ name: 'backfill_scheduled', dur: 0, desc: 'fallback' });
      waitUntil(
        (async () => {
          try {
            await Promise.all([
              persistPrecomputed(recommendSkills),
              markRecommendFallbackServed(db, skill.id),
            ]);
          } catch (backfillError) {
            console.error('Failed fallback backfill for recommend precompute:', backfillError);
          }
        })()
      );
    } else {
      try {
        await Promise.all([
          persistPrecomputed(recommendSkills),
          markRecommendFallbackServed(db, skill.id),
        ]);
      } catch (backfillError) {
        console.error('Failed synchronous fallback backfill for recommend precompute:', backfillError);
      }
    }

    const responseHeaders: Record<string, string> = {
      'Cache-Control': 'private, no-cache',
      'X-Cache': 'MISS',
      'Server-Timing': buildServerTimingHeader(),
    };
    if (skill.visibility !== 'public') {
      responseHeaders['Cache-Control'] = 'private, no-store';
      responseHeaders['X-Cache'] = 'BYPASS';
      responseHeaders['CDN-Cache-Control'] = 'no-store';
      responseHeaders.Vary = 'Authorization, Cookie';
    }

    return json({
      success: true,
      data: {
        recommendSkills: await filterQualityEligibleSkills(db, recommendSkills.slice(0, RECOMMEND_RESPONSE_LIMIT), waitUntil),
      },
    } satisfies ApiResponse<{ recommendSkills: SkillCardData[] }>, {
      headers: responseHeaders,
    });
  } catch (err) {
    console.error('Error fetching recommend skills:', err);
    if (hasStatus(err)) throw err;
    return json({
      success: false,
      error: 'Failed to fetch recommend skills',
    } satisfies ApiResponse<never>, {
      status: 500,
      headers: {
        'Server-Timing': buildServerTimingHeader(),
      }
    });
  }
};
