import { getLicenseDiscoveryRevision } from '$lib/server/cache/license-discovery';
import { getCached, invalidateCache } from '$lib/server/cache';
import { error } from '@sveltejs/kit';
import { buildPrivateSkillGrants, PRIVATE_SKILL_MATCH } from '$lib/server/auth/private-skills';
import { getAuthContext, requireScope } from '$lib/server/auth/middleware';
import { normalizeSearchText } from '$lib/server/ranking/search-precompute';
import { buildPrefixRange, prefixBindings, prefixPredicate } from '$lib/server/text/prefix-range';
import { getRegistrySearchCacheRevision } from '$lib/server/registry/cache';
import { SEARCHABLE_SKILL_SQL } from '$lib/server/security/discovery';
import { isSearchPageCurrent } from './search-cache';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const REGISTRY_SEARCH_CACHE_TTL_SECONDS = 15 * 60;
const REGISTRY_SEARCH_CACHE_VERSION = 'v5';
const PUBLIC_TOTAL_TTL_SECONDS = 60;
const MAX_SHARED_CACHE_OFFSET = 80;
const MAX_QUERY_LENGTH = 120;
const MAX_CATEGORY_LENGTH = 64;
const MAX_QUERY_TOKENS = 8;
const MIN_QUERY_TOKEN_LENGTH = 2;
const TOKEN_SPLIT_REGEX = /[^\p{L}\p{N}]+/u;

const searchTermsTableSupport = new WeakMap<object, boolean>();

export interface RegistrySkillItem {
  id: string;
  name: string;
  description: string;
  owner: string;
  repo: string;
  stars: number;
  updatedAt: number;
  categories: string[];
  platform: 'github' | 'gitlab';
  visibility: 'public' | 'private' | 'unlisted';
  slug: string;
  authorAvatar?: string;
}

export interface RegistrySearchResult {
  skills: RegistrySkillItem[];
  total: number;
}

export interface RegistrySearchInput {
  query: string;
  category: string;
  limit: number;
  offset: number;
  includePrivate: boolean;
  privateOnly?: boolean;
}

export interface ResolvedRegistrySearch {
  data: RegistrySearchResult;
  cacheControl: string;
  cacheStatus: 'HIT' | 'MISS' | 'BYPASS';
}

interface RegistrySearchAccess {
  userId: string | null;
  orgId: string | null;
  now: number;
}

function parseClampedInt(raw: unknown, fallback: number, min: number, max: number): number {
  const parsed = Number.parseInt(String(raw ?? fallback), 10);
  if (!Number.isFinite(parsed)) {
    return fallback;
  }
  return Math.min(Math.max(parsed, min), max);
}

function normalizeRegistrySearchCacheLimit(limit: number): number {
  if (limit <= 10) return 10;
  if (limit <= 20) return 20;
  if (limit <= 50) return 50;
  return 100;
}

function parseNonNegativeInt(raw: unknown, fallback: number): number {
  const parsed = Number.parseInt(String(raw ?? fallback), 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    return fallback;
  }
  return parsed;
}

function normalizeQuery(value: unknown): string {
  return String(value ?? '').trim().slice(0, MAX_QUERY_LENGTH);
}

function normalizeSearchQuery(value: string): string {
  return normalizeSearchText(value).slice(0, MAX_QUERY_LENGTH).toWellFormed();
}

function splitQueryTokens(query: string): string[] {
  const normalized = normalizeSearchQuery(query);
  if (!normalized) return [];

  const dedup = new Set<string>();
  for (const token of normalized.split(TOKEN_SPLIT_REGEX)) {
    const normalizedToken = normalizeSearchQuery(token);
    if (!normalizedToken || normalizedToken.length < MIN_QUERY_TOKEN_LENGTH) continue;
    dedup.add(normalizedToken);
    if (dedup.size >= MAX_QUERY_TOKENS) break;
  }

  return Array.from(dedup);
}

