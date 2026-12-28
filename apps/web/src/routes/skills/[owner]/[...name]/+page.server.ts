import { withDiscoveryAvailability } from '$lib/server/db/shared/discovery-load';
import { D1_RETRY_AFTER_SECONDS, isD1ReadUnavailable } from '$lib/server/db/shared/overload';
import { STREAMED_README_PARAM } from '$lib/markdown/readme-protocol';
import { streamReadmeOpening } from '$lib/server/skill/progressive-readme';
import { getReadmeOpeningSource } from '$lib/markdown/readme-opening';
import { filterQualityEligibleSkills } from '$lib/server/skill/quality-discovery';
import { sanitizeSummary } from '$lib/seo/summary';
import { localizeHref } from '$lib/seo/locale-path';
import type { PageServerLoad } from './$types';
import { redirect, isRedirect } from '@sveltejs/kit';
import { getSkillBySlug } from '$lib/server/db/business/detail';
import { getLightweightRecommendedSkills, getRecommendedSkills } from '$lib/server/db/business/recommend';
import { loadSkillReadmeFromR2 } from '$lib/server/db/business/readme';
import { getCached, invalidateCache, peekCachedText, putCachedText } from '$lib/server/cache';
import { getLicenseDiscoveryRevision } from '$lib/server/cache/license-discovery';
import { getOrRenderHighlightedReadme, getPublicReadmeHtml } from '$lib/server/skill/highlighted-readme';
import { setPublicPageCache } from '$lib/server/cache/page';
import { buildSkillSeoPayload } from '$lib/seo/skill-seo';
import {
  normalizeRecommendAlgoVersion,
  upsertRecommendStateFailure,
  upsertRecommendStateSuccess,
  writeRecommendPrecomputedPayload,
} from '$lib/server/ranking/recommend-precompute';
import {
  buildRecommendPrecomputedCacheKey,
  readCachedRecommendSkills,
  RECOMMEND_ONLINE_CACHE_TTL_SECONDS,
  readRecommendRefreshState,
  shouldRefreshPrecomputedRecommend,
} from '$lib/server/ranking/recommend-cache';
import {
  buildOnlineRecommendCacheKey,
  getRealtimeRecommendMode,
  shouldLoadRecommendSignals,
} from '$lib/server/ranking/recommend-runtime';
import { buildSkillPathFromOwnerAndName, buildSkillSlug, normalizeSkillName, normalizeSkillOwner } from '$lib/skill-path';
import type { SkillCardData, SkillDetail } from '$lib/types';
import { buildSkillInstallData } from '$lib/skill-install';
import { isSeoIndexableSkill } from '$lib/seo/indexability';
import { isCrawlerLikeRequest } from '$lib/server/request-client';

const PUBLIC_SKILL_HTML_CACHE_HEADER = 'X-Skillscat-Public-Skill-Cache';
// Keyed by skill ID + readme version, so entries are immutable after a skill update.
const README_HTML_CACHE_TTL = 60 * 60 * 24 * 30;
const RECOMMEND_REFRESH_CHECK_COOLDOWN_MS = 60_000;
const MAX_RECOMMEND_COOLDOWN_ENTRIES = 500;

const pendingReadmeHtmlLoads = new Map<string, Promise<{ html: string; highlighted: boolean }>>();
const recommendRefreshCheckCooldownByDb = new WeakMap<D1Database, Map<string, number>>();

