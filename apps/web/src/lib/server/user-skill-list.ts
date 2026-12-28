import type { SettingsSkill } from '$lib/types';
import { buildPrivateSkillGrants, parsePrivateSkillQuery, PRIVATE_SKILL_MATCH } from './auth/private-skills';

export const DEFAULT_USER_SKILLS_PAGE = 1;
export const DEFAULT_USER_SKILLS_LIMIT = 20;
export const MAX_USER_SKILLS_LIMIT = 100;

export type UserSkillsView = 'owned' | 'submitted' | 'private';

interface UserSkillRow {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  visibility: string;
  source_type: string;
  stars: number | null;
  updated_at: number;
}

export type UserSkillListItem = SettingsSkill & { sourceType: string; updatedAt: number };

export interface UserSkillsPageResult {
  skills: UserSkillListItem[];
  view: UserSkillsView;
  totalSubmitted: number;
  pagination: {
    currentPage: number;
    totalPages: number;
    totalItems: number;
    itemsPerPage: number;
  };
}

export function parseUserSkillsPage(raw: string | null): number {
  const parsed = Number.parseInt(raw || String(DEFAULT_USER_SKILLS_PAGE), 10);
  if (!Number.isSafeInteger(parsed * MAX_USER_SKILLS_LIMIT) || parsed <= 0) return DEFAULT_USER_SKILLS_PAGE;
  return parsed;
}

export function parseUserSkillsLimit(raw: string | null): number {
  const parsed = Number.parseInt(raw || String(DEFAULT_USER_SKILLS_LIMIT), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_USER_SKILLS_LIMIT;
  return Math.min(parsed, MAX_USER_SKILLS_LIMIT);
}

export function parseUserSkillsView(raw: string | null): UserSkillsView {
  return raw === 'submitted' || raw === 'private' ? raw : 'owned';
}

function mapSkillRow(row: UserSkillRow): UserSkillListItem {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    description: row.description ?? '',
    sourceType: row.source_type,
    visibility: row.visibility as UserSkillListItem['visibility'],
    stars: row.stars ?? 0,
    updatedAt: row.updated_at,
  };
}

const VISIBLE_SUBMISSION_SQL = "s.visibility = 'public' AND s.github_hidden_visibility IS NULL";

async function loadSubmittedCount(db: D1Database, userId: string): Promise<number> {
  // Count with the same JOIN + visibility filter as the submitted list so
  // the tab badge, pagination, and infinite scroll share one total.
  const result = await db.prepare(`
    SELECT COUNT(*) AS count
    FROM skill_submissions ss
    INNER JOIN skills s ON s.id = ss.skill_id
    WHERE ss.user_id = ?
      AND ${VISIBLE_SUBMISSION_SQL}
  `)
    .bind(userId)
    .first<{ count: number }>();

  return result?.count ?? 0;
}

