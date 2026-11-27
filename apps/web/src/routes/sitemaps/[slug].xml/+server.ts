import { getSitemapXmlCacheKey } from '$lib/server/cache/keys';
import type { RequestHandler } from './$types';
import {
  type DynamicSitemapKind,
  SitemapNotFoundError,
  buildMissingSitemapResponse,
  missingScheduledSitemap,
  buildSitemapCacheControl,
  getExpandedCoreSitemapPages,
  buildUrlSetXml,
  createCachedSitemapResponse,
  getSitemapHotCacheTtlSeconds,
  getSitemapSharedMaxAgeSeconds,
  loadOrgsSitemapPage,
  loadProfilesSitemapPage,
  loadRecentOrgsSitemapPages,
  loadRecentProfilesSitemapPages,
  loadRecentSkillsSitemapPages,
  loadSkillsSitemapPage,
  normalizeSitemapRefreshMinIntervalSeconds,
  SITEMAP_CORE_BROWSER_MAX_AGE_SECONDS,
  SITEMAP_CORE_CACHE_TTL,
  SITEMAP_CORE_CACHE_KEY,
  SITEMAP_CORE_SHARED_MAX_AGE_SECONDS,
  SITEMAP_CORE_STALE_WHILE_REVALIDATE_SECONDS,
  SITEMAP_DYNAMIC_BROWSER_MAX_AGE_SECONDS,
  SITEMAP_DYNAMIC_CACHE_TTL,
  SITEMAP_DYNAMIC_SHARED_MAX_AGE_SECONDS,
  SITEMAP_DYNAMIC_STALE_WHILE_REVALIDATE_SECONDS,
  SITEMAP_FULL_SNAPSHOT_MAX_AGE_SECONDS,
  SITEMAP_RECENT_CACHE_TTL,
} from '$lib/server/seo/sitemap';

const DYNAMIC_KIND_PATTERN = /^(skills|profiles|orgs)-([1-9]\d*)$/;
const RECENT_KIND_PATTERN = /^recent-(skills|profiles|orgs)$/;

export const GET: RequestHandler = async ({ params, platform }) => {
  const slug = params.slug;
  const db = platform?.env?.DB;
  const r2 = platform?.env?.R2;
  const waitUntil = platform?.context?.waitUntil?.bind(platform.context);
  const refreshMinIntervalSeconds = normalizeSitemapRefreshMinIntervalSeconds(
    platform?.env?.SITEMAP_REFRESH_MIN_INTERVAL_SECONDS
  );
  const snapshotMaxAgeSeconds = refreshMinIntervalSeconds;

  if (slug === 'core') {
    return createCachedSitemapResponse({
      cacheKey: SITEMAP_CORE_CACHE_KEY,
      ttl: getSitemapHotCacheTtlSeconds(SITEMAP_CORE_CACHE_TTL, refreshMinIntervalSeconds),
      cacheControl: buildSitemapCacheControl({
        browserMaxAgeSeconds: SITEMAP_CORE_BROWSER_MAX_AGE_SECONDS,
        sharedMaxAgeSeconds: getSitemapSharedMaxAgeSeconds(
          SITEMAP_CORE_SHARED_MAX_AGE_SECONDS,
          refreshMinIntervalSeconds
        ),
        staleWhileRevalidateSeconds: SITEMAP_CORE_STALE_WHILE_REVALIDATE_SECONDS,
      }),
      debugTag: 'core',
      r2,
      refreshStaleSnapshot: false,
      snapshotMaxAgeSeconds,
      waitUntil,
      fetcher: async () => buildUrlSetXml(await getExpandedCoreSitemapPages(db)),
    });
  }

  const match = DYNAMIC_KIND_PATTERN.exec(slug);
  const recentMatch = RECENT_KIND_PATTERN.exec(slug);

  if (recentMatch) {
    const [, kind] = recentMatch;
    const isHourlyRecent = kind === 'skills';

    const loadRecent = {
      skills: loadRecentSkillsSitemapPages, profiles: loadRecentProfilesSitemapPages, orgs: loadRecentOrgsSitemapPages,
    }[kind as DynamicSitemapKind];
    const fetcher = async () => buildUrlSetXml(await loadRecent(db));

    return createCachedSitemapResponse({
      cacheKey: getSitemapXmlCacheKey(`recent:${kind}`),
      ttl: getSitemapHotCacheTtlSeconds(
        isHourlyRecent ? SITEMAP_RECENT_CACHE_TTL : SITEMAP_DYNAMIC_CACHE_TTL,
        refreshMinIntervalSeconds
      ),
      cacheControl: buildSitemapCacheControl({
        browserMaxAgeSeconds: SITEMAP_DYNAMIC_BROWSER_MAX_AGE_SECONDS,
        sharedMaxAgeSeconds: getSitemapSharedMaxAgeSeconds(
          SITEMAP_DYNAMIC_SHARED_MAX_AGE_SECONDS,
          refreshMinIntervalSeconds
        ),
        staleWhileRevalidateSeconds: SITEMAP_DYNAMIC_STALE_WHILE_REVALIDATE_SECONDS,
      }),
      debugTag: `recent-${kind}`,
      r2,
      refreshStaleSnapshot: false,
      snapshotMaxAgeSeconds: isHourlyRecent
        ? snapshotMaxAgeSeconds
        : SITEMAP_FULL_SNAPSHOT_MAX_AGE_SECONDS,
      waitUntil,
      ...(r2 && !isHourlyRecent ? { onSnapshotMiss: () => missingScheduledSitemap(r2, slug) } : { fetcher }),
    });
  }

  if (!match) {
    return buildMissingSitemapResponse();
  }

  const [, kind, pagePart] = match;
  const page = Number(pagePart);

  const loadShard = {
    skills: loadSkillsSitemapPage, profiles: loadProfilesSitemapPage, orgs: loadOrgsSitemapPage,
  }[kind as DynamicSitemapKind];
  const fetcher = async () => {
    const pages = await loadShard(db, page);
    if (pages.length === 0) throw new SitemapNotFoundError();
    return buildUrlSetXml(pages);
  };

  return createCachedSitemapResponse({
    cacheKey: getSitemapXmlCacheKey(`${kind}:${page}`),
    ttl: getSitemapHotCacheTtlSeconds(SITEMAP_DYNAMIC_CACHE_TTL, refreshMinIntervalSeconds),
    cacheControl: buildSitemapCacheControl({
      browserMaxAgeSeconds: SITEMAP_DYNAMIC_BROWSER_MAX_AGE_SECONDS,
      sharedMaxAgeSeconds: getSitemapSharedMaxAgeSeconds(
        SITEMAP_DYNAMIC_SHARED_MAX_AGE_SECONDS,
        refreshMinIntervalSeconds
      ),
      staleWhileRevalidateSeconds: SITEMAP_DYNAMIC_STALE_WHILE_REVALIDATE_SECONDS,
    }),
    debugTag: `${kind}-${page}`,
    r2,
    refreshStaleSnapshot: false,
    snapshotMaxAgeSeconds: SITEMAP_FULL_SNAPSHOT_MAX_AGE_SECONDS,
    waitUntil,
    ...(r2 ? { onSnapshotMiss: () => missingScheduledSitemap(r2, slug) } : { fetcher }),
  });
};

export const HEAD = GET;
