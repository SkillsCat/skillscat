import { getSitemapXmlCacheKey, SITEMAP_CACHE_PREFIX, SITEMAP_CACHE_VERSION } from '$lib/server/cache/keys';
import { catalanArticles } from '$lib/content/catalan-blog';
import { firstPublishedSql, seoFreshnessSql } from './freshness';
import { localizeHref, isLocalizedPublicPath, getPathLocale } from '$lib/seo/locale-path';
import { SUMMARY_GENERATION_VERSION } from '$lib/seo/summary';
import { CATEGORIES } from '$lib/constants/categories';
import { invalidateCache, peekCachedResponse, putCachedText } from '$lib/server/cache';
import { buildSeoIndexableSkillWhere } from '$lib/server/seo/indexability';
import { MIN_INDEXABLE_DYNAMIC_CATEGORY_SKILLS } from '$lib/seo/constants';
import { encodeSkillSlugForPath } from '$lib/skill-path';

export const SITE_URL = 'https://skills.cat';
// Keep each sitemap comfortably small so bots can fetch them quickly even on cold builds.
export const SITEMAP_URL_LIMIT = 10_000;
export const SKILL_SITEMAP_PAGE_SIZE = 5_000;

export const SITEMAP_INDEX_BROWSER_MAX_AGE_SECONDS = 300;
export const SITEMAP_INDEX_SHARED_MAX_AGE_SECONDS = 600;
export const SITEMAP_INDEX_STALE_WHILE_REVALIDATE_SECONDS = 3600;
export const SITEMAP_DYNAMIC_BROWSER_MAX_AGE_SECONDS = 300;
export const SITEMAP_DYNAMIC_SHARED_MAX_AGE_SECONDS = 900;
export const SITEMAP_DYNAMIC_STALE_WHILE_REVALIDATE_SECONDS = 86400;
export const SITEMAP_CORE_BROWSER_MAX_AGE_SECONDS = 3600;
export const SITEMAP_CORE_SHARED_MAX_AGE_SECONDS = 86400;
export const SITEMAP_CORE_STALE_WHILE_REVALIDATE_SECONDS = 604800;
export const SITEMAP_INDEX_CACHE_TTL = 86400;
export const SITEMAP_DYNAMIC_CACHE_TTL = 86400;
export const SITEMAP_RECENT_CACHE_TTL = 900;
export const SITEMAP_CORE_CACHE_TTL = 86400;
export const SITEMAP_CORE_CACHE_KEY = getSitemapXmlCacheKey('core:catalog-v1');
export const DEFAULT_SITEMAP_REFRESH_MIN_INTERVAL_SECONDS = 3600;
export const SITEMAP_HOT_CACHE_TTL_BUFFER_SECONDS = 300;
export const SITEMAP_FULL_SNAPSHOT_MAX_AGE_SECONDS = 26 * 60 * 60;
export const PUBLIC_LIST_PAGE_SIZE = 24;
export const MAX_CORE_LIST_SITEMAP_PAGES = 10;
export const MAX_CORE_CATEGORY_SITEMAP_PAGES = 5;
export const MAX_CORE_DYNAMIC_CATEGORIES = 50;
export const RECENT_SITEMAP_WINDOW_DAYS = 14;
export const RECENT_SITEMAP_URL_LIMIT = 1000;

const inflightSitemapBuilds = new Map<string, Promise<{ xml: string; changed: boolean }>>();
const SITEMAP_SNAPSHOT_PREFIX = `cache/sitemaps/${SITEMAP_CACHE_VERSION}`;
const SITEMAP_FULL_REFRESH_MARKER_KEY = `${SITEMAP_SNAPSHOT_PREFIX}/full-refresh-complete`;
type WaitUntilFn = (promise: Promise<unknown>) => void;

type ChangeFrequency = 'hourly' | 'daily' | 'weekly' | 'monthly';

interface D1Result<T> {
  results?: T[];
}

interface D1BoundStatement {
  all<T>(): Promise<D1Result<T>>;
  first<T>(): Promise<T | null>;
}

interface D1PreparedStatement {
  bind(...args: unknown[]): D1BoundStatement;
}

export interface SitemapDb {
  prepare(query: string): D1PreparedStatement;
}

export interface SitemapPage {
  url: string;
  priority: string;
  changefreq: ChangeFrequency;
  lastmod?: string;
}

export interface SitemapIndexEntry {
  url: string;
  lastmod?: string;
}

export type DynamicSitemapKind = 'skills' | 'profiles' | 'orgs';
export type RecentSitemapKind = DynamicSitemapKind;

export interface DynamicSitemapStats {
  count: number;
  pages: number;
  lastmod?: string;
}

export type DynamicSitemapStatsMap = Record<DynamicSitemapKind, DynamicSitemapStats>;

export interface RecentSitemapStats {
  count: number;
  lastmod?: string;
}

export type RecentSitemapStatsMap = Record<RecentSitemapKind, RecentSitemapStats>;

export interface SitemapIndexStats {
  dynamic: DynamicSitemapStatsMap;
  recent: RecentSitemapStatsMap;
}

interface CountAndMaxRow {
  count: number | string | null;
  max_ts: number | string | null;
}

interface CategoryCountRow extends CountAndMaxRow {
  slug: string | null;
}

interface CachedSitemapSnapshot {
  xml: string;
  generatedAt?: number;
}

interface EntitySitemapQueryConfig {
  table: 'authors' | 'organizations';
  alias: 'a' | 'o';
  labelColumn: 'username' | 'slug';
  entityMatchColumn: 'username' | 'id';
  matchColumn: 'repo_owner' | 'org_id';
  baseWhere: string;
  indexName: string;
  pathPrefix: '/u/' | '/org/';
  pagePriority: string;
  pageChangefreq: ChangeFrequency;
  recentPriority: string;
  recentChangefreq: ChangeFrequency;
}

interface EntityFreshnessRow {
  entity_label: string;
  freshness_ts: number | null;
}

export class SitemapNotFoundError extends Error {
  constructor(message = 'Sitemap not found') {
    super(message);
    this.name = 'SitemapNotFoundError';
  }
}

function toNumber(value: unknown): number {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : 0;
}

function toTimestamp(value: unknown): number | undefined {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return undefined;
  }
  return numeric;
}

export function normalizeSitemapRefreshMinIntervalSeconds(
  value: string | number | undefined | null
): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return DEFAULT_SITEMAP_REFRESH_MIN_INTERVAL_SECONDS;
  }

  return Math.min(Math.max(Math.floor(numeric), 300), 86400);
}

export function getSitemapHotCacheTtlSeconds(
  baseTtlSeconds: number,
  refreshMinIntervalSeconds: number
): number {
  const normalizedBaseTtl = Math.max(0, Math.floor(baseTtlSeconds));
  const normalizedRefreshMinInterval = normalizeSitemapRefreshMinIntervalSeconds(
    refreshMinIntervalSeconds
  );

  return Math.max(
    normalizedBaseTtl,
    normalizedRefreshMinInterval + SITEMAP_HOT_CACHE_TTL_BUFFER_SECONDS
  );
}

