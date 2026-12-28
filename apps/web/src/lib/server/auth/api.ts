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
const TEXT_ENCODER = new TextEncoder();

interface CachedTokenValidation {
  info: TokenInfo | null;
  lastUsedAt: number | null;
  lastUsedUpdated: boolean;
}

// Reuse the security check only within the same request. D1 bindings outlive requests.
const validatedTokensByRequest = new WeakMap<Request, Map<string, CachedTokenValidation>>();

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

const IS_ORG_OWNER = `EXISTS (
  SELECT 1 FROM org_members WHERE org_id = ? AND user_id = ? AND role = 'owner'
)`;

interface IssueToken {
  actorId: string;
  orgId?: string;
  name: string;
  scopes: string[];
  expiresInDays?: number;
  requestId?: string;
}

export async function createApiToken(input: IssueToken, db: D1Database) {
  const { actorId, orgId, name, scopes, expiresInDays, requestId } = input;
  const token = generateToken();
  const tokenHash = await hashToken(token);
  const tokenPrefix = token.slice(0, 11);
  // Retrying a lost response must never issue a second credential or replay a secret.
  const tokenId = requestId
    ? await hashToken(JSON.stringify(['token-request', actorId, orgId, requestId]))
    : crypto.randomUUID();
  const createdAt = Date.now();
  const expiresAt = expiresInDays ? createdAt + expiresInDays * 86_400_000 : null;
  const personal = orgId === undefined;

  const result = await db.prepare(`
    INSERT INTO api_tokens (id, user_id, org_id, name, token_hash, token_prefix, scopes, expires_at, created_at)
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${personal ? '1' : IS_ORG_OWNER}
    ON CONFLICT(id) DO NOTHING
  `)
    .bind(tokenId, personal ? actorId : null, orgId ?? null, name, tokenHash, tokenPrefix,
      JSON.stringify(scopes), expiresAt, createdAt, ...(personal ? [] : [orgId, actorId]))
    .run();

  if (result.meta.changes !== 1) return null;
  return {
    token,
    tokenId,
    metadata: { id: tokenId, name, tokenPrefix, scopes, expiresAt, createdAt, lastUsedAt: null },
  };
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
      if (cached.info && cached.info.expiresAt !== null && cached.info.expiresAt <= now) {
        return null;
      }
      if (updateLastUsedAt) {
        await maybeUpdateTokenLastUsedAt(db, cached, now);
      }
      return cached.info;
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
  const result = await db.prepare(`
    UPDATE api_tokens
    SET revoked_at = ?
    WHERE id = ? AND user_id = ? AND org_id IS NULL AND revoked_at IS NULL
  `)
    .bind(Date.now(), tokenId, userId)
    .run();

  return result.meta.changes > 0;
}

export function listUserTokens(userId: string, db: D1Database) {
  return listTokens(db, userId);
}

export function listOrgTokens(orgId: string, actorId: string, db: D1Database) {
  return listTokens(db, actorId, orgId);
}

async function listTokens(db: D1Database, actorId: string, orgId?: string) {
  const personal = orgId === undefined;
  const condition = personal
    ? 'user_id = ? AND org_id IS NULL'
    : `org_id = ? AND user_id IS NULL AND ${IS_ORG_OWNER}`;
  const results = await db.prepare(`
    SELECT id, name, token_prefix, scopes, last_used_at, expires_at, created_at
    FROM api_tokens
    WHERE ${condition} AND revoked_at IS NULL
    ORDER BY created_at DESC, id DESC
  `)
    .bind(...(personal ? [actorId] : [orgId, orgId, actorId]))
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
  actorId: string,
  db: D1Database
): Promise<boolean> {
  const result = await db.prepare(`
    UPDATE api_tokens
    SET revoked_at = ?
    WHERE id = ? AND org_id = ? AND user_id IS NULL AND revoked_at IS NULL AND ${IS_ORG_OWNER}
  `)
    .bind(Date.now(), tokenId, orgId, orgId, actorId)
    .run();

  return result.meta.changes > 0;
}
