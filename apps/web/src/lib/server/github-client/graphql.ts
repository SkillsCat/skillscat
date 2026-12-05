import {
  DEFAULT_API_VERSION,
  DEFAULT_USER_AGENT,
  getGitHubResponseMetadata,
  isGitHubRateLimitResponse,
  parseRetryAfterSeconds,
  rawGitHubRequest,
} from './core';
import { recordRateLimitFromHeaders } from './rate-limit-kv';
import type { GitHubRateLimitWritePolicy } from './request';

export const GITHUB_GRAPHQL_URL = 'https://api.github.com/graphql';

export interface GraphQLErrorItem {
  message?: string;
  type?: string;
  path?: Array<string | number>;
  extensions?: {
    code?: string;
    type?: string;
    [key: string]: unknown;
  };
}

interface GraphQLResponseEnvelope<TData> {
  data?: TData;
  errors?: GraphQLErrorItem[];
}

export class GitHubRateLimitError extends Error {
  readonly status: number;
  readonly retryAfterSeconds: number | null;
  readonly source: 'rest' | 'graphql';

  constructor(message: string, opts: { status: number; source: 'rest' | 'graphql'; retryAfterSeconds?: number | null }) {
    super(message);
    this.name = 'GitHubRateLimitError';
    this.status = opts.status;
    this.source = opts.source;
    this.retryAfterSeconds = opts.retryAfterSeconds ?? null;
  }
}

export class GitHubGraphqlError extends Error {
  readonly status: number;
  readonly errors: GraphQLErrorItem[];

  constructor(message: string, opts?: { status?: number; errors?: GraphQLErrorItem[] }) {
    super(message);
    this.name = 'GitHubGraphqlError';
    this.status = opts?.status ?? 500;
    this.errors = opts?.errors ?? [];
  }
}

export interface GitHubGraphqlRequestOptions {
  fetch?: typeof fetch;
  token?: string | string[];
  userAgent?: string;
  apiVersion?: string;
  headers?: HeadersInit;
  maxRetries?: number;
  maxDelayMs?: number;
  rateLimitKV?: KVNamespace;
  rateLimitWritePolicy?: GitHubRateLimitWritePolicy;
  rateLimitKeyPrefix?: string;
  endpointId?: string;
  allowPartialData?: boolean;
}

function shouldWriteGraphqlRateLimitSnapshot(
  writePolicy: GitHubRateLimitWritePolicy | undefined,
  response: Response,
  envelope: GraphQLResponseEnvelope<unknown> | null
): boolean {
  const policy = writePolicy ?? 'always';
  if (policy === 'off') return false;
  if (policy === 'always') return true;
  return isGitHubRateLimitResponse(response) || (envelope ? envelopeLooksRateLimited(envelope) : false);
}

function graphQLErrorLooksRateLimited(error: GraphQLErrorItem): boolean {
  const message = (error.message || '').toLowerCase();
  const type = (error.type || error.extensions?.type || error.extensions?.code || '').toLowerCase();
  return message.includes('rate limit')
    || message.includes('abuse')
    || type.includes('rate_limit')
    || type.includes('abuse');
}

export function graphQLErrorLooksNotFound(error: GraphQLErrorItem): boolean {
  const message = (error.message || '').toLowerCase();
  const type = (error.type || error.extensions?.type || error.extensions?.code || '').toLowerCase();

  return type === 'not_found'
    || type === 'not found'
    || message.includes('could not resolve to ');
}

function envelopeLooksRateLimited<TData>(envelope: GraphQLResponseEnvelope<TData>): boolean {
  return (envelope.errors || []).some(graphQLErrorLooksRateLimited);
}

