// When indexing, evaluate both preferences in the same write as the new listing.
// The owner ID is immutable; repository names are case insensitive and paths are not.
export const GITHUB_INDEX_VISIBILITY_SQL = `COALESCE(
  (SELECT visibility FROM github_visibility_preferences WHERE github_owner_id = ? AND repository = lower(?) AND skill_path = ?),
  (SELECT visibility FROM github_visibility_preferences WHERE github_owner_id = 0 AND repository = lower(?) AND skill_path = ?),
  (SELECT visibility FROM github_visibility_preferences WHERE github_owner_id = ? AND repository = '' AND skill_path = ''),
  'public'
)`;

export function githubVisibilityBindings(ownerId: number, login: string, repository: string, path: string) {
  return [ownerId, repository, path, `${login}/${repository}`, path, ownerId] as const;
}

export const ACTIVE_GITHUB_SOURCE_SQL = `github_hidden_visibility IS NULL AND (
  source_type != 'github' OR NOT EXISTS (
    SELECT 1 FROM github_index_exclusions WHERE repository = lower(skills.repo_owner || '/' || skills.repo_name)
  )
)`;

// Archived rows must go through restoration first so their monthly snapshot
// and its recorded content hash stay in sync.
export const LINKED_PUBLIC_GITHUB_SKILL_SQL = `source_type = 'github'
  AND visibility = 'public' AND github_hidden_visibility IS NULL AND tier <> 'archived'
  AND (owner_id IS NOT NULL OR org_id IS NOT NULL)`;

// The calling update has already verified write access. Only persist the choice
// for a source owned by the linked GitHub identity, including pre-migration rows.
export function saveSkillVisibilityPreference(db: D1Database, skillId: string) {
  return db.prepare(`
    INSERT INTO github_visibility_preferences (github_owner_id, repository, skill_path, visibility)
    SELECT COALESCE(s.github_owner_id, o.github_org_id, CAST(a.account_id AS INTEGER)),
      lower(s.repo_name), COALESCE(s.skill_path, ''), s.visibility
    FROM skills s
    LEFT JOIN organizations o ON o.id = s.org_id AND o.verified_at IS NOT NULL
    LEFT JOIN account a ON a.user_id = s.owner_id AND s.org_id IS NULL AND a.provider_id = 'github'
    WHERE s.id = ? AND s.source_type = 'github' AND s.github_hidden_visibility IS NULL AND s.repo_name IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM github_index_exclusions WHERE repository = lower(s.repo_owner || '/' || s.repo_name))
      AND COALESCE(s.github_owner_id, o.github_org_id, CAST(a.account_id AS INTEGER)) > 0
    ON CONFLICT(github_owner_id, repository, skill_path) DO UPDATE SET visibility = excluded.visibility
  `).bind(skillId);
}
