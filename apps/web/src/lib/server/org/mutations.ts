export function buildTouchOrganizationStatement(
  db: D1Database,
  orgId: string,
  now = Date.now(),
  requiredSkillId?: string
): D1PreparedStatement {
  return db.prepare(`
    UPDATE organizations
    SET updated_at = CASE
      WHEN updated_at >= ? THEN updated_at + 1
      ELSE ?
    END
    WHERE id = ?
    ${requiredSkillId ? 'AND EXISTS (SELECT 1 FROM skills WHERE id = ? AND org_id = organizations.id)' : ''}
  `).bind(now, now, orgId, ...(requiredSkillId ? [requiredSkillId] : []));
}

export async function touchOrganizationUpdatedAt(
  db: D1Database,
  orgId: string,
  now = Date.now()
): Promise<void> {
  await buildTouchOrganizationStatement(db, orgId, now).run();
}
