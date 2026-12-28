// Match the partial expression index, including when old notifications contain invalid JSON.
export const PENDING_ORG_FILTER = `
  type = 'org_invite' AND processed = 0
  AND CASE WHEN json_valid(metadata) THEN metadata ->> '$.orgId' END`;

// Run in the same D1 batch as the membership change. A promotion later must
// never restore an invitation sent before its sender lost their authority.
export function retireInvitations(db: D1Database, orgId: string, senderId?: string) {
  const revoked = senderId
    ? `AND json_extract(metadata, '$.inviterId') = ?
       AND NOT EXISTS (SELECT 1 FROM org_members WHERE org_id = ? AND user_id = ? AND role = 'owner')`
    : 'AND NOT EXISTS (SELECT 1 FROM organizations WHERE id = ?)';
  return db.prepare(`
    UPDATE notifications SET processed = 1, processed_at = ?, read = 1
    WHERE ${PENDING_ORG_FILTER} = ? ${revoked}
  `).bind(Date.now(), orgId, ...(senderId ? [senderId, orgId, senderId] : [orgId]));
}

const PAGE_SIZE = 20;
export async function pendingInvitations(db: D1Database, orgId: string, pageParam: string | null) {
  const page = pageParam && /^[1-9]\d{0,4}$/.test(pageParam) ? Number(pageParam) : 1;
  // Return only the address used to invite the person. Do not disclose
  // unaccepted recipients' contact details to the organization.
  const { results } = await db.prepare(`
    SELECT id, created_at AS sentAt,
      COALESCE(json_extract(metadata, '$.invitedAs'), 'user:' || user_id) AS recipient
    FROM notifications
    WHERE ${PENDING_ORG_FILTER} = ?
    ORDER BY created_at DESC, id DESC
    LIMIT ? OFFSET ?
  `).bind(orgId, PAGE_SIZE + 1, (page - 1) * PAGE_SIZE)
    .all<{ id: string; sentAt: number; recipient: string }>();
  return { items: results.slice(0, PAGE_SIZE), more: results.length > PAGE_SIZE, page };
}
