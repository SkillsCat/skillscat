/**
 * API Token Authentication Module
 *
 * Handles creation, validation, and revocation of API tokens
 */

import type { D1Database } from '@cloudflare/workers-types';

export interface TokenInfo {
  id: string;
  userId: string | null;
  orgId: string | null;
  principalType: 'user' | 'org';
  principalId: string;
  name: string;
  scopes: string[];
  expiresAt: number | null;
}

export interface ValidateApiTokenOptions {
  updateLastUsedAt?: boolean;
  request?: Request;
}

const TOKEN_LAST_USED_WRITE_INTERVAL_MS = 15 * 60 * 1000;
const REQUEST_TOKEN_HANDOFF_TTL_MS = 1_000;
const MAX_PENDING_HANDOFF_ENTRIES = 256;
const TEXT_ENCODER = new TextEncoder();

interface CachedTokenValidation {
  info: TokenInfo | null;
  lastUsedAt: number | null;
  lastUsedUpdated: boolean;
}

const validatedTokensByRequest = new WeakMap<Request, Map<string, CachedTokenValidation>>();
const pendingReadOnlyHandoffByDb = new WeakMap<
  D1Database,
  Map<string, { expiresAt: number; entry: CachedTokenValidation }>
>();

export function clearRequestApiTokenHandoff(
  db: D1Database | undefined,
  token?: string | null
): void {
  if (!db) return;
  if (!token) {
    pendingReadOnlyHandoffByDb.delete(db);
    return;
  }
  pendingReadOnlyHandoffByDb.get(db)?.delete(token);
}

async function maybeUpdateTokenLastUsedAt(
  db: D1Database,
  entry: CachedTokenValidation,
  now: number
): Promise<void> {
  if (!entry.info || entry.lastUsedUpdated) {
    return;
  }
  if (entry.lastUsedAt === null || entry.lastUsedAt <= now - TOKEN_LAST_USED_WRITE_INTERVAL_MS) {
    await db.prepare(`
      UPDATE api_tokens
      SET last_used_at = ?
      WHERE id = ? AND (last_used_at IS NULL OR last_used_at <= ?)
    `)
      .bind(now, entry.info.id, now - TOKEN_LAST_USED_WRITE_INTERVAL_MS)
      .run();
    entry.lastUsedUpdated = true;
    entry.lastUsedAt = now;
  }
}

function parseTokenScopes(raw: string): string[] | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) && parsed.every((scope) => typeof scope === 'string')
      ? parsed
      : null;
  } catch {
    return null;
  }
}

/**
 * Generate a cryptographically secure random token
 */
function generateToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return 'sk_' + Array.from(bytes)
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Hash a token using SHA-256
 */
