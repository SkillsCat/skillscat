import { readSkillObject, readUploadedBundle } from '$lib/server/skill/r2-object';
import { buildBundleExpectationFromRawFileStructure } from '$lib/server/skill/r2-bundle';
import { createStoredZip } from '$lib/server/openclaw/clawhub-compat';
import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getCachedBinary } from '$lib/server/cache';
import { getPublicSkillDownloadCacheKey } from '$lib/server/cache/keys';
import { resolveSkillSourceInfo, type SkillSourceInfo } from '$lib/server/skill/source';
import {
  buildSkillMetricMessage,
  enqueueSkillMetric,
} from '$lib/server/skill/metrics';
import {
  buildGithubSkillR2Keys,
  buildUploadSkillR2Key,
  buildUploadSkillR2Prefix,
  normalizeSkillSlug,
} from '$lib/skill-path';

const PUBLIC_DOWNLOAD_CACHE_TTL_SECONDS = 3600;

/**
 * Build possible R2 paths for a skill's SKILL.md file.
 */
function buildR2Paths(skill: SkillSourceInfo): string[] {
  if (skill.source_type === 'upload') {
    const canonical = buildUploadSkillR2Key(skill.slug, 'SKILL.md');
    return canonical ? [canonical] : [];
  }

  if (!skill.repo_owner || !skill.repo_name) {
    return [];
  }

  return buildGithubSkillR2Keys(skill.repo_owner, skill.repo_name, skill.skill_path, 'SKILL.md');
}

async function buildDownloadArchive(skill: SkillSourceInfo, r2: R2Bucket): Promise<Uint8Array> {
  if (skill.source_type === 'upload') {
    const declared = buildBundleExpectationFromRawFileStructure(skill.file_structure ?? null);
    if (declared.structured) {
      const prefix = buildUploadSkillR2Prefix(skill.slug);
      const files = prefix && await readUploadedBundle(r2, prefix, declared.paths, skill.id, skill.readme);
      if (!files) throw error(503, 'Uploaded skill bundle is incomplete. Try again later.');
      return createStoredZip(files, { modifiedAt: skill.updated_at });
    }
  }

  let skillContent: string | null = null;

  try {
    for (const r2Path of buildR2Paths(skill)) {
      const r2Object = await readSkillObject(r2, r2Path, skill.source_type, skill.id);
      if (r2Object) {
        skillContent = await r2Object.text();
        break;
      }
    }
  } catch {
    // Fall back to readme below
  }

  if (!skillContent && skill.readme) {
    skillContent = skill.readme;
  }

  if (!skillContent) {
    throw error(404, 'Skill content not available');
  }

  return createStoredZip([{ path: 'SKILL.md', content: skillContent }], { modifiedAt: skill.updated_at });
}

async function recordDownloadFallback(
  db: D1Database | undefined,
  skillId: string,
  occurredAt: number
): Promise<void> {
  if (!db) {
    return;
  }

  await db.prepare(`
    INSERT INTO user_actions (id, user_id, skill_id, action_type, created_at)
    VALUES (?, NULL, ?, 'download', ?)
  `)
    .bind(crypto.randomUUID(), skillId, occurredAt)
    .run()
    .catch(() => {
      // non-critical telemetry
    });
}

/**
 * GET /api/skills/[slug]/download - Download skill as a zip file
 */
export const GET: RequestHandler = async ({ params, platform, request, locals }) => {
  const r2 = platform?.env?.R2;
  const waitUntil = platform?.context?.waitUntil?.bind(platform.context);

  if (!r2) {
    throw error(503, 'Storage not available');
  }

  const slug = normalizeSkillSlug(params.slug || '');
  if (!slug) {
    throw error(400, 'Invalid skill slug');
  }

  const resolved = await resolveSkillSourceInfo(
    {
      db: platform?.env?.DB,
      request,
      locals,
      waitUntil,
    },
    slug
  );

  if (!resolved.skill) {
    throw error(resolved.status, resolved.error || 'Skill not found');
  }
  const skill = resolved.skill;
  // A slug on a stale detail page can now identify a different publication.
  // Resolve authorization first, then reject the stale target before R2 or metrics.
  const target = request.headers.get('X-SkillsCat-Target');
  if (target !== null && target !== `${skill.visibility}:${encodeURIComponent(skill.id)}`) {
    throw error(409, 'Skill changed. Reload the page before downloading.');
  }

  let zipBuffer: Uint8Array;
  let cacheStatus: 'HIT' | 'MISS' | 'BYPASS' = 'BYPASS';

  if (skill.visibility === 'public') {
    const cached = await getCachedBinary(
      getPublicSkillDownloadCacheKey(slug, skill.updated_at),
      () => buildDownloadArchive(skill as SkillSourceInfo, r2),
      PUBLIC_DOWNLOAD_CACHE_TTL_SECONDS,
      {
        waitUntil,
        contentType: 'application/zip',
      }
    );
    zipBuffer = cached.data;
    cacheStatus = cached.hit ? 'HIT' : 'MISS';
  } else {
    zipBuffer = await buildDownloadArchive(skill, r2);
  }

  const downloadName = skill.name.replace(/[^a-zA-Z0-9-_]/g, '-').toLowerCase();
  const occurredAt = Date.now();
  const queueEnqueued = enqueueSkillMetric(
    platform?.env?.METRICS_QUEUE,
    buildSkillMetricMessage('download', skill.id, { occurredAt }),
    {
      waitUntil,
      onError: () => recordDownloadFallback(platform?.env?.DB, skill.id, occurredAt),
    }
  );

  if (!queueEnqueued) {
    const fallbackPromise = recordDownloadFallback(platform?.env?.DB, skill.id, occurredAt);
    if (waitUntil) {
      waitUntil(fallbackPromise);
    } else {
      void fallbackPromise;
    }
  }

  return new Response(zipBuffer as unknown as BodyInit, {
    headers: {
      'Content-Type': 'application/zip',
      'Content-Length': String(zipBuffer.byteLength),
      'Content-Disposition': `attachment; filename="${downloadName}.zip"`,
      'Cache-Control': skill.visibility === 'public'
        ? 'private, no-cache'
        : resolved.cacheControl,
      'CDN-Cache-Control': 'no-store',
      Vary: 'Authorization',
      'X-Cache': skill.visibility === 'public' ? cacheStatus : resolved.cacheStatus,
    },
  });
};
