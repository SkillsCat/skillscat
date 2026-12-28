import type { D1Database } from '@cloudflare/workers-types';
import {
  getSecurityRiskLevel,
  getVirusTotalOverride,
  isSkillSecurityBlocked,
  normalizeVirusTotalStats,
  type SecurityRiskLevel,
} from './index';

export type SkillSecurityScanStatus = 'completed' | 'pending' | 'running' | 'blocked' | 'unscanned';

export interface SkillSecurityGateInfo {
  status: SkillSecurityScanStatus;
  riskLevel: SecurityRiskLevel | null;
  vtRiskLevel: SecurityRiskLevel | null;
  reportRiskLevel: SecurityRiskLevel | null;
  contentFingerprint: string | null;
  blocked: boolean;
}

interface SecurityStateGateRow {
  skillId: string;
  status: string | null;
  currentRiskLevel: string | null;
  reportRiskLevel: string | null;
  vtLastStats: string | null;
  contentFingerprint: string | null;
}

const D1_SAFE_IN_CLAUSE_BATCH_SIZE = 90;
const securityStateTableSupport = new WeakMap<object, boolean>();

function normalizeRiskLevel(value: string | null | undefined): SecurityRiskLevel | null {
  if (value === 'low' || value === 'mid' || value === 'high' || value === 'fatal') {
    return value;
  }
  return null;
}

function normalizeStatus(value: string | null | undefined): SkillSecurityScanStatus {
  if (value === 'completed' || value === 'pending' || value === 'running' || value === 'blocked') {
    return value;
  }
  return 'unscanned';
}

function parseVtStats(raw: string | null | undefined) {
  if (!raw) return null;
  try {
    return normalizeVirusTotalStats(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function buildSkillSecurityGateInfo(row: {
  status?: string | null;
  currentRiskLevel?: string | null;
  reportRiskLevel?: string | null;
  vtLastStats?: string | null;
  contentFingerprint?: string | null;
}): SkillSecurityGateInfo {
  const riskLevel = normalizeRiskLevel(row.currentRiskLevel);
  const reportRiskLevel = normalizeRiskLevel(row.reportRiskLevel);
  const vtStats = parseVtStats(row.vtLastStats);
  const vtRiskLevel = vtStats ? getSecurityRiskLevel(getVirusTotalOverride(vtStats)) : null;
  const blocked = isSkillSecurityBlocked({
    riskLevel,
    reportRiskLevel,
    vtStats,
  });

  return {
    status: normalizeStatus(row.status),
    riskLevel,
    vtRiskLevel,
    reportRiskLevel,
    contentFingerprint: row.contentFingerprint?.trim() || null,
    blocked,
  };
}

/**
 * Load security gate metadata for a bounded list of skill IDs using primary-key
 * lookups only (never scans skill_security_state). Gracefully returns an empty
 * map if a minimal unit-test SQLite database does not include the table.
 */
export async function loadSkillSecurityGateMap(
  db: D1Database | undefined,
  skillIds: readonly string[]
): Promise<{ supported: boolean; map: Map<string, SkillSecurityGateInfo> }> {
  const map = new Map<string, SkillSecurityGateInfo>();
  if (!db || skillIds.length === 0) {
    return { supported: false, map };
  }

  const dbKey = db as unknown as object;
  if (securityStateTableSupport.get(dbKey) === false) {
    return { supported: false, map };
  }

  const uniqueIds = Array.from(new Set(skillIds.filter(Boolean)));
  if (uniqueIds.length === 0) {
    return { supported: true, map };
  }

  try {
    for (let offset = 0; offset < uniqueIds.length; offset += D1_SAFE_IN_CLAUSE_BATCH_SIZE) {
      const chunk = uniqueIds.slice(offset, offset + D1_SAFE_IN_CLAUSE_BATCH_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      const result = await db.prepare(`
        SELECT
          skill_id AS skillId,
          status,
          current_risk_level AS currentRiskLevel,
          report_risk_level AS reportRiskLevel,
          vt_last_stats AS vtLastStats,
          content_fingerprint AS contentFingerprint
        FROM skill_security_state
        WHERE skill_id IN (${placeholders})
      `)
        .bind(...chunk)
        .all<SecurityStateGateRow>();

      for (const row of result.results || []) {
        map.set(row.skillId, buildSkillSecurityGateInfo(row));
      }
    }
    securityStateTableSupport.set(dbKey, true);
    return { supported: true, map };
  } catch (error) {
    // A transient D1 failure must not disable the gate for the isolate.
    if (!/no such table.*skill_security_state/i.test(String(error))) throw error;
    securityStateTableSupport.set(dbKey, false);
    return { supported: false, map };
  }
}

export interface SecurityGateJoinColumns {
  securityRiskLevel?: string | null;
  securityReportRiskLevel?: string | null;
  securityVtLastStats?: string | null;
}

export function isSecurityRowBlocked(row: SecurityGateJoinColumns): boolean {
  if (
    row.securityRiskLevel === undefined
    && row.securityReportRiskLevel === undefined
    && row.securityVtLastStats === undefined
  ) {
    return false;
  }
  return buildSkillSecurityGateInfo({
    currentRiskLevel: row.securityRiskLevel,
    reportRiskLevel: row.securityReportRiskLevel,
    vtLastStats: row.securityVtLastStats,
  }).blocked;
}

export function stripSecurityGateColumns<T extends SecurityGateJoinColumns>(
  row: T
): Omit<T, keyof SecurityGateJoinColumns> {
  const {
    securityRiskLevel: _risk,
    securityReportRiskLevel: _report,
    securityVtLastStats: _vt,
    ...rest
  } = row;
  return rest;
}

export async function queryAllWithSecurityGate<T extends SecurityGateJoinColumns>(
  db: D1Database,
  withSecuritySql: string,
  fallbackSql: string,
  bindings: readonly unknown[]
): Promise<Array<Omit<T, keyof SecurityGateJoinColumns>>> {
  const dbKey = db as unknown as object;
  if (securityStateTableSupport.get(dbKey) === false) {
    const fallback = await db.prepare(fallbackSql).bind(...bindings).all<T>();
    return (fallback.results || []).map(stripSecurityGateColumns);
  }

  try {
    const result = await db.prepare(withSecuritySql).bind(...bindings).all<T>();
    securityStateTableSupport.set(dbKey, true);
    return (result.results || [])
      .filter((row) => !isSecurityRowBlocked(row))
      .map(stripSecurityGateColumns);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!/no such table.*skill_security_state/i.test(message)) {
      throw error;
    }
    securityStateTableSupport.set(dbKey, false);
    const fallback = await db.prepare(fallbackSql).bind(...bindings).all<T>();
    return (fallback.results || []).map(stripSecurityGateColumns);
  }
}

export async function filterUnblockedSkills<T extends { id: string }>(
  db: D1Database | undefined,
  rows: readonly T[]
): Promise<T[]> {
  if (!db || rows.length === 0) {
    return [...rows];
  }
  const { supported, map } = await loadSkillSecurityGateMap(
    db,
    rows.map((row) => row.id)
  );
  if (!supported || map.size === 0) {
    return [...rows];
  }
  return rows.filter((row) => !map.get(row.id)?.blocked);
}
