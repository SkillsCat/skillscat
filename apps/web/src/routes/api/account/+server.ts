import { json, error } from '@sveltejs/kit';
import type { D1Database } from '@cloudflare/workers-types';
import type { RequestHandler } from './$types';
import { deleteSkillArtifactsAndInvalidateCaches } from '$lib/server/skill/delete';
import { PENDING_ORG_FILTER, retireInvitations } from '$lib/server/org/invitations';
import { invalidateCache } from '$lib/server/cache';
import { getOrgPageSnapshotCacheKey } from '$lib/server/cache/keys';
import { invalidateOpenClawSkillCaches } from '$lib/server/openclaw/cache';

interface OwnedOrganizationRow {
  id: string;
  slug: string;
}

interface ReplacementOwnerRow {
  org_id: string;
  user_id: string;
}

interface AccountSkillRow {
  id: string;
  slug: string;
  visibility: 'public' | 'private' | 'unlisted';
  source_type: string;
  repo_owner: string | null;
  repo_name: string | null;
  skill_path: string | null;
  org_id: string | null;
}

async function loadOwnedOrganizations(
  db: D1Database,
  userId: string
): Promise<OwnedOrganizationRow[]> {
  const result = await db.prepare(`
    SELECT o.id, o.slug
    FROM organizations o
    WHERE o.owner_id = ?
  `)
    .bind(userId)
    .all<OwnedOrganizationRow>();

  return result.results || [];
}

async function loadReplacementOwnersByOrg(
  db: D1Database,
  orgIds: string[],
  excludedUserId: string
): Promise<Map<string, string>> {
  if (orgIds.length === 0) {
    return new Map();
  }

  const result = await db.prepare(`
    WITH ranked_members AS (
      SELECT
        om.org_id,
        om.user_id,
        ROW_NUMBER() OVER (
          PARTITION BY om.org_id
          ORDER BY
            CASE om.role WHEN 'owner' THEN 0 ELSE 1 END,
            om.joined_at ASC, om.user_id ASC
        ) AS rn
      FROM org_members om
      WHERE om.org_id IN (SELECT value FROM json_each(?))
        AND om.user_id != ?
    )
    SELECT org_id, user_id
    FROM ranked_members
    WHERE rn = 1
  `)
    .bind(JSON.stringify(orgIds), excludedUserId)
    .all<ReplacementOwnerRow>();

  return new Map((result.results || []).map((row) => [row.org_id, row.user_id]));
}

async function loadPersonalSkills(
  db: D1Database,
  userId: string
): Promise<AccountSkillRow[]> {
  const result = await db.prepare(`
    SELECT
      id,
      slug,
      visibility,
      source_type,
      repo_owner,
      repo_name,
      skill_path,
      org_id
    FROM skills
    WHERE owner_id = ?
      AND org_id IS NULL
      AND github_hidden_visibility IS NULL
  `)
    .bind(userId)
    .all<AccountSkillRow>();

  return result.results || [];
}

async function loadOrganizationSkillsByOrg(
  db: D1Database,
  orgIds: string[]
): Promise<Map<string, AccountSkillRow[]>> {
  if (orgIds.length === 0) {
    return new Map();
  }

  const result = await db.prepare(`
    SELECT
      id,
      slug,
      visibility,
      source_type,
      repo_owner,
      repo_name,
      skill_path,
      org_id
    FROM skills
    WHERE org_id IN (SELECT value FROM json_each(?))
      AND github_hidden_visibility IS NULL
  `)
    .bind(JSON.stringify(orgIds))
    .all<AccountSkillRow>();

  const skillsByOrg = new Map<string, AccountSkillRow[]>();
  for (const row of result.results || []) {
    if (!row.org_id) continue;
    const existing = skillsByOrg.get(row.org_id);
    if (existing) {
      existing.push(row);
    } else {
      skillsByOrg.set(row.org_id, [row]);
    }
  }

  return skillsByOrg;
}

/**
 * DELETE /api/account - Soft delete user account
 *
 * This implements a soft delete approach:
 * 1. Delete private data (sessions, tokens, favorites, private skills)
 * 2. Orphan public data (set owner_id = NULL, store github_user_id for re-linking)
 * 3. Delete user record
 *
 * When user logs in again with same GitHub account, public skills are re-linked.
 */
