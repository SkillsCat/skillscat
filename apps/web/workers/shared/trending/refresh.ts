import type { GitHubGraphQLRepoData, SkillRecord } from '../types';

const SKILL_REFRESH_SELECT_COLUMNS = `
  id, source_type, repo_owner, repo_name, commit_sha, license_status, license_label, license_checked_at, license_checked_head, license_next_check_at, stars, forks, star_snapshots, indexed_at, first_published_at, created_at, last_commit_at,
  tier, last_accessed_at, access_count_7d, access_count_30d, download_count_7d, download_count_30d, download_count_90d, updated_at, next_update_at`;

export function getSkillRefreshSelectColumns(): string {
  return SKILL_REFRESH_SELECT_COLUMNS;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

export function resolveRefreshRepoMetrics(
  skill: Pick<SkillRecord, 'id' | 'stars' | 'forks' | 'last_commit_at'>,
  ghData?: Pick<GitHubGraphQLRepoData, 'stargazerCount' | 'forkCount' | 'pushedAt'> | null
): { stars: number; forks: number; lastCommitAt: number | null } | null {
  const fallbackStars = isFiniteNumber(skill.stars) ? skill.stars : null;
  const fallbackForks = isFiniteNumber(skill.forks) ? skill.forks : null;

  const stars = ghData?.stargazerCount ?? fallbackStars;
  const forks = ghData?.forkCount ?? fallbackForks;

  if (stars === null || forks === null) {
    return null;
  }

  if (!ghData?.pushedAt) {
    return { stars, forks, lastCommitAt: skill.last_commit_at };
  }

  const pushedAt = new Date(ghData.pushedAt).getTime();
  return {
    stars,
    forks,
    lastCommitAt: Number.isFinite(pushedAt) ? pushedAt : skill.last_commit_at,
  };
}

const ROUTINE_LICENSE_RECHECK_COOLDOWN_MS = 24 * 60 * 60 * 1000;

/** The existing metrics request can surface a license-only push even when
 * SKILL.md and the repository counts have stayed the same. Debounce routine
 * code-commit rechecks to once per 24h when GitHub's detected SPDX ID has not
 * changed, while scheduling an immediate recheck on any SPDX change or removal. */
export function changedLicenseHead(
  skill: Pick<SkillRecord, 'repo_owner' | 'repo_name' | 'license_checked_head' | 'license_next_check_at' | 'license_status' | 'license_label' | 'license_checked_at'>,
  data?: Pick<GitHubGraphQLRepoData, 'nameWithOwner' | 'visibility' | 'defaultBranchRef' | 'licenseInfo'>, now = Date.now()
): string | undefined {
  const head = data?.defaultBranchRef?.target?.oid;
  if (data?.visibility !== 'PUBLIC' || data.nameWithOwner?.toLowerCase() !== (skill.repo_owner + '/' + skill.repo_name).toLowerCase()) return;
  if (!head || !skill.license_checked_head || skill.license_checked_head === head || (skill.license_next_check_at ?? 0) <= now) {
    return;
  }
  const spdxId = data.licenseInfo?.spdxId;
  const licenseMatches = Boolean(
    spdxId
    && spdxId !== 'NOASSERTION'
    && skill.license_status === 'redistributable'
    && skill.license_label
    && spdxId.toLowerCase() === skill.license_label.toLowerCase()
  );
  if (
    licenseMatches
    && typeof skill.license_checked_at === 'number'
    && now - skill.license_checked_at < ROUTINE_LICENSE_RECHECK_COOLDOWN_MS
  ) {
    return;
  }
  return head;
}

/**
 * Detect when a public GitHub repository's default branch HEAD has moved past
 * the commit SHA indexed for this skill, so trending can enqueue an upstream
 * content refresh without making any extra GitHub API calls.
 */
export function changedContentHead(
  skill: Pick<SkillRecord, 'source_type' | 'repo_owner' | 'repo_name' | 'commit_sha' | 'license_status'>,
  data?: Pick<GitHubGraphQLRepoData, 'nameWithOwner' | 'visibility' | 'defaultBranchRef'>
): string | undefined {
  if (skill.source_type && skill.source_type !== 'github') return;
  if (skill.license_status === 'restricted' || skill.license_status === 'unavailable') return;
  const head = data?.defaultBranchRef?.target?.oid;
  if (!head || !skill.commit_sha || skill.commit_sha === head) return;
  if (data?.visibility !== 'PUBLIC') return;
  if (data.nameWithOwner?.toLowerCase() !== `${skill.repo_owner}/${skill.repo_name}`.toLowerCase()) return;
  return head;
}
