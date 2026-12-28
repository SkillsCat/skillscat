import { LOCALES, type SupportedLocale } from '$lib/i18n/config';

// Sitemap eligibility changes must rotate both the edge XML and the R2 snapshots.
export const SITEMAP_CACHE_VERSION = 'v5';
export const SITEMAP_CACHE_PREFIX = `sitemap:${SITEMAP_CACHE_VERSION}`;

export function getSitemapXmlCacheKey(segment: string): string {
  return `${SITEMAP_CACHE_PREFIX}:${segment}:xml`;
}

export const HOME_CRITICAL_CACHE_KEY = 'page:home:critical:v4';
export const HOME_RECENT_CACHE_KEY = 'page:home:recent:v4';
export const HOME_TOP_CACHE_KEY = 'page:home:top:v4';
export const LEGACY_HOME_CACHE_KEY = 'page:home:v1';
export const HOME_HTML_CACHE_KEY_PREFIX = 'page:home:html:v6';
export const DISCOVERY_HTML_CACHE_KEY_PREFIX = 'page:discovery:html:v6';
export const SKILL_HTML_CACHE_KEY_PREFIX = 'page:skill:html:v6';
export const SKILL_PUBLIC_HINT_CACHE_KEY_PREFIX = 'page:skill:public:v1';
export const PUBLIC_SKILLS_STATS_CACHE_KEY = 'stats:public-skills:v2';
export const AGENT_SKILLS_DISCOVERY_INDEX_CACHE_KEY = 'agent-skills:discovery-index:v2';
export const ORG_PAGE_SNAPSHOT_CACHE_KEY_PREFIX = 'page:org:snapshot:v3';
export const SKILL_SOURCE_CACHE_KEY_PREFIX = 'api:skill-source:v2';
export const PUBLIC_SKILL_FILE_CACHE_KEY_PREFIX = 'api:skill-file:v2';
export const PUBLIC_SKILL_DOWNLOAD_CACHE_KEY_PREFIX = 'api:skill-download:v2';

// Share the version between list readers and invalidation after a withdrawal.
export function getCatalogPageCacheKey(kind: 'recent' | 'top' | 'trending', page = 1): string {
  return `page:${kind}:v5:${page}`;
}

export function getHomeHtmlCacheKey(locale: SupportedLocale): string {
  return `${HOME_HTML_CACHE_KEY_PREFIX}:${locale}`;
}

function encodeCacheKeySegment(value: string): string {
  return encodeURIComponent(value);
}

export type DiscoveryHtmlCacheKind = 'trending' | 'recent' | 'top' | 'categories';

export function getDiscoveryHtmlCacheKey(
  locale: SupportedLocale,
  kind: DiscoveryHtmlCacheKind
): string {
  return `${DISCOVERY_HTML_CACHE_KEY_PREFIX}:${kind}:${locale}`;
}

export function getCategoryHtmlCacheKey(locale: SupportedLocale, categorySlug: string): string {
  return `${DISCOVERY_HTML_CACHE_KEY_PREFIX}:category:${locale}:${encodeCacheKeySegment(categorySlug)}`;
}

function getDiscoveryHtmlCacheKeys(kind: DiscoveryHtmlCacheKind): string[] {
  return LOCALES.map((locale) => getDiscoveryHtmlCacheKey(locale, kind));
}

export function getCategoryHtmlCacheKeys(categorySlug: string): string[] {
  return LOCALES.map((locale) => getCategoryHtmlCacheKey(locale, categorySlug));
}

export function getSkillHtmlCacheKey(locale: SupportedLocale, slug: string): string {
  return `${SKILL_HTML_CACHE_KEY_PREFIX}:${locale}:${encodeCacheKeySegment(slug)}`;
}

export function getSkillHtmlCacheKeys(slug: string): string[] {
  return LOCALES.map((locale) => getSkillHtmlCacheKey(locale, slug));
}

export function getSkillPublicHintCacheKey(slug: string): string {
  return `${SKILL_PUBLIC_HINT_CACHE_KEY_PREFIX}:${encodeCacheKeySegment(slug)}`;
}

export function getOrgPageSnapshotCacheKey(slug: string): string {
  return `${ORG_PAGE_SNAPSHOT_CACHE_KEY_PREFIX}:${encodeCacheKeySegment(slug)}`;
}