function normalizeCategory(value: unknown): string {
  const normalized = String(value ?? '').trim().toLowerCase();
  if (!normalized) {
    return '';
  }
  if (normalized.length > MAX_CATEGORY_LENGTH) {
    return '';
  }
  if (!/^[a-z0-9-]+$/.test(normalized)) {
    return '';
  }
  return normalized;
}

function parseBoolean(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value !== 'string') return false;
  const normalized = value.trim().toLowerCase();
  return normalized === 'true' || normalized === '1' || normalized === 'yes';
}

function deriveExactTotalFromLoadedPage(input: RegistrySearchInput, loadedIds: string[]): number | null {
  if (input.offset === 0) {
    return loadedIds.length <= input.limit ? loadedIds.length : null;
  }

  if (loadedIds.length > 0 && loadedIds.length <= input.limit) {
    return input.offset + loadedIds.length;
  }

  return null;
}

async function hasSearchTermsTable(db: D1Database): Promise<boolean> {
  const cacheKey = db as unknown as object;
  const cached = searchTermsTableSupport.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }

  const result = await db.prepare(`
    SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'skill_search_terms' LIMIT 1
  `).first();
  const supported = Boolean(result);
  if (supported) searchTermsTableSupport.set(cacheKey, true);
  return supported;
}

export function parseRegistrySearchInput(input: {
  q?: unknown;
  query?: unknown;
  category?: unknown;
  limit?: unknown;
  pageSize?: unknown;
  offset?: unknown;
  include_private?: unknown;
  includePrivate?: unknown;
  private_only?: unknown;
  privateOnly?: unknown;
}): RegistrySearchInput {
  return {
    query: normalizeQuery(input.q ?? input.query ?? ''),
    category: normalizeCategory(input.category ?? ''),
    limit: parseClampedInt(input.pageSize ?? input.limit, DEFAULT_LIMIT, 1, MAX_LIMIT),
    offset: parseNonNegativeInt(input.offset, 0),
    includePrivate: parseBoolean(input.include_private ?? input.includePrivate),
    ...(parseBoolean(input.private_only ?? input.privateOnly) ? { privateOnly: true } : {}),
  };
}

export function detectRegistrySkillPlatform(githubUrl: string | null | undefined): 'github' | 'gitlab' {
  const normalized = (githubUrl || '').toLowerCase();
  return normalized.includes('gitlab.com') ? 'gitlab' : 'github';
}

export async function resolveRegistrySearch(
  {
    db,
    request,
    locals,
    waitUntil,
  }: {
    db: D1Database | undefined;
    request: Request;
    locals: App.Locals;
    waitUntil?: (promise: Promise<unknown>) => void;
  },
  input: RegistrySearchInput
): Promise<ResolvedRegistrySearch> {
  // A missing catalogue is an outage. Empty success would tell users and
  // downstream tools that a valid search matched nothing.
  if (!db) throw error(503, 'Search temporarily unavailable');

  input = { ...input, query: normalizeQuery(input.query).toWellFormed(), category: normalizeCategory(input.category) };
  let canIncludePrivate = false;
  let access: RegistrySearchAccess = { userId: null, orgId: null, now: Date.now() };

  if (input.includePrivate || input.privateOnly) {
    const auth = await getAuthContext(request, locals, db);
    if (auth.userId || auth.orgId) {
      requireScope(auth, 'read');
      canIncludePrivate = true;
      access = { userId: auth.userId, orgId: auth.orgId, now: Date.now() };
    }
  }

  if (input.privateOnly && !canIncludePrivate) throw error(401, 'Sign in to search private skills');
  const canCache = !canIncludePrivate;
  const cacheLimit = normalizeRegistrySearchCacheLimit(input.limit);
  const canUseSharedCache = canCache && input.offset <= MAX_SHARED_CACHE_OFFSET;

  if (canUseSharedCache) {
    const revision = await getRegistrySearchCacheRevision(waitUntil);
    const cacheKey = `search:${REGISTRY_SEARCH_CACHE_VERSION}:${revision}:${encodeURIComponent(input.query)}:${input.category}:${cacheLimit}:${input.offset}`;
    const load = (refresh = false) => fetchSearchResults(db, { ...input, limit: cacheLimit }, access, {
      request, waitUntil, revision, refresh,
    });
    const cached = await getCached(
      cacheKey,
      load,
      REGISTRY_SEARCH_CACHE_TTL_SECONDS,
      { waitUntil, allowLegacyFallback: false, revision: await getLicenseDiscoveryRevision(db, request) }
    );
    const stale = cached.hit && !await isSearchPageCurrent(db, cacheKey, cached.data.skills, waitUntil);
    const data = stale ? await load(true) : cached.data;
    return {
      data: { ...data, skills: data.skills.slice(0, input.limit) },
      cacheControl: 'private, no-cache',
      cacheStatus: cached.hit && !stale ? 'HIT' : 'MISS',
    };
  }

  return {
    data: await fetchSearchResults(db, input, access, { request, waitUntil }),
    cacheControl: canIncludePrivate ? 'no-store' : 'private, no-cache',
    cacheStatus: 'BYPASS',
  };
}

