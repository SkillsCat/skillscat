import { getTopRatedSortScore } from '$lib/server/ranking';

export type SearchSkillTier = 'hot' | 'warm' | 'cool' | 'cold' | 'archived';

export interface SearchScoreInput {
  stars: number | null | undefined;
  trendingScore: number | null | undefined;
  downloadCount30d: number | null | undefined;
  downloadCount90d: number | null | undefined;
  accessCount30d: number | null | undefined;
  lastCommitAt: number | null | undefined;
  updatedAt: number | null | undefined;
  tier?: string | null | undefined;
}

export interface SearchStateRow {
  skill_id: string;
  dirty: number;
  next_update_at: number | null;
  precomputed_at: number | null;
  algo_version: string | null;
  score: number | null;
  fail_count: number | null;
  last_error_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface SearchTermEntry {
  term: string;
  weight: number;
  source: string;
}

export interface SearchPrefixEntry {
  prefix: string;
  weight: number;
  source: string;
}

export interface SearchTermsDocument {
  name?: string | null;
  slug?: string | null;
  repoOwner?: string | null;
  repoName?: string | null;
  description?: string | null;
  categories?: string[] | null;
  tags?: string[] | null;
}

export interface SearchDocumentFingerprintInput {
  name?: string | null;
  slug?: string | null;
  repoOwner?: string | null;
  repoName?: string | null;
  description?: string | null;
  categoriesJson?: string | null;
  tagsJson?: string | null;
}

export const DEFAULT_SEARCH_ALGO_VERSION = 'v1';
const CACHE_VERSION_PATTERN = /^[a-zA-Z0-9._-]{1,64}$/;
const SEARCH_STATE_BATCH_SIZE = 100;
const MAX_TERMS_PER_SKILL = 96;
export const SEARCH_SUGGESTION_MIN_PREFIX_LENGTH = 2;
export const SEARCH_SUGGESTION_MAX_PREFIX_LENGTH = 8;
const MAX_PREFIXES_PER_SKILL = 160;
const TOKEN_SPLIT_REGEX = /[^\p{L}\p{N}]+/u;
const MAX_TERM_LENGTH = 48;
const MIN_TERM_LENGTH = 2;
const DEFAULT_SOURCE = 'token';
const SOURCE_WEIGHTS: Record<string, number> = {
  name: 9,
  slug: 7,
  repo: 6,
  category: 8,
  tag: 7,
  description: 2,
};
const PREFIX_SOURCE_ALLOWLIST = new Set(['name', 'slug', 'repo', 'category', 'tag']);

function toNonNegative(value: number | null | undefined): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Number(value));
}

function getRecencyBoostDays(daysSinceActivity: number): number {
  if (daysSinceActivity <= 3) return 12;
  if (daysSinceActivity <= 7) return 10;
  if (daysSinceActivity <= 30) return 7;
  if (daysSinceActivity <= 90) return 4;
  if (daysSinceActivity <= 180) return 2;
  return 0;
}

function getTierBoost(tier: string | null | undefined): number {
  switch (tier) {
    case 'hot':
      return 4;
    case 'warm':
      return 2;
    case 'cool':
      return 1;
    case 'archived':
      return -3;
    case 'cold':
    default:
      return 0;
  }
}

export function normalizeSearchAlgoVersion(value: string | undefined | null): string {
  const normalized = (value || '').trim();
  if (!normalized) return DEFAULT_SEARCH_ALGO_VERSION;
  return CACHE_VERSION_PATTERN.test(normalized) ? normalized : DEFAULT_SEARCH_ALGO_VERSION;
}

export function matchesSearchAlgoVersion(
  storedAlgoVersion: string | null | undefined,
  expectedAlgoVersion: string
): boolean {
  if (!storedAlgoVersion) return false;
  return storedAlgoVersion === expectedAlgoVersion
    || storedAlgoVersion.startsWith(`${expectedAlgoVersion}:`);
}

/**
 * Deterministic 64-bit FNV-1a content fingerprint stamped into `skill_search_state.algo_version`
 * as `${algoVersion}:${fnv1a64Hex}` so score-only refreshes skip tokenization and index rewrites.
 */