export function getSitemapSharedMaxAgeSeconds(
  baseSharedMaxAgeSeconds: number,
  refreshMinIntervalSeconds: number
): number {
  return Math.max(
    Math.max(0, Math.floor(baseSharedMaxAgeSeconds)),
    normalizeSitemapRefreshMinIntervalSeconds(refreshMinIntervalSeconds)
  );
}

export function buildSitemapCacheControl(options: {
  browserMaxAgeSeconds: number;
  sharedMaxAgeSeconds: number;
  staleWhileRevalidateSeconds: number;
}): string {
  const browserMaxAgeSeconds = Math.max(0, Math.floor(options.browserMaxAgeSeconds));
  const sharedMaxAgeSeconds = Math.max(0, Math.floor(options.sharedMaxAgeSeconds));
  const staleWhileRevalidateSeconds = Math.max(0, Math.floor(options.staleWhileRevalidateSeconds));

  return `public, max-age=${browserMaxAgeSeconds}, s-maxage=${sharedMaxAgeSeconds}, stale-while-revalidate=${staleWhileRevalidateSeconds}`;
}

function buildSkillFreshnessExpr(alias = 's'): string {
  return `(${seoFreshnessSql(alias)})`;
}

function buildSkillFreshnessCase(updatedExpr: string, skillFreshnessExpr: string): string {
  return `CASE
    WHEN ${updatedExpr} > COALESCE(${skillFreshnessExpr}, 0)
      THEN ${updatedExpr}
    ELSE ${skillFreshnessExpr}
  END`;
}

const PROFILE_SITEMAP_QUERY_CONFIG: EntitySitemapQueryConfig = {
  table: 'authors',
  alias: 'a',
  labelColumn: 'username',
  entityMatchColumn: 'username',
  matchColumn: 'repo_owner',
  baseWhere: 'a.username IS NOT NULL',
  indexName: 'skills_public_repo_owner_sitemap_freshness_idx',
  pathPrefix: '/u/',
  pagePriority: '0.5',
  pageChangefreq: 'weekly',
  recentPriority: '0.6',
  recentChangefreq: 'daily',
};

const ORG_SITEMAP_QUERY_CONFIG: EntitySitemapQueryConfig = {
  table: 'organizations',
  alias: 'o',
  labelColumn: 'slug',
  entityMatchColumn: 'id',
  matchColumn: 'org_id',
  baseWhere: "o.visibility = 'public'",
  indexName: 'skills_public_org_sitemap_freshness_idx',
  pathPrefix: '/org/',
  pagePriority: '0.55',
  pageChangefreq: 'daily',
  recentPriority: '0.65',
  recentChangefreq: 'daily',
};

export function toIsoDate(timestamp: unknown): string | undefined {
  const numeric = Number(timestamp);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return undefined;
  }
  return new Date(numeric).toISOString().split('T')[0];
}

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function dedupePages(pages: SitemapPage[]): SitemapPage[] {
  const seen = new Set<string>();
  return pages.filter((page) => {
    if (seen.has(page.url)) return false;
    seen.add(page.url);
    return true;
  });
}

export function buildUrlSetXml(pages: SitemapPage[]): string {
  pages = dedupePages(pages.flatMap((page) => isLocalizedPublicPath(page.url.split('?')[0])
    && !page.url.startsWith('/skills/') && getPathLocale(page.url.split('?')[0]) === 'en'
    && !page.url.startsWith('/search')
    ? [page, { ...page, url: localizeHref(page.url, 'zh-CN') }, { ...page, url: localizeHref(page.url, 'ca') }] : [page]));
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${pages
  .map(
    (page) => `  <url>
    <loc>${escapeXml(`${SITE_URL}${page.url}`)}</loc>
    ${page.lastmod ? `<lastmod>${page.lastmod}</lastmod>\n    ` : ''}<changefreq>${page.changefreq}</changefreq>
    <priority>${page.priority}</priority>
  </url>`
  )
  .join('\n')}
</urlset>`;
}

export function buildSitemapIndexXml(entries: SitemapIndexEntry[]): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${entries
  .map(
    (entry) => `  <sitemap>
    <loc>${escapeXml(`${SITE_URL}${entry.url}`)}</loc>${entry.lastmod ? `\n    <lastmod>${entry.lastmod}</lastmod>` : ''}
  </sitemap>`
  )
  .join('\n')}
</sitemapindex>`;
}

export function getCoreSitemapPages(): SitemapPage[] {
  const staticPages = [
    { url: '/', priority: '1.0', changefreq: 'daily' },
    { url: '/docs', priority: '0.8', changefreq: 'weekly' },
    { url: '/docs/cli', priority: '0.75', changefreq: 'weekly' },
    { url: '/docs/openclaw', priority: '0.75', changefreq: 'weekly' },
    { url: '/trending', priority: '0.9', changefreq: 'hourly' },
    { url: '/recent', priority: '0.9', changefreq: 'hourly' },
    { url: '/top', priority: '0.9', changefreq: 'daily' },
    { url: '/categories', priority: '0.8', changefreq: 'weekly' },
    { url: '/privacy', priority: '0.3', changefreq: 'monthly' },
    { url: '/terms', priority: '0.3', changefreq: 'monthly' },
  ] satisfies SitemapPage[];

  return dedupePages([
    ...staticPages,
    { url: '/ca/blog', priority: '0.7', changefreq: 'monthly' },
    { url: '/ca/catala', priority: '0.7', changefreq: 'monthly' },
    ...catalanArticles.map((article): SitemapPage => ({
      url: `/ca/blog/${article.slug}`, priority: '0.6', changefreq: 'monthly',
    })),
  ]);
}

function buildPaginatedCollectionPages(options: {
  baseUrl: string;
  totalItems: number;
  maxPages: number;
  priority: string;
  changefreq: ChangeFrequency;
  lastmod?: string;
}): SitemapPage[] {
  const { baseUrl, totalItems, maxPages, priority, changefreq, lastmod } = options;
  const totalPages = Math.ceil(totalItems / PUBLIC_LIST_PAGE_SIZE);
  const endPage = Math.min(totalPages, maxPages);

  const pages: SitemapPage[] = [];
  for (let page = 2; page <= endPage; page += 1) {
    pages.push({
      url: `${baseUrl}?page=${page}`,
      priority,
      changefreq,
      lastmod,
    });
  }

  return pages;
}

