import { CLI_USER_AGENT } from '../../version';
import { getRegistryUrl } from '../config/config';
import { getBaseUrl, getValidToken } from '../auth/auth';
import { verboseRequest, verboseResponse, verboseLog } from '../core/verbose';
import { parseNetworkError, parseHttpError } from '../core/errors';
import { normalizeCompanionRelativePath } from '../storage/skill-files';
import type { SkillCompanionFile } from '../source/source';
import type { SkillLicenseStatus } from '../source/license';
import { encodeSlugForSkillPath } from '../core/slug';
import { fetchWithTimeout } from '../core/fetch';
import type {
  CliSecurityDimension,
  RegistrySecuritySummary,
} from '../security/audit';

export interface PublicRegistrySecurityReport extends RegistrySecuritySummary {
  slug: string;
  analyzedAt: number | null;
  summary: string | null;
  dimensions: Array<{
    dimension: CliSecurityDimension;
    score: number;
    reason: string;
    findingCount: number;
  }>;
  findings: Array<{
    filePath: string;
    dimension: CliSecurityDimension;
    score: number;
    reason: string;
  }>;
}

export interface SkillRegistryItem {
  id?: string;
  registryUrl?: string;
  name: string;
  description: string;
  owner: string;
  repo?: string;
  stars: number;
  updatedAt: number;
  categories: string[];
  content: string; // SKILL.md content
  githubUrl: string;
  visibility?: 'public' | 'private' | 'unlisted';
  license?: string | null;
  licenseStatus?: SkillLicenseStatus;
  licenseSource?: string | null;
  security?: RegistrySecuritySummary;
  slug?: string;
  contentHash?: string;
  skillPath?: string;
}

export interface RegistrySearchSkill {
  name: string;
  description?: string;
  owner: string;
  repo: string;
  stars: number;
  categories: string[];
  platform: 'github' | 'gitlab';
  visibility?: 'public' | 'private' | 'unlisted';
  slug?: string;
}

export interface RegistrySearchResult {
  skills: RegistrySearchSkill[];
  total: number;
}

export interface RegistryRepoSkillSummary {
  slug: string;
  name: string;
  description: string;
  owner: string;
  repo: string;
  skillPath?: string;
  githubUrl?: string;
  visibility?: 'public' | 'private' | 'unlisted';
  license?: string | null;
  licenseStatus?: SkillLicenseStatus;
  security?: RegistrySecuritySummary;
  updatedAt?: number;
  stars?: number;
}

export interface RegistryRepoResult {
  skills: RegistryRepoSkillSummary[];
  total: number;
}

export interface RegistrySkillFile {
  path: string;
  content: string;
}

export interface RegistrySkillFilesResult {
  skillId?: string;
  visibility?: SkillRegistryItem['visibility'];
  folderName: string;
  files: RegistrySkillFile[];
}

export class RegistryBundleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RegistryBundleError';
  }
}

export class RegistryRequestError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message);
    this.name = 'RegistryRequestError';
  }
}

async function getAuthHeaders(): Promise<Record<string, string>> {
  const token = await getValidToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'User-Agent': CLI_USER_AGENT,
  };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }
  return headers;
}

