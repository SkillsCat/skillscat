// Applies a reviewed rights decision using the existing D1 binding. No public API.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const [decision, repository, target, ...rest] = process.argv.slice(2);
if (!['exclude', 'lift'].includes(decision) || !/^([a-z0-9-]{1,39})\/([a-z0-9_.-]{1,100})$/i.test(repository ?? '') ||
  !['--local', '--remote'].includes(target) || rest.length) {
  console.error('Usage: node scripts/restrict-github-repo.mjs <exclude|lift> <owner/repo> <--local|--remote>');
  process.exit(2);
}
const [owner, repo] = repository.toLowerCase().split('/');
if (repo === '.' || repo === '..') process.exit(2);

// Submit the exclusion, discovery invalidation, saved preferences and catalog updates together. All are idempotent.
const publicFilter = `source_type='github' AND repo_owner='${owner}' COLLATE NOCASE AND repo_name='${repo}' COLLATE NOCASE AND github_hidden_visibility IS NULL AND visibility='public' AND license_status NOT IN ('restricted','unavailable')`;
const statements = decision === 'exclude' ? [
  `INSERT INTO license_discovery_state (id, revision) SELECT 1, 1 WHERE EXISTS (SELECT 1 FROM skills WHERE ${publicFilter})
   ON CONFLICT(id) DO UPDATE SET revision = revision + 1`,
  `UPDATE category_public_stats SET license_reviewed = 0, license_sync_token = NULL
   WHERE category_slug IN (SELECT category_slug FROM skill_categories WHERE skill_id IN (SELECT id FROM skills WHERE ${publicFilter}))
     AND (license_reviewed = 1 OR license_sync_token IS NOT NULL)`,
  `INSERT INTO github_index_exclusions(repository, reason) VALUES ('${owner}/${repo}', 'reviewed')
   ON CONFLICT(repository) DO UPDATE SET reason='reviewed'`,
  `INSERT OR IGNORE INTO github_visibility_preferences(github_owner_id,repository,skill_path,visibility)
   SELECT COALESCE(github_owner_id,0), CASE WHEN github_owner_id IS NULL THEN '${owner}/${repo}' ELSE lower(repo_name) END,
     COALESCE(skill_path,''), visibility FROM skills
   WHERE source_type='github' AND repo_owner='${owner}' COLLATE NOCASE AND repo_name='${repo}' COLLATE NOCASE
     AND github_hidden_visibility IS NULL AND visibility IN ('private','unlisted')`,
  `UPDATE skills SET github_hidden_visibility=visibility, visibility='private'
   WHERE source_type='github' AND repo_owner='${owner}' COLLATE NOCASE AND repo_name='${repo}' COLLATE NOCASE
     AND github_hidden_visibility IS NULL`,
] : [`UPDATE github_index_exclusions SET reason='upstream' WHERE repository='${owner}/${repo}' AND reason='reviewed'`];
const result = spawnSync('pnpm', ['exec', 'wrangler', 'd1', 'execute', 'DB', '-c', 'wrangler.preview.toml',
  target, ...(target === '--remote' ? ['--env', 'production'] : []), '--command', statements.join(';\n')], {
  cwd: fileURLToPath(new URL('../apps/web/', import.meta.url)), stdio: 'inherit',
});
process.exitCode = result.status ?? 1;