export async function getExpandedCoreSitemapPages(
  db: SitemapDb | undefined
): Promise<SitemapPage[]> {
  const basePages = getCoreSitemapPages();
  if (!db) return basePages;

  const maxCoreListItems = PUBLIC_LIST_PAGE_SIZE * MAX_CORE_LIST_SITEMAP_PAGES;
  const publicSkillsRow = await db.prepare(`
    WITH bounded_skills AS (
      SELECT ${buildSkillFreshnessExpr()} AS freshness_ts
      FROM skills s INDEXED BY skills_catalog_recent_idx
      WHERE s.visibility = 'public'
        AND s.license_status NOT IN ('restricted', 'unavailable')
        AND s.quality_status = 'eligible'
      ORDER BY (${firstPublishedSql('s')}) DESC, s.id ASC
      LIMIT ?
    )
    SELECT COUNT(*) AS count, MAX(freshness_ts) AS max_ts
    FROM bounded_skills
  `).bind(maxCoreListItems).first<CountAndMaxRow>();

  const publicSkillCount = Math.max(0, toNumber(publicSkillsRow?.count));
  const publicSkillLastmod = toIsoDate(publicSkillsRow?.max_ts);

  const listPages = [
    ...buildPaginatedCollectionPages({
      baseUrl: '/trending',
      totalItems: publicSkillCount,
      maxPages: MAX_CORE_LIST_SITEMAP_PAGES,
      priority: '0.8',
      changefreq: 'hourly',
      lastmod: publicSkillLastmod,
    }),
    ...buildPaginatedCollectionPages({
      baseUrl: '/recent',
      totalItems: publicSkillCount,
      maxPages: MAX_CORE_LIST_SITEMAP_PAGES,
      priority: '0.8',
      changefreq: 'hourly',
      lastmod: publicSkillLastmod,
    }),
    ...buildPaginatedCollectionPages({
      baseUrl: '/top',
      totalItems: publicSkillCount,
      maxPages: MAX_CORE_LIST_SITEMAP_PAGES,
      priority: '0.75',
      changefreq: 'daily',
      lastmod: publicSkillLastmod,
    }),
  ];

  const categorySlugs = CATEGORIES.map((category) => category.slug);
  if (categorySlugs.length === 0) {
    return dedupePages([...basePages, ...listPages]);
  }

  const categoryPlaceholders = categorySlugs.map(() => '?').join(', ');
  const categoryCounts = await db.prepare(`
    SELECT
      category_slug AS slug,
      public_skill_count AS count,
      max_freshness_ts AS max_ts
    FROM category_public_stats
    WHERE license_reviewed = 1 AND category_slug IN (${categoryPlaceholders})
  `)
    .bind(...categorySlugs)
    .all<CategoryCountRow>();

  const dynamicCategoryCounts = await db.prepare(`
    SELECT
      c.slug AS slug,
      cps.public_skill_count AS count,
      cps.max_freshness_ts AS max_ts
    FROM categories c INDEXED BY categories_ai_suggested_skill_count_idx
    JOIN category_public_stats cps
      ON cps.category_slug = c.slug AND cps.license_reviewed = 1
    WHERE c.type = 'ai-suggested'
      AND c.skill_count > 0
      AND c.skill_count >= ?
      AND cps.public_skill_count >= ?
    ORDER BY c.skill_count DESC, c.slug ASC
    LIMIT ?
  `)
    .bind(
      MIN_INDEXABLE_DYNAMIC_CATEGORY_SKILLS,
      MIN_INDEXABLE_DYNAMIC_CATEGORY_SKILLS,
      MAX_CORE_DYNAMIC_CATEGORIES
    )
    .all<CategoryCountRow>();

  const categoryCountMap = new Map(
    (categoryCounts.results || [])
      .filter((row): row is CategoryCountRow & { slug: string } => typeof row.slug === 'string' && row.slug.length > 0)
      .map((row) => [row.slug, row])
  );

  const categoryPages = CATEGORIES.flatMap((category) => {
    const row = categoryCountMap.get(category.slug);
    const totalItems = Math.max(0, toNumber(row?.count));
    if (!row || totalItems <= 0) return [];

    const baseUrl = `/category/${category.slug}`;
    const lastmod = toIsoDate(row.max_ts);

    return [
      {
        url: baseUrl,
        priority: '0.7',
        changefreq: 'daily',
        lastmod,
      } satisfies SitemapPage,
      ...buildPaginatedCollectionPages({
        baseUrl,
        totalItems,
        maxPages: MAX_CORE_CATEGORY_SITEMAP_PAGES,
        priority: '0.65',
        changefreq: 'daily',
        lastmod,
      }),
    ];
  });

  const dynamicCategoryPages = (dynamicCategoryCounts.results || []).flatMap((row) => {
    if (!row.slug) return [];

    const totalItems = Math.max(0, toNumber(row.count));
    if (totalItems <= 0) return [];

    const baseUrl = `/category/${encodeURIComponent(row.slug)}`;
    const lastmod = toIsoDate(row.max_ts);
    return [
      {
        url: baseUrl,
        priority: '0.65',
        changefreq: 'daily',
        lastmod,
      } satisfies SitemapPage,
      ...buildPaginatedCollectionPages({
        baseUrl,
        totalItems,
        maxPages: MAX_CORE_CATEGORY_SITEMAP_PAGES,
        priority: '0.6',
        changefreq: 'daily',
        lastmod,
      }),
    ];
  });

  return dedupePages([...basePages, ...listPages, ...categoryPages, ...dynamicCategoryPages]);
}

function getRecentCutoffTimestamp(now = Date.now()): number {
  return now - (RECENT_SITEMAP_WINDOW_DAYS * 24 * 60 * 60 * 1000);
}

function getEntityLabelExpr(config: EntitySitemapQueryConfig, alias = config.alias): string {
  return `${alias}.${config.labelColumn}`;
}

function getEntityMatchExpr(config: EntitySitemapQueryConfig, alias = config.alias): string {
  return `${alias}.${config.entityMatchColumn}`;
}

function getEntityUpdatedExpr(alias: string): string {
  return `${alias}.updated_at`;
}

function buildEntitySkillFreshnessCte(config: EntitySitemapQueryConfig): string {
  return `skill_freshness AS (
    SELECT
      s.${config.matchColumn} AS entity_key,
      MAX(${buildSkillFreshnessExpr('s')}) AS skill_freshness_ts
    FROM skills s INDEXED BY ${config.indexName}
    WHERE ${buildSeoIndexableSkillWhere('s')}
      AND s.${config.matchColumn} IS NOT NULL
    GROUP BY s.${config.matchColumn}
  )`;
}

async function loadEntitySitemapPage(
  db: SitemapDb,
  config: EntitySitemapQueryConfig,
  page: number
): Promise<SitemapPage[]> {
  const offset = (page - 1) * SITEMAP_URL_LIMIT;
  const entityUpdatedExpr = getEntityUpdatedExpr(config.alias);
  const entityMatchExpr = getEntityMatchExpr(config);
  const skillFreshnessExpr = 'skill_freshness_ts';
  const labelExpr = getEntityLabelExpr(config);

  const rows = await db.prepare(`
    WITH ${buildEntitySkillFreshnessCte(config)},
    paged_entities AS (
      SELECT
        ${labelExpr} AS entity_label,
        ${entityUpdatedExpr} AS updated_at,
        sf.${skillFreshnessExpr} AS ${skillFreshnessExpr}
      FROM ${config.table} ${config.alias}
      JOIN skill_freshness sf ON sf.entity_key = ${entityMatchExpr}
      WHERE ${config.baseWhere}
      ORDER BY ${labelExpr} ASC
      LIMIT ? OFFSET ?
    )
    SELECT
      entity_label,
      ${buildSkillFreshnessCase('updated_at', skillFreshnessExpr)} AS freshness_ts
    FROM paged_entities
    ORDER BY entity_label ASC
  `)
    .bind(SITEMAP_URL_LIMIT, offset)
    .all<EntityFreshnessRow>();

  return (rows.results || []).map((row) => ({
    url: `${config.pathPrefix}${encodeURIComponent(row.entity_label)}`,
    priority: config.pagePriority,
    changefreq: config.pageChangefreq,
    lastmod: toIsoDate(row.freshness_ts),
  }));
}