export function getSkillSourceCacheKey(slug: string): string {
  return `${SKILL_SOURCE_CACHE_KEY_PREFIX}:${encodeCacheKeySegment(slug)}`;
}

export function getSkillFilesCacheKey(slug: string): string {
  return `api:skill-files:v2:${encodeCacheKeySegment(slug)}`;
}

export function getRegistrySkillCacheKey(slug: string): string {
  return `registry:skill:v4:${encodeCacheKeySegment(slug)}`;
}

export function getRegistrySecurityCacheKey(slug: string): string {
  return `registry:security:v1:${encodeCacheKeySegment(slug)}`;
}

export function getRegistrySkillCacheInvalidationKeys(slug: string): string[] {
  return [
    getRegistrySkillCacheKey(slug),
    getRegistrySecurityCacheKey(slug),
    `registry:skill:v3:${encodeCacheKeySegment(slug)}`,
    `registry:skill:v2:${encodeCacheKeySegment(slug)}`,
    `registry:skill:${slug}`,
  ];
}

export function getRegistryRepoCacheKey(owner: string, repo: string): string {
  return `registry-repo:v2:${owner.toLowerCase()}:${repo.toLowerCase()}:path:*`;
}

function encodeCacheVersionToken(value: number | string | null | undefined): string {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return '0';
  }

  return Math.floor(numeric).toString();
}

export function getPublicSkillFileCacheKey(
  slug: string,
  filePath: string,
  versionToken?: number | string | null
): string {
  return `${PUBLIC_SKILL_FILE_CACHE_KEY_PREFIX}:${encodeCacheKeySegment(slug)}:${encodeCacheKeySegment(filePath)}:${encodeCacheVersionToken(versionToken)}`;
}

export function getPublicSkillDownloadCacheKey(
  slug: string,
  versionToken?: number | string | null
): string {
  return `${PUBLIC_SKILL_DOWNLOAD_CACHE_KEY_PREFIX}:${encodeCacheKeySegment(slug)}:${encodeCacheVersionToken(versionToken)}`;
}

export function getSkillPageCacheInvalidationKeys(slug: string): string[] {
  return [
    AGENT_SKILLS_DISCOVERY_INDEX_CACHE_KEY,
    getSkillPublicHintCacheKey(slug),
    ...getSkillHtmlCacheKeys(slug),
  ];
}

export const HOME_HTML_CACHE_KEYS = LOCALES.map((locale) => getHomeHtmlCacheKey(locale));
export const TRENDING_HTML_CACHE_KEYS = getDiscoveryHtmlCacheKeys('trending');
export const RECENT_HTML_CACHE_KEYS = getDiscoveryHtmlCacheKeys('recent');
export const TOP_HTML_CACHE_KEYS = getDiscoveryHtmlCacheKeys('top');
export const CATEGORIES_HTML_CACHE_KEYS = getDiscoveryHtmlCacheKeys('categories');
export const CATEGORIES_API_CACHE_KEY = 'api:categories:v3';
export const CATEGORIES_PAGE_CACHE_KEY = 'page:categories:v3';

export const PUBLIC_DISCOVERY_PAGE_CACHE_KEYS = [
  HOME_CRITICAL_CACHE_KEY,
  HOME_RECENT_CACHE_KEY,
  HOME_TOP_CACHE_KEY,
  ...HOME_HTML_CACHE_KEYS,
  ...TRENDING_HTML_CACHE_KEYS,
  ...RECENT_HTML_CACHE_KEYS,
  ...TOP_HTML_CACHE_KEYS,
  ...CATEGORIES_HTML_CACHE_KEYS,
  PUBLIC_SKILLS_STATS_CACHE_KEY,
  AGENT_SKILLS_DISCOVERY_INDEX_CACHE_KEY,
  CATEGORIES_API_CACHE_KEY,
  'page:trending:v2:1',
  getCatalogPageCacheKey('trending'),
  getCatalogPageCacheKey('recent'),
  getCatalogPageCacheKey('top'),
  CATEGORIES_PAGE_CACHE_KEY,
] as const;

export const PUBLIC_DISCOVERY_PAGE_INVALIDATION_KEYS = [
  'lists:trending:snapshot:v4',
  'quality:discovery-total:v3',
  LEGACY_HOME_CACHE_KEY,
  ...PUBLIC_DISCOVERY_PAGE_CACHE_KEYS,
] as const;
