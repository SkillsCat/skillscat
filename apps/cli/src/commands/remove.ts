import { rmSync } from 'node:fs';
import { basename } from 'node:path';
import { AGENTS, assertNotAgentBase } from '../utils/agents/agents';
import { resolveAgentIds } from '../utils/agents/select';
import { getInstalledSkills, type InstallationScope } from '../utils/storage/db';
import { readInstalledDirectories, type InstalledDirectory } from '../utils/storage/inventory';
import { assertSafeInstallationDirectory } from '../utils/storage/skill-files';
import { success, error, warn, hint } from '../utils/core/ui';

interface RemoveOptions {
  global?: boolean;
  agent?: string[];
}

function findMatches(skills: InstalledDirectory[], identifier: string): InstalledDirectory[] {
  const bySlug = skills.filter((skill) => skill.tracked?.registrySlug === identifier);
  if (bySlug.length) return bySlug;
  return skills.filter((skill) => [skill.name, skill.tracked?.name, basename(skill.path)].includes(identifier));
}

export async function remove(identifier: string, options: RemoveOptions): Promise<void> {
  const agents = options.agent?.length ? resolveAgentIds(options.agent) : AGENTS;
  const scope: InstallationScope = options.global ? 'global' : 'project';
  const targets = findMatches(readInstalledDirectories(agents, scope), identifier);
  if (!targets.length) {
    warn(`Skill "${identifier}" not found in the selected ${scope} directories.`);
    const otherScope = scope === 'global' ? 'project' : 'global';
    if (findMatches(readInstalledDirectories(agents, otherScope), identifier).length) {
      hint(`Found in the ${otherScope} directory. ${options.global ? 'Omit --global' : 'Use --global'} to remove it.`);
    }
    process.exit(1);
  }

  let removed = 0;
  for (const skill of targets) {
    const agentNames = skill.agents.map((agent) => agent.name).join(', ');
    try {
      assertNotAgentBase(skill.path, scope === 'global');
      assertSafeInstallationDirectory(skill.path);
      rmSync(skill.path, { recursive: true });
      success(`Removed ${skill.name} from ${agentNames}`);
      removed++;
    } catch (err) {
      error(`Failed to remove from ${agentNames}: ${err instanceof Error ? err.message : 'Unknown error'}`);
    }
  }
  // Reconcile by actual remaining files, including agents that share the same directory.
  if (removed) getInstalledSkills({ scope });
  if (removed !== targets.length) process.exit(1);
}