async function loadRecentEntitySitemapPages(
  db: SitemapDb,
  config: EntitySitemapQueryConfig,
  recentCutoffTimestamp: number
): Promise<SitemapPage[]> {
  const entityUpdatedExpr = getEntityUpdatedExpr(config.alias);
  const entityMatchExpr = getEntityMatchExpr(config);
  const skillFreshnessExpr = 'skill_freshness_ts';
  const labelExpr = getEntityLabelExpr(config);

  const rows = await db.prepare(`
    WITH ${buildEntitySkillFreshnessCte(config)},
    recent_entities AS (
      SELECT
        ${labelExpr} AS entity_label,
        ${entityUpdatedExpr} AS updated_at,
        sf.${skillFreshnessExpr} AS ${skillFreshnessExpr}
      FROM ${config.table} ${config.alias}
      JOIN skill_freshness sf ON sf.entity_key = ${entityMatchExpr}
      WHERE ${config.baseWhere}
        AND (
          ${entityUpdatedExpr} >= ?
          OR sf.${skillFreshnessExpr} >= ?
        )
    )
    SELECT
      entity_label,
      ${buildSkillFreshnessCase('updated_at', skillFreshnessExpr)} AS freshness_ts
    FROM recent_entities
    WHERE ${skillFreshnessExpr} IS NOT NULL
    ORDER BY freshness_ts DESC, entity_label ASC
    LIMIT ?
  `)
    .bind(recentCutoffTimestamp, recentCutoffTimestamp, RECENT_SITEMAP_URL_LIMIT)
    .all<EntityFreshnessRow>();

  return (rows.results || []).map((row) => ({
    url: `${config.pathPrefix}${encodeURIComponent(row.entity_label)}`,
    priority: config.recentPriority,
    changefreq: config.recentChangefreq,
    lastmod: toIsoDate(row.freshness_ts),
  }));
}

export function buildSitemapIndexEntries(stats: SitemapIndexStats): SitemapIndexEntry[] {
  const coreLastmod = [
    ...Object.values(stats.dynamic),
    ...Object.values(stats.recent),
  ]
    .map((entry) => entry.lastmod)
    .filter((value): value is string => Boolean(value))
    .sort()
    .at(-1);
  const entries: SitemapIndexEntry[] = [{ url: '/sitemaps/core.xml', lastmod: coreLastmod }];
  const orderedKinds: DynamicSitemapKind[] = ['skills', 'profiles', 'orgs'];

  entries.push({
    url: '/sitemaps/recent-skills.xml',
    lastmod: stats.recent.skills.lastmod,
  });

  for (const kind of orderedKinds) {
    const { pages, lastmod } = stats.dynamic[kind];
    for (let page = 1; page <= pages; page += 1) {
      entries.push({
        url: `/sitemaps/${kind}-${page}.xml`,
        lastmod,
      });
    }
  }

  return entries;
}

export function buildSitemapPublicPaths(stats: SitemapIndexStats): string[] {
  return ['/sitemap.xml', ...buildSitemapIndexEntries(stats).map((entry) => entry.url)];
}

interface SkillSitemapRow {
  slug: string; freshness: number; zh_summary: string | null; zh_updated_at: number | null;
}

const ZH_SUMMARY_NEEDS_NORMALIZE_REGEX = /^[\s"'`]|[\s"'`]$|[^\S ]|  /;
const ZH_SUMMARY_FORBIDDEN_REGEX = /[{}<>]|```/;
const ZH_SUMMARY_PROMPT_LEAK_REGEX = /(?:the user (?:wants|asks|requested)|let me (?:analy[sz]e|think|explain)|(?:my|the) (?:reasoning|analysis)|chain.of.thought|respond (?:only|with)|system prompt|as an ai|here is (?:the|a) summary|用户(?:要求|想要)|让我(?:分析|思考)|以下是.*摘要|思考过程)/i;
const ZH_SUMMARY_END_REGEX = /[.!?。！？]["')）]?$/;
const HAN_SCRIPT_CHAR_REGEX = /\p{Script=Han}/u;

/**
 * Zero-allocation fast check equivalent to `Boolean(sanitizeSummary(raw, 'zh-CN'))`
 * that avoids per-row string copies and `text.match(/[\p{Script=Han}]/gu)` array allocations.
 */
export function hasValidZhSitemapSummary(raw: unknown): boolean {
  if (typeof raw !== 'string' || raw.length < 24) return false;
  const text = ZH_SUMMARY_NEEDS_NORMALIZE_REGEX.test(raw)
    ? raw.trim().replace(/^["'`]+|["'`]+$/g, '').replace(/\s+/g, ' ').trim()
    : raw;
  const len = text.length;
  if (len < 24 || len > 600) return false;
  if (!ZH_SUMMARY_END_REGEX.test(text)) return false;

  let minHan = Math.max(12, Math.floor(len / 5));
  if (minHan < len * 0.2) minHan += 1;

  let han = 0;
  let hasRareNonAscii = false;
  for (let i = 0; i < len; i++) {
    const code = text.charCodeAt(i);
    if ((code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3400 && code <= 0x4dbf)) {
      han += 1;
      if (han >= minHan) break;
    } else if (code >= 0x2e80) {
      hasRareNonAscii = true;
    }
  }

  if (han < minHan) {
    if (!hasRareNonAscii) return false;
    han = 0;
    for (const ch of text) {
      if (HAN_SCRIPT_CHAR_REGEX.test(ch)) {
        han += 1;
        if (han >= minHan) break;
      }
    }
    if (han < minHan) return false;
  }

  if (ZH_SUMMARY_FORBIDDEN_REGEX.test(text)) return false;
  if (ZH_SUMMARY_PROMPT_LEAK_REGEX.test(text)) return false;
  return true;
}

function skillRowsToSitemapPages(rows: SkillSitemapRow[]): SitemapPage[] {
  return rows.flatMap((row): SitemapPage[] => {
    const page: SitemapPage = { url: `/skills/${encodeSkillSlugForPath(row.slug)}`, priority: '0.6', changefreq: 'weekly', lastmod: toIsoDate(row.freshness) };
    if (!hasValidZhSitemapSummary(row.zh_summary)) return [page];
    return [page, { ...page, url: localizeHref(page.url, 'zh-CN', true), lastmod: toIsoDate(Math.max(row.freshness, row.zh_updated_at ?? 0)) }];
  });
}

export async function loadSkillsSitemapPage(db: SitemapDb | undefined, page: number, afterSlug?: string): Promise<SitemapPage[]> {
  if (!db) return [];
  const rows = await db.prepare(`
    SELECT s.slug, ${buildSkillFreshnessExpr()} AS freshness, l.summary AS zh_summary, l.updated_at AS zh_updated_at
    FROM skills s LEFT JOIN skill_localizations l ON l.skill_id = s.id AND l.locale = 'zh-CN'
      AND l.source_hash = COALESCE(s.content_hash, s.commit_sha, CAST(s.indexed_at AS TEXT))
      AND l.generation_version = ?
    WHERE ${buildSeoIndexableSkillWhere('s')} ${afterSlug === undefined ? '' : 'AND s.slug > ?'}
    ORDER BY s.slug ASC LIMIT ? ${afterSlug === undefined ? 'OFFSET ?' : ''}
  `).bind(SUMMARY_GENERATION_VERSION, ...(afterSlug === undefined
    ? [SKILL_SITEMAP_PAGE_SIZE, (page - 1) * SKILL_SITEMAP_PAGE_SIZE] : [afterSlug, SKILL_SITEMAP_PAGE_SIZE])).all<SkillSitemapRow>();
  return skillRowsToSitemapPages(rows.results || []);
}

