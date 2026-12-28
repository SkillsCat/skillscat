import { error } from '@sveltejs/kit';
import type { AuthContext } from '$lib/server/auth/middleware';
import { computeSha256Hex } from './dedup';

const MAX_UPLOAD_CATEGORIES = 12;
const MAX_CATEGORY_SLUG_LENGTH = 64;
const MAX_UPLOAD_SKILL_NAME_LENGTH = 200;

export function resolveUploadedSkillName(
  override: string | null | undefined,
  extracted: string | null | undefined
): string | null {
  const name = override?.trim() || extracted?.trim() || 'untitled-skill';
  if (name.length > MAX_UPLOAD_SKILL_NAME_LENGTH) return null;
  if (!/[\p{L}\p{N}]/u.test(name) || /\p{Cc}/u.test(name)) return null;
  return name;
}

// The files API and the CLI both expect a single URL-safe owner segment.
// A GitHub display name can contain spaces, emoji or slashes. Use a linked
// account handle when possible and keep fallback identifiers deterministic.
const OWNER_SEGMENT = /^[a-z0-9_][a-z0-9_-]{0,63}$/i;

export async function resolveUploadOwner(
  db: D1Database,
  auth: Pick<AuthContext, 'orgId' | 'userId'>,
  requestedOrg: string | null | undefined
) {
  if (auth.orgId || requestedOrg) {
    const query = auth.orgId
      ? db.prepare(`SELECT id, slug, github_org_id, verified_at, visibility FROM organizations WHERE id = ?`).bind(auth.orgId)
      : db.prepare(`SELECT o.id, o.slug, o.github_org_id, o.verified_at, o.visibility FROM organizations o
          INNER JOIN org_members om ON o.id = om.org_id
          WHERE o.slug = ? COLLATE NOCASE AND om.user_id = ?
          LIMIT 1`).bind(requestedOrg, auth.userId);
    const org = await query.first<{ id: string; slug: string; github_org_id: number | null; verified_at: number | null; visibility: 'private' | 'public' }>();
    if (!org) throw error(403, 'You are not a member of this organization');
    if (requestedOrg && org.slug.toLowerCase() !== requestedOrg.toLowerCase()) {
      throw error(403, 'Organization token does not match the requested organization');
    }
    return {
      slugOwner: org.slug,
      orgId: org.id,
      orgSlug: org.slug,
      isPrivateOrg: org.visibility === 'private',
      orgVerifiedWithGithub: org.visibility !== 'private' && org.github_org_id !== null && org.verified_at !== null,
    };
  }

  if (!auth.userId) throw error(401, 'Authentication required');
  const profile = await db.prepare(`
    SELECT u.name, (SELECT a.username FROM authors a WHERE a.user_id = u.id LIMIT 1) AS username
    FROM user u WHERE u.id = ?
  `).bind(auth.userId).first<{ name: string | null; username: string | null }>();
  if (!profile) throw error(403, 'Unable to determine skill owner');
  const slugOwner = [profile.username, profile.name].map(value => value?.trim())
    .find(value => value && OWNER_SEGMENT.test(value))
    ?? `user-${(await computeSha256Hex(auth.userId)).slice(0, 16)}`;
  return { slugOwner, orgId: null, orgSlug: null, isPrivateOrg: false, orgVerifiedWithGithub: false };
}

export async function generateUploadSlug(owner: string, name: string): Promise<string> {
  const safeName = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  // Preserve the original title while giving non-Latin titles a stable slug.
  const segment = safeName || `skill-${(await computeSha256Hex(name.normalize('NFC'))).slice(0, 16)}`;
  return `${owner}/${segment}`;
}

export function normalizeUploadedCategorySlugs(values: Iterable<string>): string[] {
  const categories = new Set<string>();

  for (const value of values) {
    const slug = value
      .trim()
      .toLowerCase()
      .replace(/[\s_]+/g, '-')
      .replace(/[^a-z0-9-]/g, '')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '');

    if (!slug || slug.length > MAX_CATEGORY_SLUG_LENGTH) continue;
    categories.add(slug);
    if (categories.size >= MAX_UPLOAD_CATEGORIES) break;
  }

  return [...categories];
}
