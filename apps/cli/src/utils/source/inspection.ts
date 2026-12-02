import { fetchSkillsByRepo, RegistryRequestError, type RegistryRepoSkillSummary } from '../api/registry';
import { verboseLog } from '../core/verbose';
import { discoverSkills } from './git';
import type { RepoSource } from './source';

export function normalizeSkillPath(path = ''): string {
  return path.replace(/^\.\//, '').replace(/^\/+|\/+$/g, '').replace(/(?:^|\/)SKILL\.md$/i, '');
}

export function skillNameOrPathMatches(name: string, path: string | undefined, requested: string): boolean {
  if (!requested.trim()) return false;
  const directory = normalizeSkillPath(path).toLowerCase();
  const selector = normalizeSkillPath(requested).toLowerCase();
  return name.toLowerCase() === requested.toLowerCase()
    || (directory === '' && (selector === '.' || selector === ''))
    || (directory !== '' && (directory === selector || directory.split('/').at(-1) === selector));
}

export async function getPublishedRepoSkills(source: RepoSource): Promise<RegistryRepoSkillSummary[]> {
  if (source.platform !== 'github' || source.hasExplicitRef) return [];
  try {
    const path = normalizeSkillPath(source.path);
    const { skills } = await fetchSkillsByRepo(source.owner, source.repo, { path });
    return source.path ? skills.filter((skill) => normalizeSkillPath(skill.skillPath) === path) : skills;
  } catch (err) {
    if (err instanceof RegistryRequestError && [401, 403].includes(err.status)) throw err;
    verboseLog(`Repository index unavailable: ${err instanceof Error ? err.message : 'unknown'}`);
    return [];
  }
}

interface RepoSkill {
  name: string;
  description: string;
  path: string;
  slug?: string;
}

/** List metadata without fetching each indexed skill's document or bundle. */
export async function inspectRepository(source: RepoSource, requestedNames: string[], mode: 'source' | 'install'): Promise<RepoSkill[]> {
  const published = (await getPublishedRepoSkills(source)).map((skill) => ({
    name: skill.name, description: skill.description || '', path: normalizeSkillPath(skill.skillPath), slug: skill.slug,
  }));
  const matches = (skill: RepoSkill, name: string) => skillNameOrPathMatches(skill.name, skill.path, name);
  let skills: RepoSkill[] = published;
  if (mode === 'source' || !published.length || requestedNames.some((name) => !published.some((skill) => matches(skill, name)))) {
    const byPath = new Map(published.map((skill) => [skill.path, skill]));
    const discovered = await discoverSkills(source);
    const sourceSkills = discovered.map((skill) => {
      const path = normalizeSkillPath(skill.path);
      return { name: skill.name, description: skill.description, path, slug: byPath.get(path)?.slug };
    });
    skills = mode === 'source' ? sourceSkills : [...published, ...sourceSkills.filter((skill) => !byPath.has(skill.path))];
  }
  const missing = requestedNames.filter((name) => !skills.some((skill) => matches(skill, name)));
  if (missing.length) throw new Error(`No skills found matching: ${missing.join(', ')}`);
  return requestedNames.length ? skills.filter((skill) => requestedNames.some((name) => matches(skill, name))) : skills;
}
