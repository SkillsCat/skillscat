interface ExpiringValue {
  value: string;
  expiresAtEpochMs?: number;
}

interface StoredNumber {
  value: number;
  expiresAtEpochMs?: number;
}

interface StoredCounter {
  bucket: number;
  penaltyLevel: number;
  count: number;
  expiresAtEpochMs?: number;
}

interface StoredViolations {
  bucket: number;
  count: number;
  expiresAtEpochMs?: number;
}

interface StoredGitHubRateLimitReservation {
  snapshotFingerprint: string;
  reserved: number;
  expiresAtEpochMs?: number;
}

interface GitHubRateLimitBudgetBody {
  keys: string[];
  reservationKey: string;
  bucket: 'rest' | 'search' | 'repo_search' | 'graphql';
  requestCost: number;
  reservePerToken: number;
  maxAgeMs: number;
}

interface ParsedGitHubRateLimitSnapshot {
  key: string;
  remaining: number;
  used: number;
  resetAtEpochSec: number;
  updatedAtEpochMs: number;
}

interface RateLimitCheckBody {
  key: string;
  config: {
    limit: number;
    windowSeconds: number;
    prefix?: string;
  };
  options?: {
    burstViolationWindowSeconds?: number;
    burstViolationThreshold?: number;
    maxPenaltyLevel?: number;
    penaltyTtlLevel1Seconds?: number;
    penaltyTtlLevel2Seconds?: number;
    penaltyTtlLevel3Seconds?: number;
  };
  nowEpochSec?: number;
}

interface CleanupCursor {
  startAfter: string;
}

const BURST_VIOLATION_WINDOW_SECONDS = 120;
const BURST_VIOLATION_THRESHOLD = 3;
const MAX_PENALTY_LEVEL = 3;
const PENALTY_TTL_SECONDS: Record<number, number> = {
  1: 5 * 60,
  2: 15 * 60,
  3: 30 * 60,
};
const CLEANUP_CURSOR_KEY = '__maintenance:expiry-cleanup-cursor:v1';
const CLEANUP_BATCH_SIZE = 256;
const STORAGE_DELETE_BATCH_SIZE = 128;
const CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;
const CLEANUP_BACKLOG_INTERVAL_MS = 5 * 60 * 1000;
const CLEANUP_FAILURE_INTERVAL_MS = 60 * 60 * 1000;

function jsonResponse(body: unknown, status: number = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
    },
  });
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function shallowJsonEqual(
  left: Record<string, unknown>,
  right: Record<string, unknown>,
  ignoreFields: Set<string>
): boolean {
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) {
    if (ignoreFields.has(key)) continue;
    if (left[key] !== right[key]) return false;
  }

  return true;
}

function toPositiveInt(value: number | undefined, fallback: number): number {
  if (!Number.isFinite(value) || typeof value !== 'number') return fallback;
  return value > 0 ? Math.floor(value) : fallback;
}

function getPenaltyTtlSeconds(
  level: number,
  ttlLevel1: number,
  ttlLevel2: number,
  ttlLevel3: number
): number {
  if (level <= 1) return ttlLevel1;
  if (level === 2) return ttlLevel2;
  return ttlLevel3;
}

function isExpired(expiresAtEpochMs: number | undefined, nowMs: number): boolean {
  return Number.isFinite(expiresAtEpochMs) && Number(expiresAtEpochMs) <= nowMs;
}

function parseExpirationMs(body: Record<string, unknown>, nowMs: number): number | undefined {
  const expiration = Number(body.expiration);
  if (Number.isFinite(expiration) && expiration > 0) {
    return Math.floor(expiration * 1000);
  }

  const expirationTtl = Number(body.expirationTtl);
  if (Number.isFinite(expirationTtl) && expirationTtl > 0) {
    return nowMs + Math.floor(expirationTtl * 1000);
  }

  return undefined;
}

