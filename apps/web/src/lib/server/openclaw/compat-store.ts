import { matchesSkillObject, readSkillObject } from '$lib/server/skill/r2-object';
import type { FileNode } from '$lib/types';
import type { SkillFile } from '$lib/server/skill/files';
import { getCached, invalidateCache } from '$lib/server/cache';
import { buildUploadSkillR2Key, buildUploadSkillR2Prefix } from '$lib/skill-path';

export interface OpenClawCompatVersionEntry {
  version: string;
  createdAt: number;
  changelog: string;
  changelogSource: 'auto' | 'user' | null;
  license: 'MIT-0' | null;
  fingerprint: string | null;
}

export interface OpenClawCompatManifest {
  schemaVersion: 1;
  compatSlug: string;
  nativeSlug: string;
  ownerHandle: string | null;
  createdAt: number;
  updatedAt: number;
  deleted: boolean;
  deletedAt: number | null;
  tags: Record<string, string>;
  versions: OpenClawCompatVersionEntry[];
}

const OPENCLAW_MANIFEST_PREFIX = 'openclaw/manifests/';
const OPENCLAW_VERSION_PREFIX = 'openclaw/versions/';
const OPENCLAW_PUBLISH_LOCK_PREFIX = 'openclaw/publish-locks/';
const OPENCLAW_PUBLISH_LOCK_TTL_MS = 2 * 60 * 1000;
const OPENCLAW_MANIFEST_CACHE_TTL_SECONDS = 300;

export interface OpenClawPublishLock {
  key: string;
  id: string;
  etag: string;
}

function encodeKeySegment(value: string): string {
  return encodeURIComponent(value).replace(/%2F/g, '/');
}

export function buildOpenClawManifestKey(compatSlug: string): string {
  return `${OPENCLAW_MANIFEST_PREFIX}${encodeKeySegment(compatSlug)}.json`;
}

export function buildOpenClawManifestCacheKey(compatSlug: string): string {
  return `openclaw:manifest:v1:${encodeURIComponent(compatSlug)}`;
}

export function buildOpenClawVersionPrefix(compatSlug: string, version: string): string {
  return `${OPENCLAW_VERSION_PREFIX}${encodeKeySegment(compatSlug)}/${encodeKeySegment(version)}/`;
}

export function buildOpenClawVersionsPrefix(compatSlug: string): string {
  return `${OPENCLAW_VERSION_PREFIX}${encodeKeySegment(compatSlug)}/`;
}

function buildOpenClawPublishLockKey(compatSlug: string): string {
  return `${OPENCLAW_PUBLISH_LOCK_PREFIX}${encodeKeySegment(compatSlug)}.lock`;
}

export async function acquireOpenClawPublishLock(
  r2: R2Bucket,
  compatSlug: string,
  now = Date.now()
): Promise<OpenClawPublishLock | null> {
  const key = buildOpenClawPublishLockKey(compatSlug);
  const existing = await r2.head(key);
  const existingExpiresAt = Number(existing?.customMetadata?.expiresAt || 0);
  if (existing && Number.isFinite(existingExpiresAt) && existingExpiresAt > now) {
    return null;
  }

  const id = crypto.randomUUID();
  const created = await r2.put(key, null, {
    onlyIf: existing
      ? { etagMatches: existing.etag }
      : { etagDoesNotMatch: '*' },
    httpMetadata: { contentType: 'application/octet-stream' },
    customMetadata: {
      lockId: id,
      expiresAt: String(now + OPENCLAW_PUBLISH_LOCK_TTL_MS),
    },
  });

  if (!created) return null;
  return { key, id, etag: created.etag };
}

export async function releaseOpenClawPublishLock(
  r2: R2Bucket,
  lock: OpenClawPublishLock
): Promise<void> {
  await r2.put(lock.key, null, {
    onlyIf: { etagMatches: lock.etag },
    httpMetadata: { contentType: 'application/octet-stream' },
    customMetadata: {
      lockId: lock.id,
      expiresAt: '0',
    },
  });
}

async function listAllObjects(r2: R2Bucket, prefix: string, includeMetadata = false): Promise<R2Object[]> {
  const objects: R2Object[] = [];
  let cursor: string | undefined;

  do {
    const listed = await r2.list({ prefix, cursor, include: includeMetadata ? ['customMetadata'] : undefined });
    objects.push(...listed.objects);
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);

  return objects;
}

export async function deleteOpenClawPrefix(r2: R2Bucket, prefix: string): Promise<void> {
  const objects = await listAllObjects(r2, prefix);
  const results = await Promise.allSettled(objects.map((object) => r2.delete(object.key)));
  const failed = results.find((result) => result.status === 'rejected');
  if (failed?.status === 'rejected') {
    throw failed.reason;
  }
  await Promise.all(
    objects
      .filter((object) => object.key.startsWith(OPENCLAW_MANIFEST_PREFIX) && object.key.endsWith('.json'))
      .map((object) => {
        const rawSlug = object.key.slice(OPENCLAW_MANIFEST_PREFIX.length, -'.json'.length);
        return invalidateCache(buildOpenClawManifestCacheKey(decodeURIComponent(rawSlug)));
      })
  );
}

