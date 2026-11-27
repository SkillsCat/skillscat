// GitHub owner and repository names are case-insensitive. The partial covering
// index also excludes uploads that happen to have matching repository fields.
function repoFilter(ownerParam: string, nameParam: string) {
  return `source_type = 'github'
    AND repo_owner = ${ownerParam} COLLATE NOCASE AND repo_name = ${nameParam} COLLATE NOCASE`;
}
export const GITHUB_REPO_FILTER = repoFilter('?', '?');

// Inserts and conversions inherit both values in their own write statement.
// A long-running indexing task may have fetched GitHub before another Worker.
export const CURRENT_REPO_METRICS_CTE = `repo_metrics AS MATERIALIZED (
  SELECT stars, forks FROM skills WHERE ${GITHUB_REPO_FILTER} LIMIT 1
)`;

export function prepareGithubRepoMetricSync(
  db: D1Database, owner: string, name: string, stars: number, forks?: number
): D1PreparedStatement {
  const ids = `SELECT rowid FROM skills WHERE ${repoFilter('?1', '?2')} AND`;
  // Separate scalar ranges let SQLite seek past all equal values. Tuple
  // comparisons walk every equal-star entry in large repositories on D1.
  const changedStars = `${ids} stars < ?3 UNION ALL ${ids} stars > ?3 UNION ALL ${ids} stars IS NULL`;
  if (forks === undefined) {
    return db.prepare(`UPDATE skills SET stars = ?3 WHERE rowid IN (${changedStars})`).bind(owner, name, stars);
  }
  const equalStars = `${ids} stars = ?3 AND`;
  // Two three-term CTEs stay within workerd's five-term compound SELECT limit.
  return db.prepare(`
    WITH changed_stars(id) AS (${changedStars}), changed_forks(id) AS (
      ${equalStars} forks < ?4 UNION ALL ${equalStars} forks > ?4 UNION ALL ${equalStars} forks IS NULL
    )
    UPDATE skills SET stars = ?3, forks = ?4
    WHERE rowid IN (SELECT id FROM changed_stars UNION ALL SELECT id FROM changed_forks)
  `).bind(owner, name, stars, forks);
}