export async function loadProfilesSitemapPage(
  db: SitemapDb | undefined,
  page: number
): Promise<SitemapPage[]> {
  if (!db) return [];

  return loadEntitySitemapPage(db, PROFILE_SITEMAP_QUERY_CONFIG, page);
}

export async function loadOrgsSitemapPage(
  db: SitemapDb | undefined,
  page: number
): Promise<SitemapPage[]> {
  if (!db) return [];

  return loadEntitySitemapPage(db, ORG_SITEMAP_QUERY_CONFIG, page);
}

export async function loadRecentSkillsSitemapPages(db: SitemapDb | undefined, now = Date.now()): Promise<SitemapPage[]> {
  if (!db) return [];
  const rows = await db.prepare(`
    WITH candidates AS MATERIALIZED (
      SELECT id FROM skills s INDEXED BY skills_public_seo_freshness_idx
      WHERE s.visibility = 'public' AND ${buildSkillFreshnessExpr()} >= ?
      ORDER BY ${buildSkillFreshnessExpr()} DESC, s.slug LIMIT ?
    )
    SELECT s.slug, ${buildSkillFreshnessExpr()} AS freshness, l.summary AS zh_summary, l.updated_at AS zh_updated_at
    FROM candidates c CROSS JOIN skills s ON s.id = c.id
    LEFT JOIN skill_localizations l ON l.skill_id = s.id AND l.locale = 'zh-CN'
      AND l.source_hash = COALESCE(s.content_hash, s.commit_sha, CAST(s.indexed_at AS TEXT))
      AND l.generation_version = ?
    WHERE ${buildSeoIndexableSkillWhere('s')}
    ORDER BY freshness DESC, s.slug
  `).bind(getRecentCutoffTimestamp(now), Math.floor(RECENT_SITEMAP_URL_LIMIT / 2), SUMMARY_GENERATION_VERSION).all<SkillSitemapRow>();
  return skillRowsToSitemapPages(rows.results || []).map((page) => ({ ...page, priority: '0.7', changefreq: 'daily' }));
}

export async function loadRecentProfilesSitemapPages(
  db: SitemapDb | undefined,
  now = Date.now()
): Promise<SitemapPage[]> {
  if (!db) return [];

  const recentCutoffTimestamp = getRecentCutoffTimestamp(now);
  return loadRecentEntitySitemapPages(db, PROFILE_SITEMAP_QUERY_CONFIG, recentCutoffTimestamp);
}

export async function loadRecentOrgsSitemapPages(
  db: SitemapDb | undefined,
  now = Date.now()
): Promise<SitemapPage[]> {
  if (!db) return [];

  const recentCutoffTimestamp = getRecentCutoffTimestamp(now);
  return loadRecentEntitySitemapPages(db, ORG_SITEMAP_QUERY_CONFIG, recentCutoffTimestamp);
}

function buildSitemapSnapshotKey(cacheKey: string): string {
  return `${SITEMAP_SNAPSHOT_PREFIX}/${cacheKey}.xml`;
}

async function readSitemapSnapshot(
  r2: R2Bucket | undefined,
  cacheKey: string
): Promise<CachedSitemapSnapshot | null> {
  if (!r2) return null;

  const object = await r2.get(buildSitemapSnapshotKey(cacheKey));
  if (!object) {
    return null;
  }

  return {
    xml: await object.text(),
    generatedAt: toTimestamp(object.customMetadata?.generatedAt),
  };
}

export async function hasCompletedSitemapFullRefresh(r2: R2Bucket | undefined): Promise<boolean> {
  if (!r2) return false;
  const object = await r2.head(SITEMAP_FULL_REFRESH_MARKER_KEY);
  return object !== null;
}

function getSitemapFullRefreshMarkerTimestamp(object: {
  uploaded?: Date;
  customMetadata?: Record<string, string>;
} | null): number | undefined {
  if (!object) return undefined;

  const generatedAt = toTimestamp(object.customMetadata?.generatedAt);
  if (generatedAt !== undefined) return generatedAt;

  const uploadedAt = object.uploaded?.getTime?.();
  return toTimestamp(uploadedAt);
}

/**
 * Cron normally performs the full build at one UTC hour, but an old marker
 * must also force a retry after a failed or interrupted scheduled build.
 */
export async function shouldRunSitemapFullRefresh(
  r2: R2Bucket | undefined,
  options: {
    now?: number;
    scheduledHourUtc?: number;
    maxAgeSeconds?: number;
  } = {}
): Promise<boolean> {
  if (!r2) return false;

  const marker = await r2.head(SITEMAP_FULL_REFRESH_MARKER_KEY);
  if (!marker) return true;

  const now = options.now ?? Date.now();
  const scheduledHourUtc = Math.min(23, Math.max(0, Math.floor(options.scheduledHourUtc ?? 3)));
  const maxAgeSeconds = Math.max(300, Math.floor(
    options.maxAgeSeconds ?? SITEMAP_FULL_SNAPSHOT_MAX_AGE_SECONDS
  ));
  const generatedAt = getSitemapFullRefreshMarkerTimestamp(marker);

  if (generatedAt === undefined || now - generatedAt >= maxAgeSeconds * 1000) {
    return true;
  }

  return new Date(now).getUTCHours() === scheduledHourUtc;
}

interface PersistSitemapSnapshotResult {
  persisted: boolean;
  changed: boolean;
}

async function persistSitemapSnapshot(
  r2: R2Bucket | undefined,
  cacheKey: string,
  xml: string
): Promise<PersistSitemapSnapshotResult> {
  if (!r2) return { persisted: false, changed: true };

  try {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(xml));
    const contentHash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
    const key = buildSitemapSnapshotKey(cacheKey);
    const previous = typeof r2.head === 'function' ? await r2.head(key) : null;
    if (previous?.customMetadata?.contentHash === contentHash) {
      return { persisted: true, changed: false };
    }
    await r2.put(key, xml, {
      httpMetadata: {
        contentType: 'application/xml; charset=utf-8',
      },
      customMetadata: {
        generatedAt: String(Date.now()),
        contentHash,
      },
    });
    return { persisted: true, changed: true };
  } catch (error) {
    console.error(`Failed to persist sitemap snapshot ${cacheKey}:`, error);
    return { persisted: false, changed: false };
  }
}

async function deleteSitemapSnapshot(
  r2: R2Bucket | undefined,
  cacheKey: string
): Promise<void> {
  if (!r2) return;
  await r2.delete(buildSitemapSnapshotKey(cacheKey));
}

function buildDynamicSitemapSnapshotPrefix(kind: DynamicSitemapKind): string {
  return `${SITEMAP_SNAPSHOT_PREFIX}/${SITEMAP_CACHE_PREFIX}:${kind}:`;
}

