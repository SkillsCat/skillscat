import { buildBundleExpectationFromRawFileStructure } from '$lib/server/skill/r2-bundle';
import { readSkillObject } from '$lib/server/skill/r2-object';
import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getCached } from '$lib/server/cache';
import { getPublicSkillFileCacheKey } from '$lib/server/cache/keys';
import { getGitHubRateLimitKVFromEnv, getGitHubRequestAuthFromEnv } from '$lib/server/github-client/env';
import { githubRequest } from '$lib/server/github-client/request';
import { resolveSkillSourceInfo, type SkillSourceInfo } from '$lib/server/skill/source';
import {
  buildGithubSkillR2Key,
  buildGithubSkillR2Keys,
  buildUploadSkillR2Key,
  normalizeSkillSlug,
} from '$lib/skill-path';

const PUBLIC_FILE_CACHE_TTL_SECONDS = 300;

interface FilePayload {
  path: string;
  content: string;
}

// Text file extensions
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

function buildCandidateR2Keys(skill: SkillSourceInfo, filePath: string): { primaryKey: string; keys: string[] } {
  if (skill.source_type === 'upload') {
    const uploadKey = buildUploadSkillR2Key(skill.slug, filePath);
    if (!uploadKey) {
      throw error(500, 'Invalid upload skill path');
    }

    return {
      primaryKey: uploadKey,
      keys: [uploadKey],
    };
  }

  if (!skill.repo_owner || !skill.repo_name) {
    throw error(500, 'Invalid GitHub skill path');
  }

  return {
    primaryKey: buildGithubSkillR2Key(skill.repo_owner, skill.repo_name, skill.skill_path, filePath),
    keys: buildGithubSkillR2Keys(skill.repo_owner, skill.repo_name, skill.skill_path, filePath),
  };
}

async function loadSkillFilePayload(
  skill: SkillSourceInfo,
  filePath: string,
  r2: R2Bucket,
  githubToken?: string,
  githubRateLimitKV?: KVNamespace
): Promise<FilePayload> {
  const { primaryKey, keys } = buildCandidateR2Keys(skill, filePath);

  for (const key of keys) {
    const r2Object = await readSkillObject(r2, key, skill.source_type, skill.id);
    if (!r2Object) continue;
    // A refresh can remove a companion file. Do not serve an older revision
    // still present under the canonical or a legacy R2 key.
    const storedCommit = r2Object.customMetadata?.commitSha;
    if (skill.source_type === 'github' && skill.commit_sha && storedCommit && skill.commit_sha !== storedCommit) {
      await r2Object.body?.cancel().catch(() => undefined);
      continue;
    }

    return {
      path: filePath,
      content: await r2Object.text(),
    };
  }

  if (skill.source_type === 'github' && skill.visibility === 'public' && skill.repo_owner && skill.repo_name) {
    try {
      const fullPath = skill.skill_path ? `${skill.skill_path}/${filePath}` : filePath;
      const path = fullPath.split('/').map(encodeURIComponent).join('/');
      const ref = skill.commit_sha ? `?ref=${encodeURIComponent(skill.commit_sha)}` : '';
      const contentUrl = `https://api.github.com/repos/${skill.repo_owner}/${skill.repo_name}/contents/${path}${ref}`;

      const response = await githubRequest(contentUrl, {
        token: githubToken,
        rateLimitKV: githubRateLimitKV,
        rateLimitWritePolicy: 'rate_limit_only',
        publicCatalog: true,
        userAgent: 'SkillsCat/1.0',
      });

      if (response.ok) {
        const data = await response.json() as { content: string; size: number };
        if (data.size > 512 * 1024) {
          throw error(400, 'File too large');
        }

        const content = decodeBase64ToUtf8(data.content);
        // An older edge request can finish after a newer indexing job.
        // Only the indexer may replace an existing canonical object.
        await r2.put(primaryKey, content, {
          onlyIf: { etagDoesNotMatch: '*' },
          httpMetadata: { contentType: 'text/plain' },
          customMetadata: { skillId: skill.id, sourceType: 'github', commitSha: skill.commit_sha ?? '' },
        });

        return { path: filePath, content };
      }
    } catch (err) {
      if (err && typeof err === 'object' && 'status' in err) {
        throw err;
      }
      console.error('GitHub fetch failed:', err);
    }
  }

  if (filePath === 'SKILL.md' && skill.readme) {
    return {
      path: filePath,
      content: skill.readme,
    };
  }

  throw error(404, 'File not found');
}

/**
 * GET /api/skills/[slug]/file?path=xxx - Get single file content
 */
export const GET: RequestHandler = async ({ params, platform, request, url, locals }) => {
  const r2 = platform?.env?.R2;
  const githubToken = getGitHubRequestAuthFromEnv(platform?.env, { interactive: true }).token as string | undefined;
  const githubRateLimitKV = getGitHubRateLimitKVFromEnv(platform?.env);
  const waitUntil = platform?.context?.waitUntil?.bind(platform.context);

  if (!r2) {
    throw error(503, 'Storage not available');
  }

  const slug = normalizeSkillSlug(params.slug || '');
  const filePath = url.searchParams.get('path');

  if (!slug) throw error(400, 'Invalid skill slug');
  if (!filePath) throw error(400, 'File path is required');

  if (!/^[a-zA-Z0-9_-]+(\/[a-zA-Z0-9_-]+)*$/.test(slug)) {
    throw error(400, 'Invalid skill slug format');
  }

  if (/[\\:\x00-\x1f\x7f]/.test(filePath) || filePath.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw error(400, 'Invalid file path');
  }

  const resolved = await resolveSkillSourceInfo(
    {
      db: platform?.env?.DB,
      request,
      locals,
      waitUntil,
    },
    slug
  );

  if (!resolved.skill) {
    throw error(resolved.status, resolved.error || 'Skill not found');
  }

  const upload = resolved.skill.source_type === 'upload'
    ? buildBundleExpectationFromRawFileStructure(resolved.skill.file_structure ?? null)
    : null;
  if (upload?.structured) {
    if (!upload.paths.includes(filePath)) throw error(404, 'File not found');
  } else if (!isTextFile(filePath)) {
    throw error(400, 'File type not supported');
  }

  if (resolved.skill.visibility === 'public') {
    const { data, hit } = await getCached(
      getPublicSkillFileCacheKey(slug, filePath, resolved.skill.updated_at),
      () => loadSkillFilePayload(
        resolved.skill as SkillSourceInfo,
        filePath,
        r2,
        githubToken,
        githubRateLimitKV
      ),
      PUBLIC_FILE_CACHE_TTL_SECONDS,
      { waitUntil }
    );

    return json(data, {
      headers: {
        'Cache-Control': 'private, no-cache',
        'CDN-Cache-Control': 'no-store',
        Vary: 'Authorization',
        'X-Cache': hit ? 'HIT' : 'MISS',
      },
    });
  }

  const data = await loadSkillFilePayload(resolved.skill, filePath, r2, githubToken, githubRateLimitKV);
  return json(data, {
    headers: {
      'Cache-Control': resolved.cacheControl,
      'CDN-Cache-Control': 'no-store',
      Vary: 'Authorization',
      'X-Cache': resolved.cacheStatus,
    },
  });
};
