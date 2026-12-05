const COMMIT_SHA_PATTERN = /^[a-f0-9]{40}$/i;
const DEFAULT_RAW_TIMEOUT_MS = 10_000;

export function isFullGitCommitSha(ref: string | null | undefined): ref is string {
  return typeof ref === 'string' && COMMIT_SHA_PATTERN.test(ref);
}

function encodeRawPath(path: string): string {
  return path.replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/');
}

async function computeGitBlobSha(bytes: Uint8Array): Promise<string> {
  const header = new TextEncoder().encode(`blob ${bytes.byteLength}\0`);
  const payload = new Uint8Array(header.byteLength + bytes.byteLength);
  payload.set(header);
  payload.set(bytes, header.byteLength);
  const digest = await crypto.subtle.digest('SHA-1', payload);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function readBytesWithLimit(response: Response, maxBytes: number): Promise<Uint8Array | null> {
  const contentLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  if (!response.body) return null;

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } catch {
    await reader.cancel().catch(() => undefined);
    return null;
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export interface FetchRawGitHubOptions {
  maxBytes: number;
  expectedBlobSha?: string | null;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  userAgent?: string;
}

/**
 * Fetch a commit-pinned public file from raw.githubusercontent.com (0 GitHub API quota).
 * Returns null on any error, size overflow, non-200 status, or SHA-1 mismatch so callers
 * can transparently fall back to the GitHub REST /git/blobs endpoint.
 */
export async function fetchRawGitHubBytes(
  owner: string,
  repo: string,
  commitSha: string | null | undefined,
  path: string,
  options: FetchRawGitHubOptions
): Promise<Uint8Array | null> {
  if (
    !isFullGitCommitSha(commitSha)
    || !owner || !repo || !path
    || owner === '.' || owner === '..' || owner.includes('/')
    || repo === '.' || repo === '..' || repo.includes('/')
  ) {
    return null;
  }
  const normalizedPath = path.replace(/^\/+/, '');
  if (!normalizedPath || normalizedPath.split('/').some((seg) => !seg || seg === '.' || seg === '..')) {
    return null;
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const url = `https://raw.githubusercontent.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${commitSha}/${encodeRawPath(normalizedPath)}`;
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: {
        'User-Agent': options.userAgent ?? 'SkillsCat/1.0',
      },
      signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_RAW_TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    const bytes = await readBytesWithLimit(response, options.maxBytes);
    if (!bytes) return null;

    if (options.expectedBlobSha) {
      const actualSha = await computeGitBlobSha(bytes);
      if (actualSha !== options.expectedBlobSha.toLowerCase()) {
        return null;
      }
    }
    return bytes;
  } catch {
    return null;
  }
}

export async function fetchRawGitHubText(
  owner: string,
  repo: string,
  commitSha: string | null | undefined,
  path: string,
  options: FetchRawGitHubOptions
): Promise<string | null> {
  const bytes = await fetchRawGitHubBytes(owner, repo, commitSha, path, options);
  if (!bytes) return null;
  try {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  } catch {
    return null;
  }
}
