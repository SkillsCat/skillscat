import { buildMarkRecommendDirtyStatement } from '../../../src/lib/server/ranking/recommend-precompute';
import { buildMarkSearchDocumentDirtyStatement } from '../../../src/lib/server/ranking/search-precompute';
import type {
  ClassificationMethod,
  ClassificationResult,
  SkillTier,
} from '../types';
import { TIER_CONFIG } from '../types';
import {
  CATEGORIES,
  canonicalizeCategorySlug,
  canonicalizeCategorySlugs,
} from './categories';

export const KEYWORD_SCAN_MAX_CHARS = 32_768;
export const KEYWORD_SCORE_CAP_PER_KEYWORD = 3;
const KEYWORD_SLUG_TAG_MATCH_BOOST = 6;
const KEYWORD_TAG_MATCH_BOOST = 4;
const KEYWORD_MIN_SECONDARY_SCORE = 3;
const KEYWORD_SECONDARY_SCORE_RATIO = 0.5;
const KEYWORD_MIN_TERTIARY_SCORE = 5;
const KEYWORD_TERTIARY_SCORE_RATIO = 0.85;
const DESIGN_DIRECTION_SIGNAL_BOOST = 3;
const DESIGN_STRONG_SIGNAL_THRESHOLD = 2;
const DESIGN_DIRECTION_BONUS = 4;
const SPARSE_SIGNAL_BOOST = 2;
const SPARSE_SIGNAL_THRESHOLD = 2;

const DESIGN_DIRECTION_SIGNALS = [
  'ui/ux',
  'ui design',
  'ux design',
  'user experience',
  'product design',
  'visual design',
  'figma',
  'wireframe',
  'prototype',
  'mockup',
  'mock-up',
  'typography',
  'palette',
  'brand',
  'branding',
  'brand identity',
  'style guide',
  'visual hierarchy',
  'visual polish',
  'design system',
  'design token',
  'design tokens',
  'user flow',
  'art direction',
  'design critique',
  'design review',
  'interface critique',
];

const UI_IMPLEMENTATION_SIGNALS = [
  'component',
  'component library',
  'html',
  'css',
  'tailwind',
  'shadcn',
  'react',
  'vue',
  'svelte',
  'jsx',
  'tsx',
];

const SPARSE_CATEGORY_SIGNAL_TERMS: Partial<Record<(typeof CATEGORIES)[number]['slug'], string[]>> = {
  accessibility: ['a11y', 'accessibility', 'aria', 'wcag', 'keyboard navigation', 'screen reader'],
  comments: ['comment', 'comments', 'annotation', 'annotate', 'docstring', 'inline comment', 'code comment'],
  finance: ['finance', 'financial', 'accounting', 'bookkeeping', 'budget', 'valuation', 'forecast'],
  'game-dev': ['game development', 'gamedev', 'unity', 'unreal', 'godot', 'gameplay', 'shader'],
  i18n: ['i18n', 'l10n', 'localization', 'translation', 'multilingual'],
  research: [
    'information gathering',
    'information synthesis',
    'source gathering',
    'source collection',
    'web research',
    'enterprise search',
    'market research',
    'market intelligence',
    'competitive intelligence',
    'sales intelligence',
    'account research',
    'company research',
    'competitor research',
    'user research',
    'source management',
    'source attribution',
    'news digest',
    'news monitoring',
  ],
  responsive: ['responsive', 'responsive design', 'mobile-first', 'breakpoint', 'media query', 'viewport', 'tablet'],
  templates: ['template', 'templates', 'starter kit', 'blueprint', 'skeleton'],
  'web3-crypto': ['web3', 'crypto', 'blockchain', 'solidity', 'smart contract', 'onchain', 'wallet'],
};

interface CompiledKeywordEntry {
  lower: string;
  pattern: RegExp;
}

