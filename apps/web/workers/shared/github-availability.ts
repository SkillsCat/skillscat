export type RepositoryAvailability = 'public' | 'missing' | 'unknown';

export type PublicRepositoryInspection =
  | { status: 'public' }
  | { status: 'missing' }
  | { status: 'redirected'; owner: string; repo: string }
  | { status: 'unknown' };

const VALID_OWNER_PATTERN = /^[a-z0-9-]+$/i;
const VALID_REPO_PATTERN = /^[a-z0-9_.-]+$/i;

function isValidGithubRepoIdentity(owner: string, repo: string): boolean {
  return VALID_OWNER_PATTERN.test(owner) && VALID_REPO_PATTERN.test(repo) && repo !== '.' && repo !== '..';
}

function parseGithubRepoRedirectLocation(location: string | null): { owner: string; repo: string } | null {
  if (!location) return null;
  try {
    const parsed = new URL(location, 'https://github.com');
    if (parsed.origin !== 'https://github.com') return null;
    const segments = parsed.pathname.replace(/^\/+|\/+$/g, '').split('/');
    if (segments.length !== 2) return null;
    const [owner, repo] = segments;
    return owner && repo && isValidGithubRepoIdentity(owner, repo) ? { owner, repo } : null;
  } catch {
    return null;
  }
}

export async function inspectPublicRepository(
  owner: string,
  repo: string,
  fetchImpl: typeof fetch = fetch
): Promise<PublicRepositoryInspection> {
  if (!isValidGithubRepoIdentity(owner, repo)) {
    return { status: 'unknown' };
  }
  try {
    const response = await fetchImpl(`https://github.com/${owner}/${repo}`, {
      method: 'HEAD',
      redirect: 'manual',
      cache: 'no-store',
      headers: { 'User-Agent': 'SkillsCat source visibility', Accept: 'text/html' },
      signal: AbortSignal.timeout(5000),
    });
    if (response.status === 404 || response.status === 410 || response.status === 451) {
      return { status: 'missing' };
    }
    if (response.status === 301 || response.status === 302 || response.status === 307 || response.status === 308) {
      const target = parseGithubRepoRedirectLocation(response.headers.get('location'));
      if (target && (target.owner.toLowerCase() !== owner.toLowerCase() || target.repo.toLowerCase() !== repo.toLowerCase())) {
        return { status: 'redirected', owner: target.owner, repo: target.repo };
      }
      return { status: 'unknown' };
    }
    return response.status === 200 && response.headers.get('content-type')?.includes('text/html')
      ? { status: 'public' }
      : { status: 'unknown' };
  } catch {
    return { status: 'unknown' };
  }
}

// Anonymous GitHub HTML avoids API-token visibility and REST quota. Redirects
// (including renamed repositories) require reindexing the canonical source.
export async function checkPublicRepository(owner: string, repo: string, fetchImpl: typeof fetch = fetch): Promise<RepositoryAvailability> {
  const result = await inspectPublicRepository(owner, repo, fetchImpl);
  return result.status === 'redirected' ? 'unknown' : result.status;
}
