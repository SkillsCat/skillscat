import { readSkillObject, readUploadedBundle } from '$lib/server/skill/r2-object';
import { getSkillFilesCacheKey } from '$lib/server/cache/keys';
import { error } from '@sveltejs/kit';
import { getAuthContext, requireScope } from '$lib/server/auth/middleware';
import { checkSkillAccess } from '$lib/server/auth/permissions';
import { getCached } from '$lib/server/cache';
import { fetchRawGitHubText } from '$lib/server/github-client/raw-file';
import { getBlob, getCommitByRef, getRepo, getTreeRecursive } from '$lib/server/github-client/rest';
import {
  buildGithubSkillR2Prefix,
  buildGithubSkillR2Prefixes,
  buildUploadSkillR2Prefix,
  normalizeSkillSlug,
} from '$lib/skill-path';
import {
  buildBundleExpectationFromRawFileStructure,
  chooseBestR2Bundle,
} from '$lib/server/skill/r2-bundle';
import { resolveSkillRelativePath } from '$lib/server/skill/scope';
import { getCurrentSkillVisibility } from '$lib/server/skill/visibility';
import {
  createMemoizedDurableObjectKvStore,
  isDurableObjectKvStore,
} from '$lib/server/state/client';

export interface SkillFile {
  path: string;
  content: string;
}

export interface SkillFilesResult {
  skillId: string;
  visibility: string;
  folderName: string;
  files: SkillFile[];
}

export interface SkillFilesInput {
  slug: string;
}

export interface ResolvedSkillFiles {
  data: SkillFilesResult;
  cacheControl: string;
  cacheStatus: 'HIT' | 'MISS' | 'BYPASS';
}

interface SkillInfo {
  id: string;
  name: string;
  slug: string;
  source_type: string;
  repo_owner: string | null;
  repo_name: string | null;
  skill_path: string | null;
  readme: string | null;
  visibility: string;
  file_structure: string | null;
}

interface GitHubTreeItem {
  path: string;
  type: 'blob' | 'tree';
  sha: string;
  size?: number;
}

interface CachedPublicSkillFiles {
  result: SkillFilesResult;
}

const COMMIT_CACHE_TTL = 300;
const PUBLIC_CACHE_TTL_SECONDS = 300;
type WaitUntilFn = (promise: Promise<unknown>) => void;

const TEXT_EXTENSIONS = new Set([
  'md', 'txt', 'json', 'yaml', 'yml', 'toml',
  'js', 'ts', 'jsx', 'tsx', 'mjs', 'cjs',
  'py', 'rb', 'go', 'rs', 'java', 'kt', 'swift', 'c', 'cpp', 'h', 'hpp',
  'html', 'css', 'scss', 'less', 'sass',
  'sh', 'bash', 'zsh', 'ps1', 'bat', 'cmd',
  'xml', 'svg', 'sql', 'graphql', 'gql',
  'env', 'gitignore', 'dockerignore', 'editorconfig',
  'svelte', 'vue', 'astro'
]);

function isTextFile(path: string): boolean {
  const ext = path.split('.').pop()?.toLowerCase() || '';
  if (!ext || TEXT_EXTENSIONS.has(ext)) return true;
  const fileName = path.split('/').pop()?.toLowerCase() || '';
  if (['dockerfile', 'makefile', 'readme', 'license', 'changelog'].includes(fileName)) return true;
  return false;
}

function decodeBase64ToUtf8(base64: string): string {
  const cleanBase64 = base64.replace(/\n/g, '');
  const binaryString = atob(cleanBase64);
  const bytes = new Uint8Array(binaryString.length);
  for (let i = 0; i < binaryString.length; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }
  return new TextDecoder('utf-8').decode(bytes);
}

export function parseSkillFilesInput(input: Record<string, unknown>): SkillFilesInput | null {
  const slug = normalizeSkillSlug(String(input.slug ?? ''));
  if (!slug) return null;
  if (!/^[a-zA-Z0-9_-]+(\/[a-zA-Z0-9_-]+)*$/.test(slug)) return null;
  return { slug };
}

class PublicSkillFilesCacheBypass extends Error {
  reason: 'not_found' | 'private' | 'unlisted';
  skill: SkillInfo | null;

  constructor(reason: 'not_found' | 'private' | 'unlisted', skill: SkillInfo | null = null) {
    super(reason);
    this.reason = reason;
    this.skill = skill;
  }
}

