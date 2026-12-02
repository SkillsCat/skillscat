import { lstatSync, readdirSync, readFileSync, type Dirent } from 'node:fs';
import { join } from 'node:path';
import { AGENTS, getAgentBasePath, getAgentById, getSkillPath, type Agent } from '../agents/agents';
import { parseSkillFrontmatter } from '../source/source';
import { warn } from '../core/ui';
import { getInstalledSkills, type InstallationScope, type InstalledSkill } from './db';

export interface InstalledDirectory {
  path: string;
  name: string;
  description: string;
  agents: Agent[];
  scope: InstallationScope;
  tracked?: InstalledSkill;
}

/** An installation directory can be visible to several agents that share a layout. */
export function readInstalledDirectories(agents: Agent[], scope: InstallationScope): InstalledDirectory[] {
  const global = scope === 'global';
  const trackedPaths = new Map<string, InstalledSkill>();
  for (const skill of getInstalledSkills({ scope })) {
    for (const id of skill.agents) {
      const agent = getAgentById(id);
      if (agent) trackedPaths.set(getSkillPath(agent, skill.name, global), skill);
    }
  }

  const byBase = new Map<string, Agent[]>();
  const selectedBases = new Set(agents.map((agent) => getAgentBasePath(agent, global)));
  for (const agent of AGENTS) {
    const base = getAgentBasePath(agent, global);
    if (!selectedBases.has(base)) continue;
    const sharing = byBase.get(base);
    if (sharing) sharing.push(agent);
    else byBase.set(base, [agent]);
  }

  const result: InstalledDirectory[] = [];
  for (const [base, sharing] of byBase) {
    let entries: Dirent[];
    try {
      entries = readdirSync(base, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') warn(`Could not list agent directory: ${base}`);
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const path = join(base, entry.name);
      const file = join(path, 'SKILL.md');
      try {
        if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) continue;
        const tracked = trackedPaths.get(path);
        const metadata = parseSkillFrontmatter(readFileSync(file, 'utf8'));
        result.push({ path, tracked, agents: sharing, scope,
          name: tracked?.name || metadata?.name || entry.name, description: metadata?.description || tracked?.description || '' });
      } catch {
        warn(`Could not read installed skill: ${file}`);
      }
    }
  }
  return result;
}
