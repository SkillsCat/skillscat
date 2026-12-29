import { fail, type RequestEvent } from '@sveltejs/kit';
import { invalidateCache } from '../cache';
import { getOrgPageSnapshotCacheKey } from '../cache/keys';
import { PublicGitHubRepositoryReader } from '../github-client/public-web';
import { buildTouchOrganizationStatement } from '../org/mutations';
import { checkDurableRateLimit, checkRateLimit } from '../security/ratelimit';
import { createDurableObjectKvStore } from '../state/client';
import { LINKED_PUBLIC_GITHUB_SKILL_SQL } from './github-index-policy';
import { GITHUB_REPO_FILTER } from './repo-metrics';
import type { IndexingMessage } from '../../../../workers/shared/types/messages';

type ManagementRequest = Pick<RequestEvent, 'locals' | 'platform' | 'request' | 'params'>;
interface GithubOwner { githubId: number; userId: string | null; orgId: string | null }

async function getGithubOwner(db: D1Database, userId: string, orgSlug?: string): Promise<GithubOwner | null> {
  if (orgSlug) {
    const org = await db.prepare(`
      SELECT o.github_org_id AS githubId, o.id AS orgId FROM organizations o
      JOIN org_members m ON m.org_id = o.id AND m.user_id = ? AND m.role = 'owner'
      WHERE o.slug = ? COLLATE NOCASE AND o.visibility = 'public' AND o.verified_at IS NOT NULL AND o.github_org_id > 0
    `).bind(userId, orgSlug).first<{ githubId: number; orgId: string }>();
    return org && { ...org, userId: null };
  }
  const account = await db.prepare(`SELECT account_id FROM account
    WHERE provider_id = 'github' AND user_id = ? LIMIT 1`).bind(userId).first<{ account_id: string }>();
  const githubId = Number(account?.account_id);
  return Number.isSafeInteger(githubId) && githubId > 0 ? { githubId, userId, orgId: null } : null;
}

export async function getGithubIndexDefault(db: D1Database, userId: string, orgSlug?: string) {
  const owner = await getGithubOwner(db, userId, orgSlug);
  if (!owner) return null;
  const pref = await db.prepare(`SELECT visibility FROM github_visibility_preferences
    WHERE github_owner_id = ? AND repository = '' AND skill_path = ''`)
    .bind(owner.githubId).first<{ visibility: 'public' | 'private' }>();
  return pref?.visibility ?? 'public';
}

async function getFormOwner(event: ManagementRequest) {
  const session = await event.locals.auth?.();
  const db = event.platform?.env?.DB;
  if (!session?.user || !db) return null;
  const owner = await getGithubOwner(db, session.user.id, event.params.slug);
  return owner && { db, owner, actorUserId: session.user.id };
}

async function allowRepositoryAction(env: App.Platform['env'] | undefined, userId: string, prefix: string): Promise<boolean> {
  const config = { limit: 10, windowSeconds: 60, prefix };
  if (env?.STATE_DO) return (await checkDurableRateLimit(env.STATE_DO, userId, config)).allowed;
  if (env?.KV) return (await checkRateLimit(env.KV, userId, config)).allowed;
  return true;
}

async function readRepository(request: Request) {
  const form = await request.formData();
  const value = form.get('repository');
  const submitted = typeof value === 'string' ? value.trim().slice(0, 200) : '';
  const match = /^https:\/\/github\.com\/([a-z0-9-]{1,39})\/([a-z0-9_.-]{1,100})\/?$/i.exec(submitted);
  const repo = match?.[2].replace(/\.git$/i, '');
  const parsed = match && repo && repo !== '.' && repo !== '..' ? { login: match[1], repo } : null;
  return { submitted, parsed, refreshWithGithub: form.get('refreshAuth') === 'github' };
}

const REFRESH_INTERVAL_SECONDS = 15 * 60;

async function queueRefresh(env: App.Platform['env'], messages: IndexingMessage[]) {
  const [message] = messages;
  const key = `github-refresh:v1:${message.repoOwner}/${message.repoName}`.toLowerCase();
  const store = createDurableObjectKvStore(env.STATE_DO, { objectName: 'rate-limit-global' });
  const value = JSON.stringify({ updatedAtEpochMs: Date.now() });
  const expirationTtl = REFRESH_INTERVAL_SECONDS;
  if (store) {
    // Reserve before sending so concurrent owners cannot start duplicate refreshes.
    const reservation = await store.putIfChanged(key, value, {
      expirationTtl, noopWithinMs: expirationTtl * 1000, ignoreFields: ['updatedAtEpochMs'],
    });
    if (!reservation.written) return false;
  } else {
    if (await env.KV.get(key)) return false;
    await env.KV.put(key, value, { expirationTtl });
  }
  try {
    if (messages.length === 1) await env.PRIORITY_INDEXING_QUEUE.send(message);
    else await env.PRIORITY_INDEXING_QUEUE.sendBatch(messages.map(body => ({ body })));
    return true;
  } catch (error) {
    await (store ?? env.KV).delete(key);
    throw error;
  }
}

