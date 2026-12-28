import { buildMarkSearchDocumentDirtyStatement } from '../ranking/search-precompute';
import {
  discoverableLicenseStatusSql,
  hiddenLicenseStatusSql,
  isDiscoverableLicenseStatus,
} from '../skill/license';

// A lease has a fixed deadline shared by the Worker and its anonymous CDN response.
export const LICENSE_REVISION_TTL_MS = 30_000;
interface RevisionLease { revision: Promise<number>; expiresAt: number }
const leases = new WeakMap<D1Database, RevisionLease>();
const requestLeases = new WeakMap<Request, RevisionLease>();

export async function readLicenseDiscoveryRevision(db: D1Database): Promise<number> {
  const row = await db.prepare('SELECT revision FROM license_discovery_state WHERE id = 1')
    .first<{ revision: number }>();
  return row?.revision ?? 0;
}

export function getLicenseDiscoveryRevision(db: D1Database | undefined, request?: Request): Promise<number> {
  if (!db) return Promise.resolve(-1);
  const pinned = request && requestLeases.get(request);
  if (pinned) return pinned.revision;
  const now = Date.now();
  let lease = leases.get(db);
  if (!lease || lease.expiresAt <= now) {
    const next = { expiresAt: now + LICENSE_REVISION_TTL_MS, revision: readLicenseDiscoveryRevision(db) };
    leases.set(db, next);
    void next.revision.catch(() => { if (leases.get(db) === next) leases.delete(db); });
    lease = next;
  }
  if (request) requestLeases.set(request, lease);
  return lease.revision;
}

export function discoveryCdnCacheControl(request: Request): string {
  const seconds = Math.floor(((requestLeases.get(request)?.expiresAt ?? 0) - Date.now()) / 1000);
  return seconds > 0 ? `public, s-maxage=${seconds}, must-revalidate` : 'no-store';
}

/** Invalidate snapshots atomically with withdrawing already-public grants. */
export function revokePublicDiscoveryStatements(
  db: D1Database, publicIdsSql: string, values: Array<string | number | null>
): D1PreparedStatement[] {
  return [
    db.prepare(`INSERT INTO license_discovery_state (id, revision) SELECT 1, 1 WHERE EXISTS (${publicIdsSql})
      ON CONFLICT(id) DO UPDATE SET revision = revision + 1`).bind(...values),
    db.prepare(`UPDATE category_public_stats SET license_reviewed = 0, license_sync_token = NULL
      WHERE category_slug IN (SELECT category_slug FROM skill_categories WHERE skill_id IN (${publicIdsSql}))
        AND (license_reviewed = 1 OR license_sync_token IS NOT NULL)`).bind(...values),
  ];
}

/** Execute immediately before the skill mutation in the same D1 batch. */
export function licenseChangeStatements(
  db: D1Database, skillId: string, nextStatus: string,
  expected?: { sql: string; values: Array<string | number | null> }
) {
  const discoverable = isDiscoverableLicenseStatus(nextStatus);
  const changed = `SELECT id FROM skills WHERE id = ? AND visibility = 'public'
    AND ${discoverable ? hiddenLicenseStatusSql() : discoverableLicenseStatusSql()} ${expected ? 'AND ' + expected.sql : ''}`;
  const values = [skillId, ...(expected?.values ?? [])];
  if (!discoverable) return revokePublicDiscoveryStatements(db, changed, values);
  return [db.prepare(`
    UPDATE category_public_stats SET license_reviewed = 0, license_sync_token = NULL
    WHERE category_slug IN (SELECT category_slug FROM skill_categories WHERE skill_id IN (${changed}))
      AND (license_reviewed = 1 OR license_sync_token IS NOT NULL)
  `).bind(...values), buildMarkSearchDocumentDirtyStatement(db, skillId, Date.now(), {
    sql: `id IN (${changed})`, values,
  })];
}