async function getLatestCommitSha(
  owner: string,
  repo: string,
  githubToken?: string,
  githubRateLimitKV?: KVNamespace,
  options: { cacheTtlSeconds?: number; cacheKeySuffix?: string } = {}
): Promise<{ sha: string; branch: string } | null> {
  const cacheTtlSeconds = options.cacheTtlSeconds ?? COMMIT_CACHE_TTL;
  const cacheKeySuffix = options.cacheKeySuffix ?? 'default';
  const { data } = await getCached(
    `commit:${owner}/${repo}:${cacheKeySuffix}`,
    async () => {
      const repoRes = await getRepo(owner, repo, {
        token: githubToken,
        rateLimitKV: githubRateLimitKV,
        rateLimitWritePolicy: 'rate_limit_only',
        publicCatalog: true,
        userAgent: 'SkillsCat/1.0',
      });
      if (!repoRes.ok) {
        if (repoRes.status === 404) return null;
        throw new Error(`Failed to fetch repo: ${repoRes.status}`);
      }
      const repoInfo = await repoRes.json() as { default_branch: string };
      const branch = repoInfo.default_branch;

      const commitRes = await getCommitByRef(owner, repo, branch, {
        token: githubToken,
        rateLimitKV: githubRateLimitKV,
        rateLimitWritePolicy: 'rate_limit_only',
        publicCatalog: true,
        userAgent: 'SkillsCat/1.0',
      });
      if (!commitRes.ok) return null;
      const commitInfo = await commitRes.json() as { sha: string };

      return { sha: commitInfo.sha, branch };
    },
    cacheTtlSeconds
  );

  return data;
}

async function fetchGitHubFiles(
  owner: string,
  repo: string,
  ref: string,
  skillPath: string | null,
  githubToken?: string,
  githubRateLimitKV?: KVNamespace
): Promise<SkillFile[]> {
  const treeRes = await getTreeRecursive(owner, repo, ref, {
    token: githubToken,
    rateLimitKV: githubRateLimitKV,
    rateLimitWritePolicy: 'rate_limit_only',
    publicCatalog: true,
    userAgent: 'SkillsCat/1.0',
  });
  if (!treeRes.ok) throw new Error(`Failed to fetch tree: ${treeRes.status}`);
  const treeData = await treeRes.json() as { tree: GitHubTreeItem[] };

  const files: SkillFile[] = [];

  const MAX_FILES = 50;
  let fileCount = 0;

  for (const item of treeData.tree) {
    if (fileCount >= MAX_FILES) break;
    if (item.type !== 'blob') continue;

    const relativePath = resolveSkillRelativePath(item.path, skillPath);
    if (!relativePath) continue;

    if (item.size && item.size > 512 * 1024) continue;
    if (!isTextFile(relativePath)) continue;

    const rawContent = await fetchRawGitHubText(owner, repo, ref, item.path, {
      maxBytes: 512 * 1024,
      expectedBlobSha: item.sha,
      userAgent: 'SkillsCat/1.0',
    });
    if (rawContent !== null) {
      files.push({ path: relativePath, content: rawContent });
      fileCount++;
      continue;
    }

    const blobRes = await getBlob(owner, repo, item.sha, {
      token: githubToken,
      rateLimitKV: githubRateLimitKV,
      rateLimitWritePolicy: 'rate_limit_only',
      publicCatalog: true,
      userAgent: 'SkillsCat/1.0',
    });
    if (!blobRes.ok) continue;
    const blobData = await blobRes.json() as { content: string };

    try {
      const content = decodeBase64ToUtf8(blobData.content);
      files.push({ path: relativePath, content });
      fileCount++;
    } catch {
      continue;
    }
  }

  return files;
}

async function fetchR2Files(r2: R2Bucket, r2Prefix: string, skill: SkillInfo): Promise<SkillFile[]> {
  const files: SkillFile[] = [];
  const listed = await r2.list({ prefix: r2Prefix, limit: 50 });

  for (const obj of listed.objects) {
    const relativePath = obj.key.replace(r2Prefix, '');
    if (!relativePath) continue;
    if (!isTextFile(relativePath)) continue;
    if (obj.size > 512 * 1024) continue;

    const r2Object = await readSkillObject(r2, obj.key, skill.source_type, skill.id);
    if (r2Object) {
      const content = await r2Object.text();
      files.push({ path: relativePath, content });
    }
  }

  return files;
}