function tryAcquireRecommendRefreshCooldown(
  db: D1Database | undefined,
  skillId: string,
  now = Date.now()
): boolean {
  if (!db) return true;
  let cooldowns = recommendRefreshCheckCooldownByDb.get(db);
  if (!cooldowns) {
    cooldowns = new Map();
    recommendRefreshCheckCooldownByDb.set(db, cooldowns);
  }
  const expiresAt = cooldowns.get(skillId);
  if (expiresAt !== undefined && now < expiresAt) {
    return false;
  }
  if (cooldowns.size >= MAX_RECOMMEND_COOLDOWN_ENTRIES) {
    for (const [key, exp] of cooldowns) {
      if (now >= exp) cooldowns.delete(key);
    }
    if (cooldowns.size >= MAX_RECOMMEND_COOLDOWN_ENTRIES) {
      const oldestKey = cooldowns.keys().next().value;
      if (oldestKey !== undefined) cooldowns.delete(oldestKey);
    }
  }
  cooldowns.set(skillId, now + RECOMMEND_REFRESH_CHECK_COOLDOWN_MS);
  return true;
}

type SkillPageErrorKind = 'not_found' | 'temporary_failure';

function hasNonEmptyRecommendSkills(recommendSkills: SkillCardData[] | null | undefined): recommendSkills is SkillCardData[] {
  return Array.isArray(recommendSkills) && recommendSkills.length > 0;
}

/**
 * Multi-segment skill detail page: /skills/[owner]/[...name]
 *
 * This route handles URLs like:
 * - /skills/testowner/testrepo
 * - /skills/testowner/testrepo/sub-skill
 *
 * with unified slug format: owner/name...
 */
