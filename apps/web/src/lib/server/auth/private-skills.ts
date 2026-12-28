import type { SkillAccessPrincipal } from './permissions';

// Only evaluate this literal substring filter after the grant lookup. Never
// put non-public descriptions into shared search terms or public caches.
export const PRIVATE_SKILL_MATCH = `(instr(LOWER(s.name), ?) > 0 OR instr(LOWER(s.slug), ?) > 0
  OR instr(LOWER(s.description), ?) > 0)`;

export function parsePrivateSkillQuery(value?: string | null): string {
  return (value || '').trim().slice(0, 120).toWellFormed();
}

/**
 * Begin with the caller's own indexed rows, never the global private catalogue.
 * Keep every active grant here. Callers either deduplicate IDs or display the
 * strongest grant and its own expiration. Check upstream visibility on hydration.
 */
export function buildPrivateSkillGrants(
  principal: SkillAccessPrincipal,
  now: number,
  includeUnlisted = false
) {
  const { userId, orgId } = principal;
  const visibility = includeUnlisted ? "IN ('private', 'unlisted')" : "= 'private'";
  const branches: string[] = [];
  const params: (string | number)[] = [];

  if (userId) {
    branches.push(
      `SELECT id AS skill_id, 'personal' AS source, 'manage' AS access, NULL AS expires_at
        FROM skills
        WHERE owner_id = ? AND org_id IS NULL AND visibility ${visibility}`,
      `SELECT s.id, 'organization',
          CASE WHEN m.role = 'owner' OR s.owner_id = m.user_id THEN 'manage' ELSE 'read' END, NULL
        FROM org_members m CROSS JOIN skills s ON s.org_id = m.org_id
        WHERE m.user_id = ? AND s.visibility ${visibility}`,
      `SELECT skill_id, 'shared', permission, expires_at FROM skill_permissions
        WHERE grantee_type = 'user' AND grantee_id = ? AND (expires_at IS NULL OR expires_at > ?)`,
      `SELECT skill_id, 'shared', permission, expires_at FROM skill_permissions
        WHERE grantee_type = 'email'
          AND LOWER(grantee_id) = (SELECT LOWER(email) FROM user WHERE id = ? AND email_verified = 1 LIMIT 1)
          AND (expires_at IS NULL OR expires_at > ?)`
    );
    params.push(userId, userId, userId, now, userId, now);
  }
  if (orgId) {
    branches.push(`SELECT id AS skill_id, 'organization' AS source, 'manage' AS access, NULL AS expires_at
      FROM skills WHERE org_id = ? AND visibility ${visibility}`);
    params.push(orgId);
  }

  if (!branches.length) return null;
  return {
    sql: branches.join(' UNION ALL '),
    params,
    visible: `s.visibility ${visibility} AND s.github_hidden_visibility IS NULL`,
  };
}