export async function deleteOpenClawManifest(r2: R2Bucket, compatSlug: string): Promise<void> {
  await r2.delete(buildOpenClawManifestKey(compatSlug));
  await invalidateCache(buildOpenClawManifestCacheKey(compatSlug));
}

export async function deleteOpenClawVersionFiles(
  r2: R2Bucket,
  compatSlug: string,
  version: string
): Promise<void> {
  await deleteOpenClawPrefix(r2, buildOpenClawVersionPrefix(compatSlug, version));
}

/** Roll back a new publish without removing nested skills or legacy files. */
export async function deleteOpenClawCurrentFiles(r2: R2Bucket, nativeSlug: string, skillId: string): Promise<void> {
  const prefix = buildUploadSkillR2Prefix(nativeSlug);
  if (!prefix) return;
  const objects = await listAllObjects(r2, prefix, true);
  const keys = objects.filter((object) => object.customMetadata?.skillId === skillId).map((object) => object.key);
  if (keys.length) await r2.delete(keys);
}

async function listTextFilesFromPrefix(r2: R2Bucket, prefix: string, skillId?: string): Promise<SkillFile[]> {
  const objects = await listAllObjects(r2, prefix);
  const files = await Promise.all(
    objects.map(async (object) => {
      const relativePath = object.key.slice(prefix.length);
      if (!relativePath) return null;
      const data = skillId ? await readSkillObject(r2, object.key, 'upload', skillId) : await r2.get(object.key);
      if (!data) return null;
      return {
        path: relativePath,
        content: await data.text(),
      } satisfies SkillFile;
    })
  );

  return files.filter((file): file is SkillFile => Boolean(file)).sort((a, b) => a.path.localeCompare(b.path));
}

async function loadOpenClawManifestFromR2(
  r2: R2Bucket,
  compatSlug: string
): Promise<OpenClawCompatManifest | null> {
  const object = await r2.get(buildOpenClawManifestKey(compatSlug));
  if (!object) return null;

  try {
    const parsed = JSON.parse(await object.text()) as Partial<OpenClawCompatManifest>;
    if (parsed.schemaVersion !== 1) return null;
    if (typeof parsed.compatSlug !== 'string' || typeof parsed.nativeSlug !== 'string') return null;
    if (!Array.isArray(parsed.versions)) return null;

    const versions = parsed.versions
      .filter(
        (entry): entry is OpenClawCompatVersionEntry =>
          Boolean(
            entry &&
              typeof entry.version === 'string' &&
              typeof entry.createdAt === 'number' &&
              typeof entry.changelog === 'string'
          )
      )
      .sort((a, b) => b.createdAt - a.createdAt || b.version.localeCompare(a.version));

    return {
      schemaVersion: 1,
      compatSlug: parsed.compatSlug,
      nativeSlug: parsed.nativeSlug,
      ownerHandle: typeof parsed.ownerHandle === 'string' ? parsed.ownerHandle : null,
      createdAt: Number(parsed.createdAt ?? 0),
      updatedAt: Number(parsed.updatedAt ?? 0),
      deleted: Boolean(parsed.deleted),
      deletedAt: typeof parsed.deletedAt === 'number' ? parsed.deletedAt : null,
      tags: parsed.tags && typeof parsed.tags === 'object' ? parsed.tags : {},
      versions,
    };
  } catch {
    return null;
  }
}

export async function readOpenClawManifest(
  r2: R2Bucket | undefined,
  compatSlug: string,
  options?: { waitUntil?: (promise: Promise<unknown>) => void }
): Promise<OpenClawCompatManifest | null> {
  if (!r2) return null;

  const { data } = await getCached(
    buildOpenClawManifestCacheKey(compatSlug),
    () => loadOpenClawManifestFromR2(r2, compatSlug),
    OPENCLAW_MANIFEST_CACHE_TTL_SECONDS,
    { waitUntil: options?.waitUntil, allowLegacyFallback: false }
  );

  return data;
}

export async function writeOpenClawManifest(
  r2: R2Bucket,
  manifest: OpenClawCompatManifest
): Promise<void> {
  const normalized: OpenClawCompatManifest = {
    ...manifest,
    versions: [...manifest.versions].sort(
      (a, b) => b.createdAt - a.createdAt || b.version.localeCompare(a.version)
    ),
  };

  await r2.put(buildOpenClawManifestKey(manifest.compatSlug), JSON.stringify(normalized, null, 2), {
    httpMetadata: {
      contentType: 'application/json; charset=utf-8',
    },
  });
  await invalidateCache(buildOpenClawManifestCacheKey(manifest.compatSlug));
}

export function getOpenClawManifestLatestVersion(
  manifest: OpenClawCompatManifest | null | undefined
): OpenClawCompatVersionEntry | null {
  if (!manifest?.versions?.length) return null;

  const tagged = manifest.tags.latest
    ? manifest.versions.find((entry) => entry.version === manifest.tags.latest) || null
    : null;

  return tagged || manifest.versions[0] || null;
}