export function buildSearchDocumentVersion(
  algoVersion: string,
  doc: SearchDocumentFingerprintInput
): string {
  const normalizedVersion = normalizeSearchAlgoVersion(algoVersion);
  let hi = 0xcbf29ce4;
  let lo = 0x84222325;

  const feedCode = (code: number): void => {
    lo = (lo ^ code) >>> 0;
    const p0 = (lo & 0xffff) * 0x1b3;
    const p1 = (lo >>> 16) * 0x1b3;
    const mid = (p0 >>> 16) + (p1 & 0xffff);
    const carry = (p1 >>> 16) + (mid >>> 16);
    hi = (Math.imul(hi, 0x1b3) + (lo << 8) + carry) >>> 0;
    lo = (((mid & 0xffff) << 16) | (p0 & 0xffff)) >>> 0;
  };

  const feedField = (raw: string | null | undefined): void => {
    const value = raw ?? '';
    const header = `${value.length}:`;
    for (let i = 0; i < header.length; i++) {
      feedCode(header.charCodeAt(i));
    }
    for (let i = 0; i < value.length; i++) {
      feedCode(value.charCodeAt(i));
    }
    feedCode(124); // '|'
  };

  feedField(doc.name);
  feedField(doc.slug);
  feedField(doc.repoOwner);
  feedField(doc.repoName);
  feedField(doc.description);
  feedField(doc.categoriesJson);
  feedField(doc.tagsJson);

  const hex = (hi >>> 0).toString(16).padStart(8, '0') + (lo >>> 0).toString(16).padStart(8, '0');
  return `${normalizedVersion}:${hex}`;
}

export function normalizeSearchText(value: string | null | undefined): string {
  return (value || '')
    .toLowerCase()
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .trim();
}

const HAS_UPPERCASE_LETTER_REGEX = /\p{Lu}|\p{Lt}/u;

function sliceCleanUtf16(value: string, maxLength: number): string {
  let end = Math.min(value.length, maxLength);
  if (end > 0) {
    const lastCode = value.charCodeAt(end - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      end -= 1;
    }
  }
  return end > 0 ? value.slice(0, end) : '';
}

function splitTokens(value: string | null | undefined): string[] {
  let normalized = normalizeSearchText(value);
  if (!normalized) return [];

  // Compatibility decompositions like "™" -> "TM" can emit uppercase letters after NFKC;
  // re-lowercasing once per field only when an uppercase letter survived avoids per-token NFKC calls.
  if (HAS_UPPERCASE_LETTER_REGEX.test(normalized)) {
    normalized = normalized.toLowerCase().normalize('NFKC');
  }

  const rawTokens = normalized.split(TOKEN_SPLIT_REGEX);
  const tokens: string[] = [];
  for (let i = 0; i < rawTokens.length; i++) {
    const raw = rawTokens[i];
    if (!raw) continue;
    const token = raw.length > MAX_TERM_LENGTH ? sliceCleanUtf16(raw, MAX_TERM_LENGTH) : raw;
    if (token.length >= MIN_TERM_LENGTH) {
      tokens.push(token);
    }
  }

  return tokens;
}

function mergeNormalizedTerm(
  map: Map<string, SearchTermEntry>,
  term: string,
  source: string,
  weight: number
): void {
  const existing = map.get(term);
  if (!existing) {
    map.set(term, { term, source, weight });
    return;
  }

  const nextWeight = Math.min(20, existing.weight + weight * 0.7);
  if (weight > existing.weight) {
    existing.source = source;
  }
  existing.weight = nextWeight;
}

function addTextTerms(
  map: Map<string, SearchTermEntry>,
  source: keyof typeof SOURCE_WEIGHTS,
  value: string | null | undefined
): void {
  if (!value) return;
  const tokens = splitTokens(value);
  const weight = Math.max(0.1, Math.min(20, SOURCE_WEIGHTS[source]));
  for (let i = 0; i < tokens.length; i++) {
    mergeNormalizedTerm(map, tokens[i], source, weight);
  }
}