async function fetchR2FilesFromPrefixes(
  r2: R2Bucket,
  prefixes: string[],
  skill: SkillInfo
): Promise<{ files: SkillFile[]; complete: boolean }> {
  const candidates: Array<{ files: SkillFile[]; index: number }> = [];

  for (const [index, prefix] of prefixes.entries()) {
    if (!prefix) continue;
    const files = await fetchR2Files(r2, prefix, skill);
    if (files.length === 0) continue;
    candidates.push({ files, index });
  }

  return chooseBestR2Bundle(candidates, buildBundleExpectationFromRawFileStructure(skill.file_structure));
}

async function updateR2Cache(
  r2: R2Bucket,
  r2Prefix: string,
  files: SkillFile[],
  commitSha: string,
  skillId: string
): Promise<void> {
  for (const file of files) {
    await r2.put(`${r2Prefix}${file.path}`, file.content, {
      httpMetadata: { contentType: 'text/plain' },
      customMetadata: { skillId, sourceType: 'github', commitSha, updatedAt: new Date().toISOString() }
    });
  }
}

async function fetchSkillInfo(db: D1Database, slug: string): Promise<SkillInfo | null> {
  return db.prepare(`
    SELECT id, name, slug, source_type, repo_owner, repo_name, skill_path, readme, visibility,
           file_structure
    FROM skills WHERE slug = ? AND github_hidden_visibility IS NULL
  `).bind(slug).first<SkillInfo>();
}

async function buildSkillFilesData(
  {
    skill,
    r2,
    githubToken,
    githubRateLimitKV,
    waitUntil,
  }: {
    skill: SkillInfo;
    r2: R2Bucket;
    githubToken?: string;
    githubRateLimitKV?: KVNamespace;
    waitUntil?: WaitUntilFn;
  }
): Promise<SkillFilesResult> {
  const files: SkillFile[] = [];
  const folderName = skill.name.replace(/[^a-zA-Z0-9-_]/g, '-').toLowerCase();

  let r2Prefix: string;
  let r2Prefixes: string[];
  if (skill.source_type === 'upload') {
    const uploadPrefix = buildUploadSkillR2Prefix(skill.slug);
    if (!uploadPrefix) {
      throw error(500, 'Invalid upload skill path');
    }
    r2Prefix = uploadPrefix;
    r2Prefixes = [uploadPrefix];
  } else {
    if (!skill.repo_owner || !skill.repo_name) {
      throw error(500, 'Invalid GitHub skill path');
    }
    r2Prefix = buildGithubSkillR2Prefix(skill.repo_owner, skill.repo_name, skill.skill_path);
    r2Prefixes = buildGithubSkillR2Prefixes(skill.repo_owner, skill.repo_name, skill.skill_path);
  }

  if (skill.source_type === 'github' && skill.visibility === 'public' && skill.repo_owner && skill.repo_name) {
    const { files: r2Files, complete: hasCompleteR2Bundle } = await fetchR2FilesFromPrefixes(
      r2,
      r2Prefixes,
      skill
    );
    // Public downloads serve the indexed bundle. Freshness is maintained by
    // background indexing; a download must not fan out to GitHub merely
    // because an otherwise complete R2 snapshot is old.
    const shouldRealtimeRefresh = !hasCompleteR2Bundle;

    if (!shouldRealtimeRefresh) {
      files.push(...r2Files);
    } else {
      try {
        const latestCommit = await getLatestCommitSha(
          skill.repo_owner,
          skill.repo_name,
          githubToken,
          githubRateLimitKV,
          {
            cacheTtlSeconds: COMMIT_CACHE_TTL,
            cacheKeySuffix: 'incomplete'
          }
        );

        if (!latestCommit) {
          throw error(404, 'Repository not found - it may have been deleted');
        }

        const githubFiles = await fetchGitHubFiles(
          skill.repo_owner,
          skill.repo_name,
          latestCommit.sha || latestCommit.branch,
          skill.skill_path,
          githubToken,
          githubRateLimitKV
        );

        if (githubFiles.length > 0) {
          const cacheWrite = updateR2Cache(r2, r2Prefix, githubFiles, latestCommit.sha, skill.id).catch(() => {
            // Best-effort cache refresh; the response already has the fresh files.
          });
          if (waitUntil) {
            waitUntil(cacheWrite);
          } else {
            await cacheWrite;
          }
          files.push(...githubFiles);
        } else {
          files.push(...r2Files);
        }
      } catch (err: unknown) {
        if (err && typeof err === 'object' && 'status' in err && (err.status === 404 || err.status === 429)) {
          throw err;
        }
        console.error('GitHub fetch failed, falling back to R2:', err);
        files.push(...r2Files);
      }
    }
  } else {
    const expectation = buildBundleExpectationFromRawFileStructure(skill.file_structure);
    if (skill.source_type === 'upload' && expectation.structured) {
      const bundle = await readUploadedBundle(r2, r2Prefix, expectation.paths, skill.id, skill.readme);
      if (!bundle) throw error(503, 'Uploaded skill bundle is incomplete. Try again later.');
      files.push(...bundle);
    } else {
      const bundle = await fetchR2FilesFromPrefixes(r2, r2Prefixes, skill);
      if (expectation.structured && !bundle.complete) throw error(503, 'Skill bundle is incomplete. Try again later.');
      files.push(...bundle.files);
    }
  }

  if (files.length === 0 && skill.readme) {
    files.push({ path: 'SKILL.md', content: skill.readme });
  }

  if (files.length === 0) {
    throw error(404, 'Skill files not found');
  }

  return { skillId: skill.id, visibility: skill.visibility, folderName, files };
}