export class SkillscatStateDurableObject {
  constructor(private readonly state: DurableObjectState) {
    const blockConcurrencyWhile = this.state.blockConcurrencyWhile?.bind(this.state);
    if (blockConcurrencyWhile) {
      void blockConcurrencyWhile(async () => {
        try {
          const existingAlarm = await this.state.storage.getAlarm();
          if (existingAlarm === null) {
            await this.state.storage.setAlarm(Date.now() + CLEANUP_INTERVAL_MS);
          }
        } catch (error) {
          console.error('Failed to schedule state Durable Object expiry cleanup:', error);
        }
      });
    }
  }

  async alarm(): Promise<void> {
    let nextIntervalMs = CLEANUP_INTERVAL_MS;

    try {
      if (await this.cleanupExpiredStorageBatch()) {
        nextIntervalMs = CLEANUP_BACKLOG_INTERVAL_MS;
      }
    } catch (error) {
      console.error('State Durable Object expiry cleanup failed:', error);
      nextIntervalMs = CLEANUP_FAILURE_INTERVAL_MS;
    } finally {
      await this.state.storage.setAlarm(Date.now() + nextIntervalMs);
    }
  }

  async fetch(request: Request): Promise<Response> {
    if (request.method !== 'POST') {
      return jsonResponse({ error: 'method_not_allowed' }, 405);
    }

    const operation = new URL(request.url).pathname.replace(/^\/+/, '');
    const body = await request.json().catch(() => null);

    if (!isObject(body)) {
      return jsonResponse({ error: 'invalid_json' }, 400);
    }

    switch (operation) {
      case 'kv/get':
        return this.handleKvGet(body);
      case 'kv/getMany':
        return this.handleKvGetMany(body);
      case 'kv/put':
        return this.handleKvPut(body);
      case 'kv/putIfChanged':
        return this.handleKvPutIfChanged(body);
      case 'kv/delete':
        return this.handleKvDelete(body);
      case 'github-rate-limit/reserve':
        return this.handleGitHubRateLimitReserve(body);
      case 'rate-limit/check':
        return this.handleRateLimitCheck(body);
      default:
        return jsonResponse({ error: 'unknown_operation' }, 404);
    }
  }

  private async cleanupExpiredStorageBatch(): Promise<boolean> {
    const nowMs = Date.now();
    const cursor = await this.state.storage.get<CleanupCursor>(CLEANUP_CURSOR_KEY);
    const records = await this.state.storage.list<unknown>({
      startAfter: cursor?.startAfter,
      limit: CLEANUP_BATCH_SIZE,
    });
    const keys = [...records.keys()];
    const expiredKeys: string[] = [];

    for (const [key, value] of records) {
      if (key === CLEANUP_CURSOR_KEY || !isObject(value)) {
        continue;
      }

      const expiresAtEpochMs = Number(value.expiresAtEpochMs);
      if (Number.isFinite(expiresAtEpochMs) && expiresAtEpochMs <= nowMs) {
        expiredKeys.push(key);
      }
    }

    if (expiredKeys.length > 0) {
      for (let index = 0; index < expiredKeys.length; index += STORAGE_DELETE_BATCH_SIZE) {
        await this.state.storage.delete(
          expiredKeys.slice(index, index + STORAGE_DELETE_BATCH_SIZE)
        );
      }
    }

    const hasMore = records.size === CLEANUP_BATCH_SIZE;
    const lastKey = keys.at(-1);
    if (hasMore && lastKey) {
      await this.state.storage.put<CleanupCursor>(CLEANUP_CURSOR_KEY, {
        startAfter: lastKey,
      });
    } else if (cursor) {
      await this.state.storage.delete(CLEANUP_CURSOR_KEY);
    }

    return hasMore;
  }

  private async handleKvGet(body: Record<string, unknown>): Promise<Response> {
    const key = typeof body.key === 'string' ? body.key : '';
    if (!key) {
      return jsonResponse({ error: 'missing_key' }, 400);
    }

    const record = await this.state.storage.get<ExpiringValue>(`kv:${key}`);
    const nowMs = Date.now();
    if (!record || isExpired(record.expiresAtEpochMs, nowMs)) {
      return jsonResponse({ value: null });
    }

    return jsonResponse({ value: record.value });
  }

