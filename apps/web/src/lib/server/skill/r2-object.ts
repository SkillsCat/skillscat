/**
 * Historical GitHub objects and uploaded files can occupy the same prefix.
 * Check provenance on the actual GET, never on a separate, racy HEAD. Keep
 * untagged legacy snapshots readable when no contradictory metadata exists.
 */
export function matchesSkillObject(
  object: Pick<R2Object, 'customMetadata'>,
  sourceType: string,
  skillId?: string
): boolean {
  const metadata = object.customMetadata;
  return !(metadata && (
    (skillId && metadata.skillId && metadata.skillId !== skillId)
    || (metadata.sourceType && metadata.sourceType !== sourceType)
    || (sourceType === 'github' && (metadata.uploadedAt || metadata.uploadedBy))
    || (sourceType === 'upload' && (metadata.commitSha || metadata.blobSha || metadata.indexedAt))
  ));
}

export async function readSkillObject(
  r2: R2Bucket,
  key: string,
  sourceType = 'github',
  skillId?: string,
  options?: Pick<R2GetOptions, 'range'>
): Promise<R2ObjectBody | null> {
  const object = options ? await r2.get(key, options) : await r2.get(key);
  if (!object) return null;
  if (!matchesSkillObject(object, sourceType, skillId)) {
    await object.body?.cancel().catch(() => {});
    return null;
  }
  return object;
}

/** Fetch only declared files. A missing companion must never turn a full
 * upload into a successful partial install. Avoid listing a shared prefix. */
export async function readUploadedBundle(
  r2: R2Bucket,
  prefix: string,
  paths: string[],
  skillId?: string,
  readme?: string | null
): Promise<Array<{ path: string; content: string }> | null> {
  const files: Array<{ path: string; content: string }> = [];
  const expected = [...new Set(['SKILL.md', ...paths])];
  const concurrency = 6;
  for (let i = 0; i < expected.length; i += concurrency) {
    const chunk = await Promise.all(expected.slice(i, i + concurrency).map(async (path) => {
      const object = await readSkillObject(r2, `${prefix}${path}`, 'upload', skillId);
      const content = object ? await object.text() : path === 'SKILL.md' ? readme : null;
      return content == null ? null : { path, content };
    }));
    for (const file of chunk) {
      if (!file) return null;
      files.push(file);
    }
  }
  return files;
}