export function getOpenClawManifestVersion(
  manifest: OpenClawCompatManifest | null | undefined,
  version: string | null | undefined,
  tag: string | null | undefined
): OpenClawCompatVersionEntry | null {
  if (!manifest?.versions?.length) return null;

  if (version) {
    return manifest.versions.find((entry) => entry.version === version) || null;
  }

  if (tag) {
    const taggedVersion = manifest.tags[tag];
    if (!taggedVersion) return null;
    return manifest.versions.find((entry) => entry.version === taggedVersion) || null;
  }

  return getOpenClawManifestLatestVersion(manifest);
}

export async function snapshotOpenClawVersionFiles(
  r2: R2Bucket,
  compatSlug: string,
  version: string,
  files: SkillFile[]
): Promise<void> {
  const prefix = buildOpenClawVersionPrefix(compatSlug, version);
  await deleteOpenClawPrefix(r2, prefix);

  await Promise.all(
    files.map((file) =>
      r2.put(`${prefix}${file.path}`, file.content, {
        httpMetadata: {
          contentType: 'text/plain; charset=utf-8',
        },
      })
    )
  );
}

export async function readOpenClawVersionFiles(
  r2: R2Bucket | undefined,
  compatSlug: string,
  version: string
): Promise<SkillFile[]> {
  if (!r2) return [];
  return listTextFilesFromPrefix(r2, buildOpenClawVersionPrefix(compatSlug, version));
}

/** Read one immutable version file without listing or loading the rest of the bundle. */
export async function readOpenClawVersionFile(
  r2: R2Bucket | undefined,
  compatSlug: string,
  version: string,
  path: string
): Promise<string | null> {
  if (!r2 || !path) return null;

  const object = await r2.get(`${buildOpenClawVersionPrefix(compatSlug, version)}${path.replace(/^\/+/, '')}`);
  return object ? object.text() : null;
}

export async function readOpenClawCurrentFiles(
  r2: R2Bucket | undefined,
  nativeSlug: string,
  skillId: string
): Promise<SkillFile[]> {
  if (!r2) return [];
  const prefix = buildUploadSkillR2Prefix(nativeSlug);
  if (!prefix) return [];
  return listTextFilesFromPrefix(r2, prefix, skillId);
}

export async function replaceOpenClawCurrentFiles(
  r2: R2Bucket,
  nativeSlug: string,
  files: SkillFile[],
  skillId: string,
  replaceExisting = true
): Promise<void> {
  const prefix = buildUploadSkillR2Prefix(nativeSlug);
  if (!prefix) {
    throw new Error('Invalid native skill slug.');
  }

  // Old GitHub caches and other skills may share this prefix. Only replace
  // objects belonging to this upload. Wait for all writes before rollback.
  const previous = replaceExisting ? await listAllObjects(r2, prefix, true) : [];
  const owned = new Map(previous.filter((object) => matchesSkillObject(object, 'upload', skillId))
    .map((object) => [object.key, object.etag]));
  const writes = await Promise.allSettled(files.map(async (file) => {
    const key = buildUploadSkillR2Key(nativeSlug, file.path);
    const etag = owned.get(key);
    owned.delete(key);
    const stored = await r2.put(key, file.content, {
      onlyIf: etag ? { etagMatches: etag } : { etagDoesNotMatch: '*' },
      customMetadata: { skillId, sourceType: 'upload' },
      httpMetadata: { contentType: 'text/plain; charset=utf-8' },
    });
    if (stored === null) throw new Error('Current skill file changed while publishing.');
  }));
  const failed = writes.find((write) => write.status === 'rejected');
  if (failed?.status === 'rejected') throw failed.reason;
  if (owned.size) await r2.delete([...owned.keys()]);
}

export function buildOpenClawFileTree(files: Array<{ path: string; size?: number }>): { fileTree: FileNode[] } {
  const roots: FileNode[] = [];

  for (const file of files.sort((a, b) => a.path.localeCompare(b.path))) {
    const parts = file.path.split('/').filter(Boolean);
    let level = roots;
    let currentPath = '';

    for (let index = 0; index < parts.length; index += 1) {
      const part = parts[index];
      currentPath = currentPath ? `${currentPath}/${part}` : part;
      const isLeaf = index === parts.length - 1;

      let node = level.find((candidate) => candidate.name === part);
      if (!node) {
        node = {
          name: part,
          path: currentPath,
          type: isLeaf ? 'file' : 'directory',
          ...(isLeaf && typeof file.size === 'number' ? { size: file.size } : {}),
          ...(!isLeaf ? { children: [] } : {}),
        };
        level.push(node);
      }

      if (!isLeaf) {
        node.type = 'directory';
        if (!node.children) {
          node.children = [];
        }
        level = node.children;
      }
    }
  }

  return { fileTree: roots };
}

export function findOpenClawReadme(files: SkillFile[]): SkillFile | null {
  const skillMd =
    files.find((file) => file.path.toLowerCase() === 'skill.md') ||
    files.find((file) => file.path.toLowerCase() === 'skills.md') ||
    null;
  return skillMd;
}