  private async handleKvGetMany(body: Record<string, unknown>): Promise<Response> {
    const requestedKeys = Array.isArray(body.keys) ? body.keys : [];
    const keys = requestedKeys.map((key) =>
      typeof key === 'string' && key.length > 0 ? key : null
    );
    if (keys.every((key) => key === null)) {
      return jsonResponse({ error: 'missing_keys' }, 400);
    }

    // values 与请求 keys 严格按位对齐,非法 key 返回 null,避免客户端错位解析。
    const validKeys = keys.filter((key): key is string => key !== null);
    const records = await this.state.storage.get<ExpiringValue>(validKeys.map((key) => `kv:${key}`));
    const nowMs = Date.now();
    const values = keys.map((key) => {
      if (key === null) {
        return null;
      }

      const record = records.get(`kv:${key}`);
      if (!record || isExpired(record.expiresAtEpochMs, nowMs)) {
        return null;
      }

      return record.value;
    });

    return jsonResponse({ values });
  }

  private async handleKvPut(body: Record<string, unknown>): Promise<Response> {
    const key = typeof body.key === 'string' ? body.key : '';
    const value = typeof body.value === 'string' ? body.value : null;
    if (!key || value === null) {
      return jsonResponse({ error: 'invalid_put' }, 400);
    }

    const nowMs = Date.now();
    await this.state.storage.put<ExpiringValue>(`kv:${key}`, {
      value,
      expiresAtEpochMs: parseExpirationMs(body, nowMs),
    });

    return jsonResponse({ ok: true });
  }

  private async handleKvDelete(body: Record<string, unknown>): Promise<Response> {
    const key = typeof body.key === 'string' ? body.key : '';
    if (!key) {
      return jsonResponse({ error: 'missing_key' }, 400);
    }

    await this.state.storage.delete(`kv:${key}`);
    return jsonResponse({ ok: true });
  }

  /**
   * 条件写入:旧值与新值 JSON 浅层等价(忽略 ignoreFields)且旧值仍在 noopWithinMs
   * 窗口内时跳过写入。把客户端"读-判重-写"两次 DO 请求合并为一次,缩短 active 时长。
   */
  private async handleKvPutIfChanged(body: Record<string, unknown>): Promise<Response> {
    const key = typeof body.key === 'string' ? body.key : '';
    const value = typeof body.value === 'string' ? body.value : null;
    if (!key || value === null) {
      return jsonResponse({ error: 'invalid_put' }, 400);
    }

    const nowMs = Date.now();
    const storageKey = `kv:${key}`;
    const existing = await this.state.storage.get<ExpiringValue>(storageKey);

    if (existing && !isExpired(existing.expiresAtEpochMs, nowMs)) {
      const ignoreFields = new Set(
        Array.isArray(body.ignoreFields)
          ? body.ignoreFields.filter((field): field is string => typeof field === 'string')
          : []
      );
      const noopWithinMs = toPositiveInt(
        typeof body.noopWithinMs === 'number' ? body.noopWithinMs : undefined,
        0
      );
      const updatedAtField = typeof body.updatedAtField === 'string' && body.updatedAtField
        ? body.updatedAtField
        : 'updatedAtEpochMs';

      const existingJson = parseJsonObject(existing.value);
      const nextJson = parseJsonObject(value);
      if (
        existingJson
        && nextJson
        && noopWithinMs > 0
        && shallowJsonEqual(existingJson, nextJson, ignoreFields)
      ) {
        const updatedAt = Number(existingJson[updatedAtField]);
        if (Number.isFinite(updatedAt) && nowMs - updatedAt < noopWithinMs) {
          return jsonResponse({ written: false, value: existing.value });
        }
      }
    }

    await this.state.storage.put<ExpiringValue>(storageKey, {
      value,
      expiresAtEpochMs: parseExpirationMs(body, nowMs),
    });

    return jsonResponse({ written: true, value });
  }