export const DELETE: RequestHandler = async ({ locals, platform, request }) => {
  const session = await locals.auth?.();
  if (!session?.user) {
    throw error(401, 'Authentication required');
  }

  // The cookie may have switched accounts in a different tab while the
  // confirmation was open. Only the session determines who is authorized.
  if (request.headers.get('X-SkillsCat-Account-Id') !== session.user.id) {
    throw error(409, 'Account confirmation is out of date');
  }

  const db = platform?.env?.DB;
  if (!db) {
    throw error(500, 'Database not available');
  }

  const userId = session.user.id;

  try {
    // Keep the current session alive until all resource ownership work has
    // completed. If an R2 or D1 operation fails before the final batch, the
    // user can retry instead of being locked out with a half-deleted account.

    // 1. Delete private/unlisted skills completely
    const personalSkills = await loadPersonalSkills(db, userId);
    for (const skill of personalSkills) {
      if (skill.visibility === 'public') continue;
      await deleteSkillArtifactsAndInvalidateCaches({
        db,
        r2: platform?.env?.R2,
        skill: {
          id: skill.id,
          slug: skill.slug,
          sourceType: skill.source_type,
          repoOwner: skill.repo_owner,
          repoName: skill.repo_name,
          skillPath: skill.skill_path,
        },
      });
    }

    // 2. Orphan public skills (set owner_id = NULL)
    // The github_user_id is stored in the authors table for re-linking
    // Always unlink the local user reference. GitHub-backed author rows retain
    // their github_id even when the Better Auth account row is missing.
    await db.prepare(`
      UPDATE authors SET user_id = NULL WHERE user_id = ?
    `).bind(userId).run();

    // Orphan public skills and any GitHub skills already queued for upstream removal
    await db.prepare(`
      UPDATE skills SET owner_id = NULL WHERE owner_id = ? AND org_id IS NULL AND (visibility = 'public' OR github_hidden_visibility IS NOT NULL)
    `).bind(userId).run();

    for (const skill of personalSkills) {
      if (skill.visibility === 'public') {
        await invalidateOpenClawSkillCaches(skill.id, skill.slug);
      }
    }

    // Organization skills belong to the organization. Remove the historical
    // uploader link before deleting the account; membership/organization role
    // remains the authority for those skills.
    await db.prepare(`
      UPDATE skills SET owner_id = NULL WHERE owner_id = ? AND org_id IS NOT NULL
    `).bind(userId).run();

    // 3. Handle organizations
    const ownedOrganizations = await loadOwnedOrganizations(db, userId);
    const ownedOrgIds = ownedOrganizations.map((org) => org.id);
    const replacementOwnersByOrg = await loadReplacementOwnersByOrg(db, ownedOrgIds, userId);
    const orgIdsWithoutReplacement = ownedOrgIds.filter((orgId) => !replacementOwnersByOrg.has(orgId));
    const orgSkillsByOrg = await loadOrganizationSkillsByOrg(db, orgIdsWithoutReplacement);

    for (const org of ownedOrganizations) {
      const replacementOwnerUserId = replacementOwnersByOrg.get(org.id) || null;
      const transferAt = Date.now();

      if (replacementOwnerUserId) {
        // A member may have left since the snapshot. Transfer ownership and
        // the corresponding role together, or leave the account retryable.
        const [transfer, promotion] = await db.batch([
          db.prepare(`
            UPDATE organizations
            SET owner_id = ?,
                updated_at = CASE WHEN updated_at >= ? THEN updated_at + 1 ELSE ? END
            WHERE id = ? AND owner_id = ? AND EXISTS (
              SELECT 1 FROM org_members WHERE org_id = ? AND user_id = ?
            )
          `).bind(replacementOwnerUserId, transferAt, transferAt, org.id, userId, org.id, replacementOwnerUserId),
          db.prepare(`
            UPDATE org_members SET role = 'owner'
            WHERE org_id = ? AND user_id = ? AND EXISTS (
              SELECT 1 FROM organizations WHERE id = ? AND owner_id = ?
            )
          `).bind(org.id, replacementOwnerUserId, org.id, replacementOwnerUserId),
        ]);
        if (!transfer.meta.changes || !promotion.meta.changes) {
          return json({ success: false, message: 'Organization membership changed. Retry.' }, { status: 409 });
        }
        continue;
      }

      // No remaining member. Keep public skills and remove private content.
      const orgSkills = orgSkillsByOrg.get(org.id) || [];
      for (const skill of orgSkills) {
        if (skill.visibility === 'public') continue;
        await deleteSkillArtifactsAndInvalidateCaches({
          db,
          r2: platform?.env?.R2,
          skill: {
            id: skill.id,
            slug: skill.slug,
            sourceType: skill.source_type,
            repoOwner: skill.repo_owner,
            repoName: skill.repo_name,
            skillPath: skill.skill_path,
          },
        });
      }

      // Recheck before cascading membership deletion. A concurrent join or
      // upload must not detach new private content from the organization.
      const removable = `id = ? AND owner_id = ?
        AND NOT EXISTS (SELECT 1 FROM org_members WHERE org_id = ? AND user_id != ?)
        AND NOT EXISTS (
          SELECT 1 FROM skills
          WHERE org_id = ? AND visibility != 'public' AND github_hidden_visibility IS NULL
        )`;
      const check = [org.id, userId, org.id, userId, org.id];
      const [, removed] = await db.batch([
        db.prepare(`
          UPDATE skills SET owner_id = NULL
          WHERE org_id = ? AND (visibility = 'public' OR github_hidden_visibility IS NOT NULL)
            AND EXISTS (SELECT 1 FROM organizations WHERE ${removable})
        `).bind(org.id, ...check),
        db.prepare(`DELETE FROM organizations WHERE ${removable}`).bind(...check),
        retireInvitations(db, org.id),
      ]);
      if (!removed.meta.changes) {
        return json({ success: false, message: 'Organization contents changed. Retry.' }, { status: 409 });
      }
      await invalidateCache(getOrgPageSnapshotCacheKey(org.slug));
      for (const skill of orgSkills) {
        if (skill.visibility === 'public') {
          await invalidateOpenClawSkillCaches(skill.id, skill.slug, org.slug);
        }
      }
    }

    // 4. Retire only the departing sender's invitations in surviving teams.
    // Resolve memberships before removing them, in the same transaction as
    // session removal, so a failed finalization is safe to retry.
    const membershipRemovalAt = Date.now();
    await db.batch([
      db.prepare(`
        UPDATE organizations
        SET updated_at = CASE WHEN updated_at >= ? THEN updated_at + 1 ELSE ? END
        WHERE id IN (SELECT org_id FROM org_members WHERE user_id = ?)
      `).bind(membershipRemovalAt, membershipRemovalAt, userId),
      // Unary + removes the column affinity so SQLite can seek the JSON
      // expression index for each org instead of scanning pending invites.
      db.prepare(`
        UPDATE notifications SET processed = 1, processed_at = ?, read = 1
        WHERE ${PENDING_ORG_FILTER} IN (SELECT +org_id FROM org_members WHERE user_id = ?)
          AND CASE WHEN json_valid(metadata) THEN metadata ->> '$.inviterId' END = ?
      `).bind(membershipRemovalAt, userId, userId),
      db.prepare(`DELETE FROM org_members WHERE user_id = ?`).bind(userId),
      db.prepare(`DELETE FROM session WHERE user_id = ?`).bind(userId),
      db.prepare(`DELETE FROM api_tokens WHERE user_id = ?`).bind(userId),
      db.prepare(`DELETE FROM refresh_tokens WHERE user_id = ?`).bind(userId),
      db.prepare(`DELETE FROM device_codes WHERE user_id = ?`).bind(userId),
      db.prepare(`DELETE FROM favorites WHERE user_id = ?`).bind(userId),
      db.prepare(`UPDATE user_actions SET user_id = NULL WHERE user_id = ?`).bind(userId),
      db.prepare(`DELETE FROM account WHERE user_id = ?`).bind(userId),
      db.prepare(`DELETE FROM user WHERE id = ?`).bind(userId),
    ]);

    return json({
      success: true,
      message: 'Account deleted successfully',
    });
  } catch (e) {
    console.error('Account deletion error:', e);
    throw error(500, 'Failed to delete account');
  }
};
