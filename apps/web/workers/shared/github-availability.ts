export type RepositoryAvailability = 'public' | 'missing' | 'unknown';

// Anonymous GitHub HTML avoids API-token visibility and REST quota. Redirects
// (including renamed repositories) require reindexing the canonical source.
export async function checkPublicRepository(owner: string, repo: string, fetchImpl: typeof fetch = fetch): Promise<RepositoryAvailability> {
  if (!/^[a-z0-9-]+$/i.test(owner) || !/^[a-z0-9_.-]+$/i.test(repo) || repo === '.' || repo === '..') {
    return 'unknown';
  }
  try {
    const response = await fetchImpl(`https://github.com/${owner}/${repo}`, {
      method: 'HEAD',
      redirect: 'manual',
      cache: 'no-store',
      headers: { 'User-Agent': 'SkillsCat source visibility', Accept: 'text/html' },
      signal: AbortSignal.timeout(5000),
    });
    if (response.status === 404 || response.status === 410 || response.status === 451) return 'missing';
    return response.status === 200 && response.headers.get('content-type')?.includes('text/html')
      ? 'public' : 'unknown';
  } catch {
    return 'unknown';
  }
}