export function parseDynamicSitemapSnapshotPage(
  objectKey: string,
  kind: DynamicSitemapKind
): number | null {
  const prefix = buildDynamicSitemapSnapshotPrefix(kind);
  if (!objectKey.startsWith(prefix)) return null;

  const match = /^(\d+):xml\.xml$/.exec(objectKey.slice(prefix.length));
  if (!match) return null;

  const page = Number.parseInt(match[1], 10);
  return Number.isFinite(page) && page > 0 ? page : null;
}

async function cleanupStaleDynamicSitemapSnapshots(
  r2: R2Bucket | undefined,
  kind: DynamicSitemapKind,
  maxPage: number
): Promise<string[]> {
  if (!r2) return [];

  const removed: string[] = [];
  let cursor: string | undefined;
  const snapshotPrefix = buildDynamicSitemapSnapshotPrefix(kind);

  do {
    const listing = await r2.list({
      prefix: snapshotPrefix,
      cursor,
    });

    for (const object of listing.objects) {
      const page = parseDynamicSitemapSnapshotPage(object.key, kind);
      if (page === null) {
        continue;
      }

      if (page <= maxPage) {
        continue;
      }

      const cacheKey = getSitemapXmlCacheKey(`${kind}:${page}`);
      await Promise.all([
        r2.delete(object.key),
        invalidateCache(cacheKey),
      ]);
      removed.push(`${kind}-${page}`);
    }

    cursor = listing.truncated ? listing.cursor : undefined;
  } while (cursor);

  return removed;
}

async function buildFreshSitemapXml(options: {
  cacheKey: string;
  fetcher: () => Promise<string>;
  ttl: number;
  waitUntil?: WaitUntilFn;
  r2?: R2Bucket;
  awaitCacheWrite?: boolean;
}): Promise<{ xml: string; changed: boolean }> {
  const { cacheKey, fetcher, ttl, waitUntil, r2, awaitCacheWrite = false } = options;
  const existing = inflightSitemapBuilds.get(cacheKey);
  if (existing) {
    return existing;
  }

  const promise = (async () => {
    const xml = await fetcher();
    const [persistResult] = await Promise.all([
      persistSitemapSnapshot(r2, cacheKey, xml),
      putCachedText(cacheKey, xml, ttl, {
        waitUntil,
        contentType: 'application/xml; charset=utf-8',
        awaitWrite: awaitCacheWrite,
      }),
    ]);
    if (r2 && awaitCacheWrite && !persistResult.persisted) {
      throw new Error(`Sitemap snapshot write failed for ${cacheKey}`);
    }
    return { xml, changed: persistResult.changed };
  })().finally(() => {
    inflightSitemapBuilds.delete(cacheKey);
  });

  inflightSitemapBuilds.set(cacheKey, promise);
  return promise;
}

export async function refreshSitemapSnapshot(options: {
  cacheKey: string;
  ttl: number;
  fetcher: () => Promise<string>;
  waitUntil?: WaitUntilFn;
  r2?: R2Bucket;
}): Promise<string> {
  const { xml } = await buildFreshSitemapXml({
    ...options,
    awaitCacheWrite: true,
  });
  return xml;
}

export interface SitemapRefreshSummary {
  refreshed: string[];
  removed: string[];
  paths: string[];
  changedPaths: string[];
}

export function buildSitemapPriorityPaths(): string[] {
  return [
    '/sitemaps/core.xml',
    '/sitemaps/recent-skills.xml',
  ];
}

interface SitemapRefreshInput {
  cacheKey: string;
  ttl: number;
  fetcher: () => Promise<string>;
  debugTag: string;
  publicPath?: string;
}

async function refreshSitemapInputs(
  inputs: SitemapRefreshInput[],
  options: {
    waitUntil?: WaitUntilFn;
    r2?: R2Bucket;
    concurrency?: number;
  }
): Promise<{ refreshed: string[]; changedPaths: string[] }> {
  const refreshed: string[] = [];
  const changedPaths: string[] = [];
  const concurrency = Math.max(1, options.concurrency ?? 4);

  for (let index = 0; index < inputs.length; index += concurrency) {
    const batch = inputs.slice(index, index + concurrency);
    await Promise.all(batch.map(async (input) => {
      const { changed } = await buildFreshSitemapXml({
        cacheKey: input.cacheKey,
        ttl: input.ttl,
        fetcher: input.fetcher,
        waitUntil: options.waitUntil,
        r2: options.r2,
        awaitCacheWrite: true,
      });
      refreshed.push(input.debugTag);
      if (changed && input.publicPath) {
        changedPaths.push(input.publicPath);
      }
    }));
  }

  return { refreshed, changedPaths };
}

export async function refreshPrioritySitemapSnapshots(options: {
  db: SitemapDb | undefined;
  r2?: R2Bucket;
  waitUntil?: WaitUntilFn;
  refreshMinIntervalSeconds?: number;
}): Promise<SitemapRefreshSummary> {
  const { db, r2, waitUntil } = options;
  const refreshMinIntervalSeconds = normalizeSitemapRefreshMinIntervalSeconds(
    options.refreshMinIntervalSeconds
  );
  const recentTtl = getSitemapHotCacheTtlSeconds(SITEMAP_RECENT_CACHE_TTL, refreshMinIntervalSeconds);
  const inputs: SitemapRefreshInput[] = [
    {
      cacheKey: SITEMAP_CORE_CACHE_KEY,
      ttl: getSitemapHotCacheTtlSeconds(SITEMAP_CORE_CACHE_TTL, refreshMinIntervalSeconds),
      debugTag: 'core',
      publicPath: '/sitemaps/core.xml',
      fetcher: async () => buildUrlSetXml(await getExpandedCoreSitemapPages(db)),
    },
    {
      cacheKey: getSitemapXmlCacheKey('recent:skills'),
      ttl: recentTtl,
      debugTag: 'recent-skills',
      publicPath: '/sitemaps/recent-skills.xml',
      fetcher: async () => buildUrlSetXml(await loadRecentSkillsSitemapPages(db)),
    },
  ];

  const { refreshed, changedPaths } = await refreshSitemapInputs(inputs, { r2, waitUntil, concurrency: 4 });
  const paths = buildSitemapPriorityPaths();
  const changedSet = new Set(changedPaths);
  return {
    refreshed,
    removed: [],
    paths,
    changedPaths: paths.filter((path) => changedSet.has(path)),
  };
}

const SITEMAP_SCAN_BATCH_SIZE = 512;

interface ScannedSkill extends SkillSitemapRow {
  eligible: number;
  repo_owner: string | null;
  org_id: string | null;
}

type PublishShard = (kind: DynamicSitemapKind, page: number, pages: SitemapPage[]) => Promise<void>;