async function hashToken(token: string): Promise<string> {
  const data = TEXT_ENCODER.encode(token);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Create a new API token for a user
 */
export async function createApiToken(
  userId: string,
  name: string,
  scopes: string[],
  db: D1Database,
  expiresInDays?: number
): Promise<{ token: string; tokenId: string }> {
  const token = generateToken();
  const tokenHash = await hashToken(token);
  const tokenPrefix = token.slice(0, 11); // 'sk_' + first 8 chars
  const tokenId = crypto.randomUUID();
  const now = Date.now();
  const expiresAt = expiresInDays ? now + expiresInDays * 24 * 60 * 60 * 1000 : null;

  await db.prepare(`
    INSERT INTO api_tokens (id, user_id, name, token_hash, token_prefix, scopes, expires_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `)
    .bind(tokenId, userId, name, tokenHash, tokenPrefix, JSON.stringify(scopes), expiresAt, now)
    .run();

  return { token, tokenId };
}

/**
 * Validate an API token and return token info if valid
 */
export async function validateApiToken(
  token: string,
  db: D1Database,
  options: ValidateApiTokenOptions = {}
): Promise<TokenInfo | null> {
  if (!token.startsWith('sk_')) {
    return null;
  }

  const updateLastUsedAt = options.updateLastUsedAt ?? true;
  const now = Date.now();

  if (options.request) {
    const requestCache = validatedTokensByRequest.get(options.request);
    const cached = requestCache?.get(token);
    if (cached) {
      pendingReadOnlyHandoffByDb.get(db)?.delete(token);
      if (cached.info && cached.info.expiresAt !== null && cached.info.expiresAt <= now) {
        return null;
      }
      if (updateLastUsedAt) {
        await maybeUpdateTokenLastUsedAt(db, cached, now);
      }
      return cached.info;
    }
  } else if (updateLastUsedAt) {
    const handoffMap = pendingReadOnlyHandoffByDb.get(db);
    const handoff = handoffMap?.get(token);
    if (handoff) {
      handoffMap!.delete(token);
      if (
        now < handoff.expiresAt
        && (!handoff.entry.info?.expiresAt || handoff.entry.info.expiresAt > now)
      ) {
        await maybeUpdateTokenLastUsedAt(db, handoff.entry, now);
        return handoff.entry.info;
      }
    }
  }

  const tokenHash = await hashToken(token);

  const result = await db.prepare(`
    SELECT id, user_id, org_id, name, scopes, expires_at, last_used_at
    FROM api_tokens
    WHERE token_hash = ?
      AND revoked_at IS NULL
      AND (expires_at IS NULL OR expires_at > ?)
  `)
    .bind(tokenHash, now)
    .first<{
      id: string;
      user_id: string | null;
      org_id: string | null;
      name: string;
      scopes: string;
      expires_at: number | null;
      last_used_at: number | null;
    }>();

  let tokenInfo: TokenInfo | null = null;
  if (result) {
    const userId = result.user_id || null;
    const orgId = result.org_id || null;
    if ((userId === null) !== (orgId === null)) {
      const principalId = userId || orgId;
      const scopes = principalId ? parseTokenScopes(result.scopes) : null;
      if (principalId && scopes) {
        tokenInfo = {
          id: result.id,
          userId,
          orgId,
          principalType: userId ? 'user' : 'org',
          principalId,
          name: result.name,
          scopes,
          expiresAt: result.expires_at,
        };
      }
    }
  }

  const entry: CachedTokenValidation = {
    info: tokenInfo,
    lastUsedAt: result?.last_used_at ?? null,
    lastUsedUpdated: false,
  };

  if (updateLastUsedAt && entry.info) {
    await maybeUpdateTokenLastUsedAt(db, entry, now);
  }

  if (options.request) {
    let requestCache = validatedTokensByRequest.get(options.request);
    if (!requestCache) {
      requestCache = new Map();
      validatedTokensByRequest.set(options.request, requestCache);
    }
    requestCache.set(token, entry);

    if (!updateLastUsedAt) {
      let handoffMap = pendingReadOnlyHandoffByDb.get(db);
      if (!handoffMap) {
        handoffMap = new Map();
        pendingReadOnlyHandoffByDb.set(db, handoffMap);
      }
      if (handoffMap.size >= MAX_PENDING_HANDOFF_ENTRIES) {
        for (const [key, item] of handoffMap) {
          if (now >= item.expiresAt) handoffMap.delete(key);
        }
        if (handoffMap.size >= MAX_PENDING_HANDOFF_ENTRIES) {
          const oldestKey = handoffMap.keys().next().value;
          if (oldestKey !== undefined) handoffMap.delete(oldestKey);
        }
      }
      handoffMap.set(token, {
        expiresAt: now + REQUEST_TOKEN_HANDOFF_TTL_MS,
        entry,
      });
    }
  }

  return entry.info;
}

export async function validateApiTokenForRequest(
  request: Request,
  token: string,
  db: D1Database,
  options: Omit<ValidateApiTokenOptions, 'request'> = {}
): Promise<TokenInfo | null> {
  return validateApiToken(token, db, { ...options, request });
}

/**
 * Revoke an API token
 */
export async function revokeApiToken(
  tokenId: string,
  userId: string,
  db: D1Database
): Promise<boolean> {
  pendingReadOnlyHandoffByDb.delete(db);
  const result = await db.prepare(`
    UPDATE api_tokens
    SET revoked_at = ?
    WHERE id = ? AND user_id = ? AND revoked_at IS NULL
  `)
    .bind(Date.now(), tokenId, userId)
    .run();

  return result.meta.changes > 0;
}

/**
 * List all tokens for a user
 */
export async function listUserTokens(
  userId: string,
  db: D1Database
): Promise<Array<{
  id: string;
  name: string;
  tokenPrefix: string;
  scopes: string[];
  lastUsedAt: number | null;
  expiresAt: number | null;
  createdAt: number;
}>> {
  const results = await db.prepare(`
    SELECT id, name, token_prefix, scopes, last_used_at, expires_at, created_at
    FROM api_tokens
    WHERE user_id = ? AND org_id IS NULL AND revoked_at IS NULL
    ORDER BY created_at DESC
  `)
    .bind(userId)
    .all<{
      id: string;
      name: string;
      token_prefix: string;
      scopes: string;
      last_used_at: number | null;
      expires_at: number | null;
      created_at: number;
    }>();

  return results.results.map(row => ({
    id: row.id,
    name: row.name,
    tokenPrefix: row.token_prefix,
    scopes: parseTokenScopes(row.scopes) || [],
    lastUsedAt: row.last_used_at,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
  }));
}

/**
 * Create a new API token for an organization
 */
export async function createOrgApiToken(
  orgId: string,
  name: string,
  scopes: string[],
  db: D1Database,
  expiresInDays?: number
): Promise<{ token: string; tokenId: string }> {
  const token = generateToken();
  const tokenHash = await hashToken(token);
  const tokenPrefix = token.slice(0, 11); // 'sk_' + first 8 chars
  const tokenId = crypto.randomUUID();
  const now = Date.now();
  const expiresAt = expiresInDays ? now + expiresInDays * 24 * 60 * 60 * 1000 : null;

  await db.prepare(`
    INSERT INTO api_tokens (id, user_id, org_id, name, token_hash, token_prefix, scopes, expires_at, created_at)
    VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?)
  `)
    .bind(tokenId, orgId, name, tokenHash, tokenPrefix, JSON.stringify(scopes), expiresAt, now)
    .run();

  return { token, tokenId };
}

/**
 * List all tokens for an organization
 */
export async function listOrgTokens(
  orgId: string,
  db: D1Database
): Promise<Array<{
  id: string;
  name: string;
  tokenPrefix: string;
  scopes: string[];
  lastUsedAt: number | null;
  expiresAt: number | null;
  createdAt: number;
}>> {
  const results = await db.prepare(`
    SELECT id, name, token_prefix, scopes, last_used_at, expires_at, created_at
    FROM api_tokens
    WHERE org_id = ? AND revoked_at IS NULL
    ORDER BY created_at DESC
  `)
    .bind(orgId)
    .all<{
      id: string;
      name: string;
      token_prefix: string;
      scopes: string;
      last_used_at: number | null;
      expires_at: number | null;
      created_at: number;
    }>();

  return results.results.map(row => ({
    id: row.id,
    name: row.name,
    tokenPrefix: row.token_prefix,
    scopes: parseTokenScopes(row.scopes) || [],
    lastUsedAt: row.last_used_at,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
  }));
}

/**
 * Revoke an organization API token
 */
export async function revokeOrgApiToken(
  tokenId: string,
  orgId: string,
  db: D1Database
): Promise<boolean> {
  pendingReadOnlyHandoffByDb.delete(db);
  const result = await db.prepare(`
    UPDATE api_tokens
    SET revoked_at = ?
    WHERE id = ? AND org_id = ? AND revoked_at IS NULL
  `)
    .bind(Date.now(), tokenId, orgId)
    .run();

  return result.meta.changes > 0;
}
