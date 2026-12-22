import { revokePublicDiscoveryStatements } from '../../src/lib/server/cache/license-discovery';
import { GITHUB_REPO_FILTER } from '../../src/lib/server/skill/repo-metrics';
import { discoverableLicenseStatusSql, nextLicenseCheck, type LicenseAssessment } from '../../src/lib/server/skill/license';

export interface ObserveRootLicenseResult {
  withdrawn: number;
  applied: boolean;
}

/** One decision for an actual repository-wide restriction. The ordinary read path
 * only filters the indexed skill status. The hold guards concurrent writers. */
export async function observeRootLicense(
  db: D1Database, owner: string, repo: string, head: string, notice: LicenseAssessment | null, observedAt: number, removed?: string
): Promise<ObserveRootLicenseResult> {
  const key = (owner + '/' + repo).toLowerCase();
  const blocking = notice && notice.status === 'restricted';
  if (!blocking && !removed) {
    // Keep the timestamp after release so an older in-flight observation cannot
    // reinstate a hold. Releasing never grants any skill automatically.
    await db.prepare(`UPDATE github_license_blocks SET head = ?, blocked = 0, observed_at = ?
      WHERE repository = ? AND head <> ? AND observed_at < ?`).bind(head, observedAt, key, head, observedAt).run();
    return { withdrawn: 0, applied: false };
  }
  const previous = await db.prepare('SELECT head, blocked, observed_at FROM github_license_blocks WHERE repository = ?')
    .bind(key).first<{ head: string; blocked: number; observed_at: number }>();
  if (previous && (previous.observed_at > observedAt || (blocking && previous.blocked && previous.head === head))) {
    return { withdrawn: 0, applied: false };
  }
  const blocked = blocking ? 1 : 0;
  const decision: LicenseAssessment = blocking ? notice : { status: 'pending', label: null, source: 'removed:' + removed };
  // A restrictive root notice withdraws every currently discoverable skill in
  // the repository. Removing a root open-source grant only queues rows that
  // inherited it for individual recheck so their license label stays accurate.
  const applicable = blocking
    ? `${GITHUB_REPO_FILTER} AND ${discoverableLicenseStatusSql()}
      AND EXISTS (SELECT 1 FROM github_license_blocks WHERE repository = ? AND head = ? AND blocked = ?)`
    : `${GITHUB_REPO_FILTER} AND license_status = 'redistributable'
      AND EXISTS (SELECT 1 FROM github_license_blocks WHERE repository = ? AND head = ? AND blocked = ?)
      AND substr(license_source, instr(license_source, ':') + 1) = ? AND license_checked_head IS NOT ?`;
  const bindings = [owner, repo, key, head, blocked, ...(blocking ? [] : [removed!, head])];
  const publicRows = "SELECT id FROM skills INDEXED BY skills_github_repo_metrics_idx WHERE " + applicable + " AND visibility = 'public'";
  const results = await db.batch([
    db.prepare(`INSERT INTO github_license_blocks (repository, head, blocked, observed_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(repository) DO UPDATE SET head = excluded.head, blocked = excluded.blocked, observed_at = excluded.observed_at
      WHERE github_license_blocks.observed_at <= excluded.observed_at`).bind(key, head, blocked, observedAt),
    ...(blocking ? revokePublicDiscoveryStatements(db, publicRows, bindings) : []),
    db.prepare(`UPDATE skills INDEXED BY skills_github_repo_metrics_idx SET license_status = ?, license_label = ?, license_source = ?,
      license_checked_head = ?, license_checked_commit = commit_sha, license_checked_at = ?, license_next_check_at = ?
      WHERE ${applicable}`).bind(decision.status, decision.label, head + ':' + decision.source, head, observedAt,
        blocking ? nextLicenseCheck(decision, 'github', observedAt) : 1, ...bindings),
  ]);
  return { withdrawn: results.at(-1)!.meta.changes, applied: results[0]!.meta.changes > 0 };
}