export async function resolveSkillFiles(
  {
    db,
    r2,
    githubToken,
    githubRateLimitKV,
    request,
    locals,
    waitUntil,
  }: {
    db: D1Database | undefined;
    r2: R2Bucket | undefined;
    githubToken?: string;
    githubRateLimitKV?: KVNamespace;
    request: Request;
    locals: App.Locals;
    waitUntil?: WaitUntilFn;
  },
  input: SkillFilesInput
): Promise<ResolvedSkillFiles> {
  if (!db || !r2) {
    throw error(503, 'Storage not available');
  }

  const requestRateLimitKV = isDurableObjectKvStore(githubRateLimitKV)
    ? createMemoizedDurableObjectKvStore(githubRateLimitKV)
    : githubRateLimitKV;

  const currentVisibility = await getCurrentSkillVisibility(db, input.slug);
  if (!currentVisibility) {
    throw error(404, 'Skill not found');
  }

  let cachedPublic: CachedPublicSkillFiles | null = null;
  let cacheStatus: 'HIT' | 'MISS' | 'BYPASS' = 'BYPASS';
  let bypassSkill: SkillInfo | null = null;

  if (currentVisibility === 'public') {
    try {
      const cached = await getCached(
        getSkillFilesCacheKey(input.slug),
        async () => {
          const skill = await fetchSkillInfo(db, input.slug);
          if (!skill) {
            throw new PublicSkillFilesCacheBypass('not_found');
          }
          if (skill.visibility !== 'public') {
            throw new PublicSkillFilesCacheBypass(skill.visibility as 'private' | 'unlisted', skill);
          }

          return {
            result: await buildSkillFilesData({
              skill,
              r2,
              githubToken,
              githubRateLimitKV: requestRateLimitKV,
              waitUntil,
            }),
          };
        },
        PUBLIC_CACHE_TTL_SECONDS,
        { waitUntil }
      );

      cachedPublic = cached.data;
      cacheStatus = cached.hit ? 'HIT' : 'MISS';
    } catch (err) {
      if (err instanceof PublicSkillFilesCacheBypass) {
        bypassSkill = err.skill;
      } else {
        throw err;
      }
    }
  } else {
    bypassSkill = await fetchSkillInfo(db, input.slug);
  }

  if (cachedPublic) {
    return {
      data: cachedPublic.result,
      cacheControl: `public, max-age=${PUBLIC_CACHE_TTL_SECONDS}, stale-while-revalidate=600`,
      cacheStatus,
    };
  }

  if (!bypassSkill) {
    throw error(404, 'Skill not found');
  }

  if (bypassSkill.visibility === 'private') {
    const auth = await getAuthContext(request, locals, db);
    if (!auth.userId && !auth.orgId) {
      throw error(401, 'Authentication required');
    }
    requireScope(auth, 'read');
    const hasAccess = await checkSkillAccess(bypassSkill.id, {
      userId: auth.userId,
      orgId: auth.orgId,
    }, db);
    if (!hasAccess) {
      throw error(403, 'You do not have permission to access this skill');
    }
  }

  const result = await buildSkillFilesData({
    skill: bypassSkill,
    r2,
    githubToken,
    githubRateLimitKV: requestRateLimitKV,
    waitUntil,
  });

  return {
    data: result,
    cacheControl: 'private, no-store',
    cacheStatus: 'BYPASS',
  };
}