export function buildSearchTermEntries(document: SearchTermsDocument): SearchTermEntry[] {
  const map = new Map<string, SearchTermEntry>();

  addTextTerms(map, 'name', document.name);
  addTextTerms(map, 'slug', document.slug);
  addTextTerms(map, 'repo', document.repoOwner);
  addTextTerms(map, 'repo', document.repoName);
  addTextTerms(map, 'description', document.description);

  for (const category of document.categories || []) {
    addTextTerms(map, 'category', category);
  }
  for (const tag of document.tags || []) {
    addTextTerms(map, 'tag', tag);
  }

  return Array.from(map.values())
    .sort((a, b) => {
      if (b.weight !== a.weight) return b.weight - a.weight;
      if (a.term.length !== b.term.length) return a.term.length - b.term.length;
      return a.term.localeCompare(b.term);
    })
    .slice(0, MAX_TERMS_PER_SKILL)
    .map((entry) => ({
      term: entry.term,
      source: entry.source || DEFAULT_SOURCE,
      weight: Math.max(0.1, Math.round(entry.weight * 100) / 100),
    }));
}

function mergeNormalizedPrefix(
  map: Map<string, SearchPrefixEntry>,
  prefix: string,
  source: string,
  weight: number
): void {
  const existing = map.get(prefix);
  if (!existing) {
    map.set(prefix, { prefix, source, weight });
    return;
  }

  const nextWeight = Math.min(40, existing.weight + weight * 0.5);
  if (weight > existing.weight) {
    existing.source = source;
  }
  existing.weight = nextWeight;
}

function buildSearchPrefixEntriesFromTerms(terms: SearchTermEntry[]): SearchPrefixEntry[] {
  const map = new Map<string, SearchPrefixEntry>();

  for (let i = 0; i < terms.length; i++) {
    const entry = terms[i];
    if (!PREFIX_SOURCE_ALLOWLIST.has(entry.source)) continue;

    const term = entry.term;
    const maxPrefixLength = Math.min(SEARCH_SUGGESTION_MAX_PREFIX_LENGTH, term.length);
    const weight = Math.max(0.1, Math.min(40, entry.weight));
    for (let length = SEARCH_SUGGESTION_MIN_PREFIX_LENGTH; length <= maxPrefixLength; length++) {
      const prefix = length < term.length ? sliceCleanUtf16(term, length) : term;
      if (prefix.length < SEARCH_SUGGESTION_MIN_PREFIX_LENGTH) continue;
      mergeNormalizedPrefix(map, prefix, entry.source, weight);
    }
  }

  return Array.from(map.values())
    .sort((a, b) => {
      if (b.weight !== a.weight) return b.weight - a.weight;
      if (a.prefix.length !== b.prefix.length) return a.prefix.length - b.prefix.length;
      return a.prefix.localeCompare(b.prefix);
    })
    .slice(0, MAX_PREFIXES_PER_SKILL)
    .map((entry) => ({
      prefix: entry.prefix,
      source: entry.source || DEFAULT_SOURCE,
      weight: Math.max(0.1, Math.round(entry.weight * 100) / 100),
    }));
}

export function buildSearchTermAndPrefixEntries(document: SearchTermsDocument): {
  terms: SearchTermEntry[];
  prefixes: SearchPrefixEntry[];
} {
  const terms = buildSearchTermEntries(document);
  const prefixes = buildSearchPrefixEntriesFromTerms(terms);
  return { terms, prefixes };
}

export function buildSearchPrefixEntries(document: SearchTermsDocument): SearchPrefixEntry[] {
  return buildSearchTermAndPrefixEntries(document).prefixes;
}

/**
 * Query-agnostic search quality score.
 *
 * This score is precomputed offline and used online as a lightweight signal.
 * Query-time relevance is still applied separately in the API route.
 */
export function computeSearchScore(input: SearchScoreInput, now: number = Date.now()): number {
  const stars = toNonNegative(input.stars);
  const trendingScore = toNonNegative(input.trendingScore);
  const download30d = toNonNegative(input.downloadCount30d);
  const download90d = toNonNegative(input.downloadCount90d);
  const access30d = toNonNegative(input.accessCount30d);
  const activityAnchor = toNonNegative(input.lastCommitAt) || toNonNegative(input.updatedAt) || now;
  const daysSinceActivity = Math.max(0, (now - activityAnchor) / 86_400_000);

  const topRatedSignal = getTopRatedSortScore(stars, download90d, trendingScore);

  const topRatedComponent = Math.log2(topRatedSignal + 1) * 18;
  const trendingComponent = Math.log2(trendingScore + 1) * 16;
  const starsComponent = Math.log2(stars + 1) * 12;
  const installComponent = Math.log2(download30d + 1) * 10;
  const accessComponent = Math.log2(access30d + 1) * 6;
  const recencyBoost = getRecencyBoostDays(daysSinceActivity);
  const tierBoost = getTierBoost(input.tier);

  const rawScore = topRatedComponent
    + trendingComponent
    + starsComponent
    + installComponent
    + accessComponent
    + recencyBoost
    + tierBoost;

  return Math.max(0, Math.round(rawScore * 100) / 100);
}