interface CompiledCategoryEntry {
  slug: string;
  keywords: CompiledKeywordEntry[];
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compileKeywordRegex(keywordLower: string): RegExp {
  const escapedKeyword = escapeRegExp(keywordLower);
  return new RegExp(`(^|[^a-z0-9])${escapedKeyword}(?=$|[^a-z0-9])`, 'g');
}

const keywordPatternRegistry = new Map<string, RegExp>();

function registerCompiledKeyword(keyword: string): CompiledKeywordEntry {
  const lower = keyword.toLowerCase();
  let pattern = keywordPatternRegistry.get(lower);
  if (!pattern) {
    pattern = compileKeywordRegex(lower);
    keywordPatternRegistry.set(lower, pattern);
  }
  return { lower, pattern };
}

const PRECOMPILED_CATEGORIES: CompiledCategoryEntry[] = CATEGORIES.map((category) => ({
  slug: category.slug,
  keywords: category.keywords.map(registerCompiledKeyword),
}));

const PRECOMPILED_DESIGN_DIRECTION_SIGNALS: CompiledKeywordEntry[] =
  DESIGN_DIRECTION_SIGNALS.map(registerCompiledKeyword);

const PRECOMPILED_UI_IMPLEMENTATION_SIGNALS: CompiledKeywordEntry[] =
  UI_IMPLEMENTATION_SIGNALS.map(registerCompiledKeyword);

const PRECOMPILED_SPARSE_CATEGORY_SIGNALS: Array<{
  slug: string;
  signals: CompiledKeywordEntry[];
}> = Object.entries(SPARSE_CATEGORY_SIGNAL_TERMS).map(([slug, terms]) => ({
  slug,
  signals: (terms || []).map(registerCompiledKeyword),
}));

export const PRECOMPILED_KEYWORD_PATTERNS: ReadonlyMap<string, RegExp> = keywordPatternRegistry;

export function getPrecompiledKeywordPattern(keyword: string): RegExp {
  const lower = keyword.toLowerCase();
  let pattern = keywordPatternRegistry.get(lower);
  if (!pattern) {
    pattern = compileKeywordRegex(lower);
    keywordPatternRegistry.set(lower, pattern);
  }
  return pattern;
}

export function countKeywordMatches(
  contentLower: string,
  keywordOrPattern: string | RegExp,
  cap: number = KEYWORD_SCORE_CAP_PER_KEYWORD
): number {
  if (cap <= 0 || !contentLower) return 0;
  const pattern = typeof keywordOrPattern === 'string'
    ? getPrecompiledKeywordPattern(keywordOrPattern)
    : keywordOrPattern;
  pattern.lastIndex = 0;
  let matches = 0;
  while (pattern.exec(contentLower) !== null) {
    if (++matches >= cap) break;
  }
  pattern.lastIndex = 0;
  return matches;
}

function countCompiledSignalMatches(
  contentLower: string,
  entries: CompiledKeywordEntry[],
  normalizedTagSet: ReadonlySet<string>
): number {
  let score = 0;

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const matches = countKeywordMatches(contentLower, entry.pattern, KEYWORD_SCORE_CAP_PER_KEYWORD);
    if (matches > 0) {
      score += matches;
    }

    if (normalizedTagSet.has(entry.lower)) {
      score += 1;
    }
  }

  return score;
}

/**
 * Restrict AI classification to hot-worthy skills so we keep spend focused.
 * We prefer the stored tier when available, and fall back to the hot star threshold
 * for newly indexed skills that have not been tiered yet.
 */
export function determineClassificationMethod(
  stars: number,
  tier?: SkillTier | null
): ClassificationMethod {
  if (tier === 'hot' || stars >= TIER_CONFIG.hot.minStars) {
    return 'ai';
  }

  // All other repos get keyword classification (never skip)
  return 'keyword';
}

export function normalizeSkillTier(tier: string | null | undefined): SkillTier | null {
  if (tier === 'hot' || tier === 'warm' || tier === 'cool' || tier === 'cold' || tier === 'archived') {
    return tier;
  }

  return null;
}

/**
 * Try to match frontmatter categories directly to valid category slugs.
 * This is the cheapest classification method - no AI or keyword matching needed.
 * Returns null if no valid categories found, triggering fallback to AI/keyword.
 */
