import {
  githubRequest,
  type GitHubRateLimitWritePolicy,
} from '../../../src/lib/server/github-client/request';

const GITHUB_API_BASE = 'https://api.github.com';

export interface GitHubFetchOptions {
  fetch?: typeof fetch;
  cache?: 'off' | 'auto';
  graphqlFallback?: 'off' | 'auto';
  token?: string | string[];
  apiVersion?: string;
  userAgent?: string;
  method?: string;
  headers?: HeadersInit;
  body?: BodyInit | null;
  maxRetries?: number;
  notFoundAsNull?: boolean;
  rateLimitKV?: KVNamespace;
  rateLimitWritePolicy?: GitHubRateLimitWritePolicy;
  rateLimitKeyPrefix?: string;
}

export async function githubFetch<T>(
  url: string,
  options: GitHubFetchOptions = {}
): Promise<T | null> {
  const {
    token,
    apiVersion = '2022-11-28',
    userAgent = 'SkillsCat-Worker/1.0',
    method,
    headers,
    body,
    maxRetries,
    notFoundAsNull = true,
    rateLimitKV,
    rateLimitWritePolicy,
    rateLimitKeyPrefix,
  } = options;

  const response = await githubRequest(url, {
    fetch: options.fetch,
    cache: options.cache,
    graphqlFallback: options.graphqlFallback,
    token,
    apiVersion,
    userAgent,
    method,
    headers,
    body,
    maxRetries,
    rateLimitKV,
    rateLimitWritePolicy,
    rateLimitKeyPrefix,
  });

  if (response.status === 404 && notFoundAsNull) {
    return null;
  }

  if (!response.ok) {
    throw new Error(`GitHub API error: ${response.status} ${response.statusText}`);
  }

  return response.json();
}

export function getRepoApiUrl(owner: string, name: string): string {
  return `${GITHUB_API_BASE}/repos/${owner}/${name}`;
}

export function getContentsApiUrl(owner: string, name: string, path: string): string {
  return `${GITHUB_API_BASE}/repos/${owner}/${name}/contents/${path}`;
}
