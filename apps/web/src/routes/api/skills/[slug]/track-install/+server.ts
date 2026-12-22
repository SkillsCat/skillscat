import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { resolveSkillSourceInfo } from '$lib/server/skill/source';
import {
  buildSkillInstallDedupeKey,
  buildSkillMetricMessage,
  enqueueSkillMetric,
} from '$lib/server/skill/metrics';
import {
  checkDurableRateLimit,
  getRateLimitKey,
  type RateLimitConfig,
} from '$lib/server/security/ratelimit';

const INSTALL_DEDUPE_CONFIG: RateLimitConfig = {
  limit: 1,
  windowSeconds: 6 * 60 * 60,
  prefix: 'dedupe:install',
};

/**
 * POST /api/skills/[slug]/track-install - Track CLI installations
 */
export const POST: RequestHandler = async ({ params, platform, request, locals }) => {
  const slug = params.slug?.trim();
  if (!slug) {
    throw error(400, 'Skill slug is required');
  }

  const waitUntil = platform?.context?.waitUntil?.bind(platform.context);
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
    if (resolved.status === 401 || resolved.status === 403) {
      throw error(404, 'Skill not found');
    }
    throw error(resolved.status, resolved.error || 'Skill not found');
  }
  const skill = resolved.skill;

  const occurredAt = Date.now();
  const clientKey = getRateLimitKey(request);
  const dedupeKey = buildSkillInstallDedupeKey(skill.id, clientKey, occurredAt);

  // Deduplicate repeated install telemetry from the same client within the 6h window
  // using the single shared rate-limit Durable Object instance so artificial install
  // floods cannot inflate leaderboards.
  const stateDo = platform?.env?.STATE_DO;
  if (stateDo) {
    const dedupeResult = await checkDurableRateLimit(
      stateDo,
      `${skill.id}:${clientKey}`,
      INSTALL_DEDUPE_CONFIG
    );
    if (!dedupeResult.allowed) {
      return json({ success: true, deduplicated: true }, {
        headers: {
          'Cache-Control': 'no-store',
          'X-Cache': resolved.cacheStatus,
        },
      });
    }
  }

  if (!enqueueSkillMetric(
    platform?.env?.METRICS_QUEUE,
    buildSkillMetricMessage('install', skill.id, { occurredAt, dedupeKey }),
    {
      waitUntil,
      onError: () => platform?.env?.DB?.prepare(`
        INSERT INTO user_actions (id, user_id, skill_id, action_type, created_at)
        VALUES (?, NULL, ?, 'install', ?)
      `)
        .bind(crypto.randomUUID(), skill.id, occurredAt)
        .run()
        .catch(() => {
          // non-critical telemetry
        }),
    }
  )) {
    try {
      await platform?.env?.DB?.prepare(`
        INSERT INTO user_actions (id, user_id, skill_id, action_type, created_at)
        VALUES (?, NULL, ?, 'install', ?)
      `)
        .bind(crypto.randomUUID(), skill.id, occurredAt)
        .run();
    } catch {
      // non-critical telemetry
    }
  }

  return json({ success: true }, {
    headers: {
      'Cache-Control': 'no-store',
      'X-Cache': resolved.cacheStatus,
    },
  });
};
