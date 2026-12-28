import { fail, type RequestEvent } from '@sveltejs/kit';
import { invalidateCache } from '../cache';
import { getOrgPageSnapshotCacheKey } from '../cache/keys';
import { PublicGitHubRepositoryReader } from '../github-client/public-web';
import { buildTouchOrganizationStatement } from '../org/mutations';
import { checkDurableRateLimit, checkRateLimit } from '../security/ratelimit';
import { GITHUB_REPO_FILTER } from './repo-metrics';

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

async function allowClaimAction(env: App.Platform['env'] | undefined, userId: string): Promise<boolean> {
  const config = { limit: 10, windowSeconds: 60, prefix: 'github-claim' };
  if (env?.STATE_DO) return (await checkDurableRateLimit(env.STATE_DO, userId, config)).allowed;
  if (env?.KV) return (await checkRateLimit(env.KV, userId, config)).allowed;
  return true;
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
    if (!await allowClaimAction(event.platform?.env, identity.actorUserId)) {
      return fail(429, { claim: 'verifyError' as const });
    }
    const value = (await event.request.formData()).get('repository');
    const submitted = typeof value === 'string' ? value.trim() : '';
    const match = typeof value === 'string' && /^https:\/\/github\.com\/([a-z0-9-]{1,39})\/([a-z0-9_.-]{1,100})\/?$/i.exec(submitted);
    if (!match) return fail(400, { claim: 'invalid' as const, repository: submitted });
    const login = match[1];
    const repo = match[2].replace(/\.git$/i, '');
    if (!repo || repo === '.' || repo === '..') return fail(400, { claim: 'invalid' as const, repository: submitted });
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
    // An undated legacy listing may only be claimed as historical public information.
    // A restricted legacy row needs an immutable owner ID, a matching repository
    // creation time, or a stored Git commit matching the current public repository.
    const result = await db.prepare(`
      UPDATE skills SET owner_id = ?, org_id = ?, github_owner_id = ?
      WHERE ${GITHUB_REPO_FILTER} AND owner_id IS NULL AND org_id IS NULL AND github_hidden_visibility IS NULL
        AND NOT EXISTS (SELECT 1 FROM github_index_exclusions WHERE repository = lower(repo_owner || '/' || repo_name))
        AND (github_owner_id IS NULL OR github_owner_id = ?)
        AND (github_owner_id = ? OR repo_created_at = ? OR
          (repo_created_at IS NULL AND created_at >= ? AND (visibility = 'public' OR commit_sha = ?)))
    `).bind(owner.userId, owner.orgId, owner.githubId, login, repo, owner.githubId, owner.githubId,
      repoCreatedAt, repoCreatedAt, source.headSha).run();
    if (result.meta.changes > 0 && owner.orgId) {
      await buildTouchOrganizationStatement(db, owner.orgId, Date.now()).run();
      if (event.params.slug) {
        await invalidateCache(getOrgPageSnapshotCacheKey(event.params.slug.toLowerCase())).catch(() => undefined);
      }
    }
    return { claim: result.meta.changes ? 'linked' as const : 'noMatches' as const };
  },
};
