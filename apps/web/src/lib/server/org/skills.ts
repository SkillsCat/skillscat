import { parsePrivateSkillQuery, PRIVATE_SKILL_MATCH } from '$lib/server/auth/private-skills';
import { PUBLIC_DISCOVERY_SKILL_SQL } from '$lib/server/security/discovery';

interface OrgSkillRow {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  visibility: 'public' | 'private' | 'unlisted';
  sourceType: string;
  stars: number;
  updatedAt: number | null;
}

// The server-rendered page and mobile continuation must use the same ordering,
// query and visibility filter. Callers resolve current membership before reading.
export async function readOrgSkills(
  db: D1Database,
  org: { id: string; visibility: 'public' | 'private' },
  options: { member: boolean; page: number; limit: number; query?: string | null }
) {
  const { member, page, limit } = options;
  if (!member && org.visibility !== 'public') throw new Error('Organization membership required');
  const query = parsePrivateSkillQuery(options.query);
  const search = query.toLowerCase();
  const index = member ? 'skills_org_stars_created_idx' : 'skills_org_visibility_stars_created_idx';
  const where = `s.org_id = ? AND ${member ? 's.github_hidden_visibility IS NULL' : PUBLIC_DISCOVERY_SKILL_SQL}
    ${search ? `AND ${PRIVATE_SKILL_MATCH}` : ''}`;
  const bindings = search ? [org.id, search, search, search] : [org.id];
  const offset = (page - 1) * limit;
  const result = await db.prepare(`
    SELECT s.id, s.name, s.slug, s.description, s.visibility, s.stars, s.source_type AS sourceType,
           COALESCE(s.last_commit_at, s.updated_at) AS updatedAt
    FROM skills s INDEXED BY ${index}
    WHERE ${where}
    ORDER BY s.stars DESC, s.created_at DESC, s.rowid DESC
    LIMIT ? OFFSET ?
  `).bind(...bindings, offset ? limit : limit + 1, offset).all<OrgSkillRow>();

  const rows = result.results;
  let total = rows.length;
  if (offset || rows.length > limit) {
    const count = await db.prepare(`
      SELECT COUNT(*) AS count FROM skills s INDEXED BY ${index} WHERE ${where}
    `).bind(...bindings).first<{ count: number }>();
    total = count?.count ?? 0;
  }

  return {
    skills: rows.slice(0, limit).map(row => ({
      ...row,
      ...(org.visibility === 'private' ? { privateOrganization: true } : {}),
      updatedAt: row.updatedAt ?? undefined,
    })),
    query,
    total,
    page,
    totalPages: Math.ceil(total / limit),
  };
}
