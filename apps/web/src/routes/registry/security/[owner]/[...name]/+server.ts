import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getCached } from '$lib/server/cache';
import { getRegistrySecurityCacheKey } from '$lib/server/cache/keys';
import { buildSkillSecurityGateInfo, type SkillSecurityGateInfo } from '$lib/server/security/gate';
import { buildSkillSecuritySummary } from '$lib/server/skill/security-summary';
import {
  buildSkillSlug,
  normalizeSkillName,
  normalizeSkillOwner,
} from '$lib/skill-path';
import type { SkillSecurityDimension, SkillSecurityFinding } from '$lib/types';

const PUBLIC_CACHE_TTL_SECONDS = 300;

export interface PublicSkillSecurityReport extends SkillSecurityGateInfo {
  slug: string;
  analyzedAt: number | null;
  summary: string | null;
  dimensions: SkillSecurityDimension[];
  findings: SkillSecurityFinding[];
}

interface SecurityLookupRow {
  slug: string;
  visibility: string;
  status: string | null;
  currentRiskLevel: string | null;
  reportRiskLevel: string | null;
  vtLastStats: string | null;
  contentFingerprint: string | null;
  lastAnalyzedAt: number | null;
  aiSummary: string | null;
  aiFindingsJson: string | null;
  aiDimensionsJson: string | null;
}

function responseHeaders(cacheControl: string, cacheStatus: 'HIT' | 'MISS' | 'BYPASS'): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': cacheControl,
    'X-Cache': cacheStatus,
  };
}

class NotPublicSkillError extends Error {
  constructor() {
    super('Skill not found');
  }
}

async function fetchPublicSecurityReport(
  db: D1Database,
  slug: string
): Promise<PublicSkillSecurityReport | null> {
  const row = await db.prepare(`
    SELECT
      s.slug,
      s.visibility,
      ss.status,
      ss.current_risk_level AS currentRiskLevel,
      ss.report_risk_level AS reportRiskLevel,
      ss.vt_last_stats AS vtLastStats,
      ss.content_fingerprint AS contentFingerprint,
      ss.last_analyzed_at AS lastAnalyzedAt,
      scan.summary AS aiSummary,
      scan.findings AS aiFindingsJson,
      (
        SELECT json_group_array(json_object(
          'dimension', dim.dimension,
          'score', dim.score,
          'reason', dim.reason,
          'findingCount', dim.finding_count
        ))
        FROM skill_security_scan_dimensions dim
        WHERE dim.scan_id = scan.id
      ) AS aiDimensionsJson
    FROM skills s
    LEFT JOIN skill_security_state ss ON ss.skill_id = s.id
    LEFT JOIN skill_security_scans scan
      ON scan.id = COALESCE(ss.current_premium_scan_id, ss.current_free_scan_id)
    WHERE s.slug = ?
      AND s.visibility = 'public'
      AND s.github_hidden_visibility IS NULL
    LIMIT 1
  `)
    .bind(slug)
    .first<SecurityLookupRow>();

  if (!row || row.visibility !== 'public') {
    return null;
  }

  const gate = buildSkillSecurityGateInfo({
    status: row.status,
    currentRiskLevel: row.currentRiskLevel,
    reportRiskLevel: row.reportRiskLevel,
    vtLastStats: row.vtLastStats,
    contentFingerprint: row.contentFingerprint,
  });
  const detail = buildSkillSecuritySummary({
    aiRiskLevel: row.currentRiskLevel,
    vtLastStats: row.vtLastStats,
    aiSummary: row.aiSummary,
    aiDimensionsJson: row.aiDimensionsJson,
    aiFindingsJson: row.aiFindingsJson,
  });

  return {
    slug: row.slug,
    ...gate,
    analyzedAt: row.lastAnalyzedAt ?? null,
    summary: detail?.aiSummary ?? null,
    dimensions: detail?.aiDimensions ?? [],
    findings: detail?.aiFindings ?? [],
  };
}

/**
 * GET /registry/security/[owner]/[...name] - Public read-only security verdict for a published skill
 */
export const GET: RequestHandler = async ({ params, platform }) => {
  const owner = normalizeSkillOwner(params.owner);
  const name = normalizeSkillName(params.name);
  if (!owner || !name) {
    return json(
      { error: 'Invalid skill identifier' },
      { status: 400, headers: responseHeaders('no-store', 'BYPASS') }
    );
  }

  const db = platform?.env?.DB;
  if (!db) {
    return json(
      { error: 'Database not available' },
      { status: 503, headers: responseHeaders('no-store', 'BYPASS') }
    );
  }

  const slug = buildSkillSlug(owner, name);
  const waitUntil = platform?.context?.waitUntil?.bind(platform.context);

  try {
    const cached = await getCached(
      getRegistrySecurityCacheKey(slug),
      async () => {
        const report = await fetchPublicSecurityReport(db, slug);
        if (!report) {
          throw new NotPublicSkillError();
        }
        return report;
      },
      PUBLIC_CACHE_TTL_SECONDS,
      { waitUntil }
    );

    return json(cached.data, {
      headers: responseHeaders(
        `public, max-age=${PUBLIC_CACHE_TTL_SECONDS}, stale-while-revalidate=600`,
        cached.hit ? 'HIT' : 'MISS'
      ),
    });
  } catch (err) {
    if (err instanceof NotPublicSkillError) {
      return json(
        { error: 'Skill not found' },
        { status: 404, headers: responseHeaders('no-store', 'BYPASS') }
      );
    }
    console.error('Error fetching skill security report:', err);
    return json(
      { error: 'Failed to fetch security report' },
      { status: 500, headers: responseHeaders('no-store', 'BYPASS') }
    );
  }
};

export const OPTIONS: RequestHandler = async () => {
  return new Response(null, {
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, User-Agent',
      'Access-Control-Max-Age': '86400',
    },
  });
};