export const load: PageServerLoad = withDiscoveryAvailability(async ({ params, platform, locals, request, setHeaders, isDataRequest }) => {
  const perfStart = performance.now();
  const serverTimings: Array<{ name: string; dur: number; desc?: string }> = [];
  let serverTimingFlushed = false;

  const pushTiming = (name: string, start: number, desc?: string) => {
    serverTimings.push({
      name,
      dur: Math.max(0, performance.now() - start),
      desc,
    });
  };

  const timed = async <T>(name: string, fn: () => Promise<T>, desc?: string): Promise<T> => {
    const start = performance.now();
    try {
      return await fn();
    } finally {
      pushTiming(name, start, desc);
    }
  };

  const flushServerTiming = () => {
    if (serverTimingFlushed) return;
    serverTimingFlushed = true;
    serverTimings.push({
      name: 'total',
      dur: Math.max(0, performance.now() - perfStart),
      desc: isDataRequest ? 'data' : 'html',
    });
    setHeaders({
      'Server-Timing': serverTimings
        .map((entry) => {
          const dur = Number(entry.dur.toFixed(1));
          const descPart = entry.desc ? `;desc="${entry.desc.replace(/"/g, '')}"` : '';
          return `${entry.name};dur=${dur}${descPart}`;
        })
        .join(', '),
    });
  };

  const finish = <T>(value: T): T => {
    flushServerTiming();
    return value;
  };

  const createNotFoundResult = () => ({
    skill: null,
    recommendSkills: [] as SkillCardData[],
    error: 'Skill not found or you do not have permission to view it.',
    errorKind: 'not_found' as SkillPageErrorKind,
  });

  const createTemporaryFailureResult = (unavailable: boolean) => ({
    unavailable,
    skill: null,
    recommendSkills: [] as SkillCardData[],
    error: 'Failed to load skill',
    errorKind: 'temporary_failure' as SkillPageErrorKind,
  });

  const env = {
    DB: platform?.env?.DB,
    R2: platform?.env?.R2,
    KV: platform?.env?.KV,
  };
  const recommendAlgoVersion = normalizeRecommendAlgoVersion(
    (platform?.env as { RECOMMEND_ALGO_VERSION?: string } | undefined)?.RECOMMEND_ALGO_VERSION
  );

  const userId = locals.user?.id || null;
  const readPrincipal = locals.authPrincipal?.scopes.includes('read')
    ? {
        userId: locals.authPrincipal.userId,
        orgId: locals.authPrincipal.orgId,
      }
    : null;

  const normalizedOwner = normalizeSkillOwner(params.owner);
  const normalizedName = normalizeSkillName(params.name);
  if (!normalizedOwner) {
    setHeaders({
      'X-Skillscat-Status-Override': '404',
      'Cache-Control': 'no-store',
    });
    return finish(createNotFoundResult());
  }

  if (!normalizedName) {
    setHeaders({
      'X-Skillscat-Status-Override': '404',
      'Cache-Control': 'no-store',
    });
    return finish(createNotFoundResult());
  }

  if (normalizedOwner !== params.owner || normalizedName !== params.name) {
    throw redirect(308, localizeHref(buildSkillPathFromOwnerAndName(normalizedOwner, normalizedName), locals.locale, true));
  }

  const slug = buildSkillSlug(normalizedOwner, normalizedName);

  try {
    const detail = await timed(
      'skill_detail',
      () => getSkillBySlug(
        env,
        slug,
        readPrincipal,
        (name, dur, desc) => {
          serverTimings.push({ name, dur, desc });
        },
        // Both SSR and data navigation use the rendered README cache below.
        // Fetch raw Markdown only when rendering is actually necessary.
        true
      ),
      'db+r2'
    );

    if (!detail) {
      setHeaders({
        'X-Skillscat-Status-Override': '404',
      });
      return finish(createNotFoundResult());
    }

    const { introductions = {}, readmeOpening, ...skill } = detail;

    // Indexability falls back to raw README content when the description is
    // absent. Preserve that decision (including frontmatter-only documents).
    if (!skill.description?.trim() && !skill.readme && !readmeOpening) {
      try {
        skill.readme = await loadSkillReadmeFromR2(env, skill);
      } catch (readmeError) {
        console.error('Error reading SKILL.md for indexability:', readmeError);
      }
    }

    const isIndexable = () => isSeoIndexableSkill(readmeOpening && !skill.readme ? { ...skill, readme: readmeOpening } : skill);
    if (locals.locale === 'zh-CN') {
      if (!introductions['zh-CN'] || !isIndexable()) {
        throw redirect(307, buildSkillPathFromOwnerAndName(normalizedOwner, normalizedName));
      }
    }
    const shouldDeferUserState = skill.visibility === 'public';
    const waitUntil = platform?.context?.waitUntil?.bind(platform.context);

    // Start the readme and bookmark work immediately: neither depends on the
    // recommend cache read below, so they should overlap with it instead of
    // waiting for one extra R2 round trip before they can begin.
    const loadRenderedReadme = (onOpening?: (markdown: string) => void) => timed(
      'readme_html',
      async (): Promise<string> => {
        const loadRawReadme = async () => {
          // An empty D1 value also falls back to R2, as getSkillBySlug did.
          // Retain source presence even if rendering produces empty HTML.
          if (!skill.readme) skill.readme = await loadSkillReadmeFromR2(env, skill, readmeOpening ? undefined : onOpening);
          return skill.readme;
        };

        const readmeVersion = skill.contentHash ?? skill.currentVersionId ?? skill.updatedAt ?? skill.indexedAt ?? 0;

        if (skill.visibility === 'private') {
          // Private skills never touch shared caches or R2 derived objects; highlight per request.
          const rawReadme = await loadRawReadme();
          if (!rawReadme) return '';
          const { renderHighlightedReadmeMarkdown } = await import('$lib/server/text/highlight');
          return renderHighlightedReadmeMarkdown(rawReadme);
        }

        if (skill.visibility === 'unlisted') {
          // Unlisted skills use immutable versioned R2 derived HTML without shared Cache API entries.
          return getOrRenderHighlightedReadme({
            r2: env.R2,
            skillId: skill.id,
            readmeVersion,
            waitUntil,
            render: async () => {
              const rawReadme = await loadRawReadme();
              if (!rawReadme) return '';
              const { renderHighlightedReadmeMarkdown } = await import('$lib/server/text/highlight');
              return renderHighlightedReadmeMarkdown(rawReadme);
            },
          });
        }

        // Version-keyed (contentHash/updatedAt/indexedAt) so entries are immutable
        // after a skill update: raw-text colo Cache API in front of the R2 derived object.
        const displayCacheKey = `readme:html:display:v3:${skill.id}:${readmeVersion}`;
        const cachedDisplayHtml = await peekCachedText(displayCacheKey, { allowLegacyFallback: false });
        if (cachedDisplayHtml !== null) {
          return cachedDisplayHtml;
        }

        let inFlight = pendingReadmeHtmlLoads.get(displayCacheKey);
        const readable = !inFlight && isDataRequest && waitUntil ? Promise.withResolvers<string>() : null;
        if (!inFlight) {
          const loadPromise = getPublicReadmeHtml({
            r2: env.R2,
            skillId: skill.id,
            readmeVersion,
            waitUntil,
            loadMarkdown: loadRawReadme,
            inlineMarkdown: skill.readme,
            onReadable: readable?.resolve,
          }).then((result) => {
            if (result.highlighted && Boolean(result.html)) {
              void putCachedText(displayCacheKey, result.html, README_HTML_CACHE_TTL, {
                waitUntil,
                contentType: 'text/html; charset=utf-8',
              });
            }
            return result;
          }).finally(() => {
            if (pendingReadmeHtmlLoads.get(displayCacheKey) === loadPromise) {
              pendingReadmeHtmlLoads.delete(displayCacheKey);
            }
          });
          inFlight = loadPromise;
          pendingReadmeHtmlLoads.set(displayCacheKey, loadPromise);
        }
        const highlighted = inFlight.then((result) => result.html);
        if (readable && waitUntil) {
          // On an edge miss the plain article can win. Finish the same lookup so
          // later visitors can reuse the highlighted result without another render.
          waitUntil(highlighted.catch(() => undefined));
          return Promise.race([readable.promise, highlighted]);
        }
        return highlighted;
      },
      'secondary'
    ).then((html) => (html || skill.readme) ? { html } : null).catch((error: unknown) => {
      console.error('Failed to render/read cached SKILL.md HTML:', error);
      return { failed: true } as const;
    });

    const legacyData = isDataRequest && new URL(request.url).searchParams.get(STREAMED_README_PARAM) !== '1';
    const streamContent = isDataRequest && !legacyData && skill.visibility === 'public';
    const renderedReadmePromise = streamContent
      ? streamReadmeOpening(readmeOpening ?? getReadmeOpeningSource(skill.readme ?? ''), loadRenderedReadme)
      : loadRenderedReadme();

    const isBookmarkedPromise = shouldDeferUserState
      ? Promise.resolve(false)
      : timed(
        'bookmark',
        async () => {
          if (!userId || !env.DB) return false;
          const bookmark = await env.DB.prepare(
            'SELECT 1 FROM favorites WHERE user_id = ? AND skill_id = ?'
          ).bind(userId, skill.id).first();
          return !!bookmark;
        },
        'secondary'
      ).catch((error: unknown) => {
        console.error('Failed to load bookmark state:', error);
        return false;
      });

    let readyRecommendations: SkillCardData[] | undefined;
    const recommendSkillsPromise = (async () => {
      const cachedRecommendSkillsResult = skill.visibility === 'public'
        ? await timed(
          'recommend_cached',
          async () => {
            try {
              return await readCachedRecommendSkills({
                db: env.DB,
                skillId: skill.id,
                r2: env.R2,
                algoVersion: recommendAlgoVersion,
                waitUntil,
                limit: 10,
              });
            } catch (cachedRecommendError) {
              console.warn('Failed to read cached recommend skills:', cachedRecommendError);
              return {
                recommendSkills: null,
                hit: false,
                algoVersion: recommendAlgoVersion,
              };
            }
          },
          'cache+r2'
        )
        : null;
      const cachedRecommendSkills = cachedRecommendSkillsResult?.recommendSkills ?? null;
      const usableCachedRecommendSkills = hasNonEmptyRecommendSkills(cachedRecommendSkills)
        ? cachedRecommendSkills
        : null;
      const suppressCrawlerColdRefresh = isCrawlerLikeRequest(request)
        && skill.tier !== 'hot'
        && skill.tier !== 'warm';

      if (
        skill.visibility === 'public'
        && cachedRecommendSkills !== null
        && waitUntil
        && !suppressCrawlerColdRefresh
        && tryAcquireRecommendRefreshCooldown(env.DB, skill.id)
      ) {
        serverTimings.push({ name: 'recommend_state', dur: 0, desc: 'deferred' });
        waitUntil(
          (async () => {
            const recommendRefreshState = await readRecommendRefreshState(env.DB, skill.id);
            if (!shouldRefreshPrecomputedRecommend(recommendRefreshState, recommendAlgoVersion)) {
              return;
            }

            const licenseRevision = await getLicenseDiscoveryRevision(env.DB, request);
            const refreshed = await getRecommendedSkills(
              { DB: env.DB, licenseRevision },
              skill.id,
              skill.categories || [],
              skill.repoOwner || '',
              10,
              undefined,
              false,
              null,
              { waitUntil, revision: licenseRevision }
            );
            const computedAt = Date.now();
            try {
              await writeRecommendPrecomputedPayload(env.R2, {
                version: 'v1',
                algoVersion: recommendAlgoVersion,
                skillId: skill.id,
                computedAt,
                recommendSkills: refreshed.slice(0, 10).map((item) => ({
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
                  categories: item.categories ?? [],
                })),
              });
            } catch (persistError) {
              await upsertRecommendStateFailure(env.DB, {
                skillId: skill.id,
                now: computedAt,
              }).catch(() => undefined);
              throw persistError;
            }

            await upsertRecommendStateSuccess(env.DB, {
              skillId: skill.id,
              tier: skill.tier,
              algoVersion: recommendAlgoVersion,
              now: computedAt,
            });
            await invalidateCache(buildRecommendPrecomputedCacheKey(skill.id, recommendAlgoVersion));
          })()
            .catch((recommendRefreshError) => {
              console.warn('Failed background refresh trigger for recommend skills:', recommendRefreshError);
            })
        );
      }

      return timed(
        'recommend',
        async () => {
          if (usableCachedRecommendSkills !== null) {
            return usableCachedRecommendSkills;
          }

          const realtimeRecommendMode = getRealtimeRecommendMode(skill.visibility, skill.tier, false);
          const licenseRevision = skill.visibility === 'public'
            ? await getLicenseDiscoveryRevision(env.DB, request)
            : undefined;
          const recommendEnv = licenseRevision !== undefined ? { ...env, licenseRevision } : env;
          const publicCache = skill.visibility === 'public' ? { waitUntil, revision: licenseRevision } : undefined;
          if (skill.visibility !== 'public' || realtimeRecommendMode === 'lightweight') {
            const load = () => getLightweightRecommendedSkills(
              recommendEnv,
              skill.id,
              skill.categories || [],
              skill.repoOwner || '',
              10,
              (name, dur, desc) => {
                serverTimings.push({ name, dur, desc });
              },
              false,
              publicCache
            );
            if (skill.visibility !== 'public') {
              return filterQualityEligibleSkills(env.DB, await load(), waitUntil);
            }
            const { data } = await getCached(
              buildOnlineRecommendCacheKey(skill.id, realtimeRecommendMode),
              load,
              RECOMMEND_ONLINE_CACHE_TTL_SECONDS,
              { waitUntil, staleWhileRevalidate: 120, revision: licenseRevision }
            );
            return filterQualityEligibleSkills(env.DB, data, waitUntil);
          }

          const shouldUseRecommendSignals = shouldLoadRecommendSignals(realtimeRecommendMode);
          const { data } = await getCached(
            buildOnlineRecommendCacheKey(skill.id, realtimeRecommendMode),
            () => getRecommendedSkills(
              recommendEnv,
              skill.id,
              shouldUseRecommendSignals ? (skill.categories || []) : [],
              skill.repoOwner || '',
              10,
              (name, dur, desc) => {
                serverTimings.push({ name, dur, desc });
              },
              false,
              shouldUseRecommendSignals ? null : [],
              publicCache
            ),
            RECOMMEND_ONLINE_CACHE_TTL_SECONDS,
            { waitUntil, revision: licenseRevision }
          );
          return filterQualityEligibleSkills(env.DB, data, waitUntil);
        },
        'secondary'
      );
    })().catch((error: unknown) => {
      console.error('Failed to load recommend skills:', error);
      return [];
    }).then((items) => {
      readyRecommendations = items;
      return items;
    });

    // Direct HTML includes the article for crawlers and readers without JS.
    // SvelteKit serializes the promise as a later chunk on client navigation.
    const readme = streamContent ? renderedReadmePromise : await renderedReadmePromise;

    const seoIndexable = isIndexable();
    const hasChineseIntroduction = Boolean(introductions['zh-CN']) && seoIndexable;
    const localizedSkill: SkillDetail = { ...skill,
      summary: locals.locale === 'zh-CN' ? introductions['zh-CN'] : introductions.en ?? sanitizeSummary(skill.summary),
      description: locals.locale === 'zh-CN' ? introductions['zh-CN'] ?? skill.description : skill.description?.trim() || introductions.en || null,
    };

    // Determine if this is a dot-folder skill (e.g., .claude/SKILL.md)
    const isDotFolderSkill = skill.skillPath ? /^\.[\w-]+/.test(skill.skillPath) : false;
    const skillForClient: SkillDetail = { ...localizedSkill, readme: null };
    const install = buildSkillInstallData(skillForClient);
    const seo = buildSkillSeoPayload(localizedSkill, locals.locale === 'zh-CN' || locals.locale === 'ca' ? locals.locale : 'en');

    if (shouldDeferUserState) {
      setPublicPageCache({
        setHeaders,
        request,
        isAuthenticated: false,
        sMaxAge: 300,
        staleWhileRevalidate: 1800,
        varyByLanguageHeader: false,
        varyByCookie: false,
      });
      setHeaders({ [PUBLIC_SKILL_HTML_CACHE_HEADER]: '1' });
    } else {
      setHeaders({
        'Cache-Control': 'private, no-store',
        'CDN-Cache-Control': 'no-store',
        Vary: 'Cookie, Authorization',
      });
    }

    const streamRecommendations = isDataRequest && shouldDeferUserState && !readyRecommendations;
    return finish({
      skill: skillForClient,
      install,
      readme,
      ...(legacyData && {
        hasReadme: Boolean(readme && 'html' in readme),
        renderedReadme: readme && 'html' in readme ? readme.html : '',
      }),
      recommendSkills: streamRecommendations ? [] : await recommendSkillsPromise,
      streamedRecommendations: streamRecommendations ? recommendSkillsPromise : undefined,
      isBookmarked: await isBookmarkedPromise,
      isAuthenticated: shouldDeferUserState ? false : Boolean(readPrincipal),
      deferUserState: shouldDeferUserState,
      trackPublicAccessClientSide: shouldDeferUserState,
      isDotFolderSkill,
      seo,
      seoIndexable,
      hasChineseIntroduction,
    });
  } catch (error) {
    if (isRedirect(error)) throw error;
    console.error('Error loading skill:', error);
    const unavailable = isD1ReadUnavailable(error);
    setHeaders({
      'X-Skillscat-Status-Override': unavailable ? '503' : '500',
      ...(unavailable && { 'Retry-After': String(D1_RETRY_AFTER_SECONDS) }),
      'Cache-Control': 'no-store',
    });
    return finish(createTemporaryFailureResult(unavailable));
  }
});
