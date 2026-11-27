import { GITHUB_REPO_FILTER } from '../../../src/lib/server/skill/repo-metrics';

type Repo = { owner: string; name: string };
type RepoRow = Repo & { stars: number | null; forks: number | null };
const PAGE_SIZE = 128;
const REPAIR_LIMIT = 8;

// Walk the covering index in repository order. A page may end inside a large
// repository: comparing its two indexed endpoints lets us skip the entire repo.
export async function findDivergentGithubRepos(db: D1Database, after: Repo | null) {
  const columns = `repo_owner COLLATE NOCASE AS owner, repo_name COLLATE NOCASE AS name, stars, forks`;
  const rows = await db.prepare(`
    SELECT ${columns} FROM skills
    WHERE source_type = 'github' AND repo_owner = ? COLLATE NOCASE AND repo_name > ? COLLATE NOCASE
    UNION ALL
    SELECT ${columns} FROM skills
    WHERE source_type = 'github' AND repo_owner > ? COLLATE NOCASE AND repo_name > '' COLLATE NOCASE
    ORDER BY owner, name, stars, forks LIMIT ?
  `).bind(after?.owner ?? '', after?.name ?? '', after?.owner ?? '', PAGE_SIZE).all<RepoRow>();
  const groups: Array<{ key: string; first: RepoRow; last: RepoRow }> = [];
  for (const row of rows.results) {
    const key = `${row.owner.toLowerCase()}/${row.name.toLowerCase()}`;
    const group = groups.at(-1);
    if (group?.key === key) group.last = row;
    else groups.push({ key, first: row, last: row });
  }
  const tail = groups.at(-1);
  if (tail && rows.results.length === PAGE_SIZE) {
    const last = await db.prepare(`
      SELECT stars, forks FROM skills WHERE ${GITHUB_REPO_FILTER}
      ORDER BY stars DESC, forks DESC LIMIT 1
    `).bind(tail.first.owner, tail.first.name).first<Pick<RepoRow, 'stars' | 'forks'>>();
    if (last) tail.last = { ...tail.first, ...last };
  }
  const repos: Repo[] = [];
  let cursor: Repo | null = null;
  for (const { first, last } of groups) {
    cursor = { owner: first.owner, name: first.name };
    if (first.stars !== last.stars || first.forks !== last.forks) repos.push(cursor);
    if (repos.length === REPAIR_LIMIT) return { repos, cursor };
  }
  return { repos, cursor: rows.results.length === PAGE_SIZE ? cursor : null };
}
