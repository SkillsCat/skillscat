export const PUBLIC_ARCHIVE_SOURCE = `visibility = 'public' AND github_hidden_visibility IS NULL
  AND license_status NOT IN ('restricted', 'unavailable')
  AND source_type = 'github' AND repo_owner <> '' AND repo_name <> ''
  AND NOT EXISTS (SELECT 1 FROM github_index_exclusions WHERE repository = lower(repo_owner || '/' || repo_name))`;

export function monthlyArchiveKey(skillId: string, at: number): string {
  const month = new Date(at).toISOString().slice(0, 7).replace('-', '/');
  return `archive/${month}/${skillId}.json`;
}

const ARCHIVE_PREFIX = 'archive/';

export function isSkillArchiveObjectKey(key: string, skillId: string): boolean {
  return key.startsWith(ARCHIVE_PREFIX) && key.endsWith(`/${skillId}.json`);
}

export async function findSkillArchiveObjectKey(
  r2: R2Bucket,
  skillId: string
): Promise<string | null> {
  let cursor: string | undefined;

  do {
    const listed = await r2.list({
      prefix: ARCHIVE_PREFIX,
      cursor,
      limit: 1000,
    });

    for (const object of listed.objects) {
      if (isSkillArchiveObjectKey(object.key, skillId)) {
        return object.key;
      }
    }

    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);

  return null;
}