  private async handleGitHubRateLimitReserve(body: Record<string, unknown>): Promise<Response> {
    const input = body as unknown as GitHubRateLimitBudgetBody;
    const keys = Array.isArray(input.keys)
      ? [...new Set(input.keys.filter((key): key is string => typeof key === 'string' && key.length > 0))]
      : [];
    const reservationKey = typeof input.reservationKey === 'string' ? input.reservationKey : '';
    const bucket = input.bucket;
    const requestCost = Number(input.requestCost);
    const reservePerToken = Number(input.reservePerToken);
    const maxAgeMs = Number(input.maxAgeMs);

    if (
      keys.length === 0
      || keys.length > 100
      || !reservationKey
      || reservationKey.length > 1800
      || !['rest', 'search', 'repo_search', 'graphql'].includes(bucket)
      || !Number.isFinite(requestCost)
      || requestCost < 0
      || !Number.isFinite(reservePerToken)
      || reservePerToken < 0
      || !Number.isFinite(maxAgeMs)
      || maxAgeMs <= 0
    ) {
      return jsonResponse({ error: 'invalid_github_rate_limit_reservation' }, 400);
    }

    const normalizedRequestCost = Math.floor(requestCost);
    const normalizedReservePerToken = Math.floor(reservePerToken);
    const normalizedMaxAgeMs = Math.floor(maxAgeMs);
    const nowMs = Date.now();
    const reservationStorageKey = `github-rate-limit-reservation:${reservationKey}`;
    const snapshotStorageKeys = keys.map((key) => `kv:${key}`);

    const result = await this.state.storage.transaction(async (transaction) => {
      const stored = await transaction.get<ExpiringValue | StoredGitHubRateLimitReservation>([
        ...snapshotStorageKeys,
        reservationStorageKey,
      ]);
      const snapshots: ParsedGitHubRateLimitSnapshot[] = [];
      let hasMissingSnapshot = false;
      let hasStaleSnapshot = false;

      for (let index = 0; index < keys.length; index++) {
        const record = stored.get(snapshotStorageKeys[index]) as ExpiringValue | undefined;
        if (!record || isExpired(record.expiresAtEpochMs, nowMs)) {
          hasMissingSnapshot = true;
          continue;
        }

        const parsed = parseJsonObject(record.value);
        const remaining = Number(parsed?.remaining);
        const used = Number(parsed?.used);
        const resetAtEpochSec = Number(parsed?.resetAtEpochSec);
        const updatedAtEpochMs = Number(parsed?.updatedAtEpochMs);
        if (
          parsed?.bucket !== bucket
          || ![remaining, used, resetAtEpochSec, updatedAtEpochMs].every(Number.isFinite)
        ) {
          hasMissingSnapshot = true;
          continue;
        }

        if (
          resetAtEpochSec * 1000 <= nowMs
          || updatedAtEpochMs + normalizedMaxAgeMs <= nowMs
        ) {
          hasStaleSnapshot = true;
        }

        snapshots.push({
          key: keys[index],
          remaining: Math.max(0, Math.floor(remaining)),
          used: Math.max(0, Math.floor(used)),
          resetAtEpochSec: Math.floor(resetAtEpochSec),
          updatedAtEpochMs: Math.floor(updatedAtEpochMs),
        });
      }

      if (hasMissingSnapshot || snapshots.length !== keys.length) {
        return {
          allowed: false,
          status: 'missing' as const,
          remaining: null,
          required: null,
          resetAtEpochSec: null,
          retryAtEpochSec: null,
        };
      }

      const earliestResetAtEpochSec = snapshots.reduce(
        (earliest, snapshot) => Math.min(earliest, snapshot.resetAtEpochSec),
        Number.POSITIVE_INFINITY
      );
      const earliestRefreshAtEpochSec = Math.ceil(snapshots.reduce(
        (earliest, snapshot) => Math.min(
          earliest,
          snapshot.updatedAtEpochMs + normalizedMaxAgeMs
        ),
        Number.POSITIVE_INFINITY
      ) / 1000);

      if (hasStaleSnapshot) {
        return {
          allowed: false,
          status: 'stale' as const,
          remaining: null,
          required: null,
          resetAtEpochSec: earliestResetAtEpochSec,
          retryAtEpochSec: Math.floor(nowMs / 1000),
        };
      }

      const snapshotFingerprint = JSON.stringify(snapshots.map((snapshot) => [
        snapshot.key,
        snapshot.remaining,
        snapshot.used,
        snapshot.resetAtEpochSec,
        snapshot.updatedAtEpochMs,
      ]));
      const existingReservation = stored.get(reservationStorageKey) as StoredGitHubRateLimitReservation | undefined;
      const alreadyReserved = existingReservation
        && !isExpired(existingReservation.expiresAtEpochMs, nowMs)
        && existingReservation.snapshotFingerprint === snapshotFingerprint
        ? Math.max(0, Math.floor(Number(existingReservation.reserved)))
        : 0;
      const snapshotRemaining = snapshots.reduce((sum, snapshot) => sum + snapshot.remaining, 0);
      const effectiveRemaining = Math.max(0, snapshotRemaining - alreadyReserved);
      const required = (normalizedReservePerToken * snapshots.length) + normalizedRequestCost;
      const retryAtEpochSec = Math.min(earliestResetAtEpochSec, earliestRefreshAtEpochSec);

      if (effectiveRemaining < required) {
        return {
          allowed: false,
          status: 'insufficient' as const,
          remaining: effectiveRemaining,
          required,
          resetAtEpochSec: earliestResetAtEpochSec,
          retryAtEpochSec,
        };
      }

      if (normalizedRequestCost > 0) {
        await transaction.put<StoredGitHubRateLimitReservation>(reservationStorageKey, {
          snapshotFingerprint,
          reserved: alreadyReserved + normalizedRequestCost,
          expiresAtEpochMs: earliestResetAtEpochSec * 1000 + 10 * 60 * 1000,
        });
      }

      return {
        allowed: true,
        status: 'allowed' as const,
        remaining: Math.max(0, effectiveRemaining - normalizedRequestCost),
        required,
        resetAtEpochSec: earliestResetAtEpochSec,
        retryAtEpochSec,
      };
    });

    return jsonResponse(result);
  }