const PUBLIC_FILTER = "s.visibility = 'public' AND s.license_status NOT IN ('restricted', 'unavailable')";

type BindValue = string | number;

interface SearchCacheContext {
  request: Request;
  waitUntil?: (promise: Promise<unknown>) => void;
  revision?: string;
  refresh?: boolean;
}

// Only the public catalogue total can be reused across users and offsets.
// Never cache a grant, the caller's count or the combined feed here.
async function countPublicFeed(db: D1Database, context: SearchCacheContext): Promise<number> {
  const count = async () => {
    const row = await db.prepare(`SELECT COUNT(*) as total FROM skills s INDEXED BY skills_catalog_public_rank_idx
      WHERE ${PUBLIC_FILTER} AND ${SEARCHABLE_SKILL_SQL}`).first<{ total: number }>();
    return row?.total ?? 0;
  };
  const revision = context.revision ?? await getRegistrySearchCacheRevision(context.waitUntil);
  const key = `registry:public-search-count:v1:${revision}`;
  if (context.refresh) {
    // The cached feed lost a visible item. Discard its count for other
    // offsets and signed-in callers before caching a fresh total.
    await invalidateCache(key);
  }
  const cached = await getCached(key, count, PUBLIC_TOTAL_TTL_SECONDS, {
    allowLegacyFallback: false,
    waitUntil: context.waitUntil,
    revision: await getLicenseDiscoveryRevision(db, context.request),
  });
  return cached.data;
}

