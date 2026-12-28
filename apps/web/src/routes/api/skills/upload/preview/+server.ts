import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getAuthContext, requireSubmitPublishScope } from '$lib/server/auth/middleware';
import {
  findSkillsByExactHashGroup,
} from '$lib/server/skill/dedup';
import {
  collectPreviewUploadBundle,
  computeUploadBundleMetadata,
  MAX_UPLOAD_BUNDLE_TOTAL_BYTES,
} from '$lib/server/skill/upload-bundle';
import { normalizeExtractedSkillTitle, stripYamlInlineComment } from '$lib/server/skill/title';
import {
  generateUploadSlug,
  normalizeUploadedCategorySlugs,
  resolveUploadOwner,
  resolveUploadedSkillName,
} from '$lib/server/skill/upload-metadata';

const MAX_PREVIEW_BODY_BYTES = (MAX_UPLOAD_BUNDLE_TOTAL_BYTES * 2) + (256 * 1024);

interface SkillFrontmatter {
  name?: string;
  description?: string;
  category?: string;
  categories?: string;
  keywords?: string;
}

/**
 * Parse YAML frontmatter from SKILL.md content
 */
function parseSkillFrontmatter(content: string): { frontmatter: SkillFrontmatter | null; body: string } {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) {
    return { frontmatter: null, body: content };
  }

  const yamlContent = match[1];
  const body = match[2];
  const frontmatter: SkillFrontmatter = {};

  // Parse name
  const nameMatch = yamlContent.match(/^name:\s*(.+)$/m);
  if (nameMatch) frontmatter.name = stripYamlInlineComment(nameMatch[1]);

  // Parse description
  const descMatch = yamlContent.match(/^description:\s*(.+)$/m);
  if (descMatch) frontmatter.description = descMatch[1].trim();

  // Parse category (single)
  const categoryMatch = yamlContent.match(/^category:\s*(.+)$/m);
  if (categoryMatch) frontmatter.category = categoryMatch[1].trim();

  // Parse categories (multiple)
  const categoriesMatch = yamlContent.match(/^categories:\s*(.+)$/m);
  if (categoriesMatch) frontmatter.categories = categoriesMatch[1].trim();

  // Parse keywords
  const keywordsMatch = yamlContent.match(/^keywords:\s*(.+)$/m);
  if (keywordsMatch) frontmatter.keywords = keywordsMatch[1].trim();

  return { frontmatter, body };
}

/**
 * Extract categories from frontmatter
 */
function extractCategories(frontmatter: SkillFrontmatter | null): string[] {
  if (!frontmatter) return [];

  const categories: string[] = [];

  if (frontmatter.category) {
    categories.push(...frontmatter.category.split(','));
  }

  if (frontmatter.categories) {
    categories.push(...frontmatter.categories.split(','));
  }

  return normalizeUploadedCategorySlugs(categories);
}

/**
 * Validate SKILL.md content and extract metadata
 */
