import { error, json } from '@sveltejs/kit';
import { createApiToken } from './api';

const VALID_SCOPES = new Set(['read', 'write', 'publish']);

export async function issueToken(request: Request, db: D1Database, actorId: string, orgId?: string) {
  let input: unknown;
  try {
    input = await request.json();
  } catch {
    throw error(400, 'Invalid JSON body');
  }

  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw error(400, 'Invalid token request');
  }
  const body = input as Record<string, unknown>;
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > 100) {
    throw error(400, 'Token name is required (1-100 characters)');
  }

  const scopes = body.scopes === undefined ? ['read'] : body.scopes;
  if (!Array.isArray(scopes) || scopes.length === 0 ||
      !scopes.every((scope): scope is string => typeof scope === 'string' && VALID_SCOPES.has(scope))) {
    throw error(400, 'Choose at least one valid scope (read, write or publish)');
  }

  const { expiresInDays } = body;
  if (expiresInDays !== undefined &&
      (typeof expiresInDays !== 'number' || !Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > 365)) {
    throw error(400, 'Expiration must be between 1 and 365 days');
  }

  const { requestId } = body;
  if (requestId !== undefined && (typeof requestId !== 'string' || !/^[a-f0-9-]{32,36}$/i.test(requestId))) {
    throw error(400, 'Invalid request ID');
  }

  const created = await createApiToken({
    actorId, orgId, name, scopes: [...new Set(scopes)], expiresInDays, requestId,
  }, db);
  if (!created) {
    throw error(409, 'Token already issued or permissions changed. Review your tokens before retrying.');
  }

  return json({
    success: true,
    ...created,
    message: 'Token created. Save it now - it will not be shown again.',
  }, { headers: { 'Cache-Control': 'private, no-store' } });
}