export async function fetchSkill(
  skillIdentifier: string,
  options: { privateOnly?: boolean } = {}
): Promise<SkillRegistryItem | null> {
  const registryUrl = getRegistryUrl();
  const url = `${registryUrl}/skill/${encodeSlugForSkillPath(skillIdentifier)}`;

  const headers = await getAuthHeaders();
  if (options.privateOnly && !headers.Authorization) {
    throw new RegistryRequestError('Run `npx skillscat login` to install private skills.', 401);
  }
  const startTime = Date.now();

  verboseRequest('GET', url, headers);

  try {
    const response = await fetchWithTimeout(url, { headers });
    verboseResponse(response.status, response.statusText, Date.now() - startTime);

    if (!response.ok) {
      if (response.status === 404) {
        return null;
      }
      const error = parseHttpError(response.status, response.statusText);
      throw new RegistryRequestError(error.message, response.status);
    }

    const payload = await response.json() as SkillRegistryItem;
    if (options.privateOnly && (payload?.visibility !== 'private' || payload.slug !== skillIdentifier)) {
      throw new RegistryRequestError('The registry did not return this exact private skill. Nothing was installed.', 403);
    }
    const skill: SkillRegistryItem = {
      ...payload,
      registryUrl,
      slug: payload.slug || skillIdentifier,
      skillPath: payload.skillPath || '',
    };

    verboseLog('Using indexed registry content');
    return skill;
  } catch (error) {
    if (error instanceof RegistryRequestError) throw error;
    const networkError = parseNetworkError(error);
    throw new Error(networkError.message);
  }
}

export async function searchSkills(
  query?: string,
  category?: string,
  limit = 20,
  options: { privateOnly?: boolean; offset?: number } = {}
): Promise<RegistrySearchResult> {
  const params = new URLSearchParams();
  if (query) params.set('q', query);
  if (category) params.set('category', category);
  params.set('limit', String(limit));
  if (options.offset) params.set('offset', String(options.offset));
  const headers = await getAuthHeaders();
  if (headers.Authorization) params.set('include_private', 'true');
  if (options.privateOnly) {
    if (!headers.Authorization) throw new RegistryRequestError('Run `npx skillscat login` to search private skills.', 401);
    params.set('private_only', 'true');
  }

  const registryUrl = getRegistryUrl();
  const url = `${registryUrl}/search?${params}`;
  const startTime = Date.now();

  verboseRequest('GET', url, headers);

  try {
    const response = await fetchWithTimeout(url, { headers });
    verboseResponse(response.status, response.statusText, Date.now() - startTime);

    if (!response.ok) {
      const error = parseHttpError(response.status, response.statusText);
      throw new RegistryRequestError(error.message, response.status);
    }

    const result = await response.json() as RegistrySearchResult;
    if (!Array.isArray(result?.skills) || !Number.isSafeInteger(result.total) || result.total < 0
      || result.skills.some((skill) => typeof skill?.name !== 'string' || typeof skill.owner !== 'string'
        || typeof skill.repo !== 'string' || !Number.isFinite(skill.stars)
        || !Array.isArray(skill.categories) || skill.categories.some((value) => typeof value !== 'string')
        || (skill.slug != null && typeof skill.slug !== 'string')
        || (skill.description != null && typeof skill.description !== 'string'))) {
      throw new RegistryRequestError('Unexpected search response. Check the registry URL.', 502);
    }
    if (options.privateOnly && result.skills.some((skill) => skill.visibility !== 'private')) {
      throw new RegistryRequestError('This registry did not honor the private filter. No results displayed.', 502);
    }
    return result;
  } catch (error) {
    if (error instanceof RegistryRequestError) throw error;
    const networkError = parseNetworkError(error);
    throw new Error(networkError.message);
  }
}

export async function fetchSkillsByRepo(
  owner: string,
  repo: string,
  options?: { path?: string }
): Promise<RegistryRepoResult> {
  const registryUrl = getRegistryUrl();
  const path = options?.path?.replace(/^\/+|\/+$/g, '');
  const params = new URLSearchParams();
  if (path) params.set('path', path);
  const query = params.toString();
  const url = `${registryUrl}/repo/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}${query ? `?${query}` : ''}`;

  const headers = await getAuthHeaders();
  const startTime = Date.now();
  verboseRequest('GET', url, headers);

  try {
    const response = await fetchWithTimeout(url, { headers });
    verboseResponse(response.status, response.statusText, Date.now() - startTime);

    if (!response.ok) {
      if (response.status === 404) {
        return { skills: [], total: 0 };
      }
      const parsed = parseHttpError(response.status, response.statusText);
      throw new RegistryRequestError(parsed.message, response.status);
    }

    return await response.json() as RegistryRepoResult;
  } catch (error) {
    if (error instanceof RegistryRequestError) throw error;
    const networkError = parseNetworkError(error);
    throw new Error(networkError.message);
  }
}