export const githubManagementActions = {
  indexDefault: async (event: ManagementRequest) => {
    const identity = await getFormOwner(event);
    if (!identity) return fail(403, { preference: 'forbidden' as const });
    const visibility = (await event.request.formData()).get('visibility');
    if (visibility !== 'public' && visibility !== 'private') return fail(400, { preference: 'invalidVisibility' as const });
    await identity.db.prepare(`
      INSERT INTO github_visibility_preferences(github_owner_id, repository, skill_path, visibility) VALUES (?, '', '', ?)
      ON CONFLICT(github_owner_id, repository, skill_path) DO UPDATE SET visibility = excluded.visibility
    `).bind(identity.owner.githubId, visibility).run();
    return { preference: 'saved' as const };
  },
  claim: async (event: ManagementRequest) => {
    const identity = await getFormOwner(event);
    if (!identity) return fail(403, { claim: 'forbidden' as const });
    if (!await allowRepositoryAction(event.platform?.env, identity.actorUserId, 'github-claim')) {
      return fail(429, { claim: 'verifyError' as const });
    }
    const { submitted, parsed } = await readRepository(event.request);
    if (!parsed) return fail(400, { claim: 'invalid' as const, repository: submitted });
    const { login, repo } = parsed;
    const { db, owner } = identity;
    let source;
    try {
      source = await new PublicGitHubRepositoryReader(login, repo, { cache: false }).getMetadata();
    } catch {
      return fail(503, { claim: 'verifyError' as const, repository: submitted });
    }
    if (!source || source.ownerType !== (owner.orgId ? 'Organization' : 'User') || source.ownerId !== owner.githubId
      || source.ownerLogin.toLowerCase() !== login.toLowerCase() || source.name.toLowerCase() !== repo.toLowerCase()) {
      return fail(403, { claim: 'denied' as const, repository: submitted });
    }
    const repoCreatedAt = Date.parse(source.createdAt);
    // Listings linked before github_owner_id was introduced can be verified
    // again by the same personal or organization owner, never reassigned.
    // An undated legacy listing may only be claimed as historical public information.
    // A restricted legacy row needs an immutable owner ID, a matching repository
    // creation time, or a stored Git commit matching the current public repository.
    const result = await db.prepare(`
      UPDATE skills SET owner_id = ?, org_id = ?, github_owner_id = ?
      WHERE ${GITHUB_REPO_FILTER} AND github_hidden_visibility IS NULL
        AND ((owner_id IS NULL AND org_id IS NULL)
          OR (github_owner_id IS NULL AND owner_id IS ? AND org_id IS ?))
        AND NOT EXISTS (SELECT 1 FROM github_index_exclusions WHERE repository = lower(repo_owner || '/' || repo_name))
        AND (github_owner_id IS NULL OR github_owner_id = ?)
        AND (github_owner_id = ? OR repo_created_at = ? OR
          (repo_created_at IS NULL AND created_at >= ? AND (visibility = 'public' OR commit_sha = ?)))
    `).bind(owner.userId, owner.orgId, owner.githubId, login, repo, owner.userId, owner.orgId,
      owner.githubId, owner.githubId, repoCreatedAt, repoCreatedAt, source.headSha).run();
    if (result.meta.changes > 0 && owner.orgId) {
      await buildTouchOrganizationStatement(db, owner.orgId, Date.now()).run();
      if (event.params.slug) {
        await invalidateCache(getOrgPageSnapshotCacheKey(event.params.slug.toLowerCase())).catch(() => undefined);
      }
    }
    return { claim: result.meta.changes ? 'linked' as const : 'noMatches' as const, repository: submitted };
  },
  refresh: async (event: ManagementRequest) => {
    const identity = await getFormOwner(event);
    if (!identity) return fail(403, { refresh: 'forbidden' as const });
    const { submitted: repository, parsed, refreshWithGithub } = await readRepository(event.request);
    if (!parsed) return fail(400, { refresh: 'invalid' as const, repository });
    const env = event.platform?.env;
    if (!env?.PRIORITY_INDEXING_QUEUE) return fail(503, { refresh: 'unavailable' as const, repository });
    if (!await allowRepositoryAction(env, identity.actorUserId, 'github-refresh-actor')) {
      return fail(429, { refresh: 'rateLimited' as const, repository });
    }
    const { db, owner } = identity;
    // A case-only rename can leave several exact D1/R2 prefixes behind.
    // Send one parent per spelling in a single bounded Queue batch.
    const { results: linked } = await db.prepare(`
      SELECT DISTINCT repo_owner AS repoOwner, repo_name AS repoName
      FROM skills INDEXED BY skills_github_repo_metrics_idx
      WHERE ${GITHUB_REPO_FILTER} AND ${LINKED_PUBLIC_GITHUB_SKILL_SQL}
        AND github_owner_id = ? AND owner_id IS ? AND org_id IS ?
        AND NOT EXISTS (SELECT 1 FROM github_index_exclusions WHERE repository = lower(repo_owner || '/' || repo_name))
      LIMIT 101
    `).bind(parsed.login, parsed.repo, owner.githubId, owner.userId, owner.orgId)
      .all<{ repoOwner: string; repoName: string }>();
    if (linked.length > 100) return fail(503, { refresh: 'unavailable' as const, repository });
    if (!linked.length) return fail(403, { refresh: 'notLinked' as const, repository });

    try {
      const queued = await queueRefresh(env, linked.map(repo => ({
        type: 'check_skill', ...repo, refreshOwnerId: owner.githubId, refreshOrgId: owner.orgId ?? undefined,
        refreshActorId: identity.actorUserId, refreshWithGithub,
      })));
      if (!queued) return fail(429, { refresh: 'rateLimited' as const, repository });
    } catch {
      return fail(503, { refresh: 'unavailable' as const, repository });
    }
    return { refresh: 'queued' as const, repository };
  },
};
