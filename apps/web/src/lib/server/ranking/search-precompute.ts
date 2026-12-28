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

const SEARCHABLE_DOCUMENT = `s.visibility = 'public' AND s.github_hidden_visibility IS NULL
  AND s.license_status NOT IN ('restricted', 'unavailable')`;
export const INDEXABLE_SEARCH_SKILL = `${SEARCHABLE_DOCUMENT} AND s.tier <> 'archived'`;

// An already due marker is sufficient. Repeated refreshes must not rewrite its indexes
// or move it behind newer work, and a future retry keeps its failure backoff.
const MARK_SEARCH_DIRTY_SQL = `
    INSERT INTO skill_search_state (
      skill_id, dirty, next_update_at, precomputed_at, algo_version, score,
      fail_count, last_error_at, created_at, updated_at
    )
    SELECT s.id, 1, ?, NULL, NULL, NULL, 0, NULL, ?, ?
    FROM json_each(?) ids CROSS JOIN skills s ON s.id = ids.value
    WHERE ${INDEXABLE_SEARCH_SKILL}
    ON CONFLICT(skill_id) DO UPDATE SET
      dirty = 1,
      next_update_at = CASE WHEN skill_search_state.fail_count > 0 AND skill_search_state.next_update_at > excluded.next_update_at
        THEN skill_search_state.next_update_at ELSE excluded.next_update_at END,
      updated_at = MAX(skill_search_state.updated_at + 1, excluded.updated_at)
    WHERE skill_search_state.dirty = 0
       OR skill_search_state.next_update_at IS NULL
       OR (skill_search_state.fail_count = 0 AND skill_search_state.next_update_at > excluded.next_update_at)
`;

// Content changes get first-build priority even when a metrics refresh was
// already queued. Retain the fingerprint so unchanged documents stay cheap.
export function buildMarkSearchDocumentDirtyStatement(
  db: D1Database,
  skillId: string,
  now: number,
  expected?: { sql: string; values: Array<string | number | null> }
): D1PreparedStatement {
  return db.prepare(`
    INSERT INTO skill_search_state (skill_id, dirty, next_update_at, created_at, updated_at)
    SELECT id, 1, ?, ?, ? FROM skills
    WHERE id = ? AND visibility = 'public' AND github_hidden_visibility IS NULL
      ${expected ? `AND (${expected.sql})` : ''}
    ON CONFLICT(skill_id) DO UPDATE SET
      dirty = 1, precomputed_at = NULL,
      next_update_at = CASE WHEN skill_search_state.fail_count > 0 AND skill_search_state.next_update_at > excluded.next_update_at
        THEN skill_search_state.next_update_at ELSE excluded.next_update_at END,
      updated_at = MAX(skill_search_state.updated_at + 1, excluded.updated_at)
    WHERE skill_search_state.dirty = 0 OR skill_search_state.precomputed_at IS NOT NULL
       OR skill_search_state.next_update_at IS NULL
       OR skill_search_state.fail_count = 0
       OR skill_search_state.next_update_at <= excluded.next_update_at
  `).bind(now, now, now, skillId, ...(expected?.values ?? []));
}

// Run after a successful visibility change, inside the same D1 transaction.
// The source guard also prevents side effects on a rejected concurrent edit.
export function buildRemoveSearchDocumentStatements(db: D1Database, skillId: string): D1PreparedStatement[] {
  return ['skill_search_terms', 'skill_search_prefixes', 'skill_search_state'].map(table =>
    db.prepare(`DELETE FROM ${table} WHERE skill_id = ?
      AND EXISTS (SELECT 1 FROM skills WHERE id = ? AND visibility <> 'public' AND github_hidden_visibility IS NULL)`)
      .bind(skillId, skillId));
}

export async function markSearchDirty(
  db: D1Database | undefined,
  skillId: string,
  now: number = Date.now()
): Promise<void> {
  if (!db) return;
  await buildMarkSearchDocumentDirtyStatement(db, skillId, now).run();
}

export function buildMarkSearchDirtyStatements(
  db: D1Database,
  skillIds: string[],
  now: number = Date.now()
): D1PreparedStatement[] {
  const uniqueIds = Array.from(new Set(skillIds.filter(Boolean)));
  const statements: D1PreparedStatement[] = [];
  for (let i = 0; i < uniqueIds.length; i += SEARCH_STATE_BATCH_SIZE) {
    const chunk = uniqueIds.slice(i, i + SEARCH_STATE_BATCH_SIZE);
    statements.push(db.prepare(MARK_SEARCH_DIRTY_SQL).bind(now, now, now, JSON.stringify(chunk)));
  }
  return statements;
}

export async function markSearchDirtyBatch(
  db: D1Database | undefined,
  skillIds: string[],
  now: number = Date.now()
): Promise<void> {
  if (!db) return;
  for (const statement of buildMarkSearchDirtyStatements(db, skillIds, now)) {
    await statement.run();
  }
}

export interface SearchWrite {
  skillId: string;
  revision: number;
  tier: string;
  algoVersion: string;
  score: number;
  document?: { terms: SearchTermEntry[]; prefixes: SearchPrefixEntry[] };
}

// Guard the whole transaction, including deletes, against changes since the
// candidate read. A competing run, withdrawal, or new edit invalidates the row.
const CURRENT_SEARCH_ROWS = `FROM json_each(?) d
  CROSS JOIN skill_search_state ss ON ss.skill_id = json_extract(d.value, '$[0]')
  CROSS JOIN skills s ON s.id = ss.skill_id
  WHERE ss.updated_at = json_extract(d.value, '$[1]')`;