async function scanSkillSitemapShards(db: SitemapDb, publish: PublishShard, cutoff: number) {
  const owners = new Map<string, number>();
  const organizations = new Map<string, number>();
  let cursor = '';
  let count = 0;
  let maxFreshness = 0;
  let recentCount = 0;
  let shard = 0;
  let buffer: ScannedSkill[] = [];
  while (true) {
    // Apply eligibility in the projection so even a completely excluded range
    // advances the cursor without making a single D1 request scan the catalog.
    const { results = [] } = await db.prepare(`
      SELECT s.slug, s.repo_owner, s.org_id, ${buildSkillFreshnessExpr()} AS freshness,
        CASE WHEN ${buildSeoIndexableSkillWhere('s')} THEN 1 ELSE 0 END AS eligible,
        l.summary AS zh_summary, l.updated_at AS zh_updated_at
      FROM skills s INDEXED BY skills_visibility_slug_idx
      LEFT JOIN skill_localizations l ON l.skill_id = s.id AND l.locale = 'zh-CN'
        AND l.source_hash = COALESCE(s.content_hash, s.commit_sha, CAST(s.indexed_at AS TEXT))
        AND l.generation_version = ?
      WHERE s.visibility = 'public' AND s.slug > ?
      ORDER BY s.slug LIMIT ?
    `).bind(SUMMARY_GENERATION_VERSION, cursor, SITEMAP_SCAN_BATCH_SIZE).all<ScannedSkill>();
    for (const row of results) {
      if (!row.eligible) continue;
      count++;
      maxFreshness = Math.max(maxFreshness, row.freshness);
      if (row.freshness >= cutoff) recentCount++;
      if (row.repo_owner) owners.set(row.repo_owner, Math.max(owners.get(row.repo_owner) ?? 0, row.freshness));
      if (row.org_id) organizations.set(row.org_id, Math.max(organizations.get(row.org_id) ?? 0, row.freshness));
      buffer.push(row);
      if (buffer.length === SKILL_SITEMAP_PAGE_SIZE) {
        await publish('skills', ++shard, skillRowsToSitemapPages(buffer));
        buffer = [];
      }
    }
    if (results.length < SITEMAP_SCAN_BATCH_SIZE) break;
    cursor = results[results.length - 1].slug;
  }
  if (buffer.length) await publish('skills', ++shard, skillRowsToSitemapPages(buffer));
  return {
    owners, organizations,
    dynamic: { count, pages: shard, lastmod: toIsoDate(maxFreshness) },
    recent: { count: recentCount, lastmod: recentCount ? toIsoDate(maxFreshness) : undefined },
  };
}

async function scanEntitySitemapShards(
  db: SitemapDb, kind: 'profiles' | 'orgs', skillFreshness: Map<string, number>,
  publish: PublishShard, cutoff: number
) {
  const config = kind === 'profiles' ? PROFILE_SITEMAP_QUERY_CONFIG : ORG_SITEMAP_QUERY_CONFIG;
  let cursor = '';
  let count = 0;
  let maxFreshness = 0;
  let shard = 0;
  let buffer: SitemapPage[] = [];
  // Keep only the newest entries for the existing recent-entity endpoints.
  let recent: { label: string; freshness: number }[] = [];
  while (skillFreshness.size) {
    const { results = [] } = await db.prepare(`
      SELECT ${config.labelColumn} AS label, ${config.entityMatchColumn} AS entity_key,
        ${kind === 'profiles' ? 'MAX(updated_at)' : 'updated_at'} AS updated_at
      FROM ${config.table}
      WHERE ${config.labelColumn} > ? ${kind === 'orgs' ? "AND visibility = 'public'" : ''}
      ${kind === 'profiles' ? 'GROUP BY username' : ''}
      ORDER BY ${config.labelColumn} LIMIT ?
    `).bind(cursor, SITEMAP_SCAN_BATCH_SIZE).all<{ label: string; entity_key: string; updated_at: number }>();
    for (const row of results) {
      const matched = skillFreshness.get(row.entity_key);
      if (matched === undefined) continue;
      const freshness = Math.max(row.updated_at, matched);
      count++;
      maxFreshness = Math.max(maxFreshness, freshness);
      if (freshness >= cutoff) recent.push({ label: row.label, freshness });
      buffer.push({
        url: config.pathPrefix + encodeURIComponent(row.label), priority: config.pagePriority,
        changefreq: config.pageChangefreq, lastmod: toIsoDate(freshness),
      });
      if (buffer.length === SITEMAP_URL_LIMIT) {
        await publish(kind, ++shard, buffer);
        buffer = [];
      }
    }
    // Compact periodically when the buffer grows large; final stable sort runs once after the loop.
    if (recent.length >= RECENT_SITEMAP_URL_LIMIT * 2) {
      recent = recent.sort((a, b) => b.freshness - a.freshness).slice(0, RECENT_SITEMAP_URL_LIMIT);
    }
    if (results.length < SITEMAP_SCAN_BATCH_SIZE) break;
    cursor = results[results.length - 1].label;
  }
  if (recent.length > 1) {
    recent = recent.sort((a, b) => b.freshness - a.freshness);
  }
  if (recent.length > RECENT_SITEMAP_URL_LIMIT) {
    recent = recent.slice(0, RECENT_SITEMAP_URL_LIMIT);
  }
  if (buffer.length) await publish(kind, ++shard, buffer);
  return {
    dynamic: { count, pages: shard, lastmod: toIsoDate(maxFreshness) },
    recent: recent.map(({ label, freshness }) => ({
      url: config.pathPrefix + encodeURIComponent(label), priority: config.recentPriority,
      changefreq: config.recentChangefreq, lastmod: toIsoDate(freshness),
    })),
  };
}

