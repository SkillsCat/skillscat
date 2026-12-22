import { revokePublicDiscoveryStatements } from '../../src/lib/server/cache/license-discovery';
import { GITHUB_REPO_FILTER } from '../../src/lib/server/skill/repo-metrics';
import { checkPublicRepository } from './github-availability';

// Hide the entire repository in one transaction. Marked rows are the durable
// cleanup queue, so a timeout or a failed R2 deletion survives the next cron.
export async function markRepositoryUnavailable(db: D1Database, owner: string, name: string) {
  const key = `${owner}/${name}`.toLowerCase();
  const publicRows = `SELECT id FROM skills INDEXED BY skills_github_repo_metrics_idx WHERE ${GITHUB_REPO_FILTER}
    AND github_hidden_visibility IS NULL AND visibility = 'public' AND license_status NOT IN ('restricted', 'unavailable')`;
  const results = await db.batch([
    ...revokePublicDiscoveryStatements(db, publicRows, [owner, name]),
    // Remember historical private/unlisted choices even on rows indexed before OAuth linking.
    db.prepare(`INSERT OR IGNORE INTO github_visibility_preferences (github_owner_id, repository, skill_path, visibility)
      SELECT COALESCE(github_owner_id, 0), CASE WHEN github_owner_id IS NULL THEN ? ELSE lower(repo_name) END,
        COALESCE(skill_path, ''), visibility FROM skills WHERE ${GITHUB_REPO_FILTER}
        AND github_hidden_visibility IS NULL AND visibility IN ('private', 'unlisted')`).bind(key, owner, name),
    db.prepare(`INSERT OR IGNORE INTO github_index_exclusions(repository, reason)
      SELECT ?, 'upstream' WHERE EXISTS (SELECT 1 FROM skills WHERE ${GITHUB_REPO_FILTER})`)
      .bind(key, owner, name),
    db.prepare(`UPDATE skills SET github_hidden_visibility = visibility, visibility = 'private', license_next_check_at = NULL
      WHERE ${GITHUB_REPO_FILTER} AND github_hidden_visibility IS NULL`).bind(owner, name),
  ]);
  return results.at(-1)!.meta.changes;
}

// A token-scoped API 404 can also mean the token cannot see a public repo.
// Confirm only already indexed repositories, using anonymous HTML outside the REST budget.
export async function confirmMissingIndexedRepository(db: D1Database, owner: string, name: string, fetchImpl?: typeof fetch) {
  const indexed = await db.prepare(`SELECT 1 FROM skills WHERE ${GITHUB_REPO_FILTER}
    AND github_hidden_visibility IS NULL LIMIT 1`).bind(owner, name).first();
  if (indexed && await checkPublicRepository(owner, name, fetchImpl) === 'missing') {
    return markRepositoryUnavailable(db, owner, name);
  }
  return 0;
}

export async function getRepositoryExclusion(db: D1Database, owner: string, name: string) {
  return db.prepare('SELECT reason FROM github_index_exclusions WHERE repository = ?')
    .bind(`${owner}/${name}`.toLowerCase()).first<{ reason: string }>();
}

// Old bundles must finish draining before normal indexing can fetch a new copy.
export async function reopenPublicRepository(db: D1Database, owner: string, name: string) {
  if (await checkPublicRepository(owner, name) !== 'public') return false;
  const lifted = await db.prepare(`DELETE FROM github_index_exclusions WHERE repository = ? AND reason = 'upstream'
    AND NOT EXISTS (SELECT 1 FROM skills WHERE github_hidden_visibility IS NOT NULL
      AND repo_owner = ? COLLATE NOCASE AND repo_name = ? COLLATE NOCASE)`)
    .bind(`${owner}/${name}`.toLowerCase(), owner, name).run();
  return lifted.meta.changes > 0;
}

export function observeRepositoryAvailability(
  db: D1Database,
  fetchImpl?: typeof fetch,
  options?: { maxChecks?: number }
) {
  let remainingChecks = options?.maxChecks ?? Number.POSITIVE_INFINITY;
  return async ({ owner, name }: { owner: string; name: string }, reason: 'nonpublic' | 'not_found') => {
    if (reason === 'nonpublic') {
      await markRepositoryUnavailable(db, owner, name);
      return;
    }
    if (remainingChecks <= 0) return;
    remainingChecks -= 1;
    await confirmMissingIndexedRepository(db, owner, name, fetchImpl);
  };
}