export function tryDirectCategoryMatch(
  frontmatterCategories: string[] | undefined
): ClassificationResult | null {
  if (!frontmatterCategories || frontmatterCategories.length === 0) {
    return null;
  }

  const validCategories = canonicalizeCategorySlugs(frontmatterCategories).slice(0, 3);

  if (validCategories.length === 0) {
    return null;
  }

  return {
    categories: validCategories,
    confidence: 1.0,
    reasoning: 'Directly matched from SKILL.md frontmatter',
  };
}

export function classifyByKeywords(content: string, tags?: string[]): ClassificationResult {
  const cappedContent = content.length > KEYWORD_SCAN_MAX_CHARS
    ? content.slice(0, KEYWORD_SCAN_MAX_CHARS)
    : content;
  const contentLower = cappedContent.toLowerCase();

  const normalizedTagSet = new Set<string>();
  const canonicalTagSlugs = new Set<string>();
  let hasNormalizedTags = false;
  if (tags && tags.length > 0) {
    for (let i = 0; i < tags.length; i++) {
      const normalized = tags[i].toLowerCase().trim();
      if (!normalized) continue;
      hasNormalizedTags = true;
      normalizedTagSet.add(normalized);
      const canonicalSlug = canonicalizeCategorySlug(normalized);
      if (canonicalSlug) {
        canonicalTagSlugs.add(canonicalSlug);
      }
    }
  }

  const scores: Record<string, number> = {};

  for (let c = 0; c < PRECOMPILED_CATEGORIES.length; c++) {
    const category = PRECOMPILED_CATEGORIES[c];
    let score = 0;
    const keywords = category.keywords;

    for (let k = 0; k < keywords.length; k++) {
      const entry = keywords[k];
      const matches = countKeywordMatches(contentLower, entry.pattern, KEYWORD_SCORE_CAP_PER_KEYWORD);
      if (matches > 0) {
        score += matches;
      }

      if (normalizedTagSet.has(entry.lower)) {
        score += KEYWORD_TAG_MATCH_BOOST;
      }
    }

    if (canonicalTagSlugs.has(category.slug)) {
      score += KEYWORD_SLUG_TAG_MATCH_BOOST;
    }

    if (score > 0) {
      scores[category.slug] = score;
    }
  }

  const designDirectionScore = countCompiledSignalMatches(
    contentLower,
    PRECOMPILED_DESIGN_DIRECTION_SIGNALS,
    normalizedTagSet
  );
  const uiImplementationScore = countCompiledSignalMatches(
    contentLower,
    PRECOMPILED_UI_IMPLEMENTATION_SIGNALS,
    normalizedTagSet
  );

  if (designDirectionScore > 0) {
    scores.design = (scores.design || 0) + (designDirectionScore * DESIGN_DIRECTION_SIGNAL_BOOST);

    if (
      designDirectionScore >= DESIGN_STRONG_SIGNAL_THRESHOLD &&
      uiImplementationScore <= designDirectionScore
    ) {
      scores.design += DESIGN_DIRECTION_BONUS;
    }
  }

  for (let i = 0; i < PRECOMPILED_SPARSE_CATEGORY_SIGNALS.length; i++) {
    const { slug, signals } = PRECOMPILED_SPARSE_CATEGORY_SIGNALS[i];
    const signalScore = countCompiledSignalMatches(contentLower, signals, normalizedTagSet);
    if (signalScore >= SPARSE_SIGNAL_THRESHOLD) {
      scores[slug] = (scores[slug] || 0) + (signalScore * SPARSE_SIGNAL_BOOST);
    }
  }

  const sorted = Object.entries(scores)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));

  if (sorted.length === 0) {
    return {
      categories: ['productivity'],
      confidence: 0.3,
      reasoning: 'No keywords matched, defaulting to productivity',
    };
  }

  const [topSlug, topScore] = sorted[0];
  const selected: string[] = [topSlug];

  for (let i = 1; i < sorted.length; i++) {
    if (selected.length >= 3) break;
    const [slug, score] = sorted[i];

    const shouldIncludeAsSecondary =
      selected.length === 1 &&
      score >= KEYWORD_MIN_SECONDARY_SCORE &&
      score / topScore >= KEYWORD_SECONDARY_SCORE_RATIO;
    const shouldIncludeAsTertiary =
      selected.length === 2 &&
      score >= KEYWORD_MIN_TERTIARY_SCORE &&
      score / topScore >= KEYWORD_TERTIARY_SCORE_RATIO;

    if (shouldIncludeAsSecondary || shouldIncludeAsTertiary) {
      selected.push(slug);
    }
  }

  return {
    categories: selected,
    confidence: Math.min(0.85, 0.4 + topScore * 0.05 + (selected.length - 1) * 0.05),
    reasoning: `Classified by weighted keyword matching${hasNormalizedTags ? ' with tag boosts' : ''}`,
  };
}

