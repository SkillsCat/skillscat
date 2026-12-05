import type { GitHubRequestOptions, GitHubRateLimitWritePolicy } from './request';
import { recordRateLimitFromHeaders, type GitHubRateLimitBucket } from './rate-limit-kv';
import {
  orderGitHubTokenCandidates,
  recordLocalTokenRateLimit,
  resolveGitHubTokenCandidates,
} from './token-pool';

export const DEFAULT_API_VERSION = '2022-11-28';
export const DEFAULT_USER_AGENT = 'SkillsCat/1.0';
export const DEFAULT_MAX_RETRIES = 3;
export const DEFAULT_MAX_DELAY_MS = 30_000;
export const DEFAULT_RETRYABLE_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

export interface RawGitHubRequestOptions extends GitHubRequestOptions {
  retryRateLimit?: boolean;
  /** Optional detector for body-level rate limits (e.g. GraphQL HTTP 200 RATE_LIMITED). */
  isRateLimitedResponse?: (response: Response) => boolean | Promise<boolean>;
}

export interface GitHubResponseMetadata {
  tokenId?: string;
  tokenIds?: string[];
}

const responseMetadata = new WeakMap<Response, GitHubResponseMetadata>();

export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export function parseRetryAfterMs(headers: Headers): number | null {
  const retryAfter = headers.get('retry-after');
  if (retryAfter) {
    const asSeconds = Number(retryAfter);
    if (Number.isFinite(asSeconds) && asSeconds >= 0) {
      return asSeconds * 1000;
    }

    const asDate = Date.parse(retryAfter);
    if (!Number.isNaN(asDate)) {
      return Math.max(0, asDate - Date.now());
    }
  }

  const reset = headers.get('x-ratelimit-reset');
  if (reset) {
    const epochSeconds = Number(reset);
    if (Number.isFinite(epochSeconds) && epochSeconds > 0) {
      return Math.max(0, epochSeconds * 1000 - Date.now());
    }
  }

  return null;
}

export function parseRetryAfterSeconds(headers: Headers): number | null {
  const ms = parseRetryAfterMs(headers);
  return ms === null ? null : Math.max(0, Math.ceil(ms / 1000));
}

export function isGitHubRateLimitResponse(response: Response): boolean {
  if (response.status === 429) return true;
  if (response.status !== 403) return false;

  const remaining = response.headers.get('x-ratelimit-remaining');
  if (remaining === '0') return true;

  return response.headers.has('retry-after');
}

function getBackoffDelayMs(attempt: number, maxDelayMs: number): number {
  const exponential = Math.min(maxDelayMs, 500 * (2 ** attempt));
  const jitter = Math.floor(Math.random() * 250);
  return Math.min(maxDelayMs, exponential + jitter);
}

function shouldRetryResponse(
  response: Response,
  retryableStatuses: Set<number>,
  retryRateLimit: boolean
): boolean {
  if (isGitHubRateLimitResponse(response)) {
    return retryRateLimit;
  }

  return retryableStatuses.has(response.status);
}

