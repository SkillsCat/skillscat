import { LINKED_PUBLIC_GITHUB_SKILL_SQL } from '../../src/lib/server/skill/github-index-policy';
import { createDurableObjectKvStore } from '../../src/lib/server/state/client';
import type { IndexingEnv } from './types/env';
import type { IndexingMessage } from './types/messages';
import type { GitHubFetchOptions } from './utils/github';

export const PRIORITY_INDEXING_QUEUE = 'skillscat-indexing-priority';

const USER_REST_RESERVE = 50;
const REFRESH_ENDPOINT = /^\/(?:commits(?:\/[^/]+)?|git\/(?:trees|blobs)\/[^/]+|contents\/.+|license)$/;

// Keep authorization, pagination, child lookup and the guarded write scoped
// to the same local owner, even when historical rows share a GitHub ID.
export const REFRESH_TARGET_SQL = `${LINKED_PUBLIC_GITHUB_SKILL_SQL}
  AND github_owner_id = ? AND owner_id IS ? AND org_id IS ?`;

export function refreshTargetBindings(job: IndexingMessage) {
  return [job.refreshOwnerId ?? null, job.refreshOrgId ? null : job.refreshActorId ?? null, job.refreshOrgId ?? null] as const;
}

export interface OwnerRefreshAuth {
  options: GitHubFetchOptions;
  unavailable: () => boolean;
}

// The initiating user can be an organization owner. Never look up credentials
// by the repository's GitHub owner ID, or reuse another member's grant.
export async function authorizeOwnerRefresh(
  env: Pick<IndexingEnv, 'DB' | 'STATE_DO' | 'KV'>, job: IndexingMessage
): Promise<'denied' | 'platform' | OwnerRefreshAuth> {
  const { refreshActorId, refreshOwnerId, repoOwner, repoName } = job;
  if (!refreshActorId || !refreshOwnerId || !/^[\w-]+$/.test(repoOwner)
    || !/^[\w.-]+$/.test(repoName) || repoName === '.' || repoName === '..') return 'denied';

  // A large repository can span many batches. Respect a previous rate limit
  // across children and pages without putting a credential in shared state.
  const store = createDurableObjectKvStore(env.STATE_DO, { objectName: 'rate-limit-global' }) ?? env.KV;
  const key = `github-refresh-cooldown:v1:${refreshActorId}`;
  const useGrant = job.refreshWithGithub === true && !(await store.get(key));
  const account = await env.DB.prepare(`
    SELECT CASE WHEN ? AND (a.access_token_expires_at IS NULL OR a.access_token_expires_at > ?)
      THEN a.access_token END AS token, a.scope
    FROM account a WHERE a.user_id = ? AND a.provider_id = 'github'
      AND NOT EXISTS (SELECT 1 FROM github_index_exclusions WHERE repository = ?)
      AND EXISTS (
        SELECT 1 FROM skills WHERE repo_owner = ? AND repo_name = ? AND ${REFRESH_TARGET_SQL}
          AND ((org_id IS NULL AND a.account_id = CAST(skills.github_owner_id AS TEXT))
            OR EXISTS (
              SELECT 1 FROM organizations o JOIN org_members m ON m.org_id = o.id
              WHERE o.id = skills.org_id AND m.user_id = a.user_id AND m.role = 'owner'
                AND o.verified_at IS NOT NULL AND o.visibility = 'public' AND o.github_org_id = skills.github_owner_id
            ))
      ) LIMIT 1
  `).bind(Number(useGrant), Math.floor(Date.now() / 1000),
    refreshActorId, `${repoOwner}/${repoName}`.toLowerCase(), repoOwner, repoName, ...refreshTargetBindings(job))
    .first<{ token: string | null; scope: string | null }>();
  if (!account) return 'denied';
  if (!account.token || hasPrivateRepoScope(account.scope)) return 'platform';
  return createOwnerRefreshAuth(repoOwner, repoName, account.token, async (expirationTtl) => {
    await store.put(key, '1', { expirationTtl });
  });
}