export function resolveDeterministicClassification(params: {
  frontmatterCategories?: string[];
  stars: number;
  tier?: string | null;
  skillMdContent: string;
  tags?: string[];
  isReclassification?: boolean;
}): { method: 'direct' | 'keyword'; result: ClassificationResult } | null {
  if (!params.isReclassification) {
    const directMatch = tryDirectCategoryMatch(params.frontmatterCategories);
    if (directMatch) {
      return { method: 'direct', result: directMatch };
    }
  }

  const resolvedTier = normalizeSkillTier(params.tier);
  const method = determineClassificationMethod(params.stars, resolvedTier);
  if (method === 'ai') {
    return null;
  }

  return {
    method: 'keyword',
    result: classifyByKeywords(params.skillMdContent, params.tags),
  };
}

export interface PersistClassificationResult extends ClassificationResult {
  suggestedCategory?: {
    slug: string;
    name: string;
    description: string;
  };
}

export interface PersistSkillClassificationOptions {
  now?: number;
  updatedAt?: number;
  skipPreviousCategoriesRead?: boolean;
  skipMarkRecommendDirty?: boolean;
  skipMarkSearchDirty?: boolean;
  sourceHash?: string;
  requirePublic?: boolean;
}

export async function runStatementsBatchedOrSequential(
  db: D1Database,
  statements: D1PreparedStatement[]
): Promise<D1Result[]> {
  if (statements.length === 0) return [];
  if (typeof db.batch === 'function') return db.batch(statements);
  const results: D1Result[] = [];
  for (const statement of statements) results.push(await statement.run());
  return results;
}

const CURRENT_SOURCE = 'COALESCE(content_hash, commit_sha, CAST(indexed_at AS TEXT)) = ?';

// Compare both sets inside the same batch as the membership replacement.
// Replaying a message contributes zero to the counters. A full snapshot can
// cost hundreds of thousands of reads, so the hourly worker refreshes ranks.
function requestCategoryRefresh(
  db: D1Database, skillId: string, nextSlugs: string[], now: number, sourceHash?: string
): D1PreparedStatement {
  return db.prepare(`
    WITH previous AS MATERIALIZED (
      SELECT category_slug FROM skill_categories WHERE skill_id = ?
    ), assigned AS MATERIALIZED (
      SELECT value AS category_slug FROM json_each(?)
    ), affected AS (
      SELECT category_slug FROM previous UNION SELECT category_slug FROM assigned
    )
    INSERT INTO category_public_stats (category_slug, license_reviewed, refresh_requested_at)
    SELECT category_slug, 0, ? FROM affected
    WHERE EXISTS (
      SELECT 1 FROM skills WHERE id = ? AND visibility = 'public'
        AND github_hidden_visibility IS NULL AND license_status NOT IN ('restricted', 'unavailable')
        ${sourceHash ? `AND ${CURRENT_SOURCE}` : ''}
    )
    ON CONFLICT (category_slug) DO UPDATE SET
      public_skill_count = CASE WHEN license_reviewed = 1 THEN MAX(0, public_skill_count
        + (excluded.category_slug IN (SELECT category_slug FROM assigned))
        - (excluded.category_slug IN (SELECT category_slug FROM previous)))
        ELSE public_skill_count END,
      refresh_requested_at = COALESCE(refresh_requested_at, excluded.refresh_requested_at),
      license_sync_token = NULL
    WHERE refresh_requested_at IS NULL OR license_sync_token IS NOT NULL
       OR (license_reviewed = 1 AND
          (excluded.category_slug IN (SELECT category_slug FROM assigned))
          <> (excluded.category_slug IN (SELECT category_slug FROM previous)))
  `).bind(skillId, JSON.stringify(nextSlugs), now, skillId, ...(sourceHash ? [sourceHash] : []));
}