export async function loadUserSkillsPage(
  db: D1Database,
  userId: string,
  options: {
    page: number;
    limit: number;
    view: UserSkillsView;
    query?: string | null;
  }
): Promise<UserSkillsPageResult> {
  const { page, limit, view } = options;
  const offset = (page - 1) * limit;

  if (view === 'private') {
    const grants = buildPrivateSkillGrants({ userId, orgId: null }, Date.now());
    if (!grants) throw new Error('Private skills require a user');
    const query = parsePrivateSkillQuery(options.query).toLowerCase();
    const params = query ? [...grants.params, query, query, query] : grants.params;
    type Access = NonNullable<UserSkillListItem['access']>;
    type PrivateSkillRow = UserSkillRow & {
      org_visibility: 'private' | 'public' | null;
      source: Access['source'];
      access: Access['level'];
      expires_at: number | null;
      total: number;
    };

    // A permanent read grant must not turn a temporary write grant into a
    // permanent one. Pick one entire row, preferring stronger, then longer access.
    const candidates = `WITH grants AS (${grants.sql}), ranked AS (
      SELECT skill_id, source, access, expires_at, ROW_NUMBER() OVER (
        PARTITION BY skill_id ORDER BY
          CASE access WHEN 'manage' THEN 1 WHEN 'write' THEN 2 ELSE 3 END,
          expires_at IS NULL DESC, expires_at DESC, source
      ) AS priority FROM grants
    ), eligible AS (
      SELECT r.skill_id, r.source, r.access, r.expires_at, s.updated_at
      FROM ranked r CROSS JOIN skills s ON s.id = r.skill_id
      WHERE r.priority = 1 AND ${grants.visible} ${query ? `AND ${PRIVATE_SKILL_MATCH}` : ''}
    )`;
    const [results, totalSubmitted] = await Promise.all([
      db.prepare(`
        ${candidates}, page AS (
          SELECT skill_id, source, access, expires_at, updated_at, COUNT(*) OVER () AS total
          FROM eligible ORDER BY updated_at DESC, skill_id DESC LIMIT ? OFFSET ?
        )
        SELECT s.id, s.name, s.slug, s.description, s.visibility, s.source_type, s.stars,
          p.updated_at, p.source, p.access, p.expires_at, p.total, o.visibility AS org_visibility
        FROM page p CROSS JOIN skills s ON s.id = p.skill_id
        LEFT JOIN organizations o ON p.access = 'manage' AND o.id = s.org_id
        ORDER BY p.updated_at DESC, p.skill_id DESC
      `).bind(...params, limit, offset).all<PrivateSkillRow>(),
      loadSubmittedCount(db, userId),
    ]);
    const totalItems = results.results[0]?.total ?? (offset
      ? (await db.prepare(`${candidates} SELECT COUNT(*) AS count FROM eligible`)
        .bind(...params).first<{ count: number }>())?.count ?? 0
      : 0);

    return {
      skills: results.results.map(row => ({
        ...mapSkillRow(row),
        ...(row.org_visibility === 'private' ? { privateOrganization: true } : {}),
        access: { source: row.source, level: row.access, expiresAt: row.expires_at },
      })),
      view,
      totalSubmitted,
      pagination: {
        currentPage: page,
        totalPages: Math.ceil(totalItems / limit),
        totalItems,
        itemsPerPage: limit,
      },
    };
  }

  if (view === 'submitted') {
    const [results, totalSubmitted] = await Promise.all([
      // Only public skills stay listed; skills turned private/unlisted drop
      // out of the submitter's history.
      db.prepare(`
        SELECT
          s.id,
          s.name,
          s.slug,
          s.description,
          s.visibility, s.source_type,
          s.stars,
          COALESCE(s.last_commit_at, s.updated_at) AS updated_at
        FROM skill_submissions ss
        INNER JOIN skills s ON s.id = ss.skill_id
        WHERE ss.user_id = ?
          AND ${VISIBLE_SUBMISSION_SQL}
        ORDER BY ss.indexed_at DESC, ss.skill_id DESC
        LIMIT ? OFFSET ?
      `)
        .bind(userId, limit, offset)
        .all<UserSkillRow>(),
      loadSubmittedCount(db, userId),
    ]);

    return {
      skills: results.results.map(mapSkillRow),
      view,
      totalSubmitted,
      pagination: {
        currentPage: page,
        totalPages: Math.ceil(totalSubmitted / limit),
        totalItems: totalSubmitted,
        itemsPerPage: limit,
      },
    };
  }

  const queryLimit = offset === 0 ? limit + 1 : limit;
  const [results, totalSubmitted] = await Promise.all([
    db.prepare(`
      SELECT id, name, slug, description, visibility, source_type, stars,
        COALESCE(last_commit_at, updated_at) AS updated_at
      FROM skills
      WHERE owner_id = ? AND org_id IS NULL AND github_hidden_visibility IS NULL
      ORDER BY created_at DESC
      LIMIT ? OFFSET ?
    `)
      .bind(userId, queryLimit, offset)
      .all<UserSkillRow>(),
    loadSubmittedCount(db, userId),
  ]);

  const hasMoreOnFirstPage = offset === 0 && results.results.length > limit;
  const pageRows = hasMoreOnFirstPage ? results.results.slice(0, limit) : results.results;
  let totalItems = pageRows.length;

  if (offset !== 0 || hasMoreOnFirstPage) {
    const countResult = await db.prepare(`
      SELECT COUNT(*) AS count
      FROM skills
      WHERE owner_id = ? AND org_id IS NULL AND github_hidden_visibility IS NULL
    `)
      .bind(userId)
      .first<{ count: number }>();
    totalItems = countResult?.count ?? 0;
  }

  return {
    skills: pageRows.map(mapSkillRow),
    view,
    totalSubmitted,
    pagination: {
      currentPage: page,
      totalPages: Math.ceil(totalItems / limit),
      totalItems,
      itemsPerPage: limit,
    },
  };
}
