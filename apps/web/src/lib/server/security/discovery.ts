// Mirror isSkillSecurityBlocked in a partial index. Discovery must exclude
// blocked IDs before counting and paginating, including VirusTotal verdicts.
// Malformed legacy stats are treated like normalizeVirusTotalStats(null).
export const BLOCKED_SECURITY_SQL = `current_risk_level = 'fatal'
  OR report_risk_level = 'fatal'
  OR CASE WHEN json_valid(vt_last_stats) THEN
    json_type(vt_last_stats, '$.malicious') IN ('integer', 'real')
    AND json_extract(vt_last_stats, '$.malicious') > 0
  ELSE 0 END`;

// Point lookups avoid walking the entire blocklist on every cache hit.
export const SEARCHABLE_SKILL_SQL = `s.github_hidden_visibility IS NULL AND NOT EXISTS (
  SELECT 1 FROM skill_security_state gate INDEXED BY skill_security_state_blocked_idx
  WHERE gate.skill_id = s.id AND (${BLOCKED_SECURITY_SQL})
)`;

// Keep public profile counts, ordering, rows and cache hits on the same policy.
export const PUBLIC_DISCOVERY_SKILL_SQL = `s.visibility = 'public'
  AND s.license_status NOT IN ('restricted', 'unavailable') AND ${SEARCHABLE_SKILL_SQL}`;

export async function arePublicSkillsCurrent(
  db: D1Database, skills: readonly { id: string }[]
): Promise<boolean> {
  if (!skills.length) return true;
  const ids = [...new Set(skills.map(skill => skill.id))];
  const current = await db.prepare(`
    SELECT s.id FROM skills s INDEXED BY skills_visibility_id_idx
    WHERE ${PUBLIC_DISCOVERY_SKILL_SQL} AND s.id IN (SELECT value FROM json_each(?))
  `).bind(JSON.stringify(ids)).all<{ id: string }>();
  return current.results.length === ids.length;
}