function validateSkillMd(content: string): {
  valid: boolean;
  error?: string;
  name?: string;
  description?: string;
  categories?: string[];
} {
  if (!content || content.length < 10) {
    return { valid: false, error: 'SKILL.md content is too short' };
  }

  if (content.length > 100000) {
    return { valid: false, error: 'SKILL.md content exceeds 100KB limit' };
  }

  // Check for binary content
  if (/[\x00-\x08\x0E-\x1F]/.test(content)) {
    return { valid: false, error: 'SKILL.md contains binary content' };
  }

  // Parse frontmatter
  const { frontmatter, body } = parseSkillFrontmatter(content);

  // Use frontmatter name/description if available
  let name = frontmatter?.name ? normalizeExtractedSkillTitle(frontmatter.name) : undefined;
  let description = frontmatter?.description;

  // Fallback: extract from markdown content
  if (!name) {
    const titleMatch = body.match(/^#\s+(.+)$/m);
    name = titleMatch ? normalizeExtractedSkillTitle(titleMatch[1]) : undefined;
  }

  if (!description) {
    const descMatch = body.match(/^#.+\n+(.+?)(?:\n\n|\n#|$)/s);
    description = descMatch ? descMatch[1].trim().slice(0, 500) : undefined;
  }

  // Extract categories from frontmatter
  const categories = extractCategories(frontmatter);

  return { valid: true, name, description, categories };
}

/**
 * Read request body with a hard size limit and parse JSON.
 */
async function readLimitedJsonBody(request: Request, maxBytes: number): Promise<unknown> {
  const contentLength = request.headers.get('content-length');
  if (contentLength) {
    const parsed = Number(contentLength);
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      throw error(413, 'Request body too large');
    }
  }

  const body = request.body;
  if (!body) {
    throw error(400, 'Request body is required');
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;

    totalBytes += value.byteLength;
    if (totalBytes > maxBytes) {
      reader.cancel().catch(() => {});
      throw error(413, 'Request body too large');
    }

    chunks.push(value);
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    return JSON.parse(new TextDecoder().decode(merged)) as unknown;
  } catch {
    throw error(400, 'Invalid JSON body');
  }
}

/**
 * POST /api/skills/upload/preview - Preview skill metadata before publishing.
 * Body: { content: string, org?: string }
 */
export const POST: RequestHandler = async ({ locals, platform, request }) => {
  const db = platform?.env?.DB;

  if (!db) {
    throw error(500, 'Database not available');
  }

  const auth = await getAuthContext(request, locals, db);
  if (!auth.userId && !auth.orgId) {
    throw error(401, 'Authentication required');
  }
  requireSubmitPublishScope(auth);

  const payload = await readLimitedJsonBody(request, MAX_PREVIEW_BODY_BYTES) as {
    content?: string;
    org?: string;
    name?: string;
    files?: unknown;
  };

  if (!payload || typeof payload !== 'object'
      || (payload.org != null && typeof payload.org !== 'string')
      || (payload.name != null && typeof payload.name !== 'string')) {
    throw error(400, 'Expected a preview object with text fields');
  }
  const skillMdContent = payload.content;

  if (!skillMdContent || typeof skillMdContent !== 'string') {
    throw error(400, 'content field is required');
  }

  // Validate content
  const validation = validateSkillMd(skillMdContent);
  if (!validation.valid) {
    throw error(400, validation.error!);
  }

  const { slugOwner, orgSlug, orgVerifiedWithGithub } = await resolveUploadOwner(db, auth, payload.org);
  const suggestedVisibility = orgVerifiedWithGithub ? 'public' : 'private';

  // Generate preview slug
  const skillName = resolveUploadedSkillName(payload.name, validation.name);
  if (!skillName) {
    throw error(400, 'Skill name must be 200 characters or less and contain a letter or number');
  }
  const slug = await generateUploadSlug(slugOwner, skillName);

  // Check for duplicate slug and existing public version
  const existingSkill = await db.prepare(`
    SELECT id, visibility FROM skills WHERE slug = ?
  `)
    .bind(slug)
    .first<{ id: string; visibility: string }>();

  const warnings: string[] = [];
  let canPublishPrivate = !existingSkill;
  let canPublishPublic = orgVerifiedWithGithub;

  if (existingSkill) {
    warnings.push(`A skill with slug ${slug} already exists. Publishing will fail.`);
    canPublishPublic = false;
  }

  const bundleFiles = collectPreviewUploadBundle(payload.files, skillMdContent);
  const { hashes } = await computeUploadBundleMetadata(bundleFiles);
  const [existingPublicByHash] = await findSkillsByExactHashGroup(
    db,
    hashes.fullHash,
    hashes.bundleExactHash!,
    {
      visibility: 'public',
      limit: 1,
    }
  );

  if (existingPublicByHash) {
    warnings.push(`Identical content already exists as public skill ${existingPublicByHash.slug}. Publishing another copy will fail.`);
    canPublishPrivate = false;
    canPublishPublic = false;
  }

  return json({
    success: true,
    preview: {
      name: skillName,
      slug,
      description: validation.description || null,
      categories: validation.categories || [],
      owner: slugOwner,
      ownerType: orgSlug ? 'org' : 'user',
    },
    slugTaken: Boolean(existingSkill),
    suggestedVisibility,
    canPublishPrivate,
    canPublishPublic,
    warnings,
  });
};