const CURRENT_DOCUMENTS = `${CURRENT_SEARCH_ROWS} AND ${INDEXABLE_SEARCH_SKILL}`;

function buildBatchReplace(
  db: D1Database,
  table: 'skill_search_terms' | 'skill_search_prefixes',
  column: 'term' | 'prefix',
  rows: Array<[string, number, Array<[string, string, number]>]>,
  now: number
) {
  // Keep unchanged entries and their secondary indexes. SQLite checks a
  // row-valued NOT IN for partial NULL matches by walking the replacement
  // list on each miss. A JSON array is a single non-null, unambiguous key,
  // so obsolete entries can use a scalar lookup even for large edits.
  const documents = `WITH documents AS MATERIALIZED (
    SELECT s.id, json_extract(d.value, '$[2]') AS entries ${CURRENT_DOCUMENTS}
  )`;
  const payload = JSON.stringify(rows);
  return [
    db.prepare(`
      ${documents}
      DELETE FROM ${table} INDEXED BY ${table}_skill_idx
      WHERE skill_id IN (SELECT id FROM documents)
        AND json_array(skill_id, ${column}) NOT IN (
          SELECT json_array(docs.id, json_extract(entry.value, '$[0]'))
          FROM documents docs CROSS JOIN json_each(docs.entries) entry
        )
    `).bind(payload),
    db.prepare(`
      ${documents}
      INSERT INTO ${table} (skill_id, ${column}, source, weight, created_at, updated_at)
      SELECT docs.id, json_extract(entry.value, '$[0]'), json_extract(entry.value, '$[1]'),
        json_extract(entry.value, '$[2]'), ?, ?
      FROM documents docs CROSS JOIN json_each(docs.entries) entry WHERE true
      ON CONFLICT(skill_id, ${column}) DO UPDATE SET
        source = excluded.source, weight = excluded.weight, updated_at = excluded.updated_at
      WHERE source <> excluded.source OR weight <> excluded.weight
    `).bind(payload, now, now),
  ];
}

// Five statements per bounded group of documents, one for metrics-only
// refreshes. The final statement's changes count excludes superseded work.
export function buildSearchWriteBatch(db: D1Database, writes: SearchWrite[], now: number) {
  const docs = writes.filter((item): item is SearchWrite & { document: NonNullable<SearchWrite['document']> } =>
    !!item.document);
  const statements: D1PreparedStatement[] = [];
  if (docs.length) {
    statements.push(
      ...buildBatchReplace(db, 'skill_search_terms', 'term', docs.map(row => [
        row.skillId, row.revision, row.document.terms.map(t => [t.term, t.source || DEFAULT_SOURCE, t.weight]),
      ]), now),
      ...buildBatchReplace(db, 'skill_search_prefixes', 'prefix', docs.map(row => [
        row.skillId, row.revision, row.document.prefixes.map(p => [p.prefix, p.source || DEFAULT_SOURCE, p.weight]),
      ]), now),
    );
  }
  statements.push(db.prepare(`
    WITH ready AS MATERIALIZED (
      SELECT s.id, json_extract(d.value, '$[2]') AS next_due, json_extract(d.value, '$[3]') AS version,
        json_extract(d.value, '$[4]') AS new_score ${CURRENT_DOCUMENTS}
    )
    UPDATE skill_search_state SET dirty = 0, next_update_at = ready.next_due,
      precomputed_at = ?, algo_version = ready.version, score = ready.new_score,
      fail_count = 0, last_error_at = NULL, updated_at = MAX(updated_at + 1, ?)
    FROM ready WHERE skill_id = ready.id
  `).bind(JSON.stringify(writes.map(row => [
    row.skillId, row.revision, getNextSearchUpdateAt(row.tier, now), row.algoVersion, row.score,
  ])), now, now));
  return statements;
}

// Archived public skills remain discoverable and can be restored on access.
// Stop their refreshes, but only erase text for withdrawn or ineligible skills.
export function buildSearchRetirementBatch(db: D1Database, rows: Array<[string, number]>) {
  const payload = JSON.stringify(rows);
  return ['skill_search_terms', 'skill_search_prefixes', 'skill_search_state'].map(table => {
    const eligible = table === 'skill_search_state' ? INDEXABLE_SEARCH_SKILL : SEARCHABLE_DOCUMENT;
    return db.prepare(`DELETE FROM ${table} WHERE skill_id IN (
      SELECT s.id ${CURRENT_SEARCH_ROWS} AND NOT (${eligible})
    )`).bind(payload);
  });
}

export async function recordSearchWriteFailure(db: D1Database, skillId: string, revision: number, now: number) {
  await db.prepare(`
    UPDATE skill_search_state SET dirty = 1, next_update_at = ?,
      fail_count = fail_count + 1, last_error_at = ?, updated_at = MAX(updated_at + 1, ?)
    WHERE skill_id = ? AND updated_at = ?
  `).bind(now + 60 * 60 * 1000, now, now, skillId, revision).run();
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

// A single JSON parameter keeps even a full document under the D1 binding
// limit. Recheck visibility inside the write transaction, since an owner may
// have withdrawn the document after the scheduled worker read its candidates.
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
  if (entries.length) {
    statements.push(db.prepare(`
      INSERT INTO ${table} (skill_id, ${column}, source, weight, created_at, updated_at)
      SELECT s.id, json_extract(e.value, '$[0]'), json_extract(e.value, '$[1]'),
        json_extract(e.value, '$[2]'), ?, ?
      FROM skills s CROSS JOIN json_each(?) e
      WHERE s.id = ? AND s.visibility = 'public' AND s.github_hidden_visibility IS NULL
    `).bind(now, now, JSON.stringify(entries), skillId));
  }
  return statements;
}
