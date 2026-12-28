/**
 * Auth Middleware
 *
 * Provides unified authentication context supporting both
 * session-based auth and API token auth
 */

import type { D1Database } from '@cloudflare/workers-types';
import { error as httpError } from '@sveltejs/kit';
import { validateApiToken, type TokenInfo } from './api';

export interface AuthContext {
  userId: string | null;
  orgId: string | null;
  principalType: 'user' | 'org' | null;
  principalId: string | null;
  user: {
    id: string;
    name?: string | null;
    email?: string | null;
    image?: string | null;
  } | null;
  authMethod: 'session' | 'token' | null;
  tokenInfo: TokenInfo | null;
  scopes: string[];
}

/**
 * Shared scope for skill submission/publishing actions.
 */
export const SKILL_SUBMIT_PUBLISH_SCOPE = 'publish' as const;

interface SessionAuth {
  user: {
    id: string;
    name?: string | null;
    email?: string | null;
    image?: string | null;
  } | null;
}

/**
 * Get authentication context from request
 * Supports both Bearer token and session-based authentication
 */
export async function getAuthContext(
  request: Request,
  locals: { auth?: () => Promise<SessionAuth> },
  db: D1Database | undefined
): Promise<AuthContext> {
  const authHeader = request.headers.get('Authorization');

  // Try Bearer token auth first
  if (authHeader?.startsWith('Bearer ') && db) {
    const token = authHeader.slice(7);
    const tokenInfo = await validateApiToken(token, db, { request });

    if (tokenInfo) {
      return {
        userId: tokenInfo.userId,
        orgId: tokenInfo.orgId,
        principalType: tokenInfo.principalType,
        principalId: tokenInfo.principalId,
        user: tokenInfo.userId ? { id: tokenInfo.userId } : null,
        authMethod: 'token',
        tokenInfo,
        scopes: tokenInfo.scopes,
      };
    }
  }

  // Fall back to session auth
  if (locals.auth) {
    const session = await locals.auth();
    if (session?.user) {
      return {
        userId: session.user.id,
        orgId: null,
        principalType: 'user',
        principalId: session.user.id,
        user: session.user,
        authMethod: 'session',
        tokenInfo: null,
        scopes: ['read', 'write', 'publish'], // Session has full access
      };
    }
  }

  return {
    userId: null,
    orgId: null,
    principalType: null,
    principalId: null,
    user: null,
    authMethod: null,
    tokenInfo: null,
    scopes: [],
  };
}

/**
 * Check if auth context has a specific scope
 */
export function hasScope(auth: AuthContext, scope: string): boolean {
  return auth.scopes.includes(scope);
}

/**
 * Require authentication - throws if not authenticated
 */
export function requireAuth(auth: AuthContext): asserts auth is AuthContext & { userId: string; user: NonNullable<AuthContext['user']> } {
  if (!auth.userId || !auth.user) {
    throw new Error('Authentication required');
  }
}

/**
 * Require a specific scope - throws if scope not present
 */
export function requireScope(auth: AuthContext, scope: string): void {
  if (!hasScope(auth, scope)) {
    throw httpError(403, `Scope '${scope}' required`);
  }
}

/**
 * Require publish scope for skill submit/publish APIs.
 */
export function requireSubmitPublishScope(auth: AuthContext): void {
  requireScope(auth, SKILL_SUBMIT_PUBLISH_SCOPE);
}