export function getUrlHost(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

export function isGitHubDomain(host: string | null): boolean {
  if (!host) return false;
  return host === 'github.com'
    || host.endsWith('.github.com')
    || host === 'githubusercontent.com'
    || host.endsWith('.githubusercontent.com');
}

export function isGitHubApiHost(host: string | null): boolean {
  return host === 'api.github.com';
}

export function buildGitHubRequestHeaders(
  url: string,
  options: {
    token?: string;
    headers?: HeadersInit;
    apiVersion?: string;
    userAgent?: string;
  }
): Headers {
  const host = getUrlHost(url);
  const githubDomain = isGitHubDomain(host);
  const isApiHost = isGitHubApiHost(host);

  const headers = new Headers(options.headers ?? {});
  if (!headers.has('Accept')) headers.set('Accept', 'application/vnd.github+json');
  if (isApiHost && (options.apiVersion ?? DEFAULT_API_VERSION) && !headers.has('X-GitHub-Api-Version')) {
    headers.set('X-GitHub-Api-Version', options.apiVersion ?? DEFAULT_API_VERSION);
  }
  if (!headers.has('User-Agent')) headers.set('User-Agent', options.userAgent ?? DEFAULT_USER_AGENT);
  if (githubDomain && options.token && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${options.token}`);
  }

  return headers;
}

export function setGitHubResponseMetadata(response: Response, metadata: GitHubResponseMetadata): void {
  responseMetadata.set(response, metadata);
}

export function getGitHubResponseMetadata(response: Response): GitHubResponseMetadata | undefined {
  return responseMetadata.get(response);
}

export function getGitHubRateLimitBucket(url: string): GitHubRateLimitBucket | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }

  if (!isGitHubApiHost(parsed.hostname.toLowerCase())) {
    return null;
  }

  if (parsed.pathname === '/graphql') return 'graphql';
  if (parsed.pathname === '/search/code') return 'search';
  if (parsed.pathname.startsWith('/search/')) return 'repo_search';
  return 'rest';
}

function shouldWriteRateLimitSnapshot(
  writePolicy: GitHubRateLimitWritePolicy | undefined,
  isRateLimitedResponse: boolean
): boolean {
  const policy = writePolicy ?? 'always';
  if (policy === 'off') return false;
  if (policy === 'rate_limit_only') return isRateLimitedResponse;
  return true;
}

/**
 * Low-level GitHub request with retries and header injection only.
 * No cache / fallback logic here.
 */
export async function rawGitHubRequest(
  url: string,
  options: RawGitHubRequestOptions = {}
): Promise<Response> {
  const {
    token,
    fetch: fetchImpl = fetch,
    headers: extraHeaders,
    apiVersion = DEFAULT_API_VERSION,
    userAgent = DEFAULT_USER_AGENT,
    maxRetries = DEFAULT_MAX_RETRIES,
    retryableStatuses,
    maxDelayMs = DEFAULT_MAX_DELAY_MS,
    retryRateLimit = true,
    isRateLimitedResponse: detectRateLimit = isGitHubRateLimitResponse,
    cache: _cache,
    graphqlFallback: _graphqlFallback,
    endpointId,
    cacheTtlSeconds: _cacheTtlSeconds,
    viewerScoped: _viewerScoped,
    publicCatalog: _publicCatalog,
    rateLimitKV,
    rateLimitWritePolicy,
    rateLimitKeyPrefix,
    ...requestInit
  } = options;

  const statuses = new Set(retryableStatuses ?? Array.from(DEFAULT_RETRYABLE_STATUSES));

  const rateLimitBucket = getGitHubRateLimitBucket(url);
  const tokenCandidates = await resolveGitHubTokenCandidates(token);
  const orderedCandidates = rateLimitBucket
    ? await orderGitHubTokenCandidates(tokenCandidates, {
      bucket: rateLimitBucket,
      kv: rateLimitKV,
      keyPrefix: rateLimitKeyPrefix,
    })
    : tokenCandidates;
  const poolTokenIds = tokenCandidates.map((candidate) => candidate.id);

  const requestWithCandidate = async (
    activeToken?: string,
    allowRateLimitRetry: boolean = retryRateLimit
  ): Promise<Response> => {
    let lastError: unknown;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const headers = buildGitHubRequestHeaders(url, {
        token: activeToken,
        headers: extraHeaders,
        apiVersion,
        userAgent,
      });

      try {
        const response = await fetchImpl(url, {
          ...requestInit,
          headers,
        });

        if (attempt < maxRetries && shouldRetryResponse(response, statuses, allowRateLimitRetry)) {
          const retryAfterMs = parseRetryAfterMs(response.headers);
          const delayMs = Math.min(
            maxDelayMs,
            retryAfterMs ?? getBackoffDelayMs(attempt, maxDelayMs)
          );
          await sleep(delayMs);
          continue;
        }

        return response;
      } catch (err) {
        lastError = err;
        if (attempt >= maxRetries) throw err;
        const delayMs = getBackoffDelayMs(attempt, maxDelayMs);
        await sleep(delayMs);
      }
    }

    if (lastError instanceof Error) throw lastError;
    throw new Error('GitHub request failed');
  };

  if (orderedCandidates.length === 0) {
    return requestWithCandidate(undefined, retryRateLimit);
  }

  let lastRateLimitedResponse: Response | null = null;

  for (let index = 0; index < orderedCandidates.length; index++) {
    const candidate = orderedCandidates[index];
    const response = await requestWithCandidate(
      candidate.value,
      retryRateLimit && orderedCandidates.length <= 1
    );

    setGitHubResponseMetadata(response, {
      tokenId: candidate.id,
      tokenIds: poolTokenIds,
    });

    const rateLimited = await detectRateLimit(response);
    if (rateLimitBucket) {
      recordLocalTokenRateLimit(rateLimitKV, rateLimitBucket, candidate.id, response.headers, {
        forceExhausted: rateLimited,
      });
    }

    const shouldRotateToNextToken = rateLimitBucket
      && orderedCandidates.length > 1
      && rateLimited
      && index < orderedCandidates.length - 1;

    if (shouldRotateToNextToken) {
      if (lastRateLimitedResponse) {
        await lastRateLimitedResponse.body?.cancel().catch(() => undefined);
      }
      lastRateLimitedResponse = response;

      if (rateLimitKV && shouldWriteRateLimitSnapshot(rateLimitWritePolicy, true)) {
        const headersToRecord = new Headers(response.headers);
        const primaryRemaining = headersToRecord.get('x-ratelimit-remaining');
        if (!primaryRemaining || primaryRemaining !== '0') {
          const retrySec = parseRetryAfterSeconds(response.headers) ?? 60;
          const secondaryResetSec = Math.floor(Date.now() / 1000) + retrySec;
          const existingResetSec = Number(headersToRecord.get('x-ratelimit-reset'));
          headersToRecord.set('x-ratelimit-remaining', '0');
          if (!headersToRecord.has('x-ratelimit-limit')) headersToRecord.set('x-ratelimit-limit', '5000');
          if (!headersToRecord.has('x-ratelimit-used')) headersToRecord.set('x-ratelimit-used', headersToRecord.get('x-ratelimit-limit') || '5000');
          headersToRecord.set(
            'x-ratelimit-reset',
            String(Number.isFinite(existingResetSec) && existingResetSec > 0
              ? Math.min(Math.floor(existingResetSec), secondaryResetSec)
              : secondaryResetSec)
          );
        }
        await recordRateLimitFromHeaders(headersToRecord, rateLimitBucket, {
          kv: rateLimitKV,
          keyPrefix: rateLimitKeyPrefix,
          endpointId,
          tokenId: candidate.id,
        });
      }

      continue;
    }

    if (lastRateLimitedResponse) {
      await lastRateLimitedResponse.body?.cancel().catch(() => undefined);
    }

    return response;
  }

  if (lastRateLimitedResponse) {
    return lastRateLimitedResponse;
  }

  throw new Error('GitHub request failed');
}
