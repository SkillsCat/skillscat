import type { ScheduledController, ExecutionContext, VirusTotalEnv } from './shared/types';
import type { D1Database } from '@cloudflare/workers-types';
import { createLogger } from './shared/utils';
import {
  buildSkillBundleFiles,
  buildStoredZip,
  sha256Hex,
  type SecuritySkillRow,
} from './shared/security';
import {
  normalizeVirusTotalStats,
} from '../src/lib/server/security';
import {
  getGitHubRateLimitKVFromEnv,
  withGitHubRateLimitKVOverride,
} from '../src/lib/server/github-client/env';
import {
  createMemoizedDurableObjectKvStore,
  isDurableObjectKvStore,
} from '../src/lib/server/state/client';
const log = createLogger('VirusTotal');
const VT_API_BASE = 'https://www.virustotal.com/api/v3';
const DEFAULT_DAILY_REQUEST_BUDGET = 300;
const DEFAULT_MINUTE_REQUEST_BUDGET = 4;
const DEFAULT_UPLOAD_MAX_BYTES = 32 * 1024 * 1024;
const DEFAULT_VT_CLAIM_LEASE_MS = 10 * 60 * 1000;
export const VT_CANDIDATE_WINDOW = 64;
const VT_PROCESSING_LIMIT = 10;

interface PendingVirusTotalRow extends SecuritySkillRow {
  skill_id: string;
  vt_status: string;
  vt_priority: number;
  vt_analysis_id: string | null;
  vt_bundle_sha256: string | null;
  vt_next_attempt_at: number | null;
  open_security_report_count: number | null;
}

interface BudgetCounter {
  bucket: string;
  count: number;
}

const VT_BUDGET_SESSION: unique symbol = Symbol('vt-budget-session');

interface VirusTotalBudgetSession {
  getRemainingCapacity(now?: Date): Promise<number>;
  hasCapacity(amount?: number, now?: Date): Promise<boolean>;
  tryConsume(amount?: number, now?: Date): Promise<boolean>;
  flush(): Promise<void>;
}

type VirusTotalRuntimeEnv = VirusTotalEnv & {
  [VT_BUDGET_SESSION]?: VirusTotalBudgetSession;
};

