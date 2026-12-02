import pc from 'picocolors';
import { AGENTS } from '../utils/agents/agents';
import { resolveAgentIds } from '../utils/agents/select';
import { dataTable, hint, warn } from '../utils/core/ui';
import { readInstalledDirectories } from '../utils/storage/inventory';
import type { InstallationScope } from '../utils/storage/db';

interface ListOptions {
  global?: boolean;
  agent?: string[];
  all?: boolean;
}

export async function list(options: ListOptions): Promise<void> {
  const agents = options.agent?.length ? resolveAgentIds(options.agent) : AGENTS;
  const scopes: InstallationScope[] = options.all ? ['project', 'global'] : [options.global ? 'global' : 'project'];
  const skills = scopes.flatMap((scope) => readInstalledDirectories(agents, scope));
  if (skills.length === 0) {
    warn('No skills installed.');
    console.log();
    hint('Install skills with:', 'npx skillscat add <slug>');
    console.log();
    hint('Or search for skills:', 'npx skillscat search <query>');
    return;
  }

  dataTable(`Installed skills (${skills.length}):`, ['Skill', 'Slug', 'Agent', 'Location', 'Description'],
    skills.map((skill) => [skill.name, skill.tracked?.registrySlug || '—', skill.agents.map((agent) => agent.name).join(', '),
      skill.scope, skill.description || '(none)']));

  const tracked = skills.filter((skill) => skill.tracked);
  if (tracked.length) {
    console.log(pc.dim(`Tracked installations: ${tracked.length}`));
    for (const scope of scopes) {
      if (tracked.some((skill) => skill.scope === scope)) {
        const filter = options.agent?.length ? ' --agent ' + agents.map((agent) => agent.id).join(' ') : '';
        hint('Check for updates:', `npx skillscat update --check --${scope}${filter}`);
      }
    }
  }
}