export async function persistSkillClassification(
  db: D1Database,
  skillId: string,
  result: PersistClassificationResult,
  method: ClassificationMethod,
  options: PersistSkillClassificationOptions = {}
): Promise<string[]> {
  const now = options.now ?? Date.now();
  const updatedAt = options.updatedAt ?? now;
  const previousCategorySlugs = options.skipPreviousCategoriesRead
    ? []
    : ((await db.prepare('SELECT category_slug FROM skill_categories WHERE skill_id = ?')
      .bind(skillId)
      .all<{ category_slug: string }>()).results || []).map((row) => row.category_slug);

  // A new upload or visibility change can land between model completion and
  // this batch. Guard all writes, including the proposed category itself.
  const expected = options.sourceHash ? {
    sql: CURRENT_SOURCE + (options.requirePublic ? " AND visibility = 'public' AND github_hidden_visibility IS NULL" : ''),
    values: [options.sourceHash],
  } : undefined;
  const current = expected ? `EXISTS (SELECT 1 FROM skills WHERE id = ? AND ${expected.sql})` : '';
  const check = expected ? [skillId, ...expected.values] : [];
  const assignedCategorySlugs = new Set<string>();
  const writeStatements: D1PreparedStatement[] = [];
  if (result.suggestedCategory) {
    const { slug, name, description } = result.suggestedCategory;
    const categoryId = `cat_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    writeStatements.push(db.prepare(`
      INSERT INTO categories (id, slug, name, description, type, suggested_by_skill_id, created_at, updated_at)
      SELECT ?, ?, ?, ?, 'ai-suggested', ?, ?, ? ${current ? `WHERE ${current}` : ''}
      ON CONFLICT(slug) DO NOTHING
    `).bind(categoryId, slug, name, description, skillId, now, now, ...check));
    assignedCategorySlugs.add(slug);
  }
  for (const categorySlug of result.categories) assignedCategorySlugs.add(categorySlug);

  writeStatements.push(
    requestCategoryRefresh(db, skillId, [...assignedCategorySlugs], now, options.sourceHash),
    db.prepare(`DELETE FROM skill_categories WHERE skill_id = ?${current ? ` AND ${current}` : ''}`)
      .bind(skillId, ...check)
  );
  for (const slug of assignedCategorySlugs) {
    writeStatements.push(db.prepare(`
      INSERT OR IGNORE INTO skill_categories (skill_id, category_slug)
      SELECT ?, ? ${current ? `WHERE ${current}` : ''}
    `).bind(skillId, slug, ...check));
  }

  const update = writeStatements.length;
  writeStatements.push(
    db.prepare(`UPDATE skills SET classification_method = ?, updated_at = ? WHERE id = ?${expected ? ` AND ${expected.sql}` : ''}`)
      .bind(method, updatedAt, skillId, ...(expected?.values ?? []))
  );
  if (!options.skipMarkRecommendDirty) {
    writeStatements.push(buildMarkRecommendDirtyStatement(db, skillId, now, expected));
  }
  if (!options.skipMarkSearchDirty) {
    writeStatements.push(buildMarkSearchDocumentDirtyStatement(db, skillId, now, expected));
  }
  const results = await runStatementsBatchedOrSequential(db, writeStatements);
  if (expected && results?.[update]?.meta?.changes === 0) return [];

  const affectedCategorySlugs = new Set<string>([
    ...previousCategorySlugs,
    ...assignedCategorySlugs,
  ]);
  return [...affectedCategorySlugs];
}