export async function githubGraphqlRequest<TData, TVariables = Record<string, unknown>>(
  query: string,
  variables?: TVariables,
  options: GitHubGraphqlRequestOptions = {}
): Promise<{ data: TData; response: Response; errors: GraphQLErrorItem[] }> {
  const response = await rawGitHubRequest(GITHUB_GRAPHQL_URL, {
    fetch: options.fetch,
    method: 'POST',
    token: options.token,
    userAgent: options.userAgent ?? DEFAULT_USER_AGENT,
    apiVersion: options.apiVersion ?? DEFAULT_API_VERSION,
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
    body: JSON.stringify({ query, variables }),
    maxRetries: options.maxRetries ?? 0,
    maxDelayMs: options.maxDelayMs,
    retryRateLimit: false,
    isRateLimitedResponse: async (res) => {
      if (isGitHubRateLimitResponse(res)) return true;
      const contentType = (res.headers.get('content-type') || '').toLowerCase();
      if (!contentType.includes('application/json')) return false;
      try {
        const body = await res.clone().json() as GraphQLResponseEnvelope<unknown>;
        return envelopeLooksRateLimited(body);
      } catch {
        return false;
      }
    },
    cache: 'off',
    graphqlFallback: 'off',
    endpointId: options.endpointId ?? 'graphql',
    rateLimitKV: options.rateLimitKV,
    rateLimitWritePolicy: options.rateLimitWritePolicy,
    rateLimitKeyPrefix: options.rateLimitKeyPrefix,
  });

  const metadata = getGitHubResponseMetadata(response);

  let envelope: GraphQLResponseEnvelope<TData> | null = null;
  const isJson = (response.headers.get('content-type') || '').toLowerCase().includes('application/json');
  if (isJson) {
    try {
      envelope = await response.clone().json() as GraphQLResponseEnvelope<TData>;
    } catch {
      envelope = null;
    }
  }

  if (shouldWriteGraphqlRateLimitSnapshot(options.rateLimitWritePolicy, response, envelope)) {
    const rateLimitedBody = envelope ? envelopeLooksRateLimited(envelope) : false;
    const headersToRecord = rateLimitedBody ? new Headers(response.headers) : response.headers;
    if (rateLimitedBody) {
      const primaryRemaining = headersToRecord.get('x-ratelimit-remaining');
      const retrySec = parseRetryAfterSeconds(response.headers) ?? 60;
      const secondaryResetSec = Math.floor(Date.now() / 1000) + retrySec;
      const existingResetSec = Number(headersToRecord.get('x-ratelimit-reset'));
      headersToRecord.set('x-ratelimit-remaining', '0');
      if (!headersToRecord.has('x-ratelimit-limit')) headersToRecord.set('x-ratelimit-limit', '5000');
      if (!headersToRecord.has('x-ratelimit-used')) headersToRecord.set('x-ratelimit-used', headersToRecord.get('x-ratelimit-limit') || '5000');
      if (primaryRemaining !== '0') {
        headersToRecord.set(
          'x-ratelimit-reset',
          String(Number.isFinite(existingResetSec) && existingResetSec > 0
            ? Math.min(Math.floor(existingResetSec), secondaryResetSec)
            : secondaryResetSec)
        );
      } else if (!headersToRecord.has('x-ratelimit-reset')) {
        headersToRecord.set('x-ratelimit-reset', String(secondaryResetSec));
      }
    }
    await recordRateLimitFromHeaders(headersToRecord, 'graphql', {
      kv: options.rateLimitKV,
      keyPrefix: options.rateLimitKeyPrefix,
      endpointId: options.endpointId ?? 'graphql',
      tokenId: metadata?.tokenId,
    });
  }

  if (isGitHubRateLimitResponse(response)) {
    throw new GitHubRateLimitError('GitHub GraphQL API rate limit reached', {
      status: 429,
      source: 'graphql',
      retryAfterSeconds: parseRetryAfterSeconds(response.headers),
    });
  }

  if (!response.ok) {
    throw new GitHubGraphqlError(`GitHub GraphQL request failed: ${response.status} ${response.statusText}`, {
      status: response.status,
      errors: envelope?.errors,
    });
  }

  if (!envelope) {
    throw new GitHubGraphqlError('GitHub GraphQL response was not valid JSON', { status: 502 });
  }

  if (envelopeLooksRateLimited(envelope)) {
    throw new GitHubRateLimitError('GitHub GraphQL API rate limit reached', {
      status: 429,
      source: 'graphql',
      retryAfterSeconds: parseRetryAfterSeconds(response.headers),
    });
  }

  if (envelope.errors && envelope.errors.length > 0) {
    if (
      options.allowPartialData
      && envelope.data !== undefined
      && envelope.errors.every(graphQLErrorLooksNotFound)
    ) {
      return {
        data: envelope.data,
        response,
        errors: envelope.errors,
      };
    }

    const message = envelope.errors.map((e) => e.message).filter(Boolean).join('; ') || 'GitHub GraphQL request failed';
    throw new GitHubGraphqlError(message, {
      status: 502,
      errors: envelope.errors,
    });
  }

  if (envelope.data === undefined) {
    throw new GitHubGraphqlError('GitHub GraphQL response missing data', { status: 502, errors: envelope.errors });
  }

  return {
    data: envelope.data,
    response,
    errors: envelope.errors ?? [],
  };
}