  private async handleRateLimitCheck(body: Record<string, unknown>): Promise<Response> {
    const input = body as unknown as RateLimitCheckBody;
    const key = typeof input.key === 'string' ? input.key : '';
    const limit = Number(input.config?.limit);
    const windowSeconds = Number(input.config?.windowSeconds);
    if (!key || !Number.isFinite(limit) || limit <= 0 || !Number.isFinite(windowSeconds) || windowSeconds <= 0) {
      return jsonResponse({ error: 'invalid_rate_limit_input' }, 400);
    }

    const now = Number.isFinite(input.nowEpochSec) && Number(input.nowEpochSec) > 0
      ? Math.floor(Number(input.nowEpochSec))
      : Math.floor(Date.now() / 1000);
    const nowMs = now * 1000;
    const storageKeyPrefix = `rate-limit:${key}`;
    const baseWindowSeconds = Math.max(1, Math.floor(windowSeconds));
    const burstViolationWindowSeconds = toPositiveInt(
      input.options?.burstViolationWindowSeconds,
      BURST_VIOLATION_WINDOW_SECONDS
    );
    const burstViolationThreshold = toPositiveInt(
      input.options?.burstViolationThreshold,
      BURST_VIOLATION_THRESHOLD
    );
    const maxPenaltyLevel = toPositiveInt(input.options?.maxPenaltyLevel, MAX_PENALTY_LEVEL);
    const penaltyTtlLevel1Seconds = toPositiveInt(
      input.options?.penaltyTtlLevel1Seconds,
      PENALTY_TTL_SECONDS[1]
    );
    const penaltyTtlLevel2Seconds = toPositiveInt(
      input.options?.penaltyTtlLevel2Seconds,
      PENALTY_TTL_SECONDS[2]
    );
    const penaltyTtlLevel3Seconds = toPositiveInt(
      input.options?.penaltyTtlLevel3Seconds,
      PENALTY_TTL_SECONDS[3]
    );

    const penaltyStorageKey = `${storageKeyPrefix}:penalty`;
    const counterStorageKey = `${storageKeyPrefix}:counter`;
    // 批量读 penalty + counter:一次 storage 往返代替两次串行 await,压缩 DO active 时长。
    const stored = await this.state.storage.get<StoredNumber | StoredCounter>([
      penaltyStorageKey,
      counterStorageKey,
    ]);

    const storedPenalty = stored.get(penaltyStorageKey) as StoredNumber | undefined;
    const parsedPenalty = storedPenalty && !isExpired(storedPenalty.expiresAtEpochMs, nowMs)
      ? Number(storedPenalty.value)
      : 0;
    const penaltyLevel = Number.isFinite(parsedPenalty) && parsedPenalty > 0
      ? Math.min(maxPenaltyLevel, Math.floor(parsedPenalty))
      : 0;
    const penaltyFactor = penaltyLevel + 1;
    const effectiveLimit = Math.max(1, Math.floor(limit / penaltyFactor));
    const effectiveWindowSeconds = baseWindowSeconds * penaltyFactor;
    const windowBucket = Math.floor(now / effectiveWindowSeconds);
    const resetAt = (windowBucket + 1) * effectiveWindowSeconds;
    const counter = stored.get(counterStorageKey) as StoredCounter | undefined;
    const current = counter
      && !isExpired(counter.expiresAtEpochMs, nowMs)
      && counter.bucket === windowBucket
      && counter.penaltyLevel === penaltyLevel
      ? Math.max(0, Math.floor(Number(counter.count)))
      : 0;

    if (current >= effectiveLimit) {
      const violationBucket = Math.floor(now / burstViolationWindowSeconds);
      const violations = await this.state.storage.get<StoredViolations>(`${storageKeyPrefix}:violations`);
      const currentViolations = violations
        && !isExpired(violations.expiresAtEpochMs, nowMs)
        && violations.bucket === violationBucket
        ? Math.max(0, Math.floor(Number(violations.count)))
        : 0;
      const nextViolations = currentViolations + 1;

      // 批量写 violations(及可能的 penalty 升级):一次 storage 往返。
      const writes: Record<string, StoredViolations | StoredNumber> = {
        [`${storageKeyPrefix}:violations`]: {
          bucket: violationBucket,
          count: nextViolations,
          expiresAtEpochMs: nowMs + burstViolationWindowSeconds * 2 * 1000,
        },
      };

      if (nextViolations >= burstViolationThreshold && penaltyLevel < maxPenaltyLevel) {
        const nextPenaltyLevel = Math.min(maxPenaltyLevel, penaltyLevel + 1);
        writes[`${storageKeyPrefix}:penalty`] = {
          value: nextPenaltyLevel,
          expiresAtEpochMs: nowMs + getPenaltyTtlSeconds(
            nextPenaltyLevel,
            penaltyTtlLevel1Seconds,
            penaltyTtlLevel2Seconds,
            penaltyTtlLevel3Seconds
          ) * 1000,
        };
      }

      await this.state.storage.put(writes);

      return jsonResponse({
        allowed: false,
        remaining: 0,
        resetAt,
        limit: effectiveLimit,
        windowSeconds: effectiveWindowSeconds,
        penaltyLevel,
      });
    }

    const next = current + 1;
    await this.state.storage.put<StoredCounter>(`${storageKeyPrefix}:counter`, {
      bucket: windowBucket,
      penaltyLevel,
      count: next,
      expiresAtEpochMs: nowMs + effectiveWindowSeconds * 2 * 1000,
    });

    return jsonResponse({
      allowed: true,
      remaining: Math.max(0, effectiveLimit - next),
      resetAt,
      limit: effectiveLimit,
      windowSeconds: effectiveWindowSeconds,
      penaltyLevel,
    });
  }
}