export function getNextSearchUpdateAt(
  tier: string | null | undefined,
  now: number = Date.now()
): number | null {
  switch (tier) {
    case 'hot':
      return now + 6 * 60 * 60 * 1000;
    case 'warm':
      return now + 24 * 60 * 60 * 1000;
    case 'cool':
      return now + 7 * 24 * 60 * 60 * 1000;
    case 'cold':
      return now + 30 * 24 * 60 * 60 * 1000;
    case 'archived':
    default:
      return null;
  }
}

// An already due marker is sufficient. Repeated refreshes must not rewrite its indexes
// or move it behind newer work, and a future retry keeps its failure backoff.
const MARK_SEARCH_DIRTY_SQL = `
    INSERT INTO skill_search_state (
      skill_id, dirty, next_update_at, precomputed_at, algo_version, score,
      fail_count, last_error_at, created_at, updated_at
    )
    VALUES (?, 1, ?, NULL, NULL, NULL, 0, NULL, ?, ?)
    ON CONFLICT(skill_id) DO UPDATE SET
      dirty = 1,
      next_update_at = CASE WHEN skill_search_state.fail_count > 0 AND skill_search_state.next_update_at > excluded.next_update_at
        THEN skill_search_state.next_update_at ELSE excluded.next_update_at END,
      updated_at = excluded.updated_at
    WHERE skill_search_state.dirty = 0
       OR skill_search_state.next_update_at IS NULL
       OR (skill_search_state.fail_count = 0 AND skill_search_state.next_update_at > excluded.next_update_at)
`;

export async function markSearchDirty(
  db: D1Database | undefined,
  skillId: string,
  now: number = Date.now()
): Promise<void> {
  if (!db) return;
  await db.prepare(MARK_SEARCH_DIRTY_SQL)
    .bind(skillId, now, now, now)
    .run();
}

export async function markSearchDirtyBatch(
  db: D1Database | undefined,
  skillIds: string[],
  now: number = Date.now()
): Promise<void> {
  if (!db || skillIds.length === 0) return;

  const uniqueIds = Array.from(new Set(skillIds.filter(Boolean)));
  if (uniqueIds.length === 0) return;

  for (let i = 0; i < uniqueIds.length; i += SEARCH_STATE_BATCH_SIZE) {
    const chunk = uniqueIds.slice(i, i + SEARCH_STATE_BATCH_SIZE);
    await db.batch(
      chunk.map((skillId) => db.prepare(MARK_SEARCH_DIRTY_SQL).bind(skillId, now, now, now))
    );
  }
}

const UPSERT_SEARCH_STATE_SUCCESS_SQL = `
    INSERT INTO skill_search_state (
      skill_id, dirty, next_update_at, precomputed_at, algo_version, score,
      fail_count, last_error_at, created_at, updated_at
    )
    VALUES (?, 0, ?, ?, ?, ?, 0, NULL, ?, ?)
    ON CONFLICT(skill_id) DO UPDATE SET
      dirty = 0,
      next_update_at = excluded.next_update_at,
      precomputed_at = excluded.precomputed_at,
      algo_version = excluded.algo_version,
      score = excluded.score,
      fail_count = 0,
      last_error_at = NULL,
      updated_at = excluded.updated_at
  `;

export function buildUpsertSearchStateSuccessStatement(
  db: D1Database,
  params: {
    skillId: string;
    tier: string | null | undefined;
    algoVersion: string;
    score: number;
    now?: number;
  }
): D1PreparedStatement {
  const now = params.now ?? Date.now();
  const nextUpdateAt = getNextSearchUpdateAt(params.tier, now);
  return db.prepare(UPSERT_SEARCH_STATE_SUCCESS_SQL)
    .bind(params.skillId, nextUpdateAt, now, params.algoVersion, params.score, now, now);
}