async function fetchSearchResults(
  db: D1Database,
  input: RegistrySearchInput,
  access: RegistrySearchAccess,
  context: SearchCacheContext
): Promise<RegistrySearchResult> {
  const query = normalizeSearchQuery(input.query);
  const grants = buildPrivateSkillGrants(access, access.now, !input.privateOnly);
  const privateIds = grants
    ? `private_ids AS (SELECT DISTINCT skill_id FROM (${grants.sql}))`
    : '';
  const privateFilter = grants && `(${grants.visible} AND s.id IN (SELECT skill_id FROM private_ids))`;
  const visibility = privateFilter
    ? input.privateOnly ? privateFilter : `(${PUBLIC_FILTER} OR ${privateFilter})`
    : PUBLIC_FILTER;
  const ctes = privateIds ? [privateIds] : [];
  let sourceSql = 'skills s';
  let whereSql = visibility;
  const params: BindValue[] = [...(grants?.params ?? [])];

  if (input.privateOnly && grants) {
    sourceSql = 'private_ids p CROSS JOIN skills s ON s.id = p.skill_id';
    whereSql = grants.visible;
  }

  if (query && !input.privateOnly) {
    // Each public branch seeks its own prefix index. Keep raw_candidates
    // within D1's five compound SELECT terms, even for authenticated users.
    const range = buildPrefixRange(query);
    const branches = ['name', 'slug', 'repo_owner', 'repo_name'].map(column => {
      params.push(...prefixBindings(range));
      return `SELECT s.id AS skill_id FROM skills s
        WHERE ${PUBLIC_FILTER} AND ${prefixPredicate(`LOWER(s.${column})`, range)}`;
    });
    const tokens = splitQueryTokens(query);
    if (tokens.length && await hasSearchTermsTable(db)) {
      const ranges = tokens.map(buildPrefixRange);
      branches.push(`SELECT st.skill_id FROM skill_search_terms st INDEXED BY skill_search_terms_term_idx
        WHERE ${ranges.map(r => prefixPredicate('st.term', r)).join(' OR ')}`);
      params.push(...ranges.flatMap(prefixBindings));
    }
    ctes.push(`raw_candidates AS (${branches.join(' UNION ')}), candidate_ids AS (
      SELECT skill_id FROM raw_candidates
      ${grants ? `UNION SELECT s.id FROM private_ids p CROSS JOIN skills s ON s.id = p.skill_id
        WHERE ${grants.visible} AND ${PRIVATE_SKILL_MATCH}` : ''}
    )`);
    if (grants) params.push(query, query, query);
    sourceSql = 'candidate_ids c CROSS JOIN skills s ON s.id = c.skill_id';
  }

  if (input.category) {
    sourceSql += ` JOIN skill_categories sc INDEXED BY skill_categories_category_skill_idx
      ON sc.skill_id = s.id AND sc.category_slug = ?`;
    params.push(input.category);
  }
  // Private-only text belongs to WHERE, after the optional category JOIN.
  // The mixed search above binds its text inside the earlier candidate CTE.
  if (input.privateOnly && grants && query) {
    whereSql += ` AND ${PRIVATE_SKILL_MATCH}`;
    params.push(query, query, query);
  }
  const candidateSql = ctes.length ? `WITH ${ctes.join(', ')}` : '';
  const from = `FROM ${sourceSql} WHERE ${whereSql} AND ${SEARCHABLE_SKILL_SQL}`;
  const order = query
    ? `CASE WHEN LOWER(s.slug) = ? THEN 0 WHEN LOWER(s.name) = ? THEN 1
        WHEN instr(LOWER(s.name), ?) = 1 OR instr(LOWER(s.slug), ?) = 1 THEN 2 ELSE 3 END,`
    : '';
  // A mixed visibility OR forces a full catalogue sort. UNION ALL lets
  // SQLite merge the ordered public index with the caller's smaller grant set.
  // Filtered searches already visit the matching rows to rank them. Count
  // them in that pass, with a separate count only for an out-of-range offset.
  const mixedFeed = !query && !input.category && !input.privateOnly && grants;
  const includeTotal = Boolean(query || input.category || input.privateOnly);
  const select = mixedFeed
    ? `SELECT s.id, s.trending_score FROM skills s INDEXED BY skills_catalog_public_rank_idx
       WHERE ${PUBLIC_FILTER} AND ${SEARCHABLE_SKILL_SQL}
       UNION ALL
       SELECT s.id, s.trending_score FROM private_ids p CROSS JOIN skills s ON s.id = p.skill_id
       WHERE ${mixedFeed.visible} AND ${SEARCHABLE_SKILL_SQL}`
    : `SELECT s.id${includeTotal ? ', COUNT(*) OVER () AS total' : ''} ${from}`;
  const page = await db.prepare(`
    ${candidateSql} ${select}
    ORDER BY ${order} s.trending_score DESC, s.id
    LIMIT ? OFFSET ?
  `).bind(...params, ...(query ? [query, query, query, query] : []),
    includeTotal ? input.limit : input.limit + 1, input.offset).all<{ id: string; total?: number }>();
  const ids = page.results.map(row => row.id);
  let total = page.results[0]?.total ?? deriveExactTotalFromLoadedPage(input, ids);
  if (total === null && !includeTotal) {
    const [publicTotal, accessible] = await Promise.all([
      countPublicFeed(db, context),
      mixedFeed ? db.prepare(`${candidateSql} SELECT COUNT(*) as total
        FROM private_ids p CROSS JOIN skills s ON s.id = p.skill_id
        WHERE ${mixedFeed.visible} AND ${SEARCHABLE_SKILL_SQL}`).bind(...params).first<{ total: number }>() : null,
    ]);
    total = publicTotal + (accessible?.total ?? 0);
    // A short-lived public count can lag a newly published page.
    if (ids.length) total = Math.max(total, input.offset + ids.length);
  } else if (total === null) {
    const count = await db.prepare(`${candidateSql} SELECT COUNT(*) as total ${from}`)
      .bind(...params).first<{ total: number }>();
    total = count?.total ?? 0;
  }

  const pageIds = ids.slice(0, input.limit);
  if (!pageIds.length) return { skills: [], total };
  // Recheck access on hydration in case membership or a share was revoked.
  const currentGrants = grants && buildPrivateSkillGrants(access, Date.now(), !input.privateOnly);
  const skillRows = await db.prepare(`
    ${privateIds ? `WITH ${privateIds}` : ''}
    SELECT
      s.id,
      s.name,
      s.slug,
      s.description,
      s.repo_owner as owner,
      s.repo_name as repo,
      s.github_url as githubUrl,
      s.stars,
      COALESCE(s.last_commit_at, s.updated_at) as updatedAt,
      s.visibility,
      a.avatar_url as authorAvatar
    FROM json_each(?) ids CROSS JOIN skills s ON s.id = ids.value
    LEFT JOIN authors a ON s.repo_owner = a.username
    WHERE ${visibility} AND ${SEARCHABLE_SKILL_SQL}
  `)
    .bind(...(currentGrants?.params ?? []), JSON.stringify(pageIds))
    .all<{
      id: string;
      name: string;
      slug: string;
      description: string | null;
      owner: string;
      repo: string;
      githubUrl: string | null;
      stars: number;
      updatedAt: number;
      visibility: string;
      authorAvatar: string | null;
    }>();

  const categoryMap = new Map<string, string[]>();
  if (input.category) {
    for (const id of pageIds) {
      categoryMap.set(id, [input.category]);
    }
  } else {
    const categoriesResult = await db.prepare(`
      SELECT skill_id, category_slug
      FROM skill_categories
      WHERE skill_id IN (SELECT value FROM json_each(?))
    `)
      .bind(JSON.stringify(pageIds))
      .all<{ skill_id: string; category_slug: string }>();

    for (const row of categoriesResult.results || []) {
      const existing = categoryMap.get(row.skill_id);
      if (existing) {
        existing.push(row.category_slug);
        continue;
      }
      categoryMap.set(row.skill_id, [row.category_slug]);
    }
  }

  const skillMap = new Map(
    (skillRows.results || []).map((row) => [row.id, row] as const)
  );

  const skills: RegistrySkillItem[] = pageIds
    .map((id) => skillMap.get(id))
    .filter((row): row is NonNullable<typeof row> => Boolean(row))
    .map((row) => ({
      id: row.id,
      name: row.name,
      description: row.description || '',
      owner: row.owner || '',
      repo: row.repo || '',
      stars: row.stars || 0,
      updatedAt: row.updatedAt,
      categories: categoryMap.get(row.id) || [],
      platform: detectRegistrySkillPlatform(row.githubUrl),
      visibility: (row.visibility || 'public') as 'public' | 'private' | 'unlisted',
      slug: row.slug,
      authorAvatar: row.authorAvatar || undefined,
    }));

  return { skills, total: Math.max(0, total - (pageIds.length - skills.length)) };
}