function hasPrivateRepoScope(scope: string | null) {
  return scope?.split(/[,\s]+/).includes('repo');
}

function parseExplicitRetryAfterSeconds(headers: Headers): number | null {
  const retryAfter = headers.get('retry-after')?.trim();
  if (!retryAfter) return null;
  const asSeconds = Number(retryAfter);
  if (Number.isFinite(asSeconds) && asSeconds >= 0) return Math.ceil(asSeconds);
  const asDate = Date.parse(retryAfter);
  return Number.isNaN(asDate) ? null : Math.max(0, Math.ceil((asDate - Date.now()) / 1000));
}

// Keep the bearer entirely inside a short-lived repository-specific transport.
// Passing it as a pooled token would retain it in the isolate's token-ID cache.
function createOwnerRefreshAuth(
  owner: string, repo: string, token: string, cooldown: (seconds: number) => Promise<void>
): OwnerRefreshAuth {
  const root = `/repos/${owner}/${repo}`;
  let unavailable = false;
  const request: typeof fetch = async (input, init) => {
    const source = input instanceof Request ? input : undefined;
    const url = new URL(source?.url ?? String(input));
    const headers = new Headers(init?.headers);
    headers.delete('Authorization');
    const options = { ...init, headers, redirect: 'manual', cache: 'no-store' } as const;
    if (url.username || url.password || (init?.method ?? source?.method ?? 'GET') !== 'GET') {
      throw new Error('Invalid refresh request');
    }
    // The license reader also uses this transport for anonymous public files.
    if (url.origin === 'https://raw.githubusercontent.com' && url.pathname.startsWith(`/${owner}/${repo}/`)) {
      return fetch(url.href, options);
    }
    const endpoint = url.pathname.slice(root.length);
    if (url.origin !== 'https://api.github.com' || !url.pathname.startsWith(root)
      || (endpoint && !REFRESH_ENDPOINT.test(endpoint))) {
      throw new Error('Unexpected GitHub refresh URL');
    }
    if (unavailable) throw new Error('GitHub authorization unavailable');
    headers.set('Authorization', `Bearer ${token}`);
    let response: Response;
    try {
      response = await fetch(url.href, options);
    } catch (error) {
      unavailable = true;
      throw error;
    }
    const remaining = response.headers.get('x-ratelimit-remaining')?.trim() || null;
    // A 401 reports the Worker egress IP's anonymous 60/hr bucket, not the user's OAuth quota.
    const lowBudget = response.status !== 401 && remaining !== null && Number(remaining) <= USER_REST_RESERVE;
    const rejected = [401, 403, 429].includes(response.status)
      || hasPrivateRepoScope(response.headers.get('x-oauth-scopes'));
    const upstreamFailure = response.status === 408 || response.status >= 500;
    if (lowBudget || rejected || upstreamFailure || (response.status >= 300 && response.status < 400)
      || (response.status === 404 && url.pathname === root)) {
      unavailable = true;
      await response.body?.cancel().catch(() => undefined);
      if (lowBudget || rejected) {
        const retryAfter = parseExplicitRetryAfterSeconds(response.headers);
        const reset = Number(response.headers.get('x-ratelimit-reset'));
        const untilReset = (lowBudget || response.status === 429) && Number.isFinite(reset) && reset > 0
          ? Math.max(0, Math.ceil(reset - Date.now() / 1000))
          : null;
        await cooldown(Math.max(60, retryAfter ?? untilReset ?? 900, untilReset ?? 0));
      }
      throw new Error('GitHub authorization or quota unavailable');
    }
    return response;
  };
  return {
    options: { fetch: request, cache: 'off', graphqlFallback: 'off', maxRetries: 0, rateLimitWritePolicy: 'off' },
    unavailable: () => unavailable,
  };
}