export async function upsertSearchStateSuccess(
  db: D1Database | undefined,
  params: {
    skillId: string;
    tier: string | null | undefined;
    algoVersion: string;
    score: number;
    now?: number;
  }
): Promise<void> {
  if (!db) return;
  await buildUpsertSearchStateSuccessStatement(db, params).run();
}

export async function upsertSearchStateFailure(
  db: D1Database | undefined,
  params: {
    skillId: string;
    now?: number;
    retryAfterMs?: number;
  }
): Promise<void> {
  if (!db) return;
  const now = params.now ?? Date.now();
  const nextUpdateAt = now + (params.retryAfterMs ?? 60 * 60 * 1000);
  await db.prepare(`
    INSERT INTO skill_search_state (
      skill_id, dirty, next_update_at, precomputed_at, algo_version, score,
      fail_count, last_error_at, created_at, updated_at
    )
    VALUES (?, 1, ?, NULL, NULL, NULL, 1, ?, ?, ?)
    ON CONFLICT(skill_id) DO UPDATE SET
      dirty = 1,
      next_update_at = excluded.next_update_at,
      fail_count = COALESCE(skill_search_state.fail_count, 0) + 1,
      last_error_at = excluded.last_error_at,
      updated_at = excluded.updated_at
  `)
    .bind(params.skillId, nextUpdateAt, now, now, now)
    .run();
}

export function buildReplaceSearchTermsStatements(
  db: D1Database,
  params: {
    skillId: string;
    terms: SearchTermEntry[];
    now?: number;
  }
): D1PreparedStatement[] {
  const now = params.now ?? Date.now();
  return buildReplaceSearchEntriesStatements(
    db,
    'skill_search_terms',
    'term',
    params.skillId,
    params.terms.map((entry) => [entry.term, entry.source || DEFAULT_SOURCE, entry.weight]),
    now
  );
}

export function buildReplaceSearchPrefixesStatements(
  db: D1Database,
  params: {
    skillId: string;
    prefixes: SearchPrefixEntry[];
    now?: number;
  }
): D1PreparedStatement[] {
  const now = params.now ?? Date.now();
  return buildReplaceSearchEntriesStatements(
    db,
    'skill_search_prefixes',
    'prefix',
    params.skillId,
    params.prefixes.map((entry) => [entry.prefix, entry.source || DEFAULT_SOURCE, entry.weight]),
    now
  );
}

export async function replaceSearchTermsForSkill(
  db: D1Database | undefined,
  params: {
    skillId: string;
    terms: SearchTermEntry[];
    now?: number;
  }
): Promise<void> {
  if (!db) return;
  await db.batch(buildReplaceSearchTermsStatements(db, params));
}

export async function replaceSearchPrefixesForSkill(
  db: D1Database | undefined,
  params: {
    skillId: string;
    prefixes: SearchPrefixEntry[];
    now?: number;
  }
): Promise<void> {
  if (!db) return;
  await db.batch(buildReplaceSearchPrefixesStatements(db, params));
}

// D1 allows 100 bound parameters per statement. Six columns per row keeps
// each insert at 96 parameters and avoids serializing a statement per token.
const SEARCH_INSERT_ROWS_PER_STATEMENT = 16;

function buildReplaceSearchEntriesStatements(
  db: D1Database,
  table: 'skill_search_terms' | 'skill_search_prefixes',
  column: 'term' | 'prefix',
  skillId: string,
  entries: Array<[string, string, number]>,
  now: number
): D1PreparedStatement[] {
  // D1 batches are transactional: a failed insert must preserve the old index.
  const statements: D1PreparedStatement[] = [
    db.prepare(`DELETE FROM ${table} WHERE skill_id = ?`).bind(skillId),
  ];
  for (let offset = 0; offset < entries.length; offset += SEARCH_INSERT_ROWS_PER_STATEMENT) {
    const chunk = entries.slice(offset, offset + SEARCH_INSERT_ROWS_PER_STATEMENT);
    statements.push(db.prepare(`
      INSERT INTO ${table} (skill_id, ${column}, source, weight, created_at, updated_at)
      VALUES ${chunk.map(() => '(?, ?, ?, ?, ?, ?)').join(', ')}
    `).bind(...chunk.flatMap(([value, source, weight]) => [skillId, value, source, weight, now, now])));
  }
  return statements;
}
