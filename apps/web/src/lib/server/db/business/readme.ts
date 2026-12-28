import { readSkillObject } from '$lib/server/skill/r2-object';
import { getReadmeOpeningSource, LONG_README_LENGTH, README_OPENING_LIMIT, README_SAMPLE_LIMIT } from '$lib/markdown/readme-opening';
import type { SkillDetail } from '$lib/types';
import { buildGithubSkillR2Keys, buildUploadSkillR2Key } from '$lib/skill-path';
import type { DbEnv } from '$lib/server/db/shared/types';

export type SkillReadmeLookupInput = Pick<
  SkillDetail,
  'slug' | 'name' | 'repoOwner' | 'repoName' | 'skillPath' | 'sourceType'
> & { id?: string };

export async function loadSkillReadmeFromR2(
  env: Pick<DbEnv, 'R2'>,
  skill: SkillReadmeLookupInput,
  onOpening?: (markdown: string) => void
): Promise<string | null> {
  if (!env.R2) return null;

  const paths = skill.sourceType === 'upload'
    ? [buildUploadSkillR2Key(skill.slug, 'SKILL.md')].filter(Boolean)
    : buildGithubSkillR2Keys(skill.repoOwner, skill.repoName, skill.skillPath, 'SKILL.md');
  for (const path of new Set(paths)) {
    const object = await readSkillObject(env.R2, path, skill.sourceType, skill.id);
    if (!object) continue;
    if (!onOpening || object.size < LONG_README_LENGTH || !object.body) return object.text();

    // Consume the same body once. A UTF-8 code point can straddle two chunks.
    const reader = object.body.getReader();
    const decoder = new TextDecoder();
    const parts: string[] = [];
    let sample = '';
    let nextSampleSize = README_OPENING_LIMIT;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const text = decoder.decode(value, { stream: true });
        parts.push(text);
        if (nextSampleSize <= README_SAMPLE_LIMIT) {
          sample += text.slice(0, README_SAMPLE_LIMIT - sample.length);
          if (sample.length >= nextSampleSize) {
            const opening = getReadmeOpeningSource(sample, object.size);
            nextSampleSize = opening ? Infinity : sample.length + README_OPENING_LIMIT;
            if (opening) onOpening(opening);
          }
        }
      }
      parts.push(decoder.decode());
      return parts.join('');
    } finally {
      reader.releaseLock();
    }
  }
  return null;
}
