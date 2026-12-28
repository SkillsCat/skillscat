import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import type { ApiResponse } from '$lib/types';
import { getAuthContext, requireScope } from '$lib/server/auth/middleware';
import { canManageSkill } from '$lib/server/auth/permissions';
import { resolveSkillDetail } from '$lib/server/skill/detail';
import {
  buildSkillSlug,
  normalizeSkillName,
  normalizeSkillOwner,
} from '$lib/skill-path';
import {
  deleteSkillArtifactsAndInvalidateCaches,
  SkillMutationConflictError,
} from '$lib/server/skill/delete';

function responseHeaders(opts: { cacheControl: string; cacheStatus: 'HIT' | 'MISS' | 'BYPASS' }): Record<string, string> {
  const responseCacheControl = opts.cacheControl.trim().toLowerCase().startsWith('public')
    ? 'private, no-cache'
    : opts.cacheControl;
  return {
    'Cache-Control': responseCacheControl,
    'CDN-Cache-Control': 'no-store',
    Vary: 'Authorization',
    'X-Cache': opts.cacheStatus,
  };
}

/**
 * GET /api/skills/[owner]/[...name] - Get skill by owner and name
 */
export const GET: RequestHandler = async ({ params, platform, request, locals }) => {
  const owner = normalizeSkillOwner(params.owner);
  const name = normalizeSkillName(params.name);
  if (!owner || !name) {
    throw error(400, 'Invalid skill identifier');
  }
  const slug = buildSkillSlug(owner, name);

  try {
    const db = platform?.env?.DB;
    const r2 = platform?.env?.R2;
    const waitUntil = platform?.context?.waitUntil?.bind(platform.context);
    const recommendAlgoVersion = (platform?.env as { RECOMMEND_ALGO_VERSION?: string } | undefined)?.RECOMMEND_ALGO_VERSION;
    const resolved = await resolveSkillDetail({
      db,
      r2,
      request,
      locals,
      waitUntil,
      recommendAlgoVersion,
    }, slug);

    if (!resolved.data) {
      return json({
        success: false,
        error: resolved.error || 'Skill not found'
      } satisfies ApiResponse<never>, {
        status: resolved.status,
        headers: responseHeaders({
          cacheControl: resolved.cacheControl,
          cacheStatus: resolved.cacheStatus,
        })
      });
    }

    return json({
      success: true,
      data: resolved.data
    } satisfies ApiResponse<typeof resolved.data>, {
      status: resolved.status,
      headers: responseHeaders({
        cacheControl: resolved.cacheControl,
        cacheStatus: resolved.cacheStatus,
      })
    });
  } catch (err) {
    console.error('Error fetching skill:', err);
    return json({
      success: false,
      error: 'Failed to fetch skill'
    } satisfies ApiResponse<never>, {
      status: 500,
      headers: responseHeaders({
        cacheControl: 'no-store',
        cacheStatus: 'BYPASS',
      })
    });
  }
};

interface SkillInfo {
  id: string;
  slug: string;
  owner_id: string | null;
  source_type: string;
  repo_owner: string | null;
  repo_name: string | null;
  skill_path: string | null;
}

/**
 * DELETE /api/skills/[owner]/[...name] - Delete a private skill
 *
 * Only the owner can delete a skill, and only uploaded (private) skills can be deleted.
 * GitHub-sourced skills cannot be deleted through this endpoint.
 */
export const DELETE: RequestHandler = async ({ locals, platform, request, params }) => {
  const db = platform?.env?.DB;
  const r2 = platform?.env?.R2;

  if (!db || !r2) {
    throw error(500, 'Storage not available');
  }

  const auth = await getAuthContext(request, locals, db);
  if (!auth.userId && !auth.orgId) {
    throw error(401, 'Authentication required');
  }
  requireScope(auth, 'write');

  const owner = normalizeSkillOwner(params.owner);
  const name = normalizeSkillName(params.name);
  if (!owner || !name) {
    throw error(400, 'Invalid skill identifier');
  }
  const slug = buildSkillSlug(owner, name);

  // Fetch skill by slug and verify ownership
  const skill = await db.prepare(`
    SELECT id, slug, owner_id, source_type, repo_owner, repo_name, skill_path
    FROM skills WHERE slug = ?
  `)
    .bind(slug)
    .first<SkillInfo>();

  if (!skill) {
    throw error(404, 'Skill not found');
  }

  const canManage = await canManageSkill(skill.id, {
    userId: auth.userId,
    orgId: auth.orgId,
  }, db);
  if (!canManage) {
    throw error(403, 'You do not have permission to delete this skill');
  }

  // Only allow deletion of uploaded (private) skills
  if (skill.source_type !== 'upload') {
    throw error(400, 'Cannot delete GitHub-sourced skills. Remove the SKILL.md from your repository instead.');
  }

  try {
    await deleteSkillArtifactsAndInvalidateCaches({
      db,
      r2,
      indexNow: {
        env: platform?.env,
        waitUntil: platform?.context?.waitUntil?.bind(platform.context),
      },
      skill: {
        id: skill.id,
        slug: skill.slug,
        sourceType: skill.source_type,
        repoOwner: skill.repo_owner,
        repoName: skill.repo_name,
        skillPath: skill.skill_path,
      },
    });
  } catch (deleteError) {
    if (deleteError instanceof SkillMutationConflictError) {
      throw error(409, deleteError.message);
    }
    throw deleteError;
  }

  return json({
    success: true,
    message: 'Skill deleted successfully',
  });
};