function hasBytes<T extends { bytes?: Uint8Array }>(file: T): file is T & { bytes: Uint8Array } {
  return Boolean(file.bytes);
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(raw || '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function formatDayKey(now: Date): string {
  return now.toISOString().slice(0, 10);
}

function formatMinuteKey(now: Date): string {
  return now.toISOString().slice(0, 16);
}

async function getBudgetCount(kv: KVNamespace, key: string, bucket: string): Promise<number> {
  const value = await kv.get(key);
  if (!value) return 0;

  try {
    const parsed = JSON.parse(value) as Partial<BudgetCounter>;
    if (parsed.bucket !== bucket) return 0;
    const count = Number(parsed.count);
    return Number.isFinite(count) && count >= 0 ? count : 0;
  } catch {
    const parsed = Number.parseInt(value, 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  }
}

async function incrementBudget(
  kv: KVNamespace,
  key: string,
  bucket: string,
  value: number,
  ttlSeconds: number
): Promise<void> {
  await kv.put(key, JSON.stringify({ bucket, count: value } satisfies BudgetCounter), { expirationTtl: ttlSeconds });
}

function getVirusTotalBudgetStore(env: VirusTotalEnv): KVNamespace {
  return env.KV;
}

async function createVirusTotalBudgetSession(
  env: VirusTotalEnv,
  initialNow: Date = new Date()
): Promise<VirusTotalBudgetSession> {
  const dailyLimit = parsePositiveInt(env.VT_DAILY_REQUEST_BUDGET, DEFAULT_DAILY_REQUEST_BUDGET);
  const minuteLimit = parsePositiveInt(env.VT_MINUTE_REQUEST_BUDGET, DEFAULT_MINUTE_REQUEST_BUDGET);
  const budgetStore = getVirusTotalBudgetStore(env);
  const dayKey = 'vt:budget:day';
  const minuteKey = 'vt:budget:minute';

  let dayBucket = formatDayKey(initialNow);
  let minuteBucket = formatMinuteKey(initialNow);
  let [dayCount, minuteCount] = await Promise.all([
    getBudgetCount(budgetStore, dayKey, dayBucket),
    getBudgetCount(budgetStore, minuteKey, minuteBucket),
  ]);
  let dayDirty = false;
  let minuteDirty = false;

  const flush = async (): Promise<void> => {
    const writes: Promise<void>[] = [];
    if (dayDirty) {
      dayDirty = false;
      writes.push(incrementBudget(budgetStore, dayKey, dayBucket, dayCount, 2 * 24 * 60 * 60));
    }
    if (minuteDirty) {
      minuteDirty = false;
      writes.push(incrementBudget(budgetStore, minuteKey, minuteBucket, minuteCount, 5 * 60));
    }
    if (writes.length > 0) {
      await Promise.all(writes);
    }
  };

  const syncBuckets = async (now: Date): Promise<void> => {
    const nextDayBucket = formatDayKey(now);
    const nextMinuteBucket = formatMinuteKey(now);
    if (nextDayBucket === dayBucket && nextMinuteBucket === minuteBucket) {
      return;
    }

    await flush();
    if (nextDayBucket !== dayBucket) {
      dayBucket = nextDayBucket;
      dayCount = await getBudgetCount(budgetStore, dayKey, dayBucket);
    }
    if (nextMinuteBucket !== minuteBucket) {
      minuteBucket = nextMinuteBucket;
      minuteCount = await getBudgetCount(budgetStore, minuteKey, minuteBucket);
    }
  };

  return {
    async getRemainingCapacity(now: Date = new Date()): Promise<number> {
      await syncBuckets(now);
      return Math.max(0, Math.min(dailyLimit - dayCount, minuteLimit - minuteCount));
    },
    async hasCapacity(amount: number = 1, now: Date = new Date()): Promise<boolean> {
      await syncBuckets(now);
      return dayCount + amount <= dailyLimit && minuteCount + amount <= minuteLimit;
    },
    async tryConsume(amount: number = 1, now: Date = new Date()): Promise<boolean> {
      await syncBuckets(now);
      if (dayCount + amount > dailyLimit || minuteCount + amount > minuteLimit) {
        return false;
      }
      dayCount += amount;
      minuteCount += amount;
      dayDirty = true;
      minuteDirty = true;
      return true;
    },
    flush,
  };
}

export async function tryConsumeBudget(env: VirusTotalEnv, amount: number = 1): Promise<boolean> {
  const session = (env as VirusTotalRuntimeEnv)[VT_BUDGET_SESSION];
  if (session) {
    return session.tryConsume(amount);
  }

  const now = new Date();
  const dayBucket = formatDayKey(now);
  const minuteBucket = formatMinuteKey(now);
  const dayKey = 'vt:budget:day';
  const minuteKey = 'vt:budget:minute';
  const dailyLimit = parsePositiveInt(env.VT_DAILY_REQUEST_BUDGET, DEFAULT_DAILY_REQUEST_BUDGET);
  const minuteLimit = parsePositiveInt(env.VT_MINUTE_REQUEST_BUDGET, DEFAULT_MINUTE_REQUEST_BUDGET);
  const budgetStore = getVirusTotalBudgetStore(env);

  const [dayCount, minuteCount] = await Promise.all([
    getBudgetCount(budgetStore, dayKey, dayBucket),
    getBudgetCount(budgetStore, minuteKey, minuteBucket),
  ]);

  if (dayCount + amount > dailyLimit || minuteCount + amount > minuteLimit) {
    return false;
  }

  await Promise.all([
    incrementBudget(budgetStore, dayKey, dayBucket, dayCount + amount, 2 * 24 * 60 * 60),
    incrementBudget(budgetStore, minuteKey, minuteBucket, minuteCount + amount, 5 * 60),
  ]);
  return true;
}

/**
 * Check whether the next VirusTotal request can fit in the current budget
 * without reserving it. This prevents expensive bundle reads when the worker
 * is already rate limited; the consuming check still happens immediately
 * before the actual API request.
 */
export async function hasBudgetCapacity(env: VirusTotalEnv, amount: number = 1): Promise<boolean> {
  const session = (env as VirusTotalRuntimeEnv)[VT_BUDGET_SESSION];
  if (session) {
    return session.hasCapacity(amount);
  }

  const now = new Date();
  const dayBucket = formatDayKey(now);
  const minuteBucket = formatMinuteKey(now);
  const dailyLimit = parsePositiveInt(env.VT_DAILY_REQUEST_BUDGET, DEFAULT_DAILY_REQUEST_BUDGET);
  const minuteLimit = parsePositiveInt(env.VT_MINUTE_REQUEST_BUDGET, DEFAULT_MINUTE_REQUEST_BUDGET);
  const budgetStore = getVirusTotalBudgetStore(env);

  const [dayCount, minuteCount] = await Promise.all([
    getBudgetCount(budgetStore, 'vt:budget:day', dayBucket),
    getBudgetCount(budgetStore, 'vt:budget:minute', minuteBucket),
  ]);

  return dayCount + amount <= dailyLimit && minuteCount + amount <= minuteLimit;
}

function buildHeaders(apiKey: string): HeadersInit {
  return {
    'x-apikey': apiKey,
  };
}

export function toZipBlobPart(bytes: Uint8Array): BlobPart {
  if (
    bytes.buffer instanceof ArrayBuffer
    && bytes.byteOffset === 0
    && bytes.byteLength === bytes.buffer.byteLength
  ) {
    return bytes as unknown as BlobPart;
  }
  if (bytes.buffer instanceof ArrayBuffer) {
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  }

  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export function parseRetryAfterMs(response: Response): number {
  const header = response.headers.get('retry-after');
  if (!header) return 15 * 60 * 1000;
  const seconds = Number.parseInt(header, 10);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return seconds * 1000;
  }
  const parsed = Date.parse(header);
  if (Number.isFinite(parsed)) {
    return Math.max(15_000, parsed - Date.now());
  }
  return 15 * 60 * 1000;
}

async function updateVirusTotalState(
  db: D1Database,
  params: {
    skillId: string;
    status: string;
    bundleSha256?: string | null;
    bundleSize?: number | null;
    analysisId?: string | null;
    stats?: string | null;
    nextAttemptAt?: number | null;
    lastAttemptAt?: number | null;
    lastSubmittedAt?: number | null;
    lastCompletedAt?: number | null;
    eligibility?: string;
    errorMessage?: string | null;
  }
): Promise<void> {
  const now = Date.now();
  await db.prepare(`
    UPDATE skill_security_state
    SET vt_status = ?,
        vt_bundle_sha256 = COALESCE(?, vt_bundle_sha256),
        vt_bundle_size = COALESCE(?, vt_bundle_size),
        vt_analysis_id = ?,
        vt_last_stats = ?,
        vt_next_attempt_at = ?,
        vt_last_attempt_at = ?,
        vt_last_submitted_at = ?,
        vt_last_completed_at = ?,
        vt_eligibility = COALESCE(?, vt_eligibility),
        last_error = ?,
        last_error_at = CASE WHEN ? IS NULL THEN last_error_at ELSE ? END,
        updated_at = ?
    WHERE skill_id = ?
  `)
    .bind(
      params.status,
      params.bundleSha256 ?? null,
      params.bundleSize ?? null,
      params.analysisId ?? null,
      params.stats ?? null,
      params.nextAttemptAt ?? null,
      params.lastAttemptAt ?? now,
      params.lastSubmittedAt ?? null,
      params.lastCompletedAt ?? null,
      params.eligibility ?? null,
      params.errorMessage ?? null,
      params.errorMessage ?? null,
      params.errorMessage ? now : null,
      now,
      params.skillId,
    )
    .run();
}

export async function loadPendingSkills(
  db: D1Database,
  now: number,
  limit: number = VT_PROCESSING_LIMIT
): Promise<PendingVirusTotalRow[]> {
  const hydrationLimit = Math.max(0, Math.min(VT_PROCESSING_LIMIT, Math.trunc(limit)));
  if (hydrationLimit === 0) return [];
  // Bound reads before joining or sorting by skill popularity. Global priority
  // sorting made LIMIT 10 scan the entire backlog on every minute's cron.
  // An oldest-due window ensures progress; a separate priority window lets
  // newly urgent work bypass an old backlog. Both windows have fixed limits.
  const candidates = await db.prepare(`
    SELECT skill_id, vt_priority, open_security_report_count, updated_at
    FROM skill_security_state INDEXED BY skill_security_state_vt_queue_due_idx
    WHERE vt_eligibility = 'eligible'
      AND vt_status IN ('pending_lookup', 'pending_upload', 'pending_analysis_poll')
      AND (CASE WHEN vt_next_attempt_at IS NULL THEN 0 ELSE vt_next_attempt_at END) <= ?
    ORDER BY CASE WHEN vt_next_attempt_at IS NULL THEN 0 ELSE vt_next_attempt_at END, vt_priority DESC,
             open_security_report_count DESC, updated_at, skill_id
    LIMIT ${VT_CANDIDATE_WINDOW}
  `).bind(now).all<{
    skill_id: string;
    vt_priority: number;
    open_security_report_count: number;
    updated_at: number;
  }>();
  if (!candidates.results.length) return [];

  // Filter future retries AFTER the bounded priority read. Filtering in SQL
  // before LIMIT could scan an arbitrarily large future/leased backlog.
  const urgent = await db.prepare(`
    SELECT skill_id, vt_priority, open_security_report_count, updated_at, vt_next_attempt_at
    FROM skill_security_state INDEXED BY skill_security_state_vt_queue_priority_idx
    WHERE vt_eligibility = 'eligible'
      AND vt_status IN ('pending_lookup', 'pending_upload', 'pending_analysis_poll')
    ORDER BY vt_priority DESC, open_security_report_count DESC, updated_at, skill_id
    LIMIT ${VT_CANDIDATE_WINDOW}
  `).all<{
    skill_id: string;
    vt_priority: number;
    open_security_report_count: number;
    updated_at: number;
    vt_next_attempt_at: number | null;
  }>();
  const window = [...new Map([
    ...candidates.results,
    ...urgent.results.filter((row) => (row.vt_next_attempt_at ?? 0) <= now),
  ].map((row) => [row.skill_id, row])).values()];
  const candidateIds = JSON.stringify(window.map((row) => row.skill_id));
  const publicSkills = await db.prepare(`
    SELECT id, stars FROM skills INDEXED BY skills_visibility_id_idx
    WHERE visibility = 'public' AND github_hidden_visibility IS NULL AND id IN (SELECT value FROM json_each(?))
  `).bind(candidateIds).all<{ id: string; stars: number | null }>();
  const stars = new Map(publicSkills.results.map((row) => [row.id, row.stars ?? -Infinity]));
  const hiddenIds = window.filter((row) => !stars.has(row.skill_id)).map((row) => row.skill_id);
  if (hiddenIds.length) {
    // Repair stale visibility state in this bounded window so hidden entries
    // cannot permanently block the queue. Recheck visibility atomically.
    await db.prepare(`
      UPDATE skill_security_state
      SET vt_eligibility = 'skipped_visibility', vt_status = 'skipped',
          vt_priority = 0, vt_next_attempt_at = NULL, updated_at = ?
      WHERE skill_id IN (SELECT value FROM json_each(?))
        AND NOT EXISTS (
          SELECT 1 FROM skills INDEXED BY skills_visibility_id_idx
          WHERE visibility = 'public' AND github_hidden_visibility IS NULL AND id = skill_security_state.skill_id
        )
    `).bind(now, JSON.stringify(hiddenIds)).run();
  }
  const selectedIds = window.filter((row) => stars.has(row.skill_id))
    .sort((a, b) => b.vt_priority - a.vt_priority
      || b.open_security_report_count - a.open_security_report_count
      || stars.get(b.skill_id)! - stars.get(a.skill_id)!
      || a.updated_at - b.updated_at
      || a.skill_id.localeCompare(b.skill_id))
    .slice(0, hydrationLimit).map((row) => row.skill_id);
  if (!selectedIds.length) return [];

  // Hydrate large readme/file_structure fields only for the budget-capped selected IDs.
  const result = await db.prepare(`
    SELECT
      ss.skill_id,
      ss.vt_status,
      ss.vt_priority,
      ss.vt_analysis_id,
      ss.vt_bundle_sha256,
      ss.vt_next_attempt_at,
      ss.open_security_report_count,
      s.id,
      s.slug,
      s.repo_owner,
      s.repo_name,
      s.skill_path,
      s.commit_sha,
      s.readme,
      s.visibility,
      s.source_type,
      s.stars,
      s.trending_score,
      s.tier,
      s.file_structure,
      s.updated_at
    FROM skills s INDEXED BY skills_visibility_id_idx
    CROSS JOIN skill_security_state ss ON ss.skill_id = s.id
    WHERE ss.vt_eligibility = 'eligible'
      AND ss.vt_status IN ('pending_lookup', 'pending_upload', 'pending_analysis_poll')
      AND s.visibility = 'public' AND s.github_hidden_visibility IS NULL
      AND s.id IN (SELECT value FROM json_each(?))
      AND (ss.vt_next_attempt_at IS NULL OR ss.vt_next_attempt_at <= ?)
  `)
    .bind(JSON.stringify(selectedIds), now)
    .all<PendingVirusTotalRow>();

  const rowsById = new Map(result.results.map((row) => [row.skill_id, row]));
  return selectedIds.flatMap((id) => rowsById.has(id) ? [rowsById.get(id)!] : []);
}

export async function tryClaimVirusTotalWork(
  db: D1Database,
  params: {
    skillId: string;
    status: string;
    now?: number;
    leaseMs?: number;
  }
): Promise<boolean> {
  const now = params.now ?? Date.now();
  const leaseUntil = now + (params.leaseMs ?? DEFAULT_VT_CLAIM_LEASE_MS);
  const result = await db.prepare(`
    UPDATE skill_security_state
    SET vt_next_attempt_at = ?,
        updated_at = ?
    WHERE skill_id = ?
      AND vt_eligibility = 'eligible'
      AND EXISTS (
        SELECT 1 FROM skills WHERE id = skill_security_state.skill_id
          AND visibility = 'public' AND github_hidden_visibility IS NULL
      )
      AND vt_status = ?
      AND (vt_next_attempt_at IS NULL OR vt_next_attempt_at <= ?)
  `)
    .bind(leaseUntil, now, params.skillId, params.status, now)
    .run();

  return Number(result.meta?.changes || 0) > 0;
}

async function fetchFileReport(apiKey: string, sha256: string): Promise<Response> {
  return fetch(`${VT_API_BASE}/files/${sha256}`, {
    headers: buildHeaders(apiKey),
  });
}

async function fetchAnalysis(apiKey: string, analysisId: string): Promise<Response> {
  return fetch(`${VT_API_BASE}/analyses/${analysisId}`, {
    headers: buildHeaders(apiKey),
  });
}

async function uploadBundle(apiKey: string, fileName: string, zipBytes: Uint8Array): Promise<Response> {
  const form = new FormData();
  form.append('file', new Blob([toZipBlobPart(zipBytes)], { type: 'application/zip' }), fileName);
  return fetch(`${VT_API_BASE}/files`, {
    method: 'POST',
    headers: buildHeaders(apiKey),
    body: form,
  });
}

function extractAnalysisId(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const data = payload as {
    data?: {
      id?: string;
    };
  };
  return data.data?.id || null;
}

function extractFileStats(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const data = payload as {
    data?: {
      attributes?: {
        last_analysis_stats?: Record<string, number>;
      };
    };
  };
  const stats = normalizeVirusTotalStats(data.data?.attributes?.last_analysis_stats || null);
  return JSON.stringify(stats || {});
}

function extractAnalysisStatus(payload: unknown): { status: string | null; sha256: string | null } {
  if (!payload || typeof payload !== 'object') return { status: null, sha256: null };
  const data = payload as {
    data?: {
      attributes?: {
        status?: string;
      };
      meta?: {
        file_info?: {
          sha256?: string;
        };
      };
    };
    meta?: {
      file_info?: {
        sha256?: string;
      };
    };
  };

  return {
    status: data.data?.attributes?.status || null,
    sha256: data.data?.meta?.file_info?.sha256 || data.meta?.file_info?.sha256 || null,
  };
}

// A lease only prevents duplicate work. Reading R2 or waiting on a previous
// request can outlive the public revision that was selected for scanning.
async function isCurrentVirusTotalCandidate(db: D1Database, row: PendingVirusTotalRow): Promise<boolean> {
  const current = await db.prepare(`
    SELECT 1 FROM skills s JOIN skill_security_state ss ON ss.skill_id = s.id
    WHERE s.id = ? AND s.visibility = 'public' AND s.github_hidden_visibility IS NULL
      AND s.updated_at = ? AND ss.vt_eligibility = 'eligible' AND ss.vt_status = ? LIMIT 1
  `).bind(row.skill_id, row.updated_at, row.vt_status).first();
  return Boolean(current);
}

async function processPendingSkill(
  row: PendingVirusTotalRow,
  env: VirusTotalEnv
): Promise<void> {
  const apiKey = env.VIRUSTOTAL_API_KEY;
  if (!apiKey) {
    return;
  }

  const now = Date.now();
  const skill: SecuritySkillRow = {
    id: row.id,
    slug: row.slug,
    repo_owner: row.repo_owner,
    repo_name: row.repo_name,
    skill_path: row.skill_path,
    commit_sha: row.commit_sha ?? null,
    readme: row.readme,
    visibility: row.visibility,
    source_type: row.source_type,
    stars: row.stars,
    trending_score: row.trending_score,
    tier: row.tier,
    file_structure: row.file_structure,
    updated_at: row.updated_at,
  };

  let bundleSha256 = row.vt_bundle_sha256;
  let bundleBytes: Uint8Array | null = null;
  // Null until the bundle is actually read in this run, so state updates keep
  // the stored vt_bundle_size via COALESCE instead of overwriting it with 0.
  let bundleSize: number | null = null;

  // A cached SHA is enough for report lookup. Only pending uploads (or rows
  // without a SHA) need the bundle bytes before the first API call.
  if (row.vt_status !== 'pending_analysis_poll' && (!bundleSha256 || row.vt_status === 'pending_upload')) {
    if (!await hasBudgetCapacity(env, 1)) {
      return;
    }

    const bundleFiles = await buildSkillBundleFiles(skill, env);
    if (bundleFiles.length === 0) {
      await updateVirusTotalState(env.DB, {
        skillId: row.skill_id,
        status: 'skipped',
        eligibility: 'skipped_bundle_empty',
        errorMessage: null,
      });
      return;
    }

    bundleBytes = buildStoredZip(
      bundleFiles
        .filter(hasBytes)
        .map((file) => ({ path: file.path, bytes: file.bytes }))
    );
    bundleSize = bundleBytes.byteLength;
    if (bundleSize > parsePositiveInt(env.VT_UPLOAD_MAX_BYTES, DEFAULT_UPLOAD_MAX_BYTES)) {
      await updateVirusTotalState(env.DB, {
        skillId: row.skill_id,
        status: 'skipped',
        eligibility: 'skipped_size_limit',
        bundleSize,
      });
      return;
    }

    bundleSha256 = await sha256Hex(bundleBytes);
  }

  if (row.vt_status === 'pending_analysis_poll' && row.vt_analysis_id) {
    if (!await tryConsumeBudget(env, 1)) {
      return;
    }

    const analysisResponse = await fetchAnalysis(apiKey, row.vt_analysis_id);
    if (analysisResponse.status === 429) {
      await updateVirusTotalState(env.DB, {
        skillId: row.skill_id,
        status: 'pending_analysis_poll',
        nextAttemptAt: now + parseRetryAfterMs(analysisResponse),
        errorMessage: 'VirusTotal rate limited analysis polling',
      });
      return;
    }

    if (!analysisResponse.ok) {
      await updateVirusTotalState(env.DB, {
        skillId: row.skill_id,
        status: 'pending_analysis_poll',
        nextAttemptAt: now + 15 * 60 * 1000,
        errorMessage: `VirusTotal analysis polling failed: ${analysisResponse.status}`,
      });
      return;
    }

    const analysisPayload = await analysisResponse.json();
    const analysisState = extractAnalysisStatus(analysisPayload);
    bundleSha256 = analysisState.sha256 || bundleSha256;

    if (analysisState.status !== 'completed') {
      await updateVirusTotalState(env.DB, {
        skillId: row.skill_id,
        status: 'pending_analysis_poll',
        analysisId: row.vt_analysis_id,
        bundleSha256,
        nextAttemptAt: now + 5 * 60 * 1000,
        lastAttemptAt: now,
        errorMessage: null,
      });
      return;
    }
  }

  if (!bundleSha256) {
    await updateVirusTotalState(env.DB, {
      skillId: row.skill_id,
      status: 'pending_lookup',
      nextAttemptAt: now + 10 * 60 * 1000,
      errorMessage: 'Missing VT bundle sha256',
    });
    return;
  }

  if (!await isCurrentVirusTotalCandidate(env.DB, row)) return;
  if (!await tryConsumeBudget(env, 1)) {
    return;
  }

  const reportResponse = await fetchFileReport(apiKey, bundleSha256);
  if (reportResponse.status === 200) {
    const reportPayload = await reportResponse.json();
    const stats = extractFileStats(reportPayload);
    await updateVirusTotalState(env.DB, {
      skillId: row.skill_id,
      status: 'completed',
      bundleSha256,
      bundleSize,
      stats,
      nextAttemptAt: null,
      lastAttemptAt: now,
      lastCompletedAt: now,
      errorMessage: null,
    });
    return;
  }

  if (reportResponse.status === 429) {
    await updateVirusTotalState(env.DB, {
      skillId: row.skill_id,
      status: row.vt_status,
      bundleSha256,
      bundleSize,
      nextAttemptAt: now + parseRetryAfterMs(reportResponse),
      lastAttemptAt: now,
      errorMessage: 'VirusTotal rate limited report lookup',
    });
    return;
  }

  if (reportResponse.status !== 404) {
    await updateVirusTotalState(env.DB, {
      skillId: row.skill_id,
      status: row.vt_status,
      bundleSha256,
      bundleSize,
      nextAttemptAt: now + 15 * 60 * 1000,
      lastAttemptAt: now,
      errorMessage: `VirusTotal report lookup failed: ${reportResponse.status}`,
    });
    return;
  }

  if (!bundleBytes) {
    // The report lookup consumed one request. Do not read and build the bundle
    // if the upload request cannot fit in the remaining budget.
    if (!await hasBudgetCapacity(env, 1)) {
      await updateVirusTotalState(env.DB, {
        skillId: row.skill_id,
        status: 'pending_upload',
        bundleSha256,
        nextAttemptAt: now + 60 * 1000,
        lastAttemptAt: now,
        errorMessage: null,
      });
      return;
    }

    const bundleFiles = await buildSkillBundleFiles(skill, env);
    bundleBytes = buildStoredZip(
      bundleFiles
        .filter(hasBytes)
        .map((file) => ({ path: file.path, bytes: file.bytes }))
    );
    bundleSize = bundleBytes.byteLength;
  }

  if (!await isCurrentVirusTotalCandidate(env.DB, row)) return;
  if (!await tryConsumeBudget(env, 1)) {
    await updateVirusTotalState(env.DB, {
      skillId: row.skill_id,
      status: 'pending_upload',
      bundleSha256,
      bundleSize,
      nextAttemptAt: now + 60 * 1000,
      lastAttemptAt: now,
      errorMessage: null,
    });
    return;
  }

  const uploadResponse = await uploadBundle(apiKey, `${skill.slug.replace(/\//g, '-')}.zip`, bundleBytes);
  if (uploadResponse.status === 429) {
    await updateVirusTotalState(env.DB, {
      skillId: row.skill_id,
      status: 'pending_upload',
      bundleSha256,
      bundleSize,
      nextAttemptAt: now + parseRetryAfterMs(uploadResponse),
      lastAttemptAt: now,
      errorMessage: 'VirusTotal rate limited upload',
    });
    return;
  }

  if (!uploadResponse.ok) {
    const errorText = await uploadResponse.text();
    await updateVirusTotalState(env.DB, {
      skillId: row.skill_id,
      status: 'pending_upload',
      bundleSha256,
      bundleSize,
      nextAttemptAt: now + 15 * 60 * 1000,
      lastAttemptAt: now,
      errorMessage: `VirusTotal upload failed: ${uploadResponse.status} ${errorText.slice(0, 200)}`,
    });
    return;
  }

  const uploadPayload = await uploadResponse.json();
  const analysisId = extractAnalysisId(uploadPayload);
  await updateVirusTotalState(env.DB, {
    skillId: row.skill_id,
    status: 'pending_analysis_poll',
    bundleSha256,
    bundleSize,
    analysisId,
    nextAttemptAt: now + 5 * 60 * 1000,
    lastAttemptAt: now,
    lastSubmittedAt: now,
    errorMessage: null,
  });
}

export default {
  async scheduled(
    _controller: ScheduledController,
    env: VirusTotalEnv,
    _ctx: ExecutionContext
  ): Promise<void> {
    if (env.VT_ENABLED === '0' || !env.VIRUSTOTAL_API_KEY) {
      log.log('VirusTotal worker disabled or missing API key');
      return;
    }

    const sharedRateLimitKV = getGitHubRateLimitKVFromEnv(env);
    const rateLimitWrappedEnv = withGitHubRateLimitKVOverride(
      env,
      isDurableObjectKvStore(sharedRateLimitKV)
        ? createMemoizedDurableObjectKvStore(sharedRateLimitKV)
        : sharedRateLimitKV
    );

    const now = Date.now();
    const budgetSession = await createVirusTotalBudgetSession(rateLimitWrappedEnv, new Date(now));
    const runtimeEnv: VirusTotalRuntimeEnv = Object.assign({}, rateLimitWrappedEnv, {
      [VT_BUDGET_SESSION]: budgetSession,
    });

    try {
      const remainingBudget = await budgetSession.getRemainingCapacity(new Date(now));
      if (remainingBudget < 1) {
        return;
      }

      const pending = await loadPendingSkills(
        runtimeEnv.DB,
        now,
        Math.min(VT_PROCESSING_LIMIT, remainingBudget)
      );
      log.log(`Processing ${pending.length} pending VirusTotal candidates`);

      for (const row of pending) {
        try {
          if (!await hasBudgetCapacity(runtimeEnv)) break;
          const claimed = await tryClaimVirusTotalWork(runtimeEnv.DB, {
            skillId: row.skill_id,
            status: row.vt_status,
            now,
          });
          if (!claimed) {
            continue;
          }
          await processPendingSkill(row, runtimeEnv);
        } catch (error) {
          log.error(`VirusTotal processing failed for ${row.skill_id}:`, error);
          await updateVirusTotalState(runtimeEnv.DB, {
            skillId: row.skill_id,
            status: row.vt_status,
            nextAttemptAt: now + 15 * 60 * 1000,
            errorMessage: error instanceof Error ? error.message : String(error),
          });
        }
      }
    } finally {
      await budgetSession.flush();
    }
  },
};