export async function fetchSkillFiles(slug: string): Promise<RegistrySkillFilesResult | null> {
  const url = `${getBaseUrl()}/api/skills/${encodeURIComponent(slug)}/files`;
  const headers = await getAuthHeaders();
  const startTime = Date.now();

  verboseRequest('GET', url, headers);

  try {
    const response = await fetchWithTimeout(url, { headers });
    verboseResponse(response.status, response.statusText, Date.now() - startTime);

    if (!response.ok) {
      if (response.status === 404) {
        return null;
      }
      const parsed = parseHttpError(response.status, response.statusText);
      throw new RegistryRequestError(parsed.message, response.status);
    }

    const payload = await response.json() as RegistrySkillFilesResult;
    if (!Array.isArray(payload.files) || !payload.files.length || !payload.files.every((file) =>
      typeof file?.path === 'string' && typeof file?.content === 'string')) {
      return null;
    }

    return {
      skillId: payload.skillId,
      visibility: payload.visibility,
      folderName: payload.folderName,
      files: payload.files,
    };
  } catch (error) {
    if (error instanceof RegistryRequestError) throw error;
    const networkError = parseNetworkError(error);
    throw new Error(networkError.message);
  }
}

/** The definition and its companions in this response come from the same bundle. */
export async function fetchInstallBundle(
  slug: string,
  expected: { registryId?: string; registryUrl?: string; visibility?: SkillRegistryItem['visibility'] } = {}
): Promise<{ definition?: string; companions: SkillCompanionFile[] } | null> {
  if (expected.registryUrl && expected.registryUrl !== getRegistryUrl()) {
    throw new RegistryBundleError('The registry changed before the bundle could be read. Retry with the original registry.');
  }
  const bundle = await fetchSkillFiles(slug);
  if (!bundle) return null;
  if ((expected.registryId && bundle.skillId !== expected.registryId)
    || (expected.visibility && bundle.visibility && bundle.visibility !== expected.visibility)) {
    throw new RegistryBundleError('The skill or its visibility changed while fetching files. Review the slug and retry.');
  }
  const companions: SkillCompanionFile[] = [];
  let definition: string | undefined;
  const seen = new Set<string>();
  for (const file of bundle.files) {
    const path = normalizeCompanionRelativePath(file.path);
    if (!path || seen.has(path) || (path.toLowerCase() === 'skill.md' && definition !== undefined)) {
      throw new RegistryBundleError('The registry returned an invalid or duplicate bundle path. No files were written.');
    }
    seen.add(path);
    if (path.toLowerCase() === 'skill.md') definition = file.content;
    else companions.push({ path, content: Buffer.from(file.content, 'utf-8') });
  }
  if (expected.registryId && !definition?.trim()) {
    throw new RegistryBundleError('The registry bundle is missing SKILL.md. Retry later.');
  }
  return { definition, companions };
}

export async function fetchSkillSecurity(slug: string): Promise<PublicRegistrySecurityReport | null> {
  const registryUrl = getRegistryUrl();
  const url = `${registryUrl}/security/${encodeSlugForSkillPath(slug)}`;
  const headers = await getAuthHeaders();
  const startTime = Date.now();

  verboseRequest('GET', url, headers);

  try {
    const response = await fetchWithTimeout(url, { headers });
    verboseResponse(response.status, response.statusText, Date.now() - startTime);
    if (!response.ok) {
      return null;
    }
    const payload = await response.json() as PublicRegistrySecurityReport;
    if (!payload || typeof payload.slug !== 'string' || typeof payload.blocked !== 'boolean') {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}