export async function refreshAllSitemapSnapshots(options: {
  db: SitemapDb | undefined;
  r2?: R2Bucket;
  waitUntil?: WaitUntilFn;
  refreshMinIntervalSeconds?: number;
}): Promise<SitemapRefreshSummary> {
  const { db, r2, waitUntil } = options;
  const refreshMinIntervalSeconds = normalizeSitemapRefreshMinIntervalSeconds(
    options.refreshMinIntervalSeconds
  );
  if (!db) throw new Error('Sitemap refresh requires D1');
  const refreshed: string[] = [];
  const removed: string[] = [];
  const changedPathSet = new Set<string>();

  const refresh = async (input: SitemapRefreshInput) => {
    const result = await refreshSitemapInputs([input], { r2, waitUntil, concurrency: 1 });
    refreshed.push(...result.refreshed);
    for (const changedPath of result.changedPaths) {
      changedPathSet.add(changedPath);
    }
  };

  await refresh({
    cacheKey: SITEMAP_CORE_CACHE_KEY,
    ttl: getSitemapHotCacheTtlSeconds(SITEMAP_CORE_CACHE_TTL, refreshMinIntervalSeconds),
    debugTag: 'core',
    publicPath: '/sitemaps/core.xml',
    fetcher: async () => buildUrlSetXml(await getExpandedCoreSitemapPages(db)),
  });

  await refresh({
    cacheKey: getSitemapXmlCacheKey('recent:skills'),
    ttl: getSitemapHotCacheTtlSeconds(SITEMAP_RECENT_CACHE_TTL, refreshMinIntervalSeconds),
    debugTag: 'recent-skills',
    publicPath: '/sitemaps/recent-skills.xml',
    fetcher: async () => buildUrlSetXml(await loadRecentSkillsSitemapPages(db)),
  });

  const shardTtl = getSitemapHotCacheTtlSeconds(SITEMAP_DYNAMIC_CACHE_TTL, refreshMinIntervalSeconds);
  const publish: PublishShard = async (kind, page, pages) => refresh({
    cacheKey: getSitemapXmlCacheKey(`${kind}:${page}`), ttl: shardTtl,
    debugTag: `${kind}-${page}`, publicPath: `/sitemaps/${kind}-${page}.xml`,
    fetcher: async () => buildUrlSetXml(pages),
  });
  const cutoff = getRecentCutoffTimestamp();
  const skills = await scanSkillSitemapShards(db, publish, cutoff);
  const profiles = await scanEntitySitemapShards(db, 'profiles', skills.owners, publish, cutoff);
  const orgs = await scanEntitySitemapShards(db, 'orgs', skills.organizations, publish, cutoff);
  for (const [kind, data] of [['profiles', profiles], ['orgs', orgs]] as const) {
    await refresh({
      cacheKey: getSitemapXmlCacheKey(`recent:${kind}`), ttl: shardTtl,
      debugTag: `recent-${kind}`, fetcher: async () => buildUrlSetXml(data.recent),
    });
  }
  const stats: SitemapIndexStats = {
    dynamic: { skills: skills.dynamic, profiles: profiles.dynamic, orgs: orgs.dynamic },
    recent: { skills: skills.recent, profiles: { count: 0 }, orgs: { count: 0 } },
  };

  // Publish the index only after every referenced shard exists. The independent
  // R2 marker below is written last so interrupted builds are retried.
  await refresh({
    cacheKey: getSitemapXmlCacheKey('index'),
    ttl: getSitemapHotCacheTtlSeconds(SITEMAP_INDEX_CACHE_TTL, refreshMinIntervalSeconds),
    debugTag: 'index',
    publicPath: '/sitemap.xml',
    fetcher: async () => buildSitemapIndexXml(buildSitemapIndexEntries(stats)),
  });

  for (const kind of ['skills', 'profiles', 'orgs'] as const) {
    removed.push(...await cleanupStaleDynamicSitemapSnapshots(r2, kind, stats.dynamic[kind].pages));
  }

  if (r2) {
    const completedAt = Date.now();
    await r2.put(SITEMAP_FULL_REFRESH_MARKER_KEY, String(completedAt), {
      httpMetadata: { contentType: 'text/plain; charset=utf-8' },
      customMetadata: { generatedAt: String(completedAt) },
    });
  }

  const paths = buildSitemapPublicPaths(stats);
  return {
    refreshed,
    removed,
    paths,
    changedPaths: paths.filter((path) => changedPathSet.has(path)),
  };
}

export function buildMissingSitemapResponse(): Response {
  return new Response('Not found', {
    status: 404,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'public, max-age=300, s-maxage=300',
    },
  });
}

export function buildUnavailableSitemapResponse(debugTag: string): Response {
  return new Response('Service unavailable', {
    status: 503,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      'Retry-After': '300',
      'X-Sitemap': debugTag,
    },
  });
}

/** During initial generation, serve only the independently available priority routes. */
export async function bootstrapSitemapIndex(): Promise<Response> {
  return new Response(buildSitemapIndexXml(buildSitemapPriorityPaths().map((url) => ({ url }))), {
    headers: {
      'Content-Type': 'application/xml; charset=utf-8',
      'Cache-Control': 'public, max-age=60, s-maxage=60',
      'X-Cache': 'BOOTSTRAP',
      'X-Sitemap': 'index',
    },
  });
}

/** Missing published shards should retry; unknown page numbers never trigger catalog scans. */
export async function missingScheduledSitemap(r2: R2Bucket, slug: string): Promise<Response> {
  const index = await readSitemapSnapshot(r2, getSitemapXmlCacheKey('index'));
  if (!index || index.xml.includes(`<loc>${SITE_URL}/sitemaps/${slug}.xml</loc>`) ||
      slug === 'recent-profiles' || slug === 'recent-orgs') {
    return buildUnavailableSitemapResponse(slug);
  }
  return buildMissingSitemapResponse();
}

export async function createCachedSitemapResponse(options: {
  cacheKey: string;
  ttl: number;
  cacheControl: string;
  debugTag: string;
  waitUntil?: WaitUntilFn;
  r2?: R2Bucket;
  snapshotMaxAgeSeconds?: number;
  refreshStaleSnapshot?: boolean;
} & (
  | { fetcher: () => Promise<string> }
  | { onSnapshotMiss: () => Promise<Response> }
)): Promise<Response> {
  const { cacheKey, ttl, cacheControl, debugTag, waitUntil, r2 } = options;
  const snapshotMaxAgeSeconds = options.snapshotMaxAgeSeconds ?? ttl;
  const refreshStaleSnapshot = options.refreshStaleSnapshot ?? true;

  try {
    const cached = await peekCachedResponse(cacheKey, {
      waitUntil,
      allowLegacyFallback: false,
    });
    if (cached !== null) {
      return new Response(cached.body, {
        status: cached.status,
        statusText: cached.statusText,
        headers: {
          'Content-Type': 'application/xml; charset=utf-8',
          'Cache-Control': cacheControl,
          'X-Cache': 'HIT',
          'X-Sitemap': debugTag,
        },
      });
    }

    const snapshot = await readSitemapSnapshot(r2, cacheKey);
    if (snapshot) {
      const generatedAt = snapshot.generatedAt;
      const isFresh = generatedAt !== undefined && (Date.now() - generatedAt) <= snapshotMaxAgeSeconds * 1000;

      await putCachedText(cacheKey, snapshot.xml, ttl, {
        waitUntil,
        contentType: 'application/xml; charset=utf-8',
      });

      if (!isFresh && refreshStaleSnapshot && 'fetcher' in options) {
        const refreshPromise = buildFreshSitemapXml({
          cacheKey,
          fetcher: options.fetcher,
          ttl,
          waitUntil,
          r2,
        }).catch(async (error) => {
          if (error instanceof SitemapNotFoundError) {
            await Promise.all([
              deleteSitemapSnapshot(r2, cacheKey),
              invalidateCache(cacheKey),
            ]);
            return;
          }

          console.error(`Error refreshing stale sitemap ${debugTag}:`, error);
        });
        if (waitUntil) {
          waitUntil(refreshPromise);
        } else {
          void refreshPromise;
        }
      }

      return new Response(snapshot.xml, {
        headers: {
          'Content-Type': 'application/xml; charset=utf-8',
          'Cache-Control': cacheControl,
          'X-Cache': isFresh ? 'SNAPSHOT' : 'STALE',
          'X-Sitemap': debugTag,
        },
      });
    }

    if ('onSnapshotMiss' in options) return await options.onSnapshotMiss();
    const { xml } = await buildFreshSitemapXml({
      cacheKey,
      fetcher: options.fetcher,
      ttl,
      waitUntil,
      r2,
    });

    return new Response(xml, {
      headers: {
        'Content-Type': 'application/xml; charset=utf-8',
        'Cache-Control': cacheControl,
        'X-Cache': 'MISS',
        'X-Sitemap': debugTag,
      },
    });
  } catch (error) {
    if (error instanceof SitemapNotFoundError) {
      return buildMissingSitemapResponse();
    }

    console.error(`Error building sitemap ${debugTag}:`, error);
    return buildUnavailableSitemapResponse(debugTag);
  }
}
