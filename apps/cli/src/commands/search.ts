import { CLI_USER_AGENT } from '../version';
import pc from 'picocolors';
import { getRegistryUrl } from '../utils/config/config';
import { getValidToken } from '../utils/auth/auth';
import { dataTable, error, hint, quoteShellArgument, spinner, warn } from '../utils/core/ui';
import { verboseRequest, verboseResponse, verboseConfig, isVerbose } from '../utils/core/verbose';
import { parseNetworkError, parseHttpError } from '../utils/core/errors';
import { fetchWithTimeout } from '../utils/core/fetch';
import { RegistryRequestError } from '../utils/api/registry';

interface SearchOptions {
  category?: string;
  limit?: string;
}

interface RegistrySkill {
  name: string;
  description: string;
  owner: string;
  repo: string;
  stars: number;
  categories: string[];
  platform: 'github' | 'gitlab';
  visibility?: 'public' | 'private' | 'unlisted';
  slug?: string;
}

interface SearchResult {
  skills: RegistrySkill[];
  total: number;
}

export async function search(query?: string, options: SearchOptions = {}): Promise<void> {
  const rawLimit = options.limit ?? '20';
  if (!/^\d+$/.test(rawLimit)) {
    error('Invalid limit. Use an integer from 1 to 50.');
    process.exit(1);
  }
  const limit = Number.parseInt(rawLimit, 10);
  if (limit < 1 || limit > 50) {
    error('Invalid limit. Use an integer from 1 to 50.');
    process.exit(1);
  }

  // Show verbose config info
  if (isVerbose()) {
    verboseConfig();
  }

  const searchSpinner = spinner(
    query ? `Searching for "${query}"` : 'Fetching trending skills'
  );

  let result: SearchResult;

  try {
    const params = new URLSearchParams();
    if (query) params.set('q', query);
    if (options.category) params.set('category', options.category);
    params.set('limit', String(limit));

    // Include private skills when authenticated
    const token = await getValidToken();
    const headers: Record<string, string> = { 'User-Agent': CLI_USER_AGENT };
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
      params.set('include_private', 'true');
    }

    const registryUrl = getRegistryUrl();
    const url = `${registryUrl}/search?${params}`;
    const startTime = Date.now();

    verboseRequest('GET', url, headers);

    const response = await fetchWithTimeout(url, { headers });

    verboseResponse(response.status, response.statusText, Date.now() - startTime);

    if (!response.ok) {
      if (response.status === 429) {
        searchSpinner.stop(false);
        const httpError = parseHttpError(429);
        warn(httpError.message);
        if (httpError.suggestion) {
          console.log(pc.dim(httpError.suggestion));
        }
        process.exit(1);
      }
      const httpError = parseHttpError(response.status, response.statusText);
      throw new RegistryRequestError(httpError.message, response.status);
    }

    result = await response.json() as SearchResult;
  } catch (err) {
    searchSpinner.stop(false);

    if (err instanceof RegistryRequestError) {
      error(err.message);
      process.exit(1);
    }

    // Check for network errors
    const networkError = parseNetworkError(err);
    if (networkError.message.includes('connect') || networkError.message.includes('resolve') || networkError.message.includes('network')) {
      error(networkError.message);
      if (networkError.suggestion) {
        console.error(pc.dim(networkError.suggestion));
      }
      hint('If you know the repository, inspect it directly:', 'npx skillscat info <owner>/<repo>');
      process.exit(1);
    }

    error(err instanceof Error ? err.message : 'Failed to search skills');
    process.exit(1);
  }

  searchSpinner.stop(true);

  if (result.skills.length === 0) {
    warn('No skills found.');
    if (query || options.category) hint('Try another search term or browse trending skills:', 'npx skillscat search');
    hint('Inspect a known repository:', 'npx skillscat info <owner>/<repo>');
    return;
  }

  const showRepository = result.skills.some((skill) => !skill.slug);
  const title = result.total > result.skills.length ? `Showing ${result.skills.length} of ${result.total} skills` : `Found ${result.skills.length} skill(s):`;
  dataTable(title, ['Skill', 'Slug', ...(showRepository ? ['Repository'] : []), 'Stars', 'Categories', 'Visibility', 'Description'],
    result.skills.map((skill) => [skill.name, skill.slug || '—', ...(showRepository ? [`${skill.owner}/${skill.repo}`] : []), String(skill.stars),
      skill.categories.length ? skill.categories.join(', ') : 'uncategorized',
      `${skill.visibility || 'public'}${skill.platform === 'gitlab' ? ' (GitLab)' : ''}`, skill.description || '(none)']));
  const firstSlug = result.skills.find((skill) => skill.slug)?.slug;
  if (firstSlug) hint('Install a skill:', `npx skillscat add ${quoteShellArgument(firstSlug)}`);
  hint('Inspect a repository first:', 'npx skillscat info <owner>/<repo>');
}
